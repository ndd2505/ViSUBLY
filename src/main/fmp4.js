"use strict";
const crypto = require("node:crypto");
// Just enough fragmented-MP4 reading for "Ghi từ trình phát" (recorder.js): what a page's player appends to
// MediaSource is an init segment (ftyp + moov) and then media fragments (moof + mdat). We need, per fragment, its
// decode start time (tfdt) and length (trun / tfhd / trex sample durations), and from the init segment the track's
// timescale and kind. Never throws on bad input: unknown data simply yields nulls.

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "mvex", "moof", "traf", "edts", "dinf"]);

/** Top-level (or [start, end) range) boxes: [{ type, start, size, header }]. Stops at the first broken box. */
function boxes(buf, start = 0, end = buf.length) {
  const out = [];
  let o = start;
  while (o + 8 <= end) {
    let size = buf.readUInt32BE(o);
    const type = buf.toString("latin1", o + 4, o + 8);
    let header = 8;
    if (size === 1) {
      if (o + 16 > end) break;
      const big = buf.readBigUInt64BE(o + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) break;
      size = Number(big);
      header = 16;
    } else if (size === 0) {
      size = end - o;
    }
    if (size < header || o + size > end || !/^[\x20-\x7e]{4}$/.test(type)) break;
    out.push({ type, start: o, size, header });
    o += size;
  }
  return out;
}

/** First box at a path like ["moov", "trak", "mdia", "mdhd"], searched depth-first. */
function find(buf, path, start = 0, end = buf.length) {
  const [head, ...rest] = path;
  for (const b of boxes(buf, start, end)) {
    if (b.type !== head) continue;
    if (!rest.length) return b;
    if (!CONTAINERS.has(b.type)) continue;
    const hit = find(buf, rest, b.start + b.header, b.start + b.size);
    if (hit) return hit;
  }
  return null;
}

function findAll(buf, type, start = 0, end = buf.length) {
  return boxes(buf, start, end).filter((b) => b.type === type);
}

/** "init" (ftyp / moov), "media" (moof / mdat / styp / sidx...), "webm-init" (EBML header) or "unknown". */
function segmentKind(buf) {
  if (!buf || buf.length < 8) return "unknown";
  if (buf.readUInt32BE(0) === 0x1a45dfa3) return "webm-init";
  const types = boxes(buf).map((b) => b.type);
  if (types.includes("moov") || types[0] === "ftyp") return "init";
  if (types.includes("moof") || types.includes("mdat")) return "media";
  return "unknown";
}

/** From an init segment: { timescale, handler: "vide"|"soun"|..., defaultDuration, encrypted }. */
function parseInit(buf) {
  const info = { timescale: 0, handler: "", defaultDuration: 0, encrypted: false };
  try {
    const mdhd = find(buf, ["moov", "trak", "mdia", "mdhd"]);
    if (mdhd) {
      const p = mdhd.start + mdhd.header;
      const version = buf[p];
      info.timescale = buf.readUInt32BE(p + (version === 1 ? 20 : 12));
    }
    const hdlr = find(buf, ["moov", "trak", "mdia", "hdlr"]);
    if (hdlr) info.handler = buf.toString("latin1", hdlr.start + hdlr.header + 8, hdlr.start + hdlr.header + 12);
    const trex = find(buf, ["moov", "mvex", "trex"]);
    if (trex) info.defaultDuration = buf.readUInt32BE(trex.start + trex.header + 12);
    // DRM: protected sample entries / track encryption box. Recording those gives unplayable data.
    const stsd = find(buf, ["moov", "trak", "mdia", "minf", "stbl", "stsd"]);
    const raw = stsd ? buf.subarray(stsd.start, stsd.start + stsd.size) : buf;
    info.encrypted = raw.includes("encv") || raw.includes("enca") || buf.includes("tenc");
  } catch { /* partial info */ }
  return info;
}

/**
 * From a media chunk (one or more moof + mdat pairs): { start, duration } in the track's timescale, or null.
 * start = the first moof's tfdt; duration = all samples of all moofs (trun durations, else tfhd / trex default).
 */
