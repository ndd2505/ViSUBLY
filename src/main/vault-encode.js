// Re-encoding for the Vault (phase 2): AV1 / HEVC with a VMAF quality target, written as fragmented MP4 to
// stdout so the vault can encrypt it on the fly (no decrypted copy ever touches the disk).
//
//   detectEncoders()   which hardware / software encoders really work on this PC (cached per run), and how
//                      hard each can work there (profile: see "Device profiles" below)
//   analyze()          encodes a few short samples, measures VMAF against the source and picks the highest
//                      quality value (= smallest file) that still reaches the target; predicts the final size
//   encode()           the full encode: { stream (fMP4 bytes), wait(), kill() } with progress callbacks
//   extractTextSubtitles()  embedded text subtitle tracks -> SRT buffers
//   convertTextSubtitle()   an ASS / SSA subtitle file -> SRT
//
// Output: fragmented MP4 (frag_keyframe+empty_moov+default_base_moof, 2 s GOP), "hvc1" tag for HEVC
// (needed by Safari / iPhone), AV1 always 10-bit. The muxer appends an 'mfra' index: vault-hls.js turns it into
// HLS byte ranges for the iPhone and into a 'sidx' for the desktop player (Chromium ignores 'mfra').
"use strict";

const os = require("node:os");
const { spawn } = require("node:child_process");
const { lowerPriority, idlePriority } = require("./proc-priority");

const FAMILIES = {
  hevc: ["hevc_nvenc", "hevc_qsv", "hevc_amf", "libx265"],
  av1: ["av1_nvenc", "av1_qsv", "av1_amf", "libsvtav1"],
  h264: ["h264_nvenc", "h264_qsv", "h264_amf", "libx264"]
};

const ENCODERS = {
  hevc_nvenc: { family: "hevc", hw: true, label: "card đồ hoạ NVIDIA", speed: "fast", q: { min: 16, max: 36, start: 25, step: 4 } },
  hevc_qsv: { family: "hevc", hw: true, label: "Intel Quick Sync", speed: "fast", q: { min: 16, max: 36, start: 25, step: 4 } },
  hevc_amf: { family: "hevc", hw: true, label: "card đồ hoạ AMD", speed: "fast", q: { min: 16, max: 36, start: 25, step: 4 } },
  libx265: { family: "hevc", hw: false, label: "CPU (x265)", speed: "slow", q: { min: 16, max: 32, start: 22, step: 3 } },
  av1_nvenc: { family: "av1", hw: true, label: "card đồ hoạ NVIDIA", speed: "fast", q: { min: 18, max: 48, start: 32, step: 6 } },
  av1_qsv: { family: "av1", hw: true, label: "Intel Quick Sync", speed: "fast", q: { min: 18, max: 48, start: 32, step: 6 } },
  av1_amf: { family: "av1", hw: true, label: "card đồ hoạ AMD", speed: "fast", q: { min: 18, max: 48, start: 32, step: 6 } },
  libsvtav1: { family: "av1", hw: false, label: "CPU (SVT-AV1)", speed: "medium", q: { min: 18, max: 50, start: 32, step: 6 } },
  h264_nvenc: { family: "h264", hw: true, label: "card đồ hoạ NVIDIA", speed: "fast" },
  h264_qsv: { family: "h264", hw: true, label: "Intel Quick Sync", speed: "fast" },
  h264_amf: { family: "h264", hw: true, label: "card đồ hoạ AMD", speed: "fast" },
  libx264: { family: "h264", hw: false, label: "CPU (x264)", speed: "medium" }
};

// ---- Device profiles ------------------------------------------------------------------------------------
// The default is always the smallest file at the chosen quality that this PC can produce in reasonable time:
//   NVENC  "uhq"  (RTX 20 / Turing and newer with a recent driver, found by a test encode): p7 + tune uhq,
//                 10-bit. Measured on a 2.5 h 1080p H.264 web video, RTX 3060, VMAF 95: ~2,280 kbps instead
//                 of ~3,000 kbps with "hq" (-24 %), at ~63 instead of ~157 fps (still 2x faster than playback).
//          "hq"   older cards / drivers: the previous p6 + tune hq settings.
//   SVT-AV1 / x265 by CPU threads ("light" < 12 <= "medium" < 16 <= "strong"). Measured on an i3-10100F
//                 (8 threads, 1080p): SVT-AV1 preset 8 = 47 fps, preset 6 = 19 fps (-20 % size, 2.5x slower).
//   QSV / AMF "default": one setting.
const PROFILE_Q = {
  uhq: {
    hevc_nvenc: { min: 18, max: 42, start: 30, step: 4 },
    av1_nvenc: { min: 18, max: 50, start: 34, step: 6 }
  }
};

function availableThreads() {
  try {
    return typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  } catch {
    return 4;
  }
}

/** CPU strength for the software encoders. */
function cpuTier(threads = availableThreads()) {
  if (threads >= 16) return "strong";
  if (threads >= 12) return "medium";
  return "light";
}

/** Profile of a detected encoder (see "Device profiles"). */
function profileOf(name, entry = {}) {
  if (name === "hevc_nvenc" || name === "av1_nvenc") return entry.uhq ? "uhq" : "hq";
  if (name === "libsvtav1" || name === "libx265") return entry.cpu || cpuTier();
  return "default";
}

/** Quality search range of an encoder in a profile. */
function qRange(encoder, profile) {
  return (PROFILE_Q[profile] && PROFILE_Q[profile][encoder]) || ENCODERS[encoder].q;
}

/** SVT-AV1 preset: lower = smaller file, slower. Above 1080p one step faster (4x the pixels). */
function svtPreset(profile, probe = {}) {
  const base = profile === "strong" ? 6 : profile === "medium" ? 7 : 8;
  const pixels = (Number(probe.width) || 0) * (Number(probe.height) || 0);
  return Math.min(10, base + (pixels > 1920 * 1088 ? 1 : 0));
}

