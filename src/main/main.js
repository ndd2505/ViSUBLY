const { app, BrowserWindow, ipcMain, dialog, powerSaveBlocker, shell, Notification, nativeImage, nativeTheme, protocol, safeStorage, clipboard, globalShortcut, Tray, Menu, net } = require("electron");
const { spawn, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const airplayServer = require("./airplay-server");
const { LanHttps } = require("./lan-https");
const { lanAddresses } = require("./lan-address");
const videoEnhance = require("./video-enhance");
const { resolveFfmpegPath, resolveFfprobePath, resolveUpscalerPath } = require("./ffmpeg-path");
const audioTools = require("./audio-tools");
const { setupUpscale } = require("./upscale-ipc");
const { setupVault, SCHEME: VAULT_SCHEME, SCHEME_PRIVILEGES: VAULT_SCHEME_PRIVILEGES, VAULT_SETTING_DEFAULTS, sanitizeVaultSettings } = require("./vault-ipc");
const { isVaultFolderSync } = require("./vault-store");
const dups = require("./download-dups");
const dlControl = require("./download-control");
const megaLinks = require("./mega");
const { lowerPriority } = require("./proc-priority");
const { createSeekPreviewStore } = require("./seek-preview");
const { decodeSubtitleBuffer } = require("./subtitle-text");
const { createWatchState } = require("./watch-state");
const { LibraryIndex, libraryId } = require("./library-index");
const { TvStreamer } = require("./tv-stream");
const { TvPreviewStore } = require("./tv-preview");
const { createAfterAll, powerCommand } = require("./after-all");
const { createBackgroundTray } = require("./background-tray");
const { discardFile } = require("./discard-file");
const { readJsonFile, keepAside, writeJsonAtomic } = require("./safe-json");
const { createKeepAwake } = require("./keep-awake");
const { createCloudFiles } = require("./cloud-files");

// Vault items play from memory through visubly-vault:// (vault-ipc.js). Privileged schemes must be registered
// before the app is ready; "stream" lets <video> request byte ranges (seeking).
protocol.registerSchemesAsPrivileged([{ scheme: VAULT_SCHEME, privileges: VAULT_SCHEME_PRIVILEGES }]);

const projectRoot = path.resolve(__dirname, "..", "..");
// build/icon.* is shipped inside app.asar (see package.json build.files), so this works packaged and in dev.
const appIconPath = path.join(projectRoot, "build", process.platform === "win32" ? "icon.ico" : "icon.png");
const notificationIconPath = path.join(projectRoot, "build", "icon.png");

let mainWindow;
let airplayPowerBlockerId = null;
let downloadPowerBlockerId = null;
// "recording" = Ghi từ trình phát (recorder.js): keeps the PC awake and holds "Khi xong tất cả" like a download.
// "retrying" = waiting to try again by itself (download-control.js). "paused" (Tạm dừng, 20/12) is not busy: it does not
// keep the PC awake, does not ask before closing and does not hold "Khi xong tất cả".
const downloadBusyStatuses = new Set(["queued", "retrying", "active", "preparing", "muxing", "recording"]);
const downloadRunningStatuses = new Set(["active", "preparing", "muxing", "recording"]);
let airplayPowerBlockerStopTimer = null;
let appQuitting = false;
// settings.json held at start (loadSettings): not written over this run until the user changes a setting. Declared
// up here: loadSettings runs while main.js is still being read.
let settingsReadOnly = false;
let afterAll = null; // "Khi xong tất cả" (after-all.js), created once the queues exist

// Runtime data root: VISUBLY_RUNTIME_DIR > packaged userData (%APPDATA%\Visubly Studio) > <projectRoot>/.runtime (dev).
const runtimeRoot = path.resolve(
  process.env.VISUBLY_RUNTIME_DIR || (app.isPackaged ? app.getPath("userData") : path.join(projectRoot, ".runtime"))
);
const runtimePaths = {
  userData: path.join(runtimeRoot, "user-data"),
  sessionData: path.join(runtimeRoot, "session-data"),
  cache: path.join(runtimeRoot, "cache"),
  logs: path.join(runtimeRoot, "logs"),
  crashDumps: path.join(runtimeRoot, "crash-dumps"),
  temp: path.join(runtimeRoot, "temp")
};
const engineTempDir = path.join(runtimePaths.temp, "engine");
const settingsPath = path.join(runtimePaths.userData, "settings.json");
const mainLogPath = path.join(runtimePaths.logs, "main.log");
// The PC really stays awake while work runs (keep-awake.js: SYSTEM request through visubly-upscaler.exe). Declared
// before the vault / upscale set-up below, which take it.
const keepAwake = createKeepAwake({ helperPath: resolveUpscalerPath(), log: (level, message) => logMain(level, message) });
// iCloud Drive / OneDrive files that are only on the cloud (cloud-files.js): never read by themselves, downloaded on ask.
const cloudFiles = createCloudFiles({ helperPath: resolveUpscalerPath(), log: (level, message) => logMain(level, message) });
cloudFiles.loadRoots(); // the sync roots from the registry, ready before the first folder scan or Kho check
// Queue written by pre-1.0 dev builds; copied (never moved) into the new data dir on first run.
const legacyQueuePath =
  process.platform === "win32" ? path.join("D:\\", "Projects", "ViSUBLY", ".runtime", "user-data", "download-queue.json") : "";

// Downloader engine: packaged -> bundled PyInstaller exe in resources/engine; dev -> Python + engine/downloader.
const engineExecutableName = process.platform === "win32" ? "visubly-downloader.exe" : "visubly-downloader";
const bundledEnginePath = app.isPackaged ? path.join(process.resourcesPath, "engine", engineExecutableName) : "";
const devEngineDir =
  (!app.isPackaged && process.env.VISUBLY_EXTRACTING_VIDEO_DIR) || path.join(projectRoot, "engine", "downloader");
const runnerScript = path.join(devEngineDir, "hls2mp4_runner.py");
const legacyPythonPath = path.join(os.homedir(), "AppData", "Local", "Programs", "Python", "Python312", "python.exe");
const ffmpegPath = resolveFfmpegPath();
const runnerTimeoutMs = 120000;
let resolvedEngine = null;

const videoFolderExtensions = new Set([
  ".mp4",
  ".m4v",
  ".mov",
  ".mkv",
  ".webm",
  ".avi",
  ".wmv",
  ".flv",
  ".ts",
  ".mts",
  ".m2ts"
]);
const subtitleFolderExtensions = new Set([".srt", ".vtt"]);
const maxFolderVideos = 1000;
const airplayPowerBlockerGraceMs = Math.max(0, Number(process.env.VISUBLY_AIRPLAY_AWAKE_GRACE_MS || 120000));
const airplayPowerBlockerMode =
  process.env.VISUBLY_AIRPLAY_KEEP_DISPLAY_AWAKE === "1" ? "prevent-display-sleep" : "prevent-app-suspension";
const downloadStatePath = path.join(runtimePaths.userData, "download-queue.json");
const maxParallelDownloadProcesses = 3;
// "Tải ngay" starts a row beyond the parallel setting, up to this many downloads at once.
const maxRunNowDownloads = 4;
const downloadStateFlushMs = 300;
// Progress ticks reach the window every 300 ms but the queue file at most every 2 s: a restart continues active
// items from their kept parts and the engine's first progress says where they are. Status changes are written at once.
const downloadPersistMs = 2000;
const defaultSettings = Object.freeze({
  downloadDir: "",
  maxParallelDownloads: 2,
  segmentWorkers: 8,
  notifyOnComplete: true,
  // "Giữ máy chạy tới khi xong": no system sleep while downloads or vault jobs run (screen may turn off / lock).
  keepAwakeUntilDone: true,
  // "Xoá hẳn file, không qua Thùng rác" (16/12): files the app throws away are deleted for good: a download removed
  // with "Xoá video", the older copy replaced by a re-download, the original after a transfer into the Kho (there it
  // is the default of the dialog's box, chosen per transfer). discard-file.js.
  skipRecycleBin: false,
  // The window's X while work runs (downloads, Kho riêng, upscale): "ask" (dialog), "hide" (keep running from the
  // notification area, background-tray.js) or "quit" (stop it; the vault queue and downloads go on at the next start).
  // With nothing running X always quits.
  closeAction: "ask",
  seasonalTheme: true, // logo + launch screen follow Giáng sinh / Tết Dương lịch / Tết Âm lịch (src/renderer/season.js)
  saveResume: true, // "Lưu vị trí xem tiếp" for ordinary videos (PC + iPhone); Kho riêng always keeps its own
  // Last choice of the capture dialog's “Gắn ảnh bìa” box (shown only with “Lưu thẳng vào Kho riêng”): MP4 downloads
  // into the vault get the page image the Chrome extension sends as cover art, else a representative frame.
  coverOnDownload: true,
  captureBridgeEnabled: true,
  captureBridgePort: 47653,
  // Browser captures shorter than this (previews, ads) are hidden in the extension; 0 = off.
  ignoreShortVideosSec: 120,
  theme: "dark",
  // Start the iPhone Remote server with the app once at least one phone is trusted.
  remoteAutoStart: true,
  // iPhone opens the Remote on visubly.duytheegg.xyz/remote over HTTPS (lan-https.js); off = plain http QR only.
  remoteHttps: true,
  // Real-time GPU video super resolution when the device supports it (see video-enhance.js).
  videoEnhance: true,
  // Âm thanh: output device, profiles, listening modes, Dolby/DTS handling (audio-tools.js, renderer audio.js).
  audio: audioTools.AUDIO_DEFAULTS,
  // Vault / "Kho riêng" (vault-ipc.js). vaultDir and vaultKnownDirs change only through vault:setFolder.
  ...VAULT_SETTING_DEFAULTS
});
const themeModes = new Set(["dark", "light", "system"]);
const closeActions = new Set(["ask", "hide", "quit"]);
const ignoreShortVideoChoices = new Set([0, 30, 60, 120, 300]);
const themeBackgrounds = { dark: "#0E0C12", light: "#F2EFE8" };
// Finished items stay listed until the user clears them; keep the newest ones only.
const maxKeptDoneItems = 200;
let settings = { ...defaultSettings };
const downloadQueue = {
  items: [],
  activeIds: new Set(),
  processes: new Map(),
  parallelItems: defaultSettings.maxParallelDownloads,
  localWorkers: defaultSettings.segmentWorkers
};
let downloadStateFlushTimer = null;
// MEGA "hạn mức tải": until then no MEGA row starts (one limit for the whole computer). queueWakeTimer starts
// the queue again when the earliest waiting row may go.
let megaQuotaUntil = 0;
let queueWakeTimer = null;
let downloadPersistTimer = null;
const activeNotifications = new Set();
// "Đang tải tiếp 2 video dừng khi đóng app lúc 23:40": shown once after a start that continued downloads (2A, 20/12).
let downloadRestart = null;
let downloadNetOnline = true;

// Browser capture bridge (src/main/capture-bridge.js is optional; the app runs without it).
const captureBridgeModulePath = path.join(__dirname, "capture-bridge.js");
const pendingCaptureTtlMs = 60 * 60 * 1000;
const pendingCaptures = new Map();
let captureBridge = null;
let captureBridgeError = "";
let captureBridgeTransition = Promise.resolve();

for (const dir of Object.values(runtimePaths)) {
  fs.mkdirSync(dir, { recursive: true });
}

for (const [name, dir] of Object.entries(runtimePaths)) {
  try {
    app.setPath(name, dir);
  } catch {
    // Some Electron versions/platforms do not allow overriding every path.
  }
}

// --- Files opened from Windows ("Open with", default app, drag onto the exe) ---
// Registered for these via build.fileAssociations; subtitles can be opened onto the current video.
const openableFileExtensions = new Set([".mp4", ".m4v", ".mkv", ".webm", ".mov", ".srt", ".vtt"]);
let pendingOpenFiles = [];
let openFilesRendererReady = false;
let openFilesFlushTimer = null;

function extractOpenPaths(argv = [], cwd = process.cwd()) {
  const paths = [];
  // argv[0] is the exe; in dev argv[1] is the app dir ("."), which fails the isFile check below.
  for (const raw of argv.slice(1)) {
    const arg = String(raw || "").trim().replace(/^"(.*)"$/, "$1");
    if (!arg || arg.startsWith("-")) continue;
    if (!openableFileExtensions.has(path.extname(arg).toLowerCase())) continue;
    const resolved = path.resolve(cwd || process.cwd(), arg);
    try {
      if (fs.statSync(resolved).isFile()) paths.push(resolved);
    } catch {
      // Not a file we can open.
    }
  }
  return paths;
}

// Explorer starts one process per selected file, so batch paths that arrive close together.
function queueOpenFiles(paths) {
  if (!paths || !paths.length) return;
  for (const p of paths) if (!pendingOpenFiles.includes(p)) pendingOpenFiles.push(p);
  if (!openFilesRendererReady) return; // The renderer pulls them with app:takeOpenFiles on boot.
  clearTimeout(openFilesFlushTimer);
  openFilesFlushTimer = setTimeout(() => {
    const batch = pendingOpenFiles;
    pendingOpenFiles = [];
    if (!sendToRenderer("app:open-files", { paths: batch })) pendingOpenFiles = batch;
  }, 350);
}

ipcMain.handle("app:takeOpenFiles", () => {
  openFilesRendererReady = true;
  const batch = pendingOpenFiles;
  pendingOpenFiles = [];
  return batch;
});

// Must run after app.setPath("userData") because the lock lives in the user data dir.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, commandLine, workingDirectory) => {
    focusMainWindow();
    queueOpenFiles(extractOpenPaths(commandLine, workingDirectory));
  });
  // macOS delivers files through open-file (also before ready); kept for the future Mac build.
  app.on("open-file", (event, filePath) => {
    event.preventDefault();
    queueOpenFiles(extractOpenPaths(["", filePath]));
    if (app.isReady()) focusMainWindow();
  });
  queueOpenFiles(extractOpenPaths(process.argv, process.cwd()));
  // Trusted phones are stored next to the other user data; the PNG icon is served to the phone page.
  // Home Screen icon of the iPhone Remote: the egg logo on a dark square (iOS shows transparency as black).
airplayServer.configure({ dataDir: runtimePaths.userData, iconPath: path.join(projectRoot, "build", "apple-touch-icon.png"), appVersion: app.getVersion() });
  const legacy = migrateLegacyQueue();
  settings = loadSettings(legacy);
  applySettingsToQueue();
  applyThemeSource();
  // loadDownloadQueue() runs at the end of this file, once every constant it reaches exists.
}

// themeSource drives prefers-color-scheme in the renderer and native widgets (scrollbars, dialogs).
function applyThemeSource() {
  try {
    nativeTheme.themeSource = themeModes.has(settings.theme) ? settings.theme : "dark";
  } catch {
    // Older platforms may reject a theme source; the renderer still applies data-theme.
  }
}

function resolvedTheme() {
  if (settings.theme === "light") return "light";
  if (settings.theme === "system") return nativeTheme.shouldUseDarkColors ? "dark" : "light";
  return "dark";
}

function syncWindowBackground() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.setBackgroundColor(themeBackgrounds[resolvedTheme()]);
}

nativeTheme.on("updated", () => {
  if (settings.theme === "system") syncWindowBackground();
});

// Window / taskbar icon follows the season like the sidebar logo (the .exe keeps the normal one).
const seasonApi = require("../renderer/season.js");
function currentSeason() {
  if (["xmas", "newyear", "lunar", "normal"].includes(process.env.VISUBLY_SEASON)) return process.env.VISUBLY_SEASON;
  return settings.seasonalTheme === false ? "normal" : seasonApi.seasonFor(new Date());
}
let seasonIconTimer = null;
function applySeasonIcon() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const season = currentSeason();
  const seasonal = path.join(projectRoot, "build", `icon-${season}.png`);
  try { mainWindow.setIcon(season !== "normal" && fs.existsSync(seasonal) ? seasonal : appIconPath); } catch {}
  // Long-running app: look again a few times a day so the icon changes on the season's first day.
  if (!seasonIconTimer) { seasonIconTimer = setInterval(applySeasonIcon, 3 * 3600 * 1000); seasonIconTimer.unref?.(); }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1080,
    minHeight: 720,
    frame: false,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    title: "ViSUBLY",
    icon: loadAppIcon(),
    backgroundColor: themeBackgrounds[resolvedTheme()],
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  // A fresh renderer pulls pending files again (app:takeOpenFiles) once its handlers exist.
  openFilesRendererReady = false;
  // The window only ever shows the app page: a file/link dropped somewhere the renderer didn't
  // handle must not navigate it away (that replaced the whole UI with the dropped file).
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (url !== mainWindow.webContents.getURL()) event.preventDefault();
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  // Closing while a video is being upscaled or moved into the vault asks first.
  // While work runs: ask (dialog with "Chạy ẩn"), go to the tray or quit, per Cài đặt › Khi bấm nút đóng.
  mainWindow.on("close", (event) => {
    if (closeConfirmed) return;
    const info = closeRequestInfo();
    if (!info) return;
    event.preventDefault();
    if (settings.closeAction === "hide") return hideToTray();
    if (settings.closeAction === "quit") return void quitNow();
    sendToRenderer("app:close-request", info);
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  // Shown again (tray click, second launch, a notification, a link from Chrome): the tray icon goes.
  mainWindow.on("show", () => { if (backgroundTray) backgroundTray.hide(); });
  // Windows shuts down, restarts or signs out: Electron sends no before-quit then, so its saving happens here (QA-13).
  mainWindow.on("session-end", saveForSessionEnd);
  // Hidden "Ghi từ trình phát" page windows must not keep the app running once the main window is gone.
  mainWindow.on("closed", () => { if (pageRecorder) pageRecorder.cancelAll(); setVolumeKeys(false); });
  // A reload starts the page with no video: give the volume keys back until it asks again.
  mainWindow.webContents.on("did-start-loading", () => setVolumeKeys(false));
  mainWindow.webContents.on("render-process-gone", () => setVolumeKeys(false));
  mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
  mainWindow.once("ready-to-show", () => mainWindow.show());
  applySeasonIcon();
}

function loadAppIcon() {
  try {
    const image = nativeImage.createFromPath(appIconPath);
    return image.isEmpty() ? undefined : image;
  } catch {
    return undefined;
  }
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (app.isReady()) createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  // Windows refuses focus() from a background app; a brief always-on-top bounce brings it forward.
  mainWindow.setAlwaysOnTop(true);
  mainWindow.focus();
  mainWindow.setAlwaysOnTop(false);
}

function sendToRenderer(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const contents = mainWindow.webContents;
  if (contents.isLoading()) {
    contents.once("did-finish-load", () => {
      if (!contents.isDestroyed()) contents.send(channel, payload);
    });
  } else {
    contents.send(channel, payload);
  }
  return true;
}

function logMain(level, message) {
  const line = `[${new Date().toISOString()}] [${level}] ${message}`;
  if (!app.isPackaged) console.log(line);
  try {
    fs.appendFileSync(mainLogPath, `${line}\n`, "utf8");
  } catch {
    // Logging must never break the app.
  }
}

if (process.platform === "win32") app.setAppUserModelId("app.visubly.studio");

// ---------- Real-time video enhancement (GPU video super resolution) ----------
const enhanceGuardPath = path.join(runtimePaths.userData, "gpu-guard.json");
const enhanceState = {
  launchActive: false,     // Chromium features enabled for this run
  guard: { startupPending: false, disabledReason: "" },
  support: null,           // detectEnhanceSupport() result, filled after app ready
  stableTimer: null
};

// Must run before app "ready": Chromium reads feature switches at startup.
function planVideoEnhanceLaunch() {
  const plan = videoEnhance.planLaunch({ settingOn: settings.videoEnhance !== false, guard: videoEnhance.readGuard(enhanceGuardPath) });
  if (plan.disabledNow) {
    settings = { ...settings, videoEnhance: false };
    writeSettingsFile(settings);
    logMain("warn", "Video enhancement turned off: the previous launch did not finish starting with it on.");
  }
  enhanceState.launchActive = plan.enhanceOnLaunch;
  enhanceState.guard = plan.guard;
  videoEnhance.writeGuard(enhanceGuardPath, enhanceState.guard);
  if (enhanceState.launchActive) app.commandLine.appendSwitch("enable-features", videoEnhance.FEATURES_ON.join(","));
  else app.commandLine.appendSwitch("disable-features", videoEnhance.FEATURES_OFF.join(","));
}

function markEnhanceLaunchStable() {
  if (!enhanceState.guard.startupPending) return;
  enhanceState.guard = { ...enhanceState.guard, startupPending: false };
  videoEnhance.writeGuard(enhanceGuardPath, enhanceState.guard);
}

async function detectVideoEnhanceSupport() {
  try {
    const gpuInfo = await app.getGPUInfo("complete");
    enhanceState.support = videoEnhance.detectEnhanceSupport({ platform: process.platform, gpuInfo, featureStatus: app.getGPUFeatureStatus() });
  } catch (error) {
    enhanceState.support = { supported: false, tech: null, techLabel: "", reason: `Không đọc được thông tin card đồ họa (${error.message}).` };
  }
  logMain("info", `Video enhancement: ${enhanceState.support.supported ? enhanceState.support.techLabel : "unsupported"} (${enhanceState.support.gpu || "unknown GPU"}).`);
  sendToRenderer("video:enhance-changed", videoEnhanceStatus());
}

function videoEnhanceStatus() {
  const support = enhanceState.support || { supported: false, pending: true, reason: "Đang kiểm tra card đồ họa…" };
  const setting = settings.videoEnhance !== false;
  return {
    setting,
    launchActive: enhanceState.launchActive,
    supported: Boolean(support.supported),
    pending: Boolean(support.pending),
    effective: setting && enhanceState.launchActive && Boolean(support.supported),
    needsRestart: setting && !enhanceState.launchActive,
    tech: support.tech || null,
    techLabel: support.techLabel || "",
    shortLabel: support.shortLabel || "",
    gpu: support.gpu || "",
    driver: support.driver || null,
    reason: support.reason || "",
    hint: support.hint || "",
    disabledReason: enhanceState.guard.disabledReason || "",
    disabledText: videoEnhance.DISABLED_REASON_TEXT[enhanceState.guard.disabledReason] || "",
    // Chromium turns super resolution off on battery power (swap_chain_presenter.cc).
    onBattery: enhanceOnBattery()
  };
}

function enhanceOnBattery() {
  if (!app.isReady()) return false;
  try {
    return require("electron").powerMonitor.isOnBatteryPower();
  } catch {
    return false;
  }
}

// GPU load while the player's super resolution works (enhance-live.js stutter guard). NVIDIA only (nvidia-smi);
// runs only while the renderer asks for it, i.e. while a video is being enhanced and playing.
let gpuLoadProc = null;
let gpuLoadOwner = null;

function setGpuLoadWatch(on, sender = null) {
  if (!on) {
    if (gpuLoadProc) {
      try { gpuLoadProc.kill(); } catch {}
    }
    gpuLoadProc = null;
    return { ok: true, watching: false };
  }
  if (gpuLoadProc) return { ok: true, watching: true };
  if (process.platform !== "win32" || !enhanceState.support || enhanceState.support.tech !== "nvidia-vsr") return { ok: false, watching: false };
  let proc;
  try {
    proc = spawn("nvidia-smi", ["--query-gpu=utilization.gpu,power.draw,power.limit", "--format=csv,noheader,nounits", "-lms", "1000"], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return { ok: false, watching: false };
  }
  gpuLoadProc = proc;
  let buffer = "";
  const forget = () => {
    if (gpuLoadProc === proc) gpuLoadProc = null;
  };
  proc.on("error", forget);
  proc.on("exit", forget);
  proc.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) {
      const sample = videoEnhance.parseGpuLoad(line);
      if (sample) sendToRenderer("video:gpu-load", sample);
    }
  });
  // A reloaded renderer starts over: never leave nvidia-smi running for a page that no longer listens.
  if (sender && sender !== gpuLoadOwner) {
    gpuLoadOwner = sender;
    sender.on("did-start-loading", () => setGpuLoadWatch(false));
    sender.once("destroyed", () => setGpuLoadWatch(false));
  }
  return { ok: true, watching: true };
}

async function setVideoEnhance(on, reason = "") {
  if (on) enhanceState.guard = { ...enhanceState.guard, disabledReason: "" };
  else if (reason) enhanceState.guard = { ...enhanceState.guard, disabledReason: reason };
  videoEnhance.writeGuard(enhanceGuardPath, enhanceState.guard);
  await updateSettings({ videoEnhance: Boolean(on) });
  const status = videoEnhanceStatus();
  sendToRenderer("video:enhance-changed", status);
  return status;
}

ipcMain.handle("video:getEnhanceStatus", () => videoEnhanceStatus());
ipcMain.handle("video:setEnhance", (_event, on) => setVideoEnhance(Boolean(on)));
// The player saw sustained dropped frames while enhancing: turn it off (the renderer stops it at once).
ipcMain.handle("video:watchGpu", (event, on) => setGpuLoadWatch(Boolean(on), event.sender));
ipcMain.handle("video:guardEvent", (_event, info = {}) => {
  logMain("info", `Video enhancement guard: ${String(info.action || "").slice(0, 20)} (${String(info.reason || "").slice(0, 20)}) ${String(info.detail || "").slice(0, 200)}`);
  return true;
});
ipcMain.handle("video:reportStutter", async (_event, info = {}) => {
  if (settings.videoEnhance === false) return videoEnhanceStatus();
  logMain("warn", `Video enhancement turned off after stutter (dropped ${Math.round(Number(info.dropRatio || 0) * 100)}%).`);
  return setVideoEnhance(false, "stutter");
});
// Pictures over the seek bar: kept for files on this PC (seek-preview.js); Kho videos never come here.
const seekPreview = createSeekPreviewStore({
  dir: path.join(runtimePaths.cache, "seek-preview"),
  log: logMain,
  readAttrs: (filePath) => cloudFiles.attributes(filePath),
  inCloudDir: (filePath) => Boolean(cloudFiles.rootOfSync(filePath))
});
ipcMain.handle("video:seekPreviewOpen", (_event, filePath) => seekPreview.open(String(filePath || "")));
ipcMain.handle("video:seekPreviewSave", (_event, filePath, data) => seekPreview.save(String(filePath || ""), data));

// --- ViSUBLY TV (TV1) + shared "Xem tiếp" ---
// Positions of library videos live here, shared by the PC player, the iPhone Remote and the TV (watch-state.js).
const watchState = createWatchState({ file: path.join(runtimePaths.userData, "watch-state.json"), log: logMain });
const libraryIndex = new LibraryIndex({
  probeFile: path.join(runtimePaths.userData, "library-probe.json"),
  subsDir: path.join(runtimePaths.cache, "tv-subs"),
  ffprobePath: resolveFfprobePath(),
  ffmpegPath,
  isCloud: (filePath) => seekPreview.isCloudPlaceholder(filePath),
  log: logMain
});
airplayServer.setTvServices({
  libraryIndex,
  watchState,
  streamer: new TvStreamer({ ffmpegPath, ffprobePath: resolveFfprobePath(), encoders: () => require("./vault-encode").detectEncoders(ffmpegPath), log: logMain }),
  previews: new TvPreviewStore({ dir: path.join(runtimePaths.cache, "tv-preview"), ffmpegPath, seekPreview, log: logMain }),
  appVersion: app.getVersion()
});
const watchEntry = (e) => e && { path: e.path, name: e.name, position: e.position, duration: e.duration, watched: e.watched, updatedAt: e.updatedAt, device: e.device };
ipcMain.handle("watch:list", (_event, limit) => watchState.inProgress(Math.max(1, Math.min(50, Number(limit) || 10))).map(watchEntry));
ipcMain.handle("watch:get", (_event, filePath) => watchEntry(watchState.get(libraryId(String(filePath || "")))));
ipcMain.handle("watch:save", (_event, entry = {}) => {
  if (!entry.path || settings.saveResume === false) return null;
  return watchEntry(watchState.save({ id: libraryId(entry.path), path: entry.path, name: entry.name, position: entry.position, duration: entry.duration, watched: entry.watched === true, device: "PC" }));
});
ipcMain.handle("watch:remove", (_event, filePath) => watchState.remove(libraryId(String(filePath || ""))));
ipcMain.handle("watch:clear", () => watchState.clear());
// One-off move of the old renderer list (localStorage, 3 entries) into the shared store.
ipcMain.handle("watch:importOld", (_event, entries) => watchState.importEntries(entries, libraryId));
watchState.on("changed", () => sendToRenderer("watch:changed", {}));
// "Khởi động lại ngay": the same way out as a confirmed close (work is kept for the next start), then the app starts
// again. 1.9.0 called app.quit() straight away: before-quit shut the Kho, the Chrome bridge and the downloads down,
// then the close dialog cancelled the quit and the app went on half stopped (QA-01, 16/12).
ipcMain.handle("app:relaunch", () => {
  relaunchAfterQuit = true;
  logMain("info", "Restarting (Khởi động lại ngay).");
  quitNow();
});

