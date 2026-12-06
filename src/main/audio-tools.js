"use strict";
// Âm thanh (approved design page "8 · Âm thanh", 2026-12-06): settings of the in-app audio chain, reading what
// kind of sound a file has (ffprobe), measuring how loud it is once (ffmpeg ebur128) and adding an AAC 5.1 track to
// files whose sound the built-in player cannot decode (Dolby Digital / Plus, DTS, TrueHD...), keeping the picture
// and the original tracks untouched.
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Codecs Chromium (Electron 31) cannot decode: the picture plays without sound.
const UNPLAYABLE = new Set(["ac3", "eac3", "dts", "truehd", "mlp", "alac", "mp2", "wmav1", "wmav2", "wmapro", "wmalossless", "amr_nb", "amr_wb", "pcm_bluray", "pcm_dvd", "cook", "ra_144", "ra_288"]);

function codecLabel(codec, profile) {
  const p = String(profile || "");
  switch (codec) {
    case "ac3": return "Dolby Digital (AC-3)";
    case "eac3": return /atmos/i.test(p) ? "Dolby Digital Plus Atmos (E-AC-3)" : "Dolby Digital Plus (E-AC-3)";
    case "truehd": return "Dolby TrueHD";
    case "mlp": return "Dolby MLP";
    case "dts": return /MA/.test(p) ? "DTS-HD Master Audio" : /HRA|HR/.test(p) ? "DTS-HD High Resolution" : /X/.test(p) ? "DTS:X" : "DTS";
    case "alac": return "Apple Lossless (ALAC)";
    case "mp2": return "MPEG Audio Layer II";
    case "aac": return "AAC";
    case "opus": return "Opus";
    case "mp3": return "MP3";
    case "flac": return "FLAC";
    case "vorbis": return "Vorbis";
    default: return String(codec || "").toUpperCase();
  }
}

/** Short family name for messages: "Dolby Digital", "DTS". */
function codecFamily(codec) {
  if (codec === "ac3") return "Dolby Digital";
  if (codec === "eac3") return "Dolby Digital Plus";
  if (codec === "truehd" || codec === "mlp") return "Dolby TrueHD";
  if (codec === "dts") return "DTS";
  return codecLabel(codec);
}

function channelText(ch) {
  const n = Number(ch) || 0;
  if (n >= 8) return "7.1";
  if (n === 6) return "5.1";
  if (n === 2) return "2.0";
  if (n === 1) return "mono";
  return n ? `${n} kênh` : "";
}