/** VMAF targets: "visual" = no visible difference for normal viewing, "compact" = smaller, rarely noticeable. */
const QUALITY_TARGETS = { visual: 95, compact: 92 };
const MIN_SAMPLE_MARGIN = 4; // the worst sample may sit at most this far below the target
const KEEP_IF_RATIO = 0.9; // re-encoding must save at least 10 % of the video stream, else keep the original
const NEAR_MISS = 2; // best quality tried still this far below the target (heavy grain/noise) -> keep the original
const SAMPLE_SECONDS = 4;
const MAX_EVALUATIONS = 5;
const MAX_STEP = 8; // the search step doubles while results keep pointing the same way, up to this
const KEEP_REASON_NOISE = "Video này nhiều hạt hoặc nhiễu: nén lại sẽ thấy khác bản gốc nên ViSUBLY giữ nguyên bản gốc.";
const KEEP_REASON_SMALL = "Video gốc đã được nén tốt: nén lại không nhỏ hơn đáng kể nên ViSUBLY giữ nguyên bản gốc.";
const COPY_AUDIO = new Set(["aac", "mp3"]); // plays in Chromium and on iPhone; everything else -> AAC
const TEXT_SUBTITLES = new Set(["subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"]);
const MAX_SUBTITLE_TRACKS = 4;
const MAX_SAMPLE_BYTES = 256 * 1024 * 1024;
// VMAF pairs frames by timestamp. The sample comes back through Matroska (1 ms timestamps), so at 30 fps its
// frame 1 sits at 33 ms while the source frame 1 is at 33.33 ms and libvmaf compares it with source frame 0:
// moving video then scores ~75 instead of ~99. Both sides get the same frame-index timeline instead
// (same frames: -ss/-t are identical and the sample encode passes frames through).
const VMAF_ALIGN = "settb=AVTB,setpts=N*40000";

function encoderError(code, message, detail) {
  return Object.assign(new Error(message), { code, detail });
}

/** Runs ffmpeg and collects stdout (optional) + the tail of stderr. idle = "Idle" priority (quality analysis). */
function run(ffmpegPath, args, { input = null, collect = false, timeoutMs = 0, signal = null, maxBytes = MAX_SAMPLE_BYTES, idle = false } = {}) {
  return new Promise((resolve, reject) => {
    const spawned = spawn(ffmpegPath, args, { windowsHide: true, stdio: [input ? "pipe" : "ignore", collect ? "pipe" : "ignore", "pipe"] });
    const child = idle ? idlePriority(spawned) : lowerPriority(spawned);
    const out = [];
    let outBytes = 0;
    let err = "";
    let killed = false;
    const kill = () => {
      killed = true;
      try { child.kill(); } catch {}
    };
    const timer = timeoutMs ? setTimeout(kill, timeoutMs) : null;
    const onAbort = () => kill();
    if (signal) {
      if (signal.aborted) kill();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    if (collect) {
      child.stdout.on("data", (d) => {
        outBytes += d.length;
        if (outBytes > maxBytes) return kill();
        out.push(d);
      });
    }
    child.stderr.on("data", (d) => {
      err += d;
      if (err.length > 16000) err = err.slice(-8000);
    });
    if (input) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (signal && signal.aborted) return reject(encoderError("cancelled", "Đã huỷ."));
      resolve({ code, killed, overflow: outBytes > maxBytes, stdout: collect ? Buffer.concat(out) : null, stderr: err });
    });
  });
}

/**
 * Copies src to out (no re-encode) with cover (a JPEG) as embedded cover art. MP4/M4V/MOV only: the mov muxer
 * writes an attached_pic stream as the 'covr' atom. The cover is mapped first so its disposition index is known;
 * an older cover art stream in src is dropped (0:V = video streams that are not attached pictures).
 */
async function embedCover({ ffmpegPath, src, cover, out, signal = null }) {
  const args = ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-i", cover,
    "-map", "1:v:0", "-map", "0:V", "-map", "0:a?", "-map", "0:s?", "-map_metadata", "0", "-map_chapters", "0",
    "-c", "copy", "-disposition:v:0", "attached_pic", "-movflags", "+faststart", "-f", "mp4", out];
  const r = await run(ffmpegPath, args, { signal, timeoutMs: 30 * 60 * 1000 });
  if (r.code !== 0) throw encoderError("cover-failed", `Không gắn được ảnh bìa: ${(r.stderr || "").trim().split(String.fromCharCode(10)).pop() || r.code}`);
  return true;
}

/**
 * Plan of the hover preview: `count` clips of `seg` seconds spread over the video (skipping the first and last
 * 8 %), or one clip from 10 % in when the video is too short to spread.
 */
function previewPlan(duration, sec) {
  const want = Math.max(5, Math.min(60, Number(sec) || 15));
  const dur = Number(duration) || 0;
  if (!dur) return [{ start: 0, length: want }];
  if (dur < want * 1.5) {
    const start = Math.min(dur * 0.1, 10);
    return [{ start, length: Math.max(1, Math.min(want, dur - start - 0.2)) }];
  }
  const count = Math.max(3, Math.min(10, Math.round(want / 3)));
  const seg = want / count;
  const plan = [];
  for (let k = 0; k < count; k += 1) {
    const center = dur * (0.08 + (0.84 * k) / (count - 1));
    plan.push({ start: Math.max(0, Math.min(dur - seg - 0.2, center - seg / 2)), length: seg });
  }
  return plan;
}

/**
 * The hover preview: clips joined into one silent H.264 MP4 (fragmented, so it can come out of stdout and be
 * encrypted in memory: no plain copy on disk), at most 480 px high. src may be a path or an http:// URL
 * (encrypted items are read through a loopback server with range support). Resolves to the MP4 bytes.
 *
 * mp4: src is MP4 / MOV (the mov demuxer). Then every clip input gets "-use_mfra_for dts": a Kho video encoded by
 * ViSUBLY is fragmented MP4 whose only index is the 'mfra' at its end, and FFmpeg ignores it unless told. Without it
 * each of the clips seeks by walking the fragments from the start through the decrypting server (30 min of video:
 * 3,630 requests and 1.4 GB read instead of 50 requests and 63 MB, measured 14/12), so long videos ran past the time
 * limit. The option is refused by other demuxers ("Option use_mfra_for not found"), hence the flag.
 */
