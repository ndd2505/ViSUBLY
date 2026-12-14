import { probe, pair, sendCapture, setToken, probeStream, recordPage, sendMega } from './app-client.js';
import {
  MIN_MP4_BYTES, NOISE_EXT, classifyUrl, classifyContentType, upsertStream, markPlaybackStart,
  buildGroups, needsProbe, pickBestGroup, describeGroups, splitGroups, mainVideoFrame, streamKey,
  isSegmentLike, noteSegment, findPlayingGroup, isImageDisguisedMedia, canRecordHost,
} from './lib/streams.js';
import { readPageImage, pickPageImage } from './lib/page-image.js';
import { readPageQualities, collectQualitySets } from './lib/page-qualities.js';

const OWN_PORTS = new Set(['47653', '47654', '47655', '47656']);
const BADGE_COLOR = '#FF8B6E';
const REQ_TYPES = ['xmlhttprequest', 'media', 'other', 'object', 'sub_frame', 'main_frame'];
const POPUP_PROBE_LIMIT = 8;
const PILL_PROBE_ROUNDS = 3;
const PROBE_CONCURRENCY = 2;
const PROBE_SPACING_MS = 350; // stays under the app's 3 probes/second limit
const PROBE_RETRY_MS = 60000; // a playlist the app could not read is retried after this

// ---------- storage (chrome.storage.session, serialized) ----------
// tabs[tabId] = { streams: [...], probes: { [streamKey]: probe result }, playback: {...} }
let cache = null;
let chain = Promise.resolve();
async function load() {
  if (cache) return cache;
  try { cache = (await chrome.storage.session.get('tabs')).tabs || {}; } catch { cache = {}; }
  return cache;
}
function withState(fn) {
  const run = chain.then(async () => {
    const tabs = await load();
    const r = await fn(tabs);
    try { await chrome.storage.session.set({ tabs }); } catch { /* ignore */ }
    return r;
  });
  chain = run.catch(() => {});
  return run;
}
function readTab(tabs, tabId) {
  let t = tabs[tabId];
  if (Array.isArray(t)) t = { streams: t }; // 1.0.x layout
  t = t && typeof t === 'object' ? t : {};
  return {
    streams: Array.isArray(t.streams) ? t.streams : [],
    probes: t.probes && typeof t.probes === 'object' ? t.probes : {},
    playback: t.playback || { playing: false }, // the main video's state (biggest video of all frames)
    frames: t.frames && typeof t.frames === 'object' ? t.frames : {}, // frameId -> that frame's biggest video
    navId: Number(t.navId) || 1, // page session: bumped when the site changes URL without reloading
  };
}
function tabState(tabs, tabId) {
  const t = readTab(tabs, tabId);
  tabs[tabId] = t;
  return t;
}
// Everything the popup, the badge and the pill derive from a tab: groups (merged with the qualities the page's
// player offers, when read), those of the current page session, the playing one and the popup's sections.
function tabView(t, tabId) {
  const groups = buildGroups(t.streams, t.probes, { qualitySets: cachedQualitySets(tabId) });
  const current = groups.filter((g) => (g.navId || 1) >= t.navId);
  const playing = findPlayingGroup(current, t.playback, Date.now(), t.frames);
  const parts = splitGroups(groups, { navId: t.navId, playingId: playing ? playing.id : '', frameVideos: t.frames });
  return { groups, current, playing, parts };
}
// The badge counts the videos of the current page, not previews nor ad streams.
const normalCount = (t, tabId) => tabView(t, tabId).parts.normal.length;

// ---------- detection ----------
function isOwn(d) {
  if ((d.initiator || '').startsWith('chrome-extension://')) return true;
  try {
    const p = new URL(d.url);
    if (p.protocol === 'chrome-extension:') return true;
    if ((p.hostname === '127.0.0.1' || p.hostname === 'localhost') && OWN_PORTS.has(p.port)) return true;
  } catch { return true; }
  return false;
}
function getHeader(list, name) {
  const h = (list || []).find((x) => x.name.toLowerCase() === name);
  return h ? h.value : undefined;
}

// Requests made by a page's service worker carry tabId -1. Attribute them to the tab showing that
// origin (the active one if several), instead of dropping them: some players fetch media that way.
let activeTabId = -1;
chrome.tabs.onActivated?.addListener?.((info) => { activeTabId = info.tabId; });
const originOf = (u) => { try { return new URL(u).origin; } catch { return ''; } };
function tabFor(d) {
  if (d.tabId >= 0) return d.tabId;
  const origin = /^https?:/i.test(d.initiator || '') ? d.initiator : '';
  if (!origin) return -1;
  const matches = [...lastUrl.entries()].filter(([, u]) => originOf(u) === origin).map(([id]) => id);
  if (!matches.length) return -1;
  noteDiag(matches.includes(activeTabId) ? activeTabId : matches[matches.length - 1], (g) => { g.workerRequests += 1; });
  return matches.includes(activeTabId) ? activeTabId : matches[matches.length - 1];
}

