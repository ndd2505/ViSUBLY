// Fragment indexes of fragmented MP4 vault items, without re-encoding or temp files. The 'mfra' index at the
// end of the file lists every fragment (moof offset + start time). It becomes:
//   - for the iPhone (phase 3): an HLS media playlist with EXT-X-MAP (ftyp+moov) and EXT-X-BYTERANGE segments of ~6 s
//   - for the desktop player: a 'sidx' served in a virtual view of the file (sidxView / viewReader), because
//     Chromium never reads 'mfra' and would otherwise walk every fragment before the first frame
//
// readAt(offset, length) -> Promise<Buffer> reads decrypted bytes (works for plain and encrypted items).
"use strict";

const TARGET_SEGMENT_SEC = 6;

function boxHeader(buf, offset) {
  if (offset + 8 > buf.length) return null;
  let size = buf.readUInt32BE(offset);
  const type = buf.toString("latin1", offset + 4, offset + 8);
  let header = 8;
  if (size === 1) {
    if (offset + 16 > buf.length) return null;
    size = Number(buf.readBigUInt64BE(offset + 8));
    header = 16;
  } else if (size === 0) {
    size = buf.length - offset;
  }
  if (size < header) return null;
  return { type, size, header, start: offset, body: offset + header, end: offset + size };
}

function children(buf, start, end) {
  const out = [];
  let offset = start;
  while (offset + 8 <= end) {
    const box = boxHeader(buf, offset);
    if (!box || box.end > end) break;
    out.push(box);
    offset = box.end;
  }
  return out;
}

function find(buf, parent, type) {
  return children(buf, parent.body, parent.end).find((b) => b.type === type) || null;
}

/** moov -> { tracks: [{ id, handler, timescale }], movieTimescale, fragmentDuration } */
function parseMoov(buf, moov) {
  const tracks = [];
  let movieTimescale = 0;
  let fragmentDuration = 0;
  for (const box of children(buf, moov.body, moov.end)) {
    if (box.type === "mvhd") {
      const version = buf.readUInt8(box.body);
      movieTimescale = buf.readUInt32BE(box.body + (version === 1 ? 20 : 12));
    } else if (box.type === "mvex") {
      const mehd = find(buf, box, "mehd");
      if (mehd) {
        const version = buf.readUInt8(mehd.body);
        fragmentDuration = version === 1 ? Number(buf.readBigUInt64BE(mehd.body + 4)) : buf.readUInt32BE(mehd.body + 4);
      }
    } else if (box.type === "trak") {
      const tkhd = find(buf, box, "tkhd");
      const mdia = find(buf, box, "mdia");
      if (!tkhd || !mdia) continue;
      const tkVersion = buf.readUInt8(tkhd.body);
      const id = buf.readUInt32BE(tkhd.body + (tkVersion === 1 ? 20 : 12));
      const mdhd = find(buf, mdia, "mdhd");
      const hdlr = find(buf, mdia, "hdlr");
      let timescale = 0;
      if (mdhd) {
        const v = buf.readUInt8(mdhd.body);
        timescale = buf.readUInt32BE(mdhd.body + (v === 1 ? 20 : 12));
      }
      const handler = hdlr ? buf.toString("latin1", hdlr.body + 8, hdlr.body + 12) : "";
      tracks.push({ id, handler, timescale });
    }
  }
  return { tracks, movieTimescale, fragmentDuration };
}

/** mfra -> Map(trackId -> [{ time, offset }]) */
function parseMfra(buf) {
  const mfra = boxHeader(buf, 0);
  const result = new Map();
  if (!mfra || mfra.type !== "mfra") return result;
  for (const box of children(buf, mfra.body, mfra.end)) {
    if (box.type !== "tfra") continue;
    let p = box.body;
    const version = buf.readUInt8(p);
    p += 4;
    const trackId = buf.readUInt32BE(p);
    p += 4;
    const sizes = buf.readUInt32BE(p);
    p += 4;
    const trafSize = ((sizes >> 4) & 3) + 1;
    const trunSize = ((sizes >> 2) & 3) + 1;
    const sampleSize = (sizes & 3) + 1;
    const count = buf.readUInt32BE(p);
    p += 4;
    const entries = [];
    for (let i = 0; i < count; i += 1) {
      let time;
      let offset;
      if (version === 1) {
        time = Number(buf.readBigUInt64BE(p));
        offset = Number(buf.readBigUInt64BE(p + 8));
        p += 16;
      } else {
        time = buf.readUInt32BE(p);
        offset = buf.readUInt32BE(p + 4);
        p += 8;
      }
      p += trafSize + trunSize + sampleSize;
      if (p > box.end) break;
      entries.push({ time, offset });
    }
    result.set(trackId, entries);
  }
  return result;
}