async function makePreview({ ffmpegPath, src, duration, height, sec, mp4 = false, signal = null }) {
  const plan = previewPlan(duration, sec);
  let h = Math.min(480, Number(height) || 480);
  h -= h % 2;
  const args = ["-hide_banner", "-loglevel", "error", "-y"];
  const inputOptions = mp4 ? ["-use_mfra_for", "dts"] : [];
  for (const part of plan) args.push(...inputOptions, "-ss", part.start.toFixed(3), "-t", part.length.toFixed(3), "-i", src);
  const chains = plan.map((_, i) => `[${i}:V:0]scale=-2:${h},fps=30,format=yuv420p,setsar=1,setpts=PTS-STARTPTS[v${i}]`);
  const graph = plan.length > 1 ? `${chains.join(";")};${plan.map((_, i) => `[v${i}]`).join("")}concat=n=${plan.length}:v=1:a=0[out]` : chains[0].replace("[v0]", "[out]");
  args.push("-filter_complex", graph, "-map", "[out]", "-an", "-sn", "-dn", "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
    "-maxrate", "1200k", "-bufsize", "2400k", "-g", "60", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1");
  const r = await run(ffmpegPath, args, { signal, collect: true, maxBytes: PREVIEW_MAX_BYTES, timeoutMs: PREVIEW_TIMEOUT_MS });
  if (r.code !== 0 || r.killed || !r.stdout || r.stdout.length < 1024) {
    const last = (r.stderr || "").trim().split(String.fromCharCode(10)).pop();
    const why = r.killed
      ? (r.overflow ? "video xem trước quá lớn" : `quá ${PREVIEW_TIMEOUT_MS / 60000} phút`)
      : last || (r.code !== 0 ? `FFmpeg dừng với mã ${r.code}` : "không ra hình nào");
    throw encoderError("preview-failed", `Không tạo được video xem trước: ${why}`);
  }
  return r.stdout;
}

const PREVIEW_MAX_BYTES = 24 * 1024 * 1024;
const PREVIEW_TIMEOUT_MS = 5 * 60 * 1000;

// ---- encoder detection ---------------------------------------------------------------------------------

let detectCache = null;

/**
 * { hevc: info|null, av1: info|null, h264: info|null, all: { name: { ok, tenBit } } }
 * info = { name, hw, label, speed, tenBit }. Hardware encoders are tested with a tiny real encode (the
 * driver may be missing even when FFmpeg lists the encoder); software ones only need to be compiled in.
 */
function detectEncoders(ffmpegPath, { force = false } = {}) {
  if (!ffmpegPath) return Promise.resolve({ hevc: null, av1: null, h264: null, all: {} });
  if (detectCache && !force) return detectCache;
  detectCache = (async () => {
    const listed = await run(ffmpegPath, ["-hide_banner", "-encoders"], { collect: true, timeoutMs: 15000 }).catch(() => null);
    const names = new Set();
    for (const line of String((listed && listed.stdout) || "").split(/\r?\n/)) {
      const match = /^\s*V\S*\s+(\S+)/.exec(line);
      if (match) names.add(match[1]);
    }
    const test = async (name, tenBit, extra = []) => {
      const args = ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=gray:s=256x144:r=30", "-frames:v", "5"];
      if (tenBit) args.push("-pix_fmt", "p010le");
      args.push("-c:v", name, ...extra);
      if (tenBit && name.startsWith("hevc")) args.push("-profile:v", "main10");
      args.push("-f", "null", "-");
      const r = await run(ffmpegPath, args, { timeoutMs: 20000 }).catch(() => null);
      return Boolean(r && r.code === 0);
    };
    const all = {};
    await Promise.all(Object.keys(ENCODERS).map(async (name) => {
      if (!names.has(name)) {
        all[name] = { ok: false, tenBit: false };
        return;
      }
      if (!ENCODERS[name].hw) {
        all[name] = { ok: true, tenBit: name !== "libx264", cpu: cpuTier() };
        return;
      }
      if (ENCODERS[name].family === "h264") {
        all[name] = { ok: await test(name, false), tenBit: false };
        return;
      }
      const ten = await test(name, true);
      const ok = ten || (await test(name, false));
      // NVENC "uhq" needs a Turing (RTX 20) or newer card and a recent driver.
      const uhq = ok && name.endsWith("_nvenc") ? await test(name, ten, ["-preset", "p7", "-tune", "uhq"]) : false;
      all[name] = { ok, tenBit: ten, uhq };
    }));
    const pick = (family) => {
      const name = FAMILIES[family].find((n) => all[n] && all[n].ok);
      return name ? infoFor(name, all[name]) : null;
    };
    return { hevc: pick("hevc"), av1: pick("av1"), h264: pick("h264"), all };
  })();
  return detectCache;
}

function publicInfo(name) {
  const e = ENCODERS[name] || {};
  return { hw: Boolean(e.hw), label: e.label || name, speed: e.speed || "medium" };
}

/** { name, hw, label, speed, tenBit, profile } for a detected encoder. */
function infoFor(name, entry = {}) {
  return { name, ...publicInfo(name), tenBit: Boolean(entry.tenBit), profile: profileOf(name, entry) };
}

/** The next encoder of the same family to try when `name` fails at runtime. */
function fallbackEncoder(detected, name) {
  const family = ENCODERS[name] && ENCODERS[name].family;
  if (!family) return null;
  const order = FAMILIES[family];
  for (const candidate of order.slice(order.indexOf(name) + 1)) {
    if (detected.all[candidate] && detected.all[candidate].ok) return infoFor(candidate, detected.all[candidate]);
  }
  return null;
}

// ---- argument building ---------------------------------------------------------------------------------

const HDR_TRANSFERS = new Set(["smpte2084", "arib-std-b67"]);

/** Video encoder arguments for one quality value. probe: extended ffprobe summary (vault-ipc probeMedia). */
function videoArgs(encoder, q, probe = {}, { tenBitOk = true, profile = "" } = {}) {
  if (!ENCODERS[encoder]) throw encoderError("bad-encoder", "Bộ mã hoá không hợp lệ.");
  const fps = probe.fps > 0 && probe.fps < 300 ? probe.fps : 30;
  const gop = String(Math.max(12, Math.round(fps * 2)));
  const sourceTenBit = /10|12/.test(String(probe.pixFmt || "")) || HDR_TRANSFERS.has(probe.colorTransfer);
  const family = ENCODERS[encoder].family;
  const uhq = profile === "uhq" && (encoder === "hevc_nvenc" || encoder === "av1_nvenc");
  // 10-bit also for 8-bit sources where it was measured to pay off (AV1, NVENC uhq): smoother gradients, smaller.
  const tenBit = tenBitOk && (family === "av1" || sourceTenBit || uhq);
  const cpuProfile = profile || cpuTier();
  const args = [];
  switch (encoder) {
    case "hevc_nvenc":
    case "av1_nvenc":
      if (uhq) {
        args.push("-c:v", encoder, "-preset", "p7", "-tune", "uhq", "-rc", "vbr", "-cq", String(q), "-b:v", "0",
          "-spatial-aq", "1", "-temporal-aq", "1", "-rc-lookahead", "32");
      } else {
        args.push("-c:v", encoder, "-preset", "p6", "-tune", "hq", "-rc", "vbr", "-cq", String(q), "-b:v", "0",
          "-spatial-aq", "1", "-temporal-aq", "1", "-rc-lookahead", "32", "-bf", "3");
      }
      if (tenBit) args.push("-pix_fmt", "p010le", ...(encoder === "hevc_nvenc" ? ["-profile:v", "main10"] : []));
      break;
    case "hevc_qsv":
    case "av1_qsv":
      args.push("-c:v", encoder, "-preset", "slower", "-global_quality", String(q));
      if (tenBit) args.push("-pix_fmt", "p010le", ...(encoder === "hevc_qsv" ? ["-profile:v", "main10"] : []));
      break;
    case "hevc_amf":
    case "av1_amf":
      args.push("-c:v", encoder, "-quality", "quality", "-rc", "cqp", "-qp_i", String(q), "-qp_p", String(q));
      if (tenBit) args.push("-pix_fmt", "p010le", ...(encoder === "hevc_amf" ? ["-profile:v", "main10"] : []));
      break;
    case "libx265":
      args.push("-c:v", "libx265", "-preset", cpuProfile === "strong" ? "medium" : "fast", "-crf", String(q), "-x265-params", `log-level=error:keyint=${gop}:min-keyint=${gop}`);
      args.push("-pix_fmt", tenBit ? "yuv420p10le" : "yuv420p");
      if (tenBit) args.push("-profile:v", "main10");
      break;
    case "libsvtav1":
      args.push("-c:v", "libsvtav1", "-preset", String(svtPreset(cpuProfile, probe)), "-crf", String(q), "-svtav1-params", "scd=1");
      args.push("-pix_fmt", tenBit ? "yuv420p10le" : "yuv420p");
      break;
    default:
      throw encoderError("bad-encoder", "Bộ mã hoá không hợp lệ.");
  }
  args.push("-g", gop);
  if (family === "hevc") args.push("-tag:v", "hvc1");
  if (HDR_TRANSFERS.has(probe.colorTransfer)) {
    args.push("-color_primaries", probe.colorPrimaries || "bt2020", "-color_trc", probe.colorTransfer, "-colorspace", probe.colorSpace || "bt2020nc");
  }
  return { args, tenBit };
}

/**
 * Audio: keep AAC / MP3 as they are, re-encode the rest to AAC (Chromium and iPhone both play it). reencode: every
 * track to AAC (a filter runs on the sound: holes put back, media-gaps.js).
 */
function audioArgs(probe = {}, { reencode = false } = {}) {
  const tracks = Array.isArray(probe.audio) ? probe.audio : [];
  const args = [];
  tracks.forEach((track, index) => {
    if (COPY_AUDIO.has(track.codec) && !reencode) {
      args.push(`-c:a:${index}`, "copy");
    } else {
      const channels = Math.max(1, Math.min(8, Number(track.channels) || 2));
      args.push(`-c:a:${index}`, "aac", `-b:a:${index}`, `${Math.min(512, 96 * channels)}k`);
      if (channels > 6) args.push(`-ac:a:${index}`, "6");
    }
  });
  return args;
}

const FRAG_MP4 = ["-movflags", "+frag_keyframe+empty_moov+default_base_moof", "-f", "mp4"];

// ---- quality analysis ----------------------------------------------------------------------------------

/** Where the samples come from: spread over the video, skipping the first/last 5 % (titles, credits). */
function samplePoints(duration) {
  if (!(duration > 0)) return [0];
  if (duration <= SAMPLE_SECONDS * 2) return [0];
  const count = duration <= 120 ? 2 : duration <= 1200 ? 3 : 4;
  const start = duration * 0.05;
  const span = Math.max(0, duration * 0.9 - SAMPLE_SECONDS);
  if (count === 1) return [start];
  return Array.from({ length: count }, (_, i) => Math.max(0, start + (span * i) / (count - 1)));
}

/** Search the quality value: the highest q whose mean VMAF >= target and worst sample >= target - margin. */
function nextQuality(range, evaluations, target) {
  const good = evaluations.filter((e) => passes(e, target)).map((e) => e.q);
  const bad = evaluations.filter((e) => !passes(e, target)).map((e) => e.q);
  const bestGood = good.length ? Math.max(...good) : null;
  const worstBad = bad.length ? Math.min(...bad) : null;
  if (bestGood === null && worstBad === null) return range.start;
  if (bestGood !== null && worstBad !== null) {
    if (worstBad - bestGood <= 1) return null; // converged
    // Where the mean (and the worst sample) would cross the target, from the two closest results; rounded down
    // to stay on the safe side. Converges in 1-2 steps where plain bisection needed 2-3.
    const g = evaluations.find((e) => e.q === bestGood && passes(e, target));
    const b = evaluations.find((e) => e.q === worstBad && !passes(e, target));
    const cross = (from, to, goal) => (from > to ? bestGood + ((from - goal) / (from - to)) * (worstBad - bestGood) : worstBad);
    const estimate = Math.min(cross(g.score, b.score, target), cross(g.min, b.min, target - MIN_SAMPLE_MARGIN));
    return Math.min(worstBad - 1, Math.max(bestGood + 1, Math.floor(estimate)));
  }
  // Same direction again (only passes, or only fails): the step doubles each time, so a hint that was off by a lot
  // still brackets the answer in a few tries.
  if (bestGood !== null) {
    if (bestGood >= range.max) return null;
    return Math.min(range.max, bestGood + grownStep(range.step, good.length));
  }
  if (worstBad <= range.min) return null;
  return Math.max(range.min, worstBad - grownStep(range.step, bad.length));
}

function grownStep(step, tries) {
  return Math.min(MAX_STEP, step * 2 ** Math.max(0, tries - 1));
}

function passes(evaluation, target) {
  return evaluation.score >= target && evaluation.min >= target - MIN_SAMPLE_MARGIN;
}

/**
 * Keeping the original is already certain when a q fails the target although its video needs at least
 * KEEP_IF_RATIO of the source's bitrate: every q that passes is lower (better quality = more bits), so it cannot
 * save 10 % either and the full search would end in the same verdict. Returns that evaluation (the best-quality one)
 * or null. Never when a passing q is already small enough (a noisy measurement must not throw a good result away).
 */
function certainKeep(evaluations, target, sourceKbps) {
  if (!(sourceKbps > 0)) return null;
  const limit = sourceKbps * KEEP_IF_RATIO;
  if (evaluations.some((e) => passes(e, target) && e.kbps < limit)) return null;
  const heavy = evaluations.filter((e) => !passes(e, target) && e.kbps >= limit).sort((a, b) => a.q - b.q);
  return heavy[0] || null;
}

/** The range started from this PC's learned result { q, step } (median and spread of the last encodes). */
function hintedRange(range, hint) {
  const q = Math.round(Number(hint && hint.q));
  if (!Number.isFinite(q) || q < range.min || q > range.max) return range;
  const step = Math.max(1, Math.min(range.step, Math.round(Number(hint.step) || 1)));
  return { ...range, start: q, step };
}

/**
 * The quality search. evaluate(q) resolves { q, score, min, kbps }. Stops when converged (neighbouring pass/fail),
 * after maxEvaluations, or as soon as keeping the original is certain. Returns { chosen, evaluations, keep }.
 */
async function searchQuality({ range, target, evaluate, sourceKbps = 0, maxEvaluations = MAX_EVALUATIONS }) {
  const evaluations = [];
  let keep = null;
  let q = range.start;
  while (q !== null && evaluations.length < maxEvaluations) {
    if (evaluations.some((e) => e.q === q)) break; // never measure the same q twice
    evaluations.push(await evaluate(q));
    keep = certainKeep(evaluations, target, sourceKbps);
    if (keep) break;
    q = nextQuality(range, evaluations, target);
  }
  return { chosen: keep || chooseQuality(range, evaluations, target), evaluations, keep };
}

function chooseQuality(range, evaluations, target) {
  const good = evaluations.filter((e) => passes(e, target)).sort((a, b) => b.q - a.q);
  if (good.length) return good[0];
  // Nothing reached the target: use the best quality we tried (never go below range.min).
  return evaluations.slice().sort((a, b) => a.q - b.q)[0] || null;
}

/** Keep the original when re-encoding cannot hold the quality (even at the best q tried) or saves too little. */
function keepVerdict(chosen, target, predictedVideoBytes, sourceVideoBytes) {
  const closeEnough = chosen.score >= target - NEAR_MISS && chosen.min >= target - MIN_SAMPLE_MARGIN - NEAR_MISS;
  if (!closeEnough) return { keepOriginal: true, reason: KEEP_REASON_NOISE };
  if (sourceVideoBytes && predictedVideoBytes > sourceVideoBytes * KEEP_IF_RATIO) {
    return { keepOriginal: true, reason: KEEP_REASON_SMALL };
  }
  return { keepOriginal: false, reason: "" };
}

function parseVmaf(stderr) {
  const match = /VMAF score:\s*([\d.]+)/i.exec(stderr || "");
  return match ? Number(match[1]) : null;
}

/**
 * Picks the quality value for `encoderName` on `src`.
 * Returns { encoder, q, score, minScore, targetVmaf, evaluations, videoKbps, predictedVideoBytes,
 *           sourceVideoBytes, fps, keepOriginal, reason }.
 */
async function analyze({ ffmpegPath, src, probe, encoder, tenBitOk = true, profile = "", quality = "visual", hint = null, signal = null, onProgress = () => {}, beforeStep = async () => {} }) {
  const target = QUALITY_TARGETS[quality] || QUALITY_TARGETS.visual;
  const baseRange = qRange(encoder, profile);
  const range = hintedRange(baseRange, hint);
  const duration = Number(probe && probe.duration) || 0;
  const points = samplePoints(duration);
  const sampleLen = duration > 0 ? Math.min(SAMPLE_SECONDS, duration) : SAMPLE_SECONDS;
  const height = Number(probe && probe.height) || 0;
  // VMAF's default model assumes 1080p viewing: compare 4K at 1080p.
  const vmafScale = height > 1080 ? ",scale=-2:1080:flags=bicubic" : "";
  const sourceVideoBytes = estimateSourceVideoBytes(probe);
  const sourceKbps = duration > 0 && sourceVideoBytes > 0 ? (sourceVideoBytes * 8) / 1000 / duration : 0;
  let encodedFrames = 0;
  let encodeMs = 0;
  const totalSteps = MAX_EVALUATIONS * points.length;
  let step = 0;

  const evaluate = async (q) => {
    const { args: vArgs } = videoArgs(encoder, q, probe, { tenBitOk, profile });
    const scores = [];
    let bytes = 0;
    for (const at of points) {
      await beforeStep();
      if (signal && signal.aborted) throw encoderError("cancelled", "Đã huỷ.");
      const t0 = Date.now();
      const enc = await run(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-ss", at.toFixed(3), "-t", sampleLen.toFixed(3), "-i", src,
        "-map", "0:V:0", "-an", "-sn", "-dn", ...vArgs, "-fps_mode", "passthrough", "-f", "matroska", "pipe:1"], { collect: true, signal, timeoutMs: 10 * 60000, idle: true });
      if (enc.code !== 0 || !enc.stdout || !enc.stdout.length) {
        throw encoderError("encoder-failed", "Bộ mã hoá không chạy được.", enc.stderr.slice(-1500));
      }
      encodeMs += Date.now() - t0;
      encodedFrames += Math.round(sampleLen * ((probe && probe.fps) || 30));
      bytes += enc.stdout.length;
      const vmaf = await run(ffmpegPath, ["-hide_banner", "-nostats", "-i", "pipe:0", "-ss", at.toFixed(3), "-t", sampleLen.toFixed(3), "-i", src,
        "-lavfi", `[0:v]${VMAF_ALIGN},format=yuv420p${vmafScale}[d];[1:v]${VMAF_ALIGN},format=yuv420p${vmafScale}[r];[d][r]libvmaf=n_threads=4:n_subsample=2`,
        "-f", "null", "-"], { input: enc.stdout, signal, timeoutMs: 10 * 60000, idle: true });
      const score = parseVmaf(vmaf.stderr);
      if (score === null) throw encoderError("vmaf-failed", "Không đo được chất lượng.", vmaf.stderr.slice(-1500));
      scores.push(score);
      step += 1;
      onProgress({ step, totalSteps, q, at });
    }
    return {
      q,
      score: scores.reduce((a, b) => a + b, 0) / scores.length,
      min: Math.min(...scores),
      kbps: (bytes * 8) / 1000 / (sampleLen * points.length)
    };
  };

  const search = await searchQuality({ range, target, evaluate, sourceKbps });
  const { chosen, evaluations } = search;
  const predictedVideoBytes = duration > 0 ? Math.round((chosen.kbps * 1000 * duration) / 8) : 0;
  const verdict = keepVerdict(chosen, target, predictedVideoBytes, sourceVideoBytes);
  // Stopped early: the full search would have kept the original too (certainKeep), whatever the rounding.
  const { keepOriginal, reason } = search.keep && !verdict.keepOriginal ? { keepOriginal: true, reason: KEEP_REASON_SMALL } : verdict;
  return {
    encoder,
    profile,
    q: chosen.q,
    score: Math.round(chosen.score * 10) / 10,
    minScore: Math.round(chosen.min * 10) / 10,
    targetVmaf: target,
    reachedTarget: passes(chosen, target),
    evaluations,
    videoKbps: Math.round(chosen.kbps),
    predictedVideoBytes,
    sourceVideoBytes,
    fps: encodeMs > 0 ? Math.round((encodedFrames / encodeMs) * 1000) : 0,
    keepOriginal,
    reason,
    stoppedEarly: Boolean(search.keep),
    hinted: range !== baseRange
  };
}

