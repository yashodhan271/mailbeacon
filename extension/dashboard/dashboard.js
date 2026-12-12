import { Api } from '../lib/api.js';
import { RECEIPT_LABEL, TICK_SVG, escapeHtml, receipt, formatDate, formatDuration, pct, recipientsLabel, timeAgo } from '../lib/format.js';
import { DEFAULTS, getSettings, normalizeServerUrl, saveSettings, usesOwnServer } from '../lib/settings.js';

const $ = (id) => document.getElementById(id);
const PAGE = 50;
const VIEWS = ['emails', 'insights', 'settings'];
let welcome = false;
const PROXIED = new Set(['Gmail', 'Yahoo Mail', 'Apple Mail']);
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const ICON_OPEN = '<svg viewBox="0 0 24 24"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const ICON_CLICK = '<svg viewBox="0 0 24 24"><path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/></svg>';

let settings = { ...DEFAULTS };
const list = { q: '', status: 'all', offset: 0, items: [], total: 0, seq: 0 };
let drawerId = null;
let drawerData = null;
let showAllEvents = false;

const errorBox = (err) => `<div class="error-box">${escapeHtml(err.message || err)}</div>`;
const WELCOME =
  '<div class="welcome"><b>You\'re all set — MailBeacon is already tracking.</b> Open Gmail (reload it if it was open), write an email and send it as usual. ' +
  'The <b>✓✓</b> button next to Send turns tracking on/off per email. You\'ll get a notification when it\'s opened.</div>';

// ---------- routing ----------

function route() {
  const hash = location.hash.slice(1);
  const emailMatch = hash.match(/^email=(.+)$/);
  if (hash === 'welcome') welcome = true;
  const view = emailMatch ? 'emails' : VIEWS.includes(hash) ? hash : 'emails';
  for (const v of VIEWS) $(`view-${v}`).hidden = v !== view;
  document.querySelectorAll('.sidebar nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === view));
  if (view === 'emails' && !list.items.length) loadEmails(true);
  if (view === 'insights') loadInsights();
  if (emailMatch) openDrawer(decodeURIComponent(emailMatch[1]));
  else closeDrawer(false);
}
window.addEventListener('hashchange', route);

// ---------- connection status ----------

async function checkConnection() {
  const el = $('connStatus');
  const own = usesOwnServer(settings);
  try {
    await Api.health();
    el.textContent = own ? 'Own server · live' : 'Plug & play · live';
    el.className = 'status ok';
  } catch (err) {
    el.textContent = err.status === 401 ? 'API key rejected' : own ? 'Server unreachable' : 'Relay unreachable — retrying';
    el.className = 'status bad';
  }
}

// ---------- emails ----------

async function loadEmails(reset) {
  const seq = ++list.seq;
  if (reset) list.offset = 0;
  $('emailsNotice').innerHTML = welcome ? WELCOME : '';
  try {
    const res = await Api.listEmails({ q: list.q, status: list.status, limit: PAGE, offset: list.offset });
    if (seq !== list.seq) return; // a newer search superseded this one
    list.items = reset ? res.emails : list.items.concat(res.emails);
    list.total = res.total;
    renderEmails();
  } catch (err) {
    if (seq === list.seq) $('emailsNotice').innerHTML = errorBox(err);
  }
}

function renderEmails() {
  $('emailRows').innerHTML = list.items
    .map((e) => {
      const r = receipt(e);
      return `<tr data-id="${escapeHtml(e.id)}">
        <td><span class="tick ${r}" title="${RECEIPT_LABEL[r]}">${TICK_SVG(r !== 'sent')}</span></td>
        <td class="subject">${escapeHtml(e.subject || '(no subject)')}</td>
        <td class="to" title="${escapeHtml(e.recipients.map((r) => r.email).join(', '))}">${escapeHtml(recipientsLabel(e.recipients, 2))}</td>
        <td title="${escapeHtml(formatDate(e.sentAt))}">${escapeHtml(timeAgo(e.sentAt))}</td>
        <td class="num">${e.opens ? `<span class="pill success">${e.opens}</span>` : '<span class="muted">0</span>'}</td>
        <td>${e.lastOpen ? `<span title="${escapeHtml(formatDate(e.lastOpen))}">${escapeHtml(timeAgo(e.lastOpen))}</span>` : '<span class="muted">—</span>'}</td>
        <td class="num col-clicks">${e.clicks ? `<span class="pill accent">${e.clicks}</span>` : '<span class="muted">0</span>'}</td>
      </tr>`;
    })
    .join('');
  const empty = $('emailsEmpty');
  empty.hidden = list.items.length > 0;
  empty.innerHTML =
    list.q || list.status !== 'all'
      ? 'No emails match this filter.'
      : 'No tracked emails yet.<br>Open Gmail and send an email — look for the <b>✓✓</b> button next to <b>Send</b>.';
  $('moreBtn').hidden = list.items.length >= list.total;
  $('emailsSub').textContent = list.total ? `${list.total} tracked email${list.total === 1 ? '' : 's'}` : 'Every email you send with tracking on.';
}

$('emailRows').addEventListener('click', (ev) => {
  const id = ev.target.closest('tr[data-id]')?.dataset.id;
  if (id) location.hash = `email=${encodeURIComponent(id)}`;
});
$('moreBtn').onclick = () => {
  list.offset = list.items.length;
  loadEmails(false);
};
$('refreshBtn').onclick = () => {
  chrome.runtime.sendMessage({ type: 'refresh' }).catch(() => {});
  loadEmails(true);
};
let searchTimer;
$('search').addEventListener('input', (ev) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    list.q = ev.target.value.trim();
    loadEmails(true);
  }, 250);
});
document.querySelector('.segmented').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-status]');
  if (!btn) return;
  document.querySelectorAll('.segmented button').forEach((b) => b.classList.toggle('active', b === btn));
  list.status = btn.dataset.status;
  loadEmails(true);
});

