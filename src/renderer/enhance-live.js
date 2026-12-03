// Live status of the GPU's video super resolution in the player, plus an adaptive guard against stutter.
// Loaded after app.js (index.html). The pure helpers at the top are tested by scripts/test-video-enhance.js
// (module.exports); the browser part patches the player chip and the stage class in place and never re-renders
// the player, so the <video> element stays alive.
//
// Measured on an RTX 3060 (driver 610.88, 1080p screen; HANDOFF §6). The driver only works when the picture is
// drawn at least at its source size and the source is 360p or more:
//   drawn larger  -> super resolution        (720p30 -> 1080p: ~45 W)
//   drawn 1:1     -> compression cleanup     (1080p30 ~111 W; 1080p60 ~169 W = the card's power limit, with
//                                             missed frames now and then)
//   drawn smaller -> nothing (idle clocks), although Chromium still asks for it on every frame; same for 240p.
// Guard: while it works, GPU load (nvidia-smi, main.js "video:watchGpu") and missed presentations
// (requestVideoFrameCallback presentedFrames gaps; droppedVideoFrames stays 0 for this kind of stutter) are
// checked every 5 s. Two hot windows in a row -> super resolution pauses for this video and size class (stage
// class is-enhance-blocked: instant, no restart). When only missed frames caused the pause and they do not drop
// without it, it was not the cause: resume and stop judging by missed frames for that video.
"use strict";

const ENH_LIMITS = Object.freeze({
  nativeFrom: 0.995, // drawn / source: 1918 px for a 1920 px source still counts as 1:1
  upscaleAbove: 1.005,
  nvidiaMinShort: 360,
  nvidiaMaxShort: 1440,
  windowMs: 5000,
  minFrames: 60, // fewer presented frames in a window (pause, seek, short clip) = no verdict
  missRatio: 0.02,
  gpuUtil: 90,
  gpuPower: 0.95,
  strikes: 2,
  verifyWindows: 2
});
const ENH_STANDARD_LINES = [240, 360, 480, 540, 720, 900, 1080, 1440, 2160];

/** 1280x720 -> "720p"; 1918x1079 -> "1080p" (close to a standard size); 761x428 -> "428p". */
function enhLinesLabel(width, height) {
  const short = Math.round(Math.min(width, height));
  const near = ENH_STANDARD_LINES.find((n) => Math.abs(n - short) <= Math.max(2, n * 0.01));
  return `${near || short}p`;
}

/**
 * What the GPU does with the picture right now.
 * input: { effective, tech, shortLabel, techLabel, onBattery, guardPaused, playing, srcW, srcH, boxW, boxH, dpr }
 *   box = the <video> element's size in CSS px (object-fit: contain), dpr = devicePixelRatio.
 * -> { show, active, mode: "off"|"idle"|"native"|"upscale", label, detail, scale, src, drawn }
 *   active = the GPU is processing frames now (native/upscale while playing).
 */