function estimateSourceVideoBytes(probe = {}) {
  const duration = Number(probe.duration) || 0;
  if (!duration) return 0;
  if (probe.videoBitrate > 0) return Math.round((probe.videoBitrate * duration) / 8);
  const audioBits = (probe.audio || []).reduce((sum, track) => sum + (Number(track.bitrate) || 160000), 0);
  const total = Number(probe.size) || 0;
  return Math.max(0, Math.round(total - (audioBits * duration) / 8));
}

// ---- full encode ---------------------------------------------------------------------------------------

/**
 * Starts the full encode. Returns { stream, wait, kill }:
 *   stream  Readable of fragmented-MP4 bytes (back-pressure pauses FFmpeg: that is how "Tạm dừng" works)
 *   wait()  resolves { outTimeSec } when FFmpeg exits successfully, rejects with { code, detail } otherwise
 * onProgress({ outTimeSec, fps, speed }) roughly twice a second.
 * copyVideo: the picture is copied as it is (keep format, only the sound is fixed); encoder / q are not used then.
 * audioFilter / videoFilter: put the holes of a download back (media-gaps.js); the sound is then re-encoded.
 */
function encode({ ffmpegPath, src, probe, encoder, q, tenBitOk = true, profile = "", copyVideo = false, audioFilter = "", videoFilter = "", onProgress = () => {} }) {
  let vArgs;
  let tenBit;
  if (copyVideo) {
    const tag = { h264: "avc1", hevc: "hvc1", av1: "av01" }[probe.videoCodec];
    vArgs = ["-c:v", "copy", ...(tag ? ["-tag:v", tag] : [])];
    tenBit = /10|12/.test(String(probe.pixFmt || ""));
  } else {
    ({ args: vArgs, tenBit } = videoArgs(encoder, q, probe, { tenBitOk, profile }));
    if (videoFilter) vArgs = ["-vf", videoFilter, ...vArgs];
  }
  const aArgs = [...(audioFilter ? ["-af", audioFilter] : []), ...audioArgs(probe, { reencode: Boolean(audioFilter) })];
  const args = ["-hide_banner", "-nostdin", "-loglevel", "error", "-progress", "pipe:2", "-stats_period", "0.5", "-i", src,
    "-map", "0:V:0", "-map", "0:a?", "-map_chapters", "-1", "-map_metadata", "-1", "-sn", "-dn",
    ...vArgs, ...aArgs, "-fps_mode", "passthrough", "-max_muxing_queue_size", "4096", ...FRAG_MP4, "pipe:1"];
  const child = lowerPriority(spawn(ffmpegPath, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }));
  let errTail = "";
  let current = {};
  let outTimeSec = 0;
  let buffer = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (text) => {
    buffer += text;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) {
      const match = /^(\w+)=(.*)$/.exec(line.trim());
      if (match && ["out_time_us", "out_time_ms", "out_time", "fps", "speed", "progress", "frame", "bitrate", "total_size", "dup_frames", "drop_frames", "stream_0_0_q"].includes(match[1])) {
        current[match[1]] = match[2];
        if (match[1] === "progress") {
          const us = Number(current.out_time_us || current.out_time_ms);
          if (Number.isFinite(us) && us > 0) outTimeSec = us / 1e6;
          onProgress({ outTimeSec, fps: Number(current.fps) || 0, speed: parseFloat(current.speed) || 0 });
          current = {};
        }
      } else if (line.trim()) {
        errTail = `${errTail}${line}\n`.slice(-3000);
      }
    }
  });
  const exited = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code));
  });
  return {
    stream: child.stdout,
    tenBit,
    args,
    async wait() {
      const code = await exited;
      if (code !== 0) throw encoderError("encoder-failed", "Bộ mã hoá dừng giữa chừng.", errTail.trim());
      return { outTimeSec };
    },
    kill() {
      try { child.kill(); } catch {}
    }
  };
}

