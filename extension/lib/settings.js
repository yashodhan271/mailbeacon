export const DEFAULTS = {
  serverUrl: '',
  apiKey: '',
  relayTopic: '',
  trackByDefault: true,
  trackLinksByDefault: true,
  remindDays: 0,
  notifyOpens: true,
  notifyClicks: true,
  showFiltered: false,
};

export async function getSettings() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) };
}

export function saveSettings(patch) {
  return chrome.storage.local.set(patch);
}

/** Optional advanced mode: the user connected their own MailBeacon server. Otherwise plug & play (relay) mode. */
export function usesOwnServer(s) {
  return Boolean(s.serverUrl && s.apiKey);
}

/** "mailbeacon.me.workers.dev/" → "https://mailbeacon.me.workers.dev". Throws on anything unusable. */
export function normalizeServerUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Enter your server URL');
  const url = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('The server URL must start with https://');
  return url.origin;
}
