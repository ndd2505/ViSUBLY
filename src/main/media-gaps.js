// Holes in downloaded videos: stretches the server never delivered (segments that 404'd, or answered 200 with
// something that was not video). How a hole ends up in the file depends on the downloader and FFmpeg's
// timestamp handling:
//   synced          picture and sound both jump over the hole: the picture freezes and the sound is silent for the
//                   length of the hole (what the downloader writes since 0cb55ab). Nothing to fix.
//   audio-squeezed  the picture keeps the hole but the sound was joined end to end: from the first hole on the
//                   sound runs ahead of the picture, by the sum of the holes at the end (MIDA-768 on 13/12: 62 holes
//                   of 10 s, the sound ended 10 min before the picture). Fixed by putting the holes back into the
//                   sound as silence (audioFixFilter), so both line up again.
//   video-squeezed  the other way round. Fixed in a re-encode by moving the pictures (videoFixFilter).
//   mismatch        holes that do not add up: reported, never "fixed".
//
// Where the times come from (no full read of the file when it can be avoided):
//   MP4 / MOV  the sample table in 'moov': a hole is one sample whose duration is the hole (stts). Instant, also
//              for Kho items read through the decrypting reader (readAt).
//   fragmented MP4 (Kho encodes)  the 'mfra' fragment times per track (vault-hls readFragmentIndex): coarse (whole
//              fragments, ~2 s) but enough to find holes and drift.
//   anything else  ffprobe's packet list (reads the whole file: ~37 s for 4 GB on a hard disk).
"use strict";

const fsp = require("node:fs/promises");
const { spawn } = require("node:child_process");
const { lowerPriority } = require("./proc-priority");

const HOLE_MIN_SEC = 1; // a step this much longer than the usual one is a hole
const SYNC_MATCH_SEC = 2; // a picture hole and a sound hole this close (start and length) are the same hole
const END_TOLERANCE_SEC = 2; // the ends of picture and sound "agree" within this (last segment, edit lists)
const LEVEL_WARN_SEC = 120; // decided 14/12: under 2 min missing = a note; 2 to 5 min = yellow; over 5 min = red
const LEVEL_RED_SEC = 300;
const MAX_MOOV_BYTES = 96 * 1024 * 1024;
const MAX_INSERTS = 2000; // more holes than this: the filter expression gets silly, report instead of fixing

function levelOf(missingSec) {
  const m = Number(missingSec) || 0;
  if (m > LEVEL_RED_SEC) return "red";
  if (m >= LEVEL_WARN_SEC) return "warn";
  if (m >= 1) return "note";
  return "none";
}

/** Cheap hint from ffprobe's stream summary (vault-ipc probeMedia): worth a closer look? */
function suspect(probe) {
  if (!probe) return false;
  const v = Number(probe.videoDuration) || 0;
  const a = Number(probe.audioDuration) || 0;
  if (v > 0 && a > 0 && Math.abs(v - a) > 2) return true;
  const frames = Number(probe.videoFrames) || 0;
  const rate = Number(probe.frameRate) || 0;
  if (v > 0 && frames > 0 && rate > 0 && v - frames / rate > 2) return true;
  const aFrames = Number(probe.audioFrames) || 0;
  const aSpf = Number(probe.audioFrameSec) || 0;
  if (a > 0 && aFrames > 0 && aSpf > 0 && a - aFrames * aSpf > 2) return true;
  return false;
}

// ---- holes from steps -------------------------------------------------------------------------------------

/**
 * Holes of one stream from run-length steps [{ count, delta }] (ticks) as in an MP4 'stts'. The usual step is the
 * one covering the most samples; a step longer than that by HOLE_MIN_SEC is the sample before a hole.
 * Returns { start, end, holes: [{ at, len }], samples } in seconds (start = the stream's first timestamp).
 */
function holesFromRuns(runs, timescale, start = 0) {
  const byDelta = new Map();
  let samples = 0;
  for (const r of runs) {
    byDelta.set(r.delta, (byDelta.get(r.delta) || 0) + r.count);
    samples += r.count;
  }
  let usual = 0;
  let best = -1;
  for (const [delta, count] of byDelta) if (count > best) [usual, best] = [delta, count];
  const limit = usual + HOLE_MIN_SEC * timescale;
  const holes = [];
  let t = 0;
  for (const r of runs) {
    if (r.delta > limit) {
      for (let i = 0; i < r.count; i += 1) {
        holes.push({ at: start + (t + usual) / timescale, len: (r.delta - usual) / timescale });
        t += r.delta;
      }
    } else {
      t += r.count * r.delta;
    }
  }
  return { start, end: start + t / timescale, holes, samples, usual: usual / timescale };
}

