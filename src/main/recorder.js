"use strict";
// "Ghi từ trình phát" (record from the page's own player), storage + rebuild. For the few pages that hide their video
// (encrypted playlist, pieces disguised as images...), page-recorder.js runs the page in a hidden window and streams
// here what the page's players append to MediaSource: per SourceBuffer an init segment, then media fragments.
// Several players may feed one recording (each covering a part of the video). This module stores everything per
// track, then rebuilds one clean file per track: fragments of the main quality in time order, players' time lines
// aligned on the fragments they both have, duplicates dropped, holes reported. FFmpeg copies the tracks into one
// file (no re-encode). An add-on: the normal download queue never comes here.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { segmentKind, parseInit, parseMedia, initSignature, mediaHash, shiftTfdt } = require("./fmp4");

const MAX_TRACKS = 4;
const GAP_SEC = 1; // a hole longer than this between fragments is reported
const OVERLAP_SEC = 0.05; // fragments may overlap this much (audio frame rounding)

function codedError(message, status) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/** Total seconds covered by [start, end) intervals. */
function coveredSeconds(intervals) {
  const list = intervals.filter((x) => x[1] > x[0]).sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = null;
  let curEnd = null;
  for (const [a, b] of list) {
    if (curEnd === null || a > curEnd) {
      if (curEnd !== null) total += curEnd - curStart;
      curStart = a;
      curEnd = b;
    } else if (b > curEnd) {
      curEnd = b;
    }
  }
  if (curEnd !== null) total += curEnd - curStart;
  return total;
}

