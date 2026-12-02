// Release lookup and routing for the visubly.duytheegg.xyz Worker (imported by worker/index.js and the tests).
// Worker for visubly.duytheegg.xyz. It runs before the static assets (wrangler.jsonc run_worker_first)
// and answers a few dynamic paths; everything else is the Next.js static export in out/.
//
//   /download/windows   302 -> ViSUBLY-Setup-<version>.exe of the latest GitHub release
//   /download/portable  302 -> ViSUBLY-Portable-<version>.exe
//   /api/latest.json    { version, tag, setup, portable, release } with sizes and SHA-256
//   /github             302 -> the repository
//
// The latest tag comes from the redirect of github.com/<repo>/releases/latest (no GitHub API, so no
// rate limit on shared Cloudflare IPs). Results are cached for 10 minutes; if GitHub fails, downloads
// fall back to the Releases page and the API answers 503 (the page then keeps its built-in values).

export const REPO = 'ndd2505/ViSUBLY';
export const REPO_URL = `https://github.com/${REPO}`;
const LATEST_PAGE = `${REPO_URL}/releases/latest`;
const CACHE_KEY = 'https://visubly.duytheegg.xyz/__cache/latest-release-v1';
const TTL = 600;
const UA = { 'User-Agent': 'visubly-site (+https://visubly.duytheegg.xyz)' };

export function parseSums(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/i.exec(line.trim());
    if (m) out[m[2]] = m[1].toLowerCase();
  }
  return out;
}

/** Reads the latest release without the GitHub API. `fetchImpl` is injectable for tests. */
export async function resolveLatest(fetchImpl = fetch) {
  const res = await fetchImpl(LATEST_PAGE, { redirect: 'manual', headers: UA });
  const location = res.headers.get('location') || '';
  const m = /\/releases\/tag\/(v?(\d+\.\d+\.\d+[\w.-]*))$/.exec(location);
  if (!m) throw new Error(`unexpected latest-release redirect: ${res.status} ${location}`);
  const [, tag, version] = m;
  const base = `${REPO_URL}/releases/download/${tag}/`;
  const files = { setup: `ViSUBLY-Setup-${version}.exe`, portable: `ViSUBLY-Portable-${version}.exe` };
  const size = async (name) => {
    try {
      const r = await fetchImpl(base + name, { method: 'HEAD', redirect: 'follow', headers: UA });
      const n = Number(r.headers.get('content-length'));
      return r.ok && n > 0 ? n : null;
    } catch { return null; }
  };
  const [sums, setupSize, portableSize] = await Promise.all([
    fetchImpl(base + 'SHA256SUMS.txt', { redirect: 'follow', headers: UA }).then((r) => (r.ok ? r.text() : '')).then(parseSums).catch(() => ({})),
    size(files.setup),
    size(files.portable),
  ]);
  return {
    version,
    tag,
    release: `${REPO_URL}/releases/tag/${tag}`,
    setup: { name: files.setup, url: base + files.setup, size: setupSize, sha256: sums[files.setup] || null },
    portable: { name: files.portable, url: base + files.portable, size: portableSize, sha256: sums[files.portable] || null },
  };
}

async function latest(ctx, fetchImpl) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const key = new Request(CACHE_KEY);
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return hit.json();
  }
  const data = await resolveLatest(fetchImpl);
  if (cache) {
    const put = cache.put(key, new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${TTL}` } }));
    if (ctx && ctx.waitUntil) ctx.waitUntil(put); else await put;
  }
  return data;
}

const json = (body, status = 200, maxAge = TTL) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': status === 200 ? `public, max-age=${maxAge}` : 'no-store', 'access-control-allow-origin': '*' },
});

/** Handles the dynamic paths; returns null for anything the static assets should serve. */
export async function route(request, ctx, fetchImpl = fetch) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (path === '/github') return Response.redirect(REPO_URL, 302);
  if (path === '/download/windows' || path === '/download/portable') {
    try {
      const data = await latest(ctx, fetchImpl);
      return Response.redirect(path.endsWith('windows') ? data.setup.url : data.portable.url, 302);
    } catch {
      return Response.redirect(LATEST_PAGE, 302);
    }
  }
  if (path === '/api/latest.json') {
    try {
      const data = await latest(ctx, fetchImpl);
      return json(data);
    } catch (e) {
      return json({ error: 'latest release unavailable', detail: String(e && e.message || e) }, 503);
    }
  }
  return null;
}
