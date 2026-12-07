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

// ---- HTTPS: the QR opens this site with #h=…, the page trades the QR token for a device token ----
const QR = '0123456789abcdef0123456789abcdef';
const DEV = 'ab'.repeat(32);
const SITE_QR = `https://visubly.duytheegg.xyz/remote/#h=abcdefgh23&sp=3589&t=${QR}&n=${encodeURIComponent('Máy của Duy')}&a=192.168.1.20&p=3588`;

test('HTTPS QR: PC id, port, QR token, name and the http fallback from the part after #', async () => {
  const { parseScan, parseLink, secureOrigin } = await import('../lib/remote-core.mjs');
  const r = parseScan(SITE_QR);
  assert.equal(r.ok, true);
  assert.deepEqual(r.link, { h: 'abcdefgh23', sp: '3589', t: QR, name: 'Máy của Duy', a: '192.168.1.20', p: '3588' });
  assert.equal(secureOrigin(r.link.h, r.link.sp), 'https://abcdefgh23.lan.visubly.duytheegg.xyz:3589');
  assert.equal(parseScan(SITE_QR.replace('/remote/', '/en/remote/')).ok, true, 'English page');
  assert.equal(parseLink(SITE_QR.slice(SITE_QR.indexOf('#'))).ok, true, 'hash read on page load');
  // No fallback address (or a public one): still fine, just no http fallback.
  const noFb = parseLink(`#h=abcdefgh23&sp=3589&t=${QR}&a=8.8.8.8&p=80`);
  assert.equal(noFb.ok, true);
  assert.equal(noFb.link.a, '');
  assert.equal(noFb.link.name, 'abcdefgh23');
});

test('HTTPS QR: wrong site, bad id, port or token are rejected', async () => {
  const { parseScan, parseLink } = await import('../lib/remote-core.mjs');
  assert.equal(parseScan(SITE_QR.replace('visubly.duytheegg.xyz', 'visubly.evil.xyz')).ok, false);
  assert.equal(parseScan(SITE_QR.replace('https://', 'http://')).ok, false);
  assert.equal(parseScan(SITE_QR.replace('/remote/', '/privacy/')).ok, false);
  assert.equal(parseLink(`#h=ABCDEFGH23&sp=3589&t=${QR}`).ok, false, 'upper case id');
  assert.equal(parseLink(`#h=abc.evil&sp=3589&t=${QR}`).ok, false);
  assert.equal(parseLink(`#h=abcdefgh23&sp=0&t=${QR}`).ok, false);
  assert.equal(parseLink(`#h=abcdefgh23&sp=70000&t=${QR}`).ok, false);
  assert.equal(parseLink('#h=abcdefgh23&sp=3589&t=short').ok, false);
  assert.equal(parseLink('').ok, false);
});

test('HTTPS PC saved with its device token, replaces the http row of the same address, survives sanitize', async () => {
  const { parseScan, parseManual, upsertPc, upsertSecure, sanitizePcs, frameUrl, fallbackUrl, IDLE_MS } = await import('../lib/remote-core.mjs');
  const now = new Date('2026-12-07T08:00:00Z');
  let list = upsertPc([], parseManual('192.168.1.20:3588').pc, now);
  list = upsertPc(list, parseManual('192.168.1.30:3588').pc, now);
  list = upsertSecure(list, { link: parseScan(SITE_QR).link, token: DEV }, now);
  assert.equal(list.length, 2);
  assert.equal(list[0].id, 'abcdefgh23');
  assert.equal(list[0].expiresAt, now.getTime() + IDLE_MS);
  assert.ok(!list.some((p) => p.id === '192.168.1.20:3588'), 'old http row for the same address replaced');
  assert.ok(!JSON.stringify(list).includes(QR), 'the one-time QR token is never kept');
  const back = sanitizePcs(JSON.parse(JSON.stringify(list)));
  assert.deepEqual(back, list);
  assert.equal(frameUrl(back[0]), `https://abcdefgh23.lan.visubly.duytheegg.xyz:3589/?token=${DEV}`);
  assert.equal(fallbackUrl(back[0]), `http://192.168.1.20:3588/?token=${DEV}`);
  assert.equal(fallbackUrl(back[1]), 'http://192.168.1.30:3588/');
  // Corrupt HTTPS rows are dropped.
  const good = back[0];
  for (const bad of [{ ...good, token: 'x' }, { ...good, lan: { h: 'zzzzzzzzzz', sp: '3589' } }, { ...good, lan: { h: good.id, sp: '0' } }, { ...good, base: 'http://8.8.8.8:80/' }]) {
    assert.equal(sanitizePcs([bad]).length, 0, JSON.stringify(bad));
  }
});

