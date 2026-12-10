// Playing a library video on the TV when the TV cannot decode it as is (TV1, plan of 10/12):
//   audio only   DTS / TrueHD the TV's speaker does not take -> picture copied untouched, sound to AC-3 (5.1 kept)
//   picture      Dolby Vision 5, AVI/WMV and other old codecs  -> HEVC on the GPU (NVENC, else QSV/AMF, else H.264)
// The stream is MPEG-TS from a start time the TV asks for: seeking on the TV asks for a new stream from there, so the
// PC only ever converts from where the person is watching. One stream per device; it stops when the TV disconnects.
// With the picture copied, a stream can only start on a keyframe: GET .../start?t= tells the TV which one (the TV
// shows times as start + player position, and offsets its subtitles by the same start).
"use strict";

const { spawn, execFile } = require("child_process");

const AC3_RATE = "640k";

/** Keyframe times (seconds) of the first video stream between from and to. */
function keyframesBetween(ffprobePath, filePath, from, to) {
  return new Promise((resolve) => {
    const interval = `${Math.max(0, from).toFixed(3)}%${Math.max(0, to).toFixed(3)}`;
    execFile(ffprobePath, ["-v", "error", "-select_streams", "v:0", "-read_intervals", interval,
      "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", filePath],
    { windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error) return resolve([]);
      const times = [];
      for (const line of String(stdout).split(/\r?\n/)) {
        const [pts, flags] = line.split(",");
        const t = Number(pts);
        if (Number.isFinite(t) && String(flags || "").startsWith("K")) times.push(t);
      }
      resolve(times.sort((a, b) => a - b));
    });
  });
}

class TvStreamer {
  /**
   * @param {object} o
   * @param {string} o.ffmpegPath
   * @param {string} o.ffprobePath
   * @param {() => Promise<{hevc: ?{name: string}, h264: ?{name: string}}>} o.encoders   vault-encode detectEncoders
   */
  constructor({ ffmpegPath, ffprobePath, encoders, log = () => {} }) {
    Object.assign(this, { ffmpegPath, ffprobePath, encoders, log });
    this.sessions = new Map(); // deviceId -> { child, res }
  }

  /** Where a stream asked for at t really starts: t when the picture is converted, else the keyframe at or before t. */
  async startFor(filePath, t, { copyVideo }) {
    const want = Math.max(0, Number(t) || 0);
    if (!copyVideo || want < 0.5) return copyVideo ? 0 : want;
    for (const back of [20, 90]) {
      const times = (await keyframesBetween(this.ffprobePath, filePath, want - back, want + 0.05)).filter((x) => x <= want + 0.001);
      if (times.length) return times[times.length - 1];
    }
    return want; // no keyframe found nearby: FFmpeg starts at the one before anyway
  }

