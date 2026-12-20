// Vault ("Kho riêng") on the iPhone Remote (phase 3). Mounted by airplay-server.js under /api/vault.
//
// Visible only while the vault is open on the PC (no lock, or unlocked) and the "show on iPhone" setting is on.
// Every media URL carries a random key that changes whenever the vault locks, unlocks or switches folder,
// so links a phone kept stop working at once (same idea as the renderer's mediaKey).
//
// How an item is played (the phone page picks with canPlayType):
//   direct   MP4/MOV with H.264 / HEVC (hvc1) and AAC-family audio: decrypted on the fly, HTTP Range
//   hls      fragmented MP4 written by the vault encoder (HEVC / AV1): HLS byte-range playlist from the 'mfra'
//            index (vault-hls.js), no re-encoding
//   tx       everything else (MKV, AVI, AV1 on older iPhones, ...): FFmpeg transcodes to H.264 (NVENC when the PC
//            has it) as fragmented MP4; each fragment becomes an HLS segment. FFmpeg reads the decrypted video from
//            a 127.0.0.1-only HTTP server with a one-off token, and the segments are kept on disk encrypted with
//            a key that only exists in memory: no decrypted copy of a vault video is ever written to disk.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = fs.promises;
const http = require("node:http");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { spawn } = require("node:child_process");
const vc = require("./vault-crypto");
const hls = require("./vault-hls");
const { codecString } = require("./vault-encode");

const KEY_RE = /^[0-9a-f]{32}$/;
const ID_RE = /^[0-9a-f]{32}$/;
const TX_SEGMENT_SEC = 6;
const TX_TARGET_DURATION = 7;
const TX_MAX_AHEAD_SEC = 240; // stop reading FFmpeg when this far ahead of the phone (saves GPU, CPU and disk)
const TX_IDLE_MS = 90 * 1000;
const TX_FIRST_SEGMENTS = 2;
const TX_WAIT_MS = 45 * 1000;
const DIRECT_AUDIO = new Set(["aac", "mp3", "ac3", "eac3", "alac"]);
const DIRECT_EXTS = new Set([".mp4", ".m4v", ".mov"]);
const randomHex = (bytes) => crypto.randomBytes(bytes).toString("hex");

/** "bytes=a-b" (first range only) -> [start, end] | null (no header) | "invalid". */
function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)/i.exec(String(header).trim());
  if (!match || (match[1] === "" && match[2] === "")) return "invalid";
  let start;
  let end;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (!Number.isFinite(start) || start >= size || end < start) return "invalid";
  return [start, end];
}

/** Streams [start, end] of a vault video (decrypted) into an HTTP response, honouring Range. */
async function sendVideoRange(req, res, open, { contentType = "video/mp4", onData } = {}) {
  const { reader } = await open();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    reader.close().catch(() => {});
  };
  try {
    const size = reader.size;
    const range = parseRange(req.headers.range, size);
    if (range === "invalid") {
      close();
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      return res.end();
    }
    const [start, end] = range || [0, size - 1];
    const headers = {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Content-Length": String(Math.max(0, end - start + 1)),
      "Cache-Control": "no-store"
    };
    if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === "HEAD" || size === 0) {
      close();
      return res.end();
    }
    closed = true; // readerStream closes the reader itself
    const stream = vc.readerStream(reader, start, end, { onData });
    res.on("close", () => stream.destroy());
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  } catch (error) {
    close();
    throw error;
  }
}

/** Can the phone get this item without transcoding (container + codecs)? */
function directInfo(item) {
  const media = item.media || {};
  const ext = String(item.ext || "").toLowerCase();
  const container = String(media.container || "");
  const isMp4 = media.fragmented || /mp4|mov/.test(container) || (!container && DIRECT_EXTS.has(ext));
  const codec = item.videoCodec;
  const tagOk = codec !== "hevc" || !media.videoTag || media.videoTag === "hvc1";
  const audioOk = (media.audio || []).every((a) => DIRECT_AUDIO.has(a));
  const playable = isMp4 && (codec === "h264" || codec === "hevc" || codec === "av1") && tagOk && audioOk;
  return { direct: playable, fragmented: Boolean(media.fragmented) };
}

