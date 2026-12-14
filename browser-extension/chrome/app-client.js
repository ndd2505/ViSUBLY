// Talks to the ViSUBLY desktop app over localhost.
export const PORTS = [47653, 47654, 47655, 47656];
const PING_TIMEOUT = 700;

export async function getToken() {
  const { token } = await chrome.storage.local.get('token');
  return token || '';
}
export async function setToken(token) {
  lastStatus = null;
  if (token) await chrome.storage.local.set({ token });
  else await chrome.storage.local.remove('token');
}

async function ping(port, token) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/ping`, {
      headers: token ? { 'X-Visubly-Token': token } : {},
      signal: AbortSignal.timeout(PING_TIMEOUT),
      cache: 'no-store',
    });
    const j = await res.json();
    if (j && j.ok && j.app === 'visubly') return { port, paired: !!j.paired };
  } catch { /* not running on this port */ }
  return null;
}

// -> { running, port, paired }
export async function probe() {
  const token = await getToken();
  const { port: saved } = await chrome.storage.local.get('port');
  if (saved) {
    const r = await ping(saved, token);
    if (r) return { running: true, ...r };
  }
  const results = await Promise.all(PORTS.filter((p) => p !== saved).map((p) => ping(p, token)));
  const hit = results.find(Boolean);
  if (hit) {
    await chrome.storage.local.set({ port: hit.port });
    return { running: true, ...hit };
  }
  return { running: false, port: null, paired: false };
}

// Probing many streams in a row: reuse one ping result for a few seconds.
let lastStatus = null;
async function cachedStatus() {
  if (lastStatus && Date.now() - lastStatus.at < 4000) return lastStatus.st;
  const st = await probe();
  lastStatus = { at: Date.now(), st };
  return st;
}

async function post(port, path, body, token, timeoutMs = 8000) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Visubly-Token': token } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let j = {};
  try { j = await res.json(); } catch { /* ignore */ }
  return { status: res.status, json: j };
}

export async function pair(code) {
  const st = await probe();
  if (!st.running) return { ok: false, error: 'Mở ViSUBLY trên máy tính trước' };
  try {
    const { status, json } = await post(st.port, '/v1/pair', { code, clientName: 'Chrome' });
    if (status === 200 && json.token) { await setToken(json.token); return { ok: true }; }
    return { ok: false, error: json.error || 'Ghép nối thất bại' };
  } catch {
    return { ok: false, error: 'Lỗi kết nối tới ViSUBLY' };
  }
}

export async function sendCapture(payload) {
  const st = await probe();
  if (!st.running) return { ok: false, code: 'not-running', error: 'Mở ViSUBLY trên máy tính trước' };
  const token = await getToken();
  if (!token || !st.paired) return { ok: false, code: 'not-paired', error: 'Chưa ghép nối với ViSUBLY' };
  try {
    const { status, json } = await post(st.port, '/v1/capture', payload, token);
    if (status === 202 && json.ok) return { ok: true, message: json.message || 'Đã gửi tới ViSUBLY' };
    if (status === 401) return { ok: false, code: 'not-paired', error: 'Chưa ghép nối với ViSUBLY' };
    return { ok: false, code: 'rejected', error: json.error || 'ViSUBLY từ chối yêu cầu' };
  } catch {
    return { ok: false, code: 'network', error: 'Lỗi mạng khi gửi tới ViSUBLY' };
  }
}

// "Tải bằng ViSUBLY" on a page that hides its video (encrypted playlist, pieces disguised as images...): ViSUBLY
// opens the page itself in hidden windows and records the page's own player (app 1.4+), so the tab can be closed.
export async function recordPage(payload) {
  const st = await probe();
  if (!st.running) return { ok: false, code: 'not-running', error: 'Mở ViSUBLY trên máy tính trước' };
  const token = await getToken();
  if (!token || !st.paired) return { ok: false, code: 'not-paired', error: 'Chưa ghép nối với ViSUBLY' };
  try {
    const { status, json } = await post(st.port, '/v1/record/page', payload, token);
    if (status === 202 && json.ok) return { ok: true, message: 'ViSUBLY đang tải video này. Bạn có thể đóng tab.' };
    if (status === 401) return { ok: false, code: 'not-paired', error: 'Chưa ghép nối với ViSUBLY' };
    if (status === 404) return { ok: false, code: 'unsupported', error: 'Cập nhật ViSUBLY lên bản mới để tải trang này' };
    return { ok: false, code: 'rejected', error: json.error || 'ViSUBLY từ chối yêu cầu' };
  } catch {
    return { ok: false, code: 'network', error: 'Lỗi mạng khi gửi tới ViSUBLY' };
  }
}

// A MEGA file or folder tab (app 1.9+): the app lists the videos of the link and downloads them itself.
export async function sendMega(payload) {
  const st = await probe();
  if (!st.running) return { ok: false, code: 'not-running', error: 'Mở ViSUBLY trên máy tính trước' };
  const token = await getToken();
  if (!token || !st.paired) return { ok: false, code: 'not-paired', error: 'Chưa ghép nối với ViSUBLY' };
  try {
    const { status, json } = await post(st.port, '/v1/mega', payload, token);
    if (status === 202 && json.ok) return { ok: true, message: 'Đã mở trong ViSUBLY: chọn video cần tải ở đó.' };
    if (status === 401) return { ok: false, code: 'not-paired', error: 'Chưa ghép nối với ViSUBLY' };
    if (status === 404) return { ok: false, code: 'unsupported', error: 'Cập nhật ViSUBLY lên bản mới để tải từ MEGA' };
    return { ok: false, code: 'rejected', error: json.error || 'ViSUBLY từ chối yêu cầu' };
  } catch {
    return { ok: false, code: 'network', error: 'Lỗi mạng khi gửi tới ViSUBLY' };
  }
}

// Asks the app to read a playlist: { ok, kind, variants, durationSec, isLive, isShort } or { ok:false, code }.
export async function probeStream(payload) {
  const st = await cachedStatus();
  if (!st.running) return { ok: false, code: 'not-running' };
  const token = await getToken();
  if (!token || !st.paired) return { ok: false, code: 'not-paired' };
  try {
    // The app queues probes (2 at a time, 30 s each), so allow for waiting in line.
    const { status, json } = await post(st.port, '/v1/probe', payload, token, 75000);
    if (status === 200 && json && json.ok) return json;
    if (status === 429) return { ok: false, code: 'rate-limited' };
    if (status === 401) { lastStatus = null; return { ok: false, code: 'not-paired' }; }
    if (status === 404) return { ok: false, code: 'unsupported' }; // app older than 1.1
    return { ok: false, code: 'failed', error: (json && json.error) || 'Không đọc được video' };
  } catch {
    lastStatus = null;
    return { ok: false, code: 'network' };
  }
}