function enhanceLiveState(input = {}) {
  if (!input.effective) return { show: false, active: false, mode: "off", label: "", detail: "", scale: 0 };
  const short = input.shortLabel || "RTX";
  const tech = input.techLabel || "Nâng nét video";
  const sw = Number(input.srcW) || 0;
  const sh = Number(input.srcH) || 0;
  const bw = Number(input.boxW) || 0;
  const bh = Number(input.boxH) || 0;
  const dpr = Number(input.dpr) > 0 ? Number(input.dpr) : 1;
  if (!sw || !sh || !bw || !bh) {
    return { show: true, active: false, mode: "idle", label: `${short} nghỉ`, detail: "Đang chờ hình của video.", scale: 0 };
  }
  const scale = Math.min(bw / sw, bh / sh) * dpr;
  const dw = Math.round(sw * scale);
  const dh = Math.round(sh * scale);
  const base = { show: true, scale: Math.round(scale * 1000) / 1000, src: [sw, sh], drawn: [dw, dh] };
  const idle = (detail, label = `${short} nghỉ`) => ({ ...base, active: false, mode: "idle", label, detail });
  const nvidia = input.tech === "nvidia-vsr";
  const shortSide = Math.min(sw, sh);
  if (input.onBattery) return idle("Máy đang chạy pin nên Chromium tắt nâng nét để tiết kiệm điện. Cắm sạc là bật lại.");
  if (input.guardPaused) {
    return idle("GPU đã chạy hết sức nên ViSUBLY tạm nghỉ nâng nét cho video này để phát mượt.", `${short} tạm nghỉ`);
  }
  if (nvidia && shortSide < ENH_LIMITS.nvidiaMinShort) {
    return idle(`Video ${enhLinesLabel(sw, sh)} thấp hơn 360p: RTX Video Super Resolution không xử lý loại này.`);
  }
  if (scale < ENH_LIMITS.nativeFrom) {
    return idle(`Video đang hiển thị nhỏ hơn độ phân giải gốc (${sw}×${sh} → ${dw}×${dh}) nên không cần nâng nét. Phóng to cửa sổ hoặc xem toàn màn hình để bật.`);
  }
  if (nvidia && shortSide > ENH_LIMITS.nvidiaMaxShort) {
    return idle(`Video ${enhLinesLabel(sw, sh)} cao hơn 1440p: RTX Video Super Resolution chỉ xử lý video từ 360p đến 1440p.`);
  }
  const playing = Boolean(input.playing);
  const pausedNote = playing ? "" : " Đang tạm dừng.";
  if (scale <= ENH_LIMITS.upscaleAbove) {
    if (!nvidia) return idle("Video đang ở đúng độ phân giải màn hình nên không cần nâng nét.");
    return {
      ...base,
      active: playing,
      mode: "native",
      label: `Khử nhiễu ${short}`,
      detail: `Video đang ở đúng độ phân giải màn hình (${sw}×${sh}): ${tech} làm sạch vết nén thay vì phóng to.${pausedNote}`
    };
  }
  return {
    ...base,
    active: playing,
    mode: "upscale",
    label: `Nâng nét ${short} · ${enhLinesLabel(sw, sh)}→${enhLinesLabel(dw, dh)}`,
    detail: `${tech}: video ${sw}×${sh} được phóng lên ${dw}×${dh}.${pausedNote}`
  };
}

function enhanceGuardFresh() {
  return { phase: "watch", reason: "", gpuStrikes: 0, missStrikes: 0, before: null, after: [], noMissTrigger: false };
}

/**
 * One 5 s window of the guard.
 * sample: { active, frames, missed, util (0-100 | null), powerRatio (draw / limit | null) }
 * -> { g, action: null | "pause" | "resume" | "hold" }
 *   watch  -> two hot windows in a row (GPU >= 90 % or >= 95 % of its power limit; or >= 2 % missed frames) -> pause
 *   paused -> two windows without it; paused for missed frames only and they stay >= 70 % of before -> resume
 *             (not its fault, missed frames no longer count for this video), otherwise hold
 */
function enhanceGuardStep(g, sample = {}) {
  const L = ENH_LIMITS;
  const frames = Number(sample.frames) || 0;
  const missed = Number(sample.missed) || 0;
  const ratio = frames + missed > 0 ? missed / (frames + missed) : 0;
  const util = Number.isFinite(sample.util) ? sample.util : null;
  const power = Number.isFinite(sample.powerRatio) ? sample.powerRatio : null;
  if (g.phase === "watch") {
    if (!sample.active || frames < L.minFrames) return { g: { ...g, gpuStrikes: 0, missStrikes: 0 }, action: null };
    const hot = (util !== null && util >= L.gpuUtil) || (power !== null && power >= L.gpuPower);
    const missHigh = !g.noMissTrigger && ratio >= L.missRatio;
    const next = { ...g, gpuStrikes: hot ? g.gpuStrikes + 1 : 0, missStrikes: missHigh ? g.missStrikes + 1 : 0 };
    if (next.gpuStrikes >= L.strikes || next.missStrikes >= L.strikes) {
      const reason = next.gpuStrikes >= L.strikes ? "gpu" : "miss";
      return { g: { ...next, phase: "paused", reason, before: { ratio, util, power }, after: [], gpuStrikes: 0, missStrikes: 0 }, action: "pause" };
    }
    return { g: next, action: null };
  }
  if (g.phase === "paused") {
    if (frames < L.minFrames) return { g, action: null };
    const after = [...g.after, { ratio, util, power }];
    if (after.length < L.verifyWindows) return { g: { ...g, after }, action: null };
    const afterRatio = after.reduce((sum, x) => sum + x.ratio, 0) / after.length;
    if (g.reason === "miss" && afterRatio >= g.before.ratio * 0.7) {
      return { g: { ...enhanceGuardFresh(), noMissTrigger: true }, action: "resume" };
    }
    return { g: { ...g, after, phase: "held" }, action: "hold" };
  }
  return { g, action: null };
}

