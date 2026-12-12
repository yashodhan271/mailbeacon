// End-to-end tests of the worker against a real SQLite database (node:sqlite) behind a D1-compatible shim.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, test } from 'node:test';
import worker, { classify } from '../src/worker.js';

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const KEY = 'test-key-123';
const BASE = 'https://mb.example.workers.dev';
const GMAIL_UA = 'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)';
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

function d1(db) {
  const stmt = (sql) => {
    let args = [];
    const s = {
      bind: (...a) => ((args = a), s),
      first: async () => db.prepare(sql).get(...args) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      run: async () => (db.prepare(sql).run(...args), { success: true }),
      isSelect: /^\s*SELECT/i.test(sql),
    };
    return s;
  };
  return {
    prepare: stmt,
    batch: async (stmts) => {
      const out = [];
      for (const s of stmts) out.push(s.isSelect ? await s.all() : await s.run());
      return out;
    },
  };
}

let env;
beforeEach(() => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  env = { DB: d1(db), API_KEY: KEY };
});

async function call(path, { method = 'GET', body, auth = true, ua = CHROME_UA, cf = {}, ip = '203.0.113.7' } = {}) {
  const headers = { 'user-agent': ua, 'cf-connecting-ip': ip };
  if (auth) headers.authorization = `Bearer ${auth === true ? KEY : auth}`;
  if (body) headers['content-type'] = 'application/json';
  const req = new Request(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  Object.defineProperty(req, 'cf', { value: cf });
  const pending = [];
  const res = await worker.fetch(req, env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  return res;
}
const jsonOf = async (path, opts) => (await call(path, opts)).json();

async function register(id, { agoMs = 60000, links = [], subject = 'Proposal Q3' } = {}) {
  const now = Date.now();
  const res = await call('/api/emails', {
    method: 'POST',
    body: { id, subject, recipients: [{ email: 'jane@acme.com', name: 'Jane' }], sentAt: now - agoMs, now, links },
  });
  assert.equal(res.status, 200);
}

describe('api auth', () => {
  test('rejects missing or wrong key, accepts the right one', async () => {
    assert.equal((await call('/api/health', { auth: false })).status, 401);
    const bad = await call('/api/health', { auth: 'wrong-key-123' });
    assert.equal(bad.status, 401);
    const ok = await jsonOf('/api/health');
    assert.equal(ok.ok, true);
  });

  test('CORS preflight succeeds without auth', async () => {
    const res = await call('/api/emails', { method: 'OPTIONS', auth: false });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
  });
});

describe('filling in missing details', () => {
  test('PATCH fills an empty subject and recipients but never overwrites', async () => {
    const now = Date.now();
    await call('/api/emails', { method: 'POST', body: { id: 'email00030', subject: '', recipients: [], sentAt: now, now } });
    const fill = (body) => call('/api/emails/email00030', { method: 'PATCH', body });
    assert.equal((await fill({ subject: 'email testing', recipients: [{ email: 'jane@acme.com', name: 'Jane' }] })).status, 200);
    await fill({ subject: 'other', recipients: [{ email: 'x@y.com' }] });
    const { email } = await jsonOf('/api/emails/email00030');
    assert.equal(email.subject, 'email testing');
    assert.deepEqual(email.recipients, [{ email: 'jane@acme.com', name: 'Jane' }]);
  });
});

describe('opens', () => {
  test('Gmail proxy open counts as a human open and pixel is an uncached gif', async () => {
    await register('email00001');
    const res = await call('/p/email00001.gif', { auth: false, ua: GMAIL_UA, cf: { asn: 15169, asOrganization: 'Google LLC' } });
    assert.equal(res.headers.get('content-type'), 'image/gif');
    assert.match(res.headers.get('cache-control'), /no-store/);
    const { email, events } = await jsonOf('/api/emails/email00001');
    assert.equal(email.opens, 1);
    assert.equal(events[0].source, 'Gmail');
    assert.equal(events[0].verdict, 'human');
  });

  test('open seconds after sending is a prefetch bot', async () => {
    await register('email00002', { agoMs: 500 });
    await call('/p/email00002.gif', { auth: false, ua: CHROME_UA });
    const { email, events } = await jsonOf('/api/emails/email00002');
    assert.equal(email.opens, 0);
    assert.equal(events[0].verdict, 'bot');
  });

  test('open that arrives before registration is reclassified as prefetch', async () => {
    await call('/p/email00003.gif', { auth: false, ua: GMAIL_UA });
    await register('email00003', { agoMs: 1000 });
    const { email } = await jsonOf('/api/emails/email00003');
    assert.equal(email.opens, 0);
    assert.equal(email.filtered, 1);
  });

  test('sender viewing their own email is marked self, in either order', async () => {
    await register('email00004');
    await call('/p/email00004.gif', { auth: false, ua: GMAIL_UA });
    await call('/api/self-views', { method: 'POST', body: { ids: ['email00004', 'bad id!'] } });
    await call('/p/email00004.gif', { auth: false, ua: GMAIL_UA });
    const { email, events } = await jsonOf('/api/emails/email00004');
    assert.equal(email.opens, 0);
    assert.deepEqual(events.map((e) => e.verdict), ['self', 'self']);
  });

  test('Apple Mail Privacy Protection preload is filtered', async () => {
    await register('email00005');
    await call('/p/email00005.gif', { auth: false, ua: 'Mozilla/5.0', cf: { asn: 714, asOrganization: 'Apple Inc.' } });
    assert.equal((await jsonOf('/api/emails/email00005')).email.opens, 0);
  });

  test('invalid ids still get a pixel but are not recorded', async () => {
    const res = await call('/p/x.gif', { auth: false });
    assert.equal(res.status, 200);
    assert.equal((await jsonOf('/api/emails')).total, 0);
  });
});

describe('clicks', () => {
  test('registered link redirects and records a human click', async () => {
    await register('email00010', { links: ['https://acme.com/pricing', 'javascript:alert(1)'] });
    const res = await call('/l/email00010/0', { auth: false });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), 'https://acme.com/pricing');
    assert.equal((await jsonOf('/api/emails/email00010')).email.clicks, 1);
    // the non-http link was never stored, so it is not redirectable
    assert.equal((await call('/l/email00010/1', { auth: false })).status, 404);
  });

  test('several links fetched at once from one IP are a link scanner', async () => {
    await register('email00011', { links: ['https://a.com/', 'https://b.com/'] });
    await call('/l/email00011/0', { auth: false });
    await call('/l/email00011/1', { auth: false });
    const { email, events } = await jsonOf('/api/emails/email00011');
    assert.equal(email.clicks, 0);
    assert.ok(events.every((e) => e.verdict === 'bot'));
  });

  test('unregistered link shows a safe interstitial instead of an open redirect', async () => {
    const res = await call(`/l/unknown001/0?u=${encodeURIComponent('https://acme.com/"><script>')}`, { auth: false });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(!html.includes('<script>'));
    assert.match(html, /acme\.com/);
    assert.equal((await call(`/l/unknown001/0?u=${encodeURIComponent('javascript:alert(1)')}`, { auth: false })).status, 404);
  });
});