test('3 days without use: the HTTPS PC is forgotten; opening it restarts the 3 days', async () => {
  const { parseScan, upsertSecure, touchPc, pruneExpired, IDLE_MS } = await import('../lib/remote-core.mjs');
  const t0 = new Date('2026-12-07T08:00:00Z');
  let list = upsertSecure([{ id: '10.0.0.5:3588', name: 'Old', base: 'http://10.0.0.5:3588/', lastUsed: '' }], { link: parseScan(SITE_QR).link, token: DEV }, t0);
  assert.equal(pruneExpired(list, t0.getTime() + IDLE_MS - 1).length, 2);
  const t2 = new Date(t0.getTime() + 2 * 86400000);
  list = touchPc(list, 'abcdefgh23', { expiresAt: t2.getTime() + IDLE_MS }, t2);
  assert.equal(pruneExpired(list, t0.getTime() + IDLE_MS + 1).length, 2, 'used on day 2: still there on day 3');
  const left = pruneExpired(list, t2.getTime() + IDLE_MS);
  assert.deepEqual(left.map((p) => p.id), ['10.0.0.5:3588'], 'plain http rows never expire here');
});

test('a browser that showed an empty frame opens the Remote directly for a week (same user agent only)', async () => {
  const { frameBlocked, frameBlockMark, NOFRAME_MS } = await import('../lib/remote-core.mjs');
  const safari = 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2_1 like Mac OS X) Version/27.2 Mobile/15E148 Safari/604.1';
  const t0 = 1_800_000_000_000;
  const mark = frameBlockMark(safari, t0);
  assert.equal(frameBlocked(mark, safari, t0 + 1000), true);
  assert.equal(frameBlocked(mark, safari, t0 + NOFRAME_MS - 1), true, 'still within the week');
  assert.equal(frameBlocked(mark, safari, t0 + NOFRAME_MS), false, 'a week later the frame is tried again');
  assert.equal(frameBlocked(mark, safari.replace('27_2_1', '27_3'), t0 + 1000), false, 'a browser update tries again');
  assert.equal(frameBlocked(mark, safari, t0 - 1000), false, 'clock moved back: try again');
  for (const bad of [null, '', 'x', '{}', '{"ua":1,"at":"y"}', 'null']) assert.equal(frameBlocked(bad, safari, t0), false);
});

test('site mode: PC version, per-PC Remote settings (capped) and the page with them put in', async () => {
  const { siteMode, readDocStore, writeDocStore, docWithStore, DOC_STORE_MAX, DOC_SANDBOX } = await import('../lib/remote-core.mjs');
  assert.equal(siteMode({ site: 1 }), 1);
  assert.equal(siteMode({}), 0, 'PC app 1.6.0 and older: frame its address');
  assert.equal(siteMode({ site: 'x' }), 0);
  assert.equal(siteMode(null), 0);
  // one store, one entry per PC; other PCs untouched; only string values kept
  let raw = writeDocStore(null, 'pcaaaaaaaa', { vs_auto: '0', vs_sub: 'l', bad: 3 });
  raw = writeDocStore(raw, 'pcbbbbbbbb', { vs_view: 'grid' });
  assert.deepEqual(readDocStore(raw, 'pcaaaaaaaa'), { vs_auto: '0', vs_sub: 'l' });
  assert.deepEqual(readDocStore(raw, 'pcbbbbbbbb'), { vs_view: 'grid' });
  assert.deepEqual(readDocStore(raw, 'pccccccccc'), {});
  assert.deepEqual(readDocStore('not json', 'pcaaaaaaaa'), {});
  assert.deepEqual(readDocStore(writeDocStore('[1,2]', 'p', { a: 'b' }), 'p'), { a: 'b' }, 'a broken store starts over');
  // too big: the oldest resume positions go first, settings stay
  const big = { vs_auto: '1' };
  for (let i = 0; i < 4000; i++) big['vs_r:folder/video ' + i + '.mp4'] = JSON.stringify({ p: 100 + i, d: 3600, t: 1_000_000 + i });
  const kept = readDocStore(writeDocStore(null, 'p', big), 'p');
  assert.ok(JSON.stringify(kept).length <= DOC_STORE_MAX);
  assert.equal(kept.vs_auto, '1');
  assert.ok(kept['vs_r:folder/video 3999.mp4'] && !kept['vs_r:folder/video 0.mp4'], 'newest positions kept, oldest dropped');
  // the page gets the settings before its own script, and saved text cannot end that script early
  const page = '<!DOCTYPE html><html lang="vi"><head><meta charset="UTF-8"></head><body><script>window.__VISUBLY__ = {};</script></body></html>';
  const doc = docWithStore(page, { 'vs_r:</script><img src=x onerror=alert(1)>': '1' });
  assert.ok(doc.startsWith('<!DOCTYPE html><html lang="vi"><head><script>window.__VISUBLY_STORE__ = {'));
  assert.equal((doc.match(/<\/script>/g) || []).length, 2, 'only the two real script ends');
  assert.ok(doc.indexOf('__VISUBLY_STORE__') < doc.indexOf('__VISUBLY__ ='));
  // the frame never gets this site's origin
  assert.ok(!DOC_SANDBOX.includes('allow-same-origin') && DOC_SANDBOX.includes('allow-scripts'));
});