// ---- live fragmented-MP4 parser (FFmpeg stdout -> init + fragments) ---------------------------------------

class BoxSplitter {
  constructor(onBox) {
    this.onBox = onBox;
    this.chunks = [];
    this.length = 0;
    this.need = 0;
    this.type = "";
  }

  push(chunk) {
    this.chunks.push(chunk);
    this.length += chunk.length;
    for (;;) {
      if (!this.need) {
        if (this.length < 16) return;
        const head = this._peek(16);
        let size = head.readUInt32BE(0);
        if (size === 1) size = Number(head.readBigUInt64BE(8));
        if (size < 8) throw new Error("bad mp4 box");
        this.need = size;
        this.type = head.toString("latin1", 4, 8);
      }
      if (this.length < this.need) return;
      const box = this._take(this.need);
      const type = this.type;
      this.need = 0;
      this.onBox(type, box);
    }
  }

  _peek(n) {
    if (this.chunks[0].length >= n) return this.chunks[0].subarray(0, n);
    return Buffer.concat(this.chunks, Math.min(this.length, Math.max(n, 16))).subarray(0, n);
  }

  _take(n) {
    const whole = Buffer.concat(this.chunks, this.length);
    const box = whole.subarray(0, n);
    const rest = whole.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.length = rest.length;
    return Buffer.from(box);
  }
}

/** baseMediaDecodeTime of `trackId` in a moof box (or null). */
function moofTime(moof, trackId) {
  const root = hls.boxHeader(moof, 0);
  let offset = root.body;
  while (offset + 8 <= root.end) {
    const box = hls.boxHeader(moof, offset);
    if (!box) break;
    if (box.type === "traf") {
      let id = null;
      let time = null;
      let p = box.body;
      while (p + 8 <= box.end) {
        const child = hls.boxHeader(moof, p);
        if (!child) break;
        if (child.type === "tfhd") id = moof.readUInt32BE(child.body + 4);
        if (child.type === "tfdt") {
          const version = moof.readUInt8(child.body);
          time = version === 1 ? Number(moof.readBigUInt64BE(child.body + 4)) : moof.readUInt32BE(child.body + 4);
        }
        p = child.end;
      }
      if (id === trackId && time !== null) return time;
    }
    offset = box.end;
  }
  return null;
}

// ---- transcode session ------------------------------------------------------------------------------------

class TranscodeSession extends EventEmitter {
  constructor(remote, item, encoder) {
    super();
    this.remote = remote;
    this.item = item;
    this.encoder = encoder;
    this.id = randomHex(8);
    this.dir = path.join(remote.tmpRoot, this.id);
    this.blobKey = vc.randomKey();
    this.srcToken = randomHex(16);
    this.init = null;
    this.video = null; // { id, timescale }
    this.preInit = [];
    this.segments = []; // { n, start, duration, file, size }
    this.pending = null; // fragment waiting for its duration { n, time, file, size }
    this.state = "starting";
    this.error = null;
    this.lastAccess = Date.now();
    this.lastWanted = 0;
    this.paused = false;
    this.child = null;
    this.writes = Promise.resolve();
  }

