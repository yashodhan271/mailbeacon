import { RECEIPT_LABEL, TICK_SVG, escapeHtml, receipt, pct, recipientsLabel, timeAgo } from '../lib/format.js';
import { getSettings, usesOwnServer } from '../lib/settings.js';

const $ = (id) => document.getElementById(id);
let own = false; // link clicks need your own server; plug & play shows total opens instead
const dashboard = (hash = '') => chrome.tabs.create({ url: chrome.runtime.getURL(`dashboard/dashboard.html${hash}`) });

$('dashBtn').onclick = () => dashboard();
$('settingsBtn').onclick = () => dashboard('#settings');
$('gmailBtn').onclick = () => chrome.tabs.create({ url: 'https://mail.google.com/' });

function render(summary) {
  const emails = summary?.emails || [];
  const weekAgo = Date.now() - 7 * 86400000;
  const recent = emails.filter((e) => e.sentAt >= weekAgo);
  $('kSent').textContent = recent.length;
  $('kRate').textContent = pct(recent.filter((e) => e.opens > 0).length, recent.length);
  $('kClicks').textContent = recent.reduce((n, e) => n + (own ? e.clicks : e.opens), 0);
  $('kClicksLabel').textContent = own ? 'Clicks (7d)' : 'Opens (7d)';

  const list = $('list');
  if (!emails.length) {
    list.innerHTML = '<li class="empty" style="display:block">No tracked emails yet. Send one from Gmail — the ✓✓ button next to Send controls tracking.</li>';
    return;
  }
  list.innerHTML = emails
    .slice(0, 10)
    .map((e) => {
      const r = receipt(e);
      const meta =
        r === 'read'
          ? `Opened ${e.opens}× · ${timeAgo(e.lastOpen)}${e.clicks ? ` · ${e.clicks} click${e.clicks > 1 ? 's' : ''}` : ''}`
          : `Delivered ${timeAgo(e.sentAt)} · not opened`;
      return `<li data-id="${escapeHtml(e.id)}">
        <span class="tick ${r}" title="${RECEIPT_LABEL[r]}">${TICK_SVG(r !== 'sent')}</span>
        <div><div class="subject">${escapeHtml(e.subject || '(no subject)')}</div>
        <div class="meta">${escapeHtml(recipientsLabel(e.recipients))} · ${escapeHtml(meta)}</div></div></li>`;
    })
    .join('');
}

$('list').addEventListener('click', (ev) => {
  const id = ev.target.closest('li[data-id]')?.dataset.id;
  if (id) dashboard(`#email=${encodeURIComponent(id)}`);
});

async function init() {
  own = usesOwnServer(await getSettings());
  await chrome.storage.local.set({ unseen: 0 });
  const { summary } = await chrome.storage.local.get('summary');
  render(summary);
  await chrome.runtime.sendMessage({ type: 'refresh' }).catch(() => null);
  const { lastPollOk } = await chrome.storage.local.get('lastPollOk');
  const live = lastPollOk > Date.now() - 120000;
  $('status').textContent = live ? (own ? 'Own server · live' : 'Tracking live') : 'Offline — retrying';
  $('status').className = `status ${live ? 'ok' : 'bad'}`;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.summary) render(changes.summary.newValue);
});

init();