/** Holes from a list of timestamps in seconds (ffprobe packets, fragment start times). */
function holesFromTimes(times, { slack = HOLE_MIN_SEC } = {}) {
  if (!times.length) return { start: 0, end: 0, holes: [], samples: 0, usual: 0 };
  const steps = [];
  for (let i = 1; i < times.length && steps.length < 4001; i += 1) {
    const s = times[i] - times[i - 1];
    if (s > 0) steps.push(s);
  }
  steps.sort((a, b) => a - b);
  const usual = steps.length ? steps[Math.floor(steps.length / 2)] : 0;
  const limit = usual + slack;
  const holes = [];
  for (let i = 1; i < times.length; i += 1) {
    const s = times[i] - times[i - 1];
    if (s > limit) holes.push({ at: times[i - 1] + usual, len: s - usual });
  }
  return { start: times[0], end: times[times.length - 1] + usual, holes, samples: times.length, usual };
}

// ---- classification ----------------------------------------------------------------------------------------

const sum = (holes) => holes.reduce((s, h) => s + h.len, 0);
const round = (x) => Math.round(x * 1000) / 1000;

/**
 * video / audio: { start, end, holes } (seconds, own timestamps; audio may be null = no sound).
 * Returns the report kept with the job and shown in the dialog:
 *   { kind, missingSec, holes, driftSec, videoEnd, audioEnd, refEnd, level, fix: null | { stream, inserts } }
 * Times in the report count from the file's first timestamp (= what FFmpeg's filters see without -copyts).
 */
function classify(video, audio) {
  if (!video) return null;
  const origin = audio ? Math.min(video.start, audio.start) : video.start;
  const vHoles = video.holes.map((h) => ({ at: h.at - origin, len: h.len }));
  const aHoles = audio ? audio.holes.map((h) => ({ at: h.at - origin, len: h.len })) : [];
  const videoEnd = video.end - origin;
  const audioEnd = audio ? audio.end - origin : 0;
  const base = { videoEnd: round(videoEnd), audioEnd: round(audioEnd) };
  if (!audio) {
    const missing = sum(vHoles);
    return { ...base, kind: vHoles.length ? "synced" : "none", missingSec: round(missing), holes: vHoles.length, driftSec: 0, refEnd: round(videoEnd), level: levelOf(missing), fix: null };
  }
  // Ends that agree: nothing ran ahead. A hole in one stream only is a dropout there (the sound goes quiet while
  // the picture plays, or the picture freezes while the sound plays), with both still in step after it.
  const gap = videoEnd - audioEnd;
  if (Math.abs(gap) <= END_TOLERANCE_SEC) {
    const p = pairPlain(vHoles, aHoles);
    const missing = p.synced + p.onlyR + p.onlyS;
    const holes = vHoles.length + p.unpairedS;
    return { ...base, kind: holes ? "synced" : "none", missingSec: round(missing), holes, level: levelOf(missing), driftSec: 0, refEnd: round(Math.min(videoEnd, audioEnd)), fix: null };
  }
  // The shorter stream was squeezed: holes of the longer one (the reference) went missing from it. See fitSqueeze.
  const stream = gap > 0 ? "audio" : "video";
  const fit = gap > 0 ? fitSqueeze(vHoles, aHoles, videoEnd, audioEnd) : fitSqueeze(aHoles, vHoles, audioEnd, videoEnd);
  if (fit) {
    const missing = fit.synced + fit.squeezed + fit.dropouts;
    return {
      ...base,
      kind: stream === "audio" ? "audio-squeezed" : "video-squeezed",
      missingSec: round(missing),
      holes: fit.holes,
      level: levelOf(missing),
      driftSec: round(gap),
      refEnd: round(Math.max(videoEnd, audioEnd)),
      fix: fit.inserts.length <= MAX_INSERTS ? { stream, inserts: fit.inserts.map((i) => ({ at: round(i.at), len: round(i.len) })) } : null
    };
  }
  const missing = Math.max(sum(vHoles), sum(aHoles));
  return { ...base, kind: "mismatch", missingSec: round(missing), holes: Math.max(vHoles.length, aHoles.length), level: levelOf(missing), driftSec: round(gap), refEnd: round(Math.min(videoEnd, audioEnd)), fix: null };
}

const near = (a, b) => Math.abs(a - b) <= SYNC_MATCH_SEC;

