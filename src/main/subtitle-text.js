// Subtitle text for the PC player and the Remote (iPhone, TV): decoding legacy encodings, sidecar files next to a
// video, and conversion to WebVTT (what the iPhone's <track> and the TV app read).
"use strict";

const fs = require("fs");
const path = require("path");

const SIDECAR_EXTENSIONS = new Set([".srt", ".vtt", ".ass", ".ssa"]);
const LANGUAGE_NAMES = { vi: "Tiếng Việt", en: "English", zh: "中文", ja: "日本語", ko: "한국어", fr: "Français", th: "ไทย" };
const LANGUAGE_CODES = { vi: "vi", vie: "vi", vn: "vi", vietsub: "vi", en: "en", eng: "en", zh: "zh", chi: "zh", zho: "zh", chs: "zh", cht: "zh", ja: "ja", jpn: "ja", ko: "ko", kor: "ko", fr: "fr", fre: "fr", fra: "fr", th: "th", tha: "th" };

/** Subtitle files come in many encodings; Vietnamese ones are often UTF-16 or Windows-1258. */
function decodeSubtitleBuffer(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || []);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Not valid UTF-8: try legacy Windows code pages.
  }
  for (const label of ["windows-1258", "windows-1252"]) {
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      // Label not supported by this ICU build; try the next one.
    }
  }
  return Buffer.from(bytes).toString("latin1");
}

function normalizeStem(value) {
  return String(value || "").normalize("NFKD").toLowerCase().replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "");
}

/** "Tap 5.vi" -> "vi"; "Tap 5 [Vietsub]" -> "vi"; unknown -> "". */
function languageOf(subtitleStem, videoStem) {
  const rest = String(subtitleStem).slice(String(videoStem).length).toLowerCase();
  for (const token of rest.split(/[^a-z]+/).filter(Boolean).reverse()) {
    if (LANGUAGE_CODES[token]) return LANGUAGE_CODES[token];
  }
  return "";
}

/**
 * Sidecar subtitles of a video: files in the same folder whose name starts with the video's name
 * ("Tap 5.mkv" -> "Tap 5.srt", "Tap 5.vi.srt", "Tap 5.en.ass"). Vietnamese first, then by name.
 * entries: the folder's file names (one readdir per folder, shared by its videos).
 */
function findSidecarSubtitles(videoPath, entries) {
  const dir = path.dirname(videoPath);
  const videoStem = path.parse(videoPath).name;
  const key = normalizeStem(videoStem);
  if (!key) return [];
  const found = [];
  for (const name of entries || []) {
    const ext = path.extname(name).toLowerCase();
    if (!SIDECAR_EXTENSIONS.has(ext)) continue;
    const stem = name.slice(0, -ext.length);
    if (!normalizeStem(stem).startsWith(key)) continue;
    const startsSame = stem.toLowerCase().startsWith(videoStem.toLowerCase());
    const lang = startsSame ? languageOf(stem, videoStem) : "";
    found.push({ path: path.join(dir, name), name, ext, lang, label: LANGUAGE_NAMES[lang] || (startsSame && stem.length > videoStem.length ? stem.slice(videoStem.length).replace(/^[\s._\-[(]+|[\])\s]+$/g, "") || "Phụ đề" : "Phụ đề") });
  }
  return found.sort((a, b) => (a.lang === "vi" ? 0 : 1) - (b.lang === "vi" ? 0 : 1) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

async function readSubtitleText(filePath) {
  return decodeSubtitleBuffer(await fs.promises.readFile(filePath));
}

function vttTime(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
}

function parseClock(text) {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(String(text).trim());
  if (!m) return NaN;
  const frac = m[4] ? Number(m[4].padEnd(3, "0")) / 1000 : 0;
  return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + frac;
}

/** SRT -> WebVTT: comma decimals, numbering dropped, simple <i>/<b>/<u> kept, font tags dropped. */
function srtToVtt(text) {
  const out = ["WEBVTT", ""];
  const blocks = String(text).replace(/\r\n?/g, "\n").split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split("\n").filter((l, i) => !(i === 0 && /^\d+$/.test(l.trim())));
    const timing = lines.findIndex((l) => l.includes("-->"));
    if (timing < 0) continue;
    const [a, b] = lines[timing].split("-->");
    const start = parseClock(a);
    const end = parseClock(String(b).trim().split(/\s+/)[0]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const body = lines.slice(timing + 1).map((l) => l.replace(/<\/?font[^>]*>/gi, "").replace(/\{\\[^}]*\}/g, "")).join("\n").trim();
    if (body) out.push(`${vttTime(start)} --> ${vttTime(end)}`, body, "");
  }
  return out.join("\n");
}

/** One ASS line as WebVTT cue text: italics and bold kept (<i>, <b>), every other override dropped. */
function assText(raw) {
  const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const open = { i: false, b: false };
  let out = "";
  let last = 0;
  const re = /\{([^}]*)\}/g;
  let m;
  while ((m = re.exec(raw))) {
    out += esc(raw.slice(last, m.index));
    last = re.lastIndex;
    for (const [, tag, value] of m[1].matchAll(/\\([ib])(\d+)/g)) {
      const on = Number(value) > 0;
      if (on !== open[tag]) {
        out += on ? `<${tag}>` : `</${tag}>`;
        open[tag] = on;
      }
    }
  }
  out += esc(raw.slice(last));
  if (open.b) out += "</b>";
  if (open.i) out += "</i>";
  return out.replace(/\\N/gi, "\n").replace(/\\h/g, " ").replace(/<(i|b)><\/(i|b)>/g, "").trim();
}

/** ASS/SSA -> WebVTT: the Dialogue lines only; italics and bold kept, other styling and drawings dropped. */
function assToVtt(text) {
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  let format = null;
  let inEvents = false;
  const cues = [];
  for (const line of lines) {
    const t = line.trim();
    if (/^\[.*\]$/.test(t)) { inEvents = /^\[events\]$/i.test(t); continue; }
    if (!inEvents) continue;
    if (/^format:/i.test(t)) { format = t.slice(7).split(",").map((s) => s.trim().toLowerCase()); continue; }
    if (!/^dialogue:/i.test(t) || !format) continue;
    const parts = t.slice(9).split(",");
    const field = (name) => parts[format.indexOf(name)];
    const body = assText(parts.slice(format.indexOf("text")).join(",")
      .replace(/\{[^}]*\\p[1-9][^}]*\}.*?(\{[^}]*\\p0[^}]*\}|$)/g, "")); // vector drawings dropped
    const start = parseClock(field("start"));
    const end = parseClock(field("end"));
    if (body && Number.isFinite(start) && Number.isFinite(end) && end > start) cues.push({ start, end, body });
  }
  cues.sort((a, b) => a.start - b.start);
  return ["WEBVTT", "", ...cues.flatMap((c) => [`${vttTime(c.start)} --> ${vttTime(c.end)}`, c.body, ""])].join("\n");
}

/** Any sidecar subtitle file as WebVTT text. */
async function sidecarToVtt(filePath) {
  const text = await readSubtitleText(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".vtt") return /^﻿?WEBVTT/.test(text) ? text.replace(/^﻿/, "") : `WEBVTT\n\n${text}`;
  if (ext === ".ass" || ext === ".ssa") return assToVtt(text);
  return srtToVtt(text);
}

module.exports = { decodeSubtitleBuffer, readSubtitleText, findSidecarSubtitles, srtToVtt, assToVtt, sidecarToVtt, SIDECAR_EXTENSIONS, LANGUAGE_NAMES };