  async videoArgs(info, quality) {
    const found = await this.encoders().catch(() => ({}));
    const hdr = info && info.video ? info.video.hdr : "";
    // TV Settings › "Khi PC phải chuyển mã": Tự động (up to 4K), 1080p ("saver"), 720p.
    const q = quality === "720" ? { h: 720, cq: "28", maxrate: "4M", buf: "8M", amf: "3M", h264: "4M" }
      : quality === "saver" ? { h: 1080, cq: "26", maxrate: "8M", buf: "16M", amf: "5M", h264: "6M" }
        : { h: 2160, cq: "22", maxrate: "25M", buf: "50M", amf: "15M", h264: "16M" };
    const capped = q.h < 2160;
    const scale = capped || !(info && info.video && info.video.height > 1080) ? ["-vf", `scale=-2:'min(${q.h},ih)':flags=bicubic`] : [];
    const hevc = found.hevc && found.hevc.name !== "libx265" ? found.hevc.name : "";
    const tenBit = Boolean(hdr) && hevc === "hevc_nvenc";
    const color = tenBit ? ["-color_primaries", "bt2020", "-color_trc", hdr === "hlg" ? "arib-std-b67" : "smpte2084", "-colorspace", "bt2020nc"] : [];
    const maxrate = q.maxrate;
    switch (hevc) {
      case "hevc_nvenc":
        return [...scale, "-c:v", "hevc_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "vbr", "-cq", q.cq, "-b:v", "0",
          "-maxrate", maxrate, "-bufsize", q.buf, "-pix_fmt", tenBit ? "p010le" : "yuv420p", "-profile:v", tenBit ? "main10" : "main", "-g", "120", ...color];
      case "hevc_qsv":
        return [...scale, "-c:v", "hevc_qsv", "-preset", "faster", "-global_quality", q.cq, "-maxrate", maxrate, "-pix_fmt", "nv12", "-g", "120"];
      case "hevc_amf":
        return [...scale, "-c:v", "hevc_amf", "-quality", "speed", "-rc", "vbr_peak", "-b:v", q.amf, "-maxrate", maxrate, "-pix_fmt", "nv12", "-g", "120"];
      default: {
        // No GPU HEVC: H.264, which the TV decodes up to 4K30; on the CPU only at 1080p (or the lower cap) to keep up in real time.
        const h264 = found.h264 ? found.h264.name : "libx264";
        if (h264 === "libx264") return ["-vf", `scale=-2:'min(${Math.min(1080, q.h)},ih)':flags=bicubic`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-maxrate", capped && q.h < 1080 ? "5M" : "10M", "-bufsize", "20M", "-pix_fmt", "yuv420p", "-g", "120"];
        return [...scale, "-c:v", h264, "-b:v", q.h264, "-maxrate", maxrate, "-pix_fmt", "yuv420p", "-g", "120"];
      }
    }
  }

  /**
   * Streams MPEG-TS to res.
   * @param {object} o
   * @param {string} o.deviceId
   * @param {string} o.filePath
   * @param {object} o.info        library-index probe result
   * @param {number} o.start       seconds (from startFor)
   * @param {boolean} o.copyVideo  picture untouched (true) or converted
   * @param {boolean} o.copyAudio  sound untouched (true) or AC-3
   * @param {number} o.audioIndex  audio track (0-based among audio streams)
   * @param {string} o.quality     "auto" (up to 4K) | "saver" (1080p) | "720"
   */
  async stream(req, res, { deviceId, filePath, info, start, copyVideo, copyAudio, audioIndex = 0, quality = "auto" }) {
    this.stopDevice(deviceId);
    const audio = info && info.audio ? info.audio[audioIndex] : null;
    const channels = audio ? Math.min(6, Math.max(1, audio.channels || 2)) : 2;
    const args = ["-hide_banner", "-nostdin", "-loglevel", "error"];
    if (start > 0) args.push("-ss", start.toFixed(3));
    args.push("-i", filePath, "-map", "0:v:0", "-map", `0:a:${Math.max(0, audioIndex | 0)}?`, "-sn", "-dn", "-map_chapters", "-1", "-map_metadata", "-1");
    args.push(...(copyVideo ? ["-c:v", "copy"] : await this.videoArgs(info, quality)));
    args.push(...(copyAudio ? ["-c:a", "copy"] : ["-c:a", "ac3", "-b:a", AC3_RATE, "-ac", String(channels)]));
    args.push("-max_muxing_queue_size", "4096", "-f", "mpegts", "-muxdelay", "0", "-muxpreload", "0", "pipe:1");

    const child = spawn(this.ffmpegPath, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const session = { child, res };
    this.sessions.set(deviceId, session);
    let errTail = "";
    let sent = false;
    child.stderr.on("data", (d) => { errTail = `${errTail}${d}`.slice(-1500); });
    const gone = () => session.stopped || res.writableEnded || res.destroyed;
    res.on("error", () => {}); // the TV went away mid-write: handled by "close" below
    child.stdout.on("data", (chunk) => {
      // FFmpeg may still hand over buffered data after this stream was replaced by a new seek or the TV left.
      if (gone()) return;
      if (!sent) {
        sent = true;
        res.writeHead(200, { "Content-Type": "video/mp2t", "Cache-Control": "no-store", "X-Visubly-Start": start.toFixed(3) });
      }
      if (!res.write(chunk)) {
        // The TV's buffer is full: stop reading, FFmpeg blocks on its pipe and stops converting until the TV reads.
        child.stdout.pause();
        res.once("drain", () => child.stdout.resume());
      }
    });
    const stop = () => {
      session.stopped = true;
      if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
      if (this.sessions.get(deviceId) === session) this.sessions.delete(deviceId);
    };
    res.on("close", stop);
    child.on("error", (error) => {
      this.log("warn", `TV stream could not start: ${error.message}`);
      if (!sent && !res.headersSent) res.status(500).json({ ok: false, code: "ffmpeg" });
      stop();
    });
    child.on("close", (code) => {
      if (this.sessions.get(deviceId) === session) this.sessions.delete(deviceId);
      if (code && code !== 255 && errTail && !res.destroyed) this.log("warn", `TV stream stopped: ${errTail.trim().slice(-300)}`);
      if (session.stopped || res.destroyed) return;
      if (!sent && !res.headersSent) res.status(500).json({ ok: false, code: "ffmpeg", error: errTail.trim().slice(-200) });
      else if (!res.writableEnded) res.end();
    });
  }

  stopDevice(deviceId) {
    const old = this.sessions.get(deviceId);
    if (!old) return;
    this.sessions.delete(deviceId);
    old.stopped = true;
    if (old.child.exitCode === null && !old.child.killed) old.child.kill("SIGKILL");
    if (!old.res.headersSent) old.res.status(409).end();
    else if (!old.res.writableEnded) old.res.end();
  }

  stopAll() {
    for (const id of [...this.sessions.keys()]) this.stopDevice(id);
  }

  get active() {
    return this.sessions.size;
  }
}

module.exports = { TvStreamer, keyframesBetween };
