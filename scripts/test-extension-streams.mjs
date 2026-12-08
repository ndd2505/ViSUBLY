// Unit tests for the Chrome extension's stream grouping (browser-extension/chrome/lib/streams.js).
// Run: node scripts/test-extension-streams.mjs
import assert from 'node:assert/strict';
import {
  upsertStream, buildGroups, isShortGroup, isRenditionChild, pickBestGroup, describeGroups,
  markPlaybackStart, formatDuration, formatApproxSize, streamKey, SHORT_MP4_BYTES,
  noteSegment, findPlayingGroup, isSegmentLike, classifyUrl, splitGroups, mainVideoFrame, isSideGroup,
  looksEncryptedText, isImageDisguisedMedia, canRecordHost, ENCRYPTED_TEXT_RE,
} from '../browser-extension/chrome/lib/streams.js';

let passed = 0;
const ok = (name) => { passed += 1; console.log('ok -', name); };
let clock = 1_000_000;
const add = (list, url, type = 'hls', extra = {}) => {
  clock += 1000;
  return upsertStream(list, { url, type, headers: {}, ...extra }, { now: clock, pageUrl: 'https://site.example/watch/1', pageTitle: 'Phim hay', ...(extra.ctx || {}) });
};
const masterProbe = (base, durationSec = 2472, extra = {}) => ({
  ok: true, kind: 'master', durationSec, isLive: false, isShort: false, renditions: [],
  variants: [
    { url: `${base}/1080/index.m3u8`, height: 1080, resolution: '1920x1080', bandwidth: 6e6, estBytes: Math.round(6e6 * durationSec / 8) },
    { url: `${base}/720/index.m3u8`, height: 720, resolution: '1280x720', bandwidth: 3e6, estBytes: Math.round(3e6 * durationSec / 8) },
    { url: `${base}/480/index.m3u8`, height: 480, resolution: '854x480', bandwidth: 1.4e6, estBytes: Math.round(1.4e6 * durationSec / 8) },
  ],
  ...extra,
});

// 1. master + 3 variant children -> one group (both before and after probing)
{
  const base = 'https://cdn.example.com/v/abc123';
  const list = [];
  add(list, `${base}/index.m3u8?t=1`);
  add(list, `${base}/1080/index.m3u8?t=1`);
  add(list, `${base}/720/index.m3u8?t=1`);
  add(list, `${base}/480/index.m3u8?t=1`);
  let groups = buildGroups(list);
  assert.equal(groups.length, 1, 'heuristic merges renditions before probing');
  assert.equal(groups[0].members.length, 4);
  assert.equal(groups[0].root.url, `${base}/index.m3u8?t=1`);
  const probes = { [streamKey(`${base}/index.m3u8`)]: masterProbe(base) };
  groups = buildGroups(list, probes);
  assert.equal(groups.length, 1); assert.equal(groups[0].members.length, 4);
  const view = describeGroups(groups, { pageTitle: 'Phim hay' });
  assert.equal(view.groups.length, 1); assert.equal(view.short.length, 0);
  assert.equal(view.groups[0].title, 'Phim hay');
  assert.equal(view.groups[0].duration, '41:12');
  assert.deepEqual(view.groups[0].variants.map((v) => v.label), ['1080p', '720p', '480p']);
  assert.equal(view.groups[0].variants[0].size, '~1.7 GB');
  ok('master + 3 variants merge into one group (heuristic and probe)');
}

// 1b. renditions with opaque names only merge once the master is probed
{
  const base = 'https://media.example.net/p/x';
  const list = [];
  add(list, `${base}/master.m3u8`);
  add(list, `${base}/index-v1-a1.m3u8`);
  add(list, `${base}/index-v2-a1.m3u8`);
  assert.equal(buildGroups(list).length, 3, 'opaque names are not guessed');
  const probes = {
    [streamKey(`${base}/master.m3u8`)]: {
      ok: true, kind: 'master', durationSec: 600, isLive: false, isShort: false, renditions: [],
      variants: [{ url: `${base}/index-v1-a1.m3u8`, height: 1080 }, { url: `${base}/index-v2-a1.m3u8`, height: 720 }],
    },
  };
  const groups = buildGroups(list, probes);
  assert.equal(groups.length, 1); assert.equal(groups[0].members.length, 3);
  ok('probed master adopts its variant playlists');
}