/**
 * Encoders whose every key frame starts a closed GOP, checked frame by frame against an encode that never stopped:
 * a half-written output can be continued at a key frame. (av1_nvenc likely too, but no card here to check it on.)
 */
function canResume(encoder) {
  return encoder === "hevc_nvenc";
}

/**
 * "Nén tiếp" (vault-resume.js): the same output as encode(), from a half-written one. One FFmpeg reads a concat
 * list over a one-time 127.0.0.1 server: a.mp4 = the picture of the old output before key frame cut.k (copied:
 * partial.chunks feeds bytes [0, cut.byte), whole fragments), b.mp4 = the source encoded from there with the same
 * settings; the sound comes from the source again, as in encode(). Nothing decrypted is written to the disk.
 *   partial    { chunks(start, end) } of the old output (decrypting)
 *   cut        { byte, k, firstPts, secondPts, soundTimes } from vault-resume.fmp4Cut
 *   source     { t1 } from vault-resume.sourceFirstFrames: the source's second picture (from its start). The output's
 *              second picture minus it = how far the output's clock runs ahead of the source's (the muxer's shift
 *              plus the encoder's rounding to its frame clock; the first picture is not used: the muxer may stretch
 *              it back to 0). Finds the key frame in the source.
 * The muxer's own shift (it moves every stream so the first packet starts at 0) is measured on the sound: the old
 * output's first sound packets against the same sound made again from the source (muxShift). With it the join's
 * muxer gets the packets of the first run and makes the same file.
 * Returns what encode() returns; onProgress counts from the start of the video (the copied part goes fast).
 */