/** Holes of R and S at the same time and of the same length (no squeezing): { synced, onlyR, onlyS, unpairedS }. */
function pairPlain(R, S) {
  const used = new Set();
  let synced = 0;
  let onlyR = 0;
  for (const r of R) {
    const j = S.findIndex((s, k) => !used.has(k) && near(s.at, r.at) && near(s.len, r.len));
    if (j >= 0) {
      used.add(j);
      synced += r.len;
    } else {
      onlyR += r.len;
    }
  }
  const rest = S.filter((_, k) => !used.has(k));
  return { synced, onlyR, onlyS: sum(rest), unpairedS: rest.length };
}

const MAX_BRANCHES = 12; // sound holes that may be "back in step" jumps, tried both ways (2^12 walks at most)

/**
 * R (the longer stream, which kept every hole) and S (the shorter one, squeezed). Walks both in R's time with
 * d = how far S runs early. A hole of R that S has at the same place (R time = S time + d) is a shared hole; one
 * S lacks was squeezed out of S: it goes back in (insert at S time, d grows). A hole that only S has is either a
 * dropout (S simply lacks content there) or a jump back into step (d shrinks by its length; MIDA-807: the sound ran
 * 10 s early from 370 s and jumped back at 430 s). Both readings are tried; the walks whose end lines up
 * (S end + d = R end) are kept, and the one with the most shared holes (then the fewest jumps) wins.
 * Returns { inserts: [{ at (S time), len (+ = later, - = earlier) }], synced, squeezed, dropouts, holes } or null.
 */
function fitSqueeze(R, S, rEnd, sEnd) {
  let best = null;
  const walk = (i, j, d, inserts, acc, branches) => {
    while (i < R.length || j < S.length) {
      const r = i < R.length ? R[i] : null;
      const s = j < S.length ? S[j] : null;
      const sInR = s ? s.at + d : Infinity;
      if (r && r.at <= sInR + SYNC_MATCH_SEC) {
        if (s && near(sInR, r.at) && near(s.len, r.len)) {
          acc = { ...acc, synced: acc.synced + r.len, holes: acc.holes + 1 };
          i += 1;
          j += 1;
          continue;
        }
        inserts = [...inserts, { at: r.at - d, len: r.len }];
        acc = { ...acc, squeezed: acc.squeezed + r.len, holes: acc.holes + 1 };
        d += r.len;
        i += 1;
        continue;
      }
      if (d >= s.len - SYNC_MATCH_SEC && branches < MAX_BRANCHES) {
        walk(i, j + 1, d - s.len, [...inserts, { at: s.at, len: -s.len }], { ...acc, jumps: acc.jumps + 1, holes: acc.holes + 1 }, branches + 1);
        branches += 1;
      }
      acc = { ...acc, dropouts: acc.dropouts + s.len, holes: acc.holes + 1 };
      j += 1;
    }
    if (Math.abs(sEnd + d - rEnd) > END_TOLERANCE_SEC) return;
    if (!best || acc.synced > best.synced + 0.5 || (Math.abs(acc.synced - best.synced) <= 0.5 && acc.jumps < best.jumps)) best = { ...acc, inserts };
  };
  walk(0, 0, 0, [], { synced: 0, squeezed: 0, dropouts: 0, jumps: 0, holes: 0 }, 0);
  return best && best.inserts.length ? best : null;
}

// ---- the filters that put holes back -------------------------------------------------------------------------

function shiftExpr(inserts, timeVar) {
  // PTS + (len1 * (T >= at1) + len2 * (T >= at2) + ...) / TB: every frame after an insert point moves later.
  // A negative length moves later frames earlier (a jump back into step closes up).
  const terms = inserts.map((i, k) => `${k && i.len >= 0 ? "+" : ""}${i.len.toFixed(3)}*gte(${timeVar},${i.at.toFixed(3)})`);
  return `PTS+(${terms.join("")})/TB`;
}

/** Audio filter for "audio-squeezed": moves the sound after each hole and fills the hole with silence. */
function audioFixFilter(inserts) {
  if (!inserts || !inserts.length) return "";
  return `asetpts='${shiftExpr(inserts, "T")}',aresample=async=1:min_hard_comp=0.1:first_pts=0`;
}

/** Video filter for "video-squeezed" (re-encode only): the picture after each hole moves later, so it freezes. */
function videoFixFilter(inserts) {
  if (!inserts || !inserts.length) return "";
  return `setpts='${shiftExpr(inserts, "T")}'`;
}