// 2. two separate videos stay two groups
{
  const list = [];
  add(list, 'https://cdn.example.com/v/abc123/index.m3u8');
  add(list, 'https://cdn.example.com/v/abc123/1080/index.m3u8');
  add(list, 'https://cdn.example.com/v/def456/index.m3u8');
  add(list, 'https://cdn.example.com/v/def456/720/index.m3u8');
  const groups = buildGroups(list);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map((g) => g.members.length), [2, 2]);
  const view = describeGroups(groups, { pageTitle: 'Trang' });
  assert.deepEqual(view.groups.map((g) => g.title).sort(), ['Video 1', 'Video 2']);
  assert.ok(view.groups.every((g) => /abc123|def456/.test(g.hint)), 'multi-group cards carry a filename hint');
  ok('two separate videos stay two groups');
}

// 3. short previews are flagged (probe isShort; small mp4 without duration)
{
  const list = [];
  add(list, 'https://cdn.example.com/v/main/index.m3u8');
  add(list, 'https://cdn.example.com/previews/p1/index.m3u8');
  add(list, 'https://cdn.example.com/previews/p2/index.m3u8');
  add(list, 'https://cdn.example.com/teaser.mp4', 'mp4', { sizeHint: 3 * 1024 * 1024 });
  add(list, 'https://cdn.example.com/full.mp4', 'mp4', { sizeHint: SHORT_MP4_BYTES + 1 });
  add(list, 'https://cdn.example.com/unknown.mp4', 'mp4', { sizeHint: 0 });
  const shortProbe = { ok: true, kind: 'media', variants: [], durationSec: 15, isLive: false, isShort: true };
  const probes = {
    [streamKey('https://cdn.example.com/v/main/index.m3u8')]: masterProbe('https://cdn.example.com/v/main', 180),
    [streamKey('https://cdn.example.com/previews/p1/index.m3u8')]: shortProbe,
    [streamKey('https://cdn.example.com/previews/p2/index.m3u8')]: shortProbe,
  };
  const groups = buildGroups(list, probes);
  const flags = Object.fromEntries(groups.map((g) => [g.root.url.split('/').slice(-2).join('/'), isShortGroup(g)]));
  assert.deepEqual(flags, {
    'main/index.m3u8': false, 'p1/index.m3u8': true, 'p2/index.m3u8': true,
    'cdn.example.com/teaser.mp4': true, 'cdn.example.com/full.mp4': false, 'cdn.example.com/unknown.mp4': false,
  });
  const view = describeGroups(groups, { pageTitle: 'Trang' });
  assert.equal(view.groups.length, 3); assert.equal(view.short.length, 3);
  assert.equal(view.short[0].title.startsWith('Video ngắn'), true);
  // A live stream is never "short" just because its window is small.
  const live = buildGroups([{ id: 'l', key: 'k', url: 'https://x.example/live.m3u8', type: 'hls', seq: 1, detectedAt: 1 }],
    { k: { ok: true, kind: 'media', variants: [], durationSec: 0, isLive: true, isShort: false } });
  assert.equal(isShortGroup(live[0]), false);
  assert.equal(describeGroups(live).groups[0].isLive, true);
  ok('short previews are flagged; unknown stays normal');
}

// 4. identical URLs dedupe
{
  const list = [];
  add(list, 'https://cdn.example.com/v/abc/index.m3u8?sig=1');
  add(list, 'https://cdn.example.com/v/abc/index.m3u8?sig=2');
  add(list, 'https://cdn.example.com/v/abc/index.m3u8?sig=2');
  assert.equal(list.length, 1);
  assert.equal(list[0].url, 'https://cdn.example.com/v/abc/index.m3u8?sig=2', 'keeps the freshest URL');
  assert.ok(list[0].detectedAt > list[0].firstSeenAt);
  ok('identical URLs dedupe');
}

