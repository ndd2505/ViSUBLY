import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';
import { hostFor, isPrivateIpv4, keyFor, lanCleanup, lanRoute, LAN_SUFFIX } from '../worker/lan.js';

const SECRET = 'test-secret-for-lan-names';
const ZONE = 'zone123';

// Fake Cloudflare DNS API: keeps records in memory, filters like the real list endpoint for the queries lan.js uses.
function fakeCloudflare({ records = [], failCreate = false } = {}) {
  const db = records.map((r, i) => ({ id: `r${i}`, proxied: false, ...r }));
  let next = db.length;
  const calls = [];
  const ok = (result, extra = {}) => new Response(JSON.stringify({ success: true, result, ...extra }), { headers: { 'content-type': 'application/json' } });
  const impl = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method || 'GET';
    calls.push([method, u.pathname + u.search]);
    assert.equal(init.headers.authorization, 'Bearer dns-token');
    if (u.pathname === '/client/v4/zones') return ok([{ id: ZONE, name: 'duytheegg.xyz' }]);
    const m = /^\/client\/v4\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/.exec(u.pathname);
    assert.ok(m, `unexpected path ${u.pathname}`);
    assert.equal(m[1], ZONE);
    if (method === 'GET') {
      const type = u.searchParams.get('type');
      const name = u.searchParams.get('name');
      const ends = u.searchParams.get('name.endswith');
      const hits = db.filter((r) => (!type || r.type === type) && (!name || r.name === name) && (!ends || r.name.endsWith(ends)));
      const per = Number(u.searchParams.get('per_page')) || 100;
      return ok(hits.slice(0, per), { result_info: { total_count: hits.length, total_pages: Math.max(1, Math.ceil(hits.length / per)) } });
    }
    const body = init.body ? JSON.parse(init.body) : {};
    if (method === 'POST') {
      if (failCreate) return new Response(JSON.stringify({ success: false, errors: [{ code: 81057, message: 'record exists' }] }), { status: 400 });
      const rec = { id: `r${next++}`, ...body };
      db.push(rec);
      return ok(rec);
    }
    const rec = db.find((r) => r.id === m[2]);
    if (!rec) return new Response(JSON.stringify({ success: false, errors: [{ code: 81044, message: 'not found' }] }), { status: 404 });
    if (method === 'PATCH') { Object.assign(rec, body); return ok(rec); }
    if (method === 'DELETE') { db.splice(db.indexOf(rec), 1); return ok({ id: rec.id }); }
    throw new Error(`unexpected ${method}`);
  };
  return { impl, db, calls };
}

const env = (extra = {}) => ({ LAN_SECRET: SECRET, LAN_DNS_TOKEN: 'dns-token', ...extra });
const post = (path, body, headers = {}) => new Request(`https://visubly.duytheegg.xyz/api/lan/${path}`, {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers },
});
const NOW = Date.parse('2026-12-07T10:00:00Z');

async function registered() {
  const res = await lanRoute(post('register', {}), env());
  assert.equal(res.status, 200);
  return res.json();
}

test('private IPv4 only: home networks pass, public, loopback and odd forms do not', () => {
  for (const ip of ['192.168.1.2', '10.0.0.1', '172.16.5.4', '172.31.255.254']) assert.equal(isPrivateIpv4(ip), true, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '127.0.0.1', '169.254.1.1', '100.64.0.1', '192.168.1', '192.168.001.2', '192.168.1.256', '::1', '', null]) {
    assert.equal(isPrivateIpv4(ip), false, String(ip));
  }
});

test('other paths are left to the release routes and the assets', async () => {
  assert.equal(await lanRoute(new Request('https://visubly.duytheegg.xyz/remote/'), env()), null);
  assert.equal(await lanRoute(new Request('https://visubly.duytheegg.xyz/api/latest.json'), env()), null);
  assert.equal((await lanRoute(new Request('https://visubly.duytheegg.xyz/api/lan/register'), env())).status, 405);
  assert.equal((await lanRoute(post('nope', {}), env())).status, 404);
});

test('without the secrets the API says it is not configured', async () => {
  const res = await lanRoute(post('register', {}), {});
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'not-configured');
});

test('register gives a DNS-safe id, its signed key and the host name', async () => {
  const a = await registered();
  const b = await registered();
  assert.match(a.id, /^[a-z2-7]{10}$/);
  assert.notEqual(a.id, b.id);
  assert.equal(a.host, `${a.id}.${LAN_SUFFIX}`);
  assert.equal(a.key, await keyFor(SECRET, a.id));
  assert.notEqual(a.key, await keyFor('other secret', a.id));
});

test('ip: creates the A record (DNS only, short TTL), updates it, never duplicates', async () => {
  const { id, key } = await registered();
  const cf = fakeCloudflare();
  let res = await lanRoute(post('ip', { id, key, ip: '192.168.1.2' }), env(), { fetchImpl: cf.impl, now: NOW });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, host: hostFor(id), ip: '192.168.1.2' });
  assert.equal(cf.db.length, 1);
  assert.equal(cf.db[0].type, 'A');
  assert.equal(cf.db[0].name, hostFor(id));
  assert.equal(cf.db[0].proxied, false);
  assert.equal(cf.db[0].ttl, 60);
  assert.equal(cf.db[0].comment, 'visubly-lan seen 2026-12-07');
  res = await lanRoute(post('ip', { id, key, ip: '192.168.1.40' }), env(), { fetchImpl: cf.impl, now: NOW });
  assert.equal(res.status, 200);
  assert.equal(cf.db.length, 1);
  assert.equal(cf.db[0].content, '192.168.1.40');
  // Same address, same day: nothing to write.
  const writes = cf.calls.filter(([m]) => m !== 'GET').length;
  await lanRoute(post('ip', { id, key, ip: '192.168.1.40' }), env(), { fetchImpl: cf.impl, now: NOW });
  assert.equal(cf.calls.filter(([m]) => m !== 'GET').length, writes);
});

