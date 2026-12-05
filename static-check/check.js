const $ = (id) => document.getElementById(id);
const base = '/herdr';

fetch(`${base}/healthz`)
  .then((r) => r.json())
  .then((j) => ($('http').textContent = j.ok ? 'HTTP ✓' : 'HTTP ✗'))
  .catch((e) => ($('http').textContent = `HTTP ✗ ${e}`));

const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
const ws = new WebSocket(`${proto}//${location.host}${base}/api/echo`);
const timer = setTimeout(() => ($('ws').textContent = 'WebSocket ✗（超时）'), 8000);
ws.onopen = () => ws.send('ping');
ws.onmessage = (ev) => {
  clearTimeout(timer);
  $('ws').textContent = ev.data === 'ping' ? 'WebSocket ✓' : `WebSocket ✗（收到 ${ev.data}）`;
  ws.close();
};
ws.onclose = (ev) => ($('detail').textContent = `close code: ${ev.code}`);
ws.onerror = () => {
  clearTimeout(timer);
  $('ws').textContent = 'WebSocket ✗';
};
