// Tests for src/main/media-gaps.js (holes in downloaded videos) and how the Kho uses it (vault-jobs.js: the
// "Cần xác nhận" status, the gap warning, the expected end of an encode). Pure parts always run; the real files
// need vendor/ffmpeg (npm run build:vendor). Run: node scripts/test-media-gaps.js
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const gaps = require("../src/main/media-gaps");
const hls = require("../src/main/vault-hls");
const encoding = require("../src/main/vault-encode");
const store = require("../src/main/vault-store");
const { VaultJobs, expectedEnd, gapWarning } = require("../src/main/vault-jobs");

const root = path.resolve(__dirname, "..");
const ffmpegPath = path.join(root, "vendor", "ffmpeg", "ffmpeg.exe");
const ffprobePath = path.join(root, "vendor", "ffmpeg", "ffprobe.exe");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail ? "  -> " + detail : ""}`);
const near = (a, b, tol = 0.05) => Math.abs(a - b) <= tol;

function pure() {
  // levels: decided 14/12 (under 2 min a note, 2–5 min yellow, over 5 min red)
  check("level: nothing", gaps.levelOf(0) === "none");
  check("level: 119 s is a note", gaps.levelOf(119) === "note");
  check("level: 2 min is yellow", gaps.levelOf(120) === "warn");
  check("level: 5 min is still yellow", gaps.levelOf(300) === "warn");
  check("level: over 5 min is red", gaps.levelOf(301) === "red");

  // stts runs -> holes
  const runs = [{ count: 150, delta: 3000 }, { count: 1, delta: 903000 }, { count: 300, delta: 3000 }];
  const h = gaps.holesFromRuns(runs, 90000, 0.066);
  check("stts: one hole of 10 s after 151 frames", h.holes.length === 1 && near(h.holes[0].at, 0.066 + 151 / 30) && near(h.holes[0].len, 10), JSON.stringify(h.holes));
  check("stts: end includes the hole", near(h.end, 0.066 + (450 * 3000 + 903000) / 90000));

  const v = (holes, end, start = 0) => ({ start, end, holes });
  // clean file
  let r = gaps.classify(v([], 100), v([], 100));
  check("classify: no holes", r.kind === "none" && r.level === "none" && !r.fix);
  // 0cb55ab download: both streams jump over the same holes
  r = gaps.classify(v([{ at: 10, len: 10 }, { at: 40, len: 10 }], 100), v([{ at: 10.02, len: 9.98 }, { at: 40, len: 10 }], 100));
  check("classify: synced holes need nothing", r.kind === "synced" && near(r.missingSec, 20, 0.1) && !r.fix, JSON.stringify(r));
  // MIDA-768 shape: the picture keeps its holes, the sound was joined end to end
  r = gaps.classify(v([{ at: 40.066, len: 10 }, { at: 100.066, len: 10 }, { at: 160.066, len: 10 }], 300.066), v([], 270.04));
  check("classify: squeezed sound", r.kind === "audio-squeezed" && near(r.driftSec, 30, 0.1) && r.fix && r.fix.stream === "audio", JSON.stringify(r));
  check("classify: holes go back at the sound's own times", r.fix && r.fix.inserts.map((i) => i.at).join() === "40.066,90.066,140.066", JSON.stringify(r.fix));
  // MIDA-807 shape: ran early 10 s, jumped back into step, a shared hole, then squeezed again; plus sound dropouts
  const v807 = [{ at: 370, len: 10 }, { at: 2390, len: 10 }, { at: 2500, len: 10 }, { at: 2600, len: 10 }];
  const a807 = [{ at: 430, len: 9.99 }, { at: 2390.02, len: 9.98 }, { at: 2550, len: 2 }];
  r = gaps.classify(v(v807, 3000), v(a807, 2980));
  check("classify: jump back into step + dropouts (MIDA-807)", r.kind === "audio-squeezed" && r.fix && r.fix.inserts.length === 4, JSON.stringify(r));
  check("classify: the jump back is a negative insert", r.fix && r.fix.inserts[1].len < 0 && near(r.fix.inserts[1].at, 430), JSON.stringify(r.fix && r.fix.inserts));
  check("classify: dropouts count as missing", r.missingSec > 40 && r.missingSec < 43, String(r.missingSec));
  // the other way round
  r = gaps.classify(v([], 80), v([{ at: 20, len: 10 }], 90));
  check("classify: squeezed picture", r.kind === "video-squeezed" && r.fix && r.fix.stream === "video" && near(r.fix.inserts[0].at, 20));
  // holes that do not add up
  r = gaps.classify(v([{ at: 20, len: 10 }], 200), v([], 150));
  check("classify: mismatch is reported, never fixed", r.kind === "mismatch" && !r.fix && near(r.refEnd, 150));
  // ends far apart with no holes: one stream simply stops early
  r = gaps.classify(v([], 200), v([], 170));
  check("classify: sound stopping early is no hole", r.kind === "mismatch" && r.level === "none" && near(r.refEnd, 170));
  // no sound at all
  r = gaps.classify(v([{ at: 5, len: 400 }], 500), null);
  check("classify: picture only", r.kind === "synced" && r.level === "red");

  // filters
  const af = gaps.audioFixFilter([{ at: 40.066, len: 10 }, { at: 430.01, len: -9.992 }]);
  check("audio filter: shift + silence", af === "asetpts='PTS+(10.000*gte(T,40.066)-9.992*gte(T,430.010))/TB',aresample=async=1:min_hard_comp=0.1:first_pts=0", af);
  check("video filter", gaps.videoFixFilter([{ at: 20, len: 10 }]) === "setpts='PTS+(10.000*gte(T,20.000))/TB'");
  check("no inserts, no filter", gaps.audioFixFilter([]) === "" && gaps.videoFixFilter(null) === "");

  // suspicion from ffprobe's stream summary (vault-ipc probeMedia)
  check("suspect: stream lengths disagree", gaps.suspect({ videoDuration: 7216.9, audioDuration: 6596.7 }));
  check("suspect: fewer frames than the length", gaps.suspect({ videoDuration: 100, audioDuration: 100, videoFrames: 2400, frameRate: 30 }));
  check("suspect: a normal file is not", !gaps.suspect({ videoDuration: 100, audioDuration: 100.02, videoFrames: 3000, frameRate: 30 }));

  // vault-jobs helpers
  check("expected end: shorter stream when not fixed", expectedEnd({ duration: 7216.9 }, { videoEnd: 7216.9, audioEnd: 6596.7, refEnd: 7216.9 }, false) === 6596.7);
  check("expected end: longer stream once fixed", expectedEnd({ duration: 7216.9 }, { videoEnd: 7216.9, audioEnd: 6596.7, refEnd: 7216.9 }, true) === 7216.9);
  check("expected end: probe's stream lengths without a scan", expectedEnd({ duration: 120, videoDuration: 120, audioDuration: 100 }, null, false) === 100);
  check("expected end: format length as before", expectedEnd({ duration: 120 }, null, false) === 120);
  const w = gapWarning({ kind: "audio-squeezed", missingSec: 620, holes: 62, level: "red", driftSec: 620 }, { fixApplied: true });
  check("warning: fixed, red, no title", w.code === "gaps" && w.level === "red" && /khoảng 10 phút \(62 chỗ\)/.test(w.message) && /chỉnh khớp/.test(w.message), w.message);
  const w2 = gapWarning({ kind: "audio-squeezed", missingSec: 620, holes: 62, level: "red", driftSec: 620 }, { fixApplied: false, keep: true });
  check("warning: not fixed tells how", /HEVC hoặc AV1/.test(w2.message), w2.message);
}

function run(args) {
  const r = spawnSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", ...args], { encoding: "utf8", maxBuffer: 32 << 20 });
  return r;
}

async function realFiles(dir) {
  if (!fs.existsSync(ffmpegPath)) {
    check("real files skipped (no vendor/ffmpeg)", true);
    return;
  }
  // A download whose sound was squeezed: picture 0–5 s, hole, 15–25 s; a 15 s tone with no hole.
  const sq = path.join(dir, "squeezed.mp4");
  let r = run(["-f", "lavfi", "-i", "testsrc=d=15:s=320x240:r=30", "-f", "lavfi", "-i", "sine=f=440:d=15",
    "-filter_complex", "[0:v]setpts='PTS+10/TB*gte(T,5)'[v]", "-map", "[v]", "-map", "1:a", "-c:v", "libx264", "-preset", "ultrafast", "-g", "30",
    "-fps_mode", "passthrough", "-c:a", "aac", "-b:a", "96k", sq]);
  check("made a squeezed MP4", r.status === 0 && fs.existsSync(sq), r.stderr);
  const report = await gaps.scanFile({ file: sq });
  check("moov scan: squeezed sound found", report && report.source === "moov" && report.kind === "audio-squeezed", JSON.stringify(report));
  check("moov scan: one hole of 10 s at 5 s", report && report.fix && report.fix.inserts.length === 1 && near(report.fix.inserts[0].at, 5, 0.1) && near(report.fix.inserts[0].len, 10, 0.1), JSON.stringify(report && report.fix));

  // The Kho's fix, keep format: picture copied, sound re-encoded around the hole (vault-encode encode copyVideo).
  const fixed = path.join(dir, "fixed.mp4");
  const job = encoding.encode({ ffmpegPath, src: sq, probe: { videoCodec: "h264", pixFmt: "yuv420p", audio: [{ codec: "aac", channels: 1 }] }, copyVideo: true, audioFilter: gaps.audioFixFilter(report.fix.inserts) });
  const out = fs.createWriteStream(fixed);
  const closed = new Promise((resolve) => out.on("close", resolve));
  job.stream.pipe(out);
  const { outTimeSec } = await job.wait();
  await closed;
  check("remux reaches the picture's end (no encode-incomplete)", outTimeSec > 24, String(outTimeSec));
  const f = await gaps.openFile(fixed);
  const index = await hls.readFragmentIndex(f.readAt, f.size);
  const after = await gaps.scanFragmented(f.readAt, f.size, index);
  await f.close();
  check("fixed file: sound ends with the picture", after && after.kind === "synced" && after.driftSec === 0 && near(after.audioEnd, after.videoEnd, 0.5), JSON.stringify(after));
  const sd = spawnSync(ffmpegPath, ["-hide_banner", "-nostats", "-i", fixed, "-vn", "-af", "silencedetect=n=-50dB:d=3", "-f", "null", "-"], { encoding: "utf8" });
  const start = Number((/silence_start: ([\d.]+)/.exec(sd.stderr) || [])[1]);
  const end = Number((/silence_end: ([\d.]+)/.exec(sd.stderr) || [])[1]);
  check("fixed file: silence exactly where the picture has its hole", near(start, 5, 0.1) && near(end, 15, 0.1), `${start}–${end}`);

  // A Kho encode that went in squeezed before this fix: found from the fragment index + last moofs.
  const frag = path.join(dir, "squeezed-frag.mp4");
  r = run(["-i", sq, "-c", "copy", "-movflags", "+frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", frag]);
  const g = await gaps.openFile(frag);
  const fragReport = await gaps.scanFragmented(g.readAt, g.size, await hls.readFragmentIndex(g.readAt, g.size));
  await g.close();
  check("fMP4: sound running ahead found", fragReport && fragReport.kind === "audio-squeezed" && near(fragReport.driftSec, 10, 0.5), JSON.stringify(fragReport));
  check("fMP4 is not read as progressive MP4", (await (async () => { const h = await gaps.openFile(frag); const x = await gaps.scanMp4(h.readAt, h.size); await h.close(); return x; })()) === null);

  // MPEG-TS: no sample table, every packet is read.
  const ts = path.join(dir, "squeezed.ts");
  r = run(["-i", sq, "-c", "copy", "-f", "mpegts", ts]);
  const tsReport = await gaps.scanPackets({ ffprobePath, file: ts, videoIndex: 0, audioIndex: 1 });
  check("TS packet scan: squeezed sound found", tsReport && tsReport.kind === "audio-squeezed" && tsReport.fix && near(tsReport.fix.inserts[0].len, 10, 0.2), JSON.stringify(tsReport));
}

// ---- the Kho: "Cần xác nhận" --------------------------------------------------------------------------------

function idle(jobs) {
  if (!jobs.isActive()) return Promise.resolve();
  return new Promise((resolve) => jobs.once("idle", resolve));
}

async function confirmFlow(dir) {
  const vaultDir = path.join(dir, "kho");
  const src = path.join(dir, "src");
  fs.mkdirSync(src);
  const vault = await store.Vault.create(vaultDir);
  const reports = {
    "red.mp4": { source: "moov", kind: "synced", missingSec: 400, holes: 40, level: "red", driftSec: 0, videoEnd: 900, audioEnd: 900, refEnd: 900, fix: null },
    "warn.mp4": { source: "moov", kind: "audio-squeezed", missingSec: 180, holes: 18, level: "warn", driftSec: 180, videoEnd: 900, audioEnd: 720, refEnd: 900, fix: { stream: "audio", inserts: [{ at: 10, len: 180 }] } }
  };
  const logs = [];
  const jobs = new VaultJobs({
    getVault: () => vault,
    probe: async () => ({ duration: 900, width: 1280, height: 720, videoCodec: "h264", audio: [{ codec: "aac", channels: 2 }] }),
    scanGaps: async ({ file }) => reports[path.basename(file).replace(/^(ok|no)-/, "")] || null,
    makeThumb: async () => null,
    trash: async () => {},
    freeSpace: async () => ({ free: 500 * 1024 ** 3, total: 1000 * 1024 ** 3 }),
    reserveBytes: 0,
    log: (level, message) => logs.push(`${level} ${message}`)
  });
  const write = (name) => {
    const file = path.join(src, name);
    fs.writeFileSync(file, crypto.randomBytes(256 * 1024));
    return file;
  };
  const red = write("red.mp4");
  let waiting = 0;
  jobs.on("idle", (counts) => { waiting += counts.waiting || 0; });
  const [id] = jobs.enqueueImport([{ path: red }], {});
  await idle(jobs);
  let job = jobs.list().find((j) => j.id === id);
  check("red, not confirmed: waits in confirm", job.status === "confirm" && job.confirm && job.confirm.level === "red", JSON.stringify(job));
  check("confirm does not keep the queue active", !jobs.isActive());
  check("idle counts the waiting video", waiting === 1);
  check("confirm job kept across a restart", jobs.snapshot().some((d) => d.qid === id));
  check("same file not queued twice while waiting", jobs.enqueueImport([{ path: red }], {}).length === 0);
  check("log line has no title", logs.some((l) => l.includes(id) && l.includes("synced")) && !logs.some((l) => l.includes("red.mp4")), logs.join(" | "));
  check("confirm() runs it", jobs.confirm(id));
  await idle(jobs);
  job = jobs.list().find((j) => j.id === id);
  check("after Vẫn chuyển: done with a red note", job.status === "done" && job.warning && job.warning.code === "gaps" && job.warning.level === "red", JSON.stringify(job.warning || job.error));
  const item = (await vault.listItems()).find((i) => i.id === job.result.itemId);
  check("item keeps the gap report", item && item.gaps && item.gaps.level === "red" && item.gaps.missingSec === 400 && item.gaps.checkedAt > 0, JSON.stringify(item && item.gaps));

  // accepted in the dialog: no second question
  const ok = write("ok-red.mp4");
  const [id2] = jobs.enqueueImport([{ path: ok, gapsConfirmed: true }], {});
  await idle(jobs);
  check("confirmed in the dialog: goes straight in", jobs.list().find((j) => j.id === id2).status === "done");

  // Huỷ on the card
  const no = write("no-red.mp4");
  const [id3] = jobs.enqueueImport([{ path: no }], {});
  await idle(jobs);
  check("waiting job can be cancelled", jobs.cancel(id3) && jobs.list().find((j) => j.id === id3).status === "cancelled" && fs.existsSync(no));

  // yellow: only a note; no encoder here, so the sound cannot be fixed (kept as it is)
  const warn = write("warn.mp4");
  const [id4] = jobs.enqueueImport([{ path: warn }], {});
  await idle(jobs);
  job = jobs.list().find((j) => j.id === id4);
  check("yellow goes in without asking", job.status === "done" && job.warning && job.warning.level === "warn", JSON.stringify(job.warning || job.error));
  check("yellow without an encoder: not fixed, says so", job.warning && /chưa chỉnh được/.test(job.warning.message) && !job.result.gapsFixed, job.warning && job.warning.message);
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-gaps-"));
  try {
    pure();
    await realFiles(dir);
    await confirmFlow(dir);
  } catch (error) {
    check("no exception", false, error.stack || error.message);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const line of results) console.log(line);
  const failed = results.filter((l) => l.startsWith("FAIL")).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
