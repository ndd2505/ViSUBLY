// Unit tests for the qualities the page's player offers (browser-extension/chrome/lib/page-qualities.js).
// Run: node scripts/test-extension-page-qualities.mjs
import assert from 'node:assert/strict';
import { readPageQualities, collectQualitySets } from '../browser-extension/chrome/lib/page-qualities.js';

let passed = 0;
const ok = (name) => { passed += 1; console.log('ok -', name); };

const source = (attrs) => ({ getAttribute: (name) => (name in attrs ? attrs[name] : null) });
const video = (sources) => ({ querySelectorAll: (sel) => (sel === 'source' ? sources.map(source) : []) });
const fakeDoc = ({ scripts = [], videos = [], baseURI = 'https://tube.example/videos/some-clip/' } = {}) => ({
  baseURI,
  scripts: scripts.map((textContent) => ({ textContent })),
  querySelectorAll: (sel) => (sel === 'video' ? videos.map(video) : []),
});

// KVS player settings as sites print them (single quotes, escaped slashes in some, a label per quality).
const kvsScript = `
  var flashvars = {
    video_id: '629477', license_code: '$123456789012345', rnd: '1796709756',
    video_url: 'https://tube.example/get_file/47/aaaa/629000/629477/629477_360p.mp4/?v-acctoken=x1', postfix: '.mp4',
    video_url_text: '360p',
    video_alt_url: 'https://tube.example/get_file/47/bbbb/629000/629477/629477.mp4/?v-acctoken=x2',
    video_alt_url_text: '480p',
    video_alt_url2: 'https:\\/\\/tube.example\\/get_file\\/47\\/cccc\\/629000\\/629477\\/629477_720p.mp4\\/?v-acctoken=x3&amp;br=1',
    video_alt_url2_text: '720p', video_alt_url2_hd: '1', default_slot: '3',
    video_alt_url3: 'https://tube.example/get_file/47/dddd/629000/629477/629477_1080p.mp4/?v-acctoken=x4',
    video_alt_url3_text: '1080p', video_alt_url3_fhd: '1',
    video_alt_url4: '/get_file/47/eeee/629000/629477/629477_1440p.mp4/?v-acctoken=x5',
    video_alt_url4_text: '1440p', video_alt_url4_fhd: '1',
    preview_url: 'https://tube.example/contents/videos_screenshots/629000/629477/preview.jpg'
  };
  var player = kt_player('kt_player', 'player.swf', '100%', '100%', flashvars);`;

// 1. KVS settings: every quality, with its height, absolute and unescaped
{
  const { sets } = readPageQualities(fakeDoc({ scripts: ['var a = 1;', kvsScript] }));
  assert.equal(sets.length, 1);
  assert.equal(sets[0].source, 'kvs');
  assert.deepEqual(sets[0].variants.map((v) => v.height), [360, 480, 720, 1080, 1440]);
  assert.deepEqual(sets[0].variants.map((v) => v.label), ['360p', '480p', '720p', '1080p', '1440p']);
  assert.equal(sets[0].variants[2].url, 'https://tube.example/get_file/47/cccc/629000/629477/629477_720p.mp4/?v-acctoken=x3&br=1', 'unescaped');
  assert.equal(sets[0].variants[4].url, 'https://tube.example/get_file/47/eeee/629000/629477/629477_1440p.mp4/?v-acctoken=x5', 'relative link made absolute');
  ok('KVS player settings');
}

