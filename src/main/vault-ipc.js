// Wires the Vault ("Kho riêng") into the app: IPC (vault:*), the visubly-vault:// protocol that plays and shows
// vault items straight from memory (never decrypted to disk), auto-lock (idle / Windows sleep / screen lock),
// keep-awake + taskbar progress while jobs run, and the folder choice / move flow.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { Readable } = require("node:stream");
const vc = require("./vault-crypto");
const store = require("./vault-store");
const { VaultJobs, quickFingerprint, formatBytes, DEFAULT_RESERVE } = require("./vault-jobs");
const { VaultSession, AUTO_LOCK_CHOICES } = require("./vault-session");
const { DeviceStore, AttemptLimiter } = require("./vault-device");
const encoding = require("./vault-encode");
const hls = require("./vault-hls");
const { VaultRemote, parseRange } = require("./vault-remote");

const { vaultError } = vc;
const SCHEME = "visubly-vault";
const SCHEME_PRIVILEGES = { standard: true, secure: true, supportFetchAPI: true, stream: true };
const VIDEO_EXTS = new Set([".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".wmv", ".flv", ".ts", ".mts", ".m2ts"]);
const SUBTITLE_EXTS = new Set([".srt", ".vtt"]);
const FORMATS = ["keep", "av1", "hevc"];
const QUALITIES = ["visual", "compact"];
const MAX_IMPORT_FILES = 500;
const MAX_KNOWN_DIRS = 10;
const FAT32_MAX = 4 * 1024 ** 3 - 1;
const STATS_TTL_MS = 5000;

function sanitizeVaultSettings(input, base) {
  const next = {};
  next.vaultDir = typeof input.vaultDir === "string" && path.isAbsolute(input.vaultDir.trim()) ? path.normalize(input.vaultDir.trim()) : base.vaultDir;
  next.vaultKnownDirs = Array.isArray(input.vaultKnownDirs)
    ? [...new Set(input.vaultKnownDirs.filter((d) => typeof d === "string" && path.isAbsolute(d)).map((d) => path.normalize(d)))].slice(0, MAX_KNOWN_DIRS)
    : base.vaultKnownDirs;
  next.vaultFormat = FORMATS.includes(input.vaultFormat) ? input.vaultFormat : base.vaultFormat;
  next.vaultQuality = QUALITIES.includes(input.vaultQuality) ? input.vaultQuality : base.vaultQuality;
  next.vaultAutoLockMin = AUTO_LOCK_CHOICES.includes(Number(input.vaultAutoLockMin)) ? Number(input.vaultAutoLockMin) : base.vaultAutoLockMin;
  next.vaultLockOnScreenLock = typeof input.vaultLockOnScreenLock === "boolean" ? input.vaultLockOnScreenLock : base.vaultLockOnScreenLock;
  next.vaultDeleteOriginal = typeof input.vaultDeleteOriginal === "boolean" ? input.vaultDeleteOriginal : base.vaultDeleteOriginal;
  next.vaultRemote = typeof input.vaultRemote === "boolean" ? input.vaultRemote : base.vaultRemote;
  next.downloadToVault = typeof input.downloadToVault === "boolean" ? input.downloadToVault : base.downloadToVault;
  return next;
}

const VAULT_SETTING_DEFAULTS = Object.freeze({
  vaultDir: "",
  vaultKnownDirs: [],
  vaultFormat: "keep",
  vaultQuality: "visual",
  vaultAutoLockMin: 15,
  vaultLockOnScreenLock: true,
  vaultDeleteOriginal: false,
  vaultRemote: true,
  // "Lưu thẳng vào Kho riêng" switch of the download dialog (remembers the last choice).
  downloadToVault: false
});

function setupVault(ctx) {
  const { ipcMain, dialog, shell, powerSaveBlocker, Notification } = ctx;
  const log = (level, message) => ctx.log && ctx.log(level, `[vault] ${message}`);
  const send = (channel, payload) => ctx.sendToRenderer(channel, payload);

  const deviceStore = new DeviceStore({
    file: path.join(ctx.userDataDir, "vault-device.json"),
    canProtect: () => ctx.safeStorage && ctx.safeStorage.isEncryptionAvailable(),
    protect: (plain) => ctx.safeStorage.encryptString(plain.toString("base64")),
    unprotect: (stored) => Buffer.from(ctx.safeStorage.decryptString(stored), "base64"),
    log
  });
  const limiter = new AttemptLimiter({ store: deviceStore });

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

  const session = new VaultSession({
    autoLockMin: settings().vaultAutoLockMin,
    lockOnScreenLock: settings().vaultLockOnScreenLock,
    jobsActive: () => jobs.isActive()
  });

  const jobs = new VaultJobs({
    getVault: () => (status === "ready" ? vault : null),
    probe: (file) => probeMedia(file),
    makeThumb: (file, info) => makeThumbnail(file, info),
    trash: (file) => shell.trashItem(file),
    freeSpace: store.freeSpace,
    onMoveCommitted: async (target, oldVault) => {
      await switchTo(target, { carryKeyFrom: oldVault, forgetOld: true });
    },
    encoder: ctx.ffmpegPath ? {
      pick: async (format) => (await encoding.detectEncoders(ctx.ffmpegPath))[format] || null,
      fallback: async (name) => encoding.fallbackEncoder(await encoding.detectEncoders(ctx.ffmpegPath), name),
      analyze: (opts) => encoding.analyze({ ...opts, ffmpegPath: ctx.ffmpegPath }),
      encode: (opts) => encoding.encode({ ...opts, ffmpegPath: ctx.ffmpegPath }),
      extractSubtitles: (opts) => encoding.extractTextSubtitles({ ...opts, ffmpegPath: ctx.ffmpegPath })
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
      touch: () => session.touch()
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
        "format=duration,size,bit_rate,format_name:stream=index,codec_type,codec_name,codec_tag_string,width,height,pix_fmt,avg_frame_rate,r_frame_rate,color_transfer,color_primaries,color_space,bit_rate,channels:stream_tags=language,title,BPS:stream_disposition=attached_pic",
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

  function makeThumbnail(file, info) {
    return new Promise((resolve) => {
      if (!ctx.ffmpegPath) return resolve(null);
      const at = info && info.duration ? Math.min(info.duration * 0.1, 60) : 1;
      const chunks = [];
      let bytes = 0;
      const child = spawn(ctx.ffmpegPath, ["-hide_banner", "-loglevel", "error", "-ss", String(at), "-i", file,
        "-frames:v", "1", "-vf", "scale=320:-2", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "5", "pipe:1"],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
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
      prefs: { format: s.vaultFormat, quality: s.vaultQuality || "visual", autoLockMin: s.vaultAutoLockMin, lockOnScreenLock: s.vaultLockOnScreenLock, deleteOriginal: s.vaultDeleteOriginal, remote: s.vaultRemote !== false },
      waitMs: 0,
      autoLock: session.status(),
      jobs: jobs.summary(),
      moving: jobs.hasMove(),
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
      stats: await vaultStats(),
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
    const dir = settings().vaultDir;
    if (!dir) {
      status = "unconfigured";
      statusError = null;
      return;
    }
    let opened;
    try {
      opened = await store.Vault.open(dir);
    } catch (error) {
      // Folder gone (drive unplugged, renamed) or no header any more -> "missing"; unreadable header -> "broken".
      vault = null;
      status = !fs.existsSync(dir) || error.code === "not-vault" ? "missing" : "broken";
      statusError = { code: error.code || "broken", message: status === "missing" ? `Không tìm thấy Kho tại ${dir}.` : error.message };
      return;
    }
    const recovered = await store.recoverMove(opened).catch((error) => {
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
    await opened.cleanupTemp().catch(() => {});
    if (carryKeyFrom && carryKeyFrom.mk && carryKeyFrom.id === opened.id) {
      opened._setMasterKey(Buffer.from(carryKeyFrom.mk));
    }
    if (carryKeyFrom) carryKeyFrom.lock();
    vault = opened;
    status = "ready";
    statusError = null;
    rotateMediaKey();
    if (vault.hasLock && !vault.isLocked) session.unlocked();
    else session.locked();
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
    await ctx.saveSettings({ vaultDir: dir, vaultKnownDirs: known.slice(0, MAX_KNOWN_DIRS) });
    await openCurrent({ carryKeyFrom });
    jobs.onUnlocked();
    await broadcast();
  }

  // ---- folder choice ----------------------------------------------------------------------------------

  function blockedReason(dir) {
    if (!dir || !path.isAbsolute(dir)) return { code: "invalid", message: "Đường dẫn không hợp lệ." };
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
      else if (store.isInside(dir, plan.current.dir)) plan.blocked = { code: "inside-vault", message: "Thư mục mới không được nằm trong Kho hiện tại." };
      else if (store.isInside(plan.current.dir, dir) && resolved.kind === "existing") plan.blocked = { code: "nested", message: "Không thể chọn một Kho chứa Kho hiện tại." };
    }
    if (jobs.isActive()) plan.blocked = plan.blocked || { code: "busy", message: "Hãy chờ các việc trong Tiến trình xong hoặc huỷ chúng trước khi đổi thư mục Kho." };

    const volume = await volumeInfo(dir);
    plan.volume = volume;
    if (volume.driveType === "removable") plan.warnings.push({ code: "removable", message: "Đây là ổ rời (USB). Khi rút ổ, Kho sẽ không mở được." });
    if (volume.driveType === "network") plan.warnings.push({ code: "network", message: "Đây là ổ mạng: có thể chậm và mất kết nối." });
    if (volume.fs === "FAT32") plan.warnings.push({ code: "fat32", message: "Ổ này định dạng FAT32 nên không chứa được video lớn hơn 4 GB." });

    const current = plan.current;
    if (current && current.available && plan.kind !== "same") {
      plan.sameVolume = await store.sameVolume(current.dir, dir);
      const hasData = current.count > 0;
      if (plan.kind === "create") {
        const moveBlocked = volume.fs === "FAT32" && current.largest > FAT32_MAX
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

  function doLock(reason) {
    if (!vault || !vault.hasLock || vault.isLocked) return;
    vault.lock();
    rotateMediaKey();
    session.locked();
    jobs.onLocked();
    send("vault:locked", { reason });
    broadcast();
  }

  /** Runs a PIN check through the wrong-PIN back-off. */
  async function withPin(v, fn) {
    const gate = limiter.check(v.id);
    if (!gate.allowed) throw Object.assign(vaultError("wait", `Nhập sai nhiều lần. Thử lại sau ${Math.ceil(gate.waitMs / 1000)} giây.`), { waitMs: gate.waitMs });
    try {
      const result = await fn();
      limiter.success(v.id);
      return result;
    } catch (error) {
      if (error.code === "wrong-pin") {
        const { waitMs, failures } = limiter.fail(v.id);
        error.waitMs = waitMs;
        error.failures = failures;
        if (waitMs) error.message = `Sai mã PIN. Thử lại sau ${Math.ceil(waitMs / 1000)} giây.`;
      }
      throw error;
    }
  }

  function afterUnlock() {
    rotateMediaKey();
    session.unlocked();
    jobs.onUnlocked();
    statsCache = null;
  }

  // ---- import helpers ---------------------------------------------------------------------------------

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
        if (store.isVaultFolderSync(p) || store.samePath(p, v.dir) || store.isInside(p, v.dir)) {
          skipped += 1;
          continue;
        }
        const scan = await ctx.scanVideoFolder(p);
        for (const video of scan.videos || []) {
          candidates.push({ path: video.path, group: group || scan.name || "", subtitles: video.subtitlePath ? [video.subtitlePath] : [] });
        }
        if (scan.truncated) truncated = true;
      } else if (VIDEO_EXTS.has(path.extname(p).toLowerCase())) {
        candidates.push({ path: p, group, subtitles: [] });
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
    let unmatchedSubs = 0;
    for (const sub of droppedSubs) {
      const owner = unique.find((c) => subtitleMatches(c.path, sub));
      if (owner) {
        if (!owner.subtitles.some((s) => store.samePath(s, sub))) owner.subtitles.push(sub);
      } else {
        unmatchedSubs += 1;
      }
    }
    const existing = new Map();
    for (const item of await v.listItems()) if (item.quick) existing.set(item.quick, item.title);
    const encrypted = v.hasLock;
    const files = await mapLimit(unique, 4, async (c) => {
      const entry = { path: c.path, name: path.basename(c.path), title: path.basename(c.path, path.extname(c.path)), group: c.group, subtitles: c.subtitles, size: 0 };
      try {
        const stat = await fs.promises.stat(c.path);
        entry.size = stat.size;
        if (store.isInside(c.path, v.dir)) return { ...entry, error: { code: "inside-vault", message: "Đã nằm trong thư mục Kho." } };
        if (!entry.subtitles.length && ctx.findSubtitle) {
          const sub = await ctx.findSubtitle(c.path).catch(() => null);
          if (sub) entry.subtitles = [sub];
        }
        const info = await probeMedia(c.path);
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
        const quick = await quickFingerprint(c.path, stat.size);
        if (existing.has(quick)) entry.duplicateOf = existing.get(quick);
        entry.sameVolume = await store.sameVolume(c.path, v.dir);
        entry.subtitles = entry.subtitles.map((s) => ({ path: s, name: path.basename(s) }));
        return entry;
      } catch (error) {
        return { ...entry, error: { code: "unreadable", message: "Không đọc được file." } };
      }
    });
    return {
      files,
      skipped,
      unmatchedSubtitles: unmatchedSubs,
      truncated,
      encrypted,
      free: await freeFor(v.dir),
      reserveBytes: DEFAULT_RESERVE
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

  async function handleProtocol(request) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("Bad request", { status: 400 });
    }
    const kind = url.hostname;
    const id = decodeURIComponent(url.pathname.replace(/^\/+/, "")).split("/")[0];
    if (!vault || status !== "ready") return new Response("Vault unavailable", { status: 404 });
    if (vault.isLocked) return new Response("Locked", { status: 403 });
    if (jobs.hasMove()) return new Response("Busy", { status: 409 });
    if (!store.ITEM_ID_RE.test(id)) return new Response("Not found", { status: 404 });
    if (url.searchParams.get("k") !== mediaKey) return new Response("Expired link", { status: 403 });
    session.touch();
    try {
      if (kind === "thumb") {
        const buffer = await vault.readThumb(id);
        if (!buffer) return new Response("No thumbnail", { status: 404 });
        return new Response(buffer, { status: 200, headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" } });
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
          return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
        }
        const [start, end] = range || [0, size - 1];
        const stream = vc.readerStream(reader, start, end, { onData: () => session.touch() });
        const headers = {
          "Content-Type": store.videoMime(meta.ext),
          "Accept-Ranges": "bytes",
          "Content-Length": String(Math.max(0, end - start + 1)),
          "Cache-Control": "no-store"
        };
        if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
        return new Response(Readable.toWeb(stream), { status: range ? 206 : 200, headers });
      }
    } catch (error) {
      if (error.code === "not-found") return new Response("Not found", { status: 404 });
      if (error.code === "locked") return new Response("Locked", { status: 403 });
      log("warn", `protocol ${kind} ${id}: ${error.code || ""} ${error.message}`);
      return new Response("Unavailable", { status: 500 });
    }
    return new Response("Not found", { status: 404 });
  }

  // ---- jobs side effects ------------------------------------------------------------------------------

  function updateProgressUi() {
    const summary = jobs.summary();
    const active = summary.active > 0;
    if (active && blockerId === null) {
      try { blockerId = powerSaveBlocker.start("prevent-app-suspension"); } catch {}
    }
    if (!active && blockerId !== null) {
      try { powerSaveBlocker.stop(blockerId); } catch {}
      blockerId = null;
    }
    const w = ctx.getMainWindow();
    if (!w || w.isDestroyed() || (ctx.otherProgressActive && ctx.otherProgressActive())) return;
    try {
      if (!active) w.setProgressBar(-1);
      else if (summary.paused) w.setProgressBar(Math.max(0.01, (summary.percent || 0) / 100), { mode: "paused" });
      else w.setProgressBar(Math.max(0.01, (summary.percent || 0) / 100));
    } catch {}
  }

  jobs.on("update", (list) => {
    send("vault:jobs", list);
    updateProgressUi();
    reportDownloadJobs(list);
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

  /** Folder for downloads going into the vault; the vault may be locked (the import then waits for the PIN). */
  async function downloadStaging() {
    requireReadyForDownloads();
    const dir = path.join(vault.dir, store.INCOMING_DIR);
    await fs.promises.mkdir(dir, { recursive: true });
    if (process.platform === "win32") execFile("attrib", ["+h", dir], { windowsHide: true }, () => {});
    return dir;
  }

  function importDownload({ file, title = "", format, quality, downloadId }) {
    requireReadyForDownloads();
    if (!file || !store.isInside(file, path.join(vault.dir, store.INCOMING_DIR))) {
      throw vc.vaultError("bad-source", "File tải về không nằm trong thư mục chờ của Kho riêng.");
    }
    const s = settings();
    const chosenFormat = FORMATS.includes(format) ? format : s.vaultFormat || "keep";
    const chosenQuality = QUALITIES.includes(quality) ? quality : s.vaultQuality || "visual";
    const [jobId] = jobs.enqueueImport([{ path: file, title, origin: "download" }], { format: chosenFormat, quality: chosenQuality, discardSource: true });
    if (!jobId) throw vc.vaultError("busy", "Video này đang được chuyển vào Kho riêng.");
    const job = jobs.list().find((j) => j.id === jobId);
    downloadJobs.set(jobId, { downloadId, status: "", path: file, title });
    if (job) reportDownloadJobs([job]);
    return { jobId };
  }
  jobs.on("idle", (counts) => {
    statsCache = null;
    session.onJobsIdle();
    broadcast();
    const w = ctx.getMainWindow();
    if ((counts.done || counts.failed) && settings().notifyOnComplete !== false && Notification.isSupported() && (!w || !w.isFocused())) {
      // Never put video names in notifications: the vault may be private.
      const body = counts.failed ? `Xong ${counts.done} việc, ${counts.failed} việc bị lỗi.` : `Đã xong ${counts.done} việc.`;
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
      if (!["wrong-pin", "wait", "locked", "cancelled"].includes(error.code)) log("warn", `${channel}: ${error.code || ""} ${error.message}`);
      return { ok: false, error: { code: error.code || "failed", message: error.message, waitMs: error.waitMs || 0, failures: error.failures || 0 } };
    }
  });

  handle("vault:getState", async () => ({ state: await publicState() }));
  handle("vault:reload", async () => {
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
    if (typeof prefs.deleteOriginal === "boolean") partial.vaultDeleteOriginal = prefs.deleteOriginal;
    if (typeof prefs.remote === "boolean") partial.vaultRemote = prefs.remote;
    await ctx.saveSettings(partial);
    await broadcast();
  });

  handle("vault:unlock", async ({ pin }) => {
    const v = requireVault();
    if (!v.hasLock || !v.isLocked) return {};
    await withPin(v, () => v.unlockWithPin(pin, device()));
    afterUnlock();
    await broadcast();
  });
  handle("vault:unlockRecovery", async ({ code, newPin }) => {
    const v = requireVault();
    if (!v.hasLock) return {};
    if (newPin !== undefined && !vc.normalizePin(newPin)) throw vaultError("bad-pin", "Mã PIN mới phải gồm đúng 4 chữ số.");
    await v.unlockWithRecovery(code);
    if (newPin !== undefined) await v.setDevicePin(newPin, device());
    limiter.success(v.id);
    afterUnlock();
    await broadcast();
  });
  handle("vault:lock", async ({ force = false } = {}) => {
    const v = requireVault();
    if (!v.hasLock) throw vaultError("no-lock", "Kho này chưa có khoá.");
    const running = jobs.list().filter((j) => ["running", "paused", "queued"].includes(j.status) && j.type !== "move");
    if (running.length && !force) throw vaultError("jobs-running", "Đang có video được chuyển. Khoá Kho sẽ tạm dừng việc này cho đến khi mở khoá lại.");
    doLock("manual");
  });
  handle("vault:enableLock", async ({ pin }) => {
    const v = requireOpen();
    const { recoveryCode } = await v.enableLock(pin, device());
    afterUnlock();
    const plain = (await v.listItems()).filter((item) => !item.encrypted && !item.broken);
    let jobId = null;
    if (plain.length) [jobId] = jobs.enqueueEncryptAll();
    await broadcast();
    return { recoveryCode, jobId, toEncrypt: plain.length };
  });
  handle("vault:disableLock", async ({ pin }) => {
    const v = requireVault();
    if (!v.hasLock) return {};
    if (jobs.hasMove()) throw vaultError("busy", "Kho đang được chuyển sang thư mục khác.");
    await withPin(v, () => (v.isLocked ? v.unlockWithPin(pin, device()) : v.verifyPin(pin, device())));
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
  handle("vault:changePin", async ({ oldPin, newPin }) => {
    const v = requireVault();
    await withPin(v, () => v.changePin(oldPin, newPin, device()));
    await broadcast();
  });
  handle("vault:newRecoveryCode", async ({ pin }) => {
    const v = requireVault();
    await withPin(v, () => v.verifyPin(pin, device()));
    v.requireUnlocked();
    return { recoveryCode: await v.newRecoveryCode() };
  });

  handle("vault:list", async () => {
    const v = requireOpen();
    session.touch();
    const k = encodeURIComponent(mediaKey);
    const items = (await v.listItems()).map((item) => ({
      ...item,
      mediaUrl: `${SCHEME}://media/${item.id}?k=${k}`,
      thumbUrl: item.hasThumb ? `${SCHEME}://thumb/${item.id}?k=${k}` : null
    }));
    return { items, mediaKey };
  });
  handle("vault:prepareImport", async (arg) => {
    session.touch();
    return prepareImport(arg);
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
  handle("vault:encoders", async ({ force = false } = {}) => {
    if (!ctx.ffmpegPath) return { hevc: null, av1: null };
    const found = await encoding.detectEncoders(ctx.ffmpegPath, { force: Boolean(force) });
    return { hevc: found.hevc, av1: found.av1 };
  });
  handle("vault:import", async ({ files = [], deleteOriginal = false, format = "keep", quality }) => {
    const v = requireOpen();
    session.touch();
    await ctx.saveSettings({ vaultDeleteOriginal: Boolean(deleteOriginal) });
    const clean = files
      .filter((f) => f && typeof f.path === "string" && path.isAbsolute(f.path) && !store.isInside(f.path, v.dir))
      .map((f) => ({
        path: f.path,
        size: Number(f.size) || 0,
        group: typeof f.group === "string" ? f.group : "",
        title: typeof f.title === "string" ? f.title : "",
        subtitles: (f.subtitles || []).map((s) => (typeof s === "string" ? s : s && s.path)).filter((s) => typeof s === "string" && path.isAbsolute(s))
      }));
    const q = QUALITIES.includes(quality) ? quality : settings().vaultQuality || "visual";
    if (FORMATS.includes(format)) await ctx.saveSettings({ vaultFormat: format, vaultQuality: q });
    return { jobIds: jobs.enqueueImport(clean, { deleteOriginal, format, quality: q }) };
  });
  handle("vault:selectExportDir", async () => {
    const w = ctx.getMainWindow();
    const result = await dialog.showOpenDialog(w, { title: "Chọn nơi lưu video lấy ra khỏi Kho", properties: ["openDirectory", "createDirectory"] });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    return { dir: result.filePaths[0], free: await freeFor(result.filePaths[0]) };
  });
  handle("vault:export", async ({ ids = [], destDir, removeFromVault = false }) => {
    const v = requireOpen();
    if (!destDir || !path.isAbsolute(destDir)) throw vaultError("no-dest", "Chưa chọn thư mục để lấy video ra.");
    const items = (await v.listItems()).filter((item) => ids.includes(item.id) && !item.broken);
    return { jobIds: jobs.enqueueExport(items, { destDir, removeFromVault }) };
  });
  handle("vault:deleteItems", async ({ ids = [] }) => {
    const v = requireOpen();
    const busy = new Set(jobs.list().filter((j) => j.type === "export" && ["queued", "running", "paused", "waiting-unlock"].includes(j.status)).map((j) => j.itemId));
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
  handle("vault:setResume", async ({ id, position }) => {
    const seconds = Number(position);
    const valid = position != null && Number.isFinite(seconds) && seconds > 0;
    await requireOpen().updateMeta(id, { resume: valid ? { position: Math.round(seconds * 10) / 10 } : null });
  });
  handle("vault:readSubtitle", async ({ id, index = 0 }) => {
    const { buffer, name, ext } = await requireOpen().readSubtitle(id, index);
    return { text: ctx.decodeSubtitle ? ctx.decodeSubtitle(buffer) : buffer.toString("utf8"), name, ext };
  });

  handle("vault:jobs", async () => ({ jobs: jobs.list() }));
  handle("vault:cancelJob", async ({ id }) => ({ changed: jobs.cancel(id) }));
  handle("vault:retryJob", async ({ id }) => ({ changed: jobs.retry(id) }));
  handle("vault:removeJob", async ({ id }) => ({ changed: jobs.remove(id) }));
  handle("vault:clearFinishedJobs", async () => jobs.clearFinished());
  handle("vault:pauseJobs", async () => jobs.pauseAll());
  handle("vault:resumeJobs", async () => jobs.resumeAll());
  handle("vault:setPlayback", async ({ active }) => session.setPlayback(Boolean(active)));
  handle("vault:touch", async () => session.touch());

  // ---- lifecycle --------------------------------------------------------------------------------------

  return {
    /** After app ready: protocol, Windows power events, open the configured vault. */
    async start({ protocol, powerMonitor }) {
      if (started) return;
      started = true;
      protocol.handle(SCHEME, (request) => handleProtocol(request));
      try {
        powerMonitor.on("suspend", () => session.onSuspend());
        powerMonitor.on("lock-screen", () => session.onScreenLock());
      } catch (error) {
        log("warn", `power events unavailable: ${error.message}`);
      }
      await openCurrent();
      await broadcast();
    },
    onSettingsChanged(next) {
      session.configure({ autoLockMin: next.vaultAutoLockMin, lockOnScreenLock: next.vaultLockOnScreenLock });
    },
    /** Payload for "app:close-request" while vault jobs run, else null. */
    closeInfo() {
      if (!jobs.isActive()) return null;
      const summary = jobs.summary();
      return { kind: "vault", name: "Chuyển video vào Kho riêng", count: summary.active, percent: Math.floor(summary.percent || 0), etaSec: summary.etaSec };
    },
    stopForQuit: () => {
      quitting = true;
      return jobs.stopAll();
    },
    downloadStaging,
    importDownload,
    /** For airplay-server.js: list + media routes of the vault on the phone; emits "changed". */
    remote,
    isBusy: () => jobs.isActive(),
    shutdown() {
      quitting = true;
      jobs.stopAll(0).catch(() => {});
      try { remote.stop(); } catch {}
      if (blockerId !== null) {
        try { powerSaveBlocker.stop(blockerId); } catch {}
        blockerId = null;
      }
      if (vault) {
        vault.lock();
        vault.releaseSync();
      }
    }
  };
}

module.exports = { setupVault, SCHEME, SCHEME_PRIVILEGES, VAULT_SETTING_DEFAULTS, sanitizeVaultSettings, parseRange };
