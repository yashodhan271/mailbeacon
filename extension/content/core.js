// MailBeacon — webmail integration core, shared by every site adapter (gmail.js, outlook.js).
// * Adds a tracking toggle to every compose window and injects the pixel + tracked links on send.
// * Shows read receipts on tracked messages and in the message list.
// * Tells the server when *you* render your own tracked email so it is never counted as an open.
// Gmail enforces Trusted Types, so this file never uses innerHTML.
// Content scripts of one extension share an isolated world: adapters call globalThis.MailBeacon.start(site).
(() => {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SEND_WATCH_MS = 60000;
  const SETTING_KEYS = ['serverUrl', 'apiKey', 'relayTopic', 'trackByDefault', 'trackLinksByDefault', 'remindDays'];
  const RELAY = 'https://ntfy.sh';
  const ID = '([A-Za-z0-9_-]{8,64})';
  const REMIND_OPTIONS = [[0, 'Never'], [1, 'After 1 day'], [2, 'After 2 days'], [3, 'After 3 days'], [7, 'After 1 week']];

  // ---------- helpers (also handed to adapters) ----------

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const c of children) if (c) node.append(c);
    return node;
  }

  function ticks(double) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const paths = double ? ['M1.5 12.5 6 17l9.5-9.5', 'm11 16 1 1 9.5-9.5'] : ['M4 12.5 8.5 17 18 7.5'];
    for (const d of paths) {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
    return svg;
  }

  // Mirrors lib/format.js receipt(): sending ✓ → delivered grey ✓✓ (sent by your mail provider) → read blue ✓✓.
  function receipt(e) {
    if (!e) return 'sent';
    return e.opens > 0 ? 'read' : 'delivered';
  }

  function setReceipt(node, r) {
    node.classList.remove('mb-sent', 'mb-delivered', 'mb-read');
    node.classList.add(`mb-${r}`);
  }

  function genId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function normSubject(s) {
    let t = String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
    while (/^(re|fw|fwd|aw|sv|tr|wg)\s*:\s*/i.test(t)) t = t.replace(/^(re|fw|fwd|aw|sv|tr|wg)\s*:\s*/i, '');
    return t;
  }

  function timeAgo(ms) {
    const s = Math.max(0, (Date.now() - ms) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return `${Math.floor(s / 86400)} d ago`;
  }

  /** Lowest ancestor that contains both the element and `selector` (i.e. its compose window). */
  function closestContaining(node, selector) {
    for (let n = node; n && n !== document.body; n = n.parentElement) if (n.querySelector(selector)) return n;
    return null;
  }

  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  function start(site) {
    const cfg = { serverUrl: '', apiKey: '', relayTopic: '', trackByDefault: true, trackLinksByDefault: true, remindDays: 0 };
    // Where pixels point: your own server (advanced) or the plug & play relay topic.
    let pixelUrl = null; // (id) => url
    let pixelHost = ''; // present in every pixel src, raw or inside a webmail image-proxy URL
    let pixelRe = null;
    let linkTracking = false; // needs your own server (it must redirect)
    let summaryById = new Map();
    let summaryBySubject = new Map();
    const composeState = new WeakMap();
    const selfQueue = new Set();
    let selfTimer = 0;
    let openMenu = null;
    const filled = new Set(); // ids whose missing subject/recipients we already sent in

    // ---------- settings & summary ----------

    function applySettings(values) {
      Object.assign(cfg, values);
      pixelUrl = null;
      pixelHost = '';
      pixelRe = null;
      linkTracking = false;
      if (cfg.serverUrl && cfg.apiKey) {
        try {
          pixelHost = new URL(cfg.serverUrl).host;
          pixelRe = new RegExp(`${escapeRe(pixelHost)}/p/${ID}\\.gif`);
          pixelUrl = (id) => `${cfg.serverUrl}/p/${id}.gif`;
          linkTracking = true;
        } catch {
          /* invalid url: stay disabled */
        }
      } else if (cfg.relayTopic) {
        pixelHost = 'ntfy.sh';
        pixelRe = new RegExp(`ntfy\\.sh/${escapeRe(cfg.relayTopic)}/publish\\?message=o\\.${ID}`);
        pixelUrl = (id) => `${RELAY}/${cfg.relayTopic}/publish?message=o.${id}`;
      }
    }

    function applySummary(summary) {
      const emails = summary?.emails || [];
      summaryById = new Map(emails.map((e) => [e.id, e]));
      summaryBySubject = new Map();
      for (const e of emails) {
        const key = normSubject(e.subject);
        if (!summaryBySubject.has(key)) summaryBySubject.set(key, []);
        summaryBySubject.get(key).push(e); // already newest first
      }
    }

    chrome.storage.local.get([...SETTING_KEYS, 'summary']).then((v) => {
      const { summary, ...settings } = v;
      applySettings(settings);
      applySummary(summary);
      scheduleScan();
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      const patch = {};
      for (const k of SETTING_KEYS) if (changes[k]) patch[k] = changes[k].newValue ?? cfg[k];
      if (Object.keys(patch).length) applySettings(patch);
      if (changes.summary) applySummary(changes.summary.newValue);
      refreshAllBadges();
      scheduleScan();
    });

    function send(message) {
      try {
        return chrome.runtime.sendMessage(message).catch(() => null);
      } catch {
        return Promise.resolve(null); // extension was reloaded; this tab needs a refresh
      }
    }

    // After the extension is reloaded or updated, this copy of the script lives on in already-open tabs but can no
    // longer read storage or register emails. Step aside: stale ticks would lie, and pixels it injected would never
    // be registered, so their opens would be lost. The fresh copy takes over once the tab is refreshed.
    let retired = false;
    function orphaned() {
      if (retired) return true;
      if (chrome.runtime?.id) return false;
      retired = true;
      observer?.disconnect();
      clearInterval(ticker);
      closeMenu();
      document.querySelectorAll('.mb-row, .mb-badge, .mb-toggle, .mb-td').forEach((n) => n.remove());
      // Let the fresh copy (injected by the background on update) decorate these compose windows again.
      document.querySelectorAll('[data-mb-done]').forEach((n) => delete n.dataset.mbDone);
      return true;
    }

    function stateFor(root) {
      let s = composeState.get(root);
      if (!s) {
        s = { track: cfg.trackByDefault, links: cfg.trackLinksByDefault, remind: Number(cfg.remindDays) || 0, watching: false, pending: null, toggles: new Set() };
        composeState.set(root, s);
      }
      return s;
    }

    // ---------- filling in what the webmail hid at send time ----------

    const needsMeta = (e) => e && !filled.has(e.id) && (!e.subject || !e.recipients?.length);

    function fillMeta(email, subject, recipients) {
      const patch = {};
      if (!email.subject && subject) patch.subject = subject;
      if (!email.recipients?.length && recipients.length) patch.recipients = recipients;
      if (!Object.keys(patch).length) return;
      filled.add(email.id);
      send({ type: 'fillMeta', id: email.id, ...patch });
    }

    const api = { el, normSubject, closestContaining, needsMeta, fillMeta, bySubject: (key) => summaryBySubject.get(key) };

    // ---------- sending ----------

    // Outlook parks blocked external images in `originalsrc` until you choose to show them.
    function trackedPixelId(img) {
      if (img.dataset.mbId) return img.dataset.mbId;
      if (!pixelRe) return null;
      for (const attr of ['src', 'originalsrc']) {
        const src = img.getAttribute(attr) || '';
        if (!src.includes(pixelHost)) continue;
        let hit = pixelRe.exec(src);
        if (!hit) {
          try {
            hit = pixelRe.exec(decodeURIComponent(src)); // image proxies URL-encode the original
          } catch {
            /* malformed escape: not ours */
          }
        }
        if (hit) return hit[1];
      }
      return null;
    }

    function prepareSend(root) {
      if (!pixelUrl || orphaned()) return;
      const editors = root.querySelectorAll(site.editor);
      if (editors.length !== 1) return;
      const body = editors[0];
      const state = stateFor(root);

      // Pixels quoted from earlier tracked emails would report false opens on those emails.
      let pixel = null;
      for (const img of body.querySelectorAll('img')) {
        if (!trackedPixelId(img)) continue;
        if (site.isQuoted(img, body) || pixel || !state.track) img.remove();
        else pixel = img;
      }
      if (!state.track) return;

      const id = pixel ? trackedPixelId(pixel) : genId();
      const linkPrefix = `${cfg.serverUrl}/l/${id}/`;
      const links = [];
      if (state.links && linkTracking) {
        const fresh = [];
        for (const a of body.querySelectorAll('a[href]')) {
          if (site.isQuoted(a, body)) continue;
          const href = a.getAttribute('href');
          if (href.startsWith(linkPrefix)) {
            // Already rewritten by an earlier send attempt of this same draft.
            const idx = Number.parseInt(href.slice(linkPrefix.length), 10);
            const original = new URLSearchParams(href.split('?')[1] || '').get('u');
            if (Number.isInteger(idx) && original) links[idx] = original;
          } else if (/^https?:\/\//i.test(href) && !href.startsWith(`${cfg.serverUrl}/`)) {
            fresh.push(a);
          }
        }
        for (const a of fresh) {
          const href = a.getAttribute('href');
          const idx = links.length;
          links[idx] = href;
          a.setAttribute('href', `${linkPrefix}${idx}?u=${encodeURIComponent(href)}`);
        }
      }

      if (!pixel) {
        site.insertPixel(body, el('img', { src: pixelUrl(id), width: '1', height: '1', alt: '', style: 'width:1px;height:1px;border:0' }));
      }

      const scope = site.composeScope(root);
      state.pending = {
        id,
        subject: site.subject(scope),
        recipients: site.recipients(scope, body),
        sentAt: Date.now(),
        links: Array.from(links, (u) => u ?? null),
        trackLinks: state.links && linkTracking,
        remindDays: state.remind,
        origin: location.origin,
      };
      watchUntilSent(root, body, state);
    }

    /** The webmail removes the compose editor once the message is actually sent; only then do we register it. */
    function watchUntilSent(root, body, state) {
      if (state.watching) return;
      state.watching = true;
      const started = Date.now();
      const timer = setInterval(() => {
        if (!body.isConnected || !root.isConnected) {
          clearInterval(timer);
          state.watching = false;
          if (state.pending) send({ type: 'register', email: state.pending });
          state.pending = null;
        } else if (Date.now() - started > SEND_WATCH_MS) {
          clearInterval(timer);
          state.watching = false; // send was cancelled or failed; the next attempt reuses the same id
        }
      }, 400);
    }

    function composeFromEvent(target) {
      if (!(target instanceof Element)) return null;
      const btn = target.closest(site.send);
      if (btn) return closestContaining(btn, site.editor);
      const editor = target.closest(site.editor);
      if (editor) return closestContaining(editor, site.send);
      // Shortcut pressed in the subject/recipient fields: accept only a single, self-contained compose
      // (never a page-level container that also holds the search box).
      if (!target.matches('input, textarea, [contenteditable="true"]')) return null;
      const root = closestContaining(target, site.editor);
      const single = root && root.querySelectorAll(site.editor).length === 1 && root.querySelectorAll(site.send).length === 1;
      // Normalise to the same element the send button resolves to, so per-compose toggles are shared.
      return single && !root.querySelector('input[name="q"], [role="search"]') ? closestContaining(root.querySelector(site.editor), site.send) : null;
    }

    // Window-capture listeners registered at document_start run before any of the page's own handlers.
    window.addEventListener(
      'mousedown',
      (e) => {
        if (e.button !== 0 || !(e.target instanceof Element) || !e.target.closest(site.send)) return;
        const root = composeFromEvent(e.target);
        if (root) prepareSend(root);
      },
      true,
    );
    window.addEventListener(
      'keydown',
      (e) => {
        const viaShortcut = e.key === 'Enter' && (e.ctrlKey || e.metaKey);
        const viaButton = (e.key === 'Enter' || e.key === ' ') && e.target instanceof Element && e.target.closest(site.send);
        if (!viaShortcut && !viaButton) return;
        const root = composeFromEvent(e.target);
        if (root) prepareSend(root);
      },
      true,
    );

    // ---------- compose toggle ----------

    function decorateCompose(btn) {
      if (btn.dataset.mbDone) return;
      const root = closestContaining(btn, site.editor);
      if (!root) return;
      btn.dataset.mbDone = '1';
      const state = stateFor(root);
      const toggle = el('div', {
        class: 'mb-toggle',
        role: 'button',
        tabindex: '0',
        'aria-haspopup': 'true',
        onclick: (e) => {
          e.stopPropagation();
          showMenu(toggle, root);
        },
        onkeydown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            showMenu(toggle, root);
          }
        },
      });
      toggle.append(ticks(true));
      state.toggles.add(toggle);
      renderToggle(toggle, state);
      site.placeToggle(btn, toggle, api);
    }

    function renderToggle(toggle, state) {
      toggle.classList.toggle('mb-off', !state.track);
      const tip = state.track
        ? `MailBeacon: tracking opens${state.links && linkTracking ? ' and clicks' : ''}${state.remind ? `, reminder in ${state.remind}d` : ''}`
        : 'MailBeacon: tracking off for this email';
      toggle.setAttribute('data-tooltip', tip);
      toggle.setAttribute('title', tip);
      toggle.setAttribute('aria-label', tip);
    }

    function showMenu(anchor, root) {
      closeMenu();
      const state = stateFor(root);
      const update = () => state.toggles.forEach((t) => renderToggle(t, state));

      const check = (label, key) =>
        el(
          'label',
          { class: 'mb-menu-row' },
          el('input', {
            type: 'checkbox',
            ...(state[key] && (key !== 'links' || linkTracking) ? { checked: '' } : {}),
            onchange: (e) => {
              state[key] = e.target.checked;
              update();
              linksRow.classList.toggle('mb-disabled', !state.track || !linkTracking);
            },
          }),
          el('span', { text: label }),
        );
      const select = el('select', {
        onchange: (e) => {
          state.remind = Number(e.target.value);
          update();
        },
      });
      for (const [v, label] of REMIND_OPTIONS) select.append(el('option', { value: String(v), text: label, ...(state.remind === v ? { selected: '' } : {}) }));

      const linksRow = check(linkTracking ? 'Track link clicks' : 'Track link clicks (needs own server)', 'links');
      linksRow.classList.toggle('mb-disabled', !state.track || !linkTracking);
      const menu = el(
        'div',
        { class: 'mb-menu', role: 'dialog', 'aria-label': 'MailBeacon options', onmousedown: (e) => e.stopPropagation() },
        el('div', { class: 'mb-menu-title', text: 'MailBeacon' }),
        check('Track opens', 'track'),
        linksRow,
        el('label', { class: 'mb-menu-row mb-menu-col' }, el('span', { text: 'Remind me if not opened' }), select),
        pixelUrl ? null : el('div', { class: 'mb-menu-warn', text: `MailBeacon is still starting — reload ${site.name} in a moment.` }),
      );
      document.body.append(menu);
      const r = anchor.getBoundingClientRect();
      const top = r.top - menu.offsetHeight - 8;
      menu.style.top = `${top > 8 ? top : r.bottom + 8}px`;
      menu.style.left = `${Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)}px`;
      openMenu = menu;
    }

    function closeMenu() {
      openMenu?.remove();
      openMenu = null;
    }
    document.addEventListener('mousedown', closeMenu);
    document.addEventListener('keydown', (e) => e.key === 'Escape' && closeMenu());

    // ---------- read receipts ----------

    function badgeContent(badge, email) {
      badge.replaceChildren();
      const r = receipt(email);
      setReceipt(badge, r);
      badge.append(ticks(r !== 'sent'));
      let text = r === 'delivered' ? 'Delivered · not opened yet' : 'Tracked · waiting for data';
      if (r === 'read') {
        text = `Opened ${email.opens}× · ${timeAgo(email.lastOpen)}`;
        if (email.clicks) text += ` · ${email.clicks} link click${email.clicks > 1 ? 's' : ''}`;
      }
      badge.append(el('span', { text }));
      badge.title = 'Open in MailBeacon';
    }

    function ensureMessageBadge(img, id) {
      const bodyEl = site.messageBody(img);
      if (!bodyEl?.parentElement) return;
      if (bodyEl.parentElement.querySelector(':scope > .mb-badge')) return;
      const badge = el('div', {
        class: 'mb-badge',
        role: 'button',
        tabindex: '0',
        'data-mb-id': id,
        onclick: () => send({ type: 'openDashboard', id }),
      });
      badgeContent(badge, summaryById.get(id));
      bodyEl.before(badge);
      const known = summaryById.get(id);
      if (known) site.onMessage?.(known, bodyEl, api);
      else {
        send({ type: 'getEmail', id }).then((r) => {
          if (!r?.ok || !r.result) return;
          badgeContent(badge, r.result);
          site.onMessage?.(r.result, bodyEl, api);
        });
      }
    }

    function refreshAllBadges() {
      for (const badge of document.querySelectorAll('.mb-badge')) {
        const email = summaryById.get(badge.getAttribute('data-mb-id'));
        if (email) badgeContent(badge, email);
      }
      for (const row of document.querySelectorAll('.mb-row')) row.removeAttribute('data-mb-state');
    }

    function scanMessages() {
      if (!pixelRe) return;
      for (const img of document.querySelectorAll(`img[src*="${pixelHost}"], img[originalsrc*="${pixelHost}"], img[data-mb-id]`)) {
        if (img.closest(site.editor)) continue;
        const id = trackedPixelId(img);
        if (!id) continue;
        if (!img.dataset.mbId) {
          img.dataset.mbId = id;
          // The recipient's account signed in to this same browser: its view is a real open. Leave it alone.
          img.dataset.mbOwn = site.fromMe?.(img) === false ? '0' : '1';
          if (img.dataset.mbOwn === '1') {
            // First render of this image = the one moment the webmail fetches it for *you*. Report only that;
            // repeating it while the message stays on screen would hide real recipient opens.
            img.removeAttribute('src'); // cancel the load if it has not started yet
            selfQueue.add(id);
          }
        }
        if (img.dataset.mbOwn === '1') ensureMessageBadge(img, id);
      }
      if (selfQueue.size && !selfTimer) {
        selfTimer = setTimeout(() => {
          selfTimer = 0;
          const ids = [...selfQueue];
          selfQueue.clear();
          send({ type: 'selfViews', ids });
        }, 0); // batch this scan's images, but report at once: the hit it causes is held only briefly
      }
    }

    function scanRows() {
      for (const row of site.rows()) {
        const hit = site.matchRow(row, api);
        let badge = row.querySelector('.mb-row');
        if (!hit) {
          badge?.remove();
          continue;
        }
        const { email, target } = hit;
        if (!badge) {
          badge = el('span', { class: 'mb-row' });
          target.prepend(badge);
        }
        const r = receipt(email);
        const state = `${email.id}:${r}:${email.opens}:${email.clicks}`;
        if (badge.getAttribute('data-mb-state') === state) continue;
        badge.setAttribute('data-mb-state', state);
        badge.replaceChildren(ticks(r !== 'sent'));
        setReceipt(badge, r);
        badge.title = r === 'read' ? `Read · opened ${email.opens}× · ${timeAgo(email.lastOpen)}` : 'Delivered · not opened yet';
      }
    }

    // ---------- scanning loop ----------

    let scanQueued = false;
    let lastScan = 0;
    function scheduleScan() {
      if (scanQueued) return;
      scanQueued = true;
      setTimeout(() => {
        scanQueued = false;
        lastScan = Date.now();
        if (orphaned()) return;
        try {
          document.querySelectorAll(site.send).forEach(decorateCompose);
          scanMessages();
          scanRows();
        } catch (err) {
          console.warn('MailBeacon:', err);
        }
      }, Math.max(0, 300 - (Date.now() - lastScan)));
    }

    let observer = null;
    let ticker = 0;
    function begin() {
      observer = new MutationObserver(scheduleScan);
      observer.observe(document.body, { childList: true, subtree: true });
      window.addEventListener('hashchange', scheduleScan);
      window.addEventListener('popstate', scheduleScan);
      ticker = setInterval(scheduleScan, 30000); // keep "x min ago" fresh
      scheduleScan();
    }
    if (document.body) begin();
    else document.addEventListener('DOMContentLoaded', begin, { once: true });
  }

  globalThis.MailBeacon = { start };
})();
