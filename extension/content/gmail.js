// MailBeacon — Gmail adapter for content/core.js (mail.google.com).
(() => {
  'use strict';

  const EDITOR = 'div[contenteditable="true"][g_editable="true"], div.editable[contenteditable="true"]';
  const SEND = 'div[role="button"].aoO';
  const QUOTE = '.gmail_quote, blockquote, .gmail_extra';

  function ownAddress() {
    return document.title.match(/[\w.+-]+@[\w-]+\.[\w.-]+/)?.[0]?.toLowerCase() || '';
  }

  const inSent = () => /^#sent/.test(location.hash);

  function peopleIn(nodes) {
    const me = ownAddress();
    const found = new Map();
    for (const n of nodes) {
      const email = n.getAttribute('email')?.trim().toLowerCase();
      if (email && email !== me && !found.has(email)) found.set(email, { email, name: n.getAttribute('name') || '' });
    }
    return [...found.values()];
  }

  /** Exact send time from the row's date tooltip ("Sat, Dec 12, 2026, 2:46 PM"), minute precision. */
  function rowTime(row) {
    const title = row.querySelector('td.xW [title], .xW [title]')?.getAttribute('title');
    const ms = title ? Date.parse(title.replace(/[\u202f\u00a0]/g, ' ')) : NaN;
    return Number.isFinite(ms) ? ms : null;
  }

  globalThis.MailBeacon.start({
    name: 'Gmail',
    editor: EDITOR,
    send: SEND,

    isQuoted: (node) => !!node.closest(QUOTE),

    insertPixel: (body, img) => body.append(img),

    /**
     * Gmail keeps the To/Subject fields in a sibling of the editor+Send block, so `root` alone misses them.
     * Widen to the nearest ancestor holding the subject box while still covering only this one compose.
     */
    composeScope(root) {
      for (let n = root; n && n !== document.body; n = n.parentElement) {
        if (n.querySelectorAll(EDITOR).length > 1) break;
        if (n.querySelector('input[name="subjectbox"]')) return n;
      }
      return root;
    },

    subject: (scope) =>
      scope.querySelector('input[name="subjectbox"]')?.value?.trim() || document.querySelector('h2.hP')?.textContent?.trim() || '',

    recipients(scope, body) {
      const me = ownAddress();
      const found = new Map();
      const add = (email, name) => {
        const key = String(email || '').trim().toLowerCase();
        if (!key || key === me || found.has(key) || !key.includes('@')) return;
        found.set(key, { email: key, name: String(name || '').trim() });
      };
      for (const node of scope.querySelectorAll('[email], [data-hovercard-id*="@"]')) {
        if (body.contains(node)) continue;
        add(node.getAttribute('email') || node.getAttribute('data-hovercard-id'), node.getAttribute('name') || node.getAttribute('data-name') || '');
      }
      for (const input of scope.querySelectorAll('input[name="to"], input[name="cc"], input[name="bcc"]')) {
        for (const m of input.value.matchAll(/(?:"?([^"<,]*)"?\s*)?<?([\w.+-]+@[\w-]+\.[\w.-]+)>?/g)) add(m[2], m[1]);
      }
      return [...found.values()];
    },

    placeToggle(btn, toggle, api) {
      const td = btn.closest('td');
      if (td?.parentElement?.tagName === 'TR') td.after(api.el('td', { class: 'mb-td' }, toggle));
      else btn.parentElement?.after(toggle);
    },

    messageBody: (img) => (img.closest(QUOTE) ? null : img.closest('.a3s')),

    /** Is the account viewing this message the one that sent it? null when Gmail does not say. */
    fromMe(img) {
      const me = ownAddress();
      const from = img.closest('.adn, .gs')?.querySelector('.gD[email]')?.getAttribute('email')?.toLowerCase();
      return me && from ? from === me : null;
    },

    /** Your own sent message is open: its header shows the real subject and To/Cc. */
    onMessage(email, bodyEl, api) {
      if (!api.needsMeta(email)) return;
      const message = bodyEl.closest('.gs') || bodyEl.closest('.adn');
      const header = message ? [...message.querySelectorAll('[email]')].filter((n) => !bodyEl.contains(n)) : [];
      api.fillMeta(email, document.querySelector('h2.hP')?.textContent?.trim() || '', peopleIn(header));
    },

    rows: () => document.querySelectorAll('tr.zA'),

    matchRow(row, api) {
      const target = row.querySelector('.xT') || row.querySelector('.bog')?.parentElement;
      if (!target) return null;
      const subject = row.querySelector('.bog')?.textContent?.trim() || '';
      const peopleNodes = [...row.querySelectorAll('[email]')];
      const people = new Set(peopleNodes.map((n) => n.getAttribute('email').toLowerCase()));
      const sent = inSent();
      const at = rowTime(row);
      const candidates = subject && api.bySubject(api.normSubject(subject));
      if (candidates) {
        // Same subject and recipient are not enough ("test" is sent to yourself often): in Sent the row's time is
        // your latest message in that thread, so the tracked email must be that very send (minute-precision
        // tooltip, plus Gmail's undo-send delay). Elsewhere the row time can be a later reply: only rule out
        // emails newer than the row.
        const timeOk = (e) => at == null || (sent ? e.sentAt - at > -60000 && e.sentAt - at < 90000 : e.sentAt < at + 90000);
        const email = candidates.find(
          (e) => timeOk(e) && (e.recipients.length ? e.recipients.some((r) => people.has(r.email)) : sent),
        );
        if (email) return { email, target };
      }
      // Emails saved without a subject (Gmail hid it at send time): in Sent, match on the send minute instead,
      // then fill the subject and recipients in from the row so every other view picks them up too.
      const unnamed = sent && api.bySubject('');
      if (!unnamed || !at) return null;
      const email = unnamed.find(
        (e) => e.sentAt - at > -30000 && e.sentAt - at < 90000 && (!e.recipients.length || e.recipients.some((r) => people.has(r.email))),
      );
      if (!email) return null;
      if (api.needsMeta(email)) api.fillMeta(email, subject, peopleIn(peopleNodes));
      return { email, target };
    },
  });
})();
