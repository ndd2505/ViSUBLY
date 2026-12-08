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

const { vaultError } = vc;
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const DEFAULT_RESERVE = 5 * GiB;
const EXPORT_RESERVE = 100 * MiB;
const EMIT_INTERVAL_MS = 200;
const SPACE_CHECK_BYTES = 256 * MiB;
const MAX_SUBTITLE_BYTES = 20 * MiB;
const MAX_FINISHED = 200;
const SUBTITLE_EXTS = new Set([".srt", ".vtt"]);
const ACTIVE = new Set(["queued", "running", "paused", "waiting-unlock"]);
const FINISHED = new Set(["done", "error", "cancelled"]);
const KEY_TYPES = new Set(["import", "export", "encrypt-all", "decrypt-all"]);
// "Chạy ngay" may stop these and run them again later: an import commits in one rename at the very end, encrypt /
// decrypt-all skip items already converted. Exports (partly moved out) and moves are never interrupted.
const PREEMPTABLE = new Set(["import", "encrypt-all", "decrypt-all", "previews"]);
// Two "Chuyển vào Kho" jobs may run side by side when the machine gains from it (hardware encoder or a plain copy,
// options.parallelOk): measured on an RTX 3060, two NVENC encodes give ~1.9× the total throughput of one.
const MAX_PARALLEL = 2;
const FORMATS = new Set(["keep", "av1", "hevc"]);
const QUALITIES = new Set(["visual", "compact"]);
// Progress weights of a re-encode: quality analysis, encode (+ encrypt), read-back check.
const ANALYZE_WEIGHT = 10;
const ENCODE_WEIGHT = 82;
const VERIFY_WEIGHT = 8;
const SOURCE_CHANGED = "File gốc đã thay đổi trong lúc chép (có thể đang tải dở). Hãy thử lại khi file đã xong.";

const COVER_EXTS = new Set([".mp4", ".m4v", ".mov"]);