// 2. heights from the file name when a label is missing; quoted keys; scrambled links skipped
{
  const text = `{"video_url": "https://tube.example/get_file/1/a/1/1/1_480p.mp4/", "video_alt_url": "https://tube.example/get_file/1/b/1/1/1_720p.mp4/",
    "video_alt_url2": "function/0/https://tube.example/get_file/1/c/1/1/1_1080p.mp4/"}`;
  const { sets } = readPageQualities(fakeDoc({ scripts: [text] }));
  assert.equal(sets.length, 1);
  assert.deepEqual(sets[0].variants.map((v) => v.height), [480, 720], 'license-scrambled link skipped');
  const scrambled = readPageQualities(fakeDoc({ scripts: [`video_url: 'function/0/https://t.example/a_480p.mp4/', video_alt_url: 'function/0/https://t.example/a_720p.mp4/'`] }));
  assert.equal(scrambled.sets.length, 0, 'all scrambled: nothing');
  assert.equal(readPageQualities(fakeDoc({ scripts: [`video_url: 'https://t.example/a.mp4'`] })).sets.length, 0, 'one quality is no choice');
  assert.equal(readPageQualities(fakeDoc({ scripts: ['var video_title = "x"; var video_url_hd = 1;'] })).sets.length, 0);
  ok('KVS: heights from names, scrambled links skipped');
}

// 3. <video><source label|size|res> quality pickers; format fallbacks are not qualities
{
  const { sets } = readPageQualities(fakeDoc({
    videos: [
      [{ src: '/media/clip-1080.mp4', label: '1080p HD' }, { src: '/media/clip-720.mp4', size: '720' }, { src: 'https://cdn.example/clip-480.mp4', res: '480' }, { src: 'blob:x', label: '360p' }],
      [{ src: '/media/a.webm', type: 'video/webm' }, { src: '/media/a.mp4', type: 'video/mp4' }],
      [{ src: '/media/b-4k.mp4', title: '4K' }, { src: '/media/b-2k.mp4', 'data-quality': '2K' }],
    ],
  }));
  assert.equal(sets.length, 2);
  assert.deepEqual(sets[0].variants.map((v) => [v.height, v.url]), [
    [1080, 'https://tube.example/media/clip-1080.mp4'], [720, 'https://tube.example/media/clip-720.mp4'], [480, 'https://cdn.example/clip-480.mp4'],
  ]);
  assert.deepEqual(sets[1].variants.map((v) => v.height), [2160, 1440], '4K / 2K labels');
  ok('<source> quality pickers');
}

// 4. collecting the frames' answers: valid links only, no duplicates, limits
{
  const a = readPageQualities(fakeDoc({ scripts: [kvsScript] }));
  const b = readPageQualities(fakeDoc({ scripts: [kvsScript] })); // same player seen by two frames
  const junk = { sets: [{ variants: [{ url: 'javascript:alert(1)', height: 720 }, { url: 'https://x.example/a.mp4', height: 99999 }] }] };
  const out = collectQualitySets([a, null, b, junk, 'nope', { sets: 'x' }]);
  assert.equal(out.length, 1, 'duplicates and junk dropped');
  assert.equal(out[0].variants.length, 5);
  const big = { sets: Array.from({ length: 9 }, (_, i) => ({ variants: Array.from({ length: 20 }, (_, j) => ({ url: `https://x.example/${i}/${j}_720p.mp4`, height: 720, label: 'x'.repeat(50) })) })) };
  const capped = collectQualitySets([big]);
  assert.equal(capped.length, 6);
  assert.equal(capped[0].variants.length, 12);
  assert.equal(capped[0].variants[0].label.length, 24);
  assert.equal(collectQualitySets([{ sets: [{ variants: [{ url: 'https://x.example/a_720p.mp4?a=1', height: 720 }, { url: 'https://x.example/a_720p.mp4?a=2', height: 720 }] }] }]).length, 0, 'same file twice is one quality');
  ok('frame answers are cleaned and capped');
}

// 5. readPageQualities must stay self-contained (chrome.scripting.executeScript serialises it)
{
  const src = readPageQualities.toString();
  assert.ok(!/\bstreamKey\b|\bimport\b|\bcollectQualitySets\b/.test(src), 'no outside references');
  const fn = new Function(`return (${src})`)();
  assert.equal(fn(fakeDoc({ scripts: [kvsScript] })).sets[0].variants.length, 5);
  ok('reader is self-contained');
}

console.log(`ALL PASSED (${passed})`);