// HLS master playlists list codecs as RFC 6381 strings: "ac-3", "ec-3", "dtsc"...
function hlsUnplayableAudio(codecs) {
  const list = String(codecs || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  for (const c of list) {
    if (c === "ac-3") return { codec: "ac3", label: "Dolby Digital (AC-3)" };
    if (c === "ec-3" || c === "ec+3") return { codec: "eac3", label: "Dolby Digital Plus (E-AC-3)" };
    if (c === "ac-4") return { codec: "ac4", label: "Dolby AC-4" };
    if (/^dts[cehlx]$/.test(c) || c === "dtsx") return { codec: "dts", label: "DTS" };
    if (c === "mlpa") return { codec: "truehd", label: "Dolby TrueHD" };
  }
  return null;
}

// ---------- settings (settings.json -> audio) ----------
const PROFILE_IDS = new Set(["flat", "sony", "phones", "onyx", "jbl", "desk", "screen", "amp"]);
const MODE_IDS = new Set(["flat", "movie", "voice", "night", "music"]);
const KIND_IDS = new Set(["phones", "spk", "tv", "amp"]);
const LOW_CUTS = new Set([0, 50, 80, 150]);
const AUDIO_DEFAULTS = Object.freeze({
  device: "", // chosen output, by its label ("" = the Windows default)
  profiles: {}, // label -> profile id chosen by hand (absent = the suggestion)
  kinds: {}, // label -> kind picked for a device the app could not recognise
  modes: {}, // label -> listening mode
  defaultMode: "movie",
  edits: {}, // profile id -> { eq, lowCut, voice, surround, comp } changed in Cài đặt
  custom: [], // [{ id, name, eq, lowCut, voice, surround, comp }] "Lưu thành hồ sơ mới…"
  known: [], // labels seen before (a device not in here is "Thiết bị mới")
  follow: true, // switch to a device that just connected
  fallback: true, // device gone -> Windows default, back again when it returns
  pause: true, // headphones gone -> pause
  virtual: false, // list virtual devices and Hands-Free endpoints
  autoSuggest: false, // new device: use the suggested profile without asking
  boost: false, // volume up to 200 %
  surround: true, // virtual surround for headphones
  level: true, // same loudness from video to video
  autoAdd: true, // download dialog: "Thêm bản tiếng" on by default when a video needs it
  checkOpen: true, // check the sound of local files when they open
  skipCheck: [] // files whose "Không hỏi lại với video này" was chosen
});

const str = (v, max = 300) => String(v == null ? "" : v).slice(0, max);
function cleanMap(input, ok, maxKeys = 60) {
  const out = {};
  if (!input || typeof input !== "object") return out;
  for (const [k, v] of Object.entries(input).slice(-maxKeys)) {
    const key = str(k, 300);
    if (key && ok(v)) out[key] = v;
  }
  return out;
}
function cleanTone(t) {
  if (!t || typeof t !== "object") return null;
  const eq = Array.isArray(t.eq) ? t.eq.slice(0, 10).map((g) => Math.max(-12, Math.min(12, Math.round(Number(g) || 0)))) : [];
  while (eq.length < 10) eq.push(0);
  return {
    eq,
    lowCut: LOW_CUTS.has(Number(t.lowCut)) ? Number(t.lowCut) : 0,
    voice: Math.max(0, Math.min(8, Math.round(Number(t.voice) || 0))),
    surround: Boolean(t.surround),
    comp: Math.max(0, Math.min(2, Math.round(Number(t.comp) || 0)))
  };
}

function sanitizeAudioSettings(input, base = AUDIO_DEFAULTS) {
  const src = input && typeof input === "object" ? input : {};
  const b = { ...AUDIO_DEFAULTS, ...(base && typeof base === "object" ? base : {}) };
  const out = { ...b };
  if (typeof src.device === "string") out.device = str(src.device);
  if ("profiles" in src) out.profiles = cleanMap(src.profiles, (v) => typeof v === "string" && (PROFILE_IDS.has(v) || /^c-[a-z0-9]{4,20}$/.test(v)));
  if ("kinds" in src) out.kinds = cleanMap(src.kinds, (v) => KIND_IDS.has(v));
  if ("modes" in src) out.modes = cleanMap(src.modes, (v) => MODE_IDS.has(v));
  if (MODE_IDS.has(src.defaultMode)) out.defaultMode = src.defaultMode;
  if ("edits" in src) {
    out.edits = {};
    for (const [k, v] of Object.entries(src.edits && typeof src.edits === "object" ? src.edits : {})) {
      const t = cleanTone(v);
      if (t && (PROFILE_IDS.has(k) || /^c-[a-z0-9]{4,20}$/.test(k))) out.edits[k] = t;
    }
  }
  if ("custom" in src) {
    out.custom = (Array.isArray(src.custom) ? src.custom : []).slice(0, 20).map((c) => {
      const t = cleanTone(c);
      const id = str(c && c.id, 24);
      return t && /^c-[a-z0-9]{4,20}$/.test(id) ? { id, name: str(c.name, 60).trim() || "Hồ sơ của tôi", ...t } : null;
    }).filter(Boolean);
  }
  if ("known" in src) out.known = (Array.isArray(src.known) ? src.known : []).map((x) => str(x)).filter(Boolean).slice(-80);
  if ("skipCheck" in src) out.skipCheck = (Array.isArray(src.skipCheck) ? src.skipCheck : []).map((x) => str(x, 1024)).filter(Boolean).slice(-200);
  for (const key of ["follow", "fallback", "pause", "virtual", "autoSuggest", "boost", "surround", "level", "autoAdd", "checkOpen"]) {
    if (typeof src[key] === "boolean") out[key] = src[key];
  }
  return out;
}

// ---------- probing ----------
function runCollect(bin, args, { timeoutMs = 30000, lowPriority = false } = {}) {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: -1, out, err: error.message });
      return;
    }
    if (lowPriority && child.pid) { try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {} }
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.stdout.on("data", (d) => { out += d; if (out.length > 4e6) out = out.slice(-4e6); });
    child.stderr.on("data", (d) => { err += d; if (err.length > 4e6) err = err.slice(-4e6); });
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: -1, out, err: err + error.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