app.on("child-process-gone", (_event, details) => {
  if (details.type !== "GPU" || details.reason === "clean-exit") return;
  logMain("warn", `GPU process gone (${details.reason}, exit ${details.exitCode}).`);
  if (enhanceState.launchActive && settings.videoEnhance !== false) {
    setVideoEnhance(false, "gpu-crash").catch(() => {});
  }
});

// A normal quit is a stable run too, even if it happened in the first seconds.
app.on("before-quit", markEnhanceLaunchStable);

// Settings are loaded by now (single-instance branch above) and the app is not ready yet.
if (gotSingleInstanceLock) planVideoEnhanceLaunch();

// "Nâng cấp video" tab (src/main/upscale-*.js). screen / powerMonitor only work after app ready: wrap them.
const upscale = gotSingleInstanceLock
  ? setupUpscale({
      ipcMain, dialog, shell, Notification, powerSaveBlocker, app,
      screen: { getPrimaryDisplay: () => require("electron").screen.getPrimaryDisplay() },
      powerMonitor: { isOnBatteryPower: () => require("electron").powerMonitor.isOnBatteryPower() },
      tempDir: runtimePaths.temp,
      userDataDir: runtimePaths.userData,
      ffmpegPath,
      ffprobePath: resolveFfprobePath(),
      upscalerPath: resolveUpscalerPath(),
      keepAwake,
      gpuSummary: () => (enhanceState.support ? { gpu: enhanceState.support.gpu, driver: enhanceState.support.driver } : {}),
      getDownloadDir: () => settings.downloadDir,
      getMainWindow: () => mainWindow,
      sendToRenderer
    })
  : null;

// Vault / "Kho riêng" (src/main/vault-*.js). protocol + powerMonitor are handed over in start() after ready.
const vaultApi = gotSingleInstanceLock
  ? setupVault({
      ipcMain, dialog, shell, powerSaveBlocker, Notification, safeStorage, clipboard,
      userDataDir: runtimePaths.userData,
      ffmpegPath,
      ffprobePath: resolveFfprobePath(),
      getSettings: () => settings,
      saveSettings: (partial) => updateSettings(partial),
      protectedDirs: vaultProtectedDirs,
      cloudRootOf: (dir) => cloudFiles.rootOfSync(dir),
      cloudStates: (paths, opts) => cloudFiles.states(paths, opts),
      // Kho trên iCloud (GĐ2): the state of every file of a cloud drive, pins for its small files, iCloud Drive itself.
      cloudTree: (dir) => cloudFiles.tree(dir),
      cloudSetPin: (paths, pinned, opts) => cloudFiles.setPin(paths, pinned, opts),
      cloudRoots: () => cloudFiles.roots(),
      // GĐ3 "Kéo về máy": a video of the cloud drive downloaded first (the PC kept awake meanwhile), cancellable.
      cloudDownload: async (file) => {
        keepAwake.hold("cloud", true);
        try {
          return await cloudFiles.download(file);
        } finally {
          keepAwake.hold("cloud", cloudFiles.busy());
        }
      },
      cloudCancelDownload: (file) => cloudFiles.cancelDownload(file),
      // GĐ4 "xem video trên mây": room needed, download running, how far (iCloud's staging copy), pin state as such.
      cloudInfo: (file) => cloudFiles.info(file),
      cloudDownloading: (file) => cloudFiles.downloading(file),
      cloudProgress: (file, total) => cloudFiles.progress(file, total),
      cloudSetPinState: (paths, pinState, opts) => cloudFiles.setPinState(paths, pinState, opts),
      decodeSubtitle: decodeSubtitleBuffer,
      scanVideoFolder: (dir) => scanVideoFolder(dir, { recursive: true }),
      findSubtitle: (videoPath) => findMatchingSubtitleFile(videoPath),
      getMainWindow: () => mainWindow,
      focusWindow: () => focusMainWindow(),
      keepAwake,
      sendToRenderer,
      log: logMain,
      notificationIcon: notificationIconPath,
      // "Phím khẩn cấp" changed in Cài đặt › Kho riêng: register it again; a problem comes back as a sentence.
      onPanicKeyChanged: () => applyPanicKey(),
      otherProgressActive: () => Boolean(upscale && upscale.isBusy()),
      onJobsActivity: () => { if (afterAll) afterAll.check(); },
      // A library video waiting for or in the Kho leaves "Xem tiếp" on every device (watch-state.js hide).
      onImportState: (file, queued) => { if (queued) watchState.hide(libraryId(file)); else watchState.unhide(libraryId(file)); },
      // Downloads on their way into the vault: locking keeps the keys until they are in (screens-only lock).
      pendingVaultDownloads: () => downloadQueue.items.filter((item) => item.toVault && downloadBusyStatuses.has(item.status)).map((item) => item.id),
      onDownloadImport: (downloadId, info) => onVaultDownloadUpdate(downloadId, info),
      // "Thay bản cũ" of a download still on its way into the vault: its staging file (the drive it is on).
      downloadFileOf: (id) => {
        const other = downloadQueue.items.find((x) => x.id === id);
        return other && other.toVault && other.output ? other.output : "";
      }
    })
  : null;
// The vault on the iPhone Remote (only while it is open on the PC; see vault-remote.js).
if (vaultApi) airplayServer.setVaultRemote(vaultApi.remote);
// "Khi xong tất cả": sleep / shut down once downloads, Kho riêng jobs and upscales are all done (session only).
afterAll = createAfterAll({
  isBusy: () => downloadQueue.items.some((item) => downloadBusyStatuses.has(item.status))
    || Boolean(vaultApi && vaultApi.isBusy())
    || Boolean(upscale && upscale.isBusy()),
  run: runAfterAllAction,
  notify: (snapshot) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("power:afterAll", snapshot);
    if (snapshot.pending && (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isFocused()) && Notification.isSupported()) {
      const quit = snapshot.pending.action === "quit";
      const n = new Notification({
        title: "ViSUBLY đã xong tất cả việc",
        body: quit ? "ViSUBLY sẽ thoát sau 15 giây. Mở ViSUBLY để huỷ." : `Máy sẽ ${snapshot.pending.action === "shutdown" ? "tắt" : "ngủ"} sau 60 giây. Mở ViSUBLY để huỷ.`
      });
      n.on("click", () => focusMainWindow());
      n.show();
    }
  }
});

function runAfterAllAction(action) {
  if (action === "quit") {
    logMain("info", "Everything is done: quitting (Khi xong hết việc: Thoát ViSUBLY).");
    quitNow();
    return;
  }
  const dryRun = process.env.VISUBLY_POWER_DRYRUN;
  if (dryRun) {
    try { fs.appendFileSync(dryRun, `${new Date().toISOString()} ${action}
`); } catch {}
    return;
  }
  const cmd = powerCommand(action);
  if (!cmd) return;
  try {
    const child = spawn(cmd.file, cmd.args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

ipcMain.handle("power:getAfterAll", () => afterAll.get());
ipcMain.handle("power:setAfterAll", (_event, action) => afterAll.set(String(action || "none")));
ipcMain.handle("power:cancelAfterAll", () => afterAll.cancel());
ipcMain.handle("power:runAfterAllNow", () => afterAll.runNow());

// Settings the iPhone Remote page follows (read when it loads; pushed live on change).
airplayServer.setPrefsSource(() => ({ saveResume: settings.saveResume !== false }));

/** Folders the vault may never live in (or under): Windows, Program Files, ViSUBLY's own install / data. */
function vaultProtectedDirs() {
  const dirs = [process.env.SystemRoot || process.env.windir, process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramData, runtimeRoot];
  dirs.push(app.isPackaged ? path.dirname(app.getPath("exe")) : projectRoot);
  return dirs.filter(Boolean);
}

// --- Closing while something long runs (upscale job, vault transfers): ask first, then stop both. ---
let closeConfirmed = false;

function closeRequestInfo() {
  return (upscale && upscale.closeInfo()) || (vaultApi && vaultApi.closeInfo()) || downloadCloseInfo() || null;
}

/** Downloads running or waiting: closing would stop them (they continue at the next start). */
function downloadCloseInfo() {
  const busy = downloadQueue.items.filter((item) => downloadBusyStatuses.has(item.status));
  if (!busy.length) return null;
  const running = busy.filter((item) => downloadRunningStatuses.has(item.status));
  const percent = running.length ? running.reduce((sum, item) => sum + (Number(item.progress) || 0), 0) / running.length : 0;
  return { kind: "download", count: busy.length, running: running.length, percent: Math.floor(percent) };
}

function downloadPausedCount() {
  return downloadQueue.items.filter((item) => item.status === "paused").length;
}

/**
 * The session ends (shut down / restart / sign out) and the process is about to be ended by Windows: everything that
 * before-quit would save is written now, synchronously. Running downloads come back queued at the next start
 * (restoreDownloadItem); half-done Kho encodes continue from their .resume file ("Nén tiếp").
 */
function saveForSessionEnd() {
  logMain("info", "Windows is ending the session (shut down, restart or sign out): saving the queues.");
  try { watchState.flush(); } catch {}
  try { if (vaultApi) vaultApi.saveNow(); } catch {}
  if (gotSingleInstanceLock) persistDownloadQueue();
}

/** Stops what runs (the vault keeps its queue and half-done encodes) and quits. */
let quitting = null;
let relaunchAfterQuit = false;
function quitNow() {
  if (quitting) return quitting;
  closeConfirmed = true;
  if (backgroundTray) backgroundTray.hide();
  quitting = Promise.all([upscale ? upscale.cancelForQuit() : null, vaultApi ? vaultApi.stopForQuit() : null])
    .catch(() => {})
    .then(() => {
      // Armed only now that nothing can cancel the quit.
      if (relaunchAfterQuit) app.relaunch();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
      else app.quit();
    });
  return quitting;
}

// ---- "Chạy ẩn dưới khay" (background-tray.js) ----
let backgroundTray = null;
let trayHintShown = false;

/** What the tray tooltip / menu shows: no video names. */
function backgroundStatus() {
  const v = vaultApi ? vaultApi.closeInfo() : null;
  const d = downloadCloseInfo();
  const u = upscale ? upscale.closeInfo() : null;
  return {
    vault: v ? { count: v.count, percent: v.percent, etaSec: v.etaSec, paused: Boolean(vaultApi.jobsPaused && vaultApi.jobsPaused()), locked: Boolean(v.locked) } : null,
    downloads: d || downloadPausedCount() ? { active: d ? d.running : 0, queued: d ? d.count - d.running : 0, percent: d ? d.percent : 0, paused: downloadPausedCount() } : null,
    upscale: u ? { percent: u.percent, etaSec: u.etaSec } : null
  };
}

/** The window's icon (seasonal logo too), as a nativeImage: also works from inside app.asar. */
function trayIcon() {
  const season = currentSeason();
  const seasonal = path.join(projectRoot, "build", `icon-${season}.png`);
  if (season !== "normal" && fs.existsSync(seasonal)) {
    const image = nativeImage.createFromPath(seasonal);
    if (!image.isEmpty()) return image.resize({ width: 32, height: 32, quality: "best" });
  }
  return nativeImage.createFromPath(appIconPath);
}

// "Phím khẩn cấp" (bảo mật Kho, 1.11): from any app, locks the Kho at once (no animation), stops its video and hides
// ViSUBLY to the tray without a notice. Held while the setting is on; when another app holds the keys, Cài đặt says so.
let panicKey = "";
function applyPanicKey() {
  if (!vaultApi) return "";
  const want = vaultApi.panicSettings();
  const key = want.on ? want.key : "";
  if (key === panicKey) return "";
  if (panicKey) {
    try { globalShortcut.unregister(panicKey); } catch {}
    panicKey = "";
  }
  if (!key) return "";
  let taken = false;
  try {
    taken = globalShortcut.register(key, onPanicKey);
  } catch {
    taken = false;
  }
  if (!taken) {
    logMain("warn", `Panic key not taken (another app holds it?): ${key}`);
    return `Phím ${key.replace(/Control/g, "Ctrl").split("+").join(" + ")} đang được chương trình khác dùng. Hãy chọn phím khác.`;
  }
  panicKey = key;
  return "";
}

function onPanicKey() {
  const locked = vaultApi ? vaultApi.panicLock() : false;
  sendToRenderer("vault:panic", { locked });
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) hideToTray({ quiet: true });
  logMain("info", `Panic key: ${locked ? "the Kho locked, " : ""}window hidden`);
}

function hideToTray({ quiet = false } = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // "Khoá khi thu xuống khay" (on by default): the Kho locks its screens; work in Tiến trình goes on.
  try { if (vaultApi) vaultApi.trayLock(); } catch (error) { logMain("warn", `Tray lock failed: ${error.message}`); }
  if (!backgroundTray) {
    backgroundTray = createBackgroundTray({
      Tray,
      Menu,
      iconPath: trayIcon,
      getStatus: backgroundStatus,
      getAfterAll: () => afterAll.get().action,
      onOpen: () => focusMainWindow(),
      onPauseVault: (pause) => {
        if (!vaultApi) return;
        if (pause) vaultApi.pauseJobs();
        else vaultApi.resumeJobs();
      },
      onAfterAll: (action) => afterAll.set(action),
      onQuit: () => { quitNow(); }
    });
  }
  sendToRenderer("app:hidden", {});
  mainWindow.hide();
  backgroundTray.show();
  logMain("info", "Window hidden: running in the notification area.");
  // Once per launch: where ViSUBLY went (Windows 11 may put new icons behind the ^ of the notification area).
  // Never after the panic key: nothing may pop up then.
  if (!quiet && !trayHintShown && Notification.isSupported()) {
    trayHintShown = true;
    try {
      const n = new Notification({
        title: "ViSUBLY vẫn đang chạy",
        body: "Việc đang làm chạy tiếp khi cửa sổ đóng. Bấm biểu tượng ViSUBLY ở góc phải thanh tác vụ (có thể nằm sau dấu ^) để mở lại.",
        icon: fs.existsSync(notificationIconPath) ? notificationIconPath : undefined
      });
      n.on("click", () => focusMainWindow());
      n.show();
    } catch {}
  }
}

ipcMain.handle("app:confirmClose", async (_event, choice, options = {}) => {
  if (choice === "hide") {
    // "Lần sau tự chạy ẩn": X goes to the tray whenever something runs (Cài đặt › Khi bấm nút đóng).
    if (options && options.remember && settings.closeAction !== "hide") {
      await updateSettings({ closeAction: "hide" });
    }
    hideToTray();
    return true;
  }
  if (choice !== "quit") return false;
  await quitNow();
  return true;
});

if (gotSingleInstanceLock) {
  app.whenReady().then(() => {
    // The protocol handler is registered synchronously at the start of start(), before the page loads.
    if (vaultApi) {
      vaultApi.start({ protocol, powerMonitor: require("electron").powerMonitor })
        .then(() => { vaultApi.setPanicProblem(applyPanicKey()); return resumeVaultHandoffs(); })
        .catch((error) => logMain("warn", `Vault start failed: ${error.message}`));
    }
    createWindow();
    startDownloadDriveWatch();
    continueDownloadsAfterRestart();
    makeDownloadThumbs();
    require("electron").powerMonitor.on("resume", () => retryDownloadsSoon("resume"));
    detectVideoEnhanceSupport();
    // Plugging in / unplugging switches Chromium's super resolution: keep the player's status live.
    const { powerMonitor } = require("electron");
    for (const eventName of ["on-ac", "on-battery"]) powerMonitor.on(eventName, () => sendToRenderer("video:enhance-changed", videoEnhanceStatus()));
    // Running for a while with the renderer up = this launch with enhancement on is stable.
    mainWindow.webContents.once("did-finish-load", () => {
      enhanceState.stableTimer = setTimeout(markEnhanceLaunchStable, 20000);
    });
    startCaptureBridge();
    if (settings.remoteAutoStart && airplayServer.hasDevices()) {
      startRemoteServer().catch((error) => logMain("warn", `Remote auto-start failed: ${error.message}`));
    }
    setTimeout(cleanupStaleEngineTemp, 15000);

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  appQuitting = true;
  keepAwake.dispose();
  cloudFiles.dispose();
  if (backgroundTray) backgroundTray.hide();
  watchState.flush();
  setVolumeKeys(false);
  if (afterAll) afterAll.dispose();
  setGpuLoadWatch(false);
  if (upscale) upscale.shutdown();
  if (vaultApi) vaultApi.shutdown();
  stopAirplayPowerBlocker("App is quitting.");
  stopCaptureBridge();
  if (pageRecorder) pageRecorder.cancelAll(); // hidden page windows would keep the app alive
  clearDownloadStateTimers();
  if (!gotSingleInstanceLock) return;
  for (const [itemId, child] of downloadQueue.processes.entries()) {
    const item = getDownloadItem(itemId);
    if (item && item.status !== "done") {
      if (item.pauseRequested) {
        setDownloadPaused(item);
      } else {
        // 2A (20/12): continues by itself at the next start, from the parts kept.
        item.status = "queued";
        item.phase = "queued";
        item.wasRunning = true;
        item.speed = "";
        item.eta = null;
        appendDownloadLog(item, "App closed while this item was active; it continues at the next start.");
      }
    }
    killProcessTree(child);
  }
  downloadQueue.activeIds.clear();
  downloadQueue.processes.clear();
  persistDownloadQueue();
});

// --- Settings & app info API ---
ipcMain.handle("settings:get", () => ({ ...settings }));

// ---- Âm thanh (audio-tools.js) ----
async function existingFile(filePath) {
  const file = typeof filePath === "string" ? filePath : "";
  if (!file || !path.isAbsolute(file)) throw new Error("Đường dẫn không hợp lệ.");
  const st = await fs.promises.stat(file);
  if (!st.isFile()) throw new Error("Không phải file.");
  return file;
}
ipcMain.handle("audio:probe", async (_event, filePath) => {
  try {
    return { ok: true, ...(await audioTools.probeAudio(resolveFfprobePath(), await existingFile(filePath))) };
  } catch (error) {
    return { ok: false, error: { message: error.message } };
  }
});
ipcMain.handle("audio:loudness", async (_event, filePath) => {
  try {
    if (!loudnessCache) loudnessCache = new audioTools.LoudnessCache(path.join(runtimeRoot, "audio-loudness.json"));
    return { ok: true, lufs: await loudnessCache.get(ffmpegPath, await existingFile(filePath)) };
  } catch (error) {
    return { ok: false, error: { message: error.message } };
  }
});
ipcMain.handle("audio:addTrack", async (_event, payload = {}) => {
  try {
    const downloadId = String(payload.downloadId || "");
    const item = downloadId ? downloadQueue.items.find((entry) => entry.id === downloadId && entry.status === "done" && !entry.toVault) : null;
    if (downloadId && !item) throw new Error("Không còn thấy video này trong Tải xuống.");
    if (item) return await fixDownloadAudio(item);
    return await runAudioFix(await existingFile(payload.path));
  } catch (error) {
    return { ok: false, error: { message: error.message } };
  }
});
ipcMain.handle("audio:cancelTrack", (_event, payload = {}) => {
  const downloadId = String(payload.downloadId || "");
  const item = downloadId ? downloadQueue.items.find((entry) => entry.id === downloadId) : null;
  const file = item ? item.output : String(payload.path || "");
  return { ok: Boolean(file) && cancelAudioFix(file) };
});
// Keyboard volume keys / knob while ViSUBLY plays to a speaker that is not the Windows default (audio.js asks):
// Windows would turn the default device up or down, not the one the user hears, so the keys are taken for that
// time and move the player's volume instead. Released when the video stops, the output is the default again, the
// page reloads or the app quits; Windows then handles them as usual.
const volumeKeyMap = { VolumeUp: "up", VolumeDown: "down", VolumeMute: "mute" };
let volumeKeysTaken = false;

function setVolumeKeys(on) {
  const want = Boolean(on);
  if (want === volumeKeysTaken) return { ok: true, on: want };
  if (want) {
    const missed = [];
    for (const [accelerator, key] of Object.entries(volumeKeyMap)) {
      let taken = false;
      try {
        taken = globalShortcut.register(accelerator, () => {
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("media:volumeKey", key);
        });
      } catch {
        taken = false;
      }
      if (!taken) missed.push(accelerator);
    }
    if (missed.length) logMain("warn", `Volume keys not taken (another app holds them?): ${missed.join(", ")}`);
    volumeKeysTaken = true;
    return { ok: missed.length < 3, on: true, missed };
  }
  for (const accelerator of Object.keys(volumeKeyMap)) {
    try {
      if (globalShortcut.isRegistered(accelerator)) globalShortcut.unregister(accelerator);
    } catch {
      // Nothing to release.
    }
  }
  volumeKeysTaken = false;
  return { ok: true, on: false };
}

ipcMain.handle("media:volumeKeys", (_event, on) => setVolumeKeys(on));

ipcMain.handle("audio:openMixer", async () => {
  try {
    await shell.openExternal("ms-settings:apps-volume");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: { message: error.message } };
  }
});

// Read synchronously by the preload so the first paint already uses the right theme.
ipcMain.on("app:bootInfoSync", (event) => {
  event.returnValue = {
    theme: settings.theme, resolvedTheme: resolvedTheme(), version: app.getVersion(),
    seasonal: settings.seasonalTheme !== false,
    // The launch screen (splash.js); VISUBLY_NO_SPLASH=1 turns it off (automated tests).
    splash: process.env.VISUBLY_NO_SPLASH !== "1",
    // Preview a season without changing the clock: VISUBLY_SEASON=xmas|newyear|lunar|normal.
    season: ["xmas", "newyear", "lunar", "normal"].includes(process.env.VISUBLY_SEASON) ? process.env.VISUBLY_SEASON : "",
    splashHold: process.env.VISUBLY_SPLASH_HOLD === "1" // tests: keep the launch screen until a click
  };
});

ipcMain.handle("settings:update", async (_event, partial = {}) => {
  // The vault folder is changed only through vault:setFolder (it may move data or need confirmation).
  const { vaultDir, vaultKnownDirs, ...rest } = partial && typeof partial === "object" ? partial : {};
  const result = await updateSettings(rest);
  if ("keepAwakeUntilDone" in rest) updateDownloadKeepAwake();
  if ("saveResume" in rest) airplayServer.notifyPrefs();
  if ("remoteHttps" in rest) applyRemoteHttpsSetting();
  if ("seasonalTheme" in rest) applySeasonIcon();
  return result;
});

ipcMain.handle("settings:selectDownloadDir", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Chọn thư mục lưu video",
    defaultPath: settings.downloadDir || undefined,
    properties: ["openDirectory", "createDirectory"]
  });
  if (result.canceled || !result.filePaths.length) return { canceled: true, settings: { ...settings } };
  const next = await updateSettings({ downloadDir: result.filePaths[0] });
  return { canceled: false, settings: next };
});

ipcMain.handle("app:getInfo", () => appInfo());

// --- Browser capture API ---
ipcMain.handle("capture:confirm", async (_event, payload = {}) => confirmCapture(payload));

// Earlier copies of the video in the dialog (downloads, files in the download folder, the vault): see download-dups.js.
ipcMain.handle("capture:duplicates", async (_event, payload = {}) => {
  const capture = pendingCaptures.get(String(payload.captureId || ""));
  if (!capture) return { ok: false, matches: [] };
  try {
    return { ok: true, matches: await findDownloadDuplicates(capture, String(payload.name || capture.name || "")) };
  } catch (error) {
    logMain("warn", `Duplicate check failed: ${error.message}`);
    return { ok: false, matches: [] };
  }
});

ipcMain.handle("capture:dismiss", (_event, captureId) => {
  const removed = pendingCaptures.delete(String(captureId || ""));
  return { ok: true, removed };
});

ipcMain.handle("capture:createPairingCode", async () => {
  if (!captureBridge) return { ok: false, error: captureBridgeUnavailableMessage() };
  try {
    const pairing = await captureBridge.createPairingCode();
    return { ok: true, ...pairing };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("capture:info", () => captureBridgeInfo());

// A pasted URL/cURL goes through the same pending-capture path as a browser capture,
// so the renderer can show one confirm dialog for both.
ipcMain.handle("capture:prepareManual", async (_event, payload = {}) => {
  const source = String(payload.source || "").trim();
  if (!source) return { ok: false, error: "Paste a URL or full curl command first." };
  prunePendingCaptures();
  const type = guessSourceType(source);
  const prepareArgs = { source, type, noPreflight: true };
  let preparedItem;
  try {
    preparedItem = await prepareDownloadItem(prepareArgs);
  } catch (error) {
    return { ok: false, error: error.message };
  }
  const captureId = randomUUID();
  const host = preparedItem.host || hostFromUrl(preparedItem.url);
  const capture = {
    captureId,
    name: preparedItem.name || safeOutputStem(host || "video"),
    host,
    pageUrl: "",
    type,
    url: preparedItem.url,
    detectedAt: new Date().toISOString(),
    receivedAt: Date.now(),
    prepareArgs,
    preparedItem,
    variants: preparedItem.variants || [],
    error: "",
    origin: "manual"
  };
  pendingCaptures.set(captureId, capture);
  return { ok: true, capture: capturePayload(capture) };
});

ipcMain.handle("capture:revokeAll", async () => {
  if (!captureBridge) return { ok: false, error: captureBridgeUnavailableMessage() };
  try {
    await captureBridge.revokeAll();
    return { ok: true, info: captureBridgeInfo() };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("window:minimize", (event) => {
  BrowserWindow.fromWebContents(event.sender)?.minimize();
});

ipcMain.handle("window:toggleMaximize", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return false;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
  return win.isMaximized();
});

ipcMain.handle("window:close", (event) => {
  BrowserWindow.fromWebContents(event.sender)?.close();
});

ipcMain.handle("dialog:selectVideo", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Chọn video",
    properties: ["openFile"],
    filters: [
      { name: "Video", extensions: ["mp4", "mkv", "mov", "avi", "webm", "m4v"] },
      { name: "Tất cả file", extensions: ["*"] }
    ]
  });

  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle("dialog:selectVideoFolder", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Chọn thư mục video",
    properties: ["openDirectory"]
  });

  if (result.canceled || !result.filePaths.length) return null;
  const folderData = await scanVideoFolder(result.filePaths[0]);
  airplayServer.setFolder(folderData);
  return folderData;
});

ipcMain.handle("dialog:selectSubtitle", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Chọn file phụ đề",
    properties: ["openFile"],
    filters: [
      { name: "Phụ đề", extensions: ["srt", "vtt"] },
      { name: "Tất cả file", extensions: ["*"] }
    ]
  });

  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle("file:readText", async (_event, filePath) => {
  if (!filePath || typeof filePath !== "string") return "";
  return fs.promises.readFile(filePath, "utf8");
});

ipcMain.handle("file:readSubtitleText", async (_event, filePath) => {
  if (!filePath || typeof filePath !== "string") return "";
  return decodeSubtitleBuffer(await fs.promises.readFile(filePath));
});

// Returns { [path]: boolean } so the renderer can hide recently played files that are gone.
ipcMain.handle("file:exists", async (_event, paths = []) => {
  const list = Array.isArray(paths) ? paths.filter((value) => typeof value === "string" && value).slice(0, 200) : [];
  const entries = await Promise.all(
    list.map(async (filePath) => {
      try {
        const stat = await fs.promises.stat(filePath);
        return [filePath, stat.isFile()];
      } catch {
        return [filePath, false];
      }
    })
  );
  return Object.fromEntries(entries);
});