/**
 * Reads the fragment index of a fragmented MP4. Returns null when the file is not a fragmented MP4 with an
 * mfra index (progressive MP4, MKV, ...): those are served directly or transcoded instead.
 * { initEnd, mediaEnd, timescale, durationSec, fragments: [{ time, offset }] }
 */
async function readFragmentIndex(readAt, size) {
  if (!(size > 64)) return null;
  // The mfra ends with an 'mfro' box: one small read tells progressive MP4 (and everything else) apart.
  const tail = await readAt(size - 16, 16);
  if (tail.toString("latin1", 4, 8) !== "mfro") return null;
  // Top-level boxes until the first moof: ftyp + moov (+ maybe free).
  let offset = 0;
  let moovBuf = null;
  let firstMoof = 0;
  let hasSidx = false;
  for (let guard = 0; guard < 16 && offset + 16 <= size; guard += 1) {
    const head = await readAt(offset, 16);
    const box = boxHeader(head, 0);
    if (!box) return null;
    if (box.type === "moof" || box.type === "mdat") {
      firstMoof = offset;
      break;
    }
    if (box.type === "sidx") hasSidx = true;
    if (box.type === "moov") {
      if (box.size > 16 * 1024 * 1024) return null;
      moovBuf = await readAt(offset, box.size);
    }
    offset += box.size;
  }
  if (!moovBuf || !firstMoof) return null;
  const moov = parseMoov(moovBuf, boxHeader(moovBuf, 0));
  const video = moov.tracks.find((t) => t.handler === "vide");
  if (!video || !video.timescale) return null;

  const mfraSize = tail.readUInt32BE(12);
  if (mfraSize < 16 || mfraSize > size - firstMoof || mfraSize > 64 * 1024 * 1024) return null;
  const mfraBuf = await readAt(size - mfraSize, mfraSize);
  const tables = parseMfra(mfraBuf);
  const fragments = (tables.get(video.id) || []).filter((e) => e.offset >= firstMoof && e.offset < size - mfraSize);
  if (!fragments.length) return null;
  fragments.sort((a, b) => a.offset - b.offset);
  const last = fragments[fragments.length - 1];
  let durationSec = moov.fragmentDuration && moov.movieTimescale ? moov.fragmentDuration / moov.movieTimescale : 0;
  if (!(durationSec > last.time / video.timescale)) durationSec = 0;
  // The other tracks' fragment times (audio): the desktop sidx indexes every track, see sidxView.
  const others = moov.tracks
    .filter((t) => t.id !== video.id && t.timescale > 0 && tables.has(t.id))
    .map((t) => ({ id: t.id, timescale: t.timescale, handler: t.handler, fragments: tables.get(t.id).filter((e) => e.offset >= firstMoof && e.offset < size - mfraSize) }));
  return { initEnd: firstMoof, mediaEnd: size - mfraSize, trackId: video.id, timescale: video.timescale, durationSec, hasSidx,
    relativeOffsets: await relativeOffsets(readAt, firstMoof, size), fragments, others };
}

/**
 * True when the first moof addresses its data relative to itself (tfhd without base-data-offset), so the
 * fragments may move (sidxView). The vault's encodes always are (default_base_moof); other muxers may write
 * absolute file offsets.
 */
async function relativeOffsets(readAt, moofOffset, size) {
  const head = await readAt(moofOffset, 16);
  const box = boxHeader(head, 0);
  if (!box || box.type !== "moof" || box.size > 4 * 1024 * 1024 || moofOffset + box.size > size) return false;
  const buf = await readAt(moofOffset, box.size);
  const moof = boxHeader(buf, 0);
  const trafs = children(buf, moof.body, moof.end).filter((b) => b.type === "traf");
  if (!trafs.length) return false;
  return trafs.every((traf) => {
    const tfhd = find(buf, traf, "tfhd");
    return Boolean(tfhd) && (buf.readUInt32BE(tfhd.body) & 0x000001) === 0;
  });
}

