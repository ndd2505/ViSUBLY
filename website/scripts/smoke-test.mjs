// Post-deploy check of the live site. Retries for a minute while a new deploy propagates.
// SITE_URL=https://visubly.duytheegg.xyz node scripts/smoke-test.mjs
const BASE = process.env.SITE_URL || 'https://visubly.duytheegg.xyz';
const checks = [
  ['/', 200, 'Kèm phụ đề'],
  ['/en/', 200, 'With subtitles'],
  ['/privacy/', 200, 'Limited Use'],
  ['/en/terms/', 200, 'Terms of Service'],
  ['/robots.txt', 200, 'Sitemap'],
  ['/sitemap.xml', 200, '/en/privacy/'],
  ['/og.png', 200, null],
  ['/api/latest.json', 200, '"version"'],
  ['/download/windows', 302, 'https://github.com/ndd2505/ViSUBLY/releases/'],
  ['/download/portable', 302, 'https://github.com/ndd2505/ViSUBLY/releases/'],
  ['/github', 302, 'https://github.com/ndd2505/ViSUBLY'],
  ['/definitely-missing-page', 404, '404'],
];

async function check([path, status, expect]) {
  let response;
  try {
    response = await fetch(BASE + path, { redirect: 'manual', headers: { 'User-Agent': 'visubly-smoke-test' }, signal: AbortSignal.timeout(15000) });
  } catch (e) {
    // A brand-new custom domain can refuse connections for a few minutes while its certificate is issued.
    return `${path}: ${e.cause?.code || e.name || 'fetch failed'}`;
  }
  if (response.status !== status) return `${path}: HTTP ${response.status}, expected ${status}`;
  if (status === 302) {
    const location = response.headers.get('location') || '';
    return location.startsWith(expect) ? null : `${path}: redirects to ${location}`;
  }
  if (expect && !(await response.text()).includes(expect)) return `${path}: missing "${expect}"`;
  return null;
}

let failures = [];
// Up to ~4 minutes: a new deploy propagates in seconds, a first Custom Domain attach can take longer.
for (let attempt = 1; attempt <= 16; attempt++) {
  failures = (await Promise.all(checks.map(check))).filter(Boolean);
  if (!failures.length) break;
  console.log(`Attempt ${attempt}: ${failures.length} check(s) failing (${failures[0]}), retrying in 15s`);
  await new Promise((r) => setTimeout(r, 15000));
}
if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log(`All ${checks.length} checks passed for ${BASE}`);
