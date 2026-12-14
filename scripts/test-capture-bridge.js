'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { createCaptureBridge } = require('../src/main/capture-bridge');

const EXT = 'chrome-extension://' + 'a'.repeat(32);
function req(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...headers, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
      let t = ''; res.on('data', (c) => (t += c));
      res.on('end', () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j, headers: res.headers }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'visubly-bridge-'));
  const captures = [];
  const probes = [];
  const quiet = { log() {}, warn() {}, error() {} };
  const onProbe = async (p) => {
    probes.push(p);
    if (p.url.includes('boom')) throw new Error('boom');
    return { ok: true, kind: 'master', variants: [{ url: 'https://cdn.example.com/a/1080/index.m3u8', height: 1080, resolution: '1920x1080', bandwidth: 5e6, estBytes: 112500000 }], durationSec: 180, isLive: false, isShort: false };
  };
  const bridge = createCaptureBridge({ port: 48653, dataDir: dir, onCapture: async (p) => { captures.push(p); }, onProbe, logger: quiet });
  const { port } = await bridge.start();
  const ok = (n) => console.log('ok -', n);
  try {
    let r = await req(port, 'GET', '/v1/ping', { headers: { Origin: EXT } });
    assert.equal(r.status, 200); assert.equal(r.json.app, 'visubly'); assert.equal(r.json.paired, false); ok('ping unpaired');

    const { code } = bridge.createPairingCode();
    r = await req(port, 'POST', '/v1/pair', { body: { code: code === '000000' ? '111111' : '000000', clientName: 't' } });
    assert.equal(r.status, 401); ok('wrong code');

    r = await req(port, 'POST', '/v1/pair', { body: { code, clientName: 'test' } });
    assert.equal(r.status, 200); assert.match(r.json.token, /^[0-9a-f]{64}$/);
    const token = r.json.token; ok('correct pairing');
    assert.ok(!fs.readFileSync(path.join(dir, 'capture-tokens.json'), 'utf8').includes(token)); ok('token stored hashed');
    r = await req(port, 'POST', '/v1/pair', { body: { code, clientName: 'again' } });
    assert.equal(r.status, 401); ok('code single use');

    r = await req(port, 'GET', '/v1/ping', { headers: { 'X-Visubly-Token': token } });
    assert.equal(r.json.paired, true); assert.equal(bridge.info().pairedClients, 1); ok('ping paired');

    const payload = { url: 'https://cdn.example.com/a/master.m3u8?x=1', type: 'hls', headers: { referer: 'https://example.com/', cookie: 'a=b', junk: 'x' }, pageUrl: 'https://example.com/v', pageTitle: 'T', detectedAt: 1 };
    r = await req(port, 'POST', '/v1/capture', { headers: { 'X-Visubly-Token': token, Origin: EXT }, body: payload });
    assert.equal(r.status, 202); assert.equal(captures.length, 1);
    assert.deepEqual(captures[0].headers, { referer: 'https://example.com/', cookie: 'a=b' }); ok('capture with token');
    assert.equal(captures[0].pageImage, ''); ok('no page image -> empty');

    r = await req(port, 'POST', '/v1/capture', { headers: { 'X-Visubly-Token': token, Origin: EXT }, body: { ...payload, pageImage: 'https://img.example.com/poster.jpg' } });
    assert.equal(r.status, 202); assert.equal(captures[1].pageImage, 'https://img.example.com/poster.jpg'); ok('page image passed through');
    for (const bad of ['javascript:alert(1)', 'file:///c:/x.jpg', 'data:image/png;base64,AAAA', 'https://x.example/' + 'a'.repeat(2100)]) {
      r = await req(port, 'POST', '/v1/capture', { headers: { 'X-Visubly-Token': token, Origin: EXT }, body: { ...payload, pageImage: bad } });
      assert.equal(r.status, 202); assert.equal(captures[captures.length - 1].pageImage, '');
    }
    ok('bad page images dropped (non-http, data:, too long)');
    captures.length = 1;

    r = await req(port, 'POST', '/v1/capture', { headers: { 'X-Visubly-Token': token }, body: { ...payload, url: 'file:///c:/x.mp4' } });
    assert.equal(r.status, 400); ok('non-http url rejected');

    r = await req(port, 'POST', '/v1/capture', { body: payload });
    assert.equal(r.status, 401); assert.equal(captures.length, 1); ok('capture without token 401');

    r = await req(port, 'POST', '/v1/capture', { headers: { 'X-Visubly-Token': token, Origin: 'https://evil.example' }, body: payload });
    assert.equal(r.status, 403); ok('web origin 403');
    r = await req(port, 'OPTIONS', '/v1/capture', { headers: { Origin: 'https://evil.example' } });
    assert.equal(r.status, 403);
    r = await req(port, 'OPTIONS', '/v1/capture', { headers: { Origin: EXT } });
    assert.equal(r.status, 204); assert.match(r.headers['access-control-allow-headers'], /X-Visubly-Token/); ok('preflight');

    r = await req(port, 'POST', '/v1/capture', { headers: { 'X-Visubly-Token': token }, body: JSON.stringify({ url: 'https://a.com/x.m3u8', pad: 'x'.repeat(70000) }) });
    assert.equal(r.status, 413); ok('oversize 413');

    r = await req(port, 'POST', '/v1/capture', { headers: { 'X-Visubly-Token': token, Origin: EXT }, body: { ...payload, preferredVariantUrl: 'https://cdn.example.com/a/720/index.m3u8', preferredHeight: 720 } });
    assert.equal(r.status, 202);
    assert.equal(captures[1].preferredVariantUrl, 'https://cdn.example.com/a/720/index.m3u8'); assert.equal(captures[1].preferredHeight, 720);
    r = await req(port, 'POST', '/v1/capture', { headers: { 'X-Visubly-Token': token }, body: { ...payload, preferredVariantUrl: 'javascript:alert(1)', preferredHeight: -5 } });
    assert.equal(captures[2].preferredVariantUrl, ''); assert.equal(captures[2].preferredHeight, 0); ok('capture preferred variant passthrough + sanitizing');

    // ---- /v1/probe ----
    const probeBody = { url: 'https://cdn.example.com/a/master.m3u8?x=1', type: 'hls', headers: { referer: 'https://example.com/', cookie: 'a=b', junk: 'x' }, pageTitle: 'ignored' };
    r = await req(port, 'POST', '/v1/probe', { headers: { Origin: EXT }, body: probeBody });
    assert.equal(r.status, 401); assert.equal(probes.length, 0); ok('probe without token 401');
    r = await req(port, 'POST', '/v1/probe', { headers: { 'X-Visubly-Token': token, Origin: 'https://evil.example' }, body: probeBody });
    assert.equal(r.status, 403); assert.equal(probes.length, 0); ok('probe web origin 403');
    r = await req(port, 'POST', '/v1/probe', { headers: { 'X-Visubly-Token': token, Host: 'evil.example:80' }, body: probeBody });
    assert.equal(r.status, 403); ok('probe foreign host 403');
    await new Promise((res) => setTimeout(res, 1100));
    r = await req(port, 'POST', '/v1/probe', { headers: { 'X-Visubly-Token': token, Origin: EXT }, body: probeBody });
    assert.equal(r.status, 200); assert.equal(r.json.ok, true); assert.equal(r.json.variants[0].height, 1080); assert.equal(r.json.durationSec, 180);
    assert.equal(r.headers['access-control-allow-origin'], EXT);
    assert.deepEqual(probes[0], { url: probeBody.url, type: 'hls', headers: { referer: 'https://example.com/', cookie: 'a=b' } }); ok('probe with token 200 + payload normalized');
    r = await req(port, 'POST', '/v1/probe', { headers: { 'X-Visubly-Token': token }, body: { ...probeBody, url: 'file:///c:/x.m3u8' } });
    assert.equal(r.status, 400); ok('probe non-http url 400');
    await new Promise((res) => setTimeout(res, 1100));
    r = await req(port, 'POST', '/v1/probe', { headers: { 'X-Visubly-Token': token }, body: JSON.stringify({ url: 'https://a.com/x.m3u8', type: 'hls', pad: 'x'.repeat(70000) }) });
    assert.equal(r.status, 413); ok('probe oversize 413');
    await new Promise((res) => setTimeout(res, 1100));
    r = await req(port, 'POST', '/v1/probe', { headers: { 'X-Visubly-Token': token }, body: { ...probeBody, url: 'https://cdn.example.com/boom.m3u8' } });
    assert.equal(r.status, 500); assert.equal(r.json.ok, false); ok('probe handler error 500');
    await new Promise((res) => setTimeout(res, 1100));
    const burst = await Promise.all([0, 1, 2, 3, 4].map(() => req(port, 'POST', '/v1/probe', { headers: { 'X-Visubly-Token': token }, body: probeBody })));
    const codes = burst.map((x) => x.status).sort();
    assert.deepEqual(codes, [200, 200, 200, 429, 429]); ok('probe rate limit 3/s per client -> 429');
    await new Promise((res) => setTimeout(res, 1100));
    r = await req(port, 'POST', '/v1/probe', { headers: { 'X-Visubly-Token': token }, body: probeBody });
    assert.equal(r.status, 200); ok('probe allowed again after 1s');
    const b3 = createCaptureBridge({ port: port + 5, dataDir: dir, onCapture: async () => {}, logger: quiet });
    const s3 = await b3.start();
    r = await req(s3.port, 'POST', '/v1/probe', { headers: { 'X-Visubly-Token': token }, body: probeBody });
    assert.equal(r.status, 404); await b3.stop(); ok('no onProbe -> 404');

    // "Ghi từ trình phát": /v1/record/page only with onRecord and a paired token.
    const pages = [];
    const onRecord = {
      page: async (m) => { pages.push(m); if (m.pageUrl.includes('busy')) { const e = new Error('ViSUBLY đang tải 2 trang kiểu này'); e.status = 429; throw e; } return { id: 'rec-1' }; },
    };
    const b4 = createCaptureBridge({ port: port + 7, dataDir: dir, onCapture: async () => {}, onRecord, logger: quiet });
    const s4 = await b4.start();
    const T = { 'X-Visubly-Token': token, Origin: EXT };
    r = await req(s4.port, 'GET', '/v1/ping', { headers: T });
    assert.equal(r.json.record, true); ok('ping says page recording is supported');
    r = await req(s4.port, 'POST', '/v1/record/page', { headers: { Origin: EXT }, body: { pageUrl: 'https://a.com/v' } });
    assert.equal(r.status, 401); ok('record page without token 401');
    r = await req(s4.port, 'POST', '/v1/record/page', { headers: T, body: { pageUrl: 'javascript:alert(1)' } });
    assert.equal(r.status, 400); assert.equal(pages.length, 0); ok('record page with a bad link 400');
    r = await req(s4.port, 'POST', '/v1/record/page', { headers: T, body: {
      pageUrl: 'https://a.com/xem/phim', pageTitle: 'Phim', referer: 'ftp://x', userAgent: 'UA',
      cookies: [{ url: 'https://a.com/', cookie: 's=1; t=2' }, { url: 'file:///c:/x', cookie: 'z=1' }, { url: 'https://b.com/', cookie: 'x'.repeat(9000) }],
    } });
    assert.equal(r.status, 202); assert.equal(r.json.id, 'rec-1');
    assert.deepEqual(pages[0], { pageUrl: 'https://a.com/xem/phim', pageTitle: 'Phim', pageImage: '', referer: '', userAgent: 'UA', cookies: [{ url: 'https://a.com/', cookie: 's=1; t=2' }] });
    ok('record page 202: normalized (bad referer / cookie entries dropped)');
    r = await req(s4.port, 'POST', '/v1/record/page', { headers: T, body: { pageUrl: 'https://busy.com/v' } });
    assert.equal(r.status, 429); assert.match(r.json.error, /2 trang/); ok('record page: handler refusal passed on (429 + message)');
    r = await req(s4.port, 'POST', '/v1/record/chunk', { headers: T, body: {} });
    assert.equal(r.status, 404); ok('no other record endpoints');
    await b4.stop();
    r = await req(port, 'POST', '/v1/record/page', { headers: T, body: { pageUrl: 'https://a.com/v' } });
    assert.equal(r.status, 404); ok('no onRecord -> record endpoint 404 (old flow untouched)');

    // MEGA: /v1/mega takes only a mega.nz link, paired, and only with onMega.
    const megas = [];
    const onMega = async (m) => { megas.push(m); if (m.url.includes('XXXXXXXX')) { const e = new Error('Link MEGA thiếu khoá giải mã'); e.status = 400; throw e; } return { ok: true }; };
    const b5 = createCaptureBridge({ port: port + 9, dataDir: dir, onCapture: async () => {}, onMega, logger: quiet });
    const s5 = await b5.start();
    r = await req(s5.port, 'GET', '/v1/ping', { headers: T });
    assert.equal(r.json.mega, true); ok('ping says MEGA links are supported');
    const megaUrl = 'https://mega.nz/folder/W3YgBCBL#FgmwxVjhKEtrrKRaFq23lA/folder/f6YXxRaL';
    r = await req(s5.port, 'POST', '/v1/mega', { headers: { Origin: EXT }, body: { url: megaUrl } });
    assert.equal(r.status, 401); ok('MEGA without token 401');
    r = await req(s5.port, 'POST', '/v1/mega', { headers: T, body: { url: 'https://evil.com/folder/W3YgBCBL#x' } });
    assert.equal(r.status, 400); assert.equal(megas.length, 0); ok('MEGA: other sites 400');
    r = await req(s5.port, 'POST', '/v1/mega', { headers: T, body: { url: megaUrl, pageTitle: 'x' } });
    assert.equal(r.status, 202); assert.deepEqual(megas[0], { url: megaUrl }); ok('MEGA 202: only the link is passed on');
    r = await req(s5.port, 'POST', '/v1/mega', { headers: T, body: { url: 'https://mega.nz/folder/XXXXXXXX' } });
    assert.equal(r.status, 400); assert.match(r.json.error, /khoá/); ok('MEGA: handler refusal passed on (400 + message)');
    await b5.stop();
    r = await req(port, 'POST', '/v1/mega', { headers: T, body: { url: megaUrl } });
    assert.equal(r.status, 404); ok('no onMega -> 404');

    const b2 = createCaptureBridge({ port, dataDir: dir, onCapture: async () => {}, logger: quiet });
    const s2 = await b2.start();
    assert.equal(s2.port, port + 1); assert.equal(b2.info().port, port + 1); await b2.stop(); ok('port fallback');

    bridge.createPairingCode();
    let last;
    for (let i = 0; i < 6; i++) last = await req(port, 'POST', '/v1/pair', { body: { code: '999999' } });
    assert.equal(last.status, 429); ok('rate limit 429');

    bridge.revokeAll();
    r = await req(port, 'GET', '/v1/ping', { headers: { 'X-Visubly-Token': token } });
    assert.equal(r.json.paired, false); ok('revokeAll');

    await bridge.stop(); assert.equal(bridge.info().running, false); ok('stop');
    console.log('ALL PASSED');
  } catch (e) {
    console.error('FAILED:', e); try { await bridge.stop(); } catch {} process.exit(1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})();
