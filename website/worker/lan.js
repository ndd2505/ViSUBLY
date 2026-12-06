// HTTPS names for the ViSUBLY Remote (imported by worker/index.js and the tests).
//
// Each PC gets <id>.lan.visubly.duytheegg.xyz, a DNS-only A record pointing at the PC's Wi-Fi address, and gets
// its own Let's Encrypt certificate for that name through DNS-01 records set here. The PC creates and keeps the
// certificate's private key; this Worker never sees it. The phone then reaches the PC over HTTPS, so the /remote
// page on visubly.duytheegg.xyz can show the PC's Remote without leaving the site (an https page may not load
// http content).
//
//   POST /api/lan/register                     -> { id, key, host }        a new name (rate limited per client IP)
//   POST /api/lan/ip          { id, key, ip }   -> { ok, host, ip }         A record; private IPv4 only
//   POST /api/lan/acme        { id, key, value } -> { ok, name }           TXT _acme-challenge.<host>
//   POST /api/lan/acme-clear  { id, key }       -> { ok }                  deletes those TXT records
//
// key = HMAC-SHA256(LAN_SECRET, id): nothing is stored here, the key proves the PC owns the id.
// Secrets: LAN_SECRET (random), LAN_DNS_TOKEN (Cloudflare API token: Zone DNS Edit + Zone Read, zone duytheegg.xyz).
// The daily cron (lanCleanup) deletes A records not refreshed for STALE_DAYS and challenge records left behind.

export const ZONE_NAME = 'duytheegg.xyz';
export const LAN_SUFFIX = 'lan.visubly.duytheegg.xyz';
const API = 'https://api.cloudflare.com/client/v4';
const ID_RE = /^[a-z2-7]{10}$/;
const KEY_RE = /^[0-9a-f]{64}$/;
// DNS-01 value: base64url(SHA-256) = 43 characters.
const ACME_RE = /^[A-Za-z0-9_-]{43}$/;
const TTL = 60;
const STALE_DAYS = 45;
const MAX_RECORDS = 300; // A records under LAN_SUFFIX: keeps the zone far from Cloudflare's record limit
const SEEN = 'visubly-lan seen ';
const ACME_NOTE = 'visubly-lan acme ';

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const fail = (status, error, message) => json({ ok: false, error, message }, status);

/** 10/8, 172.16/12, 192.168/16 only: the name must never point at a public site. */
export function isPrivateIpv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || ''));
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255) || m.slice(1).some((s) => s.length > 1 && s.startsWith('0'))) return false;
  if (o[0] === 10) return true;
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
  return o[0] === 192 && o[1] === 168;
}

export const hostFor = (id) => `${id}.${LAN_SUFFIX}`;
const challengeFor = (id) => `_acme-challenge.${hostFor(id)}`;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function keyFor(secret, id) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`visubly-lan/v1/${id}`)));
}

function sameText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function newId() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return [...bytes].map((b) => alphabet[b & 31]).join('');
}

const today = (now) => new Date(now).toISOString().slice(0, 10);

