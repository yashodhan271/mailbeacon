// Plug & play backend: no server of your own.
// Tracking pixels point at a secret topic on the free ntfy.sh relay; loading the pixel publishes a
// message containing only the random email id. The extension polls the topic and keeps everything
// else (subjects, recipients, history) in this browser's local storage.
import { ApiError } from './errors.js';

export const RELAY = 'https://ntfy.sh';
const KEYS = { emails: 'lb_emails', events: 'lb_events', self: 'lb_self', since: 'lb_since' };
// Your own view and the hit it causes land within the same second or two (relay clock is skew-corrected);
// a wider window hides real opens that happen while you are looking at the email too.
const SELF_WINDOW_MS = 10000;
const PREFETCH_MS = 4000;
const SELF_KEEP_MS = 7 * 86400000;
const MSG_RE = /^o\.([A-Za-z0-9_-]{8,64})$/;

export const relayPixelUrl = (topic, id) => `${RELAY}/${topic}/publish?message=o.${id}`;

export function newTopic() {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return `mb_${btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_')}`;
}

async function load() {
  const d = await chrome.storage.local.get([KEYS.emails, KEYS.events, KEYS.self]);
  return { emails: d[KEYS.emails] || {}, events: d[KEYS.events] || [], self: d[KEYS.self] || {} };
}

// Writes only ever happen in the background service worker; serialise them there.
let chain = Promise.resolve();
const locked = (fn) => (chain = chain.then(fn, fn));

function verdictOf(ev, self) {
  if (ev.verdict !== 'human') return ev.verdict;
  return self[ev.emailId]?.some((t) => Math.abs(t - ev.at) <= SELF_WINDOW_MS) ? 'self' : 'human';
}

function shape(email, evs, self) {
  let opens = 0, firstOpen = null, lastOpen = null, filtered = 0;
  for (const e of evs) {
    if (verdictOf(e, self) !== 'human') {
      filtered++;
      continue;
    }
    opens++;
    firstOpen = firstOpen == null ? e.at : Math.min(firstOpen, e.at);
    lastOpen = lastOpen == null ? e.at : Math.max(lastOpen, e.at);
  }
  return { ...email, trackLinks: false, opens, firstOpen, lastOpen, clicks: 0, filtered };
}

/** A pixel hit as stored. `seenAt` (our clock) is when it reached us; notifications wait a settle time after it. */
function hitEvent(mid, email, at, seenAt) {
  const prefetch = at - email.sentAt < PREFETCH_MS;
  return {
    mid, emailId: email.id, type: 'open', at, seenAt,
    verdict: prefetch ? 'bot' : 'human',
    reason: prefetch ? 'Loaded within seconds of sending (prefetch)' : null,
    notified: false,
  };
}

function groupEvents(events) {
  const by = new Map();
  for (const e of events) {
    if (!by.has(e.emailId)) by.set(e.emailId, []);
    by.get(e.emailId).push(e);
  }
  return by;
}

