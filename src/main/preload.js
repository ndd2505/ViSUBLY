const { contextBridge, ipcRenderer, webUtils } = require("electron");

// Returns an unsubscribe function, like the existing on* helpers.
const subscribe = (channel) => (callback) => {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

// Theme + version are needed before the first paint (no light/dark flash, intro gating).
let bootInfo = { theme: "dark", resolvedTheme: "dark", version: "" };
try {
  bootInfo = { ...bootInfo, ...ipcRenderer.sendSync("app:bootInfoSync") };
} catch {
  // Defaults are fine; the renderer refreshes settings asynchronously.
}

const settingsApi = {
  get: () => ipcRenderer.invoke("settings:get"),
  update: (partial) => ipcRenderer.invoke("settings:update", partial),
  selectDownloadDir: () => ipcRenderer.invoke("settings:selectDownloadDir"),
  onChange: subscribe("settings:changed")
};

const captureApi = {
  onIncoming: subscribe("capture:incoming"),
  confirm: (payload) => ipcRenderer.invoke("capture:confirm", payload),
  dismiss: (captureId) => ipcRenderer.invoke("capture:dismiss", captureId),
  duplicates: (captureId, name) => ipcRenderer.invoke("capture:duplicates", { captureId, name }),
  prepareManual: (source) => ipcRenderer.invoke("capture:prepareManual", { source }),
  createPairingCode: () => ipcRenderer.invoke("capture:createPairingCode"),
  info: () => ipcRenderer.invoke("capture:info"),
  revokeAll: () => ipcRenderer.invoke("capture:revokeAll")
};

const downloadApi = {
  getState: () => ipcRenderer.invoke("download:getState"),
  prepareItem: (payload) => ipcRenderer.invoke("download:prepare", payload),
  enqueueItems: (items) => ipcRenderer.invoke("download:enqueue", items),
  startQueue: (options) => ipcRenderer.invoke("download:start", options),
  cancelItem: (itemId) => ipcRenderer.invoke("download:cancel", itemId),
  stopRecording: (itemId) => ipcRenderer.invoke("download:stopRecording", itemId),
  retryItem: (itemId) => ipcRenderer.invoke("download:retry", itemId),
  pauseItem: (itemId) => ipcRenderer.invoke("download:pause", itemId),
  resumeItem: (itemId) => ipcRenderer.invoke("download:resume", itemId),
  startNow: (itemId) => ipcRenderer.invoke("download:startNow", itemId),
  moveItem: (itemId, where) => ipcRenderer.invoke("download:move", itemId, where),
  bulk: (op, ids) => ipcRenderer.invoke("download:bulk", op, ids || null),
  dismissRestart: () => ipcRenderer.invoke("download:dismissRestart"),
  resolveMissing: (itemId, choice) => ipcRenderer.invoke("download:resolveMissing", itemId, choice),
  unblockItem: (itemId, options) => ipcRenderer.invoke("download:unblock", itemId, options),
  removeItem: (itemId) => ipcRenderer.invoke("download:remove", itemId),
  clearCompleted: () => ipcRenderer.invoke("download:clearCompleted"),
  openOutput: (itemId) => ipcRenderer.invoke("download:openOutput", itemId),
  revealOutput: (itemId) => ipcRenderer.invoke("download:revealOutput", itemId),
  openDownloadDir: () => ipcRenderer.invoke("download:openDir"),
  onEvent: subscribe("download:event"),
  onState: subscribe("download:state"),
  onFocus: subscribe("download:focus")
};

contextBridge.exposeInMainWorld("visublyDesktop", {
  platform: process.platform,
  boot: bootInfo,
  minimize: () => ipcRenderer.invoke("window:minimize"),
  toggleMaximize: () => ipcRenderer.invoke("window:toggleMaximize"),
  close: () => ipcRenderer.invoke("window:close"),
  selectVideo: () => ipcRenderer.invoke("dialog:selectVideo"),
  selectVideoFolder: () => ipcRenderer.invoke("dialog:selectVideoFolder"),
  selectSubtitle: () => ipcRenderer.invoke("dialog:selectSubtitle"),
  readTextFile: (filePath) => ipcRenderer.invoke("file:readText", filePath),
  readSubtitleText: (filePath) => ipcRenderer.invoke("file:readSubtitleText", filePath),
  checkFiles: (paths) => ipcRenderer.invoke("file:exists", paths),
  openInSystemPlayer: (filePath) => ipcRenderer.invoke("media:openInSystemPlayer", filePath),
  // Âm thanh (audio-tools.js): sound type of a file, loudness, "Thêm bản tiếng" (AAC track), Windows volume mixer.
  audio: {
    probe: (filePath) => ipcRenderer.invoke("audio:probe", filePath),
    loudness: (filePath) => ipcRenderer.invoke("audio:loudness", filePath),
    addTrack: (payload) => ipcRenderer.invoke("audio:addTrack", payload || {}),
    cancelTrack: (payload) => ipcRenderer.invoke("audio:cancelTrack", payload || {}),
    openMixer: () => ipcRenderer.invoke("audio:openMixer"),
    onFixProgress: subscribe("audio:fixProgress"),
    // Volume keys / knob routed to the player while it plays to a non-default speaker (main.js setVolumeKeys).
    volumeKeys: (on) => ipcRenderer.invoke("media:volumeKeys", Boolean(on)),
    onVolumeKey: subscribe("media:volumeKey")
  },
  toFileUrl: (filePath) => ipcRenderer.invoke("media:toFileUrl", filePath),
  scanVideoFolder: (folderPath, options) => ipcRenderer.invoke("media:scanVideoFolder", folderPath, options),
  scanVideoFolders: (folderPaths) => ipcRenderer.invoke("media:scanVideoFolders", folderPaths),
  // Dropped File -> absolute path (File.path is gone in newer Electron).
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || "";
    } catch {
      return "";
    }
  },
  fileKinds: (paths) => ipcRenderer.invoke("file:kinds", paths),
  findMatchingSubtitle: (videoPath) => ipcRenderer.invoke("media:findMatchingSubtitle", videoPath),
  // "Khi xong tất cả" (session only): none | quit | sleep | shutdown, with a countdown (15 s / 60 s) that can be cancelled.
  power: {
    getAfterAll: () => ipcRenderer.invoke("power:getAfterAll"),
    setAfterAll: (action) => ipcRenderer.invoke("power:setAfterAll", action),
    cancelAfterAll: () => ipcRenderer.invoke("power:cancelAfterAll"),
    runAfterAllNow: () => ipcRenderer.invoke("power:runAfterAllNow"),
    onAfterAll: subscribe("power:afterAll")
  },
  airplay: {
    start: () => ipcRenderer.invoke("airplay:start"),
    stop: () => ipcRenderer.invoke("airplay:stop"),
    info: () => ipcRenderer.invoke("airplay:info"),
    respondPairing: (requestId, allow) => ipcRenderer.invoke("airplay:respondPairing", { requestId, allow }),
    listDevices: () => ipcRenderer.invoke("airplay:listDevices"),
    revokeDevice: (id) => ipcRenderer.invoke("airplay:revokeDevice", id),
    revokeAllDevices: () => ipcRenderer.invoke("airplay:revokeAllDevices"),
    httpsStatus: () => ipcRenderer.invoke("airplay:httpsStatus"),
    httpsRetry: () => ipcRenderer.invoke("airplay:httpsRetry"),
    onHttpsChanged: subscribe("airplay:https-changed"),
    onPairingResolved: subscribe("airplay:pairing-resolved"),
    onDevicesChanged: subscribe("airplay:devices-changed"),
    onPairingRequested: subscribe("airplay:pairing-requested"),
    onPairingSuccess: (callback) => {
      const listener = () => callback();
      ipcRenderer.on("airplay:pairing-success", listener);
      return () => ipcRenderer.removeListener("airplay:pairing-success", listener);
    },
    onPowerState: subscribe("airplay:power-state")
  },
  // Shared "Xem tiếp" of library videos (watch-state.js): the PC player, the iPhone Remote and the TV write here.
  watch: {
    list: (limit) => ipcRenderer.invoke("watch:list", limit),
    get: (filePath) => ipcRenderer.invoke("watch:get", filePath),
    save: (entry) => ipcRenderer.invoke("watch:save", entry),
    remove: (filePath) => ipcRenderer.invoke("watch:remove", filePath),
    clear: () => ipcRenderer.invoke("watch:clear"),
    importOld: (entries) => ipcRenderer.invoke("watch:importOld", entries),
    onChanged: subscribe("watch:changed")
  },
  download: downloadApi,
  settings: settingsApi,
  video: {
    getEnhanceStatus: () => ipcRenderer.invoke("video:getEnhanceStatus"),
    setEnhance: (on) => ipcRenderer.invoke("video:setEnhance", on),
    reportStutter: (info) => ipcRenderer.invoke("video:reportStutter", info),
    onEnhanceChanged: subscribe("video:enhance-changed"),
    // enhance-live.js stutter guard: GPU load samples while a video is being enhanced, and its decisions (logged).
    watchGpu: (on) => ipcRenderer.invoke("video:watchGpu", on),
    onGpuLoad: subscribe("video:gpu-load"),
    guardEvent: (info) => ipcRenderer.invoke("video:guardEvent", info),
    // Seek bar pictures of a file on this PC: { ok, cloud, data } / keep them (seek-preview.js).
    seekPreviewOpen: (filePath) => ipcRenderer.invoke("video:seekPreviewOpen", filePath),
    seekPreviewSave: (filePath, data) => ipcRenderer.invoke("video:seekPreviewSave", filePath, data)
  },
  upscale: {
    getState: () => ipcRenderer.invoke("upscale:getState"),
    probe: (force) => ipcRenderer.invoke("upscale:probe", force),
    watchStats: (on) => ipcRenderer.invoke("upscale:watchStats", on),
    selectVideo: () => ipcRenderer.invoke("upscale:selectVideo"),
    setVideo: (filePath) => ipcRenderer.invoke("upscale:setVideo", filePath),
    clearVideo: () => ipcRenderer.invoke("upscale:clearVideo"),
    describe: (choice) => ipcRenderer.invoke("upscale:describe", choice),
    start: (choice) => ipcRenderer.invoke("upscale:start", choice),
    pause: () => ipcRenderer.invoke("upscale:pause"),
    resume: () => ipcRenderer.invoke("upscale:resume"),
    cancel: () => ipcRenderer.invoke("upscale:cancel"),
    dismiss: () => ipcRenderer.invoke("upscale:dismiss"),
    reveal: (filePath) => ipcRenderer.invoke("upscale:reveal", filePath),
    compare: (options) => ipcRenderer.invoke("upscale:compare", options),
    compareCancel: () => ipcRenderer.invoke("upscale:compareCancel"),
    compareClose: () => ipcRenderer.invoke("upscale:compareClose"),
    // "quit" | "hide" (to the tray; options.remember: from now on whenever something runs)
    confirmClose: (choice, options) => ipcRenderer.invoke("app:confirmClose", choice, options),
    onDevice: subscribe("upscale:device"),
    onStats: subscribe("upscale:stats"),
    onJob: subscribe("upscale:job"),
    onCompareProgress: subscribe("upscale:compare-progress"),
    onCloseRequest: subscribe("app:close-request"),
    // The window went to the tray: the player pauses.
    onHidden: subscribe("app:hidden")
  },
  // Vault / "Kho riêng" (vault-ipc.js). Every call resolves to { ok, ...result } or { ok: false, error }.
  // Media: <video src="visubly-vault://media/<id>">, thumbnails: <img src="visubly-vault://thumb/<id>">.
  vault: {
    getState: () => ipcRenderer.invoke("vault:getState"),
    setCover: (id, jpeg) => ipcRenderer.invoke("vault:setCover", { id, jpeg }),
    pickCoverImage: () => ipcRenderer.invoke("vault:pickCoverImage"),
    clipboardImage: () => ipcRenderer.invoke("vault:clipboardImage"),
    // An image dragged onto "Đổi ảnh bìa": a file from Explorer (path) or a picture from a web page (http(s) URL).
    readCoverImage: (filePath) => ipcRenderer.invoke("vault:readCoverImage", { path: filePath }),
    fetchCoverImage: (url) => ipcRenderer.invoke("vault:fetchCoverImage", { url }),
    prioritizeJob: (id, now = false) => ipcRenderer.invoke("vault:prioritizeJob", { id, now }),
    reload: () => ipcRenderer.invoke("vault:reload"),
    selectFolder: () => ipcRenderer.invoke("vault:selectFolder"),
    inspectFolder: (dir) => ipcRenderer.invoke("vault:inspectFolder", { dir }),
    listDrives: () => ipcRenderer.invoke("vault:listDrives"),
    // Kho trên nhiều ổ (1.7.0)
    dismissRestored: () => ipcRenderer.invoke("vault:dismissRestored"),
    moveToDrive: (opts) => ipcRenderer.invoke("vault:moveToDrive", opts || {}),
    dismissHaltedMoves: () => ipcRenderer.invoke("vault:dismissHaltedMoves"),
    snoozeHealth: (opts) => ipcRenderer.invoke("vault:snoozeHealth", opts),
    checkStart: () => ipcRenderer.invoke("vault:checkStart"),
    checkResult: () => ipcRenderer.invoke("vault:checkResult"),
    checkMark: (opts) => ipcRenderer.invoke("vault:checkMark", opts),
    checkClean: (opts) => ipcRenderer.invoke("vault:checkClean", opts),
    checkRepair: (opts) => ipcRenderer.invoke("vault:checkRepair", opts),
    checkSaveReport: (opts) => ipcRenderer.invoke("vault:checkSaveReport", opts),
    downloadDrive: (opts) => ipcRenderer.invoke("vault:downloadDrive", opts || {}),
    drives: () => ipcRenderer.invoke("vault:drives"),
    addMember: (dir) => ipcRenderer.invoke("vault:addMember", { dir }),
    addCloudMember: (dir) => ipcRenderer.invoke("vault:addMember", { cloud: "icloud", dir: dir || "" }),
    removeMember: (id, forget = false) => ipcRenderer.invoke("vault:removeMember", { id, forget }),
    setPrimary: (id) => ipcRenderer.invoke("vault:setPrimary", { id }),
    makePreviews: (ids) => ipcRenderer.invoke("vault:makePreviews", { ids: ids || null }),
    rescan: () => ipcRenderer.invoke("vault:rescan"),
    setFolder: (dir, mode) => ipcRenderer.invoke("vault:setFolder", { dir, mode }),
    forgetKnown: (dir) => ipcRenderer.invoke("vault:forgetKnown", { dir }),
    updatePrefs: (prefs) => ipcRenderer.invoke("vault:updatePrefs", prefs),
    unlock: (pin) => ipcRenderer.invoke("vault:unlock", { pin }),
    // Bảo mật Kho (1.11): the 6-digit code after the PIN, "Quay lại" from it, the code on / moved / off, the log.
    unlockCode: (code) => ipcRenderer.invoke("vault:unlockCode", { code }),
    unlockCancel: () => ipcRenderer.invoke("vault:unlockCancel"),
    openWindowsSettings: (page) => ipcRenderer.invoke("vault:openWindowsSettings", { page }),
    unlockRecovery: (code, newPin, pinSpec) => ipcRenderer.invoke("vault:unlockRecovery", { code, newPin, pinSpec }),
    totpBegin: (auth = {}) => ipcRenderer.invoke("vault:totpBegin", { pin: auth.pin, code: auth.code }),
    totpConfirm: (code) => ipcRenderer.invoke("vault:totpConfirm", { code }),
    totpCancel: () => ipcRenderer.invoke("vault:totpCancel"),
    totpDisable: (code) => ipcRenderer.invoke("vault:totpDisable", { code }),
    unlockLog: () => ipcRenderer.invoke("vault:unlockLog"),
    ackUnlockAlert: () => ipcRenderer.invoke("vault:ackUnlockAlert"),
    clearUnlockLog: (auth = {}) => ipcRenderer.invoke("vault:clearUnlockLog", { pin: auth.pin, code: auth.code }),
    lock: (force) => ipcRenderer.invoke("vault:lock", { force }),
    enableLock: (pin, options = {}) => ipcRenderer.invoke("vault:enableLock", { pin, ...options }),
    encryptAll: () => ipcRenderer.invoke("vault:encryptAll"),
    disableLock: (pin, code) => ipcRenderer.invoke("vault:disableLock", { pin, code }),
    changePin: (oldPin, newPin, opts = {}) => ipcRenderer.invoke("vault:changePin", { oldPin, newPin, code: opts.code, pinSpec: opts.pinSpec }),
    newRecoveryCode: (pin, code) => ipcRenderer.invoke("vault:newRecoveryCode", { pin, code }),
    list: () => ipcRenderer.invoke("vault:list"),
    prepareImport: (paths, group) => ipcRenderer.invoke("vault:prepareImport", { paths, group }),
    encoders: (force) => ipcRenderer.invoke("vault:encoders", { force }),
    pickSources: (folders) => ipcRenderer.invoke("vault:pickSources", { folders }),
    importFiles: (files, options = {}) => ipcRenderer.invoke("vault:import", { files, ...options }),
    selectExportDir: () => ipcRenderer.invoke("vault:selectExportDir"),
    exportItems: (ids, destDir, removeFromVault, auth = {}) => ipcRenderer.invoke("vault:export", { ids, destDir, removeFromVault, pin: auth.pin, code: auth.code }),
    deleteItems: (ids) => ipcRenderer.invoke("vault:deleteItems", { ids }),
    rename: (id, title) => ipcRenderer.invoke("vault:rename", { id, title }),
    setSubMark: (ids, on) => ipcRenderer.invoke("vault:setSubMark", { ids, on }),
    setResume: (id, position, watched) => ipcRenderer.invoke("vault:setResume", { id, position, watched }),
    setGroup: (ids, group) => ipcRenderer.invoke("vault:setGroup", { ids, group }),
    updateFolder: (name, changes = {}) => ipcRenderer.invoke("vault:updateFolder", { name, ...changes }),
    createFolder: (name, details = {}) => ipcRenderer.invoke("vault:createFolder", { name, ...details }),
    deleteFolder: (name) => ipcRenderer.invoke("vault:deleteFolder", { name }),
    readSubtitle: (id, index) => ipcRenderer.invoke("vault:readSubtitle", { id, index }),
    pickSubtitles: () => ipcRenderer.invoke("vault:pickSubtitles"),
    inspectSubtitles: (paths) => ipcRenderer.invoke("vault:inspectSubtitles", { paths }),
    // keep: indexes of the current subtitles in the new order (the first plays by default); add: subtitle file paths.
    setSubtitles: (id, keep, add = []) => ipcRenderer.invoke("vault:setSubtitles", { id, keep, add }),
    jobs: () => ipcRenderer.invoke("vault:jobs"),
    cancelJob: (id) => ipcRenderer.invoke("vault:cancelJob", { id }),
    retryJob: (id) => ipcRenderer.invoke("vault:retryJob", { id }),
    confirmJob: (id) => ipcRenderer.invoke("vault:confirmJob", { id }),
    scanGaps: (file) => ipcRenderer.invoke("vault:scanGaps", { path: file }),
    removeJob: (id) => ipcRenderer.invoke("vault:removeJob", { id }),
    clearFinishedJobs: () => ipcRenderer.invoke("vault:clearFinishedJobs"),
    pauseJobs: () => ipcRenderer.invoke("vault:pauseJobs"),
    resumeJobs: () => ipcRenderer.invoke("vault:resumeJobs"),
    pauseJob: (id) => ipcRenderer.invoke("vault:pauseJob", { id }),
    resumeJob: (id) => ipcRenderer.invoke("vault:resumeJob", { id }),
    setPlayback: (active) => ipcRenderer.invoke("vault:setPlayback", { active }),
    // "Đang chờ mã hoá": the player holds a staging copy (job id) or lets it go ("").
    holdStaging: (jobId) => ipcRenderer.invoke("vault:holdStaging", { jobId: jobId || "" }),
    // Kho trên iCloud GĐ4: watch a video only on the cloud (downloaded first), keep it here or free it again.
    cloudInfo: (id) => ipcRenderer.invoke("vault:cloudInfo", { id }),
    cloudFetch: (id, keep) => ipcRenderer.invoke("vault:cloudFetch", { id, keep: Boolean(keep) }),
    cloudCancel: (id) => ipcRenderer.invoke("vault:cloudCancel", { id }),
    cloudProgress: (id) => ipcRenderer.invoke("vault:cloudProgress", { id }),
    cloudKeep: (id, keep) => ipcRenderer.invoke("vault:cloudKeep", { id, keep: Boolean(keep) }),
    holdCloud: (id) => ipcRenderer.invoke("vault:holdCloud", { id: id || "" }),
    // Kho trên iCloud GĐ5: a folder of iCloud Drive into the Kho there.
    pickCloudFolder: () => ipcRenderer.invoke("vault:pickCloudFolder"),
    cloudImportPlan: (dir) => ipcRenderer.invoke("vault:cloudImportPlan", { dir }),
    cloudImport: (payload) => ipcRenderer.invoke("vault:cloudImport", payload || {}),
    touch: () => ipcRenderer.invoke("vault:touch"),
    onState: subscribe("vault:state"),
    onJobs: subscribe("vault:jobs"),
    // Live GPU (3D / NVENC / NVDEC / W) and CPU load for the Tiến trình meters, while asked for.
    monitor: (on) => ipcRenderer.invoke("vault:monitor", { on: Boolean(on) }),
    onMonitor: subscribe("vault:monitor"),
    onLocked: subscribe("vault:locked"),
    // The PIN was typed on the iPhone Remote: { device }
    onRemoteUnlocked: subscribe("vault:remoteUnlocked"),
    onPanic: subscribe("vault:panic"),
    onCodeExpired: subscribe("vault:codeExpired")
  },
  relaunch: () => ipcRenderer.invoke("app:relaunch"),
  app: {
    getInfo: () => ipcRenderer.invoke("app:getInfo"),
    diskSpace: () => ipcRenderer.invoke("app:diskSpace"),
    openExtensionFolder: () => ipcRenderer.invoke("app:openExtensionFolder"),
    // Files opened from Windows: pull the ones queued before boot, then listen for more.
    takeOpenFiles: () => ipcRenderer.invoke("app:takeOpenFiles"),
    onOpenFiles: subscribe("app:open-files")
  },
  capture: captureApi,
  // MEGA links: list the files of a shared link, queue the chosen videos; onIncoming = a link sent from Chrome.
  mega: {
    list: (link) => ipcRenderer.invoke("mega:list", link),
    enqueue: (payload) => ipcRenderer.invoke("mega:enqueue", payload),
    onIncoming: subscribe("mega:incoming")
  },
  // iCloud Drive / OneDrive: is a video only on the cloud (size, free space), download it on ask, cancel that.
  cloud: {
    info: (filePath) => ipcRenderer.invoke("cloud:info", filePath),
    download: (filePath) => ipcRenderer.invoke("cloud:download", filePath),
    cancel: (filePath) => ipcRenderer.invoke("cloud:cancel", filePath),
    mark: (paths) => ipcRenderer.invoke("cloud:mark", paths)
  }
});