// 5. the heuristic does not over-merge unrelated playlists under one CDN root
{
  const root = 'https://cdn.example.com/hls';
  const list = [];
  add(list, `${root}/master.m3u8`);
  add(list, `${root}/a8f3k2/master.m3u8`);
  add(list, `${root}/a8f3k2/720/index.m3u8`);
  add(list, `${root}/teaser-2024/index.m3u8`);
  add(list, `${root}/2024/index.m3u8`);
  add(list, `${root}/preview/clip/index.m3u8`);
  add(list, `${root}/other-video-2024/index.m3u8`);
  add(list, `${root}/x9y8z7w6/index.m3u8`);
  add(list, `${root}/index.m3u8`); // same folder, plain name: a different playlist until probed
  const groups = buildGroups(list);
  const roots = groups.map((g) => g.root.url.slice(root.length + 1));
  assert.deepEqual(roots, [
    'master.m3u8', 'a8f3k2/master.m3u8', 'teaser-2024/index.m3u8', '2024/index.m3u8', 'preview/clip/index.m3u8',
    'other-video-2024/index.m3u8', 'x9y8z7w6/index.m3u8', 'index.m3u8',
  ]);
  assert.equal(groups[1].members.length, 2, 'the 720 rendition joins its own folder master, not the root one');
  assert.equal(isRenditionChild(`${root}/a/master.m3u8`, `${root}/b/720/index.m3u8`), false);
  assert.equal(isRenditionChild(`${root}/a/master.m3u8`, `${root}/a/video_720p.m3u8`), true);
  assert.equal(isRenditionChild(`${root}/a/playlist.m3u8`, `${root}/a/chunklist_w1234_b800000.m3u8`), true);
  assert.equal(isRenditionChild(`${root}/a/master.m3u8`, `${root}/a/hd/index.m3u8`), true);
  assert.equal(isRenditionChild(`${root}/a/master.m3u8`, `${root}/a/stream_1/index.m3u8`), true);
  assert.equal(isRenditionChild(`${root}/a/m.m3u8?tok=abc`, `${root}/a/q/index.m3u8?tok=abc`), true, 'same signed query');
  assert.equal(isRenditionChild(`${root}/a/m.m3u8?tok=abc`, `${root}/a/q/index.m3u8?tok=xyz`), false);
  assert.equal(isRenditionChild('https://other.example/hls/a/master.m3u8', `${root}/a/720/index.m3u8`), false);
  ok('heuristic does not over-merge unrelated playlists from the same CDN root');
}

// 6. best group for the pill: non-short, detected during playback, duration match, else score
{
  const list = [];
  add(list, 'https://cdn.example.com/v/main/index.m3u8');
  add(list, 'https://cdn.example.com/v/other/index.m3u8');
  markPlaybackStart(list, clock + 500); // main video started: both fetched within the window
  add(list, 'https://cdn.example.com/previews/p1/index.m3u8', 'hls', { ctx: { playing: true } }); // hover preview while playing
  const probes = {
    [streamKey('https://cdn.example.com/previews/p1/index.m3u8')]: { ok: true, kind: 'media', variants: [], durationSec: 15, isLive: false, isShort: true },
    [streamKey('https://cdn.example.com/v/main/index.m3u8')]: masterProbe('https://cdn.example.com/v/main', 2472),
    [streamKey('https://cdn.example.com/v/other/index.m3u8')]: masterProbe('https://cdn.example.com/v/other', 95),
  };
  const groups = buildGroups(list, probes);
  assert.equal(pickBestGroup(groups, { duration: 2472.1 }).root.url, 'https://cdn.example.com/v/main/index.m3u8', 'duration match');
  assert.equal(pickBestGroup(groups, { duration: 95 }).root.url, 'https://cdn.example.com/v/other/index.m3u8');
  const best = pickBestGroup(groups, {});
  assert.equal(isShortGroup(best), false, 'never the preview while a normal group exists');
  const mp4 = [];
  add(mp4, 'https://cdn.example.com/a.mp4', 'mp4', { sizeHint: 9e8 });
  add(mp4, 'https://cdn.example.com/b.mp4', 'mp4', { sizeHint: 8e8 });
  assert.equal(pickBestGroup(buildGroups(mp4), { src: 'https://cdn.example.com/b.mp4' }).root.url, 'https://cdn.example.com/b.mp4', 'direct src match');
  assert.equal(pickBestGroup([], {}), null);
  ok('pill picks the main video, not a preview');
}

