// Tests for src/main/vault-encode.js + vault-hls.js and the re-encode path of vault-jobs.js.
// Pure helpers always run; the real encodes need vendor/ffmpeg (npm run build:vendor). Hardware encoders
// (NVENC / QSV / AMF) are only found outside the Claude Code sandbox; without them the CPU encoders are used.
// Run: node scripts/test-vault-encode.js        (VISUBLY_ENCODE_FULL=0 skips the real encodes)
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const enc = require("../src/main/vault-encode");
const hls = require("../src/main/vault-hls");
const vc = require("../src/main/vault-crypto");
const store = require("../src/main/vault-store");
const { VaultJobs } = require("../src/main/vault-jobs");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail ? "  -> " + detail : ""}`);
const root = path.resolve(__dirname, "..");
const ffmpegPath = path.join(root, "vendor", "ffmpeg", "ffmpeg.exe");
const ffprobePath = path.join(root, "vendor", "ffmpeg", "ffprobe.exe");
const device = { id: "device-t", name: "PC-T", secret: crypto.randomBytes(32) };

function idle(jobs) {
  if (!jobs.isActive()) return Promise.resolve();
  return new Promise((resolve) => jobs.once("idle", resolve));
}

/** Same ffprobe summary as vault-ipc probeMedia (subset). */
function probe(file) {
  const r = spawnSync(ffprobePath, ["-v", "error", "-show_entries",
    "format=duration,size,format_name:stream=codec_type,codec_name,codec_tag_string,width,height,pix_fmt,avg_frame_rate,channels:stream_tags=language,title",
    "-of", "json", file], { encoding: "utf8", windowsHide: true });
  const json = JSON.parse(r.stdout || "{}");
  const streams = json.streams || [];
  const video = streams.find((s) => s.codec_type === "video");
  const [a, b] = String((video && video.avg_frame_rate) || "0/1").split("/").map(Number);
  return {
    duration: Number(json.format && json.format.duration) || 0,
    size: Number(json.format && json.format.size) || 0,
    container: (json.format && json.format.format_name) || "",
    width: (video && video.width) || 0,
    height: (video && video.height) || 0,
    videoCodec: (video && video.codec_name) || "",
    videoTag: (video && video.codec_tag_string) || "",
    pixFmt: (video && video.pix_fmt) || "",
    fps: b ? a / b : 0,
    audio: streams.filter((s) => s.codec_type === "audio").map((s) => ({ codec: s.codec_name, channels: s.channels || 2 })),
    subtitles: streams.filter((s) => s.codec_type === "subtitle").map((s, index) => ({ index, codec: s.codec_name, language: (s.tags && s.tags.language) || "", title: (s.tags && s.tags.title) || "" })),
    error: video ? null : "no-video"
  };
}

async function readAll(reader) {
  const parts = [];
  for await (const piece of reader.chunks(0, reader.size - 1)) parts.push(piece);
  await reader.close();
  return Buffer.concat(parts);
}

/**
 * 1.7.0 speed-up of the quality analysis: the step grows while results point the same way, the search stops as
 * soon as keeping the original is certain, and it starts from this PC's learned result. Checked on synthetic
 * curves (VMAF falls and bitrate halves every 6 q, like CQ encoding): the result must be what the full search finds.
 */
async function searchTests(range) {
  check("same direction twice -> step doubles (capped by the range)",
    enc.nextQuality(range, [{ q: 25, score: 98, min: 97 }, { q: 29, score: 97, min: 96 }], 95) === 36 &&
    enc.nextQuality(range, [{ q: 25, score: 90, min: 88 }, { q: 21, score: 93, min: 90 }], 95) === 16);

  const ck = (evals, src) => enc.certainKeep(evals, 95, src);
  check("certain keep: a failing q already needs >= 90 % of the source bitrate", (ck([{ q: 30, score: 93, min: 90, kbps: 2800 }], 3000) || {}).q === 30);
  check("not certain: the heavy q passes (a higher q may save enough)", ck([{ q: 30, score: 96, min: 94, kbps: 2800 }], 3000) === null);
  check("not certain: a passing q is already small enough (noisy point ignored)",
    ck([{ q: 30, score: 96, min: 94, kbps: 2000 }, { q: 34, score: 93, min: 90, kbps: 2800 }], 3000) === null);
  check("not certain without the source bitrate", ck([{ q: 30, score: 93, min: 90, kbps: 2800 }], 0) === null);

  const uhqRange = enc.qRange("hevc_nvenc", "uhq");
  const hinted = enc.hintedRange(uhqRange, { q: 32, step: 1 });
  check("learned hint: start there with its step", hinted.start === 32 && hinted.step === 1 && hinted.min === uhqRange.min && hinted.max === uhqRange.max);
  check("hint outside the range / missing -> default range", enc.hintedRange(uhqRange, { q: 60, step: 1 }) === uhqRange && enc.hintedRange(uhqRange, null) === uhqRange);
  check("hint step never above the default step", enc.hintedRange(uhqRange, { q: 30, step: 9 }).step === uhqRange.step);

  // Synthetic sources: VMAF falls linearly with q, the worst sample sits `gap` below, bitrate halves every 6 q.
  const curve = ({ base, slope, gap, kbps18 }) => (q) => {
    const score = Math.min(100, base - slope * (q - 18));
    return { q, score, min: score - gap, kbps: kbps18 * 2 ** (-(q - 18) / 6) };
  };
  const target = 95;
  const passQ = (f) => {
    let best = null;
    for (let q = uhqRange.min; q <= uhqRange.max; q += 1) if (f(q).score >= target && f(q).min >= target - 4) best = q;
    return best;
  };
  const verdictOf = (search, f, srcKbps) => {
    const v = enc.keepVerdict(search.chosen, target, search.chosen.kbps * 100, srcKbps * 100);
    return search.keep ? true : v.keepOriginal;
  };
  let cases = 0;
  let sameQ = 0;
  let fullOk = 0;
  let sameVerdict = 0;
  let plainEvals = 0;
  let hintEvals = 0;
  let earlyStops = 0;
  let earlyEvals = 0;
  let fullEvalsWhenKept = 0;
  for (const base of [97, 98.5, 100]) {
    for (const slope of [0.25, 0.4, 0.6, 0.9]) {
      for (const gap of [0, 2, 3.5]) {
        for (const ratio of [0.35, 0.6, 0.85, 1.2]) {
          const f = curve({ base, slope, gap, kbps18: 8000 });
          const truth = passQ(f);
          // Source bitrate relative to the bitrate the boundary q needs: < 1/0.9 means re-encoding cannot save 10 %.
          const srcKbps = truth === null ? f(uhqRange.min).kbps * ratio : f(truth).kbps / ratio;
          const evaluate = async (q) => f(q);
          const full = await enc.searchQuality({ range: uhqRange, target, evaluate });
          const fast = await enc.searchQuality({ range: uhqRange, target, evaluate, sourceKbps: srcKbps });
          const learned = truth === null ? null : await enc.searchQuality({ range: enc.hintedRange(uhqRange, { q: truth + (cases % 3) - 1, step: 1 }), target, evaluate });
          cases += 1;
          if (learned === null || learned.chosen.q === truth) sameQ += 1;
          if (truth === null || full.chosen.q === truth) fullOk += 1;
          const fullKeep = verdictOf(full, f, srcKbps);
          if (fullKeep === verdictOf(fast, f, srcKbps)) sameVerdict += 1;
          if (fast.keep) {
            earlyStops += 1;
            earlyEvals += fast.evaluations.length;
            fullEvalsWhenKept += full.evaluations.length;
          }
          if (learned) {
            plainEvals += full.evaluations.length;
            hintEvals += learned.evaluations.length;
          }
        }
      }
    }
  }
  check(`full search finds the highest passing q (${fullOk}/${cases})`, fullOk === cases);
  check(`learned start finds the same q (${sameQ}/${cases})`, sameQ === cases);
  check(`early stop never changes the keep / encode verdict (${sameVerdict}/${cases})`, sameVerdict === cases);
  check(`early stop saves tries (${earlyStops} stops: ${earlyEvals} tries instead of ${fullEvalsWhenKept})`, earlyStops > 0 && earlyEvals < fullEvalsWhenKept);
  check(`learned start needs fewer tries (${hintEvals} instead of ${plainEvals})`, hintEvals < plainEvals);

  // Learned history (vault-ipc): stored per encoder / profile / height / quality, survives the settings sanitizer.
  const ipc = require("../src/main/vault-ipc");
  const stats = ipc.sanitizeEncodeStats({
    "hevc_nvenc|uhq|1080": { fps: 39.3, analyzeSec: 134, n: 117, qs: { visual: [32, 33, 31, 32, 32, "x", 99], compact: [36] } },
    "hevc_nvenc|uhq|720": { qs: { visual: [30, 30, 31] } },
    "hevc_nvenc|uhq|1440": { qs: { visual: Array.from({ length: 40 }, (_, i) => 20 + (i % 5)) } },
    "bad key": { fps: 10 }
  }, {});
  check("stats sanitizer keeps q history, drops bad values, caps the length",
    JSON.stringify(stats["hevc_nvenc|uhq|1080"].qs) === JSON.stringify({ visual: [32, 33, 31, 32, 32], compact: [36] }) &&
    stats["hevc_nvenc|uhq|1080"].fps === 39.3 && stats["hevc_nvenc|uhq|1440"].qs.visual.length === 24 && !stats["bad key"]);
  check("an entry with only q results (analysed, not encoded yet) is kept with fps null",
    stats["hevc_nvenc|uhq|720"] && stats["hevc_nvenc|uhq|720"].fps === null && stats["hevc_nvenc|uhq|720"].n === 0);
  const hint = (key) => ipc.qualityHintFrom(stats, key);
  const h1080 = hint({ encoder: "hevc_nvenc", profile: "uhq", height: 1080, quality: "visual" });
  check("hint = median of this PC's results, step from their spread", h1080 && h1080.q === 32 && h1080.step === 1);
  const wide = ipc.qualityHintFrom({ "hevc_nvenc|uhq|1080": { qs: { visual: [28, 32, 36, 30, 34] } } }, { encoder: "hevc_nvenc", profile: "uhq", height: 1080 });
  check("wide spread -> bigger first step", wide && wide.q === 32 && wide.step === 3);
  check("no hint with under 3 results, or for another quality / height",
    hint({ encoder: "hevc_nvenc", profile: "uhq", height: 1080, quality: "compact" }) === null &&
    hint({ encoder: "hevc_nvenc", profile: "uhq", height: 2160, quality: "visual" }) === null &&
    hint({ encoder: "hevc_nvenc", profile: "hq", height: 1080, quality: "visual" }) === null);
}

async function pureTests() {
  // samplePoints
  check("short video -> one sample from the start", JSON.stringify(enc.samplePoints(6)) === "[0]");
  const pts = enc.samplePoints(3600);
  check("long video -> 4 samples inside 5..95 %", pts.length === 4 && pts[0] >= 180 && pts[3] <= 3600 * 0.95);

  // quality search: target 95, step 4 from 25
  const range = { min: 16, max: 36, start: 25, step: 4 };
  check("search starts at the default", enc.nextQuality(range, [], 95) === 25);
  check("good -> try smaller file", enc.nextQuality(range, [{ q: 25, score: 96, min: 94 }], 95) === 29);
  check("bad -> try better quality", enc.nextQuality(range, [{ q: 25, score: 93, min: 90 }], 95) === 21);
  check("bracketed -> interpolate, rounded to the safe side", enc.nextQuality(range, [{ q: 25, score: 96, min: 94 }, { q: 29, score: 93, min: 91 }], 95) === 26);
  check("bracketed, crossing near the bad end -> one below it", enc.nextQuality(range, [{ q: 25, score: 99, min: 98 }, { q: 33, score: 94.9, min: 94 }], 95) === 32);
  check("bad only on the worst sample -> interpolate on it", enc.nextQuality(range, [{ q: 25, score: 97, min: 95 }, { q: 29, score: 96, min: 89 }], 95) === 27);
  check("converged -> stop", enc.nextQuality(range, [{ q: 26, score: 96, min: 94 }, { q: 27, score: 94, min: 91 }], 95) === null);
  check("worst sample too low counts as bad", enc.nextQuality(range, [{ q: 25, score: 96, min: 89 }], 95) === 21);
  check("max reached -> stop", enc.nextQuality(range, [{ q: 36, score: 97, min: 96 }], 95) === null);
  const chosen = enc.chooseQuality(range, [{ q: 25, score: 96, min: 94 }, { q: 29, score: 95.2, min: 93 }, { q: 33, score: 92, min: 88 }], 95);
  check("choose the smallest file that passes", chosen.q === 29);
  check("nothing passes -> best quality tried", enc.chooseQuality(range, [{ q: 21, score: 90, min: 85 }, { q: 25, score: 88, min: 80 }], 95).q === 21);
  check("near miss (93.5 vs 95) still encodes", !enc.keepVerdict({ score: 93.5, min: 90 }, 95, 50, 100).keepOriginal);
  check("quality out of reach (grain/noise) -> keep original", enc.keepVerdict({ score: 74.5, min: 73.8 }, 95, 20, 100).keepOriginal && /nhiễu/.test(enc.keepVerdict({ score: 74.5, min: 73.8 }, 95, 20, 100).reason));
  check("worst sample far below -> keep original", enc.keepVerdict({ score: 95.5, min: 88 }, 95, 20, 100).keepOriginal);
  check("saves under 10 % -> keep original", enc.keepVerdict({ score: 96, min: 94 }, 95, 95, 100).keepOriginal && /nén tốt/.test(enc.keepVerdict({ score: 96, min: 94 }, 95, 95, 100).reason));
  await searchTests(range);
  check("VMAF parse", enc.parseVmaf("[Parsed_libvmaf_4 @ 0x] VMAF score: 93.626309\n") === 93.626309 && enc.parseVmaf("nope") === null);

  // arguments
  const hevc = enc.videoArgs("hevc_nvenc", 26, { fps: 23.976, pixFmt: "yuv420p" }).args.join(" ");
  check("HEVC: hvc1 tag (iPhone), 2 s GOP, 8-bit stays 8-bit", hevc.includes("-tag:v hvc1") && hevc.includes("-g 48") && !hevc.includes("p010le"));
  const hevc10 = enc.videoArgs("libx265", 22, { fps: 30, pixFmt: "yuv420p10le", colorTransfer: "smpte2084" }).args.join(" ");
  check("HEVC 10-bit HDR keeps 10-bit + colour info", hevc10.includes("yuv420p10le") && hevc10.includes("main10") && hevc10.includes("-color_trc smpte2084"));
  const uhq = enc.videoArgs("hevc_nvenc", 30, { fps: 30, pixFmt: "yuv420p" }, { profile: "uhq" });
  const uhqArgs = uhq.args.join(" ");
  check("NVENC uhq profile: p7 + tune uhq, 10-bit Main10 even for 8-bit sources", uhq.tenBit && uhqArgs.includes("-preset p7 -tune uhq") && uhqArgs.includes("-pix_fmt p010le -profile:v main10") && !uhqArgs.includes("-bf"));
  check("NVENC uhq without 10-bit support stays 8-bit", !enc.videoArgs("hevc_nvenc", 30, { fps: 30 }, { profile: "uhq", tenBitOk: false }).tenBit);
  check("NVENC hq profile = previous settings", enc.videoArgs("hevc_nvenc", 26, { fps: 30 }, { profile: "hq" }).args.join(" ").includes("-preset p6 -tune hq"));
  check("CPU tiers from thread count", enc.cpuTier(8) === "light" && enc.cpuTier(12) === "medium" && enc.cpuTier(16) === "strong" && enc.cpuTier(32) === "strong");
  check("SVT-AV1 preset by CPU tier, one faster above 1080p",
    enc.svtPreset("strong", { width: 1920, height: 1080 }) === 6 && enc.svtPreset("medium", {}) === 7 && enc.svtPreset("light", { width: 1920, height: 1080 }) === 8 && enc.svtPreset("light", { width: 3840, height: 2160 }) === 9);
  check("SVT-AV1 args use the tier preset", enc.videoArgs("libsvtav1", 32, { fps: 25, width: 1920, height: 1080 }, { profile: "strong" }).args.join(" ").includes("-preset 6"));
  check("x265 works harder on strong CPUs", enc.videoArgs("libx265", 22, { fps: 30 }, { profile: "strong" }).args.join(" ").includes("-preset medium") && enc.videoArgs("libx265", 22, { fps: 30 }, { profile: "light" }).args.join(" ").includes("-preset fast"));
  check("profiles of detected encoders", enc.profileOf("hevc_nvenc", { uhq: true }) === "uhq" && enc.profileOf("hevc_nvenc", {}) === "hq" && enc.profileOf("libsvtav1", { cpu: "medium" }) === "medium" && enc.profileOf("hevc_qsv", {}) === "default");
  check("uhq has its own quality range", enc.qRange("hevc_nvenc", "uhq").start === 30 && enc.qRange("hevc_nvenc", "hq").start === 25 && enc.qRange("libsvtav1", "light").start === 32);
  const av1 = enc.videoArgs("libsvtav1", 32, { fps: 25 });
  check("AV1 always 10-bit", av1.tenBit && av1.args.join(" ").includes("yuv420p10le"));
  check("AV1 without 10-bit support stays 8-bit", !enc.videoArgs("av1_nvenc", 32, { fps: 25 }, { tenBitOk: false }).tenBit);
  const audio = enc.audioArgs({ audio: [{ codec: "aac" }, { codec: "ac3", channels: 6 }, { codec: "flac", channels: 8 }] }).join(" ");
  check("audio: AAC copied, AC-3 / FLAC -> AAC (8 ch -> 5.1)", audio.includes("-c:a:0 copy") && audio.includes("-c:a:1 aac -b:a:1 512k") && audio.includes("-ac:a:2 6"));
  check("source video size estimate", enc.estimateSourceVideoBytes({ duration: 100, videoBitrate: 8e6 }) === 1e8 && enc.estimateSourceVideoBytes({ duration: 10, size: 1e7, audio: [{ bitrate: 128000 }] }) === 1e7 - 160000);
  check("codec strings", enc.codecString({ videoCodec: "hevc", width: 1920, height: 1080, tenBit: true }) === "hvc1.2.4.L120.B0" && enc.codecString({ videoCodec: "av1", width: 3840, height: 2160, tenBit: true }) === "av01.0.12M.10");

  // WebVTT
  const vtt = hls.toWebVtt("﻿1\r\n00:00:01,000 --> 00:00:02,500\r\nXin chào\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nTạm biệt\r\n");
  check("SRT -> WebVTT", vtt.startsWith("WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nXin chào") && !/^\d+$/m.test(vtt));
  check("WebVTT stays as is", hls.toWebVtt("WEBVTT\n\nx") === "WEBVTT\n\nx");

  // playlist from a fake index: fragments every 2 s, 13 s long
  const index = { initEnd: 1000, mediaEnd: 14000, timescale: 1000, durationSec: 13, fragments: [0, 2, 4, 6, 8, 10, 12].map((t, i) => ({ time: t * 1000, offset: 1000 + i * 2000 })) };
  const { text, segments } = hls.buildPlaylist(index, { uri: "v.mp4" });
  check("playlist groups fragments into ~6 s segments", segments.length === 3 && segments[0].duration === 6 && segments[2].end === 14000 && Math.abs(segments[2].duration - 1) < 1e-9);
  check("playlist has init map + byte ranges", text.includes('#EXT-X-MAP:URI="v.mp4",BYTERANGE="1000@0"') && text.includes("#EXT-X-BYTERANGE:6000@1000") && text.trim().endsWith("#EXT-X-ENDLIST"));
  return sidxPure({ ...index, trackId: 1, hasSidx: false });
}

/** sidx view of the fake index: box layout, references, and the virtual byte view. */
async function sidxPure(index) {
  const view = hls.sidxView(index, { fallbackDuration: 13 });
  check("sidx view built", Boolean(view));
  if (!view) return;
  const b = view.sidx;
  const refs = [];
  for (let i = 0, p = 40; i < b.readUInt16BE(38); i += 1, p += 12) refs.push({ size: b.readUInt32BE(p), duration: b.readUInt32BE(p + 4), sap: b.readUInt32BE(p + 8) });
  check("sidx box: version 1, track 1, timescale, 7 references", b.toString("latin1", 4, 8) === "sidx" && b.readUInt32BE(0) === b.length && b.readUInt8(8) === 1 && b.readUInt32BE(12) === 1 && b.readUInt32BE(16) === 1000 && refs.length === 7);
  check("sidx references cover the fragments exactly", refs.slice(0, 6).every((r) => r.size === 2000) && refs[6].size === 1000 && refs.reduce((n, r) => n + r.size, 0) === index.mediaEnd - index.initEnd && refs.every((r) => r.sap === 0x90000000));
  check("sidx durations: 2 s each, the last one up to the end", refs.slice(0, 6).every((r) => r.duration === 2000) && refs[6].duration === 1000);
  check("view size = media without mfra + sidx", view.size === index.mediaEnd + b.length);
  check("no sidx view when the file has one already / no track / absolute offsets", hls.sidxView({ ...index, hasSidx: true }) === null && hls.sidxView({ ...index, trackId: 0 }) === null && hls.sidxView({ ...index, relativeOffsets: false }) === null);
  // with an audio track: one sidx per track, the first pointing past the second
  const audio = { id: 2, timescale: 48000, handler: "soun", fragments: index.fragments.map((f) => ({ time: (f.time / 1000) * 48000, offset: f.offset })) };
  const both = hls.sidxView({ ...index, others: [audio] }, { fallbackDuration: 13 });
  const box1 = hls.boxHeader(both.sidx, 0);
  const box2 = hls.boxHeader(both.sidx, box1.end);
  check("audio track gets its own sidx (Chromium seeks need it)", both.tracks.join() === "1,2" && box1.type === "sidx" && box2.type === "sidx" && box2.end === both.sidx.length
    && both.sidx.readUInt32BE(12) === 1 && both.sidx.readUInt32BE(box1.end + 12) === 2 && both.sidx.readUInt32BE(box1.end + 16) === 48000
    && Number(both.sidx.readBigUInt64BE(28)) === box2.size && Number(both.sidx.readBigUInt64BE(box1.end + 28)) === 0 && both.sidx.readUInt32BE(box1.end + 44) === 96000);
  const gappy = hls.sidxView({ ...index, others: [{ ...audio, fragments: audio.fragments.slice(1) }] }, { fallbackDuration: 13 });
  check("a track missing a fragment time is left out, video still indexed", gappy && gappy.tracks.join() === "1");
  const long = { ...index, mediaEnd: 1000 + 70000 * 10, durationSec: 0, fragments: Array.from({ length: 70000 }, (_, i) => ({ time: i * 500, offset: 1000 + i * 10 })) };
  const longView = hls.sidxView(long);
  check("over 65,535 fragments -> references span several", longView && longView.sidx.readUInt16BE(38) === 35000 && longView.sidx.readUInt32BE(40) === 20);
  // the virtual view over a fake reader: [init | sidx | fragments], any range
  const fileBytes = Buffer.alloc(index.mediaEnd + 300);
  for (let i = 0; i < fileBytes.length; i += 1) fileBytes[i] = (i * 7) & 255;
  let closed = false;
  const fake = {
    size: fileBytes.length,
    async *chunks(start, end) { for (let p = start; p <= end; p += 777) yield fileBytes.subarray(p, Math.min(end, p + 776) + 1); },
    async close() { closed = true; }
  };
  const vr = hls.viewReader(fake, view);
  const read = async (s0, e0) => { const parts = []; for await (const c of vr.chunks(s0, e0)) parts.push(c); return Buffer.concat(parts); };
  const expected = Buffer.concat([fileBytes.subarray(0, 1000), b, fileBytes.subarray(1000, index.mediaEnd)]);
  const whole = await read(0, vr.size - 1);
  const across = await read(990, 1000 + b.length + 25);
  check("view reader: whole file and ranges across the sidx", whole.equals(expected) && across.equals(expected.subarray(990, 1000 + b.length + 26)));
  await vr.close();
  check("view reader closes the underlying reader", closed);
}

function makeSource(dir) {
  const file = path.join(dir, "Phim thử nghiệm.mkv");
  const srt = path.join(dir, "embedded.srt");
  fs.writeFileSync(srt, "1\n00:00:00,500 --> 00:00:02,000\nPhụ đề nhúng\n\n2\n00:00:03,000 --> 00:00:05,000\nDòng thứ hai\n");
  const r = spawnSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30,noise=alls=8:allf=t",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-i", srt, "-t", "10", "-map", "0:v", "-map", "1:a", "-map", "2:s",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p",
    "-c:a", "flac", "-c:s", "srt", "-metadata:s:s:0", "language=vie", file], { windowsHide: true, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`source encode failed: ${r.stderr}`);
  fs.rmSync(srt);
  return file;
}

async function encodeTests() {
  const detected = await enc.detectEncoders(ffmpegPath, { force: true });
  check("detects an HEVC and an AV1 encoder", Boolean(detected.hevc && detected.av1), JSON.stringify({ hevc: detected.hevc, av1: detected.av1 }));
  check("software fallbacks always listed", detected.all.libx265.ok && detected.all.libsvtav1.ok);
  results.push(`info - encoders: HEVC=${detected.hevc && `${detected.hevc.name}/${detected.hevc.profile}`}, AV1=${detected.av1 && `${detected.av1.name}/${detected.av1.profile}`}, H.264=${detected.h264 && detected.h264.name}`);
  check("detected encoders carry a device profile", Boolean(detected.hevc && detected.hevc.profile && detected.av1 && detected.av1.profile));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-vault-encode-"));
  try {
    const srcDir = path.join(tmp, "src");
    fs.mkdirSync(srcDir);
    const source = makeSource(srcDir);
    const srcProbe = probe(source);
    check("test source: H.264 + FLAC + embedded subtitle", srcProbe.videoCodec === "h264" && srcProbe.audio[0].codec === "flac" && srcProbe.subtitles.length === 1);

    const vault = await store.Vault.create(path.join(tmp, "vault"));
    await vault.acquire();
    const trashed = [];
    const jobs = new VaultJobs({
      getVault: () => vault,
      probe: async (file) => probe(file),
      makeThumb: async () => Buffer.from("jpeg"),
      trash: async (file) => trashed.push(file),
      freeSpace: async () => ({ free: 500 * 1024 ** 3, total: 1000 * 1024 ** 3 }),
      reserveBytes: 0,
      encoder: {
        pick: async (format) => detected[format],
        fallback: async (name) => enc.fallbackEncoder(detected, name),
        analyze: (o) => enc.analyze({ ...o, ffmpegPath }),
        encode: (o) => enc.encode({ ...o, ffmpegPath }),
        extractSubtitles: (o) => enc.extractTextSubtitles({ ...o, ffmpegPath })
      }
    });
    const stagesSeen = new Set();
    jobs.on("update", (list) => list.forEach((j) => j.stage && stagesSeen.add(j.stage)));

    // AV1, plain vault, quality "compact"
    const t0 = Date.now();
    jobs.enqueueImport([{ path: source, size: fs.statSync(source).size }], { format: "av1", quality: "compact" });
    await idle(jobs);
    let job = jobs.list()[0];
    check("AV1 import finishes", job.status === "done", JSON.stringify(job.error));
    results.push(`info - AV1 (${job.encode && job.encode.encoder}) q=${job.encode && job.encode.q} VMAF=${job.encode && job.encode.vmaf} in ${Date.now() - t0} ms, ${job.result && job.result.sizeBefore} -> ${job.result && job.result.sizeAfter} bytes`);
    check("analyze + encode stages ran", stagesSeen.has("analyze") && stagesSeen.has("encode") && stagesSeen.has("verify"));
    if (job.status === "done") {
      const meta = await vault.readMeta(job.result.itemId);
      check("meta: av1 / .mp4 / 10-bit / fragmented", meta.format === "av1" && meta.ext === ".mp4" && meta.tenBit && meta.media.fragmented && meta.encode.vmaf > 0, JSON.stringify({ f: meta.format, e: meta.ext, t: meta.tenBit }));
      check("embedded subtitle kept as SRT", meta.subtitles.length === 1 && /vie/.test(meta.subtitles[0].name) && (await vault.readSubtitle(meta.id, 0)).buffer.toString("utf8").includes("Phụ đề nhúng"));
      const file = path.join(vault.itemDir(meta.id), meta.video);
      const out = probe(file);
      check("output plays as AV1 + AAC (FLAC re-encoded)", out.videoCodec === "av1" && out.audio[0] && out.audio[0].codec === "aac", JSON.stringify(out));
      check("output duration matches", Math.abs(out.duration - srcProbe.duration) < 0.3, `${out.duration} vs ${srcProbe.duration}`);
      const { reader } = await vault.openVideo(meta.id);
      const readAt = (offset, length) => vc.readRange(reader, offset, length);
      const index = await hls.readFragmentIndex(readAt, reader.size);
      await reader.close();
      check("fragment index readable (mfra)", Boolean(index && index.fragments.length >= 4), JSON.stringify(index && { n: index.fragments.length }));
      check("original not trashed without the option", trashed.length === 0 && fs.existsSync(source));
    }

    // HEVC, locked vault, delete original
    const { recoveryCode } = await vault.enableLock("2468", device);
    check("lock enabled for the HEVC run", Boolean(recoveryCode));
    const copy = path.join(srcDir, "copy.mkv");
    fs.copyFileSync(source, copy);
    stagesSeen.clear();
    const t1 = Date.now();
    jobs.enqueueImport([{ path: copy, size: fs.statSync(copy).size }], { format: "hevc", deleteOriginal: true });
    await idle(jobs);
    job = jobs.list().find((j) => j.source.path === copy);
    check("HEVC import into a locked vault finishes", job.status === "done", JSON.stringify(job.error));
    results.push(`info - HEVC (${job.encode && job.encode.encoder}) q=${job.encode && job.encode.q} VMAF=${job.encode && job.encode.vmaf} in ${Date.now() - t1} ms`);
    check("predicted size known after the analysis (shown during the encode)", job.encode && job.encode.predictedTotal > 0 && job.encode.profile === detected.hevc.profile,
      JSON.stringify(job.encode && { p: job.encode.predictedTotal, profile: job.encode.profile }));
    if (job.status === "done") {
      const meta = await vault.readMeta(job.result.itemId);
      check("HEVC item is encrypted, hvc1", meta.encrypted && meta.format === "hevc" && meta.media.videoTag === "hvc1");
      const files = fs.readdirSync(vault.itemDir(meta.id)).sort().join(",");
      check("no readable names on disk", files === "meta.vsm,sub-0.vsb,thumb.vsb,video.vsv", files);
      const { reader } = await vault.openVideo(meta.id);
      const plain = await readAll(reader);
      const decoded = path.join(tmp, "check.mp4");
      fs.writeFileSync(decoded, plain);
      const out = probe(decoded);
      check("decrypted output is HEVC hvc1", out.videoCodec === "hevc" && out.videoTag === "hvc1", JSON.stringify(out));
      check("sha256 recorded = decrypted bytes", crypto.createHash("sha256").update(plain).digest("hex") === meta.sha256);
      check("original trashed after verify", trashed.includes(copy));
    }

    // cancel during the encode stops FFmpeg and leaves nothing behind
    const copy2 = path.join(srcDir, "copy2.mkv");
    fs.copyFileSync(source, copy2);
    const before = (await vault.listItems()).length;
    jobs.enqueueImport([{ path: copy2 }], { format: "av1" });
    await new Promise((resolve) => {
      const onUpdate = (list) => {
        const j = list.find((x) => x.source && x.source.path === copy2);
        if (j && (j.stage === "encode" || j.stage === "analyze")) {
          jobs.off("update", onUpdate);
          jobs.cancel(j.id);
          resolve();
        }
      };
      jobs.on("update", onUpdate);
    });
    await idle(jobs);
    job = jobs.list().find((j) => j.source.path === copy2);
    const leftovers = fs.readdirSync(path.join(vault.dir, store.TMP_DIR || ".tmp")).length;
    check("cancel during analysis / encode", job.status === "cancelled" && (await vault.listItems()).length === before && leftovers === 0, `${job.status} items=${(await vault.listItems()).length} tmp=${leftovers}`);

    // lock during the encode -> waits for unlock, then starts over and finishes
    const copy3 = path.join(srcDir, "copy3.mkv");
    fs.copyFileSync(source, copy3);
    jobs.enqueueImport([{ path: copy3 }], { format: "hevc" });
    await new Promise((resolve) => {
      const onUpdate = (list) => {
        const j = list.find((x) => x.source && x.source.path === copy3);
        if (j && j.stage === "encode") {
          jobs.off("update", onUpdate);
          vault.lock();
          jobs.onLocked();
          resolve();
        }
      };
      jobs.on("update", onUpdate);
    });
    // FFmpeg needs a moment to stop (slower when the machine is busy): wait for the status, not a fixed delay.
    for (let t = 0; t < 100 && jobs.list().find((j) => j.source.path === copy3).status === "running"; t += 1) await new Promise((r) => setTimeout(r, 100));
    job = jobs.list().find((j) => j.source.path === copy3);
    check("lock during encode -> waiting for unlock", job.status === "waiting-unlock", job.status);
    await vault.unlockWithPin("2468", device);
    jobs.onUnlocked();
    await idle(jobs);
    job = jobs.list().find((j) => j.source.path === copy3);
    check("after unlock the encode runs again and finishes", job.status === "done", JSON.stringify(job.error));

    // a file that does not shrink -> original kept as is
    const tiny = path.join(srcDir, "already-small.mp4");
    spawnSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=gray:s=640x360:rate=30", "-t", "6",
      "-c:v", "libx264", "-preset", "veryslow", "-crf", "40", "-pix_fmt", "yuv420p", tiny], { windowsHide: true });
    jobs.enqueueImport([{ path: tiny }], { format: "hevc" });
    await idle(jobs);
    job = jobs.list().find((j) => j.source.path === tiny);
    if (job.result && job.result.keptOriginal) {
      const meta = await vault.readMeta(job.result.itemId);
      check("already small -> kept original", meta.format === "keep" && meta.ext === ".mp4" && job.encode.reason.length > 0);
    } else {
      results.push(`info - tiny file was re-encoded (prediction ${job.encode && job.encode.predictedBytes} vs ${job.encode && job.encode.sourceVideoBytes}); keep-original path not hit`);
      check("tiny file import finishes", job.status === "done", JSON.stringify(job.error));
    }

    // VMAF frame alignment: an MP4 source (fine timestamps) vs the Matroska sample (1 ms) used to pair
    // each frame with the previous one at 30 fps (score ~75 on clean moving video).
    const clean = path.join(srcDir, "clean30.mp4");
    spawnSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-t", "8",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-pix_fmt", "yuv420p", clean], { windowsHide: true });
    const cleanProbe = probe(clean);
    const firstQ = enc.ENCODERS[detected.hevc.name].q.min;
    const a = await enc.analyze({ ffmpegPath, src: clean, probe: cleanProbe, encoder: detected.hevc.name, beforeStep: async () => {} });
    const best = a.evaluations.slice().sort((x, y) => x.q - y.q)[0];
    check("VMAF pairs the right frames (clean 30 fps MP4 reaches the target)", a.reachedTarget && a.score >= 95 && !a.keepOriginal, JSON.stringify({ score: a.score, q: a.q, best, firstQ }));
    await vault.release();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Hover previews of a Kho encode are read through a loopback server (vault-ipc previewSource). With mp4 (the
 * 'mfra' index used) each clip seeks straight to its place; without it FFmpeg walks the fragments from the start
 * for every clip (14/12: long videos ran past the 5 minute limit and the preview was skipped).
 */
async function previewSeekTest(file) {
  const http = require("node:http");
  const size = fs.statSync(file).size;
  let served = 0; // bytes the clips read: the walk from the start reads most of the file once per clip
  const server = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    res.writeHead(m ? 206 : 200, { "Content-Length": end - start + 1, "Accept-Ranges": "bytes", ...(m ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}), "Content-Type": "video/mp4" });
    const body = fs.createReadStream(file, { start, end, highWaterMark: 16 * 1024 });
    body.on("data", (d) => { served += d.length; });
    res.on("close", () => body.destroy());
    body.pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/video`;
  try {
    const withIndex = await enc.makePreview({ ffmpegPath, src: url, duration: 120, height: 90, sec: 15, mp4: true });
    const withIndexBytes = served;
    served = 0;
    const without = await enc.makePreview({ ffmpegPath, src: url, duration: 120, height: 90, sec: 15, mp4: false });
    check("preview of a Kho fMP4 through the loopback: made with the mfra index", withIndex.length > 1024 && without.length > 1024);
    check("preview: the mfra index reads far less of the file", withIndexBytes * 2 < served, `${withIndexBytes} vs ${served} bytes (file ${size})`);
    const mkv = path.join(path.dirname(file), "clip.mkv");
    spawnSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-t", "20", "-c", "copy", mkv], { windowsHide: true });
    const fromMkv = await enc.makePreview({ ffmpegPath, src: mkv, duration: 20, height: 90, sec: 10, mp4: false });
    check("preview of an MKV (no mov-only option)", fromMkv.length > 1024);
  } finally {
    server.close();
    if (server.closeAllConnections) server.closeAllConnections();
  }
}