export const Local = {
  async health() {
    let res;
    try {
      res = await fetch(`${RELAY}/v1/health`, { cache: 'no-store' });
    } catch {
      throw new ApiError('Cannot reach the ntfy.sh relay', 0);
    }
    if (!res.ok) throw new ApiError(`Relay error (${res.status})`, res.status);
    return { ok: true, mode: 'relay' };
  },

  async listEmails({ q = '', status = 'all', limit = 50, offset = 0 } = {}) {
    const db = await load();
    const by = groupEvents(db.events);
    const needle = q.trim().toLowerCase();
    let rows = Object.values(db.emails)
      .filter((e) => !needle || e.subject.toLowerCase().includes(needle) || e.recipients.some((r) => `${r.name} ${r.email}`.toLowerCase().includes(needle)))
      .map((e) => shape(e, by.get(e.id) || [], db.self));
    if (status === 'opened') rows = rows.filter((e) => e.opens > 0);
    if (status === 'unopened') rows = rows.filter((e) => e.opens === 0);
    rows.sort((a, b) => b.sentAt - a.sentAt);
    return { emails: rows.slice(offset, offset + limit), total: rows.length };
  },

  async getEmail(id) {
    const db = await load();
    const email = db.emails[id];
    if (!email) throw new ApiError('Not found', 404);
    const evs = db.events.filter((e) => e.emailId === id).sort((a, b) => b.at - a.at);
    return {
      email: shape(email, evs, db.self),
      links: [],
      events: evs.map((e) => {
        const verdict = verdictOf(e, db.self);
        return {
          id: e.mid, type: 'open', at: e.at, linkIdx: null, url: null, source: null, country: null, city: null,
          verdict, reason: verdict === 'self' ? 'You viewed this email yourself' : e.reason,
        };
      }),
    };
  },

  async analytics(days = 90) {
    const db = await load();
    const from = Date.now() - days * 86400000;
    const by = groupEvents(db.events);
    const emails = Object.values(db.emails).filter((e) => e.sentAt > from).map((e) => shape(e, by.get(e.id) || [], db.self));
    const opens = db.events.filter((e) => e.at > from && db.emails[e.emailId] && verdictOf(e, db.self) === 'human').map((e) => e.at);
    return { days, opens, emails: emails.map((e) => ({ sentAt: e.sentAt, firstOpen: e.firstOpen, clicks: 0, filtered: e.filtered })) };
  },

  // ---- writes (background only) ----

  register(email) {
    return locked(async () => {
      const emails = (await chrome.storage.local.get(KEYS.emails))[KEYS.emails] || {};
      emails[email.id] = { id: email.id, subject: String(email.subject || ''), recipients: email.recipients || [], sentAt: email.sentAt };
      await chrome.storage.local.set({ [KEYS.emails]: emails });
      return { ok: true, id: email.id };
    });
  },

  /** Fills in a subject / recipients Gmail did not expose at send time. Never overwrites what is already known. */
  fillMeta(id, { subject = '', recipients = [] } = {}) {
    return locked(async () => {
      const emails = (await chrome.storage.local.get(KEYS.emails))[KEYS.emails] || {};
      const email = emails[id];
      if (!email) return { ok: false };
      if (!email.subject && subject) email.subject = String(subject);
      if (!email.recipients?.length && recipients.length) email.recipients = recipients;
      await chrome.storage.local.set({ [KEYS.emails]: emails });
      return { ok: true };
    });
  },

  selfViews(ids) {
    return locked(async () => {
      const self = (await chrome.storage.local.get(KEYS.self))[KEYS.self] || {};
      const now = Date.now();
      for (const id of ids) self[id] = [...(self[id] || []).filter((t) => now - t < SELF_KEEP_MS), now];
      await chrome.storage.local.set({ [KEYS.self]: self });
      return { ok: true, count: ids.length };
    });
  },

  deleteEmail(id) {
    return locked(async () => {
      const db = await load();
      delete db.emails[id];
      delete db.self[id];
      await chrome.storage.local.set({
        [KEYS.emails]: db.emails,
        [KEYS.self]: db.self,
        [KEYS.events]: db.events.filter((e) => e.emailId !== id),
      });
      return { ok: true };
    });
  },

  /** Pull new pixel hits from the relay topic into local storage. Returns how many opens were added. */
  async ingest(topic) {
    const { [KEYS.since]: since } = await chrome.storage.local.get(KEYS.since);
    let res;
    try {
      res = await fetch(`${RELAY}/${topic}/json?poll=1&since=${encodeURIComponent(since || 'all')}`, { cache: 'no-store' });
    } catch {
      throw new ApiError('Cannot reach the ntfy.sh relay', 0);
    }
    if (!res.ok) throw new ApiError(`Relay error (${res.status})`, res.status);
    // Relay timestamps are in the relay's clock; translate them to ours.
    const serverNow = Date.parse(res.headers.get('date') || '');
    const skew = Number.isFinite(serverNow) ? serverNow - Date.now() : 0;
    const messages = (await res.text())
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((m) => m.event === 'message');
    if (!messages.length) return 0;

    return locked(async () => {
      const db = await load();
      const seen = new Set(db.events.map((e) => e.mid));
      let added = 0;
      for (const m of messages) {
        const id = MSG_RE.exec(m.message || '')?.[1];
        const email = id && db.emails[id];
        if (!email || seen.has(m.id)) continue;
        const at = m.time * 1000 - skew;
        db.events.push(hitEvent(m.id, email, at, at));
        added++;
      }
      await chrome.storage.local.set({ [KEYS.events]: db.events, [KEYS.since]: messages[messages.length - 1].id });
      return added;
    });
  },

  /**
   * One hit pushed over the live relay connection ({id, message}), stored the moment it arrives. Its time is our
   * arrival time: more precise than the relay's whole seconds. The next poll sees the same id and skips it.
   */
  ingestLive({ id: mid, message }) {
    return locked(async () => {
      const id = MSG_RE.exec(message || '')?.[1];
      const db = await load();
      const email = id && db.emails[id];
      if (!email || db.events.some((e) => e.mid === mid)) return 0;
      const now = Date.now();
      db.events.push(hitEvent(mid, email, now, now));
      await chrome.storage.local.set({ [KEYS.events]: db.events });
      return 1;
    });
  },

  /** Settled, not-yet-notified real opens, shaped like the server's /api/events feed. Marks them notified. */
  takeNotifications(settleMs) {
    return locked(async () => {
      const db = await load();
      const cutoff = Date.now() - settleMs;
      const out = [];
      let changed = false;
      for (const e of db.events) {
        if (e.notified || (e.seenAt ?? e.at) > cutoff) continue;
        e.notified = true;
        changed = true;
        const email = db.emails[e.emailId];
        if (email && verdictOf(e, db.self) === 'human') {
          out.push({ id: e.mid, emailId: e.emailId, type: 'open', at: e.at, url: null, source: null, subject: email.subject, recipients: email.recipients });
        }
      }
      if (changed) await chrome.storage.local.set({ [KEYS.events]: db.events });
      return out;
    });
  },
};
