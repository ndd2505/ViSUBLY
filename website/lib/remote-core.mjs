// Plain module (no framework): parsing and storage rules for the /remote page. Imported by the page and by node --test.
// v2 adds PCs reached over HTTPS (with their device token); v1 lists (plain http only) are read once and moved over.
export const STORE_KEY = 'visubly.remote.pcs.v2';
export const LEGACY_STORE_KEY = 'visubly.remote.pcs.v1';
export const MAX_PCS = 10;
/** Each PC has <id>.lan.visubly.duytheegg.xyz pointing at its Wi-Fi address, with its own certificate. */
export const LAN_SUFFIX = 'lan.visubly.duytheegg.xyz';
/** The PC forgets a phone it has not seen for 3 days; the page forgets that PC at the same time. */
export const IDLE_MS = 3 * 24 * 60 * 60 * 1000;

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const TOKEN = /^[0-9a-f]{32}$/i;
const DEVICE_TOKEN = /^[0-9a-f]{64}$/i;
const LAN_ID = /^[a-z2-7]{10}$/;
const SITE = /^https:\/\/visubly\.duytheegg\.xyz\/(en\/)?remote\/?$/;

const portOk = (p) => /^\d{1,5}$/.test(String(p)) && Number(p) >= 1 && Number(p) <= 65535;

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

/**
 * The part after # of the HTTPS QR (https://visubly.duytheegg.xyz/remote/#h=…): h = PC id, sp = https port,
 * t = one-time QR token, n = PC name, a/p = the PC's plain http address for the fallback. { ok, link } or { ok: false }.
 */
export function parseLink(hash) {
  const q = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  const h = q.get('h') || '';
  const sp = q.get('sp') || '';
  const t = q.get('t') || '';
  if (!LAN_ID.test(h) || !portOk(sp) || !TOKEN.test(t)) return { ok: false };
  const a = q.get('a') || '';
  const p = q.get('p') || '';
  const http = IPV4.test(a) && isLanHost(a) && portOk(p);
  const name = (q.get('n') || '').trim().slice(0, 80) || h;
  return { ok: true, link: { h, sp: String(Number(sp)), t, name, a: http ? a : '', p: http ? String(Number(p)) : '' } };
}

/** https://<h>.lan.visubly.duytheegg.xyz:<sp>/ */
export const secureOrigin = (h, sp) => `https://${h}.${LAN_SUFFIX}:${sp}`;

/**
 * Text from the desktop QR. New apps: the website link with #h=… ({ ok, link }); older apps or HTTPS not ready:
 * http://<host>:<port>/?token=<32 hex>&n=<name> ({ ok, pc, url }). Anything else: { ok: false }.
 */
