// Pictures over the seek bar (board D "Hình xem trước khi tua"): hovering the bar shows the frame at that second,
// the time and the subtitle line there.
// A hidden <video> on the same source walks the video and keeps one small JPEG every ~5 s (at most 600): coarse
// first so the whole bar is covered quickly, then the gaps; the spot under the mouse goes first while hovering
// (until then the card says "Đang lấy hình…"). It rests while the real player seeks or buffers and goes slowly
// while it plays, so watching never stutters for it.
// Files on this PC: the pictures are kept by main (cache) and show at once the next time.
// Kho videos and staging copies: in memory only, never written anywhere.
// Web links, and cloud files not on this PC yet (iCloud / OneDrive placeholders: reading would download the
// whole file): the card shows only the time and the subtitle line.
// Nothing here uses backdrop-filter or mix-blend-mode (they switch RTX Video Super Resolution off).

const SP_MAX_FRAMES = 600;
const SP_MIN_STEP = 5;
const SP_W = 240;
const SP_H = 135;
const SP_MIN_DURATION = 10;
const SP_START_AFTER_MS = 4000; // after playback starts, so opening a video stays quick

const sp = {
  key: "", // sourceToken + url the pictures belong to
  kind: "", // "file" | "vault" | "none"
  path: "",
  url: "",
  duration: 0,
  step: 0,
  count: 0,
  frames: [], // Blob | null | false (false: could not be read)
  urls: [], // object URLs of the frames shown so far
  order: [],
  cursor: 0,
  want: -1,
  started: false,
  running: false,
  done: false,
  saved: false,
  cloud: false,
  checked: false, // files: main said whether it is on this PC (and gave the kept pictures, if any)
  fromCache: false,
  video: null,
  canvas: null,
  startTimer: 0,
  lastSeekMs: 150
};

function spMainVideo() {
  return document.getElementById("mainPlayerVideo");
}

/** What the current player source allows: pictures kept on disk (file), in memory (vault), or none. */
function spSourceKind() {
  const p = state.player;
  if (!p.videoUrl) return "none";
  if (/^visubly-vault:/i.test(p.videoUrl)) return "vault";
  if (p.videoPath && /^file:/i.test(p.videoUrl)) return "file";
  return "none";
}

function spReset() {
  if (sp.startTimer) window.clearTimeout(sp.startTimer);
  for (const u of sp.urls) if (u) URL.revokeObjectURL(u);
  if (sp.video) {
    try { sp.video.removeAttribute("src"); sp.video.load(); } catch {}
  }
  Object.assign(sp, { key: "", kind: "", path: "", url: "", duration: 0, step: 0, count: 0, frames: [], urls: [], order: [], cursor: 0, want: -1, started: false, running: false, done: false, saved: false, cloud: false, checked: false, fromCache: false, video: null, startTimer: 0 });
}

/** Coarse first: every 32nd picture, then every 16th, … down to every one. */
function spOrder(count) {
  const order = [];
  const seen = new Uint8Array(count);
  for (let stride = 32; stride >= 1; stride = Math.floor(stride / 2)) {
    for (let i = 0; i < count; i += stride) {
      if (!seen[i]) { seen[i] = 1; order.push(i); }
    }
  }
  return order;
}

function spTimeOf(index) {
  const t = index * sp.step + sp.step / 2;
  return Math.max(0.2, Math.min(sp.duration - 0.3, t));
}

/** Called when the player's source or duration may have changed (media events, hover). */
function seekPreviewSync() {
  const p = state.player;
  const key = `${p.sourceToken}|${p.videoUrl}`;
  if (key !== sp.key) {
    spReset();
    sp.key = key;
    sp.kind = spSourceKind();
    sp.url = p.videoUrl || "";
    sp.path = sp.kind === "file" ? p.videoPath : "";
    sp.checked = sp.kind !== "file";
    if (sp.kind === "file" && desktop.video && desktop.video.seekPreviewOpen) {
      const mine = key;
      desktop.video.seekPreviewOpen(sp.path).then((r) => {
        if (sp.key !== mine) return;
        if (!r || !r.ok || r.cloud) { sp.cloud = Boolean(r && r.cloud); sp.kind = "none"; return; }
        sp.checked = true;
        if (r.data) spLoadCached(r.data);
        else if (sp.want >= 0) seekPreviewStart(true); // hovered while we asked
      }).catch(() => { if (sp.key === mine) sp.kind = "none"; });
    } else if (sp.kind === "file") {
      sp.checked = true;
    }
  }
  const duration = Number(p.duration) || 0;
  if (sp.kind === "none" || sp.started || !(duration >= SP_MIN_DURATION)) return;
  if (!sp.count || Math.abs(duration - sp.duration) > 1) {
    sp.duration = duration;
    sp.step = Math.max(SP_MIN_STEP, duration / SP_MAX_FRAMES);
    sp.count = Math.max(1, Math.ceil(duration / sp.step));
    sp.frames = new Array(sp.count).fill(null);
    sp.urls = new Array(sp.count).fill("");
    sp.order = spOrder(sp.count);
  }
}

