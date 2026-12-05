// Plain module (no framework): parsing and storage rules for the /remote page. Imported by the page and by node --test.
export const STORE_KEY = 'visubly.remote.pcs.v1';
export const MAX_PCS = 10;

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const TOKEN = /^[0-9a-f]{32}$/i;

/** True for 10/8, 172.16/12, 192.168/16 and names ending in .local. */
export function isLanHost(host) {
  const h = String(host || '').toLowerCase();
  const m = IPV4.exec(h);
  if (m) {
    const o = m.slice(1).map(Number);
    if (o.some((n) => n > 255)) return false;
    if (o[0] === 10) return true;
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
    return o[0] === 192 && o[1] === 168;
  }
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.local$/.test(h);
}

function pc(url, name) {
  const host = url.hostname;
  const id = `${host}:${url.port}`;
  return { id, name: (name || '').trim().slice(0, 80) || host, base: `http://${id}/`, host, port: url.port };
}

/** Text from the desktop QR: http://<host>:<port>/?token=<32 hex>&n=<name>. Returns { ok, pc, url } or { ok: false }. */
export function parseScan(text) {
  let u;
  try { u = new URL(String(text || '').trim()); } catch { return { ok: false }; }
  if (u.protocol !== 'http:' || !u.port || !isLanHost(u.hostname)) return { ok: false };
  if (!TOKEN.test(u.searchParams.get('token') || '')) return { ok: false };
  return { ok: true, pc: pc(u, u.searchParams.get('n')), url: u.href };
}

/** Typed address: 192.168.1.20:8080, optionally with http:// and a trailing slash. No token needed. */
export function parseManual(input) {
  let s = String(input || '').trim();
  if (/^https:\/\//i.test(s)) return { ok: false };
  s = s.replace(/^http:\/\//i, '').replace(/[/?#].*$/, '');
  if (!/^[^\s:@]+:\d{1,5}$/.test(s)) return { ok: false };
  let u;
  try { u = new URL(`http://${s}/`); } catch { return { ok: false }; }
  const port = Number(u.port);
  if (!u.port || port < 1 || !isLanHost(u.hostname)) return { ok: false };
  return { ok: true, pc: pc(u, '') };
}

/** Adds or refreshes a PC: newest first, one row per id, at most MAX_PCS. Never stores a token. */
export function upsertPc(list, entry, now = new Date()) {
  const rest = (Array.isArray(list) ? list : []).filter((p) => p && p.id !== entry.id);
  const prev = (Array.isArray(list) ? list : []).find((p) => p && p.id === entry.id);
  const name = entry.name && entry.name !== entry.host ? entry.name : (prev && prev.name) || entry.name;
  const row = { id: entry.id, name, base: entry.base, lastUsed: now.toISOString() };
  return [row, ...rest].slice(0, MAX_PCS);
}

/** Reads the saved list defensively (corrupt or foreign data gives []). */
export function sanitizePcs(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const p of raw) {
    if (!p || typeof p.id !== 'string' || typeof p.base !== 'string') continue;
    const r = parseManual(p.base);
    if (!r.ok || r.pc.id !== p.id) continue;
    out.push({ id: p.id, name: String(p.name || r.pc.host).slice(0, 80), base: r.pc.base, lastUsed: String(p.lastUsed || '') });
  }
  return out.slice(0, MAX_PCS);
}

/** "5 phút trước" / "5 minutes ago". */
export function relativeTime(iso, lang, now = new Date()) {
  const t = Date.parse(iso);
  const vi = lang !== 'en';
  if (Number.isNaN(t)) return vi ? 'chưa rõ' : 'unknown';
  const s = Math.max(0, Math.round((now.getTime() - t) / 1000));
  const units = [[60, vi ? 'giây' : 'second'], [3600, vi ? 'phút' : 'minute'], [86400, vi ? 'giờ' : 'hour'], [2592000, vi ? 'ngày' : 'day'], [31536000, vi ? 'tháng' : 'month'], [Infinity, vi ? 'năm' : 'year']];
  if (s < 45) return vi ? 'vừa xong' : 'just now';
  let div = 1;
  for (let i = 0; i < units.length; i++) {
    const [limit, label] = units[i];
    if (s < limit) {
      const n = Math.max(1, Math.round(s / div));
      return vi ? `${n} ${label} trước` : `${n} ${label}${n === 1 ? '' : 's'} ago`;
    }
    div = limit;
  }
  return '';
}

/** The PC opened straight from the Home Screen icon ("Mở thẳng máy này"). */
export const DEFAULT_KEY = 'visubly.remote.default.v1';
/** When the page last opened that PC by itself: a second launch within AUTO_GAP_MS shows the list instead (PC off). */
export const AUTO_KEY = 'visubly.remote.autoAt.v1';
export const AUTO_GAP_MS = 30000;

/**
 * Launched from the Home Screen with a default PC that is still saved: returns that PC (the page counts down and
 * opens it), else null. Never twice in a row within AUTO_GAP_MS, so a PC that is off cannot trap the page in a loop.
 */
export function shouldAutoOpen({ standalone, defaultId, pcs, lastAutoAt, now = Date.now(), stay = false }) {
  if (!standalone || stay || !defaultId) return null;
  const pc = (Array.isArray(pcs) ? pcs : []).find((p) => p && p.id === defaultId);
  if (!pc) return null;
  const last = Number(lastAutoAt) || 0;
  if (last && now - last < AUTO_GAP_MS) return null;
  return pc;
}
