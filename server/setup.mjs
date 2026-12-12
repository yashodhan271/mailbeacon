#!/usr/bin/env node
// One-command deploy of the MailBeacon tracking server to your own (free) Cloudflare account.
//   cd server && npm install && npm run setup
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const DB_NAME = 'mailbeacon';
const CREDENTIALS = join(DIR, 'credentials.local.txt');

const step = (msg) => console.log(`\n\x1b[1;35m▸ ${msg}\x1b[0m`);
const fail = (msg) => {
  console.error(`\n\x1b[1;31m✖ ${msg}\x1b[0m`);
  process.exit(1);
};

/** Run wrangler; `interactive` hands the terminal over (login flow). Returns combined output. */
function wrangler(args, { interactive = false, input } = {}) {
  const cmd = `npx --no-install wrangler ${args}`;
  const res = spawnSync(cmd, {
    cwd: DIR,
    shell: true,
    encoding: 'utf8',
    input,
    stdio: interactive ? 'inherit' : ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  return { ok: res.status === 0, out };
}

if (!existsSync(join(DIR, 'node_modules', 'wrangler'))) {
  step('Installing wrangler (Cloudflare CLI)…');
  const r = spawnSync('npm install', { cwd: DIR, shell: true, stdio: 'inherit' });
  if (r.status !== 0) fail('npm install failed');
}

step('Checking Cloudflare login…');
if (!/You are logged in|associated with the email/i.test(wrangler('whoami').out)) {
  console.log('A browser window will open — sign in to (or create) your free Cloudflare account.');
  if (!wrangler('login', { interactive: true }).ok) fail('Cloudflare login failed');
}

step(`Creating D1 database "${DB_NAME}"…`);
let databaseId;
const created = wrangler(`d1 create ${DB_NAME}`);
databaseId = created.out.match(/"?database_id"?\s*[:=]\s*"([0-9a-f-]{36})"/i)?.[1];
if (!databaseId) {
  const list = wrangler('d1 list --json');
  try {
    const json = JSON.parse(list.out.slice(list.out.indexOf('[')));
    databaseId = json.find((d) => d.name === DB_NAME)?.uuid;
  } catch {
    /* fall through */
  }
  if (!databaseId) fail(`Could not create or find the D1 database:\n${created.out}`);
  console.log('Using the existing database.');
}

writeFileSync(
  join(DIR, 'wrangler.toml'),
  `name = "mailbeacon"
main = "src/worker.js"
compatibility_date = "2025-01-01"
workers_dev = true

[observability]
enabled = true

[[d1_databases]]
binding = "DB"
database_name = "${DB_NAME}"
database_id = "${databaseId}"
`,
);

step('Creating tables…');
const schema = wrangler(`d1 execute ${DB_NAME} --remote --file="${join(DIR, 'schema.sql')}"`);
if (!schema.ok) fail(`Schema migration failed:\n${schema.out}`);

step('Deploying the worker…');
const deploy = wrangler('deploy');
if (!deploy.ok) {
  if (/workers\.dev subdomain/i.test(deploy.out)) {
    fail('Your Cloudflare account has no workers.dev subdomain yet. Open https://dash.cloudflare.com → Workers & Pages once to pick one, then re-run `npm run setup`.');
  }
  fail(`Deploy failed:\n${deploy.out}`);
}
const serverUrl = deploy.out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0];
if (!serverUrl) fail(`Deployed, but could not read the worker URL from:\n${deploy.out}`);

step('Setting the API key secret…');
const previousKey = existsSync(CREDENTIALS) ? readFileSync(CREDENTIALS, 'utf8').match(/API key:\s*(\S+)/)?.[1] : undefined;
const apiKey = previousKey || randomBytes(24).toString('base64url');
const secret = wrangler('secret put API_KEY', { input: apiKey });
if (!secret.ok) fail(`Could not set the API_KEY secret:\n${secret.out}`);

writeFileSync(CREDENTIALS, `MailBeacon server\nServer URL: ${serverUrl}\nAPI key: ${apiKey}\n`);

console.log(`
\x1b[1;32m✔ Your MailBeacon server is live.\x1b[0m

  Server URL : \x1b[1m${serverUrl}\x1b[0m
  API key    : \x1b[1m${apiKey}\x1b[0m

Paste both into the extension: MailBeacon icon → Settings → Connect.
(Saved to ${CREDENTIALS} — keep it private.)
`);