// ---- MP4 sample tables ----------------------------------------------------------------------------------------

function boxAt(buf, offset, end = buf.length) {
  if (offset + 8 > end) return null;
  let size = buf.readUInt32BE(offset);
  const type = buf.toString("latin1", offset + 4, offset + 8);
  let header = 8;
  if (size === 1) {
    if (offset + 16 > end) return null;
    size = Number(buf.readBigUInt64BE(offset + 8));
    header = 16;
  } else if (size === 0) {
    size = end - offset;
  }
  if (size < header || offset + size > end) return null;
  return { type, size, body: offset + header, end: offset + size };
}

function childBoxes(buf, start, end) {
  const out = [];
  for (let p = start; p + 8 <= end;) {
    const b = boxAt(buf, p, end);
    if (!b) break;
    out.push(b);
    p = b.end;
  }
  return out;
}

const firstChild = (buf, box, type) => childBoxes(buf, box.body, box.end).find((b) => b.type === type) || null;

/** moov -> [{ handler, timescale, start, runs, samples }] (start from an empty edit, in seconds). */
function moovTracks(buf) {
  const moov = boxAt(buf, 0);
  if (!moov || moov.type !== "moov") return [];
  let movieScale = 0;
  const tracks = [];
  for (const box of childBoxes(buf, moov.body, moov.end)) {
    if (box.type === "mvhd") {
      const v = buf.readUInt8(box.body);
      movieScale = buf.readUInt32BE(box.body + (v === 1 ? 20 : 12));
    }
  }
  for (const trak of childBoxes(buf, moov.body, moov.end).filter((b) => b.type === "trak")) {
    const mdia = firstChild(buf, trak, "mdia");
    if (!mdia) continue;
    const mdhd = firstChild(buf, mdia, "mdhd");
    const hdlr = firstChild(buf, mdia, "hdlr");
    const minf = firstChild(buf, mdia, "minf");
    const stbl = minf && firstChild(buf, minf, "stbl");
    const stts = stbl && firstChild(buf, stbl, "stts");
    if (!mdhd || !hdlr || !stts) continue;
    const v = buf.readUInt8(mdhd.body);
    const timescale = buf.readUInt32BE(mdhd.body + (v === 1 ? 20 : 12));
    const handler = buf.toString("latin1", hdlr.body + 8, hdlr.body + 12);
    const count = buf.readUInt32BE(stts.body + 4);
    const runs = [];
    let samples = 0;
    for (let i = 0, p = stts.body + 8; i < count && p + 8 <= stts.end; i += 1, p += 8) {
      const r = { count: buf.readUInt32BE(p), delta: buf.readUInt32BE(p + 4) };
      runs.push(r);
      samples += r.count;
    }
    // An empty edit first (media_time -1) delays the track: that is its start time.
    let start = 0;
    const edts = firstChild(buf, trak, "edts");
    const elst = edts && firstChild(buf, edts, "elst");
    if (elst && movieScale) {
      const ev = buf.readUInt8(elst.body);
      const entries = buf.readUInt32BE(elst.body + 4);
      if (entries > 0) {
        const p = elst.body + 8;
        const dur = ev === 1 ? Number(buf.readBigUInt64BE(p)) : buf.readUInt32BE(p);
        const mediaTime = ev === 1 ? Number(buf.readBigInt64BE(p + 8)) : buf.readInt32BE(p + 4);
        if (mediaTime === -1) start = dur / movieScale;
      }
    }
    if (timescale > 0) tracks.push({ handler, timescale, start, runs, samples });
  }
  return tracks;
}

/** Type and size of the box starting at head[0] (only its header was read). left = bytes to the end of file. */
function headerOf(head, left) {
  if (!head || head.length < 8) return null;
  let size = head.readUInt32BE(0);
  let header = 8;
  if (size === 1) {
    if (head.length < 16) return null;
    size = Number(head.readBigUInt64BE(8));
    header = 16;
  } else if (size === 0) {
    size = left;
  }
  return size >= header && size <= left ? { type: head.toString("latin1", 4, 8), size } : null;
}

/**
 * Reads 'moov' of a progressive MP4 / MOV through readAt(offset, length) -> Buffer. Returns the moov bytes, or
 * null when the file has no moov (not MP4) or is fragmented (moof before the end: use the fragment index).
 */