/** Starts the walk (playing for a few seconds, or the user hovers the bar). */
function seekPreviewStart(now = false) {
  seekPreviewSync();
  if (sp.kind === "none" || sp.started || sp.done || !sp.count || sp.cloud || !sp.checked) return;
  if (!now) {
    if (!sp.startTimer) sp.startTimer = window.setTimeout(() => { sp.startTimer = 0; seekPreviewStart(true); }, SP_START_AFTER_MS);
    return;
  }
  if (sp.startTimer) { window.clearTimeout(sp.startTimer); sp.startTimer = 0; }
  sp.started = true;
  spWalk(sp.key);
}

function spNextIndex() {
  if (sp.want >= 0 && sp.want < sp.count && sp.frames[sp.want] === null) return sp.want;
  while (sp.cursor < sp.order.length && sp.frames[sp.order[sp.cursor]] !== null) sp.cursor += 1;
  return sp.cursor < sp.order.length ? sp.order[sp.cursor] : -1;
}

function spSleep(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/** The real player is busy (seeking, buffering): leave it the disk and the decoder. */
function spMainBusy() {
  const v = spMainVideo();
  return Boolean(v && (v.seeking || (!v.paused && v.readyState < 3) || playerScrubbing));
}

async function spWalk(key) {
  if (sp.running) return;
  sp.running = true;
  try {
    const video = document.createElement("video");
    video.muted = true;
    video.preload = "auto";
    video.playsInline = true;
    if (/^visubly-vault:/i.test(sp.url)) video.crossOrigin = "anonymous"; // served with CORS: the canvas stays readable
    video.src = sp.url;
    sp.video = video;
    await new Promise((resolve, reject) => {
      video.onloadeddata = resolve;
      video.onerror = () => reject(new Error("load"));
      window.setTimeout(() => reject(new Error("timeout")), 20000);
    });
    const canvas = sp.canvas || (sp.canvas = document.createElement("canvas"));
    canvas.width = SP_W;
    canvas.height = SP_H;
    const g = canvas.getContext("2d", { alpha: false });
    for (;;) {
      if (sp.key !== key) return;
      if (spMainBusy()) { await spSleep(400); continue; }
      if (video.error) break;
      const index = spNextIndex();
      if (index < 0) break;
      const t0 = performance.now();
      const ok = await new Promise((resolve) => {
        const timer = window.setTimeout(() => resolve(false), 5000);
        video.onseeked = () => { window.clearTimeout(timer); resolve(true); };
        video.currentTime = spTimeOf(index);
      });
      if (sp.key !== key) return;
      sp.lastSeekMs = performance.now() - t0;
      if (!ok || !video.videoWidth) {
        sp.frames[index] = false;
        continue;
      }
      // Letterbox into 16:9 so every picture has the same box.
      const scale = Math.min(SP_W / video.videoWidth, SP_H / video.videoHeight);
      const w = Math.round(video.videoWidth * scale);
      const h = Math.round(video.videoHeight * scale);
      g.fillStyle = "#000";
      g.fillRect(0, 0, SP_W, SP_H);
      g.drawImage(video, Math.round((SP_W - w) / 2), Math.round((SP_H - h) / 2), w, h);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.72));
      if (sp.key !== key) return;
      sp.frames[index] = blob || false;
      if (index === sp.want) seekPreviewRefresh();
      // While the video plays, leave the decoder most of the time; paused, go faster.
      const main = spMainVideo();
      const playing = main && !main.paused;
      await spSleep(index === sp.want ? 0 : playing ? Math.min(1500, Math.max(120, sp.lastSeekMs * 1.5)) : 30);
    }
    sp.done = true;
    spSaveToCache(key);
  } catch {
    // The source went away (staging copy finished, file moved): the card shows the time only.
  } finally {
    if (sp.key === key) {
      sp.running = false;
      if (sp.video) {
        try { sp.video.removeAttribute("src"); sp.video.load(); } catch {}
        sp.video = null;
      }
    }
  }
}

// ---- cache (files on this PC only) ---------------------------------------------------------------------
// "VSP1", uint32 LE header length, JSON { v, step, count, duration, w, h, sizes }, then the JPEGs.