// ---------- diagnostics (popup "Không thấy video? Chẩn đoán"), kept in memory only ----------
const diag = new Map(); // tabId -> counters
function noteDiag(tabId, fn) {
  if (tabId < 0) return;
  let g = diag.get(tabId);
  if (!g) { g = { workerRequests: 0, mediaRequests: 0, segments: 0, sniffed: 0, unknown: [], mse: '', drm: '', frames: 0, imageMedia: 0, imageHosts: [], encrypted: 0 }; diag.set(tabId, g); }
  fn(g);
}

// "Tải bằng ViSUBLY" for pages that hide their video: the page's (and its frames') document addresses and the
// cookies Chrome sent with them, so ViSUBLY can open the same page signed in. Memory only, per tab.
const frameDocs = new Map(); // tabId -> [{ url, cookie }]
function noteFrameDoc(tabId, type, url, cookie) {
  if (!/^https?:/i.test(url || '')) return;
  const list = type === 'main_frame' ? [] : (frameDocs.get(tabId) || []).filter((x) => x.url !== url);
  list.push({ url: String(url).slice(0, 2048), cookie: String(cookie || '').slice(0, 8192) });
  frameDocs.set(tabId, list.slice(-6));
}

/** The page hides its video on purpose (encrypted playlist, pieces served as images) and nothing was caught. */
function hiddenSignals(g) { return Boolean(g) && !g.drm && (g.imageMedia >= 2 || g.encrypted > 0); }
// The floating button offers "Tải bằng ViSUBLY" (open the page in ViSUBLY) once such a page has no normal stream.
async function maybeOfferRecord(tabId) {
  const g = diag.get(tabId);
  if (!hiddenSignals(g) || g.offered) return;
  let tab = null;
  try { tab = await chrome.tabs.get(tabId); } catch { return; }
  if (!canRecordHost(originOf(tab.url || '').replace(/^https?:\/\//, ''))) return;
  if (normalCount(readTab(await load(), tabId), tabId)) return;
  g.offered = true;
  chrome.tabs.sendMessage(tabId, { type: 'recordOffer', on: true }).catch(() => {});
}

const reqHeaders = new Map(); // requestId -> {headers, t}
function pruneReqHeaders() {
  if (reqHeaders.size < 200) return;
  const cut = Date.now() - 60000;
  for (const [k, v] of reqHeaders) if (v.t < cut) reqHeaders.delete(k);
}

function updateBadge(tabId, count) {
  chrome.action.setBadgeText({ tabId, text: count ? String(count) : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR }).catch(() => {});
  chrome.tabs.sendMessage(tabId, { type: 'count', count }).catch(() => {});
}
function notifyPopup(tabId) {
  chrome.runtime.sendMessage({ type: 'tabState', tabId }).catch(() => {}); // no popup open: ignore
}

async function addStream(tabId, entry) {
  let tab = null;
  try { tab = await chrome.tabs.get(tabId); } catch { return; }
  let isNew = false;
  const count = await withState((tabs) => {
    const t = tabState(tabs, tabId);
    const before = t.streams.length;
    upsertStream(t.streams, entry, {
      pageUrl: (tab && (tab.url || tab.pendingUrl)) || '', pageTitle: (tab && tab.title) || '',
      playing: !!t.playback.playing, navId: t.navId,
    });
    isNew = t.streams.length > before;
    return normalCount(t, tabId);
  });
  updateBadge(tabId, count);
  notifyPopup(tabId);
  // A new file video: read which qualities the page's player offers (merges the qualities it already loaded).
  if (isNew && entry.type === 'mp4') scheduleQualityRead(tabId);
}

// ---------- qualities the page's player offers for a file video (lib/page-qualities.js) ----------
// Read on demand (popup, pill, a new file video) and kept briefly in memory per tab.
const QUALITY_CACHE_MS = 10000;
const QUALITY_READ_TIMEOUT_MS = 1200;
const qualityCache = new Map(); // tabId -> { at, sets }
const qualityReads = new Map(); // tabId -> Promise<sets | null>
const cachedQualitySets = (tabId) => (qualityCache.get(tabId) || {}).sets || [];

async function readQualitySets(tabId, maxAgeMs = QUALITY_CACHE_MS) {
  const cached = qualityCache.get(tabId);
  if (cached && Date.now() - cached.at < maxAgeMs) return cached.sets;
  if (!qualityReads.has(tabId)) {
    const read = chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: readPageQualities })
      .then((results) => collectQualitySets(results.map((r) => r && r.result)))
      .catch(() => null);
    qualityReads.set(tabId, read);
    read.then((sets) => {
      qualityReads.delete(tabId);
      if (sets) qualityCache.set(tabId, { at: Date.now(), sets });
    });
  }
  // Never hold the popup or a download up: a slow or frozen frame means the last answer (or none).
  const sets = await Promise.race([qualityReads.get(tabId), new Promise((resolve) => setTimeout(() => resolve(null), QUALITY_READ_TIMEOUT_MS))]);
  return sets || cachedQualitySets(tabId);
}

const qualityTimers = new Map();
function scheduleQualityRead(tabId) {
  if (qualityTimers.has(tabId)) return;
  qualityTimers.set(tabId, setTimeout(async () => {
    qualityTimers.delete(tabId);
    await readQualitySets(tabId, 0);
    const t = readTab(await load(), tabId);
    if (!t.streams.length) return;
    updateBadge(tabId, normalCount(t, tabId));
    notifyPopup(tabId);
  }, 1000));
}
function forgetQualities(tabId) {
  qualityCache.delete(tabId);
  clearTimeout(qualityTimers.get(tabId));
  qualityTimers.delete(tabId);
}

// A file link that redirects (site.com/get_file/…/123_720p.mp4/ → cdn/remote_control.php?…) is listed under its first
// address: the one the page's <video> and player settings use, that names the file, and that hands out a fresh
// signed address each time. requestId -> { url, headers } of the first request of the chain.
const redirects = new Map();
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
function pruneRedirects() {
  if (redirects.size < 200) return;
  const cut = Date.now() - 60000;
  for (const [k, v] of redirects) if (v.t < cut) redirects.delete(k);
}
// The frame that made a request (0 = the page, -1 = unknown: a service worker's request).
const frameOf = (raw) => (raw.tabId >= 0 && Number.isInteger(raw.frameId) ? raw.frameId : -1);

chrome.webRequest.onBeforeSendHeaders.addListener((raw) => {
  if (isOwn(raw)) return;
  const tabId = tabFor(raw);
  if (tabId < 0) return;
  const d = { ...raw, tabId };
  if (raw.type === 'main_frame' || raw.type === 'sub_frame') noteFrameDoc(tabId, raw.type, d.url, getHeader(d.requestHeaders, 'cookie'));
  const range = getHeader(d.requestHeaders, 'range');
  if (range && !/^bytes=0-/i.test(range.trim())) return; // byte-range follow-up
  const h = {
    referer: getHeader(d.requestHeaders, 'referer'), origin: getHeader(d.requestHeaders, 'origin'),
    userAgent: getHeader(d.requestHeaders, 'user-agent'), cookie: getHeader(d.requestHeaders, 'cookie'),
  };
  for (const k of Object.keys(h)) if (!h[k]) delete h[k];
  const type = classifyUrl(d.url);
  // Playlists are added immediately; everything else (incl. mp4, needing size) waits for response headers.
  if (type === 'hls' || type === 'dash') { addStream(d.tabId, { url: d.url, type, headers: h, frameId: frameOf(raw) }); return; }
  pruneReqHeaders();
  reqHeaders.set(d.requestId, { headers: h, t: Date.now() });
}, { urls: ['<all_urls>'], types: REQ_TYPES }, ['requestHeaders', 'extraHeaders']);

// A reload or a new page load (main_frame request) starts a fresh list, even for the same URL:
// otherwise the previous load's videos pile up next to the new ones.
chrome.webRequest.onBeforeRequest.addListener((d) => {
  if (d.tabId < 0 || d.frameId !== 0) return;
  pendingSegments.delete(d.tabId);
  diag.delete(d.tabId);
  forgetQualities(d.tabId);
  withState((tabs) => { delete tabs[d.tabId]; }).then(() => { updateBadge(d.tabId, 0); notifyPopup(d.tabId); });
}, { urls: ['<all_urls>'], types: ['main_frame'] });

// Segment requests show which playlist is being played. They are frequent, so they are batched
// (last segment URL per folder) and written at most every few seconds.
const pendingSegments = new Map(); // tabId -> Map(folder -> url)
let segmentFlushTimer = 0;
function queueSegment(tabId, url) {
  let byDir = pendingSegments.get(tabId);
  if (!byDir) { byDir = new Map(); pendingSegments.set(tabId, byDir); }
  byDir.set(url.slice(0, url.lastIndexOf('/') + 1), url);
  if (!segmentFlushTimer) segmentFlushTimer = setTimeout(flushSegments, 2500);
}
function flushSegments() {
  segmentFlushTimer = 0;
  const batch = [...pendingSegments.entries()];
  pendingSegments.clear();
  for (const [tabId, byDir] of batch) {
    withState((tabs) => {
      if (!tabs[tabId]) return false;
      const t = tabState(tabs, tabId);
      let hit = false;
      for (const url of byDir.values()) hit = Boolean(noteSegment(t.streams, url)) || hit;
      return hit;
    }).then((hit) => { if (hit) notifyPopup(tabId); });
  }
}

chrome.webRequest.onHeadersReceived.addListener((raw) => {
  const saved = reqHeaders.get(raw.requestId);
  reqHeaders.delete(raw.requestId);
  if (isOwn(raw)) return;
  const tabId = tabFor(raw);
  if (tabId < 0) return;
  const d = { ...raw, tabId };
  if (d.statusCode && d.statusCode >= 400) { redirects.delete(raw.requestId); return; }
  if (REDIRECT_CODES.has(d.statusCode)) {
    // Remember where the chain started (with the headers sent there); the final answer decides what it is.
    if (!redirects.has(raw.requestId)) { pruneRedirects(); redirects.set(raw.requestId, { url: d.url, headers: saved ? saved.headers : {}, t: Date.now() }); }
    return;
  }
  const via = redirects.get(raw.requestId);
  redirects.delete(raw.requestId);
  // The chain started at a file link (…/123_720p.mp4/): the answer is that file, whatever its own address looks like.
  const viaFile = via && classifyUrl(via.url) === 'mp4' ? via : null;
  let pathname = '';
  try { pathname = new URL(d.url).pathname; } catch { return; }
  const contentType = getHeader(d.responseHeaders, 'content-type');
  if (!viaFile && isSegmentLike(pathname, contentType)) { noteDiag(tabId, (g) => { g.segments += 1; }); queueSegment(d.tabId, d.url); return; }
  // Add-on signal for the diagnosis only (video pieces served as big images by script requests); never listed.
  if (isImageDisguisedMedia({ requestType: d.type, contentType, size: parseInt(getHeader(d.responseHeaders, 'content-length') || '0', 10) || 0 })) {
    noteDiag(tabId, (g) => { g.imageMedia += 1; const h = originOf(d.url).replace(/^https?:\/\//, ''); if (h && !g.imageHosts.includes(h)) g.imageHosts = [...g.imageHosts, h].slice(-4); });
    maybeOfferRecord(tabId);
  }
  if (NOISE_EXT.test(pathname) && !viaFile) return;
  const ct0 = String(contentType || '').toLowerCase().split(';')[0].trim();
  let type = classifyContentType(contentType) || classifyUrl(d.url);
  if (!type && viaFile && (d.type === 'media' || /^(video\/|application\/octet-stream|binary\/)/.test(ct0))) type = 'mp4';
  if (!type) {
    // Media-looking responses we could not classify: listed (host + type only) in the diagnostics.
    const ct = String(contentType || '').toLowerCase().split(';')[0];
    if (/^(video|audio)\/|octet-stream|mpegurl|dash/.test(ct) || d.type === 'media') {
      noteDiag(tabId, (g) => {
        const item = `${originOf(d.url).replace(/^https?:\/\//, '')} · ${ct || 'không rõ loại'} · ${(pathname.match(/\.[a-z0-9]{1,5}$/i) || ['không đuôi'])[0]}`;
        if (!g.unknown.includes(item)) g.unknown = [...g.unknown, item].slice(-12);
      });
    }
    return;
  }
  noteDiag(tabId, (g) => { g.mediaRequests += 1; });
  let size = parseInt(getHeader(d.responseHeaders, 'content-length') || '0', 10) || 0;
  const cr = getHeader(d.responseHeaders, 'content-range');
  if (cr) { const m = /\/(\d+)$/.exec(cr); size = m ? parseInt(m[1], 10) : 0; }
  if (type === 'mp4' && size && size < MIN_MP4_BYTES) return;
  const first = type === 'mp4' && viaFile;
  addStream(d.tabId, {
    url: first ? viaFile.url : d.url, type, headers: first ? viaFile.headers : (saved ? saved.headers : {}),
    sizeHint: type === 'mp4' ? size : 0, frameId: frameOf(raw),
  });
}, { urls: ['<all_urls>'], types: REQ_TYPES }, ['responseHeaders']);

// ---------- tab lifecycle ----------
const lastUrl = new Map();
const stripHash = (u) => (u || '').split('#')[0];
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!info.url) return;
  const u = stripHash(info.url);
  const before = lastUrl.get(tabId);
  lastUrl.set(tabId, u);
  if (u !== before) forgetQualities(tabId);
  if (info.status === 'loading' && u !== before) {
    withState((tabs) => { delete tabs[tabId]; }).then(() => updateBadge(tabId, 0));
  } else if (before && u !== before) {
    // Same document, new URL (single-page site switched video): keep the list, but what was seen
    // before now belongs to the previous page ("Đã thấy trước đó" in the popup).
    withState((tabs) => {
      if (!tabs[tabId]) return;
      const t = tabState(tabs, tabId);
      t.navId += 1;
      t.playback = { playing: false };
    }).then(() => notifyPopup(tabId));
  }
});
chrome.tabs.onRemoved.addListener((tabId) => {
  frameDocs.delete(tabId);
  forgetQualities(tabId);
  lastUrl.delete(tabId);
  diag.delete(tabId);
  withState((tabs) => { delete tabs[tabId]; });
});

// ---------- probing (the app reads playlists; the extension cannot see response bodies) ----------
const probing = new Map(); // `${tabId}|${streamKey}` -> Promise<result>
const probeQueue = [];
let probeActive = 0;
let lastProbeStart = 0;
let pumpTimer = 0;
let appNote = ''; // why quality info is missing: 'not-running' | 'not-paired' | 'unsupported'

function requestHeaders(s, tab) {
  const headers = { ...s.headers };
  if (!headers.userAgent) headers.userAgent = navigator.userAgent;
  const pageUrl = (tab && tab.url) || s.pageUrl;
  if (!headers.referer && pageUrl) headers.referer = pageUrl;
  return headers;
}

function queueProbe(tabId, stream) {
  const id = `${tabId}|${stream.key}`;
  if (probing.has(id)) return probing.get(id);
  const p = new Promise((resolve) => { probeQueue.push({ tabId, stream, resolve }); });
  probing.set(id, p);
  p.finally(() => probing.delete(id));
  pumpProbes();
  return p;
}

function pumpProbes() {
  while (probeActive < PROBE_CONCURRENCY && probeQueue.length) {
    const wait = lastProbeStart + PROBE_SPACING_MS - Date.now();
    if (wait > 0) {
      if (!pumpTimer) pumpTimer = setTimeout(() => { pumpTimer = 0; pumpProbes(); }, wait);
      return;
    }
    const job = probeQueue.shift();
    probeActive += 1;
    lastProbeStart = Date.now();
    runProbeJob(job).catch(() => job.resolve({ ok: false, code: 'failed' })).finally(() => { probeActive -= 1; pumpProbes(); });
  }
}

async function runProbeJob({ tabId, stream, resolve }) {
  let tab = null;
  try { tab = await chrome.tabs.get(tabId); } catch { resolve({ ok: false, code: 'gone' }); return; }
  const payload = { url: stream.url, type: stream.type, headers: requestHeaders(stream, tab) };
  let r = await probeStream(payload);
  for (let i = 0; i < 2 && r.code === 'rate-limited'; i++) {
    await new Promise((ok) => setTimeout(ok, 1100));
    r = await probeStream(payload);
  }
  if (r.ok) appNote = '';
  else if (['not-running', 'not-paired', 'unsupported'].includes(r.code)) appNote = r.code;
  if (r.ok || r.code === 'failed') {
    const stored = r.ok
      ? {
        ok: true, kind: r.kind || '', durationSec: Number(r.durationSec) || 0, isLive: !!r.isLive, isShort: !!r.isShort,
        renditions: Array.isArray(r.renditions) ? r.renditions.slice(0, 20) : [],
        variants: (Array.isArray(r.variants) ? r.variants : []).slice(0, 12).map((v) => ({
          url: String(v.url || ''), height: Number(v.height) || 0, resolution: String(v.resolution || ''),
          bandwidth: Number(v.bandwidth) || 0, estBytes: Number(v.estBytes) || 0,
        })),
        at: Date.now(),
      }
      : { ok: false, code: 'failed', at: Date.now() };
    const count = await withState((tabs) => {
      if (!tabs[tabId]) return null; // tab navigated away meanwhile
      const t = tabState(tabs, tabId);
      if (!t.streams.some((s) => s.key === stream.key)) return null;
      t.probes[stream.key] = stored;
      return normalCount(t, tabId);
    });
    if (count !== null) updateBadge(tabId, count);
  }
  notifyPopup(tabId);
  resolve(r);
}

function probingKeys(tabId) {
  const prefix = `${tabId}|`;
  return new Set([...probing.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)));
}

