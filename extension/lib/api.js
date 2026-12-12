import { ApiError } from './errors.js';
import { Local } from './local.js';
import { getSettings, usesOwnServer } from './settings.js';

export { ApiError };

const IN_BACKGROUND = typeof ServiceWorkerGlobalScope !== 'undefined';

async function request(path, { method = 'GET', body, settings } = {}) {
  const s = settings || (await getSettings());
  let res;
  try {
    res = await fetch(s.serverUrl + path, {
      method,
      headers: { authorization: `Bearer ${s.apiKey}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(`Cannot reach ${s.serverUrl}`, 0);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = res.status === 401 ? 'The API key was rejected by the server' : data?.error || `Server error (${res.status})`;
    throw new ApiError(msg, res.status);
  }
  return data;
}

const qs = (params) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : '';
};

const Remote = {
  health: (settings) => request('/api/health', { settings }),
  listEmails: ({ q, status, limit, offset } = {}) => request(`/api/emails${qs({ q, status, limit, offset })}`),
  getEmail: (id) => request(`/api/emails/${encodeURIComponent(id)}`),
  deleteEmail: (id) => request(`/api/emails/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  register: (email) => request('/api/emails', { method: 'POST', body: { ...email, now: Date.now() } }),
  fillMeta: (id, meta) => request(`/api/emails/${encodeURIComponent(id)}`, { method: 'PATCH', body: meta }),
  selfViews: (ids) => request('/api/self-views', { method: 'POST', body: { ids } }),
  events: (since, until) => request(`/api/events${qs({ since, until })}`),
  analytics: (days) => request(`/api/analytics${qs({ days })}`),
};

/** Local writes must run in the background worker (single writer); pages forward them there. */
async function viaBackground(type, payload) {
  const res = await chrome.runtime.sendMessage({ type, ...payload });
  if (!res?.ok) throw new ApiError(res?.error || 'Background unavailable', 0);
  return res.result;
}

const pick = (remote, local) => async (...args) => (usesOwnServer(await getSettings()) ? remote(...args) : local(...args));

/** Same API in both modes: your own server (advanced) or plug & play (local storage + relay). */
export const Api = {
  /** With explicit settings, tests that server; otherwise checks whichever mode is active. */
  health: (settings) => (settings ? Remote.health(settings) : pick(() => Remote.health(), () => Local.health())()),
  listEmails: pick(Remote.listEmails, Local.listEmails),
  getEmail: pick(Remote.getEmail, Local.getEmail),
  analytics: pick(Remote.analytics, Local.analytics),
  deleteEmail: pick(Remote.deleteEmail, (id) => (IN_BACKGROUND ? Local.deleteEmail(id) : viaBackground('localDelete', { id }))),
  register: pick(Remote.register, Local.register),
  fillMeta: pick(Remote.fillMeta, Local.fillMeta),
  selfViews: pick(Remote.selfViews, Local.selfViews),
  events: Remote.events,
};
