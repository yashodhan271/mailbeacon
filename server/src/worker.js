/**
 * MailBeacon tracking server — Cloudflare Worker + D1.
 *
 * Public endpoints (hit by recipients' mail clients):
 *   GET /p/:id.gif          tracking pixel (records an open)
 *   GET /l/:id/:idx         tracked link (records a click, redirects)
 *
 * Private API (Bearer API_KEY, used by the extension):
 *   GET    /api/health
 *   POST   /api/emails            register a sent email
 *   GET    /api/emails            list with aggregates (?q, ?status, ?limit, ?offset)
 *   GET    /api/emails/:id        email + event timeline
 *   DELETE /api/emails/:id
 *   POST   /api/self-views        sender's own browser rendered these emails
 *   GET    /api/events            new human events since a cursor (notifications)
 *   GET    /api/analytics         raw data for insights (?days)
 */

export const VERSION = '1.0.0';

const GIF = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), (c) => c.charCodeAt(0));
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const OPEN_PREFETCH_MS = 4000;
const CLICK_SCAN_MS = 10000;
const CLICK_BURST_MS = 2000;
const EVENTS_PAGE = 200;

const BOT_UA = /bot|crawl|spider|slurp|preview|scanner|python|curl|wget|headless|go-http|java\/|okhttp|libwww|httpclient|axios|node-fetch/i;
const SCANNER_ORG = /proofpoint|mimecast|barracuda|forcepoint|ironport|cisco|fortinet|trend ?micro|sophos|zscaler|symantec|broadcom|messagelabs|palo ?alto|amazon|digitalocean|ovh|hetzner|linode|vultr|choopa|leaseweb|contabo|alibaba|tencent/i;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type',
  'access-control-max-age': '86400',
};
const NO_STORE = 'no-store, no-cache, must-revalidate, private, max-age=0';

export function detectSource(ua, asn) {
  if (/GoogleImageProxy/i.test(ua)) return 'Gmail';
  if (/YahooMailProxy/i.test(ua)) return 'Yahoo Mail';
  if (asn === 714 || asn === 6185 || ua.trim() === 'Mozilla/5.0') return 'Apple Mail';
  if (/Outlook|Microsoft Office|MSOffice|ms-office/i.test(ua)) return 'Outlook';
  if (/Thunderbird/i.test(ua)) return 'Thunderbird';
  if (/iPhone|iPad/.test(ua)) return 'iOS';
  if (/Android/.test(ua)) return 'Android';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Macintosh|Mac OS X/.test(ua)) return 'Mac';
  if (/Linux|CrOS/.test(ua)) return 'Linux';
  return 'Other';
}