  async start() {
    await fsp.mkdir(this.dir, { recursive: true });
    const port = await this.remote._sourcePort();
    this.remote.sources.set(this.srcToken, this.item.id);
    const fps = 30;
    const gop = String(Math.round(fps * TX_SEGMENT_SEC));
    const args = ["-hide_banner", "-nostdin", "-loglevel", "error",
      "-i", `http://127.0.0.1:${port}/${this.srcToken}`,
      "-map", "0:V:0", "-map", "0:a:0?", "-sn", "-dn", "-map_chapters", "-1", "-map_metadata", "-1",
      "-vf", "scale=-2:'min(1080,ih)':flags=bicubic,format=yuv420p",
      ...h264Args(this.encoder, gop),
      "-force_key_frames", `expr:gte(t,n_forced*${TX_SEGMENT_SEC})`,
      "-c:a", "aac", "-b:a", "160k", "-ac", "2",
      "-max_muxing_queue_size", "4096",
      "-movflags", "+frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1"];
    const child = spawn(this.remote.ffmpegPath, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, no_proxy: "127.0.0.1,localhost", NO_PROXY: "127.0.0.1,localhost" } });
    this.child = child;
    this.state = "running";
    let errTail = "";
    child.stderr.on("data", (d) => { errTail = `${errTail}${d}`.slice(-2000); });
    const splitter = new BoxSplitter((type, box) => this._onBox(type, box));
    child.stdout.on("data", (chunk) => {
      try {
        splitter.push(chunk);
      } catch (error) {
        this._fail(error.message);
      }
    });
    child.on("error", (error) => this._fail(error.message));
    child.on("close", (code) => {
      this.child = null;
      if (this.state === "stopped") return;
      if (code !== 0 && !this.segments.length && !this.pending) return this._fail(errTail.trim() || `ffmpeg exited with ${code}`);
      this.writes.then(async () => {
        const last = this.pending;
        this.pending = null;
        if (last && last.written) {
          const rest = (Number(this.item.duration) || 0) - last.time;
          await this._publish(last, rest > 0.04 ? rest : TX_SEGMENT_SEC);
        }
        if (this.state === "stopped" || this.state === "error") return;
        this.state = code === 0 ? "done" : "done-partial";
        if (code !== 0) this.remote.log("warn", `vault remote transcode stopped early: ${errTail.trim().slice(-300)}`);
        this.emit("progress");
      });
    });
  }

  _onBox(type, box) {
    if (!this.init) {
      if (type !== "moof") {
        this.preInit.push(box);
        if (type === "moov") {
          const moovBox = hls.boxHeader(box, 0);
          const parsed = hls.parseMoov(box, moovBox);
          const v = parsed.tracks.find((t) => t.handler === "vide");
          if (v) this.video = { id: v.id, timescale: v.timescale };
        }
        return;
      }
      this.init = Buffer.concat(this.preInit);
      this.preInit = [];
    }
    if (type === "moof") {
      const raw = this.video ? moofTime(box, this.video.id) : null;
      const time = raw !== null && this.video.timescale ? raw / this.video.timescale : (this.pending ? this.pending.time + TX_SEGMENT_SEC : 0);
      if (this.pending) {
        this._publish(this.pending, Math.max(0.04, time - this.pending.time));
      }
      const n = this.segments.length + (this.pending ? 1 : 0);
      this.pending = { n, time, parts: [box], file: path.join(this.dir, `${n}.bin`), size: 0 };
    } else if (type === "mdat" && this.pending) {
      this.pending.parts.push(box);
      const fragment = this.pending;
      const data = Buffer.concat(fragment.parts);
      fragment.parts = null;
      fragment.size = data.length;
      const blob = vc.encryptBlob(this.blobKey, data, `seg:${this.id}:${fragment.n}`);
      fragment.written = (this.writes = this.writes.then(() => fsp.writeFile(fragment.file, blob)).catch((error) => this._fail(error.message)));
    }
  }

  _publish(fragment, duration) {
    const segment = { n: fragment.n, start: fragment.time, duration, file: fragment.file, size: fragment.size };
    const written = fragment.written || Promise.resolve();
    return written.then(() => {
      if (this.state === "stopped") return;
      this.segments[segment.n] = segment;
      this._throttle();
      this.emit("progress");
    });
  }

  _throttle() {
    if (!this.child || !this.child.stdout) return;
    const produced = this.segments.length ? this.segments[this.segments.length - 1].start : 0;
    if (!this.paused && produced - this.lastWanted > TX_MAX_AHEAD_SEC) {
      this.paused = true;
      this.child.stdout.pause();
    } else if (this.paused && produced - this.lastWanted < TX_MAX_AHEAD_SEC / 2) {
      this.paused = false;
      this.child.stdout.resume();
    }
  }

  _fail(message) {
    if (this.state === "stopped" || this.state === "error") return;
    this.state = "error";
    this.error = message;
    this.remote.log("warn", `vault remote transcode failed: ${String(message).slice(-300)}`);
    this.stop();
    this.state = "error";
    this.emit("progress");
  }

  ready() {
    const count = this.segments.filter(Boolean).length;
    return this.state === "error" || this.state.startsWith("done") || (this.init && count >= TX_FIRST_SEGMENTS);
  }

  waitReady(timeoutMs = TX_WAIT_MS) {
    if (this.ready()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.off("progress", check);
        resolve(this.ready());
      }, timeoutMs);
      const check = () => {
        if (!this.ready()) return;
        clearTimeout(timer);
        this.off("progress", check);
        resolve(true);
      };
      this.on("progress", check);
    });
  }

  playlist() {
    const done = this.state.startsWith("done");
    const lines = ["#EXTM3U", "#EXT-X-VERSION:7", `#EXT-X-TARGETDURATION:${TX_TARGET_DURATION}`, "#EXT-X-MEDIA-SEQUENCE:0",
      `#EXT-X-PLAYLIST-TYPE:${done ? "VOD" : "EVENT"}`, "#EXT-X-START:TIME-OFFSET=0", "#EXT-X-INDEPENDENT-SEGMENTS", '#EXT-X-MAP:URI="init.mp4"'];
    for (const s of this.segments) {
      if (!s) break; // keep the list contiguous
      lines.push(`#EXTINF:${s.duration.toFixed(3)},`, `seg-${s.n}.m4s`);
    }
    if (done) lines.push("#EXT-X-ENDLIST");
    lines.push("");
    return lines.join("\n");
  }

  async segment(n) {
    this.lastAccess = Date.now();
    const s = this.segments[n];
    if (!s) return null;
    this.lastWanted = Math.max(0, s.start);
    this._throttle();
    const blob = await fsp.readFile(s.file);
    return vc.decryptBlob(this.blobKey, blob, `seg:${this.id}:${n}`);
  }

  stop() {
    if (this.state === "stopped") return;
    this.state = "stopped";
    this.remote.sources.delete(this.srcToken);
    if (this.child) {
      try { this.child.kill(); } catch {}
      this.child = null;
    }
    const dir = this.dir;
    this.writes.finally(() => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}));
    vc.wipe(this.blobKey);
    this.emit("progress");
  }
}