// 8. "Đang phát": segment activity marks the playlist being played (reload / several videos)
{
  const list = [];
  add(list, 'https://cdn.example.com/v/first/index.m3u8');
  add(list, 'https://cdn.example.com/v/first/720/index.m3u8');
  add(list, 'https://cdn.example.com/v/second/index.m3u8');
  add(list, 'https://cdn.example.com/v/second/1080/index.m3u8');
  const t0 = clock + 1000;
  // The first video played earlier: its segments were fetched long ago.
  assert.equal(noteSegment(list, 'https://cdn.example.com/v/first/720/seg_00041.ts', t0), streamKey('https://cdn.example.com/v/first/720/index.m3u8'));
  // Now the second one is playing: its 1080p rendition fetches segments.
  const t1 = t0 + 60000;
  assert.equal(noteSegment(list, 'https://cdn.example.com/v/second/1080/seg_00003.ts', t1), streamKey('https://cdn.example.com/v/second/1080/index.m3u8'), 'longest folder prefix wins');
  assert.equal(noteSegment(list, 'https://other.example/seg.ts', t1), null, 'other origin ignored');
  const groups = buildGroups(list);
  assert.equal(groups.length, 2);
  const playing = findPlayingGroup(groups, { playing: true, at: t1 }, t1 + 2000);
  assert.equal(playing.root.url, 'https://cdn.example.com/v/second/index.m3u8', 'the video fetching segments now');
  assert.equal(findPlayingGroup(groups, { playing: true, at: t1 }, t1 + 60000), null, 'stale activity and no other evidence: no label rather than a wrong one');
  const view = describeGroups(groups, { playingId: playing.id, playState: 'playing' });
  assert.equal(view.groups[0].id, playing.id, 'playing card first');
  assert.equal(view.groups[0].playing, 'playing');
  assert.equal(view.groups[1].playing, '');
  assert.equal(describeGroups(groups, { playingId: playing.id, playState: 'paused' }).groups[0].playing, 'paused');
  assert.equal(pickBestGroup(groups, { playing: true, at: t1 }, t1 + 2000).id, playing.id, 'pill sends the playing video');
  ok('segment activity tells which video is playing');
}

// 9. segment detection: extensions and content types
{
  assert.equal(isSegmentLike('/v/a/seg_001.ts'), true);
  assert.equal(isSegmentLike('/v/a/chunk-5.m4s'), true);
  assert.equal(isSegmentLike('/v/a/frag', 'video/iso.segment'), true);
  assert.equal(isSegmentLike('/v/a/frag', 'video/mp2t'), true);
  assert.equal(isSegmentLike('/v/a/part', 'video/mp4'), true, 'extension-less fMP4 fragment');
  assert.equal(isSegmentLike('/v/a/movie.mp4', 'video/mp4'), false, 'a real mp4 file is not a segment');
  assert.equal(isSegmentLike('/v/a/index.m3u8', 'application/vnd.apple.mpegurl'), false);
  ok('segment detection');
}

// 10. page sessions: videos from before an in-site navigation go to "previous"
{
  const list = [];
  add(list, 'https://cdn.example.com/v/old/index.m3u8', 'hls', { ctx: { navId: 1 } });
  add(list, 'https://cdn.example.com/v/new/index.m3u8', 'hls', { ctx: { navId: 2 } });
  const groups = buildGroups(list);
  const view = describeGroups(groups, { navId: 2 });
  assert.equal(view.groups.length, 1);
  assert.equal(view.groups[0].hint, '');
  assert.equal(view.previous.length, 1);
  assert.equal(view.previous[0].title, 'Video trước đó 1');
  // Re-requested on the new page -> belongs to the current page again.
  add(list, 'https://cdn.example.com/v/old/index.m3u8', 'hls', { ctx: { navId: 2 } });
  assert.equal(describeGroups(buildGroups(list), { navId: 2 }).previous.length, 0);
  assert.equal(describeGroups(groups).previous.length, 0, 'no navId: everything is current (old callers)');
  ok('page sessions split current and previous videos');
}