// `groups` in the order to read them (the popup's videos first, ad streams last).
function ensureProbes(tabId, t, groups, limit) {
  let n = 0;
  for (const g of groups) {
    if (n >= limit) break;
    if (!needsProbe(g)) continue;
    const prev = t.probes[g.key];
    if (prev && !prev.ok && Date.now() - prev.at < PROBE_RETRY_MS) continue;
    n += 1;
    queueProbe(tabId, g.root);
  }
}

// ---------- "Dò video ẩn" switch: sniff.js (page world) is registered at runtime ----------
// On by default. Turning it off unregisters the script, so pages that misbehave with it load
// without any of our code in their JS world (takes effect on the next page load).
const SNIFF_ID = 'visubly-sniff';
const SNIFF_KEY = 'sniffEnabled';
let sniffChain = Promise.resolve();

async function sniffEnabled() {
  try { return (await chrome.storage.local.get(SNIFF_KEY))[SNIFF_KEY] !== false; } catch { return true; }
}

async function applySniff() {
  const api = chrome.scripting;
  if (!api || !api.registerContentScripts) return;
  const want = await sniffEnabled();
  try {
    const have = (await api.getRegisteredContentScripts({ ids: [SNIFF_ID] })).length > 0;
    if (want && !have) {
      await api.registerContentScripts([{
        id: SNIFF_ID, js: ['sniff.js'], matches: ['<all_urls>'], runAt: 'document_start',
        allFrames: true, world: 'MAIN', persistAcrossSessions: true,
      }]);
    } else if (!want && have) {
      await api.unregisterContentScripts({ ids: [SNIFF_ID] });
    }
  } catch { /* a page that can't take scripts must not break the rest */ }
}
const syncSniff = () => (sniffChain = sniffChain.then(applySniff, applySniff));
syncSniff();