function h264Args(encoder, gop) {
  switch (encoder) {
    case "h264_nvenc":
      return ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-cq", "23", "-b:v", "0", "-maxrate", "12M", "-bufsize", "24M",
        "-profile:v", "high", "-no-scenecut", "1", "-forced-idr", "1", "-g", gop];
    case "h264_qsv":
      return ["-c:v", "h264_qsv", "-preset", "faster", "-global_quality", "23", "-profile:v", "high", "-g", gop];
    case "h264_amf":
      return ["-c:v", "h264_amf", "-quality", "speed", "-rc", "cqp", "-qp_i", "22", "-qp_p", "24", "-profile:v", "high", "-g", gop];
    default:
      return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-maxrate", "12M", "-bufsize", "24M", "-profile:v", "high",
        "-sc_threshold", "0", "-g", gop];
  }
}

// ---- the remote ------------------------------------------------------------------------------------------

class VaultRemote extends EventEmitter {
  /**
   * @param {object} o
   * @param {object} o.provider  { available(): bool, generation(): string, list(): Promise<item[]>,
   *                              openVideo(id): Promise<{reader, meta}>, readThumb(id): Promise<Buffer|null>,
   *                              readSubtitle(id, index): Promise<{buffer}> }
   * @param {string} o.ffmpegPath
   * @param {() => Promise<string>} [o.pickH264]  encoder name for the transcode (h264_nvenc, ..., libx264)
   * @param {string} o.tmpRoot   folder for the encrypted transcode segments (wiped on start / stop / lock)
   */
  constructor(o) {
    super();
    this.provider = o.provider;
    this.ffmpegPath = o.ffmpegPath;
    this.pickH264 = o.pickH264 || (async () => "libx264");
    this.tmpRoot = o.tmpRoot;
    this.log = o.log || (() => {});
    this.key = randomHex(16);
    this.generation = null;
    this.sessions = new Map(); // item id -> TranscodeSession
    this.sources = new Map(); // one-off token -> item id (127.0.0.1 source server)
    this.indexCache = new Map(); // item id -> Promise<fragment index|null>
    this.sourceServer = null;
    this.sourceListening = null;
    this.changeTimer = null;
    this.idleTimer = setInterval(() => this._reapIdle(), 15000);
    if (this.idleTimer.unref) this.idleTimer.unref();
    fs.rmSync(this.tmpRoot, { recursive: true, force: true });
  }