export function parseScan(text) {
  let u;
  try { u = new URL(String(text || '').trim()); } catch { return { ok: false }; }
  if (SITE.test(u.origin + u.pathname)) return parseLink(u.hash);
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

/** Adds or refreshes a plain http PC: newest first, one row per id, at most MAX_PCS. Never stores a token. */
export function upsertPc(list, entry, now = new Date()) {
  const rest = (Array.isArray(list) ? list : []).filter((p) => p && p.id !== entry.id);
  const prev = (Array.isArray(list) ? list : []).find((p) => p && p.id === entry.id);
  const name = entry.name && entry.name !== entry.host ? entry.name : (prev && prev.name) || entry.name;
  const row = { id: entry.id, name, base: entry.base, lastUsed: now.toISOString() };
  return [row, ...rest].slice(0, MAX_PCS);
}

/**
 * Adds or refreshes a PC reached over HTTPS after the QR was traded for a device token. The id is the PC's own
 * (it survives a new Wi-Fi address); a plain http row for the same address is replaced.
 */
export function upsertSecure(list, { link, token, expiresAt }, now = new Date()) {
  const base = link.a && link.p ? `http://${link.a}:${link.p}/` : '';
  const httpId = base ? `${link.a}:${link.p}` : '';
  const all = Array.isArray(list) ? list : [];
  const rest = all.filter((p) => p && p.id !== link.h && (!httpId || p.id !== httpId));
  const row = {
    id: link.h, name: link.name, base, lastUsed: now.toISOString(),
    lan: { h: link.h, sp: link.sp }, token,
    expiresAt: Number(expiresAt) || now.getTime() + IDLE_MS,
  };
  return [row, ...rest].slice(0, MAX_PCS);
}

/** Opened again: newest first, and the PC's own expiry (it counts 3 days from now). */
export function touchPc(list, id, { expiresAt } = {}, now = new Date()) {
  const all = Array.isArray(list) ? list : [];
  const hit = all.find((p) => p && p.id === id);
  if (!hit) return all;
  const row = { ...hit, lastUsed: now.toISOString() };
  if (hit.token) row.expiresAt = Number(expiresAt) || now.getTime() + IDLE_MS;
  return [row, ...all.filter((p) => p !== hit)];
}

/** HTTPS PCs the phone has not used for 3 days: the PC forgot this phone, so the page forgets the PC too. */
export function pruneExpired(list, now = Date.now()) {
  return (Array.isArray(list) ? list : []).filter((p) => !p || !p.token || !(Number(p.expiresAt) <= now));
}

/** The framed Remote's address (https). */
export const frameUrl = (pc) => `${secureOrigin(pc.lan.h, pc.lan.sp)}/?token=${pc.token}`;
/** Plain http fallback (same device token: the PC sets its cookie and drops the token from the address). */
export const fallbackUrl = (pc) => (pc.base ? (pc.token ? `${pc.base}?token=${pc.token}` : pc.base) : '');

/** Reads the saved list defensively (corrupt or foreign data gives []). */
export function sanitizePcs(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const p of raw) {
    if (!p || typeof p.id !== 'string' || typeof p.base !== 'string') continue;
    if (p.lan || p.token) {
      const lan = p.lan || {};
      if (!LAN_ID.test(p.id) || lan.h !== p.id || !portOk(lan.sp) || !DEVICE_TOKEN.test(String(p.token || ''))) continue;
      const fb = p.base ? parseManual(p.base) : null;
      if (p.base && !(fb && fb.ok)) continue;
      out.push({
        id: p.id, name: String(p.name || p.id).slice(0, 80), base: fb ? fb.pc.base : '', lastUsed: String(p.lastUsed || ''),
        lan: { h: lan.h, sp: String(Number(lan.sp)) }, token: String(p.token).toLowerCase(), expiresAt: Number(p.expiresAt) || 0,
      });
      continue;
    }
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

/** "2 ngày" / "5 giờ" / "2 days" / "5 hours" until a time (never below one hour). */
export function untilText(ms, lang) {
  const vi = lang !== 'en';
  const h = Math.max(1, Math.round(Math.max(0, ms) / 3600000));
  if (h < 24) return vi ? `${h} giờ` : `${h} hour${h === 1 ? '' : 's'}`;
  const d = Math.round(h / 24);
  return vi ? `${d} ngày` : `${d} day${d === 1 ? '' : 's'}`;
}

/**
 * Safari (iOS 27) does not show a PC's Remote inside this page's frame: it blocks a public page from framing an
 * address on the home network, while it still lets the page reach the PC's API. When the frame stays empty, the page
 * opens the Remote's HTTPS address directly and remembers it for this browser (same user agent) for a week, so the
 * next opening skips the wait. A browser update (new user agent) or a week later tries the frame again.
 */
export const NOFRAME_KEY = 'visubly.remote.noframe.v1';
export const NOFRAME_MS = 7 * 24 * 60 * 60 * 1000;
export const frameBlockMark = (ua, now = Date.now()) => JSON.stringify({ ua: String(ua || ''), at: now });
export function frameBlocked(raw, ua, now = Date.now()) {
  try {
    const v = JSON.parse(raw || 'null');
    if (!v || typeof v.at !== 'number' || v.ua !== String(ua || '')) return false;
    const age = now - v.at;
    return age >= 0 && age < NOFRAME_MS;
  } catch {
    return false;
  }
}

/**
 * Site mode (PC app 1.6.1+, its device check answers site >= 1): this page runs the Remote itself. The PC sends the
 * whole Remote page (POST /api/remote-bundle) and it runs in a sandboxed srcdoc frame here, so the address bar stays on
 * visubly.duytheegg.xyz and Safari has no home-network address to refuse framing. The sandbox has no storage and no
 * access to this page's: each PC's Remote settings (view, auto-next, subtitle size, resume positions) are kept here
 * per PC and handed in when the frame opens. If the frame cannot reach the PC (the browser blocks it), the page falls
 * back to framing the PC's address, or opening it, and remembers that for this browser for a week (NODOC_KEY).
 */
export const NODOC_KEY = 'visubly.remote.nodoc.v1';
export const DOC_STORE_KEY = 'visubly.remote.docstore.v1';
export const DOC_STORE_MAX = 200 * 1024; // characters per PC; past this the oldest resume positions are dropped
export const DOC_SANDBOX = 'allow-scripts allow-forms allow-presentation allow-popups allow-popups-to-escape-sandbox';
// local-network(-access): Chromium asks before a frame reaches the home network and needs the frame allowed to ask.
export const DOC_ALLOW = 'fullscreen; picture-in-picture; autoplay; encrypted-media; local-network-access; local-network';

/** The site-mode version a PC's answer reports (0 = frame its address as before). */
export const siteMode = (data) => {
  const n = Number(data && data.site);
  return Number.isInteger(n) && n > 0 ? n : 0;
};

/** One PC's saved Remote settings: an object of string values, empty when missing or broken. */
export function readDocStore(raw, pcId) {
  try {
    const all = JSON.parse(raw || '{}');
    const one = all && typeof all === 'object' ? all[pcId] : null;
    const out = {};
    if (one && typeof one === 'object') for (const [k, v] of Object.entries(one)) if (typeof v === 'string') out[k] = v;
    return out;
  } catch {
    return {};
  }
}

/** The whole store with one PC's settings replaced (capped; dropped PCs stay as they are). */
export function writeDocStore(raw, pcId, data) {
  let all = {};
  try { const v = JSON.parse(raw || '{}'); if (v && typeof v === 'object' && !Array.isArray(v)) all = v; } catch { /* start over */ }
  const one = {};
  if (data && typeof data === 'object') for (const [k, v] of Object.entries(data)) if (typeof k === 'string' && typeof v === 'string') one[k] = v;
  // Too big: drop resume positions (vs_r:) oldest first, then give up on the rest rather than fill the phone.
  let size = JSON.stringify(one).length;
  if (size > DOC_STORE_MAX) {
    const resumes = Object.keys(one).filter((k) => k.startsWith('vs_r:')).map((k) => {
      let t = 0;
      try { t = Number(JSON.parse(one[k]).t) || 0; } catch { /* no time */ }
      return { k, t };
    }).sort((a, b) => a.t - b.t);
    for (const r of resumes) {
      if (size <= DOC_STORE_MAX) break;
      size -= JSON.stringify(r.k).length + JSON.stringify(one[r.k]).length + 2;
      delete one[r.k];
    }
    if (JSON.stringify(one).length > DOC_STORE_MAX) return JSON.stringify({ ...all, [pcId]: {} });
  }
  all[pcId] = one;
  return JSON.stringify(all);
}

/** The PC's Remote page with this PC's saved settings put in before its own script (for the srcdoc frame). */
export function docWithStore(html, store) {
  const data = JSON.stringify(store && typeof store === 'object' ? store : {}).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const tag = '<script>window.__VISUBLY_STORE__ = ' + data + ';</script>';
  const s = String(html || '');
  const i = s.search(/<head[^>]*>/i);
  if (i < 0) return tag + s;
  const end = s.indexOf('>', i) + 1;
  return s.slice(0, end) + tag + s.slice(end);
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
