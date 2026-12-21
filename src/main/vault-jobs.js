// Vault job queue: transfer into the vault, take out, encrypt / decrypt everything, move the vault folder.
// One job runs at a time (they are disk bound). No Electron: tested by scripts/test-vault-store.js.
//
// Safety rules
//   import   copy (+ encrypt) into .tmp -> re-read and compare SHA-256 with the source -> commit -> only then
//            trash the original (when asked). Same drive + no lock + delete original = a plain rename.
//   export   decrypt to <name>.part -> compare with the SHA-256 recorded at import -> rename.
//   convert  write the other form into .tmp/<id>.new -> verify -> swap folders (recoverable, see cleanupTemp).
//   move     copy/rename everything into <target>/.moving first; the header written at the target is the commit
//            point; the old folder is deleted only after that. A journal makes crashes recoverable (recoverMove).
"use strict";

const { EventEmitter } = require("node:events");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const vc = require("./vault-crypto");
const store = require("./vault-store");
const { MOVED_MARK } = require("./vault-set");
const mediaGaps = require("./media-gaps");
const vresume = require("./vault-resume");
const { purgeFile } = require("./discard-file");
const { downloadNeeds } = require("./cloud-files");

const { vaultError } = vc;
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const DEFAULT_RESERVE = 5 * GiB;
const CLOUD_RESERVE = 1 * GiB;
const EXPORT_RESERVE = 100 * MiB;
const EMIT_INTERVAL_MS = 200;
const SPACE_CHECK_BYTES = 256 * MiB;
const MAX_SUBTITLE_BYTES = 20 * MiB;
const MAX_FINISHED = 200;
const PREVIEW_TRIES = 2; // a hover preview is tried twice before the video counts as failed
const MAX_LISTED_FAILURES = 200; // failures kept on a finished job's card
// The GPU encoder may fail just after Windows wakes up (its device was reset over the sleep): an encode that fails
// this soon after a wake keeps its part and runs again from it, once per wake ("Máy ngủ vẫn chạy tiếp").
const WAKE_RETRY_MS = 10 * 60000;
const SUBTITLE_EXTS = new Set([".srt", ".vtt", ".ass", ".ssa"]); // ASS / SSA are stored as SRT
const ACTIVE = new Set(["queued", "running", "paused", "waiting-unlock"]);
// "Cần xác nhận": an import that found more than 5 minutes missing in its video (media-gaps.js) and was not
// confirmed when it was added (a download handed over unattended, or the dialog's scan had not finished). It waits
// off the lanes, does not keep the PC awake, and goes back to the queue with "Vẫn chuyển".
const CONFIRM = "confirm";
const PENDING = (status) => ACTIVE.has(status) || status === CONFIRM;
// Keep format, but the sound needs its holes back: the video is copied (not re-encoded) into a fragmented MP4 with
// the sound re-encoded around the holes. Codecs an MP4 carries and both players read.
const REMUX_CODECS = new Map([["h264", "avc1"], ["hevc", "hvc1"], ["av1", "av01"]]);
const FINISHED = new Set(["done", "error", "cancelled"]);
const KEY_TYPES = new Set(["import", "export", "encrypt-all", "decrypt-all", "check", "repair"]);
// "Chạy ngay" may stop these and run them again later: an import commits in one rename at the very end, encrypt /
// decrypt-all skip items already converted. Exports (partly moved out) and moves are never interrupted.
const PREEMPTABLE = new Set(["import", "encrypt-all", "decrypt-all", "previews"]);
// Lanes (1.7.0, bảng L). "enc": re-encodes, up to MAX_ENCODES side by side when the machine gains from it (hardware
// encoder, options.parallelOk): measured on an RTX 3060, two NVENC encodes give ~1.9× the total throughput of one.
// "copy:<drive>": plain copies / encryption, kept originals, exports; one per drive (two copies on one disk only
// fight for it). "bg": hover previews, made after the video is in the Kho. "excl": encrypt / decrypt all and the
// whole-Kho move run alone. Next to them the "Phân tích trước" worker analyses the next video to encode.
const MAX_ENCODES = 2;
const aheadBusy = (a) => Boolean(a && (a.status === "running" || a.status === "paused"));
// Kept across a restart ("Đã nhớ hàng đợi"); a move recovers from its own journal instead.
const RESTORABLE = new Set(["import", "export", "encrypt-all", "decrypt-all", "previews"]);
const V_JOB_NAMES = { import: "Chuyển vào Kho", export: "Lấy video ra", "encrypt-all": "Mã hoá các video trong Kho", "decrypt-all": "Giải mã các video trong Kho", previews: "Tạo video xem trước", check: "Kiểm tra Kho", repair: "Thay bằng bản gốc" };
const FORMATS = new Set(["keep", "av1", "hevc"]);
const QUALITIES = new Set(["visual", "compact"]);
// Progress weights of a re-encode: quality analysis, encode (+ encrypt), read-back check.
const ANALYZE_WEIGHT = 10;
const ENCODE_WEIGHT = 82;
const VERIFY_WEIGHT = 8;
const SOURCE_CHANGED = "File gốc đã thay đổi trong lúc chép (có thể đang tải dở). Hãy thử lại khi file đã xong.";

const COVER_EXTS = new Set([".mp4", ".m4v", ".mov"]);

const STAGE_LABELS = {
  download: "Tải về từ iCloud",
  prepare: "Chuẩn bị",
  analyze: "Phân tích chất lượng",
  encode: "Nén",
  copy: "Chép vào Kho",
  encrypt: "Mã hoá",
  move: "Chuyển",
  verify: "Kiểm tra",
  finalize: "Hoàn tất",
  trash: "Xoá bản gốc",
  export: "Lấy ra",
  decrypt: "Giải mã",
  convert: "Chuyển đổi",
  commit: "Đổi sang thư mục mới",
  cleanup: "Dọn dẹp",
  preview: "Tạo video xem trước",
  fix: "Lấp chỗ thiếu",
  scan: "Quét video",
  "move-drive": "Chuyển sang ổ khác",
  "cloud-up": "Chờ iCloud tải lên",
  check: "Giải mã lại và so mã kiểm tra"
};

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= GiB) return `${(value / GiB).toFixed(1).replace(".", ",")} GB`;
  if (value >= MiB) return `${Math.round(value / MiB)} MB`;
  return `${Math.max(0, Math.round(value / 1024))} KB`;
}

/** Maps Node fs errors to messages people understand. */
function friendlyError(error) {
  if (error && error.code && !/^E[A-Z]+$/.test(error.code)) return error;
  const code = error && error.code;
  const map = {
    ENOSPC: ["disk-full", "Ổ đĩa đã đầy."],
    EFBIG: ["too-large-for-drive", "Ổ đĩa này (FAT32) không chứa được file lớn hơn 4 GB."],
    EACCES: ["no-access", "Không có quyền ghi vào thư mục này."],
    EPERM: ["no-access", "Không có quyền ghi vào thư mục này, hoặc file đang được mở ở chương trình khác."],
    EBUSY: ["busy", "File đang được một chương trình khác sử dụng."],
    ENOENT: ["missing", "Không tìm thấy file hoặc thư mục (ổ đĩa đã bị rút?)."],
    EIO: ["io", "Lỗi đọc/ghi ổ đĩa."]
  };
  const [mapped, message] = map[code] || ["failed", (error && error.message) || "Đã xảy ra lỗi."];
  return vaultError(mapped, message);
}

/** "khoảng 12 phút" / "khoảng 40 giây" / "khoảng 1 giờ 5 phút". */
function spanText(sec) {
  const s = Math.max(0, Number(sec) || 0);
  if (s < 60) return `khoảng ${Math.max(1, Math.round(s))} giây`;
  const min = Math.round(s / 60);
  if (min < 60) return `khoảng ${min} phút`;
  return `khoảng ${Math.floor(min / 60)} giờ${min % 60 ? ` ${min % 60} phút` : ""}`;
}

/** The line on a finished import whose original had holes (media-gaps.js). level: note | warn | red. */
function gapWarning(gaps, { fixApplied = false, keep = false } = {}) {
  const where = gaps.holes > 1 ? `${gaps.holes} chỗ` : "1 chỗ";
  let message;
  if (gaps.kind === "mismatch") {
    message = `Video gốc thiếu ${spanText(gaps.missingSec)} và tiếng lệch hình ${spanText(Math.abs(gaps.driftSec))}; không tự chỉnh được nên video được giữ như bản gốc.`;
  } else {
    message = `Video gốc thiếu ${spanText(gaps.missingSec)} (${where}): ở đó hình đứng yên, tiếng im.`;
    if (gaps.kind === "audio-squeezed" || gaps.kind === "video-squeezed") {
      message += fixApplied
        ? " Tiếng đã được chỉnh khớp lại với hình."
        : ` Bản gốc lệch tiếng ${spanText(Math.abs(gaps.driftSec))} và chưa chỉnh được${keep ? ": chuyển lại với định dạng HEVC hoặc AV1 để sửa" : ""}.`;
    }
  }
  return { code: "gaps", level: gaps.level, message };
}

/**
 * Where FFmpeg's progress (out_time) must get to: it stops at the end of the shorter output stream. With holes put
 * back both streams reach the longer one's end; otherwise the shorter one counts (a download whose sound is shorter
 * than its picture used to fail at the very end of every encode as "encode-incomplete", 13/12).
 */
function expectedEnd(probe, gaps, fixApplied) {
  if (gaps) {
    if (fixApplied) return gaps.refEnd;
    return gaps.audioEnd > 0 ? Math.min(gaps.videoEnd, gaps.audioEnd) : gaps.videoEnd;
  }
  const v = Number(probe && probe.videoDuration) || 0;
  const a = Number(probe && probe.audioDuration) || 0;
  if (v > 0 && a > 0) return Math.min(v, a);
  return Number(probe && probe.duration) || 0;
}

// ---- "Nén tiếp" (R1–R4, 14/12): an encode cut off by a quit goes on where it stopped ---------------------------
// job.resume = { format, quality, plan, src: { size, mtimeMs }, encrypted, memberId, audioFilter, doneSec, duration,
//   file, key, prev: { file, key } | null }: the analysis result (never done twice) and, for an encoder whose key
// frames start closed GOPs (vault-encode canResume), the half-written output in <drive>/.resume (file, key = its
// file key) plus the one it was continuing (prev) until the new one has passed it. Kept in the queue file (sealed
// with the vault key when there is a lock: the keys stay as private as the videos).

const RESUME_FILE_RE = /^[0-9a-f]{32}\.(vsv|mp4)$/;

function resumeFileOk(file) {
  return typeof file === "string" && path.isAbsolute(file) && RESUME_FILE_RE.test(path.basename(file)) && path.basename(path.dirname(file)) === store.RESUME_DIR;
}

function resumeToJson(r) {
  if (!r) return null;
  const part = (file, key) => (file ? { file, key: key ? key.toString("hex") : "" } : null);
  return {
    v: 1, format: r.format, quality: r.quality, plan: r.plan, src: r.src, encrypted: r.encrypted, memberId: r.memberId || "",
    // doneSec only tells the screen how far it got: in 30 s steps, so the queue file is not rewritten all the time.
    audioFilter: r.audioFilter || "", doneSec: Math.floor((r.doneSec || 0) / 30) * 30, duration: r.duration || 0,
    ...(part(r.file, r.key) || {}), prev: r.prev ? part(r.prev.file, r.prev.key) : null
  };
}

/** A kept job.resume back, checked (a damaged or foreign one is dropped: the job then starts from the beginning). */
function resumeFromJson(d) {
  if (!d || d.v !== 1 || !FORMATS.has(d.format) || d.format === "keep" || !d.plan || !d.plan.info || !d.plan.analysis) return null;
  if (typeof d.plan.info.name !== "string" || !Number.isFinite(Number(d.plan.analysis.q)) || !d.src || !(Number(d.src.size) > 0)) return null;
  const key = (hex, encrypted) => (encrypted && /^[0-9a-f]{64}$/.test(String(hex || "")) ? Buffer.from(hex, "hex") : null);
  const part = (p) => (p && resumeFileOk(p.file) && (!d.encrypted || key(p.key, true)) ? { file: p.file, key: key(p.key, d.encrypted) } : null);
  const file = part(d);
  return {
    format: d.format,
    quality: QUALITIES.has(d.quality) ? d.quality : "visual",
    plan: { format: d.format, info: { ...d.plan.info }, analysis: { ...d.plan.analysis, keepOriginal: false } },
    src: { size: Number(d.src.size), mtimeMs: Number(d.src.mtimeMs) },
    encrypted: Boolean(d.encrypted),
    memberId: /^[0-9a-f]{32}$/.test(String(d.memberId || "")) ? d.memberId : "",
    audioFilter: String(d.audioFilter || ""),
    doneSec: Number(d.doneSec) || 0,
    duration: Number(d.duration) || 0,
    file: file ? file.file : "",
    key: file ? file.key : null,
    prev: part(d.prev)
  };
}

/**
 * A full lock with the keys of job.resume sealed (sealResumeKeys): the raw keys leave memory, the half-written
 * outputs stay for after the PIN. False when there is nothing sealed to wait with (the caller drops the outputs).
 */
function parkResume(r) {
  if (!r || !r.sealed) return false;
  vc.wipe(r.key);
  r.key = null;
  if (r.prev) {
    vc.wipe(r.prev.key);
    r.prev.key = null;
  }
  return true;
}

/** Deletes the half-written outputs of job.resume (and wipes their keys); plan: keep the analysis result. */
async function dropResumeFiles(r, { plan = false } = {}) {
  if (!r) return;
  const files = [r.file, r.prev && r.prev.file].filter(Boolean);
  vc.wipe(r.key);
  if (r.prev) vc.wipe(r.prev.key);
  Object.assign(r, { file: "", key: null, prev: null });
  if (!plan) r.plan = null;
  for (const file of files) await fsp.rm(file, { force: true }).catch(() => {});
}