  /** Called on every vault state change: a new generation (lock / unlock / other folder) revokes all links. */
  sync() {
    const available = this.provider.available();
    const generation = available ? this.provider.generation() : null;
    if (generation !== this.generation) {
      this.generation = generation;
      this.revoke();
    }
    clearTimeout(this.changeTimer);
    this.changeTimer = setTimeout(() => this.emit("changed", { available }), 300);
    if (this.changeTimer.unref) this.changeTimer.unref();
  }

  revoke() {
    this.key = randomHex(16);
    for (const session of this.sessions.values()) session.stop();
    this.sessions.clear();
    this.sources.clear();
    this.indexCache.clear();
  }

  stop() {
    this.revoke();
    clearInterval(this.idleTimer);
    if (this.sourceServer) {
      this.sourceServer.close();
      this.sourceServer = null;
      this.sourceListening = null;
    }
    fs.rmSync(this.tmpRoot, { recursive: true, force: true });
  }

  _reapIdle() {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (now - session.lastAccess > TX_IDLE_MS) {
        session.stop();
        this.sessions.delete(id);
      }
    }
  }

  /** GET /api/vault (device token checked by the caller). */
  async listForClient() {
    if (!this.provider.available()) {
      const canUnlock = this.canUnlock();
      // 1.11: the kind of PIN (how many cells, or a text field) and whether the 6-digit code follows.
      const unlock = canUnlock && typeof this.provider.unlockInfo === "function" ? this.provider.unlockInfo() : null;
      return { available: false, items: [], canUnlock, unlock };
    }
    const base = `/api/vault/${this.key}`;
    const items = (await this.provider.list()).filter((item) => !item.broken).map((item) => {
      const { direct, fragmented } = directInfo(item);
      const id = item.id;
      return {
        id,
        title: item.title,
        group: item.group || "",
        size: item.size,
        duration: item.duration,
        width: item.width,
        height: item.height,
        videoCodec: item.videoCodec,
        format: item.format,
        addedAt: item.addedAt,
        codecs: codecString({ videoCodec: item.videoCodec, width: item.width, height: item.height, tenBit: item.tenBit }),
        direct,
        fragmented,
        thumbUrl: item.hasThumb ? `${base}/thumb/${id}.jpg${item.thumbAt ? `?v=${item.thumbAt}` : ""}` : null,
        directUrl: direct ? `${base}/media/${id}.mp4` : null,
        hlsUrl: direct && fragmented ? `${base}/hls/${id}/index.m3u8` : null,
        txUrl: `${base}/tx/${id}/index.m3u8`,
        subtitles: (item.subtitles || []).map((s) => ({ index: s.index, name: s.name, url: `${base}/sub/${id}/${s.index}.vtt` })),
        resume: item.resume || null,
        watched: Boolean(item.watched)
      };
    });
    // Folder description / cover (A3). An image cover travels as a data: URL; an item cover is that item's thumb.
    let folders = {};
    if (typeof this.provider.folders === "function") {
      try {
        for (const [name, f] of Object.entries((await this.provider.folders()) || {})) {
          const coverItem = f.cover && f.cover.kind === "item" ? items.find((i) => i.id === f.cover.itemId) : null;
          folders[name] = { desc: f.desc || "", coverUrl: f.image || (coverItem && coverItem.thumbUrl) || null };
        }
      } catch {
        folders = {};
      }
    }
    const canLock = typeof this.provider.canLock === "function" ? Boolean(this.provider.canLock()) : false;
    return { available: true, items, folders, canLock };
  }

  /** Position saved from the phone ("Vị trí đang xem tự lưu về máy tính"); watched=true at the end. */
  async saveResume(id, position, watched) {
    if (!this.provider.available() || typeof this.provider.saveResume !== "function") return { ok: false, code: "locked" };
    if (!ID_RE.test(String(id || ""))) return { ok: false, code: "bad-id" };
    const seconds = Number(position);
    await this.provider.saveResume(id, Number.isFinite(seconds) && seconds > 0 ? seconds : null, typeof watched === "boolean" ? watched : undefined);
    return { ok: true };
  }

  /** The vault has a PIN, is locked, and the PC lets the iPhone type it ("Cho phép mở khoá từ iPhone"). */
  canUnlock() {
    return typeof this.provider.canUnlock === "function" && typeof this.provider.unlock === "function" && Boolean(this.provider.canUnlock());
  }

  /**
   * PIN typed on the phone (HTTPS only, checked by the caller). Same check and the same wrong-PIN wait as on the PC:
   * the provider runs it through the PC's limiter. Never says more than wrong / wait. With the 6-digit code on, a
   * right PIN answers { ok: true, needCode: true } and the Kho opens after unlockCode().
   */
  async unlock(pin, info = {}) {
    if (!this.canUnlock()) return { ok: false, code: "no-unlock" };
    const text = String(pin == null ? "" : pin);
    if (!text || text.length > 128) return { ok: false, code: "bad-pin" };
    try {
      const r = await this.provider.unlock(text, info);
      return r && r.needCode ? { ok: true, needCode: true } : { ok: true };
    } catch (error) {
      return unlockFailure(error);
    }
  }

  /** The 6-digit code after a right PIN on the phone (within 3 minutes of it). */
  async unlockCode(code, info = {}) {
    if (!this.canUnlock() || typeof this.provider.unlockCode !== "function") return { ok: false, code: "no-unlock" };
    const digits = String(code == null ? "" : code).replace(/[\s-]+/g, "");
    if (!/^\d{6}$/.test(digits)) return { ok: false, code: "bad-code" };
    try {
      await this.provider.unlockCode(digits, info);
      return { ok: true };
    } catch (error) {
      return unlockFailure(error);
    }
  }

  /** "Khoá" on the phone locks the vault on the PC (only when it has a PIN). */
  lock() {
    if (!this.provider.available() || typeof this.provider.lock !== "function" || !(this.provider.canLock && this.provider.canLock())) return { ok: false, code: "no-lock" };
    this.provider.lock();
    return { ok: true };
  }

  /** GET/HEAD /api/vault/:key/<rest>. Returns false when the route is not ours. */
  async handle(req, res, key, rest, { onData } = {}) {
    if (!KEY_RE.test(String(key)) || key !== this.key || !this.provider.available()) {
      res.writeHead(403, { "Cache-Control": "no-store" });
      res.end("Kho riêng đã khoá hoặc liên kết đã hết hạn.");
      return true;
    }
    const parts = String(rest || "").split("/").filter(Boolean);
    const [kind, idPart, file] = parts;
    const id = String(idPart || "").replace(/\.(mp4|jpg)$/, "");
    if (!ID_RE.test(id)) {
      res.writeHead(404).end();
      return true;
    }
    try {
      if (kind === "thumb") {
        const jpg = await this.provider.readThumb(id);
        if (!jpg) return res.writeHead(404).end(), true;
        res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store", "Content-Length": jpg.length });
        res.end(jpg);
        return true;
      }
      if (kind === "media") {
        await sendVideoRange(req, res, () => this.provider.openVideo(id), { onData: (n) => { this._touch(); if (onData) onData(n); } });
        return true;
      }
      if (kind === "hls" && file === "index.m3u8") {
        const index = await this._fragmentIndex(id);
        if (!index) return res.writeHead(404).end(), true;
        const item = await this._item(id);
        const { text } = hls.buildPlaylist(index, { uri: `/api/vault/${this.key}/media/${id}.mp4`, fallbackDuration: item ? item.duration : 0 });
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store" });
        res.end(text);
        return true;
      }
      if (kind === "sub") {
        const index = Number(String(file || "").replace(/\.vtt$/, ""));
        const { buffer } = await this.provider.readSubtitle(id, index);
        const vtt = Buffer.from(hls.toWebVtt(buffer.toString("utf8")), "utf8");
        res.writeHead(200, { "Content-Type": "text/vtt; charset=utf-8", "Cache-Control": "no-store", "Content-Length": vtt.length });
        res.end(vtt);
        return true;
      }
      if (kind === "tx") return await this._handleTranscode(req, res, id, file);
      res.writeHead(404).end();
      return true;
    } catch (error) {
      if (!res.headersSent) {
        const status = error && error.code === "not-found" ? 404 : error && error.code === "locked" ? 403 : 500;
        if (status === 500) this.log("warn", `vault remote ${kind} failed: ${error && error.message}`);
        res.writeHead(status).end();
      } else {
        res.destroy();
      }
      return true;
    }
  }

  _touch() {
    if (this.provider.touch) this.provider.touch();
  }

  async _item(id) {
    return (await this.provider.list()).find((item) => item.id === id) || null;
  }

  _fragmentIndex(id) {
    if (!this.indexCache.has(id)) {
      const promise = (async () => {
        const { reader } = await this.provider.openVideo(id);
        try {
          return await hls.readFragmentIndex((offset, length) => vc.readRange(reader, offset, length), reader.size);
        } finally {
          await reader.close();
        }
      })().catch(() => null);
      this.indexCache.set(id, promise);
    }
    return this.indexCache.get(id);
  }

  async _handleTranscode(req, res, id, file) {
    let session = this.sessions.get(id);
    if (file === "index.m3u8") {
      if (!session || session.state === "error" || session.state === "stopped") {
        const item = await this._item(id);
        if (!item) return res.writeHead(404).end(), true;
        // One transcode at a time: the phone plays one video.
        for (const [otherId, other] of this.sessions) {
          other.stop();
          this.sessions.delete(otherId);
        }
        session = new TranscodeSession(this, item, await this.pickH264());
        this.sessions.set(id, session);
        await session.start();
      }
      session.lastAccess = Date.now();
      await session.waitReady();
      if (session.state === "error" || !session.init) {
        res.writeHead(500, { "Cache-Control": "no-store" });
        res.end("Không chuyển được video này.");
        return true;
      }
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store" });
      res.end(session.playlist());
      return true;
    }
    if (!session || session.state === "stopped") return res.writeHead(404).end(), true;
    session.lastAccess = Date.now();
    if (file === "init.mp4") {
      if (!session.init) return res.writeHead(404).end(), true;
      res.writeHead(200, { "Content-Type": "video/mp4", "Cache-Control": "no-store", "Content-Length": session.init.length });
      res.end(session.init);
      return true;
    }
    const match = /^seg-(\d+)\.m4s$/.exec(String(file || ""));
    if (!match) return res.writeHead(404).end(), true;
    const data = await session.segment(Number(match[1]));
    this._touch();
    if (!data) return res.writeHead(404).end(), true;
    res.writeHead(200, { "Content-Type": "video/iso.segment", "Cache-Control": "no-store", "Content-Length": data.length });
    res.end(data);
    return true;
  }

  /** 127.0.0.1-only server FFmpeg reads the decrypted source from (one-off token per transcode). */
  _sourcePort() {
    if (this.sourceListening) return this.sourceListening;
    this.sourceServer = http.createServer((req, res) => {
      const remote = req.socket.remoteAddress || "";
      if (!/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remote)) return res.writeHead(403).end();
      const token = String(req.url || "").replace(/^\/+/, "").split("?")[0];
      const id = this.sources.get(token);
      if (!id || !this.provider.available()) return res.writeHead(404).end();
      sendVideoRange(req, res, () => this.provider.openVideo(id), { contentType: "application/octet-stream" }).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    this.sourceListening = new Promise((resolve, reject) => {
      this.sourceServer.once("error", reject);
      this.sourceServer.listen(0, "127.0.0.1", () => resolve(this.sourceServer.address().port));
    });
    return this.sourceListening;
  }
}

const UNLOCK_CODES = new Set(["wrong-pin", "wait", "bad-pin", "wrong-code", "bad-code", "clock", "code-used", "code-expired"]);

/** What the phone may hear about a failed PIN / code: the kind, the wait, the clock drift. */
function unlockFailure(error) {
  const code = error && UNLOCK_CODES.has(error.code) ? error.code : "failed";
  const out = { ok: false, code, waitMs: (error && error.waitMs) || 0 };
  if (code === "clock") out.driftMin = (error && error.driftMin) || 0;
  return out;
}

module.exports = { VaultRemote, parseRange, sendVideoRange, directInfo, BoxSplitter, moofTime, h264Args };
