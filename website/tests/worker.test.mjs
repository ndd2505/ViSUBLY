import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';
import { parseSums, resolveLatest, route, REPO_URL } from '../worker/release.js';

const SETUP_SHA = '6977b191b8950306960c9be1229b07bcef20e602b004d05ee7625e8de6ef6be9';
const PORT_SHA = '3b35fd64286272c2c4e13215726e0536f8041655edd7253d0ac5ba1e6d92df7e';

// Fake GitHub: /releases/latest redirects to a tag, assets answer HEAD with a size, SHA256SUMS.txt lists hashes.
function fakeGitHub({ tag = 'v1.2.2', broken = false } = {}) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push([String(url), init.method || 'GET']);
    const u = String(url);
    if (u.endsWith('/releases/latest')) {
      if (broken) throw new Error('network down');
      return new Response(null, { status: 302, headers: { location: `${REPO_URL}/releases/tag/${tag}` } });
    }
    if (u.endsWith('SHA256SUMS.txt')) return new Response(`${PORT_SHA}  ViSUBLY-Portable-1.2.2.exe\n${SETUP_SHA}  ViSUBLY-Setup-1.2.2.exe\n`);
    if (u.endsWith('.exe')) return new Response(null, { status: 200, headers: { 'content-length': u.includes('Setup') ? '152175398' : '152012883' } });
    return new Response('nope', { status: 404 });
  };
  return { impl, calls };
}
const req = (path) => new Request(`https://visubly.duytheegg.xyz${path}`);

test('parseSums reads sha256sum output, with or without the binary marker', () => {
  assert.deepEqual(parseSums(`${SETUP_SHA}  a.exe\r\n${PORT_SHA} *b.exe\nnot a line`), { 'a.exe': SETUP_SHA, 'b.exe': PORT_SHA });
});

test('resolveLatest builds asset URLs, sizes and hashes from the release redirect', async () => {
  const { impl, calls } = fakeGitHub();
  const data = await resolveLatest(impl);
  assert.equal(data.version, '1.2.2');
  assert.equal(data.tag, 'v1.2.2');
  assert.equal(data.setup.url, `${REPO_URL}/releases/download/v1.2.2/ViSUBLY-Setup-1.2.2.exe`);
  assert.equal(data.portable.name, 'ViSUBLY-Portable-1.2.2.exe');
  assert.equal(data.setup.size, 152175398);
  assert.equal(data.setup.sha256, SETUP_SHA);
  assert.equal(data.portable.sha256, PORT_SHA);
  assert.ok(!calls.some(([u]) => u.includes('api.github.com')), 'must not use the GitHub API');
});

test('/download/windows and /download/portable redirect to the newest assets', async () => {
  const { impl } = fakeGitHub({ tag: 'v1.3.0' });
  const win = await route(req('/download/windows'), null, impl);
  assert.equal(win.status, 302);
  assert.equal(win.headers.get('location'), `${REPO_URL}/releases/download/v1.3.0/ViSUBLY-Setup-1.3.0.exe`);
  const port = await route(req('/download/portable/'), null, impl);
  assert.equal(port.headers.get('location'), `${REPO_URL}/releases/download/v1.3.0/ViSUBLY-Portable-1.3.0.exe`);
});

test('downloads fall back to the Releases page when GitHub fails', async () => {
  const { impl } = fakeGitHub({ broken: true });
  const res = await route(req('/download/windows'), null, impl);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), `${REPO_URL}/releases/latest`);
});

test('/api/latest.json answers JSON, or 503 without caching when GitHub fails', async () => {
  const ok = await route(req('/api/latest.json'), null, fakeGitHub().impl);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('content-type'), /application\/json/);
  const body = await ok.json();
  assert.equal(body.version, '1.2.2');
  const bad = await route(req('/api/latest.json'), null, fakeGitHub({ broken: true }).impl);
  assert.equal(bad.status, 503);
  assert.equal(bad.headers.get('cache-control'), 'no-store');
});

test('/github redirects to the repository; other paths go to the static assets', async () => {
  const gh = await route(req('/github'), null, fakeGitHub().impl);
  assert.equal(gh.headers.get('location'), REPO_URL);
  const env = { ASSETS: { fetch: async (r) => new Response(`asset ${new URL(r.url).pathname}`) } };
  const page = await worker.fetch(req('/en/privacy/'), env, {});
  assert.equal(await page.text(), 'asset /en/privacy/');
});