function createRecorder({ baseDir, ffmpegPath = "", logger = console } = {}) {
  const sessions = new Map();

  /** Removes what an earlier app run left behind (sessions live in memory only). */
  function sweep() {
    try { fs.rmSync(baseDir, { recursive: true, force: true }); } catch (e) { logger.warn && logger.warn(`[recorder] sweep: ${e.message}`); }
  }

  function start(meta = {}) {
    const id = String(meta.id || crypto.randomUUID());
    const dir = path.join(baseDir, id);
    fs.mkdirSync(dir, { recursive: true });
    sessions.set(id, {
      id, dir, meta, tracks: new Map(), bytes: 0, chunks: 0, createdAt: Date.now(), lastSeen: Date.now(),
      state: "recording", drm: false, chain: Promise.resolve(),
    });
    return { id };
  }

  function get(id) {
    const s = sessions.get(String(id || ""));
    if (!s) throw codedError("Bản ghi này không còn", 410);
    return s;
  }

  function trackOf(s, key, mime) {
    let t = s.tracks.get(key);
    if (!t) {
      if (s.tracks.size >= MAX_TRACKS) throw codedError("Quá nhiều luồng", 400);
      t = { key, n: s.tracks.size, mime: "", epochs: [], current: new Map() };
      s.tracks.set(key, t);
    }
    if (mime && !t.mime) t.mime = String(mime).slice(0, 200);
    return t;
  }

  async function storeChunk(s, { track, player, mime, seq, tso = 0 }, buf) {
    const t = trackOf(s, String(track ?? "0").slice(0, 20), mime);
    const who = String(player ?? "0").slice(0, 80);
    const kind = segmentKind(buf);
    if (kind === "init" || kind === "webm-init") {
      // Same codec + config = same "epoch", whichever player sent it; a quality switch starts another epoch.
      const sig = kind === "init" ? initSignature(buf) : crypto.createHash("sha1").update(buf).digest("hex");
      let e = t.epochs.find((x) => x.sig === sig);
      if (!e) {
        const idx = t.epochs.length;
        e = {
          sig, idx, webm: kind === "webm-init", items: [], bytes: 0,
          info: kind === "init" ? parseInit(buf) : { timescale: 0, handler: "", defaultDuration: 0, encrypted: false },
          initFile: path.join(s.dir, `t${t.n}-e${idx}.init`), dataFile: path.join(s.dir, `t${t.n}-e${idx}.data`),
        };
        await fs.promises.writeFile(e.initFile, buf);
        t.epochs.push(e);
        if (e.info.encrypted) s.drm = true;
      }
      t.current.set(who, e);
      return;
    }
    const e = t.current.get(who);
    if (!e) return; // media before this player's init: unusable on its own
    const off = e.bytes;
    await fs.promises.appendFile(e.dataFile, buf);
    e.bytes += buf.length;
    const m = e.webm ? null : parseMedia(buf, e.info.defaultDuration);
    // start = where the player shows it (media time + the SourceBuffer's timestampOffset); tsoUnits undoes it.
    const tsoUnits = m && e.info.timescale && Number.isFinite(Number(tso)) ? Math.round(Number(tso) * e.info.timescale) : 0;
    e.items.push({
      off, len: buf.length, start: m ? m.start + tsoUnits : null, tsoUnits, dur: m ? m.duration : 0, player: who,
      hash: e.webm ? "" : mediaHash(buf), seq: Number.isFinite(Number(seq)) ? Number(seq) : s.chunks,
    });
    s.bytes += buf.length;
    s.chunks += 1;
  }

  /** Adds one appended buffer. Chunks of a session are written strictly in arrival order. */
  function addChunk(id, meta, buf) {
    const s = get(id);
    if (s.state !== "recording") throw codedError("Bản ghi đã dừng", 410);
    s.lastSeen = Date.now();
    const run = s.chain.then(() => storeChunk(s, { seq: s.chunks, ...(meta || {}) }, buf));
    s.chain = run.catch((e) => { logger.warn && logger.warn(`[recorder] chunk: ${e.message}`); });
    return run.then(() => ({ bytes: s.bytes, chunks: s.chunks, drm: s.drm }));
  }

  function touch(id) {
    const s = sessions.get(String(id || ""));
    if (s) s.lastSeen = Date.now();
  }

  function info(id) {
    const s = sessions.get(String(id || ""));
    return s ? { state: s.state, bytes: s.bytes, chunks: s.chunks, lastSeen: s.lastSeen, drm: s.drm, tracks: s.tracks.size } : null;
  }

  /** [start, end) seconds recorded so far on the video track (any quality, any player; mainOnly = the quality
   *  holding the most data, the one the rebuild keeps). */
  function spans(id, mainOnly = false) {
    const s = sessions.get(String(id || ""));
    if (!s) return [];
    const tracks = [...s.tracks.values()];
    const t = tracks.find((x) => x.epochs.some((e) => e.info.handler === "vide")) || tracks.find((x) => /^video\//i.test(x.mime)) || tracks[0];
    if (!t) return [];
    const out = [];
    const main = t.epochs.filter((e) => e.items.length).sort((a, b) => b.bytes - a.bytes)[0];
    for (const e of mainOnly ? (main ? [main] : []) : t.epochs) {
      const ts = e.info.timescale;
      if (!ts) continue;
      for (const it of e.items) if (it.start !== null) out.push([it.start / ts, (it.start + it.dur) / ts]);
    }
    return out;
  }

  /** Seconds of video recorded so far, for the progress bar. */
  function covered(id) { return coveredSeconds(spans(id)); }

  /** Parts of [0, duration) not recorded yet in the main quality, longer than minSec. */
  function holes(id, duration, minSec = 2) {
    const list = spans(id, true).sort((a, b) => a[0] - b[0]);
    const out = [];
    let at = 0;
    for (const [a, b] of list) {
      if (a - at > minSec) out.push([at, a]);
      if (b > at) at = b;
    }
    if (duration - at > minSec) out.push([at, duration]);
    return out;
  }

  const rank = (t) => (t.handler === "vide" || /^video\//i.test(t.mime) ? 0 : 1);

  /**
   * Players do not always agree on time stamps (each one anchors its time line where it started), so each
   * player's fragments are moved onto the time line of the players before it, using a fragment both have.
   * -> Map(player -> { shift (timescale units), found })
   */
  function alignPlayers(items) {
    const groups = new Map();
    for (const it of items) {
      if (!groups.has(it.player)) groups.set(it.player, []);
      groups.get(it.player).push(it);
    }
    const ordered = [...groups.entries()].sort((a, b) => Math.min(...a[1].map((i) => i.start)) - Math.min(...b[1].map((i) => i.start)));
    const known = new Map(); // media hash -> aligned start
    const shifts = new Map();
    for (const [player, list] of ordered) {
      let shift = 0;
      let found = false;
      if (known.size) {
        for (const it of list.slice().sort((a, b) => a.start - b.start)) {
          if (it.hash && known.has(it.hash)) { shift = it.start - known.get(it.hash); found = true; break; }
        }
      }
      shifts.set(player, { shift, found });
      for (const it of list) if (it.hash && !known.has(it.hash)) known.set(it.hash, it.start - shift);
    }
    return shifts;
  }

  /** One clean file per track: the epoch (init) holding the most media, its fragments in time order. */
  async function assemble(s) {
    // 1) main epoch + per-player time shifts for every track
    const plans = [];
    for (const t of s.tracks.values()) {
      const withMedia = t.epochs.filter((e) => e.items.length);
      if (!withMedia.length) continue;
      const e = withMedia.slice().sort((a, b) => b.bytes - a.bytes)[0];
      const ts = e.info.timescale || 0;
      const timed = !e.webm && ts > 0 && e.items.every((i) => i.start !== null);
      plans.push({ t, e, ts, timed, withMedia, shifts: timed ? alignPlayers(e.items) : new Map() });
    }
    // 2) a player whose track found no common fragment borrows the shift (in seconds) of its other track
    for (const p of plans) {
      for (const [player, sh] of p.shifts) {
        if (sh.found) continue;
        const other = plans.find((q) => q !== p && q.shifts.get(player) && q.shifts.get(player).found);
        if (other) p.shifts.set(player, { shift: Math.round((other.shifts.get(player).shift / other.ts) * p.ts), found: true });
      }
    }
    // 3) nothing may start before 0 once moved onto the player's time line: one common lift for every track
    let lowest = 0;
    for (const p of plans) {
      if (!p.timed) continue;
      for (const it of p.e.items) lowest = Math.min(lowest, (it.start - (p.shifts.get(it.player) || { shift: 0 }).shift) / p.ts);
    }
    // 4) order, drop duplicates, note holes, write
    const out = [];
    for (const { t, e, ts, timed, withMedia, shifts } of plans) {
      const lift = timed ? Math.round(-lowest * ts) : 0;
      let items = e.items.map((it) => ({ ...it, shift: timed ? (shifts.get(it.player) || { shift: 0 }).shift - lift : 0 }));
      const gaps = [];
      let first = null;
      let end = null;
      const dropped = { dupes: 0, overlaps: 0 };
      const total = items.length;
      if (timed) {
        for (const it of items) it.at = it.start - it.shift;
        // Time order; on equal starts the later append wins (a re-fetch after a seek carries the same data).
        items.sort((a, b) => a.at - b.at || b.seq - a.seq);
        const kept = [];
        const seen = new Set();
        for (const it of items) {
          if (it.hash && seen.has(it.hash)) { dropped.dupes += 1; continue; } // the same fragment from another player
          if (kept.length && it.at < end - OVERLAP_SEC * ts) { dropped.overlaps += 1; continue; } // already have this time range
          if (kept.length && it.at > end + GAP_SEC * ts) gaps.push({ from: end / ts, to: it.at / ts });
          if (first === null) first = it.at;
          if (it.hash) seen.add(it.hash);
          kept.push(it);
          end = it.at + (it.dur || 0);
        }
        items = kept;
      } else {
        items.sort((a, b) => a.seq - b.seq);
      }
      const file = path.join(s.dir, `track${t.n}.${e.webm ? "webm" : "mp4"}`);
      const fh = await fs.promises.open(file, "w");
      const src = await fs.promises.open(e.dataFile, "r");
      try {
        await fh.write(await fs.promises.readFile(e.initFile));
        for (const it of items) {
          const chunk = Buffer.allocUnsafe(it.len);
          await src.read(chunk, 0, it.len, it.off);
          // the tfdt written = it.at: undo the player's timestampOffset and the alignment shift in one move
          const delta = timed ? it.shift - (it.tsoUnits || 0) : 0;
          await fh.write(delta ? shiftTfdt(chunk, delta) : chunk);
        }
      } finally {
        await src.close();
        await fh.close();
      }
      out.push({
        n: t.n, file, mime: t.mime, webm: e.webm, handler: e.info.handler,
        start: ts && first !== null ? first / ts : null, end: ts && end !== null ? end / ts : null,
        gaps, otherQualities: withMedia.length - 1, fragments: items.length,
        summary: { received: total, kept: items.length, ...dropped, players: new Set(e.items.map((i) => i.player)).size, qualities: withMedia.length },
      });
    }
    // Video first, then audio: the output keeps that order.
    return out.sort((a, b) => rank(a) - rank(b));
  }

  function runFfmpeg(args) {
    return new Promise((resolve, reject) => {
      if (!ffmpegPath) { reject(new Error("Thiếu ffmpeg")); return; }
      let err = "";
      const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      child.stderr.on("data", (d) => { err = (err + d.toString()).slice(-4000); });
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${err.trim().split(/\r?\n/).slice(-3).join(" | ")}`))));
    });
  }

  /**
   * Stops taking chunks, rebuilds the tracks and copies them into `output` (its extension is changed to .mkv
   * when a track is WebM). -> { output, durationSec, bytes, gaps, otherQualities, tracks }
   */
  async function finish(id, { output, duration = 0 } = {}) {
    const s = get(id);
    if (s.state !== "recording") throw codedError("Bản ghi đã dừng", 410);
    s.state = "finishing";
    try {
      await s.chain;
      if (s.drm) throw codedError("Video có DRM: phần ghi được không xem được", 422);
      const tracks = await assemble(s);
      if (!tracks.length) throw codedError("Chưa ghi được gì từ trình phát của trang", 422);
      let target = String(output || path.join(s.dir, "recording.mp4"));
      if (tracks.some((t) => t.webm)) target = target.replace(/\.[^.\\/]+$/, "") + ".mkv";
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const args = ["-hide_banner", "-loglevel", "error", "-y"];
      for (const t of tracks) args.push("-i", t.file);
      tracks.forEach((_, i) => args.push("-map", String(i)));
      // -copyts: keep each track's own time stamps, so a track that misses its first pieces starts later instead of
      // being pulled forward out of sync; make_zero then moves everything back by one common amount.
      args.push("-c", "copy", "-copyts", "-avoid_negative_ts", "make_zero");
      if (/\.mp4$/i.test(target)) args.push("-movflags", "+faststart");
      args.push(target);
      try {
        await runFfmpeg(args);
      } catch (e) {
        fs.rmSync(target, { force: true }); // never leave a half-written file in the download folder
        throw e;
      }
      const starts = tracks.map((t) => t.start).filter((v) => v !== null);
      const ends = tracks.map((t) => t.end).filter((v) => v !== null);
      const durationSec = starts.length && ends.length ? Math.max(0, Math.max(...ends) - Math.min(...starts)) : 0;
      const gaps = [];
      for (const t of tracks.filter((x) => rank(x) === 0)) {
        const from = duration > 0 ? 0 : Math.min(...starts);
        const to = duration > 0 ? duration : Math.max(...ends);
        if (t.start !== null && t.start - from > GAP_SEC) gaps.push({ from, to: t.start });
        gaps.push(...t.gaps);
        if (t.end !== null && to - t.end > GAP_SEC) gaps.push({ from: t.end, to });
      }
      const result = {
        output: target, durationSec, bytes: fs.statSync(target).size, gaps,
        otherQualities: Math.max(0, ...tracks.map((t) => t.otherQualities)),
        tracks: tracks.map((t) => ({ mime: t.mime, handler: t.handler, fragments: t.fragments, start: t.start, end: t.end, summary: t.summary })),
      };
      s.state = "done";
      return result;
    } catch (e) {
      s.state = "failed";
      throw e;
    } finally {
      sessions.delete(s.id);
      await fs.promises.rm(s.dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  function cancel(id) {
    const s = sessions.get(String(id || ""));
    if (!s) return false;
    s.state = "canceled";
    sessions.delete(s.id);
    s.chain.finally(() => fs.promises.rm(s.dir, { recursive: true, force: true }).catch(() => {}));
    return true;
  }

  /** Sessions with no chunk for `ms`. */
  function stale(ms) {
    const now = Date.now();
    return [...sessions.values()].filter((s) => s.state === "recording" && now - s.lastSeen > ms).map((s) => s.id);
  }

  return {
    sweep, start, addChunk, touch, info, covered, holes, finish, cancel, stale,
    _assemble: async (id) => { const s = get(id); await s.chain; return assemble(s); },
  };
}

module.exports = { createRecorder, coveredSeconds };
