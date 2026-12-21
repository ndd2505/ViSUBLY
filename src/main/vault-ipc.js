// Wires the Vault ("Kho riêng") into the app: IPC (vault:*), the visubly-vault:// protocol that plays and shows
// vault items straight from memory (never decrypted to disk), auto-lock (idle / Windows sleep / screen lock),
// keep-awake + taskbar progress while jobs run, and the folder choice / move flow.
"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { Readable } = require("node:stream");
const vc = require("./vault-crypto");
const { createJobMonitor } = require("./job-monitor");
const store = require("./vault-store");
const { VaultSet } = require("./vault-set");
const { VaultJobs, quickFingerprint, formatBytes, DEFAULT_RESERVE } = require("./vault-jobs");
const { VaultSession, AUTO_LOCK_CHOICES } = require("./vault-session");
const { DeviceStore, AttemptLimiter } = require("./vault-device");
const encoding = require("./vault-encode");
const coverFetch = require("./cover-fetch");
const hls = require("./vault-hls");
const mediaGaps = require("./media-gaps");
const vaultResume = require("./vault-resume");
const { VaultRemote, parseRange } = require("./vault-remote");
const { hideVaultFolder } = require("./vault-hide");
const dups = require("./download-dups");
const { lowerPriority } = require("./proc-priority");
const diskHealth = require("./disk-health");
const totp = require("./vault-totp");
const { UnlockLog } = require("./vault-unlock-log");
const QRCode = require("qrcode");

const { vaultError } = vc;
const SCHEME = "visubly-vault";
// corsEnabled + Access-Control-Allow-Origin: the cover picker draws vault frames onto a canvas (crossOrigin video).
const SCHEME_PRIVILEGES = { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true };
const MAX_COVER_SOURCE = 30 * 1024 * 1024;
const COVER_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".avif"]);
const MAX_FOLDER_COVER = 400 * 1024; // the renderer sends a 640 px JPEG

/** Records worth keeping: folders that still hold a video, and the ones made empty on purpose. */
function liveFolders(folders, items) {
  return Object.fromEntries(Object.entries(folders || {}).filter(([n, f]) => (f && f.keep) || items.some((i) => !i.broken && i.group === n)));
}

/** Folder records for the renderer: the custom picture as a data URL (small, never written anywhere).
 *  A folder normally exists while it holds videos; one made with “Thư mục mới” (keep) also stays while empty. */
