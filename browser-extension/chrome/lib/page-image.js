// Page image for the download's cover art: the poster of the video being watched, else og:image / twitter:image.
// readPageImage runs inside every frame of the page (chrome.scripting.executeScript serialises it, so it must stay
// self-contained); pickPageImage chooses among the frames' answers in the service worker.

export function readPageImage() {
  const abs = (u) => { try { return u ? new URL(u, location.href).href : ''; } catch { return ''; } };
  const meta = (sel) => { const el = document.querySelector(sel); return el ? abs(el.getAttribute('content')) : ''; };
  let poster = '';
  let posterScore = 0;
  for (const v of document.querySelectorAll('video')) {
    const p = v.getAttribute('poster');
    if (!p) continue;
    // Bigger wins, a playing video counts 4x (the main player, not a thumbnail strip or an ad).
    const score = Math.max(1, v.clientWidth * v.clientHeight) * (v.paused ? 1 : 4);
    if (score > posterScore) { posterScore = score; poster = abs(p); }
  }
  return {
    poster,
    posterScore,
    og: meta('meta[property="og:image"]') || meta('meta[name="og:image"]'),
    tw: meta('meta[name="twitter:image"]') || meta('meta[property="twitter:image"]'),
    top: window === window.top,
  };
}

const usable = (u) => typeof u === 'string' && /^https?:\/\//i.test(u) && u.length <= 2048;

/** values: readPageImage() answers of all frames. Returns the image URL or '' (the app then picks a frame). */
export function pickPageImage(values) {
  const vals = (Array.isArray(values) ? values : []).filter((v) => v && typeof v === 'object');
  const posters = vals.filter((v) => usable(v.poster)).sort((a, b) => (Number(b.posterScore) || 0) - (Number(a.posterScore) || 0));
  if (posters.length) return posters[0].poster;
  const social = (v) => [v.og, v.tw].find(usable) || '';
  const top = vals.filter((v) => v.top).map(social).find(Boolean);
  return top || vals.map(social).find(Boolean) || '';
}