/** What sound a file has: { streams: [{ index, codec, label, channels, playable, isDefault }], needsFix, main, duration }. */
async function probeAudio(ffprobe, file) {
  if (!ffprobe) throw new Error("Không tìm thấy ffprobe.");
  const r = await runCollect(ffprobe, ["-v", "error", "-show_entries", "stream=index,codec_type,codec_name,profile,channels:stream_disposition=default:format=duration", "-of", "json", file], { timeoutMs: 20000 });
  if (r.code !== 0) throw new Error((r.err || "ffprobe lỗi").trim().split(/\r?\n/).pop());
  const data = JSON.parse(r.out || "{}");
  const streams = (data.streams || []).filter((s) => s.codec_type === "audio").map((s, n) => ({
    n, // audio stream number (0:a:n)
    index: s.index,
    codec: s.codec_name || "",
    label: codecLabel(s.codec_name, s.profile),
    family: codecFamily(s.codec_name),
    channels: Number(s.channels) || 0,
    layout: channelText(s.channels),
    playable: !UNPLAYABLE.has(s.codec_name),
    isDefault: Boolean(s.disposition && s.disposition.default)
  }));
  // Chromium plays the default audio track (else the first): that one decides whether there is sound.
  const main = streams.find((s) => s.isDefault) || streams[0] || null;
  return { streams, main, needsFix: Boolean(main && !main.playable), duration: Number(data.format && data.format.duration) || 0 };
}

/** Integrated loudness (LUFS) of the first audio track; null when the file has no sound ffmpeg can read. */
async function measureLoudness(ffmpeg, file) {
  if (!ffmpeg) throw new Error("Không tìm thấy ffmpeg.");
  const r = await runCollect(ffmpeg, ["-hide_banner", "-nostats", "-nostdin", "-i", file, "-map", "0:a:0", "-vn", "-sn", "-dn", "-af", "ebur128=framelog=quiet", "-f", "null", "-"], { timeoutMs: 15 * 60 * 1000, lowPriority: true });
  const m = /Integrated loudness:\s*\n\s*I:\s*(-?[\d.]+)\s*LUFS/i.exec(r.err) || /\bI:\s*(-?[\d.]+)\s*LUFS/i.exec(r.err);
  if (!m) return null;
  const lufs = Number(m[1]);
  return Number.isFinite(lufs) && lufs > -70 ? lufs : null;
}

// ---------- loudness cache ----------
class LoudnessCache {
  constructor(file) {
    this.file = file;
    this.map = {};
    try { this.map = JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch {}
    this.running = new Map();
  }
  static key(file, st) { return `${path.resolve(file).toLowerCase()}|${st.size}|${Math.round(st.mtimeMs)}`; }
  save() {
    const keys = Object.keys(this.map);
    if (keys.length > 600) for (const k of keys.slice(0, keys.length - 600)) delete this.map[k];
    try { fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.map)); fs.renameSync(`${this.file}.tmp`, this.file); } catch {}
  }
  async get(ffmpeg, file) {
    const st = await fs.promises.stat(file);
    const key = LoudnessCache.key(file, st);
    if (key in this.map) return this.map[key];
    if (this.running.has(key)) return this.running.get(key);
    const job = measureLoudness(ffmpeg, file).then((lufs) => {
      this.running.delete(key);
      this.map[key] = lufs;
      this.save();
      return lufs;
    }, (error) => { this.running.delete(key); throw error; });
    this.running.set(key, job);
    return job;
  }
}

// ---------- "Thêm bản tiếng": AAC 5.1 first and default, then every original track, picture copied ----------
function parseProgress(chunk, state) {
  const m = /out_time_(?:us|ms)=(\d+)/g;
  let x;
  while ((x = m.exec(chunk))) state.outUs = Number(x[1]);
}

// Windows' Media Foundation AAC encoder is 2–3× faster than ffmpeg's own for 5.1 (measured 2026-12-06).
const encoderCache = new Map();
async function hasEncoder(ffmpeg, name) {
  const key = `${ffmpeg}|${name}`;
  if (!encoderCache.has(key)) {
    encoderCache.set(key, runCollect(ffmpeg, ["-hide_banner", "-encoders"], { timeoutMs: 10000 }).then((r) => r.out.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[1] === name)));
  }
  return encoderCache.get(key);
}

/**
 * Remux `input` with an AAC track made from its main audio track, written next to it, then put in its place.
 * opts: { ffmpeg, ffprobe, input, onProgress({ percent, etaSec }), register(child), encoder }
 */
async function addAacTrack(opts) {
  const useMf = opts.encoder ? opts.encoder === "aac_mf" : process.platform === "win32" && (await hasEncoder(opts.ffmpeg, "aac_mf"));
  try {
    return await addAacTrackWith({ ...opts, encoder: useMf ? "aac_mf" : "aac" });
  } catch (error) {
    if (!useMf || error.cancelled) throw error;
    return addAacTrackWith({ ...opts, encoder: "aac" }); // Media Foundation missing (N editions) or refused the layout
  }
}