$('exportBtn').onclick = async () => {
  const btn = $('exportBtn');
  btn.disabled = true;
  try {
    const rows = [];
    for (let offset = 0; ; offset += 500) {
      const res = await Api.listEmails({ q: list.q, status: list.status, limit: 500, offset });
      rows.push(...res.emails);
      if (rows.length >= res.total || !res.emails.length) break;
    }
    const iso = (ms) => (ms ? new Date(ms).toISOString() : '');
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = [
      ['Subject', 'Recipients', 'Sent', 'Opens', 'First opened', 'Last opened', 'Link clicks', 'Filtered (bots/self)'],
      ...rows.map((e) => [e.subject, e.recipients.map((r) => r.email).join('; '), iso(e.sentAt), e.opens, iso(e.firstOpen), iso(e.lastOpen), e.clicks, e.filtered]),
    ]
      .map((r) => r.map(cell).join(','))
      .join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv' }));
    a.download = `mailbeacon-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  } catch (err) {
    $('emailsNotice').innerHTML = errorBox(err);
  } finally {
    btn.disabled = false;
  }
};

// ---------- detail drawer ----------

async function openDrawer(id) {
  drawerId = id;
  showAllEvents = settings.showFiltered;
  $('drawer').hidden = false;
  $('drawerBackdrop').hidden = false;
  $('dSubject').textContent = 'Loading…';
  $('dMeta').textContent = '';
  $('dTimeline').innerHTML = '';
  $('dLinksWrap').hidden = true;
  try {
    const data = await Api.getEmail(id);
    if (drawerId !== id) return;
    drawerData = data;
    renderDrawer();
  } catch (err) {
    if (drawerId !== id) return;
    $('dSubject').textContent = err.status === 404 ? 'Email not found' : 'Could not load email';
    $('dMeta').textContent = err.message;
  }
}

function renderDrawer() {
  const { email, events, links } = drawerData;
  $('dSubject').textContent = email.subject || '(no subject)';
  $('dMeta').textContent = `To ${email.recipients.map((r) => (r.name ? `${r.name} <${r.email}>` : r.email)).join(', ') || 'unknown'} · sent ${formatDate(email.sentAt)}`;
  $('dOpens').textContent = email.opens;
  $('dFirst').textContent = email.firstOpen ? formatDuration(email.firstOpen - email.sentAt) + ' later' : '—';
  $('dClicks').textContent = email.clicks;

  const filtered = events.filter((e) => e.verdict !== 'human').length;
  const shown = showAllEvents ? events : events.filter((e) => e.verdict === 'human');
  const items = shown.map((e) => {
    const human = e.verdict === 'human';
    const isOpen = e.type === 'open';
    const place = !PROXIED.has(e.source) && e.city ? ` · ${e.city}${e.country ? `, ${e.country}` : ''}` : '';
    const title = isOpen ? `Opened${e.source && e.source !== 'Other' ? ` via ${e.source}` : ''}` : 'Clicked a link';
    const tag = human ? '' : ` <span class="pill ${e.verdict === 'self' ? 'accent' : 'warning'}">${e.verdict === 'self' ? 'You' : 'Filtered'}</span>`;
    return `<li>
      <span class="dot ${human ? (isOpen ? '' : 'click') : 'filtered'}">${isOpen ? ICON_OPEN : ICON_CLICK}</span>
      <div>
        <div class="title">${escapeHtml(title)}${tag}</div>
        ${!isOpen && e.url ? `<div class="sub url">${escapeHtml(e.url)}</div>` : ''}
        <div class="sub">${escapeHtml(formatDate(e.at))} · ${escapeHtml(timeAgo(e.at))}${escapeHtml(place)}</div>
        ${human ? '' : `<div class="sub">${escapeHtml(e.reason || '')}</div>`}
      </div></li>`;
  });
  if (!shown.length) items.push('<li class="empty" style="display:block">No opens yet. You\'ll get a notification the moment it happens.</li>');
  if (filtered) {
    items.push(`<li style="display:block" class="small muted">${filtered} automated or self view${filtered === 1 ? '' : 's'} ${
      showAllEvents ? 'shown' : 'hidden'
    } · <a href="#" id="toggleFiltered">${showAllEvents ? 'Hide' : 'Show'}</a></li>`);
  }
  $('dTimeline').innerHTML = items.join('');
  $('toggleFiltered')?.addEventListener('click', (ev) => {
    ev.preventDefault();
    showAllEvents = !showAllEvents;
    renderDrawer();
  });

  const clicksByIdx = {};
  for (const e of events) if (e.type === 'click' && e.verdict === 'human') clicksByIdx[e.linkIdx] = (clicksByIdx[e.linkIdx] || 0) + 1;
  $('dLinksWrap').hidden = !links.length;
  $('dLinks').innerHTML = links
    .map((l) => `<li><a href="${escapeHtml(l.url)}" target="_blank" rel="noreferrer">${escapeHtml(l.url)}</a><span class="pill ${clicksByIdx[l.idx] ? 'accent' : ''}">${clicksByIdx[l.idx] || 0} clicks</span></li>`)
    .join('');
}

function closeDrawer(updateHash = true) {
  drawerId = null;
  drawerData = null;
  $('drawer').hidden = true;
  $('drawerBackdrop').hidden = true;
  if (updateHash && location.hash.startsWith('#email=')) history.replaceState(null, '', '#emails');
}
$('dClose').onclick = () => closeDrawer();
$('drawerBackdrop').onclick = () => closeDrawer();
document.addEventListener('keydown', (e) => e.key === 'Escape' && !$('drawer').hidden && closeDrawer());
$('dDelete').onclick = async () => {
  if (!drawerId || !confirm('Delete all tracking data for this email? This cannot be undone.')) return;
  const id = drawerId;
  try {
    await Api.deleteEmail(id);
    list.items = list.items.filter((e) => e.id !== id);
    list.total = Math.max(0, list.total - 1);
    renderEmails();
    closeDrawer();
    chrome.runtime.sendMessage({ type: 'refresh' }).catch(() => {});
  } catch (err) {
    alert(err.message);
  }
};

// ---------- insights ----------

async function loadInsights() {
  $('insightsNotice').innerHTML = '';
  try {
    renderInsights(await Api.analytics(Number($('period').value)));
  } catch (err) {
    $('insightsNotice').innerHTML = errorBox(err);
  }
}
$('period').onchange = loadInsights;

function renderInsights({ opens, emails }) {
  const opened = emails.filter((e) => e.firstOpen != null);
  const delays = opened.map((e) => Math.max(0, e.firstOpen - e.sentAt)).sort((a, b) => a - b);
  const median = delays.length ? delays[Math.floor(delays.length / 2)] : null;
  $('iSent').textContent = emails.length;
  $('iRate').textContent = pct(opened.length, emails.length);
  $('iTto').textContent = formatDuration(median);
  $('iCtr').textContent = pct(emails.filter((e) => e.clicks > 0).length, emails.length);
  $('iFiltered').textContent = emails.reduce((n, e) => n + e.filtered, 0);

  // weekday × hour heatmap (Monday first, local time)
  const grid = Array.from({ length: 7 }, () => new Array(24).fill(0));
  for (const at of opens) {
    const d = new Date(at);
    grid[(d.getDay() + 6) % 7][d.getHours()]++;
  }
  const max = Math.max(1, ...grid.flat());
  const hourLabel = (h) => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' });
  let html = '<span></span>';
  for (let h = 0; h < 24; h++) html += `<span class="hr">${h % 3 === 0 ? escapeHtml(hourLabel(h).replace(/\s/g, '')) : ''}</span>`;
  grid.forEach((row, d) => {
    html += `<span class="lbl">${DAYS[d]}</span>`;
    row.forEach((n, h) => {
      const mix = n ? Math.round(15 + (n / max) * 85) : 0;
      const bg = n ? ` style="background:color-mix(in srgb, var(--accent) ${mix}%, var(--surface-2))"` : '';
      html += `<span class="cell" title="${DAY_NAMES[d]} ${escapeHtml(hourLabel(h))}: ${n} open${n === 1 ? '' : 's'}"${bg}></span>`;
    });
  });
  $('heatmap').innerHTML = html;

  const MIN_OPENS = 10;
  if (opens.length < MIN_OPENS) {
    $('bestTime').innerHTML = `Best-time-to-send recommendations unlock after <b>${MIN_OPENS} real opens</b> (you have ${opens.length}). Keep sending!`;
  } else {
    // Peak 2-hour window, then recommend sending an hour before it lands.
    let best = { score: -1, d: 0, h: 0 };
    for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h++) {
      const score = grid[d][h] + grid[(d + (h === 23 ? 1 : 0)) % 7][(h + 1) % 24];
      if (score > best.score) best = { score, d, h };
    }
    const sendAt = new Date(2000, 0, 3 + best.d, best.h - 1); // Jan 3 2000 was a Monday
    const dayTotals = grid.map((r) => r.reduce((a, b) => a + b, 0));
    const topDay = dayTotals.indexOf(Math.max(...dayTotals));
    $('bestTime').innerHTML = `Best time to send: <b>${DAY_NAMES[(sendAt.getDay() + 6) % 7]} around ${escapeHtml(hourLabel(sendAt.getHours()))}</b>. 
      Your recipients read most between ${escapeHtml(hourLabel(best.h))} and ${escapeHtml(hourLabel((best.h + 2) % 24))} on ${DAY_NAMES[best.d]}s,
      and <b>${DAY_NAMES[topDay]}</b> is your strongest day overall.`;
  }

  const buckets = [
    ['< 1 hour', (ms) => ms < 3600000],
    ['1–6 hours', (ms) => ms < 21600000],
    ['6–24 hours', (ms) => ms < 86400000],
    ['1–3 days', (ms) => ms < 259200000],
    ['3+ days', () => true],
  ];
  const counts = buckets.map(() => 0);
  for (const ms of delays) counts[buckets.findIndex(([, test]) => test(ms))]++;
  const rows = buckets.map(([label], i) => [label, counts[i]]);
  rows.push(['Not opened', emails.length - opened.length]);
  const total = Math.max(1, emails.length);
  $('ttoBars').innerHTML = rows
    .map(([label, n]) => `<div class="bar-row"><span>${label}</span><div class="bar"><i style="width:${(n / total) * 100}%"></i></div><span class="num">${n}</span></div>`)
    .join('');
}

// ---------- settings ----------

function fillSettings() {
  const own = usesOwnServer(settings);
  document.body.classList.toggle('relay', !own);
  $('modeRelay').classList.toggle('active', !own);
  $('modeOwn').classList.toggle('active', own);
  $('relayPill').textContent = own ? 'Off' : 'Active';
  $('relayPill').className = `pill ${own ? '' : 'success'}`;
  $('ownPill').textContent = own ? 'Active' : 'Optional';
  $('ownPill').className = `pill ${own ? 'success' : ''}`;
  $('serverUrl').value = settings.serverUrl;
  $('apiKey').value = settings.apiKey;
  $('guide').open = own;
  $('disconnectBtn').hidden = !own;
  document.querySelectorAll('[data-setting]').forEach((input) => {
    const v = settings[input.dataset.setting];
    if (input.type === 'checkbox') input.checked = !!v;
    else input.value = String(v);
  });
}

document.querySelectorAll('[data-setting]').forEach((input) => {
  input.addEventListener('change', async () => {
    const key = input.dataset.setting;
    const value = input.type === 'checkbox' ? input.checked : Number(input.value);
    settings[key] = value;
    await saveSettings({ [key]: value });
    $('savedNote').textContent = 'Saved.';
    setTimeout(() => ($('savedNote').textContent = ''), 1500);
    if (key === 'showFiltered' && drawerData) {
      showAllEvents = value;
      renderDrawer();
    }
  });
});

$('connForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const result = $('connResult');
  const btn = $('connectBtn');
  result.className = 'small';
  result.textContent = 'Connecting…';
  btn.disabled = true;
  try {
    const serverUrl = normalizeServerUrl($('serverUrl').value);
    const apiKey = $('apiKey').value.trim();
    if (!apiKey) throw new Error('Enter the API key printed by the setup script');
    const health = await Api.health({ serverUrl, apiKey });
    await saveSettings({ serverUrl, apiKey });
    settings = { ...settings, serverUrl, apiKey };
    fillSettings();
    result.className = 'small ok';
    result.textContent = `Connected to your server (v${health.version}). Link clicks are now tracked on new emails — reload open Gmail tabs.`;
    list.items = [];
    checkConnection();
  } catch (err) {
    result.className = 'small bad';
    result.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

$('disconnectBtn').onclick = async () => {
  if (!confirm('Switch back to plug & play? Your server keeps its data; you can reconnect any time.')) return;
  await saveSettings({ serverUrl: '', apiKey: '' });
  settings = { ...settings, serverUrl: '', apiKey: '' };
  fillSettings();
  list.items = [];
  $('connResult').textContent = '';
  checkConnection();
};

// ---------- troubleshooting ----------

$('testNotifBtn').onclick = () => chrome.runtime.sendMessage({ type: 'testNotification' }).catch(() => {});

$('diagBtn').onclick = async () => {
  const out = $('diagOut');
  const lines = [];
  const add = (level, html) => {
    lines.push(`<li><span class="${level}">${level === 'ok' ? '✔' : level === 'bad' ? '✖' : '!'}</span><div>${html}</div></li>`);
    out.innerHTML = lines.join('');
  };
  out.innerHTML = '<li><span>…</span><div>Checking…</div></li>';
  $('diagBtn').disabled = true;
  try {
    const level = await chrome.notifications.getPermissionLevel();
    if (level === 'granted') {
      add('ok', 'Chrome allows MailBeacon notifications. If the test notification doesn\'t pop up, Windows is hiding it: check <b>Settings → System → Notifications → Google Chrome</b> and turn off <b>Do not disturb / Focus</b>.');
    } else {
      add('bad', 'Notifications are blocked for MailBeacon in Chrome. Open <code>chrome://settings/content/notifications</code> and allow them.');
    }

    await chrome.runtime.sendMessage({ type: 'refresh' }).catch(() => {});
    const { lastPollOk } = await chrome.storage.local.get('lastPollOk');
    if (lastPollOk > Date.now() - 180000) add('ok', `Background checker is running (last check ${escapeHtml(timeAgo(lastPollOk))}).`);
    else add('bad', `Background checker can't reach ${usesOwnServer(settings) ? 'your server' : 'the ntfy.sh relay'}. Check your internet connection or firewall/antivirus.`);

    const { emails } = await Api.listEmails({ limit: 1 });
    const latest = emails[0];
    if (!latest) {
      add('bad', 'No email has been tracked yet, so the ✓✓ button didn\'t hook into Gmail\'s Send. Reload Gmail, check that the <b>✓✓</b> button appears next to Send and that tracking is on, then send again. If the button never shows up, Gmail\'s layout differs — report it.');
      return;
    }
    const subject = escapeHtml(latest.subject || '(no subject)');
    add('ok', `Latest tracked email: <b>“${subject}”</b>, sent ${escapeHtml(timeAgo(latest.sentAt))}.`);

    if (!usesOwnServer(settings)) {
      const res = await fetch(`https://ntfy.sh/${settings.relayTopic}/json?poll=1&since=12h`, { cache: 'no-store' });
      const msgs = (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.message === `o.${latest.id}`);
      if (!msgs.length) {
        add('warn', `Nobody has loaded the tracking image of “${subject}” yet. Either it hasn't been opened, or the recipient's app blocks images (Outlook desktop often does: click "Download pictures"). Open it on your <b>phone or another computer</b> and run the check again after a minute.`);
        return;
      }
      add('ok', `The tracking image of “${subject}” was loaded ${msgs.length}× in the last 12 hours.`);
    }

    const { events } = await Api.getEmail(latest.id);
    const human = events.filter((e) => e.verdict === 'human').length;
    const self = events.filter((e) => e.verdict === 'self').length;
    const bot = events.filter((e) => e.verdict === 'bot').length;
    if (human) add('ok', `${human} real open${human > 1 ? 's' : ''} counted. Notifications arrive about a second after an open (up to a minute if the connection to the relay dropped).`);
    if (self) add('warn', `${self} open${self > 1 ? 's were' : ' was'} ignored because ${self > 1 ? 'they' : 'it'} happened in <b>your own sending account</b> in this browser (MailBeacon treats that as you). To test, open it in the recipient's account, on your phone or in another browser.`);
    if (bot) add('warn', `${bot} automatic load${bot > 1 ? 's' : ''} ignored (image fetched seconds after sending, not a person).`);
    if (!events.length) add('warn', 'The open was seen by the relay but not processed yet — wait a minute and run the check again.');
  } catch (err) {
    add('bad', escapeHtml(err.message || String(err)));
  } finally {
    $('diagBtn').disabled = false;
  }
};

// Live-refresh the list when the background poller sees new activity.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.summary || !changes.summary.newValue) return;
  if (!$('view-emails').hidden && list.offset === 0 && !list.q && list.status === 'all') loadEmails(true);
});

(async () => {
  settings = await getSettings();
  fillSettings();
  checkConnection();
  route();
})();
