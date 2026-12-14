// Nén tiếp sau khi tắt app (R1–R4): where a half-written vault encode can be continued. No Electron: tested by
// scripts/test-vault-resume.js.
//
// vault-encode writes fragmented MP4 (ftyp, moov, then moof+mdat fragments; a new fragment at every video key
// frame, closed GOPs with NVENC). When the app stops, the file just ends somewhere in a fragment. fmp4Cut() walks
// the box headers (never the media data) and returns the last fragment whose moof is whole: every byte before it
// is complete fragments whose pictures all come before its key frame (pts k). vault-encode.encodeResume() then
// copies the picture before k, encodes the rest from the source starting at k and takes the sound from the source
// again, so the result is the same as an encode that never stopped (vault-jobs.js _runImport).
"use strict";

const fs = require("node:fs");
const vc = require("./vault-crypto");

const MIN_KEEP_SEC = 10; // less than this done: start again instead

/** The plain bytes of a half-written output: { size, readAt(pos, len), chunks(start, end), close() }. */
async function openPartial(filePath, fileKey) {
  if (fileKey) {
    // A finished file whose job stopped before the commit reads as a whole file; otherwise only the whole chunks.
    const reader = await vc.EncryptedFileReader.open(filePath, fileKey).catch(() => null) || await vc.EncryptedFileReader.openPartial(filePath, fileKey);
    return wrap(reader);
  }
  return wrap(await vc.PlainFileReader.open(filePath));
}

function wrap(reader) {
  return {
    size: reader.size,
    async readAt(pos, len) {
      const parts = [];
      for await (const piece of reader.chunks(pos, Math.min(reader.size, pos + len) - 1)) parts.push(piece);
      return Buffer.concat(parts);
    },
    chunks: (start, end) => reader.chunks(start, end),
    close: () => reader.close()
  };
}

function boxHeader(buf, pos, limit) {
  if (pos + 8 > limit) return null;
  let size = buf.readUInt32BE(pos);
  const type = buf.toString("latin1", pos + 4, pos + 8);
  let head = 8;
  if (size === 1) {
    if (pos + 16 > limit) return null;
    size = Number(buf.readBigUInt64BE(pos + 8));
    head = 16;
  } else if (size === 0) {
    size = limit - pos;
  }
  if (size < head) return null;
  return { type, size, head };
}

/** Child boxes of buf[start, end): [{ type, start (payload), end }]. */
function children(buf, start, end) {
  const out = [];
  let pos = start;
  while (pos < end) {
    const h = boxHeader(buf, pos, end);
    if (!h || pos + h.size > end) break;
    out.push({ type: h.type, start: pos + h.head, end: pos + h.size });
    pos += h.size;
  }
  return out;
}

const find = (list, type) => list.find((b) => b.type === type);

/** moov -> { [trackId]: { kind: "vide" | "soun" | ..., timescale, defaultDuration, defaultFlags } } */
function parseMoov(buf) {
  const tracks = {};
  const top = children(buf, 0, buf.length);
  const moov = find(top, "moov");
  if (!moov) return tracks;
  const inMoov = children(buf, moov.start, moov.end);
  for (const trak of inMoov.filter((b) => b.type === "trak")) {
    const parts = children(buf, trak.start, trak.end);
    const tkhd = find(parts, "tkhd");
    const mdia = find(parts, "mdia");
    if (!tkhd || !mdia) continue;
    const id = buf.readUInt8(tkhd.start) === 1 ? buf.readUInt32BE(tkhd.start + 20) : buf.readUInt32BE(tkhd.start + 12);
    const inMdia = children(buf, mdia.start, mdia.end);
    const mdhd = find(inMdia, "mdhd");
    const hdlr = find(inMdia, "hdlr");
    if (!mdhd || !hdlr) continue;
    const timescale = buf.readUInt8(mdhd.start) === 1 ? buf.readUInt32BE(mdhd.start + 20) : buf.readUInt32BE(mdhd.start + 12);
    tracks[id] = { kind: buf.toString("latin1", hdlr.start + 8, hdlr.start + 12), timescale, defaultDuration: 0, defaultFlags: 0 };
  }
  const mvex = find(inMoov, "mvex");
  if (mvex) {
    for (const trex of children(buf, mvex.start, mvex.end).filter((b) => b.type === "trex")) {
      const id = buf.readUInt32BE(trex.start + 4);
      if (!tracks[id]) continue;
      tracks[id].defaultDuration = buf.readUInt32BE(trex.start + 12);
      tracks[id].defaultFlags = buf.readUInt32BE(trex.start + 20);
    }
  }
  return tracks;
}

