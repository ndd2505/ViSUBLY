// The library the Remote serves (the folder open on the PC), for the TV app and the iPhone page.
//  * Every video gets an id that does not change when videos are added or removed: a hash of its path.
//    (The renderer's own ids, folder-video-N, are positions in the list and move.)
//  * Duration and codecs come from ffprobe, read once per file version and kept in user-data/library-probe.json,
//    in the background at low priority after the folder opens, or at once when a device asks for one video.
//  * Files that are only in the cloud (iCloud Drive / OneDrive placeholders) are never read: reading one downloads
//    the whole file. They are listed without duration or codecs.
// Nothing here gives out a path on the PC.
"use strict";

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");
const { execFile, spawn } = require("child_process");
const { EventEmitter } = require("events");
const { findSidecarSubtitles, sidecarToVtt, LANGUAGE_NAMES } = require("./subtitle-text");

const PROBE_VERSION = 1;
const MAX_PROBES = 3000;
const TEXT_SUBTITLES = new Set(["subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text"]);
const LANG3 = { vie: "vi", eng: "en", chi: "zh", zho: "zh", jpn: "ja", kor: "ko", fre: "fr", fra: "fr", tha: "th" };

function sha1(text) {
  return createHash("sha1").update(text).digest("hex");
}

/** Stable id of a library video: "v" + 15 hex of sha1(lower-case absolute path). */
function libraryId(filePath) {
  return "v" + sha1(path.resolve(String(filePath)).toLowerCase()).slice(0, 15);
}

function fileKey(filePath, stat) {
  return sha1(`${PROBE_VERSION}|${path.resolve(filePath).toLowerCase()}|${stat.size}|${Math.round(stat.mtimeMs)}`);
}

function frameRate(text) {
  const [a, b] = String(text || "").split("/").map(Number);
  return a > 0 && b > 0 ? Math.round((a / b) * 1000) / 1000 : 0;
}

function langCode(tag) {
  const t = String(tag || "").toLowerCase();
  return LANG3[t] || (t.length === 2 ? t : "");
}

/** ffprobe JSON -> what the TV needs to choose how to play. */
function parseProbe(json) {
  const streams = Array.isArray(json && json.streams) ? json.streams : [];
  const format = (json && json.format) || {};
  const v = streams.find((s) => s.codec_type === "video" && !(s.disposition && s.disposition.attached_pic));
  const dovi = v && (v.side_data_list || []).find((d) => /dovi|dolby vision/i.test(String(d.side_data_type || "")));
  const transfer = v ? String(v.color_transfer || "") : "";
  const tenBit = v ? /10|12/.test(String(v.pix_fmt || "")) || Number(v.bits_per_raw_sample) >= 10 : false;
  const audio = streams.filter((s) => s.codec_type === "audio").map((s, index) => ({
    index,
    codec: String(s.codec_name || ""),
    profile: String(s.profile || ""),
    channels: Number(s.channels) || 0,
    lang: langCode(s.tags && s.tags.language),
    title: String((s.tags && s.tags.title) || "").slice(0, 80),
    default: Boolean(s.disposition && s.disposition.default)
  }));
  const subtitles = streams.filter((s) => s.codec_type === "subtitle").map((s, index) => ({
    index,
    codec: String(s.codec_name || ""),
    text: TEXT_SUBTITLES.has(String(s.codec_name || "")),
    lang: langCode(s.tags && s.tags.language),
    title: String((s.tags && s.tags.title) || "").slice(0, 80),
    forced: Boolean(s.disposition && s.disposition.forced)
  }));
  return {
    duration: Math.round((Number(format.duration) || Number(v && v.duration) || 0) * 1000) / 1000,
    container: String(format.format_name || ""),
    bitrate: Number(format.bit_rate) || 0,
    video: v ? {
      codec: String(v.codec_name || ""),
      profile: String(v.profile || ""),
      width: Number(v.width) || 0,
      height: Number(v.height) || 0,
      fps: frameRate(v.avg_frame_rate || v.r_frame_rate),
      tenBit,
      hdr: transfer === "smpte2084" ? "hdr10" : transfer === "arib-std-b67" ? "hlg" : "",
      dv: dovi ? { profile: Number(dovi.dv_profile) || 0, compat: Number(dovi.dv_bl_signal_compatibility_id) || 0 } : null
    } : null,
    audio,
    subtitles
  };
}