// 11. file links ending with a slash (KVS: /get_file/…/123_720p.mp4/) are files, not fMP4 segments
{
  const u = 'https://tube.example/get_file/47/0123456789abcdef0123456789abcdef/629000/629477/629477_720p.mp4/?v-acctoken=x';
  assert.equal(classifyUrl(u), 'mp4');
  assert.equal(isSegmentLike(new URL(u).pathname, 'video/mp4'), false, 'a .mp4/ file answered directly');
  assert.equal(isSegmentLike('/v/a/part/', 'video/mp4'), true, 'extension-less fragment with a slash is still one');
  assert.equal(isSegmentLike('/v/a/seg_001.ts/'), true);
  assert.equal(classifyUrl('https://x.example/a/index.m3u8/'), 'hls');
  ok('file links ending with a slash');
}

// KVS-like page: one file video in 5 qualities (only the played ones are on the network), live cam ads in iframes.
const KVS = 'https://tube.example/get_file/47';
const kvsUrl = (hash, file) => `${KVS}/${hash}/629000/629477/${file}/?v-acctoken=t${hash.slice(0, 3)}`;
const kvsSet = {
  variants: [
    { url: kvsUrl('a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', '629477_360p.mp4'), height: 360, label: '360p' },
    { url: kvsUrl('b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2', '629477.mp4'), height: 480, label: '480p' },
    { url: kvsUrl('c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3', '629477_720p.mp4'), height: 720, label: '720p' },
    { url: kvsUrl('d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4', '629477_1080p.mp4'), height: 1080, label: '1080p' },
    { url: kvsUrl('e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5', '629477_1440p.mp4'), height: 1440, label: '1440p' },
  ],
};
const CAM_A = 'https://edge-hls.camcdn.example/hls/256309875/256309875_480p.m3u8';
const CAM_A_MIRROR = 'https://media-hls.camcdn.example/hls/256309875/256309875_480p.m3u8';
const CAM_B = 'https://edge-hls.camcdn.example/hls/216734063/216734063_480p.m3u8';
const liveProbe = { ok: true, kind: 'master', durationSec: 0, isLive: true, isShort: false, renditions: [], variants: [{ url: CAM_B.replace('_480p', '_240p'), height: 240 }] };
const frameVideos = { 0: { area: 1060 * 596, playing: true }, 7: { area: 300 * 250, playing: true }, 9: { area: 300 * 250, playing: true } };

// 12. the qualities the page's player offers turn the file video into one card with quality buttons
{
  const list = [];
  add(list, kvsSet.variants[2].url, 'mp4', { sizeHint: 60e6, frameId: 0 }); // 720p loaded by default
  add(list, kvsSet.variants[3].url, 'mp4', { sizeHint: 118e6, frameId: 0 }); // the user switched to 1080p
  assert.equal(buildGroups(list).length, 2, 'without the page settings: two unrelated files');
  const groups = buildGroups(list, {}, { qualitySets: [kvsSet] });
  assert.equal(groups.length, 1, 'qualities of one video merge');
  assert.equal(groups[0].members.length, 2);
  assert.equal(groups[0].qualities.length, 5);
  assert.equal(isShortGroup(buildGroups([list[0]].map((s) => ({ ...s, sizeHint: 3e6 })), {}, { qualitySets: [kvsSet] })[0]), false, 'a small file the player offers in several qualities is no preview');
  const playback = { playing: true, duration: 264, src: `${kvsSet.variants[3].url}&rnd=1796709756` };
  const playing = findPlayingGroup(groups, playback);
  assert.equal(playing && playing.id, groups[0].id, 'the <video> src (any quality, any query) finds the card');
  const view = describeGroups(groups, { pageTitle: 'Clip', playingId: playing.id, playingDuration: 264 });
  assert.equal(view.groups.length, 1);
  assert.equal(view.groups[0].title, 'Clip');
  assert.deepEqual(view.groups[0].variants.map((v) => v.label), ['1440p', '1080p', '720p', '480p', '360p']);
  assert.deepEqual(view.groups[0].variants.map((v) => v.size), ['', '~113 MB', '~57 MB', '', ''], 'sizes of the qualities already loaded');
  assert.equal(view.groups[0].duration, '4:24', "the page video's duration");
  assert.equal(view.groups[0].size, '', 'no single size for a card with qualities');
  // A set that names none of the files seen changes nothing; HLS is never matched.
  const other = { variants: [{ url: 'https://tube.example/get_file/1/x/1/1/1_720p.mp4/', height: 720 }, { url: 'https://tube.example/get_file/1/y/1/1/1_1080p.mp4/', height: 1080 }] };
  assert.equal(buildGroups(list, {}, { qualitySets: [other] }).length, 2);
  assert.equal(buildGroups(list, {}, { qualitySets: [{ variants: [kvsSet.variants[2]] }] }).length, 2, 'a one-quality set is ignored');
  ok('file video: the page player qualities make one card');
}