// ---------- diagnosis: why no video shows (popup button) ----------
async function diagnose(tabId) {
  const tabs = await load();
  const t = readTab(tabs, tabId);
  const g = diag.get(tabId) || { workerRequests: 0, mediaRequests: 0, segments: 0, sniffed: 0, unknown: [], mse: '', drm: '', imageMedia: 0, imageHosts: [], encrypted: 0 };
  const groups = buildGroups(t.streams, t.probes);
  let tab = null;
  try { tab = await chrome.tabs.get(tabId); } catch { /* ignore */ }
  const reasons = [];
  const v = g.video;
  const sniffOn = await sniffEnabled();
  if (g.drm) reasons.push(`Trang dùng DRM (${g.drm}): video được mã hoá bản quyền, ViSUBLY không tải được.`);
  if (!v) reasons.push('Chưa thấy thẻ video nào đang phát. Hãy bấm phát video rồi mở lại phần này. Nếu video nằm trong một khung (iframe) bị chặn, tiện ích có thể không nhìn thấy nó.');
  else if (v.inFrame) reasons.push('Video nằm trong một khung (iframe) của trang khác. Tiện ích vẫn theo dõi khung đó.');
  // The page hides its video on purpose: playlist encrypted in the page and/or pieces served as images.
  const hidden = !groups.length && !g.drm && (g.imageMedia >= 2 || g.encrypted > 0);
  if (hidden) reasons.push(`Trang ${g.encrypted ? 'mã hoá danh sách phát' : ''}${g.encrypted && g.imageMedia >= 2 ? ' và ' : ''}${g.imageMedia >= 2 ? 'giấu các đoạn video trong ảnh' : ''} nên không lộ link tải được. Dùng nút “Tải bằng ViSUBLY” ở trên: ViSUBLY tự mở trang và tải video từ trình phát của trang.`);
  else if (v && v.srcKind === 'blob' && !groups.length && !g.segments) reasons.push('Trình phát dựng video từ dữ liệu tải về theo cách riêng, có thể qua WebSocket hoặc P2P, nên không lộ đường dẫn tải được. Có thể thử nút “Tải bằng ViSUBLY” ở trên.');
  if (g.segments && !groups.length) reasons.push(`Thấy ${g.segments} đoạn video được tải nhưng không thấy danh sách phát. Trang có thể giấu danh sách phát; hãy tải lại trang rồi phát lại để tiện ích bắt từ đầu.`);
  if (g.unknown.length) reasons.push('Có tệp giống video nhưng ở định dạng lạ. Xem danh sách bên dưới.');
  if (!sniffOn && !groups.length) reasons.push('"Dò video ẩn" đang tắt nên tiện ích không nhận ra danh sách phát bị đổi tên và không báo được DRM. Bật lại ở cuối popup rồi tải lại trang nếu cần.');
  if (!reasons.length && groups.length) reasons.push('Tiện ích đã thấy video trên trang này.');
  if (!reasons.length) reasons.push('Không thấy yêu cầu tải video nào. Hãy tải lại trang và phát lại video.');
  const report = [
    `ViSUBLY Grabber ${chrome.runtime.getManifest ? chrome.runtime.getManifest().version : ''}`,
    `Trang: ${originOf((tab && tab.url) || '')}`,
    `Video trên trang: ${v ? `${v.playing ? 'đang phát' : 'đang dừng'}, nguồn ${v.srcKind || 'không rõ'}${v.inFrame ? ', trong iframe' : ''}` : 'chưa thấy'}`,
    `MSE: ${g.mse || 'không'} · DRM: ${g.drm || 'không'} · Dò video ẩn: ${sniffOn ? 'bật' : 'tắt'}`,
    `Danh sách phát: ${groups.length} (nhận qua nội dung: ${g.sniffed}) · Đoạn video: ${g.segments} · Yêu cầu từ service worker: ${g.workerRequests}`,
    `Danh sách phát mã hoá: ${g.encrypted ? 'có' : 'không'} · Đoạn video giấu trong ảnh: ${g.imageMedia}${g.imageHosts.length ? ` (${g.imageHosts.join(', ')})` : ''}`,
    ...g.unknown.map((u) => `Định dạng lạ: ${u}`),
  ].join('\n');
  return { ok: true, reasons, unknown: g.unknown, report };
}

