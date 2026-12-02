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
  }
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