// 13. live cam ads in small iframes go to "Luồng phụ"; mirrors of one stream are one; the badge counts the video
{
  const list = [];
  add(list, CAM_A, 'hls', { frameId: 7 });
  add(list, CAM_A_MIRROR, 'hls', { frameId: 7 });
  add(list, CAM_B, 'hls', { frameId: 9 });
  add(list, kvsSet.variants[2].url, 'mp4', { sizeHint: 60e6, frameId: 0 });
  const probes = { [streamKey(CAM_B)]: liveProbe };
  const groups = buildGroups(list, probes, { qualitySets: [kvsSet] });
  assert.equal(groups.length, 3, 'the cam stream on two hosts is one group');
  assert.equal(mainVideoFrame(frameVideos).id, 0);
  const playback = { playing: true, duration: 264, src: kvsSet.variants[2].url };
  const playing = findPlayingGroup(groups, playback, Date.now(), frameVideos);
  assert.equal(playing.type, 'mp4');
  const parts = splitGroups(groups, { playingId: playing.id, frameVideos });
  assert.equal(parts.normal.length, 1, 'the badge counts one video');
  assert.equal(parts.normal[0].id, playing.id);
  assert.equal(parts.side.length, 2, 'unprobed cam in a small frame and the probed live one');
  const view = describeGroups(groups, { playingId: playing.id, frameVideos });
  assert.deepEqual(view.side.map((g) => g.title), ['Luồng phụ 1', 'Luồng phụ 2']);
  assert.equal(view.groups[0].variants.length, 5);
  // Without frame sizes (older content script): nothing is moved aside.
  assert.equal(splitGroups(groups, { playingId: playing.id }).side.length, 0);
  // A live stream of the main video's frame is the page's own: never aside.
  assert.equal(isSideGroup({ id: 'x', frames: [0], probe: liveProbe }, { frameVideos }), false);
  // A live stream from a frame without a video report is aside only once the app says it is live.
  assert.equal(isSideGroup({ id: 'x', frames: [12] }, { frameVideos }), false);
  assert.equal(isSideGroup({ id: 'x', frames: [12], probe: liveProbe }, { frameVideos }), true);
  assert.equal(isSideGroup({ id: 'x', frames: [-1], probe: liveProbe }, { frameVideos }), false, 'unknown frame (service worker)');
  // A big embedded player in an iframe is the main video, the page frame's banner is the side one.
  const embed = { 0: { area: 300 * 250 }, 4: { area: 1280 * 720 } };
  assert.equal(mainVideoFrame(embed).id, 4);
  assert.equal(isSideGroup({ id: 'x', frames: [4] }, { frameVideos: embed }), false);
  assert.equal(isSideGroup({ id: 'x', frames: [0] }, { frameVideos: embed }), true);
  // Only banner-sized videos reported (the real player is in a frame the content script cannot see): judge nothing.
  const banners = { 7: { area: 300 * 250, playing: true }, 9: { area: 300 * 250 } };
  assert.equal(mainVideoFrame(banners), null);
  assert.equal(isSideGroup({ id: 'x', frames: [12], probe: liveProbe }, { frameVideos: banners }), false);
  ok('cam ads in iframes go aside, mirrors merge, the video stays');
}

// 14. only ad-like streams on the page: they stay listed; the playing one is never aside
{
  const list = [];
  add(list, CAM_A, 'hls', { frameId: 7 });
  add(list, CAM_B, 'hls', { frameId: 9 });
  const groups = buildGroups(list, { [streamKey(CAM_B)]: liveProbe });
  const parts = splitGroups(groups, { frameVideos });
  assert.equal(parts.normal.length, 2, 'never hide the only videos there are');
  assert.equal(parts.side.length, 0);
  const g = groups.find((x) => x.root.url === CAM_B);
  assert.equal(isSideGroup(g, { playingId: g.id, frameVideos }), false);
  ok('only side streams: still listed');
}