/** A moof -> per track: { trackId, decodeTime, firstCts, firstFlags, samples }. */
function parseMoof(buf, tracks) {
  const out = [];
  for (const traf of children(buf, 0, buf.length).filter((b) => b.type === "moof").flatMap((m) => children(buf, m.start, m.end)).filter((b) => b.type === "traf")) {
    const parts = children(buf, traf.start, traf.end);
    const tfhd = find(parts, "tfhd");
    if (!tfhd) continue;
    const tfFlags = buf.readUInt32BE(tfhd.start) & 0xffffff;
    const trackId = buf.readUInt32BE(tfhd.start + 4);
    let p = tfhd.start + 8;
    if (tfFlags & 0x1) p += 8;
    if (tfFlags & 0x2) p += 4;
    if (tfFlags & 0x8) p += 4;
    if (tfFlags & 0x10) p += 4;
    const defaultFlags = tfFlags & 0x20 ? buf.readUInt32BE(p) : (tracks[trackId] && tracks[trackId].defaultFlags) || 0;
    const tfdt = find(parts, "tfdt");
    const decodeTime = tfdt ? (buf.readUInt8(tfdt.start) === 1 ? Number(buf.readBigUInt64BE(tfdt.start + 4)) : buf.readUInt32BE(tfdt.start + 4)) : null;
    const trun = find(parts, "trun");
    if (!trun || decodeTime === null) continue;
    const version = buf.readUInt8(trun.start);
    const flags = buf.readUInt32BE(trun.start) & 0xffffff;
    const samples = buf.readUInt32BE(trun.start + 4);
    let q = trun.start + 8;
    if (flags & 0x1) q += 4;
    let firstFlags = defaultFlags;
    if (flags & 0x4) {
      firstFlags = buf.readUInt32BE(q);
      q += 4;
    }
    let firstCts = 0;
    if (samples > 0) {
      if (flags & 0x100) q += 4;
      if (flags & 0x200) q += 4;
      if (flags & 0x400) {
        if (!(flags & 0x4)) firstFlags = buf.readUInt32BE(q);
        q += 4;
      }
      if (flags & 0x800) firstCts = version === 1 ? buf.readInt32BE(q) : buf.readUInt32BE(q);
    }
    // Presentation times of every sample (timescale units): duration + cts per sample, or the defaults.
    const times = [];
    const defaultDuration = tfFlags & 0x8 ? buf.readUInt32BE(tfhd.start + 8 + (tfFlags & 0x1 ? 8 : 0) + (tfFlags & 0x2 ? 4 : 0)) : (tracks[trackId] && tracks[trackId].defaultDuration) || 0;
    let r = trun.start + 8 + (flags & 0x1 ? 4 : 0) + (flags & 0x4 ? 4 : 0);
    let dts = decodeTime;
    for (let i = 0; i < samples && r <= trun.end; i += 1) {
      let duration = defaultDuration;
      let cts = 0;
      if (flags & 0x100) { duration = buf.readUInt32BE(r); r += 4; }
      if (flags & 0x200) r += 4;
      if (flags & 0x400) r += 4;
      if (flags & 0x800) { cts = version === 1 ? buf.readInt32BE(r) : buf.readUInt32BE(r); r += 4; }
      times.push(dts + cts);
      dts += duration;
    }
    out.push({ trackId, decodeTime, firstCts, firstFlags, samples, times });
  }
  return out;
}

