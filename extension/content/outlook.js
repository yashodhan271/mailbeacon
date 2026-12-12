// MailBeacon — Outlook on the web adapter for content/core.js
// (outlook.live.com, outlook.office.com, outlook.office365.com, outlook.cloud.microsoft).
// Outlook has no stable class names; everything keys off ARIA labels and ids. Labels are English-UI first,
// with language-independent fallbacks where Outlook offers one.
(() => {
  'use strict';

  const EDITOR = 'div[contenteditable="true"][aria-label="Message body"], div[contenteditable="true"][id^="editorParent"]';
  const SEND = 'button[aria-label="Send"], button[title^="Send ("], button[name="Send"]';
  const SUBJECT = 'input[aria-label="Subject"], input[aria-label="Add a subject"], input[placeholder="Add a subject"]';
  const WELLS = '[aria-label="To"], [aria-label="Cc"], [aria-label="Bcc"]';
  const CHIP = 'span._Entity, [data-lpc-hover-target-id], [role="listitem"]';
  // Start of the quoted reply/forward history inside a message body.
  const HISTORY = '#appendonsend, [id$="divRplyFwdMsg"], [id^="mail-editor-reference-message-container"]';
  const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

  const inSent = () => /\/sentitems/i.test(location.pathname);

  function isQuoted(node, body) {
    if (node.closest('blockquote')) return true;
    const marker = body.querySelector(HISTORY);
    return !!marker && (marker.contains(node) || !!(marker.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING));
  }

  globalThis.MailBeacon.start({
    name: 'Outlook',
    editor: EDITOR,
    send: SEND,

    isQuoted,

    /** Keep the pixel in your own text, above the quoted history, so replies to it are not misread as opens. */
    insertPixel(body, img) {
      const marker = body.querySelector(HISTORY);
      if (marker) marker.before(img);
      else body.append(img);
    },

    composeScope(root) {
      for (let n = root; n && n !== document.body; n = n.parentElement) {
        if (n.querySelectorAll(EDITOR).length > 1) break;
        if (n.querySelector(SUBJECT) || n.querySelector(WELLS)) return n;
      }
      return root;
    },

    subject(scope) {
      const typed = scope.querySelector(SUBJECT)?.value?.trim();
      if (typed) return typed;
      // Inline reply: no subject box; the conversation's subject is the reading pane's first heading.
      const pane = scope.closest('[role="main"]') || document;
      return pane.querySelector('[role="heading"]')?.textContent?.trim() || '';
    },

    recipients(scope, body) {
      const found = new Map();
      const add = (email, name) => {
        const key = email || `name:${name.toLowerCase()}`;
        if ((email || name) && !found.has(key)) found.set(key, { email, name });
      };
      for (const well of scope.querySelectorAll(WELLS)) {
        if (well.tagName === 'BUTTON' || body.contains(well)) continue;
        const chips = well.querySelectorAll(CHIP);
        for (const chip of chips.length ? chips : [well]) {
          const nodes = [chip, ...chip.querySelectorAll('*')];
          const haystack = [chip.textContent, ...nodes.flatMap((n) => [n.getAttribute('aria-label'), n.getAttribute('title'), n.getAttribute('data-lpc-hover-target-id')])]
            .filter(Boolean)
            .join(' ');
          const label = (chip.getAttribute('aria-label') || chip.textContent || '').trim();
          const name = label.includes('@') ? '' : label;
          const emails = [...new Set((haystack.match(EMAIL_RE) || []).map((e) => e.toLowerCase()))];
          if (emails.length) emails.forEach((e) => add(e, name));
          else if (chip !== well && name) add('', name); // a saved contact shown by name only
        }
      }
      return [...found.values()];
    },

    placeToggle(btn, toggle) {
      // Send is a split button (Send + options chevron); sit right after the pair.
      const group = btn.parentElement && btn.parentElement.querySelectorAll('button').length <= 2 ? btn.parentElement : btn;
      toggle.classList.add('mb-toggle-outlook');
      group.after(toggle);
    },

    messageBody(img) {
      const body = img.closest('[aria-label="Message body"], [role="document"]');
      return body && !isQuoted(img, body) ? body : null;
    },

    rows: () => document.querySelectorAll('[role="option"]'),

    /** A row matches when one of its text spans is exactly a tracked subject and the row names one of its recipients. */
    matchRow(row, api) {
      const text = row.textContent.toLowerCase();
      const sent = inSent();
      for (const span of row.querySelectorAll('span')) {
        if (span.firstElementChild) continue;
        const key = api.normSubject(span.textContent);
        const candidates = key && api.bySubject(key);
        if (!candidates) continue;
        const email = candidates.find((e) =>
          e.recipients.length
            ? e.recipients.some((r) => (r.email && text.includes(r.email)) || (r.name && text.includes(r.name.toLowerCase())))
            : sent,
        );
        if (email) return { email, target: span.parentElement };
      }
      return null;
    },
  });
})();
