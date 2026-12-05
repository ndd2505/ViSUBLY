// Checks the static export in out/ (run `npm run build` first; CI builds before testing).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const out = (p) => new URL(`../out/${p}`, import.meta.url);
const read = (p) => readFileSync(out(p), 'utf8');
const built = existsSync(out('index.html'));
const opts = built ? {} : { skip: 'out/ missing: run npm run build' };

const PAGES = {
  'index.html': 'vi', 'privacy/index.html': 'vi', 'terms/index.html': 'vi',
  'en/index.html': 'en', 'en/privacy/index.html': 'en', 'en/terms/index.html': 'en',
};

test('every page exists with the right <html lang>, a title, canonical and hreflang alternates', opts, () => {
  for (const [file, lang] of Object.entries(PAGES)) {
    const html = read(file);
    assert.match(html, new RegExp(`<html lang="${lang}"`), file);
    assert.match(html, /<title>[^<]+ViSUBLY[^<]*<\/title>|<title>ViSUBLY[^<]*<\/title>/, file);
    assert.match(html, /<link rel="canonical" href="https:\/\/visubly\.duytheegg\.xyz\//, file);
    assert.match(html, /hrefLang="vi"/i, file);
    assert.match(html, /hrefLang="en"/i, file);
    assert.match(html, /og:image" content="https:\/\/visubly\.duytheegg\.xyz\/og\.png"/, file);
  }
});

test('home pages link the download, GitHub, Privacy Policy and Terms (Google checks the home page)', opts, () => {
  for (const [file, pre] of [['index.html', ''], ['en/index.html', '/en']]) {
    const html = read(file);
    assert.match(html, /href="\/download\/windows"/, file);
    assert.match(html, /href="\/download\/portable"/, file);
    assert.match(html, /href="https:\/\/github\.com\/ndd2505\/ViSUBLY"/, file);
    assert.match(html, new RegExp(`href="${pre}/privacy/"`), file);
    assert.match(html, new RegExp(`href="${pre}/terms/"`), file);
    assert.match(html, /application\/ld\+json/, file);
    assert.match(html, /data-hole="grab"/, file);
    assert.match(html, /data-hole="phone"/, file);
    assert.match(html, /data-hole="vault"/, file);
    assert.match(html, /data-anc="vault"/, file);
    assert.match(html, /"featureList":\[/, file);
  }
});

test('chapters are numbered 0..9 in page order for the WebGL stage, the vault right after the iPhone', opts, () => {
  for (const file of ['index.html', 'en/index.html']) {
    const html = read(file);
    const stages = [...html.matchAll(/data-stage="(\d+)"/g)].map((m) => Number(m[1]));
    assert.deepEqual(stages, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], file);
    assert.match(html, /id="iphone" data-stage="5"[\s\S]*id="vault" data-stage="6"/, file);
  }
});

test('privacy pages and terms cover the Vault (encryption, recovery code, iPhone, deletion)', opts, () => {
  const vi = read('privacy/index.html'), en = read('en/privacy/index.html');
  for (const [html, words] of [[vi, ['Kho riêng', 'AES-256-GCM', 'mã khôi phục', 'Hiện trên iPhone', 'xoá thư mục Kho']], [en, ['Vault', 'AES-256-GCM', 'recovery code', 'Show on iPhone', 'delete the Vault folder']]]) {
    for (const w of words) assert.ok(html.includes(w), w);
  }
  assert.match(read('terms/index.html'), /mã khôi phục/);
  assert.match(read('en/terms/index.html'), /recovery code/);
});

test('privacy pages carry the Google Limited Use statement, revoke link and policies', opts, () => {
  for (const file of ['privacy/index.html', 'en/privacy/index.html']) {
    const html = read(file);
    assert.match(html, /Limited Use/, file);
    assert.match(html, /developers\.google\.com\/terms\/api-services-user-data-policy/, file);
    assert.match(html, /myaccount\.google\.com\/permissions/, file);
    assert.match(html, /policies\.google\.com\/privacy/, file);
    assert.match(html, /class="toc"/, file);
  }
  assert.match(read('en/terms/index.html'), /policies\.google\.com\/terms/);
  assert.match(read('terms/index.html'), /pháp luật Việt Nam/);
});

test('no placeholders or design-review leftovers ship', opts, () => {
  for (const file of Object.keys(PAGES)) {
    const html = read(file);
    assert.doesNotMatch(html, /__CONTACT_EMAIL__|\[email liên hệ\]|\[contact email\]|class="placeholder"/, file);
    assert.doesNotMatch(html, /Ghi chú thiết kế|Bản nháp để duyệt|Ghi chú cho người duyệt/, file);
    assert.match(html, /href="mailto:[^"]+@[^"]+"/, file);
  }
});

test('404, sitemap, robots, favicon and social images exist', opts, () => {
  const notFound = read('404.html');
  assert.match(notFound, /noindex/);
  assert.match(notFound, /href="\/en\/"/);
  const sitemap = read('sitemap.xml');
  for (const path of ['/', '/en/', '/privacy/', '/en/privacy/', '/terms/', '/en/terms/']) {
    assert.ok(sitemap.includes(`<loc>https://visubly.duytheegg.xyz${path}</loc>`), path);
  }
  assert.match(read('robots.txt'), /Sitemap: https:\/\/visubly\.duytheegg\.xyz\/sitemap\.xml/);
  for (const file of ['favicon.svg', 'og.png', 'apple-touch-icon.png']) assert.ok(existsSync(out(file)), file);
  const png = readFileSync(out('og.png'));
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 630);
});

test('remote pages exist for both languages, with manifest, Home Screen meta, and a footer link from the home pages', opts, () => {
  for (const [file, lang, pre] of [['remote/index.html', 'vi', ''], ['en/remote/index.html', 'en', '/en']]) {
    const html = read(file);
    assert.match(html, new RegExp(`<html lang="${lang}"`), file);
    assert.match(html, /<title>ViSUBLY Remote/, file);
    assert.match(html, /rel="manifest"/, file);
    assert.match(html, /apple-mobile-web-app-capable/, file);
    assert.match(html, new RegExp(`<link rel="canonical" href="https://visubly\.duytheegg\.xyz${pre}/remote/"`), file);
    assert.match(read(pre ? 'en/index.html' : 'index.html'), new RegExp(`href="${pre}/remote/"`), file);
  }
  assert.match(read('_headers'), /camera=\(self\)/);
});

test('the header leads to Remote: a nav link, and a button for phones (not on the Remote page itself)', opts, () => {
  const headerOf = (file) => (read(file).match(/<header[\s\S]*?<\/header>/) || [''])[0];
  for (const [home, pre] of [['index.html', ''], ['en/index.html', '/en']]) {
    const head = headerOf(home);
    assert.ok(head.includes(`class="btn sm hdr-remote" href="${pre}/remote/"`), `${home}: phone button`);
    const nav = (head.match(/<nav[\s\S]*?<\/nav>/) || [''])[0];
    assert.ok(nav.includes(`href="${pre}/remote/"`), `${home}: nav link`);
  }
  const remoteHead = headerOf('remote/index.html');
  assert.ok(!remoteHead.includes('hdr-remote'), 'no Remote button on the Remote page');
  assert.ok(remoteHead.includes('aria-current="page"'), 'Remote is the current nav item there');
});

test('logo: egg icon + egg-dot wordmark in header and footer, egg favicon and Home Screen icon', opts, () => {
  const html = read('index.html');
  const head = (html.match(/<header[\s\S]*?<\/header>/) || [''])[0];
  const foot = (html.match(/<footer[\s\S]*?<\/footer>/) || [''])[0];
  for (const [name, part] of [['header', head], ['footer', foot]]) {
    assert.ok(/class="brand season-normal"/.test(part), `${name}: brand ships the normal season (the visitor's date picks the rest)`);
    assert.ok(part.includes('aria-label="ViSUBLY"') && part.includes('class="wm-dot"') && part.includes('href="#logo"'), `${name}: egg logo + wordmark`);
  }
  for (const id of ['logo', 'logo-xmas', 'logo-newyear', 'logo-lunar']) assert.ok(html.includes(`<symbol id="${id}" viewBox="0 0 64 64">`), `egg logo symbol ${id}`);
  assert.match(read('favicon.svg'), /Vi tile sitting in the half shell/);
  const png = readFileSync(out('apple-touch-icon.png'));
  assert.equal(png.readUInt32BE(16), 180, 'Home Screen icon is 180 px');
});