// ---- browser part ------------------------------------------------------------------------------------------

const enhLive = {
  video: null,
  lastPresented: null,
  frames: 0,
  missed: 0,
  gpu: [],
  gpuWatching: false,
  key: "", // "<videoUrl>|native|upscale" while the GPU works on this video, else ""
  guard: enhanceGuardFresh(),
  held: new Set(), // keys paused for good in this run (going back to that size keeps it paused)
  paused: false,
  last: null,
  timer: null,
  resizeObserver: null,
  toasted: new Set()
};

function enhVideo() {
  return document.getElementById("mainPlayerVideo");
}

function enhInput(video) {
  const e = state.enhance || {};
  const p = state.player || {};
  return {
    effective: Boolean(e.effective) && state.screen === "player" && Boolean(p.videoUrl) && !p.mediaError,
    tech: e.tech,
    shortLabel: e.shortLabel,
    techLabel: e.techLabel,
    onBattery: Boolean(e.onBattery),
    playing: Boolean(video && !video.paused && !video.ended),
    srcW: video ? video.videoWidth : 0,
    srcH: video ? video.videoHeight : 0,
    boxW: video ? video.clientWidth : 0,
    boxH: video ? video.clientHeight : 0,
    dpr: window.devicePixelRatio || 1
  };
}

/** Live state for the current video; switches the guard to the right video / size class first. */
function currentEnhanceLive() {
  const input = enhInput(enhVideo());
  const geo = enhanceLiveState({ ...input, guardPaused: false });
  const key = geo.mode === "native" || geo.mode === "upscale" ? `${state.player.videoUrl}|${geo.mode}` : "";
  if (key !== enhLive.key) {
    enhLive.key = key;
    enhLive.paused = Boolean(key && enhLive.held.has(key));
    enhLive.guard = enhLive.paused ? { ...enhanceGuardFresh(), phase: "held", reason: "gpu" } : enhanceGuardFresh();
    enhLive.frames = 0;
    enhLive.missed = 0;
    enhLive.gpu = [];
  }
  return enhLive.paused ? enhanceLiveState({ ...input, guardPaused: true }) : geo;
}

/** app.js playerStageClasses: the guard keeps the video off the overlay path (no super resolution). */
function enhanceGuardPaused() {
  return enhLive.paused;
}

function enhChipHtml(live) {
  if (!live || !live.show) return "";
  const classes = ["enhance-chip", live.mode === "idle" ? "is-idle" : "is-on", live.mode !== "idle" && !live.active ? "is-paused" : ""].filter(Boolean).join(" ");
  return ` · <em class="${classes}" data-enhance-chip title="${escapeAttr(live.detail)}">${escapeHtml(live.label)}</em>`;
}

/** app.js player title: " · <chip>" inside a slot that updateEnhanceLive() patches in place. */
function renderEnhanceChip() {
  const live = currentEnhanceLive();
  enhLive.last = live;
  const html = enhChipHtml(live);
  return `<span class="enhance-slot" data-enhance-slot data-html="${escapeAttr(html)}">${html}</span>`;
}

function updateEnhanceLive() {
  const live = currentEnhanceLive();
  enhLive.last = live;
  const slot = document.querySelector("[data-enhance-slot]");
  if (slot) {
    const html = enhChipHtml(live);
    if (slot.dataset.html !== html) {
      slot.dataset.html = html;
      slot.innerHTML = html;
    }
  }
  const stage = document.querySelector("[data-player-stage]");
  if (stage) {
    const e = state.enhance || {};
    stage.classList.toggle("is-enhance-blocked", Boolean((e.launchActive && !e.setting) || enhLive.paused));
  }
  enhSetGpuWatch(Boolean(live.active && (state.enhance || {}).tech === "nvidia-vsr"));
  return live;
}