// ---- desktop playback: virtual 'sidx' ---------------------------------------------------------------------
//
// Chromium plays MP4 through FFmpeg's demuxer, which ignores 'mfra' (use_mfra_for defaults to off). Without a
// 'sidx' covering the whole file it reads every moof before playback can start: a 2.5 h video has ~4,400
// fragments = ~4,400 range requests through the vault protocol = 15 s of waiting (measured), and longer still
// for encrypted items. sidxView() describes the same file with one 'sidx' per track right after the moov:
//   [0, initEnd) file | sidx (video) | sidx (audio...) | [initEnd, mediaEnd) file
// FFmpeg then knows every fragment up front and stops scanning. Every track needs its own: with a video-only
// sidx, a seek finds no fragment time for the audio track and Chromium reads from the seek point to the end of
// the file (measured: 5 s per seek on a 2.5 h file). The mfra is left out: its absolute offsets would point to
// the wrong place, and without it the sidx boxes end exactly at the end of the file. The fragments themselves
// can move because the muxer writes default_base_moof (data offsets relative to each moof; checked by
// readFragmentIndex -> relativeOffsets).

const MAX_SIDX_REFERENCES = 65535; // reference_count is 16 bits
const SIDX_HEADER = 12 + 4 + 4 + 8 + 8 + 2 + 2;

/** One sidx box: refs [{ size, duration }] for track `trackId`; firstOffset = bytes between it and the first moof. */
function sidxBox(trackId, timescale, earliest, firstOffset, refs) {
  const box = Buffer.alloc(SIDX_HEADER + 12 * refs.length);
  let p = 0;
  box.writeUInt32BE(box.length, p); p += 4;
  box.write("sidx", p, "latin1"); p += 4;
  box.writeUInt32BE(0x01000000, p); p += 4; // version 1 (64-bit times), flags 0
  box.writeUInt32BE(trackId, p); p += 4;
  box.writeUInt32BE(timescale, p); p += 4;
  box.writeBigUInt64BE(BigInt(earliest), p); p += 8;
  box.writeBigUInt64BE(BigInt(firstOffset), p); p += 8;
  box.writeUInt16BE(0, p); p += 2;
  box.writeUInt16BE(refs.length, p); p += 2;
  for (const ref of refs) {
    box.writeUInt32BE(ref.size, p); p += 4; // reference_type 0 (media) + referenced_size
    box.writeUInt32BE(ref.duration, p); p += 4;
    box.writeUInt32BE(0x90000000, p); p += 4; // starts_with_SAP 1, SAP_type 1, delta 0
  }
  return box;
}

/** References of one track over the fragment offsets `offsets`, or null when its table lacks one of them. */
function trackRefs(offsets, entries, timescale, mediaEnd, durationSec) {
  const timeAt = new Map();
  for (const e of entries) if (!timeAt.has(e.offset)) timeAt.set(e.offset, e.time);
  const times = offsets.map((o) => timeAt.get(o));
  if (times.some((t) => t === undefined)) return null;
  const n = offsets.length;
  let endTicks = Math.round(durationSec * timescale);
  if (!(endTicks > times[n - 1])) endTicks = times[n - 1] + (n > 1 ? Math.round((times[n - 1] - times[0]) / (n - 1)) : timescale);
  const refs = [];
  for (let i = 0; i < n; i += 1) {
    const size = (i + 1 < n ? offsets[i + 1] : mediaEnd) - offsets[i];
    const duration = (i + 1 < n ? times[i + 1] : endTicks) - times[i];
    if (!(size > 0 && size <= 0x7fffffff && duration > 0 && duration <= 0xffffffff)) return null;
    refs.push({ size, duration });
  }
  return { earliest: times[0], refs };
}

/** { sidx: Buffer (all sidx boxes), tracks, initEnd, mediaEnd, size } or null (no index, already has a sidx, unusual sizes). */
function sidxView(index, { fallbackDuration = 0 } = {}) {
  if (!index || index.hasSidx || index.relativeOffsets === false || !index.trackId || !index.timescale || !Array.isArray(index.fragments) || !index.fragments.length) return null;
  const unique = [];
  for (const f of index.fragments.slice().sort((a, b) => a.offset - b.offset)) {
    if (f.offset >= index.initEnd && f.offset < index.mediaEnd && (!unique.length || f.offset > unique[unique.length - 1])) unique.push(f.offset);
  }
  if (!unique.length || unique[0] !== index.initEnd) return null; // something unindexed before the first fragment
  // Very long videos: one reference may span several fragments (seeking then decodes a little more).
  const stride = Math.ceil(unique.length / MAX_SIDX_REFERENCES);
  const offsets = stride > 1 ? unique.filter((_, i) => i % stride === 0) : unique;
  const durationSec = Math.max(index.durationSec || 0, fallbackDuration || 0);
  const tracks = [{ id: index.trackId, timescale: index.timescale, fragments: index.fragments }, ...(index.others || [])];
  const built = [];
  for (const [i, track] of tracks.entries()) {
    const r = trackRefs(offsets, track.fragments || [], track.timescale, index.mediaEnd, durationSec);
    if (!r) {
      if (i === 0) return null;
      continue; // a track without a time for every fragment: left out (FFmpeg falls back to the video times)
    }
    built.push({ id: track.id, timescale: track.timescale, ...r });
  }
  const sizes = built.map((b) => SIDX_HEADER + 12 * b.refs.length);
  const boxes = built.map((b, i) => sidxBox(b.id, b.timescale, b.earliest, sizes.slice(i + 1).reduce((a, c) => a + c, 0), b.refs));
  const sidx = Buffer.concat(boxes);
  return { sidx, tracks: built.map((b) => b.id), initEnd: index.initEnd, mediaEnd: index.mediaEnd, size: index.mediaEnd + sidx.length };
}