describe('listing, notifications, analytics', () => {
  test('list filters by status and search; events feed only returns human events', async () => {
    const before = Date.now() - 1;
    await register('email00020', { subject: 'Invoice 42' });
    await register('email00021', { subject: 'Hello there' });
    await call('/p/email00020.gif', { auth: false, ua: GMAIL_UA });
    await call('/p/email00021.gif', { auth: false, ua: 'Mozilla/5.0', cf: { asn: 714 } });

    const all = await jsonOf('/api/emails');
    assert.equal(all.total, 2);
    assert.deepEqual((await jsonOf('/api/emails?status=opened')).emails.map((e) => e.id), ['email00020']);
    assert.deepEqual((await jsonOf('/api/emails?status=unopened')).emails.map((e) => e.id), ['email00021']);
    assert.deepEqual((await jsonOf('/api/emails?q=invoice')).emails.map((e) => e.id), ['email00020']);
    assert.equal((await jsonOf('/api/emails?q=100%25')).total, 0);

    const feed = await jsonOf(`/api/events?since=${before}`);
    assert.deepEqual(feed.events.map((e) => [e.emailId, e.type, e.subject]), [['email00020', 'open', 'Invoice 42']]);
    assert.ok(feed.cursor >= feed.events[0].at);

    const stats = await jsonOf('/api/analytics?days=30');
    assert.equal(stats.opens.length, 1);
    assert.equal(stats.emails.length, 2);
  });

  test('delete removes the email and its events', async () => {
    await register('email00030');
    await call('/p/email00030.gif', { auth: false, ua: GMAIL_UA });
    assert.equal((await call('/api/emails/email00030', { method: 'DELETE' })).status, 200);
    assert.equal((await call('/api/emails/email00030')).status, 404);
  });
});

describe('classify', () => {
  test('recognises scanners and real clients', () => {
    assert.equal(classify({ type: 'open', ua: GMAIL_UA, asn: 15169, org: 'Google LLC', sinceSend: 60000 }).verdict, 'human');
    assert.equal(classify({ type: 'open', ua: CHROME_UA, asn: 1, org: 'Proofpoint, Inc.', sinceSend: 60000 }).verdict, 'bot');
    assert.equal(classify({ type: 'click', ua: CHROME_UA, asn: 8075, org: 'Microsoft', sinceSend: 60000 }).verdict, 'bot');
    assert.equal(classify({ type: 'open', ua: 'python-requests/2.31', asn: 1, org: 'ISP', sinceSend: 60000 }).verdict, 'bot');
    assert.equal(classify({ type: 'open', ua: '', asn: null, org: null, sinceSend: null }).verdict, 'bot');
    assert.equal(classify({ type: 'open', ua: 'Microsoft Office/16.0 (Windows NT 10.0; Microsoft Outlook 16.0)', asn: 7922, org: 'Comcast', sinceSend: 60000 }).source, 'Outlook');
  });
});