async function readMoov(readAt, size) {
  let offset = 0;
  let moov = null;
  let fragmented = false;
  for (let guard = 0; guard < 64 && offset + 8 <= size; guard += 1) {
    const box = headerOf(await readAt(offset, Math.min(16, size - offset)), size - offset);
    if (!box || !/^[\x20-\x7e]{4}$/.test(box.type)) return null;
    if (box.type === "moof") fragmented = true;
    if (box.type === "moov") {
      if (box.size > MAX_MOOV_BYTES) return null;
      moov = await readAt(offset, box.size);
      if (fragmented) break;
    }
    offset += box.size;
    if (moov && offset >= size) break;
  }
  if (!moov || fragmented) return null;
  // A moov with an 'mvex' announces fragments even when the first moof comes after it.
  const parsed = boxAt(moov, 0);
  if (parsed && childBoxes(moov, parsed.body, parsed.end).some((b) => b.type === "mvex")) return null;
  return moov;
}

/** Report for a progressive MP4 (moov), or null when it is not one. */
async function scanMp4(readAt, size) {
  const moov = await readMoov(readAt, size);
  if (!moov) return null;
  const tracks = moovTracks(moov);
  // The real picture: the video track with the most samples (a cover picture is a one-sample video track).
  const video = tracks.filter((t) => t.handler === "vide").sort((a, b) => b.samples - a.samples)[0];
  const audio = tracks.find((t) => t.handler === "soun");
  if (!video || video.samples < 2) return null;
  return { source: "moov", ...classify(holesFromRuns(video.runs, video.timescale, video.start), audio && audio.samples > 1 ? holesFromRuns(audio.runs, audio.timescale, audio.start) : null) };
}

/**
 * Where a track of a fragmented MP4 ends: its run in the moof at moofOffset (tfdt + the sample durations of its
 * trun boxes), in seconds; null when the moof does not hold that track.
 */
async function trackEndInMoof(readAt, size, moofOffset, trackId, timescale) {
  const head = headerOf(await readAt(moofOffset, Math.min(16, size - moofOffset)), size - moofOffset);
  if (!head || head.type !== "moof" || head.size > 8 * 1024 * 1024) return null;
  const buf = await readAt(moofOffset, head.size);
  const moof = boxAt(buf, 0);
  if (!moof) return null;
  for (const traf of childBoxes(buf, moof.body, moof.end).filter((b) => b.type === "traf")) {
    const tfhd = firstChild(buf, traf, "tfhd");
    if (!tfhd || buf.readUInt32BE(tfhd.body + 4) !== trackId) continue;
    const tfFlags = buf.readUInt32BE(tfhd.body) & 0xffffff;
    let p = tfhd.body + 8;
    if (tfFlags & 0x01) p += 8;
    if (tfFlags & 0x02) p += 4;
    const defaultDuration = tfFlags & 0x08 ? buf.readUInt32BE(p) : 0;
    const tfdt = firstChild(buf, traf, "tfdt");
    let t = 0;
    if (tfdt) t = buf.readUInt8(tfdt.body) === 1 ? Number(buf.readBigUInt64BE(tfdt.body + 4)) : buf.readUInt32BE(tfdt.body + 4);
    for (const trun of childBoxes(buf, traf.body, traf.end).filter((b) => b.type === "trun")) {
      const flags = buf.readUInt32BE(trun.body) & 0xffffff;
      const count = buf.readUInt32BE(trun.body + 4);
      let q = trun.body + 8 + (flags & 0x01 ? 4 : 0) + (flags & 0x04 ? 4 : 0);
      const per = ((flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0));
      if (!(flags & 0x100)) {
        t += count * defaultDuration;
        continue;
      }
      for (let i = 0; i < count && q + 4 <= trun.end; i += 1, q += per) t += buf.readUInt32BE(q);
    }
    return t / timescale;
  }
  return null;
}

/**
 * Report for a fragmented MP4 (a Kho encode) from its fragment index (vault-hls readFragmentIndex) plus the last
 * fragment of each track. Holes come from the steps between fragment start times (whole fragments, ~2 s, so the
 * lengths are rough); how far the sound ran ahead from where picture and sound really end. The muxer interleaves
 * by time, so fragment start times alone never show sound that ran ahead: only the ends do.
 */