/** Minimal Cloudflare DNS client. `fetchImpl` is injectable for tests. */
export function dnsClient(env, fetchImpl = fetch) {
  let zoneId = env.LAN_ZONE_ID || '';
  async function call(method, path, body) {
    const res = await fetchImpl(API + path, {
      method,
      headers: { authorization: `Bearer ${env.LAN_DNS_TOKEN}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    if (!res.ok || !data || data.success === false) {
      const why = data && data.errors && data.errors[0] ? `${data.errors[0].code} ${data.errors[0].message}` : `HTTP ${res.status}`;
      throw new Error(`cloudflare ${method} ${path.split('?')[0]}: ${why}`);
    }
    return data;
  }
  async function zone() {
    if (zoneId) return zoneId;
    const data = await call('GET', `/zones?name=${encodeURIComponent(ZONE_NAME)}`);
    if (!data.result || !data.result[0]) throw new Error('zone not found');
    zoneId = data.result[0].id;
    return zoneId;
  }
  return {
    async list(query) {
      const out = [];
      for (let page = 1; page <= 20; page++) {
        const data = await call('GET', `/zones/${await zone()}/dns_records?${query}&per_page=100&page=${page}`);
        out.push(...(data.result || []));
        const info = data.result_info || {};
        if (!info.total_pages || page >= info.total_pages) break;
      }
      return out;
    },
    async count(query) {
      const data = await call('GET', `/zones/${await zone()}/dns_records?${query}&per_page=5`);
      return Number((data.result_info && data.result_info.total_count) ?? (data.result || []).length);
    },
    async create(record) { return (await call('POST', `/zones/${await zone()}/dns_records`, record)).result; },
    async patch(id, fields) { return (await call('PATCH', `/zones/${await zone()}/dns_records/${id}`, fields)).result; },
    async remove(id) { await call('DELETE', `/zones/${await zone()}/dns_records/${id}`); },
  };
}

async function readBody(request) {
  try {
    const text = await request.text();
    if (text.length > 2048) return null;
    const body = JSON.parse(text || '{}');
    return body && typeof body === 'object' ? body : null;
  } catch {
    return null;
  }
}

async function limited(env, request, bucket) {
  if (!env.LAN_LIMIT || typeof env.LAN_LIMIT.limit !== 'function') return false;
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  try {
    const { success } = await env.LAN_LIMIT.limit({ key: `${bucket}:${ip}` });
    return !success;
  } catch {
    return false;
  }
}

/** Handles /api/lan/*; returns null for every other path. `fetchImpl` and `now` are injectable for tests. */
export async function lanRoute(request, env = {}, { fetchImpl = fetch, now = Date.now() } = {}) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/lan/')) return null;
  const action = url.pathname.slice('/api/lan/'.length).replace(/\/+$/, '');
  if (!['register', 'ip', 'acme', 'acme-clear'].includes(action)) return fail(404, 'not-found', 'Unknown path.');
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  if (!env.LAN_SECRET || !env.LAN_DNS_TOKEN) return fail(503, 'not-configured', 'HTTPS names are not set up on this server yet.');
  if (await limited(env, request, action === 'register' ? 'register' : 'update')) return fail(429, 'rate-limited', 'Too many requests, try again later.');
  const body = await readBody(request);
  if (!body) return fail(400, 'bad-request', 'Expected a small JSON body.');

  if (action === 'register') {
    const id = newId();
    return json({ ok: true, id, key: await keyFor(env.LAN_SECRET, id), host: hostFor(id) });
  }

  const id = String(body.id || '');
  const key = String(body.key || '');
  if (!ID_RE.test(id) || !KEY_RE.test(key) || !sameText(key, await keyFor(env.LAN_SECRET, id))) {
    return fail(403, 'bad-key', 'Unknown name or wrong key.');
  }
  const host = hostFor(id);
  const dns = dnsClient(env, fetchImpl);
  try {
    if (action === 'ip') {
      const ip = String(body.ip || '');
      if (!isPrivateIpv4(ip)) return fail(400, 'not-private', 'Only home-network addresses (10.x, 172.16-31.x, 192.168.x) are allowed.');
      const comment = SEEN + today(now);
      const existing = await dns.list(`type=A&name=${encodeURIComponent(host)}`);
      const [keep, ...extra] = existing;
      for (const r of extra) await dns.remove(r.id);
      if (keep) {
        if (keep.content !== ip || keep.comment !== comment || keep.proxied) await dns.patch(keep.id, { content: ip, comment, proxied: false, ttl: TTL });
      } else {
        if ((await dns.count(`type=A&name.endswith=${encodeURIComponent('.' + LAN_SUFFIX)}`)) >= MAX_RECORDS) {
          return fail(507, 'full', 'No room for new names right now.');
        }
        await dns.create({ type: 'A', name: host, content: ip, ttl: TTL, proxied: false, comment });
      }
      return json({ ok: true, host, ip });
    }
    const name = challengeFor(id);
    const old = await dns.list(`type=TXT&name=${encodeURIComponent(name)}`);
    for (const r of old) await dns.remove(r.id);
    if (action === 'acme-clear') return json({ ok: true });
    const value = String(body.value || '');
    if (!ACME_RE.test(value)) return fail(400, 'bad-value', 'Not a DNS-01 value.');
    await dns.create({ type: 'TXT', name, content: `"${value}"`, ttl: TTL, comment: ACME_NOTE + today(now) });
    return json({ ok: true, name });
  } catch (error) {
    return fail(502, 'dns-failed', String((error && error.message) || error).slice(0, 300));
  }
}

/** Daily: drops names no PC refreshed for STALE_DAYS and challenge records older than a day. */
export async function lanCleanup(env = {}, { fetchImpl = fetch, now = Date.now() } = {}) {
  if (!env.LAN_DNS_TOKEN) return { removed: 0 };
  const dns = dnsClient(env, fetchImpl);
  const records = await dns.list(`name.endswith=${encodeURIComponent('.' + LAN_SUFFIX)}`);
  const dayMs = 86400000;
  let removed = 0;
  for (const r of records) {
    const note = String(r.comment || '');
    const date = Date.parse((/(\d{4}-\d{2}-\d{2})$/.exec(note) || [])[1] || r.modified_on || r.created_on || '');
    const age = Number.isNaN(date) ? Infinity : now - date;
    const stale = (r.type === 'A' && age > STALE_DAYS * dayMs) || (r.type === 'TXT' && r.name.startsWith('_acme-challenge.') && age > dayMs);
    if (!stale) continue;
    await dns.remove(r.id);
    removed += 1;
  }
  return { removed };
}