/**
 * How far encode()'s muxer moved every stream: the old output's sound packets (seconds, outTimes) minus the same
 * sound packets FFmpeg makes from the source with the same settings (a 1 s run into framecrc, which moves nothing).
 * null without sound or when they do not agree.
 */
function muxShift(ffmpegPath, src, aArgs, outTimes) {
  return new Promise((resolve) => {
    if (!Array.isArray(outTimes) || outTimes.length < 3) return resolve(null);
    let out = "";
    const child = spawn(ffmpegPath, ["-hide_banner", "-nostdin", "-loglevel", "error", "-i", src, "-map", "0:a?", "-vn", "-sn", "-dn", ...aArgs, "-t", "1", "-f", "framecrc", "pipe:1"],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 30000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (t) => { out += t; });
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("close", () => {
      clearTimeout(timer);
      const tb = /^#tb 0: (\d+)\/(\d+)/m.exec(out);
      if (!tb) return resolve(null);
      const unit = Number(tb[1]) / Number(tb[2]);
      const made = out.split(/\r?\n/).filter((l) => /^0,/.test(l)).map((l) => Number(l.split(",")[1]) * unit);
      // Skip the first packet (the muxer may move it to 0); the rest must agree to within a sample.
      const diffs = [];
      for (let i = 1; i < Math.min(made.length, outTimes.length); i += 1) diffs.push(outTimes[i] - made[i]);
      if (diffs.length < 2 || Math.max(...diffs) - Math.min(...diffs) > 0.001) return resolve(null);
      diffs.sort((a, b) => a - b);
      resolve(diffs[Math.floor(diffs.length / 2)]);
    });
  });
}