async function addAacTrackWith({ ffmpeg, ffprobe, input, onProgress, register, encoder }) {
  const info = await probeAudio(ffprobe, input);
  if (!info.main) throw new Error("Video này không có tiếng.");
  if (!info.needsFix) return { ok: true, skipped: true, info };
  const src = info.main;
  const ch = Math.min(6, Math.max(1, src.channels || 2));
  const ext = path.extname(input).toLowerCase();
  const mkv = ext === ".mkv" || ext === ".webm" || ext === ".mka";
  const outExt = ext === ".webm" ? ".mkv" : ext || ".mkv";
  const dir = path.dirname(input);
  const base = path.basename(input, path.extname(input));
  const temp = path.join(dir, `${base}.visubly-aac-${process.pid}${outExt}`);
  const args = ["-hide_banner", "-nostdin", "-y", "-i", input, "-map", "0:v?", "-map", `0:a:${src.n}`, "-map", "0:a"];
  if (mkv) args.push("-map", "0:s?", "-map", "0:t?");
  args.push("-c", "copy", "-c:a:0", encoder, "-b:a:0", ch >= 6 ? "384k" : ch >= 2 ? "192k" : "128k", "-ac:a:0", String(ch),
    "-disposition:a", "0", "-disposition:a:0", "default", "-metadata:s:a:0", `title=AAC ${channelText(ch)} (ViSUBLY)`,
    "-max_muxing_queue_size", "4096");
  if (!mkv) args.push("-movflags", "+faststart", "-strict", "-2");
  args.push("-progress", "pipe:1", "-nostats", temp);
  const total = info.duration || 0;
  const t0 = Date.now();
  const st = { outUs: 0 };
  const result = await new Promise((resolve) => {
    let err = "";
    const child = spawn(ffmpeg, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (child.pid) { try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {} }
    if (register) register(child);
    child.stdout.on("data", (d) => {
      parseProgress(String(d), st);
      if (total > 0 && onProgress) {
        const done = Math.min(1, st.outUs / 1e6 / total);
        const spent = (Date.now() - t0) / 1000;
        onProgress({ percent: Math.round(done * 1000) / 10, etaSec: done > 0.02 ? Math.max(0, Math.round(spent / done - spent)) : null });
      }
    });
    child.stderr.on("data", (d) => { err = (err + d).slice(-8000); });
    child.on("error", (error) => resolve({ code: -1, err: error.message }));
    child.on("close", (code, signal) => resolve({ code, signal, err }));
  });
  if (result.code !== 0) {
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    if (result.signal || result.code === null) return { ok: false, cancelled: true };
    const last = String(result.err || "").trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" · ");
    throw new Error(last || `ffmpeg lỗi (${result.code})`);
  }
  // Put the new file in place of the old one; the original streams are all inside it.
  const target = outExt === ext ? input : path.join(dir, base + outExt);
  const backup = path.join(dir, `${base}.visubly-old-${process.pid}${ext}`);
  try {
    await fs.promises.rename(input, backup);
  } catch (error) {
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw new Error(`File đang được mở ở chương trình khác: ${error.message}`);
  }
  try {
    await fs.promises.rename(temp, target);
  } catch (error) {
    await fs.promises.rename(backup, input).catch(() => {});
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  await fs.promises.rm(backup, { force: true }).catch(() => {});
  return { ok: true, path: target, info, added: { codec: "aac", channels: ch, from: src.label, encoder } };
}

/** Rough cost shown before adding a track: seconds and extra megabytes for a duration. */
// About 40× real time on an idle 4-core CPU (much less while the GPU/CPU encodes something else); ~450 kb/s for 5.1.
function addTrackCost(durationSec, channels = 6) {
  const d = Math.max(0, Number(durationSec) || 0);
  const kbps = channels >= 6 ? 450 : 192;
  return { seconds: Math.max(5, Math.round(d / 40)), extraMb: Math.round((d * kbps) / 8 / 1000) };
}

module.exports = {
  AUDIO_DEFAULTS,
  sanitizeAudioSettings,
  probeAudio,
  measureLoudness,
  LoudnessCache,
  addAacTrack,
  addTrackCost,
  hlsUnplayableAudio,
  codecLabel,
  codecFamily,
  channelText,
  UNPLAYABLE
};
