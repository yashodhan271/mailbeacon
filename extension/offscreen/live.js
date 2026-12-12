// MailBeacon — holds a WebSocket to your relay topic and hands every tracking-pixel hit to the background the moment
// the relay publishes it.
const topic = new URLSearchParams(location.search).get('topic');
const MAX_RETRY_MS = 60000;
let retryMs = 1000;

const wake = (message) => chrome.runtime.sendMessage({ type: 'relayHit', message }).catch(() => {}); // extension reloading

function connect() {
  const ws = new WebSocket(`wss://ntfy.sh/${encodeURIComponent(topic)}/ws`);
  ws.onopen = () => {
    retryMs = 1000;
    wake(); // catch up on hits that came in while we were disconnected
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.event === 'message') wake({ id: m.id, message: m.message });
  };
  ws.onclose = () => {
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  };
}

connect();