function enhSetGpuWatch(on) {
  if (on === enhLive.gpuWatching || !desktop.video || !desktop.video.watchGpu) return;
  enhLive.gpuWatching = on;
  enhLive.gpu = [];
  desktop.video.watchGpu(on).catch(() => {});
}

function enhGpuAverages() {
  const samples = enhLive.gpu.filter((s) => s && Number.isFinite(s.util));
  if (!samples.length) return { util: null, powerRatio: null };
  const util = samples.reduce((sum, s) => sum + s.util, 0) / samples.length;
  const withPower = samples.filter((s) => Number.isFinite(s.power) && Number.isFinite(s.limit) && s.limit > 0);
  const powerRatio = withPower.length ? withPower.reduce((sum, s) => sum + s.power / s.limit, 0) / withPower.length : null;
  return { util, powerRatio };
}

/** Counts presented frames and missed presentations of the player video (requestVideoFrameCallback). */
function enhArmFrameMeter() {
  const video = enhVideo();
  if (!video || video === enhLive.video || typeof video.requestVideoFrameCallback !== "function") return;
  enhLive.video = video;
  enhLive.lastPresented = null;
  const step = (_now, meta) => {
    if (enhLive.video !== video) return;
    if (enhLive.lastPresented !== null) {
      const gap = meta.presentedFrames - enhLive.lastPresented - 1;
      if (gap > 0 && gap <= 30) enhLive.missed += gap; // bigger gaps: window hidden / seek, not stutter
      enhLive.frames += 1;
    }
    enhLive.lastPresented = meta.presentedFrames;
    video.requestVideoFrameCallback(step);
  };
  video.requestVideoFrameCallback(step);
  video.addEventListener("seeking", () => {
    enhLive.lastPresented = null;
  });
  if (enhLive.resizeObserver) enhLive.resizeObserver.disconnect();
  enhLive.resizeObserver = new ResizeObserver(() => updateEnhanceLive());
  enhLive.resizeObserver.observe(video);
}

function enhTick() {
  enhArmFrameMeter();
  const live = updateEnhanceLive();
  const sample = { active: live.active, frames: enhLive.frames, missed: enhLive.missed, ...enhGpuAverages() };
  enhLive.frames = 0;
  enhLive.missed = 0;
  enhLive.gpu = [];
  if (!enhLive.key) return;
  const key = enhLive.key;
  const { g, action } = enhanceGuardStep(enhLive.guard, sample);
  enhLive.guard = g;
  if (!action) return;
  const short = (state.enhance && state.enhance.shortLabel) || "RTX";
  const detail = `util ${sample.util === null ? "?" : Math.round(sample.util)}% power ${sample.powerRatio === null ? "?" : Math.round(sample.powerRatio * 100)}% missed ${sample.missed}/${sample.frames + sample.missed}`;
  if (desktop.video && desktop.video.guardEvent) desktop.video.guardEvent({ action, reason: g.reason, detail }).catch(() => {});
  if (action === "pause") {
    enhLive.paused = true;
    updateEnhanceLive();
    if (!enhLive.toasted.has(key)) {
      enhLive.toasted.add(key);
      showToast(`Tạm nghỉ nâng nét ${short} cho video này để phát mượt: GPU đã chạy hết sức`);
    }
  } else if (action === "resume") {
    enhLive.paused = false;
    updateEnhanceLive();
  } else if (action === "hold") {
    enhLive.held.add(key);
  }
}

function initEnhanceLive() {
  if (enhLive.timer) return;
  for (const type of ["play", "pause", "loadedmetadata", "resize", "emptied"]) {
    document.addEventListener(type, (event) => {
      if (!event.target || event.target.id !== "mainPlayerVideo") return;
      enhArmFrameMeter();
      updateEnhanceLive();
    }, true);
  }
  window.addEventListener("resize", () => updateEnhanceLive());
  if (desktop.video && desktop.video.onGpuLoad) {
    desktop.video.onGpuLoad((sample) => {
      if (enhLive.gpuWatching && sample) enhLive.gpu.push(sample);
    });
  }
  enhLive.timer = setInterval(enhTick, ENH_LIMITS.windowMs);
}

if (typeof module === "object" && module.exports) {
  module.exports = { ENH_LIMITS, enhLinesLabel, enhanceLiveState, enhanceGuardFresh, enhanceGuardStep };
} else {
  initEnhanceLive();
}