async function scanFragmented(readAt, size, index) {
  if (!index || !index.fragments || index.fragments.length < 2) return null;
  const video = holesFromTimes(index.fragments.map((f) => f.time / index.timescale), { slack: 2.5 });
  const lastOf = (list) => list.reduce((a, b) => (b.offset > a.offset ? b : a), list[0]);
  const vEnd = (await trackEndInMoof(readAt, size, lastOf(index.fragments).offset, index.trackId, index.timescale).catch(() => null)) || video.end;
  const sound = (index.others || []).find((o) => o.handler === "soun" && o.fragments && o.fragments.length > 1);
  let aEnd = 0;
  let audio = null;
  if (sound) {
    audio = holesFromTimes(sound.fragments.map((f) => f.time / sound.timescale), { slack: 2.5 });
    aEnd = (await trackEndInMoof(readAt, size, lastOf(sound.fragments).offset, sound.id, sound.timescale).catch(() => null)) || audio.end;
  }
  const drift = audio ? vEnd - aEnd : 0;
  const missing = sum(video.holes) + (audio ? Math.max(0, sum(audio.holes) - sum(video.holes)) : 0);
  const kind = Math.abs(drift) > END_TOLERANCE_SEC ? (drift > 0 ? "audio-squeezed" : "video-squeezed") : video.holes.length || (audio && audio.holes.length) ? "synced" : "none";
  return {
    source: "mfra",
    kind,
    missingSec: round(Math.max(missing, Math.abs(drift))),
    holes: video.holes.length,
    driftSec: round(Math.abs(drift) > END_TOLERANCE_SEC ? drift : 0),
    videoEnd: round(vEnd),
    audioEnd: round(aEnd),
    refEnd: round(Math.max(vEnd, aEnd)),
    level: levelOf(Math.max(missing, Math.abs(drift))),
    fix: null
  };
}

// ---- ffprobe packet scan ----------------------------------------------------------------------------------------

/**
 * Every packet's timestamp of the first video and first audio stream (reads the whole file). For containers
 * without a sample table (MPEG-TS, MKV, ...). Resolves a report, or null when ffprobe fails.
 */
function scanPackets({ ffprobePath, file, videoIndex, audioIndex = -1, signal = null, timeoutMs = 15 * 60 * 1000 }) {
  return new Promise((resolve) => {
    if (!ffprobePath || !(videoIndex >= 0)) return resolve(null);
    const child = lowerPriority(spawn(ffprobePath, ["-v", "error", "-show_entries", "packet=stream_index,dts_time,pts_time", "-of", "csv=p=0", file],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }));
    const v = [];
    const a = [];
    let rest = "";
    const kill = () => { try { child.kill(); } catch {} };
    const timer = setTimeout(kill, timeoutMs);
    if (signal) signal.addEventListener("abort", kill, { once: true });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text) => {
      const lines = (rest + text).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        const [si, pts, dts] = line.split(",");
        const index = Number(si);
        const t = Number(dts !== undefined && dts.trim() !== "N/A" ? dts : pts);
        if (!Number.isFinite(t)) continue;
        if (index === videoIndex) v.push(t);
        else if (index === audioIndex) a.push(t);
      }
    });
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", kill);
      if ((signal && signal.aborted) || code !== 0 || v.length < 2) return resolve(null);
      resolve({ source: "packets", ...classify(holesFromTimes(v), a.length > 1 ? holesFromTimes(a) : null) });
    });
  });
}

/** readAt over a local file; close() when done. */
async function openFile(file) {
  const handle = await fsp.open(file, "r");
  const { size } = await handle.stat();
  return {
    size,
    readAt: async (offset, length) => {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, offset);
      return bytesRead === length ? buf : buf.subarray(0, bytesRead);
    },
    close: () => handle.close().catch(() => {})
  };
}

/**
 * The report for a file on this PC: the MP4 sample table when there is one (instant), else ffprobe's packets
 * when the stream summary hints at a problem (probe: vault-ipc probeMedia). null = could not tell (or no need).
 */
async function scanFile({ ffprobePath, file, probe = null, signal = null, packets = true }) {
  let f = null;
  try {
    f = await openFile(file);
    const report = await scanMp4(f.readAt, f.size);
    if (report) return report;
  } catch {
    // not readable as MP4: try ffprobe below
  } finally {
    if (f) await f.close();
  }
  if (!packets || !probe || !suspect(probe)) return null;
  return scanPackets({ ffprobePath, file, videoIndex: probe.videoIndex, audioIndex: probe.audioIndex, signal });
}

module.exports = {
  LEVEL_WARN_SEC,
  LEVEL_RED_SEC,
  levelOf,
  suspect,
  holesFromRuns,
  holesFromTimes,
  classify,
  audioFixFilter,
  videoFixFilter,
  moovTracks,
  readMoov,
  scanMp4,
  scanFragmented,
  trackEndInMoof,
  scanPackets,
  scanFile,
  openFile
};
