// Unit tests for the Chrome extension's page image pick (browser-extension/chrome/lib/page-image.js), the cover art
// the app embeds into downloads. Run: node scripts/test-extension-page-image.mjs
import assert from 'node:assert/strict';
import { pickPageImage, readPageImage } from '../browser-extension/chrome/lib/page-image.js';

let passed = 0;
const ok = (name) => { passed += 1; console.log('ok -', name); };
const frame = (extra = {}) => ({ poster: '', posterScore: 0, og: '', tw: '', top: false, ...extra });

assert.equal(pickPageImage([]), '');
assert.equal(pickPageImage(undefined), '');
assert.equal(pickPageImage([null, undefined, 'x', frame({ top: true })]), '');
ok('nothing found -> empty (the app then picks a frame)');

assert.equal(pickPageImage([frame({ top: true, og: 'https://s.example/og.jpg', tw: 'https://s.example/tw.jpg' })]), 'https://s.example/og.jpg');
assert.equal(pickPageImage([frame({ top: true, tw: 'https://s.example/tw.jpg' })]), 'https://s.example/tw.jpg');
ok('og:image first, then twitter:image');

assert.equal(pickPageImage([
  frame({ top: true, og: 'https://s.example/og.jpg' }),
  frame({ poster: 'https://player.example/poster.jpg', posterScore: 100 }),
]), 'https://player.example/poster.jpg');
ok('a video poster (even in an embedded player frame) beats og:image');

assert.equal(pickPageImage([
  frame({ top: true, poster: 'https://s.example/ad.jpg', posterScore: 300 * 250 }),
  frame({ poster: 'https://player.example/main.jpg', posterScore: 1280 * 720 }),
]), 'https://player.example/main.jpg');
ok('the biggest / playing poster wins across frames, not the first frame');

assert.equal(pickPageImage([
  frame({ og: 'https://ads.example/og.jpg' }),
  frame({ top: true, og: 'https://s.example/og.jpg' }),
]), 'https://s.example/og.jpg');
assert.equal(pickPageImage([frame({ og: 'https://player.example/og.jpg' })]), 'https://player.example/og.jpg');
ok("the top page's og:image beats a sub-frame's; a sub-frame's is the last resort");

assert.equal(pickPageImage([frame({ top: true, poster: 'data:image/png;base64,AAAA', posterScore: 9, og: 'https://s.example/og.jpg' })]), 'https://s.example/og.jpg');
assert.equal(pickPageImage([frame({ top: true, poster: 'blob:https://s.example/1', posterScore: 9 })]), '');
assert.equal(pickPageImage([frame({ top: true, og: 'javascript:alert(1)' })]), '');
assert.equal(pickPageImage([frame({ top: true, og: 'https://s.example/' + 'a'.repeat(2100) })]), '');
ok('data:, blob:, javascript: and over-long URLs are skipped');

assert.equal(typeof readPageImage, 'function');
assert.ok(!/\bimport\b|\bexport\b/.test(readPageImage.toString()), 'readPageImage must be self-contained (it is serialised into the page)');
ok('readPageImage is self-contained');

console.log(`\n${passed} passed`);