function parseMedia(buf, defaultDuration = 0) {
  let start = null;
  let duration = 0;
  try {
    for (const moof of findAll(buf, "moof")) {
      for (const traf of findAll(buf, "traf", moof.start + moof.header, moof.start + moof.size)) {
        const inner = [traf.start + traf.header, traf.start + traf.size];
        let def = defaultDuration;
        const tfhd = find(buf, ["tfhd"], ...inner);
        if (tfhd) {
          const p = tfhd.start + tfhd.header;
          const flags = buf.readUIntBE(p + 1, 3);
          let q = p + 8; // version/flags + track_ID
          if (flags & 0x01) q += 8; // base_data_offset
          if (flags & 0x02) q += 4; // sample_description_index
          if (flags & 0x08) def = buf.readUInt32BE(q);
        }
        const tfdt = find(buf, ["tfdt"], ...inner);
        if (tfdt && start === null) {
          const p = tfdt.start + tfdt.header;
          start = buf[p] === 1 ? Number(buf.readBigUInt64BE(p + 4)) : buf.readUInt32BE(p + 4);
        }
        for (const trun of findAll(buf, "trun", ...inner)) {
          const p = trun.start + trun.header;
          const flags = buf.readUIntBE(p + 1, 3);
          const count = buf.readUInt32BE(p + 4);
          let q = p + 8;
          if (flags & 0x001) q += 4; // data_offset
          if (flags & 0x004) q += 4; // first_sample_flags
          const per = ((flags & 0x100) ? 4 : 0) + ((flags & 0x200) ? 4 : 0) + ((flags & 0x400) ? 4 : 0) + ((flags & 0x800) ? 4 : 0);
          if (flags & 0x100) {
            for (let i = 0; i < count && q + 4 <= trun.start + trun.size; i += 1, q += per) duration += buf.readUInt32BE(q);
          } else {
            duration += count * def;
          }
        }
        break; // one track per SourceBuffer: the first traf is enough
      }
    }
  } catch { /* keep what was read */ }
  return start === null ? null : { start, duration };
}

/**
 * What makes two init segments interchangeable: per track its timescale, handler and sample description (codec +
 * its config). Two players of the same quality build byte-different inits (durations, ids) with the same signature.
 * Falls back to a hash of the whole init.
 */
function initSignature(buf) {
  const h = crypto.createHash("sha1");
  let parts = 0;
  try {
    const moov = find(buf, ["moov"]);
    if (moov) {
      for (const trak of boxes(buf, moov.start + moov.header, moov.start + moov.size).filter((b) => b.type === "trak")) {
        const inner = [trak.start + trak.header, trak.start + trak.size];
        const mdhd = find(buf, ["mdia", "mdhd"], ...inner);
        const hdlr = find(buf, ["mdia", "hdlr"], ...inner);
        const stsd = find(buf, ["mdia", "minf", "stbl", "stsd"], ...inner);
        if (!mdhd || !stsd) continue;
        const p = mdhd.start + mdhd.header;
        h.update(String(buf.readUInt32BE(p + (buf[p] === 1 ? 20 : 12))));
        if (hdlr) h.update(buf.subarray(hdlr.start + hdlr.header + 8, hdlr.start + hdlr.header + 12));
        h.update(buf.subarray(stsd.start, stsd.start + stsd.size));
        parts += 1;
      }
    }
  } catch { parts = 0; }
  return parts ? h.digest("hex") : crypto.createHash("sha1").update(buf).digest("hex");
}

/** Identity of a fragment's media (first 64 KB of its mdat payloads + total size): equal for the same segment
 *  fetched by two players, whatever time stamps each put in front of it. */
function mediaHash(buf) {
  const h = crypto.createHash("sha1");
  let total = 0;
  for (const b of boxes(buf)) {
    if (b.type !== "mdat") continue;
    const payload = buf.subarray(b.start + b.header, b.start + b.size);
    total += payload.length;
    if (total - payload.length < 65536) h.update(payload.subarray(0, 65536));
  }
  return total ? `${h.digest("hex")}:${total}` : "";
}

/** Copy of a media chunk with every tfdt moved back by `delta` (track timescale units). */
function shiftTfdt(buf, delta) {
  if (!delta) return buf;
  const out = Buffer.from(buf);
  for (const moof of boxes(out).filter((b) => b.type === "moof")) {
    for (const traf of boxes(out, moof.start + moof.header, moof.start + moof.size).filter((b) => b.type === "traf")) {
      const tfdt = find(out, ["tfdt"], traf.start + traf.header, traf.start + traf.size);
      if (!tfdt) continue;
      const p = tfdt.start + tfdt.header;
      if (out[p] === 1) out.writeBigUInt64BE(BigInt(Math.max(0, Number(out.readBigUInt64BE(p + 4)) - delta)), p + 4);
      else out.writeUInt32BE(Math.max(0, out.readUInt32BE(p + 4) - delta) >>> 0, p + 4);
    }
  }
  return out;
}

module.exports = { boxes, find, segmentKind, parseInit, parseMedia, initSignature, mediaHash, shiftTfdt };