// 15. "Đang phát": live segments of an ad iframe do not beat the main video's frame
{
  const list = [];
  add(list, 'https://cdn.example.com/v/main/index.m3u8', 'hls', { frameId: 0 });
  add(list, CAM_B, 'hls', { frameId: 9 });
  const now = clock + 5000;
  noteSegment(list, 'https://cdn.example.com/v/main/seg_1.ts', now - 8000);
  noteSegment(list, CAM_B.replace('216734063_480p.m3u8', 'seg_99.ts'), now - 500);
  const groups = buildGroups(list);
  assert.equal(findPlayingGroup(groups, { playing: true, at: now }, now).root.url, CAM_B, 'old behaviour without frame info');
  assert.equal(findPlayingGroup(groups, { playing: true, at: now }, now, frameVideos).root.url, 'https://cdn.example.com/v/main/index.m3u8');
  assert.equal(pickBestGroup(groups, {}, now + 60000, frameVideos).root.url, 'https://cdn.example.com/v/main/index.m3u8', 'pill never picks the ad stream');
  ok('playing video comes from the main video frame');
}

// 7. formatting
assert.equal(formatDuration(2472), '41:12'); assert.equal(formatDuration(3725), '1:02:05'); assert.equal(formatDuration(0), '');
assert.equal(formatApproxSize(1.1 * 1024 ** 3), '~1.1 GB'); assert.equal(formatApproxSize(640 * 1024 ** 2), '~640 MB');
ok('duration and size labels');

// hidden video (add-on diagnosis): encrypted playlist text, video pieces served as images, YouTube not recorded
{
  const enc = "ENC1:" + "M1aN0zFE/GPxrM4JGt/bL2nt38/DOx95N9Vacq9xptpEUofAOSPtPICowhR4ycxBJpzJ3thYfWJtul5ztxWtoz1HjNc5Tf8mluO1GG".repeat(4);
  assert.equal(looksEncryptedText(enc), true, "ENC1:<base64> is an encrypted playlist");
  assert.equal(looksEncryptedText(enc.slice(5)), true, "bare long base64 too");
  assert.equal(looksEncryptedText("#EXTM3U\n#EXT-X-VERSION:3\n" + "a".repeat(300)), false, "a real playlist is not");
  assert.equal(looksEncryptedText(JSON.stringify({ a: "x".repeat(400) })), false, "JSON is not");
  assert.equal(looksEncryptedText("<html>" + "x".repeat(400)), false, "HTML is not");
  assert.equal(looksEncryptedText("eyJhbGciOiJIUzI1NiJ9." + "a".repeat(250) + ".sig"), false, "a JWT (dots) is not");
  assert.equal(looksEncryptedText("short:abc"), false, "short text is not");
  assert.equal(isImageDisguisedMedia({ requestType: "xmlhttprequest", contentType: "image/png", size: 2_000_000 }), true, "big image fetched by script");
  assert.equal(isImageDisguisedMedia({ requestType: "image", contentType: "image/png", size: 2_000_000 }), false, "an <img> is a picture");
  assert.equal(isImageDisguisedMedia({ requestType: "xmlhttprequest", contentType: "image/png", size: 30_000 }), false, "small image by script");
  assert.equal(isImageDisguisedMedia({ requestType: "xmlhttprequest", contentType: "video/mp4", size: 2_000_000 }), false, "not an image");
  assert.equal(canRecordHost("rophim.example"), true);
  for (const h of ["www.youtube.com", "m.youtube.com", "youtube-nocookie.com", "rr3---sn-x.googlevideo.com", "youtu.be"]) assert.equal(canRecordHost(h), false, h);
  const { readFileSync } = await import("node:fs");
  const sniff = readFileSync(new URL("../browser-extension/chrome/sniff.js", import.meta.url), "utf8");
  assert.ok(sniff.includes("const ENCRYPTED_TEXT_RE = " + ENCRYPTED_TEXT_RE.toString() + ";"), "sniff.js keeps the same pattern as lib/streams.js");
}
ok("hidden video signals: encrypted playlist, image-disguised pieces, no recording on YouTube");

console.log(`ALL PASSED (${passed})`);
