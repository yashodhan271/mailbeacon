import { Api } from './lib/api.js';
import { recipientsLabel } from './lib/format.js';
import { Local, RELAY, newTopic } from './lib/local.js';
import { getSettings, usesOwnServer } from './lib/settings.js';

const POLL_ALARM = 'mb-poll';
// Events younger than this may still turn out to be the sender's own view (self-view beacons are batched).
const SETTLE_MS = 20000;
// Plug & play: your own view is reported the instant it renders, while its pixel hit still has to travel through the
// webmail's image proxy and the relay. Holding a hit this long after it reaches us is enough to tell it apart.
const RELAY_SETTLE_MS = 500;
const LIVE_DOC = 'offscreen/live.html';
const SUMMARY_LIMIT = 200;
const MAX_INDIVIDUAL_NOTIFICATIONS = 3;
const BLOCK_RULE_ID = 1;
const ICON = 'icons/icon128.png';
const PROXIED_SOURCES = new Set(['Gmail', 'Yahoo Mail', 'Apple Mail']);
const WEBMAIL_HOSTS = ['mail.google.com', 'outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'outlook.cloud.microsoft'];

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await ensureTopic();
  await ensureAlarm();
  await syncBlockRule();
  await chrome.action.setBadgeBackgroundColor({ color: '#4f46e5' });
  if (reason === 'install' || reason === 'update') await injectIntoOpenTabs();
  if (reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/dashboard.html#welcome') });
});

/**
 * Chrome does not re-run content scripts in tabs that were already open when the extension is installed, reloaded or
 * updated: those tabs would keep a dead copy that cannot register sends. Start a fresh copy in each of them; the dead
 * one retires itself (content/core.js orphaned()).
 */
async function injectIntoOpenTabs() {
  for (const cs of chrome.runtime.getManifest().content_scripts) {
    for (const tab of await chrome.tabs.query({ url: cs.matches, discarded: false })) {
      const target = { tabId: tab.id };
      // A tab can close or navigate away while we iterate; that tab simply needs nothing.
      await chrome.scripting.insertCSS({ target, files: cs.css }).catch(() => {});
      await chrome.scripting.executeScript({ target, files: cs.js }).catch(() => {});
    }
  }
}
chrome.runtime.onStartup.addListener(async () => {
  await ensureTopic();
  await ensureAlarm();
});

/**
 * Plug & play mode: an offscreen page keeps a WebSocket open to the relay topic and pings us on every pixel hit, so
 * opens show up in seconds. (A service worker cannot hold the socket: the relay's 45 s keepalive is longer than the
 * worker's 30 s idle limit.) The poll alarm stays as the fallback.
 */
let liveChain = Promise.resolve();
function ensureLive() {
  liveChain = liveChain.then(async () => {
    const s = await getSettings();
    const want = !usesOwnServer(s) && s.relayTopic ? chrome.runtime.getURL(`${LIVE_DOC}?topic=${encodeURIComponent(s.relayTopic)}`) : null;
    const [doc] = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (doc?.documentUrl === want) return;
    if (doc) await chrome.offscreen.closeDocument();
    if (want) await chrome.offscreen.createDocument({ url: want, reasons: ['WORKERS'], justification: 'Live connection to the relay so email opens are reported instantly' });
  }).catch((err) => console.warn('MailBeacon live connection:', err.message));
  return liveChain;
}
ensureLive(); // every service-worker start

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === POLL_ALARM) poll();
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (changes.serverUrl || changes.apiKey) {
    // Switched mode/server: start the notification feed from now instead of replaying history.
    await chrome.storage.local.set({ cursor: Date.now() - SETTLE_MS, summary: null, unseen: 0 });
    await syncBlockRule();
    ensureLive();
    poll();
  } else if (changes.relayTopic) {
    await syncBlockRule();
    ensureLive();
  }
  if (changes.unseen) updateBadge(changes.unseen.newValue || 0);
});

chrome.notifications.onClicked.addListener((notificationId) => {
  const [kind, id] = notificationId.split(':');
  chrome.notifications.clear(notificationId);
  if (kind === 'mb-remind' && id) {
    chrome.storage.local.get('remindSearch').then(({ remindSearch = {} }) => {
      const { subject = '', origin = '' } = remindSearch[id] || {};
      const url = /outlook/.test(origin)
        ? `${origin}/mail/sentitems`
        : `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(`in:sent subject:"${subject}"`)}`;
      chrome.tabs.create({ url });
    });
    return;
  }
  openDashboard(kind === 'mb' ? id : undefined);
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg).then(
    (result) => sendResponse({ ok: true, result }),
    (err) => sendResponse({ ok: false, error: String(err?.message || err) }),
  );
  return true;
});