async function spSaveToCache(key) {
  if (sp.kind !== "file" || sp.saved || sp.fromCache || !desktop.video || !desktop.video.seekPreviewSave) return;
  const parts = await Promise.all(sp.frames.map((f) => (f ? f.arrayBuffer() : Promise.resolve(new ArrayBuffer(0)))));
  if (sp.key !== key) return;
  const head = new TextEncoder().encode(JSON.stringify({ v: 1, step: sp.step, count: sp.count, duration: sp.duration, w: SP_W, h: SP_H, sizes: parts.map((b) => b.byteLength) }));
  const total = 8 + head.length + parts.reduce((sum, b) => sum + b.byteLength, 0);
  const out = new Uint8Array(total);
  out.set([86, 83, 80, 49], 0); // "VSP1"
  new DataView(out.buffer).setUint32(4, head.length, true);
  out.set(head, 8);
  let at = 8 + head.length;
  for (const b of parts) { out.set(new Uint8Array(b), at); at += b.byteLength; }
  sp.saved = true;
  desktop.video.seekPreviewSave(sp.path, out).catch(() => {});
}

function spLoadCached(data) {
  try {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = view.getUint32(4, true);
    const head = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + len)));
    let at = 8 + len;
    const frames = head.sizes.map((n) => {
      const blob = n ? new Blob([bytes.subarray(at, at + n)], { type: "image/jpeg" }) : false;
      at += n;
      return blob;
    });
    Object.assign(sp, { duration: head.duration, step: head.step, count: head.count, frames, urls: new Array(head.count).fill(""), order: [], cursor: 0, started: true, done: true, saved: true, fromCache: true });
    seekPreviewRefresh();
  } catch {
    // A damaged cache file: make the pictures again.
  }
}

// ---- the card ------------------------------------------------------------------------------------------

let spLastTime = -1;

function spFrameUrl(index) {
  const blob = sp.frames[index];
  if (!blob) return "";
  if (!sp.urls[index]) sp.urls[index] = URL.createObjectURL(blob);
  return sp.urls[index];
}

/** The picture for a time: the exact one, else a neighbour within two steps while the rest are still coming. */
function spPictureFor(time) {
  if (!sp.count || !sp.step) return { url: "", waiting: false };
  const index = Math.max(0, Math.min(sp.count - 1, Math.floor(time / sp.step)));
  if (sp.frames[index]) return { url: spFrameUrl(index), waiting: false };
  if (!sp.done && sp.frames[index] === null) {
    sp.want = index;
    if (!sp.started) seekPreviewStart(true);
    for (const d of [1, -1, 2, -2]) {
      const j = index + d;
      if (j >= 0 && j < sp.count && sp.frames[j]) return { url: spFrameUrl(j), waiting: false };
    }
    return { url: "", waiting: true };
  }
  return { url: "", waiting: false };
}

/** Fills the card for the hovered time (app.js updateScrubberPreview). */
function seekPreviewShow(scrubber, time) {
  seekPreviewSync();
  spLastTime = time;
  const card = scrubber.querySelector("[data-scrub-card]");
  if (!card) return;
  const pic = sp.kind === "none" ? { url: "", waiting: false } : spPictureFor(time);
  const img = card.querySelector("[data-scrub-img]");
  if (img) {
    if (pic.url && img.getAttribute("src") !== pic.url) img.src = pic.url;
    img.hidden = !pic.url;
  }
  card.classList.toggle("has-pic", Boolean(pic.url));
  card.classList.toggle("is-wait", !pic.url && pic.waiting);
  const cueEl = card.querySelector("[data-scrub-cue]");
  if (cueEl) {
    const cue = typeof hasRealSubtitleTrack === "function" && hasRealSubtitleTrack() && state.player.subtitleOn
      ? findActiveCues(time).map((c) => c.text).join(" ").replace(/\s+/g, " ").trim()
      : "";
    if (cueEl.textContent !== cue) cueEl.textContent = cue;
    cueEl.hidden = !cue;
    card.classList.toggle("has-cue", Boolean(cue));
  }
}

/** A picture the card was waiting for has arrived. */
function seekPreviewRefresh() {
  const scrubber = document.querySelector("[data-player-scrubber].previewing");
  if (scrubber && spLastTime >= 0) seekPreviewShow(scrubber, spLastTime);
}

// The real player's events (they do not bubble: capture phase). Playing for a few seconds starts the walk.
for (const type of ["loadedmetadata", "durationchange", "playing", "emptied"]) {
  document.addEventListener(type, (event) => {
    if (!event.target || event.target.id !== "mainPlayerVideo") return;
    seekPreviewSync();
    if (type === "playing") seekPreviewStart(false);
  }, true);
}