ipcMain.handle("media:openInSystemPlayer", async (_event, filePath) => {
  if (!filePath || typeof filePath !== "string") return { ok: false, error: "No file to open." };
  if (!fs.existsSync(filePath)) return { ok: false, error: `File not found: ${filePath}` };
  if (process.platform === "win32") {
    // ViSUBLY may itself be the default app for this type, so shell.openPath would just
    // reopen it. Show Windows' "How do you want to open this file?" picker instead.
    try {
      const child = spawn("rundll32.exe", ["shell32.dll,OpenAs_RunDLL", filePath], {
        detached: true,
        stdio: "ignore",
        windowsHide: false
      });
      child.on("error", () => {});
      child.unref();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }
  const error = await shell.openPath(filePath);
  return error ? { ok: false, error } : { ok: true };
});

ipcMain.handle("download:openDir", async () => {
  try {
    const dir = ensureDownloadDir();
    const error = await shell.openPath(dir);
    return error ? { ok: false, error } : { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("app:diskSpace", async () => {
  let dir = settings.downloadDir || "";
  if (!dir) return { ok: false, error: "No download folder." };
  // Walk up to an existing folder: statfs needs a real path.
  while (dir && !fs.existsSync(dir)) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  try {
    const stats = await fs.promises.statfs(dir);
    return {
      ok: true,
      root: path.parse(path.resolve(dir)).root,
      free: Number(stats.bavail) * Number(stats.bsize),
      total: Number(stats.blocks) * Number(stats.bsize)
    };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("app:openExtensionFolder", async () => {
  const dir = app.isPackaged
    ? path.join(process.resourcesPath, "browser-extension", "chrome")
    : path.join(projectRoot, "browser-extension", "chrome");
  if (!fs.existsSync(dir)) return { ok: false, error: `Extension folder not found: ${dir}`, path: dir };
  const error = await shell.openPath(dir);
  return error ? { ok: false, error, path: dir } : { ok: true, path: dir };
});

ipcMain.handle("media:toFileUrl", (_event, filePath) => {
  if (!filePath || typeof filePath !== "string") return "";
  return pathToFileURL(filePath).toString();
});

// Cloud files (iCloud Drive / OneDrive): what the player asks before it opens a video, and the download on ask.
ipcMain.handle("cloud:info", async (_event, filePath) => cloudFiles.info(String(filePath || "")));
ipcMain.handle("cloud:download", async (_event, filePath) => {
  const target = String(filePath || "");
  const info = await cloudFiles.info(target);
  if (!info.cloud || !info.cloudOnly) return { ok: true, already: true };
  if (!info.enoughSpace) return { ok: false, code: "disk-full", error: "Ổ không đủ chỗ trống để tải video này về." };
  keepAwake.hold("cloud", true);
  try {
    const result = await cloudFiles.download(target);
    logMain(result.ok ? "info" : "warn", `cloud: download ${result.ok ? "done" : result.cancelled ? "cancelled" : `failed: ${result.error}`} (${Math.round(result.ms / 1000)} s)`);
    if (!result.ok) return result;
    // The provider may report the file as here a moment before its attributes say so.
    const after = await cloudFiles.info(target);
    return after.cloudOnly ? { ok: false, error: "Tải xong nhưng file vẫn chưa có trên máy. Hãy thử lại." } : { ok: true };
  } finally {
    keepAwake.hold("cloud", cloudFiles.busy());
  }
});
ipcMain.handle("cloud:cancel", (_event, filePath) => cloudFiles.cancelDownload(String(filePath || "")));
// Files opened together from Explorer (not scanned here): { path: { provider, only, unknown } } for the cloud ones.
ipcMain.handle("cloud:mark", async (_event, paths) => {
  const videos = (Array.isArray(paths) ? paths : []).map(String).filter(Boolean).slice(0, 5000).map((p) => ({ path: p }));
  await markCloudVideos(videos);
  return Object.fromEntries(videos.filter((video) => video.cloud).map((video) => [video.path, video.cloud]));
});

ipcMain.handle("media:scanVideoFolder", async (_event, folderPath, options = {}) => {
  const result = await scanVideoFolder(folderPath, options);
  airplayServer.setFolder(result);
  return result;
});

// Several folders dropped at once: scan each (recursively) and merge into one library.
ipcMain.handle("media:scanVideoFolders", async (_event, folderPaths = []) => {
  const roots = [...new Set((Array.isArray(folderPaths) ? folderPaths : []).map((p) => String(p || "")).filter(Boolean))].slice(0, 20);
  if (!roots.length) throw new Error("Chưa có thư mục nào.");
  const scans = [];
  const failed = [];
  for (const root of roots) {
    try {
      scans.push(await scanVideoFolder(root));
    } catch (error) {
      failed.push({ path: root, error: error.message });
    }
  }
  if (!scans.length) throw new Error(failed[0]?.error || "Không quét được thư mục.");
  const merged = mergeFolderScans(scans);
  airplayServer.setFolder(merged);
  return { ...merged, failed };
});

// Drag & drop: tell the renderer which dropped paths are folders and which are files.
ipcMain.handle("file:kinds", async (_event, paths = []) => {
  const list = Array.isArray(paths) ? paths.slice(0, 200) : [];
  return Promise.all(list.map(async (p) => {
    try {
      const stat = await fs.promises.stat(String(p));
      return { path: String(p), kind: stat.isDirectory() ? "folder" : stat.isFile() ? "file" : "other" };
    } catch {
      return { path: String(p), kind: "missing" };
    }
  }));
});

function mergeFolderScans(scans) {
  if (scans.length === 1) return { ...scans[0], paths: [scans[0].path] };
  const videos = [];
  let truncated = false;
  for (const scan of scans) {
    for (const video of scan.videos) {
      if (videos.length >= maxFolderVideos) {
        truncated = true;
        break;
      }
      // Prefix with the dropped folder's name so the library groups by root; ids must stay unique.
      videos.push({
        ...video,
        id: `folder-video-${videos.length}`,
        folder: video.folder ? path.join(scan.name, video.folder) : scan.name,
        relativePath: path.join(scan.name, video.relativePath)
      });
    }
  }
  return {
    path: scans[0].path,
    paths: scans.map((scan) => scan.path),
    name: `${scans.length} thư mục`,
    videos,
    subtitleCount: scans.reduce((sum, scan) => sum + (scan.subtitleCount || 0), 0),
    skippedFolders: scans.reduce((sum, scan) => sum + (scan.skippedFolders || 0), 0),
    truncated: truncated || scans.some((scan) => scan.truncated),
    scannedAt: new Date().toISOString()
  };
}

// --- HTTPS for the iPhone Remote (name <id>.lan.visubly.duytheegg.xyz + Let's Encrypt certificate) ---
let lanHttps = null;
let remoteHttpsTimer = null;
function getLanHttps() {
  if (!lanHttps) {
    lanHttps = new LanHttps({
      file: path.join(runtimePaths.userData, "remote-https.json"),
      safeStorage,
      log: logMain,
      getIp: async () => {
        const list = await lanAddresses().catch(() => []);
        return (list[0] && list[0].address) || "";
      }
    });
    lanHttps.on("tls", (tls) => {
      if (settings.remoteHttps !== false) airplayServer.setTls(tls);
    });
    lanHttps.on("status", () => sendToRenderer("airplay:https-changed", remoteHttpsStatus()));
  }
  return lanHttps;
}

function remoteHttpsStatus() {
  return { enabled: settings.remoteHttps !== false, name: getLanHttps().status(), server: airplayServer.httpsInfo() };
}

/** Name, address and certificate check; cheap when nothing changed (no network unless the IP moved). */
function refreshRemoteHttps(force = false) {
  if (settings.remoteHttps === false || !airplayServer.server.listening) return Promise.resolve(null);
  return getLanHttps().ensure({ force }).then((tls) => {
    if (tls && settings.remoteHttps !== false) airplayServer.setTls(tls);
    return tls;
  });
}

async function startRemoteServer() {
  if (settings.remoteHttps !== false) {
    const tls = getLanHttps().cachedTls();
    if (tls) airplayServer.setTls(tls);
  }
  const info = await airplayServer.start();
  refreshRemoteHttps().catch(() => {});
  // Every 5 min while the Remote runs: follows a new Wi-Fi address and renews the certificate in time.
  if (!remoteHttpsTimer) {
    remoteHttpsTimer = setInterval(() => refreshRemoteHttps().catch(() => {}), 5 * 60 * 1000);
    if (remoteHttpsTimer.unref) remoteHttpsTimer.unref();
  }
  return info;
}

function applyRemoteHttpsSetting() {
  if (settings.remoteHttps === false) airplayServer.setTls(null);
  else refreshRemoteHttps(true).catch(() => {});
  sendToRenderer("airplay:https-changed", remoteHttpsStatus());
}

airplayServer.on("https_changed", () => sendToRenderer("airplay:https-changed", remoteHttpsStatus()));
ipcMain.handle("airplay:httpsStatus", () => remoteHttpsStatus());
ipcMain.handle("airplay:httpsRetry", async () => {
  await refreshRemoteHttps(true).catch(() => null);
  return remoteHttpsStatus();
});

// --- AirPlay API ---
ipcMain.handle("airplay:start", async () => {
  return await startRemoteServer();
});

ipcMain.handle("airplay:stop", async () => {
  airplayServer.stop();
  if (remoteHttpsTimer) {
    clearInterval(remoteHttpsTimer);
    remoteHttpsTimer = null;
  }
  stopAirplayPowerBlocker("AirPlay server stopped.");
  return { ok: true };
});

ipcMain.handle("airplay:info", async () => {
  return airplayServer.getServerInfo();
});

ipcMain.handle("airplay:respondPairing", (_event, payload = {}) => ({
  ok: airplayServer.respondPairing(String(payload.requestId || ""), Boolean(payload.allow))
}));
ipcMain.handle("airplay:listDevices", () => airplayServer.listDevices());
ipcMain.handle("airplay:revokeDevice", (_event, id) => ({ ok: airplayServer.revokeDevice(String(id || "")) }));
ipcMain.handle("airplay:revokeAllDevices", () => {
  airplayServer.revokeAllDevices();
  return { ok: true };
});

airplayServer.on("pairing_requested", (request) => {
  // { requestId, deviceName, pin }: the renderer asks "Cho phép / Từ chối"; the PIN is for old phone apps.
  focusMainWindow();
  sendToRenderer("airplay:pairing-requested", request);
});

airplayServer.on("pairing_resolved", (payload) => {
  sendToRenderer("airplay:pairing-resolved", payload);
});

airplayServer.on("pairing_success", (device) => {
  sendToRenderer("airplay:pairing-success", device || null);
});

airplayServer.on("devices_changed", (devices) => {
  sendToRenderer("airplay:devices-changed", devices);
});

airplayServer.on("activity_changed", (activity) => {
  if (activity.active) {
    startAirplayPowerBlocker(activity.reason || "AirPlay session active.");
  } else {
    scheduleAirplayPowerBlockerStop(activity.reason || "AirPlay session idle.");
  }
});

airplayServer.on("server_stopped", () => {
  stopAirplayPowerBlocker("AirPlay server stopped.");
});
// -------------------

function startAirplayPowerBlocker(reason) {
  if (airplayPowerBlockerStopTimer) {
    clearTimeout(airplayPowerBlockerStopTimer);
    airplayPowerBlockerStopTimer = null;
  }

  if (airplayPowerBlockerId !== null && powerSaveBlocker.isStarted(airplayPowerBlockerId)) {
    broadcastAirplayPowerState(reason);
    return;
  }

  airplayPowerBlockerId = powerSaveBlocker.start(airplayPowerBlockerMode);
  keepAwake.hold("remote", true);
  broadcastAirplayPowerState(reason);
}

function scheduleAirplayPowerBlockerStop(reason) {
  if (airplayPowerBlockerId === null) {
    broadcastAirplayPowerState(reason);
    return;
  }

  if (airplayPowerBlockerStopTimer) clearTimeout(airplayPowerBlockerStopTimer);
  airplayPowerBlockerStopTimer = setTimeout(() => {
    stopAirplayPowerBlocker(reason);
  }, airplayPowerBlockerGraceMs);

  broadcastAirplayPowerState(`${reason} Keeping PC awake during grace period.`);
}

function stopAirplayPowerBlocker(reason) {
  if (airplayPowerBlockerStopTimer) {
    clearTimeout(airplayPowerBlockerStopTimer);
    airplayPowerBlockerStopTimer = null;
  }

  if (airplayPowerBlockerId !== null) {
    powerSaveBlocker.stop(airplayPowerBlockerId);
    airplayPowerBlockerId = null;
  }
  keepAwake.hold("remote", false);

  broadcastAirplayPowerState(reason);
}

function airplayPowerSnapshot(reason) {
  return {
    active: airplayPowerBlockerId !== null && powerSaveBlocker.isStarted(airplayPowerBlockerId),
    reason,
    graceMs: airplayPowerBlockerGraceMs,
    mode: airplayPowerBlockerMode,
    displayMaySleep: airplayPowerBlockerMode === "prevent-app-suspension"
  };
}

function broadcastAirplayPowerState(reason) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("airplay:power-state", airplayPowerSnapshot(reason));
}

ipcMain.handle("media:findMatchingSubtitle", async (_event, videoPath) => {
  if (!videoPath || typeof videoPath !== "string") return null;
  return findMatchingSubtitleFile(videoPath);
});

// recursive:false = only this folder (used when a single file is opened from Windows,
// e.g. from E:\ root, where a recursive scan could walk the whole drive).
async function scanVideoFolder(folderPath, { recursive = true } = {}) {
  const rootPath = String(folderPath || "");
  if (!rootPath) throw new Error("Choose a folder first.");

  const rootStat = await fs.promises.stat(rootPath);
  if (!rootStat.isDirectory()) throw new Error("Selected path is not a folder.");

  const videos = [];
  // The vault ("Kho riêng") is private: its folders never show up in the Library or on the iPhone Remote.
  const skipVault = (dir) => isVaultFolderSync(dir);
  if (skipVault(rootPath)) {
    return { path: rootPath, name: path.basename(rootPath) || rootPath, videos: [], subtitleCount: 0, skippedFolders: 1, truncated: false, scannedAt: new Date().toISOString() };
  }
  const subtitles = [];
  const folders = [rootPath];
  let skippedFolders = 0;
  let truncated = false;

  while (folders.length && videos.length < maxFolderVideos) {
    const currentFolder = folders.pop();
    let entries = [];
    try {
      entries = await fs.promises.readdir(currentFolder, { withFileTypes: true });
    } catch {
      skippedFolders += 1;
      continue;
    }

    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    });

    for (const entry of entries) {
      const fullPath = path.join(currentFolder, entry.name);
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (recursive && !skipVault(fullPath)) folders.push(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;
      const extension = path.extname(entry.name).toLowerCase();
      if (subtitleFolderExtensions.has(extension)) {
        subtitles.push({
          path: fullPath,
          name: entry.name,
          relativePath: path.relative(rootPath, fullPath),
          folder: path.relative(rootPath, path.dirname(fullPath))
        });
        continue;
      }
      if (!videoFolderExtensions.has(extension)) continue;

      let stat;
      try {
        stat = await fs.promises.stat(fullPath);
      } catch {
        continue;
      }

      videos.push({
        id: `folder-video-${videos.length}`,
        path: fullPath,
        url: pathToFileURL(fullPath).toString(),
        name: entry.name,
        relativePath: path.relative(rootPath, fullPath),
        folder: path.relative(rootPath, path.dirname(fullPath)),
        extension: extension.replace(".", "").toUpperCase(),
        hasSubtitleMarker: hasSubbedVideoMarker(entry.name),
        size: stat.size,
        modifiedAt: stat.mtime.toISOString()
      });

      if (videos.length >= maxFolderVideos) {
        truncated = true;
        break;
      }
    }
  }

  videos.sort((a, b) => a.relativePath.localeCompare(b.relativePath, undefined, { numeric: true, sensitivity: "base" }));
  const subtitleLookup = buildSubtitleLookup(subtitles);
  for (const video of videos) {
    const subtitle = findSubtitleFromLookup(video, subtitleLookup);
    if (!subtitle) continue;
    video.subtitlePath = subtitle.path;
    video.subtitleName = subtitle.name;
    video.subtitleUrl = pathToFileURL(subtitle.path).toString();
  }
  for (const video of videos) {
    video.hasSubtitle = Boolean(video.subtitlePath || video.hasSubtitleMarker);
    video.subtitleStatus = video.subtitlePath ? "file" : video.hasSubtitleMarker ? "name" : "none";
  }
  await markCloudVideos(videos);

  return {
    path: rootPath,
    name: path.basename(rootPath) || rootPath,
    videos,
    subtitleCount: subtitles.length,
    skippedFolders,
    truncated,
    scannedAt: new Date().toISOString()
  };
}

/**
 * Videos in iCloud Drive / OneDrive get cloud: { provider, only, size }. only: the file is not on this PC, so the
 * Thư viện draws no picture or resolution for it (reading it would download the whole file) and the player asks first.
 */
async function markCloudVideos(videos) {
  await cloudFiles.loadRoots();
  const inCloud = videos.filter((video) => cloudFiles.rootOfSync(video.path));
  if (!inCloud.length) return;
  let states = new Map();
  try {
    states = await cloudFiles.states(inCloud.map((video) => video.path));
  } catch (error) {
    logMain("warn", `cloud: states failed: ${error.message}`);
  }
  for (const video of inCloud) {
    const st = states.get(video.path);
    video.cloud = { provider: cloudFiles.rootOfSync(video.path).provider, only: st ? st.cloudOnly : true, unknown: !st || Boolean(st.unknown) };
  }
}

async function findMatchingSubtitleFile(videoPath) {
  const parsed = path.parse(videoPath);
  const searchDirs = uniquePaths([
    parsed.dir,
    path.join(parsed.dir, "subs"),
    path.join(parsed.dir, "Subs"),
    path.join(parsed.dir, "subtitles"),
    path.join(parsed.dir, "Subtitles"),
    path.join(parsed.dir, "subtitle"),
    path.join(parsed.dir, "Subtitle")
  ]);

  for (const dir of searchDirs) {
    for (const stem of subtitleStemVariants(parsed.name)) {
      for (const extension of subtitleFolderExtensions) {
        const candidate = path.join(dir, `${stem}${extension}`);
        try {
          await fs.promises.access(candidate, fs.constants.R_OK);
          return candidate;
        } catch {
          // Keep looking through common subtitle naming variants.
        }
      }
    }
  }

  const nearbySubtitles = [];
  for (const dir of searchDirs) {
    let entries = [];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const extension = path.extname(entry.name).toLowerCase();
      if (!subtitleFolderExtensions.has(extension)) continue;
      nearbySubtitles.push({
        path: path.join(dir, entry.name),
        name: entry.name,
        relativePath: entry.name,
        folder: dir
      });
    }
  }

  const match = findSubtitleFromLookup(
    {
      path: videoPath,
      name: parsed.base,
      relativePath: parsed.base,
      folder: ""
    },
    buildSubtitleLookup(nearbySubtitles)
  );
  return match?.path || null;
}

function subtitleStemVariants(stem) {
  const suffixes = ["", ".vi", ".vie", ".vn", ".en", ".eng", ".cc", ".sdh"];
  return suffixes.map((suffix) => `${stem}${suffix}`);
}

function buildSubtitleLookup(subtitles) {
  return subtitles
    .map((subtitle) => {
      const parsed = path.parse(subtitle.path);
      const cleanStem = stripSubtitleLanguageSuffix(parsed.name);
      return {
        ...subtitle,
        dir: path.dirname(subtitle.path),
        rawStem: parsed.name,
        cleanStem,
        key: normalizeMediaStem(cleanStem),
        rawKey: normalizeMediaStem(parsed.name)
      };
    })
    .filter((subtitle) => subtitle.key || subtitle.rawKey);
}

function findSubtitleFromLookup(video, subtitles) {
  const videoParsed = path.parse(video.path);
  const videoKey = normalizeMediaStem(videoParsed.name);
  const videoDir = path.dirname(video.path);
  let best = null;
  let bestScore = 0;

  for (const subtitle of subtitles) {
    let score = 0;
    if (subtitle.key === videoKey || subtitle.rawKey === videoKey) {
      score += 100;
    } else if (subtitle.key.startsWith(videoKey) || subtitle.rawKey.startsWith(videoKey)) {
      score += 58;
    } else if (videoKey.startsWith(subtitle.key) && subtitle.key.length >= Math.max(8, videoKey.length * 0.7)) {
      score += 42;
    } else {
      continue;
    }

    if (subtitle.dir === videoDir) score += 20;
    if (/\b(vi|vie|vn)\b/i.test(subtitle.rawStem)) score += 8;
    if (/\b(en|eng)\b/i.test(subtitle.rawStem)) score += 4;
    if (subtitle.relativePath && !subtitle.relativePath.includes(path.sep)) score += 3;

    if (score > bestScore) {
      best = subtitle;
      bestScore = score;
    }
  }

  return best;
}

function stripSubtitleLanguageSuffix(stem) {
  return String(stem || "").replace(
    /(?:[._\-\s](?:vi|vie|vn|en|eng|sub|subs|subtitle|captions|caption|cc|forced|sdh))+$/i,
    ""
  );
}

function hasSubbedVideoMarker(fileName) {
  const stem = path.parse(String(fileName || "")).name;
  return /(?:^|[-_.\s])vs(?:$|[-_.\s])/i.test(stem);
}

function normalizeMediaStem(value) {
  return String(value || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "");
}

function uniquePaths(values) {
  return [...new Set(values.filter(Boolean))];
}

ipcMain.handle("download:getState", () => downloadSnapshot());

ipcMain.handle("download:prepare", async (_event, payload = {}) => {
  const item = await prepareDownloadItem(payload);
  return { ok: true, item, state: downloadSnapshot() };
});

ipcMain.handle("download:enqueue", async (_event, items = []) => {
  const list = Array.isArray(items) ? items : [items];
  const added = list.map((item) => addDownloadItem(item));
  setTimeout(makeDownloadThumbs, 50);
  persistAndBroadcastDownloadState();
  return { ok: true, items: added, state: downloadSnapshot() };
});

// options.parallelItems is accepted for compatibility but ignored: settings.maxParallelDownloads is authoritative.
ipcMain.handle("download:start", async (_event, _options = {}) => {
  pumpDownloadQueue();
  persistAndBroadcastDownloadState({ immediate: true });
  return { ok: true, state: downloadSnapshot() };
});

ipcMain.handle("download:cancel", async (_event, itemId) => {
  const item = getDownloadItem(itemId);
  if (!item) return { ok: false, error: "Download item not found." };
  if (item.status === "done" || vaultHandoffPending(item)) return { ok: false, error: "Video này đã tải xong." };
  if (item.blocked && item.blocked.moving) return { ok: false, error: "Đang chuyển phần đã tải sang ổ khác: chờ xong rồi huỷ." };
  if (item.kind === "recording") { if (pageRecorder) pageRecorder.cancel(item.id); recorder.cancel(item.id); }
  item.cancelRequested = true;
  item.status = "canceled";
  item.phase = "canceled";
  appendDownloadLog(item, "Cancel requested.");
  const child = downloadQueue.processes.get(item.id);
  if (child) killProcessTree(child);
  downloadQueue.activeIds.delete(item.id);
  downloadQueue.processes.delete(item.id);
  item.blocked = null;
  delete item.blockReason;
  removeDownloadWorkDirs(item);
  forgetDownloadedParts(item);
  persistAndBroadcastDownloadState({ immediate: true });
  pumpDownloadQueue();
  return { ok: true, state: downloadSnapshot() };
});

/** The kept parts were deleted: the row no longer shows their % / bytes (Thử lại then starts from 0). */
function forgetDownloadedParts(item) {
  item.progress = 0;
  item.bytesDone = 0;
  item.speed = "";
  item.eta = null;
  item.rateBps = 0;
}

ipcMain.handle("download:retry", async (_event, itemId) => {
  const error = retryDownload(getDownloadItem(itemId));
  if (error) return { ok: false, error };
  persistAndBroadcastDownloadState();
  pumpDownloadQueue();
  return { ok: true, state: downloadSnapshot() };
});

ipcMain.handle("download:remove", async (_event, itemId) => {
  const error = removeDownload(getDownloadItem(itemId));
  if (error) return { ok: false, error };
  persistAndBroadcastDownloadState({ immediate: true });
  pumpDownloadQueue();
  return { ok: true, state: downloadSnapshot() };
});

// ---- Tạm dừng / Tiếp tục / Tải ngay / thứ tự hàng đợi (20/12) ----
ipcMain.handle("download:pause", async (_event, itemId) => downloadOpResult(pauseDownload(getDownloadItem(itemId))));
ipcMain.handle("download:resume", async (_event, itemId) => downloadOpResult(resumeDownload(getDownloadItem(itemId))));
ipcMain.handle("download:startNow", async (_event, itemId) => downloadOpResult(startDownloadNow(getDownloadItem(itemId))));

// "Đưa lên đầu" / "Xuống cuối hàng đợi": the queue starts rows in list order.
ipcMain.handle("download:move", async (_event, itemId, where) => {
  const index = downloadQueue.items.findIndex((entry) => entry.id === itemId);
  if (index < 0) return { ok: false, error: "Không tìm thấy mục tải." };
  const [item] = downloadQueue.items.splice(index, 1);
  if (where === "bottom") downloadQueue.items.push(item);
  else downloadQueue.items.unshift(item);
  persistAndBroadcastDownloadState({ immediate: true });
  return { ok: true, state: downloadSnapshot() };
});

/**
 * One action on many rows: ids = the selection, or null for every row it applies to ("Tạm dừng tất cả",
 * "Tiếp tục tất cả", "Thử lại tất cả lỗi"). Rows it does not apply to are skipped without an error.
 */
ipcMain.handle("download:bulk", async (_event, op, ids) => {
  const wanted = Array.isArray(ids) ? new Set(ids.map(String)) : null;
  const rows = downloadQueue.items.filter((item) => !wanted || wanted.has(item.id));
  const run = {
    pause: (item) => (downloadPausable(item) ? pauseDownload(item) : null),
    resume: (item) => (item.status === "paused" ? resumeDownload(item) : null),
    retry: (item) => (["failed", "canceled"].includes(item.status) && item.kind !== "recording" ? retryDownload(item) : null),
    remove: (item) => (wanted ? removeDownload(item) : null)
  }[String(op)];
  if (!run) return { ok: false, error: "Unknown action." };
  let changed = 0;
  const errors = new Set();
  for (const item of rows) {
    const error = run(item);
    if (error === null) continue;
    if (error) errors.add(error);
    else changed += 1;
  }
  persistAndBroadcastDownloadState({ immediate: true });
  pumpDownloadQueue();
  return { ok: true, changed, errors: [...errors], state: downloadSnapshot() };
});

ipcMain.handle("download:dismissRestart", async () => {
  downloadRestart = null;
  persistAndBroadcastDownloadState({ immediate: true });
  return { ok: true };
});

function downloadOpResult(error) {
  if (error) return { ok: false, error };
  persistAndBroadcastDownloadState({ immediate: true });
  pumpDownloadQueue();
  return { ok: true, state: downloadSnapshot() };
}

function retryDownload(item) {
  if (!item) return "Không tìm thấy mục tải.";
  if (item.kind === "recording") return "Bản ghi không thử lại được: hãy ghi lại từ tiện ích trên Chrome.";
  if (downloadQueue.processes.has(item.id)) return "Mục này đang tải.";
  item.status = "queued";
  item.phase = "queued";
  item.error = "";
  item.cancelRequested = false;
  item.paused = null;
  item.retry = null;
  delete item.missing;
  delete item.notBefore;
  appendDownloadLog(item, "Queued for retry.");
  return "";
}

function removeDownload(item) {
  if (!item) return "Không tìm thấy mục tải.";
  if (vaultHandoffPending(item)) return "Video đang được chuyển vào Kho riêng. Nếu cần, huỷ việc đó trong mục Kho riêng.";
  if (missingReviewPending(item)) return "Video này thiếu nhiều đoạn: chọn Vẫn lưu hoặc Xoá video trước.";
  if (item.blocked && item.blocked.moving) return "Đang chuyển phần đã tải sang ổ khác: chờ xong rồi xoá.";
  if (item.kind === "recording" && item.status === "recording") { if (pageRecorder) pageRecorder.cancel(item.id); recorder.cancel(item.id); }
  const child = downloadQueue.processes.get(item.id);
  if (child) killProcessTree(child);
  downloadQueue.activeIds.delete(item.id);
  downloadQueue.processes.delete(item.id);
  downloadQueue.items = downloadQueue.items.filter((entry) => entry.id !== item.id);
  if (item.status !== "done") {
    removePartialOutput(item);
    removeDownloadWorkDirs(item);
  }
  return "";
}

/** Rows "Tạm dừng" applies to: not while ghép / gắn ảnh bìa / chuyển vào Kho, not a recording. */
function downloadPausable(item) {
  return Boolean(item) && item.kind !== "recording" && ["queued", "retrying", "active", "preparing"].includes(item.status);
}

/**
 * Tạm dừng: a running download is stopped (the whole process tree, so the engine's work folder with its ledger stays
 * and Tiếp tục fetches only what is missing); a waiting one just stops waiting. Progress is kept.
 */
function pauseDownload(item) {
  if (!item) return "Không tìm thấy mục tải.";
  if (item.status === "paused") return "";
  if (!downloadPausable(item)) {
    if (item.kind === "recording") return "Bản ghi không tạm dừng được: bấm Dừng và lưu.";
    return item.status === "muxing" ? "Video đang được ghép, sắp xong rồi." : "Mục này không tạm dừng được.";
  }
  const child = downloadQueue.processes.get(item.id);
  if (child) {
    item.pauseRequested = true;
    appendDownloadLog(item, "Pause requested.");
    killProcessTree(child);
  } else {
    setDownloadPaused(item);
  }
  return "";
}

function setDownloadPaused(item) {
  item.status = "paused";
  item.phase = "paused";
  item.speed = "";
  item.eta = null;
  item.rateBps = 0;
  item.paused = { at: Date.now(), resumable: item.resumable !== false };
  item.retry = null;
  delete item.pauseRequested;
  delete item.startNow;
  delete item.wasRunning;
  delete item.blockReason;
  appendDownloadLog(item, item.paused.resumable ? "Paused; the parts downloaded so far are kept." : "Paused; this link cannot continue: Tiếp tục downloads it again from the start.");
}

function resumeDownload(item) {
  if (!item || item.status !== "paused") return "Mục này không ở trạng thái tạm dừng.";
  item.status = "queued";
  item.phase = "queued";
  item.paused = null;
  appendDownloadLog(item, "Resumed.");
  return "";
}

/**
 * "Tải ngay" (also "Thử ngay" on a row waiting to try again): starts now. Under the parallel setting it only goes to the
 * head of the queue; over it, it runs as an extra download (item.startNow, "Tải ngay" chip), up to maxRunNowDownloads.
 */
function startDownloadNow(item) {
  if (!item) return "Không tìm thấy mục tải.";
  if (downloadQueue.processes.has(item.id)) return "";
  if (!["queued", "paused", "retrying"].includes(item.status) || item.kind === "recording") return "Mục này không tải ngay được.";
  const until = downloadWaitsUntil(item);
  if (until) return `MEGA cho tải tiếp lúc ${new Date(until).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" })}.`;
  if (downloadDriveGone(item)) return "Chưa thấy ổ lưu của video này.";
  const normal = downloadNormalActiveCount();
  if (normal >= downloadQueue.parallelItems && downloadQueue.activeIds.size >= maxRunNowDownloads) {
    return `Đang tải ${downloadQueue.activeIds.size} video cùng lúc (tối đa ${maxRunNowDownloads}). Tạm dừng một video trước.`;
  }
  item.status = "queued";
  item.phase = "queued";
  item.paused = null;
  if (item.retry) item.retry.at = 0;
  downloadQueue.items = [item, ...downloadQueue.items.filter((entry) => entry !== item)];
  if (normal < downloadQueue.parallelItems) return ""; // the pump after this starts it first
  if (downloadSpaceLow(item)) {
    setDownloadBlocked(item, "space");
    return "";
  }
  item.startNow = true;
  appendDownloadLog(item, "Started now (Tải ngay), beyond the parallel downloads setting.");
  startDownloadProcess(item);
  return "";
}

/** Running downloads that count against the parallel setting ("Tải ngay" ones do not). */
function downloadNormalActiveCount() {
  let count = 0;
  for (const id of downloadQueue.activeIds) {
    const item = getDownloadItem(id);
    if (!(item && item.startNow)) count += 1;
  }
  return count;
}

/** Tự thử lại (A1): network / 5xx / 429 failures wait and try again by themselves (download-control.js). */
function scheduleDownloadRetry(item) {
  if (item.kind === "recording" || item.isLive) return false;
  const reason = dlControl.retryReason(`${item.error || ""}\n${runLogText(item)}`);
  if (!reason) return false;
  const tries = ((item.retry && item.retry.tries) || 0) + 1;
  const delay = dlControl.retryDelay(tries, reason);
  if (delay === null) {
    appendDownloadLog(item, `Gave up after ${tries - 1} automatic tries.`);
    item.retry = null;
    return false;
  }
  if (reason === "busy") item.workers = Math.max(2, Math.floor((Number(item.workers) || 8) / 2));
  item.retry = { tries, reason, at: Date.now() + delay * 1000 };
  item.status = "retrying";
  item.phase = "retrying";
  item.speed = "";
  item.eta = null;
  item.rateBps = 0;
  const why = reason === "network" ? "Network error" : reason === "busy" ? `Server busy (HTTP 429); next run uses ${item.workers} connections` : "Server error";
  appendDownloadLog(item, `${why}: trying again by itself in ${delay} s (try ${tries}/${dlControl.RETRY_DELAYS.length}).`);
  return true;
}

/** The network came back or Windows woke up: rows waiting to try again go in a few seconds. */
function retryDownloadsSoon(why) {
  const soon = Date.now() + 5000;
  let changed = false;
  for (const item of downloadQueue.items) {
    if (item.status !== "retrying" || !item.retry || item.retry.at <= soon) continue;
    item.retry.at = soon;
    appendDownloadLog(item, why === "resume" ? "Windows woke up: trying again now." : "The network is back: trying again now.");
    changed = true;
  }
  if (!changed) return;
  scheduleQueueWake();
  persistAndBroadcastDownloadState();
}

// "Dừng và lưu" on a recording row: close the page windows and keep what was recorded.
ipcMain.handle("download:stopRecording", async (_event, itemId) => {
  const item = getDownloadItem(itemId);
  if (!item || item.kind !== "recording" || item.status !== "recording") return { ok: false, error: "Bản ghi này đã dừng." };
  item.recording = { ...(item.recording || {}), stopRequested: true };
  appendDownloadLog(item, "Stop requested in the app.");
  if (!pageRecorder || !pageRecorder.stop(item.id)) finishRecording(item.id, "stopped in the app");
  return { ok: true };
});

// "Vẫn lưu" / "Xoá video" on a row saved with over 5 minutes missing (resolveMissingReview).
ipcMain.handle("download:resolveMissing", async (_event, itemId, choice) =>
  resolveMissingReview(String(itemId || ""), choice === "delete" ? "delete" : "keep"));

ipcMain.handle("download:clearCompleted", async () => {
  downloadQueue.items = downloadQueue.items.filter((item) => item.status !== "done" || vaultHandoffPending(item) || missingReviewPending(item));
  persistAndBroadcastDownloadState({ immediate: true });
  return { ok: true, state: downloadSnapshot() };
});

ipcMain.handle("download:openOutput", async (_event, itemId) => {
  const outputPath = downloadOutputPath(itemId);
  if (!outputPath) return { ok: false, error: "Output file is not available yet." };
  if (!fs.existsSync(outputPath)) return { ok: false, error: `Output file was not found: ${outputPath}` };
  const error = await shell.openPath(outputPath);
  return error ? { ok: false, error } : { ok: true };
});

ipcMain.handle("download:revealOutput", (_event, itemId) => {
  const outputPath = downloadOutputPath(itemId);
  if (!outputPath) return { ok: false, error: "Output file is not available yet." };
  if (!fs.existsSync(outputPath)) return { ok: false, error: `Output file was not found: ${outputPath}` };
  shell.showItemInFolder(outputPath);
  return { ok: true };
});

async function prepareDownloadItem(payload, { timeoutMs = runnerTimeoutMs } = {}) {
  const source = String(payload.source || payload.curl || payload.url || "").trim();
  if (!source && !payload.itemFile) throw new Error("Paste a URL or full curl command first.");

  const name = String(payload.name || "").trim();
  // Always give the runner an explicit output so its built-in default folder is never used.
  const output = resolveDownloadOutput({ name, source, output: payload.output, unique: !payload.overwrite });
  const args = [
    "prepare",
    "--source-stdin",
    "--type",
    payload.type || "m3u8",
    "--target-quality",
    qualityToResolution(payload.quality || payload.targetQuality || "1080"),
    "--workers",
    String(clampInt(payload.workers, 1, 32, downloadQueue.localWorkers || 8)),
    "-o",
    output
  ];
  if (name) args.push("-n", name);
  if (payload.referer) args.push("--referer", String(payload.referer));
  if (payload.userAgent !== undefined) args.push("--user-agent", String(payload.userAgent || ""));
  for (const header of normalizeHeaderLines(payload.headers)) args.push("--header", header);
  if (payload.selectedUrl) args.push("--selected-url", String(payload.selectedUrl));
  if (payload.selectedQuality) args.push("--selected-quality", String(payload.selectedQuality));
  if (payload.overwrite) args.push("--overwrite");
  if (payload.noPreflight) args.push("--no-preflight");
  pushFfmpegArg(args);

  const result = await runRunnerJson(args, source, timeoutMs);
  const preparedEvent = [...result.events].reverse().find((event) => event.event === "prepared");
  if (!preparedEvent?.item) {
    const errorEvent = [...result.events].reverse().find((event) => event.event === "error");
    throw new Error(errorEvent?.message || "Download parser did not return a prepared item.");
  }
  const item = normalizeDownloadItem(preparedEvent.item, {
    name,
    sourceText: source,
    quality: payload.quality || qualityFromResolution(preparedEvent.item.selected_quality)
  });
  for (const event of result.events) {
    if (event.event === "warning" || event.event === "log") {
      appendDownloadLog(item, event.message || event.phase || event.event);
    }
  }
  return item;
}

function runRunnerJson(args, stdinText = "", timeoutMs = runnerTimeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnEngine(args, ["pipe", "pipe", "pipe"]);
    } catch (error) {
      reject(error);
      return;
    }

    const events = [];
    let stdoutBuffer = "";
    let stderrBuffer = "";
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(new Error(`Download runner timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutBuffer = parseJsonLines(stdoutBuffer + chunk.toString(), (event) => events.push(event));
    });
    child.stderr.on("data", (chunk) => {
      stderrBuffer += chunk.toString();
    });
    child.stdin.on("error", () => {
      // The runner may exit before reading stdin; the close handler reports the real error.
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      parseJsonLines(stdoutBuffer + "\n", (event) => events.push(event));
      if (code === 0) {
        finish(null, { events });
        return;
      }
      const errorEvent = [...events].reverse().find((event) => event.event === "error");
      finish(new Error(errorEvent?.message || stderrBuffer.trim() || `Download runner exited with code ${code}.`));
    });
    child.stdin.end(stdinText || "");
  });
}

function startDownloadProcess(item) {
  let child;
  let outputExistedAtStart = false;
  const itemPath = path.join(runtimePaths.temp, `download-${item.id}-${Date.now()}.json`);
  // Vault downloads: no title in the log file name (the file is deleted once the video is in the vault).
  const eventLogPath = path.join(runtimePaths.logs, item.toVault ? `download-vault-${item.id}.jsonl` : `download-${safeFilePart(item.name)}-${item.id}.jsonl`);
  delete item.missing; // this run reports its own missing segments
  delete item.notBefore;
  delete item.quotaSec;
  delete item.wasRunning;
  delete item.pauseRequested;
  delete item.blockReason;
  item.paused = null;
  item.error = "";
  item.rateBps = 0;
  item.resumable = true; // false once the engine falls back to ffmpeg (that run cannot continue after a pause)
  item.progressReset = true; // the first progress of this run says how much the kept parts already cover
  try {
    // Re-check the target right before starting: another item or an older file may now own the name.
    const desired = item.output || "";
    item.output = resolveDownloadOutput({ name: item.name, output: desired, unique: !item.overwrite }, item.id);
    if (desired && path.resolve(desired) !== path.resolve(item.output)) {
      appendDownloadLog(item, `Output already exists; saving as ${item.output}`);
    }
    outputExistedAtStart = fs.existsSync(item.output);
    item.outputClaimed = !outputExistedAtStart;
    fs.writeFileSync(itemPath, JSON.stringify(itemToRunnerJson(item), null, 2), "utf8");
    if (item.type === "mega") {
      child = lowerPriority(spawnMegaRunner(["download", "--item-file", itemPath, "--event-log-file", eventLogPath]));
    } else {
      const args = ["download", "--item-file", itemPath, "--event-log-file", eventLogPath, "-o", item.output];
      pushFfmpegArg(args);
      child = lowerPriority(spawnEngine(args, ["ignore", "pipe", "pipe"]));
    }
  } catch (error) {
    item.status = "failed";
    item.phase = "failed";
    item.error = error.message;
    item.outputClaimed = false;
    appendDownloadLog(item, item.error);
    persistAndBroadcastDownloadState();
    return;
  }

  item.status = "active";
  item.phase = "starting";
  item.pid = child.pid;
  item.logPath = eventLogPath;
  item.updatedAt = new Date().toISOString();
  item.cancelRequested = false;
  appendDownloadLog(item, `Started runner process ${child.pid}.`);

  downloadQueue.activeIds.add(item.id);
  downloadQueue.processes.set(item.id, child);
  broadcastDownloadEvent({ event: "item-started", itemId: item.id, pid: child.pid });
  persistAndBroadcastDownloadState();

  let stdoutBuffer = "";
  child.stdout.on("data", (chunk) => {
    stdoutBuffer = parseJsonLines(stdoutBuffer + chunk.toString(), (event) => applyRunnerEvent(item.id, event));
  });
  child.stderr.on("data", (chunk) => {
    const text = chunk.toString().trim();
    if (text) {
      appendDownloadLog(item, text);
      persistAndBroadcastDownloadState({ deferred: true });
    }
  });
  const runOutput = item.output;
  let finished = false;
  const finish = (code, spawnError) => {
    if (finished) return;
    finished = true;
    fs.promises.rm(itemPath, { force: true }).catch(() => {});
    if (appQuitting) return; // before-quit already re-queued and persisted this item.
    const currentChild = downloadQueue.processes.get(item.id);
    if (currentChild && currentChild !== child) {
      // A newer run (cancel then quick retry) owns this item now; only tidy up our own partial file.
      if (!outputExistedAtStart && path.resolve(runOutput) !== path.resolve(item.output || "")) removeFileWithRetry(runOutput);
      return;
    }
    if (spawnError) item.error = spawnError.message;
    else parseJsonLines(stdoutBuffer + "\n", (event) => applyRunnerEvent(item.id, event));
    const itemStillTracked = downloadQueue.items.some((entry) => entry.id === item.id);
    downloadQueue.activeIds.delete(item.id);
    downloadQueue.processes.delete(item.id);
    delete item.pid;
    delete item.startNow;
    delete item.progressReset;
    item.rateBps = 0;
    if (!itemStillTracked) {
      removePartialOutput(item);
      pumpDownloadQueue();
      return;
    }
    // The engine said "done" (the file is complete) before a pause / disk stop's kill landed: that is a success.
    const engineDone = !spawnError && (item.status === "done" || (item.status === "muxing" && item.phase === "cover"));
    const stoppedFor = engineDone ? "" : item.blockReason || (code !== 0 && !item.cancelRequested ? downloadBlockWhy(item) : "");
    if (engineDone) delete item.blockReason;
    if (item.status === "canceled" || item.cancelRequested) {
      item.status = "canceled";
      item.phase = "canceled";
      appendDownloadLog(item, "Runner stopped after cancel.");
      removePartialOutput(item);
      removeDownloadWorkDirs(item);
    } else if (item.pauseRequested && code !== 0 && !engineDone) {
      setDownloadPaused(item);
      removePartialOutput(item);
    } else if (item.type === "mega" && code === 3 && item.quotaSec) {
      waitForMegaQuota(item);
    } else if (stoppedFor) {
      setDownloadBlocked(item, stoppedFor);
      removePartialOutput(item);
    } else if (engineDone || (code === 0 && !spawnError)) {
      delete item.pauseRequested;
      item.retry = null;
      if (downloadCoverWanted(item)) {
        // Cover art step: the row stays "muxing" (phase "cover") until the cover is in the file.
        item.status = "muxing";
        item.phase = "cover";
        item.progress = 100;
        appendDownloadLog(item, "Download completed. Adding cover art...");
        embedDownloadCover(item)
          .then((how) => appendDownloadLog(item, how ? `Cover art added (${how}).` : "No cover art added."))
          .catch((error) => appendDownloadLog(item, `Cover art skipped: ${error.message}`))
          .finally(() => finishDownloadSuccess(item, { afterCover: true }));
      } else {
        finishDownloadSuccess(item);
      }
    } else {
      item.status = "failed";
      item.phase = "failed";
      item.error = item.error || `Runner exited with code ${code}.`;
      appendDownloadLog(item, item.error);
      removePartialOutput(item);
      if (!scheduleDownloadRetry(item)) notifyDownloadFinished(item, false);
    }
    item.updatedAt = new Date().toISOString();
    persistAndBroadcastDownloadState();
    pumpDownloadQueue();
  };
  child.on("error", (error) => finish(null, error));
  child.on("close", (code) => finish(code, null));
}

// ---- Tải vào Kho: ổ sắp đầy / ổ vừa mất (1.7.0, bảng P) -------------------------------------------------------
// A download into a Kho drive stops when that drive has under 5 GB free or goes away. The pieces already downloaded
// stay in the engine's work folder (named by the item id, fastdl ledger): "Chuyển phần đã tải sang ổ F: rồi tải
// tiếp" moves that folder to another drive of the Kho, a drive that comes back downloads again by itself.
const DL_LOW_SPACE = 5 * 1024 ** 3;
const DL_SPACE_MARGIN = 1024 ** 3;
const DL_WORK_PREFIXES = ["hls_", "hlsfast_", "mp4fast_", "mega_"];
let downloadDriveTimer = null;
let downloadDriveBusy = false;
// Tests only: a file whose lines "full <folder>" / "gone <folder>" make that folder look full or unplugged.
const DL_TEST_FLAG = process.env.VISUBLY_TEST_DRIVE_FLAG || "";

function downloadTestState(dir) {
  if (!DL_TEST_FLAG || !dir) return "";
  try {
    const at = path.resolve(dir).toLowerCase();
    for (const line of fs.readFileSync(DL_TEST_FLAG, "utf8").split(/\r?\n/)) {
      const [kind, ...rest] = line.trim().split(" ");
      const p = rest.join(" ");
      if (p && at.startsWith(path.resolve(p).toLowerCase())) return kind;
    }
  } catch {}
  return "";
}

function downloadWorkRoot(item) {
  return item && item.output ? path.join(path.dirname(item.output), ".extracting_video_tmp") : "";
}

function downloadWorkDirs(item) {
  const root = downloadWorkRoot(item);
  const tag = String((item && item.id) || "").replace(/[^0-9A-Za-z-]/g, "").slice(0, 64);
  return root && tag ? DL_WORK_PREFIXES.map((prefix) => path.join(root, `${prefix}${tag}`)) : [];
}

function removeDownloadWorkDirs(item) {
  const dirs = downloadWorkDirs(item);
  const root = downloadWorkRoot(item);
  if (!dirs.length) return;
  // taskkill returns before the engine has let go of its files
  setTimeout(() => {
    Promise.all(dirs.map((dir) => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 750 }).catch(() => {})))
      .then(() => fs.promises.rmdir(root).catch(() => {}));
  }, 1200);
}

async function folderBytes(dir) {
  let total = 0;
  let list = [];
  try {
    list = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of list) {
    const p = path.join(dir, entry.name);
    total += entry.isDirectory() ? await folderBytes(p) : await fs.promises.stat(p).then((st) => st.size).catch(() => 0);
  }
  return total;
}

function driveLetterOf(p) {
  const root = path.parse(path.resolve(String(p || ""))).root;
  return /^[A-Za-z]:/.test(root) ? root.slice(0, 2).toUpperCase() : root;
}

function freeBytesSync(dir) {
  if (downloadTestState(dir) === "full") return 1024 ** 3;
  try {
    const st = fs.statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}

function downloadSizeEstimate(item) {
  const variant = Array.isArray(item.variants) ? item.variants.find((entry) => entry.url && entry.url === item.selectedUrl) : null;
  const bandwidth = Number(variant && variant.bandwidth) || 0;
  const duration = Number(item.estimatedDuration || item.durationSec) || 0;
  return bandwidth && duration ? Math.round((bandwidth * duration) / 8) : 0;
}

/** A vault download whose drive is not here (its hidden staging folder is gone with it). */
function downloadDriveGone(item) {
  if (!item || !item.toVault || !item.output) return false;
  const dir = path.dirname(item.output);
  return downloadTestState(dir) === "gone" || !fs.existsSync(dir);
}

/** Why a download that just failed should wait instead: its drive filled up, or (Kho) went away. */
function downloadBlockWhy(item) {
  if (!item || !item.output) return "";
  if (downloadDriveGone(item)) return "drive";
  const free = freeBytesSync(path.dirname(item.output));
  return free !== null && free < DL_LOW_SPACE ? "space" : "";
}

function setDownloadBlocked(item, reason) {
  const dir = item.output ? path.dirname(item.output) : "";
  item.status = "blocked";
  item.phase = "blocked";
  item.speed = "";
  item.eta = null;
  item.error = "";
  delete item.blockReason;
  item.blocked = {
    reason,
    letter: driveLetterOf(item.output),
    free: reason === "space" ? freeBytesSync(dir) || 0 : 0,
    at: Date.now(),
    doneBytes: (item.blocked && item.blocked.doneBytes) || 0,
    totalBytes: downloadSizeEstimate(item)
  };
  appendDownloadLog(item, reason === "space" ? `Stopped: drive ${item.blocked.letter} has under 5 GB free; the pieces downloaded so far are kept.` : `Stopped: drive ${item.blocked.letter} is gone; downloads again when it is back.`);
  // what is already on the drive (shown as "Đã tải 1,9 / 3,4 GB")
  if (reason === "space") {
    Promise.all(downloadWorkDirs(item).map(folderBytes)).then((sizes) => {
      if (item.blocked) item.blocked.doneBytes = sizes.reduce((a, b) => a + b, 0);
      persistAndBroadcastDownloadState();
    });
  }
}

function blockDownload(item, reason) {
  if (item.blockReason || item.cancelRequested) return;
  item.blockReason = reason;
  const child = downloadQueue.processes.get(item.id);
  if (child) killProcessTree(child);
  else {
    setDownloadBlocked(item, reason);
    persistAndBroadcastDownloadState({ immediate: true });
  }
}

function requeueBlocked(item, note) {
  item.status = "queued";
  item.phase = "queued";
  item.blocked = null;
  item.error = "";
  item.cancelRequested = false;
  delete item.blockReason;
  appendDownloadLog(item, note);
}

/**
 * Every 4 s: free space of the drive each download writes to (all downloads since 20/12), presence of a Kho drive,
 * and whether the network came back for rows waiting to try again.
 */
function downloadDriveTick() {
  if (downloadDriveBusy) return;
  let changed = false;
  let online = true;
  try { online = net.isOnline(); } catch {}
  if (online && !downloadNetOnline) retryDownloadsSoon("network");
  downloadNetOnline = online;
  for (const item of downloadQueue.items) {
    if (!item.output) continue;
    const dir = path.dirname(item.output);
    const running = downloadQueue.processes.has(item.id) && !item.blockReason && (item.status === "active" || item.status === "preparing" || (item.status === "muxing" && item.phase !== "cover"));
    if (running) {
      if (downloadDriveGone(item)) blockDownload(item, "drive");
      else {
        const free = freeBytesSync(dir);
        if (free !== null && free < DL_LOW_SPACE) blockDownload(item, "space");
      }
    } else if ((item.status === "queued" || item.status === "retrying") && !downloadQueue.processes.has(item.id) && downloadDriveGone(item)) {
      setDownloadBlocked(item, "drive");
      changed = true;
    } else if (item.status === "blocked" && item.blocked && !item.blocked.moving) {
      if (item.blocked.reason === "drive" && !downloadDriveGone(item)) {
        requeueBlocked(item, `Drive ${driveLetterOf(item.output)} is back; downloading again.`);
        changed = true;
      } else if (item.blocked.reason === "space") {
        const free = freeBytesSync(dir);
        if (free !== null && free >= DL_LOW_SPACE + DL_SPACE_MARGIN) {
          // Room again (1 GB over the limit, so it does not stop again at once): it continues by itself (A2).
          requeueBlocked(item, `Drive ${driveLetterOf(item.output)} has room again; continuing.`);
          changed = true;
        } else if (free !== null && Math.abs(free - (item.blocked.free || 0)) > 256 * 1024 ** 2) {
          item.blocked.free = free;
          changed = true;
        }
      }
    }
  }
  if (changed) {
    persistAndBroadcastDownloadState();
    pumpDownloadQueue();
  }
}

function startDownloadDriveWatch() {
  if (downloadDriveTimer) return;
  downloadDriveTimer = setInterval(downloadDriveTick, Number(process.env.VISUBLY_TEST_DRIVE_TICK_MS) || 4000);
  if (downloadDriveTimer.unref) downloadDriveTimer.unref();
}

/**
 * "Chuyển phần đã tải sang ổ F: rồi tải tiếp" (move: memberId), "Tải lại từ đầu vào ổ E:" (fresh: memberId) or
 * "Tải tiếp" on the same drive once there is room again (nothing).
 */
async function unblockDownload(item, { memberId = "", fresh = false } = {}) {
  if (!item || item.status !== "blocked" || !item.blocked) throw new Error("Mục tải này không ở trạng thái chờ.");
  if (!memberId) {
    if (downloadBlockWhy(item)) throw new Error(item.blocked.reason === "drive" ? `Vẫn chưa thấy ổ ${item.blocked.letter}.` : `Ổ ${item.blocked.letter} vẫn còn dưới 5 GB trống.`);
    requeueBlocked(item, "Downloading again on the same drive.");
    persistAndBroadcastDownloadState({ immediate: true });
    pumpDownloadQueue();
    return;
  }
  if (!vaultApi) throw new Error("Kho riêng không dùng được trên máy này.");
  const target = await vaultApi.downloadTarget({ group: (item.toVault && item.toVault.group) || "", need: Math.max(0, (item.blocked.totalBytes || 0) - (fresh ? 0 : item.blocked.doneBytes || 0)), pick: String(memberId) });
  if (target.memberId && target.memberId !== String(memberId)) throw new Error(`Ổ ${target.letter || ""} không còn đủ chỗ hoặc không dùng được nữa. Chọn ổ khác.`.replace("Ổ  ", "Ổ "));
  const oldDirs = fresh ? [] : downloadWorkDirs(item).filter((dir) => fs.existsSync(dir));
  const nextOutput = path.join(target.dir, `${item.id}.mp4`);
  if (oldDirs.length) {
    item.blocked.moving = true;
    item.blocked.to = target.letter;
    persistAndBroadcastDownloadState({ immediate: true });
    try {
      const nextRoot = path.join(target.dir, ".extracting_video_tmp");
      await fs.promises.mkdir(nextRoot, { recursive: true });
      for (const dir of oldDirs) {
        const dest = path.join(nextRoot, path.basename(dir));
        try {
          await fs.promises.rename(dir, dest);
        } catch {
          // another drive: copy, then delete the old pieces
          await fs.promises.rm(dest, { recursive: true, force: true });
          await fs.promises.cp(dir, dest, { recursive: true });
          await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
        }
      }
      await fs.promises.rmdir(downloadWorkRoot(item)).catch(() => {});
    } catch (error) {
      if (item.blocked) item.blocked.moving = false;
      persistAndBroadcastDownloadState({ immediate: true });
      throw new Error(`Không chuyển được phần đã tải sang ổ ${target.letter}: ${error.message}`);
    }
  }
  const from = driveLetterOf(item.output);
  item.output = nextOutput;
  item.outputClaimed = false;
  item.toVault.drive = { memberId: target.memberId, letter: target.letter, note: "Bạn chọn" };
  requeueBlocked(item, fresh ? `Downloading again from the start on drive ${target.letter} (drive ${from} is gone).` : oldDirs.length ? `Moved the downloaded pieces from ${from} to ${target.letter}; downloading the rest.` : `Downloading on drive ${target.letter}.`);
  persistAndBroadcastDownloadState({ immediate: true });
  pumpDownloadQueue();
}

ipcMain.handle("download:unblock", async (_event, itemId, options = {}) => {
  try {
    await unblockDownload(getDownloadItem(itemId), options || {});
    return { ok: true, state: downloadSnapshot() };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

// Deletes an unfinished output file, but only when this app created it (outputClaimed).
function removePartialOutput(item) {
  if (!item?.outputClaimed || !item.output) return;
  item.outputClaimed = false;
  removeFileWithRetry(item.output);
}

function removeFileWithRetry(target, attempt = 0) {
  if (!target) return;
  fs.promises.rm(target, { force: true }).catch((error) => {
    // ffmpeg may still hold the file for a moment after taskkill.
    if (attempt < 3) setTimeout(() => removeFileWithRetry(target, attempt + 1), 1500);
    else logMain("warn", `Could not remove partial output ${target}: ${error.message}`);
  });
}

function normalizeAudioFix(raw) {
  if (!raw || typeof raw !== "object" || !raw.state) return null;
  // A fix that was running when the app closed did not finish: the file is untouched, offer it again.
  const state = raw.state === "running" || raw.state === "checking" ? "needed" : String(raw.state);
  return { state, label: String(raw.label || "").slice(0, 80), percent: state === "done" ? 100 : 0, etaSec: null, error: String(raw.error || "").slice(0, 300), auto: Boolean(raw.auto) };
}

// ---- "Thêm bản tiếng": AAC track for Dolby / DTS sound (audio-tools.js); one file at a time ----
const audioFixJobs = new Map(); // resolved path (lower case) -> { child, cancelled, promise }
let audioFixChain = Promise.resolve();
let loudnessCache = null;

function audioFixKey(file) { return path.resolve(file).toLowerCase(); }

function runAudioFix(file, { onProgress } = {}) {
  const key = audioFixKey(file);
  if (audioFixJobs.has(key)) return audioFixJobs.get(key).promise;
  const job = { child: null, cancelled: false };
  job.promise = (audioFixChain = audioFixChain.catch(() => {}).then(async () => {
    if (job.cancelled) return { ok: false, cancelled: true };
    sendToRenderer("audio:fixProgress", { path: file, state: "running", percent: 0, etaSec: null });
    try {
      const r = await audioTools.addAacTrack({
        ffmpeg: ffmpegPath, ffprobe: resolveFfprobePath(), input: file,
        register: (child) => { job.child = child; if (job.cancelled) { try { child.kill(); } catch {} } },
        onProgress: (p) => { sendToRenderer("audio:fixProgress", { path: file, state: "running", ...p }); if (onProgress) onProgress(p); }
      });
      const out = job.cancelled ? { ok: false, cancelled: true } : r;
      sendToRenderer("audio:fixProgress", { path: file, state: out.ok ? "done" : out.cancelled ? "cancelled" : "failed", percent: out.ok ? 100 : 0, newPath: out.path || file });
      return out;
    } catch (error) {
      sendToRenderer("audio:fixProgress", { path: file, state: "failed", error: error.message });
      throw error;
    } finally {
      audioFixJobs.delete(key);
    }
  }));
  audioFixJobs.set(key, job);
  return job.promise;
}

function cancelAudioFix(file) {
  const job = audioFixJobs.get(audioFixKey(file));
  if (!job) return false;
  job.cancelled = true;
  if (job.child) { try { job.child.kill(); } catch {} }
  return true;
}

/** After a normal download: check its sound; Dolby/DTS -> add the AAC track if the box was on, else offer it. */
async function checkDownloadAudio(item) {
  if (!item.output || item.toVault || item.kind === "record" || !resolveFfprobePath() || !ffmpegPath) return;
  if (!/\.(mp4|m4v|mov|mkv|webm|ts|m2ts)$/i.test(item.output)) return;
  let info;
  try {
    info = await audioTools.probeAudio(resolveFfprobePath(), item.output);
  } catch (error) {
    logMain("warn", `Audio check failed for ${item.output}: ${error.message}`);
    return;
  }
  if (!info.needsFix) return;
  const want = item.addAudio === null ? settings.audio.autoAdd !== false : item.addAudio;
  item.audioFix = { state: want ? "running" : "needed", label: info.main.family, percent: 0, etaSec: null, error: "", auto: want };
  item.updatedAt = new Date().toISOString();
  persistAndBroadcastDownloadState({ immediate: true });
  if (want) fixDownloadAudio(item);
}

async function fixDownloadAudio(item) {
  if (!item.output) return { ok: false };
  item.audioFix = { ...(item.audioFix || {}), state: "running", percent: 0, etaSec: null, error: "" };
  persistAndBroadcastDownloadState({ immediate: true });
  let lastPush = 0;
  try {
    const r = await runAudioFix(item.output, {
      onProgress: (p) => {
        item.audioFix = { ...item.audioFix, percent: p.percent, etaSec: p.etaSec };
        if (Date.now() - lastPush > 900) { lastPush = Date.now(); persistAndBroadcastDownloadState({ deferred: true }); }
      }
    });
    if (r.ok) {
      if (r.path && r.path !== item.output) item.output = r.path;
      item.audioFix = { ...item.audioFix, state: "done", percent: 100, etaSec: null };
      try { item.fileSize = fs.statSync(item.output).size; } catch {}
      appendDownloadLog(item, `Added an AAC track (${r.added ? r.added.from : "audio"} kept).`);
    } else {
      item.audioFix = { ...item.audioFix, state: r.cancelled ? "needed" : "failed", percent: 0, etaSec: null };
    }
  } catch (error) {
    item.audioFix = { ...item.audioFix, state: "failed", percent: 0, etaSec: null, error: error.message };
    appendDownloadLog(item, `Adding an AAC track failed: ${error.message}`);
  }
  item.updatedAt = new Date().toISOString();
  persistAndBroadcastDownloadState({ immediate: true });
  return { ok: item.audioFix.state === "done" };
}

function finishDownloadSuccess(item, { afterCover = false } = {}) {
  if (afterCover && (!downloadQueue.items.some((entry) => entry.id === item.id) || item.status !== "muxing" || item.cancelRequested)) {
    // Cancelled or removed during the cover step: same as a cancel while muxing, the file this app made goes.
    removePartialOutput(item);
    pumpDownloadQueue();
    return;
  }
  markDownloadDone(item);
  if (!afterCover) appendDownloadLog(item, "Download completed.");
  if (startMissingReview(item)) notifyDownloadFinished(item, true);
  else afterDownloadKept(item, { notify: true });
  if (afterCover) {
    item.updatedAt = new Date().toISOString();
    persistAndBroadcastDownloadState();
  }
}

// ---- cover art for downloads into the vault (item.toVault.cover) ---------------------------------------------------

const COVER_EXTS = new Set([".mp4", ".m4v", ".mov"]);

// Only downloads that go straight into the vault get a cover; the choice is made per download in the capture dialog.
function downloadCoverWanted(item) {
  return Boolean(item.toVault && item.toVault.cover) && Boolean(ffmpegPath) && Boolean(item.output) && COVER_EXTS.has(path.extname(item.output).toLowerCase());
}

/** Runs ffmpeg with args + a JPEG output; true when out was written. */
function ffmpegToJpeg(args, out) {
  return new Promise((resolve) => {
    const child = lowerPriority(spawn(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", ...args, "-q:v", "3", out], { windowsHide: true, stdio: "ignore" }));
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 30000);
    child.on("error", () => { clearTimeout(timer); resolve(false); });
    child.on("close", (code) => {
      clearTimeout(timer);
      let size = 0;
      try { size = fs.statSync(out).size; } catch {}
      resolve(code === 0 && size > 0);
    });
  });
}

/** Downloads the page image (an image/* answer of 512 B - 8 MB) to dest. */
async function fetchPageImage(item, dest) {
  try {
    const headers = { "User-Agent": app.userAgentFallback || "Mozilla/5.0", Accept: "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8" };
    if (item.pageUrl) headers.Referer = item.pageUrl;
    const res = await fetch(item.pageImage, { headers, redirect: "follow", signal: AbortSignal.timeout(10000) });
    if (!res.ok || !/^image[/]/i.test(res.headers.get("content-type") || "")) return false;
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length < 512 || buffer.length > 8 * 1024 * 1024) return false;
    await fs.promises.writeFile(dest, buffer);
    return true;
  } catch {
    return false;
  }
}

/**
 * Puts cover art into a finished MP4 download: the page image when the extension sent one, else a
 * representative frame (ffmpeg's thumbnail filter, ~15 % in). Stream copy only; any failure keeps the file as it
 * was. Resolves to how the cover was made ("" = none).
 */
async function embedDownloadCover(item) {
  const base = item.output;
  const imgPath = `${base}.cover.img`;
  const jpgPath = `${base}.cover.jpg`;
  const outPath = `${base}.cover.part`;
  try {
    let how = "";
    if (item.pageImage && (await fetchPageImage(item, imgPath)) && (await ffmpegToJpeg(["-i", imgPath, "-frames:v", "1", "-vf", "scale='min(1280,iw)':-2"], jpgPath))) how = "page image";
    if (!how) {
      const duration = Number(item.durationSec) || 0;
      const at = duration > 0 ? Math.min(duration * 0.15, 120) : 2;
      const frame = (await ffmpegToJpeg(["-ss", at.toFixed(2), "-i", base, "-frames:v", "1", "-vf", "thumbnail=40,scale=-2:'min(720,ih)'"], jpgPath))
        || (await ffmpegToJpeg(["-i", base, "-frames:v", "1", "-vf", "scale=-2:'min(720,ih)'"], jpgPath));
      if (frame) how = "frame from the video";
    }
    if (!how) return "";
    await require("./vault-encode").embedCover({ ffmpegPath, src: base, cover: jpgPath, out: outPath });
    const [before, after] = await Promise.all([fs.promises.stat(base), fs.promises.stat(outPath)]);
    if (after.size < before.size * 0.98) throw new Error("output too small");
    if (item.status !== "muxing" || item.cancelRequested || !downloadQueue.items.some((entry) => entry.id === item.id)) return "";
    await fs.promises.rename(outPath, base);
    return how;
  } finally {
    await Promise.all([imgPath, jpgPath, outPath].map((file) => fs.promises.rm(file, { force: true }).catch(() => {})));
  }
}

/** The file is kept (as it is, or after "Vẫn lưu"): on to the vault, or the usual after-steps. */
function afterDownloadKept(item, { notify = false, gapsConfirmed = false } = {}) {
  if (item.toVault) {
    handOffToVault(item, { gapsConfirmed });
    return;
  }
  if (notify) notifyDownloadFinished(item, true);
  if (item.replaces) finishReplacing(item);
  checkDownloadAudio(item).catch((error) => logMain("warn", `Audio check: ${error.message}`));
}

// ---- Missing parts (14/12, the user's call): under 2 minutes a note, 2 to 5 minutes a yellow warning, over
// 5 minutes the row asks "Vẫn lưu" (the default, applied on its own after a minute) or "Xoá video". Until
// then the engine keeps the parts (REVIEW_SECONDS in hls2mp4_runner.py), a vault download waits, and an
// older copy it replaces stays. Only a click on "Vẫn lưu" counts as the confirmation the Kho asks for too;
// kept on its own, the Kho asks again in Tiến trình (vault-jobs CONFIRM).
const MISSING_WARN_SEC = 120;
const MISSING_RED_SEC = 300;
const MISSING_REVIEW_MS = 60 * 1000;
const missingReviewTimers = new Map();

function missingLevel(seconds) {
  const value = Number(seconds) || 0;
  return value > MISSING_RED_SEC ? "red" : value >= MISSING_WARN_SEC ? "warn" : value > 0 ? "note" : "none";
}

function missingReviewPending(item) {
  return Boolean(item && item.status === "done" && item.missing && item.missing.review === "pending");
}

function startMissingReview(item) {
  const missing = item.missing;
  if (!missing || missing.level !== "red" || missing.review) return false;
  missing.review = "pending";
  missing.reviewUntil = Date.now() + MISSING_REVIEW_MS;
  clearTimeout(missingReviewTimers.get(item.id));
  missingReviewTimers.set(item.id, setTimeout(() => resolveMissingReview(item.id, "auto"), MISSING_REVIEW_MS));
  appendDownloadLog(item, "Over 5 minutes missing: waiting for Vẫn lưu or Xoá video (Vẫn lưu on its own in a minute).");
  return true;
}

/** choice: "keep" (clicked Vẫn lưu), "auto" (a minute passed, or the app was closed) or "delete". */
function resolveMissingReview(id, choice) {
  clearTimeout(missingReviewTimers.get(id));
  missingReviewTimers.delete(id);
  const item = getDownloadItem(id);
  if (!missingReviewPending(item)) return { ok: false, error: "Video này không còn chờ bạn chọn." };
  if (choice === "delete") {
    item.missing.review = "deleted";
    const file = item.output;
    const forGood = settings.skipRecycleBin === true;
    if (file && /[\\/]\.incoming[\\/]/.test(file)) removeFileWithRetry(file); // vault staging: unencrypted, no bin
    else if (file) throwAwayFile(file, { fallbackPurge: true }).catch(() => removeFileWithRetry(file));
    item.status = "failed";
    item.phase = "failed";
    item.error = "Missing parts: the video was deleted (Xoá video).";
    item.fileSize = 0;
    appendDownloadLog(item, `Missing parts: the video was deleted (Xoá video${forGood ? ", for good: Xoá hẳn file is on" : ", to the Recycle Bin"}); the parts stay, Thử lại fetches only what is missing.`);
  } else {
    item.missing.review = choice === "keep" ? "kept" : "auto";
    appendDownloadLog(item, choice === "keep" ? "Missing parts: kept (Vẫn lưu)." : "Missing parts: kept on its own (Vẫn lưu).");
    removeDownloadWorkDirs(item);
    afterDownloadKept(item, { gapsConfirmed: choice === "keep" });
  }
  persistAndBroadcastDownloadState({ immediate: true });
  return { ok: true, state: downloadSnapshot() };
}

/** "Thiếu 10 giây (máy chủ đã xoá 1 đoạn)" for a video saved without segments gone from the server. */
function missingSegmentsNote(missing) {
  if (!missing || !missing.count) return "";
  const total = Math.max(1, Math.round(Number(missing.seconds) || 0));
  const minutes = Math.floor(total / 60);
  const length = minutes ? `${minutes} phút${total % 60 ? ` ${total % 60} giây` : ""}` : `${total} giây`;
  const why = missing.bad
    ? missing.bad === missing.count ? `${missing.count} đoạn tải về không có hình` : `${missing.count} đoạn bị xoá hoặc không có hình`
    : `máy chủ đã xoá ${missing.count} đoạn`;
  const ask = missing.review === "pending" ? "\nMở ViSUBLY để chọn Vẫn lưu hoặc Xoá video (tự lưu sau 1 phút)." : "";
  return `Thiếu ${length} (${why})${ask}`;
}

// Downloads that finish close together share one notice (A5, download-control.js createNotifyGrouper).
let downloadNotices = null;

function notifyDownloadFinished(item, ok) {
  if (!settings.notifyOnComplete) return;
  if (!downloadNotices) {
    downloadNotices = dlControl.createNotifyGrouper({
      windowMs: Number(process.env.VISUBLY_TEST_NOTICE_GROUP_MS) || 30000,
      isBusy: () => downloadQueue.items.some((entry) => entry.kind !== "recording" && downloadBusyStatuses.has(entry.status)),
      show: (batch) => (batch.length === 1 ? showDownloadNotice(batch[0].item, batch[0].ok) : showGroupedDownloadNotice(batch))
    });
  }
  // A video waiting for Vẫn lưu / Xoá video saves itself after a minute: its notice is not held back.
  downloadNotices.add({ item, ok, urgent: Boolean(ok && missingReviewPending(item)) });
}

function showGroupedDownloadNotice(batch) {
  try {
    if (!Notification.isSupported()) return;
    const { title, body } = dlControl.groupedNotice(batch);
    const notification = new Notification({ title, body, icon: fs.existsSync(notificationIconPath) ? notificationIconPath : undefined });
    activeNotifications.add(notification);
    const release = () => activeNotifications.delete(notification);
    notification.on("click", () => {
      release();
      focusMainWindow();
      sendToRenderer("download:focus", {});
    });
    notification.on("close", release);
    notification.on("failed", release);
    notification.show();
    setTimeout(release, 5 * 60 * 1000);
  } catch (error) {
    logMain("warn", `Notification failed: ${error.message}`);
  }
}

function showDownloadNotice(item, ok) {
  try {
    if (!Notification.isSupported()) return;
    const notification = new Notification({
      title: ok ? "Tải xong" : "Tải không thành công",
      body: [
        item.toVault ? (ok ? (missingReviewPending(item) ? "Video cho Kho riêng đã tải xong." : "Đang chuyển vào Kho riêng.") : "Video cho Kho riêng chưa tải được.") : ok ? item.name : `${item.name}: ${item.error || "Lỗi không rõ"}`.slice(0, 240),
        ok ? missingSegmentsNote(item.missing) : ""
      ].filter(Boolean).join("\n"),
      icon: fs.existsSync(notificationIconPath) ? notificationIconPath : undefined
    });
    const output = item.output;
    activeNotifications.add(notification);
    const release = () => activeNotifications.delete(notification);
    notification.on("click", () => {
      release();
      focusMainWindow();
      if (ok && output && fs.existsSync(output)) shell.showItemInFolder(output);
    });
    notification.on("close", release);
    notification.on("failed", release);
    notification.show();
    setTimeout(release, 5 * 60 * 1000);
  } catch (error) {
    logMain("warn", `Notification failed: ${error.message}`);
  }
}

function pumpDownloadQueue() {
  const now = Date.now();
  let blocked = false;
  while (downloadNormalActiveCount() < downloadQueue.parallelItems && downloadQueue.activeIds.size < maxRunNowDownloads) {
    const next = downloadQueue.items.find((item) => downloadStartable(item, now));
    if (!next) break;
    if (downloadSpaceLow(next)) {
      // Under 5 GB free on its drive (A2): it waits as "Ổ E: sắp đầy" and goes by itself once there is room.
      setDownloadBlocked(next, "space");
      blocked = true;
      continue;
    }
    startDownloadProcess(next);
  }
  scheduleQueueWake(now);
  if (blocked) persistAndBroadcastDownloadState();
  if (downloadNotices) downloadNotices.poke();
}

/** A row the queue may start now: waiting (or waiting to try again, once its time came), its drive here. */
function downloadStartable(item, now = Date.now()) {
  if (downloadQueue.processes.has(item.id)) return false;
  if (item.status === "retrying") {
    if (item.retry && item.retry.at > now) return false;
  } else if (item.status !== "queued") {
    return false;
  }
  return !downloadDriveGone(item) && !downloadWaitsUntil(item, now);
}

/** The drive a download writes to has under 5 GB free (every download since 20/12, not only the Kho's). */
function downloadSpaceLow(item) {
  const dir = item.output ? path.dirname(item.output) : settings.downloadDir;
  const free = dir ? freeBytesAt(dir) : null;
  return free !== null && free < DL_LOW_SPACE;
}

/** Free bytes at dir, or at its drive when the folder is not made yet; null when unknown. */
function freeBytesAt(dir) {
  const free = freeBytesSync(dir);
  if (free !== null) return free;
  const root = path.parse(path.resolve(dir)).root;
  return root && root !== dir ? freeBytesSync(root) : null;
}

/** When a queued row may start (a MEGA row while the MEGA quota is used up), or 0 when it may start now. */
function downloadWaitsUntil(item, now = Date.now()) {
  const until = Math.max(Number(item.notBefore) || 0, item.type === "mega" ? megaQuotaUntil : 0);
  return until > now ? until : 0;
}

function scheduleQueueWake(now = Date.now()) {
  if (queueWakeTimer) clearTimeout(queueWakeTimer);
  queueWakeTimer = null;
  if (appQuitting) return;
  const times = downloadQueue.items.filter((item) => item.status === "queued").map((item) => downloadWaitsUntil(item, now)).filter(Boolean);
  for (const item of downloadQueue.items) {
    if (item.status !== "retrying" || !item.retry) continue;
    const at = Math.max(item.retry.at, downloadWaitsUntil(item, now));
    if (at > now) times.push(at);
  }
  if (!times.length) return;
  queueWakeTimer = setTimeout(() => {
    queueWakeTimer = null;
    pumpDownloadQueue();
    persistAndBroadcastDownloadState();
  }, Math.min(2 ** 31 - 1, Math.max(1000, Math.min(...times) - now + 500)));
}

// ---- MEGA links (mega.js lists and decrypts, mega-runner.js downloads) -----------------------------------------
// The runner is this app's own exe run as plain Node (ELECTRON_RUN_AS_NODE): no window, no second app instance.
// It speaks the engine's JSON-lines events, so cancel / retry / Kho hand-off work the same. MEGA's transfer quota
// (exit 3, event "quota") puts the row back in the queue until the time MEGA gave (notBefore).
function spawnMegaRunner(args) {
  return spawn(process.execPath, [path.join(__dirname, "mega-runner.js"), ...args], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
  });
}

function waitForMegaQuota(item) {
  const seconds = Math.max(60, Math.min(24 * 3600, Number(item.quotaSec) || 1800));
  delete item.quotaSec;
  megaQuotaUntil = Math.max(megaQuotaUntil, Date.now() + seconds * 1000);
  item.status = "queued";
  item.phase = "queued";
  item.notBefore = megaQuotaUntil;
  item.speed = "";
  item.eta = null;
  appendDownloadLog(item, `MEGA transfer quota used up; continuing at ${new Date(megaQuotaUntil).toLocaleTimeString("vi-VN")}.`);
}

const MEGA_EXTS = new Set([".mp4", ".m4v", ".mkv", ".mov", ".webm", ".avi", ".wmv", ".flv", ".ts", ".m2ts", ".mpg", ".mpeg", ".3gp"]);
// Files of a listed link, kept here with their keys for "mega:enqueue" (the window only gets names and sizes).
const megaListings = new Map();

function megaPublicUrl(parsed) {
  return `https://mega.nz/${parsed.kind}/${parsed.id}`;
}

/** The extension link "Tải bằng ViSUBLY" on a MEGA page: the app opens its MEGA dialog with this link. */
function handleMegaLink(payload = {}) {
  const parsed = megaLinks.parseLink(String(payload.url || ""));
  if (!parsed) throw Object.assign(new Error("Link MEGA thiếu khoá giải mã (phần sau dấu #)."), { status: 400 });
  focusMainWindow();
  sendToRenderer("mega:incoming", { link: parsed.link });
  return { ok: true, message: "Đã mở trong ViSUBLY" };
}

ipcMain.handle("mega:list", async (_event, link) => {
  const parsed = megaLinks.parseLink(String(link || ""));
  if (!parsed) return { ok: false, error: "Link MEGA không đúng hoặc thiếu khoá giải mã (phần sau dấu #).", code: "bad-link" };
  try {
    const result = await megaLinks.listLink(parsed);
    const now = Date.now();
    for (const [key, entry] of megaListings) if (now - entry.at > 3 * 3600 * 1000) megaListings.delete(key);
    megaListings.set(parsed.link, { at: now, result });
    const queued = new Set(downloadQueue.items.filter((item) => item.mega && item.mega.link === parsed.link && item.status !== "canceled").map((item) => item.mega.handle));
    return {
      ok: true,
      link: parsed.link,
      kind: result.kind,
      title: result.title,
      unreadable: result.unreadable || 0,
      files: result.files.map((file) => ({ handle: file.handle, name: file.name, size: file.size, path: file.path, video: file.video, queued: queued.has(file.handle) }))
    };
  } catch (error) {
    logMain("warn", `MEGA list failed: ${error.code || "error"} ${error.megaCode || ""}`.trim());
    return { ok: false, error: error.message || "Không đọc được link MEGA.", code: error.code || "" };
  }
});

ipcMain.handle("mega:enqueue", async (_event, payload = {}) => {
  const parsed = megaLinks.parseLink(String(payload.link || ""));
  const listing = parsed && megaListings.get(parsed.link);
  if (!listing) return { ok: false, error: "Danh sách file đã cũ. Mở lại link MEGA." };
  const wanted = new Set((Array.isArray(payload.handles) ? payload.handles : []).map(String));
  const files = listing.result.files.filter((file) => file.video && wanted.has(file.handle));
  if (!files.length) return { ok: false, error: "Chọn ít nhất một video." };
  const toVault = Boolean(payload.toVault);
  if (toVault && !vaultApi) return { ok: false, error: "Kho riêng không dùng được trên máy này." };
  const group = toVault ? String(payload.vaultGroup || "").trim().slice(0, 200) : "";
  const busy = (file) => downloadQueue.items.some((item) => item.mega && item.mega.link === parsed.link && item.mega.handle === file.handle && !["done", "failed", "canceled"].includes(item.status));
  let added = 0;
  let skipped = 0;
  let failure = "";
  for (const file of files) {
    if (busy(file)) {
      skipped += 1;
      continue;
    }
    const ext = MEGA_EXTS.has(path.extname(file.name).toLowerCase()) ? path.extname(file.name).toLowerCase() : ".mp4";
    const item = normalizeDownloadItem({
      name: safeOutputStem(file.name),
      type: "mega",
      url: megaPublicUrl(parsed),
      host: "mega.nz",
      status: "queued",
      phase: "queued",
      workers: Math.min(6, Math.max(2, Number(settings.segmentWorkers) || 4)),
      mega: { link: parsed.link, handle: file.handle, size: file.size, path: file.path }
    });
    try {
      if (toVault) {
        // One drive per file by the download rules (bảng P); hidden name by id while it downloads.
        const target = await vaultApi.downloadTarget({ group, need: file.size, pick: "" });
        item.output = path.join(target.dir, `${item.id}${ext}`);
        item.toVault = { format: settings.vaultFormat, quality: settings.vaultQuality, cover: false, group, ...(target.letter ? { drive: { memberId: target.memberId, letter: target.letter, note: target.note } } : {}) };
        if (item.toVault.drive) appendDownloadLog(item, `Vault drive ${item.toVault.drive.letter} (${item.toVault.drive.note}).`);
      } else {
        // <download folder>/<MEGA folder name>/<sub folders>/<file>; a single-file link goes straight into the folder.
        const parts = listing.result.kind === "folder" ? [safeOutputStem(listing.result.title || "MEGA"), ...String(file.path || "").split("/").filter(Boolean).map(safeOutputStem)] : [];
        item.output = resolveDownloadOutput({ output: path.join(ensureDownloadDir(), ...parts, `${safeOutputStem(file.name)}${ext}`) }, item.id);
      }
    } catch (error) {
      failure = error.message;
      break;
    }
    appendDownloadLog(item, "Added from a MEGA link.");
    addDownloadItem(item);
    added += 1;
  }
  if (added && payload.start !== false) pumpDownloadQueue();
  if (added) persistAndBroadcastDownloadState({ immediate: true });
  if (failure && !added) return { ok: false, error: failure };
  return { ok: true, added, skipped, error: failure, state: downloadSnapshot() };
});

function applyRunnerEvent(itemId, event) {
  const item = getDownloadItem(itemId);
  if (!item) return;
  item.updatedAt = new Date().toISOString();
  // The window only listens for a few rare events; progress and log lines reach it through the state snapshot.
  if (!isNoisyDownloadEvent(event)) broadcastDownloadEvent({ ...event, itemId });

  if (event.event === "prepared" && event.item) {
    mergePreparedFields(item, event.item);
  } else if (event.event === "phase") {
    item.phase = event.phase || item.phase;
    if (event.status === "started") item.status = statusForPhase(event.phase);
    if (event.status === "started" && event.phase === "ffmpeg_download") item.resumable = false;
    appendDownloadLog(item, `${event.phase || "phase"} ${event.status || ""}`.trim());
  } else if (event.event === "progress") {
    item.phase = event.phase || item.phase;
    item.status = statusForPhase(event.phase);
    // A run that continues from kept parts (or starts over) says where it is: its first value is taken as it is.
    const fresh = item.progressReset && Number.isFinite(Number(event.percent));
    item.progress = normalizeProgress(event.phase, event.percent, fresh ? 0 : item.progress);
    if (fresh) delete item.progressReset;
    if (event.rate_bps !== undefined) item.rateBps = Math.max(0, Number(event.rate_bps) || 0);
    if (Number(event.bytes_total) > 0) {
      item.bytesTotal = Number(event.bytes_total);
      item.bytesDone = Math.max(0, Math.min(item.bytesTotal, Number(event.bytes_done) || 0));
    }
    item.speed = event.speed || item.speed || "";
    item.eta = event.eta ?? item.eta ?? null;
    item.elapsed = event.elapsed ?? item.elapsed ?? null;
    item.completedSegments = event.completed_segments ?? item.completedSegments;
    item.totalSegments = event.total_segments ?? item.totalSegments;
  } else if (event.event === "log") {
    appendDownloadLog(item, event.message || "");
  } else if (event.event === "quota") {
    item.quotaSec = Number(event.seconds) || 1800; // MEGA: the runner exits 3 next (waitForMegaQuota)
  } else if (event.event === "warning") {
    appendDownloadLog(item, `Warning: ${event.message || ""}`);
  } else if (event.event === "missing_segments") {
    // Segments deleted on the server (404 on every try) or that came back without video: the video is
    // saved without them (picture still, sound silent there); the row says so, colored by how much.
    const seconds = Number(event.seconds) || 0;
    item.missing = {
      count: Number(event.count) || 0,
      bad: Number(event.bad) || 0,
      total: Number(event.total) || 0,
      seconds,
      level: missingLevel(seconds),
      keptParts: Boolean(event.kept_parts),
      at: Array.isArray(event.at) ? event.at.slice(0, 50).map(Number).filter(Number.isFinite) : []
    };
  } else if (event.event === "ffmpeg_output") {
    for (const line of event.lines || []) appendDownloadLog(item, line);
  } else if (event.event === "error") {
    item.error = event.message || "Download runner error.";
    appendDownloadLog(item, item.error);
  } else if (event.event === "done") {
    item.output = event.output || item.output;
    if (downloadCoverWanted(item)) {
      // The file is complete; the cover art step runs when the runner exits. Not "done" yet, so the row
      // goes straight to "Đang gắn ảnh bìa…" instead of flashing done first.
      item.status = "muxing";
      item.phase = "cover";
      item.progress = 100;
      item.speed = "";
      item.eta = null;
    } else {
      markDownloadDone(item);
    }
  } else if (event.event === "failed") {
    item.status = "failed";
    item.phase = "failed";
    item.error = item.error || `Runner failed with code ${event.exit_code ?? "unknown"}.`;
  }

  persistAndBroadcastDownloadState({ deferred: isNoisyDownloadEvent(event) });
}

function markDownloadDone(item) {
  item.status = "done";
  item.phase = "done";
  item.progress = 100;
  item.outputClaimed = false;
  item.error = "";
  item.speed = "";
  item.eta = null;
  if (!item.finishedAt) item.finishedAt = new Date().toISOString();
  try {
    if (item.output) item.fileSize = fs.statSync(item.output).size;
  } catch {
    // The size is informational only.
  }
}

// ---- "Lưu thẳng vào Kho riêng": finished downloads go to a vault import job (vault-ipc.js importDownload) ----
// While the job runs the row says so; done -> the row and its log file are removed (no trace of the title in
// "Tải xuống" or logs/); error / cancel -> the file moves to the download folder and the row shows why.
// "confirm": the Kho found over 5 minutes missing and waits for "Vẫn chuyển" in Tiến trình (vault-jobs CONFIRM).
// "waiting-drive": the drive that holds the file in .incoming was not there at start (QA-05): handed over when it is back.
const vaultPendingStates = new Set(["handing-off", "queued", "running", "paused", "waiting-unlock", "moving-out", "confirm", "waiting-drive"]);

function vaultHandoffPending(item) {
  return Boolean(item && item.toVault && item.status === "done" && item.vault && vaultPendingStates.has(item.vault.state));
}

function handOffToVault(item, { gapsConfirmed = false } = {}) {
  if (!item.toVault || !item.output) return;
  if (missingReviewPending(item)) return; // resolveMissingReview hands it over
  if (!vaultApi) {
    vaultHandOffFailed(item, "Kho riêng không dùng được trên máy này.");
    return;
  }
  item.vault = { state: "handing-off", jobId: "", error: "" };
  try {
    const { jobId } = vaultApi.importDownload({ file: item.output, title: item.name, format: item.toVault.format, quality: item.toVault.quality, group: item.toVault.group || "", srcKeys: item.srcKeys || null, downloadId: item.id, memberNote: (item.toVault.drive && item.toVault.drive.note) || "", gapsConfirmed: Boolean(gapsConfirmed || (item.missing && item.missing.review === "kept")) });
    if (item.vault && item.vault.state === "handing-off") item.vault.state = "queued"; // the callback may have run already
    if (item.vault) item.vault.jobId = jobId;
    appendDownloadLog(item, "Handed over to the vault.");
  } catch (error) {
    vaultHandOffFailed(item, error.message);
  }
  persistAndBroadcastDownloadState();
}

function onVaultDownloadUpdate(downloadId, info = {}) {
  const item = downloadQueue.items.find((entry) => entry.id === downloadId);
  if (info.status === "done") {
    if (item && item.replaces) finishReplacing(item);
    if (item) {
      downloadQueue.items = downloadQueue.items.filter((entry) => entry.id !== downloadId);
      if (item.logPath) fs.promises.rm(item.logPath, { force: true }).catch(() => {});
      persistAndBroadcastDownloadState({ immediate: true });
    }
    broadcastDownloadEvent({ event: "to-vault", status: "done" });
    return;
  }
  if (info.status === "error" || info.status === "cancelled") {
    if (item && item.replacedBy) {
      // Dropped for a better copy (see startReplacing): the staged file and the row go, nothing moves out.
      if (item.output) removeFileWithRetry(item.output);
      if (item.logPath) fs.promises.rm(item.logPath, { force: true }).catch(() => {});
      downloadQueue.items = downloadQueue.items.filter((entry) => entry.id !== item.id);
      persistAndBroadcastDownloadState({ immediate: true });
      return;
    }
    const message = info.status === "cancelled" ? "Đã huỷ việc chuyển vào Kho riêng." : info.error || "Không chuyển được vào Kho riêng.";
    if (item) vaultHandOffFailed(item, message);
    else moveOutOfVaultStaging(info.path, info.title).catch(() => {});
    broadcastDownloadEvent({ event: "to-vault", status: "failed" });
    return;
  }
  if (item && info.status) {
    item.vault = { state: info.status, jobId: info.jobId || (item.vault && item.vault.jobId) || "", error: "" };
    persistAndBroadcastDownloadState({ deferred: true });
  }
}

// ---- duplicate downloads (download-dups.js) ---------------------------------------------------------------------
// The dialog asks for matches (capture:duplicates) and may send replace: { kind, id } with the confirm. An older copy
// that is still downloading / waiting to go into the vault is dropped at once (the user picked the better one); a
// finished copy is removed only after the new one is safely stored: files go to the Recycle Bin, vault items are
// deleted from the vault.

function captureSrcKeys(capture) {
  return dups.urlKeys({ pageUrl: capture.pageUrl, url: capture.url });
}

const heightCache = new Map(); // "path|mtime" -> height
function probeVideoHeight(file) {
  let key = "";
  try {
    key = `${file}|${fs.statSync(file).mtimeMs}`;
  } catch {
    return Promise.resolve(0);
  }
  if (heightCache.has(key)) return Promise.resolve(heightCache.get(key));
  const ffprobe = resolveFfprobePath();
  if (!ffprobe) return Promise.resolve(0);
  return new Promise((resolve) => {
    let out = "";
    const child = spawn(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=height", "-of", "csv=p=0", file], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 5000);
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => { clearTimeout(timer); resolve(0); });
    child.on("close", () => {
      clearTimeout(timer);
      const height = Number.parseInt(out, 10) || 0;
      if (heightCache.size > 200) heightCache.clear();
      heightCache.set(key, height);
      resolve(height);
    });
  });
}

const DUP_VIDEO_EXTS = [".mp4", ".mkv", ".ts", ".webm", ".m4v", ".mov"];

/** Matches for a capture, strongest first (at most 3): { kind, id, name, height, state, at, group, reasons, strength }. */
async function findDownloadDuplicates(capture, name) {
  const probe = { ...captureSrcKeys(capture), name: dups.usableName(name, capture.host) };
  const out = [];
  const outputs = new Set();
  for (const item of downloadQueue.items) {
    if (item.replacedBy) continue;
    if (item.output) outputs.add(path.resolve(item.output).toLowerCase());
    // B6 (20/12): a paused or failed row with parts kept can continue with the new link ("Tải tiếp dòng cũ").
    const partsKept = ["failed", "paused", "retrying"].includes(item.status) && !downloadQueue.processes.has(item.id) && downloadWorkDirs(item).some((dir) => fs.existsSync(dir));
    if (item.status === "canceled" || (item.status === "failed" && !partsKept)) continue;
    const keys = item.srcKeys || dups.urlKeys({ pageUrl: item.pageUrl, url: item.url });
    const m = dups.compare(probe, { ...keys, name: dups.usableName(item.name, item.host) });
    if (!m) continue;
    if (partsKept) {
      out.push({ kind: "download", id: item.id, name: item.name, height: dups.heightOf(item.selectedQuality) || 0, state: "resumable", status: item.status, progress: Math.floor(Number(item.progress) || 0), doneBytes: item.bytesDone || 0, totalBytes: item.bytesTotal || downloadSizeEstimate(item), toVault: Boolean(item.toVault), at: item.updatedAt || item.createdAt || "", group: (item.toVault && item.toVault.group) || "", ...m });
      continue;
    }
    const state = item.status !== "done" ? "active" : vaultHandoffPending(item) ? "vault-pending" : "done";
    const exists = Boolean(item.output) && fs.existsSync(item.output);
    if (state === "done" && !exists) continue; // the file is gone: nothing to warn about
    // item.quality defaults to 1080 when the source has no variants: only trust it when there were some.
    let height = dups.heightOf(item.selectedQuality) || (item.variants && item.variants.length ? dups.heightOf(item.quality) : 0);
    if (exists && item.status === "done") height = (await probeVideoHeight(item.output)) || height;
    out.push({ kind: "download", id: item.id, name: item.name, height, state, toVault: Boolean(item.toVault), at: item.finishedAt || item.createdAt || "", group: (item.toVault && item.toVault.group) || "", ...m });
  }
  // A file with the same name in the download folder whose row was cleared from "Tải xuống".
  if (probe.name && settings.downloadDir) {
    const stem = safeOutputStem(name);
    for (const ext of DUP_VIDEO_EXTS) {
      const file = path.join(settings.downloadDir, `${stem}${ext}`);
      if (outputs.has(path.resolve(file).toLowerCase()) || !fs.existsSync(file)) continue;
      let at = "";
      try { at = fs.statSync(file).mtime.toISOString(); } catch {}
      out.push({ kind: "file", id: file, name: path.basename(file), height: await probeVideoHeight(file), state: "file", at, group: "", reasons: ["name"], strength: "weak" });
    }
  }
  if (vaultApi && typeof vaultApi.findDuplicates === "function") {
    const found = await vaultApi.findDuplicates(probe).catch(() => null);
    for (const v of found || []) out.push({ kind: "vault", state: "in-vault", ...v });
  }
  return dups.sortMatches(out).slice(0, 3);
}

/** Right after confirming: an older copy still in progress is dropped now. */
function startReplacing(item) {
  const rep = item.replaces;
  if (!rep || rep.kind !== "download") return;
  const old = getDownloadItem(rep.id);
  if (!old || old.id === item.id) return;
  if (old.status !== "done" || vaultHandoffPending(old)) dropReplacedDownload(old, item);
}

function dropReplacedDownload(old, by) {
  appendDownloadLog(by, "Replaces an older copy that was still in progress; it was dropped.");
  old.replacedBy = by.id;
  if (vaultHandoffPending(old)) {
    // Waiting / running in the vault queue: cancel the job; onVaultDownloadUpdate deletes the staged file and the row.
    const jobId = old.vault && old.vault.jobId;
    if (jobId && vaultApi && typeof vaultApi.cancelDownloadJob === "function" && vaultApi.cancelDownloadJob(jobId)) return;
    if (old.output) removeFileWithRetry(old.output);
  } else {
    // Still downloading or queued: the same as Huỷ then Xoá in "Tải xuống".
    old.cancelRequested = true;
    old.status = "canceled";
    old.phase = "canceled";
    const child = downloadQueue.processes.get(old.id);
    if (child) killProcessTree(child);
    downloadQueue.activeIds.delete(old.id);
    downloadQueue.processes.delete(old.id);
    removePartialOutput(old);
  }
  downloadQueue.items = downloadQueue.items.filter((entry) => entry.id !== old.id);
  persistAndBroadcastDownloadState({ immediate: true });
  pumpDownloadQueue();
}

/**
 * Throws away a user's file: the Recycle Bin, or deleted for good when "Xoá hẳn file, không qua Thùng rác"
 * (settings.skipRecycleBin) is on. fallbackPurge: delete it anyway when the Recycle Bin refuses it.
 */
function throwAwayFile(file, { fallbackPurge = false } = {}) {
  return discardFile(file, { purge: settings.skipRecycleBin === true, trash: (f) => shell.trashItem(f), fallbackPurge });
}

/** The new copy is stored (download folder, or in the vault): remove the older one. */
async function finishReplacing(item) {
  const rep = item.replaces;
  item.replaces = null;
  if (!rep) return;
  try {
    if (rep.kind === "download") {
      const old = getDownloadItem(rep.id);
      if (!old) return;
      if (old.status !== "done" || vaultHandoffPending(old)) {
        dropReplacedDownload(old, item);
        return;
      }
      if (old.output && fs.existsSync(old.output)) {
        // A copy left in the vault's staging folder is unencrypted: delete it for good rather than keep it in the bin.
        if (/[\\/]\.incoming[\\/]/.test(old.output)) await fs.promises.rm(old.output, { force: true });
        else await throwAwayFile(old.output);
      }
      downloadQueue.items = downloadQueue.items.filter((entry) => entry.id !== old.id);
      persistAndBroadcastDownloadState({ immediate: true });
    } else if (rep.kind === "file") {
      if (fs.existsSync(rep.id)) await throwAwayFile(rep.id);
    } else if (rep.kind === "vault") {
      if (!vaultApi || typeof vaultApi.removeReplacedItem !== "function") throw new Error("Kho riêng không dùng được.");
      await vaultApi.removeReplacedItem(rep.id);
    }
    broadcastDownloadEvent({ event: "replaced", status: "done", kind: rep.kind });
  } catch (error) {
    logMain("warn", `Could not remove the older copy of a download (${rep.kind}): ${error.message}`);
    const locked = error && error.code === "locked";
    broadcastDownloadEvent({ event: "replaced", status: "failed", kind: rep.kind, message: locked ? "Kho riêng đang khoá nên chưa xoá được bản cũ." : error.message });
  }
}

/** Nothing is lost when the vault cannot take the file: it goes to the download folder as a normal download. */
async function vaultHandOffFailed(item, message) {
  item.vault = { state: "moving-out", jobId: "", error: message };
  persistAndBroadcastDownloadState();
  const moved = await moveOutOfVaultStaging(item.output, item.name);
  if (moved) item.output = moved;
  item.vault = { state: "failed", jobId: "", error: message };
  appendDownloadLog(item, `Vault: ${message}${moved ? ` Saved as ${moved}` : ""}`);
  persistAndBroadcastDownloadState({ immediate: true });
}

async function moveOutOfVaultStaging(file, name) {
  if (!file || !fs.existsSync(file)) return "";
  try {
    const target = resolveDownloadOutput({ name: name || "video" });
    try {
      await fs.promises.rename(file, target);
    } catch (error) {
      if (error.code !== "EXDEV") throw error;
      await fs.promises.copyFile(file, target);
      await fs.promises.rm(file, { force: true });
    }
    return target;
  } catch (error) {
    logMain("warn", `Could not move a download out of the vault staging folder: ${error.message}`);
    return "";
  }
}

const appStartedAt = Date.now();

/**
 * Staging leftovers of an earlier run (download segments after a crash, files no row points to) hold
 * unencrypted video: delete what predates this launch and is not the output of a listed download, except a whole
 * video without its row, which goes into the Kho (rescueStagingVideo). Nothing is touched when the queue did not
 * come back cleanly: its videos may belong to the rows that were set aside.
 */
async function cleanVaultStaging() {
  if (!downloadQueueLoad.clean) {
    logMain("warn", "Vault staging folders left as they are: the download queue did not come back cleanly.");
    return;
  }
  let dirs;
  try {
    dirs = await vaultApi.stagingDirs(); // a Kho on several drives: one staging folder per drive
  } catch {
    return;
  }
  for (const dir of dirs) await cleanStagingDir(dir);
}

const STAGING_VIDEO_EXT = /\.(mp4|m4v|mkv|webm|mov|ts)$/i;

async function cleanStagingDir(dir) {
  const keep = new Set(downloadQueue.items.filter((item) => item.toVault && item.output).map((item) => path.resolve(item.output).toLowerCase()));
  // Copies already taken into the Kho whose deletion is still pending (vault-ipc sweepStagingLeftovers).
  const takenIn = new Set((Array.isArray(settings.vaultStagingLeftovers) ? settings.vaultStagingLeftovers : []).map((p) => path.resolve(String(p)).toLowerCase()));
  // Parts of rows still waiting or failed: their next run (Thử lại) continues from them.
  const keepWork = new Set(downloadQueue.items.filter((item) => item.status !== "done").flatMap((item) => downloadWorkDirs(item).map((d) => path.basename(d).toLowerCase())));
  const statOf = async (target) => {
    try {
      return await fs.promises.stat(target);
    } catch {
      return null;
    }
  };
  let entries = [];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  let rescued = 0;
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    try {
      if (entry.isDirectory() && entry.name === ".extracting_video_tmp") {
        for (const sub of await fs.promises.readdir(target)) {
          if (keepWork.has(sub.toLowerCase())) continue;
          const st = await statOf(path.join(target, sub));
          if (st && st.mtimeMs < appStartedAt) await fs.promises.rm(path.join(target, sub), { recursive: true, force: true });
        }
        continue;
      }
      const key = path.resolve(target).toLowerCase();
      if (keep.has(key)) continue;
      const st = await statOf(target);
      if (!st || st.mtimeMs >= appStartedAt) continue;
      if (entry.isFile() && STAGING_VIDEO_EXT.test(entry.name) && !takenIn.has(key) && (await rescueStagingVideo(target, st))) {
        rescued += 1;
        continue;
      }
      await fs.promises.rm(target, { recursive: true, force: true });
    } catch (error) {
      logMain("warn", `Could not clean the vault staging folder: ${error.message}`);
    }
  }
  if (rescued) {
    logMain("warn", `Vault staging: ${rescued} finished video(s) without a download row were handed to the Kho again (Video khôi phục).`);
    persistAndBroadcastDownloadState({ immediate: true });
  }
}

/** Seconds of a media file as ffprobe reads it; 0 when it cannot be read (a run cut short, not a video). */
function probeDurationSec(file) {
  const ffprobe = resolveFfprobePath();
  if (!ffprobe) return Promise.resolve(0);
  return new Promise((resolve) => {
    let out = "";
    const child = spawn(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 15000);
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => { clearTimeout(timer); resolve(0); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const seconds = Number.parseFloat(out);
      resolve(code === 0 && Number.isFinite(seconds) ? seconds : 0);
    });
  });
}

/**
 * A whole video in a staging folder that no download row knows (its row was lost, as in 1.9.0): never deleted, it
 * comes back as a finished "Lưu thẳng vào Kho" row named "Video khôi phục <time>" and is handed to the Kho.
 * False when the file is not a readable video (the caller deletes it).
 */
async function rescueStagingVideo(file, stat) {
  if (!vaultApi) return false;
  const seconds = await probeDurationSec(file);
  if (!(seconds > 0)) return false;
  if (downloadQueue.items.some((item) => item.output && path.resolve(item.output).toLowerCase() === path.resolve(file).toLowerCase())) return true;
  const base = path.basename(file, path.extname(file));
  const id = /^[0-9a-f-]{36}$/i.test(base) && !getDownloadItem(base) ? base : randomUUID();
  const when = new Date(stat.mtimeMs);
  const two = (n) => String(n).padStart(2, "0");
  const item = normalizeDownloadItem({
    id,
    name: `Video khôi phục ${two(when.getDate())}/${two(when.getMonth() + 1)}/${when.getFullYear()} ${two(when.getHours())}:${two(when.getMinutes())}`,
    type: "mp4",
    output: file,
    status: "done",
    phase: "done",
    finishedAt: when.toISOString(),
    toVault: { format: settings.vaultFormat, quality: settings.vaultQuality, cover: false, group: "" }
  });
  markDownloadDone(item);
  appendDownloadLog(item, "Recovered: a finished video was found in the Kho's waiting folder without its row; it goes to the Kho again.");
  downloadQueue.items.push(item);
  handOffToVault(item);
  return true;
}

const STAGING_PATH_RE = /[\\/]\.incoming[\\/][^\\/]+$/i;

/**
 * After a restart: finished vault downloads whose import never completed are handed over again. A file whose
 * waiting folder is not there (its drive is unplugged) waits for the drive instead of failing for good; a row that
 * 1.9.0 marked failed that way while its file is back in .incoming is handed over again (QA-05, 16/12).
 */
function resumeVaultHandoffs() {
  cleanVaultStaging().catch(() => {});
  for (const item of downloadQueue.items) {
    if (item.status !== "done" || !item.toVault) continue;
    const failed = item.vault && item.vault.state === "failed";
    if (failed && !(item.output && STAGING_PATH_RE.test(item.output) && fs.existsSync(item.output))) continue;
    if (!item.output || !fs.existsSync(item.output)) {
      if (item.output && !fs.existsSync(path.dirname(item.output))) {
        item.vault = { state: "waiting-drive", jobId: "", error: "" };
        appendDownloadLog(item, "Vault: the drive of the Kho's waiting folder is not there; waiting for it.");
        continue;
      }
      item.vault = { state: "failed", jobId: "", error: "File tải về không còn trong thư mục chờ của Kho riêng." };
      continue;
    }
    handOffToVault(item);
  }
  watchWaitingDrives();
  persistAndBroadcastDownloadState();
}

/** Rows waiting for their drive: checked every 15 s, handed over once the file can be seen again. */
let waitingDriveTimer = null;
function watchWaitingDrives() {
  if (waitingDriveTimer) return;
  const tick = () => {
    const waiting = downloadQueue.items.filter((item) => item.vault && item.vault.state === "waiting-drive");
    if (!waiting.length) {
      clearInterval(waitingDriveTimer);
      waitingDriveTimer = null;
      return;
    }
    for (const item of waiting) {
      if (!item.output || !fs.existsSync(item.output)) continue;
      appendDownloadLog(item, "Vault: the drive is back; handed over again.");
      handOffToVault(item);
    }
  };
  waitingDriveTimer = setInterval(tick, 15000);
  if (waitingDriveTimer.unref) waitingDriveTimer.unref();
}

function trimDoneItems() {
  const done = downloadQueue.items.filter((item) => item.status === "done" && !vaultHandoffPending(item) && !missingReviewPending(item));
  if (done.length <= maxKeptDoneItems) return;
  const keep = new Set(
    done
      .sort((a, b) => String(b.finishedAt || b.updatedAt).localeCompare(String(a.finishedAt || a.updatedAt)))
      .slice(0, maxKeptDoneItems)
      .map((item) => item.id)
  );
  downloadQueue.items = downloadQueue.items.filter((item) => item.status !== "done" || keep.has(item.id) || vaultHandoffPending(item) || missingReviewPending(item));
}

function guessSourceType(source) {
  const match = String(source || "").match(/https?:\/\/[^\s'"\\]+/i);
  if (!match) return "m3u8";
  try {
    const pathname = new URL(match[0]).pathname.toLowerCase();
    if (/\.(mp4|m4v|mov|webm)$/.test(pathname)) return "mp4";
    if (/\.mpd$/.test(pathname)) return "dash";
  } catch {
    // Fall through to HLS.
  }
  return "m3u8";
}

function addDownloadItem(raw) {
  const item = normalizeDownloadItem(raw);
  const existingIndex = downloadQueue.items.findIndex((entry) => entry.id === item.id);
  if (existingIndex >= 0) {
    downloadQueue.items[existingIndex] = { ...downloadQueue.items[existingIndex], ...item, status: item.status || "queued" };
    return downloadQueue.items[existingIndex];
  }
  downloadQueue.items.push(item);
  return item;
}

function normalizeDownloadItem(raw = {}, overrides = {}) {
  const now = new Date().toISOString();
  const output = String(raw.output || overrides.output || "");
  const selectedQuality = raw.selected_quality || raw.selectedQuality || raw.selectedQualityLabel || raw.qualityLabel || null;
  const url = String(raw.url || overrides.url || "");
  const selectedUrl = String(raw.selected_url || raw.selectedUrl || raw.selectedUrl || url);
  const name = String(overrides.name || raw.name || (output ? path.basename(output, path.extname(output)) : "video"));
  return {
    id: String(raw.id || overrides.id || randomUUID()),
    name,
    type: String(raw.link_type || raw.type || overrides.type || "m3u8"),
    sourceText: String(raw.sourceText || overrides.sourceText || ""),
    url,
    headers: Array.isArray(raw.headers) ? raw.headers.map(String) : [],
    selectedUrl,
    selectedQuality,
    quality: String(raw.quality || overrides.quality || qualityFromResolution(selectedQuality) || "1080"),
    output,
    host: String(raw.host || overrides.host || hostFromUrl(url || selectedUrl)),
    workers: Math.max(1, Number(raw.workers || overrides.workers || downloadQueue.localWorkers || 8)),
    overwrite: Boolean(raw.overwrite || overrides.overwrite),
    outputClaimed: Boolean(raw.outputClaimed),
    status: String(raw.status || overrides.status || "queued"),
    phase: String(raw.phase || overrides.phase || "queued"),
    progress: Number(raw.progress || 0),
    speed: raw.speed || "",
    eta: raw.eta ?? null,
    elapsed: raw.elapsed ?? null,
    error: raw.error || "",
    logs: Array.isArray(raw.logs) ? raw.logs.slice(-300) : [],
    logPath: raw.logPath || "",
    variants: Array.isArray(raw.variants) ? raw.variants : [],
    segmentCount: Number(raw.segment_count || raw.segmentCount || 0),
    estimatedDuration: raw.estimated_duration ?? raw.estimatedDuration ?? null,
    kind: String(raw.kind || overrides.kind || ""),
    durationSec: Math.max(0, Number(raw.duration_sec ?? raw.durationSec) || 0),
    isLive: Boolean(raw.is_live ?? raw.isLive),
    renditions: Array.isArray(raw.renditions) ? raw.renditions.map(String) : [],
    pageUrl: String(raw.pageUrl || overrides.pageUrl || ""),
    pageImage: String(raw.pageImage || overrides.pageImage || "").slice(0, 2048),
    // "Lưu thẳng vào Kho riêng": vault format/quality chosen at confirm time; vault = hand-off state
    toVault: raw.toVault && typeof raw.toVault === "object" ? { format: String(raw.toVault.format || ""), quality: String(raw.toVault.quality || ""), cover: Boolean(raw.toVault.cover), group: String(raw.toVault.group || "").slice(0, 200), ...(raw.toVault.drive && typeof raw.toVault.drive === "object" ? { drive: { memberId: String(raw.toVault.drive.memberId || ""), letter: String(raw.toVault.drive.letter || "").slice(0, 8), note: String(raw.toVault.drive.note || "").slice(0, 120) } } : {}) } : null,
    // A vault download stopped by the app (bảng P): the drive got under 5 GB free, or it went away.
    blocked: raw.blocked && typeof raw.blocked === "object" && ["space", "drive"].includes(raw.blocked.reason) ? { reason: String(raw.blocked.reason), letter: String(raw.blocked.letter || "").slice(0, 8), free: Number(raw.blocked.free) || 0, at: Number(raw.blocked.at) || 0, doneBytes: Number(raw.blocked.doneBytes) || 0, totalBytes: Number(raw.blocked.totalBytes) || 0 } : null,
    vault: raw.vault && typeof raw.vault === "object" ? { state: String(raw.vault.state || ""), jobId: String(raw.vault.jobId || ""), error: String(raw.vault.error || "") } : null,
    // Duplicate detection (download-dups.js): hashed page / media keys of the capture; replaces = the older copy this
    // download takes the place of once it is safely stored; replacedBy = this row is being dropped for a better copy.
    srcKeys: raw.srcKeys && typeof raw.srcKeys === "object" ? { page: String(raw.srcKeys.page || ""), media: String(raw.srcKeys.media || "") } : null,
    replaces: raw.replaces && typeof raw.replaces === "object" && raw.replaces.kind ? { kind: String(raw.replaces.kind), id: String(raw.replaces.id || ""), name: String(raw.replaces.name || ""), height: Number(raw.replaces.height) || 0 } : null,
    replacedBy: String(raw.replacedBy || ""),
    fileSize: Number(raw.fileSize || 0) || 0,
    // "Thêm bản tiếng" (AAC track for Dolby/DTS sound): addAudio = the dialog's box; audioFix = what happened after.
    addAudio: typeof raw.addAudio === "boolean" ? raw.addAudio : null,
    audioFix: normalizeAudioFix(raw.audioFix),
    // Segments the engine saved without (missing_segments) and the Vẫn lưu / Xoá video ask: kept across restarts.
    missing: normalizeMissing(raw.missing),
    // MEGA file: link = the shared link with its key (never logged, never sent to the window), handle = the file.
    mega: raw.mega && typeof raw.mega === "object" && typeof raw.mega.link === "string" && raw.mega.handle ? { link: raw.mega.link.slice(0, 600), handle: String(raw.mega.handle).slice(0, 16), size: Number(raw.mega.size) || 0, path: String(raw.mega.path || "").slice(0, 500) } : null,
    // A MEGA row waiting for the transfer quota: not started before this time (ms).
    notBefore: Number(raw.notBefore) || 0,
    // Tạm dừng (20/12): when, and whether the parts kept let Tiếp tục continue (false: ffmpeg run, starts over).
    paused: raw.paused && typeof raw.paused === "object" ? { at: Number(raw.paused.at) || 0, resumable: raw.paused.resumable !== false } : null,
    // Tự thử lại: tries made, why ("network" | "server" | "busy") and when the next one starts (ms).
    retry: raw.retry && typeof raw.retry === "object" ? { tries: Number(raw.retry.tries) || 0, reason: String(raw.retry.reason || ""), at: Number(raw.retry.at) || 0 } : null,
    resumable: raw.resumable !== false,
    // Running when the app closed: continues by itself at the next start (2A).
    wasRunning: Boolean(raw.wasRunning),
    bytesDone: Number(raw.bytesDone) || 0,
    bytesTotal: Number(raw.bytesTotal) || 0,
    // Small copy of the page image for the row (cache/dl-thumbs); "-" = none could be made.
    thumb: String(raw.thumb || "").slice(0, 600),
    finishedAt: raw.finishedAt || "",
    createdAt: raw.createdAt || now,
    updatedAt: raw.updatedAt || now
  };
}

function normalizeMissing(raw) {
  if (!raw || typeof raw !== "object") return null;
  const seconds = Number(raw.seconds) || 0;
  return {
    count: Number(raw.count) || 0,
    bad: Number(raw.bad) || 0,
    total: Number(raw.total) || 0,
    seconds,
    level: missingLevel(seconds),
    keptParts: Boolean(raw.keptParts),
    at: Array.isArray(raw.at) ? raw.at.slice(0, 50).map(Number).filter(Number.isFinite) : [],
    ...(["pending", "kept", "auto", "deleted"].includes(raw.review) ? { review: raw.review, reviewUntil: Number(raw.reviewUntil) || 0 } : {})
  };
}

function mergePreparedFields(item, prepared) {
  item.url = prepared.url || item.url;
  item.headers = Array.isArray(prepared.headers) ? prepared.headers.map(String) : item.headers;
  item.selectedUrl = prepared.selected_url || prepared.selectedUrl || item.selectedUrl;
  item.selectedQuality = prepared.selected_quality || prepared.selectedQuality || item.selectedQuality;
  item.output = prepared.output || item.output;
  item.variants = Array.isArray(prepared.variants) ? prepared.variants : item.variants;
  item.segmentCount = Number(prepared.segment_count || prepared.segmentCount || item.segmentCount || 0);
  item.estimatedDuration = prepared.estimated_duration ?? prepared.estimatedDuration ?? item.estimatedDuration;
  item.quality = qualityFromResolution(item.selectedQuality) || item.quality;
}

function normalizeProgress(phase, percent, current) {
  const value = Number(percent);
  if (!Number.isFinite(value)) return current || 0;
  if (phase === "download_segments") return Math.max(current || 0, Math.min(80, value * 0.8));
  if (phase === "combine_segments") return Math.max(current || 0, 82);
  if (phase === "mux_ts_to_mp4") return Math.max(current || 0, Math.min(100, 80 + value * 0.2));
  if (phase === "mega_download") return Math.max(current || 0, Math.min(97, value * 0.97));
  if (phase === "mega_verify") return Math.max(current || 0, Math.min(100, 97 + value * 0.03));
  return Math.max(0, Math.min(100, value));
}

function statusForPhase(phase) {
  if (phase === "preflight" || phase === "starting") return "preparing";
  if (phase === "mux_ts_to_mp4" || phase === "combine_segments" || phase === "mega_verify") return "muxing";
  if (phase === "done") return "done";
  if (phase === "failed") return "failed";
  return "active";
}

function isNoisyDownloadEvent(event = {}) {
  return ["progress", "log", "ffmpeg_output", "warning"].includes(event.event);
}

function normalizeDownloadParallel(value) {
  return clampInt(value, 1, maxParallelDownloadProcesses, defaultSettings.maxParallelDownloads);
}

function clampInt(value, min, max, fallback) {
  const next = Math.round(Number(value));
  if (value === null || value === undefined || value === "" || !Number.isFinite(next)) return fallback;
  return Math.max(min, Math.min(max, next));
}

/** The log lines of the latest run (from its "Started runner process" line), at most the last 40. */
function runLogText(item) {
  const logs = Array.isArray(item.logs) ? item.logs : [];
  let from = 0;
  for (let i = logs.length - 1; i >= 0; i -= 1) {
    if (/\] Started runner process \d+\.$/.test(logs[i])) { from = i; break; }
  }
  return logs.slice(Math.max(from, logs.length - 40)).join("\n");
}

function appendDownloadLog(item, message) {
  const text = String(message || "").trim();
  if (!text) return;
  item.logs = Array.isArray(item.logs) ? item.logs : [];
  item.logs.push(`[${new Date().toLocaleTimeString()}] ${text}`);
  if (item.logs.length > 300) item.logs = item.logs.slice(-300);
}

function getDownloadItem(itemId) {
  return downloadQueue.items.find((item) => item.id === itemId);
}

function downloadOutputPath(itemId) {
  const item = getDownloadItem(itemId);
  return item?.output ? path.resolve(item.output) : "";
}

/**
 * What the window gets. Request headers (cookies) never leave main, and logs travel only for rows that can show
 * them ("Xem log" exists on failed / cancelled rows): this keeps every progress tick small.
 */
function downloadSnapshot() {
  trimDoneItems();
  return {
    items: downloadQueue.items.map((item) => {
      const copy = { ...item };
      delete copy.cancelRequested;
      delete copy.pauseRequested;
      delete copy.progressReset;
      delete copy.headers;
      if (!downloadRunningStatuses.has(copy.status)) copy.rateBps = 0;
      if (copy.thumb && copy.thumb !== "-") copy.thumbUrl = pathToFileURL(copy.thumb).toString();
      if (!copy.bytesTotal && copy.status !== "done") copy.sizeEst = downloadSizeEstimate(item);
      if (copy.mega) copy.mega = { handle: copy.mega.handle, size: copy.mega.size, path: copy.mega.path }; // no key
      // Logs travel only for rows that do not tick ("Xem log" in their ⋯ menu).
      if (!["failed", "canceled", "paused", "retrying", "blocked"].includes(copy.status)) delete copy.logs;
      return copy;
    }),
    parallelItems: downloadQueue.parallelItems,
    localWorkers: downloadQueue.localWorkers,
    runnerPath: app.isPackaged ? bundledEnginePath : runnerScript,
    downloadDir: settings.downloadDir,
    maxRunNow: maxRunNowDownloads,
    restart: downloadRestart,
    disk: downloadDiskInfo()
  };
}

let downloadDiskCache = { at: 0, value: null };

/** Free space of the download folder's drive and what the queue still has to fetch there ("Ổ E: còn trống 412 GB"). */
function downloadDiskInfo() {
  const now = Date.now();
  if (now - downloadDiskCache.at < 3000) return downloadDiskCache.value;
  const dir = settings.downloadDir || "";
  const free = dir ? freeBytesAt(dir) : null;
  let need = 0;
  for (const item of downloadQueue.items) {
    if (item.toVault || !["queued", "retrying", "active", "preparing", "paused", "blocked"].includes(item.status)) continue;
    const total = item.bytesTotal || downloadSizeEstimate(item);
    need += Math.max(0, total - (item.bytesDone || 0));
  }
  downloadDiskCache = { at: now, value: free === null ? null : { letter: driveLetterOf(dir), free, need, low: DL_LOW_SPACE } };
  return downloadDiskCache.value;
}

function persistAndBroadcastDownloadState(options = {}) {
  if (!options.deferred || options.immediate) {
    flushDownloadState();
    return;
  }

  if (!downloadPersistTimer) {
    downloadPersistTimer = setTimeout(() => {
      downloadPersistTimer = null;
      persistDownloadQueue();
    }, downloadPersistMs);
  }
  if (downloadStateFlushTimer) return;
  downloadStateFlushTimer = setTimeout(() => {
    downloadStateFlushTimer = null;
    broadcastDownloadState();
  }, downloadStateFlushMs);
}

function clearDownloadStateTimers() {
  if (downloadStateFlushTimer) {
    clearTimeout(downloadStateFlushTimer);
    downloadStateFlushTimer = null;
  }
  if (downloadPersistTimer) {
    clearTimeout(downloadPersistTimer);
    downloadPersistTimer = null;
  }
}

function flushDownloadState() {
  clearDownloadStateTimers();
  persistDownloadQueue();
  broadcastDownloadState();
}

/**
 * The queue file keeps everything the window does not get (headers for retries, logs), written compact.
 * Written to a side file first and then renamed over the old one: a power cut while writing leaves the previous
 * queue whole instead of half a file (a half file used to read as "no queue" on the next start).
 */
function persistDownloadQueue() {
  trimDoneItems();
  const data = {
    items: downloadQueue.items.map((item) => {
      const copy = { ...item };
      delete copy.cancelRequested;
      return copy;
    }),
    parallelItems: downloadQueue.parallelItems,
    localWorkers: downloadQueue.localWorkers,
    downloadDir: settings.downloadDir
  };
  const text = JSON.stringify(data);
  const side = `${downloadStatePath}.tmp`;
  try {
    fs.writeFileSync(side, text, "utf8");
    try {
      fs.renameSync(side, downloadStatePath);
    } catch {
      // The file is held a moment (antivirus, backup): write it in place, as before.
      fs.writeFileSync(downloadStatePath, text, "utf8");
      fs.rmSync(side, { force: true });
    }
  } catch (error) {
    logMain("warn", `Could not save the download queue: ${error.message}`);
  }
}

// How the queue came back at this start. Anything but a clean read (an unreadable file, rows that could not be
// restored) keeps the vault staging folders untouched for this run: their videos may belong to the rows set aside.
const downloadQueueLoad = { clean: true };

function readQueueFile(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

/** Keeps a copy of queue data that could not be used, next to the queue file, for a later rescue by hand. */
function setQueueAside(label, content) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = path.join(path.dirname(downloadStatePath), `download-queue.${label}-${stamp}.json`);
  try {
    fs.writeFileSync(target, content, "utf8");
    return target;
  } catch (error) {
    logMain("warn", `Could not keep the ${label} download queue data: ${error.message}`);
    return "";
  }
}

/** One saved row back into the queue, with what a restart means for it. Throws when the row cannot be used. */
function restoreDownloadItem(item) {
  const normalized = normalizeDownloadItem(item);
  if (normalized.kind === "recording") {
    // A recording lives in memory (recorder.js): an app restart ends it; never re-queue it as a download.
    if (normalized.status !== "done" && normalized.status !== "canceled" && normalized.status !== "failed") {
      normalized.status = "failed";
      normalized.phase = "failed";
      normalized.error = "ViSUBLY đã đóng khi đang ghi nên phần đã ghi bị bỏ.";
    }
    return normalized;
  }
  if (normalized.status === "muxing" && normalized.phase === "cover") {
    // The download had finished; only the cover art step was cut short. The file is intact.
    markDownloadDone(normalized);
    for (const ext of [".cover.img", ".cover.jpg", ".cover.part"]) fs.rmSync(`${normalized.output}${ext}`, { force: true });
    appendDownloadLog(normalized, "Recovered: the download was complete (cover art skipped).");
  }
  if (missingReviewPending(normalized)) {
    // Closed while the row asked about missing parts: Vẫn lưu, as it would have after a minute.
    normalized.missing.review = "auto";
    removeDownloadWorkDirs(normalized);
    appendDownloadLog(normalized, "Missing parts: kept on its own (Vẫn lưu) after a restart.");
  }
  if (normalized.status === "blocked" && !normalized.blocked) {
    normalized.status = "queued";
    normalized.phase = "queued";
  }
  if (["active", "preparing", "muxing", "retrying"].includes(normalized.status)) {
    // Running (or about to try again) when the app stopped without before-quit (crash, Windows ending the
    // session): it continues by itself from the parts kept, like a row before-quit put back (2A, 20/12).
    normalized.status = "queued";
    normalized.phase = "queued";
    normalized.wasRunning = true;
    appendDownloadLog(normalized, "Recovered from previous app session; continues from the parts kept.");
  }
  if (normalized.status === "queued" && normalized.wasRunning) {
    normalized.speed = "";
    normalized.eta = null;
  }
  // An interrupted run leaves a partial file that this app created; drop it so the retry reuses the name.
  if (normalized.status !== "done") removePartialOutput(normalized);
  return normalized;
}

/**
 * The queue of the last run. Never all or nothing: a row that cannot be restored is set aside on its own (kept in
 * download-queue.rejected-*.json) and the others come back. An unreadable file is kept as download-queue.bad-*.json
 * and the copy of the last good start (download-queue.json.bak) is used instead. 1.9.0 lost every row, and with it the
 * videos waiting for the Kho, when one row failed.
 */
function loadDownloadQueue() {
  const backupPath = `${downloadStatePath}.bak`;
  let data = readQueueFile(downloadStatePath);
  if (!data && fs.existsSync(downloadStatePath)) {
    downloadQueueLoad.clean = false;
    let raw = "";
    try { raw = fs.readFileSync(downloadStatePath, "utf8"); } catch {}
    const kept = setQueueAside("bad", raw);
    data = readQueueFile(backupPath);
    logMain("warn", `The download queue could not be read${kept ? ` (kept as ${path.basename(kept)})` : ""}${data ? "; the copy from the last start is used" : ""}.`);
  }
  if (!data) return;
  const rows = Array.isArray(data.items) ? data.items : [];
  const restored = [];
  const aside = [];
  for (const row of rows) {
    try {
      restored.push(restoreDownloadItem(row));
    } catch (error) {
      aside.push(row);
      logMain("warn", `A download row could not be restored and was set aside: ${error.message}`);
    }
  }
  downloadQueue.items = restored;
  if (aside.length) {
    downloadQueueLoad.clean = false;
    setQueueAside("rejected", JSON.stringify({ items: aside }));
  }
  try {
    megaQuotaUntil = Math.max(0, ...restored.filter((item) => item.type === "mega" && item.status === "queued").map((item) => Number(item.notBefore) || 0));
  } catch {
    megaQuotaUntil = 0;
  }
  // A clean read is the copy to fall back on next time.
  if (downloadQueueLoad.clean && fs.existsSync(downloadStatePath)) {
    try { fs.copyFileSync(downloadStatePath, backupPath); } catch {}
  }
}

/**
 * 2A (20/12): downloads that were running when the app closed continue by themselves at the start, from the parts
 * kept, up to the parallel setting (the others stay first in the queue). Rows the user paused stay paused. The window
 * shows "Đang tải tiếp 2 video dừng khi đóng app lúc 23:40" once (snapshot.restart).
 */
function continueDownloadsAfterRestart() {
  const rows = downloadQueue.items.filter((item) => item.status === "queued" && item.wasRunning);
  if (!rows.length) return;
  const at = Math.max(0, ...rows.map((item) => Date.parse(item.updatedAt) || 0));
  downloadRestart = { resumed: rows.length, paused: downloadPausedCount(), at };
  downloadQueue.items = [...rows, ...downloadQueue.items.filter((item) => !rows.includes(item))];
  for (const item of rows) {
    if (downloadNormalActiveCount() >= downloadQueue.parallelItems) break;
    if (!downloadStartable(item)) continue;
    if (downloadSpaceLow(item)) setDownloadBlocked(item, "space");
    else startDownloadProcess(item);
  }
  logMain("info", `Continuing ${rows.length} download(s) that were running when the app closed.`);
  persistAndBroadcastDownloadState({ immediate: true });
}

// ---- Ảnh nhỏ cho dòng tải (A3): the page image, made small, in cache/dl-thumbs (never for a Kho download) ----
const downloadThumbDir = path.join(runtimePaths.cache, "dl-thumbs");
let downloadThumbsBusy = false;
let downloadThumbsSwept = false;

function makeDownloadThumbs() {
  if (downloadThumbsBusy || !ffmpegPath) return;
  if (!downloadThumbsSwept) {
    downloadThumbsSwept = true;
    // Thumbnails of rows no longer in the list go.
    const ids = new Set(downloadQueue.items.map((item) => String(item.id)));
    fs.promises.readdir(downloadThumbDir).then((names) => {
      for (const name of names) if (!ids.has(name.replace(/\.(jpg|img)$/i, ""))) fs.promises.rm(path.join(downloadThumbDir, name), { force: true }).catch(() => {});
    }).catch(() => {});
  }
  const item = downloadQueue.items.find((entry) => entry.pageImage && !entry.thumb && !entry.toVault && /^https?:/i.test(entry.pageImage));
  if (!item) return;
  downloadThumbsBusy = true;
  makeDownloadThumb(item)
    .catch(() => "")
    .then((file) => {
      item.thumb = file || "-";
      persistAndBroadcastDownloadState({ deferred: true });
    })
    .finally(() => {
      downloadThumbsBusy = false;
      setTimeout(makeDownloadThumbs, 200);
    });
}

async function makeDownloadThumb(item) {
  const tag = String(item.id || "").replace(/[^0-9A-Za-z-]/g, "").slice(0, 64);
  if (!tag) return "";
  await fs.promises.mkdir(downloadThumbDir, { recursive: true });
  const raw = path.join(downloadThumbDir, `${tag}.img`);
  const out = path.join(downloadThumbDir, `${tag}.jpg`);
  try {
    if (!(await fetchPageImage(item, raw))) return "";
    return (await ffmpegToJpeg(["-i", raw, "-vf", "scale=320:-2:flags=lanczos", "-frames:v", "1"], out)) ? out : "";
  } finally {
    fs.promises.rm(raw, { force: true }).catch(() => {});
  }
}

/** Downloads waiting or running + "Giữ máy chạy tới khi xong" on -> the system does not go to sleep. */
function updateDownloadKeepAwake() {
  const busy = settings.keepAwakeUntilDone !== false && downloadQueue.items.some((item) => downloadBusyStatuses.has(item.status));
  keepAwake.hold("downloads", busy);
  if (busy && downloadPowerBlockerId === null) {
    try { downloadPowerBlockerId = powerSaveBlocker.start("prevent-app-suspension"); } catch {}
  } else if (!busy && downloadPowerBlockerId !== null) {
    try { powerSaveBlocker.stop(downloadPowerBlockerId); } catch {}
    downloadPowerBlockerId = null;
  }
}

function broadcastDownloadState() {
  updateDownloadKeepAwake();
  if (afterAll) afterAll.check();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("download:state", downloadSnapshot());
}

function broadcastDownloadEvent(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("download:event", event);
}

function itemToRunnerJson(item) {
  return {
    id: item.id,
    name: item.name,
    link_type: item.type,
    url: item.url,
    headers: item.headers,
    selected_url: item.selectedUrl,
    selected_quality: item.selectedQuality,
    output: item.output,
    workers: item.workers,
    overwrite: item.overwrite,
    ...(item.type === "mega" && item.mega ? { mega: { link: item.mega.link, handle: item.mega.handle, size: item.mega.size } } : {})
  };
}

function parseJsonLines(text, onEvent) {
  const lines = text.split(/\r?\n/);
  const rest = lines.pop() || "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      onEvent(JSON.parse(trimmed));
    } catch {
      onEvent({ event: "log", message: trimmed });
    }
  }
  return rest;
}

// --- Downloader engine ---
function resolveEngine() {
  if (resolvedEngine?.ok) return resolvedEngine;
  if (app.isPackaged) {
    const ok = fs.existsSync(bundledEnginePath);
    resolvedEngine = {
      kind: "bundled",
      path: bundledEnginePath,
      command: bundledEnginePath,
      args: [],
      cwd: path.dirname(bundledEnginePath),
      ok,
      error: ok ? "" : `Downloader engine not found: ${bundledEnginePath}`
    };
    return resolvedEngine;
  }

  // Dev: python + hls2mp4_runner.py from engine/downloader (or VISUBLY_EXTRACTING_VIDEO_DIR).
  const python = resolvePython();
  const scriptOk = fs.existsSync(runnerScript);
  resolvedEngine = {
    kind: "python",
    path: runnerScript,
    command: python.command,
    args: [...python.args, runnerScript],
    cwd: devEngineDir,
    python: [python.command, ...python.args].join(" "),
    ok: scriptOk && python.ok,
    error: !scriptOk
      ? `Download runner not found: ${runnerScript}`
      : python.ok
        ? ""
        : "Python 3.10+ was not found. Install Python or set VISUBLY_PYTHON."
  };
  return resolvedEngine;
}

function resolvePython() {
  if (process.env.VISUBLY_PYTHON) return { command: process.env.VISUBLY_PYTHON, args: [], ok: true };
  const candidates =
    process.platform === "win32"
      ? [["py", ["-3"]], ["python", []], [legacyPythonPath, []]]
      : [["python3", []], ["python", []]];
  for (const [command, args] of candidates) {
    if (probePython(command, args)) return { command, args, ok: true };
  }
  return { command: process.platform === "win32" ? "python" : "python3", args: [], ok: false };
}

function probePython(command, args) {
  try {
    const result = spawnSync(command, [...args, "-c", "import sys; print('%d.%d' % sys.version_info[:2])"], {
      windowsHide: true,
      timeout: 10000,
      encoding: "utf8"
    });
    if (result.status !== 0) return false;
    const [major, minor] = String(result.stdout || "").trim().split(".").map(Number);
    return major === 3 && minor >= 10;
  } catch {
    return false;
  }
}

function spawnEngine(args, stdio) {
  const engine = resolveEngine();
  if (!engine.ok) throw new Error(engine.error || "Downloader engine is not available.");
  fs.mkdirSync(engineTempDir, { recursive: true });
  return spawn(engine.command, [...engine.args, ...args], {
    cwd: engine.cwd,
    windowsHide: true,
    stdio,
    env: {
      ...process.env,
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8",
      // Keeps PyInstaller's _MEI extraction dirs in our own temp folder so stale ones can be cleaned safely.
      TEMP: engineTempDir,
      TMP: engineTempDir
    }
  });
}

function pushFfmpegArg(args) {
  if (ffmpegPath && fs.existsSync(ffmpegPath)) args.push("--ffmpeg", ffmpegPath);
}

async function cleanupStaleEngineTemp() {
  const cutoff = Date.now() - 6 * 60 * 60 * 1000;
  let entries = [];
  try {
    entries = await fs.promises.readdir(engineTempDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("_MEI")) continue;
    const fullPath = path.join(engineTempDir, entry.name);
    try {
      const stat = await fs.promises.stat(fullPath);
      if (stat.mtimeMs < cutoff) await fs.promises.rm(fullPath, { recursive: true, force: true });
    } catch {
      // In use or already gone.
    }
  }
}

// --- Output paths ---
// fs.mkdirSync(<drive root>, { recursive: true }) throws EPERM on Windows even
// when the drive exists (e.g. "E:\"), so only create folders that are missing.
function ensureDirectory(dir) {
  try {
    if (fs.statSync(dir).isDirectory()) return;
  } catch {
    // Missing: create it below.
  }
  fs.mkdirSync(dir, { recursive: true });
}

function ensureDownloadDir() {
  const dir = settings.downloadDir || defaultDownloadDir({});
  try {
    ensureDirectory(dir);
  } catch (error) {
    throw new Error(`Download folder is not available: ${dir} (${error.message})`);
  }
  return dir;
}

function resolveDownloadOutput({ name = "", source = "", output = "", unique = true } = {}, excludeItemId = "") {
  let target = String(output || "").trim();
  if (!target || !path.isAbsolute(target)) {
    target = path.join(ensureDownloadDir(), `${safeOutputStem(name || nameFromSource(source))}.mp4`);
  } else if (!path.extname(target)) {
    target += ".mp4";
  }
  try {
    ensureDirectory(path.dirname(target));
  } catch (error) {
    throw new Error(`Download folder is not available: ${path.dirname(target)} (${error.message})`);
  }
  return unique ? uniqueOutputPath(target, excludeItemId) : target;
}

function uniqueOutputPath(target, excludeItemId = "") {
  const dir = path.dirname(target);
  const ext = path.extname(target) || ".mp4";
  const stem = path.basename(target, ext);
  const key = (value) => path.resolve(value).toLowerCase();
  const reserved = new Set(
    downloadQueue.items
      .filter((item) => item.id !== excludeItemId && item.output && item.status !== "done")
      .map((item) => key(item.output))
  );
  for (let index = 0; index < 10000; index += 1) {
    const candidate = path.join(dir, index ? `${stem} (${index})${ext}` : `${stem}${ext}`);
    if (!reserved.has(key(candidate)) && !fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${stem} ${Date.now()}${ext}`);
}

function safeOutputStem(value) {
  let stem = String(value || "")
    .normalize("NFC")
    .replace(/\.(mp4|m4v|mkv|mov|webm|ts)$/i, "")
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_")
    .replace(/\s+/g, " ")
    .replace(/_+/g, "_")
    .replace(/^[ ._]+|[ ._]+$/g, "");
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) stem = `${stem}_video`;
  return stem.slice(0, 100).replace(/[ .]+$/, "") || "video";
}

function nameFromSource(source) {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(
    now.getMinutes()
  )}${pad(now.getSeconds())}`;
  const match = String(source || "").match(/https?:\/\/[^\s'"\\]+/i);
  if (!match) return `video_${stamp}`;
  try {
    const url = new URL(match[0]);
    const last = decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() || "");
    let stem = last.replace(/\.[^.]+$/, "");
    if (!stem || /^(index|master|playlist|manifest|chunklist.*|prog_index|main|video|media|stream|output)$/i.test(stem)) {
      stem = url.hostname.replace(/^www\./, "");
    }
    return `${stem}_${stamp}`;
  } catch {
    return `video_${stamp}`;
  }
}

function normalizeHeaderLines(headers) {
  if (!Array.isArray(headers)) return [];
  return headers
    .map((header) => String(header || "").replace(/[\r\n]+/g, " ").trim())
    .filter((header) => /^[A-Za-z0-9-]+\s*:/.test(header));
}

// --- Settings ---
function migrateLegacyQueue() {
  const result = { legacyFound: false, migrated: false };
  // A runtime of its own (tests, a second profile) never takes the old dev queue: its rows would start downloading.
  if (process.env.VISUBLY_RUNTIME_DIR) return result;
  if (!legacyQueuePath || !fs.existsSync(legacyQueuePath)) return result;
  result.legacyFound = true;
  if (path.resolve(legacyQueuePath).toLowerCase() === path.resolve(downloadStatePath).toLowerCase()) return result;
  if (fs.existsSync(downloadStatePath)) return result;
  try {
    fs.copyFileSync(legacyQueuePath, downloadStatePath, fs.constants.COPYFILE_EXCL);
    result.migrated = true;
    logMain("info", `Copied legacy download queue from ${legacyQueuePath}`);
  } catch (error) {
    logMain("warn", `Legacy queue migration failed: ${error.message}`);
  }
  return result;
}

function defaultDownloadDir(legacy = {}) {
  // Keep this PC's existing behavior (downloads on E:\) when upgrading from the dev build.
  if ((legacy.legacyFound || legacy.migrated) && process.platform === "win32" && fs.existsSync("E:\\")) return "E:\\";
  let videos;
  try {
    videos = app.getPath("videos");
  } catch {
    videos = path.join(os.homedir(), "Videos");
  }
  return path.join(videos, "ViSUBLY");
}

function sanitizeSettings(input = {}, base = defaultSettings) {
  const next = { ...defaultSettings, ...base };
  const dir = typeof input.downloadDir === "string" ? input.downloadDir.trim() : "";
  if (dir && path.isAbsolute(dir)) next.downloadDir = path.normalize(dir);
  next.maxParallelDownloads = clampInt(input.maxParallelDownloads, 1, maxParallelDownloadProcesses, next.maxParallelDownloads);
  next.segmentWorkers = clampInt(input.segmentWorkers, 1, 32, next.segmentWorkers);
  if (typeof input.notifyOnComplete === "boolean") next.notifyOnComplete = input.notifyOnComplete;
  if (typeof input.keepAwakeUntilDone === "boolean") next.keepAwakeUntilDone = input.keepAwakeUntilDone;
  if (typeof input.skipRecycleBin === "boolean") next.skipRecycleBin = input.skipRecycleBin;
  if (closeActions.has(input.closeAction)) next.closeAction = input.closeAction;
  if (typeof input.saveResume === "boolean") next.saveResume = input.saveResume;
  if (typeof input.seasonalTheme === "boolean") next.seasonalTheme = input.seasonalTheme;
  if (typeof input.coverOnDownload === "boolean") next.coverOnDownload = input.coverOnDownload;
  if (typeof input.captureBridgeEnabled === "boolean") next.captureBridgeEnabled = input.captureBridgeEnabled;
  next.captureBridgePort = clampInt(input.captureBridgePort, 1024, 65535, next.captureBridgePort);
  if (ignoreShortVideoChoices.has(Number(input.ignoreShortVideosSec))) next.ignoreShortVideosSec = Number(input.ignoreShortVideosSec);
  if (themeModes.has(input.theme)) next.theme = input.theme;
  if (typeof input.remoteAutoStart === "boolean") next.remoteAutoStart = input.remoteAutoStart;
  if (typeof input.remoteHttps === "boolean") next.remoteHttps = input.remoteHttps;
  if (typeof input.videoEnhance === "boolean") next.videoEnhance = input.videoEnhance;
  next.audio = audioTools.sanitizeAudioSettings(input.audio && typeof input.audio === "object" ? input.audio : {}, next.audio);
  Object.assign(next, sanitizeVaultSettings(input, next));
  return next;
}

// settings.json.bak = the last settings.json that read cleanly (taken at each start). A file that cannot be read is
// kept as settings.unreadable-<time>.json and the .bak is used; one that stays held (EBUSY) is not replaced at all
// this run (settingsReadOnly, at the top). 1.9.0 wrote the defaults over it after any error: the Kho folder, download
// folder… were gone (QA-10).

function loadSettings(legacy) {
  const backupPath = `${settingsPath}.bak`;
  const read = readJsonFile(settingsPath);
  let stored = read.data && typeof read.data === "object" ? read.data : null;
  if (read.error) {
    const kept = read.busy ? "" : keepAside(settingsPath);
    const backup = readJsonFile(backupPath);
    if (backup.data && typeof backup.data === "object") stored = backup.data;
    // Still held after the retries: probably fine on disk; this run does not write over it.
    if (read.busy && !stored) settingsReadOnly = true;
    logMain("warn", `settings.json is unreadable (${read.error.code || read.error.message})${kept ? `; kept as ${path.basename(kept)}` : ""}; ${stored ? "the copy from the last start is used" : "using defaults"}${settingsReadOnly ? " and it is left as it is" : ""}.`);
  } else if (stored) {
    try { fs.copyFileSync(settingsPath, backupPath); } catch {}
  }
  const next = sanitizeSettings(stored || {}, defaultSettings);
  if (!next.downloadDir) next.downloadDir = defaultDownloadDir(legacy);
  if (!settingsReadOnly && (read.error || !stored || JSON.stringify(stored) !== JSON.stringify(next))) writeSettingsFile(next);
  return next;
}

function writeSettingsFile(value) {
  settingsReadOnly = false; // the user changed something: from now on their choice is what is kept
  try {
    writeJsonAtomic(settingsPath, value, { space: 2 });
  } catch (error) {
    logMain("error", `Could not save settings: ${error.message}`);
  }
}

function applySettingsToQueue() {
  downloadQueue.parallelItems = normalizeDownloadParallel(settings.maxParallelDownloads);
  downloadQueue.localWorkers = settings.segmentWorkers;
}

async function updateSettings(partial = {}) {
  const previous = settings;
  const changes = partial && typeof partial === "object" ? partial : {};
  const next = sanitizeSettings({ ...previous, ...changes }, previous);
  if (next.downloadDir !== previous.downloadDir) {
    try {
      ensureDirectory(next.downloadDir);
    } catch (error) {
      throw new Error(`Cannot use download folder ${next.downloadDir}: ${error.message}`);
    }
  }
  settings = next;
  writeSettingsFile(next);
  applySettingsToQueue();
  if (next.theme !== previous.theme) {
    applyThemeSource();
    syncWindowBackground();
  }
  if (next.maxParallelDownloads > previous.maxParallelDownloads && downloadQueue.activeIds.size) pumpDownloadQueue();
  if (
    next.captureBridgeEnabled !== previous.captureBridgeEnabled ||
    next.captureBridgePort !== previous.captureBridgePort
  ) {
    await restartCaptureBridge();
  }
  if (vaultApi) vaultApi.onSettingsChanged(settings);
  sendToRenderer("settings:changed", { ...settings });
  broadcastDownloadState();
  return { ...settings };
}

function appInfo() {
  const engine = resolveEngine();
  return {
    version: app.getVersion(),
    dataDir: runtimeRoot,
    downloadDir: settings.downloadDir,
    engine: {
      kind: engine.kind,
      path: engine.path,
      ok: engine.ok,
      ...(engine.python ? { python: engine.python } : {}),
      ...(engine.error ? { error: engine.error } : {})
    },
    ffmpeg: { path: ffmpegPath, ok: Boolean(ffmpegPath) && fs.existsSync(ffmpegPath) },
    captureBridge: captureBridgeInfo()
  };
}

// --- Browser capture bridge ---
function loadCaptureBridgeFactory() {
  if (!fs.existsSync(captureBridgeModulePath)) {
    captureBridgeError = "Capture bridge module is not installed.";
    return null;
  }
  try {
    const { createCaptureBridge } = require("./capture-bridge");
    if (typeof createCaptureBridge !== "function") throw new Error("createCaptureBridge export is missing.");
    return createCaptureBridge;
  } catch (error) {
    captureBridgeError = `Capture bridge failed to load: ${error.message}`;
    logMain("error", captureBridgeError);
    return null;
  }
}

function startCaptureBridge() {
  captureBridgeTransition = captureBridgeTransition.then(async () => {
    if (!settings.captureBridgeEnabled || captureBridge) return;
    const createCaptureBridge = loadCaptureBridgeFactory();
    if (!createCaptureBridge) return;
    let bridge = null;
    try {
      bridge = createCaptureBridge({
        port: settings.captureBridgePort,
        dataDir: runtimePaths.userData,
        onCapture: handleCapturedMedia,
        onMega: handleMegaLink,
        onProbe: probeMedia,
        onRecord: recordHandlers,
        logger: captureBridgeLogger
      });
      const started = await bridge.start();
      captureBridge = bridge;
      captureBridgeError = "";
      logMain("info", `Capture bridge listening on port ${started?.port ?? settings.captureBridgePort}`);
    } catch (error) {
      captureBridgeError = `Capture bridge could not start: ${error.message}`;
      logMain("error", captureBridgeError);
      try {
        await bridge?.stop();
      } catch {
        // Ignore cleanup errors.
      }
    }
  });
  return captureBridgeTransition;
}

function stopCaptureBridge() {
  captureBridgeTransition = captureBridgeTransition.then(async () => {
    const bridge = captureBridge;
    captureBridge = null;
    if (!bridge) return;
    try {
      await bridge.stop();
    } catch (error) {
      logMain("warn", `Capture bridge stop failed: ${error.message}`);
    }
  });
  return captureBridgeTransition;
}

async function restartCaptureBridge() {
  await stopCaptureBridge();
  if (!settings.captureBridgeEnabled) captureBridgeError = "";
  await startCaptureBridge();
}

const captureBridgeLogger = {
  debug: (...args) => {
    if (!app.isPackaged) console.debug("[capture-bridge]", ...args);
  },
  info: (...args) => logMain("info", `[capture-bridge] ${args.join(" ")}`),
  warn: (...args) => logMain("warn", `[capture-bridge] ${args.join(" ")}`),
  error: (...args) => logMain("error", `[capture-bridge] ${args.join(" ")}`),
  log: (...args) => logMain("info", `[capture-bridge] ${args.join(" ")}`)
};

function captureBridgeUnavailableMessage() {
  if (!settings.captureBridgeEnabled) return "Browser capture is turned off in settings.";
  return captureBridgeError || "Browser capture bridge is not running.";
}

function captureBridgeInfo() {
  let info = { running: false, port: settings.captureBridgePort, pairedClients: 0 };
  if (captureBridge) {
    try {
      info = { ...info, ...captureBridge.info() };
    } catch (error) {
      info.error = error.message;
    }
  }
  return {
    ...info,
    enabled: settings.captureBridgeEnabled,
    available: fs.existsSync(captureBridgeModulePath),
    ...(captureBridgeError && !info.running ? { error: captureBridgeError } : {})
  };
}

const engineLinkTypes = { hls: "m3u8", dash: "dash", mp4: "mp4" };

// prepare args for a stream the extension saw, replaying the browser's referer/origin/UA/cookie.
function browserPrepareArgs({ url, type, headers, pageUrl = "", name }) {
  const h = headers && typeof headers === "object" ? headers : {};
  const extraHeaders = [];
  if (h.origin) extraHeaders.push(`Origin: ${h.origin}`);
  if (h.cookie) extraHeaders.push(`Cookie: ${h.cookie}`);
  return {
    source: url,
    type,
    name,
    referer: h.referer || pageUrl || undefined,
    ...(h.userAgent ? { userAgent: String(h.userAgent) } : {}),
    headers: extraHeaders,
    noPreflight: true
  };
}

// --- Stream probing for the extension (quality list, duration, preview detection) ---
const probeCacheTtlMs = 10 * 60 * 1000;
const probeTimeoutMs = 30000;
const maxConcurrentProbes = 2;
const maxProbeCacheEntries = 300;
const probeCache = new Map(); // url -> { at, result }
const probeInflight = new Map(); // url -> Promise<result>
const probeWaiters = [];
let activeProbes = 0;

async function probeMedia(payload = {}) {
  const url = String(payload.url || "").trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: "Only http(s) media URLs can be probed." };
  const type = engineLinkTypes[String(payload.type || "").toLowerCase()] || "m3u8";
  const cached = probeCache.get(url);
  let raw;
  if (cached && Date.now() - cached.at < probeCacheTtlMs) {
    raw = cached.result;
  } else {
    if (!probeInflight.has(url)) {
      const job = runProbe({ url, type, headers: payload.headers }).finally(() => probeInflight.delete(url));
      probeInflight.set(url, job);
    }
    raw = await probeInflight.get(url);
  }
  return withShortFlag(raw);
}

// isShort uses the current setting, so changing it applies to cached results too.
function withShortFlag(raw) {
  if (!raw.ok) return { ...raw };
  const limit = Number(settings.ignoreShortVideosSec) || 0;
  const isShort = !raw.isLive && limit > 0 && raw.durationSec > 0 && raw.durationSec < limit;
  return { ...raw, isShort };
}

async function runProbe({ url, type, headers }) {
  if (type === "mp4") {
    // Nothing to read without downloading the file; the extension judges mp4 by its size.
    return { ok: true, kind: "mp4", variants: [], durationSec: 0, isLive: false, renditions: [] };
  }
  await acquireProbeSlot();
  let result;
  try {
    const item = await prepareDownloadItem(
      {
        ...browserPrepareArgs({ url, type, headers, name: "probe" }),
        // Never touches the download folder: prepare only needs a syntactically valid output.
        output: path.join(engineTempDir, "probe.mp4"),
        overwrite: true
      },
      { timeoutMs: probeTimeoutMs }
    );
    const isLive = Boolean(item.isLive);
    const durationSec = isLive ? 0 : Math.round((Number(item.durationSec) || 0) * 10) / 10;
    const variants = (Array.isArray(item.variants) ? item.variants : [])
      .filter((variant) => variant && variant.url)
      .map((variant) => {
        const bandwidth = Math.max(0, Number(variant.bandwidth) || 0);
        const out = {
          url: String(variant.url),
          height: Math.max(0, Number(variant.height) || 0),
          resolution: String(variant.resolution || ""),
          bandwidth
        };
        // Dolby / DTS sound the player cannot decode (HLS CODECS): the download dialog offers an AAC track.
        const audio = audioTools.hlsUnplayableAudio(variant.codecs);
        if (audio) out.audio = audio;
        if (bandwidth && durationSec) out.estBytes = Math.round((bandwidth * durationSec) / 8);
        return out;
      })
      .sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
    result = {
      ok: true,
      kind: item.kind || (variants.length ? "master" : type === "dash" ? "dash" : "media"),
      variants,
      durationSec,
      isLive,
      renditions: item.renditions || []
    };
    probeCache.set(url, { at: Date.now(), result });
    if (probeCache.size > maxProbeCacheEntries) probeCache.delete(probeCache.keys().next().value);
  } catch (error) {
    // Failures are not cached: the next popup open may succeed (cookie refreshed, network back).
    result = { ok: false, error: String(error?.message || error).slice(0, 300) };
    logMain("warn", `Probe failed for ${hostFromUrl(url)}: ${result.error}`);
  } finally {
    releaseProbeSlot();
  }
  return result;
}

function acquireProbeSlot() {
  if (activeProbes < maxConcurrentProbes) {
    activeProbes += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => probeWaiters.push(resolve));
}

function releaseProbeSlot() {
  const next = probeWaiters.shift();
  if (next) next(); // hand the slot over directly
  else activeProbes = Math.max(0, activeProbes - 1);
}

async function handleCapturedMedia(payload = {}) {
  const url = String(payload.url || "").trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, message: "Only http(s) media URLs can be captured." };
  prunePendingCaptures();

  const type = engineLinkTypes[String(payload.type || "").toLowerCase()] || "m3u8";
  const pageUrl = String(payload.pageUrl || "");
  // Page image (video poster / og:image) sent by extension 1.2.1+, used as the download's cover art.
  const pageImage = /^https?:/i.test(String(payload.pageImage || "")) ? String(payload.pageImage).slice(0, 2048) : "";
  const host = hostFromUrl(pageUrl) || hostFromUrl(url);
  const title = String(payload.pageTitle || "").trim();
  const name = safeOutputStem(title || host || "video");
  const prepareArgs = browserPrepareArgs({ url, type, headers: payload.headers, pageUrl, name });

  const captureId = randomUUID();
  const capture = {
    captureId,
    name,
    pageTitle: title,
    host,
    pageUrl,
    pageImage,
    type,
    url,
    detectedAt: payload.detectedAt || new Date().toISOString(),
    receivedAt: Date.now(),
    prepareArgs,
    preparedItem: null,
    variants: [],
    preferredVariantUrl: /^https?:\/\//i.test(String(payload.preferredVariantUrl || "")) ? String(payload.preferredVariantUrl) : "",
    preferredHeight: clampInt(payload.preferredHeight, 0, 10000, 0),
    error: ""
  };
  try {
    capture.preparedItem = await prepareDownloadItem(prepareArgs);
    capture.variants = capture.preparedItem.variants || [];
  } catch (error) {
    capture.error = error.message;
    logMain("warn", `Capture prepare failed for ${host}: ${error.message}`);
  }
  capture.origin = "browser";
  pendingCaptures.set(captureId, capture);

  focusMainWindow();
  sendToRenderer("capture:incoming", capturePayload(capture));
  return { ok: true };
}

// --- "Ghi từ trình phát": pages that hide their video (page-recorder.js + recorder.js) --------------------------
// For the few pages whose video is encrypted / disguised, the extension sends only the page link; ViSUBLY opens the
// page itself in hidden windows and records what the page's own player decodes. An add-on beside the download queue:
// its rows have kind "recording" and status "recording" -> "muxing" -> done / failed / canceled, and the queue
// runner never picks them up.
const { createRecorder } = require("./recorder");
const { createPageRecorder } = require("./page-recorder");
const recorder = createRecorder({ baseDir: path.join(runtimePaths.userData, "recordings"), ffmpegPath, logger: captureBridgeLogger });
recorder.sweep();
let pageRecorder = null; // created on first use (needs the app to be ready)

function getPageRecorder() {
  if (pageRecorder) return pageRecorder;
  pageRecorder = createPageRecorder({
    recorder,
    icon: appIconPath,
    log: (id, text) => {
      const item = getDownloadItem(id);
      if (item) { appendDownloadLog(item, text); persistAndBroadcastDownloadState({ deferred: true }); }
    },
    onProgress: (id, p) => {
      const item = getDownloadItem(id);
      if (!item || item.status !== "recording") return;
      item.recording = { ...(item.recording || {}), tier: p.tier, d: p.duration, covered: p.covered, needsUser: p.needsUser, parts: p.parts, active: p.active };
      if (p.duration) item.durationSec = Math.round(p.duration);
      item.progress = p.duration ? Math.min(99, (p.covered / p.duration) * 100) : 0;
      const info = recorder.info(id);
      if (info) { item.recording.bytes = info.bytes; item.fileSize = info.bytes; }
      item.updatedAt = new Date().toISOString();
      persistAndBroadcastDownloadState({ deferred: true });
    },
    onEnd: (id, r) => {
      const item = getDownloadItem(id);
      if (!item || item.status !== "recording") { recorder.cancel(id); return; }
      if (r.canceled) {
        recorder.cancel(id);
        item.status = "canceled";
        item.phase = "canceled";
        appendDownloadLog(item, "Recording cancelled (the page window was closed).");
        persistAndBroadcastDownloadState({ immediate: true });
        return;
      }
      if (r.error && recorder.covered(id) < 10) { // nothing worth keeping
        recorder.cancel(id);
        item.status = "failed";
        item.phase = "failed";
        item.error = r.error;
        persistAndBroadcastDownloadState({ immediate: true });
        return;
      }
      if (r.error) appendDownloadLog(item, `Saving what was recorded before the error.`);
      finishRecording(id, r.reason || r.error || "ended");
    }
  });
  return pageRecorder;
}

const recordHandlers = {
  // Bridge: /v1/record/page (the extension's "Tải bằng ViSUBLY" on a page that hides its video).
  async page(meta) {
    const host = hostFromUrl(meta.pageUrl);
    const id = randomUUID();
    const item = normalizeDownloadItem({
      id, name: safeOutputStem(meta.pageTitle || host || "video"), type: "rec", kind: "recording",
      status: "recording", phase: "recording", url: meta.pageUrl, pageUrl: meta.pageUrl, pageImage: meta.pageImage, host
    });
    item.recording = { tier: "", d: 0, covered: 0, bytes: 0, needsUser: false, stopRequested: false, startedAt: Date.now() };
    recorder.start({ id });
    try {
      getPageRecorder().start({ id, pageUrl: meta.pageUrl, referer: meta.referer, userAgent: meta.userAgent, cookies: meta.cookies });
    } catch (error) {
      recorder.cancel(id);
      throw error;
    }
    appendDownloadLog(item, `Recording "${meta.pageTitle || host}" from the page's own player.`);
    downloadQueue.items.push(item);
    persistAndBroadcastDownloadState({ immediate: true });
    return { id };
  }
};

const clockText = (sec) => {
  const v = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(v / 3600), m = Math.floor((v % 3600) / 60), x = v % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`;
};

async function finishRecording(id, reason = "stopped") {
  const item = getDownloadItem(id);
  if (!item || item.kind !== "recording" || item.status !== "recording") return;
  item.status = "muxing";
  item.phase = "muxing";
  appendDownloadLog(item, `Recording ended (${reason}); rebuilding the video.`);
  persistAndBroadcastDownloadState({ immediate: true });
  try {
    const dir = settings.downloadDir || defaultDownloadDir({});
    ensureDirectory(dir);
    const r = await recorder.finish(id, { output: uniqueOutputPath(path.join(dir, `${item.name}.mp4`), item.id), duration: Number(item.recording && item.recording.d) || 0 });
    if (item.status !== "muxing" || !getDownloadItem(id)) { // cancelled or removed while rebuilding
      fs.rmSync(r.output, { force: true });
      return;
    }
    item.output = r.output;
    if (r.durationSec) item.durationSec = Math.round(r.durationSec);
    item.recording = { ...(item.recording || {}), gaps: r.gaps.length, otherQualities: r.otherQualities };
    for (const t of r.tracks) {
      const s = t.summary || {};
      appendDownloadLog(item, `${t.handler === "vide" ? "video" : t.handler === "soun" ? "audio" : t.mime || "track"}: ${clockText(t.start)}-${clockText(t.end)}, ${s.kept}/${s.received} pieces kept (${s.dupes} repeated, ${s.overlaps} overlapping), ${s.players} player(s), ${s.qualities} quality(ies)`);
    }
    if (r.gaps.length) appendDownloadLog(item, `Not recorded: ${r.gaps.map((g) => `${clockText(g.from)}-${clockText(g.to)}`).join(", ")}`);
    if (r.otherQualities && r.gaps.length) appendDownloadLog(item, "Some of the missing parts came only in another quality.");
    finishDownloadSuccess(item);
  } catch (error) {
    if (item.status !== "muxing") return;
    item.status = "failed";
    item.phase = "failed";
    item.error = error.message;
    appendDownloadLog(item, `Recording failed: ${error.message}`);
  }
  item.updatedAt = new Date().toISOString();
  persistAndBroadcastDownloadState({ immediate: true });
}

function capturePayload(capture) {
  return {
    captureId: capture.captureId,
    name: capture.name,
    pageTitle: capture.pageTitle || "",
    host: capture.host,
    pageUrl: capture.pageUrl,
    type: capture.type,
    origin: capture.origin || "browser",
    detectedAt: capture.detectedAt,
    variants: capture.variants,
    preparedItem: capture.preparedItem,
    durationSec: capture.preparedItem?.durationSec || 0,
    isLive: Boolean(capture.preparedItem?.isLive),
    preferredVariantUrl: capture.preferredVariantUrl || "",
    preferredHeight: capture.preferredHeight || 0,
    downloadDir: settings.downloadDir,
    ...(capture.error ? { error: capture.error } : {})
  };
}

async function confirmCapture(payload = {}) {
  const captureId = String(payload.captureId || "");
  const capture = pendingCaptures.get(captureId);
  if (!capture) return { ok: false, error: "This capture has expired or was already handled." };

  const name = safeOutputStem(String(payload.name || "").trim() || capture.name);
  const quality = String(payload.quality || "").trim();
  let prepared = capture.preparedItem;
  try {
    if (!prepared) {
      // The first prepare failed (e.g. network hiccup); try once more with the user's choices.
      prepared = await prepareDownloadItem({ ...capture.prepareArgs, name, ...(quality ? { quality } : {}) });
    }
  } catch (error) {
    return { ok: false, error: error.message };
  }

  const variant = pickVariant(prepared.variants, quality);
  if (payload.continueId) return continueCaptureOnOldRow(captureId, capture, name, prepared, variant, payload);
  const item = normalizeDownloadItem(
    {
      ...prepared,
      id: randomUUID(),
      name,
      output: "",
      status: "queued",
      phase: "queued",
      progress: 0,
      workers: settings.segmentWorkers,
      quality: (variant && qualityFromResolution(variant.resolution)) || quality || prepared.quality,
      ...(variant ? { selectedUrl: variant.url, selectedQuality: variant.resolution || null } : {})
    },
    { name }
  );
  const toVault = Boolean(payload.toVault);
  // "Thay bản cũ": only an older copy the check finds again now (never a path or id taken from the renderer as is).
  let replaces = null;
  if (payload.replace && typeof payload.replace === "object") {
    const matches = await findDownloadDuplicates(capture, name).catch(() => []);
    const match = matches.find((m) => m.kind === String(payload.replace.kind || "") && m.id === String(payload.replace.id || ""));
    if (match) replaces = { kind: match.kind, id: match.id, name: match.name, height: match.height || 0 };
  }
  try {
    if (toVault) {
      if (!vaultApi) throw new Error("Kho riêng không dùng được trên máy này.");
      // group: vault folder chosen in the download dialog ("" = Video lẻ).
      const group = String(payload.vaultGroup || "").trim().slice(0, 200);
      // A Kho on several drives: the drive is picked now by the download rules (bảng P) and kept for this download.
      const old = replaces && replaces.kind === "download" ? downloadQueue.items.find((other) => other.id === replaces.id) : null;
      const replace = replaces && replaces.kind === "vault" ? { kind: "vault", id: replaces.id } : old && old.toVault && old.output ? { kind: "download", file: old.output } : null;
      const bandwidth = Number(variant && variant.bandwidth) || 0;
      const need = bandwidth && prepared.durationSec ? Math.round((bandwidth * Number(prepared.durationSec)) / 8) : 0;
      const target = await vaultApi.downloadTarget({ replace, group, need, pick: String(payload.vaultDrive || "") });
      // Hidden folder inside the vault, named by id: no readable title on disk while it downloads.
      item.output = path.join(target.dir, `${item.id}.mp4`);
      item.toVault = { format: settings.vaultFormat, quality: settings.vaultQuality, cover: payload.cover !== false, group, ...(target.letter ? { drive: { memberId: target.memberId, letter: target.letter, note: target.note } } : {}) };
    } else {
      item.output = resolveDownloadOutput({ name });
    }
  } catch (error) {
    return { ok: false, error: error.message };
  }
  // The “Gắn ảnh bìa” box only shows while the vault switch is on, so only then is its value remembered.
  const coverChoice = toVault && typeof payload.cover === "boolean" && payload.cover !== (settings.coverOnDownload !== false) ? { coverOnDownload: payload.cover } : {};
  if (toVault !== Boolean(settings.downloadToVault) || coverChoice.coverOnDownload !== undefined) {
    updateSettings({ downloadToVault: toVault, ...coverChoice }).catch((error) => logMain("warn", `Could not save the vault switch: ${error.message}`));
  }
  if (!toVault && typeof payload.addAudio === "boolean") item.addAudio = payload.addAudio;
  item.pageUrl = capture.pageUrl || "";
  item.pageImage = capture.pageImage || "";
  item.host = capture.host || item.host;
  item.srcKeys = captureSrcKeys(capture);
  if (replaces) item.replaces = replaces;
  if (item.toVault && item.toVault.drive) appendDownloadLog(item, `Vault drive ${item.toVault.drive.letter} (${item.toVault.drive.note}).`);
  appendDownloadLog(
    item,
    capture.origin === "manual" ? "Added from a pasted link." : `Captured from ${capture.pageUrl || capture.host}.`
  );
  const added = addDownloadItem(item);
  pendingCaptures.delete(captureId);
  setTimeout(makeDownloadThumbs, 50);
  if (item.replaces) startReplacing(item);
  // "Thêm vào hàng đợi" passes start:false; the item then waits for the queue to run.
  if (payload.start !== false) pumpDownloadQueue();
  persistAndBroadcastDownloadState({ immediate: true });
  return { ok: true, item: added, state: downloadSnapshot() };
}

/**
 * B6 "Tải tiếp dòng cũ bằng link mới": the paused / failed row takes the new link (a signed link that expired is the
 * usual case) and keeps its id, so the engine finds its work folder; the parts are reused when they come from the same
 * file (reuse_work_dir), else it starts over. Only a row the duplicate check finds again now.
 */
async function continueCaptureOnOldRow(captureId, capture, name, prepared, variant, payload) {
  const matches = await findDownloadDuplicates(capture, name).catch(() => []);
  const match = matches.find((m) => m.kind === "download" && m.state === "resumable" && m.id === String(payload.continueId));
  const old = match ? getDownloadItem(match.id) : null;
  if (!old || downloadQueue.processes.has(old.id)) return { ok: false, error: "Dòng cũ không còn tải tiếp được. Chọn Tải mới." };
  if (Boolean(payload.toVault) !== Boolean(old.toVault)) {
    return { ok: false, error: old.toVault ? "Dòng cũ tải vào Kho riêng: tải tiếp thì vẫn vào Kho. Muốn lưu chỗ khác, chọn Tải mới." : "Dòng cũ tải ra thư mục thường: muốn đưa vào Kho riêng, chọn Tải mới." };
  }
  // The old row's quality: another one is another file, and the engine would drop the parts kept.
  const same = old.selectedQuality ? pickVariant(prepared.variants, old.selectedQuality) : null;
  const use = same || variant;
  const fresh = normalizeDownloadItem({ ...prepared, ...(use ? { selectedUrl: use.url, selectedQuality: use.resolution || null } : {}) }, { name });
  old.url = fresh.url || old.url;
  old.headers = fresh.headers;
  old.selectedUrl = fresh.selectedUrl || old.selectedUrl;
  old.selectedQuality = fresh.selectedQuality || old.selectedQuality;
  old.variants = fresh.variants.length ? fresh.variants : old.variants;
  old.segmentCount = fresh.segmentCount || old.segmentCount;
  old.estimatedDuration = fresh.estimatedDuration ?? old.estimatedDuration;
  old.pageUrl = capture.pageUrl || old.pageUrl;
  old.pageImage = capture.pageImage || old.pageImage;
  old.srcKeys = captureSrcKeys(capture);
  old.status = "queued";
  old.phase = "queued";
  old.error = "";
  old.paused = null;
  old.retry = null;
  old.cancelRequested = false;
  delete old.missing;
  delete old.notBefore;
  appendDownloadLog(old, "Continues with a new link from a capture (parts kept are reused when they come from the same file).");
  pendingCaptures.delete(captureId);
  if (payload.start !== false) pumpDownloadQueue();
  persistAndBroadcastDownloadState({ immediate: true });
  return { ok: true, item: old, continued: true, state: downloadSnapshot() };
}

function pickVariant(variants, quality) {
  if (!Array.isArray(variants) || !variants.length || !quality) return null;
  const wanted = String(quality).toLowerCase();
  const wantedHeight = qualityFromResolution(qualityToResolution(wanted)) || wanted.replace(/p$/, "");
  return (
    variants.find((variant) => String(variant.resolution || "").toLowerCase() === wanted) ||
    variants.find((variant) => String(variant.url || "") === quality) ||
    variants.find((variant) => qualityFromResolution(variant.resolution) === wantedHeight) ||
    null
  );
}

function prunePendingCaptures() {
  const cutoff = Date.now() - pendingCaptureTtlMs;
  for (const [captureId, capture] of pendingCaptures) {
    if (capture.receivedAt < cutoff) pendingCaptures.delete(captureId);
  }
}

function qualityToResolution(quality) {
  const value = String(quality || "").toLowerCase();
  const map = {
    "2160": "3840x2160",
    "2160p": "3840x2160",
    "1440": "2560x1440",
    "1440p": "2560x1440",
    "1080": "1920x1080",
    "1080p": "1920x1080",
    "720": "1280x720",
    "720p": "1280x720",
    "480": "854x480",
    "480p": "854x480"
  };
  return map[value] || String(quality || "1920x1080");
}

function qualityFromResolution(resolution) {
  const value = String(resolution || "");
  if (value.includes("2160")) return "2160";
  if (value.includes("1440")) return "1440";
  if (value.includes("1080")) return "1080";
  if (value.includes("720")) return "720";
  if (value.includes("480")) return "480";
  return "";
}

function hostFromUrl(value) {
  try {
    return new URL(String(value || "")).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function safeFilePart(value) {
  const safe = String(value || "video")
    .normalize("NFC")
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[ ._]+|[ ._]+$/g, "");
  return safe.slice(0, 80) || "video";
}

function killProcessTree(child) {
  if (!child || child.killed) return;
  if (process.platform === "win32" && child.pid) {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
    return;
  }
  child.kill("SIGTERM");
}

// The queue of the last run, restored last: the restore reaches helpers and constants from all over this file, and
// called near the top it hit MISSING_RED_SEC before its declaration (1.9.0: every row was lost at each start).
if (gotSingleInstanceLock) loadDownloadQueue();