// ---------- MEGA ----------
// MEGA plays its videos from encrypted pieces (blob), so there is no link to sniff: the tab's own address, with the
// key after #, is what the app needs ("folder" | "file", or "" when the tab is not a MEGA link with its key).
function megaLinkOf(url) {
  const u = String(url || '');
  if (/^https:\/\/(www\.)?mega\.(nz|io)\/(file|folder|embed)\/[0-9A-Za-z_-]{8}#[0-9A-Za-z_-]{22,}/.test(u)) return /\/folder\//.test(u) ? 'folder' : 'file';
  if (/^https:\/\/(www\.)?mega\.(nz|co\.nz)\/#F?![0-9A-Za-z_-]{8}![0-9A-Za-z_-]{22,}/.test(u)) return u.includes('#F!') ? 'folder' : 'file';
  return '';
}

async function megaFor(tabId) {
  let tab = null;
  try { tab = await chrome.tabs.get(tabId); } catch { /* ignore */ }
  if (!tab || !megaLinkOf(tab.url)) return { ok: false, error: 'Tab này không phải link MEGA có khoá giải mã' };
  return sendMega({ url: tab.url, pageTitle: tab.title || '' });
}

// ---------- messaging ----------
async function getState(tabId) {
  const tabs = await load();
  let t = readTab(tabs, tabId);
  const st = await probe();
  // A file video on the page: read the qualities its player offers (cached for a few seconds).
  if (tabView(t, tabId).current.some((g) => g.type === 'mp4')) {
    await readQualitySets(tabId);
    t = readTab(await load(), tabId);
  }
  const { groups, playing, parts } = tabView(t, tabId);
  if (st.running && st.paired) ensureProbes(tabId, t, [...parts.normal, ...parts.short, ...parts.side, ...parts.previous], POPUP_PROBE_LIMIT);
  let tab = null;
  try { tab = await chrome.tabs.get(tabId); } catch { /* ignore */ }
  const pageTitle = (tab && tab.title) || (t.streams[0] && t.streams[0].pageTitle) || '';
  const playState = t.playback.playing ? 'playing' : 'paused';
  const view = describeGroups(groups, {
    pageTitle, probing: probingKeys(tabId), playingId: playing ? playing.id : '', playState, navId: t.navId,
    frameVideos: t.frames, playingDuration: t.playback.duration,
  });
  updateBadge(tabId, parts.normal.length);
  let note = '';
  if (view.groups.length + view.short.length) {
    if (!st.running || !st.paired) note = 'Mở và ghép nối ViSUBLY để xem chất lượng và dung lượng.';
    else if (appNote === 'unsupported') note = 'Cập nhật ViSUBLY để xem chất lượng và dung lượng.';
  }
  const d = diag.get(tabId);
  // No link to offer: ViSUBLY can open the page itself and record its player (pages that hide their video, or
  // players fed by other means). Never on YouTube or DRM pages.
  const host = originOf((tab && tab.url) || '').replace(/^https?:\/\//, '');
  const mega = megaLinkOf(tab && tab.url);
  const offer = !mega && !groups.length && canRecordHost(host) && /^https?:/i.test((tab && tab.url) || '') && !(d && d.drm) &&
    (hiddenSignals(d) || Boolean(d && d.mse && d.video && d.video.srcKind === 'blob'));
  const record = { offer, why: hiddenSignals(d) ? 'hidden' : 'player' };
  return { ...view, running: st.running, paired: st.paired, note, drm: d ? d.drm : '', sniff: await sniffEnabled(), record, mega };
}

/** "Tải bằng ViSUBLY" for a page without a downloadable link: the app opens the page itself. */
async function recordPageFor(tabId) {
  let tab = null;
  try { tab = await chrome.tabs.get(tabId); } catch { /* ignore */ }
  if (!tab || !/^https?:/i.test(tab.url || '')) return { ok: false, error: 'Không đọc được trang này' };
  if (!canRecordHost(originOf(tab.url).replace(/^https?:\/\//, ''))) return { ok: false, error: 'ViSUBLY không tải kiểu này trên YouTube' };
  const g = diag.get(tabId);
  if (g && g.drm) return { ok: false, error: 'Trang dùng DRM nên ViSUBLY không tải được' };
  const docs = frameDocs.get(tabId) || [];
  const payload = {
    pageUrl: tab.url, pageTitle: tab.title || '', userAgent: navigator.userAgent,
    cookies: docs.filter((x) => x.cookie).map((x) => ({ url: x.url, cookie: x.cookie })),
  };
  const image = await pageImage(tabId);
  if (image) payload.pageImage = image;
  return recordPage(payload);
}

/** The page image the app uses as the download's cover art ('' = none; the app then picks a frame). */
async function pageImage(tabId) {
  const read = chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: readPageImage })
    .then((results) => pickPageImage(results.map((r) => r && r.result)))
    .catch(() => '');
  // Never hold the download up: a slow or frozen frame just means no page image.
  return Promise.race([read, new Promise((resolve) => setTimeout(() => resolve(''), 1500))]);
}

async function sendGroup(tabId, opts = {}) {
  let tab = null;
  try { tab = await chrome.tabs.get(tabId); } catch { /* ignore */ }
  let t = readTab(await load(), tabId);
  // Fresh quality links of a file video (the page may have re-signed them since the popup read them).
  if (t.streams.some((s) => s.type === 'mp4')) { await readQualitySets(tabId, 0); t = readTab(await load(), tabId); }
  let view = tabView(t, tabId);
  if (!view.groups.length) return { ok: false, error: 'Chưa thấy video nào trên trang này' };
  // The pill's choice: the current page's videos (ads only when nothing else is there).
  const pillPool = (v) => (v.parts.normal.length ? v.current.filter((g) => !v.parts.side.includes(g)) : v.current.length ? v.current : v.groups);
  let g = null;
  if (opts.groupId) {
    g = view.groups.find((x) => x.id === opts.groupId) || view.groups.find((x) => x.members.some((m) => m.id === opts.groupId));
    if (!g) return { ok: false, error: 'Video này không còn trên trang, hãy mở lại popup' };
  } else {
    // Floating pill: read the front-runner first so a preview or a rendition is not sent by mistake.
    for (let i = 0; i < PILL_PROBE_ROUNDS; i++) {
      g = pickBestGroup(pillPool(view), t.playback, Date.now(), t.frames);
      const prev = g && t.probes[g.key];
      if (!g || !needsProbe(g) || (prev && !prev.ok && Date.now() - prev.at < PROBE_RETRY_MS)) break;
      const r = await queueProbe(tabId, g.root);
      if (!r || (!r.ok && r.code !== 'failed')) break; // app unreachable: send what we have
      t = readTab(await load(), tabId);
      view = tabView(t, tabId);
      if (!view.groups.length) return { ok: false, error: 'Chưa thấy video nào trên trang này' };
    }
    g = pickBestGroup(pillPool(view), t.playback, Date.now(), t.frames);
  }
  const s = g.root;
  const pageUrl = (tab && tab.url) || s.pageUrl;
  const payload = {
    url: s.url, type: s.type, headers: requestHeaders(s, tab), pageUrl,
    pageTitle: (tab && tab.title) || s.pageTitle || '', detectedAt: s.detectedAt,
  };
  const image = await pageImage(tabId);
  if (image) payload.pageImage = image;
  const fileQualities = g.type === 'mp4' && g.qualities && g.qualities.length > 1
    ? g.qualities.slice().sort((a, b) => (b.height || 0) - (a.height || 0)) : null;
  if (fileQualities) {
    // A file video in several qualities: the file of the quality clicked in the popup (matched by address, then by
    // height, as the page may have re-signed the links), or the best one for the pill.
    const height = Math.round(Number(opts.height)) || 0;
    const pick = opts.variantUrl
      ? fileQualities.find((v) => streamKey(v.url) === streamKey(String(opts.variantUrl))) || (height ? fileQualities.find((v) => v.height === height) : null)
      : fileQualities[0];
    if (pick) {
      payload.url = pick.url;
      if (pick.height) payload.preferredHeight = pick.height;
    }
    return sendCapture(payload);
  }
  if (opts.variantUrl) payload.preferredVariantUrl = String(opts.variantUrl);
  if (opts.height) payload.preferredHeight = Math.round(Number(opts.height)) || 0;
  return sendCapture(payload);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    const senderTab = sender.tab && sender.tab.id;
    switch (msg && msg.type) {
      case 'getState': return getState(msg.tabId);
      case 'count': {
        const count = normalCount(readTab(await load(), senderTab), senderTab);
        const g = diag.get(senderTab);
        return { count, record: Boolean(!count && g && g.offered) };
      }
      case 'send':
        return sendGroup(msg.tabId != null ? msg.tabId : senderTab, { groupId: msg.groupId, variantUrl: msg.variantUrl, height: msg.height });
      case 'playback': {
        if (senderTab == null) return { ok: false };
        await withState((tabs) => {
          const t = tabState(tabs, senderTab);
          const now = Date.now();
          // Every frame reports its own biggest video; the page's main video is the biggest of all, so an ad
          // playing in a small iframe never takes the place of the video being watched.
          const entry = {
            playing: !!msg.playing, at: now,
            duration: Number.isFinite(Number(msg.duration)) ? Number(msg.duration) : 0,
            src: typeof msg.src === 'string' ? msg.src.slice(0, 2048) : '',
            area: Math.max(0, Math.round(Number(msg.area) || 0)),
          };
          const frames = { ...t.frames, [sender.frameId || 0]: entry };
          const ids = Object.keys(frames).sort((a, b) => frames[b].at - frames[a].at);
          for (const id of ids.slice(12)) delete frames[id];
          t.frames = frames;
          const main = mainVideoFrame(frames);
          const m = main ? frames[main.id] : entry; // content scripts without sizes (older): the latest report
          if (m.playing && !t.playback.playing) markPlaybackStart(t.streams, now);
          t.playback = { playing: m.playing, at: m.at, duration: m.duration, src: m.src };
        });
        noteDiag(senderTab, (g) => { g.video = { playing: !!msg.playing, srcKind: String(msg.srcKind || ''), inFrame: (sender.frameId || 0) > 0 }; });
        return { ok: true };
      }
      // From sniff.js (page world) via content.js: a playlist recognised by its content, DRM, MSE.
      case 'sniffed': {
        if (senderTab == null || !['hls', 'dash'].includes(msg.kind) || !/^https?:/i.test(String(msg.url || ''))) return { ok: false };
        noteDiag(senderTab, (g) => { g.sniffed += 1; });
        await addStream(senderTab, { url: String(msg.url).slice(0, 4096), type: msg.kind, headers: {}, frameId: Number.isInteger(sender.frameId) ? sender.frameId : -1 });
        return { ok: true };
      }
      case 'drm':
        if (senderTab != null) { noteDiag(senderTab, (g) => { g.drm = String(msg.keySystem || 'DRM').slice(0, 80); }); notifyPopup(senderTab); }
        return { ok: true };
      case 'mse':
        if (senderTab != null) noteDiag(senderTab, (g) => { g.mse = String(msg.mime || 'MSE').slice(0, 120); });
        return { ok: true };
      case 'enc': // sniff.js: a response that looks like an encrypted playlist (diagnosis only)
        if (senderTab != null) { noteDiag(senderTab, (g) => { g.encrypted += 1; }); maybeOfferRecord(senderTab); }
        return { ok: true };
      case 'recordPage':
        return recordPageFor(msg.tabId != null ? msg.tabId : senderTab);
      case 'sendMega':
        return megaFor(msg.tabId != null ? msg.tabId : senderTab);
      case 'diag':
        return diagnose(msg.tabId);
      case 'setSniff':
        await chrome.storage.local.set({ [SNIFF_KEY]: !!msg.enabled });
        await syncSniff();
        return { ok: true, sniff: await sniffEnabled() };
      case 'pair': return pair(String(msg.code || '').trim());
      case 'unpair': await setToken(''); return { ok: true };
      default: return { ok: false, error: 'unknown message' };
    }
  })().then(sendResponse).catch(() => sendResponse({ ok: false, error: 'Lỗi không xác định' }));
  return true;
});