/** Decide whether a hit came from a person or from a machine (prefetcher, scanner, bot). */
export function classify({ type, ua, asn, org, sinceSend }) {
  const source = detectSource(ua, asn);
  const viaMailProxy = source === 'Gmail' || source === 'Yahoo Mail';
  let reason = null;
  if (!ua) reason = 'No user agent (automated)';
  else if (!viaMailProxy && BOT_UA.test(ua)) reason = 'Automated user agent';
  else if (type === 'open' && source === 'Apple Mail') reason = 'Apple Mail Privacy Protection preloads images';
  else if (type === 'click' && asn === 8075) reason = 'Microsoft Defender link scan';
  else if (!viaMailProxy && org && SCANNER_ORG.test(org)) reason = `Security scanner / data center (${org})`;
  else if (sinceSend != null && sinceSend < (type === 'open' ? OPEN_PREFETCH_MS : CLICK_SCAN_MS)) {
    reason = type === 'open' ? 'Loaded within seconds of sending (prefetch)' : 'Link checked right after sending (scanner)';
  }
  return { source, verdict: reason ? 'bot' : 'human', reason };
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (err) {
      console.error(err);
      return json({ error: 'Internal error' }, 500);
    }
  },
};

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);
  const method = request.method;

  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  if (parts[0] === 'p' && parts.length === 2 && (method === 'GET' || method === 'HEAD')) {
    const id = parts[1].replace(/\.gif$/i, '');
    if (method === 'GET' && ID_RE.test(id)) ctx.waitUntil(record(env, request, { emailId: id, type: 'open' }).catch(console.error));
    return new Response(method === 'HEAD' ? null : GIF, {
      headers: { 'content-type': 'image/gif', 'cache-control': NO_STORE, pragma: 'no-cache', expires: '0' },
    });
  }

  if (parts[0] === 'l' && parts.length === 3 && method === 'GET') return click(request, env, ctx, url, parts[1], parts[2]);

  if (parts[0] === 'api') return api(request, env, url, parts.slice(1));

  if (url.pathname === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n', { headers: { 'content-type': 'text/plain' } });
  if (url.pathname === '/') {
    return new Response('MailBeacon tracking server is running.', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  return new Response('Not found', { status: 404 });
}

async function click(request, env, ctx, url, id, idxStr) {
  const idx = Number(idxStr);
  if (!ID_RE.test(id) || !Number.isInteger(idx) || idx < 0 || idx > 999) return new Response('Not found', { status: 404 });

  const row = await env.DB.prepare('SELECT url FROM links WHERE email_id = ? AND idx = ?').bind(id, idx).first();
  if (row) {
    ctx.waitUntil(record(env, request, { emailId: id, type: 'click', linkIdx: idx }).catch(console.error));
    return new Response(null, {
      status: 302,
      headers: { location: row.url, 'cache-control': NO_STORE, 'referrer-policy': 'no-referrer' },
    });
  }

  // The link was never registered (e.g. the sender was offline). Never redirect blindly — that
  // would make this server an open redirect — but never break the recipient's link either.
  const target = httpUrl(url.searchParams.get('u'));
  if (!target) return new Response('Not found', { status: 404 });
  return new Response(interstitial(target), {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': NO_STORE, 'referrer-policy': 'no-referrer' },
  });
}

async function record(env, request, { emailId, type, linkIdx = null }) {
  const now = Date.now();
  const ua = request.headers.get('user-agent') || '';
  const cf = request.cf || {};
  const asn = typeof cf.asn === 'number' ? cf.asn : null;
  const org = cf.asOrganization || null;
  const ip = request.headers.get('cf-connecting-ip') || '';
  const ipHash = ip ? (await sha256Hex(`${env.API_KEY}:${ip}`)).slice(0, 16) : null;

  const email = await env.DB.prepare('SELECT sent_at FROM emails WHERE id = ?').bind(emailId).first();
  const sinceSend = email ? now - email.sent_at : null;
  let { source, verdict, reason } = classify({ type, ua, asn, org, sinceSend });

  const stmts = [];
  if (type === 'click' && ipHash) {
    // Link scanners fetch every link of a message at once; people click one at a time.
    const burst = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM events WHERE email_id = ? AND type = 'click' AND ip_hash = ? AND at >= ? AND link_idx IS NOT ?",
    ).bind(emailId, ipHash, now - CLICK_BURST_MS, linkIdx).first();
    if (burst.n > 0) {
      verdict = 'bot';
      reason = 'Several links opened at once (link scanner)';
      stmts.push(
        env.DB.prepare("UPDATE events SET verdict = 'bot', reason = ? WHERE email_id = ? AND type = 'click' AND ip_hash = ? AND at >= ?")
          .bind(reason, emailId, ipHash, now - CLICK_BURST_MS),
      );
    }
  }
  stmts.push(
    env.DB.prepare(
      'INSERT INTO events (email_id, type, link_idx, at, ua, ip_hash, country, city, asn, org, source, verdict, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(emailId, type, linkIdx, now, ua.slice(0, 400), ipHash, cf.country || null, cf.city || null, asn, org, source, verdict, reason),
  );
  await env.DB.batch(stmts);
}

async function api(request, env, url, parts) {
  if (!env.API_KEY) return json({ error: 'Server is missing the API_KEY secret' }, 500);
  const auth = request.headers.get('authorization') || '';
  if (!safeEqual(auth, `Bearer ${env.API_KEY}`)) return json({ error: 'Unauthorized' }, 401);

  const method = request.method;
  const [resource, id] = parts;
  const q = url.searchParams;

  if (resource === 'health' && method === 'GET') return json({ ok: true, name: 'MailBeacon', version: VERSION, time: Date.now() });
  if (resource === 'emails' && !id && method === 'POST') return registerEmail(request, env);
  if (resource === 'emails' && !id && method === 'GET') return listEmails(env, q);
  if (resource === 'emails' && id && method === 'GET') return getEmail(env, id);
  if (resource === 'emails' && id && method === 'PATCH') return fillEmail(request, env, id);
  if (resource === 'emails' && id && method === 'DELETE') return deleteEmail(env, id);
  if (resource === 'self-views' && method === 'POST') return selfViews(request, env);
  if (resource === 'events' && method === 'GET') return newEvents(env, q);
  if (resource === 'analytics' && method === 'GET') return analytics(env, q);
  return json({ error: 'Not found' }, 404);
}

function cleanRecipients(list) {
  return (Array.isArray(list) ? list : [])
    .slice(0, 100)
    .map((r) => ({ email: String(r?.email ?? '').slice(0, 320), name: String(r?.name ?? '').slice(0, 200) }))
    .filter((r) => r.email || r.name);
}

/** Fills in a subject / recipients Gmail did not expose at send time. Never overwrites what is already known. */
async function fillEmail(request, env, id) {
  if (!ID_RE.test(id)) return json({ error: 'Invalid id' }, 400);
  const b = await request.json().catch(() => null);
  if (!b) return json({ error: 'Invalid body' }, 400);
  const subject = String(b.subject ?? '').slice(0, 500);
  const recipients = cleanRecipients(b.recipients);
  await env.DB.prepare(
    `UPDATE emails SET subject = CASE WHEN subject = '' THEN ? ELSE subject END,
       recipients = CASE WHEN recipients = '[]' AND ? > 0 THEN ? ELSE recipients END
     WHERE id = ?`,
  ).bind(subject, recipients.length, JSON.stringify(recipients), id).run();
  return json({ ok: true });
}

async function registerEmail(request, env) {
  const b = await request.json().catch(() => null);
  if (!b || !ID_RE.test(b.id)) return json({ error: 'Invalid email id' }, 400);

  const now = Date.now();
  const subject = String(b.subject ?? '').slice(0, 500);
  const recipients = cleanRecipients(b.recipients);
  // Translate the client's send time to server clock using the client's own "now" (no clock-skew issues).
  const clientSent = Number(b.sentAt);
  const clientNow = Number(b.now);
  const sentAt = Number.isFinite(clientSent) && Number.isFinite(clientNow) ? now - Math.max(0, clientNow - clientSent) : now;
  const links = Array.isArray(b.links) ? b.links.slice(0, 500) : [];

  const stmts = [
    env.DB.prepare(
      `INSERT INTO emails (id, subject, recipients, sent_at, track_links, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET subject = excluded.subject, recipients = excluded.recipients,
         sent_at = excluded.sent_at, track_links = excluded.track_links`,
    ).bind(b.id, subject, JSON.stringify(recipients), sentAt, b.trackLinks === false ? 0 : 1, now),
    env.DB.prepare('DELETE FROM links WHERE email_id = ?').bind(b.id),
  ];
  links.forEach((link, idx) => {
    const target = httpUrl(link);
    if (target) stmts.push(env.DB.prepare('INSERT INTO links (email_id, idx, url) VALUES (?, ?, ?)').bind(b.id, idx, target));
  });
  // Hits that arrived before registration finished but within the prefetch window are machines.
  stmts.push(
    env.DB.prepare(
      `UPDATE events SET verdict = 'bot', reason = CASE type WHEN 'open' THEN 'Loaded within seconds of sending (prefetch)' ELSE 'Link checked right after sending (scanner)' END
       WHERE email_id = ? AND verdict = 'human' AND ((type = 'open' AND at < ?) OR (type = 'click' AND at < ?))`,
    ).bind(b.id, sentAt + OPEN_PREFETCH_MS, sentAt + CLICK_SCAN_MS),
  );
  await env.DB.batch(stmts);
  return json({ ok: true, id: b.id, sentAt });
}

const AGG = `
  SELECT email_id,
    SUM(type = 'open' AND final = 'human') AS opens,
    MIN(CASE WHEN type = 'open' AND final = 'human' THEN at END) AS first_open,
    MAX(CASE WHEN type = 'open' AND final = 'human' THEN at END) AS last_open,
    SUM(type = 'click' AND final = 'human') AS clicks,
    SUM(final <> 'human') AS filtered
  FROM events_v GROUP BY email_id`;

function shapeEmail(r) {
  return {
    id: r.id,
    subject: r.subject,
    recipients: safeJson(r.recipients, []),
    sentAt: r.sent_at,
    trackLinks: !!r.track_links,
    opens: r.opens || 0,
    firstOpen: r.first_open ?? null,
    lastOpen: r.last_open ?? null,
    clicks: r.clicks || 0,
    filtered: r.filtered || 0,
  };
}

async function listEmails(env, q) {
  const limit = clamp(int(q.get('limit'), 50), 1, 500);
  const offset = Math.max(0, int(q.get('offset'), 0));
  const search = (q.get('q') || '').trim().slice(0, 200);
  const status = ['opened', 'unopened'].includes(q.get('status')) ? q.get('status') : 'all';
  const like = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const { results } = await env.DB.prepare(
    `SELECT e.*, a.opens, a.first_open, a.last_open, a.clicks, a.filtered, COUNT(*) OVER () AS total
     FROM emails e LEFT JOIN (${AGG}) a ON a.email_id = e.id
     WHERE (?1 = '' OR e.subject LIKE ?2 ESCAPE '\\' OR e.recipients LIKE ?2 ESCAPE '\\')
       AND (?3 = 'all' OR (?3 = 'opened' AND COALESCE(a.opens, 0) > 0) OR (?3 = 'unopened' AND COALESCE(a.opens, 0) = 0))
     ORDER BY e.sent_at DESC LIMIT ?4 OFFSET ?5`,
  ).bind(search, like, status, limit, offset).all();
  return json({ emails: results.map(shapeEmail), total: results[0]?.total ?? 0 });
}

async function getEmail(env, id) {
  if (!ID_RE.test(id)) return json({ error: 'Invalid id' }, 400);
  const [emailRes, eventsRes, linksRes] = await env.DB.batch([
    env.DB.prepare(`SELECT e.*, a.opens, a.first_open, a.last_open, a.clicks, a.filtered
      FROM emails e LEFT JOIN (${AGG}) a ON a.email_id = e.id WHERE e.id = ?`).bind(id),
    env.DB.prepare(`SELECT id, type, link_idx, at, source, country, city, verdict, reason, final
      FROM events_v WHERE email_id = ? ORDER BY at DESC LIMIT 500`).bind(id),
    env.DB.prepare('SELECT idx, url FROM links WHERE email_id = ? ORDER BY idx').bind(id),
  ]);
  const row = emailRes.results[0];
  if (!row) return json({ error: 'Not found' }, 404);
  const links = Object.fromEntries(linksRes.results.map((l) => [l.idx, l.url]));
  return json({
    email: shapeEmail(row),
    links: linksRes.results,
    events: eventsRes.results.map((v) => ({
      id: v.id,
      type: v.type,
      at: v.at,
      linkIdx: v.link_idx,
      url: v.link_idx == null ? null : links[v.link_idx] ?? null,
      source: v.source,
      country: v.country,
      city: v.city,
      verdict: v.final,
      reason: v.final === 'self' ? 'You viewed this email yourself' : v.reason,
    })),
  });
}

async function deleteEmail(env, id) {
  if (!ID_RE.test(id)) return json({ error: 'Invalid id' }, 400);
  await env.DB.batch(
    ['events', 'links', 'self_views'].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE email_id = ?`).bind(id))
      .concat(env.DB.prepare('DELETE FROM emails WHERE id = ?').bind(id)),
  );
  return json({ ok: true });
}

async function selfViews(request, env) {
  const b = await request.json().catch(() => null);
  const ids = [...new Set(Array.isArray(b?.ids) ? b.ids : [])].filter((x) => typeof x === 'string' && ID_RE.test(x)).slice(0, 50);
  if (!ids.length) return json({ ok: true, count: 0 });
  const now = Date.now();
  await env.DB.batch(ids.map((x) => env.DB.prepare('INSERT INTO self_views (email_id, at) VALUES (?, ?)').bind(x, now)));
  return json({ ok: true, count: ids.length });
}

async function newEvents(env, q) {
  const now = Date.now();
  const since = Math.max(0, int(q.get('since'), 0));
  const until = Math.min(int(q.get('until'), now), now);
  const { results } = await env.DB.prepare(
    `SELECT v.id, v.email_id, v.type, v.link_idx, v.at, v.source, v.country, v.city, e.subject, e.recipients, l.url
     FROM events_v v JOIN emails e ON e.id = v.email_id
     LEFT JOIN links l ON l.email_id = v.email_id AND l.idx = v.link_idx
     WHERE v.at > ? AND v.at <= ? AND v.final = 'human' ORDER BY v.at ASC LIMIT ${EVENTS_PAGE}`,
  ).bind(since, until).all();
  return json({
    cursor: results.length === EVENTS_PAGE ? results[results.length - 1].at : until,
    events: results.map((v) => ({
      id: v.id,
      emailId: v.email_id,
      type: v.type,
      at: v.at,
      url: v.url ?? null,
      source: v.source,
      country: v.country,
      city: v.city,
      subject: v.subject,
      recipients: safeJson(v.recipients, []),
    })),
  });
}

async function analytics(env, q) {
  const days = clamp(int(q.get('days'), 90), 1, 365);
  const from = Date.now() - days * 86400000;
  const [opensRes, emailsRes] = await env.DB.batch([
    env.DB.prepare(`SELECT v.at FROM events_v v JOIN emails e ON e.id = v.email_id
      WHERE v.type = 'open' AND v.final = 'human' AND v.at > ? ORDER BY v.at DESC LIMIT 20000`).bind(from),
    env.DB.prepare(`SELECT e.id, e.sent_at,
        MIN(CASE WHEN v.type = 'open' AND v.final = 'human' THEN v.at END) AS first_open,
        SUM(CASE WHEN v.type = 'click' AND v.final = 'human' THEN 1 ELSE 0 END) AS clicks,
        SUM(CASE WHEN v.final IN ('bot', 'self') THEN 1 ELSE 0 END) AS filtered
      FROM emails e LEFT JOIN events_v v ON v.email_id = e.id
      WHERE e.sent_at > ? GROUP BY e.id`).bind(from),
  ]);
  return json({
    days,
    opens: opensRes.results.map((r) => r.at),
    emails: emailsRes.results.map((r) => ({ sentAt: r.sent_at, firstOpen: r.first_open ?? null, clicks: r.clicks || 0, filtered: r.filtered || 0 })),
  });
}

// ---------- helpers ----------

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS },
  });
}

function httpUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function interstitial(target) {
  const host = escapeHtml(new URL(target).host);
  const href = escapeHtml(target);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Continue to ${host}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#f6f7fb;color:#1f2330;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;padding:32px;border-radius:14px;box-shadow:0 4px 24px rgba(0,0,0,.08);max-width:480px}
a.btn{display:inline-block;margin-top:12px;background:#4f46e5;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none}
code{word-break:break-all;color:#555}</style></head>
<body><main><h1 style="font-size:20px;margin:0 0 8px">You are leaving this email</h1>
<p>This link points to <strong>${host}</strong>:</p><p><code>${href}</code></p>
<a class="btn" href="${href}" rel="noreferrer noopener">Continue</a></main></body></html>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function safeEqual(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a.charCodeAt(i) || 0) ^ b.charCodeAt(i);
  return diff === 0;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function int(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}