async function handleMessage(msg) {
  switch (msg?.type) {
    case 'register':
      return registerEmail(msg.email);
    case 'fillMeta':
      return Api.fillMeta(msg.id, { subject: msg.subject, recipients: msg.recipients }).then(() => refreshSummary());
    case 'selfViews':
      return Api.selfViews(msg.ids);
    case 'getEmail':
      return Api.getEmail(msg.id).then((r) => r.email);
    case 'localDelete':
      return Local.deleteEmail(msg.id).then(() => refreshSummary());
    case 'openDashboard':
      return openDashboard(msg.id);
    case 'testNotification':
      return chrome.notifications.create(`mb-test:${Date.now()}`, {
        type: 'basic',
        iconUrl: ICON,
        title: 'MailBeacon test',
        message: 'Notifications work! You will see one like this when an email is opened.',
      });
    case 'refresh':
      return poll();
    case 'relayHit':
      if (!msg.message) return poll(); // live connection (re)opened: catch up on what it missed
      // The hit itself arrived over the live connection: no need to fetch it. Give your own view's report (if this
      // hit is you) the settle time to land, then notify.
      await Local.ingestLive(msg.message);
      await new Promise((r) => setTimeout(r, RELAY_SETTLE_MS + 50));
      return poll(false);
    default:
      throw new Error(`Unknown message ${msg?.type}`);
  }
}

async function ensureAlarm() {
  if (!(await chrome.alarms.get(POLL_ALARM))) await chrome.alarms.create(POLL_ALARM, { periodInMinutes: 1 });
}

/** Plug & play mode needs a private relay topic; create it once, silently. */
async function ensureTopic() {
  const { relayTopic } = await getSettings();
  if (!relayTopic) await chrome.storage.local.set({ relayTopic: newTopic() });
}

/** Block the sender's own browser from loading tracking pixels inside Gmail (compose window, drafts). */
async function syncBlockRule() {
  const s = await getSettings();
  const prefix = usesOwnServer(s) ? `${s.serverUrl}/p/` : s.relayTopic ? `${RELAY}/${s.relayTopic}/` : null;
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [BLOCK_RULE_ID],
    addRules: prefix
      ? [{
          id: BLOCK_RULE_ID,
          priority: 1,
          action: { type: 'block' },
          condition: { urlFilter: `|${prefix}`, resourceTypes: ['image'], initiatorDomains: WEBMAIL_HOSTS },
        }]
      : [],
  });
}

function openDashboard(id) {
  const hash = id ? `#email=${encodeURIComponent(id)}` : '';
  return chrome.tabs.create({ url: chrome.runtime.getURL(`dashboard/dashboard.html${hash}`) });
}

function updateBadge(count) {
  chrome.action.setBadgeText({ text: count > 0 ? String(Math.min(count, 99)) : '' });
}

async function registerEmail(email) {
  const { remindDays, origin, ...payload } = email;
  if (remindDays > 0) {
    const { reminders = {} } = await chrome.storage.local.get('reminders');
    reminders[payload.id] = { dueAt: payload.sentAt + remindDays * 86400000, subject: payload.subject, recipients: payload.recipients, origin };
    await chrome.storage.local.set({ reminders });
  }
  try {
    await Api.register(payload); // never fails in plug & play mode (local storage)
  } catch (err) {
    // Offline or server down: keep it and retry on every poll. Links still work for recipients meanwhile.
    const { pending = [] } = await chrome.storage.local.get('pending');
    await chrome.storage.local.set({ pending: [...pending.filter((p) => p.id !== payload.id), payload] });
    throw err;
  }
  await refreshSummary();
  return { id: payload.id };
}

async function flushPending() {
  const { pending = [] } = await chrome.storage.local.get('pending');
  if (!pending.length) return;
  const failed = [];
  for (const p of pending) await Api.register(p).catch(() => failed.push(p));
  await chrome.storage.local.set({ pending: failed });
}

async function refreshSummary() {
  const { emails } = await Api.listEmails({ limit: SUMMARY_LIMIT });
  await chrome.storage.local.set({
    summary: {
      updatedAt: Date.now(),
      emails: emails.map(({ id, subject, recipients, sentAt, opens, lastOpen, clicks }) => ({ id, subject, recipients, sentAt, opens, lastOpen, clicks })),
    },
  });
  return emails;
}