async function quickFingerprint(file, size) {
  const hash = crypto.createHash("sha256");
  const head = Buffer.alloc(8);
  head.writeBigUInt64BE(BigInt(size));
  hash.update(head);
  const handle = await fsp.open(file, "r");
  try {
    const span = Math.min(MiB, size);
    const first = Buffer.alloc(span);
    await handle.read(first, 0, span, 0);
    hash.update(first);
    if (size > span) {
      const last = Buffer.alloc(span);
      await handle.read(last, 0, span, size - span);
      hash.update(last);
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex").slice(0, 32);
}

/** Bytes under a folder (a leftover item folder, Kiểm tra Kho). */
async function dirSize(dir) {
  let total = 0;
  let list = [];
  try {
    list = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of list) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(p);
    else total += await fsp.stat(p).then((st) => st.size).catch(() => 0);
  }
  return total;
}

async function uniqueFilePath(dir, stem, ext) {
  for (let n = 1; n < 1000; n += 1) {
    const candidate = path.join(dir, n === 1 ? `${stem}${ext}` : `${stem} (${n})${ext}`);
    if (!(await store.exists(candidate)) && !(await store.exists(`${candidate}.part`))) return candidate;
  }
  return path.join(dir, `${stem} ${crypto.randomBytes(3).toString("hex")}${ext}`);
}

class VaultJobs extends EventEmitter {
  /**
   * @param {object} o
   * @param {() => import("./vault-store").Vault | null} o.getVault
   * @param {(file: string) => Promise<object|null>} [o.probe]          ffprobe summary { duration, width, height, videoCodec, error }
   * @param {(file: string, probe: object|null) => Promise<Buffer|null>} [o.makeThumb]  JPEG bytes
   * @param {(file: string) => Promise<void>} [o.trash]                 move to the Recycle Bin
   * @param {(file: string) => Promise<void>} [o.purge]                 delete for good ("Xoá hẳn bản gốc")
   * @param {(dir: string) => Promise<{free:number,total:number}>} [o.freeSpace]
   * @param {(target: string, oldVault: object) => Promise<void>} [o.onMoveCommitted]
   * @param {number} [o.reserveBytes]
   * @param {boolean} [o.forceCopy]   tests: behave as if every path were on another drive
   * @param {object} [o.hooks]        tests: afterCopy, beforeMoveCommit
   * @param {object} [o.encoder]      phase 2 adapter: pick(format), fallback(name), analyze(opts), encode(opts), extractSubtitles(opts)
   * @param {(key: {encoder,profile,height,quality}) => {q:number,step:number}|null} [o.qualityHint]  where to start the q search
   * @param {(result: object) => void} [o.onAnalyzed]  after each analysis: { encoder, profile, height, quality, q, keptOriginal, reachedTarget }
   * @param {() => "same"|"main"} [o.targetRule]  Kho trên nhiều ổ: where a new video goes when its drive was not picked
   * @param {number} [o.copySlots]   jobs per copy lane (1: one per drive; tests use 2)
   * @param {boolean} [o.inlinePreview]  make the hover preview inside the import (tests); default: a background job
   */
  constructor(o) {
    super();
    this.o = {
      probe: async () => null,
      makeThumb: async () => null,
      trash: async (file) => fsp.unlink(file),
      purge: purgeFile,
      freeSpace: store.freeSpace,
      onMoveCommitted: async () => {},
      onMoveDriveDone: () => {}, // a move between drives ended (removeAfter: drop that drive when it is empty)
      // A library video entered the import queue (queued = true), or its import was cancelled / failed (false):
      // "Xem tiếp" leaves it out while it is waiting or in the Kho (watch-state.js hide/unhide).
      onImportState: () => {},
      reserveBytes: DEFAULT_RESERVE,
      // Kept free on the drive of iCloud Drive when it is not the Windows drive (GĐ5): videos pass there one at a time.
      cloudReserveBytes: CLOUD_RESERVE,
      forceCopy: false,
      hooks: {},
      encoder: null,
      now: Date.now,
      copySlots: 1,
      inlinePreview: false,
      ...o
    };
    this.jobs = [];
    this.runningList = []; // [{ job, promise }]: at most one per lane (MAX_ENCODES in "enc")
    this.aheadRun = null; // the "Phân tích trước" analysis running now (a promise)
    this.order = 0; // queue position: lower runs first ("Đưa lên đầu" gives a job the lowest one)
    this.paused = false;
    this.lastEmit = 0;
    this.emitTimer = null;
    this.finishedSinceIdle = { done: 0, failed: 0, waiting: 0 };
  }

  /** The first running job (the one most screens talk about); see runningList for all of them. */
  get running() {
    return this.runningList[0] || null;
  }

  _runOf(job) {
    return this.runningList.find((r) => r.job === job) || null;
  }

  // ---- queries ----------------------------------------------------------------------------------------

  list() {
    return this.jobs.map((job) => {
      const { ctl, ahead, resume, wakeRetried, ...rest } = job;
      // pauseWanted: "Tạm dừng" was pressed (this card or "tất cả") and the job stops at its next step.
      const pauseWanted = (job.status === "running" || job.status === "paused") && Boolean(ctl && ctl.paused);
      const purge = Boolean(job.options && job.options.purge);
      const out = { ...rest, pauseWanted, stages: job.stages.map((key) => ({ key, label: key === "trash" && purge ? "Xoá hẳn bản gốc" : STAGE_LABELS[key] || key })) };
      if (ACTIVE.has(job.status)) out.lanes = this._lanesOf(job);
      // "Nén tiếp": kept from before (the analysis is skipped; at: seconds already encoded, of: the length).
      if (resume && resume.plan) out.resume = { at: resume.file ? resume.doneSec || 0 : 0, of: resume.duration || 0 };
      // "Phân tích trước": { status: running | done | failed, percent, stage, encode, keptOriginal }
      if (ahead) out.ahead = { status: ahead.status, percent: ahead.percent || 0, stage: ahead.stage || null, encode: ahead.encode || null, keptOriginal: ahead.status === "done" && ahead.plan === null };
      return out;
    });
  }

  isActive() {
    return this.jobs.some((job) => ACTIVE.has(job.status));
  }

  hasMove() {
    return this.jobs.some((job) => job.type === "move" && ACTIVE.has(job.status));
  }

  /** For the taskbar / close dialog. */
  summary() {
    const active = this.jobs.filter((job) => ACTIVE.has(job.status));
    const current = this.running ? this.running.job : null;
    return {
      active: active.length,
      running: this.runningList.length,
      paused: this.paused,
      name: current ? current.name : "",
      percent: current ? current.percent : 0,
      etaSec: current ? current.etaSec : null,
      queuedBytes: active.filter((job) => job.type === "import").reduce((sum, job) => sum + (job.size || 0), 0)
    };
  }

  _needsKey(job, vault) {
    return KEY_TYPES.has(job.type) && Boolean(vault && vault.hasLock);
  }

  /** Work that needs the vault key and is moving (not waiting for the PIN, queue not paused): locking keeps it going. */
  hasKeyWork() {
    return !this.paused && this.jobs.some((job) => KEY_TYPES.has(job.type) && ACTIVE.has(job.status) && job.status !== "waiting-unlock");
  }

  /** Windows woke up (powerMonitor "resume"): see WAKE_RETRY_MS. */
  onWake() {
    this.wokeAt = this.o.now();
  }

  /** An encoder failure right after a wake, not yet retried for this wake: true once (and marks the job). */
  _retryAfterWake(job) {
    if (!this.wokeAt || this.o.now() - this.wokeAt > WAKE_RETRY_MS || job.wakeRetried === this.wokeAt) return false;
    job.wakeRetried = this.wokeAt;
    return true;
  }

  /** Jobs allowed to finish while the screens are locked (they were already here when the vault locked). */
  hasGraceWork() {
    return this.jobs.some((job) => job.lockGrace && ACTIVE.has(job.status) && job.status !== "waiting-unlock");
  }

  graceCount() {
    return this.jobs.filter((job) => job.lockGrace && ACTIVE.has(job.status) && job.status !== "waiting-unlock").length;
  }

  /** A download that was on its way into the vault when it locked: its import may run on the kept key too. */
  grantGrace(ids) {
    for (const job of this.jobs) if (ids.includes(job.id) && ACTIVE.has(job.status)) job.lockGrace = true;
    this._pump();
  }

  // ---- enqueue ----------------------------------------------------------------------------------------

  _newJob(type, fields) {
    return {
      id: crypto.randomUUID(),
      type,
      status: "queued",
      name: "",
      detail: "",
      size: 0,
      options: {},
      stage: null,
      stages: [],
      bytesDone: 0,
      bytesTotal: 0,
      percent: 0,
      speed: 0,
      etaSec: null,
      error: null,
      warning: null,
      result: null,
      createdAt: this.o.now(),
      startedAt: null,
      finishedAt: null,
      order: ++this.order,
      ...fields
    };
  }

  _add(jobs) {
    this.jobs.push(...jobs);
    this._emit(true);
    this._pump();
    return jobs.map((job) => job.id);
  }

  /**
   * files: [{ path, size, title, group, subtitles: [path], origin }]. discardSource: the sources are staging copies
   * (downloads in <vault>/.incoming): deleted for good after the commit instead of going to the Recycle Bin,
   * where a readable copy would stay behind. purge ("Xoá hẳn bản gốc"): an original the user asked to delete is
   * deleted for good too, instead of going to the Recycle Bin; kept per job, so flipping the setting later does not
   * change what was chosen for the videos already waiting.
   */
  enqueueImport(files, { deleteOriginal = false, purge = false, discardSource = false, format = "keep", quality = "visual" } = {}) {
    if (!FORMATS.has(format)) throw vaultError("bad-format", "Định dạng không hợp lệ.");
    if (format !== "keep" && !this.o.encoder) throw vaultError("format-soon", "Định dạng này chưa dùng được.");
    if (!QUALITIES.has(quality)) quality = "visual";
    if (this.hasMove()) throw vaultError("busy", "Kho đang được chuyển sang thư mục khác.");
    const queuedPaths = new Set(this.jobs.filter((j) => j.type === "import" && PENDING(j.status)).map((j) => path.resolve(j.source.path).toLowerCase()));
    const jobs = [];
    for (const file of files || []) {
      if (!file || !file.path) continue;
      const key = path.resolve(file.path).toLowerCase();
      if (queuedPaths.has(key)) continue;
      queuedPaths.add(key);
      jobs.push(this._newJob("import", {
        name: file.title || path.basename(file.path, path.extname(file.path)),
        detail: file.path,
        size: Number(file.size) || 0,
        duration: Number(file.duration) > 0 ? Number(file.duration) : 0, // for the queue's time estimate
        fps: Number(file.fps) > 0 && Number(file.fps) < 300 ? Number(file.fps) : 0, // frames to encode = duration × fps
        height: Number(file.height) > 0 ? Number(file.height) : 0,
        options: {
          deleteOriginal: Boolean(deleteOriginal || discardSource), discardSource: Boolean(discardSource),
          purge: Boolean(purge && deleteOriginal && !discardSource), format, quality
        },
        // Kho trên nhiều ổ: the drive picked in the dialog (or by the download rules); "" = the rules decide when it runs.
        memberId: typeof file.memberId === "string" && /^[0-9a-f]{32}$/.test(file.memberId) ? file.memberId : "",
        memberNote: typeof file.memberNote === "string" ? file.memberNote.slice(0, 300) : "",
        source: {
          path: file.path, subtitles: (file.subtitles || []).filter(Boolean), group: file.group || "", title: file.title || "",
          // Seen and accepted in the dialog (or on the download): a video missing over 5 minutes goes in without asking again.
          ...(file.gapsConfirmed ? { gapsConfirmed: true } : {}),
          // Thẻ Sub set by hand in the dialog: the video has subtitles in its picture.
          ...(file.subMark === true ? { subMark: true } : {}),
          ...(file.srcKeys && typeof file.srcKeys === "object" ? { srcKeys: { page: String(file.srcKeys.page || ""), media: String(file.srcKeys.media || "") } } : {})
        },
        ...(file.origin ? { origin: String(file.origin) } : {})
      }));
    }
    for (const job of jobs) this._importState(job, true);
    return this._add(jobs);
  }

  // ---- "Đã nhớ hàng đợi" (bảng L): the queue across a restart ------------------------------------------------

  /**
   * The jobs still to do, in queue order, for vault-ipc to keep (sealed with the vault key when there is a lock).
   * Not kept: downloads into the Kho (main.js hands them over again) and the whole-Kho move (its own journal).
   * interrupted: it was running; it starts again from scratch (partPaths: files it left half-written), except an
   * encode with resume (its analysis result and half-written output: "Nén tiếp", resumeToJson).
   */
  snapshot() {
    return this.jobs
      // A job waiting for "Vẫn chuyển" comes back queued and asks again when it gets to run.
      .filter((j) => PENDING(j.status) && (RESTORABLE.has(j.type) || j.type === "move-drive") && !(j.type === "import" && j.options.discardSource))
      .sort((a, b) => a.order - b.order)
      .map((j) => ({
        qid: j.id, type: j.type, name: j.name, detail: j.detail || "", size: j.size || 0, duration: j.duration || 0, fps: j.fps || 0, height: j.height || 0,
        options: j.options || {}, source: j.source || null, memberId: j.memberId || "", memberNote: j.memberNote || "", itemId: j.itemId || "",
        origin: j.origin || "", createdAt: j.createdAt || 0, interrupted: j.status === "running" || j.status === "paused", partPaths: j.partPaths || [],
        ...(j.type === "import" && j.resume && j.resume.plan ? { resume: resumeToJson(j.resume) } : {}),
        ...(j.type === "move-drive" ? { moved: j.doneCount || 0, total: j.count || 0, items: j.items.filter((it) => it.st !== "done").map((it) => ({ id: it.id, title: it.title })) } : {})
      }));
  }

  /** Puts kept jobs back in their old order (after anything already queued). Returns the new job ids. */
  restore(list) {
    const have = new Set(this.jobs.filter((j) => PENDING(j.status) && j.type === "import").map((j) => path.resolve(j.source.path).toLowerCase()));
    const out = [];
    for (const d of Array.isArray(list) ? list : []) {
      if (!d || !RESTORABLE.has(d.type)) continue;
      const options = d.options && typeof d.options === "object" ? { ...d.options } : {};
      if (d.type === "import") {
        if (!d.source || typeof d.source.path !== "string" || !path.isAbsolute(d.source.path)) continue;
        const key = path.resolve(d.source.path).toLowerCase();
        if (have.has(key)) continue;
        have.add(key);
        if (!FORMATS.has(options.format)) options.format = "keep";
        if (!QUALITIES.has(options.quality)) options.quality = "visual";
        if (options.format !== "keep" && !this.o.encoder) options.format = "keep";
        options.discardSource = false;
        options.purge = options.purge === true && options.deleteOriginal === true;
      }
      if (d.type === "export" && (!store.ITEM_ID_RE.test(String(d.itemId || "")) || !options.destDir)) continue;
      if (d.type === "previews" && !Array.isArray(options.ids)) continue;
      out.push(this._newJob(d.type, {
        name: String(d.name || "").slice(0, 300) || V_JOB_NAMES[d.type] || "Việc",
        detail: String(d.detail || ""),
        size: Number(d.size) || 0,
        duration: Number(d.duration) || 0,
        fps: Number(d.fps) || 0,
        height: Number(d.height) || 0,
        options,
        ...(d.type === "import" ? { source: { ...d.source, subtitles: (d.source.subtitles || []).filter((p) => typeof p === "string") }, memberId: /^[0-9a-f]{32}$/.test(String(d.memberId || "")) ? d.memberId : "", memberNote: String(d.memberNote || "") } : {}),
        ...(d.type === "export" ? { itemId: d.itemId } : {}),
        ...(d.origin ? { origin: String(d.origin) } : {}),
        ...(d.type === "import" && d.resume ? { resume: resumeFromJson(d.resume) } : {}),
        restored: true,
        restarted: Boolean(d.interrupted)
      }));
    }
    return out.length ? this._add(out) : [];
  }

  /** Fills in the size / duration of a job once known (a download is probed after it is queued): the queue's estimate. */
  setJobInfo(id, { size, duration, fps, height } = {}) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return false;
    if (Number(size) > 0) job.size = Number(size);
    if (Number(duration) > 0) job.duration = Number(duration);
    if (Number(fps) > 0 && Number(fps) < 300) job.fps = Number(fps);
    if (Number(height) > 0) job.height = Number(height);
    this._emit(true);
    return true;
  }

  /** items: [{ id, title, size }] */
  enqueueExport(items, { destDir, removeFromVault = false, embedCover = false } = {}) {
    if (!destDir) throw vaultError("no-dest", "Chưa chọn thư mục để lấy video ra.");
    if (this.hasMove()) throw vaultError("busy", "Kho đang được chuyển sang thư mục khác.");
    return this._add((items || []).map((item) => this._newJob("export", {
      name: item.title || "Video",
      detail: destDir,
      size: Number(item.size) || 0,
      itemId: item.id,
      options: { destDir, removeFromVault: Boolean(removeFromVault), embedCover: Boolean(embedCover) }
    })));
  }

  enqueueEncryptAll() {
    if (this.jobs.some((j) => (j.type === "encrypt-all" || j.type === "decrypt-all") && ACTIVE.has(j.status))) throw vaultError("busy", "Đang chuyển đổi Kho.");
    return this._add([this._newJob("encrypt-all", { name: "Mã hoá các video trong Kho" })]);
  }

  enqueueDecryptAll({ removeLockOnDone = true } = {}) {
    if (this.jobs.some((j) => (j.type === "encrypt-all" || j.type === "decrypt-all") && ACTIVE.has(j.status))) throw vaultError("busy", "Đang chuyển đổi Kho.");
    return this._add([this._newJob("decrypt-all", { name: "Giải mã các video trong Kho", options: { removeLockOnDone } })]);
  }

  /**
   * Hover previews for ids (made again when their length differs from sec), in the "Việc nền" lane: joins the batch
   * waiting there (same length), else a new batch runs after the one going on.
   */
  enqueuePreviews(ids, { sec = 15 } = {}) {
    if (!this.o.encoder || !this.o.encoder.makePreview) throw vaultError("format-soon", "Máy này chưa tạo được video xem trước.");
    if (this.hasMove()) throw vaultError("busy", "Kho đang được chuyển sang thư mục khác.");
    const list = [...new Set((ids || []).filter((id) => store.ITEM_ID_RE.test(String(id))))];
    if (!list.length) return [];
    const waiting = this.jobs.find((j) => j.type === "previews" && j.status === "queued" && j.options.sec === sec && !j.options.scan);
    if (waiting) {
      for (const id of list) if (!waiting.options.ids.includes(id)) waiting.options.ids.push(id);
      waiting.name = `Tạo video xem trước cho ${waiting.options.ids.length} video`;
      delete waiting.options.background;
      this._emit(true);
      return [waiting.id];
    }
    return this._add([this._newJob("previews", { name: `Tạo video xem trước cho ${list.length} video`, options: { ids: list, sec } })]);
  }

  /**
   * "Quét lại Kho": every video checked for holes and sound out of step (media-gaps.js), and the missing hover
   * previews made (previews: the setting is on). One at a time: a second press while it is queued or runs is the same job.
   */
  enqueueRescan(ids, { sec = 15, previews = true } = {}) {
    if (this.hasMove()) throw vaultError("busy", "Kho đang được chuyển sang thư mục khác.");
    const busy = this.jobs.find((j) => j.type === "previews" && j.options.scan && PENDING(j.status));
    if (busy) return [busy.id];
    const list = [...new Set((ids || []).filter((id) => store.ITEM_ID_RE.test(String(id))))];
    if (!list.length) return [];
    const makes = Boolean(previews && this.o.encoder && this.o.encoder.makePreview);
    return this._add([this._newJob("previews", { name: "Quét lại Kho", options: { ids: list, sec, scan: true, previews: makes } })]);
  }

  /**
   * Videos to the Kho on another drive (bảng O), one by one: copy -> read back -> then delete on the old drive.
   * titles: { id: title } for the screens. removeAfter: a drive id dropped from the Kho once it holds no video.
   */
  enqueueMoveDrive({ ids, to, name = "", detail = "", titles = {}, removeAfter = "" } = {}) {
    const vault = this.o.getVault();
    if (!vault || !vault.isVaultSet || vault.entries.length < 2) throw vaultError("single-drive", "Kho chỉ nằm trên một ổ.");
    vault.entryOf(to);
    if (this.hasMove()) throw vaultError("busy", "Kho đang được chuyển sang thư mục khác.");
    const queued = new Set();
    for (const j of this.jobs) if (j.type === "move-drive" && ACTIVE.has(j.status)) for (const it of j.items) if (it.st === "wait") queued.add(it.id);
    const items = [];
    for (const id of new Set((ids || []).map(String))) {
      if (!store.ITEM_ID_RE.test(id) || queued.has(id)) continue;
      const from = vault.memberIdOfItem(id);
      if (!from || from === to) continue;
      items.push({ id, title: String((titles && titles[id]) || "Video").slice(0, 300), size: 0, from, fromLetter: vault.letterOf(from) || "", st: "wait", pct: 0, err: "" });
    }
    if (!items.length) throw vaultError("nothing-to-move", "Các video này đã ở ổ đó.");
    // Kho trên iCloud (GĐ3): one push / pull at a time (they share the room on the iCloud Drive's volume).
    const cloudJob = Boolean(vault.isCloudMember) && (vault.isCloudMember(to) || items.some((it) => vault.isCloudMember(it.from)));
    if (cloudJob && this.jobs.some((j) => j.type === "move-drive" && ACTIVE.has(j.status) && j.options.cloud)) {
      throw vaultError("busy", "Đang có một việc đẩy lên hoặc kéo về iCloud. Hãy đợi việc đó xong.");
    }
    const letter = vault.letterOf(to) || "ổ khác";
    return this._add([this._newJob("move-drive", {
      name: String(name || (items.length === 1 ? items[0].title : `${items.length} video`)).slice(0, 300),
      detail: String(detail || ""),
      items,
      fromDrives: [...new Set(items.map((it) => it.from))],
      count: items.length,
      doneCount: 0,
      failedCount: 0,
      options: { to, toLetter: letter, removeAfter: /^[0-9a-f]{32}$/.test(String(removeAfter)) ? removeAfter : "", cloud: cloudJob ? (vault.isCloudMember(to) ? "up" : "down") : "" }
    })]);
  }

  /** "Kiểm tra Kho" (bảng N): one at a time, background lane, lowest priority. */
  enqueueCheck() {
    if (this.jobs.some((j) => j.type === "check" && ACTIVE.has(j.status))) throw vaultError("busy", "Kho đang được kiểm tra.");
    return this._add([this._newJob("check", { name: "Kiểm tra Kho", detail: "", options: {} })]);
  }

  /** "Thay bằng bản gốc" / "Tìm file…" (Kiểm tra Kho): file is written again as the video of item id. */
  enqueueRepair({ id, file, title = "" }) {
    if (!store.ITEM_ID_RE.test(String(id || ""))) throw vaultError("bad-item", "Mã video không hợp lệ.");
    if (this.jobs.some((j) => j.type === "repair" && j.itemId === id && ACTIVE.has(j.status))) throw vaultError("busy", "Video này đang được thay.");
    return this._add([this._newJob("repair", { name: `Thay bằng bản gốc: ${title || path.basename(String(file))}`, detail: String(file), itemId: id, options: { file: String(file) } })]);
  }

  enqueueMove({ targetDir }) {
    if (this.isActive()) throw vaultError("busy", "Hãy chờ các việc đang chạy xong hoặc huỷ chúng trước khi đổi thư mục Kho.");
    return this._add([this._newJob("move", { name: "Chuyển Kho sang thư mục mới", detail: targetDir, targetDir })]);
  }

  // ---- controls ---------------------------------------------------------------------------------------

  /** The hover preview of a new item, made in the "Việc nền" lane: added to the waiting batch, or a new one. */
  _queueBackgroundPreview(id) {
    const want = this._previewSettings();
    if (!want.enabled || !this.o.encoder || !this.o.encoder.makePreview || !this.o.previewSource) return;
    const waiting = this.jobs.find((j) => j.type === "previews" && j.status === "queued" && j.options.background && j.options.sec === want.sec);
    if (waiting) {
      if (!waiting.options.ids.includes(id)) waiting.options.ids.push(id);
      waiting.name = `Video xem trước cho ${waiting.options.ids.length} video mới`;
      this._emit(false);
      return;
    }
    this._add([this._newJob("previews", { name: "Video xem trước cho 1 video mới", options: { ids: [id], sec: want.sec, background: true } })]);
  }

  cancel(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || !PENDING(job.status)) return false;
    if (this._runOf(job)) {
      job.ctl.cancelled = true;
      job.ctl.abort.abort();
      this._wake(job.ctl);
    } else {
      this._stopAhead(job);
      this._finish(job, "cancelled");
    }
    this._emit(true);
    return true;
  }

  /**
   * "Đưa lên đầu": a queued job runs next. now ("Chạy ngay"): the running job also stops and goes back to the
   * queue right behind it (it restarts from the beginning later). Only PREEMPTABLE jobs are interrupted.
   * Returns { preempted } or false.
   */
  prioritize(id, { now = false } = {}) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || !(job.status === "queued" || job.status === "waiting-unlock")) return false;
    const others = this.jobs.filter((j) => j !== job && ACTIVE.has(j.status));
    job.order = others.reduce((min, j) => Math.min(min, j.order), job.order) - 1;
    let preempted = null;
    // A free lane runs it at once without stopping anything; otherwise the newest preemptable job in its way yields.
    const lanes = this._lanesOf(job);
    const inWay = (j) => lanes[0] === "excl" || this._lanesOf(j)[0] === "excl" || this._lanesOf(j).some((l) => lanes.includes(l));
    const current = this._canStart(job) ? null : [...this.runningList].reverse().map((r) => r.job).find((j) => j !== job && PREEMPTABLE.has(j.type) && inWay(j)) || null;
    if (now && current && job.status === "queued") {
      current.ctl.preempted = true;
      current.ctl.abort.abort();
      this._wake(current.ctl);
      preempted = current.id;
    }
    if (now && this.paused) this.resumeAll();
    this._emit(true);
    this._pump();
    return { preempted };
  }

  cancelAll() {
    for (const job of this.jobs) if (PENDING(job.status)) this.cancel(job.id);
  }

  /** "Vẫn chuyển" on a job waiting for confirmation: back to its place in the queue, not asked again. */
  confirm(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || job.status !== CONFIRM) return false;
    if (job.source) job.source.gapsConfirmed = true;
    Object.assign(job, { status: "queued", confirm: null });
    this._emit(true);
    this._pump();
    return true;
  }

  retry(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || !(job.status === "error" || job.status === "cancelled")) return false;
    Object.assign(job, { status: "queued", userPaused: false, error: null, warning: null, result: null, bytesDone: 0, percent: 0, speed: 0, etaSec: null, stage: null, finishedAt: null, encode: null });
    this._importState(job, true);
    this._emit(true);
    this._pump();
    return true;
  }

  remove(id) {
    const index = this.jobs.findIndex((j) => j.id === id && FINISHED.has(j.status));
    if (index < 0) return false;
    this.jobs.splice(index, 1);
    this._emit(true);
    return true;
  }

  clearFinished() {
    this.jobs = this.jobs.filter((j) => !FINISHED.has(j.status));
    this._emit(true);
  }

  /** "Tạm dừng tất cả": the running jobs stop at their next step and nothing new starts. */
  pauseAll() {
    this.paused = true;
    for (const r of this.runningList) r.job.ctl.paused = true;
    for (const a of this._aheads()) a.ctl.paused = true;
    this._emit(true);
  }

  /** "Tiếp tục tất cả": every job goes on, the ones paused on their own card too. */
  resumeAll() {
    this.paused = false;
    for (const job of this.jobs) job.userPaused = false;
    for (const r of this.runningList) {
      r.job.ctl.paused = false;
      this._wake(r.job.ctl);
    }
    for (const a of this._aheads()) {
      a.ctl.paused = false;
      this._wake(a.ctl);
    }
    this._emit(true);
    this._pump();
  }

  /**
   * "Tạm dừng" on one running job's card: only that job stops (at its next step); the other one running beside it
   * and the queue go on. A job started again later (lock, "Chạy ngay") stays paused until it is resumed.
   */
  pause(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || !this._runOf(job) || !job.ctl) return false;
    job.userPaused = true;
    job.ctl.paused = true;
    this._emit(true);
    return true;
  }

  /** "Tiếp tục" on one card: that job goes on, even while the queue as a whole is paused. */
  resume(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || !this._runOf(job) || !job.ctl) return false;
    job.userPaused = false;
    job.ctl.paused = false;
    this._wake(job.ctl);
    this._emit(true);
    return true;
  }

  /**
   * The vault was locked. Screens-only lock (vault.lockUi, keys kept): the jobs already here run on to the end
   * (lockGrace) and later ones wait for the PIN. Full lock (keys wiped): jobs that need the key wait and the
   * running ones restart from scratch after the PIN.
   */
  onLocked() {
    const vault = this.o.getVault();
    const keysKept = Boolean(vault && vault.hasKey);
    for (const job of this.jobs) {
      if (!ACTIVE.has(job.status)) continue;
      if (keysKept) {
        if (job.status !== "waiting-unlock") job.lockGrace = true;
      } else {
        if (job.status === "queued" && this._needsKey(job, vault)) job.status = "waiting-unlock";
        // Not running: its half-written encode waits for the PIN with its keys sealed (sealResumeKeys).
        if (!this._runOf(job)) parkResume(job.resume);
      }
    }
    if (!keysKept) {
      for (const r of this.runningList) {
        if (!this._needsKey(r.job, vault)) continue;
        r.job.ctl.lockedAbort = true;
        r.job.ctl.abort.abort();
        this._wake(r.job.ctl);
      }
    }
    this._emit(true);
  }

  /**
   * Before a full lock wipes the Kho's keys (Windows sleeps, "Khoá ngay"): the keys of every half-written encode are
   * sealed with them, seal(Buffer) -> sealed. The output stays on disk and "Nén tiếp" goes on after the PIN instead of
   * starting over (15/12: a 10-second sleep threw hours of encoding away). The raw keys leave memory as soon as the
   * job is stopped (parkResume).
   */
  sealResumeKeys(seal) {
    for (const job of this.jobs) {
      const r = job.resume;
      if (!r || !r.encrypted || !ACTIVE.has(job.status) || r.sealed) continue;
      const hex = (k) => (k ? k.toString("hex") : "");
      if (!r.key && !(r.prev && r.prev.key)) continue;
      try {
        r.sealed = seal(Buffer.from(JSON.stringify({ key: hex(r.key), prev: hex(r.prev && r.prev.key) }), "utf8"));
      } catch {
        delete r.sealed;
      }
    }
  }

  /**
   * unseal(sealed) -> Buffer: the keys sealed at the lock come back (the PIN was given). A seal that does not open
   * (another Kho, damaged) drops that job's half-written output: it starts from the beginning, as before.
   */
  onUnlocked(unseal) {
    for (const job of this.jobs) {
      delete job.lockGrace;
      const r = job.resume;
      if (r && r.sealed) {
        let keys = null;
        try { keys = unseal ? JSON.parse(unseal(r.sealed).toString("utf8")) : null; } catch { keys = null; }
        delete r.sealed;
        const back = (hex) => (/^[0-9a-f]{64}$/.test(String(hex || "")) ? Buffer.from(hex, "hex") : null);
        if (keys && (!r.file || back(keys.key)) && (!r.prev || back(keys.prev))) {
          if (r.file) r.key = back(keys.key);
          if (r.prev) r.prev.key = back(keys.prev);
        } else {
          dropResumeFiles(r, { plan: true }).catch(() => {});
        }
      }
      if (job.status === "waiting-unlock") job.status = "queued";
    }
    this._emit(true);
    this._pump();
  }

  /** Quit: stop everything; resolves once the running job has cleaned up (or after timeoutMs). */
  async stopAll(timeoutMs = 5000) {
    this.stopping = true; // the queue is kept for the next start: its videos stay out of "Xem tiếp"
    for (const job of this.jobs) {
      if (!ACTIVE.has(job.status)) continue;
      if (this._runOf(job)) {
        job.ctl.cancelled = true;
        job.ctl.abort.abort();
        this._wake(job.ctl);
      } else {
        this._stopAhead(job);
        job.status = "cancelled";
      }
    }
    if (this.aheadRun) await Promise.race([this.aheadRun.catch(() => {}), new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
    if (this.runningList.length) {
      await Promise.race([Promise.all(this.runningList.map((r) => r.promise.catch(() => {}))), new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
    }
  }

  // ---- runner -----------------------------------------------------------------------------------------

  _wake(ctl) {
    const waiters = ctl.waiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  /** A re-encode still to do (not "Giữ nguyên", and the analysis ahead did not decide to keep the original). */
  _wantsEncode(job) {
    const format = (job.options && job.options.format) || "keep";
    return job.type === "import" && format !== "keep" && !(job.ahead && job.ahead.status === "done" && job.ahead.plan === null);
  }

  /**
   * The lanes a job takes (bảng L): ["enc"], ["copy:<drive id>"] (one lane per drive of a Kho on several drives;
   * "copy:" for a single folder), ["bg"] or ["excl"]. An import goes to the drive picked for it, an export reads
   * from the drive holding its video.
   */
  _lanesOf(job) {
    const lanes = this._baseLanes(job);
    // GĐ5: an original in iCloud Drive comes down to this PC first: one such import at a time (room on that drive).
    return job.type === "import" && this._fromCloud(job) ? [...lanes, "icloud-in"] : lanes;
  }

  _fromCloud(job) {
    return Boolean(this.o.inCloud && job.source && job.source.path && this.o.inCloud(job.source.path));
  }

  _baseLanes(job) {
    if (job.type === "previews" || job.type === "check") return ["bg"];
    // A move between drives reads one drive and writes the other: it holds the copy lane of both (bảng O2).
    // Kho trên iCloud: while it only waits for iCloud (uploads, a download) it gives those lanes back (GĐ3).
    if (job.type === "move-drive") return job.cloudWait ? ["cloud"] : [...new Set([...(job.fromDrives || []), job.options.to])].map((id) => `copy:${id}`);
    if (job.type !== "import" && job.type !== "export" && job.type !== "repair") return ["excl"];
    if (this._wantsEncode(job)) return ["enc"];
    const vault = this.o.getVault();
    const multi = Boolean(vault && vault.isVaultSet && vault.entries.length > 1);
    if (!multi) return ["copy:"];
    const primary = vault.primaryEntry ? vault.primaryEntry.id : "";
    if (job.type === "export" || job.type === "repair") {
      if (!job.fromDrive) job.fromDrive = vault.memberIdOfItem(job.itemId) || primary;
      return [`copy:${job.fromDrive}`];
    }
    return [`copy:${job.memberId || primary}`];
  }

  _encSlots(job) {
    return this.o.parallelOk && this.o.parallelOk(job) ? MAX_ENCODES : 1;
  }

  /** A free place in the job's lane(s); "excl" waits for everything else and holds everything else back. */
  _canStart(job) {
    const running = this.runningList.map((r) => r.job);
    const lanes = this._lanesOf(job);
    if (lanes[0] === "excl") return running.length === 0;
    if (running.some((j) => this._lanesOf(j)[0] === "excl")) return false;
    const inLane = (lane) => running.filter((j) => this._lanesOf(j).includes(lane)).length;
    if (lanes.includes("icloud-in") && inLane("icloud-in") > 0) return false;
    if (lanes[0] === "enc") return inLane("enc") < this._encSlots(job);
    if (lanes[0] === "bg") return inLane("bg") === 0;
    return lanes.every((lane) => inLane(lane) < Math.max(1, this.o.copySlots));
  }

  _pump() {
    if (this.paused) return;
    const vault = this.o.getVault();
    if (!vault) return;
    const queued = this.jobs.filter((j) => j.status === "queued").sort((a, b) => a.order - b.order);
    // Each lane keeps the queue order: a job that cannot start yet holds back the later ones of its lane (and an
    // "excl" job everything behind it), while other lanes go on.
    const held = new Set();
    for (const job of queued) {
      // Keys gone, or only the screens are locked and this job came after the lock: it waits for the PIN.
      if (this._needsKey(job, vault) && (!vault.hasKey || (vault.isLocked && !job.lockGrace))) {
        job.status = "waiting-unlock";
        this._emit(true);
        continue;
      }
      const lanes = this._lanesOf(job);
      if (lanes.some((lane) => held.has(lane))) continue;
      if (!this._canStart(job)) {
        if (lanes[0] === "excl") break;
        for (const lane of lanes) held.add(lane);
        continue;
      }
      const run = { job, promise: null };
      this.runningList.push(run);
      run.promise = this._run(job);
    }
    this._pumpAhead();
  }

  // ---- "Phân tích trước" (T2): the quality analysis of the next videos to encode, while the encoder is busy ----

  /** Analyses ahead still going (_checkpoint shows a paused one as "paused"). */
  _aheads() {
    return this.jobs.map((j) => j.ahead).filter(aheadBusy);
  }

  _stopAhead(job) {
    const a = job.ahead;
    if (!aheadBusy(a)) return;
    a.ctl.cancelled = true;
    a.ctl.abort.abort();
    this._wake(a.ctl);
  }

  /** One analysis at a time, for the first videos waiting for an encode lane (as many as there are lanes). */
  _pumpAhead() {
    if (this.paused || this.aheadRun || !this.o.encoder) return;
    if (!this.runningList.some((r) => this._lanesOf(r.job)[0] === "enc")) return;
    const waiting = this.jobs.filter((j) => j.status === "queued" && this._wantsEncode(j)).sort((a, b) => a.order - b.order);
    const next = waiting.slice(0, this._encSlots(waiting[0] || {})).find((j) => !j.ahead && !(j.resume && j.resume.plan));
    if (!next) return;
    const run = this._runAhead(next);
    this.aheadRun = run;
    run.finally(() => {
      if (this.aheadRun === run) this.aheadRun = null;
      this._emit(true);
      this._pump(); // a kept-original verdict moves the job to a copy lane: it may start now
    });
  }

  async _runAhead(job) {
    const a = {
      status: "running", percent: 0, stage: null, stages: [], encode: null, plan: undefined,
      id: job.id, type: "import", name: job.name, size: job.size, options: job.options,
      ctl: { cancelled: false, paused: this.paused, lockedAbort: false, preempted: false, waiters: [], samples: [], abort: new AbortController() }
    };
    job.ahead = a;
    this._emit(true);
    a.promise = (async () => {
      try {
        const stat = await fsp.stat(job.source.path);
        const probe = await Promise.resolve(this.o.probe(job.source.path)).catch(() => null);
        if (!probe || probe.error || !(probe.duration > 0)) throw vaultError("no-duration", "");
        a.size = stat.size;
        const plan = await this._planEncode(a, job.source.path, probe, job.options.format, Boolean(job.options.deleteOriginal));
        Object.assign(a, { status: "done", plan, srcStat: { size: stat.size, mtimeMs: stat.mtimeMs }, format: job.options.format, quality: job.options.quality });
      } catch {
        a.status = a.ctl.cancelled ? "cancelled" : "failed";
      }
      if (a.status === "cancelled" && job.ahead === a) delete job.ahead;
    })();
    return a.promise;
  }

  /**
   * The plan the analysis ahead made for this job: a plan, null (keep the original) or undefined (none: analyse
   * now). One still running is waited for; the source must be unchanged since.
   */
  async _aheadPlan(job, stat0) {
    const a = job.ahead;
    if (!a) return undefined;
    if (aheadBusy(a)) {
      this._stage(job, "analyze");
      while (aheadBusy(a)) {
        await Promise.race([a.promise, new Promise((resolve) => setTimeout(resolve, 400))]);
        if (job.ctl.cancelled || job.ctl.preempted || job.ctl.lockedAbort) {
          this._stopAhead(job);
          await a.promise.catch(() => {});
          throw this._abortError(job);
        }
        this._setPercent(job, a.percent || 0);
      }
    }
    const same = a.status === "done" && a.srcStat && a.srcStat.size === stat0.size && a.srcStat.mtimeMs === stat0.mtimeMs
      && a.format === job.options.format && a.quality === job.options.quality;
    if (!same) {
      delete job.ahead;
      return undefined;
    }
    job.encode = { ...a.encode, ahead: true };
    this._setPercent(job, ANALYZE_WEIGHT);
    return a.plan;
  }

  async _run(job) {
    job.ctl = { cancelled: false, paused: this.paused || Boolean(job.userPaused), lockedAbort: false, preempted: false, waiters: [], samples: [], abort: new AbortController() };
    Object.assign(job, { status: "running", startedAt: this.o.now(), bytesDone: 0, percent: 0, speed: 0, etaSec: null, error: null, warning: null, encode: null });
    this._emit(true);
    let outcome = "done";
    try {
      if (job.type === "import") await this._runImport(job);
      else if (job.type === "export") await this._runExport(job);
      else if (job.type === "encrypt-all") await this._runConvertAll(job, true);
      else if (job.type === "decrypt-all") await this._runConvertAll(job, false);
      else if (job.type === "move") await this._runMove(job);
      else if (job.type === "previews") await this._runPreviews(job);
      else if (job.type === "move-drive") await this._runMoveDrive(job);
      else if (job.type === "check") await this._runCheck(job);
      else if (job.type === "repair") await this._runRepair(job);
      else throw vaultError("unknown-job", "Việc không hợp lệ.");
    } catch (rawError) {
      const error = friendlyError(rawError);
      if (job.ctl.preempted && !job.ctl.cancelled) outcome = "preempted";
      else if (error.code === "cancelled") outcome = "cancelled";
      else if (error.code === "locked") outcome = "waiting-unlock";
      else if (error.code === "needs-confirm") {
        outcome = CONFIRM;
        job.confirm = error.confirm || null;
      } else {
        outcome = "error";
        job.error = { code: error.code || "failed", message: error.message };
        this._logFailure(job, rawError, error);
      }
    }
    delete job.ctl;
    this.runningList = this.runningList.filter((r) => r.job !== job);
    if (outcome === "waiting-unlock") {
      // Keys sealed before the lock: the half-written output waits for the PIN ("Nén tiếp"); otherwise it goes.
      if (job.resume && !parkResume(job.resume)) await dropResumeFiles(job.resume, { plan: true });
      Object.assign(job, { status: "waiting-unlock", bytesDone: 0, percent: 0, speed: 0, etaSec: null, stage: null });
    } else if (outcome === CONFIRM) {
      Object.assign(job, { status: CONFIRM, bytesDone: 0, percent: 0, speed: 0, etaSec: null, stage: null, startedAt: null });
      this.finishedSinceIdle.waiting = (this.finishedSinceIdle.waiting || 0) + 1;
    } else if (outcome === "preempted") {
      // Back in the queue, keeping its (low) order: it runs again right after the job that took its place.
      Object.assign(job, { status: "queued", bytesDone: 0, percent: 0, speed: 0, etaSec: null, stage: null, encode: null, startedAt: null, warning: null });
    } else {
      this._finish(job, outcome);
    }
    this._emit(true);
    if (!this.isActive()) {
      const counts = this.finishedSinceIdle;
      this.finishedSinceIdle = { done: 0, failed: 0, waiting: 0 };
      this.emit("idle", counts);
    }
    this._pump();
  }

  /** Library videos only: downloads come from a staging copy in the Kho, never from "Xem tiếp". */
  _importState(job, queued) {
    if (job.type !== "import" || !job.source || !job.source.path || (job.options && job.options.discardSource)) return;
    if (!queued && this.stopping) return;
    try { this.o.onImportState(job.source.path, queued); } catch { /* "Xem tiếp" is not worth failing an import */ }
  }

  _finish(job, status) {
    // "Nén tiếp": the kept output goes with the job, except when the app is quitting (it is in the kept queue).
    if (job.resume && !(this.stopping && status === "cancelled")) {
      dropResumeFiles(job.resume).catch(() => {});
      job.resume = null;
    }
    job.status = status;
    job.finishedAt = this.o.now();
    if (status !== "done") this._importState(job, false);
    job.speed = 0;
    job.etaSec = null;
    if (status === "done") {
      job.percent = 100;
      this.finishedSinceIdle.done += 1;
    } else if (status === "error") {
      this.finishedSinceIdle.failed += 1;
    }
    const finished = this.jobs.filter((j) => FINISHED.has(j.status));
    if (finished.length > MAX_FINISHED) {
      const drop = new Set(finished.slice(0, finished.length - MAX_FINISHED));
      this.jobs = this.jobs.filter((j) => !drop.has(j));
    }
  }

  async _checkpoint(job) {
    const ctl = job.ctl;
    for (;;) {
      if (ctl.cancelled || ctl.preempted) throw vaultError("cancelled", "Đã huỷ.");
      if (ctl.lockedAbort) throw vaultError("locked", "Kho riêng đã khoá.");
      if (!ctl.paused) return;
      job.status = "paused";
      job.speed = 0;
      this._emit(true);
      await new Promise((resolve) => ctl.waiters.push(resolve));
      job.status = "running";
      ctl.samples = [];
      this._emit(true);
    }
  }

  _stage(job, key) {
    job.stage = key;
    this._emit(true);
  }

  _advance(job, bytes) {
    job.bytesDone += bytes;
    const total = Math.max(1, job.bytesTotal);
    job.percent = Math.min(99.9, (job.bytesDone / total) * 100);
    const now = this.o.now();
    const samples = job.ctl.samples;
    samples.push({ t: now, b: job.bytesDone });
    while (samples.length > 2 && now - samples[0].t > 3000) samples.shift();
    const span = (samples[samples.length - 1].t - samples[0].t) / 1000;
    if (span > 0.3) {
      job.speed = (samples[samples.length - 1].b - samples[0].b) / span;
      job.etaSec = job.speed > 0 ? Math.round((total - job.bytesDone) / job.speed) : null;
    }
    this._emit(false);
  }

  _emit(force) {
    const send = () => {
      this.lastEmit = Date.now();
      this.emitTimer = null;
      this.emit("update", this.list());
    };
    if (force) {
      clearTimeout(this.emitTimer);
      return send();
    }
    if (this.emitTimer) return undefined;
    const wait = Math.max(0, EMIT_INTERVAL_MS - (Date.now() - this.lastEmit));
    this.emitTimer = setTimeout(send, wait);
    if (this.emitTimer.unref) this.emitTimer.unref();
    return undefined;
  }

  async _checkSpace(dir, reserve = this.o.reserveBytes) {
    const { free } = await this.o.freeSpace(dir);
    if (free < reserve) throw vaultError("disk-full", `Ổ đĩa sắp đầy (còn ${formatBytes(free)}). ViSUBLY dừng lại để chừa ${formatBytes(reserve)} dự phòng.`);
  }

  /** Streams an async iterable of buffers into a writer with progress, pause/cancel and disk-space checks. */
  async _pipe(job, iterable, writer, spaceDir, reserve) {
    let sinceCheck = 0;
    try {
      for await (const piece of iterable) {
        await this._checkpoint(job);
        await writer.write(piece);
        this._advance(job, piece.length);
        sinceCheck += piece.length;
        if (sinceCheck >= SPACE_CHECK_BYTES) {
          sinceCheck = 0;
          await this._checkSpace(spaceDir, reserve);
        }
      }
      return await writer.finish();
    } catch (error) {
      await writer.abort();
      throw error;
    }
  }

  async _hashReader(job, reader, size, onBytes = (n) => this._advance(job, n)) {
    const hash = crypto.createHash("sha256");
    try {
      for await (const piece of reader.chunks(0, size - 1)) {
        await this._checkpoint(job);
        hash.update(piece);
        onBytes(piece.length);
      }
    } finally {
      await reader.close();
    }
    return hash.digest("hex");
  }

  _vault() {
    const vault = this.o.getVault();
    if (!vault) throw vaultError("no-vault", "Chưa chọn thư mục Kho.");
    return vault;
  }

  // ---- import -----------------------------------------------------------------------------------------

  /**
   * An import. GĐ5: an original in a sync root that came down for it (job.cloudDown) goes back to the cloud only
   * when the import fails or is cancelled (not when it was only put back in the queue: "Chạy ngay" runs it again).
   */
  async _runImport(job) {
    job.cloudDown = false;
    try {
      return await this._runImportOnce(job);
    } catch (error) {
      // Not when it runs again soon: put back in the queue ("Chạy ngay"), or waiting for the Kho to be unlocked.
      if (job.cloudDown && !job.ctl.preempted && !(error && error.code === "locked")) {
        const vault = this.o.getVault();
        if (vault && vault.freeSource) await vault.freeSource(job.source.path).catch(() => {});
      }
      throw error;
    }
  }

  async _runImportOnce(job) {
    const vault = this._vault();
    const src = job.source;
    const deleteOriginal = Boolean(job.options.deleteOriginal);
    const wantFormat = job.options.format || "keep";
    this._stage(job, "prepare");
    let stat0;
    try {
      stat0 = await fsp.stat(src.path);
    } catch {
      throw vaultError("source-missing", "Không tìm thấy file gốc (đã bị xoá hoặc đổi tên?).");
    }
    if (!stat0.isFile()) throw vaultError("source-missing", "Đây không phải là file video.");
    if (vault.contains(src.path) && !vault.isIncoming(src.path)) {
      throw vaultError("inside-vault", "File này đã nằm trong thư mục Kho.");
    }
    // Kho trên iCloud GĐ5: an original only on the cloud comes down first, with a % and a room check (reading it
    // would bring it down blind); it goes back to the cloud only (or away) afterwards.
    const srcCloud = vault.sourceCloud ? await vault.sourceCloud(src.path).catch(() => null) : null;
    if (srcCloud && srcCloud.only !== false) await this._downloadSource(job, vault, stat0.size, srcCloud, wantFormat);
    const probe = await Promise.resolve(this.o.probe(src.path)).catch(() => null);
    if (probe && probe.error === "no-video") throw vaultError("not-video", "File này không có hình video.");
    const gaps = await this._gapCheck(job, src.path, probe);
    const encrypted = vault.hasLock;
    if (encrypted) vault.requireKey();
    // "Nén tiếp": what the last run of this job left still fits only the same source, choices and kind of Kho.
    const quality = job.options.quality || "visual";
    const r0 = job.resume;
    if (r0 && (r0.src.size !== stat0.size || r0.src.mtimeMs !== stat0.mtimeMs || r0.format !== wantFormat || r0.quality !== quality || r0.encrypted !== encrypted)) {
      await dropResumeFiles(r0);
      job.resume = null;
    }
    const target = await this._importTarget(job, vault, wantFormat === "keep" ? stat0.size : Math.round(stat0.size * 0.6));
    // GĐ5: into the cloud drive (staged in its live folder on this PC, then renamed in; iCloud uploads it after).
    const toCloud = Boolean(vault.isCloudMember && vault.isCloudMember(target.memberId));
    const reserve = toCloud ? this._cloudReserve(target.dir) : this.o.reserveBytes;
    const quick = await quickFingerprint(src.path, stat0.size);
    const id = vc.randomId();
    const title = String(src.title || path.basename(src.path, path.extname(src.path))).trim() || "video";
    const stem = store.safeFileStem(title);
    const subtitleSources = (src.subtitles || []).filter((p) => SUBTITLE_EXTS.has(path.extname(p).toLowerCase()));
    job.size = stat0.size;

    // Phase 2: AV1 / HEVC. The quality analysis may decide that the original is already as small as it gets.
    let plan = null;
    if (wantFormat !== "keep") {
      if (!(probe && probe.duration > 0)) throw vaultError("no-duration", "Không đọc được thời lượng video nên không nén được. Hãy chọn Giữ nguyên.");
      plan = await this._keptPlan(job, probe, deleteOriginal);
      if (plan === undefined) plan = await this._aheadPlan(job, stat0);
      if (plan === undefined) plan = await this._planEncode(job, src.path, probe, wantFormat, deleteOriginal);
    }
    const encodeIt = Boolean(plan);
    // Holes to put back (media-gaps.js): a re-encode moves either stream; kept as it is, only the sound can be
    // fixed (the picture is copied untouched into an MP4, the sound re-encoded around the holes).
    const fix = gaps && gaps.fix ? gaps.fix : null;
    const remux = !encodeIt && Boolean(this.o.encoder && fix && fix.stream === "audio" && probe && REMUX_CODECS.has(probe.videoCodec) && (probe.audio || []).length);
    const fixApplied = Boolean(fix && (encodeIt || remux));
    const filters = fixApplied ? { audioFilter: fix.stream === "audio" ? mediaGaps.audioFixFilter(fix.inserts) : "", videoFilter: fix.stream === "video" ? mediaGaps.videoFixFilter(fix.inserts) : "" } : {};
    // Where the output's progress must get to: FFmpeg's out_time stops at the end of the shorter stream.
    const expectEnd = expectedEnd(probe, gaps, fixApplied);
    // From here job.resume holds this plan (kept with the queue: a restart skips the analysis) and, for an encoder
    // that can continue, the half-written output (_resumePoint), when it was made on this drive with the same fix.
    if (encodeIt) {
      const r = job.resume;
      const filesFit = Boolean(r && r.plan === plan && r.memberId === target.memberId && r.audioFilter === (filters.audioFilter || "") && !filters.videoFilter);
      if (r && !filesFit) await dropResumeFiles(r, { plan: true });
      job.resume = {
        format: wantFormat, quality, plan, src: { size: stat0.size, mtimeMs: stat0.mtimeMs }, encrypted, memberId: target.memberId,
        audioFilter: filters.audioFilter || "", doneSec: filesFit ? r.doneSec : 0, duration: expectEnd || probe.duration,
        file: filesFit ? r.file : "", key: filesFit ? r.key : null, prev: filesFit ? r.prev : null
      };
      this._emit(true);
    } else if (job.resume) {
      await dropResumeFiles(job.resume);
      job.resume = null;
    }
    const ext = encodeIt || remux ? ".mp4" : (path.extname(src.path) || ".mp4").toLowerCase();
    let fileKey = encrypted ? vc.randomKey() : null;
    const fastMove = !encodeIt && !remux && !encrypted && deleteOriginal && !this.o.forceCopy && !(this.o.inCloud && this.o.inCloud(src.path)) && (await store.sameVolume(src.path, target.dir));
    const analyzed = wantFormat !== "keep" ? ["analyze"] : [];
    // Into the cloud drive the original goes only once its encrypted copy is up (the settle), not in this job.
    const trashNow = deleteOriginal && !toCloud;
    const pre = job.cloudDown ? ["download", "prepare"] : ["prepare"];
    if (encodeIt) job.stages = [...pre, "analyze", "encode", "verify", "finalize", ...(trashNow ? ["trash"] : [])];
    else if (remux) job.stages = [...pre, ...analyzed, "fix", "verify", "finalize", ...(trashNow ? ["trash"] : [])];
    else if (fastMove) job.stages = [...pre, ...analyzed, "move", "finalize", ...(trashNow && subtitleSources.length ? ["trash"] : [])];
    else job.stages = [...pre, ...analyzed, encrypted ? "encrypt" : "copy", "verify", "finalize", ...(trashNow ? ["trash"] : [])];
    job.bytesTotal = encodeIt || remux ? 0 : fastMove ? stat0.size : stat0.size * 2;
    job.bytesDone = 0;
    const needBytes = encodeIt ? Math.round(Math.max(plan.analysis.predictedVideoBytes, stat0.size * 0.2) * 1.3) : stat0.size;
    // Into the cloud drive: its encrypted copies wait on this disk until iCloud has them (~3 MB/s up): room comes back.
    if (!fastMove && toCloud) await this._roomOnCloudDisk(job, vault, target.dir, reserve + needBytes, (drive) => `cần ${formatBytes(reserve + needBytes)} (gồm ${formatBytes(reserve)} dự phòng) để mã hoá video này. Dọn bớt ổ ${drive} rồi chạy lại.`);
    if (!fastMove) await this._checkSpace(target.dir, reserve + needBytes);

    const stage = await vault.stageDir(id, target.memberId);
    const videoName = encrypted ? "video.vsv" : `${stem}${ext}`;
    const videoPath = path.join(stage, videoName);
    const moved = [];
    let sha256 = null;
    let storedSize = stat0.size;
    let tenBit = /10|12/.test(String((probe && probe.pixFmt) || ""));
    const subtitles = [];
    try {
      if (fastMove) {
        this._stage(job, "move");
        // If the app stops before the commit, the next start moves the original back (vault-store cleanupTemp).
        await fsp.writeFile(path.join(stage, store.ORIGIN_FILE), JSON.stringify({ from: src.path, file: videoName }));
        await store.renameRetry(src.path, videoPath);
        moved.push([src.path, videoPath]);
        this._advance(job, stat0.size);
      } else if (encodeIt || remux) {
        // An encoder that can continue writes into <drive>/.resume, where the output stays when the app stops
        // (dropResumeFiles otherwise), and is moved into the staging folder once it has been read back.
        const r = encodeIt ? job.resume : null;
        // Not into the cloud drive: its half-written output would sit in iCloud Drive (.resume is next to items/).
        const resumable = Boolean(r && !toCloud && this.o.encoder.canResume && this.o.encoder.canResume(plan.info.name) && !filters.videoFilter);
        let outPath = videoPath;
        let from = resumable ? await this._resumePoint(job, r, src.path) : null;
        const startOutput = async () => {
          if (resumable) {
            const dir = path.join(target.dir, store.RESUME_DIR);
            await fsp.mkdir(dir, { recursive: true });
            outPath = path.join(dir, `${vc.randomId()}${encrypted ? ".vsv" : ".mp4"}`);
            // The old output stays (prev) until the new one is done: if the app stops again before, the next start
            // continues whichever got further.
            r.prev = from ? { file: from.file, key: from.key } : null;
            r.file = outPath;
            r.key = fileKey ? Buffer.from(fileKey) : null;
            this._emit(true);
          }
          return encrypted ? vc.EncryptedFileWriter.create(outPath, fileKey) : vc.PlainFileWriter.create(outPath);
        };
        let done;
        try {
          done = await this._encodeInto(job, src.path, probe, plan, await startOutput(), target.dir, { ...filters, copyVideo: remux, expectEnd, resumable, from, reserve });
        } catch (error) {
          if (!from || !error || error.code !== "encoder-failed" || job.ctl.cancelled || job.ctl.preempted || job.ctl.lockedAbort) throw error;
          // Continuing did not work (the old part unreadable?): once more from the beginning, with a new key.
          this._log("warn", `import ${job.id}: continuing the encode failed, starting it again: ${String(error.detail || error.message).slice(-400)}`);
          await from.partial.close().catch(() => {});
          from = null;
          await dropResumeFiles(r, { plan: true });
          if (fileKey) {
            vc.wipe(fileKey);
            fileKey = vc.randomKey();
          }
          done = await this._encodeInto(job, src.path, probe, plan, await startOutput(), target.dir, { ...filters, copyVideo: remux, expectEnd, resumable, reserve });
        } finally {
          if (from) await from.partial.close().catch(() => {});
        }
        if (this.o.hooks.afterCopy) await this.o.hooks.afterCopy(job, { videoPath: outPath, fileKey });
        await this._checkSourceUnchanged(src.path, stat0);
        if (encodeIt) tenBit = done.tenBit;
        sha256 = done.sha256;
        storedSize = done.plainSize;
        this._stage(job, "verify");
        const reader = encrypted ? await vc.EncryptedFileReader.open(outPath, fileKey) : await vc.PlainFileReader.open(outPath);
        let verified = 0;
        const doneWeight = encodeIt ? ANALYZE_WEIGHT + ENCODE_WEIGHT : 100 - VERIFY_WEIGHT;
        const hash = await this._hashReader(job, reader, storedSize, (n) => {
          verified += n;
          this._setPercent(job, doneWeight + (verified / Math.max(1, storedSize)) * VERIFY_WEIGHT);
        });
        if (hash !== sha256) throw vaultError("verify-failed", "Bản trong Kho không đọc lại được đúng nên đã bị huỷ. Bản gốc vẫn được giữ nguyên.");
        if (outPath !== videoPath) {
          await store.renameRetry(outPath, videoPath);
          await dropResumeFiles(r, { plan: true }); // the old part it continued (the new one is in the staging folder now)
        }
      } else {
        this._stage(job, encrypted ? "encrypt" : "copy");
        const writer = encrypted ? await vc.EncryptedFileWriter.create(videoPath, fileKey) : await vc.PlainFileWriter.create(videoPath);
        const done = await this._pipe(job, fs.createReadStream(src.path, { highWaterMark: MiB }), writer, target.dir, reserve);
        if (this.o.hooks.afterCopy) await this.o.hooks.afterCopy(job, { videoPath, fileKey });
        if (done.plainSize !== stat0.size) throw vaultError("source-changed", SOURCE_CHANGED);
        await this._checkSourceUnchanged(src.path, stat0);
        sha256 = done.sha256;
        this._stage(job, "verify");
        const reader = encrypted ? await vc.EncryptedFileReader.open(videoPath, fileKey) : await vc.PlainFileReader.open(videoPath);
        if ((await this._hashReader(job, reader, stat0.size)) !== sha256) {
          throw vaultError("verify-failed", "Bản trong Kho không khớp với bản gốc nên đã bị huỷ. Bản gốc vẫn được giữ nguyên.");
        }
      }

      this._stage(job, "finalize");
      let thumb = null;
      const jpg = await Promise.resolve(this.o.makeThumb(fastMove ? videoPath : src.path, probe)).catch(() => null);
      if (jpg && jpg.length) {
        thumb = encrypted ? "thumb.vsb" : "thumb.jpg";
        await vault.writeItemBlob(stage, thumb, jpg, { fileKey, aad: `thumb:${id}` });
      }
      // Hover preview, from the plain source (cheap here; later it has to be read back through the cipher).
      let preview = null;
      const previewWant = this._previewSettings();
      // Into the cloud drive: made here too (the video may be freed before a background job would read it).
      if (previewWant.enabled && (this.o.inlinePreview || toCloud)) {
        await this._checkpoint(job);
        const clip = await this._buildPreview(job, fastMove ? videoPath : src.path, probe, previewWant.sec, /^\.(mp4|m4v|mov)$/i.test(path.extname(src.path))).catch(() => null);
        if (clip) {
          preview = { file: encrypted ? "preview.vsb" : "preview.mp4", sec: previewWant.sec, at: this.o.now() };
          await vault.writeItemBlob(stage, preview.file, clip, { fileKey, aad: `preview:${id}` });
        }
      }
      const addSubtitle = async (buffer, name, subExt, source) => {
        const index = subtitles.length;
        const file = encrypted ? `sub-${index}.vsb` : index === 0 ? `${stem}${subExt}` : `${stem}.${index + 1}${subExt}`;
        await vault.writeItemBlob(stage, file, buffer, { fileKey, aad: `sub:${id}:${index}` });
        subtitles.push({ file, name, ext: subExt, source });
      };
      for (const subPath of subtitleSources) {
        let buffer;
        try {
          if ((await fsp.stat(subPath)).size > MAX_SUBTITLE_BYTES) continue;
          buffer = await fsp.readFile(subPath);
        } catch {
          continue;
        }
        const subExt = path.extname(subPath).toLowerCase();
        if (subExt === ".ass" || subExt === ".ssa") {
          // The players read SRT / WebVTT only: the words are kept, styles and positions dropped.
          const srt = this.o.encoder && this.o.encoder.convertSubtitle
            ? await this.o.encoder.convertSubtitle({ buffer, format: subExt.slice(1), signal: job.ctl.abort.signal }).catch(() => null)
            : null;
          if (srt) await addSubtitle(srt, `${path.basename(subPath, subExt)}.srt`, ".srt", subPath);
          continue;
        }
        await addSubtitle(buffer, path.basename(subPath), subExt, subPath);
      }
      // Text subtitles inside the file (MKV / MP4): the player only shows separate tracks, so keep them as SRT.
      if (this.o.encoder && probe && Array.isArray(probe.subtitles) && probe.subtitles.length) {
        await this._checkpoint(job);
        const embedded = await this.o.encoder
          .extractSubtitles({ src: fastMove ? videoPath : src.path, probe, baseName: stem, signal: job.ctl.abort.signal })
          .catch(() => []);
        for (const sub of embedded) await addSubtitle(sub.buffer, sub.name, ".srt", null);
      }
      // Thẻ Sub: set by hand in the dialog, or subtitle tracks in the file that none could be kept from (pictures:
      // PGS / VobSub). Subtitle files kept with the item show the tag on their own.
      const subMark = src.subMark === true || (Boolean(probe && Array.isArray(probe.subtitles) && probe.subtitles.length) && !subtitles.length);
      const audio = (probe && Array.isArray(probe.audio)) ? probe.audio : [];
      const meta = {
        v: 1,
        id,
        title,
        originalName: path.basename(src.path),
        ext,
        size: storedSize,
        sha256,
        quick,
        duration: (probe && probe.duration) || 0,
        width: (probe && probe.width) || 0,
        height: (probe && probe.height) || 0,
        videoCodec: encodeIt ? plan.format : (probe && probe.videoCodec) || "",
        tenBit,
        media: encodeIt
          ? { container: "mp4", fragmented: true, videoTag: plan.format === "hevc" ? "hvc1" : "av01", audio: audio.map((a) => (a.codec === "mp3" && !filters.audioFilter ? "mp3" : "aac")) }
          : remux
            ? { container: "mp4", fragmented: true, videoTag: REMUX_CODECS.get(probe.videoCodec), audio: audio.map(() => "aac") }
            : { container: (probe && probe.container) || "", fragmented: false, videoTag: (probe && probe.videoTag) || "", audio: audio.map((a) => a.codec) },
        // What media-gaps.js found in the original (kept for the Kho's own check and the item's info).
        ...(gaps ? { gaps: { kind: gaps.kind, missingSec: gaps.missingSec, holes: gaps.holes, level: gaps.level, driftSec: gaps.driftSec, fixed: fixApplied, checkedAt: this.o.now() } } : {}),
        addedAt: new Date(this.o.now()).toISOString(),
        group: src.group || "",
        ...(src.srcKeys && (src.srcKeys.page || src.srcKeys.media) ? { srcKeys: src.srcKeys } : {}),
        format: encodeIt ? plan.format : "keep",
        ...(encodeIt
          ? {
            encode: {
              encoder: plan.info.name,
              label: plan.info.label,
              profile: plan.info.profile || "",
              q: plan.analysis.q,
              vmaf: plan.analysis.score,
              minVmaf: plan.analysis.minScore,
              target: plan.analysis.targetVmaf,
              quality: job.options.quality || "visual"
            },
            source: { name: path.basename(src.path), size: stat0.size, videoCodec: (probe && probe.videoCodec) || "" }
          }
          : {}),
        encrypted,
        ...(encrypted ? { fileKey: fileKey.toString("base64") } : {}),
        video: videoName,
        thumb,
        ...(preview ? { preview } : {}),
        subtitles: subtitles.map(({ file, name, ext: e }) => ({ file, name, ext: e })),
        ...(subMark ? { subMark: true } : {}),
        resume: null
      };
      await this._checkpoint(job);
      if (fastMove) await fsp.rm(path.join(stage, store.ORIGIN_FILE), { force: true });
      await vault.writeMeta(meta, stage);
      // Noted before the commit: if the app stops right after, the next start still waits for iCloud and frees it.
      if (toCloud) await vault.noteCloudImport(target.memberId, id, deleteOriginal ? [src.path, ...this._ownSidecars(job, src, subtitles)] : []);
      await vault.commitStaged(stage, id);
    } catch (error) {
      for (const [from, to] of moved.reverse()) await store.renameRetry(to, from).catch(() => {});
      await store.rmRetry(stage).catch(() => {});
      throw error;
    } finally {
      vc.wipe(fileKey);
    }

    if (!this.o.inlinePreview && !toCloud) this._queueBackgroundPreview(id);
    // GĐ5: the original that came down for this (or goes once the copy is up) is freed now: its room comes back.
    if (srcCloud && (job.cloudDown || (toCloud && deleteOriginal))) await vault.freeSource(src.path).catch(() => {});
    const sizeAfter = (await store.dirStats(vault.itemDir(id))).bytes;
    job.result = {
      itemId: id,
      sizeBefore: stat0.size,
      sizeAfter,
      encrypted,
      format: encodeIt ? plan.format : "keep",
      keptOriginal: Boolean(job.encode && job.encode.keptOriginal),
      saved: Math.max(0, stat0.size - sizeAfter),
      ...(fixApplied ? { gapsFixed: true } : {})
    };
    if (gaps && gaps.level !== "none") job.warning = gapWarning(gaps, { fixApplied, keep: !encodeIt });
    if (toCloud) job.result.cloud = { provider: (srcCloud && srcCloud.provider) || "iCloud Drive", deleteLater: deleteOriginal };
    if (trashNow) {
      const subTargets = this._ownSidecars(job, src, subtitles);
      const targets = [...(fastMove ? [] : [src.path]), ...subTargets];
      if (targets.length) {
        this._stage(job, "trash");
        const failed = [];
        for (const target of targets) {
          // A staging copy (download into the vault) that is playing right now stays until the player lets it go;
          // vault-ipc deletes it then (or on lock / next start). One that cannot be deleted is retried the same way.
          if (job.options.discardSource && this.o.keepStaging && this.o.keepStaging(target)) {
            if (this.o.onStagingLeft) this.o.onStagingLeft(target);
            continue;
          }
          try {
            if (job.options.discardSource) await fsp.rm(target, { force: true });
            // In iCloud Drive / OneDrive: deleted there (the service keeps it in its own Recently Deleted). The Recycle
            // Bin would move a plain copy out to this PC, and overwriting it ("Xoá hẳn") would upload the noise (GĐ5).
            else if (this.o.inCloud && this.o.inCloud(target)) await fsp.rm(target, { force: true });
            else if (job.options.purge) await this.o.purge(target);
            else await this.o.trash(target);
          } catch (error) {
            if (job.options.discardSource && this.o.onStagingLeft) {
              this.o.onStagingLeft(target);
              continue;
            }
            failed.push({ path: target, reason: (error && error.message) || "" });
          }
        }
        if (failed.length) {
          const note = job.warning && job.warning.code === "gaps" ? ` ${job.warning.message}` : "";
          job.warning = { code: "trash-failed", message: `Đã chuyển vào Kho nhưng không xoá được bản gốc (ổ chỉ đọc, ổ mạng hoặc file đang mở).${note}`, paths: failed };
        }
      }
    }
  }

  /**
   * Subtitle files that go with an original (deleted with it): only the ones next to it (its own sidecars) that no
   * other video of the queue still takes. One picked by hand from another folder, or matched to two videos, stays (QA-04).
   */
  _ownSidecars(job, src, subtitles) {
    const here = path.dirname(src.path).toLowerCase();
    const sharedSubs = new Set(this.jobs
      .filter((j) => j !== job && j.type === "import" && (ACTIVE.has(j.status) || j.status === CONFIRM) && j.source && Array.isArray(j.source.subtitles))
      .flatMap((j) => j.source.subtitles.map((p) => path.resolve(String(p)).toLowerCase())));
    return [...new Set(subtitles.map((s) => s.source).filter(Boolean))]
      .filter((p) => path.dirname(p).toLowerCase() === here && !sharedSubs.has(path.resolve(p).toLowerCase()));
  }

  /**
   * GĐ5: room on the disk of iCloud Drive. Not there while videos put on the cloud drive still wait for iCloud to
   * take them (their encrypted copies hold it until then, then the settle frees them): it waits, saying so; with none
   * of those, the room will not come back by itself: disk-full.
   */
  async _roomOnCloudDisk(job, vault, dir, need, why) {
    const enough = async () => (await this.o.freeSpace(dir)).free >= need;
    if (await enough()) return;
    const drive = path.parse(path.resolve(dir)).root.replace(/\\$/, "");
    try {
      for (;;) {
        const waiting = vault.cloudPendingIds ? vault.cloudPendingIds().size : 0;
        if (!waiting) break;
        job.note = `Chờ iCloud tải lên ${waiting} video để ổ ${drive} có chỗ`;
        this._emit(true);
        await this._nap(job, this.o.cloudPollMs || 10000);
        await vault.settleCloudMoves().catch((error) => this._log("warn", `cloud settle: ${error.message}`));
        if (await enough()) return;
      }
    } finally {
      if (job.note) {
        job.note = "";
        this._emit(true);
      }
    }
    if (await enough()) return;
    const { free } = await this.o.freeSpace(dir);
    throw vaultError("disk-full", `Ổ ${drive} (nơi có iCloud Drive) còn ${formatBytes(free)}, ${why(drive)}`);
  }

  /** Room kept free on the drive of iCloud Drive: 1 GB, or the usual reserve when it is the Windows drive. */
  _cloudReserve(dir) {
    const sys = String(this.o.systemDrive || process.env.SystemDrive || "C:").slice(0, 2).toUpperCase();
    return path.parse(path.resolve(String(dir))).root.slice(0, 2).toUpperCase() === sys ? this.o.reserveBytes : this.o.cloudReserveBytes;
  }

  /**
   * GĐ5: the original of an import (in a sync root, only on the cloud) comes down now: the whole file, a % from
   * iCloud's copy in the making (job.downPct), stopped by Huỷ / lock / "Chạy ngay". Room first on its drive: iCloud's
   * copy while it comes down (~1.7x), then the original and, when the new item goes to that drive (the cloud drive),
   * its encrypted copy beside it.
   */
  async _downloadSource(job, vault, size, srcCloud, wantFormat) {
    const file = job.source.path;
    job.stages = ["download", "prepare"];
    const target = await this._importTarget(job, vault, wantFormat === "keep" ? size : Math.round(size * 0.6));
    const out = wantFormat === "keep" ? size : Math.round(size * 0.6);
    const same = await store.sameVolume(file, target.dir).catch(() => false);
    const need = Math.max(downloadNeeds(size).bytes, size + (same ? out : 0));
    const reserve = this._cloudReserve(file);
    await this._roomOnCloudDisk(job, vault, path.dirname(file), need + reserve, (drive) => `cần khoảng ${formatBytes(need + reserve)} để tải video này về${same ? " rồi mã hoá ngay trên ổ này" : ""} (gồm ${formatBytes(reserve)} dự phòng). Dọn bớt ổ ${drive} rồi chạy lại.`);
    job.cloudDown = true;
    job.downPct = null;
    job.downAt = this.o.now();
    this._stage(job, "download");
    // Kept ref'd: a cancel must still reach a download that holds nothing else open.
    const watch = setInterval(() => {
      if (job.ctl.cancelled || job.ctl.preempted || job.ctl.lockedAbort) vault.cancelSourceDownload(file);
    }, 500);
    const gauge = setInterval(() => {
      Promise.resolve(vault.sourceProgress(file, size)).then((p) => {
        if (job.stage !== "download" || !p || p.bytes == null || !p.total) return;
        job.downPct = Math.min(99, Math.floor((p.bytes / p.total) * 100));
        this._emit(false);
      }).catch(() => {});
    }, 1000);
    let r;
    try {
      r = await vault.bringSourceHere(file);
    } finally {
      clearInterval(watch);
      clearInterval(gauge);
      job.downPct = null;
    }
    await this._checkpoint(job);
    if (!r || !r.ok) {
      if (r && r.cancelled) throw vaultError("cancelled", "Đã huỷ.");
      throw vaultError("download-failed", `${srcCloud.provider} không tải được video về${r && r.error ? ` (${String(r.error).slice(0, 120)})` : ""}. Kiểm tra mạng và ${srcCloud.provider} rồi thử lại.`);
    }
    this._log("info", `import ${job.id}: original downloaded from ${srcCloud.provider} in ${Math.round((this.o.now() - job.downAt) / 1000)} s`);
  }

  /**
   * The drive a new item goes to (Kho trên nhiều ổ): the one picked when it was queued, or by the rules when that
   * drive is away now (or none was picked). A single-drive vault: its folder. Sets job.memberId / memberNote.
   */
  async _importTarget(job, vault, need) {
    if (typeof vault.pickTarget !== "function") return { dir: vault.dir, memberId: "" };
    if (job.memberId && vault.hasMember(job.memberId)) return { dir: vault.memberDir(job.memberId), memberId: job.memberId };
    const wanted = job.memberId;
    const picked = await vault.pickTarget({ source: job.source.path, need, reserve: this.o.reserveBytes, rule: this.o.targetRule ? this.o.targetRule() : "same" });
    job.memberId = picked.memberId;
    job.memberNote = wanted && wanted !== picked.memberId ? `Ổ ${vault.letterOf(wanted)} không có mặt lúc chạy: vào ổ ${vault.letterOf(picked.memberId)}` : picked.reason || job.memberNote || "";
    return { dir: picked.dir, memberId: picked.memberId };
  }

  async _checkSourceUnchanged(file, stat0) {
    const stat1 = await fsp.stat(file).catch(() => null);
    if (!stat1 || stat1.size !== stat0.size || stat1.mtimeMs !== stat0.mtimeMs) throw vaultError("source-changed", SOURCE_CHANGED);
  }

  _setPercent(job, percent) {
    job.percent = Math.max(0, Math.min(99.9, percent));
    this._emit(false);
  }

  /**
   * Holes in the video (media-gaps.js; an MP4 is read from its sample table, instantly). Over 5 minutes missing and
   * not accepted when it was added: the job waits for "Vẫn chuyển" (status confirm). Returns the report or null.
   */
  async _gapCheck(job, file, probe) {
    if (!this.o.scanGaps) return null;
    const report = await Promise.resolve(this.o.scanGaps({ file, probe, signal: job.ctl.abort.signal })).catch(() => null);
    await this._checkpoint(job);
    if (!report) return null;
    if (report.kind !== "none") this._log("info", `import ${job.id}: ${report.kind}, ${report.missingSec} s missing in ${report.holes} holes, drift ${report.driftSec} s (${report.source})`);
    job.gaps = { kind: report.kind, missingSec: report.missingSec, holes: report.holes, level: report.level, driftSec: report.driftSec, fixable: Boolean(report.fix) };
    if (report.level === "red" && !(job.source && job.source.gapsConfirmed)) {
      throw Object.assign(vaultError("needs-confirm", "Video thiếu nhiều đoạn, chờ xác nhận."), { confirm: { kind: "gaps", ...job.gaps } });
    }
    return report;
  }

  _abortError(job) {
    return job.ctl && job.ctl.lockedAbort ? vaultError("locked", "Kho riêng đã khoá.") : vaultError("cancelled", "Đã huỷ.");
  }

  /**
   * The plan kept from the run before a restart (job.resume): the analysis is not done twice. undefined when there
   * is none, or its encoder is not the one this PC picks now (new driver or card: analysed again).
   */
  async _keptPlan(job, probe, deleteOriginal) {
    const r = job.resume;
    if (!r || !r.plan) return undefined;
    const info = this.o.encoder ? await this.o.encoder.pick(r.format).catch(() => null) : null;
    if (!info || info.name !== r.plan.info.name) {
      await dropResumeFiles(r);
      job.resume = null;
      return undefined;
    }
    const { plan } = r;
    const a = plan.analysis;
    job.stages = ["prepare", "analyze", "encode", "verify", "finalize", ...(deleteOriginal ? ["trash"] : [])];
    job.encode = {
      format: plan.format, encoder: plan.info.name, label: plan.info.label, hw: plan.info.hw, profile: plan.info.profile || "", quality: r.quality, duration: probe.duration,
      q: a.q, vmaf: a.score, minVmaf: a.minScore, target: a.targetVmaf, reachedTarget: a.reachedTarget, predictedBytes: a.predictedVideoBytes, sourceVideoBytes: a.sourceVideoBytes,
      predictedTotal: a.predictedVideoBytes && job.size ? Math.round(a.predictedVideoBytes + Math.max(0, job.size - (a.sourceVideoBytes || job.size))) : 0,
      fps: a.fps, keptOriginal: false, reason: "", kept: true
    };
    this._setPercent(job, ANALYZE_WEIGHT);
    this._emit(true);
    return plan;
  }

  /**
   * Where a kept output can be continued (vault-resume.js): of r.file and r.prev, the one that got further.
   * The other one goes. -> { partial (open), cut, source, file, key } or null (nothing usable: from the beginning).
   */
  async _resumePoint(job, r, srcPath) {
    const kept = [r.file ? { file: r.file, key: r.key } : null, r.prev].filter(Boolean);
    let best = null;
    for (const t of kept) {
      let partial = null;
      try {
        partial = await vresume.openPartial(t.file, r.encrypted ? t.key : null);
        const cut = await vresume.fmp4Cut((pos, len) => partial.readAt(pos, len), partial.size);
        if (cut && (!best || cut.k > best.cut.k)) {
          if (best) await best.partial.close().catch(() => {});
          best = { ...t, partial, cut };
          partial = null;
        }
      } catch (error) {
        this._log("info", `import ${job.id}: kept part not usable: ${error.message}`);
      } finally {
        if (partial) await partial.close().catch(() => {});
      }
    }
    const source = best && this.o.encoder.sourceFrames ? await this.o.encoder.sourceFrames(srcPath).catch(() => null) : null;
    if (best && !source) {
      await best.partial.close().catch(() => {});
      best = null;
    }
    for (const t of kept) {
      if (best && t.file === best.file) continue;
      await fsp.rm(t.file, { force: true }).catch(() => {});
      vc.wipe(t.key);
    }
    Object.assign(r, { file: "", key: null, prev: null });
    if (!best) return null;
    return { partial: best.partial, cut: best.cut, source, file: best.file, key: best.key };
  }

  /** Picks the encoder and the quality value. Returns null when the original should be kept as it is. */
  async _planEncode(job, srcPath, probe, format, deleteOriginal) {
    const enc = this.o.encoder;
    if (!enc) throw vaultError("format-soon", "Định dạng này chưa dùng được.");
    let info = await enc.pick(format);
    if (!info) throw vaultError("no-encoder", `Máy này không có bộ nén ${format === "av1" ? "AV1" : "HEVC"} dùng được.`);
    const quality = job.options.quality || "visual";
    job.stages = ["prepare", "analyze", "encode", "verify", "finalize", ...(deleteOriginal ? ["trash"] : [])];
    job.encode = { format, encoder: info.name, label: info.label, hw: info.hw, profile: info.profile || "", quality, duration: probe.duration };
    this._stage(job, "analyze");
    const analyzeStart = this.o.now();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const statKey = { encoder: info.name, profile: info.profile || "", height: Number(probe.height) || 0, quality };
        const analysis = await enc.analyze({
          src: srcPath,
          probe,
          encoder: info.name,
          tenBitOk: info.tenBit,
          profile: info.profile || "",
          quality,
          // Where this PC's last results landed: the search starts there (null until a few encodes are done).
          hint: this.o.qualityHint ? this.o.qualityHint(statKey) : null,
          signal: job.ctl.abort.signal,
          beforeStep: () => this._checkpoint(job),
          onProgress: ({ step, totalSteps }) => this._setPercent(job, (step / Math.max(1, totalSteps)) * ANALYZE_WEIGHT)
        });
        Object.assign(job.encode, {
          q: analysis.q,
          vmaf: analysis.score,
          minVmaf: analysis.minScore,
          target: analysis.targetVmaf,
          reachedTarget: analysis.reachedTarget,
          predictedBytes: analysis.predictedVideoBytes,
          sourceVideoBytes: analysis.sourceVideoBytes,
          // Whole file: the new video + everything else of the source (audio is copied or similar in size).
          predictedTotal: analysis.predictedVideoBytes && job.size
            ? Math.round(analysis.predictedVideoBytes + Math.max(0, job.size - (analysis.sourceVideoBytes || job.size)))
            : 0,
          fps: analysis.fps,
          analyzeSec: Math.max(0, (this.o.now() - analyzeStart) / 1000), // calibrates the queue's estimate (onEncodeStats)
          keptOriginal: analysis.keepOriginal,
          reason: analysis.reason
        });
        if (this.o.onAnalyzed) {
          try {
            this.o.onAnalyzed({ ...statKey, q: analysis.q, keptOriginal: Boolean(analysis.keepOriginal), reachedTarget: Boolean(analysis.reachedTarget) });
          } catch {}
        }
        this._setPercent(job, ANALYZE_WEIGHT);
        this._emit(true);
        if (analysis.keepOriginal) return null;
        return { format, info, analysis };
      } catch (error) {
        if (job.ctl.cancelled || job.ctl.lockedAbort || job.ctl.preempted || (error && error.code === "cancelled")) throw this._abortError(job);
        if (error && (error.code === "locked")) throw error;
        if (!error || error.code !== "encoder-failed") {
          throw vaultError((error && error.code) || "analyze-failed", (error && error.message) || "Không phân tích được video.");
        }
        if (this._retryAfterWake(job)) {
          // The PC just woke up: the same encoder once more before falling back to a slower one.
          this._log("warn", `import ${job.id}: the encoder failed right after the PC woke up, analysing again`);
          continue;
        }
        const next = await enc.fallback(info.name);
        if (!next) throw vaultError("encoder-failed", "Bộ nén không chạy được với video này.");
        job.encode.fallbackFrom = info.label;
        info = next;
        Object.assign(job.encode, { encoder: info.name, label: info.label, hw: info.hw, profile: info.profile || "" });
        this._emit(true);
      }
    }
    throw vaultError("encoder-failed", "Bộ nén không chạy được với video này.");
  }

  /** Full encode piped into `writer` (encrypting on the fly). Pausing stops reading, which pauses FFmpeg. */
  /**
   * plan: the encode plan, or null with copyVideo (keep format, sound fixed: "Lấp chỗ thiếu"). audioFilter /
   * videoFilter put holes back (media-gaps.js). expectEnd: where FFmpeg's progress must reach (expectedEnd).
   * resumable: the output is kept when the app quits or another job takes the lane ("Nén tiếp"); from: continue a
   * kept one ({ partial, cut, source } from _resumePoint).
   */
  async _encodeInto(job, srcPath, probe, plan, writer, spaceDir, { audioFilter = "", videoFilter = "", copyVideo = false, expectEnd = 0, resumable = false, from = null, reserve = this.o.reserveBytes } = {}) {
    const enc = this.o.encoder;
    if (!enc) throw vaultError("format-soon", "Định dạng này chưa dùng được.");
    const duration = Number(expectEnd) > 0 ? Number(expectEnd) : Number(probe.duration) || 0;
    this._stage(job, copyVideo ? "fix" : "encode");
    if (!job.encode) job.encode = {};
    const [base, span] = copyVideo ? [0, 100 - VERIFY_WEIGHT] : [ANALYZE_WEIGHT, ENCODE_WEIGHT];
    let activeMs = 0;
    let lastTick = this.o.now();
    // Continuing: the part before startSec is copied in seconds; the time left is measured on the new part only.
    const startSec = from ? Math.max(0, from.cut.k) : 0;
    if (from) {
      job.encode.resumedAt = Math.max(0, from.cut.k - from.cut.firstPts);
      this._log("info", `import ${job.id}: continuing the encode at ${job.encode.resumedAt.toFixed(1)} s of ${duration.toFixed(1)} s (${from.cut.fragments} fragments kept)`);
    } else {
      delete job.encode.resumedAt;
    }
    const opts = {
      src: srcPath,
      probe,
      encoder: copyVideo ? "" : plan.info.name,
      q: copyVideo ? 0 : plan.analysis.q,
      tenBitOk: copyVideo ? true : plan.info.tenBit,
      profile: copyVideo ? "" : plan.info.profile || "",
      audioFilter,
      onProgress: ({ outTimeSec, fps, speed }) => {
        const now = this.o.now();
        if (job.status === "running" && outTimeSec > startSec) activeMs += now - lastTick;
        lastTick = now;
        const frac = duration ? Math.min(1, outTimeSec / duration) : 0;
        const fresh = duration > startSec ? Math.min(1, Math.max(0, (outTimeSec - startSec) / (duration - startSec))) : 0;
        Object.assign(job.encode, { outTimeSec, liveFps: fps, speedX: speed });
        if (resumable && job.resume) job.resume.doneSec = Math.max(0, outTimeSec);
        job.percent = Math.min(99.9, base + frac * span);
        job.etaSec = fresh > 0.01 && activeMs > 3000 ? Math.round((activeMs / 1000 / fresh) * (1 - fresh)) : null;
        this._emit(false);
      }
    };
    const run = from
      ? enc.encodeResume({ ...opts, partial: from.partial, cut: from.cut, source: from.source })
      : enc.encode({ ...opts, copyVideo, videoFilter });
    const onAbort = () => run.kill();
    job.ctl.abort.signal.addEventListener("abort", onAbort);
    let sinceCheck = 0;
    try {
      for await (const piece of run.stream) {
        await this._checkpoint(job);
        await writer.write(piece);
        job.bytesDone += piece.length;
        sinceCheck += piece.length;
        if (sinceCheck >= SPACE_CHECK_BYTES) {
          sinceCheck = 0;
          await this._checkSpace(spaceDir, reserve);
        }
      }
      const { outTimeSec } = await run.wait();
      if (duration > 2 && outTimeSec > 0 && outTimeSec < duration * 0.97 - 1) {
        throw Object.assign(vaultError("encode-incomplete", "Video nén ra bị thiếu đoạn cuối nên đã bị huỷ. Bản gốc vẫn được giữ nguyên."),
          { detail: `out_time ${outTimeSec.toFixed(1)} s of ${duration.toFixed(1)} s expected (format ${(Number(probe.duration) || 0).toFixed(1)} s, video ${(Number(probe.videoDuration) || 0).toFixed(1)} s, audio ${(Number(probe.audioDuration) || 0).toFixed(1)} s)` });
      }
      // This PC's real speed (frames per second of encoding) and analysis time: the next estimates use them.
      const fpsIn = Number(probe.fps) > 0 && Number(probe.fps) < 300 ? Number(probe.fps) : 30;
      if (!copyVideo && this.o.onEncodeStats && activeMs > 5000 && outTimeSec - startSec > 5) {
        try {
          // A plan kept from before a restart has no analysis time of its own (undefined: the old figure stays).
          this.o.onEncodeStats({ encoder: plan.info.name, profile: plan.info.profile || "", height: Number(probe.height) || 0,
            fps: ((outTimeSec - startSec) * fpsIn) / (activeMs / 1000), analyzeSec: job.encode && !job.encode.kept ? job.encode.analyzeSec : undefined });
        } catch {}
      }
      const done = await writer.finish();
      return { ...done, tenBit: run.tenBit };
    } catch (error) {
      run.kill();
      // Kept for "Nén tiếp": the app is quitting, "Chạy ngay" put another job in this lane, or the Kho locked with
      // this output's key sealed first (sealResumeKeys). Never on a cancel or an error.
      const sealedLock = job.ctl.lockedAbort && Boolean(job.resume && job.resume.sealed);
      if (resumable && error && error.code === "encoder-failed" && !job.ctl.cancelled && !job.ctl.lockedAbort && !job.ctl.preempted && this._retryAfterWake(job)) {
        // Failed just after the PC woke up: the part is kept and the job goes back in the queue to continue from it.
        this._log("warn", `import ${job.id}: the encoder failed right after the PC woke up, continuing from the kept part`);
        job.ctl.preempted = true;
      }
      await writer.abort({ keep: resumable && (job.ctl.preempted || (this.stopping && job.ctl.cancelled) || sealedLock) && (!job.ctl.lockedAbort || sealedLock) });
      if (job.ctl.cancelled || job.ctl.lockedAbort || job.ctl.preempted) throw this._abortError(job);
      if (error && error.code === "encoder-failed") {
        throw Object.assign(vaultError("encoder-failed", "Bộ nén dừng giữa chừng. Bản gốc vẫn được giữ nguyên."), { detail: error.detail || "" });
      }
      throw error;
    } finally {
      job.ctl.abort.signal.removeEventListener("abort", onAbort);
    }
  }

  // ---- export -----------------------------------------------------------------------------------------

  async _runExport(job) {
    const vault = this._vault();
    const destDir = job.options.destDir;
    this._stage(job, "prepare");
    const { reader, meta } = await vault.openVideo(job.itemId);
    try {
      job.name = meta.title;
      job.size = meta.size;
      job.bytesTotal = meta.size;
      job.stages = ["prepare", meta.encrypted ? "decrypt" : "export", "finalize", ...(job.options.removeFromVault ? ["cleanup"] : [])];
      await fsp.mkdir(destDir, { recursive: true });
      if (vault.contains(destDir)) throw vaultError("inside-vault", "Hãy chọn một thư mục nằm ngoài Kho.");
      // Cover art: MP4-family files with a cover, when the setting is on. Needs a second copy for a moment.
      const withCover = Boolean(job.options.embedCover && meta.thumb && COVER_EXTS.has(String(meta.ext || "").toLowerCase()) && this.o.encoder && this.o.encoder.embedCover);
      await this._checkSpace(destDir, EXPORT_RESERVE + meta.size * (withCover ? 2 : 1));
      const finalPath = await uniqueFilePath(destDir, store.safeFileStem(meta.title), meta.ext);
      const partPath = `${finalPath}.part`;
      job.partPaths = [partPath, `${finalPath}.cover.part`];
      this._stage(job, meta.encrypted ? "decrypt" : "export");
      const done = await this._pipe(job, reader.chunks(0, meta.size - 1), await vc.PlainFileWriter.create(partPath), destDir, EXPORT_RESERVE);
      if (done.plainSize !== meta.size || (meta.sha256 && done.sha256 !== meta.sha256)) {
        await fsp.unlink(partPath).catch(() => {});
        throw vaultError("verify-failed", "Video trong Kho bị hỏng nên không lấy ra được.");
      }
      this._stage(job, "finalize");
      let coverEmbedded = false;
      if (withCover) coverEmbedded = await this._embedExportCover(job, vault, meta, partPath, finalPath);
      if (!coverEmbedded) await store.renameRetry(partPath, finalPath);
      const finalStem = path.basename(finalPath, meta.ext);
      for (const [index, sub] of (meta.subtitles || []).entries()) {
        try {
          const { buffer } = await vault.readSubtitle(meta.id, index);
          const subPath = await uniqueFilePath(destDir, index === 0 ? finalStem : `${finalStem}.${index + 1}`, sub.ext);
          await fsp.writeFile(subPath, buffer);
        } catch {}
      }
      job.result = { path: finalPath, coverEmbedded };
    } finally {
      await reader.close();
    }
    if (job.options.removeFromVault) {
      this._stage(job, "cleanup");
      await vault.deleteItem(job.itemId);
      job.result.removed = true;
    }
  }

  /**
   * The verified .part (exact bytes from the vault) -> stream copy with the cover -> sanity check -> finalPath.
   * Any failure keeps the plain export: true only when finalPath now holds the file with the cover.
   */
  async _embedExportCover(job, vault, meta, partPath, finalPath) {
    const coverPath = `${finalPath}.cover.jpg`;
    const outPath = `${finalPath}.cover.part`;
    try {
      const jpeg = await vault.readThumb(meta.id);
      if (!jpeg || !jpeg.length) return false;
      await fsp.writeFile(coverPath, jpeg);
      await this.o.encoder.embedCover({ src: partPath, cover: coverPath, out: outPath, signal: job.ctl.abort.signal });
      const [before, after] = await Promise.all([fsp.stat(partPath), fsp.stat(outPath)]);
      // Same streams copied: the size can only grow by about the picture (minus a dropped older cover).
      if (after.size < before.size * 0.98) throw new Error("output too small");
      if (this.o.probe) {
        const [a, b] = await Promise.all([this.o.probe(partPath), this.o.probe(outPath)]);
        if (a && b && a.duration && Math.abs((b.duration || 0) - a.duration) > 1) throw new Error("duration changed");
      }
      await store.renameRetry(outPath, finalPath);
      await fsp.unlink(partPath).catch(() => {});
      return true;
    } catch (error) {
      await fsp.unlink(outPath).catch(() => {});
      if (job.ctl.abort.signal.aborted) {
        await fsp.unlink(partPath).catch(() => {});
        throw error;
      }
      return false;
    } finally {
      await fsp.unlink(coverPath).catch(() => {});
    }
  }

  // ---- hover previews ------------------------------------------------------------------------------------

  _previewSettings() {
    const want = this.o.previewSettings ? this.o.previewSettings() : null;
    if (!want || !want.enabled || !this.o.encoder || !this.o.encoder.makePreview) return { enabled: false, sec: 0 };
    return { enabled: true, sec: Math.max(5, Math.min(60, Number(want.sec) || 15)) };
  }

  /** MP4 bytes of a preview made from input (a path or a loopback URL), or throws. Never touches the disk. */
  _buildPreview(job, input, probe, sec, mp4 = false) {
    return this.o.encoder.makePreview({ src: input, duration: probe && probe.duration, height: probe && probe.height, sec, mp4, signal: job.ctl.abort.signal });
  }

  async _runPreviews(job) {
    const vault = this._vault();
    vault.requireUnlocked();
    this._stage(job, "prepare");
    const sec = Math.max(5, Math.min(60, Number(job.options.sec) || 15));
    const all = await vault.listItems();
    // Kho trên iCloud (GĐ2): a video only on the cloud is never read (it would come down whole): passed by.
    const cloudOnly = vault.cloudOnlyIds ? await vault.cloudOnlyIds().catch(() => new Set()) : new Set();
    const wanted = all.filter((item) => !item.broken && job.options.ids.includes(item.id));
    const items = wanted.filter((item) => !cloudOnly.has(item.id));
    const cloudSkipped = wanted.length - items.length;
    // "Quét lại Kho" (options.scan): every video is also checked for holes (media-gaps.js, from its index: a few
    // small reads), and previews are made only where missing (options.previews: the setting is on).
    const scan = Boolean(job.options.scan);
    const wantPreviews = !scan || job.options.previews !== false;
    job.stages = scan ? ["prepare", "scan", "finalize"] : ["prepare", "preview", "finalize"];
    job.count = items.length;
    job.doneCount = job.doneCount && job.doneCount <= items.length ? job.doneCount : 0;
    this._stage(job, scan ? "scan" : "preview");
    // failures: [{ id, title, reason }] for the card ("Thử lại N video" makes just these again). Each video gets a
    // second try before it counts as failed (a busy disk or both encode lanes at work can slow the first one down).
    const failures = [];
    const gapItems = [];
    let made = 0;
    let scanned = 0;
    for (const item of items) {
      await this._checkpoint(job);
      job.currentName = item.title;
      job.percent = Math.min(99, (job.doneCount / Math.max(1, items.length)) * 100);
      this._emit(false);
      if (scan) {
        let gaps = item.gaps && item.gaps.checkedAt ? item.gaps : null;
        if (!gaps && this.o.itemGaps) {
          const report = await Promise.resolve(this.o.itemGaps(item.id)).catch(() => null);
          if (report) {
            gaps = { kind: report.kind, missingSec: report.missingSec, holes: report.holes, level: report.level, driftSec: report.driftSec, fixed: false, checkedAt: this.o.now() };
            await vault.updateMeta(item.id, { gaps }).catch(() => {});
          }
          scanned += 1;
        }
        if (gaps && (gaps.level !== "none" || (Math.abs(gaps.driftSec) > 2 && !gaps.fixed))) {
          gapItems.push({ id: item.id, title: item.title || "Video", kind: gaps.kind, missingSec: gaps.missingSec, holes: gaps.holes, level: gaps.level, driftSec: gaps.driftSec, fixed: Boolean(gaps.fixed) });
        }
      }
      if (!wantPreviews || item.previewSec === sec) {
        job.doneCount += 1;
        continue;
      }
      let lastError = null;
      for (let attempt = 0; attempt < PREVIEW_TRIES; attempt += 1) {
        let source = null;
        try {
          source = await this.o.previewSource(item.id);
          const clip = await this._buildPreview(job, source.input, { duration: item.duration, height: item.height }, sec, Boolean(source.mp4));
          await vault.setPreview(item.id, clip, sec);
          lastError = null;
          made += 1;
          break;
        } catch (error) {
          if (job.ctl.cancelled || job.ctl.preempted || job.ctl.lockedAbort) throw error;
          if (error && error.code === "locked") throw error;
          lastError = error || new Error("");
        } finally {
          if (source && source.close) await source.close().catch(() => {});
        }
      }
      if (lastError) {
        const reason = String(lastError.message || "Không rõ lý do.").replace(/^Không tạo được video xem trước:\s*/, "").slice(0, 300);
        failures.push({ id: item.id, title: item.title || "Video", reason });
        this._log("warn", `hover preview failed for ${item.id} after ${PREVIEW_TRIES} tries: ${reason}`);
      }
      job.doneCount += 1;
    }
    this._stage(job, "finalize");
    const failed = failures.length;
    const order = { red: 3, warn: 2, note: 1, none: 0 };
    gapItems.sort((a, b) => (order[b.level] || 0) - (order[a.level] || 0) || b.missingSec - a.missingSec);
    job.result = { made, failed, failures: failures.slice(0, MAX_LISTED_FAILURES), cloudSkipped, ...(scan ? { scan: true, checked: items.length, scanned, gapItems: gapItems.slice(0, MAX_LISTED_FAILURES) } : {}) };
    if (failed) job.warning = { code: "preview-failed", message: `${failed} video không tạo được video xem trước; khi rê chuột sẽ phát thẳng video. Bấm "Thử lại" để làm lại riêng các video này.` };
  }

  // ---- Kiểm tra Kho (bảng N) ----------------------------------------------------------------------------
  // Decrypts every video again on every drive that is here and compares it with the sha256 kept when it came in.
  // Reads only: nothing is fixed or deleted here (the results dialog asks). Waits while a video is being watched.

  async _waitWhilePlaying(job) {
    // Default: the Kho's own readers (the player, the iPhone Remote) say a video is being watched.
    const playing = () => {
      if (this.o.isPlaying) return Boolean(this.o.isPlaying());
      try {
        const v = this.o.getVault();
        return Boolean(v && v.playingNow && v.playingNow());
      } catch {
        return false;
      }
    };
    if (!playing()) return;
    job.note = "Tự tạm dừng khi bạn đang xem video";
    job.speed = 0;
    this._emit(true);
    while (playing()) {
      await this._checkpoint(job);
      await new Promise((resolve) => setTimeout(resolve, this.o.playingPollMs || 2000));
    }
    job.note = "";
    job.ctl.samples = [];
    this._emit(true);
  }

  async _runCheck(job) {
    const vault = this._vault();
    vault.requireKey();
    this._stage(job, "prepare");
    job.stages = ["prepare", "check", "finalize"];
    const entries = vault.isVaultSet ? vault.entries : [{ id: vault.id, dir: vault.dir, vault, primary: true }];
    const letterOf = (e) => (vault.letterOf ? vault.letterOf(e.id) : "") || String(path.parse(path.resolve(e.dir)).root).slice(0, 2).toUpperCase();
    const locks = vault.lockReport ? await vault.lockReport().catch(() => []) : [];
    const drives = [];
    const work = [];
    for (const e of entries) {
      const d = { id: e.id, letter: letterOf(e), primary: Boolean(e.primary), count: 0, bytes: 0, ms: 0, good: 0, partial: [], missing: [], orphans: { count: 0, bytes: 0, names: [] }, lock: null, skipped: !e.vault };
      // Kho trên iCloud (GĐ2): videos only on the cloud are not read back (each would come down whole); their file
      // has to be there with the size of an encrypted copy of the video, nothing more is checked.
      if (e.cloud) d.cloud = { provider: e.cloud.provider, count: 0, bytes: 0, sizeOff: [] };
      drives.push(d);
      if (!e.vault) continue;
      const cloudVideos = e.cloud && vault.cloudVideos ? await vault.cloudVideos(e, { fresh: true }).catch(() => null) : null;
      const lock = locks.find((l) => l.id === e.id);
      if (lock) d.lock = { sameAsIds: lock.sameAs, sameAs: lock.sameAs.map((id) => letterOf(entries.find((x) => x.id === id) || { id, dir: "" })), local: lock.local };
      let dirs = [];
      try {
        dirs = (await fsp.readdir(e.vault.itemsDir(), { withFileTypes: true })).filter((x) => x.isDirectory() && store.ITEM_ID_RE.test(x.name)).map((x) => x.name);
      } catch {}
      for (const id of dirs) {
        const itemDir = path.join(e.vault.itemsDir(), id);
        if (fs.existsSync(path.join(itemDir, MOVED_MARK))) continue; // the old copy of a move, going away
        let meta = null;
        try {
          meta = await e.vault.readMeta(id);
        } catch (error) {
          if (error.code === "locked") throw error;
        }
        if (!meta) {
          d.orphans.count += 1;
          d.orphans.bytes += await dirSize(itemDir);
          d.orphans.names.push(id);
          continue;
        }
        d.count += 1;
        d.bytes += meta.size || 0;
        const file = path.join(itemDir, meta.video || "");
        const info = { id, title: String(meta.title || ""), group: String(meta.group || ""), duration: meta.duration || 0, size: meta.size || 0 };
        if (!meta.video || !fs.existsSync(file)) {
          d.missing.push(info);
          continue;
        }
        if (d.cloud) {
          const cv = cloudVideos ? cloudVideos.get(id) : null;
          // Unknown state: counts as only on the cloud (never read by surprise).
          if (!cv || cv.cloudOnly) {
            d.cloud.count += 1;
            d.cloud.bytes += meta.size || 0;
            if (cv && meta.encrypted && cv.size !== vc.encryptedSize(meta.size || 0)) d.cloud.sizeOff.push(info);
            continue;
          }
        }
        work.push({ d, e, meta, file, info });
      }
    }
    job.count = work.length;
    job.doneCount = 0;
    job.bytesTotal = work.reduce((sum, w) => sum + (w.meta.size || 0), 0);
    this._stage(job, "check");
    for (const w of work) {
      await this._checkpoint(job);
      await this._waitWhilePlaying(job);
      job.currentName = w.info.title;
      const started = Date.now();
      const r = await this._checkOne(job, w.e.vault, w.meta, w.file);
      w.d.ms += Date.now() - started;
      if (r.ok) w.d.good += 1;
      else w.d.partial.push({ ...w.info, ranges: r.ranges, whole: r.whole, hashOnly: r.hashOnly });
      job.doneCount += 1;
    }
    this._stage(job, "finalize");
    const problems = drives.reduce((n, d) => n + d.partial.length + d.missing.length + (d.orphans.count ? 1 : 0) + (d.cloud ? d.cloud.sizeOff.length : 0), 0);
    // cloud: the videos left on the cloud (size checked only), shown apart from the ones read back.
    const cloud = drives.reduce((c, d) => (d.cloud ? { count: c.count + d.cloud.count, bytes: c.bytes + d.cloud.bytes } : c), { count: 0, bytes: 0 });
    job.result = { at: job.startedAt, finishedAt: this.o.now(), drives, total: work.length + drives.reduce((n, d) => n + d.missing.length, 0), good: drives.reduce((n, d) => n + d.good, 0), problems, cloud };
    if (this.o.onCheckDone) await Promise.resolve(this.o.onCheckDone(job)).catch(() => {});
  }

  /**
   * The original (checked with the fingerprint kept when it came in) replaces the video of an item whose file is
   * damaged or gone; title, folder, subtitles, watched and resume stay. A video kept as it was must match its
   * sha256 again; one that was re-encoded (HEVC / AV1) is kept as the original from now on (Giữ nguyên).
   */
  async _runRepair(job) {
    const vault = this._vault();
    if (vault.hasLock) vault.requireKey();
    this._stage(job, "prepare");
    const meta = await vault.readMeta(job.itemId).catch(() => null);
    if (!meta) throw vaultError("not-found", "Video này không còn trong Kho.");
    const file = job.options.file;
    let st;
    try {
      st = await fsp.stat(file);
    } catch {
      throw vaultError("source-missing", "Không tìm thấy file đã chọn (đã bị xoá hoặc đổi tên?).");
    }
    if (!st.isFile()) throw vaultError("source-missing", "Đây không phải là file video.");
    if (vault.contains(file)) throw vaultError("inside-vault", "File này nằm trong thư mục Kho.");
    const same = !(meta.media && meta.media.fragmented) && st.size === meta.size;
    const notOriginal = () => vaultError("not-original", "File này không phải bản gốc của video (không khớp mã kiểm tra lúc chuyển vào).");
    if (meta.quick ? (await quickFingerprint(file, st.size)) !== meta.quick : !same) throw notOriginal();
    const dir = vault.itemDir(meta.id);
    const ext = (path.extname(file) || ".mp4").toLowerCase();
    const finalName = meta.encrypted ? meta.video || "video.vsv" : same ? meta.video : `${store.safeFileStem(meta.title)}${ext}`;
    job.stages = ["prepare", meta.encrypted ? "encrypt" : "copy", "verify", "finalize"];
    job.size = st.size;
    job.bytesTotal = st.size * 2;
    job.bytesDone = 0;
    await this._checkSpace(dir, this.o.reserveBytes + st.size);
    const tmp = path.join(dir, `.repair-${vc.randomId().slice(0, 8)}`);
    try {
      this._stage(job, meta.encrypted ? "encrypt" : "copy");
      const writer = meta.encrypted ? await vc.EncryptedFileWriter.create(tmp, vault.fileKeyOf(meta)) : await vc.PlainFileWriter.create(tmp);
      const done = await this._pipe(job, fs.createReadStream(file, { highWaterMark: MiB }), writer, dir);
      if (done.plainSize !== st.size) throw vaultError("source-changed", SOURCE_CHANGED);
      if (same && meta.sha256 && done.sha256 !== meta.sha256) throw notOriginal();
      this._stage(job, "verify");
      const reader = meta.encrypted ? await vc.EncryptedFileReader.open(tmp, vault.fileKeyOf(meta)) : await vc.PlainFileReader.open(tmp);
      if ((await this._hashReader(job, reader, done.plainSize)) !== done.sha256) throw vaultError("verify-failed", "Bản mới trong Kho không đọc lại được đúng nên đã bị huỷ. Video cũ vẫn như trước.");
      this._stage(job, "finalize");
      // the player lets the old file go first
      while (vault.inUse && vault.inUse(meta.id)) {
        job.note = "Chờ bạn tắt video này";
        this._emit(false);
        await this._checkpoint(job);
        await new Promise((resolve) => setTimeout(resolve, this.o.playingPollMs || 1000));
      }
      job.note = "";
      await store.renameRetry(tmp, path.join(dir, finalName));
      if (!same) {
        const probe = await Promise.resolve(this.o.probe(path.join(dir, finalName))).catch(() => null);
        const audio = probe && Array.isArray(probe.audio) ? probe.audio : [];
        const next = {
          ...meta,
          size: done.plainSize,
          sha256: done.sha256,
          ext,
          video: finalName,
          duration: (probe && probe.duration) || meta.duration || 0,
          width: (probe && probe.width) || meta.width || 0,
          height: (probe && probe.height) || meta.height || 0,
          videoCodec: (probe && probe.videoCodec) || "",
          tenBit: /10|12/.test(String((probe && probe.pixFmt) || "")),
          media: { container: (probe && probe.container) || "", fragmented: false, videoTag: (probe && probe.videoTag) || "", audio: audio.map((a) => a.codec) }
        };
        await vault.writeMeta(next);
        if (meta.video && meta.video !== finalName) await fsp.rm(path.join(dir, meta.video), { force: true }).catch(() => {});
      }
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
    job.result = { id: meta.id, kept: same };
    if (this.o.onRepairDone) await Promise.resolve(this.o.onRepairDone(job)).catch(() => {});
  }

  /** One video: { ok } or { ok: false, ranges: [{ from, to }] (seconds), whole, hashOnly }. */
  async _checkOne(job, vault, meta, file) {
    const toSec = (bytes) => (meta.size && meta.duration ? (bytes / meta.size) * meta.duration : 0);
    if (!meta.encrypted) {
      let hash = null;
      try {
        hash = await this._hashReader(job, await vc.PlainFileReader.open(file), meta.size);
      } catch (error) {
        if (job.ctl.cancelled || job.ctl.preempted || job.ctl.lockedAbort) throw error;
        return { ok: false, ranges: [], whole: true, hashOnly: false };
      }
      return !meta.sha256 || hash === meta.sha256 ? { ok: true } : { ok: false, ranges: [], whole: false, hashOnly: true };
    }
    let reader;
    try {
      reader = await vc.EncryptedFileReader.open(file, vault.fileKeyOf(meta));
    } catch {
      return { ok: false, ranges: [{ from: 0, to: meta.duration || 0 }], whole: true, hashOnly: false };
    }
    const hash = crypto.createHash("sha256");
    const bad = [];
    try {
      let n = 0;
      for await (const c of reader.scan()) {
        if ((n += 1) % 16 === 0) {
          await this._checkpoint(job);
          await this._waitWhilePlaying(job);
        }
        if (c.plain) hash.update(c.plain);
        else bad.push(c);
        this._advance(job, c.length);
      }
    } finally {
      await reader.close();
    }
    if (!bad.length) return !meta.sha256 || hash.digest("hex") === meta.sha256 ? { ok: true } : { ok: false, ranges: [], whole: false, hashOnly: true };
    const ranges = [];
    for (const c of bad) {
      const last = ranges[ranges.length - 1];
      if (last && last.endByte === c.start) last.endByte = c.start + c.length;
      else ranges.push({ startByte: c.start, endByte: c.start + c.length });
    }
    return { ok: false, ranges: ranges.map((r) => ({ from: Math.floor(toSec(r.startByte)), to: Math.ceil(toSec(r.endByte)), chunks: Math.round((r.endByte - r.startByte) / Math.max(1, reader.chunkSize)) })), whole: false, hashOnly: false };
  }

  // ---- encrypt / decrypt everything -------------------------------------------------------------------

  async _runConvertAll(job, toEncrypted) {
    const vault = this._vault();
    if (toEncrypted && !vault.hasLock) throw vaultError("no-lock", "Kho chưa có khoá.");
    // Kho trên iCloud: never a video in the clear on the cloud (vault:disableLock refuses first; this is the backstop).
    const cloud = !toEncrypted && vault.cloudEntry ? vault.cloudEntry() : null;
    if (cloud) throw vaultError("cloud", `Kho có ổ trên ${cloud.cloud.provider}: không giải mã video.`);
    vault.requireKey(); // a screens-only lock keeps the keys for jobs that were already here
    this._stage(job, "prepare");
    const items = (await vault.listItems({ forJobs: true })).filter((item) => !item.broken && item.encrypted !== toEncrypted && !(item.cloud && item.cloud.only !== false));
    job.stages = ["prepare", "convert", "finalize"];
    job.count = items.length;
    job.doneCount = 0;
    job.bytesTotal = items.reduce((sum, item) => sum + item.size * 2, 0);
    this._stage(job, "convert");
    for (const item of items) {
      await this._checkpoint(job);
      job.currentName = item.title;
      await this._convertItem(job, vault, item.id, toEncrypted);
      job.doneCount += 1;
    }
    this._stage(job, "finalize");
    job.result = { converted: items.length };
    if (!toEncrypted && job.options.removeLockOnDone) {
      await vault.removeLock();
      job.result.lockRemoved = true;
      this.emit("lock-removed");
    }
  }

  async _convertItem(job, vault, id, toEncrypted) {
    const meta = await vault.readMeta(id);
    const stage = await vault.stageDir(`${id}.new`);
    const fileKey = toEncrypted ? vc.randomKey() : null;
    try {
      const stem = store.safeFileStem(meta.title);
      const videoName = toEncrypted ? "video.vsv" : `${stem}${meta.ext}`;
      const videoPath = path.join(stage, videoName);
      const { reader } = await vault.openVideo(id);
      let done;
      try {
        const writer = toEncrypted ? await vc.EncryptedFileWriter.create(videoPath, fileKey) : await vc.PlainFileWriter.create(videoPath);
        done = await this._pipe(job, reader.chunks(0, meta.size - 1), writer, vault.dirOf(id));
      } finally {
        await reader.close();
      }
      if (done.plainSize !== meta.size || (meta.sha256 && done.sha256 !== meta.sha256)) throw vaultError("verify-failed", `Video "${meta.title}" trong Kho bị hỏng.`);
      const check = toEncrypted ? await vc.EncryptedFileReader.open(videoPath, fileKey) : await vc.PlainFileReader.open(videoPath);
      if ((await this._hashReader(job, check, meta.size)) !== done.sha256) throw vaultError("verify-failed", "Kiểm tra sau khi chuyển đổi không khớp.");
      let thumb = null;
      if (meta.thumb) {
        try {
          const jpg = await vault.readItemBlob(meta, meta.thumb, `thumb:${id}`);
          thumb = toEncrypted ? "thumb.vsb" : "thumb.jpg";
          await vault.writeItemBlob(stage, thumb, jpg, { fileKey, aad: `thumb:${id}` });
        } catch {
          thumb = null;
        }
      }
      let preview = null;
      if (meta.preview && meta.preview.file) {
        try {
          const clip = await vault.readItemBlob(meta, meta.preview.file, `preview:${id}`);
          preview = { ...meta.preview, file: toEncrypted ? "preview.vsb" : "preview.mp4" };
          await vault.writeItemBlob(stage, preview.file, clip, { fileKey, aad: `preview:${id}` });
        } catch {
          preview = null;
        }
      }
      const subtitles = [];
      for (const [index, sub] of (meta.subtitles || []).entries()) {
        const buffer = await vault.readItemBlob(meta, sub.file, `sub:${id}:${index}`);
        const file = toEncrypted ? `sub-${index}.vsb` : index === 0 ? `${stem}${sub.ext}` : `${stem}.${index + 1}${sub.ext}`;
        await vault.writeItemBlob(stage, file, buffer, { fileKey, aad: `sub:${id}:${index}` });
        subtitles.push({ file, name: sub.name, ext: sub.ext });
      }
      const next = { ...meta, encrypted: toEncrypted, video: videoName, thumb, subtitles, sha256: meta.sha256 || done.sha256 };
      if (preview) next.preview = preview;
      else delete next.preview;
      if (toEncrypted) next.fileKey = fileKey.toString("base64");
      else delete next.fileKey;
      await this._checkpoint(job);
      await vault.writeMeta(next, stage);
      await vault.swapItem(id, stage);
    } catch (error) {
      await store.rmRetry(stage).catch(() => {});
      throw error;
    } finally {
      vc.wipe(fileKey);
    }
  }

  // ---- move the vault ---------------------------------------------------------------------------------

  async _copyFileVerified(job, from, to, spaceDir) {
    const reader = await vc.PlainFileReader.open(from);
    let done;
    try {
      done = await this._pipe(job, reader.chunks(0, reader.size - 1), await vc.PlainFileWriter.create(to), spaceDir);
    } finally {
      await reader.close();
    }
    const check = await vc.PlainFileReader.open(to);
    if ((await this._hashReader(job, check, done.plainSize)) !== done.sha256) throw vaultError("verify-failed", "Bản chép sang thư mục mới không khớp.");
  }

  async _copyDirVerified(job, fromDir, toDir, spaceDir) {
    await fsp.mkdir(toDir, { recursive: true });
    for (const entry of await fsp.readdir(fromDir, { withFileTypes: true })) {
      const from = path.join(fromDir, entry.name);
      const to = path.join(toDir, entry.name);
      if (entry.isDirectory()) await this._copyDirVerified(job, from, to, spaceDir);
      else if (entry.isFile()) await this._copyFileVerified(job, from, to, spaceDir);
    }
  }

  // ---- videos to another drive of the Kho (bảng O) -----------------------------------------------------------

  // Kho trên iCloud GĐ3: the same job pushes videos to a cloud drive ("Đẩy lên iCloud") and brings them back ("Kéo
  // về máy"). it.how: "copy" (drive to drive), "rename" (same volume as iCloud Drive: renamed in at once, no room
  // needed), "up" (copied to the cloud drive's live folder, read back, renamed in), "down" (downloaded from iCloud,
  // then copied; the copy on the cloud goes last). A pushed video then waits for iCloud (st "upload"):
  // VaultSet.settleCloudMoves frees it on this PC and deletes its old copy once every file of it is up. While the job
  // only waits for iCloud (uploads, a download) it holds the lane "cloud" instead of its drives' copy lanes, so the
  // other jobs on those drives go on.
  async _runMoveDrive(job) {
    const vault = this._vault();
    const to = job.options.to;
    job.stages = ["prepare", "move-drive"];
    this._stage(job, "prepare");
    const target = vault.entryOf(to);
    const toCloud = Boolean(target.cloud);
    if (toCloud) job.stages.push("cloud-up");
    const waitingUp = vault.cloudPendingIds ? vault.cloudPendingIds() : new Set();
    for (const it of job.items) {
      if (it.st === "done") continue;
      it.pct = 0;
      it.err = "";
      const from = vault._find(it.id);
      if (!from) {
        it.st = "error";
        it.err = "Không thấy video trong Kho.";
        continue;
      }
      if (from === target) {
        // Already there: done, or pushed before and iCloud has not confirmed it yet (waited for once more).
        if (toCloud && waitingUp.has(it.id)) {
          it.st = "upload";
          it.how = it.how || "rename";
          it.size = it.size || (await store.dirStats(from.vault.itemDir(it.id))).bytes;
          it.upAt = it.upAt || Date.now();
        } else {
          it.st = "done";
          it.skipped = true;
        }
        continue;
      }
      it.st = "wait";
      it.from = from.id;
      it.fromLetter = vault.letterOf(from.id) || it.fromLetter || "";
      it.size = (await store.dirStats(from.vault.itemDir(it.id))).bytes;
      it.how = toCloud ? ((await vault.onSameVolume(from.vault.itemDir(it.id), target.dir)) ? "rename" : "up") : from.cloud ? "down" : "copy";
    }
    // Renamed in first: they need no room, and once up they free the room the copies need on that volume.
    const pending = job.items.filter((it) => it.st === "wait").sort((a, b) => (a.how === "rename" ? 0 : 1) - (b.how === "rename" ? 0 : 1));
    const ups = job.items.filter((it) => it.st === "upload");
    job.size = pending.reduce((a, it) => a + it.size, 0) + ups.reduce((a, it) => a + it.size, 0);
    // copy + read back for a copied video, + its upload (counted when iCloud confirms it) for a pushed one
    job.bytesTotal = Math.max(1, pending.reduce((a, it) => a + (it.how === "rename" ? 0 : it.size * 2) + (toCloud ? it.size : 0), 0) + ups.reduce((a, it) => a + it.size, 0));
    job.doneCount = job.items.filter((it) => it.st === "done").length;
    job.failedCount = job.items.filter((it) => it.st === "error").length;
    job.movedBytes = job.movedBytes || 0;
    this._stage(job, "move-drive");
    for (const it of pending) {
      await this._checkpoint(job);
      const from = vault._find(it.id);
      if (!from || from === target) {
        it.st = from ? "done" : "error";
        it.err = from ? "" : "Không thấy video trong Kho.";
        continue;
      }
      if (it.how === "rename") {
        await this._moveRenameIn(job, vault, it, to);
        continue;
      }
      // Not enough room left: stop here (moved videos stay moved, the rest stay where they are).
      if (it.how === "up") await this._roomForUp(job, target, it);
      else if (it.how === "down") await this._roomForDown(job, vault, from, target, it);
      else await this._checkSpace(target.dir, this.o.reserveBytes + it.size);
      job.current = it.id;
      let brought = false;
      let committed = false;
      let stage = "";
      try {
        if (it.how === "down") brought = await this._bringDown(job, vault, it);
        stage = await vault.moveStage(it.id, to);
        it.startBytes = job.bytesDone; // the screens: copy % = (bytesDone - startBytes) / size
        const startedAt = Date.now();
        it.st = "copy";
        this._emit(true);
        const files = await this._copyTreeTracked(job, from.vault.itemDir(it.id), stage, target.vault.tmpDir(), it);
        it.st = "verify";
        this._emit(true);
        for (const f of files) {
          if ((await this._hashReader(job, await vc.PlainFileReader.open(f.to), f.size)) !== f.sha256) throw vaultError("verify-failed", "Bản chép sang ổ mới không khớp.");
        }
        // Changed while it was copied (where the video was stopped, a new cover): those small files once more.
        await this._syncSmallChanges(from.vault.itemDir(it.id), stage, startedAt);
        it.st = toCloud ? "move" : "delete";
        this._emit(true);
        const old = await vault.commitMove(it.id, stage, to);
        committed = true;
        if (toCloud) {
          // The old copy stays until iCloud has this one (settleCloudMoves deletes it then).
          it.st = "upload";
          it.upAt = Date.now();
          it.pct = 0;
        } else {
          if (!(await vault.retireMoved(it.id, old.id))) this._retireLater(it.id, old.id);
          it.st = "done";
          it.pct = 100;
          job.doneCount += 1;
          job.movedBytes += it.size;
        }
      } catch (rawError) {
        if (!committed && stage) await store.rmRetry(stage).catch(() => {});
        // Downloaded for a move that did not happen: back to the cloud only, its room comes back.
        if (!committed && brought) await vault.freeCloudVideo(it.id).catch(() => {});
        const error = friendlyError(rawError);
        if (["cancelled", "locked", "disk-full"].includes(error.code) || job.ctl.cancelled) {
          it.st = "wait";
          it.pct = 0;
          throw error;
        }
        // A read error on the old drive: this video stays there, the others go on (bảng M, O2).
        it.st = "error";
        it.err = error.code === "verify-failed" || error.code === "download-failed" ? error.message : `Đọc lỗi: ${error.message}`;
        job.failedCount += 1;
        this._log("warn", `move to another drive failed for ${it.id}: ${error.message}`);
      } finally {
        job.current = "";
        this._emit(true);
      }
    }
    if (toCloud && job.items.some((it) => it.st === "upload")) {
      this._stage(job, "cloud-up");
      await this._waitCloud(job);
    }
    if (job.failedCount) job.warning = { code: "some-failed", message: `${job.failedCount} video ${job.options.cloud ? "không chuyển được" : "đọc lỗi"} nên vẫn ở ổ cũ.` };
    job.result = { moved: job.doneCount, failed: job.failedCount, freedBytes: job.movedBytes, to, toLetter: job.options.toLetter, cloud: toCloud ? "up" : job.items.some((it) => it.how === "down") ? "down" : "" };
    try {
      this.o.onMoveDriveDone(job);
    } catch {}
  }

  /** Up by rename (same volume as iCloud Drive): instant; then it waits for iCloud like a copied one. */
  async _moveRenameIn(job, vault, it, to) {
    job.current = it.id;
    it.st = "move";
    this._emit(true);
    try {
      await vault.moveIntoCloud(it.id, to);
      it.st = "upload";
      it.upAt = Date.now();
      it.pct = 0;
    } catch (rawError) {
      const error = friendlyError(rawError);
      if (["cancelled", "locked"].includes(error.code) || job.ctl.cancelled) {
        it.st = "wait";
        throw error;
      }
      it.st = "error";
      it.err = error.message;
      job.failedCount += 1;
      this._log("warn", `move into the cloud drive failed for ${it.id}: ${error.code || ""} ${error.message}`);
    } finally {
      job.current = "";
      this._emit(true);
    }
  }

  /** The volume of iCloud Drive needs room for one more copy: this job's pushed videos going up make it. */
  async _roomForUp(job, target, it) {
    const dir = target.vault.liveDir;
    const reserve = this._cloudReserve(dir);
    const need = reserve + it.size;
    const enough = async () => (await this.o.freeSpace(dir)).free >= need;
    if (await enough()) return;
    if (job.items.some((x) => x.st === "upload")) await this._waitCloud(job, { until: enough });
    if (await enough()) return;
    const { free } = await this.o.freeSpace(dir);
    const drive = path.parse(path.resolve(dir)).root.replace(/\\$/, "");
    throw vaultError("disk-full", `Ổ ${drive} (nơi có ${target.cloud.provider}) còn ${formatBytes(free)}, cần ${formatBytes(need)} (gồm ${formatBytes(reserve)} dự phòng) để chép video kế tiếp lên. Video đã đẩy lên vẫn được tải lên tiếp.`);
  }

  /** Kéo về: room for the download on the iCloud Drive's volume (~1.7x the video) and for the copy on the new drive. */
  async _roomForDown(job, vault, from, target, it) {
    const here = (await vault.videoHere(it.id)) === true;
    const down = here ? 0 : downloadNeeds(it.size).bytes;
    const reserve = this.o.reserveBytes;
    const check = async (dir, need, what) => {
      const { free } = await this.o.freeSpace(dir);
      if (free >= need) return;
      const drive = path.parse(path.resolve(dir)).root.replace(/\\$/, "");
      throw vaultError("disk-full", `Ổ ${drive} còn ${formatBytes(free)}, cần ${formatBytes(need)} (có tính phần dự phòng) ${what}.`);
    };
    if (await vault.onSameVolume(from.dir, target.dir)) return check(target.dir, reserve + down + it.size, down ? "để tải video về từ iCloud rồi chép vào Kho" : "để chép video vào Kho");
    if (down) await check(from.dir, this._cloudReserve(from.dir) + down, "để tải video về từ iCloud");
    return check(target.dir, reserve + it.size, "để chép video vào Kho");
  }

  /** Kéo về: the video comes down from iCloud first (the whole file, no %). Resolves true when it was downloaded now. */
  async _bringDown(job, vault, it) {
    if ((await vault.videoHere(it.id)) === true) return false;
    it.st = "download";
    it.downAt = Date.now();
    this._releaseLanes(job);
    const ctl = job.ctl;
    const watch = setInterval(() => {
      if (ctl.cancelled || ctl.lockedAbort || ctl.preempted) vault.cancelBringVideo(it.id).catch(() => {});
    }, 500); // kept ref'd: a cancel must still reach a download that holds nothing else open
    // How far it got (GĐ4): iCloud's staging copy; it.downPct stays null when iCloud does not let that be read.
    it.downPct = null;
    const gauge = vault.cloudVideoProgress ? setInterval(() => {
      vault.cloudVideoProgress(it.id).then((p) => {
        if (it.st !== "download" || !p || p.bytes == null || !p.total) return;
        it.downPct = Math.min(99, Math.floor((p.bytes / p.total) * 100));
        this._emit(false);
      }).catch(() => {});
    }, 1000) : null;
    try {
      const r = await vault.bringVideoHere(it.id);
      if (!r.ok) {
        if (r.cancelled || ctl.cancelled) throw vaultError("cancelled", "Đã huỷ.");
        throw vaultError("download-failed", `iCloud không tải video về được${r.error ? ` (${String(r.error).slice(0, 120)})` : ""}.`);
      }
      return !r.here;
    } finally {
      clearInterval(watch);
      if (gauge) clearInterval(gauge);
      it.downPct = null;
      await this._regainLanes(job);
    }
  }

  /**
   * Waits for this job's pushed videos until iCloud has them (each becomes "done" then), or until until() says
   * yes. The job holds the lane "cloud" meanwhile. Resolves true when until() said yes.
   */
  async _waitCloud(job, { until = null } = {}) {
    const vault = this._vault();
    this._releaseLanes(job);
    try {
      for (;;) {
        await vault.settleCloudMoves().catch((error) => this._log("warn", `cloud settle: ${error.message}`));
        const still = vault.cloudPendingIds();
        for (const it of job.items) {
          if (it.st !== "upload" || still.has(it.id)) continue;
          it.st = "done";
          it.pct = 100;
          job.doneCount += 1;
          job.movedBytes += it.size;
          this._advance(job, it.size);
        }
        this._emit(true);
        if (until && (await until())) return true;
        if (!job.items.some((it) => it.st === "upload")) return false;
        await this._nap(job, this.o.cloudPollMs || 10000);
      }
    } finally {
      await this._regainLanes(job);
    }
  }

  /** While the job only waits for iCloud: lane "cloud" instead of its drives' copy lanes (others may start). */
  _releaseLanes(job) {
    job.cloudWait = true;
    this._emit(true);
    this._pump();
  }

  /** Back to its drives' copy lanes: waits until the jobs that started meanwhile on them are done. */
  async _regainLanes(job) {
    job.cloudWait = false;
    const mine = this._lanesOf(job);
    for (;;) {
      const others = this.runningList.map((r) => r.job).filter((j) => j !== job);
      if (!others.some((j) => this._lanesOf(j).some((lane) => mine.includes(lane)))) break;
      // Holding its lanes again (nothing new starts on them), it waits for the ones that started meanwhile.
      await this._nap(job, 1000);
    }
    this._emit(true);
  }

  /** Sleeps ms in short steps; pause / cancel / lock are seen at once. */
  async _nap(job, ms) {
    const end = Date.now() + ms;
    for (;;) {
      await this._checkpoint(job);
      const left = end - Date.now();
      if (left <= 0) return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, left)));
    }
  }

  /** Copies a folder with progress (job and it.pct); returns [{ to, size, sha256 }] to read back. */
  async _copyTreeTracked(job, fromDir, toDir, spaceDir, it, out = []) {
    await fsp.mkdir(toDir, { recursive: true });
    for (const entry of await fsp.readdir(fromDir, { withFileTypes: true })) {
      if (entry.name === MOVED_MARK) continue;
      const from = path.join(fromDir, entry.name);
      const to = path.join(toDir, entry.name);
      if (entry.isDirectory()) {
        await this._copyTreeTracked(job, from, to, spaceDir, it, out);
        continue;
      }
      if (!entry.isFile()) continue;
      const reader = await vc.PlainFileReader.open(from);
      let done;
      const before = job.bytesDone;
      try {
        const total = Math.max(1, it.size);
        const base = it.copied || 0;
        done = await this._pipe(job, reader.chunks(0, reader.size - 1), await vc.PlainFileWriter.create(to), spaceDir);
        it.copied = base + done.plainSize;
        it.pct = Math.min(100, Math.round((it.copied / total) * 100));
      } finally {
        await reader.close();
      }
      if (job.bytesDone === before) this._advance(job, 0);
      out.push({ to, size: done.plainSize, sha256: done.sha256 });
    }
    return out;
  }

  /** Small files of fromDir changed (or added) since startedAt: copied over again (meta, cover, subtitles). */
  async _syncSmallChanges(fromDir, toDir, startedAt) {
    for (const entry of await fsp.readdir(fromDir, { withFileTypes: true })) {
      if (entry.name === MOVED_MARK) continue;
      const from = path.join(fromDir, entry.name);
      const to = path.join(toDir, entry.name);
      if (entry.isDirectory()) {
        await fsp.mkdir(to, { recursive: true });
        await this._syncSmallChanges(from, to, startedAt);
        continue;
      }
      const st = await fsp.stat(from);
      if (st.size > 64 * 1024 * 1024) continue;
      if (st.mtimeMs >= startedAt - 2000 || !(await store.exists(to))) await fsp.copyFile(from, to);
    }
  }

  /** Old copies still being played: deleted once nothing reads them (and at the next open otherwise). */
  _retireLater(id, fromId) {
    this._log("info", `move: old copy of ${id} deleted later (played a moment ago, or busy)`);
    this.retired = (this.retired || []).filter((r) => r.id !== id);
    this.retired.push({ id, fromId });
    if (this.retireTimer) return;
    this.retireTimer = setInterval(async () => {
      const vault = this.o.getVault();
      if (!vault || !vault.retireMoved) return;
      const left = [];
      for (const r of this.retired) if (!(await vault.retireMoved(r.id, r.fromId).catch(() => false))) left.push(r);
      this.retired = left;
      if (!left.length) {
        clearInterval(this.retireTimer);
        this.retireTimer = null;
      }
    }, this.o.retireEveryMs || 5000);
    if (this.retireTimer.unref) this.retireTimer.unref();
  }

  _log(level, message) {
    if (this.o.log) this.o.log(level, message);
  }

  /**
   * main.log line for a failed job: type, id, stage, error codes and the end of FFmpeg's output (detail). The card
   * only shows a friendly sentence, so this is the only trace of why it failed. Video names and paths are cut out.
   */
  _logFailure(job, raw, error) {
    const src = job.source && typeof job.source.path === "string" ? job.source.path : "";
    const names = [src, src && path.basename(src), src && path.basename(src, path.extname(src)), job.name, job.detail]
      .filter((x) => typeof x === "string" && x.length >= 3)
      .sort((a, b) => b.length - a.length);
    const scrub = (text) => {
      let t = String(text || "");
      for (const n of names) t = t.split(n).join("<video>");
      return t.replace(/\s+/g, " ").trim();
    };
    const parts = [`${job.type} ${job.id} failed at ${job.stage || "start"}: ${error.code || "failed"}`];
    if (raw && raw.code && raw.code !== error.code) parts.push(`(${raw.code})`);
    const detail = (error && error.detail) || (raw && raw.detail);
    if (detail) parts.push(`· ${scrub(detail).slice(-600)}`);
    else if (raw && raw.message && (error.code === "failed" || raw.code !== error.code)) parts.push(`· ${scrub(raw.message).slice(0, 300)}`);
    this._log("error", parts.join(" "));
  }

  async _runMove(job) {
    const vault = this._vault();
    // Kho trên nhiều ổ: the whole Kho never moves at once (videos move drive to drive instead).
    if (vault.entries && vault.entries.length > 1) throw vaultError("multi-drive", "Kho đang nằm trên nhiều ổ: hãy chuyển từng video, thư mục sang ổ khác.");
    const source = vault.dir;
    const target = path.resolve(job.targetDir);
    if (store.samePath(source, target) || store.isInside(target, source)) throw vaultError("bad-target", "Thư mục mới không được nằm trong Kho hiện tại.");
    this._stage(job, "prepare");
    const same = !this.o.forceCopy && (await store.sameVolume(source, target));
    const ids = (await fsp.readdir(vault.itemsDir()).catch(() => [])).filter((name) => store.ITEM_ID_RE.test(name));
    const stats = await vault.stats();
    job.stages = ["prepare", same ? "move" : "copy", "commit", "cleanup"];
    job.count = ids.length;
    job.doneCount = 0;
    job.size = stats.bytes;
    job.bytesTotal = same ? Math.max(1, ids.length) : stats.bytes * 2;
    if (!same) await this._checkSpace(target, this.o.reserveBytes + stats.bytes);

    await fsp.mkdir(target, { recursive: true });
    const movingRoot = path.join(target, store.MOVING_DIR);
    const movingItems = path.join(movingRoot, store.ITEMS_DIR);
    const targetItems = path.join(target, store.ITEMS_DIR);
    const journal = path.join(source, store.MOVE_JOURNAL);
    await store.rmRetry(movingRoot);
    await fsp.mkdir(movingItems, { recursive: true });
    await store.writeFileAtomic(journal, JSON.stringify({ target, vaultId: vault.id, startedAt: new Date(this.o.now()).toISOString() }));
    try {
      this._stage(job, same ? "move" : "copy");
      for (const id of ids) {
        await this._checkpoint(job);
        if (same) {
          await store.renameRetry(vault.itemDir(id), path.join(movingItems, id));
          this._advance(job, 1);
        } else {
          await this._copyDirVerified(job, vault.itemDir(id), path.join(movingItems, id), target);
        }
        job.doneCount += 1;
      }
      if (this.o.hooks.beforeMoveCommit) await this.o.hooks.beforeMoveCommit(job);
      await this._checkpoint(job);
      this._stage(job, "commit");
      if (await store.exists(targetItems)) await fsp.rmdir(targetItems); // empty folder only; anything else is an error
      await store.renameRetry(movingItems, targetItems);
      await store.rmRetry(movingRoot);
      for (const name of [store.FOLDERS_SEALED, store.FOLDERS_PLAIN]) {
        if (await store.exists(path.join(source, name))) await fsp.copyFile(path.join(source, name), path.join(target, name));
      }
      // Commit point: from here on the target is the vault.
      await store.writeHeader(target, { ...vault.header, movedFrom: { dir: source, at: new Date(this.o.now()).toISOString() } });
    } catch (error) {
      for (const dir of [movingItems, targetItems]) {
        let entries = [];
        try {
          entries = (await fsp.readdir(dir)).filter((name) => store.ITEM_ID_RE.test(name));
        } catch {}
        for (const id of entries) {
          const back = vault.itemDir(id);
          if (await store.exists(back)) await store.rmRetry(path.join(dir, id)).catch(() => {});
          else await store.renameRetry(path.join(dir, id), back).catch(() => {});
        }
      }
      await store.rmRetry(movingRoot).catch(() => {});
      await fsp.rmdir(targetItems).catch(() => {});
      for (const name of [store.FOLDERS_SEALED, store.FOLDERS_PLAIN]) await fsp.unlink(path.join(target, name)).catch(() => {});
      await fsp.unlink(journal).catch(() => {});
      throw error;
    }

    this._stage(job, "cleanup");
    await this.o.onMoveCommitted(target, vault);
    await store.removeVaultData(source);
    const current = this.o.getVault();
    if (current && store.samePath(current.dir, target)) {
      await current._saveHeader({ ...current.header, movedFrom: null }).catch(() => {});
    } else {
      const header = await store.readHeader(target);
      await store.writeHeader(target, { ...header, movedFrom: null }).catch(() => {});
    }
    if (!same) this._advance(job, 0);
    job.result = { dir: target, count: ids.length };
  }
}

module.exports = { VaultJobs, quickFingerprint, formatBytes, STAGE_LABELS, DEFAULT_RESERVE, FORMATS, QUALITIES, PREEMPTABLE, MAX_ENCODES, expectedEnd, gapWarning };
