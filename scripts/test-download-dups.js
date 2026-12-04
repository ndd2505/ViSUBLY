// Unit tests for src/main/download-dups.js (duplicate download detection). node scripts/test-download-dups.js
"use strict";
const assert = require("node:assert/strict");
const d = require("../src/main/download-dups");

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

test("page keys ignore tracking params, www, trailing slash, hash, param order", () => {
  const a = d.urlKeys({ pageUrl: "https://www.example.com/watch/123/?utm_source=x&b=2&a=1#t=30" });
  const b = d.urlKeys({ pageUrl: "https://example.com/watch/123?a=1&b=2&fbclid=zz" });
  assert.ok(a.page);
  assert.equal(a.page, b.page);
});

test("different videos on the same site get different page keys", () => {
  assert.notEqual(d.urlKeys({ pageUrl: "https://example.com/watch?v=aaa" }).page, d.urlKeys({ pageUrl: "https://example.com/watch?v=bbb" }).page);
});

test("a bare home page is not a usable key", () => {
  assert.equal(d.urlKeys({ pageUrl: "https://example.com/" }).page, "");
  assert.equal(d.urlKeys({ pageUrl: "https://www.example.com" }).page, "");
});

test("media keys drop signing / expiry params but keep the video id", () => {
  const a = d.urlKeys({ url: "https://cdn.x.net/hls/master.m3u8?id=77&token=abc&expires=1700000000&sig=f00" });
  const b = d.urlKeys({ url: "https://cdn.x.net/hls/master.m3u8?expires=1800000000&id=77&token=zzz" });
  const c = d.urlKeys({ url: "https://cdn.x.net/hls/master.m3u8?id=78&token=abc" });
  assert.equal(a.media, b.media);
  assert.notEqual(a.media, c.media);
});

test("keys are hashes: no readable URL", () => {
  const k = d.urlKeys({ pageUrl: "https://example.com/watch/secret-title", url: "https://cdn.example.com/v/secret.mp4" });
  assert.match(k.page, /^[0-9a-f]{32}$/);
  assert.match(k.media, /^[0-9a-f]{32}$/);
});

test("non-http URLs give no key", () => {
  assert.deepEqual(d.urlKeys({ pageUrl: "blob:https://x/1", url: "data:video/mp4;base64,AAAA" }), { page: "", media: "" });
});

test("names: case, separators, (1) suffix and extension do not matter", () => {
  assert.equal(d.normName("Phim Hay - Tập 01.mp4"), d.normName("phim hay  tập 01 (1)"));
  assert.equal(d.normName("A_B.C"), "a b c");
});

test("names too short, 'video' or the site host are not compared", () => {
  assert.equal(d.usableName("abc"), "");
  assert.equal(d.usableName("Video"), "");
  assert.equal(d.usableName("example.com", "www.example.com"), "");
  assert.equal(d.usableName("Tập 1"), "tập 1");
});

test("heights from resolutions, labels and numbers", () => {
  assert.equal(d.heightOf("1920x1080"), 1080);
  assert.equal(d.heightOf("1280×720"), 720);
  assert.equal(d.heightOf("720p"), 720);
  assert.equal(d.heightOf("2160"), 2160);
  assert.equal(d.heightOf(480), 480);
  assert.equal(d.heightOf("Gốc"), 0);
  assert.equal(d.heightOf(""), 0);
});

test("match strength: media / page+name strong, page medium, name weak, nothing -> null", () => {
  const base = { page: "p1", media: "m1", name: "tập 1" };
  assert.deepEqual(d.compare(base, { page: "", media: "m1", name: "" }), { reasons: ["media"], strength: "strong" });
  assert.deepEqual(d.compare(base, { page: "p1", media: "", name: "tập 1" }), { reasons: ["page", "name"], strength: "strong" });
  assert.equal(d.compare(base, { page: "p1", media: "m2", name: "khác" }).strength, "medium");
  assert.equal(d.compare(base, { page: "p2", media: "m2", name: "tập 1" }).strength, "weak");
  assert.equal(d.compare(base, { page: "p2", media: "m2", name: "khác" }), null);
  assert.equal(d.compare({ page: "", media: "", name: "" }, { page: "", media: "", name: "" }), null);
});

test("sorting: strongest first, then newest", () => {
  const list = d.sortMatches([
    { id: "w", strength: "weak", at: "2026-12-04" },
    { id: "s-old", strength: "strong", at: "2026-01-01" },
    { id: "m", strength: "medium", at: "2026-12-01" },
    { id: "s-new", strength: "strong", at: "2026-12-03" }
  ]);
  assert.deepEqual(list.map((x) => x.id), ["s-new", "s-old", "m", "w"]);
});

console.log(`\n${passed} passed`);
