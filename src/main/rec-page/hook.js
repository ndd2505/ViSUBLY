// "Ghi từ trình phát", page side. page-recorder.js injects this into every frame of its hidden recording window,
// in the page's own JS world, before any page script runs (rec-page/preload.js). It never decrypts anything itself:
// - copies what the page's players append to MediaSource (one init segment + media fragments per SourceBuffer);
// - finds an hls.js-style player by its shape (constructor with loadSource / attachMedia / startLoad), not by file
//   name, so it can start extra hidden players that reuse the page's own config and loader, each filling one part of
//   the video while paused ("tier A");
// - or drives the page's own player: paused, load ahead, jump on ("tier B/C"; 16x play when a player will not load
//   while paused);
// - reports videos, DRM and progress. Talks to the preload over a private MessageChannel only.
// CFG is filled in by page-recorder.js: { nonce }.
(function (CFG) {
  "use strict";
  const W = window;
  const KEY = "__vrec_" + CFG.nonce;
  if (W[KEY]) return;
  try { Object.defineProperty(W, KEY, { value: true }); } catch { return; }

  // ---- wrapped functions look native (some pages check toString) ----
  const masked = new WeakMap();
  const fnToString = Function.prototype.toString;
  try {
    const toStr = function toString() { return fnToString.call(masked.has(this) ? masked.get(this) : this); };
    masked.set(toStr, fnToString);
    Object.defineProperty(Function.prototype, "toString", { value: toStr, configurable: true, writable: true });
  } catch { /* keep going */ }
  const mask = (wrapper, orig) => {
    masked.set(wrapper, orig);
    try { Object.defineProperty(wrapper, "name", { value: orig.name }); } catch { /* ignore */ }
    try { Object.defineProperty(wrapper, "length", { value: orig.length }); } catch { /* ignore */ }
    return wrapper;
  };

  // ---- transport: messages wait until the preload hands over the private port ----
  let port = null;
  const queue = [];
  let queued = 0;
  function send(msg, transfer) {
    if (port) { try { port.postMessage(msg, transfer || []); } catch { /* closed */ } return; }
    const size = msg.buf ? msg.buf.byteLength : 0;
    if (queued + size > 512 * 1024 * 1024) return; // never hold more than 512 MB before the port exists
    queued += size;
    queue.push([msg, transfer]);
  }
  W.addEventListener("message", (e) => {
    const d = e.data;
    if (port || e.source !== W || !d || d.__vrecInit !== CFG.nonce || !e.ports || !e.ports[0]) return;
    e.stopImmediatePropagation();
    port = e.ports[0];
    port.onmessage = (ev) => { try { onCommand(ev.data || {}); } catch (err) { log("command failed: " + (err && err.message)); } };
    for (const [m, t] of queue.splice(0)) { try { port.postMessage(m, t || []); } catch { /* ignore */ } }
    queued = 0;
  }, true);
  const log = (text) => send({ t: "log", text: String(text).slice(0, 300) });

  // ---- MediaSource capture ----
  const MS = W.MediaSource;
  const SB = W.SourceBuffer;
  const sbInfo = new WeakMap(); // SourceBuffer -> { player, track, mime }
  const sbList = []; // this frame's SourceBuffers (tier B/C warm-up clears low-quality data from them)
  const msInfo = new WeakMap(); // MediaSource -> { player, n }
  let msCount = 0;
  function trackKind(mime, n) {
    const m = String(mime || "").toLowerCase();
    const audioCodec = /mp4a|opus|vorbis|ac-3|ec-3|flac|mp3/.test(m);
    if (/^video\//.test(m) && audioCodec && /avc|hev|hvc|vp0?[89]|av01/.test(m)) return "av";
    if (/^video\//.test(m)) return "video";
    if (/^audio\//.test(m)) return "audio";
    return "t" + n;
  }
  if (MS && SB) {
    // Players that build MediaSource inside a worker would be out of reach: ask them for the main thread.
    try { Object.defineProperty(MS, "canConstructInDedicatedWorker", { get: () => false, configurable: true }); } catch { /* ignore */ }
    const origAdd = MS.prototype.addSourceBuffer;
    MS.prototype.addSourceBuffer = mask(function addSourceBuffer(mime) {
      const sb = origAdd.apply(this, arguments);
      try {
        let mi = msInfo.get(this);
        if (!mi) { mi = { player: ++msCount, n: 0 }; msInfo.set(this, mi); }
        const info = { player: mi.player, track: trackKind(mime, mi.n), mime: String(mime || "").slice(0, 200) };
        mi.n += 1;
        sbInfo.set(sb, info);
        sbList.push({ sb, ms: this });
        send({ t: "sb", player: info.player, track: info.track, mime: info.mime });
      } catch { /* never break the page */ }
      return sb;
    }, origAdd);
    const origAppend = SB.prototype.appendBuffer;
    SB.prototype.appendBuffer = mask(function appendBuffer(data) {
      try {
        const info = sbInfo.get(this);
        if (info && data) {
          const u8 = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          const copy = u8.slice();
          // timestampOffset: players (hls.js 1.5+ included) keep the media's own time stamps and shift them here;
          // the rebuild needs it to put pieces on the time line the player shows.
          const tso = Number(this.timestampOffset) || 0;
          send({ t: "chunk", player: info.player, track: info.track, mime: info.mime, tso, buf: copy.buffer }, [copy.buffer]);
        }
      } catch { /* never break the page */ }
      return origAppend.apply(this, arguments);
    }, origAppend);
  }

  // ---- DRM: the recording would be unplayable. Asking for a key system is only noted (some players probe it for
  // clear video too); keys actually set on a video = DRM. ----
  const nav = W.navigator;
  if (nav && typeof nav.requestMediaKeySystemAccess === "function") {
    const origReq = nav.requestMediaKeySystemAccess;
    try {
      nav.requestMediaKeySystemAccess = mask(function requestMediaKeySystemAccess(keySystem) {
        send({ t: "emeTried", keySystem: String(keySystem || "").slice(0, 80) });
        return origReq.apply(this, arguments);
      }, origReq);
    } catch { /* ignore */ }
  }
  const HME = W.HTMLMediaElement && W.HTMLMediaElement.prototype;
  if (HME && typeof HME.setMediaKeys === "function") {
    const origSet = HME.setMediaKeys;
    HME.setMediaKeys = mask(function setMediaKeys(keys) {
      if (keys) send({ t: "drm" });
      return origSet.apply(this, arguments);
    }, origSet);
  }

  // ---- hls.js-style players, recognised by shape ----
  const looksLikeHls = (C) => typeof C === "function" && C.prototype && typeof C.prototype.loadSource === "function" &&
    typeof C.prototype.attachMedia === "function" && typeof C.prototype.startLoad === "function";
  const ctors = new Set(); // original constructors
  const pageInstances = []; // { inst, ctor }
  const workerSet = new WeakSet();
  function noteInstance(inst, ctor) {
    if (!inst || workerSet.has(inst) || pageInstances.some((x) => x.inst === inst)) return;
    pageInstances.push({ inst, ctor });
    send({ t: "hls" });
  }
  function adopt(C) {
    if (!looksLikeHls(C) || ctors.has(C)) return;
    ctors.add(C);
    // Instances made before we saw the constructor show up on their next event.
    for (const name of ["trigger", "emit"]) {
      const orig = C.prototype[name];
      if (typeof orig !== "function") continue;
      try {
        C.prototype[name] = mask(function () { noteInstance(this, C); return orig.apply(this, arguments); }, orig);
      } catch { /* ignore */ }
    }
  }
  function wrapCtor(C) {
    if (!looksLikeHls(C)) return C;
    adopt(C);
    const P = new Proxy(C, {
      construct(target, args, newTarget) {
        const inst = Reflect.construct(target, args, newTarget === P ? target : newTarget);
        noteInstance(inst, target);
        return inst;
      },
    });
    return P;
  }
  let hlsValue;
  try {
    Object.defineProperty(W, "Hls", { configurable: true, enumerable: false, get() { return hlsValue; }, set(v) { hlsValue = wrapCtor(v); } });
  } catch { /* the page defined it first */ }
  // Renamed globals: look for the shape among window's own properties for a while.
  let scans = 0;
  const scanTimer = setInterval(() => {
    scans += 1;
    try {
      for (const name of Object.getOwnPropertyNames(W)) {
        if (name === "Hls" || name.length > 40) continue;
        let v;
        try { v = W[name]; } catch { continue; }
        if (looksLikeHls(v)) adopt(v);
      }
    } catch { /* ignore */ }
    if (scans > 30) clearInterval(scanTimer);
  }, 1000);

  // ---- helpers ----
  function bufferedEndAt(v, t) {
    const b = v.buffered;
    for (let i = 0; i < b.length; i += 1) if (b.start(i) <= t + 0.3 && b.end(i) > t) return b.end(i);
    return t;
  }
  function mainVideo() {
    let best = null;
    let score = -1;
    for (const v of document.querySelectorAll("video")) {
      if (v.__vrecWorker) continue;
      const blob = /^blob:/i.test(v.currentSrc || v.src || "");
      const s = (blob ? 1e9 : 0) + (Number.isFinite(v.duration) ? v.duration : 0) + (v.videoWidth || 0);
      if (s > score) { score = s; best = v; }
    }
    return best;
  }
  function hiddenBox() {
    let box = document.getElementById(KEY);
    if (!box) {
      box = document.createElement("div");
      box.id = KEY;
      box.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;z-index:-1";
      (document.body || document.documentElement).appendChild(box);
    }
    return box;
  }

  // ---- state report (1/s): videos, players, workers ----
  const workers = new Map(); // id -> { h, v, from, to, done, last, lastAt }
  let scan = null;
  setInterval(() => {
    const vids = [];
    for (const v of document.querySelectorAll("video")) {
      if (v.__vrecWorker) continue;
      vids.push({
        duration: Number.isFinite(v.duration) ? v.duration : 0, time: v.currentTime || 0, paused: v.paused,
        blob: /^blob:/i.test(v.currentSrc || v.src || ""), src: /^https?:/i.test(v.currentSrc || "") ? v.currentSrc.slice(0, 500) : "",
        w: v.videoWidth || 0, h: v.videoHeight || 0, ahead: bufferedEndAt(v, v.currentTime || 0),
      });
    }
    const main = pageInstances.find((x) => x.inst && x.inst.url && !workerSet.has(x.inst));
    // Top frame: centre of the biggest video / iframe, where a real click would start a player that waits for one.
    let target = null;
    if (W === W.top) {
      let area = 0;
      for (const el of document.querySelectorAll("video, iframe")) {
        const r = el.getBoundingClientRect();
        const a = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
        if (a > area && r.width >= 200 && r.height >= 120) { area = a; target = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; }
      }
    }
    send({
      t: "state", url: location.href.slice(0, 500), top: W === W.top, videos: vids, mse: msCount, target,
      hls: main ? { url: String(main.inst.url).slice(0, 2000), levels: (main.inst.levels || []).length } : null,
      workers: [...workers.entries()].map(([id, w]) => ({ id, at: w.last, done: w.done })),
      scan: scan ? { at: scan.last, done: scan.done, mode: scan.mode } : null,
    });
  }, 1000);

  // ---- tier A: extra hidden players with the page's own config (loader included) ----
  function bestLevel(levels) {
    let best = -1;
    let key = -1;
    (levels || []).forEach((l, i) => {
      const k = (l.height || 0) * 1e7 + (l.bitrate || l.maxBitrate || 0);
      if (k > key) { key = k; best = i; }
    });
    return best;
  }
  function spawnWorkers({ ranges, overlap }) {
    const main = pageInstances.find((x) => x.inst && x.inst.url && !workerSet.has(x.inst));
    if (!main) { send({ t: "spawnFailed", reason: "no player" }); return; }
    const C = main.ctor;
    const base = main.inst.userConfig || main.inst.config || {};
    const Events = C.Events || {};
    // The page's own player stops loading: the hidden players do the work (its data so far is kept).
    try { main.inst.stopLoad(); } catch { /* ignore */ }
    try { if (main.inst.media) main.inst.media.pause(); } catch { /* ignore */ }
    for (const r of ranges) {
      const cfg = Object.assign({}, base, {
        autoStartLoad: false, startPosition: r.from, maxBufferLength: 60, maxMaxBufferLength: 120,
        maxBufferSize: 120 * 1000 * 1000, backBufferLength: 0, capLevelToPlayerSize: false, startLevel: -1, debug: false,
      });
      let h;
      try { h = new C(cfg); } catch (err) { send({ t: "wfail", id: r.id, reason: String(err && err.message) }); continue; }
      workerSet.add(h);
      const v = document.createElement("video");
      v.__vrecWorker = true;
      v.muted = true;
      v.preload = "auto";
      v.setAttribute("playsinline", "");
      hiddenBox().appendChild(v);
      const w = { h, v, from: r.from, to: r.to + (overlap || 0), done: false, last: r.from, lastAt: Date.now(), started: false };
      workers.set(r.id, w);
      h.on(Events.MANIFEST_PARSED || "hlsManifestParsed", () => {
        const lvl = bestLevel(h.levels);
        try { if (lvl >= 0) h.loadLevel = lvl; } catch { /* ignore */ }
        w.started = true;
        h.startLoad(r.from);
      });
      h.on(Events.ERROR || "hlsError", (_e, data) => {
        if (data && data.fatal) send({ t: "wfail", id: r.id, reason: String(data.details || data.type || "fatal") });
      });
      h.attachMedia(v);
      h.loadSource(main.inst.url);
    }
  }
  function stopWorker(id) {
    const w = workers.get(id);
    if (!w) return;
    try { w.h.stopLoad(); w.h.destroy(); } catch { /* ignore */ }
    try { w.v.removeAttribute("src"); w.v.load(); w.v.remove(); } catch { /* ignore */ }
    w.done = true;
  }
  setInterval(() => {
    for (const [id, w] of workers) {
      if (w.done || !w.started) continue;
      const v = w.v;
      const dur = Number.isFinite(v.duration) ? v.duration : 0;
      const t = v.currentTime || 0;
      const end = bufferedEndAt(v, t);
      if (end > w.last + 0.01) { w.last = end; w.lastAt = Date.now(); }
      if (end >= w.to || (dur && end >= dur - 0.3)) {
        stopWorker(id);
        send({ t: "wdone", id, at: end });
        continue;
      }
      if (end - t > 20) { try { v.currentTime = Math.max(t, end - 1); } catch { /* ignore */ } }
      if (Date.now() - w.lastAt > 30000) { w.lastAt = Date.now(); send({ t: "wstall", id, at: w.last }); }
    }
  }, 250);

  // ---- tier B/C: drive the page's own player (paused + load ahead + jump; 16x play as a last resort) ----
  // Warm-up (retried holes only): a player starts on a low quality and climbs once it has measured the network,
  // so a hole at the start was recorded in low quality only. Let it load further on first (it climbs), drop the
  // low-quality piece [clearFrom, clearTo], then come back: it fetches that piece again in the quality it reached.
  function startScan({ from, to, overlap, warm }) {
    const v = mainVideo();
    if (!v) { send({ t: "scanFailed", reason: "no video" }); return; }
    const dur = Number.isFinite(v.duration) ? v.duration : 0;
    scan = { v, from, to: to + (overlap || 0), last: from, lastAt: Date.now(), mode: "seek", done: false };
    v.muted = true;
    try { v.pause(); } catch { /* ignore */ }
    const warmAt = warm && dur ? Math.min(dur - 20, Number(warm.clearTo) + 60) : 0;
    if (warm && warmAt > Number(warm.clearTo) + 10) {
      scan.mode = "warm";
      scan.warmAt = warmAt;
      scan.clearFrom = Math.max(0, Number(warm.clearFrom) || 0);
      scan.clearTo = Number(warm.clearTo);
      scan.warmSince = Date.now();
      try { v.currentTime = warmAt; } catch { /* ignore */ }
      return;
    }
    try { v.currentTime = from; } catch { /* ignore */ }
  }
  const rangesText = (v) => { const b = v.buffered; const out = []; for (let i = 0; i < b.length; i += 1) out.push(`${b.start(i).toFixed(1)}-${b.end(i).toFixed(1)}`); return out.join(",") || "none"; };
  function clearRange(from, to) {
    let pending = 0;
    for (const { sb, ms } of sbList) {
      try {
        if (ms.readyState === "closed") continue; // "ended" is fine: remove() reopens the MediaSource (MSE spec)
        if (sb.updating) { pending += 1; continue; }
        sb.remove(Math.max(0, from), to);
      } catch { /* detached / removed buffer */ }
    }
    return pending;
  }
  setInterval(() => {
    const s = scan;
    if (!s || s.done) return;
    const v = s.v;
    if (s.mode === "warm") { // loading further on to let the player climb; this part is not being recorded yet
      if (!v.paused) { try { v.pause(); } catch { /* ignore */ } }
      const ahead = bufferedEndAt(v, s.warmAt) - s.warmAt;
      if (ahead < 15 && Date.now() - s.warmSince < 15000) return;
      if (clearRange(s.clearFrom, s.clearTo) && Date.now() - s.warmSince < 20000) return; // a buffer is busy: next tick
      s.mode = "clearing";
      s.clearSince = Date.now();
      log(`warm-up at ${Math.round(s.warmAt)} s done (buffered ${rangesText(v)}); dropping ${Math.round(s.clearFrom)}-${Math.round(s.clearTo)} s`);
      return;
    }
    if (s.mode === "clearing") { // removal is asynchronous: come back only once the old data is really gone
      const busy = sbList.some(({ sb, ms }) => { try { return ms.readyState !== "closed" && sb.updating; } catch { return false; } });
      const stillThere = bufferedEndAt(v, s.clearFrom + 0.1) > s.clearFrom + 0.6;
      if ((busy || stillThere) && Date.now() - s.clearSince < 5000) return;
      // The player only notices data removed behind its back when it next appends something: make it load one
      // more piece past what it holds, otherwise it would skip the dropped piece as "already loaded".
      const dur0 = Number.isFinite(v.duration) ? v.duration : 0;
      const end0 = bufferedEndAt(v, s.warmAt);
      s.mode = "nudge";
      s.nudgeEnd = end0;
      s.nudgeSince = Date.now();
      if (dur0 && end0 < dur0 - 1) { try { v.currentTime = end0 + 0.2; } catch { /* ignore */ } }
      return;
    }
    if (s.mode === "nudge") {
      const grew = bufferedEndAt(v, s.nudgeEnd + 0.2) > s.nudgeEnd + 1;
      const dur0 = Number.isFinite(v.duration) ? v.duration : 0;
      if (!grew && !(dur0 && s.nudgeEnd >= dur0 - 1) && Date.now() - s.nudgeSince < 10000) return;
      s.mode = "seek";
      s.last = s.from;
      s.lastAt = Date.now();
      log(`back to ${Math.round(s.from)} s (buffered ${rangesText(v)})`);
      try { v.currentTime = s.from; } catch { /* ignore */ }
      return;
    }
    const dur = Number.isFinite(v.duration) ? v.duration : 0;
    const t = v.currentTime || 0;
    const end = bufferedEndAt(v, t);
    if (end > s.last + 0.01) { s.last = end; s.lastAt = Date.now(); }
    if (end >= s.to || (dur && end >= dur - 0.3) || v.ended) {
      s.done = true;
      try { v.pause(); v.playbackRate = 1; } catch { /* ignore */ }
      send({ t: "scanDone", at: end });
      return;
    }
    if (s.mode === "seek") {
      if (!v.paused) { try { v.pause(); } catch { /* ignore */ } }
      if (end - t > 3) { try { v.currentTime = Math.max(t, end - 0.5); } catch { /* ignore */ } }
      if (Date.now() - s.lastAt > 8000) { // this player does not load while paused: play it fast instead
        s.mode = "play";
        s.lastAt = Date.now();
        log("player does not load while paused; playing at 16x");
        try { v.playbackRate = 16; v.play().catch(() => {}); } catch { /* ignore */ }
      }
    } else {
      if (v.paused) { try { v.play().catch(() => {}); } catch { /* ignore */ } }
      if (v.playbackRate !== 16) { try { v.playbackRate = 16; } catch { /* ignore */ } }
      if (Date.now() - s.lastAt > 30000) { s.lastAt = Date.now(); send({ t: "scanStall", at: s.last }); }
    }
  }, 250);

  // ---- start the page's player when it waits for a click ----
  function kick() {
    const tried = [];
    const sel = [".jw-icon-display", ".jw-display-icon-container", ".vjs-big-play-button", ".plyr__control--overlaid",
      ".art-control-play", ".dplayer-mobile-play", ".fp-ui", "[class*='play-button' i]", "[class*='btn-play' i]",
      "[class*='play' i][role='button']", "button[aria-label*='play' i]", "button[title*='play' i]"];
    for (const s of sel) {
      const el = document.querySelector(s);
      if (!el) continue;
      try {
        for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: W }));
        el.click();
        tried.push(s);
      } catch { /* ignore */ }
      if (tried.length >= 2) break;
    }
    const v = mainVideo();
    if (v) { v.muted = true; try { v.play().catch(() => {}); tried.push("video.play"); } catch { /* ignore */ } }
    if (tried.length) log("kick: " + tried.join(", "));
  }

  function onCommand(cmd) {
    if (cmd.t === "spawn") spawnWorkers(cmd);
    else if (cmd.t === "respawn") { stopWorker(cmd.id); workers.delete(cmd.id); spawnWorkers({ ranges: [{ id: cmd.id, from: cmd.from, to: cmd.to }], overlap: cmd.overlap }); }
    else if (cmd.t === "stopWorkers") { for (const id of workers.keys()) stopWorker(id); }
    else if (cmd.t === "scan") startScan(cmd);
    else if (cmd.t === "kick") kick();
    else if (cmd.t === "pauseAll") { for (const v of document.querySelectorAll("video")) { try { v.pause(); } catch { /* ignore */ } } }
  }
})(__VREC_CFG__);