function encodeResume({ ffmpegPath, src, probe, encoder, q, tenBitOk = true, profile = "", audioFilter = "", partial, cut, source, onProgress = () => {} }) {
  const http = require("node:http");
  const crypto = require("node:crypto");
  const { PassThrough } = require("node:stream");
  const { args: vArgs, tenBit } = videoArgs(encoder, q, probe, { tenBitOk, profile });
  const fps = probe.fps > 0 && probe.fps < 300 ? probe.fps : 30;
  const span = Math.max(0, cut.k - cut.firstPts); // the old picture's length in the output's timeline
  const shift = cut.secondPts - source.t1;
  // A quarter frame early: the key frame's own picture is the first one encoded whatever the rounding.
  const seekTo = Math.max(0, cut.k - shift - 0.25 / fps);
  const token = crypto.randomBytes(16).toString("hex");
  const children = new Set();
  const pieceErrors = [];
  let errTail = "";
  let killed = false;
  let outTimeSec = 0;
  const stream = new PassThrough({ highWaterMark: 4 * 1024 * 1024 });
  let joinChild = null;
  let rejectPiece = null;
  const pieceFailed = new Promise((_, reject) => { rejectPiece = reject; });
  pieceFailed.catch(() => {});

  const killAll = () => {
    for (const c of children) {
      try { c.kill(); } catch {}
    }
  };
  const fail = (what, detail) => {
    if (killed) return;
    pieceErrors.push(`${what}: ${String(detail || "").trim().slice(-1500)}`);
    killAll(); // the join must not go on with a hole in the picture
    rejectPiece(encoderError("encoder-failed", "Bộ mã hoá dừng giữa chừng.", pieceErrors.join("\n")));
  };
  const piece = (what, args, res, feed) => {
    const child = lowerPriority(spawn(ffmpegPath, args, { windowsHide: true, stdio: [feed ? "pipe" : "ignore", "pipe", "pipe"] }));
    children.add(child);
    let tail = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (t) => { tail = `${tail}${t}`.slice(-3000); });
    child.on("error", (e) => fail(what, e.message));
    child.on("close", (code) => {
      children.delete(child);
      if (code !== 0 && !killed) fail(what, tail || `exit ${code}`);
    });
    res.writeHead(200, { "Content-Type": "video/mp4" });
    child.stdout.pipe(res);
    res.on("close", () => { try { child.stdout.unpipe(res); } catch {} });
    if (feed) {
      child.stdin.on("error", () => {});
      (async () => {
        for await (const buf of feed) {
          if (killed) return;
          if (!child.stdin.write(buf)) await new Promise((r) => child.stdin.once("drain", r));
        }
        child.stdin.end();
      })().catch((e) => {
        try { child.stdin.destroy(); } catch {}
        fail(what, `could not read the old part: ${e.message}`);
      });
    }
  };

  const server = http.createServer((req, res) => {
    const name = String(req.url || "").startsWith(`/${token}/`) ? req.url.slice(token.length + 2) : "";
    if (name === "list.ffconcat") {
      const base = `http://127.0.0.1:${server.address().port}/${token}`;
      res.writeHead(200, { "Content-Type": "text/plain" });
      return res.end(`ffconcat version 1.0\nfile '${base}/a.mp4'\nduration ${span.toFixed(6)}\nfile '${base}/b.mp4'\n`);
    }
    if (name === "a.mp4") {
      return piece("old part", ["-hide_banner", "-loglevel", "error", "-f", "mp4", "-i", "pipe:0", "-map", "0:v:0", "-c", "copy", ...FRAG_MP4, "pipe:1"],
        res, partial.chunks(0, cut.byte - 1));
    }
    if (name === "b.mp4") {
      return piece("rest", ["-hide_banner", "-nostdin", "-loglevel", "error", "-ss", seekTo.toFixed(6), "-i", src, "-map", "0:V:0", "-an", "-sn", "-dn",
        ...vArgs, "-fps_mode", "passthrough", "-max_muxing_queue_size", "4096", ...FRAG_MP4, "pipe:1"], res, null);
    }
    res.writeHead(404);
    return res.end();
  });

  const tag = { hevc: "hvc1", av1: "av01" }[(ENCODERS[encoder] || {}).family];
  const aArgs = [...(audioFilter ? ["-af", audioFilter] : []), ...audioArgs(probe, { reencode: Boolean(audioFilter) })];
  let args = [];
  const exited = new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", async () => {
      const measured = await muxShift(ffmpegPath, src, aArgs, cut.soundTimes);
      if (killed) return resolve(-1);
      const moved = measured === null ? shift : measured;
      const list = `http://127.0.0.1:${server.address().port}/${token}/list.ffconcat`;
      args = ["-hide_banner", "-nostdin", "-loglevel", "error", "-progress", "pipe:2", "-stats_period", "0.5",
        // The concat list starts the old part at 0 (it takes off the part's first time, cut.firstPts): this gives the
        // pictures the times the encoder gave them in the first run (source time), before the muxer's own shift.
        "-itsoffset", (cut.firstPts - moved).toFixed(6), "-f", "concat", "-safe", "0", "-i", list, "-i", src,
        "-map", "0:v:0", "-map", "1:a?", "-map_chapters", "-1", "-map_metadata", "-1", "-sn", "-dn",
        "-c:v", "copy", ...(tag ? ["-tag:v", tag] : []), ...aArgs, "-fps_mode", "passthrough", "-max_muxing_queue_size", "4096", ...FRAG_MP4, "pipe:1"];
      joinChild = lowerPriority(spawn(ffmpegPath, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }));
      children.add(joinChild);
      joinChild.stdout.pipe(stream);
      let buffer = "";
      let current = {};
      joinChild.stderr.setEncoding("utf8");
      joinChild.stderr.on("data", (text) => {
        buffer += text;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop();
        for (const line of lines) {
          const match = /^(\w+)=(.*)$/.exec(line.trim());
          if (match && ["out_time_us", "out_time_ms", "out_time", "fps", "speed", "progress", "frame", "bitrate", "total_size", "dup_frames", "drop_frames", "stream_0_0_q"].includes(match[1])) {
            current[match[1]] = match[2];
            if (match[1] === "progress") {
              const us = Number(current.out_time_us || current.out_time_ms);
              if (Number.isFinite(us) && us > 0) outTimeSec = us / 1e6;
              onProgress({ outTimeSec, fps: Number(current.fps) || 0, speed: parseFloat(current.speed) || 0 });
              current = {};
            }
          } else if (line.trim()) {
            errTail = `${errTail}${line}\n`.slice(-3000);
          }
        }
      });
      joinChild.on("error", reject);
      joinChild.on("close", (code) => {
        children.delete(joinChild);
        resolve(code);
      });
    });
    server.on("error", reject);
  });

  return {
    stream,
    tenBit,
    get args() { return args; },
    resumedAt: span,
    async wait() {
      try {
        const code = await Promise.race([exited, pieceFailed]);
        if (pieceErrors.length) throw encoderError("encoder-failed", "Bộ mã hoá dừng giữa chừng.", pieceErrors.join("\n"));
        if (code !== 0) throw encoderError("encoder-failed", "Bộ mã hoá dừng giữa chừng.", errTail.trim());
        return { outTimeSec };
      } finally {
        killAll();
        server.close();
      }
    },
    kill() {
      killed = true;
      killAll();
      try { server.close(); } catch {}
      stream.end();
    }
  };
}