let polling = null;
let again = null; // null: nothing queued; else whether the queued run must fetch from the relay
/**
 * One poll at a time; a request arriving mid-poll runs one more, since the running one may predate its hit.
 * `fetchRelay` false = only deliver hits already stored (from the live connection).
 */
function poll(fetchRelay = true) {
  if (polling) {
    again = again || fetchRelay;
    return polling;
  }
  polling = (async () => {
    let fetchNow = fetchRelay;
    for (;;) {
      await doPoll(fetchNow).catch((err) => console.warn('MailBeacon poll failed:', err.message));
      if (again === null) break;
      fetchNow = again;
      again = null;
    }
  })().finally(() => (polling = null));
  return polling;
}

async function doPoll(fetchRelay = true) {
  const settings = await getSettings();
  const { unseen = 0 } = await chrome.storage.local.get('unseen');
  let events;
  if (usesOwnServer(settings)) {
    await flushPending();
    const now = Date.now();
    const { cursor } = await chrome.storage.local.get('cursor');
    const res = await Api.events(cursor ?? now - SETTLE_MS, now - SETTLE_MS);
    events = res.events;
    await chrome.storage.local.set({ cursor: res.cursor });
  } else {
    if (fetchRelay) {
      if (!settings.relayTopic) await ensureTopic();
      await Local.ingest((await getSettings()).relayTopic);
    }
    events = await Local.takeNotifications(RELAY_SETTLE_MS);
  }
  notifyEvents(events.filter((e) => (e.type === 'open' ? settings.notifyOpens : settings.notifyClicks)));
  await chrome.storage.local.set({ unseen: unseen + events.length, lastPollOk: Date.now() });

  const emails = await refreshSummary();
  await checkReminders(emails);
}

function notifyEvents(events) {
  if (events.length > MAX_INDIVIDUAL_NOTIFICATIONS) {
    const opens = events.filter((e) => e.type === 'open').length;
    const clicks = events.length - opens;
    const parts = [opens && `${opens} open${opens > 1 ? 's' : ''}`, clicks && `${clicks} click${clicks > 1 ? 's' : ''}`].filter(Boolean);
    chrome.notifications.create(`mb-batch:${Date.now()}`, {
      type: 'basic',
      iconUrl: ICON,
      title: 'MailBeacon',
      message: `${parts.join(' and ')} on your emails`,
      contextMessage: 'Click to open the dashboard',
    });
    return;
  }
  for (const e of events) {
    const who = recipientsLabel(e.recipients);
    const subject = e.subject || '(no subject)';
    const place = !PROXIED_SOURCES.has(e.source) && e.city ? ` · ${e.city}${e.country ? `, ${e.country}` : ''}` : '';
    const isOpen = e.type === 'open';
    let linkHost = '';
    if (!isOpen && e.url) {
      try {
        linkHost = new URL(e.url).host;
      } catch {
        /* keep empty */
      }
    }
    chrome.notifications.create(`mb:${e.emailId}:${e.id}`, {
      type: 'basic',
      iconUrl: ICON,
      title: isOpen ? 'Email opened' : 'Link clicked',
      message: isOpen ? `${who} opened “${subject}”` : `${who} clicked ${linkHost || 'a link'} in “${subject}”`,
      contextMessage: `${e.source || 'MailBeacon'}${place}`,
    });
  }
}

async function checkReminders(emails) {
  const { reminders = {}, remindSearch = {} } = await chrome.storage.local.get(['reminders', 'remindSearch']);
  const now = Date.now();
  const due = Object.entries(reminders).filter(([, r]) => r.dueAt <= now);
  if (!due.length) return;
  const byId = new Map(emails.map((e) => [e.id, e]));
  for (const [id, r] of due) {
    delete reminders[id];
    let email = byId.get(id);
    if (!email) email = await Api.getEmail(id).then((x) => x.email).catch(() => null);
    if (!email || email.opens > 0) continue;
    remindSearch[id] = { subject: r.subject, origin: r.origin };
    const days = Math.max(1, Math.round((now - email.sentAt) / 86400000));
    chrome.notifications.create(`mb-remind:${id}`, {
      type: 'basic',
      iconUrl: ICON,
      title: 'Time to follow up?',
      message: `“${r.subject || '(no subject)'}” to ${recipientsLabel(r.recipients)} hasn't been opened in ${days} day${days > 1 ? 's' : ''}.`,
      contextMessage: `Click to find it in ${/outlook/.test(r.origin || '') ? 'Outlook' : 'Gmail'}`,
      requireInteraction: true,
    });
  }
  await chrome.storage.local.set({ reminders, remindSearch });
}