/**
 * The desktop player's 'sidx' view on a real fragmented MP4 written like the vault writes it (to a pipe):
 * FFmpeg (= Chromium's demuxer) must stop walking the fragments at open, and still read every packet.
 */
async function sidxRealTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-vault-sidx-"));
  try {
    const src = path.join(tmp, "frag.mp4");
    const fd = fs.openSync(src, "w");
    const r = spawnSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-t", "120", "-c:v", "libx264", "-preset", "ultrafast", "-g", "15", "-c:a", "aac", "-b:a", "64k",
      "-movflags", "+frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1"], { stdio: ["ignore", fd, "pipe"], windowsHide: true });
    fs.closeSync(fd);
    if (r.status !== 0) throw new Error(`fragmented source failed: ${r.stderr}`);
    const reader = await vc.PlainFileReader.open(src);
    const index = await hls.readFragmentIndex((o, l) => vc.readRange(reader, o, l), reader.size);
    const view = hls.sidxView(index, { fallbackDuration: 120 });
    check("real fMP4: index with ~240 fragments and a sidx view for video + audio", Boolean(index && index.fragments.length >= 230 && view && index.trackId > 0 && view.tracks.length === 2), JSON.stringify(index && { n: index.fragments.length, track: index.trackId }));
    await previewSeekTest(src);
    if (!view) return;
    const out = path.join(tmp, "view.mp4");
    fs.writeFileSync(out, await readAll(hls.viewReader(reader, view)));
    const moofsAtOpen = (f) => {
      const t = spawnSync(ffprobePath, ["-v", "trace", "-show_entries", "format=duration", "-of", "csv=p=0", f], { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
      return (t.stderr.match(/type:'moof' parent:'root'/g) || []).length;
    };
    const before = moofsAtOpen(src);
    const after = moofsAtOpen(out);
    check("FFmpeg demuxer: without sidx it reads every fragment at open, with the view only a few", before >= 230 && after < 40, `${before} -> ${after}`);
    // The duration may differ by the last audio frame (the sidx counts video time).
    const packets = (f) => {
      const lines = spawnSync(ffprobePath, ["-v", "error", "-count_packets", "-show_entries", "stream=nb_read_packets:format=duration", "-of", "csv=p=0", f], { encoding: "utf8", windowsHide: true }).stdout.trim().split(/\r?\n/);
      return { packets: lines.slice(0, -1).join(","), duration: Number(lines[lines.length - 1]) };
    };
    const p0 = packets(src);
    const p1 = packets(out);
    check("view plays every packet of both tracks, same duration", p0.packets === p1.packets && Math.abs(p0.duration - p1.duration) < 0.1, JSON.stringify([p0, p1]));
    const seek = spawnSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-ss", "95", "-i", out, "-frames:v", "1", "-f", "null", "-"], { windowsHide: true });
    check("seeking in the view works", seek.status === 0);
    await reader.close();
    // Absolute data offsets (no default_base_moof): moving the fragments would break them -> no view.
    const abs = path.join(tmp, "absolute.mp4");
    const fd2 = fs.openSync(abs, "w");
    spawnSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30", "-t", "6", "-c:v", "libx264", "-preset", "ultrafast", "-g", "15",
      "-movflags", "+frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"], { stdio: ["ignore", fd2, "pipe"], windowsHide: true });
    fs.closeSync(fd2);
    const absReader = await vc.PlainFileReader.open(abs);
    const absIndex = await hls.readFragmentIndex((o, l) => vc.readRange(absReader, o, l), absReader.size);
    await absReader.close();
    check("fMP4 with absolute data offsets: indexed for HLS, but no sidx view", Boolean(absIndex) && absIndex.relativeOffsets === false && hls.sidxView(absIndex) === null, JSON.stringify(absIndex && { rel: absIndex.relativeOffsets }));
    const progressive = path.join(tmp, "progressive.mp4");
    spawnSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30", "-t", "3", "-c:v", "libx264", "-preset", "ultrafast", "-movflags", "+faststart", progressive], { windowsHide: true });
    let reads = 0;
    const progReader = await vc.PlainFileReader.open(progressive);
    const progIndex = await hls.readFragmentIndex((o, l) => { reads += 1; return vc.readRange(progReader, o, l); }, progReader.size);
    await progReader.close();
    check("progressive MP4: ruled out with one small read", progIndex === null && reads === 1, String(reads));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

(async () => {
  await pureTests();
  if (fs.existsSync(ffmpegPath) && fs.existsSync(ffprobePath)) await sidxRealTest();
  if (process.env.VISUBLY_ENCODE_FULL !== "0") {
    if (fs.existsSync(ffmpegPath) && fs.existsSync(ffprobePath)) await encodeTests();
    else results.push("skip - vendor/ffmpeg missing: run npm run build:vendor for the real encode tests");
  }
  console.log(results.join("\n"));
  const failed = results.filter((line) => line.startsWith("FAIL")).length;
  const passed = results.filter((line) => line.startsWith("ok")).length;
  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.log(results.join("\n"));
  console.error(error);
  process.exit(1);
});