test('ip: wrong key, unknown id or a public address are refused before touching DNS', async () => {
  const { id, key } = await registered();
  const cf = fakeCloudflare();
  const bad = [
    [{ id, key: 'f'.repeat(64), ip: '192.168.1.2' }, 403],
    [{ id: 'aaaaaaaaaa', key, ip: '192.168.1.2' }, 403],
    [{ id: '../../x', key, ip: '192.168.1.2' }, 403],
    [{ id, key, ip: '8.8.8.8' }, 400],
    [{ id, key, ip: '127.0.0.1' }, 400],
  ];
  for (const [body, status] of bad) {
    const res = await lanRoute(post('ip', body), env(), { fetchImpl: cf.impl, now: NOW });
    assert.equal(res.status, status, JSON.stringify(body));
  }
  assert.equal((await lanRoute(post('ip', 'not json'), env(), { fetchImpl: cf.impl })).status, 400);
  assert.equal((await lanRoute(post('ip', 'x'.repeat(5000)), env(), { fetchImpl: cf.impl })).status, 400);
  assert.equal(cf.calls.length, 0);
});

test('ip: a full zone refuses new names but still updates existing ones', async () => {
  const { id, key } = await registered();
  const many = Array.from({ length: 300 }, (_, i) => ({ type: 'A', name: `x${i}.${LAN_SUFFIX}`, content: '10.0.0.1' }));
  const cf = fakeCloudflare({ records: many });
  const res = await lanRoute(post('ip', { id, key, ip: '192.168.1.2' }), env(), { fetchImpl: cf.impl, now: NOW });
  assert.equal(res.status, 507);
  cf.db.push({ id: 'mine', type: 'A', name: hostFor(id), content: '192.168.1.9', proxied: false });
  assert.equal((await lanRoute(post('ip', { id, key, ip: '192.168.1.2' }), env(), { fetchImpl: cf.impl, now: NOW })).status, 200);
});

test('acme: sets exactly one TXT for the challenge, acme-clear removes it', async () => {
  const { id, key } = await registered();
  const cf = fakeCloudflare();
  const value = 'A'.repeat(20) + '_-' + 'b'.repeat(21);
  let res = await lanRoute(post('acme', { id, key, value }), env(), { fetchImpl: cf.impl, now: NOW });
  assert.equal(res.status, 200);
  res = await lanRoute(post('acme', { id, key, value: 'c'.repeat(43) }), env(), { fetchImpl: cf.impl, now: NOW });
  assert.equal(res.status, 200);
  const txt = cf.db.filter((r) => r.type === 'TXT');
  assert.equal(txt.length, 1);
  assert.equal(txt[0].name, `_acme-challenge.${hostFor(id)}`);
  assert.equal(txt[0].content, `"${'c'.repeat(43)}"`);
  assert.equal((await lanRoute(post('acme', { id, key, value: 'short' }), env(), { fetchImpl: cf.impl })).status, 400);
  res = await lanRoute(post('acme-clear', { id, key }), env(), { fetchImpl: cf.impl, now: NOW });
  assert.equal(res.status, 200);
  assert.equal(cf.db.filter((r) => r.type === 'TXT').length, 0);
});

test('a Cloudflare error is reported as 502 with the reason', async () => {
  const { id, key } = await registered();
  const cf = fakeCloudflare({ failCreate: true });
  const res = await lanRoute(post('ip', { id, key, ip: '192.168.1.2' }), env(), { fetchImpl: cf.impl, now: NOW });
  assert.equal(res.status, 502);
  assert.match((await res.json()).message, /record exists/);
});

test('rate limit binding: register and updates have their own buckets per client IP', async () => {
  const seen = [];
  const LAN_LIMIT = { limit: async ({ key }) => { seen.push(key); return { success: !key.startsWith('register:') }; } };
  const res = await lanRoute(post('register', {}, { 'cf-connecting-ip': '203.0.113.9' }), env({ LAN_LIMIT }));
  assert.equal(res.status, 429);
  assert.deepEqual(seen, ['register:203.0.113.9']);
});

test('cleanup drops names unused for 45 days and challenge records older than a day', async () => {
  const day = 86400000;
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  const cf = fakeCloudflare({ records: [
    { type: 'A', name: `fresh.${LAN_SUFFIX}`, content: '10.0.0.1', comment: `visubly-lan seen ${iso(NOW - 3 * day)}` },
    { type: 'A', name: `old.${LAN_SUFFIX}`, content: '10.0.0.2', comment: `visubly-lan seen ${iso(NOW - 50 * day)}` },
    { type: 'TXT', name: `_acme-challenge.fresh.${LAN_SUFFIX}`, content: '"x"', comment: `visubly-lan acme ${iso(NOW - 2 * day)}` },
    { type: 'A', name: 'www.duytheegg.xyz', content: '1.2.3.4', comment: `visubly-lan seen ${iso(NOW - 99 * day)}` },
  ] });
  const r = await lanCleanup(env(), { fetchImpl: cf.impl, now: NOW });
  assert.equal(r.removed, 2);
  assert.deepEqual(cf.db.map((x) => x.name).sort(), [`fresh.${LAN_SUFFIX}`, 'www.duytheegg.xyz']);
});

test('the Worker entry answers /api/lan before the assets', async () => {
  let assets = 0;
  const res = await worker.fetch(post('register', {}), { ...env(), ASSETS: { fetch: () => { assets += 1; return new Response('asset'); } } }, {});
  assert.equal(res.status, 200);
  assert.equal(assets, 0);
  assert.equal(typeof worker.scheduled, 'function');
});
