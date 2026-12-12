const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const UNITS = [
  ['year', 31536000000],
  ['month', 2592000000],
  ['week', 604800000],
  ['day', 86400000],
  ['hour', 3600000],
  ['minute', 60000],
];

export function timeAgo(ms, now = Date.now()) {
  if (!ms) return '';
  const diff = ms - now;
  for (const [unit, size] of UNITS) if (Math.abs(diff) >= size) return rtf.format(Math.round(diff / size), unit);
  return 'just now';
}

export function formatDate(ms) {
  if (!ms) return '';
  return new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function formatDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const m = Math.round(ms / 60000);
  if (m < 1) return '< 1 min';
  if (m < 60) return `${m} min`;
  const h = ms / 3600000;
  if (h < 24) return `${h.toFixed(h < 10 ? 1 : 0)} h`;
  return `${(h / 24).toFixed(1)} days`;
}

export function recipientsLabel(recipients, max = 1) {
  if (!recipients?.length) return 'your recipient';
  const names = recipients.map((r) => r.name || r.email);
  const shown = names.slice(0, max).join(', ');
  return names.length > max ? `${shown} +${names.length - max}` : shown;
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function pct(part, total) {
  return total ? `${Math.round((part / total) * 100)}%` : '—';
}

/**
 * WhatsApp-style receipt: 'sent' ✓ (still sending / not synced yet) → 'delivered' grey ✓✓ (Gmail sent it; an
 * email is only recorded once Gmail closes the compose after a successful send) → 'read' blue ✓✓ (a real open).
 */
export function receipt(e) {
  if (!e) return 'sent';
  return e.opens > 0 ? 'read' : 'delivered';
}

export const RECEIPT_LABEL = { sent: 'Sending…', delivered: 'Delivered · not opened yet', read: 'Read' };

export const TICK_SVG = (double) =>
  `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${
    double ? '<path d="M1.5 12.5 6 17l9.5-9.5"/><path d="m11 16 1 1 9.5-9.5"/>' : '<path d="M4 12.5 8.5 17 18 7.5"/>'
  }</svg>`;
