// Qualities the page's own player offers for a file video (MP4), which the network alone cannot show: the player
// only fetches the quality on screen. readPageQualities runs inside every frame of the page
// (chrome.scripting.executeScript serialises it, so it must stay self-contained; Node tests pass a fake document);
// collectQualitySets cleans the frames' answers in the service worker. Read-only.
// Sources: KVS player settings in inline scripts (video_url / video_alt_urlN + *_text, the engine of many video
// sites), and <video> elements with several <source> tags labelled by height. KVS links scrambled with the site's
// license code ("function/0/…") are skipped.
import { streamKey } from './streams.js';

export function readPageQualities(docArg) {
  const doc = docArg || document;
  const base = doc.baseURI || '';
  const abs = (u) => { try { return new URL(u, base).href; } catch { return ''; } };
  const heightOf = (...values) => {
    for (const value of values) {
      const s = String(value || '').trim();
      const m = /(?:^|[^\d])(\d{3,4})p(?![a-z])/i.exec(s) || /^(\d{3,4})$/.exec(s);
      if (m && Number(m[1]) >= 120 && Number(m[1]) <= 4320) return Number(m[1]);
    }
    for (const value of values) {
      const s = String(value || '');
      if (/(?:^|[^a-z\d])4k(?![a-z\d])/i.test(s)) return 2160;
      if (/(?:^|[^a-z\d])2k(?![a-z\d])/i.test(s)) return 1440;
    }
    return 0;
  };
  const sets = [];

  // KVS: video_url: 'https://…/get_file/…/123_360p.mp4/', video_url_text: '360p', video_alt_url: '…', …
  const KEY_RE = /['"]?\b(video_(?:alt_)?url\d*)(_text)?['"]?\s*:\s*(['"])((?:\\.|(?!\3)[^\\\r\n])*)\3/g;
  const unescape = (s) => s.replace(/\\\//g, '/').replace(/\\u0026/gi, '&').replace(/&amp;/g, '&');
  let scanned = 0;
  for (const script of doc.scripts || []) {
    if (++scanned > 400 || sets.length >= 6) break;
    const text = script.textContent || '';
    if (text.length > 3e6 || text.indexOf('video_') < 0) continue;
    const urls = new Map();
    const texts = new Map();
    for (const m of text.matchAll(KEY_RE)) {
      const key = m[1];
      const value = unescape(m[4]);
      if (m[2]) { if (!texts.has(key)) texts.set(key, value); } else if (!urls.has(key)) urls.set(key, value);
    }
    const variants = [];
    for (const [key, value] of urls) {
      if (/^function\//i.test(value)) continue;
      const url = abs(value);
      if (!/^https?:\/\//i.test(url)) continue;
      const label = (texts.get(key) || '').slice(0, 24);
      variants.push({ url, height: heightOf(label, url.split('?')[0]), label });
    }
    if (variants.length >= 2) sets.push({ source: 'kvs', variants });
  }

  // <video><source src="…" label="1080p" | size="1080" | res="1080"> (Plyr, video.js quality pickers, plain pages).
  const videos = typeof doc.querySelectorAll === 'function' ? doc.querySelectorAll('video') : [];
  for (const video of videos) {
    if (sets.length >= 6) break;
    const variants = [];
    for (const source of video.querySelectorAll('source')) {
      const url = abs(source.getAttribute('src') || '');
      if (!/^https?:\/\//i.test(url)) continue;
      const attrs = ['label', 'size', 'res', 'data-res', 'data-quality', 'data-label', 'title'].map((a) => source.getAttribute(a) || '');
      const height = heightOf(...attrs, url.split('?')[0]);
      if (!height) continue; // without a height these are format fallbacks (webm / mp4), not qualities
      variants.push({ url, height, label: (attrs.find(Boolean) || '').slice(0, 24) });
    }
    if (new Set(variants.map((v) => v.height)).size >= 2) sets.push({ source: 'source', variants });
  }
  return { sets };
}

/** values: readPageQualities() answers of all frames. Returns [{ variants: [{ url, height, label }] }], each with ≥ 2. */
export function collectQualitySets(values) {
  const out = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    for (const set of value && Array.isArray(value.sets) ? value.sets : []) {
      const variants = [];
      const keys = new Set();
      for (const v of set && Array.isArray(set.variants) ? set.variants : []) {
        const url = v && typeof v.url === 'string' && v.url.length <= 2048 && /^https?:\/\//i.test(v.url) ? v.url : '';
        if (!url || keys.has(streamKey(url))) continue;
        keys.add(streamKey(url));
        const height = Math.round(Number(v.height) || 0);
        variants.push({ url, height: height >= 120 && height <= 4320 ? height : 0, label: String(v.label || '').slice(0, 24) });
        if (variants.length >= 12) break;
      }
      if (variants.length < 2) continue;
      const signature = [...keys].sort().join('|');
      if (seen.has(signature)) continue;
      seen.add(signature);
      out.push({ variants });
      if (out.length >= 6) return out;
    }
  }
  return out;
}