const STAGE_LABELS = {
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
  preview: "Tạo video xem trước"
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
   * @param {(dir: string) => Promise<{free:number,total:number}>} [o.freeSpace]
   * @param {(target: string, oldVault: object) => Promise<void>} [o.onMoveCommitted]
   * @param {number} [o.reserveBytes]
   * @param {boolean} [o.forceCopy]   tests: behave as if every path were on another drive
   * @param {object} [o.hooks]        tests: afterCopy, beforeMoveCommit
   * @param {object} [o.encoder]      phase 2 adapter: pick(format), fallback(name), analyze(opts), encode(opts), extractSubtitles(opts)
   * @param {(key: {encoder,profile,height,quality}) => {q:number,step:number}|null} [o.qualityHint]  where to start the q search
   * @param {(result: object) => void} [o.onAnalyzed]  after each analysis: { encoder, profile, height, quality, q, keptOriginal, reachedTarget }
   */
  constructor(o) {
    super();
    this.o = {
      probe: async () => null,
      makeThumb: async () => null,
      trash: async (file) => fsp.unlink(file),
      freeSpace: store.freeSpace,
      onMoveCommitted: async () => {},
      reserveBytes: DEFAULT_RESERVE,
      forceCopy: false,
      hooks: {},
      encoder: null,
      now: Date.now,
      ...o
    };
    this.jobs = [];
    this.runningList = []; // [{ job, promise }], at most MAX_PARALLEL
    this.order = 0; // queue position: lower runs first ("Đưa lên đầu" gives a job the lowest one)
    this.paused = false;
    this.lastEmit = 0;
    this.emitTimer = null;
    this.finishedSinceIdle = { done: 0, failed: 0 };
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
      const { ctl, ...rest } = job;
      // pauseWanted: "Tạm dừng" was pressed (this card or "tất cả") and the job stops at its next step.
      const pauseWanted = (job.status === "running" || job.status === "paused") && Boolean(ctl && ctl.paused);
      return { ...rest, pauseWanted, stages: job.stages.map((key) => ({ key, label: STAGE_LABELS[key] || key })) };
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
   * where a readable copy would stay behind.
   */
  enqueueImport(files, { deleteOriginal = false, discardSource = false, format = "keep", quality = "visual" } = {}) {
    if (!FORMATS.has(format)) throw vaultError("bad-format", "Định dạng không hợp lệ.");
    if (format !== "keep" && !this.o.encoder) throw vaultError("format-soon", "Định dạng này chưa dùng được.");
    if (!QUALITIES.has(quality)) quality = "visual";
    if (this.hasMove()) throw vaultError("busy", "Kho đang được chuyển sang thư mục khác.");
    const queuedPaths = new Set(this.jobs.filter((j) => j.type === "import" && ACTIVE.has(j.status)).map((j) => path.resolve(j.source.path).toLowerCase()));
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
        options: { deleteOriginal: Boolean(deleteOriginal || discardSource), discardSource: Boolean(discardSource), format, quality },
        source: {
          path: file.path, subtitles: (file.subtitles || []).filter(Boolean), group: file.group || "", title: file.title || "",
          ...(file.srcKeys && typeof file.srcKeys === "object" ? { srcKeys: { page: String(file.srcKeys.page || ""), media: String(file.srcKeys.media || "") } } : {})
        },
        ...(file.origin ? { origin: String(file.origin) } : {})
      }));
    }
    return this._add(jobs);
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

  /** Hover previews for ids (made again when their length differs from sec). One batch job at a time. */
  enqueuePreviews(ids, { sec = 15 } = {}) {
    if (!this.o.encoder || !this.o.encoder.makePreview) throw vaultError("format-soon", "Máy này chưa tạo được video xem trước.");
    if (this.hasMove()) throw vaultError("busy", "Kho đang được chuyển sang thư mục khác.");
    if (this.jobs.some((j) => j.type === "previews" && ACTIVE.has(j.status))) throw vaultError("busy", "Đang tạo video xem trước.");
    const list = [...new Set((ids || []).filter((id) => store.ITEM_ID_RE.test(String(id))))];
    if (!list.length) return [];
    return this._add([this._newJob("previews", { name: `Tạo video xem trước cho ${list.length} video`, options: { ids: list, sec } })]);
  }

  enqueueMove({ targetDir }) {
    if (this.isActive()) throw vaultError("busy", "Hãy chờ các việc đang chạy xong hoặc huỷ chúng trước khi đổi thư mục Kho.");
    return this._add([this._newJob("move", { name: "Chuyển Kho sang thư mục mới", detail: targetDir, targetDir })]);
  }

  // ---- controls ---------------------------------------------------------------------------------------

  cancel(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || !ACTIVE.has(job.status)) return false;
    if (this._runOf(job)) {
      job.ctl.cancelled = true;
      job.ctl.abort.abort();
      this._wake(job.ctl);
    } else {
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
    // A free parallel slot runs it at once without stopping anything; otherwise the newest preemptable job yields.
    const current = this._canStart(job) ? null : [...this.runningList].reverse().map((r) => r.job).find((j) => j !== job && PREEMPTABLE.has(j.type)) || null;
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
    for (const job of this.jobs) if (ACTIVE.has(job.status)) this.cancel(job.id);
  }

  retry(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || !(job.status === "error" || job.status === "cancelled")) return false;
    Object.assign(job, { status: "queued", userPaused: false, error: null, warning: null, result: null, bytesDone: 0, percent: 0, speed: 0, etaSec: null, stage: null, finishedAt: null, encode: null });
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
      } else if (job.status === "queued" && this._needsKey(job, vault)) {
        job.status = "waiting-unlock";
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

  onUnlocked() {
    for (const job of this.jobs) {
      delete job.lockGrace;
      if (job.status === "waiting-unlock") job.status = "queued";
    }
    this._emit(true);
    this._pump();
  }

  /** Quit: stop everything; resolves once the running job has cleaned up (or after timeoutMs). */
  async stopAll(timeoutMs = 5000) {
    for (const job of this.jobs) {
      if (!ACTIVE.has(job.status)) continue;
      if (this._runOf(job)) {
        job.ctl.cancelled = true;
        job.ctl.abort.abort();
        this._wake(job.ctl);
      } else {
        job.status = "cancelled";
      }
    }
    if (this.runningList.length) {
      await Promise.race([Promise.all(this.runningList.map((r) => r.promise.catch(() => {}))), new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
    }
  }

  // ---- runner -----------------------------------------------------------------------------------------

  _wake(ctl) {
    const waiters = ctl.waiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  /** Queue order is kept: a job that cannot start yet (no free slot for it) holds back the ones behind it. */
  _canStart(job) {
    const n = this.runningList.length;
    if (n === 0) return true;
    if (n >= MAX_PARALLEL) return false;
    const ok = (j) => j.type === "import" && Boolean(this.o.parallelOk && this.o.parallelOk(j));
    return ok(job) && this.runningList.every((r) => ok(r.job));
  }

  _pump() {
    if (this.paused) return;
    const vault = this.o.getVault();
    if (!vault) return;
    const queued = this.jobs.filter((j) => j.status === "queued").sort((a, b) => a.order - b.order);
    for (const job of queued) {
      // Keys gone, or only the screens are locked and this job came after the lock: it waits for the PIN.
      if (this._needsKey(job, vault) && (!vault.hasKey || (vault.isLocked && !job.lockGrace))) {
        job.status = "waiting-unlock";
        this._emit(true);
        continue;
      }
      if (!this._canStart(job)) return;
      const run = { job, promise: null };
      this.runningList.push(run);
      run.promise = this._run(job);
    }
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
      else throw vaultError("unknown-job", "Việc không hợp lệ.");
    } catch (rawError) {
      const error = friendlyError(rawError);
      if (job.ctl.preempted && !job.ctl.cancelled) outcome = "preempted";
      else if (error.code === "cancelled") outcome = "cancelled";
      else if (error.code === "locked") outcome = "waiting-unlock";
      else {
        outcome = "error";
        job.error = { code: error.code || "failed", message: error.message };
      }
    }
    delete job.ctl;
    this.runningList = this.runningList.filter((r) => r.job !== job);
    if (outcome === "waiting-unlock") {
      Object.assign(job, { status: "waiting-unlock", bytesDone: 0, percent: 0, speed: 0, etaSec: null, stage: null });
    } else if (outcome === "preempted") {
      // Back in the queue, keeping its (low) order: it runs again right after the job that took its place.
      Object.assign(job, { status: "queued", bytesDone: 0, percent: 0, speed: 0, etaSec: null, stage: null, encode: null, startedAt: null, warning: null });
    } else {
      this._finish(job, outcome);
    }
    this._emit(true);
    if (!this.isActive()) {
      const counts = this.finishedSinceIdle;
      this.finishedSinceIdle = { done: 0, failed: 0 };
      this.emit("idle", counts);
    }
    this._pump();
  }

  _finish(job, status) {
    job.status = status;
    job.finishedAt = this.o.now();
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

  async _runImport(job) {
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
    const probe = await Promise.resolve(this.o.probe(src.path)).catch(() => null);
    if (probe && probe.error === "no-video") throw vaultError("not-video", "File này không có hình video.");
    const encrypted = vault.hasLock;
    if (encrypted) vault.requireKey();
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
      plan = await this._planEncode(job, src.path, probe, wantFormat, deleteOriginal);
    }
    const encodeIt = Boolean(plan);
    const ext = encodeIt ? ".mp4" : (path.extname(src.path) || ".mp4").toLowerCase();
    const fileKey = encrypted ? vc.randomKey() : null;
    const fastMove = !encodeIt && !encrypted && deleteOriginal && !this.o.forceCopy && (await store.sameVolume(src.path, vault.dir));
    const analyzed = wantFormat !== "keep" ? ["analyze"] : [];
    if (encodeIt) job.stages = ["prepare", "analyze", "encode", "verify", "finalize", ...(deleteOriginal ? ["trash"] : [])];
    else if (fastMove) job.stages = ["prepare", ...analyzed, "move", "finalize", ...(deleteOriginal && subtitleSources.length ? ["trash"] : [])];
    else job.stages = ["prepare", ...analyzed, encrypted ? "encrypt" : "copy", "verify", "finalize", ...(deleteOriginal ? ["trash"] : [])];
    job.bytesTotal = encodeIt ? 0 : fastMove ? stat0.size : stat0.size * 2;
    job.bytesDone = 0;
    const needBytes = encodeIt ? Math.round(Math.max(plan.analysis.predictedVideoBytes, stat0.size * 0.2) * 1.3) : stat0.size;
    if (!fastMove) await this._checkSpace(vault.dir, this.o.reserveBytes + needBytes);

    const stage = await vault.stageDir(id);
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
        await store.renameRetry(src.path, videoPath);
        moved.push([src.path, videoPath]);
        this._advance(job, stat0.size);
      } else if (encodeIt) {
        const writer = encrypted ? await vc.EncryptedFileWriter.create(videoPath, fileKey) : await vc.PlainFileWriter.create(videoPath);
        const done = await this._encodeInto(job, src.path, probe, plan, writer, vault.dir);
        if (this.o.hooks.afterCopy) await this.o.hooks.afterCopy(job, { videoPath, fileKey });
        await this._checkSourceUnchanged(src.path, stat0);
        tenBit = done.tenBit;
        sha256 = done.sha256;
        storedSize = done.plainSize;
        this._stage(job, "verify");
        const reader = encrypted ? await vc.EncryptedFileReader.open(videoPath, fileKey) : await vc.PlainFileReader.open(videoPath);
        let verified = 0;
        const hash = await this._hashReader(job, reader, storedSize, (n) => {
          verified += n;
          this._setPercent(job, ANALYZE_WEIGHT + ENCODE_WEIGHT + (verified / Math.max(1, storedSize)) * VERIFY_WEIGHT);
        });
        if (hash !== sha256) throw vaultError("verify-failed", "Bản trong Kho không đọc lại được đúng nên đã bị huỷ. Bản gốc vẫn được giữ nguyên.");
      } else {
        this._stage(job, encrypted ? "encrypt" : "copy");
        const writer = encrypted ? await vc.EncryptedFileWriter.create(videoPath, fileKey) : await vc.PlainFileWriter.create(videoPath);
        const done = await this._pipe(job, fs.createReadStream(src.path, { highWaterMark: MiB }), writer, vault.dir);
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
      if (previewWant.enabled) {
        await this._checkpoint(job);
        const clip = await this._buildPreview(job, fastMove ? videoPath : src.path, probe, previewWant.sec).catch(() => null);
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
        await addSubtitle(buffer, path.basename(subPath), path.extname(subPath).toLowerCase(), subPath);
      }
      // Text subtitles inside the file (MKV / MP4): the player only shows separate tracks, so keep them as SRT.
      if (this.o.encoder && probe && Array.isArray(probe.subtitles) && probe.subtitles.length) {
        await this._checkpoint(job);
        const embedded = await this.o.encoder
          .extractSubtitles({ src: fastMove ? videoPath : src.path, probe, baseName: stem, signal: job.ctl.abort.signal })
          .catch(() => []);
        for (const sub of embedded) await addSubtitle(sub.buffer, sub.name, ".srt", null);
      }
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
          ? { container: "mp4", fragmented: true, videoTag: plan.format === "hevc" ? "hvc1" : "av01", audio: audio.map((a) => (a.codec === "mp3" ? "mp3" : "aac")) }
          : { container: (probe && probe.container) || "", fragmented: false, videoTag: (probe && probe.videoTag) || "", audio: audio.map((a) => a.codec) },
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
        resume: null
      };
      await this._checkpoint(job);
      await vault.writeMeta(meta, stage);
      await vault.commitStaged(stage, id);
    } catch (error) {
      for (const [from, to] of moved.reverse()) await store.renameRetry(to, from).catch(() => {});
      await store.rmRetry(stage).catch(() => {});
      throw error;
    } finally {
      vc.wipe(fileKey);
    }

    const sizeAfter = (await store.dirStats(vault.itemDir(id))).bytes;
    job.result = {
      itemId: id,
      sizeBefore: stat0.size,
      sizeAfter,
      encrypted,
      format: encodeIt ? plan.format : "keep",
      keptOriginal: Boolean(job.encode && job.encode.keptOriginal),
      saved: Math.max(0, stat0.size - sizeAfter)
    };
    if (deleteOriginal) {
      const targets = [...(fastMove ? [] : [src.path]), ...subtitles.map((s) => s.source).filter(Boolean)];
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
          job.warning = { code: "trash-failed", message: "Đã chuyển vào Kho nhưng không xoá được bản gốc (ổ chỉ đọc, ổ mạng hoặc file đang mở).", paths: failed };
        }
      }
    }
  }

  async _checkSourceUnchanged(file, stat0) {
    const stat1 = await fsp.stat(file).catch(() => null);
    if (!stat1 || stat1.size !== stat0.size || stat1.mtimeMs !== stat0.mtimeMs) throw vaultError("source-changed", SOURCE_CHANGED);
  }

  _setPercent(job, percent) {
    job.percent = Math.max(0, Math.min(99.9, percent));
    this._emit(false);
  }

  _abortError(job) {
    return job.ctl && job.ctl.lockedAbort ? vaultError("locked", "Kho riêng đã khoá.") : vaultError("cancelled", "Đã huỷ.");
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
  async _encodeInto(job, srcPath, probe, plan, writer, spaceDir) {
    const enc = this.o.encoder;
    const duration = Number(probe.duration) || 0;
    this._stage(job, "encode");
    let activeMs = 0;
    let lastTick = this.o.now();
    const run = enc.encode({
      src: srcPath,
      probe,
      encoder: plan.info.name,
      q: plan.analysis.q,
      tenBitOk: plan.info.tenBit,
      profile: plan.info.profile || "",
      onProgress: ({ outTimeSec, fps, speed }) => {
        const now = this.o.now();
        if (job.status === "running") activeMs += now - lastTick;
        lastTick = now;
        const frac = duration ? Math.min(1, outTimeSec / duration) : 0;
        Object.assign(job.encode, { outTimeSec, liveFps: fps, speedX: speed });
        job.percent = Math.min(99.9, ANALYZE_WEIGHT + frac * ENCODE_WEIGHT);
        job.etaSec = frac > 0.01 && activeMs > 3000 ? Math.round((activeMs / 1000 / frac) * (1 - frac)) : null;
        this._emit(false);
      }
    });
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
          await this._checkSpace(spaceDir);
        }
      }
      const { outTimeSec } = await run.wait();
      if (duration > 2 && outTimeSec > 0 && outTimeSec < duration * 0.97 - 1) {
        throw vaultError("encode-incomplete", "Video nén ra bị thiếu đoạn cuối nên đã bị huỷ. Bản gốc vẫn được giữ nguyên.");
      }
      // This PC's real speed (frames per second of encoding) and analysis time: the next estimates use them.
      const fpsIn = Number(probe.fps) > 0 && Number(probe.fps) < 300 ? Number(probe.fps) : 30;
      if (this.o.onEncodeStats && activeMs > 5000 && outTimeSec > 5) {
        try {
          this.o.onEncodeStats({ encoder: plan.info.name, profile: plan.info.profile || "", height: Number(probe.height) || 0,
            fps: (outTimeSec * fpsIn) / (activeMs / 1000), analyzeSec: job.encode && job.encode.analyzeSec });
        } catch {}
      }
      const done = await writer.finish();
      return { ...done, tenBit: run.tenBit };
    } catch (error) {
      run.kill();
      await writer.abort();
      if (job.ctl.cancelled || job.ctl.lockedAbort || job.ctl.preempted) throw this._abortError(job);
      if (error && error.code === "encoder-failed") {
        throw vaultError("encoder-failed", "Bộ nén dừng giữa chừng. Bản gốc vẫn được giữ nguyên.");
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
  _buildPreview(job, input, probe, sec) {
    return this.o.encoder.makePreview({ src: input, duration: probe && probe.duration, height: probe && probe.height, sec, signal: job.ctl.abort.signal });
  }

  async _runPreviews(job) {
    const vault = this._vault();
    vault.requireUnlocked();
    this._stage(job, "prepare");
    const sec = Math.max(5, Math.min(60, Number(job.options.sec) || 15));
    const all = await vault.listItems();
    const items = all.filter((item) => !item.broken && job.options.ids.includes(item.id));
    job.stages = ["prepare", "preview", "finalize"];
    job.count = items.length;
    job.doneCount = job.doneCount && job.doneCount <= items.length ? job.doneCount : 0;
    this._stage(job, "preview");
    let failed = 0;
    {
      for (const item of items) {
        await this._checkpoint(job);
        if (item.previewSec === sec) {
          job.doneCount += 1;
          continue;
        }
        job.currentName = item.title;
        job.percent = Math.min(99, (job.doneCount / Math.max(1, items.length)) * 100);
        this._emit(false);
        let source = null;
        try {
          source = await this.o.previewSource(item.id);
          const clip = await this._buildPreview(job, source.input, { duration: item.duration, height: item.height }, sec);
          await vault.setPreview(item.id, clip, sec);
        } catch (error) {
          if (job.ctl.cancelled || job.ctl.preempted || job.ctl.lockedAbort) throw error;
          failed += 1;
        } finally {
          if (source && source.close) await source.close().catch(() => {});
        }
        job.doneCount += 1;
      }
    }
    this._stage(job, "finalize");
    job.result = { made: items.length - failed, failed };
    if (failed) job.warning = { code: "preview-failed", message: `${failed} video không tạo được video xem trước (file lạ hoặc hỏng); khi rê chuột sẽ phát thẳng video.` };
  }

  // ---- encrypt / decrypt everything -------------------------------------------------------------------

  async _runConvertAll(job, toEncrypted) {
    const vault = this._vault();
    if (toEncrypted && !vault.hasLock) throw vaultError("no-lock", "Kho chưa có khoá.");
    vault.requireKey(); // a screens-only lock keeps the keys for jobs that were already here
    this._stage(job, "prepare");
    const items = (await vault.listItems({ forJobs: true })).filter((item) => !item.broken && item.encrypted !== toEncrypted);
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

module.exports = { VaultJobs, quickFingerprint, formatBytes, STAGE_LABELS, DEFAULT_RESERVE, FORMATS, QUALITIES, PREEMPTABLE };
