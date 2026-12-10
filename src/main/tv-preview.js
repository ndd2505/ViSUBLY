// Pictures over the seek bar on the TV (TV1, Netflix-style seeking): sheets of 10×10 small frames, one frame every
// `step` seconds (10 s, more for very long videos). Frame k covers [k*step, (k+1)*step) and sits on sheet
// floor(k/100), row floor(k%100 / 10), column k%10.
//  * The PC player's own pictures (cache/seek-preview/*.vsp) are reused when it already made them: their frames
//    are laid out into sheets, nothing is read from the video.
//  * Otherwise FFmpeg decodes keyframes only (fast: about 18 s for a 2-hour 720p film on this PC, 2.9 MB of sheets),
//    first from the sheet where the person is watching to the end, then the beginning.
//  * Cloud placeholders get none (reading them downloads the whole file). Kho videos never come here.
// Kept in cache/tv-preview/<file key>/ (index.json + sheet-N.jpg), 300 MB in all, least recently used removed first.
"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { cacheKey } = require("./seek-preview");

const PER_SHEET = 100;
const COLS = 10;
const WIDTH = 320;
const MAX_FRAMES = 1500;
const MAX_TOTAL = 300 * 1024 * 1024;

function runFfmpeg(ffmpegPath, args, input) {
  return new Promise((resolve) => {
    const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: [input ? "pipe" : "ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => { err = `${err}${d}`.slice(-800); });
    child.on("error", (e) => resolve({ ok: false, err: e.message }));
    child.on("close", (code) => resolve({ ok: code === 0, err }));
    if (input) {
      child.stdin.on("error", () => {});
      input(child.stdin);
    }
  });
}

class TvPreviewStore {
  /**
   * @param {object} o
   * @param {string} o.dir            cache/tv-preview
   * @param {string} o.ffmpegPath
   * @param {object} o.seekPreview    seek-preview.js store (open(), isCloudPlaceholder())
   */
  constructor({ dir, ffmpegPath, seekPreview, maxTotal = MAX_TOTAL, log = () => {} }) {
    Object.assign(this, { dir, ffmpegPath, seekPreview, maxTotal, log });
    this.jobs = new Map(); // key -> Promise
    this.queue = Promise.resolve(); // one generation at a time
  }

  async keyOf(filePath) {
    try {
      const stat = await fs.promises.stat(filePath);
      return stat.isFile() ? cacheKey(filePath, stat) : null;
    } catch {
      return null;
    }
  }

  folder(key) {
    return path.join(this.dir, key);
  }

  async readIndex(key) {
    try {
      return JSON.parse(await fs.promises.readFile(path.join(this.folder(key), "index.json"), "utf8"));
    } catch {
      return null;
    }
  }

  async writeIndex(key, index) {
    await fs.promises.mkdir(this.folder(key), { recursive: true });
    await fs.promises.writeFile(path.join(this.folder(key), "index.json"), JSON.stringify(index), "utf8");
  }

  /** What the TV needs: { state, step, cols, rows, perSheet, w, h, count, sheets: [ready...] }; starts the work if needed. */
  async index(filePath, { duration, around = 0 } = {}) {
    const key = await this.keyOf(filePath);
    if (!key) return { state: "none" };
    let index = await this.readIndex(key);
    if (index) {
      const now = new Date();
      fs.promises.utimes(this.folder(key), now, now).catch(() => {});
      index.sheets = await this.sheetStates(key, index);
      if (index.state === "ready" || this.jobs.has(key)) return index;
    }
    if (this.seekPreview && (await this.seekPreview.isCloudPlaceholder(filePath))) return { state: "none" };
    if (!this.jobs.has(key)) {
      const job = this.queue.then(() => this.generate(key, filePath, { duration, around })).catch((error) => {
        this.log("warn", `TV seek pictures failed: ${error.message}`);
      }).finally(() => this.jobs.delete(key));
      this.queue = job;
      this.jobs.set(key, job);
    }
    // Give a quick job (the PC player's pictures, or a short video) a moment, so the first answer is useful.
    await Promise.race([this.jobs.get(key), new Promise((r) => setTimeout(r, 1500))]);
    index = await this.readIndex(key);
    if (!index) return { state: "working", sheets: [] };
    index.sheets = await this.sheetStates(key, index);
    return index;
  }

  async sheetStates(key, index) {
    const total = Math.ceil((index.count || 0) / (index.perSheet || PER_SHEET));
    const names = new Set(await fs.promises.readdir(this.folder(key)).catch(() => []));
    return Array.from({ length: total }, (_, n) => names.has(`sheet-${n}.jpg`));
  }

  async sheetPath(filePath, n) {
    const key = await this.keyOf(filePath);
    if (!key || !Number.isInteger(n) || n < 0) return null;
    const file = path.join(this.folder(key), `sheet-${n}.jpg`);
    return fs.existsSync(file) ? file : null;
  }

  async generate(key, filePath, { duration, around }) {
    const vsp = this.seekPreview ? await this.seekPreview.open(filePath).catch(() => null) : null;
    if (vsp && vsp.data) {
      const done = await this.fromVsp(key, vsp.data);
      if (done) return this.prune();
    }
    if (!(duration > 0)) return;
    const step = Math.max(10, Math.ceil(duration / MAX_FRAMES));
    const count = Math.max(1, Math.ceil(duration / step));
    const sheets = Math.ceil(count / PER_SHEET);
    await this.writeIndex(key, { v: 1, state: "working", source: "ffmpeg", step, cols: COLS, rows: COLS, perSheet: PER_SHEET, w: WIDTH, h: 0, count });
    const first = Math.min(sheets - 1, Math.max(0, Math.floor(around / step / PER_SHEET)));
    const ranges = [[first, sheets]];
    if (first > 0) ranges.push([0, first]);
    for (const [from, to] of ranges) {
      const start = from * PER_SHEET * step;
      const length = (to - from) * PER_SHEET * step;
      const r = await runFfmpeg(this.ffmpegPath, ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-skip_frame", "nokey",
        "-ss", String(start), "-i", filePath, "-t", String(length), "-an", "-sn", "-dn",
        "-vf", `fps=1/${step},scale=${WIDTH}:-2,tile=${COLS}x${COLS}`, "-fps_mode", "passthrough", "-q:v", "5",
        "-atomic_writing", "1", "-start_number", String(from), path.join(this.folder(key), "sheet-%d.jpg")]);
      if (!r.ok) {
        this.log("warn", `TV seek pictures: FFmpeg stopped (${r.err.trim().slice(-200)})`);
        break;
      }
    }
    const h = await this.frameHeight(key);
    const index = { v: 1, state: "ready", source: "ffmpeg", step, cols: COLS, rows: COLS, perSheet: PER_SHEET, w: WIDTH, h, count };
    await this.writeIndex(key, index);
    await this.prune();
  }

  /** Height of one frame, read from the first sheet's JPEG header (sheet height / rows). */
  async frameHeight(key) {
    const names = (await fs.promises.readdir(this.folder(key)).catch(() => [])).filter((n) => /^sheet-\d+\.jpg$/.test(n));
    if (!names.length) return 0;
    const buf = await fs.promises.readFile(path.join(this.folder(key), names[0]));
    for (let i = 2; i < buf.length - 9;) {
      if (buf[i] !== 0xff) return 0;
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xc3) return Math.round(buf.readUInt16BE(i + 5) / COLS);
      i += 2 + len;
    }
    return 0;
  }

  /** Lays out the PC player's frames (VSP1) into sheets. */
  async fromVsp(key, data) {
    let head;
    try {
      const len = data.readUInt32LE(4);
      head = JSON.parse(data.toString("utf8", 8, 8 + len));
      head.offset = 8 + len;
    } catch {
      return false;
    }
    if (!head.count || !head.step || !Array.isArray(head.sizes) || head.sizes.length !== head.count) return false;
    await fs.promises.mkdir(this.folder(key), { recursive: true });
    const frames = [];
    let at = head.offset;
    for (const size of head.sizes) {
      frames.push(data.subarray(at, at + size));
      at += size;
    }
    const r = await runFfmpeg(this.ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "-",
      "-vf", `tile=${COLS}x${COLS}`, "-fps_mode", "passthrough", "-q:v", "5", "-atomic_writing", "1", "-start_number", "0", path.join(this.folder(key), "sheet-%d.jpg")], (stdin) => {
      (async () => {
        for (const f of frames) {
          if (!stdin.write(f)) await new Promise((r) => stdin.once("drain", r));
        }
        stdin.end();
      })();
    });
    if (!r.ok) return false;
    await this.writeIndex(key, { v: 1, state: "ready", source: "pc", step: head.step, cols: COLS, rows: COLS, perSheet: PER_SHEET, w: head.w || 240, h: head.h || 135, count: head.count });
    return true;
  }

  async prune() {
    let entries = [];
    try {
      entries = await Promise.all((await fs.promises.readdir(this.dir)).map(async (name) => {
        const folder = path.join(this.dir, name);
        const stat = await fs.promises.stat(folder);
        let size = 0;
        for (const f of await fs.promises.readdir(folder).catch(() => [])) size += (await fs.promises.stat(path.join(folder, f)).catch(() => ({ size: 0 }))).size;
        return { folder, size, at: stat.mtimeMs, name };
      }));
    } catch {
      return;
    }
    let total = entries.reduce((sum, e) => sum + e.size, 0);
    for (const e of entries.sort((a, b) => a.at - b.at)) {
      if (total <= this.maxTotal) break;
      if (this.jobs.has(e.name)) continue;
      await fs.promises.rm(e.folder, { recursive: true, force: true }).catch(() => {});
      total -= e.size;
    }
  }
}

module.exports = { TvPreviewStore, PER_SHEET, COLS };