function publicFolders(folders, items) {
  const names = new Set(items.filter((i) => !i.broken && i.group).map((i) => i.group));
  const out = {};
  for (const [name, f] of Object.entries(folders || {})) {
    if (!names.has(name) && !(f && f.keep)) continue;
    const cover = f.cover || {};
    out[name] = {
      desc: f.desc || "",
      keep: Boolean(f.keep),
      createdAt: f.createdAt || "",
      cover: { kind: ["item", "image"].includes(cover.kind) ? cover.kind : "auto", itemId: cover.itemId || "" },
      image: cover.kind === "image" && cover.jpeg ? `data:image/jpeg;base64,${cover.jpeg}` : null
    };
  }
  return out;
}
// Every answer of the Kho protocols, errors too: Chromium kept a refusal (a video still only on iCloud) for the same
// link and played nothing once it had come down (iCloud E2E, 21/12).
const NO_STORE = { "Cache-Control": "no-store" };
const VIDEO_EXTS = new Set([".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".wmv", ".flv", ".ts", ".mts", ".m2ts"]);
const SUBTITLE_EXTS = new Set([".srt", ".vtt", ".ass", ".ssa"]); // ASS / SSA become SRT when stored
const MAX_SUBTITLE_BYTES = 20 * 1024 * 1024;
const FORMATS = ["keep", "av1", "hevc"];
const QUALITIES = ["visual", "compact"];
const MAX_IMPORT_FILES = 500;
const MAX_KNOWN_DIRS = 10;
const MAX_MEMBERS = 7; // drives besides the primary (vault-set.js MAX_MEMBERS = 8 in all)
const FAT32_MAX = 4 * 1024 ** 3 - 1;
const STATS_TTL_MS = 5000;

async function dirBytes(dir) {
  let total = 0;
  let list = [];
  try {
    list = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of list) {
    const p = path.join(dir, e.name);
    total += e.isDirectory() ? await dirBytes(p) : await fs.promises.stat(p).then((st) => st.size).catch(() => 0);
  }
  return total;
}

function sanitizeSnooze(input, base) {
  const src = input && typeof input === "object" && !Array.isArray(input) ? input : base && typeof base === "object" ? base : {};
  const out = {};
  for (const [id, until] of Object.entries(src).slice(0, MAX_MEMBERS * 2)) {
    if (/^[0-9a-f]{32}$/.test(id) && Number(until) > Date.now()) out[id] = Math.round(Number(until));
  }
  return out;
}

function sanitizeVaultSettings(input, base) {
  const next = {};
  next.vaultDir = typeof input.vaultDir === "string" && path.isAbsolute(input.vaultDir.trim()) ? path.normalize(input.vaultDir.trim()) : base.vaultDir;
  next.vaultKnownDirs = Array.isArray(input.vaultKnownDirs)
    ? [...new Set(input.vaultKnownDirs.filter((d) => typeof d === "string" && path.isAbsolute(d)).map((d) => path.normalize(d)))].slice(0, MAX_KNOWN_DIRS)
    : base.vaultKnownDirs;
  // Kho trên nhiều ổ: the other drives of the Kho ({ id, dir }); the drives also list each other (.set/).
  next.vaultMembers = Array.isArray(input.vaultMembers)
    ? input.vaultMembers
      .filter((m) => m && /^[0-9a-f]{32}$/.test(String(m.id)) && typeof m.dir === "string" && path.isAbsolute(m.dir))
      .map((m) => ({ id: String(m.id), dir: path.normalize(m.dir) }))
      .slice(0, MAX_MEMBERS)
    : base.vaultMembers || [];
  // Where a new video goes when the Kho spans several drives: the Kho on the source's drive, or the Kho chính.
  next.vaultTargetRule = ["same", "main"].includes(input.vaultTargetRule) ? input.vaultTargetRule : base.vaultTargetRule || "same";
  next.vaultFormat = FORMATS.includes(input.vaultFormat) ? input.vaultFormat : base.vaultFormat;
  next.vaultQuality = QUALITIES.includes(input.vaultQuality) ? input.vaultQuality : base.vaultQuality;
  next.vaultAutoLockMin = AUTO_LOCK_CHOICES.includes(Number(input.vaultAutoLockMin)) ? Number(input.vaultAutoLockMin) : base.vaultAutoLockMin;
  next.vaultLockOnScreenLock = typeof input.vaultLockOnScreenLock === "boolean" ? input.vaultLockOnScreenLock : base.vaultLockOnScreenLock;
  next.vaultSleepKeepsWork = typeof input.vaultSleepKeepsWork === "boolean" ? input.vaultSleepKeepsWork : base.vaultSleepKeepsWork !== false;
  next.vaultDeleteOriginal = typeof input.vaultDeleteOriginal === "boolean" ? input.vaultDeleteOriginal : base.vaultDeleteOriginal;
  next.vaultRemote = typeof input.vaultRemote === "boolean" ? input.vaultRemote : base.vaultRemote;
  next.vaultRemoteUnlock = typeof input.vaultRemoteUnlock === "boolean" ? input.vaultRemoteUnlock : base.vaultRemoteUnlock;
  // Bảo mật Kho (1.11): when the PC asks the 6-digit code, lock on "hide to tray", the panic hotkey, wrong-try notices.
  next.vaultTotpAsk = totp.ASK_MODES.includes(input.vaultTotpAsk) ? input.vaultTotpAsk : base.vaultTotpAsk || totp.ASK_DEFAULT;
  next.vaultLockOnTray = typeof input.vaultLockOnTray === "boolean" ? input.vaultLockOnTray : base.vaultLockOnTray !== false;
  next.vaultPanicOn = typeof input.vaultPanicOn === "boolean" ? input.vaultPanicOn : base.vaultPanicOn !== false;
  next.vaultPanicKey = sanitizeAccelerator(input.vaultPanicKey) || sanitizeAccelerator(base.vaultPanicKey) || PANIC_KEY_DEFAULT;
  next.vaultNotifyWrong = typeof input.vaultNotifyWrong === "boolean" ? input.vaultNotifyWrong : base.vaultNotifyWrong !== false;
  next.vaultEmbedCover = typeof input.vaultEmbedCover === "boolean" ? input.vaultEmbedCover : base.vaultEmbedCover;
  next.vaultPreview = typeof input.vaultPreview === "boolean" ? input.vaultPreview : base.vaultPreview;
  next.vaultPreviewSec = Number.isFinite(Number(input.vaultPreviewSec)) && Number(input.vaultPreviewSec) >= 5 && Number(input.vaultPreviewSec) <= 60 ? Math.round(Number(input.vaultPreviewSec)) : base.vaultPreviewSec;
  next.downloadToVault = typeof input.downloadToVault === "boolean" ? input.downloadToVault : base.downloadToVault;
  next.vaultEncodeStats = sanitizeEncodeStats(input.vaultEncodeStats, base.vaultEncodeStats);
  // "Chuyển vào Kho cùng lúc": 1 or 2 videos; null = chosen from this PC (parallelInfo).
  next.vaultParallel = input.vaultParallel === 1 || input.vaultParallel === 2 || input.vaultParallel === null
    ? input.vaultParallel
    : base.vaultParallel === 1 || base.vaultParallel === 2 ? base.vaultParallel : null;
  // "Báo khi ổ sắp hỏng" (bảng J): ask Windows at start and every 6 h; snoozed banners per drive (until, ms).
  next.vaultDiskHealth = typeof input.vaultDiskHealth === "boolean" ? input.vaultDiskHealth : base.vaultDiskHealth !== false;
  next.vaultHealthSnooze = sanitizeSnooze(input.vaultHealthSnooze, base.vaultHealthSnooze);
  // Staging copies (.incoming) still to delete once nothing plays them (sweepStagingLeftovers).
  next.vaultStagingLeftovers = Array.isArray(input.vaultStagingLeftovers)
    ? [...new Set(input.vaultStagingLeftovers.filter((p) => typeof p === "string" && path.isAbsolute(p) && /[\\/]\.incoming[\\/][^\\/]+$/i.test(p)).map((p) => path.normalize(p)))].slice(0, 200)
    : base.vaultStagingLeftovers || [];
  return next;
}

const PANIC_KEY_DEFAULT = "Control+Alt+L";
const ACCEL_MODS = ["Control", "Alt", "Shift", "Super"];
/**
 * "Phím khẩn cấp": an Electron accelerator of 1-3 modifiers (Control or Alt among them) and one key A-Z, 0-9 or
 * F1-F24, e.g. "Control+Alt+L". Anything else -> null.
 */
function sanitizeAccelerator(input) {
  if (typeof input !== "string" || input.length > 40) return null;
  const parts = input.split("+").map((p) => p.trim());
  const key = (parts.pop() || "").toUpperCase();
  if (!/^([A-Z0-9]|F([1-9]|1[0-9]|2[0-4]))$/.test(key)) return null;
  const mods = ACCEL_MODS.filter((m) => parts.some((p) => p.toLowerCase() === m.toLowerCase() || (m === "Control" && /^ctrl$/i.test(p))));
  if (mods.length !== parts.length || !mods.length || mods.length > 3 || !(mods.includes("Control") || mods.includes("Alt"))) return null;
  return [...mods, key].join("+");
}

/** "encoder|profile|720|1080|1440|2160" -> { fps, analyzeSec, n }: measured speed of this PC, for the queue's estimate. */
const ENCODE_STAT_KEY = /^[a-z0-9_]{2,24}[|][a-z]{0,8}[|](720|1080|1440|2160)$/;
function sanitizeEncodeStats(input, fallback) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return fallback || {};
  const out = {};
  for (const [key, v] of Object.entries(input).slice(0, 48)) {
    if (!ENCODE_STAT_KEY.test(key) || !v || typeof v !== "object") continue;
    const fps = Number(v.fps);
    const hasFps = fps > 0.2 && fps < 5000;
    const qs = sanitizeQualityHistory(v.qs);
    if (!hasFps && !qs) continue; // an entry may hold only q results (analysed, not encoded yet)
    const analyzeSec = Number(v.analyzeSec);
    out[key] = {
      fps: hasFps ? Math.round(fps * 10) / 10 : null,
      analyzeSec: analyzeSec >= 0 && analyzeSec < 36000 ? Math.round(analyzeSec) : null,
      n: Math.min(1000, Math.max(hasFps ? 1 : 0, Math.round(Number(v.n) || 0))),
      ...(qs ? { qs } : {})
    };
  }
  return out;
}

/** { visual: [q…], compact: [q…] }: the last chosen quality values (newest last), integers 0-63. */
function sanitizeQualityHistory(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const out = {};
  for (const quality of ["visual", "compact"]) {
    const list = Array.isArray(input[quality]) ? input[quality].map(Number).filter((q) => Number.isInteger(q) && q >= 0 && q <= 63) : [];
    if (list.length) out[quality] = list.slice(-QUALITY_HISTORY);
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Where to start the q search for this encoder / profile / height / quality: the median of this PC's last results
 * and their spread as the first step. Null until MIN_QUALITY_HISTORY results exist.
 */
function qualityHintFrom(stats, { encoder, profile = "", height = 0, quality = "visual" } = {}) {
  const entry = stats && stats[`${encoder}|${profile}|${encodeBucket(height)}`];
  const list = entry && entry.qs && entry.qs[quality];
  if (!Array.isArray(list) || list.length < MIN_QUALITY_HISTORY) return null;
  const median = (values) => {
    const s = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  };
  const q = median(list);
  const spread = median(list.map((v) => Math.abs(v - q)));
  return { q: Math.round(q), step: Math.max(1, Math.round(spread * 1.5)) };
}

const QUALITY_HISTORY = 24; // chosen q values kept per encoder / profile / height / quality
const MIN_QUALITY_HISTORY = 3;

function encodeBucket(height) {
  const h = Number(height) || 1080;
  return h <= 760 ? 720 : h <= 1100 ? 1080 : h <= 1500 ? 1440 : 2160;
}

const VAULT_SETTING_DEFAULTS = Object.freeze({
  vaultDir: "",
  vaultKnownDirs: [],
  vaultMembers: [],
  vaultTargetRule: "same",
  vaultFormat: "keep",
  vaultQuality: "visual",
  vaultAutoLockMin: 15,
  vaultLockOnScreenLock: true,
  // "Máy ngủ vẫn chạy tiếp": a sleep with Kho work locks only the screens (like Win+L); the keys stay for the work.
  vaultSleepKeepsWork: true,
  vaultDeleteOriginal: false,
  vaultRemote: true,
  // The iPhone Remote may take the PIN (HTTPS only; wrong tries count with the PC's).
  vaultRemoteUnlock: true,
  // Bảo mật Kho (1.11): the PC asks the 6-digit code at the first unlock after the app starts, then 12 h after the
  // last code ("each" / "day" too); hiding to the tray locks the Kho; the panic hotkey locks and hides; the PC tells
  // about wrong tries from the iPhone.
  vaultTotpAsk: totp.ASK_DEFAULT,
  vaultLockOnTray: true,
  vaultPanicOn: true,
  vaultPanicKey: PANIC_KEY_DEFAULT,
  vaultNotifyWrong: true,
  // Exported MP4/M4V/MOV files get the item's cover as embedded cover art (Explorer, iPhone, TVs show it).
  vaultEmbedCover: true,
  // Hover preview clip made when a video comes in (seconds: 5-60).
  vaultPreview: true,
  vaultPreviewSec: 15,
  // "Lưu thẳng vào Kho riêng" switch of the download dialog (remembers the last choice).
  downloadToVault: false,
  // Measured encode speed per encoder / profile / height (sanitizeEncodeStats): calibrates the queue's estimate.
  vaultEncodeStats: {},
  vaultParallel: null,
  vaultDiskHealth: true,
  vaultHealthSnooze: {},
  vaultStagingLeftovers: []
});

function setupVault(ctx) {
  const { ipcMain, dialog, shell, powerSaveBlocker, Notification } = ctx;
  const log = (level, message) => ctx.log && ctx.log(level, `[vault] ${message}`);
  const send = (channel, payload) => ctx.sendToRenderer(channel, payload);
  // Last encoder detection (encoding.detectEncoders caches the expensive part): read synchronously by parallelOk.
  let encoderCache = null;
  async function detectEncodersCached(opts) {
    encoderCache = await encoding.detectEncoders(ctx.ffmpegPath, opts);
    return encoderCache;
  }
  if (ctx.ffmpegPath) setTimeout(() => { detectEncodersCached().catch(() => {}); }, 15000).unref?.();
  // Screens-only lock (phương án A): the jobs already in Tiến trình, and downloads that were on their way into the
  // vault, finish on the kept keys; finishHeldLockIfDone() wipes the keys as soon as that work is over.
  /** "Chuyển vào Kho cùng lúc": the user's 1 / 2, or this PC's pick (2 with a hardware encoder and 4+ CPU threads). */
  function parallelInfo() {
    const s = settings();
    const enc = encoderCache ? encoderCache[s.vaultFormat] || encoderCache.hevc || encoderCache.av1 : null;
    const threads = os.cpus().length;
    const hw = Boolean(enc && enc.hw);
    const recommended = hw && threads >= 4 ? 2 : 1;
    const value = s.vaultParallel === 1 || s.vaultParallel === 2 ? s.vaultParallel : null;
    return { value, effective: value || recommended, recommended, hw, encoder: enc ? enc.label || enc.name || "" : "", threads, known: Boolean(encoderCache) };
  }

  let keyHeld = false;
  let graceDownloads = new Set();
  const pendingVaultDownloads = () => { try { return (ctx.pendingVaultDownloads && ctx.pendingVaultDownloads()) || []; } catch { return []; } };
  let heldTimer = null;
  // Tiến trình meters (job-monitor.js): only while that screen keeps asking (renewed every few seconds) and a job runs.
  let monitorUntil = 0;
  const monitor = createJobMonitor({
    onSample: (sample) => {
      if (Date.now() > monitorUntil || !jobs.isActive()) { monitor.stop(); return; }
      send("vault:monitor", sample);
    }
  });

  const deviceStore = new DeviceStore({
    file: path.join(ctx.userDataDir, "vault-device.json"),
    canProtect: () => ctx.safeStorage && ctx.safeStorage.isEncryptionAvailable(),
    protect: (plain) => ctx.safeStorage.encryptString(plain.toString("base64")),
    unprotect: (stored) => Buffer.from(ctx.safeStorage.decryptString(stored), "base64"),
    log
  });
  const limiter = new AttemptLimiter({ store: deviceStore });
  // Bảo mật Kho (1.11). pendingUnlock: the key a right PIN opened while the 6-digit code is still to come (3 min).
  // totpEnrol: the new secret between "quét mã QR" and the first right code. recoveryAt: the recovery code opened
  // the Kho (it may then move the code to a new phone without the old phone's code, for 15 min).
  const unlockLog = new UnlockLog({ file: path.join(ctx.userDataDir, "vault-unlock-log.json"), log });
  const totpGate = new totp.TotpGate({ mode: ctx.getSettings().vaultTotpAsk });
  let pendingUnlock = null;
  let pendingTimer = null;
  let totpEnrol = null;
  let recoveryAt = 0;
  let lastWrongNotice = 0;
  let panicProblem = ""; // the panic key another app holds (Cài đặt shows it)

  let vault = null;
  let status = "unconfigured"; // unconfigured | missing | in-use | broken | ready
  let statusError = null;
  let mediaKey = crypto.randomBytes(16).toString("hex"); // see rotateMediaKey()
  const playbackViews = new Map(); // "id:size" -> Promise<sidx view | null>, see playbackView()
  let statsCache = null;
  let blockerId = null;
  let started = false;
  const volumeCache = new Map();

  const settings = () => ctx.getSettings();
  const device = () => deviceStore.device();
  // Header copies of every drive of the Kho, kept on this PC (vault-set.js).
  const headerCopiesDir = path.join(ctx.userDataDir, "vault-headers");
  // Admin escrow, own PC only: <userData>/vault-admin.pub put there by scripts/vault-admin.js install-pub.
  const adminKeyFile = path.join(ctx.userDataDir, "vault-admin.pub");
  let adminKeyCache = { mtime: -1, key: null };
  function adminPublicKey() {
    try {
      const st = fs.statSync(adminKeyFile);
      if (st.mtimeMs !== adminKeyCache.mtime) adminKeyCache = { mtime: st.mtimeMs, key: crypto.createPublicKey(fs.readFileSync(adminKeyFile, "utf8")) };
      return adminKeyCache.key && adminKeyCache.key.asymmetricKeyType === "x25519" ? adminKeyCache.key : null;
    } catch {
      return null;
    }
  }

  const session = new VaultSession({
    autoLockMin: settings().vaultAutoLockMin,
    lockOnScreenLock: settings().vaultLockOnScreenLock,
    // Idle / screen lock lock the screens at once; running jobs go on underneath (doLock keeps the keys for them).
    jobsActive: () => false
  });

  const jobs = new VaultJobs({
    getVault: () => (status === "ready" ? vault : null),
    // main.log: job failures (code, stage, FFmpeg's last lines) and preview failures; item ids only, never titles.
    log: (level, message) => log(level, `jobs: ${message}`),
    onMoveDriveDone: (job) => afterMoveDrive(job),
    onImportState: (file, queued) => { if (ctx.onImportState) ctx.onImportState(file, queued); },
    onCheckDone: (job) => saveCheckResult(carryKept(job.result)),
    onRepairDone: (job) => markCheck((r) => {
      for (const d of r.drives || []) for (const p of [...(d.partial || []), ...(d.missing || [])]) if (p.id === job.itemId) p.done = "repaired";
    }),
    targetRule: () => settings().vaultTargetRule || "same",
    probe: (file) => probeMedia(file),
    scanGaps: ({ file, probe, signal }) => gapScan(file, probe, signal),
    // A file in iCloud Drive / OneDrive is copied, never moved by a rename (that would carry a placeholder out).
    inCloud: (file) => Boolean(cloudRootOf(file)),
    itemGaps: (id) => itemGaps(id),
    makeThumb: (file, info) => makeThumbnail(file, info),
    trash: (file) => shell.trashItem(file),
    keepStaging: (file) => Boolean(heldStaging && store.samePath(heldStaging, file)),
    onStagingLeft: (file) => { addStagingLeftover(file).catch(() => {}); },
    freeSpace: store.freeSpace,
    // Kho trên iCloud GĐ3: how often a push asks whether iCloud has its videos yet.
    cloudPollMs: Number(ctx.cloudPollMs) || 10000,
    previewSettings: () => ({ enabled: settings().vaultPreview !== false, sec: settings().vaultPreviewSec || 15 }),
    previewSource: (id) => previewSource(id),
    onEncodeStats: (stat) => { recordEncodeStats(stat).catch(() => {}); },
    onAnalyzed: (result) => { recordAnalysis(result); },
    qualityHint: (key) => qualityHintFrom(settings().vaultEncodeStats, key),
    // Two imports side by side only where it pays off: a plain copy, or a hardware encoder (NVENC / QSV / AMF).
    parallelOk: (job) => {
      const p = parallelInfo();
      if (p.effective < 2) return false;
      const format = (job.options && job.options.format) || "keep";
      if (format === "keep") return true;
      const enc = encoderCache && encoderCache[format];
      // A CPU encoder runs two at once only because the user chose 2 (the screen warns that it will not be faster).
      return Boolean(enc && enc.hw) || p.value === 2;
    },
    onMoveCommitted: async (target, oldVault) => {
      await switchTo(target, { carryKeyFrom: oldVault, forgetOld: true });
    },
    encoder: ctx.ffmpegPath ? {
      pick: async (format) => (await detectEncodersCached())[format] || null,
      fallback: async (name) => encoding.fallbackEncoder(await encoding.detectEncoders(ctx.ffmpegPath), name),
      analyze: (opts) => encoding.analyze({ ...opts, ffmpegPath: ctx.ffmpegPath }),
      encode: (opts) => encoding.encode({ ...opts, ffmpegPath: ctx.ffmpegPath }),
      // "Nén tiếp" after a restart (vault-resume.js)
      canResume: (name) => encoding.canResume(name),
      encodeResume: (opts) => encoding.encodeResume({ ...opts, ffmpegPath: ctx.ffmpegPath }),
      sourceFrames: (src) => (ctx.ffprobePath ? vaultResume.sourceFirstFrames(ctx.ffprobePath, src) : Promise.resolve(null)),
      extractSubtitles: (opts) => encoding.extractTextSubtitles({ ...opts, ffmpegPath: ctx.ffmpegPath }),
      convertSubtitle: ({ buffer, format, signal }) => encoding.convertTextSubtitle({ ffmpegPath: ctx.ffmpegPath, text: decodeSub(buffer), format, signal }),
      embedCover: (opts) => encoding.embedCover({ ...opts, ffmpegPath: ctx.ffmpegPath }),
      makePreview: (opts) => encoding.makePreview({ ...opts, ffmpegPath: ctx.ffmpegPath })
    } : null
  });

  // Phase 3: the vault on the iPhone Remote (mounted by airplay-server.js). Revoked on every lock / unlock / switch.
  const remote = new VaultRemote({
    provider: {
      available: () => Boolean(vault && status === "ready" && !vault.isLocked && !jobs.hasMove() && settings().vaultRemote !== false),
      generation: () => `${vault.id}:${mediaKey}`,
      list: () => vault.listItems(),
      openVideo: (id) => vault.openVideo(id),
      readThumb: (id) => vault.readThumb(id),
      readSubtitle: (id, index) => vault.readSubtitle(id, index),
      touch: () => session.touch(),
      folders: async () => publicFolders(await vault.readFolders(), await vault.listItems()),
      saveResume: async (id, position, watched) => {
        const patch = { resume: position ? { position: Math.round(position * 10) / 10 } : null };
        if (typeof watched === "boolean") patch.watched = watched;
        await vault.updateMeta(id, patch); // no broadcast: the PC player saves the same way, every few seconds
      },
      canLock: () => Boolean(vault && vault.hasLock && !vault.isLocked),
      lock: () => doLock("remote"),
      // PIN typed on the iPhone (1.6.1): only while the vault would show there once open, and the PC allows it.
      canUnlock: () => Boolean(vault && status === "ready" && vault.hasLock && vault.isLocked && !jobs.hasMove()
        && settings().vaultRemote !== false && settings().vaultRemoteUnlock !== false),
      // 1.11: the kind of PIN (cells on the phone) and whether the 6-digit code follows (always, when it is on).
      unlockInfo: () => ({ pin: vault ? vault.pinSpecFor(device().id) : { ...vc.DEFAULT_PIN_SPEC }, code: Boolean(vault && vault.hasTotp) }),
      unlock: async (pin, info) => {
        const r = await unlockWithPin(pin, { via: "iphone" });
        if (r && r.needCode) return { needCode: true };
        const name = String((info && info.device) || "iPhone").slice(0, 60);
        log("info", `vault unlocked from the iPhone Remote (${name})`);
        send("vault:remoteUnlocked", { device: name });
        return {};
      },
      unlockCode: async (code, info) => {
        await unlockWithCode(code, { via: "iphone" });
        const name = String((info && info.device) || "iPhone").slice(0, 60);
        log("info", `vault unlocked from the iPhone Remote with the 6-digit code (${name})`);
        send("vault:remoteUnlocked", { device: name });
        return {};
      }
    },
    ffmpegPath: ctx.ffmpegPath,
    pickH264: async () => {
      const found = ctx.ffmpegPath ? await encoding.detectEncoders(ctx.ffmpegPath) : null;
      return found && found.h264 ? found.h264.name : "libx264";
    },
    tmpRoot: path.join(os.tmpdir(), "visubly-vault-remote"),
    log
  });

  // ---- media helpers (ffprobe / ffmpeg) ---------------------------------------------------------------

  function probeMedia(file) {
    return new Promise((resolve) => {
      if (!ctx.ffprobePath) return resolve(null);
      let out = "";
      const child = spawn(ctx.ffprobePath, ["-v", "error", "-show_entries",
        "format=duration,size,bit_rate,format_name:stream=index,codec_type,codec_name,codec_tag_string,width,height,pix_fmt,avg_frame_rate,r_frame_rate,color_transfer,color_primaries,color_space,bit_rate,channels,sample_rate,duration,nb_frames:stream_tags=language,title,BPS:stream_disposition=attached_pic",
        "-of", "json", file],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
      const timer = setTimeout(() => { try { child.kill(); } catch {} }, 20000);
      child.stdout.on("data", (d) => { out += d; });
      child.on("error", () => { clearTimeout(timer); resolve(null); });
      child.on("close", () => {
        clearTimeout(timer);
        try {
          const json = JSON.parse(out);
          const streams = json.streams || [];
          const video = streams.find((s) => s.codec_type === "video" && !(s.disposition && s.disposition.attached_pic));
          const fmt = json.format || {};
          const rate = (text) => {
            const [a, b] = String(text || "").split("/").map(Number);
            return a > 0 && b > 0 ? a / b : 0;
          };
          const tags = (st) => st.tags || {};
          const sound = streams.find((st) => st.codec_type === "audio");
          // Samples per audio frame of the usual codecs: frames × this = how long the sound really is (media-gaps.js).
          const spf = sound && Number(sound.sample_rate) > 0 ? ({ aac: 1024, mp3: 1152, ac3: 1536, eac3: 1536 }[sound.codec_name] || 0) / Number(sound.sample_rate) : 0;
          resolve({
            duration: Number(fmt.duration) || 0,
            size: Number(fmt.size) || 0,
            container: String(fmt.format_name || ""),
            width: (video && video.width) || 0,
            height: (video && video.height) || 0,
            videoCodec: (video && video.codec_name) || "",
            videoTag: (video && video.codec_tag_string) || "",
            pixFmt: (video && video.pix_fmt) || "",
            fps: video ? rate(video.avg_frame_rate) || rate(video.r_frame_rate) : 0,
            colorTransfer: (video && video.color_transfer) || "",
            colorPrimaries: (video && video.color_primaries) || "",
            colorSpace: (video && video.color_space) || "",
            videoBitrate: video ? Number(video.bit_rate) || Number(tags(video).BPS) || 0 : 0,
            // Per stream (MP4 / MOV give these; MKV / TS mostly do not): a hint of holes, see media-gaps.js suspect().
            videoIndex: video ? Number(video.index) : -1,
            audioIndex: sound ? Number(sound.index) : -1,
            videoDuration: (video && Number(video.duration)) || 0,
            audioDuration: (sound && Number(sound.duration)) || 0,
            videoFrames: (video && Number(video.nb_frames)) || 0,
            frameRate: video ? rate(video.r_frame_rate) : 0,
            audioFrames: (sound && Number(sound.nb_frames)) || 0,
            audioFrameSec: spf,
            audio: streams.filter((st) => st.codec_type === "audio").map((st) => ({
              codec: st.codec_name || "", channels: Number(st.channels) || 2, bitrate: Number(st.bit_rate) || Number(tags(st).BPS) || 0, language: tags(st).language || ""
            })),
            subtitles: streams.filter((st) => st.codec_type === "subtitle").map((st, index) => ({
              index, codec: st.codec_name || "", language: tags(st).language || "", title: tags(st).title || ""
            })),
            error: video ? null : "no-video"
          });
        } catch {
          resolve(null);
        }
      });
    });
  }

  // ---- holes in videos (media-gaps.js) -----------------------------------------------------------------------
  // One scan per file version, shared by the import dialog and the job (a packet scan of an MKV / TS reads the
  // whole file). packets: false = the MP4 sample table only (instant), for the dialog's first pass.
  const gapCache = new Map();
  async function gapScan(file, probe, signal = null, { packets = true } = {}) {
    let st;
    try {
      st = await fs.promises.stat(file);
    } catch {
      return null;
    }
    const key = `${path.resolve(file).toLowerCase()}|${st.size}|${st.mtimeMs}|${packets ? 1 : 0}`;
    if (!gapCache.has(key)) {
      const pending = mediaGaps.scanFile({ ffprobePath: ctx.ffprobePath, file, probe, signal, packets })
        .catch(() => null)
        .then((report) => {
          if (!report) gapCache.delete(key);
          return report;
        });
      gapCache.set(key, pending);
      if (gapCache.size > 300) gapCache.delete(gapCache.keys().next().value);
    }
    return gapCache.get(key);
  }

  /**
   * Holes of a video already in the Kho ("Quét lại Kho"), read through its own reader (decrypting): the fragment
   * index of a Kho encode, the sample table of a kept MP4. null for other containers (MKV, TS kept as they were).
   */
  async function itemGaps(id) {
    const v = vault;
    if (!v) return null;
    const { reader, meta } = await v.openVideo(id);
    try {
      const readAt = (offset, length) => vc.readRange(reader, offset, length);
      if (!((meta.media && meta.media.fragmented) || MP4_EXTS.has(String(meta.ext || "").toLowerCase()))) return null;
      const index = await hls.readFragmentIndex(readAt, reader.size).catch(() => null);
      if (index) return await mediaGaps.scanFragmented(readAt, reader.size, index);
      return await mediaGaps.scanMp4(readAt, reader.size);
    } finally {
      await Promise.resolve(reader.close()).catch(() => {});
    }
  }

  /** What the dialog shows of a scan (no times of the holes). */
  function gapSummary(report) {
    if (!report) return null;
    return { kind: report.kind, missingSec: report.missingSec, holes: report.holes, level: report.level, driftSec: report.driftSec, fixable: Boolean(report.fix) };
  }

  /** Cover of a new item: the file's embedded cover art (downloads get the page image), else a frame ~10 % in. */
  async function makeThumbnail(file, info) {
    if (!ctx.ffmpegPath) return null;
    const embedded = await grabJpeg(["-i", file, "-map", "0:disp:attached_pic", "-frames:v", "1"]);
    if (embedded) return embedded;
    const at = info && info.duration ? Math.min(info.duration * 0.1, 60) : 1;
    return grabJpeg(["-ss", String(at), "-i", file, "-frames:v", "1"]);
  }

  function grabJpeg(inputArgs) {
    return new Promise((resolve) => {
      const chunks = [];
      let bytes = 0;
      const child = lowerPriority(spawn(ctx.ffmpegPath, ["-hide_banner", "-loglevel", "error", ...inputArgs,
        "-vf", "scale=320:-2", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "5", "pipe:1"],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }));
      const timer = setTimeout(() => { try { child.kill(); } catch {} }, 20000);
      child.stdout.on("data", (d) => {
        bytes += d.length;
        if (bytes < 2 * 1024 * 1024) chunks.push(d);
      });
      child.on("error", () => { clearTimeout(timer); resolve(null); });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve(code === 0 && bytes > 0 && bytes < 2 * 1024 * 1024 ? Buffer.concat(chunks) : null);
      });
    });
  }

  /** { fs: "NTFS"|"FAT32"|..., driveType: "local"|"removable"|"network"|"cd"|"" } (Windows; cached 60 s). */
  function volumeInfo(dir) {
    const root = path.parse(path.resolve(dir)).root;
    if (/^\\\\/.test(root)) return Promise.resolve({ fs: "", driveType: "network" });
    const letter = /^([a-z]):/i.exec(root);
    if (process.platform !== "win32" || !letter) return Promise.resolve({ fs: "", driveType: "" });
    const key = letter[1].toUpperCase();
    const cached = volumeCache.get(key);
    if (cached && Date.now() - cached.at < 60000) return Promise.resolve(cached.info);
    return new Promise((resolve) => {
      const command = `$d = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${key}:'"; if ($d) { '{0}|{1}' -f $d.FileSystem, $d.DriveType }`;
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, timeout: 8000 }, (error, stdout) => {
        const [fsName = "", type = ""] = String(stdout || "").trim().split("|");
        const driveType = { 2: "removable", 3: "local", 4: "network", 5: "cd" }[Number(type)] || "";
        const info = { fs: error ? "" : fsName.trim().toUpperCase(), driveType };
        volumeCache.set(key, { at: Date.now(), info });
        resolve(info);
      });
    });
  }

  /** Local and removable drives with label, file system and space (Windows). Primes volumeCache. */
  function listDrives() {
    if (process.platform !== "win32") return Promise.resolve([]);
    return new Promise((resolve) => {
      const command = "Get-CimInstance Win32_LogicalDisk | ForEach-Object { '{0}|{1}|{2}|{3}|{4}|{5}' -f $_.DeviceID, $_.VolumeName, $_.FileSystem, $_.DriveType, $_.Size, $_.FreeSpace }";
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, timeout: 10000, encoding: "utf8" }, (error, stdout) => {
        const drives = [];
        for (const line of String(stdout || "").split(/\r?\n/)) {
          const [id = "", label = "", fsName = "", type = "", size = "", free = ""] = line.trim().split("|");
          if (!/^[A-Z]:$/i.test(id)) continue;
          const driveType = { 2: "removable", 3: "local", 4: "network", 5: "cd" }[Number(type)] || "";
          volumeCache.set(id[0].toUpperCase(), { at: Date.now(), info: { fs: fsName.trim().toUpperCase(), driveType } });
          if (driveType !== "local" && driveType !== "removable") continue;
          if (!(Number(size) > 0)) continue;
          drives.push({ root: `${id.toUpperCase()}\\`, letter: id.toUpperCase(), label: label.trim(), fs: fsName.trim().toUpperCase(), driveType, total: Number(size), free: Number(free) || 0 });
        }
        resolve(error ? [] : drives);
      });
    });
  }

  // ---- state ------------------------------------------------------------------------------------------

  async function vaultStats(force = false) {
    if (!vault) return { count: 0, bytes: 0, largest: 0 };
    if (!force && statsCache && statsCache.dir === vault.dir && Date.now() - statsCache.at < STATS_TTL_MS) return statsCache.stats;
    const stats = await vault.stats();
    statsCache = { dir: vault.dir, at: Date.now(), stats };
    return stats;
  }

  async function freeFor(dir) {
    try {
      return await store.freeSpace(dir);
    } catch {
      return null;
    }
  }

  /** Every drive of the Kho with its videos and free space (Cài đặt › Kho trên từng ổ, thanh trạng thái Kho). */
  async function memberStates() {
    if (!vault || !vault.isVaultSet) return [];
    const stats = await vaultStats();
    const per = new Map((stats.members || []).map((m) => [m.id, m]));
    const out = [];
    for (const m of vault.members) {
      const st = per.get(m.id) || {};
      if (m.cloud) {
        // A cloud drive: no free space of its own (the iCloud plan) and no disk health; local = the disk iCloud
        // Drive is on (what "Đẩy lên iCloud" needs for its copies on the way up, GĐ3).
        // uploading: videos put there whose upload iCloud has not confirmed yet (their old copy waits for it).
        const uploading = vault.cloudPending && vault.cloudPending.get(m.id) ? vault.cloudPending.get(m.id).size : 0;
        out.push({ ...m, count: st.count || 0, bytes: st.bytes || 0, free: null, local: m.present ? { ...(await freeFor(m.dir)), reserve: jobs._cloudReserve(m.dir) } : null, health: null, failing: false, uploading });
        continue;
      }
      const h = m.present ? healthOf(m.dir) : null;
      out.push({ ...m, count: st.count || 0, bytes: st.bytes || 0, free: m.present ? await freeFor(m.dir) : null, health: h, failing: Boolean(h && diskHealth.isFailingStatus(h.status)) });
    }
    return out;
  }

  async function rememberMembers(set) {
    const list = set.memberList();
    if (JSON.stringify(list) !== JSON.stringify(settings().vaultMembers || [])) await ctx.saveSettings({ vaultMembers: list });
  }

  async function publicState() {
    const s = settings();
    const dir = s.vaultDir || "";
    const base = {
      configured: Boolean(dir),
      dir,
      status,
      error: statusError,
      hasLock: false,
      locked: false,
      devicePin: false,
      deviceProtected: false,
      stats: null,
      free: dir ? await freeFor(dir) : null,
      knownDirs: (s.vaultKnownDirs || []).map((d) => ({ dir: d, exists: store.isVaultFolderSync(d) })),
      prefs: { format: s.vaultFormat, quality: s.vaultQuality || "visual", autoLockMin: s.vaultAutoLockMin, lockOnScreenLock: s.vaultLockOnScreenLock, sleepKeepsWork: s.vaultSleepKeepsWork !== false, deleteOriginal: s.vaultDeleteOriginal, remote: s.vaultRemote !== false, remoteUnlock: s.vaultRemoteUnlock !== false, embedCover: s.vaultEmbedCover !== false, preview: s.vaultPreview !== false, previewSec: s.vaultPreviewSec || 15, targetRule: s.vaultTargetRule || "same", diskHealth: s.vaultDiskHealth !== false, totpAsk: s.vaultTotpAsk || totp.ASK_DEFAULT, lockOnTray: s.vaultLockOnTray !== false, panicOn: s.vaultPanicOn !== false, panicKey: sanitizeAccelerator(s.vaultPanicKey) || PANIC_KEY_DEFAULT, notifyWrong: s.vaultNotifyWrong !== false },
      healthSnooze: sanitizeSnooze(s.vaultHealthSnooze, {}),
      lastCheck: readCheckSummary(),
      healthNextAt: healthNextAt || 0,
      waitMs: 0,
      autoLock: session.status(),
      members: [],
      jobs: jobs.summary(),
      moving: jobs.hasMove(),
      encodeStats: s.vaultEncodeStats || {},
      backgroundJobs: keyHeld ? jobs.graceCount() : 0,
      parallel: parallelInfo(),
      reserveBytes: DEFAULT_RESERVE
    };
    if (!vault || status !== "ready") return base;
    let dev = null;
    try {
      dev = device();
    } catch {}
    return {
      ...base,
      vaultId: vault.id,
      hasLock: vault.hasLock,
      locked: vault.isLocked,
      devicePin: dev ? vault.hasDevicePin(dev.id) : false,
      deviceProtected: dev ? dev.protected : false,
      // Bảo mật Kho: the kind of PIN this PC types (cells on the PIN screen), the 6-digit code step.
      pin: dev ? vault.pinSpecFor(dev.id) : { ...vc.DEFAULT_PIN_SPEC },
      totp: vault.hasLock && vault.hasTotp
        ? { on: true, codeNext: totpGate.needsCode({ via: "pc" }), pending: Boolean(pendingUnlock && pendingUnlock.via === "pc" && pendingUnlock.vaultId === vault.id), nextAskAt: totpGate.nextAskAt(), recoveryMove: Boolean(recoveryAt && Date.now() - recoveryAt < RECOVERY_GRACE_MS) }
        : { on: false, codeNext: false, pending: false, nextAskAt: 0, recoveryMove: false },
      unlockAlert: vault.isLocked ? null : unlockLog.alert(),
      // A Kho folder inside iCloud Drive / OneDrive (put there by hand): "Tắt khoá" is refused (see vault:disableLock).
      cloud: (() => {
        const root = vaultCloudRoot();
        return root ? { provider: root.provider } : null;
      })(),
      panicProblem: panicProblem || null,
      stats: await vaultStats(),
      members: await memberStates(),
      // Own PC only (scripts/vault-admin.js install-pub): the "Chìa quản trị" line in Cài đặt.
      adminKey: Boolean(adminPublicKey()),
      restoredQueue: vault.isLocked ? null : restoredInfo,
      haltedMoves: vault.isLocked ? null : haltedMoves,
      mediaKey: vault.isLocked ? null : mediaKey,
      waitMs: vault.hasLock ? limiter.check(vault.id).waitMs : 0
    };
  }

  async function broadcast() {
    try {
      remote.sync();
    } catch (error) {
      log("warn", `remote sync failed: ${error.message}`);
    }
    try {
      send("vault:state", await publicState());
    } catch (error) {
      log("warn", `state broadcast failed: ${error.message}`);
    }
  }

  // ---- open / switch ----------------------------------------------------------------------------------

  async function openCurrent({ carryKeyFrom = null } = {}) {
    statsCache = null;
    dropPending();
    dropEnrol();
    const dir = settings().vaultDir;
    if (!dir) {
      status = "unconfigured";
      statusError = null;
      return;
    }
    let opened;
    try {
      opened = await VaultSet.open(dir, { members: settings().vaultMembers || [], copiesDir: headerCopiesDir, adminKey: adminPublicKey, log, isFailing: failingDir, cloud: cloudHooks() });
    } catch (error) {
      // Folder gone (drive unplugged, renamed) or no header any more -> "missing"; unreadable header -> "broken".
      vault = null;
      status = !fs.existsSync(dir) || error.code === "not-vault" ? "missing" : "broken";
      statusError = { code: error.code || "broken", message: status === "missing" ? `Không tìm thấy Kho tại ${dir}.` : error.message };
      return;
    }
    // A whole-Kho move (one drive only) cut short by a crash: finish it or roll it back first.
    const recovered = opened.entries.length > 1 ? {} : await store.recoverMove(opened.primary).catch((error) => {
      log("warn", `move recovery failed: ${error.message}`);
      return {};
    });
    if (recovered.redirect) {
      log("info", "Interrupted vault move was already committed; switching to the new folder.");
      await ctx.saveSettings({ vaultDir: recovered.redirect });
      return openCurrent({ carryKeyFrom });
    }
    try {
      await opened.acquire();
    } catch (error) {
      status = error.code === "in-use" ? "in-use" : "broken";
      statusError = { code: error.code || "failed", message: error.message };
      vault = null;
      return;
    }
    // Same lock and folder names on every drive, header copies up to date (a drive may have been away).
    await opened.prepare().catch((error) => log("warn", `vault drives sync failed: ${error.message}`));
    await opened.cleanupTemp().catch(() => {});
    if (carryKeyFrom && carryKeyFrom.mk && carryKeyFrom.id === opened.id) {
      opened._setMasterKey(Buffer.from(carryKeyFrom.mk));
    }
    if (carryKeyFrom) carryKeyFrom.lock();
    vault = opened;
    status = "ready";
    statusError = null;
    // Always hidden from Explorer (Hidden + System, not indexed); re-applied on every open, also after a move. A cloud
    // drive: the folder only (attributes set on every file inside would touch files that are only on the cloud).
    for (const entry of opened.present()) hideVaultFolder(entry.dir, { shallow: Boolean(entry.cloud), onError: (error) => log("warn", `hide folder failed: ${error.message}`) });
    await rememberMembers(opened).catch(() => {});
    rotateMediaKey();
    if (vault.hasLock && !vault.isLocked) session.unlocked();
    else session.locked();
    sweepStagingLeftovers().catch(() => {});
    waitedForPin = Boolean(vault.hasLock && !vault.hasKey);
    loadKnownLists();
    watchDrives();
    scheduleHealth(3000);
    maybeRestoreQueue().catch((error) => log("warn", `vault queue restore failed: ${error.message}`));
  }

  function rememberKnown(dir, keep = true) {
    const list = (settings().vaultKnownDirs || []).filter((d) => !store.samePath(d, dir));
    return keep ? [dir, ...list].slice(0, MAX_KNOWN_DIRS) : list;
  }

  /** Makes dir the vault folder. forgetOld drops the old folder from "known vaults" (it was moved). */
  async function switchTo(dir, { carryKeyFrom = null, forgetOld = false } = {}) {
    const old = vault;
    const oldDir = old ? old.dir : settings().vaultDir;
    if (old) await old.release();
    if (old && old !== carryKeyFrom) old.lock();
    vault = null;
    let known = (settings().vaultKnownDirs || []).filter((d) => !store.samePath(d, dir));
    if (oldDir && !store.samePath(oldDir, dir)) {
      known = known.filter((d) => !store.samePath(d, oldDir));
      if (!forgetOld && store.isVaultFolderSync(oldDir)) known = [oldDir, ...known];
    }
    await ctx.saveSettings({ vaultDir: dir, vaultKnownDirs: known.slice(0, MAX_KNOWN_DIRS), vaultMembers: [] });
    await openCurrent({ carryKeyFrom });
    jobs.onUnlocked(unsealResumeKeys);
    await broadcast();
  }

  // ---- folder choice ----------------------------------------------------------------------------------

  /** The cloud sync root (iCloud Drive, OneDrive) a folder is in: { provider, dir } or null (cloud-files.js). */
  function cloudRootOf(dir) {
    return ctx.cloudRootOf && dir ? ctx.cloudRootOf(dir) : null;
  }

  // Kho trên iCloud (GĐ2): a cloud drive's .lock and .tmp live on this PC, on the volume of its folder (a finished
  // item goes in by one rename): <userData>/vault-live/<id> when userData is on that volume, else <volume>\.visubly-live\<id>
  // (hidden). A function, not a const: openCurrent can run before this part of the file has (TDZ, 1.9.0).
  function cloudLiveDir(id, dir) {
    const root = path.parse(path.resolve(String(dir))).root;
    const userData = ctx.userDataDir ? path.resolve(ctx.userDataDir) : "";
    if (userData && path.parse(userData).root.toLowerCase() === root.toLowerCase()) return path.join(userData, "vault-live", id);
    const base = path.join(root, ".visubly-live");
    if (!fs.existsSync(base)) {
      try {
        fs.mkdirSync(base, { recursive: true });
        hideVaultFolder(base, { onError: (error) => log("warn", `hide live folder failed: ${error.message}`) });
      } catch (error) {
        log("warn", `cloud live folder on ${root} not made (${error.code || error.message}): userData used`);
        return path.join(userData || os.tmpdir(), "vault-live", id);
      }
    }
    return path.join(base, id);
  }

  /** What vault-set needs from cloud-files.js (main.js gives it through ctx). */
  function cloudHooks() {
    if (!ctx.cloudRootOf) return null;
    return {
      rootOf: (dir) => cloudRootOf(dir),
      liveDir: cloudLiveDir,
      tree: (dir) => (ctx.cloudTree ? ctx.cloudTree(dir) : Promise.resolve(null)),
      states: (paths, opts) => (ctx.cloudStates ? ctx.cloudStates(paths, opts) : Promise.resolve(new Map())),
      // GĐ3 "Kéo về máy": the video comes down first (the whole file), cancellable.
      download: (file) => (ctx.cloudDownload ? ctx.cloudDownload(file) : Promise.resolve({ ok: false, error: "no helper" })),
      cancelDownload: (file) => (ctx.cloudCancelDownload ? ctx.cloudCancelDownload(file) : false),
      setPin: (paths, pinned, opts) => (ctx.cloudSetPin ? ctx.cloudSetPin(paths, pinned, opts) : Promise.reject(new Error("no cloud pins"))),
      // GĐ4 "xem video trên mây": room for the download, is it coming down, how far (iCloud's staging copy), pin state.
      info: (file) => (ctx.cloudInfo ? ctx.cloudInfo(file) : Promise.resolve(null)),
      downloading: (file) => (ctx.cloudDownloading ? ctx.cloudDownloading(file) : false),
      progress: (file, total) => (ctx.cloudProgress ? ctx.cloudProgress(file, total) : Promise.resolve(null)),
      setPinState: (paths, pinState, opts) => (ctx.cloudSetPinState ? ctx.cloudSetPinState(paths, pinState, opts) : Promise.reject(new Error("no cloud pins")))
    };
  }

  /** iCloud Drive on this PC, for "Thêm Kho trên iCloud Drive": { provider, dir } or null. */
  async function icloudDriveRoot() {
    const roots = ctx.cloudRoots ? await Promise.resolve(ctx.cloudRoots()).catch(() => []) : [];
    const hit = roots.find((r) => /^iCloud Drive$/i.test(String(r.provider || "")) && fs.existsSync(r.dir));
    return hit ? { provider: hit.provider, dir: hit.dir } : null;
  }

  /** The first of the Kho's folders that is in a cloud sync root, or null. */
  function vaultCloudRoot(v = vault) {
    if (!v) return null;
    for (const e of v.entries || [{ dir: v.dir }]) {
      const root = cloudRootOf(e.dir);
      if (root) return root;
    }
    return null;
  }

  function blockedReason(dir, { member = false } = {}) {
    if (!dir || !path.isAbsolute(dir)) return { code: "invalid", message: "Đường dẫn không hợp lệ." };
    // iCloud: the sync app would upload the Kho's live files (lock, files being written) and could free videos from
    // this PC behind the Kho's back. GĐ2: iCloud Drive only as one drive of the Kho (vault-set "cloud"), never the
    // Kho chính, never another provider (not measured).
    const cloud = cloudRootOf(dir);
    if (cloud && !member) return { code: "cloud", message: `Kho chính không đặt được trong ${cloud.provider}. Thêm ${cloud.provider} làm một ổ của Kho trong Cài đặt › Kho trên từng ổ.` };
    if (cloud && !/^iCloud Drive$/i.test(String(cloud.provider))) return { code: "cloud", message: `Kho trên ${cloud.provider} chưa có: hiện chỉ dùng được iCloud Drive.` };
    for (const protectedDir of (ctx.protectedDirs ? ctx.protectedDirs() : []).filter(Boolean)) {
      if (store.samePath(dir, protectedDir) || store.isInside(dir, protectedDir)) {
        return { code: "system", message: "Không thể đặt Kho trong thư mục hệ thống hoặc thư mục của ViSUBLY." };
      }
    }
    return null;
  }

  /** What happens if the user picks dir (see the plan: same / open existing / create, options when data exists). */
  async function planFolder(chosen) {
    const resolved = await store.resolveVaultFolder(chosen);
    const dir = resolved.dir;
    const plan = {
      chosen: path.resolve(chosen),
      dir,
      subfolder: resolved.subfolder,
      kind: resolved.kind,
      blocked: blockedReason(dir) || blockedReason(path.resolve(chosen)),
      warnings: [],
      existing: resolved.kind === "existing" ? resolved.inspection.vault : null,
      current: null,
      free: await freeFor(dir),
      sameVolume: false,
      options: {}
    };
    const currentDir = vault ? vault.dir : settings().vaultDir;
    if (vault && status === "ready") {
      const stats = await vaultStats(true);
      plan.current = { dir: vault.dir, id: vault.id, hasLock: vault.hasLock, ...stats, available: true };
    } else if (currentDir) {
      plan.current = { dir: currentDir, available: false, count: 0, bytes: 0, largest: 0 };
    }
    if (!plan.blocked && resolved.kind === "invalid") plan.blocked = { code: "invalid", message: "Không dùng được thư mục này." };
    if (!plan.blocked && !resolved.inspection.writable && resolved.kind !== "existing") {
      plan.blocked = { code: "not-writable", message: "Không ghi được vào thư mục này." };
    }
    if (!plan.blocked && resolved.kind === "existing" && !resolved.inspection.writable) {
      plan.blocked = { code: "not-writable", message: "Kho ở thư mục này không ghi được (ổ chỉ đọc?)." };
    }
    if (!plan.blocked && plan.existing && plan.existing.error) {
      plan.blocked = { code: plan.existing.error, message: "Kho ở thư mục này bị hỏng hoặc được tạo bởi phiên bản ViSUBLY mới hơn." };
    }
    if (plan.current && plan.current.available) {
      if (store.samePath(dir, plan.current.dir)) plan.kind = "same";
      else if (vault.contains(dir)) plan.blocked = { code: "inside-vault", message: "Thư mục mới không được nằm trong Kho hiện tại." };
      else if (vault.entries.some((e) => store.isInside(e.dir, dir)) && resolved.kind === "existing") plan.blocked = { code: "nested", message: "Không thể chọn một Kho chứa Kho hiện tại." };
    }
    if (jobs.isActive()) plan.blocked = plan.blocked || { code: "busy", message: "Hãy chờ các việc trong Tiến trình xong hoặc huỷ chúng trước khi đổi thư mục Kho." };

    const volume = await volumeInfo(dir);
    plan.volume = volume;
    if (volume.driveType === "removable") plan.warnings.push({ code: "removable", message: "Đây là ổ rời (USB). Khi rút ổ, Kho sẽ không mở được." });
    if (volume.driveType === "network") plan.warnings.push({ code: "network", message: "Đây là ổ mạng: có thể chậm và mất kết nối." });
    if (volume.fs === "FAT32") plan.warnings.push({ code: "fat32", message: "Ổ này định dạng FAT32 nên không chứa được video lớn hơn 4 GB." });
    // 1.7.0: a new Kho never goes to a USB drive / memory card or a FAT32 drive (one that is already there still opens).
    const driveRule = volume.driveType === "removable" ? "Ổ rời (USB, thẻ nhớ) không dùng làm Kho." : volume.fs === "FAT32" ? "Ổ định dạng FAT32 không chứa được video lớn hơn 4 GB: không dùng làm Kho." : null;
    if (driveRule && plan.kind === "create") plan.blocked = plan.blocked || { code: "drive-type", message: driveRule };

    const current = plan.current;
    if (current && current.available && plan.kind !== "same") {
      plan.sameVolume = await store.sameVolume(current.dir, dir);
      const hasData = current.count > 0;
      if (plan.kind === "create") {
        const moveBlocked = vault && vault.entries.length > 1
          ? "Kho đang nằm trên nhiều ổ: hãy chuyển từng video, thư mục sang ổ khác."
          : volume.fs === "FAT32" && current.largest > FAT32_MAX
          ? "Kho có video lớn hơn 4 GB, ổ FAT32 không chứa được."
          : !plan.sameVolume && plan.free && plan.free.free < current.bytes + DEFAULT_RESERVE
            ? `Cần ${formatBytes(current.bytes)} (cộng ${formatBytes(DEFAULT_RESERVE)} dự phòng), ổ mới chỉ còn ${formatBytes(plan.free.free)}.`
            : null;
        plan.options.move = { allowed: !moveBlocked, reason: moveBlocked, needBytes: plan.sameVolume ? 0 : current.bytes };
        if (hasData) plan.options.newVault = { allowed: true };
        else plan.options.create = { allowed: true };
      } else if (plan.kind === "existing") {
        plan.options.open = { allowed: true };
      }
    } else if (plan.kind === "create") {
      plan.options.create = { allowed: true };
    } else if (plan.kind === "existing") {
      plan.options.open = { allowed: true };
    }
    return plan;
  }

  async function setFolder({ dir, mode }) {
    const plan = await planFolder(dir);
    if (plan.blocked) throw vaultError(plan.blocked.code, plan.blocked.message);
    if (plan.kind === "same") return { plan };
    if (mode === "open") {
      if (plan.kind !== "existing") throw vaultError("not-vault", "Thư mục này chưa có Kho.");
      await switchTo(plan.dir);
      return { plan };
    }
    if (mode === "create" || mode === "new") {
      if (plan.kind !== "create") throw vaultError("exists", "Thư mục này đã có một Kho.");
      const old = vault;
      const oldEmptyPlain = old && plan.current && plan.current.available && plan.current.count === 0 && !old.hasLock;
      await store.Vault.create(plan.dir);
      await switchTo(plan.dir, { forgetOld: Boolean(oldEmptyPlain) });
      if (oldEmptyPlain) await store.removeVaultData(old.dir).catch(() => {});
      return { plan };
    }
    if (mode === "move") {
      if (!plan.options.move || !plan.options.move.allowed) throw vaultError("move-blocked", (plan.options.move && plan.options.move.reason) || "Không chuyển được Kho sang thư mục này.");
      const [jobId] = jobs.enqueueMove({ targetDir: plan.dir });
      return { plan, jobId };
    }
    throw vaultError("bad-mode", "Lựa chọn không hợp lệ.");
  }

  // ---- lock / unlock ----------------------------------------------------------------------------------

  function requireVault() {
    if (!vault || status !== "ready") throw vaultError("no-vault", status === "unconfigured" ? "Chưa chọn thư mục Kho." : (statusError && statusError.message) || "Không mở được Kho.");
    return vault;
  }

  function requireOpen() {
    const v = requireVault();
    v.requireUnlocked();
    if (jobs.hasMove()) throw vaultError("busy", "Kho đang được chuyển sang thư mục khác.");
    return v;
  }

  // "Máy ngủ vẫn chạy tiếp" (16/12, on by default): Windows sleeping with Kho work only locks the screens, like Win+L.
  // The keys stay in memory for that work, which goes on after the wake without the PIN; they go once it is done
  // (finishHeldLockIfDone). Off: a sleep wipes the keys and the work waits for the PIN ("Nén tiếp" keeps its part).
  const sleepKeepsWork = () => settings().vaultSleepKeepsWork !== false;

  function doLock(reason) {
    if (dropPending()) send("vault:codeExpired", {});
    dropEnrol();
    if (!vault || !vault.hasLock) return;
    if (vault.isLocked) {
      // Screens already locked with the keys kept for jobs: going to sleep keeps them ("Máy ngủ vẫn chạy tiếp"), or
      // wipes them now when that is off (the encodes go on from their part after the PIN).
      if (keyHeld && reason === "suspend" && sleepKeepsWork()) {
        log("info", "the PC sleeps: the vault stays screen-locked, its work goes on after the wake");
      } else if (keyHeld && reason === "suspend") {
        keyHeld = false;
        graceDownloads = new Set();
        clearInterval(heldTimer);
        heldTimer = null;
        sealResumeKeysBeforeLock();
        vault.lock();
        jobs.onLocked();
        broadcast();
      }
      return;
    }
    const pendingDl = pendingVaultDownloads();
    // Sleep keeps the keys for the work only with "Máy ngủ vẫn chạy tiếp"; without it they go at once, as before.
    const hold = (reason !== "suspend" || sleepKeepsWork()) && (jobs.hasKeyWork() || (!jobs.paused && pendingDl.length > 0));
    if (hold && reason === "suspend") log("info", "the PC sleeps: the vault locks its screens, its work goes on after the wake");
    if (hold) {
      graceDownloads = new Set(pendingDl);
      keyHeld = true;
      vault.lockUi();
    } else {
      keyHeld = false;
      graceDownloads = new Set();
      sealResumeKeysBeforeLock();
      vault.lock();
    }
    rotateMediaKey();
    session.locked();
    jobs.onLocked();
    heldStaging = "";
    sweepStagingLeftovers().catch(() => {});
    send("vault:locked", { reason, background: hold });
    logLine({ kind: "lock", where: reason === "remote" ? "iphone" : "pc", reason: String(reason || "manual") });
    broadcast();
    if (hold) {
      clearInterval(heldTimer);
      heldTimer = setInterval(finishHeldLockIfDone, 5000);
      heldTimer.unref?.();
    }
  }

  // Windows slept with work in the Kho's queue: the Kho locked for good (the keys cannot stay in memory over a
  // sleep). After the wake, when nobody is at the window (hidden in the tray, 15/12), a notification says the work
  // waits for the PIN; the encodes go on from where they were (sealResumeKeysBeforeLock).
  let sleptWithWork = false;

  function tellLockedAfterSleep() {
    if (!sleptWithWork) return;
    sleptWithWork = false;
    if (!vault || !vault.hasLock || vault.hasKey) return;
    const waiting = jobs.jobs.filter((j) => j.status === "waiting-unlock" || j.status === "queued").length + pendingVaultDownloads().length;
    if (!waiting) return;
    log("info", `the vault locked while the PC slept: ${waiting} task(s) wait for the PIN`);
    const w = ctx.getMainWindow && ctx.getMainWindow();
    if (w && !w.isDestroyed() && w.isVisible() && w.isFocused()) return; // the lock screen is in front of them
    if (!Notification || !Notification.isSupported()) return;
    try {
      const n = new Notification({
        title: "Kho riêng đã khoá khi máy ngủ",
        body: `Mở ViSUBLY và nhập PIN để chạy tiếp ${waiting} việc. Phần đã nén được giữ lại, không phải làm lại từ đầu.`,
        icon: ctx.notificationIcon
      });
      if (ctx.focusWindow) n.on("click", () => ctx.focusWindow());
      n.show();
    } catch {}
  }

  const aadResumeKeys = (keyId) => `visubly-vault:${keyId}:resume-keys`;

  /**
   * "Nén tiếp" across a full lock (Windows sleeps): the keys of the half-written encodes are sealed with the Kho's
   * meta key just before it is wiped, and opened again by unsealResumeKeys after the PIN (vault-jobs.js).
   */
  function sealResumeKeysBeforeLock() {
    if (!vault || !vault.metaKey) return;
    const key = Buffer.from(vault.metaKey); // a copy: the lock wipes the original right after
    const aad = aadResumeKeys(vault.keyId);
    try {
      jobs.sealResumeKeys((buf) => vc.seal(key, buf, aad));
    } catch (error) {
      log("warn", `could not keep the half-written encodes over the lock: ${error.message}`);
    } finally {
      vc.wipe(key);
    }
  }

  function unsealResumeKeys(sealed) {
    if (!vault || !vault.metaKey) throw new Error("locked");
    return vc.unseal(vault.metaKey, sealed, aadResumeKeys(vault.keyId));
  }

  /** The work that kept the keys after a screens-only lock is over (or gone): wipe them now. */
  function finishHeldLockIfDone() {
    if (!keyHeld) { clearInterval(heldTimer); heldTimer = null; return; }
    if (!vault || !vault.isLocked) { keyHeld = false; clearInterval(heldTimer); heldTimer = null; return; }
    const stillComing = pendingVaultDownloads().some((id) => graceDownloads.has(id));
    if (jobs.hasGraceWork() || stillComing) return;
    log("info", "the work that ran behind the lock is done: the vault's keys leave memory");
    keyHeld = false;
    graceDownloads = new Set();
    clearInterval(heldTimer);
    heldTimer = null;
    sealResumeKeysBeforeLock();
    vault.lock();
    jobs.onLocked(); // the keys are gone now: waiting half-written encodes keep only their sealed keys
    broadcast();
  }

  /**
   * Runs a PIN check through the wrong-PIN back-off. where: "pc" | "iphone" (unlock log, notices). keep: the 6-digit
   * code comes next, so a right PIN does not clear the wrong tries yet (PIN and code count together).
   */
  async function withPin(v, fn, { where = "pc", keep = false } = {}) {
    const gate = limiter.check(v.id);
    if (!gate.allowed) throw waitError(gate.waitMs);
    try {
      const result = await fn();
      if (!keep) limiter.success(v.id);
      return result;
    } catch (error) {
      if (error.code === "wrong-pin") {
        const { waitMs, failures } = limiter.fail(v.id);
        error.waitMs = waitMs;
        error.failures = failures;
        if (waitMs) error.message = `Sai mã PIN. Thử lại sau ${waitText(waitMs)}.`;
        logLine({ kind: "wrong-pin", where, waitMs });
        noticeWrong(where, "pin", failures, waitMs);
      }
      throw error;
    }
  }

  // ---- bảo mật Kho (1.11): the 6-digit code, two-step unlock, unlock log --------------------------------

  const PENDING_MS = 3 * 60 * 1000;
  const ENROL_MS = 15 * 60 * 1000;
  const RECOVERY_GRACE_MS = 15 * 60 * 1000;

  const waitText = (ms) => {
    const sec = Math.ceil(ms / 1000);
    return sec < 90 ? `${sec} giây` : `${Math.ceil(sec / 60)} phút`;
  };
  const waitError = (waitMs) => Object.assign(vaultError("wait", `Nhập sai nhiều lần. Thử lại sau ${waitText(waitMs)}.`), { waitMs });

  function logLine(entry) {
    try {
      unlockLog.add(entry);
    } catch (error) {
      log("warn", `unlock log: ${error.message}`);
    }
  }

  /** Windows notification for wrong tries from the iPhone (on the PC the person typing sees the screen). */
  function noticeWrong(where, what, failures, waitMs) {
    if (where !== "iphone" || settings().vaultNotifyWrong === false || !Notification) return;
    const now = Date.now();
    if (now - lastWrongNotice < 60000 && !waitMs) return;
    lastWrongNotice = now;
    const time = new Date(now).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
    const title = what === "code" ? "Có người nhập sai mã 6 số của Kho riêng" : "Có người nhập sai mã PIN Kho riêng";
    const body = `${failures} lần từ iPhone lúc ${time}. Kho vẫn khoá${waitMs ? `, phải chờ ${waitText(waitMs)} mới thử tiếp được.` : "."}`;
    try { new Notification({ title, body, icon: ctx.notificationIcon }).show(); } catch {}
  }

  /** Forgets the key of a PIN still waiting for its code. True when there was one. */
  function dropPending() {
    clearTimeout(pendingTimer);
    pendingTimer = null;
    if (!pendingUnlock) return false;
    vc.wipe(pendingUnlock.mk);
    pendingUnlock = null;
    return true;
  }

  function holdPending(v, mk, via) {
    dropPending();
    pendingUnlock = { mk, via, vaultId: v.id, at: Date.now() };
    pendingTimer = setTimeout(() => {
      if (!dropPending()) return;
      send("vault:codeExpired", {});
      broadcast();
    }, PENDING_MS);
    pendingTimer.unref?.();
  }

  function dropEnrol() {
    if (totpEnrol) vc.wipe(totpEnrol.secret);
    totpEnrol = null;
  }

  const clockMessage = (driftMin) => `Mã khớp với giờ lệch ${Math.abs(driftMin)} phút: đồng hồ của máy này hoặc của điện thoại đang chạy sai. Bật "Đặt giờ tự động" trong Cài đặt Windows rồi nhập lại.`;

  /**
   * The 6-digit code against the Kho's secret (opened with mk, default the key in memory). Wrong codes count with
   * wrong PINs; a code from a clock a few minutes off or one used already does not count (it took a real code).
   */
  function checkCode(v, code, mk, where = "pc") {
    const gate = limiter.check(v.id);
    if (!gate.allowed) throw waitError(gate.waitMs);
    const secret = v.openTotp(mk || undefined);
    let r;
    try {
      r = totp.verifyTotp(secret, code, { lastStep: totpGate.lastStep });
    } finally {
      vc.wipe(secret);
    }
    if (r.ok) {
      totpGate.passed(r.step);
      limiter.success(v.id);
      return r;
    }
    if (r.reason === "format") throw vaultError("bad-code", "Mã gồm đúng 6 chữ số.");
    if (r.reason === "clock") {
      logLine({ kind: "wrong-code", where, clock: true });
      throw Object.assign(vaultError("clock", clockMessage(r.driftMin)), { driftMin: r.driftMin });
    }
    if (r.reason === "used") throw vaultError("code-used", "Mã này vừa dùng rồi. Chờ mã mới trên điện thoại rồi nhập.");
    const { waitMs, failures } = limiter.fail(v.id);
    logLine({ kind: "wrong-code", where, waitMs });
    noticeWrong(where, "code", failures, waitMs);
    const message = `Mã không đúng hoặc đã hết hạn. ${waitMs ? `Thử lại sau ${waitText(waitMs)}.` : "Chờ mã mới trên điện thoại rồi nhập lại."}`;
    throw Object.assign(vaultError("wrong-code", message), { waitMs, failures });
  }

  /** Opens the Kho with a key unwrapped by the PIN (and checked by the code when it was asked). */
  async function openWithKey(v, mk, { via = "pc", method = "pin" } = {}) {
    try {
      await v.unlockWithKey(mk);
    } catch (error) {
      vc.wipe(mk);
      throw error;
    }
    limiter.success(v.id);
    logLine({ kind: "ok", where: via, method });
    afterUnlock();
    await broadcast();
  }

  /**
   * Sensitive actions (đổi khoá, xuất video ra ngoài…): a fresh 6-digit code when it is on, even right after an
   * unlock; else the PIN. A Kho without a lock asks nothing.
   */
  async function stepUp(v, { pin, code } = {}) {
    if (!v.hasLock) return;
    if (v.hasTotp) {
      v.requireKey();
      checkCode(v, code, null, "pc");
      return;
    }
    await withPin(v, () => v.verifyPin(pin, device()));
  }

  function afterUnlock() {
    keyHeld = false;
    graceDownloads = new Set();
    clearInterval(heldTimer);
    heldTimer = null;
    rotateMediaKey();
    session.unlocked();
    jobs.onUnlocked(unsealResumeKeys);
    statsCache = null;
    loadKnownLists();
    maybeRestoreQueue().catch((error) => log("warn", `vault queue restore failed: ${error.message}`));
  }

  // ---- import helpers ---------------------------------------------------------------------------------

  function decodeSub(buffer) {
    return ctx.decodeSubtitle ? ctx.decodeSubtitle(buffer) : buffer.toString("utf8");
  }

  /** Dropped / picked paths -> the subtitle files among them: { files: [{ path, name, size }], skipped }. */
  async function inspectSubtitles(paths) {
    const files = [];
    let skipped = 0;
    for (const raw of Array.isArray(paths) ? paths : []) {
      const p = typeof raw === "string" && path.isAbsolute(raw) ? path.resolve(raw) : "";
      const stat = p && SUBTITLE_EXTS.has(path.extname(p).toLowerCase()) ? await fs.promises.stat(p).catch(() => null) : null;
      if (!stat || !stat.isFile() || !stat.size || stat.size > MAX_SUBTITLE_BYTES) {
        skipped += 1;
        continue;
      }
      if (!files.some((f) => store.samePath(f.path, p))) files.push({ path: p, name: path.basename(p), size: stat.size });
    }
    return { files, skipped };
  }

  /** A subtitle file -> { buffer, name, ext } to store; ASS / SSA are turned into SRT (the players read SRT / VTT). */
  async function readSubtitleSource(raw) {
    const p = typeof raw === "string" && path.isAbsolute(raw) ? path.resolve(raw) : "";
    const ext = path.extname(p).toLowerCase();
    const name = path.basename(p);
    if (!p || !SUBTITLE_EXTS.has(ext)) throw vaultError("bad-subtitle", "Chỉ nhận phụ đề SRT, VTT, ASS hoặc SSA.");
    const stat = await fs.promises.stat(p).catch(() => null);
    if (!stat || !stat.isFile()) throw vaultError("not-found", `Không thấy file ${name}.`);
    if (stat.size > MAX_SUBTITLE_BYTES) throw vaultError("too-large", `${name} quá lớn (tối đa 20 MB).`);
    const buffer = await fs.promises.readFile(p);
    if (ext === ".srt" || ext === ".vtt") return { buffer, name, ext };
    const srt = ctx.ffmpegPath ? await encoding.convertTextSubtitle({ ffmpegPath: ctx.ffmpegPath, text: decodeSub(buffer), format: ext.slice(1) }) : null;
    if (!srt) throw vaultError("bad-subtitle", `Không đọc được phụ đề ${name}.`);
    return { buffer: srt, name: `${path.basename(p, ext)}.srt`, ext: ".srt" };
  }

  function subtitleMatches(videoPath, subPath) {
    const videoStem = path.basename(videoPath, path.extname(videoPath)).toLowerCase();
    const subStem = path.basename(subPath, path.extname(subPath)).toLowerCase();
    return subStem === videoStem || subStem.startsWith(`${videoStem}.`) || subStem.startsWith(`${videoStem} `) || subStem.startsWith(`${videoStem}_`);
  }

  async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    async function worker() {
      while (next < items.length) {
        const index = next;
        next += 1;
        out[index] = await fn(items[index], index);
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
  }

  async function prepareImport({ paths = [], group = "" } = {}) {
    const v = requireOpen();
    const candidates = [];
    const droppedSubs = [];
    let skipped = 0;
    let truncated = false;
    for (const raw of paths) {
      const p = path.resolve(String(raw || ""));
      let stat;
      try {
        stat = await fs.promises.stat(p);
      } catch {
        skipped += 1;
        continue;
      }
      if (stat.isDirectory()) {
        if (store.isVaultFolderSync(p) || v.contains(p)) {
          skipped += 1;
          continue;
        }
        const scan = await ctx.scanVideoFolder(p);
        for (const video of scan.videos || []) {
          candidates.push({ path: video.path, group: group || scan.name || "", source: p, subtitles: video.subtitlePath ? [video.subtitlePath] : [] });
        }
        if (scan.truncated) truncated = true;
      } else if (VIDEO_EXTS.has(path.extname(p).toLowerCase())) {
        candidates.push({ path: p, group, source: "", subtitles: [] });
      } else if (SUBTITLE_EXTS.has(path.extname(p).toLowerCase())) {
        droppedSubs.push(p);
      } else {
        skipped += 1;
      }
    }
    const seen = new Set();
    const unique = [];
    for (const c of candidates) {
      const key = c.path.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(c);
    }
    if (unique.length > MAX_IMPORT_FILES) {
      unique.length = MAX_IMPORT_FILES;
      truncated = true;
    }
    // Subtitles whose name matches no video: with a single video they are its own; otherwise the dialog lists them
    // under "Phụ đề chưa gắn" to be given to a video by hand (they used to be left out).
    const unmatched = [];
    for (const sub of droppedSubs) {
      const owner = unique.find((c) => subtitleMatches(c.path, sub)) || (unique.length === 1 ? unique[0] : null);
      if (owner) {
        if (!owner.subtitles.some((s) => store.samePath(s, sub))) owner.subtitles.push(sub);
      } else if (!unmatched.some((s) => store.samePath(s, sub))) {
        unmatched.push(sub);
      }
    }
    const existing = new Map();
    for (const item of await v.listItems()) if (item.quick) existing.set(item.quick, item.title);
    const encrypted = v.hasLock;
    // Kho trên nhiều ổ: the drive each file goes to by the rule (Cài đặt › Video mới vào Kho ở ổ nào); the dialog
    // changes it per folder / per video. The drive of a source is looked up once per drive letter.
    const multi = Boolean(v.isVaultSet && v.entries.length > 1);
    const drives = multi ? await v.drivesInfo() : null;
    const onDrive = new Map();
    const rule = settings().vaultTargetRule || "same";
    const suggest = async (file, size) => {
      const root = path.parse(file).root.toUpperCase();
      if (!onDrive.has(root)) onDrive.set(root, await v.memberOnDriveOf(file));
      const picked = await v.pickTarget({ source: file, need: size, reserve: DEFAULT_RESERVE, rule, info: drives, here: onDrive.get(root) });
      return { memberId: picked.memberId, reason: picked.reason };
    };
    // iCloud Drive / OneDrive files only on the cloud: no ffprobe, gap scan or fingerprint here (each would download
    // the whole file just to list it). The import itself downloads them when it reads them.
    let cloudStates = new Map();
    if (ctx.cloudStates) {
      try {
        cloudStates = await ctx.cloudStates(unique.map((c) => c.path));
      } catch (error) {
        log("warn", `import: cloud states failed: ${error.message}`);
      }
    }
    const files = await mapLimit(unique, 4, async (c) => {
      // source: the dropped folder ("" = a file picked on its own), so the dialog can group rows by where they came from.
      const entry = { path: c.path, name: path.basename(c.path), title: path.basename(c.path, path.extname(c.path)), group: c.group, source: c.source || "", subtitles: c.subtitles, size: 0 };
      try {
        const stat = await fs.promises.stat(c.path);
        entry.size = stat.size;
        if (v.contains(c.path)) return { ...entry, error: { code: "inside-vault", message: "Đã nằm trong thư mục Kho." } };
        if (!entry.subtitles.length && ctx.findSubtitle) {
          const sub = await ctx.findSubtitle(c.path).catch(() => null);
          if (sub) entry.subtitles = [sub];
        }
        const cs = cloudStates.get(c.path);
        const remote = Boolean(cs && cs.cloudOnly);
        if (remote) {
          const root = cloudRootOf(c.path);
          entry.cloud = { provider: root ? root.provider : "đám mây", only: true };
        }
        const info = remote ? null : await probeMedia(c.path);
        if (info) {
          Object.assign(entry, {
            duration: info.duration,
            width: info.width,
            height: info.height,
            videoCodec: info.videoCodec,
            tenBit: /10|12/.test(info.pixFmt || ""),
            hdr: ["smpte2084", "arib-std-b67"].includes(info.colorTransfer),
            fps: Math.round((info.fps || 0) * 100) / 100,
            audio: (info.audio || []).map((x) => x.codec),
            embeddedSubtitles: (info.subtitles || []).length
          });
        }
        if (info && info.error === "no-video") return { ...entry, error: { code: "not-video", message: "Không có hình video." } };
        // Holes (segments the server never sent): instant for MP4; anything else the dialog asks vault:scanGaps for.
        if (info) {
          const report = await gapScan(c.path, info, null, { packets: false });
          if (report) entry.gaps = gapSummary(report);
          else if (mediaGaps.suspect(info)) entry.gaps = { pending: true };
        }
        const quick = remote ? "" : await quickFingerprint(c.path, stat.size);
        if (quick && existing.has(quick)) entry.duplicateOf = existing.get(quick);
        if (multi) {
          entry.suggest = await suggest(c.path, stat.size);
          // onMember: the drive of this Kho on the same disk as the file ("" = none): storing there is a rename.
          const on = onDrive.get(path.parse(c.path).root.toUpperCase());
          entry.onMember = on ? on.id : "";
          entry.sameVolume = Boolean(on && on.id === entry.suggest.memberId);
        } else {
          entry.sameVolume = await store.sameVolume(c.path, v.dir);
        }
        entry.subtitles = entry.subtitles.map((s) => ({ path: s, name: path.basename(s) }));
        return entry;
      } catch (error) {
        return { ...entry, error: { code: "unreadable", message: "Không đọc được file." } };
      }
    });
    return {
      files,
      skipped,
      unmatchedSubtitles: unmatched.length,
      unmatched: unmatched.map((p) => ({ path: p, name: path.basename(p) })),
      truncated,
      encrypted,
      free: await freeFor(v.dir),
      reserveBytes: DEFAULT_RESERVE,
      // Kho trên nhiều ổ: [{ id, dir, root, primary, present, failing, free }] for the dialog's "Ổ" column and totals.
      // A cloud drive takes no new video (GĐ2): not offered in the dialog.
      drives: (drives || []).filter((d) => !d.cloud),
      targetRule: rule
    };
  }

  // ---- hover preview sources -------------------------------------------------------------------------

  /**
   * What FFmpeg reads to make a preview of an item already in the vault: the file itself when plain; for an
   * encrypted item a loopback-only HTTP server with a one-off token that decrypts the requested ranges on the
   * fly (FFmpeg seeks with Range requests), so no decrypted copy is written. close() stops it.
   */
  async function previewSource(id) {
    const v = requireVault();
    v.requireUnlocked();
    const meta = await v.readMeta(id);
    // mp4: the mov demuxer reads it, so FFmpeg may use its 'mfra' index to seek (vault-encode.js makePreview).
    const mp4 = /^\.(mp4|m4v|mov)$/i.test(String(meta.ext || "")) || /(^|,)(mov|mp4)(,|$)/.test(String((meta.media && meta.media.container) || ""));
    if (!meta.encrypted) return { input: path.join(v.itemDir(id), meta.video), mp4, close: async () => {} };
    const token = crypto.randomBytes(16).toString("hex");
    const server = http.createServer(async (req, res) => {
      if (req.url !== `/${token}/video` || !vault || vault !== v || !v.hasKey) {
        res.statusCode = 404;
        return res.end();
      }
      let reader = null;
      try {
        ({ reader } = await v.openVideo(id));
        const size = reader.size;
        const range = parseRange(req.headers.range, size);
        if (range === "invalid") {
          await reader.close();
          res.writeHead(416, { "Content-Range": `bytes */${size}` });
          return res.end();
        }
        const [start, end] = range || [0, size - 1];
        const headers = { "Content-Type": store.videoMime(meta.ext), "Accept-Ranges": "bytes", "Content-Length": String(Math.max(0, end - start + 1)) };
        if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
        res.writeHead(range ? 206 : 200, headers);
        if (req.method === "HEAD") {
          await reader.close();
          return res.end();
        }
        const stream = vc.readerStream(reader, start, end);
        reader = null;
        res.on("close", () => stream.destroy());
        stream.on("error", () => res.destroy());
        stream.pipe(res);
      } catch {
        if (reader) await reader.close().catch(() => {});
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      }
      return undefined;
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    return {
      input: `http://127.0.0.1:${server.address().port}/${token}/video`,
      mp4,
      close: () => new Promise((resolve) => {
        server.close(() => resolve());
        if (server.closeAllConnections) server.closeAllConnections();
      })
    };
  }

  // ---- protocol ---------------------------------------------------------------------------------------

  // Every media/thumb URL carries ?k=<mediaKey>. The key changes whenever the vault opens, locks, unlocks or
  // drops its lock, so URLs from an earlier session stop working. This matters because Chromium's renderer
  // keeps recently played media in memory per URL (~5 min) and replays it without asking this handler:
  // a fresh key = a fresh URL. (The renderer must still unload vault videos when vault:locked arrives.)
  function rotateMediaKey() {
    mediaKey = crypto.randomBytes(16).toString("hex");
    playbackViews.clear();
  }

  // Re-encoded items (and fragmented MP4 originals) reach the desktop player with a 'sidx' (vault-hls.js
  // sidxView), otherwise Chromium reads every fragment before the first frame (15 s for a 2.5 h video). Built
  // once per item from the mfra (~12 bytes per fragment) and forgotten with the media key. Progressive MP4 costs
  // one 16-byte read to rule out.
  const MP4_EXTS = new Set([".mp4", ".m4v", ".mov"]);
  function playbackView(id, reader, meta) {
    if (!meta || !((meta.media && meta.media.fragmented) || MP4_EXTS.has(String(meta.ext || "").toLowerCase()))) return Promise.resolve(null);
    const key = `${id}:${reader.size}`;
    if (!playbackViews.has(key)) {
      const pending = hls.readFragmentIndex((offset, length) => vc.readRange(reader, offset, length), reader.size)
        .then((index) => hls.sidxView(index, { fallbackDuration: meta.duration }))
        .catch((error) => {
          log("warn", `sidx view ${id}: ${error.message}`);
          return null;
        });
      playbackViews.set(key, pending);
    }
    return playbackViews.get(key);
  }

  // ---- staging copies (downloads into the vault, <vault>/.incoming) ---------------------------------------
  // "Đang chờ mã hoá": the renderer plays a staging copy through visubly-vault://staging/<job id> while its
  // import job waits or runs. Node opens files with FILE_SHARE_DELETE, so playing never blocks the job. The copy
  // being watched (heldStaging) is not deleted at the commit: it is recorded in settings.vaultStagingLeftovers
  // and deleted when the player lets it go, when the vault locks, or on the next start. Copies that could not be
  // deleted for another reason (antivirus, open elsewhere) go through the same list.
  let heldStaging = "";

  function stagingJob(id) {
    const job = jobs.list().find((j) => j.id === id);
    if (!job || job.type !== "import" || !job.options || !job.options.discardSource || !job.source) return null;
    if (!vault || !vault.isIncoming(job.source.path)) return null;
    return job;
  }

  async function addStagingLeftover(file) {
    const list = settings().vaultStagingLeftovers || [];
    if (list.some((p) => store.samePath(p, file))) return;
    await ctx.saveSettings({ vaultStagingLeftovers: [...list, file] });
  }

  /** Deletes the leftover staging copies that nothing holds any more. */
  async function sweepStagingLeftovers() {
    const list = settings().vaultStagingLeftovers || [];
    if (!list.length) return;
    const keep = [];
    for (const file of list) {
      if (heldStaging && store.samePath(heldStaging, file)) { keep.push(file); continue; }
      // Only inside a .incoming folder: the list is never a way to delete anything else.
      if (!/[\\/]\.incoming[\\/][^\\/]+$/i.test(file)) continue;
      try {
        await fs.promises.rm(file, { force: true });
      } catch (error) {
        keep.push(file);
        log("warn", `staging copy not deleted yet: ${error.code || error.message}`);
      }
    }
    if (keep.length !== list.length) await ctx.saveSettings({ vaultStagingLeftovers: keep });
  }

  async function serveStaging(request, id) {
    const job = stagingJob(id);
    if (!job) return new Response("Not found", { status: 404, headers: NO_STORE });
    const file = job.source.path;
    let stat;
    try {
      stat = await fs.promises.stat(file);
    } catch {
      return new Response("Gone", { status: 410, headers: NO_STORE });
    }
    const size = stat.size;
    const range = parseRange(request.headers.get("range"), size);
    if (range === "invalid") return new Response(null, { status: 416, headers: { ...NO_STORE, "Content-Range": `bytes */${size}` } });
    const [start, end] = range || [0, size - 1];
    const stream = fs.createReadStream(file, { start, end: Math.max(start, end) });
    stream.on("data", () => session.touch());
    const headers = {
      "Content-Type": store.videoMime(path.extname(file)),
      "Accept-Ranges": "bytes",
      "Content-Length": String(Math.max(0, end - start + 1)),
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*"
    };
    if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    return new Response(Readable.toWeb(stream), { status: range ? 206 : 200, headers });
  }

  async function handleProtocol(request) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("Bad request", { status: 400, headers: NO_STORE });
    }
    const kind = url.hostname;
    const id = decodeURIComponent(url.pathname.replace(/^\/+/, "")).split("/")[0];
    // A video that does not play says why in main.log: these answers are otherwise silent (once in the iCloud E2E, 21/12).
    const refuse = (code, text) => {
      if (kind === "media") log("info", `protocol media ${id}: ${code} ${text}`);
      return new Response(text, { status: code, headers: NO_STORE });
    };
    if (!vault || status !== "ready") return refuse(404, "Vault unavailable");
    if (vault.isLocked) return refuse(403, "Locked");
    if (jobs.hasMove()) return refuse(409, "Busy");
    if (url.searchParams.get("k") !== mediaKey) return refuse(403, "Expired link");
    if (kind === "staging") {
      session.touch();
      try {
        return await serveStaging(request, id);
      } catch (error) {
        log("warn", `protocol staging: ${error.code || ""} ${error.message}`);
        return new Response("Unavailable", { status: 500, headers: NO_STORE });
      }
    }
    if (!store.ITEM_ID_RE.test(id)) return new Response("Not found", { status: 404, headers: NO_STORE });
    session.touch();
    try {
      if (kind === "thumb") {
        const buffer = await vault.readThumb(id);
        if (!buffer) return new Response("No thumbnail", { status: 404, headers: NO_STORE });
        return new Response(buffer, { status: 200, headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
      }
      if (kind === "preview") {
        const buffer = await vault.readPreview(id);
        if (!buffer) return new Response("No preview", { status: 404, headers: NO_STORE });
        const size = buffer.length;
        const range = parseRange(request.headers.get("range"), size);
        if (range === "invalid") return new Response(null, { status: 416, headers: { ...NO_STORE, "Content-Range": `bytes */${size}` } });
        const [start, end] = range || [0, size - 1];
        const headers = { "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Content-Length": String(end - start + 1), "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" };
        if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
        return new Response(buffer.subarray(start, end + 1), { status: range ? 206 : 200, headers });
      }
      if (kind === "media") {
        const opened = await vault.openVideo(id);
        const { meta } = opened;
        let reader = opened.reader;
        try {
          const view = await playbackView(id, reader, meta);
          if (view) reader = hls.viewReader(reader, view);
        } catch (error) {
          await reader.close();
          throw error;
        }
        const size = reader.size;
        const range = parseRange(request.headers.get("range"), size);
        if (range === "invalid") {
          await reader.close();
          return new Response(null, { status: 416, headers: { ...NO_STORE, "Content-Range": `bytes */${size}` } });
        }
        const [start, end] = range || [0, size - 1];
        const stream = vc.readerStream(reader, start, end, { onData: () => session.touch() });
        const headers = {
          "Content-Type": store.videoMime(meta.ext),
          "Accept-Ranges": "bytes",
          "Content-Length": String(Math.max(0, end - start + 1)),
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*"
        };
        if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
        return new Response(Readable.toWeb(stream), { status: range ? 206 : 200, headers });
      }
    } catch (error) {
      if (error.code === "not-found") return refuse(404, "Not found");
      if (error.code === "locked") return refuse(403, "Locked");
      log("warn", `protocol ${kind} ${id}: ${error.code || ""} ${error.message}`);
      return new Response("Unavailable", { status: 500, headers: NO_STORE });
    }
    return new Response("Not found", { status: 404, headers: NO_STORE });
  }

  /** Average of the last encodes (newer ones weigh half), per encoder / profile / height: the queue estimate learns this PC. */
  // Both lanes may finish at the same moment: stat updates run one after the other so neither overwrites the other.
  let statsWrites = Promise.resolve();
  function updateEncodeStats(change) {
    statsWrites = statsWrites.then(async () => {
      const all = { ...(settings().vaultEncodeStats || {}) };
      if (change(all) === false) return;
      await ctx.saveSettings({ vaultEncodeStats: all });
    }).catch((error) => log("warn", `encode stats: ${error.message}`));
    return statsWrites;
  }

  function recordEncodeStats({ encoder, profile = "", height = 0, fps, analyzeSec } = {}) {
    if (!encoder || !(fps > 0)) return Promise.resolve();
    const key = `${encoder}|${profile}|${encodeBucket(height)}`;
    return updateEncodeStats((all) => {
      const old = all[key];
      const mix = (a, b) => (a > 0 ? a * 0.5 + b * 0.5 : b);
      all[key] = {
        ...(old || {}),
        fps: mix(old && old.fps, fps),
        analyzeSec: analyzeSec >= 0 ? mix(old && old.analyzeSec, analyzeSec) : (old ? old.analyzeSec : null),
        n: ((old && old.n) || 0) + 1
      };
    });
  }

  /** Remembers where the q search ended (clean results only: reached the target, re-encoded). */
  function recordAnalysis({ encoder, profile = "", height = 0, quality = "visual", q, keptOriginal, reachedTarget } = {}) {
    if (!encoder || keptOriginal || !reachedTarget || !Number.isInteger(q)) return Promise.resolve();
    const key = `${encoder}|${profile}|${encodeBucket(height)}`;
    const which = quality === "compact" ? "compact" : "visual";
    return updateEncodeStats((all) => {
      const old = all[key] || { fps: null, analyzeSec: null, n: 0 };
      const qs = { ...(old.qs || {}) };
      qs[which] = [...(qs[which] || []), q].slice(-QUALITY_HISTORY);
      all[key] = { ...old, qs };
    });
  }

  // ---- jobs side effects ------------------------------------------------------------------------------

  function updateProgressUi() {
    if (ctx.onJobsActivity) { try { ctx.onJobsActivity(); } catch {} } // "Khi xong tất cả" sees even very short jobs
    const summary = jobs.summary();
    const active = summary.active > 0;
    const keepAwake = active && settings().keepAwakeUntilDone !== false; // "Giữ máy chạy tới khi xong"
    if (keepAwake && blockerId === null) {
      try { blockerId = powerSaveBlocker.start("prevent-app-suspension"); } catch {}
    }
    if (!keepAwake && blockerId !== null) {
      try { powerSaveBlocker.stop(blockerId); } catch {}
      blockerId = null;
    }
    // The blocker above does not stop idle sleep on every PC: the app-wide SYSTEM keep-awake (keep-awake.js) does.
    // Only for work that can move: a paused queue or jobs waiting for the PIN do not keep the PC up all night.
    if (ctx.keepAwake) ctx.keepAwake.hold("vault", keepAwake && !jobs.paused && jobs.jobs.some((j) => j.status === "running" || j.status === "queued"));
    const w = ctx.getMainWindow();
    if (!w || w.isDestroyed() || (ctx.otherProgressActive && ctx.otherProgressActive())) return;
    try {
      if (!active) w.setProgressBar(-1);
      else if (summary.paused) w.setProgressBar(Math.max(0.01, (summary.percent || 0) / 100), { mode: "paused" });
      else w.setProgressBar(Math.max(0.01, (summary.percent || 0) / 100));
    } catch {}
  }

  // ---- Kiểm tra Kho (bảng N): the last result, kept until the next check -------------------------------------
  // <userData>/vault-check.json: { v, keyId, summary (counts and drive letters only), sealed | result }. The result
  // has video titles: sealed with the meta key when the Kho has a PIN, like the queue.
  const checkFile = path.join(ctx.userDataDir || ".", "vault-check.json");
  const aadCheck = (keyId) => `visubly-vault:${keyId}:check`;

  /** A video of a cloud drive that is not on this PC (or whose state could not be read): nothing reads it. */
  function onCloudOnly(item) {
    return Boolean(item && item.cloud && item.cloud.only !== false);
  }

  function checkSummary(result) {
    return {
      cloud: result.cloud && result.cloud.count ? { count: result.cloud.count, bytes: result.cloud.bytes || 0 } : null,
      at: result.at || 0,
      finishedAt: result.finishedAt || 0,
      total: result.total || 0,
      good: result.good || 0,
      problems: result.problems || 0,
      found: (result.drives || []).reduce((n, d) => n + (d.partial || []).length + (d.missing || []).length + ((d.orphans && (d.orphans.count || d.orphans.cleaned)) ? 1 : 0), 0),
      drives: (result.drives || []).map((d) => ({ id: d.id, letter: d.letter, count: d.count, good: d.good, bytes: d.bytes || 0, ms: d.ms || 0, skipped: Boolean(d.skipped), cloud: d.cloud ? { provider: d.cloud.provider, count: d.cloud.count || 0, sizeOff: (d.cloud.sizeOff || []).length } : null, problems: (d.partial || []).filter((p) => !p.kept && !p.done).length + (d.missing || []).filter((p) => !p.done).length + (d.orphans && d.orphans.count ? 1 : 0) + (d.cloud ? (d.cloud.sizeOff || []).length : 0) }))
    };
  }

  function readCheckFile() {
    try {
      const data = JSON.parse(fs.readFileSync(checkFile, "utf8"));
      return vault && data && data.keyId === vault.keyId ? data : null;
    } catch {
      return null;
    }
  }

  function readCheckSummary() {
    const data = readCheckFile();
    return data && data.summary ? data.summary : null;
  }

  function readCheckResult() {
    const data = readCheckFile();
    if (!data) return null;
    if (data.result) return data.result;
    if (!data.sealed || !vault.metaKey) return null;
    try {
      return JSON.parse(vc.unseal(vault.metaKey, data.sealed, aadCheck(vault.keyId)).toString("utf8"));
    } catch (error) {
      log("warn", `kept check result unreadable: ${error.message}`);
      return null;
    }
  }

  function saveCheckResult(result) {
    if (!vault || !result) return;
    const key = vault.metaKey;
    if (!key && vault.hasLock) return;
    result.problems = checkSummary(result).drives.reduce((n, d) => n + d.problems, 0);
    const data = { v: 1, keyId: vault.keyId, savedAt: Date.now(), summary: checkSummary(result), ...(key ? { sealed: vc.seal(key, Buffer.from(JSON.stringify(result), "utf8"), aadCheck(vault.keyId)) } : { result }) };
    try {
      const tmp = `${checkFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, checkFile);
    } catch (error) {
      log("warn", `could not keep the check result: ${error.message}`);
    }
    broadcast().catch(() => {});
  }

  /** "Giữ như hiện tại" from the last result: those videos are not reported again. */
  function carryKept(result) {
    const prev = readCheckResult();
    const kept = new Set((prev && prev.keptIds) || []);
    if (!result || !kept.size) return result;
    result.keptIds = [...kept];
    for (const d of result.drives || []) for (const p of d.partial || []) if (kept.has(p.id)) p.kept = true;
    return result;
  }

  /** A problem of the last result handled from the dialog (kept as it is, deleted, cleaned). */
  function markCheck(fn) {
    const result = readCheckResult();
    if (!result) return null;
    fn(result);
    saveCheckResult(result);
    return result;
  }

  // ---- Ổ sắp hỏng (bảng J / M): Windows disk health at start and every 6 h --------------------------------
  const health = new Map(); // "E:" -> { status, raw, model, size, at }
  let healthTimer = null;
  let healthNextAt = 0;
  let healthBusy = false;
  const letterOfDir = (dir) => String(path.parse(path.resolve(String(dir || ""))).root || "").slice(0, 2).toUpperCase();

  function healthOf(dir) {
    if (settings().vaultDiskHealth === false) return null;
    const h = health.get(letterOfDir(dir));
    return h ? { ...h, next: healthNextAt || 0 } : null;
  }

  /** vault-set's isFailing hook: such a drive takes no new videos. */
  function failingDir(dir) {
    const h = healthOf(dir);
    return Boolean(h && diskHealth.isFailingStatus(h.status));
  }

  function scheduleHealth(delayMs) {
    clearTimeout(healthTimer);
    healthTimer = setTimeout(checkHealthNow, Math.max(0, delayMs));
    if (healthTimer.unref) healthTimer.unref();
  }

  async function checkHealthNow() {
    clearTimeout(healthTimer);
    healthTimer = null;
    if (quitting) return;
    if (settings().vaultDiskHealth === false || !vault || status !== "ready") {
      const had = health.size > 0;
      health.clear();
      healthNextAt = 0;
      if (had) await broadcast().catch(() => {});
      return;
    }
    if (healthBusy) return;
    healthBusy = true;
    try {
      const letters = vault.present().map((e) => letterOfDir(e.dir));
      const answer = await diskHealth.queryHealth(letters);
      for (const l of letters) {
        if (answer.has(l)) health.set(l, answer.get(l));
      }
      healthNextAt = Date.now() + diskHealth.HEALTH_EVERY_MS;
      for (const [l, h] of health) if (diskHealth.isFailingStatus(h.status)) log("warn", `Windows says disk ${l} is ${h.raw}`);
      statsCache = null;
      await broadcast();
    } catch (error) {
      log("warn", `disk health check failed: ${error.message}`);
    } finally {
      healthBusy = false;
      scheduleHealth(diskHealth.HEALTH_EVERY_MS);
    }
  }


  // ---- Ổ không thấy (bảng M): each drive's list as last seen, and drives that come and go ------------------
  // <userData>/vault-lists.json: { v, keyId, members: [{ id, at, count, bytes, sealed }] }. The list of one
  // drive is sealed with the Kho's meta key (AAD per drive): titles and folders stay unreadable without it. A
  // Kho without a PIN has no meta key (its titles sit readable on the drives too): its lists are kept as they are.
  const listsFile = path.join(ctx.userDataDir || ".", "vault-lists.json");
  const aadList = (keyId, memberId) => `visubly-vault:${keyId}:list:${memberId}`;
  let listsTimer = null;
  let drivesTimer = null;
  let drivesBusy = false;
  const DRIVES_EVERY_MS = Number(ctx.drivesEveryMs) || 4000;
  const CLOUD_SETTLE_EVERY_MS = Number(ctx.cloudSettleEveryMs) || 15000;

  function loadKnownLists() {
    if (!vault || !vault.isVaultSet || vault.entries.length < 2) return;
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(listsFile, "utf8"));
    } catch {}
    if (!data || data.keyId !== vault.keyId || !Array.isArray(data.members)) return;
    const list = data.members.map((m) => {
      let items = null;
      if (m && Array.isArray(m.items) && !vault.hasLock) items = m.items;
      else if (vault.metaKey && m && m.sealed) {
        try {
          items = JSON.parse(vc.unseal(vault.metaKey, m.sealed, aadList(vault.keyId, m.id)).toString("utf8"));
        } catch (error) {
          log("warn", `kept list of a drive unreadable: ${error.message}`);
        }
      }
      return { ...m, items };
    });
    vault.loadKnown(list);
    statsCache = null;
  }

  function saveKnownListsSoon() {
    if (listsTimer || !vault || !vault.isVaultSet || !vault.knownDirty) return;
    listsTimer = setTimeout(saveKnownLists, 1500);
    if (listsTimer.unref) listsTimer.unref();
  }

  function saveKnownLists() {
    clearTimeout(listsTimer);
    listsTimer = null;
    if (!vault || !vault.isVaultSet) return;
    const key = vault.metaKey;
    if (!key && vault.hasLock) return; // locked: written again after the unlock
    try {
      const members = vault.knownLists().map((k) => ({
        id: k.id, at: k.at, count: k.count, bytes: k.bytes,
        ...(key ? { sealed: vc.seal(key, Buffer.from(JSON.stringify(k.items), "utf8"), aadList(vault.keyId, k.id)) } : { items: k.items })
      }));
      const tmp = `${listsFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, keyId: vault.keyId, savedAt: Date.now(), members }));
      fs.renameSync(tmp, listsFile);
      vault.knownDirty = false;
    } catch (error) {
      log("warn", `could not keep the drive lists: ${error.message}`);
    }
  }

  /** A drive unplugged or plugged back while the app runs: its videos fade or come back, no restart. */
  function watchDrives() {
    clearInterval(drivesTimer);
    drivesTimer = null;
    if (!vault || !vault.isVaultSet || vault.entries.length < 2) return;
    drivesTimer = setInterval(checkDrives, DRIVES_EVERY_MS);
    if (drivesTimer.unref) drivesTimer.unref();
  }

  /**
   * Kho trên iCloud GĐ3: videos pushed up whose upload is confirmed now are freed on this PC and their old copy is
   * deleted (VaultSet.settleCloudMoves), also when no job waits for them any more (a quit, "Dừng").
   */
  let cloudSettleAt = 0;
  async function settleCloud() {
    if (!vault || !vault.settleCloudMoves || !vault.cloudPendingIds) return;
    if (!vault.cloudPendingIds().size && !(vault.cloudViewIds && vault.cloudViewIds().size)) return;
    if (Date.now() - cloudSettleAt < CLOUD_SETTLE_EVERY_MS) return;
    cloudSettleAt = Date.now();
    const r = await vault.settleCloudMoves();
    const views = (r.views || []).length;
    if (views) log("info", `cloud: ${views} watched video(s) freed here`);
    if (!r.done.length && !views) return;
    if (r.done.length) log("info", `cloud: ${r.done.length} pushed video(s) up on the cloud, freed here`);
    statsCache = null;
    await broadcast();
  }

  async function checkDrives() {
    if (drivesBusy || quitting || !vault || status !== "ready" || !vault.refreshPresence) return;
    drivesBusy = true;
    try {
      await settleCloud().catch((error) => log("warn", `cloud settle failed: ${error.message}`));
      const { back, gone } = await vault.refreshPresence();
      if (!back.length && !gone.length) return;
      for (const id of back) {
        const e = vault.entries.find((x) => x.id === id);
        if (e) hideVaultFolder(e.dir, { shallow: Boolean(e.cloud), onError: (error) => log("warn", `hide folder failed: ${error.message}`) });
      }
      log("info", `vault drives: ${back.length} back, ${gone.length} away`);
      if (back.length) scheduleHealth(1000);
      statsCache = null;
      await broadcast();
    } catch (error) {
      log("warn", `drive check failed: ${error.message}`);
    } finally {
      drivesBusy = false;
    }
  }

  // ---- "Đã nhớ hàng đợi" (bảng L): the queue across a restart ---------------------------------------------
  // <userData>/vault-queue.json: { v, keyId, savedAt, jobs } or, for a Kho with a lock, { v, keyId, savedAt, sealed }
  // (titles, folder names and paths stay unreadable without the PIN; the queue then waits for the unlock).
  const queueFile = path.join(ctx.userDataDir || ".", "vault-queue.json");
  // Another Kho opened while vault-queue.json held the queue of the one before (its drive was away, "Chọn thư mục
  // khác"): that queue is moved to vault-queue-<keyId>.json and read back when its Kho opens again; before 16/12 it
  // was deleted, and with it that Kho's half-done encodes (QA-06).
  const asideQueueFile = (keyId) => path.join(ctx.userDataDir || ".", `vault-queue-${String(keyId || "").replace(/[^0-9A-Za-z_-]/g, "").slice(0, 80)}.json`);
  let queueFileChecked = ""; // keyId for which vault-queue.json was found to be its own (or free)

  function setOtherQueueAside() {
    if (queueFileChecked === vault.keyId) return;
    let kept = null;
    try { kept = JSON.parse(fs.readFileSync(queueFile, "utf8")); } catch {}
    if (kept && kept.keyId && kept.keyId !== vault.keyId) {
      try {
        fs.renameSync(queueFile, asideQueueFile(kept.keyId));
        log("info", "kept queue of another Kho set aside until it opens again");
      } catch (error) {
        log("warn", `could not set the other Kho's queue aside: ${error.message}`);
        return; // never written over: tried again at the next save
      }
    }
    queueFileChecked = vault.keyId;
  }
  let queueSig = "";
  let queueTimer = null;
  let restoredFor = ""; // keyId whose kept queue was looked at
  let restoredInfo = null; // the banner: { at, count, restarted: [names], waited }
  let waitedForPin = false; // the Kho opened locked: the kept queue waited for the PIN
  let haltedMoves = null; // [{ name, to, toLetter, moved, total, items: [{ id, title }], cleanedBytes }] (bảng O "Mở lại app")

  /** A move between drives ended: "…rồi gỡ" drops the old drive from the Kho once it holds no video. */
  function afterMoveDrive(job) {
    statsCache = null;
    const drop = job.options && job.options.removeAfter;
    if (!drop || job.failedCount) return;
    setTimeout(async () => {
      try {
        if (!vault || status !== "ready" || !vault.hasMember(drop)) return;
        const st = await vault.stats();
        const m = st.members.find((x) => x.id === drop);
        if (!m || m.count > 0) return;
        await vault.removeMember(drop, { forget: false });
        await rememberMembers(vault);
        vault.knownDirty = true;
        saveKnownListsSoon();
        watchDrives();
        log("info", `drive removed from the vault after its videos moved: ${drop}`);
      } catch (error) {
        log("warn", `could not remove the drive after the move: ${error.message}`);
      }
      await broadcast().catch(() => {});
    }, 800);
  }
  const aadQueue = (keyId) => `visubly-vault:${keyId}:queue`;

  // live: the job ids (random, nothing readable) still to do. With the keys gone (Kho locked) the sealed list
  // cannot be rewritten, but a job that ends meanwhile still drops out of live and is not done twice.
  function queueBody() {
    if (!vault || status !== "ready") return null;
    const list = jobs.snapshot();
    if (!list.length) return { empty: true };
    const sig = JSON.stringify(list);
    if (sig === queueSig) return { same: true };
    const plain = { v: 1, keyId: vault.keyId, savedAt: Date.now(), live: list.map((d) => d.qid) };
    if (!vault.hasLock) return { ...plain, jobs: list, sig };
    if (!vault.hasKey) return { trim: plain.live, sig };
    return { ...plain, sealed: vc.seal(vault.metaKey, Buffer.from(sig, "utf8"), aadQueue(vault.keyId)), sig };
  }

  function saveQueueNow() {
    clearTimeout(queueTimer);
    queueTimer = null;
    if (restoredFor !== (vault && vault.keyId)) return; // the kept queue of this Kho was not read back yet
    const body = queueBody();
    if (!body) return;
    setOtherQueueAside();
    if (queueFileChecked !== vault.keyId) return;
    try {
      if (body.empty) {
        queueSig = "";
        fs.rmSync(queueFile, { force: true });
        fs.rmSync(asideQueueFile(vault.keyId), { force: true });
        return;
      }
      if (body.same) return;
      let { sig, trim, ...data } = body;
      if (trim) {
        let kept = null;
        try { kept = JSON.parse(fs.readFileSync(queueFile, "utf8")); } catch {}
        if (!kept || !kept.sealed || kept.keyId !== vault.keyId) return;
        const live = (Array.isArray(kept.live) ? kept.live : []).filter((id) => trim.includes(id));
        if (live.length === (kept.live || []).length) return;
        data = { ...kept, live };
      }
      const tmp = `${queueFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, queueFile);
      queueSig = sig;
      // Read back from its set-aside file (QA-06): the main file holds it from now on.
      if (!trim) fs.rmSync(asideQueueFile(vault.keyId), { force: true });
    } catch (error) {
      log("warn", `could not keep the vault queue: ${error.message}`);
    }
  }

  function scheduleQueueSave() {
    if (quitting || queueTimer) return;
    queueTimer = setTimeout(saveQueueNow, 600);
    if (queueTimer.unref) queueTimer.unref();
  }

  /**
   * "Nén tiếp": the half-written encodes in each drive's .resume folder that no job refers to any more (the queue
   * was read back, or there was none) are deleted. Only once the kept queue was read: before the PIN it waits.
   */
  async function cleanResumeFiles() {
    if (!vault) return;
    const used = new Set();
    for (const j of jobs.jobs) {
      const r = j.resume;
      if (!r) continue;
      for (const file of [r.file, r.prev && r.prev.file]) if (file) used.add(path.resolve(file).toLowerCase());
    }
    const dirs = vault.entries ? vault.entries.filter((e) => e.vault).map((e) => e.dir) : [vault.dir];
    let removed = 0;
    for (const dir of dirs) {
      const folder = path.join(dir, store.RESUME_DIR);
      let names = [];
      try {
        names = await fs.promises.readdir(folder);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!/^[0-9a-f]{32}\.(vsv|mp4)$/.test(name) || used.has(path.resolve(folder, name).toLowerCase())) continue;
        await fs.promises.rm(path.join(folder, name), { force: true }).then(() => { removed += 1; }, () => {});
      }
      await fs.promises.rmdir(folder).catch(() => {}); // only when empty
    }
    if (removed) log("info", `half-written encodes no job needs any more: ${removed} deleted`);
  }

  /** After open / unlock: the queue kept at the last quit comes back in its old order (once per Kho). */
  async function maybeRestoreQueue() {
    if (!vault || status !== "ready" || restoredFor === vault.keyId) return;
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(queueFile, "utf8"));
    } catch {}
    if (!data || data.keyId !== vault.keyId) {
      // This Kho's queue may have been set aside while another Kho was open.
      try {
        const aside = JSON.parse(fs.readFileSync(asideQueueFile(vault.keyId), "utf8"));
        if (aside && aside.keyId === vault.keyId) data = aside;
      } catch {}
    }
    if (!data || data.keyId !== vault.keyId) {
      restoredFor = vault.keyId;
      await cleanResumeFiles();
      return;
    }
    let list = data.jobs;
    if (data.sealed) {
      if (!vault.hasKey) return; // waits for the PIN
      try {
        list = JSON.parse(vc.unseal(vault.metaKey, data.sealed, aadQueue(vault.keyId)).toString("utf8"));
      } catch (error) {
        log("warn", `kept vault queue unreadable: ${error.message}`);
        list = [];
      }
    }
    restoredFor = vault.keyId;
    if (Array.isArray(list) && Array.isArray(data.live)) list = list.filter((d) => d && data.live.includes(d.qid));
    if (!Array.isArray(list) || !list.length) {
      await cleanResumeFiles();
      return;
    }
    // Half-written exports of a job that was running: decrypted bytes, deleted before it starts again.
    for (const d of list) if (d && d.interrupted && Array.isArray(d.partPaths)) for (const p of d.partPaths) if (typeof p === "string" && /\.part$/.test(p)) fs.rmSync(p, { force: true });
    const ids = jobs.restore(list);
    await cleanResumeFiles();
    // A move between drives cut off by the quit: asked again ("Chuyển tiếp"), never resumed on its own (bảng O).
    const moves = list
      .filter((d) => d && d.type === "move-drive" && Array.isArray(d.items) && d.items.length && d.options && vault.hasMember(d.options.to))
      .map((d) => ({
        name: String(d.name || ""),
        to: d.options.to,
        toLetter: vault.letterOf(d.options.to) || d.options.toLetter || "",
        moved: Number(d.moved) || 0,
        total: Number(d.total) || d.items.length,
        items: d.items.filter((it) => it && store.ITEM_ID_RE.test(String(it.id)) && vault.memberIdOfItem(it.id) && vault.memberIdOfItem(it.id) !== d.options.to).map((it) => ({ id: it.id, title: String(it.title || "") })),
        cleanedBytes: (vault.lastCleanup && vault.lastCleanup.movedBytes) || 0
      }))
      .filter((m) => m.items.length);
    if (moves.length) haltedMoves = moves;
    if (!ids.length) {
      if (moves.length) broadcast().catch(() => {});
      return;
    }
    restoredInfo = {
      at: Number(data.savedAt) || 0,
      count: ids.length,
      restarted: list.filter((d) => d && d.interrupted && d.type !== "move-drive" && !(d.resume && d.resume.file)).map((d) => String(d.name || "")).filter(Boolean).slice(0, 5),
      // "Nén tiếp": encodes that go on where they stopped (the job's card says from where)
      continued: list.filter((d) => d && d.interrupted && d.resume && d.resume.file).map((d) => String(d.name || "")).filter(Boolean).slice(0, 5),
      waited: Boolean(data.sealed && waitedForPin)
    };
    log("info", `vault queue restored: ${ids.length} job(s)`);
    broadcast().catch(() => {});
  }

  let lastPaused = null;
  jobs.on("update", (list) => {
    scheduleQueueSave();
    if (keyHeld) finishHeldLockIfDone();
    send("vault:jobs", list);
    updateProgressUi();
    reportDownloadJobs(list);
    // "Tạm dừng / Tiếp tục" only flips the queue's paused flag (no job changes status) and the renderer reads that
    // flag from the vault state: send the state too, or the buttons only update after switching screens.
    const paused = Boolean(jobs.paused);
    if (lastPaused !== null && paused !== lastPaused) publicState().then((st) => send("vault:state", st)).catch(() => {});
    lastPaused = paused;
  });

  // ---- downloads straight into the vault (main.js) ----------------------------------------------------
  // A download marked "Lưu thẳng vào Kho riêng" lands in <vault>/.incoming/<download id>.mp4 (same drive,
  // hidden, no readable name). When it finishes, main.js calls importDownload(): an import job with
  // discardSource takes it in (deleted for good afterwards). main.js hears back through
  // ctx.onDownloadImport(downloadId, { jobId, status, error, path, title, itemId }) on every status change
  // (queued | running | waiting-unlock | done | error | cancelled). A failed / cancelled job is dropped from the
  // vault list: main.js moves the file to the download folder and shows the error in "Tải xuống".
  const downloadJobs = new Map(); // jobId -> { downloadId, status, path, title }
  const FINAL_JOB = new Set(["done", "error", "cancelled"]);
  // Quitting cancels every queued job; those downloads are not failures: main.js keeps their rows as they are
  // and hands them over again on the next start (resumeVaultHandoffs), so the file stays in .incoming.
  let quitting = false;

  function reportDownloadJobs(list) {
    if (!downloadJobs.size || quitting) return;
    for (const job of list) {
      const tracked = downloadJobs.get(job.id);
      if (!tracked || tracked.status === job.status) continue;
      tracked.status = job.status;
      const info = { jobId: job.id, status: job.status, error: (job.error && job.error.message) || "", path: tracked.path, title: tracked.title, itemId: (job.result && job.result.itemId) || "" };
      if (FINAL_JOB.has(job.status)) {
        downloadJobs.delete(job.id);
        if (job.status !== "done") setImmediate(() => jobs.remove(job.id));
      }
      try {
        if (ctx.onDownloadImport) ctx.onDownloadImport(tracked.downloadId, info);
      } catch (error) {
        log("warn", `download hand-off callback failed: ${error.message}`);
      }
    }
  }

  function requireReadyForDownloads() {
    if (!vault || status !== "ready") throw vc.vaultError("not-ready", "Kho riêng chưa sẵn sàng. Hãy mở mục Kho riêng để kiểm tra.");
    if (jobs.hasMove()) throw vc.vaultError("busy", "Kho đang được chuyển sang thư mục khác.");
  }

  async function makeStaging(base) {
    const dir = path.join(base, store.INCOMING_DIR);
    await fs.promises.mkdir(dir, { recursive: true });
    if (process.platform === "win32") execFile("attrib", ["+h", dir], { windowsHide: true }, () => {});
    return dir;
  }

  /**
   * Where a download into the vault is staged: { dir, memberId, letter, note }. The vault may be locked (the import
   * then waits for the PIN). A Kho on several drives picks the drive by the download rules (bảng P), fixed now:
   * replace { kind: "vault", id } | { kind: "download", file } (the old copy), group (vault folder), need (estimate).
   */
  async function downloadTarget({ replace = null, group = "", need = 0, pick = "" } = {}) {
    requireReadyForDownloads();
    if (!vault.isVaultSet || vault.entries.length < 2) return { dir: await makeStaging(vault.dir), memberId: "", letter: "", note: "" };
    const plan = await planDownloadDrive({ replace, group, need, pick });
    const chosen = plan.chosen;
    return { dir: await makeStaging(vault.memberDir(chosen.memberId)), memberId: chosen.memberId, letter: vault.letterOf(chosen.memberId), note: chosen.manual ? "Bạn chọn" : chosen.reason || chosen.why };
  }

  /**
   * The download rules for the "Tải video này?" dialog (bảng P): auto = what the app picks, chosen = the drive used
   * (pick: one the user picked, kept only while it is here, healthy and has room), drives = every drive with
   * fits = here, healthy and free >= need + reserve. replace.kind "download" names an older download by id.
   */
  async function planDownloadDrive({ replace = null, group = "", need = 0, pick = "" } = {}) {
    const want = Math.max(0, Number(need) || 0);
    let oldFile = "";
    if (replace && replace.kind === "download") oldFile = String(replace.file || (ctx.downloadFileOf ? ctx.downloadFileOf(String(replace.id || "")) : "") || "");
    const auto = await vault.pickDownloadTarget({
      replaceItemId: replace && replace.kind === "vault" ? String(replace.id || "") : "",
      replaceFile: oldFile,
      group: String(group || "").trim(),
      need: want,
      reserve: DEFAULT_RESERVE
    });
    const info = await vault.drivesInfo();
    // A cloud drive is left out: downloads never go straight to the cloud (GĐ2).
    const drives = info.filter((d) => !d.cloud).map((d) => ({
      id: d.id, letter: d.root.slice(0, 2).toUpperCase(), primary: d.primary, present: d.present, failing: d.failing, free: d.free,
      fits: d.present && !d.failing && (!d.free || d.free.free >= want + DEFAULT_RESERVE)
    }));
    const picked = pick ? drives.find((d) => d.id === pick && d.fits) : null;
    const chosen = picked && picked.id !== auto.memberId ? { memberId: picked.id, manual: true, why: "Bạn chọn", reason: "" } : { ...auto, manual: false };
    return { several: true, need: want, reserve: DEFAULT_RESERVE, auto, chosen, drives };
  }

  async function downloadStaging(opts) {
    return (await downloadTarget(opts)).dir;
  }

  /** Every drive's staging folder that exists (cleanup of leftovers after a crash). */
  async function stagingDirs() {
    requireReadyForDownloads();
    const bases = vault.isVaultSet ? vault.present().map((e) => e.dir) : [vault.dir];
    return bases.map((b) => path.join(b, store.INCOMING_DIR)).filter((d) => fs.existsSync(d));
  }

  /** gapsConfirmed: "Vẫn lưu" was clicked on the download's warning (an unattended one asks again in Tiến trình). */
  function importDownload({ file, title = "", format, quality, downloadId, group = "", srcKeys = null, memberNote = "", gapsConfirmed = false }) {
    requireReadyForDownloads();
    if (!file || !vault.isIncoming(file)) {
      throw vc.vaultError("bad-source", "File tải về không nằm trong thư mục chờ của Kho riêng.");
    }
    const s = settings();
    const chosenFormat = FORMATS.includes(format) ? format : s.vaultFormat || "keep";
    const chosenQuality = QUALITIES.includes(quality) ? quality : s.vaultQuality || "visual";
    let size = 0;
    try { size = fs.statSync(file).size; } catch {}
    const folder = String(group || "").trim().slice(0, 200);
    // Stored on the drive it was downloaded to (no copy across drives): the drive was picked when it started.
    const memberId = vault.isVaultSet ? vault.memberIdOf(file) : "";
    const [jobId] = jobs.enqueueImport([{ path: file, title, origin: "download", size, group: folder, srcKeys, memberId, memberNote: memberNote ? String(memberNote) : "", gapsConfirmed: gapsConfirmed === true }], { format: chosenFormat, quality: chosenQuality, discardSource: true });
    if (!jobId) throw vc.vaultError("busy", "Video này đang được chuyển vào Kho riêng.");
    // Duration for the queue's time estimate (the import itself probes again when it runs).
    probeMedia(file).then((info) => { if (info && info.duration > 0) jobs.setJobInfo(jobId, { duration: info.duration, fps: info.fps, height: info.height }); }).catch(() => {});
    if (keyHeld && graceDownloads.has(downloadId)) jobs.grantGrace([jobId]);
    const job = jobs.list().find((j) => j.id === jobId);
    downloadJobs.set(jobId, { downloadId, status: "", path: file, title });
    if (job) reportDownloadJobs([job]);
    return { jobId };
  }
  // ---- duplicate downloads (main.js findDownloadDuplicates) ----------------------------------------------------------
  /** Vault videos matching a capture ({ page, media, name } from download-dups.js); null while the vault is locked. */
  async function findDuplicates(probe) {
    let v;
    try {
      v = requireOpen();
    } catch {
      return null;
    }
    const out = [];
    for (const item of await v.listItems()) {
      if (item.broken) continue;
      const keys = item.srcKeys || {};
      const m = dups.compare(probe, { page: keys.page || "", media: keys.media || "", name: dups.usableName(item.title) });
      if (m) out.push({ id: item.id, name: item.title, height: item.height || 0, at: item.addedAt || "", group: item.group || "", ...m });
    }
    return out;
  }

  /** "Thay bản cũ": the better copy is in; the older vault video goes (not while it is being exported). */
  async function removeReplacedItem(id) {
    const v = requireOpen();
    if (jobs.list().some((j) => j.type === "export" && j.itemId === id && FINAL_JOB.has(j.status) === false)) throw vc.vaultError("busy", "Bản cũ đang được lấy ra khỏi Kho.");
    await v.deleteItem(id);
    statsCache = null;
    await broadcast();
  }

  /** Cancels the vault job of a download (it is being replaced by a better copy). */
  function cancelDownloadJob(jobId) {
    return downloadJobs.has(jobId) ? jobs.cancel(jobId) : false;
  }

  jobs.on("idle", (counts) => {
    statsCache = null;
    session.onJobsIdle();
    broadcast();
    const w = ctx.getMainWindow();
    if ((counts.done || counts.failed || counts.waiting) && settings().notifyOnComplete !== false && Notification.isSupported() && (!w || !w.isFocused())) {
      // Never put video names in notifications: the vault may be private.
      const waiting = counts.waiting ? ` ${counts.waiting} video chờ bạn xác nhận (thiếu nhiều đoạn).` : "";
      const body = `${counts.failed ? `Xong ${counts.done} việc, ${counts.failed} việc bị lỗi.` : `Đã xong ${counts.done} việc.`}${waiting}`;
      try { new Notification({ title: "Kho riêng", body, icon: ctx.notificationIcon }).show(); } catch {}
    }
  });
  jobs.on("lock-removed", () => {
    rotateMediaKey();
    session.locked();
    broadcast();
  });
  session.on("lock", (reason) => doLock(reason));
  session.on("pending", () => broadcast());

  // ---- IPC --------------------------------------------------------------------------------------------

  const handle = (channel, fn) => ipcMain.handle(channel, async (_event, arg) => {
    try {
      const result = await fn(arg || {});
      return { ok: true, ...(result || {}) };
    } catch (error) {
      if (!["wrong-pin", "wait", "locked", "cancelled", "wrong-code", "bad-code", "bad-pin", "clock", "code-used", "code-expired"].includes(error.code)) log("warn", `${channel}: ${error.code || ""} ${error.message}`);
      return { ok: false, error: { code: error.code || "failed", message: error.message, waitMs: error.waitMs || 0, failures: error.failures || 0, driftMin: error.driftMin || 0 } };
    }
  });

  handle("vault:getState", async () => ({ state: await publicState() }));
  handle("vault:reload", async () => {
    // Reopening clears .tmp, where running jobs keep their work (QA-08): not while the open Kho has jobs.
    if (vault && status === "ready" && jobs.isActive()) throw vaultError("busy", "Hãy chờ các việc trong Tiến trình xong.");
    if (vault) await vault.release();
    vault = null;
    await openCurrent();
    await broadcast();
    return { state: await publicState() };
  });
  handle("vault:selectFolder", async () => {
    const w = ctx.getMainWindow();
    const result = await dialog.showOpenDialog(w, { title: "Chọn thư mục cho Kho riêng", properties: ["openDirectory", "createDirectory"] });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    return { plan: await planFolder(result.filePaths[0]) };
  });
  handle("vault:inspectFolder", async ({ dir }) => ({ plan: await planFolder(dir) }));
  // "Chuyển sang ổ khác": every drive, planned like a picked folder (the vault goes to <drive>\ViSUBLY Vault).
  handle("vault:listDrives", async () => {
    const drives = await listDrives();
    const currentRoot = vault ? path.parse(path.resolve(vault.dir)).root.toUpperCase() : "";
    const out = [];
    for (const d of drives) {
      const current = d.root.toUpperCase() === currentRoot;
      let plan = null;
      if (!current) plan = await planFolder(path.join(d.root, store.DEFAULT_SUBFOLDER || "ViSUBLY Vault")).catch(() => null);
      out.push({
        ...d,
        current,
        dir: plan ? plan.dir : "",
        kind: plan ? plan.kind : "",
        // A Kho already at the drive root (first-run screen: "Tìm thấy Kho có sẵn"): keyId groups the drives of one Kho.
        existing: plan && plan.existing ? { ...plan.existing } : null,
        blocked: plan ? plan.blocked : null,
        move: plan && plan.options ? plan.options.move || null : null,
        warnings: plan ? plan.warnings.map((w) => w.message) : [],
        system: Boolean(process.env.SystemDrive && d.letter === process.env.SystemDrive.toUpperCase())
      });
    }
    const stats = vault && status === "ready" ? await vaultStats(true) : { count: 0, bytes: 0 };
    return { drives: out, current: { dir: vault ? vault.dir : "", count: stats.count, bytes: stats.bytes } };
  });
  // ---- Kho trên nhiều ổ (Cài đặt › Kho trên từng ổ) ----------------------------------------------------
  function addBlocked(d) {
    if (d.driveType === "removable") return "Ổ rời (USB, thẻ nhớ) không dùng làm Kho.";
    if (d.driveType === "network") return "Ổ mạng không dùng làm Kho.";
    if (d.fs === "FAT32") return "Ổ định dạng FAT32 không chứa được video lớn hơn 4 GB.";
    if (d.free < DEFAULT_RESERVE) return `Ổ còn dưới ${formatBytes(DEFAULT_RESERVE)} trống.`;
    return null;
  }
  handle("vault:drives", async () => {
    const drives = await listDrives();
    const members = await memberStates();
    // "Thêm Kho trên iCloud Drive" (GĐ2): shown when this PC has iCloud Drive; reason when it can't be added now.
    let icloud = null;
    const root = await icloudDriveRoot();
    if (root) {
      const member = members.find((m) => m.cloud) || null;
      const v = vault;
      const reason = member ? "" : !v || status !== "ready" ? "Kho chưa mở." : !v.hasLock ? "Hãy đặt mã PIN cho Kho trước: video trên mây luôn phải được mã hoá." : v.isLocked ? "Mở khoá Kho trước." : "";
      icloud = { provider: root.provider, dir: root.dir, target: path.join(root.dir, store.DEFAULT_SUBFOLDER), member: member ? member.id : "", allowed: !member && !reason, reason, local: await freeFor(root.dir) };
    }
    return {
      members,
      icloud,
      drives: drives.map((d) => {
        const member = members.find((m) => !m.cloud && m.root === d.root.toUpperCase()) || null;
        const reason = member ? "Ổ này đã có trong Kho." : addBlocked(d);
        return { ...d, member, system: Boolean(process.env.SystemDrive && d.letter === process.env.SystemDrive.toUpperCase()), add: { allowed: !reason, reason } };
      })
    };
  });
  handle("vault:addMember", async ({ dir, cloud = "" } = {}) => {
    const v = requireOpen();
    let target;
    if (cloud) {
      // "Thêm Kho trên iCloud Drive": <iCloud Drive>\ViSUBLY Vault (a dir inside iCloud Drive is taken as given: tests).
      const root = await icloudDriveRoot();
      if (!root) throw vaultError("cloud", "Không thấy iCloud Drive trên máy này. Hãy mở iCloud cho Windows và bật iCloud Drive.");
      target = dir && cloudRootOf(path.resolve(String(dir))) ? path.resolve(String(dir)) : path.join(root.dir, store.DEFAULT_SUBFOLDER);
    } else target = path.resolve(String(dir || ""));
    // A drive picked as a whole (F:\): the Kho goes to F:\ViSUBLY Vault.
    if (path.parse(target).root === target) target = path.join(target, store.DEFAULT_SUBFOLDER);
    const blocked = blockedReason(target, { member: true });
    if (blocked) throw vaultError(blocked.code, blocked.message);
    if (!cloudRootOf(target)) {
      const volume = await volumeInfo(target);
      const reason = addBlocked({ ...volume, free: Infinity });
      if (reason) throw vaultError("drive-type", reason);
      const free = await freeFor(target);
      if (free && free.free < DEFAULT_RESERVE) throw vaultError("disk-full", `Ổ còn dưới ${formatBytes(DEFAULT_RESERVE)} trống.`);
    }
    const member = await v.addMember(target);
    hideVaultFolder(member.dir, { shallow: Boolean(member.cloud), onError: (error) => log("warn", `hide folder failed: ${error.message}`) });
    await rememberMembers(v);
    statsCache = null;
    log("info", `vault drive ${member.created ? "added" : "attached again"}: ${member.cloud ? member.cloud.provider : path.parse(member.dir).root}`);
    watchDrives();
    scheduleHealth(500);
    await broadcast();
    return { member };
  });
  handle("vault:removeMember", async ({ id, forget = false } = {}) => {
    const v = requireOpen();
    if (jobs.isActive()) throw vaultError("busy", "Hãy chờ các việc trong Tiến trình xong rồi gỡ ổ.");
    const removed = await v.removeMember(String(id || ""), { forget: Boolean(forget) });
    await rememberMembers(v);
    statsCache = null;
    v.knownDirty = true;
    saveKnownListsSoon();
    watchDrives();
    await broadcast();
    return { removed };
  });
  // "Đặt làm Kho chính": another drive of the same Kho becomes settings.vaultDir (same keys, no PIN asked).
  handle("vault:setPrimary", async ({ id } = {}) => {
    const v = requireOpen();
    if (jobs.isActive()) throw vaultError("busy", "Hãy chờ các việc trong Tiến trình xong.");
    const entry = v.entries.find((e) => e.id === String(id || "") && e.vault);
    if (!entry) throw vaultError("drive-missing", "Không thấy ổ này.");
    if (entry.primary) return {};
    if (entry.cloud) throw vaultError("cloud", `${entry.cloud.provider} không làm Kho chính được.`);
    const others = v.entries.filter((e) => e !== entry).map((e) => ({ id: e.id, dir: e.dir }));
    await v.release();
    vault = null;
    await ctx.saveSettings({ vaultDir: entry.dir, vaultMembers: others });
    await openCurrent({ carryKeyFrom: v });
    jobs.onUnlocked(unsealResumeKeys);
    await broadcast();
    return {};
  });
  handle("vault:setFolder", async (arg) => {
    const result = await setFolder(arg);
    await broadcast();
    return result;
  });
  handle("vault:forgetKnown", async ({ dir }) => {
    await ctx.saveSettings({ vaultKnownDirs: rememberKnown(dir, false) });
    await broadcast();
  });
  handle("vault:updatePrefs", async (prefs) => {
    const partial = {};
    if (FORMATS.includes(prefs.format)) partial.vaultFormat = prefs.format;
    if (QUALITIES.includes(prefs.quality)) partial.vaultQuality = prefs.quality;
    if (AUTO_LOCK_CHOICES.includes(Number(prefs.autoLockMin))) partial.vaultAutoLockMin = Number(prefs.autoLockMin);
    if (typeof prefs.lockOnScreenLock === "boolean") partial.vaultLockOnScreenLock = prefs.lockOnScreenLock;
    if (typeof prefs.sleepKeepsWork === "boolean") partial.vaultSleepKeepsWork = prefs.sleepKeepsWork;
    if (typeof prefs.deleteOriginal === "boolean") partial.vaultDeleteOriginal = prefs.deleteOriginal;
    if (typeof prefs.remote === "boolean") partial.vaultRemote = prefs.remote;
    if (typeof prefs.remoteUnlock === "boolean") partial.vaultRemoteUnlock = prefs.remoteUnlock;
    if (typeof prefs.embedCover === "boolean") partial.vaultEmbedCover = prefs.embedCover;
    if (["same", "main"].includes(prefs.targetRule)) partial.vaultTargetRule = prefs.targetRule;
    if (typeof prefs.preview === "boolean") partial.vaultPreview = prefs.preview;
    if (Number(prefs.previewSec) >= 5 && Number(prefs.previewSec) <= 60) partial.vaultPreviewSec = Math.round(Number(prefs.previewSec));
    if (prefs.parallel === 1 || prefs.parallel === 2 || prefs.parallel === null) partial.vaultParallel = prefs.parallel;
    if (typeof prefs.diskHealth === "boolean") partial.vaultDiskHealth = prefs.diskHealth;
    if (totp.ASK_MODES.includes(prefs.totpAsk)) partial.vaultTotpAsk = prefs.totpAsk;
    if (typeof prefs.lockOnTray === "boolean") partial.vaultLockOnTray = prefs.lockOnTray;
    if (typeof prefs.panicOn === "boolean") partial.vaultPanicOn = prefs.panicOn;
    if (prefs.panicKey !== undefined) {
      const key = sanitizeAccelerator(prefs.panicKey);
      if (!key) throw vaultError("bad-key", "Phím khẩn cấp cần Ctrl hoặc Alt và một chữ cái, chữ số hay phím F.");
      partial.vaultPanicKey = key;
    }
    if (typeof prefs.notifyWrong === "boolean") partial.vaultNotifyWrong = prefs.notifyWrong;
    const oldPanicKey = settings().vaultPanicKey;
    await ctx.saveSettings(partial);
    if (partial.vaultTotpAsk) totpGate.configure({ mode: partial.vaultTotpAsk });
    if ("vaultPanicOn" in partial || "vaultPanicKey" in partial) {
      const problem = ctx.onPanicKeyChanged ? ctx.onPanicKeyChanged() : "";
      panicProblem = problem || "";
      if (problem) {
        // Another app holds the new key: keep the one that worked.
        if ("vaultPanicKey" in partial && partial.vaultPanicKey !== oldPanicKey) {
          await ctx.saveSettings({ vaultPanicKey: oldPanicKey });
          panicProblem = ctx.onPanicKeyChanged() || "";
        }
        await broadcast();
        throw vaultError("key-taken", problem);
      }
    }
    if ("vaultDiskHealth" in partial) scheduleHealth(0);
    if ("vaultParallel" in partial) jobs._pump(); // a second slot may start a waiting import right away
    await broadcast();
  });

  // "Kiểm tra Kho" (bảng N): start it, read the last result, act on a problem.
  handle("vault:checkStart", async () => {
    requireOpen();
    const jobIds = jobs.enqueueCheck();
    return { jobIds };
  });
  handle("vault:checkResult", async () => {
    requireOpen();
    return { result: readCheckResult() };
  });
  handle("vault:checkMark", async ({ id = "", how = "" } = {}) => {
    requireOpen();
    const itemId = String(id || "");
    if (!store.ITEM_ID_RE.test(itemId) || !["kept", "deleted", "removed"].includes(how)) return { result: null };
    const result = markCheck((r) => {
      for (const d of r.drives || []) {
        for (const p of [...(d.partial || []), ...(d.missing || [])]) {
          if (p.id !== itemId) continue;
          if (how === "kept") p.kept = true;
          else p.done = how;
        }
      }
      // "Giữ như hiện tại": not reported again by the next check
      if (how === "kept") r.keptIds = [...new Set([...(r.keptIds || []), itemId])];
    });
    return { result };
  });
  // "Thay bằng bản gốc" / "Tìm file…": the person points at the original; the job checks it is the one.
  handle("vault:checkRepair", async ({ id = "" } = {}) => {
    const v = requireOpen();
    const itemId = String(id || "");
    const meta = await v.readMeta(itemId).catch(() => null);
    if (!meta) return { jobIds: [] };
    const w = ctx.getMainWindow();
    const r = await dialog.showOpenDialog(w, { title: "Chọn bản gốc của video", properties: ["openFile"], filters: [{ name: "Video", extensions: ["mp4", "mkv", "mov", "webm", "avi", "m4v", "ts", "flv", "wmv"] }, { name: "Mọi file", extensions: ["*"] }] });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { jobIds: [] };
    const jobIds = jobs.enqueueRepair({ id: itemId, file: r.filePaths[0], title: meta.title });
    return { jobIds, file: r.filePaths[0] };
  });
  handle("vault:checkClean", async ({ memberId = "" } = {}) => {
    const v = requireOpen();
    let freed = 0;
    const result = readCheckResult();
    const d = result && (result.drives || []).find((x) => x.id === String(memberId || ""));
    const e = d && v.entries ? v.entries.find((x) => x.id === d.id && x.vault) : null;
    if (!d || !e || !d.orphans || !d.orphans.count) return { freed: 0, result };
    for (const name of d.orphans.names || []) {
      if (!store.ITEM_ID_RE.test(name)) continue;
      const dir = path.join(e.vault.itemsDir(), name);
      // still without its meta file (never a video that came back meanwhile)
      if (!fs.existsSync(dir) || fs.existsSync(path.join(dir, "meta.vsm")) || fs.existsSync(path.join(dir, "meta.json"))) continue;
      freed += await dirBytes(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    d.orphans = { count: 0, bytes: 0, names: [], cleaned: freed };
    saveCheckResult(result);
    statsCache = null;
    log("info", `check: cleaned ${freed} bytes of leftovers`);
    return { freed, result };
  });
  handle("vault:checkSaveReport", async ({ text = "" } = {}) => {
    requireOpen();
    const w = ctx.getMainWindow();
    const day = new Date().toISOString().slice(0, 10);
    const r = await dialog.showSaveDialog(w, { title: "Lưu báo cáo Kiểm tra Kho", defaultPath: `Kiem-tra-Kho-${day}.txt`, filters: [{ name: "Văn bản", extensions: ["txt"] }] });
    if (r.canceled || !r.filePath) return { saved: false };
    fs.writeFileSync(r.filePath, `\ufeff${String(text).slice(0, 2 * 1024 * 1024)}`, "utf8");
    return { saved: true };
  });

  // "Nhắc lại sau 1 ngày / 1 giờ" on the failing-drive banner (bảng M).
  handle("vault:snoozeHealth", async ({ id = "", hours = 24 } = {}) => {
    const memberId = String(id || "");
    if (!/^[0-9a-f]{32}$/.test(memberId)) return;
    const h = Math.min(24 * 7, Math.max(1, Number(hours) || 24));
    const snooze = { ...sanitizeSnooze(settings().vaultHealthSnooze, {}), [memberId]: Date.now() + h * 3600 * 1000 };
    await ctx.saveSettings({ vaultHealthSnooze: snooze });
    await broadcast();
  });

  /**
   * PIN from the PC's keypad or the iPhone Remote: one limiter for both (wrong tries count together). With the
   * 6-digit code on and due (always on the iPhone), a right PIN keeps the key aside for 3 minutes and answers
   * { needCode: true }: the Kho opens after unlockWithCode.
   */
  async function unlockWithPin(pin, { via = "pc" } = {}) {
    const v = requireVault();
    if (!v.hasLock || !v.isLocked) return {};
    dropPending();
    const needCode = v.hasTotp && totpGate.needsCode({ via });
    const mk = await withPin(v, () => v.unwrapWithPin(pin, device()), { where: via, keep: needCode });
    if (needCode) {
      holdPending(v, mk, via);
      await broadcast();
      return { needCode: true };
    }
    await openWithKey(v, mk, { via, method: "pin" });
    return {};
  }

  /** Second step: the code for the key a right PIN left aside (same place, within 3 minutes). */
  async function unlockWithCode(code, { via = "pc" } = {}) {
    const v = requireVault();
    if (!v.hasLock || !v.isLocked) {
      dropPending();
      return {};
    }
    const p = pendingUnlock;
    if (!p || p.vaultId !== v.id || p.via !== via || Date.now() - p.at > PENDING_MS) {
      if (!p || p.via === via) dropPending();
      throw vaultError("code-expired", "Đã quá lâu sau khi nhập mã PIN. Hãy nhập lại mã PIN.");
    }
    checkCode(v, code, p.mk, via);
    clearTimeout(pendingTimer);
    pendingTimer = null;
    pendingUnlock = null;
    await openWithKey(v, p.mk, { via, method: "pin+code" });
    return {};
  }

  handle("vault:unlock", async ({ pin }) => unlockWithPin(pin));
  handle("vault:unlockCode", async ({ code }) => unlockWithCode(code));
  // "Quay lại" on the code step: the PIN's key leaves memory.
  handle("vault:unlockCancel", async () => {
    if (pendingUnlock && pendingUnlock.via === "pc" && dropPending()) await broadcast();
  });
  handle("vault:unlockRecovery", async ({ code, newPin, pinSpec }) => {
    const v = requireVault();
    if (!v.hasLock) return {};
    const spec = vc.sanitizePinSpec(pinSpec) || v.pinSpecFor(device().id);
    if (newPin !== undefined && !vc.normalizePin(newPin, spec)) throw vaultError("bad-pin", vc.pinRule(spec, { fresh: true }));
    dropPending();
    await v.unlockWithRecovery(code);
    if (newPin !== undefined) await v.setDevicePin(newPin, device(), spec);
    limiter.success(v.id);
    // The recovery code stands in for the 6-digit code, and may move it to a new phone for a while.
    totpGate.passed();
    recoveryAt = Date.now();
    logLine({ kind: "ok", where: "pc", method: "recovery" });
    afterUnlock();
    await broadcast();
  });
  handle("vault:lock", async ({ force = false } = {}) => {
    const v = requireVault();
    if (!v.hasLock) throw vaultError("no-lock", "Kho này chưa có khoá.");
    // Running jobs no longer stop: only the screens lock and the jobs finish underneath (doLock).
    doLock("manual");
  });
  // encryptExisting: false keeps the videos already in the vault readable without the PIN until "Mã hoá ngay".
  handle("vault:enableLock", async ({ pin, encryptExisting = true, pinSpec = null }) => {
    const v = requireOpen();
    const { recoveryCode } = await v.enableLock(pin, device(), vc.sanitizePinSpec(pinSpec) || vc.pinSpecOf(pin));
    totpGate.reset();
    logLine({ kind: "change", what: "lock-on" });
    afterUnlock();
    const plain = (await v.listItems()).filter((item) => !item.encrypted && !item.broken);
    let jobId = null;
    if (plain.length && encryptExisting !== false) [jobId] = jobs.enqueueEncryptAll();
    await broadcast();
    return { recoveryCode, jobId, toEncrypt: jobId ? plain.length : 0, plainLeft: jobId ? 0 : plain.length };
  });
  handle("vault:encryptAll", async () => {
    const v = requireOpen();
    if (!v.hasLock) throw vaultError("no-lock", "Kho này chưa có khoá.");
    const plain = (await v.listItems()).filter((item) => !item.encrypted && !item.broken);
    if (!plain.length) return { jobId: null, count: 0 };
    const [jobId] = jobs.enqueueEncryptAll();
    statsCache = null;
    await broadcast();
    return { jobId, count: plain.length };
  });
  handle("vault:disableLock", async ({ pin, code }) => {
    const v = requireVault();
    if (!v.hasLock) return {};
    if (jobs.hasMove()) throw vaultError("busy", "Kho đang được chuyển sang thư mục khác.");
    // Turning the lock off writes every video back in the clear: inside a cloud folder they would go up unencrypted.
    const cloud = vaultCloudRoot(v);
    if (cloud) throw vaultError("cloud", `Kho đang nằm trong ${cloud.provider}: tắt khoá sẽ đưa video không mã hoá lên mây. Hãy chuyển Kho ra khỏi ${cloud.provider} trước.`);
    const mk = await withPin(v, () => v.unwrapWithPin(pin, device()), { keep: v.hasTotp });
    try {
      if (v.hasTotp) checkCode(v, code, mk, "pc");
    } catch (error) {
      vc.wipe(mk);
      throw error;
    }
    dropPending();
    if (v.isLocked) await v.unlockWithKey(mk);
    else vc.wipe(mk);
    logLine({ kind: "change", what: "lock-off" });
    afterUnlock();
    const encryptedCount = (await v.listItems()).filter((item) => item.encrypted).length;
    if (!encryptedCount) {
      await v.removeLock();
      session.locked();
      await broadcast();
      return { lockRemoved: true };
    }
    const [jobId] = jobs.enqueueDecryptAll({ removeLockOnDone: true });
    await broadcast();
    return { jobId, toDecrypt: encryptedCount };
  });
  // pinSpec: change the PIN's kind too (4 / 6 / 8 digits or a password); none = keep it.
  handle("vault:changePin", async ({ oldPin, newPin, code, pinSpec = null }) => {
    const v = requireVault();
    const spec = vc.sanitizePinSpec(pinSpec) || v.pinSpecFor(device().id);
    if (!vc.normalizePin(newPin, spec)) throw vaultError("bad-pin", vc.pinRule(spec, { fresh: true }));
    const mk = await withPin(v, () => v.unwrapWithPin(oldPin, device()), { keep: v.hasTotp });
    try {
      if (v.hasTotp) checkCode(v, code, mk, "pc");
      await v.setDevicePin(newPin, device(), spec, mk);
    } finally {
      vc.wipe(mk);
    }
    logLine({ kind: "change", what: "pin" });
    await broadcast();
  });
  handle("vault:newRecoveryCode", async ({ pin, code }) => {
    const v = requireVault();
    const mk = await withPin(v, () => v.unwrapWithPin(pin, device()), { keep: v.hasTotp });
    try {
      if (v.hasTotp) checkCode(v, code, mk, "pc");
    } finally {
      vc.wipe(mk);
    }
    v.requireUnlocked();
    const recoveryCode = await v.newRecoveryCode();
    logLine({ kind: "change", what: "recovery" });
    return { recoveryCode };
  });

  // ---- mã một lần 6 số (bật, chuyển sang điện thoại khác, tắt), nhật ký mở khoá ----------------------------

  // Step 1: a new secret + its QR. Turning it on asks the PIN; moving it to another phone asks the old phone's code,
  // or nothing in the 15 minutes after the recovery code opened the Kho (the old phone is lost).
  handle("vault:totpBegin", async ({ pin, code } = {}) => {
    const v = requireOpen();
    if (!v.hasLock) throw vaultError("no-lock", "Hãy đặt mã PIN cho Kho trước.");
    const move = v.hasTotp;
    if (move) {
      if (!(recoveryAt && Date.now() - recoveryAt < RECOVERY_GRACE_MS)) checkCode(v, code, null, "pc");
    } else {
      await withPin(v, () => v.verifyPin(pin, device()));
    }
    dropEnrol();
    const secret = totp.generateSecret();
    totpEnrol = { secret, at: Date.now(), vaultId: v.id };
    const qr = await QRCode.toDataURL(totp.otpauthUri(secret), { width: 240, margin: 1, errorCorrectionLevel: "M" });
    return { secret: totp.formatSecret(secret), qr, move };
  });
  // Step 2: the code the phone shows now proves it saved the secret; then the Kho keeps it.
  handle("vault:totpConfirm", async ({ code } = {}) => {
    const v = requireOpen();
    const e = totpEnrol;
    if (!e || e.vaultId !== v.id || Date.now() - e.at > ENROL_MS) {
      dropEnrol();
      throw vaultError("code-expired", "Đã quá lâu. Hãy bắt đầu lại để có mã QR mới.");
    }
    const r = totp.verifyTotp(e.secret, code);
    if (r.reason === "format") throw vaultError("bad-code", "Mã gồm đúng 6 chữ số.");
    if (r.reason === "clock") throw Object.assign(vaultError("clock", clockMessage(r.driftMin)), { driftMin: r.driftMin });
    if (!r.ok) throw vaultError("wrong-code", "Mã chưa đúng. Nhập mã đang hiện trong ứng dụng (mã đổi mỗi 30 giây).");
    const moved = v.hasTotp;
    await v.setTotp(e.secret);
    dropEnrol();
    totpGate.reset();
    totpGate.passed(r.step);
    recoveryAt = 0;
    logLine({ kind: "change", what: moved ? "totp-moved" : "totp-on" });
    await broadcast();
    return {};
  });
  handle("vault:totpCancel", async () => {
    dropEnrol();
  });
  handle("vault:totpDisable", async ({ code } = {}) => {
    const v = requireOpen();
    if (!v.hasTotp) return {};
    checkCode(v, code, null, "pc");
    await v.clearTotp();
    totpGate.reset();
    logLine({ kind: "change", what: "totp-off" });
    await broadcast();
    return {};
  });
  handle("vault:unlockLog", async () => {
    requireOpen();
    return { lines: unlockLog.list() };
  });
  handle("vault:ackUnlockAlert", async () => {
    unlockLog.ackAlert();
    await broadcast();
  });
  // "Xoá nhật ký": the 6-digit code (or the PIN); the cleared log starts with a line saying so.
  handle("vault:clearUnlockLog", async ({ pin, code } = {}) => {
    const v = requireOpen();
    await stepUp(v, { pin, code });
    unlockLog.clear();
    logLine({ kind: "change", what: "log-cleared" });
    return { lines: unlockLog.list() };
  });

  handle("vault:list", async () => {
    const v = requireOpen();
    session.touch();
    const k = encodeURIComponent(mediaKey);
    const listed = await v.listItems();
    const items = listed.map((item) => ({
      ...item,
      // s = where it is (drive, only on the cloud): a new link once it moves or comes down. Chromium kept the refusal of
      // a video only on iCloud for its link and would not load it again after a pull (iCloud E2E, 21/12; no-store did not help).
      mediaUrl: `${SCHEME}://media/${item.id}?k=${k}&s=${encodeURIComponent(item.memberId || "")}${item.cloud && item.cloud.only !== false ? ".c" : ""}`,
      thumbUrl: item.hasThumb ? `${SCHEME}://thumb/${item.id}?k=${k}${item.thumbAt ? `&v=${item.thumbAt}` : ""}` : null,
      previewUrl: item.previewSec ? `${SCHEME}://preview/${item.id}?k=${k}&v=${item.previewAt || 0}` : null
    }));
    // Videos of a drive that is not here: listed faded (bảng M), nothing to play.
    if (v.absentItems) for (const item of v.absentItems(listed)) items.push({ ...item, mediaUrl: null, thumbUrl: null, previewUrl: null });
    if (v.knownDirty) saveKnownListsSoon();
    return { items, mediaKey, folders: publicFolders(await v.readFolders(), items) };
  });
  handle("vault:downloadDrive", async ({ replace = null, group = "", need = 0, pick = "" } = {}) => {
    if (!vault || status !== "ready" || !vault.isVaultSet || vault.entries.length < 2) return { several: false };
    const safeReplace = replace && typeof replace === "object" && ["vault", "download"].includes(replace.kind) ? { kind: replace.kind, id: String(replace.id || "") } : null;
    return planDownloadDrive({ replace: safeReplace, group: String(group || "").slice(0, 200), need: Number(need) || 0, pick: String(pick || "") });
  });
  // "Chuyển sang ổ khác" (bảng O): ids to the Kho on drive to, one by one (copy, read back, then delete the old copy).
  handle("vault:moveToDrive", async ({ ids = [], to = "", name = "", detail = "", removeAfter = "" } = {}) => {
    const v = requireOpen();
    let list = (Array.isArray(ids) ? ids : []).map(String);
    // "Chuyển hết sang ổ khác rồi gỡ": every video of drive removeAfter.
    if (!list.length && removeAfter) list = (await v.listItems()).filter((it) => it.memberId === String(removeAfter)).map((it) => it.id);
    const titles = {};
    try {
      for (const it of await v.listItems()) if (list.includes(it.id)) titles[it.id] = it.title;
    } catch {}
    const jobIds = jobs.enqueueMoveDrive({ ids: list, to: String(to), name, detail, titles, removeAfter: String(removeAfter || "") });
    haltedMoves = null;
    return { jobIds };
  });
  handle("vault:dismissHaltedMoves", async () => {
    haltedMoves = null;
    await broadcast();
    return {};
  });
  handle("vault:dismissRestored", async () => {
    restoredInfo = null;
    await broadcast();
    return {};
  });
  handle("vault:prepareImport", async (arg) => {
    session.touch();
    return prepareImport(arg);
  });
  // The slow scan (whole file) of a video the dialog marked gaps.pending.
  handle("vault:scanGaps", async ({ path: file }) => {
    requireOpen();
    if (typeof file !== "string" || !path.isAbsolute(file)) return { gaps: null };
    const info = await probeMedia(file);
    return { gaps: gapSummary(await gapScan(file, info)) };
  });
  handle("vault:pickSources", async ({ folders = false } = {}) => {
    const w = ctx.getMainWindow();
    const options = folders
      ? { title: "Chọn thư mục video để chuyển vào Kho riêng", properties: ["openDirectory", "multiSelections"] }
      : {
        title: "Chọn video để chuyển vào Kho riêng",
        properties: ["openFile", "multiSelections"],
        filters: [{ name: "Video và phụ đề", extensions: [...VIDEO_EXTS, ...SUBTITLE_EXTS].map((e) => e.slice(1)) }]
      };
    const result = await dialog.showOpenDialog(w, options);
    if (result.canceled || !result.filePaths.length) return { canceled: true, paths: [] };
    return { paths: result.filePaths };
  });
  handle("vault:monitor", async ({ on = false } = {}) => {
    if (on && jobs.isActive()) {
      monitorUntil = Date.now() + 8000;
      monitor.start();
    } else {
      monitorUntil = 0;
      monitor.stop();
    }
    return { ok: true, running: monitor.running() };
  });
  handle("vault:encoders", async ({ force = false } = {}) => {
    if (!ctx.ffmpegPath) return { hevc: null, av1: null };
    const found = await detectEncodersCached({ force: Boolean(force) });
    return { hevc: found.hevc, av1: found.av1 };
  });
  handle("vault:import", async ({ files = [], deleteOriginal = false, purgeOriginal, format = "keep", quality }) => {
    const v = requireOpen();
    session.touch();
    // purgeOriginal: the dialog's "Xoá hẳn, không qua Thùng rác", for this transfer only; its default is the app-wide
    // "Xoá hẳn file, không qua Thùng rác" (settings.skipRecycleBin), which the box does not change.
    const purge = typeof purgeOriginal === "boolean" ? purgeOriginal : settings().skipRecycleBin === true;
    await ctx.saveSettings({ vaultDeleteOriginal: Boolean(deleteOriginal) });
    const clean = files
      .filter((f) => f && typeof f.path === "string" && path.isAbsolute(f.path) && !v.contains(f.path))
      .map((f) => ({
        path: f.path,
        size: Number(f.size) || 0,
        duration: Number(f.duration) > 0 ? Number(f.duration) : 0,
        fps: Number(f.fps) > 0 ? Number(f.fps) : 0,
        height: Number(f.height) > 0 ? Number(f.height) : 0,
        group: typeof f.group === "string" ? f.group : "",
        title: typeof f.title === "string" ? f.title : "",
        subtitles: (f.subtitles || []).map((s) => (typeof s === "string" ? s : s && s.path)).filter((s) => typeof s === "string" && path.isAbsolute(s)),
        // A drive of this Kho picked in the dialog; anything else -> the rules decide when the job runs.
        memberId: v.isVaultSet && typeof f.memberId === "string" && v.entries.some((e) => e.id === f.memberId && !e.cloud) ? f.memberId : "",
        memberNote: typeof f.memberNote === "string" ? f.memberNote : "",
        // The dialog showed that over 5 minutes are missing and "Vẫn chuyển" was chosen.
        gapsConfirmed: f.gapsConfirmed === true,
        // Thẻ Sub turned on by hand in the dialog (subtitles already in the picture).
        subMark: f.subMark === true
      }));
    const q = QUALITIES.includes(quality) ? quality : settings().vaultQuality || "visual";
    if (FORMATS.includes(format)) await ctx.saveSettings({ vaultFormat: format, vaultQuality: q });
    return { jobIds: jobs.enqueueImport(clean, { deleteOriginal, purge, format, quality: q }) };
  });
  // "Mở Cài đặt thời gian của Windows" (code from a clock that is off), "Mở Cài đặt Windows" (Windows Hello PIN).
  handle("vault:openWindowsSettings", async ({ page = "" } = {}) => {
    const url = { time: "ms-settings:dateandtime", hello: "ms-settings:signinoptions" }[page];
    if (url && shell && shell.openExternal) await shell.openExternal(url);
  });
  handle("vault:selectExportDir", async () => {
    const w = ctx.getMainWindow();
    const result = await dialog.showOpenDialog(w, { title: "Chọn nơi lưu video lấy ra khỏi Kho", properties: ["openDirectory", "createDirectory"] });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    return { dir: result.filePaths[0], free: await freeFor(result.filePaths[0]) };
  });
  // "Tạo cho N video" in Cài đặt: previews for the given ids (default: every item without one of the set length).
  // "Quét lại Kho" (Cài đặt › Kho riêng): holes / sound out of step in every video + the missing previews.
  handle("vault:rescan", async () => {
    const v = requireOpen();
    // Videos only on the cloud are not read (each would come down whole): left out, and counted.
    const all = (await v.listItems()).filter((item) => !item.broken);
    const items = all.filter((item) => !onCloudOnly(item));
    const jobIds = jobs.enqueueRescan(items.map((item) => item.id), { sec: settings().vaultPreviewSec || 15, previews: settings().vaultPreview !== false });
    return { jobIds, count: items.length, cloudSkipped: all.length - items.length };
  });
  handle("vault:makePreviews", async ({ ids = null } = {}) => {
    const v = requireOpen();
    const sec = settings().vaultPreviewSec || 15;
    const all = (await v.listItems()).filter((item) => !item.broken && (ids ? ids.includes(item.id) : item.previewSec !== sec));
    const items = all.filter((item) => !onCloudOnly(item));
    if (!items.length && all.length) throw vaultError("cloud-only", "Các video này đang chỉ có trên iCloud Drive: chưa tạo được video xem trước.");
    return { jobIds: jobs.enqueuePreviews(items.map((item) => item.id), { sec }), count: items.length, cloudSkipped: all.length - items.length };
  });
  // Videos leave the Kho unencrypted: the 6-digit code (or the PIN) first (bảo mật Kho, bảng T · B).
  handle("vault:export", async ({ ids = [], destDir, removeFromVault = false, pin, code }) => {
    const v = requireOpen();
    if (!destDir || !path.isAbsolute(destDir)) throw vaultError("no-dest", "Chưa chọn thư mục để lấy video ra.");
    await stepUp(v, { pin, code });
    const items = (await v.listItems()).filter((item) => ids.includes(item.id) && !item.broken);
    const away = items.filter(onCloudOnly);
    if (away.length) throw vaultError("cloud-only", `${away.length === 1 ? "Video này" : `${away.length} video`} đang chỉ có trên ${away[0].cloud.provider}: hãy kéo về máy trước (menu ⋯ › Kéo về máy…) rồi lấy ra.`);
    return { jobIds: jobs.enqueueExport(items, { destDir, removeFromVault, embedCover: settings().vaultEmbedCover !== false }) };
  });
  handle("vault:deleteItems", async ({ ids = [] }) => {
    const v = requireOpen();
    const busy = new Set(jobs.list().filter((j) => j.type === "export" && ["queued", "running", "paused", "waiting-unlock"].includes(j.status)).map((j) => j.itemId));
    // A video being copied to another drive is deleted after its move (or once the move is stopped).
    for (const j of jobs.list()) if (j.type === "move-drive" && j.status === "running") for (const it of j.items) if (["copy", "verify", "delete"].includes(it.st)) busy.add(it.id);
    let deleted = 0;
    for (const id of ids) {
      if (busy.has(id)) continue;
      await v.deleteItem(id);
      deleted += 1;
    }
    statsCache = null;
    await broadcast();
    return { deleted };
  });
  handle("vault:rename", async ({ id, title }) => {
    const item = await requireOpen().updateMeta(id, { title });
    remote.sync();
    return { item };
  });
  // Thẻ Sub set by hand ("Video có phụ đề sẵn"): one video (its Phụ đề dialog) or the selection.
  handle("vault:setSubMark", async ({ ids = [], on = false }) => {
    const v = requireOpen();
    session.touch();
    const done = [];
    for (const id of [...new Set(Array.isArray(ids) ? ids : [])].filter((x) => store.ITEM_ID_RE.test(String(x)))) {
      await v.updateMeta(id, { subMark: Boolean(on) });
      done.push(id);
    }
    remote.sync();
    return { ids: done, on: Boolean(on) };
  });
  // Cover picture: the renderer turns a video frame / picked image / clipboard image into a JPEG (canvas).
  handle("vault:setCover", async ({ id, jpeg }) => {
    const buffer = jpeg ? Buffer.from(jpeg) : null;
    const item = await requireOpen().setThumb(id, buffer);
    session.touch();
    remote.sync();
    return { item };
  });
  handle("vault:pickCoverImage", async () => {
    const w = ctx.getMainWindow();
    const result = await dialog.showOpenDialog(w, {
      title: "Chọn ảnh bìa",
      properties: ["openFile"],
      filters: [{ name: "Ảnh", extensions: ["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif"] }]
    });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    const file = result.filePaths[0];
    const stat = await fs.promises.stat(file);
    if (stat.size > MAX_COVER_SOURCE) throw vaultError("too-large", "Ảnh quá lớn (tối đa 30 MB).");
    return { bytes: new Uint8Array(await fs.promises.readFile(file)), name: path.basename(file) };
  });
  handle("vault:clipboardImage", async () => {
    const image = ctx.clipboard ? ctx.clipboard.readImage() : null;
    if (!image || image.isEmpty()) return { empty: true };
    return { bytes: new Uint8Array(image.toPNG()) };
  });
  // A picture dropped on "Đổi ảnh bìa": a file from Explorer, or one dragged from a web page (downloaded in memory
  // only: no copy is left on disk, cover-fetch.js). The page turns either into the JPEG it stores.
  handle("vault:readCoverImage", async ({ path: file }) => {
    requireOpen();
    const p = typeof file === "string" && path.isAbsolute(file) ? path.resolve(file) : "";
    if (!p || !COVER_EXTS.has(path.extname(p).toLowerCase())) throw vaultError("not-image", "Chỉ nhận ảnh JPG, PNG, WebP, GIF, BMP hoặc AVIF.");
    const stat = await fs.promises.stat(p).catch(() => null);
    if (!stat || !stat.isFile()) throw vaultError("not-found", "Không thấy file ảnh này.");
    if (stat.size > MAX_COVER_SOURCE) throw vaultError("too-large", "Ảnh quá lớn (tối đa 30 MB).");
    return { bytes: new Uint8Array(await fs.promises.readFile(p)), name: path.basename(p) };
  });
  handle("vault:fetchCoverImage", async ({ url }) => {
    requireOpen();
    session.touch();
    const got = await coverFetch.fetchCoverPicture(String(url || ""));
    return { bytes: new Uint8Array(got.bytes), host: got.host };
  });
  // watched: true when playback reached the end ("Đã xem" counts, "Phát tiếp" picks the next episode).
  handle("vault:setResume", async ({ id, position, watched }) => {
    const seconds = Number(position);
    const valid = position != null && Number.isFinite(seconds) && seconds > 0;
    const patch = { resume: valid ? { position: Math.round(seconds * 10) / 10 } : null };
    if (typeof watched === "boolean") patch.watched = watched;
    await requireOpen().updateMeta(id, patch);
  });
  // Folder name / description / cover. Renaming moves its videos; a name already in use merges the two folders.
  handle("vault:updateFolder", async ({ name, newName, desc, cover } = {}) => {
    const v = requireOpen();
    const from = String(name || "").trim();
    const to = String(newName === undefined ? from : newName).trim().slice(0, 200);
    if (!from) throw vaultError("bad-folder", "Thư mục không hợp lệ.");
    if (!to) throw vaultError("bad-name", "Tên thư mục không được để trống.");
    const items = await v.listItems();
    const members = items.filter((i) => !i.broken && i.group === from);
    const folders = await v.readFolders();
    if (!members.length && !(folders[from] && folders[from].keep)) throw vaultError("not-found", "Thư mục này không còn trong Kho.");
    const record = { ...(to !== from ? folders[to] || {} : {}), ...(folders[from] || {}) };
    if (typeof desc === "string") record.desc = desc.trim().slice(0, 120);
    if (cover && typeof cover === "object") {
      if (cover.kind === "image") {
        if (cover.jpeg) {
          const jpeg = Buffer.from(cover.jpeg);
          if (!jpeg.length || jpeg.length > MAX_FOLDER_COVER) throw vaultError("too-large", "Ảnh bìa quá lớn.");
          record.cover = { kind: "image", jpeg: jpeg.toString("base64") };
        } else if (!(record.cover && record.cover.kind === "image" && record.cover.jpeg)) {
          throw vaultError("no-image", "Chưa chọn ảnh.");
        }
      } else if (cover.kind === "item") {
        if (!members.some((i) => i.id === cover.itemId)) throw vaultError("bad-item", "Video này không thuộc thư mục.");
        record.cover = { kind: "item", itemId: cover.itemId };
      } else {
        record.cover = { kind: "auto" };
      }
    }
    record.updatedAt = new Date().toISOString();
    if (to !== from) {
      for (const item of members) await v.updateMeta(item.id, { group: to });
      delete folders[from];
    }
    folders[to] = record;
    const after = to !== from ? await v.listItems() : items;
    const saved = await v.writeFolders(liveFolders(folders, after));
    session.touch();
    remote.sync();
    return { name: to, folders: publicFolders(saved, after) };
  });
  // Folder of items (rename a folder = move all of its items; "" = no folder, "Video lẻ").
  handle("vault:setGroup", async ({ ids = [], group = "" }) => {
    const v = requireOpen();
    const name = String(group || "").trim().slice(0, 200);
    const items = [];
    for (const id of [...new Set(ids)]) items.push(await v.updateMeta(id, { group: name }));
    // A folder emptied by the move forgets its description and cover, unless it was made with “Thư mục mới”.
    const folders = await v.readFolders();
    const all = await v.listItems();
    let kept = liveFolders(folders, all);
    if (Object.keys(kept).length !== Object.keys(folders).length) kept = await v.writeFolders(kept);
    session.touch();
    remote.sync();
    return { items, group: name, folders: publicFolders(kept, all) };
  });
  // “Thư mục mới”: an empty folder that stays until it is removed (videos are added afterwards).
  handle("vault:createFolder", async ({ name, desc, cover } = {}) => {
    const v = requireOpen();
    const to = String(name || "").trim().slice(0, 200);
    if (!to) throw vaultError("bad-name", "Tên thư mục không được để trống.");
    const items = await v.listItems();
    const folders = await v.readFolders();
    const live = liveFolders(folders, items);
    if (live[to] || items.some((i) => !i.broken && i.group === to)) throw vaultError("exists", `Đã có thư mục “${to}”.`);
    const now = new Date().toISOString();
    const record = { desc: typeof desc === "string" ? desc.trim().slice(0, 120) : "", cover: { kind: "auto" }, keep: true, createdAt: now, updatedAt: now };
    if (cover && cover.kind === "image" && cover.jpeg) {
      const jpeg = Buffer.from(cover.jpeg);
      if (!jpeg.length || jpeg.length > MAX_FOLDER_COVER) throw vaultError("too-large", "Ảnh bìa quá lớn.");
      record.cover = { kind: "image", jpeg: jpeg.toString("base64") };
    }
    const saved = await v.writeFolders({ ...live, [to]: record });
    session.touch();
    return { name: to, folders: publicFolders(saved, items) };
  });
  // Removes an empty folder (one with videos is removed by moving or deleting its videos).
  handle("vault:deleteFolder", async ({ name } = {}) => {
    const v = requireOpen();
    const from = String(name || "").trim();
    const items = await v.listItems();
    if (items.some((i) => !i.broken && i.group === from)) throw vaultError("not-empty", "Thư mục này còn video. Hãy chuyển hoặc xoá các video trước.");
    const folders = liveFolders(await v.readFolders(), items);
    delete folders[from];
    const saved = await v.writeFolders(folders);
    session.touch();
    return { folders: publicFolders(saved, items) };
  });
  handle("vault:readSubtitle", async ({ id, index = 0 }) => {
    const { buffer, name, ext } = await requireOpen().readSubtitle(id, index);
    return { text: decodeSub(buffer), name, ext };
  });
  // Subtitles of a video already in the vault ("Phụ đề…" in its menu, or a subtitle file dropped on its card), and
  // the "+ Phụ đề" button of a row in the transfer dialog (pick only: the files go in with the video).
  handle("vault:pickSubtitles", async () => {
    const result = await dialog.showOpenDialog(ctx.getMainWindow(), {
      title: "Chọn phụ đề",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "Phụ đề (SRT, VTT, ASS)", extensions: [...SUBTITLE_EXTS].map((e) => e.slice(1)) }]
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true, files: [] };
    return inspectSubtitles(result.filePaths);
  });
  handle("vault:inspectSubtitles", async ({ paths = [] } = {}) => inspectSubtitles(paths));
  // keep: indexes of the current list, in the new order (the first one plays by default); add: subtitle files.
  handle("vault:setSubtitles", async ({ id, keep = [], add = [] }) => {
    const v = requireOpen();
    session.touch();
    const list = (Array.isArray(keep) ? keep : []).filter((i) => Number.isInteger(i) && i >= 0).map((index) => ({ keep: index }));
    for (const p of Array.isArray(add) ? add : []) list.push(await readSubtitleSource(p));
    const item = await v.setSubtitles(id, list);
    remote.sync();
    return { item };
  });

  handle("vault:jobs", async () => ({ jobs: jobs.list() }));
  handle("vault:cancelJob", async ({ id }) => ({ changed: jobs.cancel(id) }));
  handle("vault:retryJob", async ({ id }) => ({ changed: jobs.retry(id) }));
  handle("vault:confirmJob", async ({ id }) => ({ changed: jobs.confirm(String(id || "")) }));
  handle("vault:prioritizeJob", async ({ id, now = false }) => {
    const result = jobs.prioritize(id, { now: Boolean(now) });
    return { changed: Boolean(result), preempted: result ? result.preempted : null };
  });
  handle("vault:removeJob", async ({ id }) => ({ changed: jobs.remove(id) }));
  handle("vault:clearFinishedJobs", async () => jobs.clearFinished());
  handle("vault:pauseJobs", async () => jobs.pauseAll());
  handle("vault:resumeJobs", async () => jobs.resumeAll());
  handle("vault:pauseJob", async ({ id }) => ({ changed: jobs.pause(String(id || "")) }));
  handle("vault:resumeJob", async ({ id }) => ({ changed: jobs.resume(String(id || "")) }));
  handle("vault:setPlayback", async ({ active }) => session.setPlayback(Boolean(active)));

  // ---- Kho trên iCloud GĐ4: watching a video that is only on the cloud -------------------------------------
  // The whole video comes down first (iCloud never streams), then it plays like any other; it is freed again after
  // watching unless "Giữ trên máy này" (VaultSet.fetchCloudVideo / keepCloudVideo / settleCloudViews).
  handle("vault:cloudInfo", async ({ id }) => ({ info: await requireOpen().cloudVideoInfo(String(id || "")) }));
  handle("vault:cloudProgress", async ({ id }) => requireOpen().cloudVideoProgress(String(id || "")));
  handle("vault:cloudFetch", async ({ id, keep = false }) => {
    const v = requireOpen();
    const itemId = String(id || "");
    if (!store.ITEM_ID_RE.test(itemId)) throw vaultError("not-found", "Không thấy video trong Kho.");
    session.touch();
    const info = await v.cloudVideoInfo(itemId);
    if (!info.cloud) return { here: true, kept: false };
    // Room on the drive that holds iCloud Drive: iCloud keeps a staging copy too while it downloads (~1.7x).
    if (!info.here && !info.downloading && !info.enoughSpace) {
      throw vaultError("disk-full", `Ổ ${info.drive} còn ${formatBytes(info.free)} trống, cần khoảng ${formatBytes(info.need)} trong lúc ${info.provider} tải video về.`);
    }
    const r = await v.fetchCloudVideo(itemId, { keep: Boolean(keep) });
    statsCache = null;
    await broadcast();
    if (r.cancelled) throw vaultError("cancelled", "Đã huỷ tải.");
    if (!r.ok) throw vaultError("download-failed", `${info.provider} không tải video về được${r.error ? ` (${String(r.error).slice(0, 120)})` : ""}. Kiểm tra mạng và ${info.provider} rồi thử lại.`);
    return { here: Boolean(r.here), kept: Boolean(r.kept) };
  });
  handle("vault:cloudCancel", async ({ id }) => ({ stopped: Boolean(await requireVault().cancelBringVideo(String(id || ""))) }));
  handle("vault:cloudKeep", async ({ id, keep }) => {
    const r = await requireOpen().keepCloudVideo(String(id || ""), Boolean(keep));
    statsCache = null;
    await broadcast();
    return r;
  });
  // The player shows a Kho video (id) or nothing (""): the one it shows is never freed meanwhile.
  handle("vault:holdCloud", async ({ id = "" }) => {
    if (vault && vault.holdCloudVideo) vault.holdCloudVideo(String(id || ""));
    return {};
  });

  // ---- Kho trên iCloud GĐ5: videos in the clear in iCloud Drive brought into the Kho on the cloud drive --------
  // A folder of iCloud Drive (not the Kho, nothing under a "." folder such as .Trash) -> its videos are imported into
  // the cloud drive one at a time (vault-jobs: download, encrypt, rename in, free; the original deleted in iCloud
  // once the encrypted copy is up, when asked).
  function cloudImportEntry() {
    const v = requireOpen();
    const entry = v.cloudEntry ? v.cloudEntry() : null;
    if (!entry || !entry.vault || !entry.cloud) throw vaultError("no-cloud", "Kho chưa có ổ iCloud Drive dùng được lúc này (Cài đặt › Kho riêng).");
    return { v, entry };
  }
  const inCloudRoot = (entry, p) => store.samePath(p, entry.cloud.root) || store.isInside(p, entry.cloud.root);
  const hiddenPart = (root, p) => path.relative(root, p).split(/[\\/]/).some((seg) => seg.startsWith("."));

  handle("vault:pickCloudFolder", async () => {
    const { v, entry } = cloudImportEntry();
    const w = ctx.getMainWindow();
    const result = await dialog.showOpenDialog(w, { title: `Chọn thư mục trong ${entry.cloud.provider} để đưa vào Kho`, defaultPath: entry.cloud.root, properties: ["openDirectory"] });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    const dir = path.resolve(result.filePaths[0]);
    if (!inCloudRoot(entry, dir)) throw vaultError("not-cloud", `Thư mục này không nằm trong ${entry.cloud.provider}. Video trên ổ của máy thì dùng "Chuyển vào Kho".`);
    if (v.contains(dir)) throw vaultError("inside-vault", "Thư mục này nằm trong Kho.");
    return { dir };
  });

  handle("vault:cloudImportPlan", async ({ dir = "" } = {}) => {
    const { v, entry } = cloudImportEntry();
    const folder = path.resolve(String(dir || ""));
    if (!dir || !inCloudRoot(entry, folder)) throw vaultError("not-cloud", `Chọn một thư mục trong ${entry.cloud.provider}.`);
    if (v.contains(folder)) throw vaultError("inside-vault", "Thư mục này nằm trong Kho.");
    if (!ctx.scanVideoFolder) throw vaultError("unavailable", "Không đọc được thư mục này.");
    // Names, sizes and cloud states only: nothing is read (each file only on the cloud would come down whole).
    const scan = await ctx.scanVideoFolder(folder);
    const name = path.basename(folder) || entry.cloud.provider;
    const files = (scan.videos || [])
      .filter((x) => !hiddenPart(folder, x.path) && !v.contains(x.path))
      .map((x) => ({
        path: x.path, name: x.name, title: path.basename(x.name, path.extname(x.name)), size: Number(x.size) || 0,
        sub: x.folder ? x.folder.split(/[\\/]/).filter(Boolean).join(" › ") : "", only: x.cloud ? x.cloud.only !== false : false,
        subtitles: x.subtitlePath ? [x.subtitlePath] : []
      }));
    const space = await freeFor(folder);
    const drive = path.parse(folder).root.replace(/\\$/, "");
    return { dir: folder, name, provider: entry.cloud.provider, files, truncated: Boolean(scan.truncated), drive, free: space ? space.free : null, reserve: jobs._cloudReserve(folder) };
  });

  handle("vault:cloudImport", async ({ files = [], deleteOriginal = true, format = "keep", quality } = {}) => {
    const { v, entry } = cloudImportEntry();
    session.touch();
    const clean = (Array.isArray(files) ? files : [])
      .filter((f) => f && typeof f.path === "string" && path.isAbsolute(f.path))
      .filter((f) => inCloudRoot(entry, path.resolve(f.path)) && !hiddenPart(entry.cloud.root, path.resolve(f.path)) && !v.contains(f.path) && fs.existsSync(f.path))
      .map((f) => ({
        path: path.resolve(f.path),
        size: Number(f.size) || 0,
        title: typeof f.title === "string" ? f.title.slice(0, 300) : "",
        group: typeof f.group === "string" ? f.group.trim().slice(0, 200) : "",
        subtitles: (f.subtitles || []).filter((s) => typeof s === "string" && path.isAbsolute(s)),
        memberId: entry.id,
        memberNote: `Từ ${entry.cloud.provider}, vào Kho trên ${entry.cloud.provider}`
      }));
    if (!clean.length) throw vaultError("nothing", `Không có video nào trong ${entry.cloud.provider} để đưa vào Kho.`);
    const q = QUALITIES.includes(quality) ? quality : settings().vaultQuality || "visual";
    const fmt = FORMATS.includes(format) ? format : "keep";
    const jobIds = jobs.enqueueImport(clean, { deleteOriginal: Boolean(deleteOriginal), purge: false, format: fmt, quality: q });
    log("info", `cloud: ${jobIds.length} video(s) from ${entry.cloud.provider} queued into the Kho there (originals ${deleteOriginal ? "deleted once up" : "kept"})`);
    return { jobIds };
  });
  // The player shows a staging copy (job id) or lets it go (""); letting go deletes it if its job is done.
  handle("vault:holdStaging", async ({ jobId = "" }) => {
    const job = jobId ? stagingJob(String(jobId)) : null;
    if (job) requireOpen();
    heldStaging = job ? job.source.path : "";
    await sweepStagingLeftovers();
    return { held: Boolean(job) };
  });
  handle("vault:touch", async () => session.touch());

  // ---- lifecycle --------------------------------------------------------------------------------------

  return {
    /** After app ready: protocol, Windows power events, open the configured vault. */
    async start({ protocol, powerMonitor }) {
      if (started) return;
      started = true;
      protocol.handle(SCHEME, (request) => handleProtocol(request));
      try {
        // After a screens-only lock the session is already locked: the kept keys still go when the PC sleeps.
        powerMonitor.on("suspend", () => {
          const before = Boolean(vault && vault.hasKey);
          if (keyHeld) doLock("suspend");
          else session.onSuspend();
          if (before && vault && vault.hasLock && !vault.hasKey) sleptWithWork = jobs.isActive() || pendingVaultDownloads().length > 0;
        });
        powerMonitor.on("resume", () => {
          jobs.onWake(); // an encoder that fails just after the wake continues from its part (vault-jobs.js)
          setTimeout(tellLockedAfterSleep, 4000);
        });
        powerMonitor.on("lock-screen", () => session.onScreenLock());
      } catch (error) {
        log("warn", `power events unavailable: ${error.message}`);
      }
      await openCurrent();
      await broadcast();
    },
    onSettingsChanged(next) {
      session.configure({ autoLockMin: next.vaultAutoLockMin, lockOnScreenLock: next.vaultLockOnScreenLock });
      totpGate.configure({ mode: next.vaultTotpAsk });
    },
    /** "Phím khẩn cấp": lock now (no animation: the renderer reads reason "panic"). True when it locked. */
    panicLock() {
      if (!vault || !vault.hasLock || vault.isLocked) {
        dropPending();
        return false;
      }
      doLock("panic");
      return true;
    },
    /** The window went to the tray ("Chạy ẩn"): lock when "Khoá khi thu xuống khay" is on. */
    trayLock() {
      if (settings().vaultLockOnTray === false || !vault || !vault.hasLock || vault.isLocked) return false;
      doLock("tray");
      return true;
    },
    /** main.js: the panic key could not be taken at start (another app holds it). */
    setPanicProblem: (text) => {
      panicProblem = String(text || "");
    },
    panicSettings: () => ({ on: settings().vaultPanicOn !== false, key: sanitizeAccelerator(settings().vaultPanicKey) || PANIC_KEY_DEFAULT }),
    /** Payload for "app:close-request" while vault jobs run, else null. */
    closeInfo() {
      if (!jobs.isActive()) return null;
      const summary = jobs.summary();
      // A move between drives running: the dialog says what is where if the app quits now (bảng O2).
      const mv = jobs.jobs.find((j) => j.type === "move-drive" && ["running", "queued", "paused"].includes(j.status));
      const letter = (id) => (vault && vault.letterOf ? vault.letterOf(id) : "") || "";
      const move = mv ? {
        to: letter(mv.options.to) || mv.options.toLetter || "",
        from: [...new Set((mv.items || []).filter((it) => it.st !== "done").map((it) => letter(it.from)).filter(Boolean))].join(", "),
        moved: mv.doneCount || 0,
        total: mv.count || 0
      } : null;
      // locked: the Kho is shut with its keys gone (Windows slept): nothing moves until the PIN (tray, 15/12).
      const locked = Boolean(vault && vault.hasLock && !vault.hasKey);
      return { kind: "vault", name: "Chuyển video vào Kho riêng", count: summary.active, percent: Math.floor(summary.percent || 0), etaSec: summary.etaSec, move, locked };
    },
    /** Windows ends the session (main.js saveForSessionEnd): the kept queue is written now, nothing is stopped. */
    saveNow: () => saveQueueNow(),
    stopForQuit: () => {
      saveQueueNow();
      quitting = true;
      return jobs.stopAll();
    },
    downloadStaging,
    importDownload,
    downloadTarget,
    stagingDirs,
    findDuplicates,
    removeReplacedItem,
    cancelDownloadJob,
    /** For airplay-server.js: list + media routes of the vault on the phone; emits "changed". */
    remote,
    isBusy: () => jobs.isActive(),
    // The tray menu while the window is hidden ("Chạy ẩn", background-tray.js)
    jobsPaused: () => Boolean(jobs.paused),
    pauseJobs: () => jobs.pauseAll(),
    resumeJobs: () => jobs.resumeAll(),
    shutdown() {
      if (!quitting) saveQueueNow();
      clearInterval(drivesTimer);
      clearTimeout(healthTimer);
      if (listsTimer) saveKnownLists();
      quitting = true;
      monitor.stop();
      jobs.stopAll(0).catch(() => {});
      try { remote.stop(); } catch {}
      if (blockerId !== null) {
        try { powerSaveBlocker.stop(blockerId); } catch {}
        blockerId = null;
      }
      dropPending();
      dropEnrol();
      if (vault) {
        vault.lock();
        vault.releaseSync();
      }
    }
  };
}

module.exports = { setupVault, SCHEME, SCHEME_PRIVILEGES, VAULT_SETTING_DEFAULTS, sanitizeVaultSettings, sanitizeEncodeStats, sanitizeAccelerator, qualityHintFrom, parseRange };