/**
 * Where a half-written fragmented MP4 can be continued.
 * readAt(pos, len) -> Buffer (shorter at the end), size = bytes there are.
 * -> { byte, k, firstPts, fragments } (seconds) or null when it cannot be continued (too little done, unknown layout).
 */
async function fmp4Cut(readAt, size) {
  let pos = 0;
  let tracks = null;
  let videoId = 0;
  let firstPts = null;
  let secondPts = null; // the second picture in display order (the muxer may stretch the first one)
  let soundId = 0;
  let soundTimes = null; // the first sound packets (seconds): with the source they give the muxer's shift
  const cuts = []; // [{ byte, k }] at whole moofs whose video part starts with a key frame
  while (pos + 8 <= size) {
    const head = await readAt(pos, 16);
    const h = boxHeader(head, 0, head.length);
    if (!h) break;
    const complete = pos + h.size <= size;
    if (h.type === "moov") {
      if (!complete) return null;
      tracks = parseMoov(await readAt(pos, h.size));
      videoId = Number(Object.keys(tracks).find((id) => tracks[id].kind === "vide")) || 0;
      if (!videoId) return null;
      soundId = Number(Object.keys(tracks).find((id) => tracks[id].kind === "soun")) || 0;
    } else if (h.type === "moof") {
      if (!complete || !tracks) break;
      const trafs = parseMoof(await readAt(pos, h.size), tracks);
      const a = soundId && !soundTimes ? trafs.find((t) => t.trackId === soundId && t.samples > 1) : null;
      if (a) soundTimes = a.times.slice(0, 8).map((t) => t / tracks[soundId].timescale);
      const v = trafs.find((t) => t.trackId === videoId);
      if (v && v.samples > 0) {
        const pts = (v.decodeTime + v.firstCts) / tracks[videoId].timescale;
        if (firstPts === null) {
          firstPts = pts;
          const sorted = v.times.slice().sort((a, b) => a - b);
          if (sorted.length > 1) secondPts = sorted[1] / tracks[videoId].timescale;
        }
        // sample_is_non_sync_sample (bit 16) off = a key frame
        else if (!(v.firstFlags & 0x10000)) cuts.push({ byte: pos, k: pts });
      }
    }
    pos += h.size;
    if (!complete) break;
  }
  const cut = cuts[cuts.length - 1];
  if (!cut || firstPts === null || secondPts === null || cut.k - firstPts < MIN_KEEP_SEC) return null;
  return { byte: cut.byte, k: cut.k, firstPts, secondPts, soundTimes, fragments: cuts.length };
}

/**
 * The source's first two pictures in display order, relative to the file's start (what FFmpeg's -ss counts from):
 * { start, t0, t1 } or null. With the output's second picture (cut.secondPts) it gives the shift between the two.
 */
function sourceFirstFrames(ffprobePath, src) {
  return new Promise((resolve) => {
    const { spawn } = require("node:child_process");
    let out = "";
    const child = spawn(ffprobePath, ["-v", "error", "-read_intervals", "%+#48", "-select_streams", "V:0", "-show_entries", "packet=pts_time,flags:format=start_time", "-of", "json", src],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 30000);
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        const json = JSON.parse(out);
        const start = Number(json.format && json.format.start_time) || 0;
        const times = (json.packets || []).filter((p) => !String(p.flags || "").includes("D") && p.pts_time !== undefined).map((p) => Number(p.pts_time)).filter(Number.isFinite).sort((a, b) => a - b);
        resolve(times.length > 1 ? { start, t0: times[0] - start, t1: times[1] - start } : null);
      } catch {
        resolve(null);
      }
    });
  });
}

/** Removes files quietly (a resume file that is gone is fine). */
async function removeFiles(paths) {
  for (const p of paths) if (p) await fs.promises.rm(p, { force: true }).catch(() => {});
}

module.exports = { openPartial, fmp4Cut, sourceFirstFrames, parseMoov, parseMoof, removeFiles, MIN_KEEP_SEC };