/** A reader (same interface as PlainFileReader / EncryptedFileReader) over the virtual view of `reader`. */
function viewReader(reader, view) {
  const parts = [
    { at: 0, len: view.initEnd, from: 0 },
    { at: view.initEnd, len: view.sidx.length, buf: view.sidx },
    { at: view.initEnd + view.sidx.length, len: view.mediaEnd - view.initEnd, from: view.initEnd }
  ];
  return {
    size: view.size,
    async *chunks(start = 0, end = view.size - 1) {
      start = Math.max(0, start);
      end = Math.min(view.size - 1, end);
      for (const part of parts) {
        const first = part.at;
        const lastByte = part.at + part.len - 1;
        if (part.len <= 0 || lastByte < start || first > end) continue;
        const s = Math.max(start, first);
        const e = Math.min(end, lastByte);
        if (part.buf) yield part.buf.subarray(s - first, e - first + 1);
        else yield* reader.chunks(part.from + (s - first), part.from + (e - first));
      }
    },
    close: () => reader.close()
  };
}

/**
 * HLS VOD media playlist. uri: the byte-range URL of the item (same URL for map and segments).
 * fallbackDuration: meta.duration, used when the moov has no mehd (end of the last segment).
 */
function buildPlaylist(index, { uri, fallbackDuration = 0, target = TARGET_SEGMENT_SEC } = {}) {
  const { fragments, timescale } = index;
  const endTime = Math.max(index.durationSec || 0, fallbackDuration || 0, fragments[fragments.length - 1].time / timescale + 0.04);
  const segments = [];
  let current = null;
  for (let i = 0; i < fragments.length; i += 1) {
    const fragment = fragments[i];
    const start = fragment.time / timescale;
    if (!current) current = { start, offset: fragment.offset };
    const next = fragments[i + 1];
    const nextStart = next ? next.time / timescale : endTime;
    if (!next || nextStart - current.start >= target) {
      segments.push({ start: current.start, duration: Math.max(0.04, nextStart - current.start), offset: current.offset, end: next ? next.offset : index.mediaEnd });
      current = null;
    }
  }
  const targetDuration = Math.ceil(Math.max(...segments.map((s) => s.duration)));
  const lines = ["#EXTM3U", "#EXT-X-VERSION:7", `#EXT-X-TARGETDURATION:${targetDuration}`, "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-MAP:URI="${uri}",BYTERANGE="${index.initEnd}@0"`];
  for (const s of segments) {
    lines.push(`#EXTINF:${s.duration.toFixed(3)},`, `#EXT-X-BYTERANGE:${s.end - s.offset}@${s.offset}`, uri);
  }
  lines.push("#EXT-X-ENDLIST", "");
  return { text: lines.join("\n"), segments };
}

/** SRT/VTT text -> WebVTT (Safari's <track> only takes WebVTT). */
function toWebVtt(text) {
  const body = String(text || "").replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  if (/^WEBVTT/.test(body)) return body;
  const converted = body
    .split("\n")
    .filter((line, i, all) => !(/^\d+$/.test(line.trim()) && all[i + 1] && all[i + 1].includes("-->")))
    .map((line) => (line.includes("-->") ? line.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2") : line))
    .join("\n");
  return `WEBVTT\n\n${converted.trim()}\n`;
}

module.exports = { readFragmentIndex, buildPlaylist, sidxView, viewReader, parseMfra, parseMoov, boxHeader, toWebVtt, TARGET_SEGMENT_SEC };