// ---- subtitles -----------------------------------------------------------------------------------------

/** Embedded text subtitle tracks -> [{ buffer, name, language }] as SRT (bitmap subtitles are skipped). */
async function extractTextSubtitles({ ffmpegPath, src, probe, baseName, signal = null }) {
  const tracks = (Array.isArray(probe && probe.subtitles) ? probe.subtitles : []).filter((s) => TEXT_SUBTITLES.has(s.codec)).slice(0, MAX_SUBTITLE_TRACKS);
  const out = [];
  if (!tracks.length) return out;
  const limits = { collect: true, signal, timeoutMs: 10 * 60000, maxBytes: 64 * 1024 * 1024 };
  // Reading a big file is the slow part, so read it once: all text tracks -> one small MKV in memory,
  // then split that per track.
  let bundle = null;
  if (tracks.length > 1) {
    const maps = tracks.flatMap((t) => ["-map", `0:s:${t.index}`]);
    const r = await run(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-i", src, ...maps, "-c:s", "srt", "-f", "matroska", "pipe:1"], limits).catch(() => null);
    if (r && r.code === 0 && r.stdout && r.stdout.length) bundle = r.stdout;
  }
  for (const [n, track] of tracks.entries()) {
    const r = bundle
      ? await run(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-map", `0:s:${n}`, "-c:s", "srt", "-f", "srt", "pipe:1"], { ...limits, input: bundle }).catch(() => null)
      : await run(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-i", src, "-map", `0:s:${track.index}`, "-c:s", "srt", "-f", "srt", "pipe:1"], limits).catch(() => null);
    if (!r || r.code !== 0 || !r.stdout || r.stdout.length < 10 || r.stdout.length > 20 * 1024 * 1024) continue;
    const label = [track.language, track.title].filter(Boolean).join(" ").replace(/[^\p{L}\p{N} _-]/gu, "").trim() || String(n + 1);
    out.push({ buffer: r.stdout, name: `${baseName}.${label}.srt`, language: track.language || "" });
  }
  return out;
}

/**
 * An ASS / SSA subtitle file (its text already decoded, so any legacy code page is fixed) -> SRT bytes, or null.
 * The vault player and the iPhone only read SRT / WebVTT; styles and positions are dropped, the words stay.
 */
async function convertTextSubtitle({ ffmpegPath, text, format = "ass", signal = null }) {
  const input = Buffer.from(String(text || ""), "utf8");
  if (!input.length) return null;
  const r = await run(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-f", format === "ssa" ? "ass" : format, "-i", "pipe:0", "-c:s", "srt", "-f", "srt", "pipe:1"], {
    input, collect: true, signal, timeoutMs: 60000, maxBytes: 20 * 1024 * 1024
  }).catch(() => null);
  return r && r.code === 0 && r.stdout && r.stdout.length >= 10 ? r.stdout : null;
}

// ---- codec strings (Safari / MSE) ------------------------------------------------------------------------

/** RFC 6381 codec string for canPlayType(); levels are approximated from the resolution. */
function codecString({ videoCodec, width = 0, height = 0, tenBit = false } = {}) {
  const pixels = width * height;
  if (videoCodec === "hevc") {
    const level = pixels > 2228224 ? 150 : pixels > 983040 ? 120 : 93;
    return tenBit ? `hvc1.2.4.L${level}.B0` : `hvc1.1.6.L${level}.B0`;
  }
  if (videoCodec === "av1") {
    const level = pixels > 2228224 ? "12" : pixels > 983040 ? "08" : "05";
    return `av01.0.${level}M.${tenBit ? "10" : "08"}`;
  }
  if (videoCodec === "h264") return pixels > 2228224 ? "avc1.640033" : "avc1.640028";
  return "";
}

module.exports = {
  ENCODERS,
  embedCover,
  makePreview,
  previewPlan,
  FAMILIES,
  QUALITY_TARGETS,
  KEEP_IF_RATIO,
  NEAR_MISS,
  keepVerdict,
  detectEncoders,
  fallbackEncoder,
  cpuTier,
  profileOf,
  qRange,
  svtPreset,
  videoArgs,
  audioArgs,
  samplePoints,
  nextQuality,
  chooseQuality,
  certainKeep,
  hintedRange,
  searchQuality,
  parseVmaf,
  analyze,
  encode,
  encodeResume,
  canResume,
  extractTextSubtitles,
  convertTextSubtitle,
  estimateSourceVideoBytes,
  codecString,
  run,
  _resetDetectCache: () => { detectCache = null; }
};
