import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isLanHost, parseScan, parseManual, upsertPc, sanitizePcs, relativeTime, MAX_PCS } from '../lib/remote-core.mjs';

const TOKEN = '0123456789abcdef0123456789ABCDEF';

test('valid QR gives the PC name, base URL and the full URL to open', () => {
  const r = parseScan(`http://192.168.1.20:8080/?token=${TOKEN}&n=${encodeURIComponent('Máy của Duy')}`);
  assert.equal(r.ok, true);
  assert.equal(r.pc.id, '192.168.1.20:8080');
  assert.equal(r.pc.name, 'Máy của Duy');
  assert.equal(r.pc.base, 'http://192.168.1.20:8080/');
  assert.ok(r.url.includes(`token=${TOKEN}`));
});

test('older apps omit n: the name falls back to the host', () => {
  const r = parseScan(`http://10.0.0.5:9000/?token=${TOKEN}`);
  assert.equal(r.pc.name, '10.0.0.5');
});

test('missing or malformed token is rejected', () => {
  assert.equal(parseScan('http://192.168.1.20:8080/').ok, false);
  assert.equal(parseScan('http://192.168.1.20:8080/?token=abc').ok, false);
  assert.equal(parseScan(`http://192.168.1.20:8080/?token=${TOKEN}zz`).ok, false);
});

test('public IPs, https, missing port and random text are rejected', () => {
  assert.equal(parseScan(`http://8.8.8.8:8080/?token=${TOKEN}`).ok, false);
  assert.equal(parseScan(`http://172.32.0.1:8080/?token=${TOKEN}`).ok, false);
  assert.equal(parseScan(`https://192.168.1.20:8080/?token=${TOKEN}`).ok, false);
  assert.equal(parseScan(`http://192.168.1.20/?token=${TOKEN}`).ok, false);
  assert.equal(parseScan(`http://example.com:8080/?token=${TOKEN}`).ok, false);
  assert.equal(parseScan('hello world').ok, false);
  assert.equal(parseScan('').ok, false);
});

test('private ranges and .local names are LAN hosts', () => {
  for (const h of ['10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.0.9', 'my-pc.local', 'MY-PC.LOCAL']) assert.equal(isLanHost(h), true, h);
  for (const h of ['172.15.0.1', '192.169.0.1', '11.0.0.1', '300.1.1.1', 'local', 'pc.localhost', 'evil.com']) assert.equal(isLanHost(h), false, h);
});

test('.local host is accepted in a QR', () => {
  const r = parseScan(`http://my-pc.local:8080/?token=${TOKEN}&n=PC`);
  assert.equal(r.ok, true);
  assert.equal(r.pc.id, 'my-pc.local:8080');
});

test('manual address: with and without http://, trailing slash, whitespace', () => {
  for (const s of ['192.168.1.20:8080', 'http://192.168.1.20:8080', ' http://192.168.1.20:8080/ ', '192.168.1.20:8080/?token=x']) {
    const r = parseManual(s);
    assert.equal(r.ok, true, s);
    assert.equal(r.pc.base, 'http://192.168.1.20:8080/');
    assert.equal(r.pc.name, '192.168.1.20');
  }
  assert.equal(parseManual('pc.local:3000').ok, true);
});

test('manual address: rejects missing port, public hosts, https, port 0 or too large', () => {
  for (const s of ['192.168.1.20', '8.8.8.8:8080', 'https://192.168.1.20:8080', '192.168.1.20:0', '192.168.1.20:99999', 'abc', '']) assert.equal(parseManual(s).ok, false, s);
});

test('saved list: newest first, one row per PC, capped at 10, token never stored', () => {
  let list = [];
  for (let i = 1; i <= 12; i++) list = upsertPc(list, parseManual(`192.168.1.${i}:8080`).pc, new Date(2026, 0, i));
  assert.equal(list.length, MAX_PCS);
  assert.equal(list[0].id, '192.168.1.12:8080');
  list = upsertPc(list, parseManual('192.168.1.5:8080').pc, new Date(2026, 5, 1));
  assert.equal(list[0].id, '192.168.1.5:8080');
  assert.equal(list.filter((p) => p.id === '192.168.1.5:8080').length, 1);
  const scanned = parseScan(`http://192.168.1.5:8080/?token=${TOKEN}&n=Bep`);
  list = upsertPc(list, scanned.pc);
  assert.equal(list[0].name, 'Bep');
  assert.ok(!JSON.stringify(list).includes(TOKEN));
  // re-opening by typed address keeps the friendly name
  list = upsertPc(list, parseManual('192.168.1.5:8080').pc);
  assert.equal(list[0].name, 'Bep');
});

test('sanitizePcs drops corrupt rows', () => {
  assert.deepEqual(sanitizePcs('x'), []);
  const ok = { id: '10.0.0.1:8080', name: 'A', base: 'http://10.0.0.1:8080/', lastUsed: '2026-01-01T00:00:00.000Z' };
  assert.equal(sanitizePcs([ok, { id: 'x' }, null, { ...ok, id: 'other:1', base: 'http://8.8.8.8:80/' }]).length, 1);
});

test('relative time in Vietnamese and English', () => {
  const now = new Date('2026-06-10T12:00:00Z');
  assert.equal(relativeTime('2026-06-10T11:55:00Z', 'vi', now), '5 phút trước');
  assert.equal(relativeTime('2026-06-10T11:55:00Z', 'en', now), '5 minutes ago');
  assert.equal(relativeTime('2026-06-10T11:00:00Z', 'en', now), '1 hour ago');
  assert.equal(relativeTime('2026-06-07T12:00:00Z', 'vi', now), '3 ngày trước');
  assert.equal(relativeTime('2026-06-10T11:59:50Z', 'vi', now), 'vừa xong');
});

test('Home Screen launch opens the default PC, but never twice in a row (PC off)', async () => {
  const { shouldAutoOpen, AUTO_GAP_MS } = await import('../lib/remote-core.mjs');
  const pcs = [{ id: '192.168.1.5:3588', name: 'Bếp', base: 'http://192.168.1.5:3588/', lastUsed: '' }];
  const base = { standalone: true, defaultId: '192.168.1.5:3588', pcs, now: 1_000_000 };
  assert.equal(shouldAutoOpen(base)?.name, 'Bếp');
  assert.equal(shouldAutoOpen({ ...base, standalone: false }), null, 'only from the Home Screen icon');
  assert.equal(shouldAutoOpen({ ...base, stay: true }), null, '?stay shows the list');
  assert.equal(shouldAutoOpen({ ...base, defaultId: '10.0.0.1:3588' }), null, 'default PC no longer saved');
  assert.equal(shouldAutoOpen({ ...base, lastAutoAt: base.now - 5000 }), null, 'just tried: show the list');
  assert.equal(shouldAutoOpen({ ...base, lastAutoAt: base.now - AUTO_GAP_MS - 1 })?.name, 'Bếp');
});