class LibraryIndex extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.probeFile      user-data/library-probe.json
   * @param {string} o.subsDir        cache folder for subtitles taken out of video files
   * @param {string} o.ffprobePath
   * @param {string} o.ffmpegPath
   * @param {(p: string) => Promise<boolean>} o.isCloud   true for a cloud placeholder (seek-preview.js)
   */
  constructor({ probeFile, subsDir, ffprobePath, ffmpegPath, isCloud = async () => false, log = () => {} }) {
    super();
    Object.assign(this, { probeFile, subsDir, ffprobePath, ffmpegPath, isCloud, log });
    this.folder = null;
    this.items = new Map(); // id -> { id, video }
    this.byOldId = new Map(); // folder-video-N -> id
    this.probes = {};
    this.probing = new Map(); // key -> Promise
    this.dirCache = new Map(); // dir -> { at, names }
    this.backgroundToken = 0;
    this.saveTimer = null;
    try {
      const data = JSON.parse(fs.readFileSync(probeFile, "utf8"));
      if (data && data.v === PROBE_VERSION && data.entries) this.probes = data.entries;
    } catch {
      this.probes = {};
    }
  }

  setFolder(folderData) {
    this.folder = folderData || null;
    this.items = new Map();
    this.byOldId = new Map();
    this.dirCache.clear();
    for (const video of (folderData && folderData.videos) || []) {
      if (!video || !video.path) continue;
      const id = libraryId(video.path);
      this.items.set(id, { id, video });
      if (video.id) this.byOldId.set(video.id, id);
    }
    this.backgroundToken += 1;
    const token = this.backgroundToken;
    setTimeout(() => this.probeInBackground(token), 4000);
  }

  /** By stable id, by the renderer's folder-video-N id, or by file name (old phone pages). */
  find(key) {
    const k = String(key || "");
    if (this.items.has(k)) return this.items.get(k);
    if (this.byOldId.has(k)) return this.items.get(this.byOldId.get(k));
    for (const item of this.items.values()) if (item.video.name === k) return item;
    return null;
  }

  list() {
    return [...this.items.values()];
  }

  /** Probe result already known for this file version (no reading), or null. */
  cachedInfo(item) {
    try {
      const stat = fs.statSync(item.video.path);
      const hit = this.probes[fileKey(item.video.path, stat)];
      return hit ? hit.info : null;
    } catch {
      return null;
    }
  }

  /** Probe result, reading the file if needed. null for cloud placeholders and unreadable files. */
  async info(item) {
    let stat;
    try {
      stat = await fs.promises.stat(item.video.path);
    } catch {
      return null;
    }
    const key = fileKey(item.video.path, stat);
    if (this.probes[key]) return this.probes[key].info;
    if (await this.isCloud(item.video.path)) return null;
    if (!this.probing.has(key)) {
      this.probing.set(key, this.runProbe(item.video.path).then((info) => {
        if (info) {
          this.probes[key] = { at: Date.now(), info };
          this.scheduleSave();
        }
        return info;
      }).finally(() => this.probing.delete(key)));
    }
    return this.probing.get(key);
  }

  runProbe(filePath) {
    if (!this.ffprobePath) return Promise.resolve(null);
    return new Promise((resolve) => {
      execFile(this.ffprobePath, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
        { windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
          if (error) {
            this.log("warn", `ffprobe failed for a library video: ${String(error.message).slice(0, 200)}`);
            return resolve(null);
          }
          try {
            resolve(parseProbe(JSON.parse(stdout)));
          } catch {
            resolve(null);
          }
        });
    });
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      const keys = Object.keys(this.probes);
      if (keys.length > MAX_PROBES) {
        keys.sort((a, b) => this.probes[a].at - this.probes[b].at);
        for (const k of keys.slice(0, keys.length - MAX_PROBES)) delete this.probes[k];
      }
      try {
        fs.mkdirSync(path.dirname(this.probeFile), { recursive: true });
        fs.writeFileSync(this.probeFile, JSON.stringify({ v: PROBE_VERSION, entries: this.probes }), "utf8");
      } catch (error) {
        this.log("warn", `Library probe cache not saved: ${error.message}`);
      }
    }, 3000);
  }

  /** One file at a time, with a pause between, until every local video of the open folder is known. */
  async probeInBackground(token) {
    for (const item of this.list()) {
      if (token !== this.backgroundToken) return;
      if (this.cachedInfo(item)) continue;
      const info = await this.info(item).catch(() => null);
      if (info) this.emit("probed", { id: item.id });
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  async folderNames(dir) {
    const hit = this.dirCache.get(dir);
    if (hit && Date.now() - hit.at < 30000) return hit.names;
    let names = [];
    try {
      names = await fs.promises.readdir(dir); // a listing only: no file is opened
    } catch {
      names = [];
    }
    this.dirCache.set(dir, { at: Date.now(), names });
    return names;
  }

  /** Subtitle files next to the video: [{ n, name, lang, label, ext }]. */
  async sidecars(item) {
    const names = await this.folderNames(path.dirname(item.video.path));
    return findSidecarSubtitles(item.video.path, names).map((s, n) => ({ n, name: s.name, lang: s.lang, label: s.label, ext: s.ext, path: s.path }));
  }

  async sidecarVtt(item, n) {
    const list = await this.sidecars(item);
    const sub = list[n];
    if (!sub) return null;
    return sidecarToVtt(sub.path);
  }

  /** A text subtitle track inside the video file as WebVTT (FFmpeg reads the whole file once; cached). */
  async embeddedVtt(item, index) {
    const info = await this.info(item);
    const track = info && info.subtitles[index];
    if (!track || !track.text || !this.ffmpegPath) return null;
    const stat = await fs.promises.stat(item.video.path);
    const out = path.join(this.subsDir, `${fileKey(item.video.path, stat)}-s${index}.vtt`);
    try {
      return await fs.promises.readFile(out, "utf8");
    } catch {
      // Not taken out yet.
    }
    await fs.promises.mkdir(this.subsDir, { recursive: true });
    const tmp = `${out}.${process.pid}.tmp`;
    const ok = await new Promise((resolve) => {
      const child = spawn(this.ffmpegPath, ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", item.video.path,
        "-map", `0:s:${index}`, "-c:s", "webvtt", "-f", "webvtt", tmp], { windowsHide: true, stdio: "ignore" });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    });
    if (!ok) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      return null;
    }
    await fs.promises.rename(tmp, out);
    return fs.promises.readFile(out, "utf8");
  }

  /** What a device sees for one video. No path on the PC; resume comes from watch-state. */
  publicItem(item, { resume = null, info = undefined } = {}) {
    const v = item.video;
    const probe = info === undefined ? this.cachedInfo(item) : info;
    return {
      id: item.id,
      title: path.parse(v.name).name,
      name: v.name,
      folder: v.folder || "",
      relativePath: v.relativePath || v.name,
      ext: String(v.extension || path.extname(v.name).slice(1)).toLowerCase(),
      size: v.size || 0,
      modifiedAt: v.modifiedAt || "",
      sub: Boolean(v.hasSubtitle),
      duration: probe ? probe.duration : (resume && resume.duration) || 0,
      video: probe && probe.video ? { codec: probe.video.codec, width: probe.video.width, height: probe.video.height, hdr: probe.video.hdr, dv: probe.video.dv ? probe.video.dv.profile : 0 } : null,
      resume: resume ? { position: resume.position, duration: resume.duration, watched: Boolean(resume.watched), updatedAt: resume.updatedAt, device: resume.device } : null
    };
  }
}

module.exports = { LibraryIndex, libraryId, parseProbe, fileKey, LANGUAGE_NAMES };
