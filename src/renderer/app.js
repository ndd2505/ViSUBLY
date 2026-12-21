"use strict";

const noopSubscribe = () => () => {};
const desktopOnly = async () => ({ ok: false, error: "Tính năng này chỉ có trong ứng dụng ViSUBLY." });

// Plain-browser fallback (no Electron preload): every screen still renders and
// actions report that they need the desktop app. No fake data.
const desktop = window.visublyDesktop || {
  platform: navigator.platform.toLowerCase().includes("mac") ? "darwin" : "win32",
  boot: { theme: "dark", resolvedTheme: "dark", version: "" },
  minimize: () => {},
  toggleMaximize: () => {},
  close: () => {},
  selectVideo: async () => null,
  selectVideoFolder: async () => null,
  selectSubtitle: async () => null,
  readSubtitleText: async () => "",
  checkFiles: async () => ({}),
  openInSystemPlayer: desktopOnly,
  toFileUrl: async (filePath) => localPathToFileUrl(filePath),
  scanVideoFolder: async () => null,
  findMatchingSubtitle: async () => null,
  airplay: {
    start: async () => {
      throw new Error("Remote chỉ chạy trong ứng dụng ViSUBLY.");
    },
    stop: async () => ({ ok: true }),
    info: async () => null,
    onPairingRequested: noopSubscribe,
    onPairingSuccess: noopSubscribe,
    onPowerState: noopSubscribe
  },
  download: {
    getState: async () => ({ items: [], parallelItems: 2, downloadDir: "" }),
    enqueueItems: desktopOnly,
    startQueue: desktopOnly,
    cancelItem: desktopOnly,
    retryItem: desktopOnly,
    pauseItem: desktopOnly,
    resumeItem: desktopOnly,
    startNow: desktopOnly,
    moveItem: desktopOnly,
    bulk: desktopOnly,
    dismissRestart: desktopOnly,
    removeItem: desktopOnly,
    clearCompleted: desktopOnly,
    openOutput: desktopOnly,
    revealOutput: desktopOnly,
    openDownloadDir: desktopOnly,
    onEvent: noopSubscribe,
    onState: noopSubscribe
  },
  settings: {
    get: async () => null,
    update: async () => null,
    selectDownloadDir: async () => ({ canceled: true }),
    onChange: noopSubscribe
  },
  app: {
    getInfo: async () => null,
    diskSpace: async () => null,
    openExtensionFolder: desktopOnly
  },
  capture: {
    onIncoming: noopSubscribe,
    confirm: desktopOnly,
    dismiss: async () => ({ ok: true }),
    duplicates: async () => ({ ok: false, matches: [] }),
    prepareManual: desktopOnly,
    createPairingCode: desktopOnly,
    info: async () => null,
    revokeAll: desktopOnly
  }
};

const root = document.getElementById("app-root");
const folderPageSize = 120;
const playerControlsIdleMs = 2500;
const playerPrefsKey = "visubly.player.prefs";
const recentKey = "visubly.recent.v1";
const introKey = "visubly.intro.seenVersion";
const maxRecentEntries = 3; // "Xem tiếp" keeps the last 3 videos only
const recentSaveIntervalMs = 5000;
const chromePollMs = 4000;
const introDurationMs = 1200;
// "recording" = Ghi từ trình phát (a page player streamed by the Chrome extension; see recordingStatusText).
const activeStatuses = new Set(["active", "preparing", "muxing", "recording"]);
const screenTitles = {
  home: "Trang chủ",
  download: "Tải xuống",
  folder: "Thư viện",
  player: "Trình phát",
  upscale: "Nâng cấp video",
  vault: "Kho riêng",
  "vault-jobs": "Tiến trình",
  settings: "Cài đặt"
};
const systemDarkQuery = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;

const state = {
  screen: "home",
  sidebarCollapsed: false, // session only: never saved, so each launch starts expanded
  afterAll: { action: "none", waiting: false, pending: null }, // "Khi xong tất cả" (main after-all.js, session only)
  intro: false,
  theme: { mode: "dark", resolved: "dark" },
  info: null,
  settings: null,
  chrome: { known: false, running: false, pairedClients: 0, error: "" },
  disk: null,
  download: {
    items: [],
    parallelItems: 2,
    downloadDir: "",
    filter: "all",
    expandedLogId: "",
    actionError: "",
    // 20/12: ticked rows, the last one ticked (Shift range), the row whose ⋯ menu is open, an inline ask
    // ({ id, kind: "cancel" | "pause" } or { kind: "pauseAll" | "selRemove" }), main's restart / disk info.
    selected: [],
    lastSelected: "",
    menu: "",
    confirm: null,
    restart: null,
    disk: null,
    maxRunNow: 4
  },
  paste: { home: "", download: "", busy: "", error: "", errorFor: "" },
  capture: { queue: [], handled: 0, name: "", quality: "", toVault: false, cover: true, vaultGroup: "", vaultNewName: "", lastVaultGroup: "", dups: [], replaceOn: null, continueMode: "old", busy: false, error: "" },
  pairing: { code: "", expiresAt: 0, loading: false, error: "", confirmRevoke: false, notice: "", showGuide: false },
  // Settings: which groups are open (null = not loaded from localStorage yet) and the search box text.
  settingsOpen: null,
  settingsQuery: "",
  recent: [],
  player: {
    videoPath: "",
    videoUrl: "",
    displayName: "",
    srtPath: "",
    cues: [],
    subtitleNotice: "",
    mediaError: null,
    sourceToken: 0,
    currentTime: 0,
    resumeAt: 0,
    duration: 0,
    playing: false,
    theater: false,
    fullscreen: false,
    muted: false,
    volume: 0.8,
    lastVolume: 0.8,
    activeCueIndex: -1,
    subtitleOn: true,
    folderContext: null,
    vault: null, // { id, title } while a Kho riêng video plays (vault.js); never saved to recents
    style: {
      fontSize: 19,
      bottom: 58,
      background: false,
      outline: true
    }
  },
  folder: {
    path: "",
    name: "",
    videos: [],
    visibleLimit: folderPageSize,
    renderReady: true,
    scanning: false,
    error: "",
    scannedAt: "",
    skippedFolders: 0,
    truncated: false,
    pendingScrollPath: ""
  },
  remote: {
    qrUrl: null,
    testUrl: null,
    loading: false,
    pairingPin: null,
    pairingActive: false,
    pairingRequestId: "",
    pairingDevice: "",
    devices: [],
    running: false,
    awake: false,
    awakeReason: "",
    // HTTPS address for the iPhone (airplay:httpsStatus): { enabled, name: { state, host, notAfter, error, retryAt }, server: { ready, host, port } }
    https: null,
    httpsReady: false
  },
  // Real-time GPU video super resolution status from the main process (video:getEnhanceStatus).
  enhance: null
};

let folderThumbTimer = null;
let folderRenderTimer = null;
let downloadRenderTimer = null;
let playerControlsIdleTimer = null;
let playerControlsHidden = false;
let playerScrubbing = false;
let playerScrubFrame = 0;
let playerScrubPendingTime = null;
let playerKeyboardModality = false;
let playerLastPointer = { x: -1, y: -1 };
let playerFolderCenteredPath = "";
let reuseMainPlayerVideo = false;
let lastRenderedScreen = "";
let lastRenderedModalKey = "";
let lastRenderedOverlays = ""; // the dialogs' HTML as last drawn (render() keeps them when it comes out the same)
let folderThumbActive = 0;
let folderThumbQueue = [];
const maxFolderThumbLoads = 1;
let introTimer = null;
let pairingTimer = null;
let chromePollTimer = null;
let toastTimer = null;
let lastRecentSaveAt = 0;
let dialogFocusedFor = "";
let dialogReturnFocus = "";

const iconPaths = {
  tv: '<rect x="3" y="4.5" width="18" height="12.5" rx="2"/><path d="M8 20.5h8M12 17v3.5"/>',
  home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M4 20h16"/>',
  library: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  player: '<path d="M7 5l12 7-12 7z"/>',
  sparkle: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 16v4M17 18h4"/>',
  compare: '<path d="M12 3v18"/><path d="M4 7h5v10H4z"/><path d="M15 7h5v10h-5z"/>',
  gpu: '<rect x="5" y="5" width="14" height="14" rx="2"/><path d="M9 9h6v6H9zM9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>',
  warn: '<path d="M12 3l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  play: '<path d="M8 5v14l11-7z"/>',
  subtitleAi: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M7 10h10M7 14h4M13 14h4"/>',
  sliders: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
  phone: '<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  video: '<path d="M4 6h11v12H4z"/><path d="m15 10 5-3v10l-5-3z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m16 16 4 4"/>',
  retry: '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1"/><path d="M3.5 4.5v4.6h4.6"/>',
  arrowUp: '<path d="M12 19V5"/><path d="m6 11 6-6 6 6"/>',
  arrowDown: '<path d="M12 5v14"/><path d="m6 13 6 6 6-6"/>',
  arrowL: '<path d="M19 12H5"/><path d="m11 6-6 6 6 6"/>',
  plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  x: '<path d="M6 6l12 12"/><path d="M18 6 6 18"/>',
  check: '<path d="m5 13 4 4L19 7"/>',
  volume: '<path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15 9.5a4 4 0 0 1 0 5"/><path d="M18 7a8 8 0 0 1 0 10"/>',
  volumeOff: '<path d="M11 5 6 9H3v6h3l5 4z"/><path d="m16 9 5 5"/><path d="m21 9-5 5"/>',
  captions: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 12h4"/><path d="M13 12h4"/><path d="M7 15h7"/>',
  theater: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 6v12"/><path d="M17 6v12"/><path d="M7 10h10"/><path d="M7 14h10"/>',
  fullscreen: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M16 3h3a2 2 0 0 1 2 2v3"/><path d="M8 21H5a2 2 0 0 1-2-2v-3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
  fullscreenExit: '<path d="M9 3v4a2 2 0 0 1-2 2H3"/><path d="M15 3v4a2 2 0 0 0 2 2h4"/><path d="M9 21v-4a2 2 0 0 0-2-2H3"/><path d="M15 21v-4a2 2 0 0 1 2-2h4"/>',
  pause: '<rect x="6.5" y="5" width="3.5" height="14" rx="1"/><rect x="14" y="5" width="3.5" height="14" rx="1"/>',
  rewind: '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1"/><path d="M3.5 4.5v4.6h4.6"/>',
  forward: '<path d="M20.5 12a8.5 8.5 0 1 1-2.6-6.1"/><path d="M20.5 4.5v4.6h-4.6"/>',
  skipPrev: '<path d="M6 5v14"/><path d="M19 5 9 12l10 7z"/>',
  skipNext: '<path d="M18 5v14"/><path d="M5 5l10 7-10 7z"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  unlock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.5-2"/>',
  vault: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="12" cy="12" r="3.2"/><path d="M12 8.8V7M12 17v-1.8M15.2 12H17M7 12h1.8M7 20v1M17 20v1"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  chevronRight: '<path d="m9 5 7 7-7 7"/>',
  power: '<path d="M12 3v9"/><path d="M6.3 6.3a8 8 0 1 0 11.4 0"/>',
  moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
  panelRight: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  chevronsLeft: '<path d="M11 17l-5-5 5-5M18 17l-5-5 5-5"/>',
  chevronsRight: '<path d="M13 17l5-5-5-5M6 17l5-5-5-5"/>',
  more: '<circle cx="5" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.7" fill="currentColor" stroke="none"/>',
  folderMove: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 13h6"/><path d="m13 10.5 2.5 2.5-2.5 2.5"/>',
  folderPlus: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 10v6"/><path d="M9 13h6"/>',
  out: '<path d="M14 4h6v6"/><path d="M20 4 10 14"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5L5 20"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3 6h.01M3 12h.01M3 18h.01"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3M14 9l2 2"/>',
  drive: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="12" cy="12" r="3.2"/><path d="M17.5 16.5h.01"/>',
  cloud: '<path d="M7 18.5h10.5a4 4 0 0 0 .55-7.96A6 6 0 0 0 6.5 9.2 4.7 4.7 0 0 0 7 18.5z"/>',
  cloudUp: '<path d="M7 18.5h10.5a4 4 0 0 0 .55-7.96A6 6 0 0 0 6.5 9.2 4.7 4.7 0 0 0 7 18.5z"/><path d="M12 16.2v-5.4M9.6 13l2.4-2.4 2.4 2.4"/>',
  cloudDown: '<path d="M7 18.5h10.5a4 4 0 0 0 .55-7.96A6 6 0 0 0 6.5 9.2 4.7 4.7 0 0 0 7 18.5z"/><path d="M12 10.6V16M9.6 13.8l2.4 2.4 2.4-2.4"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>'
};

function icon(name, options = {}) {
  const size = options.size || 18;
  const stroke = options.stroke || 2.2;
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round">${iconPaths[name] || iconPaths.home}</svg>`;
}

function playGlyph(size = 18) {
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5l11 7-11 7z"/></svg>`;
}

function btn(label, action, classes = "", iconName = "", attrs = "") {
  const iconHtml = iconName ? icon(iconName) : "";
  return `<button type="button" class="btn ${classes}" data-action="${action}" ${attrs}>${iconHtml}<span>${label}</span></button>`;
}

function setScreen(screen) {
  if (!screenTitles[screen]) return;
  if (state.screen === "player" && screen !== "player") suspendMainPlayerForNavigation();
  if (screen === "folder" && !state.folder.visibleLimit) state.folder.visibleLimit = folderPageSize;
  if (screen === "folder") {
    state.folder.renderReady = false;
    scheduleFolderRender();
  } else {
    cancelFolderRender();
  }
  const leavingUpscale = state.screen === "upscale" && screen !== "upscale";
  const leavingVault = state.screen === "vault" && screen !== "vault";
  state.screen = screen;
  if (leavingUpscale && typeof upscaleLeave === "function") upscaleLeave();
  if (screen === "upscale" && typeof upscaleEnter === "function") upscaleEnter();
  if (leavingVault && typeof vaultLeave === "function") vaultLeave();
  if ((screen === "vault" || screen === "vault-jobs") && typeof vaultEnter === "function") vaultEnter();
  if (screen === "download") refreshDiskSpace();
  if (screen === "settings") {
    state.pairing.confirmRevoke = false;
    refreshAppInfo();
    ensurePairingCode();
  }
  if (screen === "home") refreshRecent();
  render();
}

function updateDocumentTitle() {
  const title = `ViSUBLY · ${screenTitles[state.screen] || screenTitles.home}`;
  if (document.title !== title) document.title = title;
}

function render(options = {}) {
  updateDocumentTitle();
  // While the player stage is fullscreen, replacing root.innerHTML would remove the
  // fullscreen element and kick the user out of fullscreen. Patch the stage instead.
  if (renderPlayerWhileFullscreen()) return;

  const sameScreen = state.screen === lastRenderedScreen;
  const samePlayerScreen = sameScreen && state.screen === "player";
  const preserveScroll = options.preserveScroll ?? sameScreen;
  const scrollSnapshot = preserveScroll ? captureScrollSnapshot() : [];
  const focusSnapshot = captureFocus();
  const folderListMemory = samePlayerScreen ? capturePlayerFolderListScroll() : null;
  // Keep the playing <video> element alive across re-renders: re-inserting it in the
  // same task keeps decoding/playback going instead of reloading the file.
  const keptVideo = takeReusableMainPlayerVideo();
  reuseMainPlayerVideo = Boolean(keptVideo);
  const dialogOpen = Boolean(modalKey());
  // The same dialog is still open (e.g. download progress re-renders the screen behind it):
  // don't replay its entrance animation, or it flashes on every tick.
  const sameDialog = dialogOpen && modalKey() === lastRenderedModalKey;
  let head = "";
  let overlays = "";
  let tail = "";
  try {
    head = `
      ${renderTitlebar()}
      <div class="app ${state.sidebarCollapsed ? "is-side-collapsed" : ""}" ${dialogOpen ? "inert" : ""}>
        ${renderSidebar()}
        <main class="main">${renderScreen()}</main>
      </div>`;
    overlays = `
      ${renderCaptureDialog()}
      ${renderRemoteModal()}
      ${typeof renderMegaDialog === "function" ? renderMegaDialog() : ""}
      ${typeof renderUpscaleModals === "function" ? renderUpscaleModals() : ""}
      ${typeof renderVaultModals === "function" ? renderVaultModals() : ""}
      ${renderCloudDialog()}`;
    tail = `
      ${renderAfterAllBanner()}
      ${state.intro ? renderIntro() : ""}`;
  } finally {
    reuseMainPlayerVideo = false;
  }
  const steady = steadyKeys(root);
  // The same dialog still open: it keeps its DOM and only the screen behind it is redrawn. Drawn exactly as before
  // (a background tick: a vault move, download progress) it is left alone; changed (a box ticked, a row added) it is
  // patched in place (morphOverlays), so every list in it keeps its scroll, an open <select> does not close, typing
  // (Vietnamese IME) is not cut, the row under the mouse keeps its hover and nothing in it flashes or animates again.
  const keptOverlays = sameDialog && replaceAroundOverlays(head, tail) && (overlays === lastRenderedOverlays || morphOverlays(overlays));
  if (!keptOverlays) root.innerHTML = `<div class="shell">${head}<!--overlays-->${overlays}<!--/overlays-->${tail}</div>`;
  lastRenderedOverlays = overlays;
  markSteady(root, steady);
  if (sameDialog) root.querySelectorAll(".dialog-overlay").forEach((el) => el.classList.add("is-steady"));
  if (keptVideo) root.querySelector("[data-main-video-slot]")?.replaceWith(keptVideo);
  lastRenderedScreen = state.screen;
  lastRenderedModalKey = modalKey();
  attachDynamicHandlers({ folderListMemory });
  if (state.screen === "settings") highlightSettingsMatches();
  if (scrollSnapshot.length) restoreScrollSnapshot(scrollSnapshot, { immediate: sameScreen });
  restoreFocus(focusSnapshot);
  if (typeof vaultAfterRender === "function") vaultAfterRender();
}

/** Redraws everything in the shell but the dialogs (between the <!--overlays--> markers), which stay untouched.
 *  False when the last render did not leave the markers (then the caller redraws the whole shell). */
function replaceAroundOverlays(head, tail) {
  const marks = overlayMarkers();
  if (!marks) return false;
  const { shell, start, end } = marks;
  const fragment = (html) => {
    const t = document.createElement("template");
    t.innerHTML = html;
    return t.content;
  };
  while (shell.firstChild && shell.firstChild !== start) shell.firstChild.remove();
  while (end.nextSibling) end.nextSibling.remove();
  start.before(fragment(head));
  end.after(fragment(tail));
  return true;
}

/** The <!--overlays--> / <!--/overlays--> markers of the shell (null when the last render did not leave them). */
function overlayMarkers() {
  const shell = root.firstElementChild;
  if (!shell || !shell.classList.contains("shell")) return null;
  let start = null;
  let end = null;
  for (const node of shell.childNodes) {
    if (node.nodeType !== Node.COMMENT_NODE) continue;
    if (node.data === "overlays") start = node;
    else if (node.data === "/overlays") end = node;
  }
  if (!start || !end || start.compareDocumentPosition(end) !== Node.DOCUMENT_POSITION_FOLLOWING) return null;
  return { shell, start, end };
}

/**
 * Brings the open dialogs (between the overlay markers) up to date with new HTML by changing only what differs:
 * nodes that are still the same stay the same nodes. Ticking a box in a long list used to redraw the whole dialog,
 * which threw every list back to the top and made the row under the mouse flash. False: no markers to work in.
 */
function morphOverlays(html) {
  const marks = overlayMarkers();
  if (!marks) return false;
  const t = document.createElement("template");
  t.innerHTML = html;
  morphRange(marks.shell, marks.start, marks.end, [...t.content.childNodes]);
  return true;
}

// Pop-ups drawn in place with an entrance animation carry data-steady="<key>" (a vault ⋯ menu, the selection bar).
// A re-render that finds the same one already on screen marks it is-steady, so the animation does not play again:
// it flashed on every tick while a vault move or a download was running.
function steadyKeys(container) {
  return new Set([...container.querySelectorAll("[data-steady]")].map((el) => el.dataset.steady));
}

function markSteady(container, before) {
  if (!before.size) return;
  container.querySelectorAll("[data-steady]").forEach((el) => {
    if (before.has(el.dataset.steady)) el.classList.add("is-steady");
  });
}

// Full re-renders replace every node, so remember which control had focus (and the caret).
function captureFocus() {
  const element = document.activeElement;
  if (!element || element === document.body || !root.contains(element)) return null;
  if (element.closest("[data-player-stage]")) return null;
  const selector = focusSelector(element);
  if (!selector) return null;
  const snapshot = { selector };
  if (typeof element.selectionStart === "number") {
    snapshot.start = element.selectionStart;
    snapshot.end = element.selectionEnd;
  }
  return snapshot;
}

function focusSelector(element) {
  if (!element || element === document.body) return "";
  if (element.id) return `#${CSS.escape(element.id)}`;
  const parts = [];
  for (const attr of ["data-screen", "data-action", "data-vault", "data-id", "data-value", "data-path"]) {
    const value = element.getAttribute(attr);
    if (value !== null) parts.push(`[${attr}="${CSS.escape(value)}"]`);
  }
  return parts.join("");
}

function restoreFocus(snapshot) {
  if (!snapshot) return;
  const next = root.querySelector(snapshot.selector);
  if (!next || next === document.activeElement || next.disabled) return;
  if (next.closest("[inert]")) return;
  next.focus({ preventScroll: true });
  if (typeof snapshot.start === "number" && typeof next.setSelectionRange === "function") {
    try {
      next.setSelectionRange(snapshot.start, snapshot.end);
    } catch {
      // Some input types do not support selection ranges.
    }
  }
}

function modalKey() {
  // The cloud dialog sits on top of the others: its changes must redraw the dialogs even while another is open.
  const cloud = cloudModalKey();
  const base = baseModalKey();
  return cloud ? (base ? `${base}|${cloud}` : cloud) : base;
}

function baseModalKey() {
  const capture = state.capture.queue[0];
  if (capture) return `capture:${capture.captureId}`;
  if (state.remote.pairingActive) return `pair:${state.remote.pairingRequestId || state.remote.pairingPin}`;
  if (state.remote.qrUrl || state.remote.loading) return "qr";
  const megaKey = typeof megaModalKey === "function" ? megaModalKey() : "";
  if (megaKey) return megaKey;
  const upKey = typeof upscaleModalKey === "function" ? upscaleModalKey() : "";
  if (upKey) return upKey;
  if (typeof vaultModalKey === "function") return vaultModalKey();
  return "";
}

function takeReusableMainPlayerVideo() {
  if (state.screen !== "player" || !state.player.videoUrl) return null;
  const video = document.getElementById("mainPlayerVideo");
  if (!video) return null;
  if (video.dataset.sourceToken !== String(state.player.sourceToken)) return null;
  if (video.dataset.videoUrl !== state.player.videoUrl) return null;
  return video;
}

function renderPlayerWhileFullscreen() {
  if (state.screen !== "player" || !isPlayerStageFullscreen()) return false;
  const key = modalKey();
  if (key && key !== lastRenderedModalKey) {
    // A dialog (capture, pairing PIN, QR) must be visible: leave fullscreen, the
    // fullscreenchange handler then runs the full render.
    exitDocumentFullscreen().catch(() => {});
  }
  patchPlayerStage();
  return true;
}

function captureScrollSnapshot() {
  const selectors = [".main", ".screen", ".player-transcript", ".pv-side-body", ".folder-screen", ".dl-log", ".vault-imp-list", ".dialog.vault-import"];
  return selectors
    .map((selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      return { selector, left: element.scrollLeft, top: element.scrollTop };
    })
    .filter(Boolean);
}

function restoreScrollSnapshot(snapshot, options = {}) {
  const apply = () => {
    snapshot.forEach(({ selector, left, top }) => {
      const element = document.querySelector(selector);
      if (!element) return;
      element.scrollLeft = left;
      element.scrollTop = top;
    });
  };
  // Same-screen renders restore synchronously so the page never flashes to the top.
  if (options.immediate) apply();
  window.requestAnimationFrame(apply);
}

function scheduleFolderRender() {
  cancelFolderRender();
  folderRenderTimer = window.setTimeout(() => {
    folderRenderTimer = null;
    if (state.screen !== "folder") return;
    state.folder.renderReady = true;
    render();
  }, 80);
}

function cancelFolderRender() {
  if (!folderRenderTimer) return;
  window.clearTimeout(folderRenderTimer);
  folderRenderTimer = null;
}

function renderTitlebar() {
  const isMac = desktop.platform === "darwin";
  return `
    <header class="titlebar ${isMac ? "is-mac" : ""}">
      ${isMac ? `
        <div class="traffic-controls">
          <button type="button" class="traffic-dot red" data-action="close" aria-label="Đóng"></button>
          <button type="button" class="traffic-dot yellow" data-action="minimize" aria-label="Thu nhỏ"></button>
          <button type="button" class="traffic-dot green" data-action="maximize" aria-label="Phóng to"></button>
        </div>
      ` : ""}
      <span class="titlebar-title">ViSUBLY · ${escapeHtml(screenTitles[state.screen] || screenTitles.home)}</span>
      ${isMac ? "" : `
        <div class="window-controls">
          <button type="button" class="window-btn" data-action="minimize" aria-label="Thu nhỏ" title="Thu nhỏ"><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M1 6h10" stroke="currentColor" stroke-width="1.2"/></svg></button>
          <button type="button" class="window-btn" data-action="maximize" aria-label="Phóng to" title="Phóng to"><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1.5" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.2"/></svg></button>
          <button type="button" class="window-btn close" data-action="close" aria-label="Đóng" title="Đóng"><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M1.5 1.5l9 9M10.5 1.5l-9 9" stroke="currentColor" stroke-width="1.2"/></svg></button>
        </div>
      `}
    </header>
  `;
}

function renderSidebar() {
  const pending = state.download.items.filter((item) => item.status === "queued" || item.status === "retrying" || activeStatuses.has(item.status)).length;
  const version = state.info?.version || desktop.boot?.version || "";
  return `
    <aside class="sidebar ${state.sidebarCollapsed ? "is-collapsed" : ""}" data-sidebar>
      <div class="brand season-${currentSeason()}">
        <img class="brand-logo" src="./assets/brand/visubly-egg-small${currentSeason() === "normal" ? "" : "-" + currentSeason()}.svg" width="32" height="32" alt="">
        <span class="brand-word wm" aria-label="ViSUBLY">V<span class="wm-i" aria-hidden="true">ı<span class="wm-dot"></span></span><span aria-hidden="true">SUBLY</span></span>
        ${version ? `<span class="version-pill" title="Phiên bản ${escapeAttr(version)}">${escapeHtml(version)}</span>` : ""}
      </div>
      <nav class="nav" aria-label="Điều hướng">
        ${navItem("home", "Trang chủ", "home")}
        ${navItem("download", "Tải xuống", "download", pending)}
        ${navItem("folder", "Thư viện", "library")}
        ${navItem("player", "Trình phát", "player")}
        ${typeof renderUpscaleNavItem === "function" ? renderUpscaleNavItem() : ""}
        <button type="button" class="nav-item is-soon" disabled aria-disabled="true" title="Phụ đề AI · Sắp có">
          ${icon("subtitleAi", { size: 20, stroke: 2 })}
          <span>Phụ đề AI</span>
          <span class="soon-badge">Sắp có</span>
        </button>
        <div class="nav-divider" role="separator"></div>
        ${typeof renderVaultNavItem === "function" ? `${renderVaultNavItem()}<div class="nav-divider" role="separator"></div>` : ""}
        ${navItem("settings", "Cài đặt", "sliders")}
      </nav>
      ${renderSidebarToggle()}
      ${renderChromeCard()}
    </aside>
  `;
}

function navItem(screen, label, iconName, count = 0) {
  const active = state.screen === screen;
  return `
    <button type="button" class="nav-item ${active ? "active" : ""}" data-screen="${screen}" title="${label}" ${active ? 'aria-current="page"' : ""}>
      ${icon(iconName, { size: 20, stroke: 2 })}
      <span>${label}</span>
      ${count ? `<span class="nav-count" aria-label="${count} video đang chờ">${count}</span>` : ""}
    </button>
  `;
}

// Collapsed = icons only (72 px). Kept for this run of the app only: every launch starts expanded.
/** Season of the logo (season.js); "normal" when the Cài đặt switch is off. */
function currentSeason() {
  if (desktop.boot?.season) return desktop.boot.season; // VISUBLY_SEASON preview
  const on = state.settings ? state.settings.seasonalTheme !== false : desktop.boot?.seasonal !== false;
  return on && window.visublySeason ? window.visublySeason.seasonFor(new Date()) : "normal";
}

function renderSidebarToggle() {
  const collapsed = Boolean(state.sidebarCollapsed);
  const label = collapsed ? "Mở rộng thanh bên" : "Thu gọn thanh bên";
  return `
    <button type="button" class="nav-item side-toggle" data-action="toggle-sidebar" aria-expanded="${collapsed ? "false" : "true"}" aria-label="${label}" title="${label}">
      ${icon(collapsed ? "chevronsRight" : "chevronsLeft", { size: 18, stroke: 2 })}
      <span>Thu gọn</span>
    </button>`;
}

function toggleSidebar() {
  state.sidebarCollapsed = !state.sidebarCollapsed;
  // Patch in place (no full render): the player's <video> and scroll positions stay untouched.
  document.querySelector(".app")?.classList.toggle("is-side-collapsed", state.sidebarCollapsed);
  requestAnimationFrame(syncPlayerWidthLayout); // more or less room for the player
  const sidebar = document.querySelector("[data-sidebar]");
  if (sidebar) {
    sidebar.outerHTML = renderSidebar();
    document.querySelector('[data-action="toggle-sidebar"]')?.focus();
  }
}

function chromeConnected() {
  return Boolean(state.chrome.running && state.chrome.pairedClients > 0);
}

function renderChromeCard() {
  const connected = chromeConnected();
  return `
    <div class="side-card" data-chrome-card>
      <div class="side-card-status"><span class="status-dot ${connected ? "is-ok" : "is-off"}"></span>${connected ? "Chrome đã kết nối" : "Chưa kết nối Chrome"}</div>
      <div class="side-card-text">${connected
        ? "Bấm “Tải bằng ViSUBLY” ngay trên video đang xem."
        : `Ghép nối tiện ích Chrome trong <button type="button" class="text-link" data-screen="settings" data-settings-group="chrome">Cài đặt</button> để tải video bằng một nút bấm.`}</div>
      <button type="button" class="btn secondary side-card-btn" data-action="start-remote" title="Remote iPhone · ${connected ? "Chrome đã kết nối" : "Chưa kết nối Chrome"}">${icon("phone", { size: 16, stroke: 2 })}<span>Remote iPhone</span><span class="side-card-dot status-dot ${connected ? "is-ok" : "is-off"}" aria-hidden="true"></span></button>
    </div>
  `;
}

function renderScreen() {
  if (state.screen === "download") return renderDownload();
  if (state.screen === "player") return renderPlayerStudio();
  if (state.screen === "folder") return renderFolderPlayer();
  if (state.screen === "settings") return renderSettings();
  if (state.screen === "upscale" && typeof renderUpscale === "function") return renderUpscale();
  if (state.screen === "vault" && typeof renderVault === "function") return renderVault();
  if (state.screen === "vault-jobs" && typeof renderVaultJobsScreen === "function") return renderVaultJobsScreen();
  return renderHome();
}

// ---------- Home ----------
function renderHome() {
  const counts = downloadCounts();
  const hideVault = typeof vaultHidesDownloads === "function" && vaultHidesDownloads();
  const activeAll = state.download.items.filter((item) => activeStatuses.has(item.status));
  const pausedAll = state.download.items.filter((item) => item.status === "paused" && !(hideVault && isPrivateDownload(item)));
  const active = [...(hideVault ? activeAll.filter((item) => !isPrivateDownload(item)) : activeAll), ...pausedAll].slice(0, 2);
  const privateActive = hideVault ? activeAll.filter(isPrivateDownload).length : 0;
  const resumeOn = state.settings?.saveResume !== false;
  const recent = resumeOn ? state.recent.slice(0, maxRecentEntries) : [];
  return `
    <section class="screen home-screen">
      <header class="page-head">
        <div class="eyebrow">GRAB · SUB · WATCH</div>
        <h1 class="h1 display">Hôm nay xem gì?</h1>
      </header>
      ${renderPasteBar("home")}
      <div class="stat-grid">
        ${statCard("Đang tải", counts.active)}
        ${statCard("Trong hàng đợi", counts.queued)}
        ${statCard("Xong hôm nay", counts.doneToday)}
      </div>
      <div class="home-grid">
        <section class="card home-card">
          <div class="card-head">
            <h2 class="h2">Đang tải</h2>
            <button type="button" class="text-link" data-screen="download">Xem tất cả</button>
          </div>
          ${privateActive ? renderPrivateDownloadsRow(privateActive, true) : ""}
          ${active.length
            ? active.map(renderHomeDownload).join("")
            : privateActive ? "" : `<p class="empty-text">${counts.queued ? `Không có video nào đang tải. ${counts.queued} video đang chờ trong hàng đợi.` : "Không có video nào đang tải. Dán link ở trên để bắt đầu."}</p>`}
        </section>
        <section class="card home-card">
          <div class="card-head">
            <h2 class="h2">Xem tiếp</h2>
            <button type="button" class="text-link" data-screen="folder">Mở thư viện</button>
          </div>
          ${recent.length
            ? `<div class="recent-list">${recent.map(renderRecentRow).join("")}</div>`
            : resumeOn
              ? `<p class="empty-text">Chưa có video nào. Video bạn mở trong Trình phát sẽ hiện ở đây để xem tiếp.</p>`
              : `<p class="empty-text">Đang tắt lưu vị trí xem tiếp. Bật lại trong <button type="button" class="text-link" data-screen="settings" data-settings-group="player">Cài đặt</button>.</p>`}
        </section>
      </div>
      ${renderSoonCard("Phụ đề tiếng Việt bằng AI", "Đang hoàn thiện. Trong lúc chờ, bạn vẫn nạp được file .srt ở Trình phát.", true)}
    </section>
  `;
}

function statCard(label, value) {
  return `<div class="card stat-card"><span class="stat-label">${label}</span><span class="stat-value">${value}</span></div>`;
}

function renderSoonCard(title, text, withIcon) {
  return `
    <section class="soon-card">
      ${withIcon ? `<span class="soon-icon">${icon("subtitleAi", { size: 22, stroke: 2 })}</span>` : ""}
      <div class="soon-copy">
        <div class="soon-title"><strong>${title}</strong><span class="soon-badge">Sắp có</span></div>
        <span>${text}</span>
      </div>
    </section>
  `;
}

/** Still headed into Kho riêng (not a vault import that failed and left the file in the download folder). */
function isPrivateDownload(item) {
  return Boolean(item && item.toVault && !(item.status === "done" && item.vault && item.vault.state === "failed"));
}

function renderPrivateDownloadsRow(count, compact = false) {
  return `
    <div class="dl-private ${compact ? "is-compact" : ""}">
      <span class="dl-private-icon" aria-hidden="true">${icon("lock", { size: 18, stroke: 2 })}</span>
      <span class="dl-private-text"><strong>${count} video riêng tư đang tải hoặc chờ vào Kho riêng</strong><span class="row-meta">Kho riêng đang khoá nên tên được ẩn. Mở khoá Kho để xem.</span></span>
      <button type="button" class="btn small outline" data-screen="vault">Mở Kho riêng</button>
    </div>`;
}

function renderHomeDownload(item) {
  if (item.status === "paused") {
    return `
    <div class="home-dl">
      <div class="home-dl-top"><strong title="${escapeAttr(item.name)}">${escapeHtml(item.name)}</strong><span class="row-status is-paused">Tạm dừng · ${progressPercent(item)}%</span></div>
      ${progressBar(progressPercent(item), "is-paused")}
      <div class="home-dl-sub"><span>${escapeHtml([qualityText(item), item.bytesDone ? `Đã tải ${downloadBytesText(item)}` : ""].filter(Boolean).join(" · ") || "Đã tạm dừng")}</span><button type="button" class="text-link" data-action="resume-download" data-id="${escapeAttr(item.id)}">Tiếp tục</button></div>
    </div>`;
  }
  const muxing = item.status === "muxing";
  const preparing = item.status === "preparing";
  const percent = progressPercent(item);
  if (item.status === "recording" || (muxing && item.kind === "recording")) {
    return `
    <div class="home-dl">
      <div class="home-dl-top"><strong title="${escapeAttr(item.name)}">${escapeHtml(item.name)}</strong><span class="row-status ${muxing ? "is-warn" : "is-rec"}">${escapeHtml(muxing ? "Đang dựng lại video" : recordingStatusText(item))}</span></div>
      ${progressBar(muxing ? 100 : percent, muxing ? "is-warn" : "")}
      <div class="home-dl-sub">${escapeHtml(["Ghi từ trình phát", item.host].filter(Boolean).join(" · "))}</div>
    </div>
  `;
  }
  const right = muxing
    ? `<span class="row-status is-warn">${item.phase === "cover" ? "Đang gắn ảnh bìa" : "Đang ghép MP4"}</span>`
    : preparing
      ? `<span class="row-status">Đang kiểm tra link</span>`
      : `<span class="row-status">${percent}%</span>`;
  const sub = muxing ? [qualityText(item), "gần xong"] : [qualityText(item), item.speed, etaLong(item.eta)];
  return `
    <div class="home-dl">
      <div class="home-dl-top"><strong title="${escapeAttr(item.name)}">${escapeHtml(item.name)}</strong>${right}</div>
      ${progressBar(muxing ? 100 : percent, muxing ? "is-warn" : "")}
      <div class="home-dl-sub">${escapeHtml(sub.filter(Boolean).join(" · ") || "Đang tải")}</div>
    </div>
  `;
}

function renderRecentRow(entry) {
  const duration = Number(entry.duration) || 0;
  const position = Number(entry.position) || 0;
  const watched = position > 5;
  const finished = duration > 0 && position >= duration - 10;
  const sub = finished
    ? `Đã xem hết · ${formatClock(duration)}`
    : watched
      ? `Đã xem ${formatClock(position)} / ${formatClock(duration)}`
      : `Chưa xem · ${formatClock(duration)}`;
  const percent = duration ? Math.min(100, (position / duration) * 100) : 0;
  return `
    <button type="button" class="recent-row" data-action="open-recent" data-path="${escapeAttr(entry.path)}" title="${escapeAttr(entry.path)}">
      <span class="thumb recent-thumb">${playGlyph(18)}${watched ? `<span class="recent-progress" style="width:${percent.toFixed(1)}%"></span>` : ""}</span>
      <span class="recent-text"><strong>${escapeHtml(stripVideoExtension(entry.name || pathBaseName(entry.path)))}</strong><span>${escapeHtml(sub)}</span></span>
    </button>
  `;
}

function renderPasteBar(where) {
  const isHome = where === "home";
  const id = isHome ? "homePaste" : "dlPaste";
  const busy = state.paste.busy === where;
  const error = state.paste.errorFor === where ? state.paste.error : "";
  const label = busy
    ? `<span class="spinner" aria-hidden="true"></span><span>Đang đọc link…</span>`
    : isHome
      ? `${icon("download")}<span>Tải video</span>`
      : `<span>Thêm</span>`;
  return `
    <div class="paste-wrap">
      <form class="paste-bar ${isHome ? "is-large" : ""}" data-paste-form="${where}" novalidate>
        <label for="${id}" class="paste-field">
          ${icon("link")}
          <span class="sr-only">Link video hoặc lệnh cURL</span>
          <input id="${id}" type="text" data-bind="paste.${where}" value="${escapeAttr(state.paste[where])}" placeholder="${isHome ? "Dán link video (.m3u8, .mp4) hoặc lệnh cURL…" : "Dán link video hoặc lệnh cURL rồi nhấn Enter"}" autocomplete="off" spellcheck="false" ${busy ? 'readonly aria-busy="true"' : ""}>
        </label>
        <button type="submit" class="btn primary paste-submit" ${busy ? "disabled" : ""}>${label}</button>
      </form>
      ${error
        ? `<div class="inline-error" role="alert">${escapeHtml(error)}</div>`
        : isHome
          ? `<div class="paste-hint">Trên Chrome, bấm <strong>Tải bằng ViSUBLY</strong> ngay trên video, không cần copy link.</div>`
          : ""}
    </div>
  `;
}

function progressBar(percent, classes = "") {
  const value = Math.max(0, Math.min(100, Number(percent) || 0));
  return `<div class="progress ${classes}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(value)}"><div class="progress-fill" style="transform:translateX(${value - 100}%)"></div></div>`;
}

// ---------- Downloads ----------
// Tải xuống (20/12): Tạm dừng / Tiếp tục / Tải ngay on every row, an overview strip, a ⋯ menu per row, inline asks
// before losing work, many rows at once (tick boxes, Shift for a range) and grouped actions (main.js download:*).
const dlLowSpace = 5 * 1024 ** 3;

function renderDownload() {
  const d = state.download;
  const counts = downloadCounts();
  const filters = [
    ["all", "Tất cả", counts.all],
    ["active", "Đang tải", counts.active],
    ["queued", "Hàng đợi", counts.queued],
    ["done", "Xong", counts.done],
    ["failed", "Lỗi", counts.failed]
  ];
  const items = filteredDownloadItems();
  const dir = currentDownloadDir();
  const parallel = state.settings?.maxParallelDownloads || d.parallelItems || 2;
  const idleQueue = counts.waiting > 0 && counts.active === 0;
  const canPauseAll = d.items.some(downloadPausableRow);
  const retryable = d.items.filter((item) => (item.status === "failed" || item.status === "canceled") && item.kind !== "recording").length;
  // Kho riêng locked: its downloads stay private (no title, site or path), one summary row instead.
  const shown = shownDownloadItems(items);
  const hidden = items.length - shown.length;
  const selected = shownDownloadSelection(shown);
  return `
    <section class="screen downloads-screen">
      <header class="page-head is-row">
        <div class="page-titles">
          <h1 class="h1">Tải xuống</h1>
          <p class="page-sub" title="${escapeAttr(dir)}">${dir ? `Lưu vào ${escapeHtml(dir)} · ` : ""}tải tối đa ${parallel} video cùng lúc</p>
        </div>
        <div class="head-actions">
          ${idleQueue ? `<button type="button" class="btn primary" data-action="start-queue">${icon("download")}<span>Tải hàng đợi</span></button>` : ""}
          ${canPauseAll ? `<button type="button" class="btn outline" data-action="pause-all-downloads">${icon("pause", { size: 15 })}<span>Tạm dừng tất cả</span></button>` : ""}
          ${counts.paused ? `<button type="button" class="btn primary" data-action="resume-all-downloads">${icon("play", { size: 14 })}<span>Tiếp tục tất cả · ${counts.paused}</span></button>` : ""}
          <button type="button" class="btn outline" data-action="clear-finished-downloads" ${counts.done ? "" : "disabled"}>Xóa mục đã xong</button>
        </div>
      </header>
      ${renderDownloadRestartBanner()}
      ${d.confirm && d.confirm.kind === "pauseAll" ? renderPauseAllConfirm() : ""}
      ${renderDownloadOverview()}
      ${renderPasteBar("download")}
      ${d.actionError ? `<div class="inline-error" role="alert">${escapeHtml(d.actionError)}</div>` : ""}
      <div class="dl-filter-row">
        <div class="filter-pills" role="group" aria-label="Lọc danh sách tải">
          ${filters.map(([key, label, count]) => `<button type="button" class="pill ${d.filter === key ? "is-on" : ""}" data-action="filter-downloads" data-value="${key}" aria-pressed="${d.filter === key}">${label} · ${count}</button>`).join("")}
        </div>
        ${retryable ? `<button type="button" class="btn ghost small" data-action="retry-all-downloads">${icon("retry", { size: 15 })}<span>Thử lại tất cả lỗi · ${retryable}</span></button>` : ""}
      </div>
      <div class="card dl-list ${selected.length ? "is-selecting" : ""}">
        <div class="dl-list-inner">
          ${!shown.length && !hidden ? renderDownloadEmpty(counts) : `${hidden ? renderPrivateDownloadsRow(hidden) : ""}${shown.map((item) => renderDownloadRow(item)).join("")}`}
        </div>
      </div>
      ${selected.length ? renderDownloadSelectionBar(selected) : ""}
      ${renderDownloadFooter()}
    </section>
  `;
}

/** "Đang tải tiếp 2 video dừng khi đóng app lúc 23:40." once after a start that continued downloads (main 2A). */
function renderDownloadRestartBanner() {
  const r = state.download.restart;
  if (!r || !r.resumed) return "";
  const when = r.at ? ` lúc ${formatTimeOfDay(r.at)}` : "";
  const paused = r.paused ? ` ${r.paused} video bạn đã tạm dừng vẫn để tạm dừng.` : "";
  return `
    <div class="dl-banner" role="status">
      <span class="dl-banner-icon" aria-hidden="true">${icon("download", { size: 16 })}</span>
      <span class="dl-banner-text">Đang tải tiếp ${r.resumed} video dừng khi đóng app${escapeHtml(when)}.${escapeHtml(paused)}</span>
      <button type="button" class="btn ghost small" data-action="dismiss-download-restart">Ẩn</button>
    </div>`;
}

function renderPauseAllConfirm() {
  const lost = state.download.items.filter((item) => downloadPausableRow(item) && item.resumable === false && activeStatuses.has(item.status)).length;
  return `
    <div class="dl-banner is-warn" role="alert">
      <span class="dl-banner-icon" aria-hidden="true">${icon("warn", { size: 16 })}</span>
      <span class="dl-banner-text">${lost} video đang tải không tải tiếp được: bấm Tiếp tục sẽ tải lại từ đầu. Vẫn tạm dừng tất cả?</span>
      <button type="button" class="btn ghost small" data-action="download-confirm-no">Thôi</button>
      <button type="button" class="btn primary small" data-action="pause-all-downloads" data-force="1">Vẫn tạm dừng</button>
    </div>`;
}

function formatSpeed(bps) {
  const value = Number(bps) || 0;
  if (value <= 0) return "";
  const mb = value / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB/s` : `${Math.max(1, Math.round(value / 1024))} KB/s`;
}

/** Bytes a row still has to fetch, or null when its size is not known yet. */
function downloadBytesLeft(item) {
  const total = Number(item.bytesTotal) || Number(item.sizeEst) || Number(item.mega && item.mega.size) || 0;
  if (!total) return null;
  const done = Number(item.bytesTotal) ? Number(item.bytesDone) || 0 : (total * Math.min(100, Number(item.progress) || 0)) / 100;
  return Math.max(0, total - done);
}

function renderDownloadOverview() {
  const d = state.download;
  const items = d.items.filter((item) => item.kind !== "recording");
  const running = items.filter((item) => item.status === "active" || item.status === "preparing" || item.status === "muxing");
  const speed = running.reduce((sum, item) => sum + (Number(item.rateBps) || 0), 0);
  let left = 0;
  let unknown = 0;
  let rows = 0;
  for (const item of items) {
    if (!["active", "preparing", "muxing", "queued", "retrying"].includes(item.status)) continue;
    rows += 1;
    const rest = downloadBytesLeft(item);
    if (rest === null) unknown += 1;
    else left += rest;
  }
  const paused = items.filter((item) => item.status === "paused").length;
  const finish = speed > 0 && left > 0 ? formatTimeOfDay(Date.now() + (left / speed) * 1000) : "";
  const disk = d.disk;
  let diskSub = "";
  if (disk) {
    const after = disk.free - (disk.need || 0);
    const [cls, text] = disk.free < dlLowSpace ? ["is-danger", "dưới 5 GB · tải sẽ tự dừng"] : after < dlLowSpace ? ["is-warn", "có thể không đủ cho hàng đợi"] : ["is-ok", "đủ cho hàng đợi"];
    diskSub = `<span class="dl-ov-dot ${cls}"><span class="status-dot ${cls}"></span>${text}</span>`;
  }
  const cell = (label, value, sub) => `<div class="dl-ov-cell"><span class="dl-ov-label">${label}</span><strong class="dl-ov-value">${value}</strong><span class="dl-ov-sub">${sub}</span></div>`;
  return `
    <section class="dl-overview" aria-label="Tổng quan hàng tải">
      ${cell("Tốc độ", escapeHtml(formatSpeed(speed) || "—"), running.length ? `${running.length} video đang tải` : "Không có video đang tải")}
      ${cell("Còn phải tải", escapeHtml(left ? formatBytes(left) : rows ? "—" : "0 B"), escapeHtml(rows ? `${rows} video${unknown ? ` · ${unknown} chưa rõ dung lượng` : ""}${paused ? ` · ${paused} tạm dừng` : ""}` : paused ? `${paused} video tạm dừng` : "Hàng đợi trống"))}
      ${cell("Xong lúc", escapeHtml(finish ? `~${finish}` : "—"), finish ? (unknown ? "chưa tính video chưa rõ dung lượng" : "nếu giữ tốc độ này") : "Chưa ước tính được")}
      ${cell(escapeHtml(disk ? `Ổ ${disk.letter}\\ còn trống` : "Thư mục lưu"), escapeHtml(disk ? formatBytes(disk.free) || "0 B" : "—"), `${diskSub}<button type="button" class="text-link dl-ov-link" data-action="open-download-dir">Mở thư mục</button>`)}
      <div class="dl-ov-cell is-after">${renderAfterAllSelect("dl")}</div>
    </section>`;
}

function renderDownloadEmpty(counts) {
  const text = counts.all
    ? "Không có mục nào trong nhóm này."
    : "Chưa có video nào. Dán link ở trên, hoặc bấm Tải bằng ViSUBLY trên Chrome.";
  return `<div class="dl-empty">${icon("download", { size: 22, stroke: 2 })}<span>${text}</span></div>`;
}

/** Rows "Tạm dừng" applies to (main.js downloadPausable). */
function downloadPausableRow(item) {
  return Boolean(item) && item.kind !== "recording" && ["queued", "retrying", "active", "preparing"].includes(item.status);
}

function downloadRunningCount() {
  return state.download.items.filter((item) => item.status === "active" || item.status === "preparing" || item.status === "muxing").length;
}

function downloadBytesText(item) {
  const total = Number(item.bytesTotal) || 0;
  const done = Number(item.bytesDone) || 0;
  if (total && done) return `${formatBytes(done)} / ${formatBytes(total)}`;
  return sizeText(item);
}

function retryStatusText(item) {
  const r = item.retry || {};
  const why = r.reason === "busy" ? "Máy chủ bận" : r.reason === "server" ? "Máy chủ lỗi" : "Mất mạng";
  const left = Math.ceil(((Number(r.at) || 0) - Date.now()) / 1000);
  return left > 0 ? `${why} · thử lại sau ${formatClock(left)}` : `${why} · đang thử lại…`;
}

function retryMetaText(item) {
  const r = item.retry || {};
  const tail = r.reason === "busy" ? `lần sau dùng ${item.workers} kết nối` : r.reason === "server" ? "máy chủ video đang gặp sự cố" : "tự thử ngay khi có mạng lại";
  return [`Tự thử lại lần ${r.tries || 1}/6`, tail, downloadBytesText(item)].filter(Boolean).join(" · ");
}

/** A download (not for the Kho) stopped because its drive got under 5 GB free (main A2): goes on by itself. */
function plainBlockedRow(item) {
  const b = item.blocked || {};
  const letter = b.letter || "?";
  return {
    status: `Ổ ${letter} sắp đầy · đã dừng`,
    cls: "is-warn",
    meta: `Còn ${formatBytes(b.free) || "dưới 5 GB"} trống. Phần đã tải được giữ, tự tải tiếp khi ổ ${letter} còn trên 6 GB.`,
    actions: `<button type="button" class="btn secondary" data-action="open-download-dir">${icon("folder", { size: 15, stroke: 2 })}<span>Mở thư mục</span></button>`
  };
}

function downloadThumb(item) {
  const isDone = item.status === "done";
  const img = item.thumbUrl ? `<img class="dl-thumb-img" src="${escapeAttr(item.thumbUrl)}" alt="" loading="lazy" decoding="async">` : "";
  const badge = isDone ? "" : `<span class="type-badge">${escapeHtml(typeLabel(item.type))}</span>`;
  const overlay = isDone && img ? `<span class="dl-thumb-mark">${playGlyph(12)}</span>` : item.status === "paused" ? `<span class="dl-thumb-mark">${icon("pause", { size: 12 })}</span>` : "";
  return `<span class="thumb dl-thumb ${isDone && !img ? "is-done" : ""} ${img ? "has-img" : ""}">${img}${isDone && !img ? playGlyph(20) : badge}${overlay}</span>`;
}

function renderDownloadRow(item) {
  const d = state.download;
  const status = item.status;
  const isActive = activeStatuses.has(status);
  const isQueued = status === "queued";
  const isPaused = status === "paused";
  const isRetrying = status === "retrying";
  const isDone = status === "done";
  const isFailed = status === "failed";
  const isCanceled = status === "canceled";
  const percent = progressPercent(item);
  const failure = isFailed ? describeItemFailure(item) : null;
  const expired = Boolean(failure && /^Lỗi 40[13]$/.test(failure.code));
  // Saved with over 5 minutes missing: the row asks Vẫn lưu / Xoá video first (main.js resolveMissingReview).
  const reviewRow = isDone && item.missing && item.missing.review === "pending";
  const vaultRow = !reviewRow && typeof vaultDownloadStatus === "function" ? vaultDownloadStatus(item) : null;
  // Stopped by the app: drive under 5 GB free, or a Kho drive gone (vault.js, bảng P, for the Kho's downloads).
  const blockedRow = status !== "blocked" ? null : item.toVault && typeof vaultDownloadBlocked === "function" ? vaultDownloadBlocked(item) : plainBlockedRow(item);
  const isRecording = item.kind === "recording";
  const megaWait = isQueued && Number(item.notBefore) > Date.now();
  const id = escapeAttr(item.id);
  let statusText = "";
  let statusClass = "";
  if (status === "recording") {
    statusText = recordingStatusText(item);
    statusClass = "is-rec";
  } else if (status === "muxing" && isRecording) {
    statusText = "Đang dựng lại video…";
    statusClass = "is-warn";
  } else if (status === "muxing") {
    statusText = item.phase === "cover" ? "Đang gắn ảnh bìa…" : item.phase === "mega_verify" ? `Đang ghép và kiểm tra · ${percent}%` : "Đang ghép thành MP4…";
    statusClass = "is-warn";
  } else if (status === "preparing") {
    statusText = "Đang kiểm tra link…";
  } else if (status === "active") {
    statusText = [`${percent}%`, item.speed, etaShort(item.eta)].filter(Boolean).join(" · ");
  } else if (isPaused) {
    statusText = `Tạm dừng · ${percent}%`;
    statusClass = "is-paused";
  } else if (isRetrying) {
    statusText = retryStatusText(item);
    statusClass = "is-warn";
  } else if (megaWait) {
    // MEGA gave each computer a few GB, then a wait (main.js waitForMegaQuota): the queue starts it again by itself.
    statusText = `Hết hạn mức MEGA · tự tải tiếp lúc ${formatTimeOfDay(item.notBefore)}`;
    statusClass = "is-warn";
  } else if (isQueued) {
    statusText = `Chờ · vị trí ${queuePosition(item)}`;
  } else if (reviewRow) {
    statusText = "Thiếu nhiều · chờ bạn chọn";
    statusClass = "is-danger";
  } else if (isDone && vaultRow) {
    statusText = vaultRow.text;
    statusClass = vaultRow.cls;
  } else if (isDone) {
    statusText = item.finishedAt ? `Xong · ${formatTimeOfDay(item.finishedAt)}` : "Xong";
    statusClass = "is-ok";
  } else if (isFailed && isRecording) {
    statusText = "Ghi lỗi";
    statusClass = "is-danger";
  } else if (expired) {
    statusText = "Link hết hạn";
    statusClass = "is-danger";
  } else if (isFailed) {
    statusText = failure.code;
    statusClass = "is-danger";
  } else if (isCanceled) {
    statusText = "Đã hủy";
  } else if (blockedRow) {
    statusText = blockedRow.status;
    statusClass = blockedRow.cls;
  }

  const metaParts = isRecording && !isDone
    ? recordingMeta(item)
    : vaultRow && vaultRow.pending
    ? ["Kho riêng", qualityText(item), sizeText(item)]
    : isDone
      ? [pathBaseName(item.output), qualityText(item), sizeText(item), isRecording && item.recording?.gaps ? `thiếu ${item.recording.gaps} đoạn (xem log)` : ""]
      : isPaused
        ? [item.bytesDone ? `Đã tải ${downloadBytesText(item)}` : "", item.host, qualityText(item), item.toVault ? "→ Kho riêng" : ""]
        : [item.host, item.toVault ? "→ Kho riêng" : "", qualityText(item), downloadBytesText(item)];
  const meta = reviewRow
    ? `${missingSegmentsLine(item)}<span class="row-meta">${escapeHtml(missingReviewText(item))}</span>`
    : blockedRow
    ? `<span class="row-meta is-warn">${escapeHtml(blockedRow.meta)}</span>`
    : isRetrying
    ? `<span class="row-meta">${escapeHtml(retryMetaText(item))}</span>`
    : isFailed && isRecording
    ? `<span class="row-meta is-danger">${escapeHtml(item.error || "Không ghi được video.")}</span>`
    : isFailed
    ? `<span class="row-meta is-danger">${escapeHtml(expired ? `${failure.message} Phần đã tải được giữ: dán link mới hoặc bấm Tải bằng ViSUBLY để tải tiếp.` : failure.message)}</span>`
    : vaultRow && vaultRow.error
      ? `<span class="row-meta is-danger">${escapeHtml(vaultRow.error)}${item.output && !/[\\/]\.incoming[\\/]/i.test(item.output) ? " File đã lưu ở thư mục tải." : ""}</span>`
    : `<span class="row-meta" title="${escapeAttr(isDone ? item.output || "" : item.pageUrl || item.url || "")}">${escapeHtml(metaParts.filter(Boolean).join(" · "))}</span>${isDone ? missingSegmentsLine(item) : ""}`;
  const barCls = status === "muxing" ? "is-warn" : isPaused ? "is-paused" : isRetrying || megaWait || blockedRow ? "is-warn" : "";
  const bar = isActive
    ? progressBar(status === "muxing" ? 100 : percent, barCls)
    : isQueued || isPaused || isRetrying || blockedRow ? progressBar(percent, barCls) : "";
  const logOpen = d.expandedLogId === item.id;
  const hasLogs = Array.isArray(item.logs) && item.logs.length > 0;
  const running = downloadRunningCount();
  const maxNow = Number(d.maxRunNow) || 4;

  let actions = "";
  if (status === "recording") {
    const stopping = Boolean(item.recording?.stopRequested);
    actions = `
      <button type="button" class="btn secondary" data-action="stop-recording" data-id="${id}" ${stopping ? "disabled" : ""}>${stopping ? "Đang dừng…" : "Dừng và lưu"}</button>
      <button type="button" class="icon-btn" data-action="cancel-download" data-id="${id}" aria-label="Hủy và bỏ phần đã ghi" title="Hủy và bỏ phần đã ghi">${icon("x", { size: 16 })}</button>
    `;
  } else if (blockedRow) {
    actions = blockedRow.actions || "";
  } else if (status === "active" || status === "preparing") {
    actions = `<button type="button" class="btn secondary" data-action="pause-download" data-id="${id}">${icon("pause", { size: 14 })}<span>Tạm dừng</span></button>`;
  } else if (isPaused) {
    actions = `<button type="button" class="btn primary" data-action="resume-download" data-id="${id}">${icon("play", { size: 13 })}<span>Tiếp tục</span></button>`;
  } else if (isRetrying) {
    actions = `<button type="button" class="btn secondary" data-action="start-download-now" data-id="${id}">${icon("retry", { size: 15 })}<span>Thử ngay</span></button>`;
  } else if (isQueued) {
    const full = running >= maxNow;
    const why = megaWait ? "MEGA chưa cho tải tiếp" : full ? `Đang tải ${running} video cùng lúc (tối đa ${maxNow}). Tạm dừng một video trước.` : "Bắt đầu ngay, không chờ hàng đợi";
    actions = `<button type="button" class="btn secondary" data-action="start-download-now" data-id="${id}" title="${escapeAttr(why)}" ${full || megaWait ? "disabled" : ""}>${icon("download", { size: 15 })}<span>Tải ngay</span></button>`;
  } else if (reviewRow) {
    actions = `
      <button type="button" class="btn primary" data-action="missing-keep" data-id="${id}">Vẫn lưu</button>
      <button type="button" class="btn ghost" data-action="missing-delete" data-id="${id}">Xoá video</button>
    `;
  } else if (vaultRow && vaultRow.pending) {
    actions = `<button type="button" class="btn secondary" data-action="open-vault">${icon("lock", { size: 15 })}<span>Mở Kho riêng</span></button>`;
  } else if (isDone) {
    actions = `
      <button type="button" class="btn primary" data-action="play-download" data-id="${id}">${playGlyph(14)}<span>Xem</span></button>
      <button type="button" class="icon-btn" data-action="reveal-download-output" data-id="${id}" aria-label="Mở thư mục chứa file" title="Mở thư mục chứa file">${icon("folder", { size: 16, stroke: 2 })}</button>
    `;
  } else if ((isFailed || isCanceled) && !isRecording) {
    actions = `${expired && item.pageUrl ? `<button type="button" class="btn secondary" data-action="open-download-page" data-id="${id}">${icon("out", { size: 15 })}<span>Mở trang gốc</span></button>` : ""}
      <button type="button" class="btn secondary" data-action="retry-download" data-id="${id}">Thử lại</button>`;
  }

  // ⋯: the rest (queue order, source page, log, the action that loses work last and in red).
  const menuOpen = d.menu === item.id && !reviewRow && status !== "recording";
  const inQueue = isQueued || isPaused || isRetrying || status === "blocked";
  const entries = [];
  if (inQueue) entries.push(["move-download-top", "arrowUp", "Đưa lên đầu hàng đợi"], ["move-download-bottom", "arrowDown", "Xuống cuối hàng đợi"]);
  if (item.pageUrl && !(expired && actions.includes("open-download-page"))) entries.push(["open-download-page", "out", "Mở trang gốc"]);
  if (hasLogs || logOpen) entries.push(["toggle-download-log", "list", logOpen ? "Ẩn log" : "Xem log"]);
  const moving = Boolean(item.blocked && item.blocked.moving);
  if (!(vaultRow && vaultRow.pending) && !moving) {
    if ((isFailed || isCanceled) && downloadHasParts(item)) entries.push(null, ["ask-remove-download", "trash", "Xoá khỏi danh sách", true]);
    else if (isDone || isFailed || isCanceled) entries.push(null, ["remove-download", "trash", "Xoá khỏi danh sách", true]);
    else if (isQueued && !percent) entries.push(null, ["remove-download", "trash", "Bỏ khỏi hàng đợi", true]);
    else entries.push(null, ["ask-cancel-download", "trash", "Huỷ và xoá phần đã tải", true]);
  }
  const showMenu = status !== "recording" && !reviewRow && entries.some(Boolean);
  const label = `Thêm thao tác cho ${item.name}`;
  const menu = showMenu ? `
    <div class="vault-menu-wrap dl-menu-wrap">
      <button type="button" class="icon-btn dl-more" data-action="download-menu" data-id="${id}" aria-haspopup="menu" aria-expanded="${menuOpen}" aria-label="${escapeAttr(label)}" title="Thêm thao tác">${icon("more", { size: 16 })}</button>
      ${menuOpen ? `<div class="vault-menu dl-menu" role="menu" aria-label="${escapeAttr(label)}" data-steady="dlmenu:${id}">${entries.map((e, i) => (e
        ? `<button type="button" class="vault-menu-item ${e[3] ? "is-danger" : ""}" role="menuitem" tabindex="-1" data-action="${e[0]}" data-id="${id}">${icon(e[1], { size: 16 })}<span>${escapeHtml(e[2])}</span></button>`
        : i ? `<div class="vault-menu-sep" role="separator"></div>` : "")).join("")}</div>` : ""}
    </div>` : "";

  const confirm = d.confirm && d.confirm.id === item.id && downloadConfirmFits(item, d.confirm.kind) ? renderDownloadRowConfirm(item, d.confirm.kind) : "";
  const selectable = !isRecording && !moving;
  const selected = d.selected.includes(item.id);
  const chip = item.startNow && isActive ? `<span class="dl-chip">Tải ngay</span>` : isPaused && item.paused && item.paused.resumable === false ? `<span class="dl-chip is-muted" title="Link này không tải tiếp được">Tải lại từ đầu</span>` : "";
  const logs = Array.isArray(item.logs) ? item.logs : [];
  return `
    <div class="dl-row ${logOpen ? "has-log" : ""} ${selected ? "is-selected" : ""}" data-download-row="${id}">
      <div class="dl-row-main">
        ${selectable ? `<input type="checkbox" class="dl-check" data-action="select-download" data-id="${id}" aria-label="Chọn ${escapeAttr(item.name)}" ${selected ? "checked" : ""}>` : `<span class="dl-check-gap" aria-hidden="true"></span>`}
        ${downloadThumb(item)}
        <div class="dl-info">
          <div class="dl-top"><strong title="${escapeAttr(item.name)}">${escapeHtml(item.name)}</strong><span class="dl-top-right">${chip}<span class="row-status ${statusClass}">${escapeHtml(statusText)}</span></span></div>
          ${bar}
          ${meta}
          ${typeof renderAudioDownloadLine === "function" ? renderAudioDownloadLine(item) : ""}
        </div>
        <div class="dl-actions">${actions}${menu}</div>
      </div>
      ${confirm}
      ${logOpen ? `<pre class="dl-log" tabindex="0" aria-label="Log tải của ${escapeAttr(item.name)}">${escapeHtml([typeof vaultDownloadDriveLine === "function" ? vaultDownloadDriveLine(item) : "", item.error ? `Lỗi: ${item.error}` : "", ...logs].filter(Boolean).join("\n") || "Chưa có log.")}</pre>` : ""}
    </div>
  `;
}

/** Asked in the row before work is lost: Huỷ (parts deleted) or Tạm dừng on a link that cannot continue. */
function renderDownloadRowConfirm(item, kind) {
  const id = escapeAttr(item.id);
  if (kind === "pause") {
    return `
      <div class="dl-confirm is-warn" role="alert">
        ${icon("warn", { size: 16 })}
        <span class="dl-confirm-text">Link này không tải tiếp được: bấm Tiếp tục sẽ tải lại từ đầu. Vẫn tạm dừng?</span>
        <button type="button" class="btn ghost small" data-action="download-confirm-no">Thôi</button>
        <button type="button" class="btn primary small" data-action="pause-download" data-id="${id}" data-force="1">Vẫn tạm dừng</button>
      </div>`;
  }
  const done = Number(item.bytesDone) || 0;
  if (kind === "remove") {
    return `
    <div class="dl-confirm is-danger" role="alert">
      ${icon("warn", { size: 16 })}
      <span class="dl-confirm-text">Xoá “${escapeHtml(item.name)}” khỏi danh sách? ${done ? `${escapeHtml(formatBytes(done))} đã tải sẽ bị xoá.` : "Phần đã tải sẽ bị xoá."}</span>
      <button type="button" class="btn ghost small" data-action="download-confirm-no">Giữ lại</button>
      <button type="button" class="btn danger small" data-action="remove-download" data-id="${id}">Xoá</button>
    </div>`;
  }
  return `
    <div class="dl-confirm is-danger" role="alert">
      ${icon("warn", { size: 16 })}
      <span class="dl-confirm-text">Huỷ “${escapeHtml(item.name)}”? ${done ? `${escapeHtml(formatBytes(done))} đã tải sẽ bị xoá.` : "Phần đã tải sẽ bị xoá."}</span>
      <button type="button" class="btn ghost small" data-action="download-confirm-no">Giữ lại</button>
      <button type="button" class="btn danger small" data-action="cancel-download" data-id="${id}">Huỷ và xoá</button>
    </div>`;
}

/** The rows on screen: the filter's, minus the Kho's while the Kho is locked. */
function shownDownloadItems(items = filteredDownloadItems()) {
  const hide = typeof vaultHidesDownloads === "function" && vaultHidesDownloads();
  return hide ? items.filter((item) => !isPrivateDownload(item)) : items;
}

/** The ticked rows that are on screen: what the bar counts and what its buttons act on. */
function shownDownloadSelection(shown = shownDownloadItems()) {
  const ids = new Set(shown.map((item) => item.id));
  return state.download.selected.filter((id) => ids.has(id));
}

/** Parts on disk that removing the row deletes. */
function downloadHasParts(item) {
  return item.status !== "done" && item.kind !== "recording" && (Number(item.progress) > 0 || Number(item.bytesDone) > 0 || activeStatuses.has(item.status));
}

/** The row's own ask still fits its status (a row that finished meanwhile drops "Huỷ …?"). */
function downloadConfirmFits(item, kind) {
  if (!item || (item.blocked && item.blocked.moving)) return false;
  if (kind === "pause") return downloadPausableRow(item) && activeStatuses.has(item.status);
  if (kind === "remove") return (item.status === "failed" || item.status === "canceled") && downloadHasParts(item);
  return item.status !== "done" && item.status !== "failed" && item.status !== "canceled" && !(item.kind === "recording");
}

function renderDownloadSelectionBar(selected) {
  const rows = state.download.items.filter((item) => selected.includes(item.id));
  const can = {
    pause: rows.some(downloadPausableRow),
    resume: rows.some((item) => item.status === "paused"),
    retry: rows.some((item) => item.status === "failed" || item.status === "canceled")
  };
  const losing = rows.filter(downloadHasParts).length;
  const asking = state.download.confirm && state.download.confirm.kind === "selRemove";
  return `
    <div class="vault-selbar dl-selbar" role="toolbar" aria-label="Thao tác với ${selected.length} video đã chọn" data-steady="dl-selbar">
      ${asking ? `
        <span class="dl-selbar-ask">Xoá ${selected.length} video khỏi danh sách?${losing ? ` Phần đã tải của ${losing} video sẽ bị xoá.` : ""}</span>
        <button type="button" class="btn ghost small" data-action="download-confirm-no">Giữ lại</button>
        <button type="button" class="btn danger small" data-action="bulk-download" data-value="remove" data-force="1">Xoá</button>
      ` : `
        <strong class="dl-selbar-count">${selected.length} video đã chọn</strong>
        <button type="button" class="btn secondary small" data-action="bulk-download" data-value="pause" ${can.pause ? "" : "disabled"}>${icon("pause", { size: 14 })}<span>Tạm dừng</span></button>
        <button type="button" class="btn secondary small" data-action="bulk-download" data-value="resume" ${can.resume ? "" : "disabled"}>${icon("play", { size: 13 })}<span>Tiếp tục</span></button>
        <button type="button" class="btn secondary small" data-action="bulk-download" data-value="retry" ${can.retry ? "" : "disabled"}>${icon("retry", { size: 14 })}<span>Thử lại</span></button>
        <button type="button" class="btn secondary small is-danger-text" data-action="bulk-download" data-value="remove">${icon("trash", { size: 14 })}<span>Xoá khỏi danh sách</span></button>
        <button type="button" class="icon-btn" data-action="clear-download-selection" aria-label="Bỏ chọn" title="Bỏ chọn (Esc)">${icon("x", { size: 16 })}</button>
      `}
    </div>`;
}

function missingLengthText(missing) {
  const total = Math.max(1, Math.round(Number(missing && missing.seconds) || 0));
  const minutes = Math.floor(total / 60);
  return minutes ? `${minutes} phút${total % 60 ? ` ${total % 60} giây` : ""}` : `${total} giây`;
}

// Segments the server deleted (404 on every try) or that came back without video: the video was saved
// without them (picture still, sound silent there). Gray under 2 minutes, yellow to 5, red above.
function missingSegmentsLine(item) {
  const missing = item && item.missing;
  if (!missing || !missing.count) return "";
  const level = missing.level || (missing.seconds > 300 ? "red" : missing.seconds >= 120 ? "warn" : "note");
  const at = (Array.isArray(missing.at) ? missing.at : []).map(formatClock);
  const where = at.length ? ` ở ${at.slice(0, 3).join(", ")}${missing.count > 3 ? ` và ${missing.count - 3} chỗ khác` : ""}` : "";
  const bad = Number(missing.bad) || 0;
  const what = bad === missing.count
    ? `${missing.count === 1 ? "đoạn này" : `${missing.count} đoạn này`} tải về không có hình`
    : bad
      ? `${missing.count} đoạn: ${missing.count - bad} máy chủ đã xoá, ${bad} tải về không có hình`
      : missing.count === 1 ? "máy chủ đã xoá đoạn này" : `máy chủ đã xoá ${missing.count} đoạn này`;
  const title = at.length ? `Chỗ thiếu: ${at.join(", ")}${missing.count > at.length ? ", …" : ""}. Ở đó hình đứng, tiếng im.` : "";
  const cls = level === "red" ? "is-danger" : level === "warn" ? "is-warn is-gap-warn" : "";
  return `<span class="row-meta ${cls}" title="${escapeAttr(title)}">Thiếu ${escapeHtml(missingLengthText(missing) + where)} · ${what}</span>`;
}

function missingReviewText(item) {
  const until = Number(item.missing && item.missing.reviewUntil) || 0;
  const when = until ? ` lúc ${formatTimeOfDay(until)}` : " sau 1 phút";
  return item.toVault
    ? `Chưa chuyển vào Kho riêng. Không chọn gì thì tự Vẫn lưu${when}, Kho riêng sẽ hỏi lại.`
    : `Không chọn gì thì tự Vẫn lưu${when}. Xoá video${state.settings?.skipRecycleBin === true ? " (xoá hẳn, không qua Thùng rác)" : " (vào Thùng rác)"}: phần đã tải được giữ, Thử lại chỉ tải phần thiếu.`;
}

function renderDownloadFooter() {
  const connected = chromeConnected();
  const info = state.info;
  let engine = `<span>Đang kiểm tra trình tải…</span>`;
  if (info) {
    if (!info.engine?.ok) engine = `<span class="is-danger" title="${escapeAttr(info.engine?.error || "")}">Trình tải chưa sẵn sàng</span>`;
    else if (!info.ffmpeg?.ok) engine = `<span class="is-danger">Thiếu ffmpeg</span>`;
    else engine = `<span>Trình tải sẵn sàng</span>`;
  }
  const disk = state.disk?.ok ? `<span>Còn trống ${escapeHtml(formatBytes(state.disk.free) || "0 B")} trên ${escapeHtml(state.disk.root)}</span>` : "";
  return `
    <footer class="dl-footer">
      <span class="footer-status"><span class="status-dot ${connected ? "is-ok" : "is-off"}"></span>${connected ? "Chrome đã kết nối" : "Chưa kết nối Chrome"}</span>
      ${engine}
      ${disk}
    </footer>
  `;
}

// ---------- "Tải video này?" dialog ----------
function renderCaptureDialog() {
  const capture = state.capture.queue[0];
  if (!capture) return "";
  const c = state.capture;
  const total = c.handled + c.queue.length;
  const variants = sortedVariants(capture.variants);
  const fromChrome = capture.origin !== "manual";
  const failure = capture.error ? describeFailure(capture.error) : null;
  const dir = currentDownloadDir();
  const toVault = captureGoesToVault();
  const duration = captureDuration(capture);
  const sourceMeta = [
    capture.host,
    typeLabel(capture.type),
    capture.isLive ? "Trực tiếp" : duration ? formatClock(duration) : "",
    variants.length ? `${variants.length} chất lượng` : ""
  ].filter(Boolean).join(" · ");
  return `
    <div class="dialog-overlay">
      <section class="dialog" role="dialog" aria-modal="true" aria-labelledby="capTitle" data-capture-dialog>
        <div class="dialog-head">
          <div class="dialog-titles">
            <div class="dialog-tags">
              <span class="tag-accent">${fromChrome ? "TỪ CHROME" : "TỪ LINK DÁN"}</span>
              ${total > 1 ? `<span class="tag-count" aria-label="Video ${c.handled + 1} trên ${total}">${c.handled + 1}/${total}</span>` : ""}
            </div>
            <h2 id="capTitle" class="dialog-title">Tải video này?</h2>
          </div>
          <button type="button" class="icon-btn filled" data-action="capture-skip" aria-label="Đóng" title="Đóng (Esc)">${icon("x", { size: 16 })}</button>
        </div>
        <div class="source-card">
          <span class="thumb source-thumb">${playGlyph(18)}</span>
          <div class="source-text">
            <strong title="${escapeAttr(capture.pageUrl || "")}">${escapeHtml(capture.pageTitle || capture.name || "Video")}</strong>
            <span>${escapeHtml(sourceMeta)}</span>
          </div>
        </div>
        ${failure ? `<div class="note is-danger" role="alert"><strong>${escapeHtml(failure.code)}.</strong> ${escapeHtml(failure.message)} Bạn vẫn có thể bấm Tải để ViSUBLY thử lại.</div>` : ""}
        <div data-capture-dup>${renderCaptureResume()}${captureContinuesOld() ? "" : renderCaptureDup(capture)}</div>
        <div class="field">
          <label for="capName">Tên file</label>
          <input id="capName" class="input" type="text" data-bind="capture.name" value="${escapeAttr(c.name)}" autocomplete="off" spellcheck="false" ${c.busy ? "readonly" : ""}>
        </div>
        ${captureContinuesOld() ? renderCaptureKeepsOld() : variants.length ? `
          <fieldset class="quality-field">
            <legend>Chất lượng</legend>
            <div class="quality-grid" style="--quality-cols:${Math.min(4, variants.length)}">
              ${variants.map((variant) => renderQualityChip(variant, variants, duration)).join("")}
            </div>
          </fieldset>
        ` : ""}
        ${captureContinuesOld() ? "" : typeof renderVaultCaptureSwitch === "function" ? renderVaultCaptureSwitch(c.toVault, c.busy, c.cover, c.vaultGroup, c.vaultNewName) : ""}
        ${captureContinuesOld() ? "" : typeof renderAudioCaptureRow === "function" ? renderAudioCaptureRow(capture, toVault) : ""}
        ${toVault || captureContinuesOld() ? "" : `
        <div class="save-row">
          <span class="save-dir">Lưu vào <strong title="${escapeAttr(dir)}">${escapeHtml(dir || "thư mục mặc định")}</strong></span>
          <button type="button" class="btn outline small" data-action="change-download-dir" ${c.busy ? "disabled" : ""}>Đổi thư mục</button>
        </div>`}
        ${captureContinuesOld() ? "" : renderCaptureDiskWarn(capture, toVault)}
        ${c.error ? `<div class="inline-error" role="alert">${escapeHtml(c.error)}</div>` : ""}
        <div class="dialog-actions">
          <button type="button" class="btn ghost" data-action="capture-skip" ${c.busy ? "disabled" : ""}>Bỏ qua</button>
          <button type="button" class="btn secondary" data-action="capture-queue" ${c.busy ? "disabled" : ""}>Thêm vào hàng đợi</button>
          <button type="button" class="btn primary" data-action="capture-now" ${c.busy ? "disabled" : ""}>${c.busy ? '<span class="spinner" aria-hidden="true"></span>' : icon("download", { size: 16 })}<span data-capture-now-label>${captureNowLabel(capture)}</span></button>
        </div>
      </section>
    </div>
  `;
}

// ---------- duplicate downloads (main: capture:duplicates, download-dups.js) ----------
function captureHeightOf(text) {
  const value = String(text || "");
  const wh = /(\d{3,5})\s*[x×]\s*(\d{3,5})/i.exec(value);
  if (wh) return Number(wh[2]);
  const p = /(\d{3,4})\s*p?\b/i.exec(value);
  return p ? Number(p[1]) : 0;
}

/** Height of the quality picked in the dialog; 0 when the source has no choice (direct MP4: unknown). */
function captureSelectedHeight(capture) {
  const variant = sortedVariants(capture.variants).find((v) => variantKey(v) === state.capture.quality);
  return variant ? Number(variant.height) || captureHeightOf(variant.resolution) : 0;
}

/** The strongest match and how the picked quality compares: { m, rel: higher | lower | same | unknown, newH, replace }. */
/** B6: a paused / failed row of this video with parts kept ("Tải tiếp dòng cũ bằng link mới"). */
function captureResumable() {
  return (state.capture.dups || []).find((m) => m.kind === "download" && m.state === "resumable") || null;
}

function captureContinuesOld() {
  return Boolean(captureResumable()) && state.capture.continueMode !== "new";
}

/** Continue mode: the old row's quality and place stay (another quality is another file: its parts would be lost). */
function renderCaptureKeepsOld() {
  const m = captureResumable();
  const height = Number(m && m.height) || 0;
  const where = m && m.toVault ? `Kho riêng${m.group ? ` › ${m.group}` : ""}` : "thư mục tải như dòng cũ";
  return `<p class="capture-keeps">Giữ ${height ? `chất lượng ${height}p và ` : ""}nơi lưu của dòng cũ: ${escapeHtml(where)}.</p>`;
}

function renderCaptureResume() {
  const m = captureResumable();
  if (!m) return "";
  const old = state.capture.continueMode !== "new";
  const done = Number(m.doneBytes) || 0;
  const where = m.status === "paused" ? "đang dừng" : m.status === "retrying" ? "đang chờ thử lại" : "bị lỗi";
  return `
    <div class="capture-dup capture-resume" role="group" aria-labelledby="capResumeHead">
      <span class="capture-dup-icon" aria-hidden="true">${icon("download", { size: 16 })}</span>
      <div class="capture-dup-text">
        <strong id="capResumeHead">Video này ${where} ở ${Number(m.progress) || 0} % trong Tải xuống</strong>
        <span class="capture-dup-detail">${escapeHtml(`“${m.name}”${done ? ` · đã tải ${formatBytes(done)}` : ""}`)}</span>
        <label class="capture-resume-opt">
          <input type="radio" name="capResume" data-action="capture-resume-mode" data-value="old" ${old ? "checked" : ""} ${state.capture.busy ? "disabled" : ""}>
          <span><strong>Tải tiếp dòng cũ bằng link mới</strong><span>Dùng lại phần đã tải. Nếu máy chủ gửi file khác thì tải lại từ đầu.</span></span>
        </label>
        <label class="capture-resume-opt">
          <input type="radio" name="capResume" data-action="capture-resume-mode" data-value="new" ${old ? "" : "checked"} ${state.capture.busy ? "disabled" : ""}>
          <span><strong>Tải mới, bỏ dòng cũ</strong><span>Dòng cũ vẫn ở Tải xuống, bạn xoá sau.</span></span>
        </label>
      </div>
    </div>`;
}

/** "Ổ E: sắp hết chỗ" in the dialog: the queue plus this video would leave under 5 GB on the download drive. */
function renderCaptureDiskWarn(capture, toVault) {
  const disk = state.download.disk;
  if (toVault || !disk || !disk.free) return "";
  const variant = sortedVariants(capture.variants).find((v) => variantKey(v) === state.capture.quality) || null;
  const duration = captureDuration(capture);
  const self = variant && Number(variant.bandwidth) && duration ? (Number(variant.bandwidth) * duration) / 8 : 0;
  const need = (Number(disk.need) || 0) + self;
  if (disk.free - need >= dlLowSpace) return "";
  return `
    <div class="note is-warn capture-disk" role="status">
      <span><strong>Ổ ${escapeHtml(disk.letter || "")} sắp hết chỗ.</strong> Còn ${escapeHtml(formatBytes(disk.free) || "0 B")} trống${need ? `, hàng đợi cần thêm ~${escapeHtml(formatBytes(need))}` : ""}. Video sẽ tự dừng khi ổ còn dưới 5 GB.</span>
      <button type="button" class="btn outline small" data-action="change-download-dir" ${state.capture.busy ? "disabled" : ""}>Đổi thư mục lưu</button>
    </div>`;
}

function captureDupInfo(capture) {
  const m = (state.capture.dups || []).filter((entry) => entry.state !== "resumable")[0];
  if (!m) return null;
  const newH = captureSelectedHeight(capture);
  const oldH = Number(m.height) || 0;
  const rel = newH && oldH ? (newH > oldH ? "higher" : newH < oldH ? "lower" : "same") : "unknown";
  const replaceOn = state.capture.replaceOn == null ? m.strength === "strong" : state.capture.replaceOn;
  return { m, rel, newH, oldH, replace: rel === "higher" && replaceOn };
}

function captureNowLabel(capture) {
  if (captureContinuesOld()) return "Tải tiếp";
  const info = captureDupInfo(capture);
  if (!info) return "Tải ngay";
  return info.replace ? "Tải và thay bản cũ" : "Vẫn tải";
}

function captureDupWhere(m) {
  if (m.state === "active") return "đang tải ở Tải xuống";
  if (m.state === "vault-pending") return "đang chờ chuyển vào Kho riêng";
  if (m.state === "done") return "đã tải về, còn trong Tải xuống";
  if (m.state === "file") return "có trong thư mục tải";
  if (m.state === "in-vault") return `trong Kho riêng${m.group ? ` › ${m.group}` : ""}`;
  return "";
}

function captureDupReplaceHint(m, toVault) {
  if (m.state === "active") return "Bản cũ đang tải sẽ bị huỷ ngay.";
  if (m.state === "vault-pending") return "Bản cũ đang chờ vào Kho riêng sẽ bị huỷ ngay.";
  if (m.state === "in-vault") return toVault ? "Bản cũ bị xoá khỏi Kho riêng khi bản mới đã vào Kho." : "Bản cũ bị xoá khỏi Kho riêng khi bản mới tải xong (Kho cần đang mở).";
  return state.settings?.skipRecycleBin === true ? "File cũ bị xoá hẳn khi bản mới tải xong, không lấy lại được." : "File cũ vào Thùng rác khi bản mới tải xong.";
}

function renderCaptureDup(capture) {
  const info = captureDupInfo(capture);
  if (!info) return "";
  const { m, rel, newH, oldH } = info;
  const head = rel === "higher" ? "Bản này nét hơn bản đã có"
    : rel === "lower" ? "Đã có bản nét hơn"
    : m.strength === "strong" ? "Video này đã tải rồi"
    : m.strength === "medium" ? "Có thể đã tải rồi (cùng trang web)"
    : "Có thể đã tải rồi (trùng tên)";
  let when = "";
  if (m.at) {
    const date = new Date(m.at);
    if (!Number.isNaN(date.getTime())) when = date.toDateString() === new Date().toDateString() ? "hôm nay" : date.toLocaleDateString("vi-VN");
  }
  const detail = [`“${m.name}”`, oldH ? `${oldH}p` : "", captureDupWhere(m), when].filter(Boolean).join(" · ");
  const others = state.capture.dups.filter((entry) => entry.state !== "resumable").length;
  const more = others > 1 ? `<span class="capture-dup-more">và ${others - 1} bản khác giống vậy</span>` : "";
  let extra = "";
  if (rel === "lower") {
    const better = sortedVariants(capture.variants).some((v) => (Number(v.height) || captureHeightOf(v.resolution)) >= oldH);
    extra = `<p class="capture-dup-low">Bạn đang chọn <b>${newH}p</b>, thấp hơn bản <b>${oldH}p</b> đã có.${better ? ` Chọn ${oldH}p trở lên ở mục Chất lượng nếu muốn bản nét hơn.` : ""}</p>`;
  } else if (rel === "higher") {
    extra = `
      <label class="capture-dup-replace">
        <input type="checkbox" data-action="toggle-capture-replace" ${info.replace ? "checked" : ""} ${state.capture.busy ? "disabled" : ""}>
        <span><strong>Thay bản cũ ${oldH}p bằng bản ${newH}p</strong><span>${escapeHtml(captureDupReplaceHint(m, captureGoesToVault()))}</span></span>
      </label>`;
  }
  return `
    <div class="capture-dup is-${rel}" role="status">
      <span class="capture-dup-icon" aria-hidden="true">${icon("warn", { size: 16 })}</span>
      <div class="capture-dup-text">
        <strong>${escapeHtml(head)}</strong>
        <span class="capture-dup-detail">${escapeHtml(detail)}</span>
        ${more}
        ${extra}
      </div>
    </div>`;
}

/** Asks main for earlier copies of the video in the dialog; on name edits too (debounced by the caller). */
let captureDupSeq = 0;
async function checkCaptureDuplicates() {
  const capture = state.capture.queue[0];
  if (!capture || !desktop.capture.duplicates) return;
  const seq = ++captureDupSeq;
  const r = await desktop.capture.duplicates(capture.captureId, state.capture.name).catch(() => null);
  if (seq !== captureDupSeq || state.capture.queue[0] !== capture) return;
  const matches = (r && r.ok && Array.isArray(r.matches)) ? r.matches : [];
  const before = JSON.stringify(state.capture.dups || []);
  state.capture.dups = matches;
  if (JSON.stringify(matches) === before) return;
  // Patch the banner and the button only: the name field may have focus.
  const slot = root.querySelector("[data-capture-dup]");
  const label = root.querySelector("[data-capture-now-label]");
  // A row that can continue (B6) changes more of the dialog (button, disk note): render it whole then.
  if (slot && label && !captureResumable()) {
    slot.innerHTML = renderCaptureDup(capture);
    label.textContent = captureNowLabel(capture);
  } else {
    render();
  }
}
let captureDupTimer = null;

function renderQualityChip(variant, all, duration) {
  const key = variantKey(variant);
  const selected = state.capture.quality === key;
  const height = Number(variant.height) || 0;
  const label = height ? `${height}p` : String(variant.resolution || "Gốc");
  const bandwidth = Number(variant.bandwidth) || 0;
  const sameHeight = all.filter((other) => (Number(other.height) || 0) === height).length > 1;
  let sub = String(variant.resolution || "").replace("x", "×");
  const estBytes = Number(variant.estBytes) || (bandwidth && duration ? (bandwidth * duration) / 8 : 0);
  if (estBytes) sub = formatApproxBytes(estBytes);
  else if (sameHeight && bandwidth) sub = `${(bandwidth / 1e6).toFixed(1)} Mbps`;
  return `
    <button type="button" class="quality-chip ${selected ? "is-on" : ""}" data-action="pick-quality" data-value="${escapeAttr(key)}" aria-pressed="${selected}">
      <strong>${escapeHtml(label)}</strong>
      ${sub && sub !== label ? `<span>${escapeHtml(sub)}</span>` : ""}
    </button>
  `;
}

// ---------- Settings (groups that open and close like vault folders) ----------
const settingsOpenKey = "visubly.settingsOpen";
const settingsGroupIcons = {
  look: '<path d="M12 3a9 9 0 0 0 0 18z"/><path d="M12 3a9 9 0 0 1 0 18"/>',
  player: '<path d="M3 5h18v12H3z"/><path d="m10 8.5 4.5 2.5-4.5 2.5z"/><path d="M8 21h8"/>',
  audio: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16 9a4 4 0 0 1 0 6"/><path d="M18.5 6.5a8 8 0 0 1 0 11"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M4 20h16"/>',
  chrome: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  remote: '<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>',
  vault: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="12" cy="12" r="3.2"/><path d="M12 8.8V7M12 17v-1.8M15.2 12H17M7 12h1.8"/>',
  ai: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M7 10h10M7 14h4M13 14h4"/>',
  about: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5h.01"/>'
};

function foldText(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[đĐ]/g, "d").toLowerCase();
}

function settingsOpenState() {
  if (state.settingsOpen) return state.settingsOpen;
  let stored = null;
  try { stored = JSON.parse(window.localStorage.getItem(settingsOpenKey) || "null"); } catch { stored = null; }
  if (stored && typeof stored === "object") {
    state.settingsOpen = stored;
    return stored;
  }
  // First visit: every group closed, except Chrome while it is not paired yet (not saved until the user toggles).
  return { chrome: state.chrome.known && !(state.chrome.pairedClients > 0) };
}

function saveSettingsOpen(next) {
  state.settingsOpen = next;
  try { window.localStorage.setItem(settingsOpenKey, JSON.stringify(next)); } catch { /* storage unavailable */ }
}

function toggleSettingsGroup(key) {
  const open = { ...settingsOpenState() };
  open[key] = !open[key];
  saveSettingsOpen(open);
  render({ preserveScroll: true });
}

// Open Settings on one group and scroll it into view (used by links elsewhere in the app).
function openSettingsGroup(key) {
  saveSettingsOpen({ ...settingsOpenState(), [key]: true });
  state.settingsQuery = "";
  setScreen("settings");
  requestAnimationFrame(() => document.getElementById(`sg-${key}`)?.scrollIntoView({ block: "start", behavior: "smooth" }));
}

function settingsGroupList() {
  const s = state.settings || {};
  const mode = s.theme || state.theme.mode;
  const groups = [];
  const themeName = { dark: "Tối", light: "Sáng", system: "Theo Windows" }[mode] || "Tối";
  groups.push({
    key: "look", cluster: "Xem video", title: "Giao diện",
    summary: `${themeName} · ${s.seasonalTheme !== false ? "logo và màn mở app theo mùa" : "logo thường quanh năm"}`,
    body: () => renderLookSettings(mode, s)
  });
  const e = state.enhance;
  const enhanceTech = /RTX/i.test(e?.techLabel || "") ? "RTX" : "";
  const enhanceText = !e ? "" : e.effective ? `nâng nét${enhanceTech ? ` ${enhanceTech}` : ""} đang bật` : e.setting ? "nâng nét đang bật" : "nâng nét đang tắt";
  groups.push({
    key: "player", cluster: "Xem video", title: "Trình phát và hình ảnh",
    summary: [s.saveResume !== false ? "Nhớ chỗ đang xem" : "Không lưu chỗ đang xem", enhanceText].filter(Boolean).join(" · "),
    body: () => renderPlayerSettings() + renderEnhanceSettings()
  });
  if (typeof audioSettingsGroup === "function") {
    const audio = audioSettingsGroup();
    if (audio) groups.push({ key: "audio", cluster: "Xem video", ...audio });
  }
  const parallel = Number(s.maxParallelDownloads) || state.download.parallelItems || 2;
  const conns = Number(s.segmentWorkers) || 8;
  groups.push({
    key: "download", cluster: "Tải và kết nối", title: "Tải xuống",
    summary: `${currentDownloadDir() || "Chưa chọn thư mục"} · ${parallel} video cùng lúc · ${conns === 4 ? "ít kết nối" : conns === 16 ? "nhiều kết nối" : "kết nối tự động"}${s.notifyOnComplete !== false ? " · báo khi xong" : ""}${s.closeAction === "hide" ? " · đóng cửa sổ thì chạy ẩn" : ""}`,
    body: () => renderDownloadSettings(s, parallel, conns)
  });
  const chrome = state.chrome;
  const shortSec = Number.isFinite(Number(s.ignoreShortVideosSec)) ? Number(s.ignoreShortVideosSec) : 120;
  const shortText = { 0: "không ẩn video ngắn", 30: "ẩn video ngắn hơn 30 giây", 60: "ẩn video ngắn hơn 1 phút", 120: "ẩn video ngắn hơn 2 phút", 300: "ẩn video ngắn hơn 5 phút" }[shortSec] || "";
  let chromePill = "";
  if (!chrome.known) chromePill = "";
  else if (!chrome.running) chromePill = `<span class="sg-pill is-danger"><span class="sg-dot"></span>Cầu nối chưa chạy</span>`;
  else if (chrome.pairedClients > 0) chromePill = `<span class="sg-pill is-ok"><span class="sg-dot"></span>${chrome.pairedClients > 1 ? `${chrome.pairedClients} trình duyệt` : "Đã ghép nối"}</span>`;
  else chromePill = `<span class="sg-pill is-warn"><span class="sg-dot"></span>Chưa ghép nối</span>`;
  groups.push({
    key: "chrome", cluster: "Tải và kết nối", title: "Kết nối Chrome",
    summary: ["Bắt link video từ Chrome", shortText].filter(Boolean).join(" · "),
    pill: chromePill,
    body: () => renderChromeSettings()
  });
  const remote = state.remote;
  const devices = Array.isArray(remote.devices) ? remote.devices.length : 0;
  groups.push({
    key: "remote", cluster: "Tải và kết nối", title: "Remote · iPhone và TV",
    summary: `${s.remoteAutoStart !== false ? "Tự bật khi mở ViSUBLY" : "Bật tay"} · ${devices ? `${devices} thiết bị đã ghép nối${remote.devices.some((d) => d.kind === "tv") ? ", có TV" : ""}` : "chưa ghép nối thiết bị nào"}`,
    pill: remote.running ? `<span class="sg-pill is-ok"><span class="sg-dot"></span>Đang bật</span>` : "",
    body: () => renderRemoteSettings()
  });
  if (typeof vaultSettingsGroup === "function") {
    const vault = vaultSettingsGroup();
    if (vault) groups.push({ key: "vault", cluster: "Riêng tư", title: "Kho riêng", ...vault });
  }
  groups.push({ key: "ai", cluster: "Khác", title: "Phụ đề AI", summary: "Whisper, Claude và ChatGPT sẽ được cấu hình ở đây.", soon: true });
  const info = state.info;
  const ready = info ? (info.engine?.ok && info.ffmpeg?.ok ? "trình tải video, ffmpeg sẵn sàng" : "có thành phần chưa sẵn sàng") : "đang kiểm tra";
  groups.push({
    key: "about", cluster: "Khác", title: "Giới thiệu",
    summary: `Phiên bản ${info?.version || desktop.boot?.version || "—"} · ${ready}`,
    pill: info && !(info.engine?.ok && info.ffmpeg?.ok) ? `<span class="sg-pill is-danger"><span class="sg-dot"></span>Cần kiểm tra</span>` : "",
    body: () => renderAboutSettings(info)
  });
  return groups;
}

function renderSettings() {
  const query = String(state.settingsQuery || "").trim();
  const q = foldText(query);
  const open = settingsOpenState();
  const groups = settingsGroupList().map((g) => {
    const body = g.body ? g.body() : "";
    const match = !q || foldText(`${g.title} ${g.summary} ${body.replace(/<[^>]+>/g, " ")}`).includes(q);
    return { ...g, bodyHtml: body, match, open: q ? match && !g.soon : Boolean(open[g.key]) };
  });
  const visible = groups.filter((g) => g.match);
  const allOpen = groups.filter((g) => !g.soon).every((g) => open[g.key]);
  let lastCluster = "";
  const list = visible.map((g) => {
    const head = g.cluster !== lastCluster ? `<span class="sg-cat">${escapeHtml(g.cluster)}</span>` : "";
    lastCluster = g.cluster;
    return head + renderSettingsGroup(g);
  }).join("");
  return `
    <section class="screen settings-screen">
      <div class="sg-top">
        <h1 class="h1">Cài đặt</h1>
        <div class="sg-tools">
          <label class="sg-search">${icon("search", { size: 16 })}<input id="settingsSearch" type="search" data-bind="settings.query" value="${escapeAttr(query)}" placeholder="Tìm cài đặt: khoá, loa, thư mục…" aria-label="Tìm trong cài đặt" autocomplete="off"></label>
          ${q ? "" : `<button type="button" class="btn secondary" data-action="settings-all">${allOpen ? "Thu gọn hết" : "Mở hết"}</button>`}
        </div>
      </div>
      <div class="sg-list">
        ${list || `<div class="sg-empty">Không có cài đặt nào khớp “${escapeHtml(query)}”.</div>`}
      </div>
    </section>
  `;
}

function renderSettingsGroup(g) {
  const ic = `<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${settingsGroupIcons[g.key] || ""}</svg>`;
  if (g.soon) {
    return `
      <section class="sg is-soon" id="sg-${g.key}">
        <div class="sg-head is-static">
          <span class="sg-chev" aria-hidden="true"></span>
          <span class="sg-tile">${ic}</span>
          <span class="sg-ttl"><strong>${escapeHtml(g.title)}</strong><span class="sg-sum">${escapeHtml(g.summary)}</span></span>
          <span class="sg-pill is-soon">Sắp có</span>
        </div>
      </section>`;
  }
  return `
    <section class="sg ${g.open ? "is-open" : ""}" id="sg-${g.key}">
      <button type="button" class="sg-head" data-action="settings-group" data-value="${g.key}" aria-expanded="${g.open}" aria-controls="sg-body-${g.key}">
        <span class="sg-chev">${icon("chevronRight", { size: 18 })}</span>
        <span class="sg-tile">${ic}</span>
        <span class="sg-ttl"><strong>${escapeHtml(g.title)}</strong><span class="sg-sum" title="${escapeAttr(g.summary)}">${escapeHtml(g.summary)}</span></span>
        ${g.pill || ""}
      </button>
      ${g.open ? `<div class="sg-body" id="sg-body-${g.key}" role="region" aria-label="${escapeAttr(g.title)}">${g.bodyHtml}</div>` : ""}
    </section>`;
}

// After a search render: mark the rows that contain the words typed.
function highlightSettingsMatches() {
  const q = foldText(String(state.settingsQuery || "").trim());
  if (!q) return;
  root.querySelectorAll(".sg-body > :not(.vault-settings-grid, .sg-sub), .sg-body .vault-settings-col > :not(.sg-sub)").forEach((row) => {
    row.classList.toggle("is-match", foldText(row.textContent).includes(q));
  });
}

function renderLookSettings(mode, s) {
  return `
    <div class="setting-stack">
      <span class="setting-label" id="themeLabel">Màu giao diện</span>
      <div class="segmented is-fit" role="group" aria-labelledby="themeLabel">
        ${segButton("set-theme", "dark", "Tối", mode === "dark")}
        ${segButton("set-theme", "light", "Sáng", mode === "light")}
        ${segButton("set-theme", "system", "Theo Windows", mode === "system")}
      </div>
    </div>
    <div class="setting-row">
      <div class="setting-text"><span class="setting-label">Logo và màn mở app theo mùa</span><span class="setting-hint">Giáng sinh 1/12–25/12 · Tết Dương lịch 26/12–25/1 · Tết Âm lịch tới mùng 10 tháng Giêng. Tắt thì luôn dùng logo thường.</span></div>
      <button type="button" class="switch ${s.seasonalTheme !== false ? "is-on" : ""}" role="switch" aria-checked="${s.seasonalTheme !== false}" aria-label="Logo và màn mở app theo mùa" data-action="toggle-seasonal"><span class="switch-knob"></span></button>
    </div>`;
}

function renderDownloadSettings(s, parallel, conns) {
  const notify = s.notifyOnComplete !== false;
  const keepAwake = s.keepAwakeUntilDone !== false;
  const skipBin = s.skipRecycleBin === true;
  const closeAction = ["hide", "quit"].includes(s.closeAction) ? s.closeAction : "ask";
  const dir = currentDownloadDir();
  return `
    <div class="setting-row">
      <div class="setting-text"><span class="setting-label">Thư mục lưu</span><span class="setting-mono" title="${escapeAttr(dir)}">${escapeHtml(dir || "Chưa chọn")}</span></div>
      <button type="button" class="btn secondary" data-action="change-download-dir">Đổi…</button>
    </div>
    <div class="setting-row">
      <span class="setting-label" id="parallelLabel">Tải cùng lúc</span>
      <div class="segmented is-compact" role="group" aria-labelledby="parallelLabel">
        ${[1, 2, 3].map((value) => segButton("set-parallel", String(value), String(value), parallel === value)).join("")}
      </div>
    </div>
    <div class="setting-row">
      <div class="setting-text"><span class="setting-label" id="connLabel">Số kết nối mỗi video</span><span class="setting-hint">Tự động: tự giảm khi trang giới hạn kết nối. Chọn Ít nếu trang hay báo lỗi.</span></div>
      <div class="segmented is-nowrap" role="group" aria-labelledby="connLabel">
        ${segButton("set-connections", "8", "Tự động", conns !== 4 && conns !== 16)}
        ${segButton("set-connections", "4", "Ít", conns === 4)}
        ${segButton("set-connections", "16", "Nhiều", conns === 16)}
      </div>
    </div>
    <div class="setting-row">
      <div class="setting-text"><span class="setting-label">Thông báo khi tải xong</span><span class="setting-hint">Hiện thông báo Windows khi một video tải xong</span></div>
      <button type="button" class="switch ${notify ? "is-on" : ""}" role="switch" aria-checked="${notify}" aria-label="Thông báo khi tải xong" data-action="toggle-notify"><span class="switch-knob"></span></button>
    </div>
    <div class="setting-row">
      <div class="setting-text"><span class="setting-label">Giữ máy chạy tới khi xong</span><span class="setting-hint">Cho cả Tải xuống và Kho riêng: máy không tự ngủ khi còn việc, khoá máy hay tắt màn hình vẫn chạy tiếp; tự tắt khi hết việc. Gập nắp laptop hoặc bấm Ngủ thì vẫn dừng.</span></div>
      <button type="button" class="switch ${keepAwake ? "is-on" : ""}" role="switch" aria-checked="${keepAwake}" aria-label="Giữ máy chạy tới khi xong" data-action="toggle-keep-awake"><span class="switch-knob"></span></button>
    </div>
    <div class="setting-row">
      <div class="setting-text"><span class="setting-label">Xoá hẳn file, không qua Thùng rác</span><span class="setting-hint">Cho cả Tải xuống và Kho riêng: video bấm “Xoá video” khi thiếu đoạn, bản cũ khi tải lại, bản gốc đã chuyển vào Kho (đổi được cho từng lần trong hộp Chuyển vào Kho). Ổ trống ngay, không lấy lại được.</span></div>
      <button type="button" class="switch ${skipBin ? "is-on" : ""}" role="switch" aria-checked="${skipBin}" aria-label="Xoá hẳn file, không qua Thùng rác" data-action="toggle-skip-bin"><span class="switch-knob"></span></button>
    </div>
    <div class="setting-row">
      <div class="setting-text"><span class="setting-label" id="closeActionLabel">Khi bấm nút đóng lúc đang có việc</span><span class="setting-hint">${escapeHtml(closeActionHint(closeAction))}</span></div>
      <div class="segmented is-nowrap" role="group" aria-labelledby="closeActionLabel">
        ${segButton("set-close-action", "ask", "Hỏi", closeAction === "ask")}
        ${segButton("set-close-action", "hide", "Chạy ẩn", closeAction === "hide")}
        ${segButton("set-close-action", "quit", "Thoát", closeAction === "quit")}
      </div>
    </div>`;
}

/** Cài đặt › Tải xuống: what the window's X does while downloads, Kho riêng jobs or an upscale run. */
function closeActionHint(mode) {
  if (mode === "hide") return "Cửa sổ đóng, việc vẫn chạy tiếp. Biểu tượng ViSUBLY ở góc phải thanh tác vụ để mở lại, tạm dừng hoặc thoát. Không có việc gì thì nút đóng thoát app như thường.";
  if (mode === "quit") return "Thoát ngay, việc đang chạy dừng lại. Lần mở sau Kho riêng và tải xuống chạy tiếp; nâng cấp video phải làm lại.";
  return "Hỏi Chạy ẩn, Ở lại hay Thoát mỗi lần bấm nút đóng khi còn việc chạy.";
}

function renderAboutSettings(info) {
  return `
    ${kvRow("Phiên bản", `<span class="mono-text">${escapeHtml(info?.version || desktop.boot?.version || "—")}</span>`)}
    ${kvRow("Dữ liệu app", `<span class="mono-text" title="${escapeAttr(info?.dataDir || "")}">${escapeHtml(info?.dataDir || "—")}</span>`)}
    ${kvRow("Trình tải video", readinessText(info ? info.engine?.ok : null, info?.engine?.error))}
    ${kvRow("ffmpeg", readinessText(info ? info.ffmpeg?.ok : null))}`;
}

function renderEnhanceSettings() {
  const e = state.enhance;
  if (!e) return "";
  const on = e.setting;
  let status;
  if (e.pending) status = "Đang kiểm tra card đồ họa…";
  else if (!e.supported) status = e.reason || "Máy này chưa hỗ trợ, nên video được phát ở chất lượng gốc.";
  else if (!on) status = "Đang tắt: video được phát ở chất lượng gốc.";
  else if (e.needsRestart) status = "Sẽ bật sau khi khởi động lại ViSUBLY.";
  else if (e.onBattery) status = `Đang bật: ${e.techLabel}, nhưng máy đang chạy pin nên tạm nghỉ (Chromium tắt khi dùng pin). Cắm sạc là chạy lại.`;
  else status = `Đang bật: ${e.techLabel}. Video từ 360p được nâng nét khi hiển thị lớn hơn độ phân giải gốc (cửa sổ lớn, theater, toàn màn hình); ở đúng độ phân giải màn hình thì card khử vết nén. Nhãn trên trình phát cho biết lúc nào card thật sự đang xử lý. Nếu GPU chạy hết sức làm video giật, ViSUBLY tự tạm nghỉ cho video đó.`;
  return `
    <div class="setting-row">
      <div class="setting-text"><span class="setting-label">Nâng chất lượng video</span><span class="setting-hint">Card đồ họa nâng nét ngay khi phát — không xử lý trước, không tạo file mới.</span></div>
      <button type="button" class="switch ${on ? "is-on" : ""}" role="switch" aria-checked="${on}" aria-label="Nâng chất lượng video" data-action="toggle-video-enhance"><span class="switch-knob"></span></button>
    </div>
    <div class="enhance-status sg-tail ${e.effective ? "is-active" : ""}">
      <span class="enhance-dot" aria-hidden="true"></span>
      <span>${escapeHtml(status)}</span>
    </div>
    ${e.disabledText ? `<div class="note is-warning sg-tail">${escapeHtml(e.disabledText)}${on ? "" : " Bạn có thể bật lại nếu muốn thử tiếp."}</div>` : ""}
    ${e.gpu ? kvRow("Card đồ họa", `<span class="mono-text">${escapeHtml(e.gpu)}${e.driver ? ` · driver ${escapeHtml(String(e.driver))}` : ""}</span>`) : ""}
    ${e.supported && e.hint ? `<span class="setting-hint sg-tail">${escapeHtml(e.hint)}</span>` : ""}
    ${e.needsRestart ? `<div class="setting-row is-end sg-tail">${btn("Khởi động lại ngay", "app-relaunch", "primary")}</div>` : ""}
  `;
}

function applyEnhanceStatus(status, { announce = false } = {}) {
  const previous = state.enhance;
  state.enhance = status || null;
  if (announce && status?.disabledText && previous?.setting && !status.setting) showToast(status.disabledText);
  // The stage class decides overlay eligibility; render() patches it in place during fullscreen.
  render({ preserveScroll: true });
}

async function initEnhanceBridge() {
  if (!desktop.video?.getEnhanceStatus) return;
  desktop.video.onEnhanceChanged?.((status) => applyEnhanceStatus(status, { announce: true }));
  try {
    applyEnhanceStatus(await desktop.video.getEnhanceStatus());
  } catch {
    // Optional feature: the player works the same without it.
  }
  startStutterWatchdog();
}

async function toggleVideoEnhance() {
  if (!desktop.video?.setEnhance || !state.enhance) return;
  const next = !state.enhance.setting;
  try {
    applyEnhanceStatus(await desktop.video.setEnhance(next));
    if (next && state.enhance?.needsRestart) showToast("Khởi động lại ViSUBLY để bật nâng chất lượng");
  } catch {
    showToast("Không đổi được cài đặt nâng chất lượng");
  }
}

// Watch for sustained dropped frames while enhancing; if the GPU can't keep up, turn it off.
let stutterTimer = null;
const stutterSample = { video: null, dropped: 0, total: 0, strikes: 0 };
function startStutterWatchdog() {
  clearInterval(stutterTimer);
  stutterTimer = setInterval(() => {
    const video = document.getElementById("mainPlayerVideo");
    if (!state.enhance?.effective || !video || video.paused || typeof video.getVideoPlaybackQuality !== "function") {
      stutterSample.strikes = 0;
      return;
    }
    const q = video.getVideoPlaybackQuality();
    if (stutterSample.video !== video) {
      Object.assign(stutterSample, { video, dropped: q.droppedVideoFrames, total: q.totalVideoFrames, strikes: 0 });
      return;
    }
    const total = q.totalVideoFrames - stutterSample.total;
    const dropped = q.droppedVideoFrames - stutterSample.dropped;
    stutterSample.dropped = q.droppedVideoFrames;
    stutterSample.total = q.totalVideoFrames;
    if (total < 60) return; // not enough frames to judge (seek, buffering, short clip)
    const ratio = dropped / total;
    stutterSample.strikes = ratio > 0.2 ? stutterSample.strikes + 1 : ratio < 0.05 ? 0 : stutterSample.strikes;
    if (stutterSample.strikes >= 3) {
      stutterSample.strikes = 0;
      // Main replies with the new status and also broadcasts it; whichever arrives first announces it
      // (applyEnhanceStatus only toasts on the on -> off transition, so it is never shown twice).
      desktop.video?.reportStutter?.({ dropRatio: ratio }).then((status) => applyEnhanceStatus(status, { announce: true })).catch(() => {});
    }
  }, 5000);
}

function renderRemoteSettings() {
  const remote = state.remote;
  const autoStart = state.settings?.remoteAutoStart !== false;
  const devices = Array.isArray(remote.devices) ? remote.devices : [];
  const deviceRows = devices.map((device) => {
    const tv = device.kind === "tv";
    const hint = tv
      ? ["ViSUBLY TV", device.model, device.address, "không tự gỡ"].filter(Boolean).join(" · ")
      : `Lần cuối: ${formatShortDate(device.lastSeen) || "—"}${device.expiresAt ? ` · tự gỡ ${formatShortDate(device.expiresAt)} nếu không dùng` : ""}`;
    return `
    <div class="setting-row">
      <span class="dev-icon" aria-hidden="true">${icon(tv ? "tv" : "phone", { size: 18, stroke: 2 })}</span>
      <div class="setting-text">
        <span class="setting-label">${escapeHtml(device.name || "Thiết bị")}${device.online ? ` <span class="sg-pill is-ok"><span class="sg-dot"></span>Đang kết nối</span>` : ""}</span>
        <span class="setting-hint">${escapeHtml(hint)}</span>
      </div>
      <button type="button" class="btn secondary" data-action="remote-revoke" data-id="${escapeAttr(device.id)}">Gỡ</button>
    </div>
  `;
  }).join("");
  return `
    <div class="setting-row">
      <div class="setting-text">
        <span class="setting-label">Remote</span>
        <span class="setting-hint">${remote.running ? "Đang bật · iPhone và TV đã ghép nối tự kết nối qua mạng nhà." : "Xem video trên iPhone và TV qua mạng nhà. Ghép nối một lần: iPhone quét mã QR, TV bấm Cho phép trên máy này."}</span>
      </div>
      <button type="button" class="btn secondary" data-action="start-remote">${remote.running ? "Hiện mã QR" : "Bật Remote"}</button>
    </div>
    ${renderRemoteHttpsRow()}
    <div class="setting-row">
      <div class="setting-text">
        <span class="setting-label">Tự bật khi mở ViSUBLY</span>
        <span class="setting-hint">Khi đã có thiết bị ghép nối, iPhone và TV vào được mà không cần bật tay.</span>
      </div>
      <button type="button" class="switch ${autoStart ? "is-on" : ""}" role="switch" aria-checked="${autoStart}" aria-label="Tự bật Remote khi mở ViSUBLY" data-action="toggle-remote-autostart"><span class="switch-knob"></span></button>
    </div>
    ${remote.running && remote.lanIp ? `<div class="setting-row">
      <div class="setting-text">
        <span class="setting-label">Địa chỉ để nhập tay trên TV</span>
        <span class="setting-hint">Khi ViSUBLY TV không tự thấy máy này: chọn Nhập địa chỉ IP trên TV rồi gõ số này.</span>
      </div>
      <strong class="mono-text">${escapeHtml(remote.lanIp)}</strong>
    </div>` : ""}
    ${devices.length ? `<div class="sg-sub">Thiết bị đã ghép nối (${devices.length}) · iPhone tự gỡ sau 3 ngày không dùng, TV không tự gỡ</div>${deviceRows}
      <div class="sg-tail">${btn("Gỡ tất cả", "remote-revoke-all", "ghost danger-text sg-flush")}</div>`
      : `<div class="setting-row"><span class="setting-hint">Chưa có thiết bị nào được ghép nối.</span></div>`}
  `;
}

/** One line on the HTTPS address (visubly.duytheegg.xyz/remote) of the iPhone Remote, with its switch. */
function remoteHttpsText() {
  const h = state.remote.https;
  if (state.settings?.remoteHttps === false) return { text: "Tắt · iPhone mở thẳng địa chỉ 192.168… của máy (http).", retry: false };
  if (!state.remote.running) return { text: "iPhone mở Remote ngay trên visubly.duytheegg.xyz/remote, kết nối an toàn tới máy này. Chuẩn bị khi bật Remote.", retry: false };
  const name = (h && h.name) || {};
  const server = (h && h.server) || {};
  if (server.ready) {
    const until = name.notAfter ? ` · chứng chỉ tới ${new Date(name.notAfter).toLocaleDateString("vi-VN")}` : "";
    return { text: `Đang dùng · quét mã QR là mở visubly.duytheegg.xyz/remote, kết nối an toàn tới máy này${until}.`, retry: false, ok: true };
  }
  if (name.state === "working" || (!name.state || name.state === "off")) return { text: "Đang chuẩn bị địa chỉ an toàn cho máy này (lần đầu mất khoảng nửa phút)…", retry: false };
  if (name.error === "no-lan") return { text: "Máy chưa nối mạng nhà (Wi-Fi/LAN) nên iPhone dùng kết nối thường (http).", retry: true };
  if (name.error === "not-configured") return { text: "Máy chủ visubly chưa sẵn sàng cho việc này; tạm thời iPhone dùng kết nối thường (http).", retry: true };
  if (server.error && name.state === "ready") return { text: `Không mở được cổng ${server.port || 3589} (${server.error}); iPhone dùng kết nối thường.`, retry: true };
  const when = name.retryAt ? ` Tự thử lại lúc ${new Date(name.retryAt).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" })}.` : "";
  const why = {
    offline: "máy chưa vào được Internet",
    acme: "Let's Encrypt chưa cấp chứng chỉ",
    "rate-limited": "thử quá nhiều lần, đợi một lúc",
    full: "máy chủ visubly tạm hết chỗ",
    "dns-failed": "máy chủ tên miền đang lỗi",
    "bad-key": "sẽ xin tên mới cho máy này"
  }[name.error] || name.error || "lỗi không rõ";
  return { text: `Chưa lấy được địa chỉ an toàn (${why}); iPhone dùng kết nối thường.${when}`, retry: true };
}

function renderRemoteHttpsRow() {
  const on = state.settings?.remoteHttps !== false;
  const info = remoteHttpsText();
  return `
    <div class="setting-row">
      <div class="setting-text">
        <span class="setting-label">Mở trên visubly.duytheegg.xyz (HTTPS)</span>
        <span class="setting-hint" data-remote-https>${escapeHtml(info.text)}</span>
      </div>
      <div class="setting-actions">
        ${on && info.retry && state.remote.running ? btn("Thử lại", "remote-https-retry", "ghost") : ""}
        <button type="button" class="switch ${on ? "is-on" : ""}" role="switch" aria-checked="${on}" aria-label="Mở Remote trên visubly.duytheegg.xyz" data-action="toggle-remote-https"><span class="switch-knob"></span></button>
      </div>
    </div>`;
}

async function refreshRemoteHttps() {
  if (!desktop.airplay?.httpsStatus) return;
  try {
    applyRemoteHttps(await desktop.airplay.httpsStatus());
  } catch {}
}

function applyRemoteHttps(status) {
  state.remote.https = status || null;
  const ready = Boolean(status && status.enabled && status.server && status.server.ready);
  const changed = ready !== state.remote.httpsReady;
  state.remote.httpsReady = ready;
  // The QR is on screen: it switches between the website link and the plain http link.
  if (changed && state.remote.qrUrl && desktop.airplay?.info) {
    desktop.airplay.info().then((info) => {
      if (!state.remote.qrUrl || !info?.qrUrl) return;
      state.remote.qrUrl = info.qrUrl;
      state.remote.testUrl = info.pairingUrl || state.remote.testUrl;
      render();
    }).catch(() => {});
  }
  if (state.screen === "settings") {
    const hint = document.querySelector("[data-remote-https]");
    if (hint) render({ preserveScroll: true });
  }
}

async function refreshRemoteState() {
  if (!desktop.airplay?.listDevices) return;
  try {
    const [devices, info] = await Promise.all([desktop.airplay.listDevices(), desktop.airplay.info()]);
    state.remote.devices = Array.isArray(devices) ? devices : [];
    state.remote.running = Boolean(info?.running);
    state.remote.lanIp = (Array.isArray(info?.addresses) ? info.addresses.find((a) => a && !a.virtual) : null)?.address || "";
  } catch {
    // Remote is optional; keep the last known state.
  }
  if (state.screen === "settings") render();
}

function respondRemotePairing(allow) {
  const requestId = state.remote.pairingRequestId;
  state.remote.pairingActive = false;
  state.remote.pairingPin = null;
  state.remote.pairingRequestId = "";
  render();
  if (requestId && desktop.airplay?.respondPairing) {
    desktop.airplay.respondPairing(requestId, allow).then(() => {
      if (allow) showToast("Đã cho phép thiết bị kết nối");
    }).catch(() => {});
  }
}

function renderChromeSettings() {
  const pairing = state.pairing;
  const secondsLeft = pairing.code ? Math.max(0, (pairing.expiresAt - Date.now()) / 1000) : 0;
  let code;
  let hint;
  if (pairing.loading) {
    code = `<span class="pair-code is-muted">··· ···</span>`;
    hint = "Đang tạo mã…";
  } else if (pairing.code && secondsLeft > 0) {
    code = `<span class="pair-code" aria-label="Mã ghép nối ${escapeAttr(pairing.code.split("").join(" "))}">${escapeHtml(formatPairingCode(pairing.code))}</span>`;
    hint = `Nhập mã này ở biểu tượng ViSUBLY trên thanh Chrome. <span data-pair-countdown aria-live="off">Hết hạn sau ${formatClock(secondsLeft)}</span>`;
  } else {
    code = `<span class="pair-code is-muted">— — —</span>`;
    hint = `<span class="${pairing.error ? "is-danger" : ""}">${escapeHtml(pairing.error || "Mã đã hết hạn. Bấm Tạo mã mới.")}</span>`;
  }
  const guideOpen = Boolean(pairing.showGuide);
  return `
    <div class="setting-row">
      <div class="setting-text"><span class="setting-label">Mã ghép nối</span><span class="setting-hint">${hint}</span></div>
      ${code}
    </div>
    <div class="btn-row sg-tail">
      <button type="button" class="btn secondary" data-action="new-pairing-code" ${pairing.loading ? "disabled" : ""}>Tạo mã mới</button>
      <button type="button" class="btn secondary" data-action="open-extension-folder">Mở thư mục extension</button>
      <button type="button" class="btn secondary" data-action="toggle-extension-guide" aria-expanded="${guideOpen}">${guideOpen ? "Ẩn cách cài" : "Cách cài extension"}</button>
      ${pairing.confirmRevoke
        ? `<span class="confirm-inline" role="group" aria-label="Xác nhận hủy ghép nối">
            <button type="button" class="btn danger" data-action="confirm-revoke">Hủy ghép nối</button>
            <button type="button" class="btn ghost" data-action="cancel-revoke">Thôi</button>
          </span>`
        : `<button type="button" class="btn danger-text" data-action="ask-revoke">Hủy mọi ghép nối</button>`}
    </div>
    ${guideOpen ? `<ol class="steps sg-tail">
      <li>Mở <strong>chrome://extensions</strong>, bật <strong>Developer mode</strong>, bấm <strong>Load unpacked</strong> và chọn thư mục extension.</li>
      <li>Bấm biểu tượng ViSUBLY trên thanh Chrome, nhập mã ở trên.</li>
      <li>Mở trang có video, bấm phát rồi bấm <strong>Tải bằng ViSUBLY</strong>.</li>
    </ol>` : ""}
    ${pairing.notice ? `<div class="note sg-tail" role="status">${escapeHtml(pairing.notice)}</div>` : ""}
    ${renderShortVideoSetting()}
  `;
}

function renderShortVideoSetting() {
  const stored = Number(state.settings?.ignoreShortVideosSec);
  const current = Number.isFinite(stored) ? stored : 120;
  const choices = [[0, "Tắt"], [30, "30 giây"], [60, "1 phút"], [120, "2 phút"], [300, "5 phút"]];
  return `
    <div class="setting-stack">
      <div class="setting-text">
        <span class="setting-label" id="shortVideosLabel">Ẩn video ngắn hơn</span>
        <span class="setting-hint">Bỏ qua video xem trước và quảng cáo ngắn khi bắt link từ Chrome.</span>
      </div>
      <div class="segmented is-fit" role="group" aria-labelledby="shortVideosLabel">
        ${choices.map(([value, label]) => segButton("set-short-videos", String(value), label, current === value)).join("")}
      </div>
    </div>
  `;
}

function segButton(action, value, label, pressed) {
  return `<button type="button" class="seg-btn ${pressed ? "is-on" : ""}" data-action="${action}" data-value="${escapeAttr(value)}" aria-pressed="${pressed}">${escapeHtml(label)}</button>`;
}

function kvRow(label, valueHtml) {
  return `<div class="kv-row"><span class="kv-label">${label}</span>${valueHtml}</div>`;
}

function readinessText(ok, error = "") {
  if (ok === null || ok === undefined) return `<span class="muted">Đang kiểm tra…</span>`;
  return ok ? `<span class="is-ok">Sẵn sàng</span>` : `<span class="is-danger" title="${escapeAttr(error || "")}">Chưa sẵn sàng</span>`;
}

// ---------- Intro + modals ----------
function renderIntro() {
  return `
    <div class="intro" data-intro data-action="dismiss-intro">
      <div class="intro-inner">
        <img class="intro-logo" src="./assets/brand/visubly-egg.svg" width="112" height="112" alt="">
        <div class="intro-word">ViSUBLY</div>
        <div class="intro-tag">GRAB · SUB · WATCH</div>
      </div>
      <div class="intro-skip">Bấm để bỏ qua</div>
    </div>
  `;
}

function renderRemoteModal() {
  if (state.capture.queue.length) return "";
  if (state.remote.pairingActive && state.remote.pairingKind === "tv") {
    const device = state.remote.pairingDevice || "Một TV";
    const model = state.remote.pairingModel && state.remote.pairingModel !== device ? ` (${escapeHtml(state.remote.pairingModel)})` : "";
    return `
      <div class="dialog-overlay">
        <section class="dialog is-narrow is-center" role="dialog" aria-modal="true" aria-labelledby="pairTitle">
          <span class="dialog-icon">${icon("tv", { size: 26, stroke: 2 })}</span>
          <h2 id="pairTitle" class="dialog-title">Cho phép TV kết nối?</h2>
          <p class="dialog-text"><strong>${escapeHtml(device)}</strong>${model} muốn xem video trên máy tính này. Kiểm tra mã đang hiện trên TV giống mã dưới đây rồi bấm Cho phép.</p>
          <div class="pair-code" aria-label="Mã ghép nối ${escapeAttr(state.remote.pairingCode.split("").join(" "))}">${state.remote.pairingCode.split("").map((d) => `<span>${escapeHtml(d)}</span>`).join("")}</div>
          <div class="dialog-actions is-center">
            ${btn("Từ chối", "remote-deny", "secondary")}
            ${btn("Cho phép", "remote-allow", "primary")}
          </div>
          <p class="dialog-note">Chỉ cần cho phép một lần. TV không tự gỡ; muốn gỡ thì vào Cài đặt › Remote · iPhone và TV.</p>
        </section>
      </div>
    `;
  }
  if (state.remote.pairingActive) {
    const device = state.remote.pairingDevice || "Một thiết bị";
    return `
      <div class="dialog-overlay">
        <section class="dialog is-narrow is-center" role="dialog" aria-modal="true" aria-labelledby="pairTitle">
          <span class="dialog-icon">${icon("phone", { size: 26, stroke: 2 })}</span>
          <h2 id="pairTitle" class="dialog-title">Cho phép kết nối?</h2>
          <p class="dialog-text"><strong>${escapeHtml(device)}</strong> muốn xem video trên máy tính này qua Wi-Fi. Chỉ cần cho phép một lần, lần sau thiết bị tự kết nối.</p>
          <div class="dialog-actions is-center">
            ${btn("Từ chối", "remote-deny", "secondary")}
            ${btn("Cho phép", "remote-allow", "primary")}
          </div>
          ${state.remote.pairingPin ? `<p class="dialog-note">Dùng app ViSUBLY cũ trên điện thoại? Nhập mã <strong class="mono-text">${escapeHtml(state.remote.pairingPin)}</strong></p>` : ""}
        </section>
      </div>
    `;
  }

  if (!state.remote.qrUrl && !state.remote.loading) return "";
  return `
    <div class="dialog-overlay">
      <section class="dialog is-narrow is-center" role="dialog" aria-modal="true" aria-labelledby="remoteTitle">
        <h2 id="remoteTitle" class="dialog-title">Remote iPhone</h2>
        <p class="dialog-text">${state.remote.httpsReady
          ? "Quét mã QR bằng camera iPhone: Remote mở ngay trên visubly.duytheegg.xyz/remote, kết nối an toàn qua Wi-Fi. Vào lại trong 3 ngày không cần quét mã; bỏ không dùng 3 ngày thì quét lại."
          : "Quét mã QR bằng camera iPhone để xem video qua Wi-Fi. Vào lại trong 3 ngày không cần quét mã; bỏ không dùng 3 ngày thì quét lại."}</p>
        ${state.remote.loading
          ? `<div class="qr-box is-loading"><span class="spinner" aria-hidden="true"></span><span>Đang bật…</span></div>`
          : `<img class="qr-box" src="${escapeAttr(state.remote.qrUrl)}" alt="Mã QR để mở Remote trên điện thoại" width="232" height="232">`}
        ${!state.remote.loading && state.remote.addresses?.length ? `<p class="dialog-note" data-remote-addresses>Không quét được? Mở Safari trên iPhone, gõ <b>${escapeHtml(state.remote.addresses[0])}</b>${state.remote.addresses.length > 1 ? ` (hoặc ${state.remote.addresses.slice(1).map(escapeHtml).join(", ")})` : ""} rồi bấm Kết nối.</p>` : ""}
        ${!state.remote.loading && state.remote.qrUrl && !state.remote.httpsReady ? `<p class="dialog-note" data-remote-site>Muốn iPhone nhớ máy này cho lần sau? Mở <b>visubly.duytheegg.xyz/remote</b> trên iPhone, bấm Quét mã rồi quét mã trên.</p>` : ""}
        <p class="dialog-note">${state.remote.awake ? "Máy tính đang được giữ thức để phát video; màn hình vẫn có thể tắt." : "Khi phát qua Remote, máy tính được giữ thức; màn hình vẫn có thể tắt."}</p>
        <div class="dialog-actions is-center">
          ${state.remote.loading ? "" : btn("Sao chép link", "copy-remote-link", "secondary")}
          ${btn("Đóng", "close-remote", "primary")}
        </div>
      </section>
    </div>
  `;
}


function playerViewModel() {
  const p = state.player;
  const fullscreen = isPlayerStageFullscreen();
  p.fullscreen = fullscreen;
  const hasVideo = Boolean(p.videoUrl);
  const folderIndex = currentFolderVideoIndex();
  const theater = hasVideo && p.theater;
  return {
    p,
    hasVideo,
    theater,
    fullscreen,
    overlay: hasVideo && (fullscreen || p.theater),
    hasSubtitles: hasRealSubtitleTrack(),
    videoName: p.displayName || (p.videoPath ? pathBaseName(p.videoPath) : "Chưa chọn video"),
    srtName: p.srtPath ? pathBaseName(p.srtPath) : "",
    folderIndex,
    folderCount: state.folder.videos.length,
    // The hover rail only appears over the picture (chế độ rạp / toàn màn hình); otherwise the side panel lists the folder.
    showFolderRail: folderIndex >= 0 && (theater || fullscreen)
  };
}

function renderPlayerStudio() {
  const m = playerViewModel();
  const p = m.p;
  const side = playerSideModel(m);
  const narrow = playerIsNarrow();
  lastPlayerNarrow = narrow;
  const showSide = Boolean(side) && playerPanelShown(narrow) && !m.theater && !m.fullscreen;
  const layoutClasses = ["player-layout", showSide ? "has-side" : "", narrow ? "is-narrow" : "", m.theater ? "theater" : ""].filter(Boolean).join(" ");
  return `
    <section class="screen player-screen ${m.theater ? "is-theater" : ""} ${p.vault ? "is-vault" : ""}">
      ${renderPlayerHeader(m, side)}
      <div class="${layoutClasses}">
        <div class="player-main">${renderPlayerStage(m)}${p.vault && p.vault.staging && typeof renderVaultStagingAsk === "function" ? renderVaultStagingAsk() : ""}</div>
        ${showSide ? renderPlayerSide(m, side) : ""}
      </div>
    </section>
  `;
}

// Below this width (the main area beside the app sidebar) the side panel would squeeze the picture: it then
// opens as a drawer over the right edge instead, closed by default. Wide windows keep the saved choice.
const playerNarrowWidth = 1060;
let lastPlayerNarrow = null;

function playerIsNarrow() {
  const main = document.querySelector(".main");
  const width = main && main.clientWidth ? main.clientWidth : window.innerWidth - (state.sidebarCollapsed ? 72 : 232);
  return width < playerNarrowWidth;
}

function playerPanelShown(narrow = playerIsNarrow()) {
  return narrow ? state.player.panelDrawer === true : state.player.panelOpen !== false;
}

/** Window resized / sidebar collapsed across the breakpoint: re-render the player (the <video> is kept). */
function syncPlayerWidthLayout() {
  if (state.screen !== "player" || lastPlayerNarrow === null || isPlayerStageFullscreen()) return;
  if (playerIsNarrow() !== lastPlayerNarrow) {
    state.player.panelDrawer = false;
    render();
  }
}

let playerResizeFrame = 0;
const schedulePlayerWidthSync = () => {
  cancelAnimationFrame(playerResizeFrame);
  playerResizeFrame = requestAnimationFrame(syncPlayerWidthLayout);
};
window.addEventListener("resize", schedulePlayerWidthSync);
// The root element survives every render: its size changes with the window, whatever the cause.
if (typeof ResizeObserver === "function") new ResizeObserver(schedulePlayerWidthSync).observe(document.documentElement);

/** Breadcrumb + title + format chip on the left, actions on the right (one 56 px row). */
function renderPlayerHeader(m, side) {
  const p = m.p;
  const sep = `<span class="pv-sep" aria-hidden="true">/</span>`;
  const vaultHead = p.vault && typeof vaultPlayerHeadInfo === "function" ? vaultPlayerHeadInfo() : null;
  let lead = "";
  let crumbs = [];
  if (p.vault) {
    lead = `<button type="button" class="btn outline pv-back" data-vault="back-to-vault" aria-label="Về Kho riêng" title="Về Kho riêng, cuộn tới video này">${icon("arrowL")}<span>Về Kho riêng</span></button>`;
    crumbs = [`<span class="pv-crumb">${icon("lock", { size: 14, stroke: 2 })}Kho riêng</span>`, `<span class="pv-crumb">${escapeHtml(vaultHead?.group || "Video lẻ")}</span>`];
  } else if (m.folderIndex >= 0) {
    const video = state.folder.videos[m.folderIndex];
    lead = `<button type="button" class="pv-crumb-link" data-action="back-to-folder-context" title="Về Thư viện">${icon("arrowL", { size: 16, stroke: 2 })}<span>Thư viện</span></button>`;
    crumbs = [`<span class="pv-crumb">${escapeHtml(groupLabel(video?.groupName))}</span>`];
  } else {
    lead = `<span class="pv-crumb">Trình phát</span>`;
  }
  const chip = vaultHead?.chip || (m.hasVideo && p.videoHeight ? `${p.videoHeight}p` : "");
  const title = m.hasVideo ? m.videoName : "Chưa chọn video";
  const shown = playerPanelShown();
  const panelLabel = shown ? "Ẩn bảng bên (B)" : "Hiện bảng bên (B)";
  const panelBtn = side
    ? `<button type="button" class="btn icon outline pv-panel-btn ${shown ? "is-on" : ""}" data-action="toggle-player-panel" aria-pressed="${shown}" aria-label="${panelLabel}" title="${panelLabel}">${icon("panelRight")}</button>`
    : "";
  const staging = Boolean(p.vault && p.vault.staging);
  const actions = p.vault
    ? `${staging
        ? `<span class="pv-status is-warn" title="Bản tạm trong thư mục ẩn của Kho, xoá hẳn khi đã mã hoá xong"><span class="status-dot is-warn" aria-hidden="true"></span>Bản tạm chưa mã hoá</span>`
        : `<span class="pv-status" title="Video trong Kho chỉ phát được khi Kho đang mở"><span class="status-dot is-ok" aria-hidden="true"></span>Kho đang mở</span>`}
       ${m.hasVideo && !staging ? `<button type="button" class="btn outline" data-vault="cover-now" aria-label="Đặt làm ảnh bìa" title="Dùng khung hình đang xem làm ảnh bìa">${icon("image")}<span>Đặt làm ảnh bìa</span></button>` : ""}
       <button type="button" class="btn icon lock" data-vault="lock-now" aria-label="Khoá Kho ngay (dừng phát)" title="Khoá Kho ngay, dừng phát · Ctrl+L">${icon("lock")}</button>`
    : `${btn("Nạp phụ đề", "choose-srt", "secondary", "captions", 'aria-label="Nạp phụ đề" title="Nạp phụ đề (.srt)"')}${btn("Chọn video", "choose-video", "primary", "folder", 'aria-label="Chọn video" title="Chọn video"')}`;
  return `
    <header class="pv-head">
      <div class="pv-crumbs">
        ${lead}
        ${crumbs.map((c) => sep + c).join("")}
        ${sep}<strong class="pv-title" title="${escapeAttr(title)}">${escapeHtml(title)}</strong>
        <span class="pv-chip mono" data-player-res ${chip ? "" : "hidden"}>${escapeHtml(chip)}</span>
      </div>
      <div class="pv-actions">${actions}${panelBtn}</div>
    </header>`;
}

/** Tabs of the side panel: library folder / Kho folder list, dialogue, subtitle style, vault info. null = no panel. */
function playerSideModel(m) {
  const p = m.p;
  const tabs = [];
  let vaultSide = null;
  if (p.vault && typeof vaultPlayerSide === "function") {
    vaultSide = vaultPlayerSide();
    if (vaultSide) tabs.push({ id: "list", label: vaultSide.listLabel });
  } else if (m.folderIndex >= 0) {
    tabs.push({ id: "list", label: `Danh sách ${m.folderCount}` });
  }
  if (m.hasSubtitles) tabs.push({ id: "cues", label: "Lời thoại" });
  if (m.hasSubtitles && !vaultSide) tabs.push({ id: "style", label: "Kiểu phụ đề" });
  if (vaultSide) tabs.push({ id: "info", label: "Thông tin" });
  if (!tabs.length) return null;
  const active = tabs.some((t) => t.id === p.panelTab) ? p.panelTab : tabs[0].id;
  return { tabs, active, vaultSide };
}

function renderPlayerSide(m, side) {
  const p = m.p;
  let body = "";
  if (side.active === "list") {
    if (side.vaultSide) {
      body = side.vaultSide.listHtml;
    } else {
      const video = state.folder.videos[m.folderIndex];
      body = `
        <div class="pv-list-head"><span class="muted">${escapeHtml(groupLabel(video?.groupName))} · ${m.folderCount} video</span>${renderAutoNextToggle("Tự phát tiếp")}</div>
        <div class="player-folder-list pv-list" data-player-folder-list="sidebar">${renderPlayerFolderListItems(m.folderIndex)}</div>`;
    }
  } else if (side.active === "cues") {
    body = `${side.vaultSide && typeof vaultCuesSubPick === "function" ? vaultCuesSubPick() : ""}${renderPlayerCues(m)}${side.vaultSide ? `<div class="pv-style-inline"><div class="eyebrow">KIỂU PHỤ ĐỀ</div>${renderPlayerStyleControls(p)}</div>` : ""}`;
  } else if (side.active === "style") {
    body = `<div class="pv-style">${renderPlayerStyleControls(p)}</div>`;
  } else if (side.active === "info" && side.vaultSide) {
    body = side.vaultSide.infoHtml;
  }
  return `
    <aside class="pv-side" aria-label="Bảng bên trình phát">
      ${side.vaultSide ? side.vaultSide.headHtml : ""}
      <div class="pv-tabs" role="tablist" aria-label="Bảng bên">
        ${side.tabs.map((t) => `<button type="button" class="pv-tab" role="tab" data-action="player-tab" data-value="${t.id}" aria-selected="${t.id === side.active}">${escapeHtml(t.label)}</button>`).join("")}
      </div>
      <div class="pv-side-body ${side.active === "cues" ? "is-cues" : ""}" role="tabpanel">${body}</div>
    </aside>`;
}

function renderAutoNextToggle(label) {
  const on = state.player.autoNext !== false;
  return `<label class="pv-check"><input type="checkbox" data-player-autonext ${on ? "checked" : ""}> ${escapeHtml(label)}</label>`;
}

function renderPlayerCues(m) {
  const p = m.p;
  const cues = m.hasSubtitles ? p.cues : [];
  return `
    <div class="player-transcript pv-cues">
      ${cues.map((cue, index) => `
        <button class="subtitle-line transcript-line ${isCueActive(cue, p.currentTime) ? "active" : ""}" data-action="seek-cue" data-time="${cue.start}" data-cue-index="${index}" data-cue-start="${cue.start}" data-cue-end="${cue.end}">
          <span class="mono muted">${formatClock(cue.start)}</span>
          <strong>${escapeHtml(cue.text)}</strong>
        </button>`).join("")}
    </div>`;
}

function renderPlayerStyleControls(p) {
  const sw = (action, on, label) => `
    <div class="pv-style-row"><span>${label}</span><button type="button" class="switch ${on ? "is-on" : ""}" role="switch" aria-checked="${on}" aria-label="${label}" data-action="${action}"><span class="switch-knob"></span></button></div>`;
  const range = (key, label, min, max, step, value) => `
    <label class="pv-style-range"><span>${label} <span class="mono muted" data-player-style-value="${key}">${value}px</span></span><input type="range" min="${min}" max="${max}" step="${step}" value="${value}" data-player-style="${key}" aria-label="${label}"></label>`;
  return `
    ${sw("subtitle-toggle", p.subtitleOn, "Hiện phụ đề")}
    ${sw("subtitle-bg", p.style.background, "Nền sau chữ")}
    ${sw("subtitle-outline", p.style.outline, "Viền chữ")}
    ${range("fontSize", "Cỡ chữ", 14, 40, 1, p.style.fontSize)}
    ${range("bottom", "Vị trí (cách đáy)", 24, 150, 2, p.style.bottom)}`;
}

/** The neighbours of the current video: library folder, or the Kho folder it belongs to. */
function playerSiblings() {
  const p = state.player;
  if (p.vault) return typeof vaultPlayerSiblings === "function" ? vaultPlayerSiblings() : { inList: false };
  const index = currentFolderVideoIndex();
  if (index < 0) return { inList: false };
  const next = state.folder.videos[index + 1];
  return { inList: true, hasPrev: index > 0, hasNext: Boolean(next), nextTitle: next ? next.name || pathBaseName(next.path) : "", group: groupLabel(state.folder.videos[index]?.groupName) };
}

function stepPlayer(delta) {
  if (state.player.vault) return typeof vaultPlayerStep === "function" ? vaultPlayerStep(delta) : undefined;
  return stepFolderVideo(delta);
}

// "Tiếp theo" card: when a video ends inside a list, the next one starts after a short countdown.
const nextUpSeconds = 8;
let nextUpTimer = null;

function startNextUp() {
  const sib = playerSiblings();
  if (!sib.inList || !sib.hasNext || state.player.autoNext === false) return false;
  state.player.nextUp = { token: state.player.sourceToken, at: Date.now() + nextUpSeconds * 1000, title: sib.nextTitle, group: sib.group };
  clearInterval(nextUpTimer);
  nextUpTimer = setInterval(tickNextUp, 250);
  patchPlayerStage();
  return true;
}

function tickNextUp() {
  const n = state.player.nextUp;
  if (!n || n.token !== state.player.sourceToken) return cancelNextUp(false);
  const left = Math.max(0, Math.ceil((n.at - Date.now()) / 1000));
  const el = document.querySelector("[data-next-up-count]");
  if (el) el.textContent = String(left);
  if (left <= 0) playNextUp();
}

function cancelNextUp(patch = true) {
  clearInterval(nextUpTimer);
  nextUpTimer = null;
  if (!state.player.nextUp) return;
  state.player.nextUp = null;
  if (patch) patchPlayerStage();
}

function playNextUp() {
  cancelNextUp(false);
  return stepPlayer(1);
}

function renderNextUpCard() {
  const n = state.player.nextUp;
  if (!n || n.token !== state.player.sourceToken) return "";
  const left = Math.max(0, Math.ceil((n.at - Date.now()) / 1000));
  return `
    <div class="pv-next" role="status">
      <span class="pv-next-eyebrow">TIẾP THEO${n.group ? ` TRONG “${escapeHtml(n.group)}”` : ""} · <span data-next-up-count>${left}</span> GIÂY</span>
      <strong title="${escapeAttr(n.title)}">${escapeHtml(n.title)}</strong>
      <span class="pv-next-actions">
        <button type="button" class="btn small primary" data-action="next-up-play">Phát ngay</button>
        <button type="button" class="btn small outline" data-action="next-up-cancel">Huỷ</button>
      </span>
    </div>`;
}

function playerStageClasses(m) {
  const enhance = state.enhance;
  return [
    "player-stage",
    m.overlay ? "is-overlay" : "",
    m.fullscreen ? "is-fullscreen" : "",
    // Re-renders must not pop the hidden overlay bar back up mid-playback.
    m.overlay && playerControlsHidden && m.p.playing ? "is-controls-idle" : "",
    // GPU super resolution only applies to an overlay-eligible video: square corners allow it,
    // a 2px rounded clip blocks it at once (switched off during this run, or paused by the stutter guard
    // in enhance-live.js).
    enhance?.effective ? "is-enhanced" : "",
    (enhance?.launchActive && !enhance?.setting) || (typeof enhanceGuardPaused === "function" && enhanceGuardPaused()) ? "is-enhance-blocked" : ""
  ].filter(Boolean).join(" ");
}

function playerFrameClasses(m) {
  return ["player-frame", m.hasVideo ? "has-video" : ""].filter(Boolean).join(" ");
}

// The stage is the fullscreen target: video frame + overlays + control bar only.
function renderPlayerStage(m) {
  return `
    <div class="${playerStageClasses(m)}" data-player-stage>
      <div class="${playerFrameClasses(m)}" data-player-drop>
        ${renderPlayerVideoElement(m)}
        ${renderPlayerFrameLayer(m)}
      </div>
      ${renderPlayerConsole(m)}
    </div>
  `;
}

function renderPlayerVideoElement(m) {
  const p = m.p;
  if (!m.hasVideo) {
    return `
      <div class="player-empty">
        <span class="play-dot">${icon("play")}</span>
        <h3 class="h3">Chọn video để xem</h3>
        <div class="player-empty-text">Kéo thả file video vào đây để phát, hoặc thả file .srt để nạp phụ đề.</div>
      </div>
    `;
  }
  if (reuseMainPlayerVideo) return `<span data-main-video-slot hidden></span>`;
  return `<video id="mainPlayerVideo" class="main-player-video" ${/^visubly-vault:/i.test(p.videoUrl) ? 'crossorigin="anonymous" ' : ""}src="${escapeAttr(p.videoUrl)}" data-source-token="${p.sourceToken}" data-video-url="${escapeAttr(p.videoUrl)}" playsinline preload="metadata"></video>`;
}

function renderPlayerFrameLayer(m) {
  const p = m.p;
  const subtitleText = m.hasSubtitles ? activeSubtitleText(p.currentTime) : "";
  const overlayClasses = [
    "subtitle-overlay",
    "visubly-subtitle",
    p.style.background ? "with-bg" : "",
    p.style.outline ? "with-outline" : "",
    subtitleText ? "" : "is-empty"
  ].filter(Boolean).join(" ");
  const overlayStyle = `--subtitle-font-size:${p.style.fontSize}px;--subtitle-bottom:${p.style.bottom}px`;
  const titleLabel = m.folderIndex >= 0 ? `Đang phát · ${m.folderIndex + 1}/${m.folderCount}` : "Đang phát";

  return `
    <div class="player-frame-layer" data-player-layer>
      ${m.hasVideo ? `<div class="player-frame-title" title="${escapeAttr(m.videoName)}"><span>${escapeHtml(titleLabel)}${typeof renderEnhanceChip === "function" ? renderEnhanceChip() : ""}</span><strong>${escapeHtml(m.videoName)}</strong></div>` : ""}
      ${m.hasSubtitles && p.subtitleOn ? `<div class="${overlayClasses}" style="${overlayStyle}"><span class="main-subtitle-text">${escapeHtml(subtitleText)}</span></div>` : ""}
      ${m.hasVideo && p.mediaError ? renderPlayerMediaError(m) : ""}
      ${m.hasVideo ? renderNextUpCard() : ""}
      ${m.showFolderRail ? renderPlayerFolderRail(m.folderIndex) : ""}
    </div>
  `;
}

function playerControlButton(action, iconName, label, options = {}) {
  const classes = ["btn", "icon", options.className || ""].filter(Boolean).join(" ");
  const pressed = typeof options.pressed === "boolean" ? ` aria-pressed="${options.pressed ? "true" : "false"}"` : "";
  return `<button class="${classes}" type="button" data-action="${action}" title="${escapeAttr(label)}" aria-label="${escapeAttr(label)}"${pressed} ${options.disabled ? "disabled" : ""}>${icon(iconName)}</button>`;
}

function renderPlayerConsole(m) {
  const p = m.p;
  const noVideo = !m.hasVideo;
  const volumeMax = typeof playerVolumeMax === "function" ? playerVolumeMax() : 1;
  const visibleVolume = p.muted ? 0 : Math.min(volumeMax, p.volume);
  const progress = p.duration ? Math.min(100, Math.max(0, (p.currentTime / p.duration) * 100)) : 0;
  const sib = playerSiblings();
  const inFolder = Boolean(sib.inList);
  const hasPrev = inFolder && sib.hasPrev;
  const hasNext = inFolder && sib.hasNext;
  const fullscreenLabel = m.fullscreen ? "Thoát toàn màn hình (F)" : "Toàn màn hình (F)";
  const theaterLabel = p.theater ? "Thoát chế độ rạp (T)" : "Chế độ rạp (T)";

  return `
    <div class="player-console" data-player-console role="group" aria-label="Điều khiển trình phát">
      <div class="player-transport">
        ${inFolder ? playerControlButton("player-prev", "skipPrev", "Video trước (Shift+P)", { disabled: !hasPrev }) : ""}
        ${playerControlButton("seek-back", "rewind", "Lùi 5 giây (←)", { disabled: noVideo })}
        ${playerControlButton("toggle-player", p.playing ? "pause" : "play", p.playing ? "Tạm dừng (Space)" : "Phát (Space)", { disabled: noVideo, className: "primary player-play" })}
        ${playerControlButton("seek-forward", "forward", "Tới 5 giây (→)", { disabled: noVideo })}
        ${inFolder ? playerControlButton("player-next", "skipNext", "Video tiếp (Shift+N)", { disabled: !hasNext }) : ""}
      </div>
      <div class="volume-control">
        ${playerControlButton("toggle-mute", p.muted ? "volumeOff" : "volume", p.muted ? "Bật tiếng (M)" : "Tắt tiếng (M)", { disabled: noVideo, pressed: p.muted, className: p.muted ? "danger" : "" })}
        <input class="volume-slider" data-volume-slider type="range" min="0" max="${volumeMax}" step="0.01" value="${visibleVolume}" style="--volume-level:${(visibleVolume / volumeMax) * 100}%" aria-label="Âm lượng" aria-valuetext="${Math.round(visibleVolume * 100)}%" ${noVideo ? "disabled" : ""}>
        <span class="volume-value mono">${Math.round(visibleVolume * 100)}%</span>
      </div>
      <div class="player-scrubber" data-player-scrubber role="slider" tabindex="${noVideo ? "-1" : "0"}" aria-label="Tua video" aria-valuemin="0" aria-valuemax="${Math.round(p.duration || 0)}" aria-valuenow="${Math.round(p.currentTime || 0)}" aria-valuetext="${formatClock(p.currentTime)} trên ${formatClock(p.duration)}">
        <div class="player-scrubber-hover" aria-hidden="true"></div>
        <div class="player-scrubber-fill" data-player-scrubber-fill style="width:${progress}%"></div>
        <span class="player-scrubber-mark" aria-hidden="true"></span>
        <div class="scrub-card" data-scrub-card aria-hidden="true">
          <span class="scrub-card-pic"><img data-scrub-img alt="" hidden><span class="scrub-card-wait">Đang lấy hình…</span></span>
          <span class="scrub-card-time mono" data-player-scrubber-tooltip>${formatHoverClock(p.currentTime)}</span>
          <span class="scrub-card-cue" data-scrub-cue hidden></span>
        </div>
      </div>
      <span class="player-time mono">${formatClock(p.currentTime)} / ${formatClock(p.duration)}</span>
      <div class="player-view-actions">
        ${typeof renderAudioChip === "function" ? renderAudioChip(m) : ""}
        ${m.hasSubtitles ? playerControlButton("subtitle-toggle", "captions", p.subtitleOn ? "Ẩn phụ đề" : "Hiện phụ đề", { pressed: p.subtitleOn, className: p.subtitleOn ? "lime" : "" }) : ""}
        ${p.vault && m.theater && !m.fullscreen ? `<button class="btn icon" type="button" data-vault="back-to-vault" title="Về Kho riêng" aria-label="Về Kho riêng">${icon("arrowL")}</button>` : ""}
        ${m.fullscreen ? "" : playerControlButton("toggle-theater", "theater", theaterLabel, { disabled: noVideo, pressed: p.theater, className: p.theater ? "lime" : "" })}
        ${playerControlButton("toggle-fullscreen", m.fullscreen ? "fullscreenExit" : "fullscreen", fullscreenLabel, { disabled: noVideo, pressed: m.fullscreen, className: m.fullscreen ? "lime" : "" })}
      </div>
      ${typeof renderAudioPop === "function" ? renderAudioPop() : ""}
    </div>
  `;
}

function renderPlayerMediaError(m) {
  const error = m.p.mediaError;
  // A Kho riêng video has no file another player could open (it may be encrypted).
  const canOpenExternally = !m.p.vault && typeof desktop.openInSystemPlayer === "function";
  const hasNext = m.folderIndex >= 0 && m.folderIndex < m.folderCount - 1;
  const isWarning = error.kind === "warning";
  return `
    <div class="player-error ${isWarning ? "is-warning" : ""}" role="alert">
      <div class="player-error-card">
        <span class="player-error-icon">${icon(isWarning ? "video" : "x")}</span>
        <strong>${escapeHtml(error.title)}</strong>
        <p>${escapeHtml(error.detail)}</p>
        ${error.technical ? `<code class="player-error-tech mono">${escapeHtml(error.technical)}</code>` : ""}
        <div class="player-error-actions">
          ${canOpenExternally ? btn("Mở bằng trình phát hệ thống", "open-video-externally", "primary", "play") : ""}
          ${hasNext ? btn("Video tiếp", "player-next", "secondary", "skipNext") : ""}
          ${btn("Chọn video khác", "choose-video", canOpenExternally ? "" : "primary", "folder")}
          ${isWarning ? btn("Bỏ qua", "dismiss-media-error", "ghost", "x") : ""}
        </div>
      </div>
    </div>
  `;
}

function renderPlayerMediaSummary(videoName, srtName, hasSubtitles, compact = false) {
  const classes = ["player-meta-grid", hasSubtitles ? "" : "single", compact ? "compact" : ""].filter(Boolean).join(" ");
  const notice = state.player.subtitleNotice;
  return `
    <div class="${classes}">
      <div class="queue-item">
        <div class="eyebrow">VIDEO</div>
        <strong title="${escapeAttr(videoName)}">${escapeHtml(videoName)}</strong>
      </div>
      ${hasSubtitles ? `<div class="queue-item">
        <div class="eyebrow">PHỤ ĐỀ</div>
        <strong title="${escapeAttr(srtName)}">${escapeHtml(srtName)}</strong>
      </div>` : ""}
      ${notice ? `<div class="player-notice" role="status">${escapeHtml(notice)}</div>` : ""}
    </div>
  `;
}

function renderPlayerFolderRail(activeIndex = currentFolderVideoIndex()) {
  if (activeIndex < 0 || !state.folder.videos.length) return "";
  const activeVideo = state.folder.videos[activeIndex];

  return `
    <aside class="player-folder-rail" data-player-folder-rail>
      <div class="player-folder-tab" aria-hidden="true">
        ${icon("folder")}
        <span>${state.folder.videos.length}</span>
      </div>
      <div class="player-folder-panel">
        <div class="player-folder-head">
          <div>
            <div class="eyebrow">DANH SÁCH PHÁT</div>
            <strong>${escapeHtml(groupLabel(activeVideo?.groupName))}</strong>
          </div>
          ${btn("Thư viện", "back-to-folder-context", "ghost", "arrowL")}
        </div>
        <div class="player-folder-list" data-player-folder-list="rail">
          ${renderPlayerFolderListItems(activeIndex)}
        </div>
      </div>
    </aside>
  `;
}

function renderPlayerFolderSidebar(activeIndex = currentFolderVideoIndex()) {
  if (activeIndex < 0 || !state.folder.videos.length) return "";
  const activeVideo = state.folder.videos[activeIndex];
  return `
    <aside class="player-folder-sidebar">
      <div class="player-folder-head">
        <div>
          <div class="eyebrow">DANH SÁCH PHÁT</div>
          <strong title="${escapeAttr(groupLabel(activeVideo?.groupName))}">${escapeHtml(groupLabel(activeVideo?.groupName))}</strong>
        </div>
        <span class="count-badge">${state.folder.videos.length}</span>
      </div>
      <div class="player-folder-list" data-player-folder-list="sidebar">
        ${renderPlayerFolderListItems(activeIndex)}
      </div>
    </aside>
  `;
}

function renderPlayerFolderListItems(activeIndex = currentFolderVideoIndex()) {
  let currentFolder = null;
  let currentGroup = null;
  let html = "";

  state.folder.videos.forEach((video, index) => {
    const folderName = video.folderName || video.folder || "Thư mục này";
    const groupName = video.groupName || "Other";
    if (folderName !== currentFolder) {
      currentFolder = folderName;
      currentGroup = null;
      html += `<div class="player-folder-section">${escapeHtml(folderName)}</div>`;
    }
    if (groupName !== currentGroup) {
      currentGroup = groupName;
      html += `<div class="player-folder-group">${escapeHtml(groupLabel(groupName))}</div>`;
    }

    html += renderPlayerFolderItem(video, index, index === activeIndex);
  });

  return html;
}

function renderPlayerFolderItem(video, index, isActive) {
  const title = video.name || pathBaseName(video.path);
  const resolution = video.resolutionLabel || inferResolutionFromName(title) || "";
  const subLabel = hasFolderVideoSubtitle(video) ? "có phụ đề" : "chưa có phụ đề";
  const meta = [resolution, subLabel].filter(Boolean).join(" · ");
  return `
    <button class="player-folder-item ${isActive ? "active" : ""}" data-action="open-folder-video" data-video-index="${index}" data-player-folder-item="${index}" title="${escapeAttr(video.relativePath || title)}">
      <span class="player-folder-play">${isActive ? icon("play") : index + 1}</span>
      <span class="player-folder-text">
        <strong>${escapeHtml(title)}</strong>
        <span>${escapeHtml(meta)}</span>
      </span>
    </button>
  `;
}

function renderFolderPlayer() {
  const f = state.folder;
  const hasFolder = Boolean(f.path);
  const hasVideos = f.videos.length > 0;
  const renderReady = f.renderReady !== false;
  const visibleLimit = Math.max(1, Number(f.visibleLimit || folderPageSize));
  const visibleVideos = f.videos.slice(0, visibleLimit);
  const hiddenCount = Math.max(0, f.videos.length - visibleVideos.length);
  const selectedPath = state.player.videoPath;
  const status = hasFolder
    ? `${f.videos.length} video${f.truncated ? " · tối đa 1000" : ""}${f.skippedFolders ? ` · bỏ qua ${f.skippedFolders} thư mục` : ""}`
    : "Chọn thư mục để quét";

  let groupedHtml = "";
  if (hasVideos && renderReady) {
    let currentFolder = null;
    let currentGroup = null;
    
    visibleVideos.forEach((video, index) => {
      let isNewFolder = video.folderName !== currentFolder;
      let isNewGroup = isNewFolder || video.groupName !== currentGroup;
      
      if (isNewFolder || isNewGroup) {
        if (index > 0) groupedHtml += `</div>`;
        
        if (isNewFolder) {
          groupedHtml += `<h2 class="folder-group-title">${escapeHtml(video.folderName)}</h2>`;
          currentFolder = video.folderName;
          currentGroup = null;
        }
        
        if (video.groupName && (isNewFolder || video.groupName !== currentGroup)) {
          groupedHtml += `<h3 class="folder-prefix-title">${escapeHtml(groupLabel(video.groupName))}</h3>`;
          currentGroup = video.groupName;
        }
        
        groupedHtml += `<div class="folder-grid">`;
      }
      
      groupedHtml += renderFolderVideoCard(video, selectedPath, index);
    });
    
    if (visibleVideos.length > 0) {
      groupedHtml += `</div>`;
    }
  }

  return `
    <section class="screen folder-screen">
      <div class="top-row folder-top-row">
        <div class="page-titles">
          <h1 class="h1">Thư viện</h1>
          <p class="page-sub">Xem video theo thư mục trên máy, tự nạp phụ đề .srt cùng tên.</p>
        </div>
        <div class="folder-actions">
          ${hasFolder ? btn("Quét lại", "rescan-video-folder", "outline", "search", f.scanning ? "disabled" : "") : ""}
          ${btn(hasFolder ? "Chọn thư mục khác" : "Chọn thư mục", "choose-video-folder", "primary", "folder", f.scanning ? "disabled" : "")}
          ${hasFolder ? btn("Đóng thư mục", "clear-video-folder", "ghost", "x", f.scanning ? "disabled" : "") : ""}
        </div>
      </div>

      ${f.error ? `<div class="note is-danger folder-note"><strong>Không quét được thư mục.</strong><br>${escapeHtml(f.error)}</div>` : ""}

      ${!hasFolder && !f.scanning ? `
        <div class="folder-empty empty">
          <span class="play-dot">${icon("folder")}</span>
          <h3 class="h3">Kéo thả thư mục vào đây</h3>
          <div class="muted">Hoặc bấm Chọn thư mục. ViSUBLY quét các video trong thư mục (cả thư mục con); thả nhiều thư mục để gộp thành một thư viện.</div>
          <div class="empty-actions">${btn("Chọn thư mục", "choose-video-folder", "primary", "folder")}</div>
        </div>
      ` : ""}

      ${f.scanning ? `
        <div class="folder-empty empty">
          <span class="play-dot">${icon("search")}</span>
          <h3 class="h3">Đang quét thư mục</h3>
          <div class="muted">${escapeHtml(f.path || "Đang chờ chọn thư mục…")}</div>
        </div>
      ` : ""}

      ${hasFolder && !f.scanning ? `
        <div class="folder-summary">
          <div>
            <div class="eyebrow">THƯ MỤC ĐANG XEM</div>
            <strong title="${escapeAttr(f.path)}">${escapeHtml(f.name || f.path)}</strong>
            <div class="mono muted folder-path">${escapeHtml(f.path)}</div>
          </div>
          <div class="folder-summary-stats">
            <span class="count-badge">${escapeHtml(status)}</span>
            ${f.scannedAt ? `<span class="soft-badge">Quét ${escapeHtml(formatShortDate(f.scannedAt))}</span>` : ""}
          </div>
        </div>

        ${hasVideos && !renderReady ? `
          <div class="folder-empty empty compact">
            <span class="play-dot">${icon("folder")}</span>
            <h3 class="h3">Đang mở thư mục</h3>
            <div class="muted">Đang chuẩn bị danh sách video…</div>
          </div>
        ` : hasVideos ? `
          ${groupedHtml}
          ${hiddenCount ? `
            <div class="folder-load-more">
              ${btn(`Hiện thêm ${Math.min(folderPageSize, hiddenCount)}`, "load-more-folder-videos", "secondary", "plus")}
              <span class="mono muted">Đang hiện ${visibleVideos.length}/${f.videos.length}</span>
            </div>
          ` : ""}
        ` : `
          <div class="folder-empty empty">
            <span class="play-dot">${icon("video")}</span>
            <h3 class="h3">Không có video nào</h3>
            <div class="muted">Thử thư mục khác, hoặc thêm file MP4, MOV, MKV, WEBM, AVI, WMV hay TS vào đây.</div>
          </div>
        `}
      ` : ""}
    </section>
  `;
}

function renderFolderVideoCard(video, selectedPath, index) {
  const folder = video.folder ? video.folder : "Thư mục này";
  const isActive = selectedPath && selectedPath === video.path;
  const title = video.name || pathBaseName(video.path);
  const meta = [folder, formatBytes(video.size), video.modifiedAt ? formatShortDate(video.modifiedAt) : ""].filter(Boolean).join(" · ");
  // Only on iCloud Drive / OneDrive: no <video> for a picture or the resolution (reading it downloads the whole file).
  const cloud = video.cloud || null;
  const cloudOnly = Boolean(cloud && cloud.only);
  const resolution = video.resolutionLabel || inferResolutionFromName(title) || (cloudOnly ? "" : "Đang đọc");
  const isSubbed = hasFolderVideoSubtitle(video);
  const subLabel = video.subtitlePath || video.subtitleName ? "Có file phụ đề" : isSubbed ? "Phụ đề sẵn" : "Chưa có phụ đề";
  const cloudTitle = cloud ? (cloudOnly ? `Chỉ có trên ${cloud.provider}: xem sẽ tải cả file về máy` : `Đã có trên máy (${cloud.provider})`) : "";

  return `
    <button class="folder-video-card ${isActive ? "active" : ""}" data-action="open-folder-video" data-video-index="${index}" data-folder-video-index="${index}" data-video-path="${escapeAttr(video.path)}" title="${escapeAttr([video.relativePath || title, cloudTitle].filter(Boolean).join(" · "))}">
      <div class="folder-thumb ${cloudOnly ? "is-cloud" : ""}">
        ${cloudOnly
          ? `<span class="folder-thumb-cloud">${icon("cloud", { size: 30, stroke: 1.7 })}<span>Chỉ có trên ${escapeHtml(cloud.provider)}</span></span>`
          : `<video class="folder-thumb-video" data-src="${escapeAttr(video.url || localPathToFileUrl(video.path))}" data-video-index="${index}" muted playsinline preload="none" data-folder-thumb></video>`}
        <span class="folder-play">${icon("play")}</span>
        <span class="folder-ext">${escapeHtml(video.extension || pathExtension(video.path).toUpperCase())}</span>
      </div>
      <div class="folder-video-info">
        <strong>${escapeHtml(title)}</strong>
        <div class="mono muted">${escapeHtml(meta)}</div>
        <div class="folder-video-tags">
          ${resolution ? `<span class="folder-video-tag resolution" data-folder-resolution="${index}">${escapeHtml(resolution)}</span>` : ""}
          ${cloud ? `<span class="folder-video-tag cloud ${cloudOnly ? "is-remote" : "is-here"}">${icon("cloud")} ${cloudOnly ? "Trên mây" : "Đã có trên máy"}</span>` : ""}
          <span class="folder-video-tag ${isSubbed ? "subbed" : "unsubbed"}">${icon("captions")} ${escapeHtml(subLabel)}</span>
        </div>
      </div>
    </button>
  `;
}


function attachDynamicHandlers(options = {}) {
  attachPlayerStage();
  attachMainPlayer();
  attachPlayerFolderRail(options.folderListMemory || null);
  syncPlayerControlsVisibility();
  if (state.screen === "folder") {
    scheduleFolderThumbs();
    scrollPendingFolderVideoIntoView();
  } else {
    cancelFolderThumbs();
  }
  focusCaptureDialog();
  if (state.screen === "settings" && state.pairing.code) startPairingTicker();
}

// New capture on screen: move focus into the dialog (name field) once.
function focusCaptureDialog() {
  const capture = state.capture.queue[0];
  if (!capture) {
    dialogFocusedFor = "";
    return;
  }
  if (dialogFocusedFor === capture.captureId) return;
  dialogFocusedFor = capture.captureId;
  const input = document.getElementById("capName");
  if (input) {
    input.focus({ preventScroll: true });
    input.select();
  }
}

function trapDialogFocus(dialog, event) {
  const focusables = [...dialog.querySelectorAll('button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')]
    .filter((element) => element.offsetParent !== null);
  if (!focusables.length) {
    event.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (!dialog.contains(active)) {
    event.preventDefault();
    first.focus();
  } else if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

function closeTopDialog() {
  if (cloudAsk.open) return closeCloudDialog();
  if (state.capture.queue.length) return skipCurrentCapture();
  if (state.remote.pairingActive || state.remote.qrUrl || state.remote.loading) return closeRemoteModal();
  if (typeof megaModalKey === "function" && megaModalKey()) return closeMegaDialog();
  return undefined;
}

function closeRemoteModal() {
  // Closing the approval dialog (Esc / ×) means "Từ chối".
  if (state.remote.pairingActive && state.remote.pairingRequestId) return respondRemotePairing(false);
  state.remote.qrUrl = null;
  state.remote.testUrl = null;
  state.remote.loading = false;
  state.remote.pairingActive = false;
  state.remote.pairingPin = null;
  render();
}

document.addEventListener("submit", (event) => {
  const form = event.target.closest?.("[data-paste-form]");
  if (!form) return;
  event.preventDefault();
  submitPaste(form.dataset.pasteForm);
});

document.addEventListener("click", async (event) => {
  // A click outside the open ⋯ menu of a download row closes it (an action clicked elsewhere renders anyway).
  if (state.download.menu && !event.target.closest(".dl-menu-wrap")) {
    state.download.menu = "";
    if (!event.target.closest("[data-action], [data-screen]")) render();
  }
  const nav = event.target.closest("[data-screen]");
  if (nav) {
    if (nav.dataset.screen === "settings" && nav.dataset.settingsGroup) return openSettingsGroup(nav.dataset.settingsGroup);
    setScreen(nav.dataset.screen);
    return;
  }

  const actionEl = event.target.closest("[data-action]");
  if (!actionEl || actionEl.disabled) return;
  const action = actionEl.dataset.action;
  const id = actionEl.dataset.id || "";
  // A mouse click must not leave focus on a player control, otherwise Space would
  // re-activate that button instead of toggling playback. Keyboard clicks keep focus.
  if (event.detail > 0 && actionEl.closest("[data-player-stage]")) actionEl.blur();

  if (action === "minimize") return desktop.minimize();
  if (action === "maximize") return desktop.toggleMaximize();
  if (action === "close") return desktop.close();
  if (action === "dismiss-intro") return dismissIntro();

  if (action === "start-remote") return startRemote();
  if (action === "toggle-sidebar") return toggleSidebar();
  if (action === "after-all-cancel") return desktop.power?.cancelAfterAll().then(applyAfterAll).catch(() => {});
  if (action === "after-all-now") return desktop.power?.runAfterAllNow().then(applyAfterAll).catch(() => {});
  if (action === "copy-remote-link") {
    if (!state.remote.testUrl) return undefined;
    try {
      await navigator.clipboard.writeText(state.remote.testUrl);
      showToast("Đã sao chép link Remote");
    } catch {
      showToast("Không sao chép được link");
    }
    return undefined;
  }
  if (action === "close-remote") return closeRemoteModal();
  if (action === "toggle-video-enhance") return toggleVideoEnhance();
  if (action === "app-relaunch") return desktop.relaunch?.();
  if (action === "remote-allow") return respondRemotePairing(true);
  if (action === "remote-deny") return respondRemotePairing(false);
  if (action === "toggle-remote-autostart") return updateSettings({ remoteAutoStart: !(state.settings?.remoteAutoStart !== false) });
  if (action === "toggle-remote-https") return updateSettings({ remoteHttps: !(state.settings?.remoteHttps !== false) }).then(() => refreshRemoteHttps());
  if (action === "remote-https-retry") {
    return desktop.airplay?.httpsRetry?.().then((status) => {
      applyRemoteHttps(status);
      render({ preserveScroll: true });
    }).catch(() => {});
  }
  if (action === "remote-revoke") {
    await desktop.airplay?.revokeDevice?.(id);
    showToast("Đã gỡ thiết bị");
    return refreshRemoteState();
  }
  if (action === "remote-revoke-all") {
    if (!window.confirm("Gỡ tất cả thiết bị đã ghép nối? Các điện thoại sẽ phải kết nối lại.")) return undefined;
    await desktop.airplay?.revokeAllDevices?.();
    showToast("Đã gỡ tất cả thiết bị");
    return refreshRemoteState();
  }

  // Capture dialog
  if (action === "capture-skip") return skipCurrentCapture();
  if (action === "capture-queue") return confirmCurrentCapture(false);
  if (action === "capture-now") return confirmCurrentCapture(true);
  if (action === "pick-quality") {
    state.capture.quality = actionEl.dataset.value || "";
    return render();
  }
  if (action === "change-download-dir") return changeDownloadDir();
  if (action === "capture-drive-toggle" || action === "capture-drive-pick") {
    return typeof captureDriveAction === "function" ? captureDriveAction(action, actionEl.dataset.value || "") : undefined;
  }
  if (action === "toggle-capture-vault") {
    state.capture.toVault = !state.capture.toVault;
    return render();
  }
  if (action === "open-vault") return setScreen("vault");

  // Downloads
  if (action === "filter-downloads") {
    state.download.filter = actionEl.dataset.value || "all";
    // ticks on rows the new filter hides are dropped: the bar only acts on what is on screen
    state.download.selected = shownDownloadSelection();
    if (state.download.confirm && state.download.confirm.kind === "selRemove") state.download.confirm = null;
    return render();
  }
  if (action === "start-queue") {
    const result = await desktop.download.startQueue();
    applyDownloadResult(result);
    return render();
  }
  if (action === "open-download-dir") {
    const result = await desktop.download.openDownloadDir();
    if (result?.ok === false) showToast(result.error || "Không mở được thư mục tải xuống");
    return undefined;
  }
  if (action === "clear-finished-downloads") {
    state.download.actionError = "";
    const result = await desktop.download.clearCompleted();
    applyDownloadResult(result);
    return render();
  }
  if (action === "stop-recording") {
    const result = await desktop.download.stopRecording(id);
    if (result && !result.ok && result.error) showToast(result.error);
    return render();
  }
  if (action === "cancel-download") {
    state.download.confirm = null;
    state.download.menu = "";
    const result = await desktop.download.cancelItem(id);
    applyDownloadResult(result);
    return render();
  }
  // ---- Tải xuống 20/12: pause / resume / Tải ngay / ⋯ / selection ----
  if (action === "download-menu") {
    state.download.menu = state.download.menu === id ? "" : id;
    state.download.confirm = null;
    render();
    if (state.download.menu) document.querySelector(".dl-menu .vault-menu-item")?.focus({ preventScroll: true });
    return undefined;
  }
  if (action === "download-confirm-no") {
    const back = state.download.confirm && state.download.confirm.id;
    state.download.confirm = null;
    render();
    if (back) root.querySelector(`[data-download-row="${CSS.escape(back)}"] .dl-more`)?.focus({ preventScroll: true });
    return undefined;
  }
  if (action === "ask-cancel-download") {
    state.download.menu = "";
    const item = state.download.items.find((entry) => entry.id === id);
    if (item && (Number(item.progress) > 0 || activeStatuses.has(item.status))) {
      state.download.confirm = { id, kind: "cancel" };
      render();
      root.querySelector(`[data-download-row="${CSS.escape(id)}"] .dl-confirm .btn.ghost`)?.focus({ preventScroll: true });
      return undefined;
    }
    return runDownloadAction(() => desktop.download.cancelItem(id));
  }
  if (action === "pause-download") {
    const item = state.download.items.find((entry) => entry.id === id);
    if (item && item.resumable === false && activeStatuses.has(item.status) && !actionEl.dataset.force) {
      state.download.confirm = { id, kind: "pause" };
      return render();
    }
    state.download.confirm = null;
    actionEl.disabled = true;
    return runDownloadAction(() => desktop.download.pauseItem(id));
  }
  if (action === "resume-download") {
    actionEl.disabled = true;
    return runDownloadAction(() => desktop.download.resumeItem(id));
  }
  if (action === "start-download-now") {
    actionEl.disabled = true;
    return runDownloadAction(() => desktop.download.startNow(id));
  }
  if (action === "move-download-top" || action === "move-download-bottom") {
    state.download.menu = "";
    return runDownloadAction(() => desktop.download.moveItem(id, action === "move-download-top" ? "top" : "bottom"));
  }
  if (action === "open-download-page") {
    state.download.menu = "";
    const item = state.download.items.find((entry) => entry.id === id);
    if (item && /^https?:\/\//i.test(item.pageUrl || "")) window.open(item.pageUrl, "_blank", "noopener");
    return render();
  }
  if (action === "pause-all-downloads") {
    const lost = state.download.items.some((item) => downloadPausableRow(item) && item.resumable === false && activeStatuses.has(item.status));
    if (lost && !actionEl.dataset.force) {
      state.download.confirm = { kind: "pauseAll" };
      return render();
    }
    state.download.confirm = null;
    return runDownloadAction(() => desktop.download.bulk("pause", null));
  }
  if (action === "resume-all-downloads") return runDownloadAction(() => desktop.download.bulk("resume", null));
  if (action === "retry-all-downloads") return runDownloadAction(() => desktop.download.bulk("retry", null));
  if (action === "dismiss-download-restart") {
    state.download.restart = null;
    desktop.download.dismissRestart?.().catch(() => {});
    return render();
  }
  if (action === "select-download") {
    toggleDownloadSelection(id, Boolean(event.shiftKey));
    return render();
  }
  if (action === "clear-download-selection") {
    state.download.selected = [];
    state.download.confirm = null;
    return render();
  }
  if (action === "bulk-download") {
    const op = actionEl.dataset.value;
    const ids = shownDownloadSelection();
    if (!ids.length) return undefined;
    if (op === "remove" && !actionEl.dataset.force) {
      state.download.confirm = { kind: "selRemove" };
      return render();
    }
    state.download.confirm = null;
    if (op === "remove") state.download.selected = [];
    return runDownloadAction(() => desktop.download.bulk(op, ids));
  }
  if (action === "missing-keep" || action === "missing-delete") {
    actionEl.disabled = true;
    const result = await desktop.download.resolveMissing(id, action === "missing-delete" ? "delete" : "keep");
    applyDownloadResult(result);
    if (result && result.ok === false) showToast(result.error || "Không làm được.");
    return render();
  }
  if (action === "retry-download") {
    if (state.download.expandedLogId === id) state.download.expandedLogId = "";
    const result = await desktop.download.retryItem(id);
    applyDownloadResult(result);
    return render();
  }
  if (action === "unblock-download") {
    actionEl.disabled = true;
    const result = await desktop.download.unblockItem(id, { memberId: actionEl.dataset.member || "", fresh: actionEl.dataset.fresh === "1" });
    applyDownloadResult(result);
    if (result && result.ok === false) showToast(result.error || "Không tải tiếp được.");
    return render();
  }
  if (action === "ask-remove-download") {
    state.download.menu = "";
    state.download.confirm = { id, kind: "remove" };
    render();
    root.querySelector(`[data-download-row="${CSS.escape(id)}"] .dl-confirm .btn.ghost`)?.focus({ preventScroll: true });
    return undefined;
  }
  if (action === "remove-download") {
    state.download.menu = "";
    state.download.confirm = null;
    const result = await desktop.download.removeItem(id);
    applyDownloadResult(result);
    return render();
  }
  if (action === "toggle-download-log") {
    state.download.menu = "";
    state.download.expandedLogId = state.download.expandedLogId === id ? "" : id;
    return render();
  }
  if (action === "reveal-download-output") {
    const result = await desktop.download.revealOutput(id);
    if (result?.ok === false) showToast("Không tìm thấy file. Có thể nó đã bị chuyển hoặc xóa.");
    return undefined;
  }
  if (action === "play-download") return playDownloadedItem(id);
  if (action === "open-recent") return openRecent(actionEl.dataset.path || "");

  // Settings
  if (action === "set-theme") return setThemeMode(actionEl.dataset.value);
  if (action === "set-parallel") return updateSettings({ maxParallelDownloads: Number(actionEl.dataset.value) });
  if (action === "set-connections") return updateSettings({ segmentWorkers: Number(actionEl.dataset.value) });
  if (action === "set-short-videos") return updateSettings({ ignoreShortVideosSec: Number(actionEl.dataset.value) });
  if (action === "toggle-notify") return updateSettings({ notifyOnComplete: !(state.settings?.notifyOnComplete !== false) });
  if (action === "capture-resume-mode") {
    state.capture.continueMode = actionEl.dataset.value === "new" ? "new" : "old";
    render();
    return undefined;
  }
  if (action === "toggle-capture-replace") {
    const info = captureDupInfo(state.capture.queue[0] || {});
    state.capture.replaceOn = !(info && info.replace);
    render();
    return undefined;
  }
  if (action === "toggle-capture-cover") {
    state.capture.cover = !state.capture.cover;
    render();
    return undefined;
  }
  if (action === "toggle-seasonal") return updateSettings({ seasonalTheme: state.settings?.seasonalTheme === false });
  if (action === "settings-group") return toggleSettingsGroup(actionEl.dataset.value || "");
  if (action === "settings-all") {
    const keys = settingsGroupList().filter((g) => !g.soon).map((g) => g.key);
    const open = settingsOpenState();
    const allOpen = keys.every((k) => open[k]);
    saveSettingsOpen(Object.fromEntries(keys.map((k) => [k, !allOpen])));
    return render({ preserveScroll: true });
  }
  if (action === "toggle-extension-guide") {
    state.pairing.showGuide = !state.pairing.showGuide;
    return render({ preserveScroll: true });
  }
  if (action === "toggle-save-resume") return updateSettings({ saveResume: state.settings?.saveResume === false });
  if (action === "clear-recent") return clearRecentHistory();
  if (action === "toggle-keep-awake") return updateSettings({ keepAwakeUntilDone: !(state.settings?.keepAwakeUntilDone !== false) });
  if (action === "toggle-skip-bin") return updateSettings({ skipRecycleBin: !(state.settings?.skipRecycleBin === true) });
  if (action === "set-close-action") return updateSettings({ closeAction: actionEl.dataset.value });
  if (action === "new-pairing-code") return ensurePairingCode(true);
  if (action === "open-extension-folder") {
    const result = await desktop.app.openExtensionFolder();
    state.pairing.notice = result?.ok
      ? `Đã mở thư mục extension: ${result.path}`
      : `Không mở được thư mục extension${result?.path ? ` (${result.path})` : ""}.`;
    return render();
  }
  if (action === "ask-revoke") {
    state.pairing.confirmRevoke = true;
    return render();
  }
  if (action === "cancel-revoke") {
    state.pairing.confirmRevoke = false;
    return render();
  }
  if (action === "confirm-revoke") return revokeAllPairings();

  // Library + player
  if (action === "choose-video") {
    const picked = await desktop.selectVideo();
    if (picked) await loadVideoPath(picked, { folderContext: null });
    return render();
  }
  if (action === "choose-srt") {
    const picked = await desktop.selectSubtitle();
    if (picked) await loadSubtitlePath(picked);
    return render();
  }
  if (action === "choose-video-folder") return chooseVideoFolder();
  if (action === "rescan-video-folder") return rescanVideoFolder();
  if (action === "clear-video-folder") {
    state.folder = emptyFolderState();
    return render();
  }
  if (action === "load-more-folder-videos") {
    state.folder.visibleLimit = Math.min(
      state.folder.videos.length,
      Math.max(folderPageSize, Number(state.folder.visibleLimit || folderPageSize)) + folderPageSize
    );
    return render();
  }
  if (action === "open-folder-video") {
    return openFolderVideo(Number(actionEl.dataset.videoIndex), actionEl.dataset.videoPath || "");
  }
  if (action === "player-prev") return stepPlayer(-1);
  if (action === "player-next") return stepPlayer(1);
  if (action === "next-up-play") return playNextUp();
  if (action === "next-up-cancel") return cancelNextUp();
  if (action === "toggle-player-panel") return togglePlayerPanel();
  if (action === "player-tab") {
    state.player.panelTab = actionEl.dataset.value || "list";
    return render();
  }
  if (action === "dismiss-media-error") {
    state.player.mediaError = null;
    return render();
  }
  if (action === "open-video-externally") return openVideoExternally();
  if (action === "back-to-folder-context") {
    const index = currentFolderVideoIndex();
    if (index >= 0) {
      state.folder.visibleLimit = Math.max(Number(state.folder.visibleLimit || folderPageSize), index + 1);
      state.folder.pendingScrollPath = state.player.videoPath;
    }
    return setScreen("folder");
  }
  if (action === "toggle-player") return toggleMainPlayer();
  if (action === "toggle-mute") return toggleMainMute();
  if (action === "seek-back") return seekMainPlayerBy(-5);
  if (action === "seek-forward") return seekMainPlayerBy(5);
  if (action === "toggle-theater") return toggleTheaterMode();
  if (action === "toggle-fullscreen") return togglePlayerFullscreen();
  if (action === "subtitle-toggle") {
    state.player.subtitleOn = !state.player.subtitleOn;
    savePlayerPrefs();
    return render();
  }
  if (action === "subtitle-bg") {
    state.player.style.background = !state.player.style.background;
    savePlayerPrefs();
    return render();
  }
  if (action === "subtitle-outline") {
    state.player.style.outline = !state.player.style.outline;
    savePlayerPrefs();
    return render();
  }
  if (action === "subtitle-size-down") {
    state.player.style.fontSize = Math.max(14, state.player.style.fontSize - 2);
    savePlayerPrefs();
    return render();
  }
  if (action === "subtitle-size-up") {
    state.player.style.fontSize = Math.min(40, state.player.style.fontSize + 2);
    savePlayerPrefs();
    return render();
  }
  if (action === "subtitle-bottom-down") {
    state.player.style.bottom = Math.max(24, state.player.style.bottom - 8);
    savePlayerPrefs();
    return render();
  }
  if (action === "subtitle-bottom-up") {
    state.player.style.bottom = Math.min(150, state.player.style.bottom + 8);
    savePlayerPrefs();
    return render();
  }
  if (action === "seek-cue") return seekMainPlayer(Number(actionEl.dataset.time || 0));
  return undefined;
});

document.addEventListener("change", (event) => {
  if (event.target.matches?.("select[data-after-all]")) {
    desktop.power?.setAfterAll(event.target.value).then(applyAfterAll).catch(() => {});
  }
});

document.addEventListener("input", (event) => {
  const styleKey = event.target.dataset?.playerStyle;
  if (styleKey === "fontSize" || styleKey === "bottom") {
    // Live, without a re-render: only the subtitle overlay and the value label change.
    const value = Math.round(Number(event.target.value) || 0);
    state.player.style[styleKey] = value;
    document.querySelectorAll(".subtitle-overlay").forEach((el) => el.style.setProperty(styleKey === "fontSize" ? "--subtitle-font-size" : "--subtitle-bottom", `${value}px`));
    const label = document.querySelector(`[data-player-style-value="${styleKey}"]`);
    if (label) label.textContent = `${value}px`;
    savePlayerPrefs();
    return;
  }
  if (event.target.matches?.("[data-player-autonext]")) {
    state.player.autoNext = event.target.checked;
    if (!state.player.autoNext) cancelNextUp();
    savePlayerPrefs();
    return;
  }
  const bind = event.target.dataset?.bind;
  if (!bind) return;
  const value = event.target.value;
  if (bind === "settings.query") {
    state.settingsQuery = value;
    // An IME (Telex, VNI) is still building the word: wait for compositionend.
    if (!event.isComposing) scheduleSettingsSearch();
    return;
  }
  if (bind === "paste.home" || bind === "paste.download") {
    const where = bind.slice(6);
    state.paste[where] = value;
    if (state.paste.errorFor === where && state.paste.error) {
      state.paste.error = "";
      state.paste.errorFor = "";
      event.target.closest(".paste-wrap")?.querySelector(".inline-error")?.remove();
    }
  }
  if (bind === "capture.name") {
    state.capture.name = value;
    clearTimeout(captureDupTimer);
    captureDupTimer = setTimeout(checkCaptureDuplicates, 450);
  }
});

let settingsSearchTimer = null;
function scheduleSettingsSearch() {
  clearTimeout(settingsSearchTimer);
  settingsSearchTimer = setTimeout(() => {
    if (state.screen === "settings") render({ preserveScroll: true });
  }, 120);
}

document.addEventListener("compositionend", (event) => {
  if (event.target?.dataset?.bind !== "settings.query") return;
  state.settingsQuery = event.target.value;
  scheduleSettingsSearch();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Tab") playerKeyboardModality = true;
  if (event.key === "Escape" && event.target?.id === "settingsSearch" && state.settingsQuery) {
    event.preventDefault();
    state.settingsQuery = "";
    render({ preserveScroll: true });
    return;
  }
  if (state.intro && ["Escape", "Enter", " "].includes(event.key)) {
    event.preventDefault();
    dismissIntro();
    return;
  }
  const dialog = root.querySelector('[role="dialog"][aria-modal="true"]');
  if (dialog) {
    if (event.key === "Escape") {
      event.preventDefault();
      closeTopDialog();
    } else if (event.key === "Tab") {
      trapDialogFocus(dialog, event);
    } else if (event.key === "Enter" && event.target?.id === "capName" && !event.isComposing) {
      event.preventDefault();
      confirmCurrentCapture(true);
    }
    return;
  }
  if (state.screen === "download" && handleDownloadKeys(event)) return;
  handlePlayerShortcut(event);
});

/** Tải xuống: Esc closes the ⋯ menu, then an inline ask, then the selection; arrows move in the menu. */
function handleDownloadKeys(event) {
  const d = state.download;
  if (d.menu && document.querySelector(".dl-menu")) {
    const entries = [...document.querySelectorAll(".dl-menu .vault-menu-item")];
    const key = d.menu;
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      d.menu = "";
      render();
      root.querySelector(`[data-download-row="${CSS.escape(key)}"] .dl-more`)?.focus({ preventScroll: true });
      return true;
    }
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && entries.length) {
      event.preventDefault();
      const at = entries.indexOf(document.activeElement);
      entries[event.key === "ArrowDown" ? (at + 1) % entries.length : (at - 1 + entries.length) % entries.length].focus();
      return true;
    }
    return false;
  }
  if (event.key !== "Escape" || event.target?.matches?.("input[type=text], textarea, select")) return false;
  if (d.confirm) {
    event.preventDefault();
    d.confirm = null;
    render();
    return true;
  }
  if (d.selected.length) {
    event.preventDefault();
    d.selected = [];
    render();
    return true;
  }
  return false;
}

/** A tick box: one row, or with Shift every row between the last one ticked and this one. */
function toggleDownloadSelection(id, range) {
  const d = state.download;
  const visible = shownDownloadItems().filter((item) => item.kind !== "recording" && !(item.blocked && item.blocked.moving)).map((item) => item.id);
  if (d.confirm && d.confirm.kind === "selRemove") d.confirm = null;
  if (range && d.lastSelected && d.lastSelected !== id && visible.includes(d.lastSelected) && visible.includes(id)) {
    const [from, to] = [visible.indexOf(d.lastSelected), visible.indexOf(id)].sort((a, b) => a - b);
    d.selected = [...new Set([...d.selected, ...visible.slice(from, to + 1)])];
  } else if (d.selected.includes(id)) {
    d.selected = d.selected.filter((entry) => entry !== id);
  } else {
    d.selected = [...d.selected, id];
  }
  d.lastSelected = id;
}

// Keep keyboard focus inside an open dialog (the rest of the app is inert).
document.addEventListener("focusin", (event) => {
  const dialog = root.querySelector('[role="dialog"][aria-modal="true"]');
  if (dialog && !dialog.contains(event.target) && root.contains(event.target)) {
    const first = dialog.querySelector("input:not([disabled]), button:not([disabled])");
    first?.focus({ preventScroll: true });
  }
});


function scheduleFolderThumbs() {
  cancelFolderThumbs();
  const sincePlayer = Date.now() - Number(state.player.lastSuspendedAt || 0);
  const delay = sincePlayer < 700 ? 360 : 120;
  folderThumbTimer = window.setTimeout(() => {
    folderThumbTimer = null;
    attachFolderThumbs();
  }, delay);
}

function cancelFolderThumbs() {
  if (folderThumbTimer) window.clearTimeout(folderThumbTimer);
  folderThumbTimer = null;
  folderThumbQueue = [];
  folderThumbActive = 0;
}

// Stage handlers use on* properties so they stay idempotent: the stage element
// survives fullscreen patches and must not accumulate duplicate listeners.
function attachPlayerStage() {
  const stage = document.querySelector("[data-player-stage]");
  if (!stage) {
    clearPlayerControlsTimer();
    return;
  }

  stage.onpointermove = (event) => {
    if (event.screenX === playerLastPointer.x && event.screenY === playerLastPointer.y) return;
    playerLastPointer = { x: event.screenX, y: event.screenY };
    showPlayerControls();
  };
  stage.onpointerdown = () => showPlayerControls();
  stage.onmouseleave = () => {
    // Pointer left the picture (theater mode / second monitor): hide right away.
    if (!state.player.playing || !stage.classList.contains("is-overlay") || playerScrubbing) return;
    if (typeof audioPopOpen === "function" && audioPopOpen()) return;
    if (playerKeyboardModality && stage.contains(document.activeElement)) return;
    hidePlayerControls(stage);
  };

  const playerDrop = stage.querySelector("[data-player-drop]");
  if (!playerDrop) return;

  // Drops on the player are handled by the window-wide drop handler (initDropBridge).

  const ignoreFrameClick = (event) => Boolean(event.target.closest("button, input, a, [data-player-folder-rail], .player-error, .au-pop"));
  // Single click toggles playback, double click toggles fullscreen (the two
  // single clicks cancel each other out, like most desktop players).
  playerDrop.onclick = (event) => {
    if (!state.player.videoUrl || ignoreFrameClick(event)) return;
    toggleMainPlayer();
    showPlayerControls();
  };
  playerDrop.ondblclick = (event) => {
    if (!state.player.videoUrl || ignoreFrameClick(event)) return;
    togglePlayerFullscreen();
  };
}

function capturePlayerFolderListScroll() {
  const scroll = {};
  document.querySelectorAll("[data-player-folder-list]").forEach((list) => {
    if (list.clientHeight) scroll[list.dataset.playerFolderList] = list.scrollTop;
  });
  return { path: playerFolderCenteredPath, scroll };
}

// Keep the active playlist item visible by scrolling only the list itself;
// scrollIntoView() would also scroll the page and the overflow-hidden frame.
function attachPlayerFolderRail(memory = null) {
  if (state.screen !== "player" || !document.querySelector("[data-player-folder-list]")) return;
  const activePath = state.player.videoPath;
  window.requestAnimationFrame(() => {
    document.querySelectorAll("[data-player-folder-list]").forEach((list) => {
      if (!list.clientHeight) return;
      const key = list.dataset.playerFolderList;
      const remembered = memory?.scroll?.[key];
      if (memory?.path && sameLocalPath(memory.path, activePath) && Number.isFinite(remembered)) {
        list.scrollTop = remembered;
        return;
      }
      const active = list.querySelector(".player-folder-item.active");
      if (active) scrollChildIntoContainer(list, active);
    });
    playerFolderCenteredPath = activePath;
  });
}

function scrollChildIntoContainer(container, child, behavior = "auto") {
  if (!container || !child || !container.clientHeight) return;
  const containerRect = container.getBoundingClientRect();
  const childRect = child.getBoundingClientRect();
  const offset = childRect.top - containerRect.top - container.clientTop + container.scrollTop;
  const target = Math.max(0, offset - (container.clientHeight - childRect.height) / 2);
  if (Math.abs(target - container.scrollTop) < 2) return;
  container.scrollTo({ top: target, behavior });
}

/** The player's side panel brought up to date in place: the <video>, its controls and the list's scroll stay. */
function patchPlayerSide() {
  if (state.screen !== "player") return;
  const aside = document.querySelector(".pv-side");
  if (!aside) return;
  const m = playerViewModel();
  const side = playerSideModel(m);
  if (!side || !morphElement(aside, renderPlayerSide(m, side))) render();
}

function patchPlayerStage() {
  const stage = document.querySelector("[data-player-stage]");
  if (!stage) return;
  const m = playerViewModel();
  const active = document.activeElement;
  const focusedAction = active && stage.contains(active) ? active.closest?.("[data-action]")?.dataset.action || "" : "";
  const folderListMemory = capturePlayerFolderListScroll();

  stage.className = playerStageClasses(m);
  const frame = stage.querySelector("[data-player-drop]");
  if (frame) frame.className = playerFrameClasses(m);
  const layer = stage.querySelector("[data-player-layer]");
  if (layer) layer.outerHTML = renderPlayerFrameLayer(m);
  const consoleEl = stage.querySelector("[data-player-console]");
  if (consoleEl) consoleEl.outerHTML = renderPlayerConsole(m);

  attachPlayerStage();
  attachMainPlayer();
  attachPlayerFolderRail(folderListMemory);
  if (focusedAction) stage.querySelector(`[data-action="${focusedAction}"]`)?.focus({ preventScroll: true });
}

function scrollPendingFolderVideoIntoView() {
  const targetPath = state.folder.pendingScrollPath;
  if (!targetPath) return;
  const index = state.folder.videos.findIndex((video) => sameLocalPath(video.path, targetPath));
  if (index < 0) {
    state.folder.pendingScrollPath = "";
    return;
  }

  window.requestAnimationFrame(() => {
    const card = document.querySelector(`[data-folder-video-index="${index}"]`);
    card?.scrollIntoView({ block: "center" });
    state.folder.pendingScrollPath = "";
  });
}

document.addEventListener("pointerdown", () => {
  playerKeyboardModality = false;
}, true);

// Safety net: if the scrubber was re-rendered mid-drag its own pointerup never fires.
["pointerup", "pointercancel"].forEach((type) => window.addEventListener(type, () => {
  if (!playerScrubbing) return;
  playerScrubbing = false;
  schedulePlayerControlsHide();
}));

document.addEventListener("focusin", (event) => {
  if (playerKeyboardModality && event.target?.closest?.("[data-player-stage]")) showPlayerControls();
});

if ("onfullscreenchange" in document) {
  document.addEventListener("fullscreenchange", syncFullscreenState);
} else {
  document.addEventListener("webkitfullscreenchange", syncFullscreenState);
}

function isTextEntryElement(element) {
  if (!element || element === document.body) return false;
  if (element.isContentEditable) return true;
  const tag = element.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag !== "INPUT") return false;
  return !["range", "checkbox", "radio", "button", "submit", "reset", "color", "file"].includes(String(element.type || "").toLowerCase());
}

function handlePlayerShortcut(event) {
  if (state.screen !== "player" || event.defaultPrevented) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (isTextEntryElement(event.target) || isTextEntryElement(document.activeElement)) return false;
  if (modalKey() || state.intro) return false;

  const p = state.player;
  const key = event.key;
  const lower = key.length === 1 ? key.toLowerCase() : key;

  if (key === "Escape") {
    // Esc leaves fullscreen first (Chromium usually consumes it, this is the fallback)
    // and theater mode only when not fullscreen, so fullscreen-from-theater lands in theater.
    if (getFullscreenElement()) {
      event.preventDefault();
      exitDocumentFullscreen().catch(() => {});
      return true;
    }
    if (p.theater && p.videoUrl) {
      event.preventDefault();
      toggleTheaterMode();
      return true;
    }
    return false;
  }
  if (!p.videoUrl) return false;

  showPlayerControls();
  const onButton = Boolean(event.target?.closest?.("button, a[href], summary"));
  if (key === " " || key === "Spacebar") {
    // Keyboard users who tabbed to a control get native activation of that control.
    if (onButton && playerKeyboardModality) return false;
    event.preventDefault();
    if (!event.repeat) toggleMainPlayer();
    return true;
  }
  if (key === "ArrowLeft" || key === "ArrowRight") {
    event.preventDefault();
    seekMainPlayerBy(key === "ArrowLeft" ? -5 : 5);
    return true;
  }
  if (key === "ArrowUp" || key === "ArrowDown") {
    event.preventDefault();
    adjustMainPlayerVolume(key === "ArrowUp" ? 0.05 : -0.05);
    return true;
  }
  const toggles = {
    m: () => toggleMainMute(),
    f: () => togglePlayerFullscreen(),
    t: () => toggleTheaterMode(),
    b: () => togglePlayerPanel()
  };
  if (event.shiftKey && (lower === "n" || lower === "p")) {
    event.preventDefault();
    if (!event.repeat) stepFolderVideo(lower === "n" ? 1 : -1);
    return true;
  }
  if (toggles[lower]) {
    event.preventDefault();
    if (!event.repeat) toggles[lower]();
    return true;
  }
  return false;
}

// ---------- Downloads bridge ----------
// ---------- "Khi xong tất cả": ngủ / tắt máy ----------
const afterAllLabels = { none: "Không làm gì", quit: "Thoát ViSUBLY", sleep: "Cho máy ngủ", shutdown: "Tắt máy" };
let afterAllTicker = null;

function renderAfterAllSelect(id, { withLabel = true } = {}) {
  const a = state.afterAll || { action: "none" };
  const options = Object.entries(afterAllLabels).map(([value, label]) => `<option value="${value}" ${a.action === value ? "selected" : ""}>${label}</option>`).join("");
  return `
    <label class="after-all-select ${a.action !== "none" ? "is-set" : ""}" title="${escapeAttr(afterAllHint())}">
      ${withLabel ? `<span>Khi xong tất cả</span>` : ""}
      <select id="afterAll-${id}" data-after-all aria-label="Khi xong tất cả việc (tải xuống, Kho riêng, nâng cấp)">${options}</select>
    </label>`;
}

/** Tiến trình: the option next to "Giữ máy chạy tới khi xong" (same look as that card). */
function renderAfterAllCard() {
  return `
    <div class="vault-awake-card after-all-card">
      <span class="vault-awake-text"><strong>Khi xong tất cả</strong><span class="muted up-small">${escapeHtml(afterAllHint())}</span></span>
      ${renderAfterAllSelect("jobs", { withLabel: false })}
    </div>`;
}

function afterAllHint() {
  const a = state.afterAll || {};
  if (a.action === "none" || !a.action) return "Thoát ViSUBLY, ngủ hoặc tắt máy khi Tải xuống, Kho riêng và Nâng cấp video đều xong. Chỉ áp dụng cho lần mở app này.";
  const what = a.action === "shutdown" ? "tắt máy" : a.action === "quit" ? "thoát ViSUBLY" : "cho máy ngủ";
  if (a.waiting) return `Sẽ ${what} sau khi có việc chạy xong (hiện chưa có việc nào).`;
  return `Xong hết việc sẽ ${what}, có ${a.action === "quit" ? 15 : 60} giây để huỷ.`;
}

function renderAfterAllBanner() {
  const pending = state.afterAll && state.afterAll.pending;
  if (!pending) return "";
  const left = Math.max(0, Math.ceil((pending.at - Date.now()) / 1000));
  const shut = pending.action === "shutdown";
  const quit = pending.action === "quit";
  const what = quit ? "ViSUBLY sẽ thoát" : `Máy sẽ ${shut ? "tắt" : "ngủ"}`;
  return `
    <div class="after-all-banner" role="alertdialog" aria-labelledby="afterAllTitle" aria-describedby="afterAllText">
      <span class="after-all-icon" aria-hidden="true">${icon(shut || quit ? "power" : "moon", { size: 20, stroke: 2 })}</span>
      <span class="after-all-text"><strong id="afterAllTitle">Đã xong tất cả việc</strong><span id="afterAllText">${what} sau <b data-after-all-count>${left}</b> giây.</span></span>
      <button type="button" class="btn primary" data-action="after-all-cancel">Huỷ</button>
      <button type="button" class="btn outline" data-action="after-all-now">${quit ? "Thoát ngay" : shut ? "Tắt máy ngay" : "Ngủ ngay"}</button>
    </div>`;
}

function applyAfterAll(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return;
  const wasPending = Boolean(state.afterAll && state.afterAll.pending);
  state.afterAll = { action: snapshot.action || "none", waiting: Boolean(snapshot.waiting), pending: snapshot.pending || null };
  clearInterval(afterAllTicker);
  afterAllTicker = null;
  if (state.afterAll.pending) {
    afterAllTicker = setInterval(() => {
      const p = state.afterAll.pending;
      const el = document.querySelector("[data-after-all-count]");
      if (p && el) el.textContent = String(Math.max(0, Math.ceil((p.at - Date.now()) / 1000)));
    }, 500);
  }
  render({ preserveScroll: true });
  if (state.afterAll.pending && !wasPending) document.querySelector('[data-action="after-all-cancel"]')?.focus({ preventScroll: true });
}

function initAfterAll() {
  if (!desktop.power) return;
  desktop.power.getAfterAll().then(applyAfterAll).catch(() => {});
  desktop.power.onAfterAll(applyAfterAll);
}

function initDownloadBridge() {
  desktop.download?.onState?.((snapshot) => {
    syncDownloadState(snapshot);
    scheduleDownloadRender();
  });
  // The grouped "Đã tải xong 5 video" notice was clicked.
  desktop.download?.onFocus?.(() => setScreen("download"));
  desktop.download?.onEvent?.((event) => {
    if (event && event.event === "replaced") {
      showToast(event.status === "done" ? "Đã thay bản cũ bằng bản nét hơn" : `Chưa xoá được bản cũ: ${event.message || "lỗi không rõ"}`);
      return;
    }
    if (!event || event.event !== "to-vault") return;
    showToast(event.status === "done" ? "Đã chuyển video vào Kho riêng" : "Chưa chuyển được vào Kho riêng · file đã lưu ở thư mục tải");
  });
  refreshDownloadState();
}

async function refreshDownloadState() {
  try {
    const snapshot = await desktop.download.getState();
    syncDownloadState(snapshot);
    onDownloadsChanged();
  } catch {
    // The browser fallback keeps the UI usable without Electron IPC.
  }
}

function scheduleDownloadRender() {
  if (downloadRenderTimer) return;
  downloadRenderTimer = window.setTimeout(() => {
    downloadRenderTimer = null;
    onDownloadsChanged();
  }, 180);
}

// Download ticks patch the screens that show downloads in place (morphElement): only the texts, bars and rows that
// changed are touched, so an open dialog ("Tải video này?"), a focused field, an open list or a hovered button is
// never rebuilt. Elsewhere only the sidebar badge is patched, so a playing video's controls stay untouched.
function onDownloadsChanged() {
  if (state.screen === "download" || state.screen === "home") {
    if (!patchScreen()) render({ preserveScroll: true });
    refreshSidebar();
  } else {
    refreshSidebar();
  }
}

/** Brings the current screen up to date in place. False when it cannot (another screen is on, or none yet). */
function patchScreen() {
  if (state.screen !== lastRenderedScreen) return false;
  const screen = root.querySelector(".main > .screen");
  if (!screen) return false;
  return morphElement(screen, renderScreen());
}

function refreshSidebar() {
  const sidebar = document.querySelector("[data-sidebar]");
  if (sidebar && !morphElement(sidebar, renderSidebar())) sidebar.outerHTML = renderSidebar();
}

// ---------- In-place patching ----------
// morphElement(live, html) makes `live` match the markup without replacing nodes that stay the same: attributes and
// texts are updated, children are matched by position, or by key for lists (data-download-row, data-morph-key), and
// only nodes of another kind are swapped. Clicks keep working because every handler is delegated on document.
function morphElement(live, html) {
  if (!live) return false;
  const template = document.createElement("template");
  template.innerHTML = String(html || "").trim();
  const next = template.content.firstElementChild;
  if (!next || next.nodeName !== live.nodeName || template.content.childElementCount !== 1) return false;
  morphNode(live, next);
  return true;
}

function morphKey(node) {
  if (!node || node.nodeType !== Node.ELEMENT_NODE) return "";
  return node.getAttribute("data-download-row") || node.getAttribute("data-morph-key") || "";
}

// Classes code adds after a render that a patch must keep (is-steady: the entrance animation does not play again).
const MORPH_KEEP_CLASSES = ["is-steady"];

// Same kind of node, so it can be patched instead of swapped. A vault thumbnail slot for another picture is a new
// slot (it starts empty and the thumbnail code fills it); a player or image with another source is a new one.
function morphSameKind(from, to) {
  if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName || morphKey(from) !== morphKey(to)) return false;
  if (from.nodeType !== Node.ELEMENT_NODE) return true;
  if (from.getAttribute("data-vault-thumb") !== to.getAttribute("data-vault-thumb")) return false;
  if (/^(VIDEO|AUDIO|IMG)$/.test(from.nodeName) && from.getAttribute("src") !== to.getAttribute("src")) return false;
  if (from.nodeName === "INPUT" && (from.getAttribute("type") || "") !== (to.getAttribute("type") || "")) return false;
  return true;
}

function morphNode(from, to) {
  if (!morphSameKind(from, to)) {
    from.replaceWith(to);
    return;
  }
  if (from.nodeType !== Node.ELEMENT_NODE) {
    if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
    return;
  }
  // A field being typed in keeps what the user typed (its value attribute is only the default anyway; resetting it
  // would also cut a Vietnamese IME word half way).
  const typing = from === document.activeElement && (from.nodeName === "INPUT" || from.nodeName === "TEXTAREA");
  for (const { name } of [...from.attributes]) {
    if (!to.hasAttribute(name)) from.removeAttribute(name);
  }
  for (const { name, value } of [...to.attributes]) {
    if (typing && name === "value") continue;
    if (name === "class") {
      const keep = MORPH_KEEP_CLASSES.filter((c) => from.classList.contains(c) && !to.classList.contains(c));
      const next = keep.length ? `${value} ${keep.join(" ")}` : value;
      if (from.getAttribute("class") !== next) from.setAttribute("class", next);
    } else if (from.getAttribute(name) !== value) {
      from.setAttribute(name, value);
    }
  }
  const tag = from.nodeName;
  if (tag === "INPUT") {
    // The live state, not only the attribute (a box the user touched no longer follows its attribute).
    if (from.type === "checkbox" || from.type === "radio") {
      if (from.checked !== to.hasAttribute("checked")) from.checked = to.hasAttribute("checked");
    } else if (!typing && from.type !== "file") {
      const value = to.getAttribute("value") ?? "";
      if (from.value !== value) from.value = value;
    }
    return;
  }
  if (tag === "TEXTAREA") {
    if (typing) return;
    morphChildren(from, to);
    if (from.value !== to.value) from.value = to.value;
    return;
  }
  // Filled in after the render (a vault thumbnail <img>; a player, a canvas): the same slot keeps what it holds.
  if (from.hasAttribute("data-vault-thumb") || tag === "VIDEO" || tag === "AUDIO" || tag === "CANVAS") return;
  morphChildren(from, to);
  if (tag === "SELECT") {
    const index = [...to.options].findIndex((o) => o.hasAttribute("selected"));
    const want = index === -1 ? (from.options.length ? 0 : -1) : index;
    if (from.selectedIndex !== want) from.selectedIndex = want;
  }
}

function morphChildren(from, to) {
  morphRange(from, null, null, [...to.childNodes]);
}

/**
 * The children of parent between `after` and `before` (null: from the first / to the last) become `wanted`:
 * matched by key (data-download-row, data-morph-key) or by position, patched, and only the rest added or removed.
 */
function morphRange(parent, after, before, wanted) {
  const byKey = new Map();
  for (let n = after ? after.nextSibling : parent.firstChild; n && n !== before; n = n.nextSibling) {
    const key = morphKey(n);
    if (key) byKey.set(key, n);
  }
  let cursor = after ? after.nextSibling : parent.firstChild; // the next old node to reuse
  for (const want of wanted) {
    const current = cursor && cursor !== before ? cursor : null;
    const key = morphKey(want);
    let match = null;
    if (key) {
      match = byKey.get(key) || null;
      byKey.delete(key);
    } else if (current && !morphKey(current) && current.nodeType === want.nodeType && current.nodeName === want.nodeName) {
      match = current;
    }
    if (match) {
      if (match !== current) parent.insertBefore(match, current || before);
      cursor = match.nextSibling;
      morphNode(match, want);
    } else {
      parent.insertBefore(want, current || before);
      cursor = current || before;
    }
  }
  while (cursor && cursor !== before) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
}

// Rows waiting to try again count down ("thử lại sau 0:45"): one tick a second while one is on screen.
let downloadRetryTicker = null;
function syncRetryTicker() {
  const waiting = state.download.items.some((item) => item.status === "retrying" && item.retry && Number(item.retry.at) > Date.now() - 2000);
  if (waiting && !downloadRetryTicker) {
    downloadRetryTicker = window.setInterval(() => {
      if (state.screen === "download") onDownloadsChanged();
      syncRetryTicker();
    }, 1000);
  } else if (!waiting && downloadRetryTicker) {
    window.clearInterval(downloadRetryTicker);
    downloadRetryTicker = null;
  }
}

/** A row action through main; failures show their message. */
async function runDownloadAction(call) {
  let result;
  try {
    result = await call();
  } catch (error) {
    result = { ok: false, error: error?.message || "" };
  }
  applyDownloadResult(result);
  state.download.actionError = ""; // the toast says it, in main's own words
  if (result && result.ok === false) showToast(result.error || "Không làm được.");
  else if (result && Array.isArray(result.errors) && result.errors.length) showToast(result.errors.join(" "));
  return render();
}

function applyDownloadResult(result = {}) {
  if (result?.state) syncDownloadState(result.state);
  state.download.actionError = result?.ok === false ? describeFailure(result.error).message : "";
}

function syncDownloadState(snapshot = {}) {
  if (!snapshot || !Array.isArray(snapshot.items)) return;
  const doneBefore = state.download.items.filter((item) => item.status === "done").length;
  state.download.items = snapshot.items;
  if (Number(snapshot.parallelItems)) state.download.parallelItems = Number(snapshot.parallelItems);
  if (snapshot.downloadDir) state.download.downloadDir = snapshot.downloadDir;
  if (Number(snapshot.maxRunNow)) state.download.maxRunNow = Number(snapshot.maxRunNow);
  state.download.restart = snapshot.restart || null;
  state.download.disk = snapshot.disk || null;
  const expanded = state.download.expandedLogId;
  if (expanded && !snapshot.items.some((item) => item.id === expanded)) state.download.expandedLogId = "";
  const ids = new Set(snapshot.items.map((item) => item.id));
  const d = state.download;
  if (d.selected.some((id) => !ids.has(id))) d.selected = d.selected.filter((id) => ids.has(id));
  if (d.menu && !ids.has(d.menu)) d.menu = "";
  if (d.confirm && d.confirm.id && !downloadConfirmFits(snapshot.items.find((item) => item.id === d.confirm.id), d.confirm.kind)) d.confirm = null;
  syncRetryTicker();
  if (snapshot.items.filter((item) => item.status === "done").length !== doneBefore) refreshDiskSpace();
}

function downloadCounts() {
  const items = state.download.items;
  const today = new Date().toDateString();
  const counts = { all: items.length, active: 0, queued: 0, waiting: 0, paused: 0, retrying: 0, blocked: 0, done: 0, failed: 0, doneToday: 0 };
  for (const item of items) {
    if (activeStatuses.has(item.status)) counts.active += 1;
    else if (item.status === "queued") {
      counts.queued += 1;
      counts.waiting += 1;
    } else if (item.status === "paused" || item.status === "retrying") {
      // Hàng đợi holds the rows waiting for any reason: paused, waiting to try again, a full drive
      counts.queued += 1;
      counts[item.status] += 1;
    } else if (item.status === "blocked") {
      // stopped for a full / missing Kho drive: waits in Hàng đợi
      counts.queued += 1;
      counts.blocked += 1;
    } else if (item.status === "done") {
      counts.done += 1;
      const finished = new Date(item.finishedAt || item.updatedAt || 0);
      if (finished.toDateString() === today) counts.doneToday += 1;
    } else if (item.status === "failed" || item.status === "canceled") counts.failed += 1;
  }
  return counts;
}

function downloadSortRank(item) {
  if (activeStatuses.has(item.status)) return 0;
  if (item.status === "retrying") return 1;
  if (item.status === "queued" || item.status === "paused" || item.status === "blocked") return 2;
  if (item.status === "done") return 3;
  return 4;
}

function filteredDownloadItems() {
  const filter = state.download.filter;
  const matches = (item) => {
    if (filter === "active") return activeStatuses.has(item.status);
    if (filter === "queued") return ["queued", "paused", "retrying", "blocked"].includes(item.status);
    if (filter === "done") return item.status === "done";
    if (filter === "failed") return item.status === "failed" || item.status === "canceled";
    return true;
  };
  return state.download.items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => matches(item))
    .sort((a, b) => {
      const rank = downloadSortRank(a.item) - downloadSortRank(b.item);
      if (rank) return rank;
      if (a.item.status === "done" && b.item.status === "done") {
        return String(b.item.finishedAt || "").localeCompare(String(a.item.finishedAt || ""));
      }
      return a.index - b.index;
    })
    .map(({ item }) => item);
}

function queuePosition(item) {
  return state.download.items.filter((entry) => entry.status === "queued").findIndex((entry) => entry.id === item.id) + 1;
}

function currentDownloadDir() {
  return state.settings?.downloadDir || state.download.downloadDir || state.info?.downloadDir || "";
}

async function playDownloadedItem(itemId) {
  const item = state.download.items.find((entry) => entry.id === itemId);
  if (!item?.output) return;
  let exists = {};
  try {
    exists = (await desktop.checkFiles([item.output])) || {};
  } catch {
    exists = {};
  }
  if (exists[item.output] === false) {
    state.download.actionError = `Không tìm thấy file ${item.output}. Có thể nó đã bị chuyển hoặc xóa.`;
    render();
    return;
  }
  state.download.actionError = "";
  const token = await loadVideoPath(item.output, { displayName: item.name, folderContext: null });
  if (token !== state.player.sourceToken) return;
  state.player.playing = true;
  setScreen("player");
}

// ---------- Paste + capture dialog ----------
async function submitPaste(where) {
  if (where !== "home" && where !== "download") return;
  if (state.paste.busy) return;
  const source = String(state.paste[where] || "").trim();
  if (!source) {
    state.paste.error = "Dán link video hoặc lệnh cURL trước đã.";
    state.paste.errorFor = where;
    render();
    return;
  }
  // A MEGA link: its own dialog (src/renderer/mega.js) lists the videos of the file or folder.
  if (typeof openMegaDialog === "function" && /^(https?:\/\/)?(www\.)?mega\.(nz|co\.nz|io)\//i.test(source)) {
    state.paste[where] = "";
    state.paste.error = "";
    state.paste.errorFor = "";
    openMegaDialog(source);
    return;
  }
  state.paste.busy = where;
  state.paste.error = "";
  state.paste.errorFor = "";
  render();
  let result;
  try {
    result = await desktop.capture.prepareManual(source);
  } catch (error) {
    result = { ok: false, error: error?.message || "" };
  }
  state.paste.busy = "";
  if (result?.ok && result.capture) {
    state.paste[where] = "";
    enqueueCaptureDialog(result.capture);
    return;
  }
  state.paste.error = describeFailure(result?.error).message;
  state.paste.errorFor = where;
  render();
}

function initCaptureBridge() {
  desktop.capture?.onIncoming?.((payload) => enqueueCaptureDialog(payload));
}

function enqueueCaptureDialog(payload) {
  if (!payload?.captureId) return;
  if (state.capture.queue.some((entry) => entry.captureId === payload.captureId)) return;
  const wasEmpty = state.capture.queue.length === 0;
  if (wasEmpty) {
    state.capture.handled = 0;
    dialogReturnFocus = focusSelector(document.activeElement);
  }
  state.capture.queue.push(payload);
  if (wasEmpty) primeCaptureForm();
  if (payload.downloadDir && !state.settings?.downloadDir) state.download.downloadDir = payload.downloadDir;
  if (state.intro) dismissIntro();
  render();
}

/** The capture dialog's "Lưu thẳng vào Kho riêng" switch is on and the vault can take downloads now. */
function captureGoesToVault() {
  return Boolean(state.capture.toVault) && typeof vaultAcceptsDownloads === "function" && vaultAcceptsDownloads();
}

function primeCaptureForm() {
  const capture = state.capture.queue[0];
  state.capture.toVault = Boolean(state.settings && state.settings.downloadToVault);
  state.capture.cover = !(state.settings && state.settings.coverOnDownload === false);
  // Folder for "Lưu thẳng vào Kho riêng": the last one used in this session (never saved to disk: vault folder
  // names are private).
  state.capture.vaultGroup = state.capture.lastVaultGroup || "";
  state.capture.vaultNewName = "";
  state.capture.name = capture ? String(capture.name || "") : "";
  state.capture.quality = capture ? defaultVariantKey(capture) : "";
  state.capture.error = "";
  state.capture.busy = false;
  state.capture.dups = [];
  state.capture.replaceOn = null;
  state.capture.continueMode = "old";
  if (capture) checkCaptureDuplicates();
}

function advanceCaptureQueue() {
  state.capture.queue.shift();
  state.capture.handled += 1;
  const empty = state.capture.queue.length === 0;
  if (empty) state.capture.handled = 0;
  primeCaptureForm();
  render();
  if (empty && dialogReturnFocus) {
    const target = root.querySelector(dialogReturnFocus);
    if (target && !target.disabled) target.focus({ preventScroll: true });
    dialogReturnFocus = "";
  }
}

async function confirmCurrentCapture(start) {
  const capture = state.capture.queue[0];
  if (!capture || state.capture.busy) return;
  const keepOld = captureContinuesOld() ? captureResumable() : null;
  const toVault = keepOld ? Boolean(keepOld.toVault) : captureGoesToVault();
  const vaultGroup = keepOld ? "" : toVault && typeof captureVaultGroup === "function" ? captureVaultGroup() : "";
  if (vaultGroup === null) {
    state.capture.error = "Nhập tên thư mục mới trong Kho riêng.";
    render();
    return;
  }
  state.capture.busy = true;
  state.capture.error = "";
  render();
  let result;
  try {
    result = await desktop.capture.confirm({
      captureId: capture.captureId,
      name: state.capture.name.trim() || capture.name,
      quality: state.capture.quality,
      toVault,
      vaultGroup: vaultGroup || "",
      cover: Boolean(state.capture.cover),
      ...(toVault && typeof captureVaultDrivePick === "function" && captureVaultDrivePick() ? { vaultDrive: captureVaultDrivePick() } : {}),
      ...(typeof audioCapturePayload === "function" && !toVault && audioCapturePayload(capture) !== null ? { addAudio: audioCapturePayload(capture) } : {}),
      replace: (() => { const info = !captureContinuesOld() && captureDupInfo(capture); return info && info.replace ? { kind: info.m.kind, id: info.m.id } : null; })(),
      ...(captureContinuesOld() ? { continueId: captureResumable().id } : {}),
      start
    });
  } catch (error) {
    result = { ok: false, error: error?.message || "" };
  }
  state.capture.busy = false;
  if (result?.ok) {
    if (result.state) syncDownloadState(result.state);
    const intoVault = Boolean(result.item && result.item.toVault);
    if (intoVault) state.capture.lastVaultGroup = vaultGroup || "";
    showToast(result.continued ? (start ? "Đang tải tiếp dòng cũ bằng link mới" : "Dòng cũ đã nhận link mới, chờ trong hàng đợi") : intoVault ? (start ? "Đang tải · xong sẽ chuyển vào Kho riêng" : "Đã thêm · tải xong sẽ chuyển vào Kho riêng") : start ? "Đã thêm và bắt đầu tải" : "Đã thêm vào hàng đợi");
    advanceCaptureQueue();
    return;
  }
  const raw = String(result?.error || "");
  state.capture.error = /expired|already handled/i.test(raw)
    ? capture.origin === "manual"
      ? "Yêu cầu này đã hết hạn. Hãy dán lại link."
      : "Yêu cầu này đã hết hạn. Bấm lại Tải bằng ViSUBLY trên Chrome."
    : describeFailure(raw).message;
  render();
}

async function skipCurrentCapture() {
  const capture = state.capture.queue[0];
  if (!capture || state.capture.busy) return;
  try {
    await desktop.capture.dismiss(capture.captureId);
  } catch {
    // The pending capture simply expires in the main process.
  }
  advanceCaptureQueue();
}

function variantKey(variant) {
  return String(variant?.url || variant?.resolution || "");
}

function sortedVariants(variants) {
  if (!Array.isArray(variants)) return [];
  return variants
    .filter((variant) => variant && (variant.url || variant.resolution))
    .slice()
    .sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0) || (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0));
}

// The extension may name the quality the user clicked in its popup (URL first, height as fallback
// because signed variant URLs can change between the probe and the capture).
function defaultVariantKey(capture) {
  const variants = sortedVariants(capture.variants);
  if (!variants.length) return "";
  const byUrl = (url) => (url ? variants.find((variant) => variant.url && variant.url === url) : null);
  const preferredHeight = Number(capture.preferredHeight) || 0;
  const selected =
    byUrl(capture.preferredVariantUrl) ||
    (preferredHeight ? variants.find((variant) => Number(variant.height) === preferredHeight) : null) ||
    byUrl(capture.preparedItem?.selectedUrl);
  return variantKey(selected || variants[0]);
}

function captureDuration(capture) {
  if (capture.isLive || capture.preparedItem?.isLive) return 0;
  return Number(capture.durationSec || capture.preparedItem?.durationSec || capture.preparedItem?.estimatedDuration) || 0;
}

async function changeDownloadDir() {
  let result;
  try {
    result = await desktop.settings.selectDownloadDir();
  } catch (error) {
    showToast(error?.message || "Không đổi được thư mục");
    return;
  }
  if (!result || result.canceled) return;
  if (result.settings) state.settings = result.settings;
  refreshDiskSpace();
  render();
}

// ---------- Settings + theme ----------
function applyTheme(mode) {
  const next = ["dark", "light", "system"].includes(mode) ? mode : "dark";
  const resolved = next === "system" ? (systemDarkQuery && !systemDarkQuery.matches ? "light" : "dark") : next;
  state.theme = { mode: next, resolved };
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
}

async function setThemeMode(mode) {
  applyTheme(mode);
  state.settings = { ...(state.settings || {}), theme: state.theme.mode };
  render();
  await updateSettings({ theme: state.theme.mode }, { quiet: true });
}

async function updateSettings(partial, options = {}) {
  let next = null;
  try {
    next = await desktop.settings.update(partial);
  } catch (error) {
    showToast(error?.message || "Không lưu được cài đặt");
  }
  if (next && typeof next === "object" && !("ok" in next)) state.settings = next;
  else state.settings = { ...(state.settings || {}), ...partial };
  if (!options.quiet) render();
}

function initSettingsBridge() {
  desktop.settings?.onChange?.((next) => {
    if (!next || typeof next !== "object") return;
    const themeChanged = next.theme && next.theme !== state.theme.mode;
    state.settings = next;
    if (themeChanged) applyTheme(next.theme);
    if (state.screen === "player") refreshSidebar();
    else render();
  });
  systemDarkQuery?.addEventListener?.("change", () => {
    if (state.theme.mode === "system") applyTheme("system");
  });
}

async function refreshAppInfo() {
  try {
    const info = await desktop.app.getInfo();
    if (info) {
      state.info = info;
      if (info.captureBridge) applyChromeInfo(info.captureBridge);
    }
  } catch {
    // Info is decorative; screens show "Đang kiểm tra…" without it.
  }
  if (state.screen === "player") refreshSidebar();
  else render();
}

async function refreshSettings() {
  try {
    const next = await desktop.settings.get();
    if (next && typeof next === "object") {
      state.settings = next;
      if (next.theme && next.theme !== state.theme.mode) applyTheme(next.theme);
    }
  } catch {
    // Keep defaults.
  }
}

async function refreshDiskSpace() {
  let result = null;
  try {
    result = await desktop.app.diskSpace();
  } catch {
    result = null;
  }
  const changed = JSON.stringify(result?.ok ? result : null) !== JSON.stringify(state.disk);
  state.disk = result?.ok ? result : null;
  if (changed && state.screen === "download") render();
}

// ---------- Chrome connection + pairing ----------
function applyChromeInfo(info) {
  if (!info || typeof info !== "object") return false;
  const next = {
    known: true,
    running: Boolean(info.running),
    pairedClients: Number(info.pairedClients) || 0,
    error: String(info.error || "")
  };
  const changed =
    !state.chrome.known ||
    next.running !== state.chrome.running ||
    next.pairedClients !== state.chrome.pairedClients ||
    next.error !== state.chrome.error;
  state.chrome = next;
  return changed;
}

async function pollChrome() {
  let info = null;
  try {
    info = await desktop.capture.info();
  } catch {
    info = null;
  }
  if (!info) return;
  const pairedBefore = state.chrome.known ? state.chrome.pairedClients : null;
  if (!applyChromeInfo(info)) return;
  // A pairing code is single use: once a browser paired with it, offer a fresh one.
  if (pairedBefore !== null && state.chrome.pairedClients > pairedBefore && state.pairing.code) {
    state.pairing.code = "";
    state.pairing.expiresAt = 0;
    state.pairing.notice = "Đã ghép nối với Chrome. Mã cũ đã dùng xong.";
    if (state.screen === "settings") ensurePairingCode(true);
  }
  if (state.screen === "player") refreshSidebar();
  else render();
}

function startChromePolling() {
  if (chromePollTimer || !window.visublyDesktop) return;
  pollChrome();
  chromePollTimer = window.setInterval(() => {
    if (document.visibilityState === "hidden") return;
    pollChrome();
  }, chromePollMs);
}

async function ensurePairingCode(force = false) {
  const pairing = state.pairing;
  if (pairing.loading) return;
  if (!force && pairing.code && pairing.expiresAt > Date.now() + 5000) return;
  pairing.loading = true;
  pairing.error = "";
  if (state.screen === "settings") render();
  let result;
  try {
    result = await desktop.capture.createPairingCode();
  } catch (error) {
    result = { ok: false, error: error?.message || "" };
  }
  pairing.loading = false;
  if (result?.ok && result.code) {
    pairing.code = String(result.code);
    pairing.expiresAt = Number(result.expiresAt) || Date.now() + 5 * 60 * 1000;
  } else {
    pairing.code = "";
    pairing.expiresAt = 0;
    pairing.error = bridgeErrorText(result?.error);
  }
  if (state.screen === "settings") render();
}

function bridgeErrorText(raw) {
  const text = String(raw || "");
  if (/turned off/i.test(text)) return "Kết nối trình duyệt đang tắt.";
  if (/could not start|EADDRINUSE|not running|not installed|failed to load/i.test(text)) {
    return "Cầu nối Chrome chưa chạy. Khởi động lại ViSUBLY rồi thử lại.";
  }
  return text ? `Không tạo được mã: ${text}` : "Không tạo được mã ghép nối.";
}

function startPairingTicker() {
  if (pairingTimer) return;
  pairingTimer = window.setInterval(() => {
    const pairing = state.pairing;
    if (state.screen !== "settings" || !pairing.code) {
      window.clearInterval(pairingTimer);
      pairingTimer = null;
      return;
    }
    const left = (pairing.expiresAt - Date.now()) / 1000;
    if (left <= 0) {
      pairing.code = "";
      pairing.expiresAt = 0;
      render();
      return;
    }
    const countdown = document.querySelector("[data-pair-countdown]");
    if (countdown) countdown.textContent = `Hết hạn sau ${formatClock(left)}`;
  }, 1000);
}

function formatPairingCode(code) {
  const value = String(code || "");
  return value.length === 6 ? `${value.slice(0, 3)} ${value.slice(3)}` : value;
}

async function revokeAllPairings() {
  state.pairing.confirmRevoke = false;
  let result;
  try {
    result = await desktop.capture.revokeAll();
  } catch (error) {
    result = { ok: false, error: error?.message || "" };
  }
  if (result?.ok) {
    if (result.info) applyChromeInfo(result.info);
    state.pairing.notice = "Đã hủy mọi ghép nối. Chrome cần nhập mã mới để kết nối lại.";
  } else {
    state.pairing.notice = bridgeErrorText(result?.error).replace("Không tạo được mã", "Không hủy được ghép nối");
  }
  render();
}

// ---------- Remote iPhone ----------
function startRemote() {
  state.remote.loading = true;
  render();
  desktop.airplay
    .start()
    .then((info) => {
      state.remote.qrUrl = info?.qrUrl || null;
      state.remote.testUrl = info?.pairingUrl || (info?.baseUrl ? `${info.baseUrl}/?token=${info.pairingToken}` : null);
      state.remote.running = Boolean(info?.running ?? true);
      state.remote.httpsReady = Boolean(info?.https?.ready) && state.settings?.remoteHttps !== false;
      // Typed by hand when the QR cannot be scanned (real adapters only; no token, the PC then asks “Cho phép”).
      state.remote.addresses = Array.isArray(info?.addresses) && info?.port ? info.addresses.filter((a) => !a.virtual).slice(0, 3).map((a) => `http://${a.address}:${info.port}`) : [];
      if (Array.isArray(info?.devices)) state.remote.devices = info.devices;
      state.remote.loading = false;
      if (!state.remote.qrUrl) showToast("Không bật được Remote iPhone");
      render();
    })
    .catch((error) => {
      state.remote.loading = false;
      showToast(`Không bật được Remote: ${error?.message || "lỗi không rõ"}`);
      render();
    });
}

// ---------- "Xem tiếp" (recently played, localStorage) ----------
function renderPlayerSettings() {
  const on = state.settings?.saveResume !== false;
  const count = state.recent.length;
  return `
    <div class="setting-row">
      <div class="setting-text"><span class="setting-label">Lưu vị trí xem tiếp</span><span class="setting-hint">Nhớ chỗ đang xem để mở lại đúng chỗ, dùng chung cho máy này, Remote iPhone và TV. Trang chủ hiện ${maxRecentEntries} video gần nhất. Video trong Kho riêng luôn được nhớ.</span></div>
      <button type="button" class="switch ${on ? "is-on" : ""}" role="switch" aria-checked="${on}" aria-label="Lưu vị trí xem tiếp" data-action="toggle-save-resume"><span class="switch-knob"></span></button>
    </div>
    ${count ? `<div class="sg-tail"><button type="button" class="btn secondary" data-action="clear-recent">Xoá lịch sử xem tiếp (${count} video)</button></div>` : ""}`;
}

function clearRecentHistory() {
  try { window.localStorage.removeItem(recentKey); } catch { /* storage unavailable */ }
  desktop.watch?.clear?.().catch(() => {});
  state.recent = [];
  showToast("Đã xoá lịch sử xem tiếp");
  render({ preserveScroll: true });
}

function loadRecentEntries() {
  try {
    const list = JSON.parse(window.localStorage.getItem(recentKey) || "[]");
    if (!Array.isArray(list)) return [];
    return list.filter((entry) => entry && typeof entry.path === "string" && entry.path);
  } catch {
    return [];
  }
}

function saveRecentEntries(list) {
  try {
    window.localStorage.setItem(recentKey, JSON.stringify(list.slice(0, maxRecentEntries)));
  } catch {
    // Storage may be unavailable; the list just will not persist.
  }
}

let recentImported = false;
async function refreshRecent() {
  // 1.8.0: positions live on the PC (watch-state.js), shared with the iPhone Remote and the TV. The old local
  // list moves there once.
  let entries = [];
  if (desktop.watch?.list) {
    try {
      const old = loadRecentEntries();
      if (old.length && !recentImported) {
        recentImported = true;
        await desktop.watch.importOld(old);
        try { window.localStorage.removeItem(recentKey); } catch { /* storage unavailable */ }
      }
      entries = (await desktop.watch.list(maxRecentEntries * 3)) || [];
    } catch {
      entries = [];
    }
  } else {
    entries = loadRecentEntries();
  }
  let exists = {};
  if (entries.length) {
    try {
      exists = (await desktop.checkFiles(entries.map((entry) => entry.path))) || {};
    } catch {
      exists = {};
    }
  }
  const next = entries.filter((entry) => exists[entry.path] === true).slice(0, maxRecentEntries);
  const changed = JSON.stringify(next) !== JSON.stringify(state.recent);
  state.recent = next;
  if (changed && state.screen === "home") render();
}

function rememberPlayback(video) {
  const p = state.player;
  // Kho riêng videos never go to the recents list; their position is kept inside the vault instead.
  if (p.vault) {
    if (video && typeof vaultRememberPlayback === "function") vaultRememberPlayback(video);
    return;
  }
  if (!p.videoPath || !video) return;
  if (state.settings?.saveResume === false) return; // "Lưu vị trí xem tiếp" is off
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : p.duration;
  if (!duration) return;
  const entry = {
    path: p.videoPath,
    name: p.displayName || pathBaseName(p.videoPath),
    position: Math.max(0, Math.min(duration, Number(video.currentTime) || 0)),
    duration,
    updatedAt: new Date().toISOString()
  };
  if (desktop.watch?.save) {
    desktop.watch.save(entry).then((kept) => {
      // Not kept (waiting for or in the Kho, or still in the first seconds): out of the list here too.
      if (kept || !state.recent.some((item) => sameLocalPath(item.path, entry.path))) return;
      state.recent = state.recent.filter((item) => !sameLocalPath(item.path, entry.path));
      if (state.screen === "home") render();
    }).catch(() => {});
  } else {
    saveRecentEntries([entry, ...loadRecentEntries().filter((item) => !sameLocalPath(item.path, entry.path))]);
  }
  lastRecentSaveAt = Date.now();
  state.recent = [entry, ...state.recent.filter((item) => !sameLocalPath(item.path, entry.path))].slice(0, maxRecentEntries);
}

async function openRecent(pathValue) {
  if (!pathValue) return;
  const entry = state.recent.find((item) => sameLocalPath(item.path, pathValue));
  const token = await loadVideoPath(pathValue, { displayName: entry?.name || "", folderContext: null });
  if (token !== state.player.sourceToken) return;
  const position = Number(entry?.position) || 0;
  const duration = Number(entry?.duration) || 0;
  if (position > 5 && (!duration || position < duration - 10)) state.player.resumeAt = position;
  state.player.playing = true;
  setScreen("player");
}

// ---------- Errors (friendly Vietnamese text, raw log stays available) ----------
function httpStatusFrom(text) {
  const patterns = [
    /HTTP Error (\d{3})/i,
    /returned error:?\s*(\d{3})/i,
    /status(?: code)?[:= ]+(\d{3})/i,
    /\b(\d{3})\s+(?:Forbidden|Unauthorized|Not Found|Gone|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable)/i,
    /server returned (\d{3})/i
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return Number(match[1]);
  }
  if (/\bForbidden\b/i.test(text)) return 403;
  if (/\bUnauthorized\b/i.test(text)) return 401;
  return 0;
}

function describeFailure(raw) {
  const text = String(raw || "");
  const status = httpStatusFrom(text);
  // Engine: segments deleted on the server or without video, over half of it (less is saved with gaps).
  const gone = text.match(/source incomplete: (\d+) of (\d+) segments are gone/i);
  if (gone) {
    return { code: "Nguồn bị thiếu", message: `${gone[1]}/${gone[2]} đoạn của video này bị máy chủ xoá hoặc tải về không có hình, hơn nửa video. Thử chọn chất lượng khác hoặc nguồn khác.` };
  }
  const goneOld = text.match(/source incomplete: the server no longer has (\d+) of (\d+) segments/i); // engine before 14/12
  if (goneOld) {
    return { code: "Nguồn bị thiếu", message: `Máy chủ đã xoá ${goneOld[1]}/${goneOld[2]} đoạn của video này, quá nhiều để lưu thành video dùng được. Thử chọn chất lượng khác hoặc nguồn khác.` };
  }
  if (/source incomplete/i.test(text)) {
    return { code: "Nguồn bị thiếu", message: "Máy chủ đã xoá một phần video cần để giải mã. Thử chọn chất lượng khác hoặc nguồn khác." };
  }
  if (status === 401 || status === 403) {
    return { code: `Lỗi ${status}`, message: "Link đã hết hạn hoặc cần đăng nhập. Mở lại trang trên Chrome rồi bấm Tải bằng ViSUBLY." };
  }
  if (status === 404 || status === 410) {
    return { code: `Lỗi ${status}`, message: "Không tìm thấy video ở link này. Có thể video đã bị gỡ hoặc link bị thiếu, hãy lấy link mới." };
  }
  if (/download folder is not available|cannot use download folder|EPERM|EACCES|EROFS|operation not permitted|permission denied/i.test(text)) {
    return { code: "Lỗi thư mục lưu", message: "ViSUBLY không ghi được vào thư mục lưu video. Kiểm tra ổ đĩa còn kết nối và cho phép ghi, hoặc đổi thư mục trong Cài đặt." };
  }
  if (/no space left|ENOSPC|disk (is )?full|not enough space/i.test(text)) {
    return { code: "Hết dung lượng", message: "Ổ đĩa lưu video đã đầy. Giải phóng bớt dung lượng hoặc đổi thư mục lưu trong Cài đặt rồi thử lại." };
  }
  if (/ffmpeg/i.test(text) && /not found|missing|cannot find|ENOENT|not recognized|no such file/i.test(text)) {
    return { code: "Thiếu ffmpeg", message: "Không tìm thấy ffmpeg để ghép video. Hãy cài lại ViSUBLY." };
  }
  if (/engine|runner|python|visubly-downloader|spawn/i.test(text) && /not found|missing|ENOENT|could not start|cannot start|not available|failed to start/i.test(text)) {
    return { code: "Thiếu trình tải", message: "Trình tải video không khởi động được. Hãy cài lại ViSUBLY." };
  }
  if (/\bDRM\b|widevine|playready|fairplay|SAMPLE-AES|encrypted|EXT-X-KEY/i.test(text)) {
    return { code: "Không hỗ trợ", message: "Video này được bảo vệ bản quyền (DRM) nên ViSUBLY không tải được." };
  }
  // FFmpeg could read the video but not copy it into MP4 (a sound or picture format it refuses there): not the link.
  if (/bitstream filter|could not write header|incorrect codec parameters|codec not currently supported in container/i.test(text)) {
    return { code: "Lỗi ghép video", message: "Đã đọc được video nhưng không ghép được thành file MP4. Bấm Thử lại; nếu vẫn lỗi, bấm Xem log." };
  }
  if (/blob url|unsupported|not supported|no variants or media segments|could not find url|no url or curl|invalid url|unknown url type|not a valid/i.test(text)) {
    return { code: "Không hỗ trợ", message: "ViSUBLY chưa đọc được link này. Hãy dùng link .m3u8 hoặc .mp4, hoặc bấm Tải bằng ViSUBLY trên Chrome." };
  }
  if (/timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|getaddrinfo|network|connection (reset|refused|aborted)|URLError|RemoteDisconnected|SSL|Could not resolve host|Failed to connect|Connection to tcp:\/\/\S+ failed|Failed to resolve hostname|Error in the pull function/i.test(text)) {
    return { code: "Lỗi mạng", message: "Mất kết nối hoặc máy chủ phản hồi quá chậm. Kiểm tra mạng rồi bấm Thử lại." };
  }
  if (status >= 500 && status < 600) {
    return { code: `Lỗi ${status}`, message: "Máy chủ video đang gặp sự cố. Thử lại sau ít phút." };
  }
  if (status === 429) {
    return { code: "Lỗi 429", message: "Máy chủ đang giới hạn tốc độ tải. Đợi một lát rồi bấm Thử lại." };
  }
  if (/paste a url|full curl command first/i.test(text)) {
    return { code: "Thiếu link", message: "Dán link video hoặc lệnh cURL trước đã." };
  }
  if (/output file (is not available|was not found)/i.test(text)) {
    return { code: "Không thấy file", message: "Không tìm thấy file đã tải. Có thể nó đã bị chuyển hoặc xóa." };
  }
  if (/only in the visubly app|chỉ có trong ứng dụng/i.test(text)) {
    return { code: "Cần ứng dụng", message: "Tính năng này chỉ có trong ứng dụng ViSUBLY." };
  }
  return { code: "Lỗi", message: "Tải không thành công. Bấm Thử lại, hoặc Xem log để biết chi tiết." };
}

function describeItemFailure(item) {
  if (item.missing && item.missing.review === "deleted") {
    return { code: "Đã xoá video", message: `Bạn đã xoá video vì thiếu ${missingLengthText(item.missing)}. Phần đã tải được giữ: Thử lại chỉ tải phần còn thiếu.` };
  }
  // MEGA runner errors are already written for people (mega.js / mega-runner.js).
  if (item.type === "mega" && item.error && !/^Runner (exited|failed)/.test(item.error)) return { code: "Lỗi MEGA", message: item.error };
  const fromError = describeFailure(item.error);
  if (fromError.code !== "Lỗi") return fromError;
  const logs = Array.isArray(item.logs) ? item.logs : [];
  let from = 0;
  for (let i = logs.length - 1; i >= 0; i -= 1) {
    if (/\] Started runner process \d+\.$/.test(logs[i])) { from = i; break; }
  }
  return describeFailure(`${item.error || ""}\n${logs.slice(Math.max(from, logs.length - 40)).join("\n")}`);
}

// ---------- Formatting ----------
function progressPercent(item) {
  return Math.round(Math.max(0, Math.min(100, Number(item?.progress) || 0)));
}

function etaShort(seconds) {
  const value = Number(seconds);
  if (seconds === null || seconds === undefined || !Number.isFinite(value) || value <= 0) return "";
  return `còn ${formatClock(value)}`;
}

function etaLong(seconds) {
  const value = Number(seconds);
  if (seconds === null || seconds === undefined || !Number.isFinite(value) || value <= 0) return "";
  if (value < 60) return "còn chưa tới 1 phút";
  if (value < 3600) return `còn khoảng ${Math.round(value / 60)} phút`;
  const hours = Math.floor(value / 3600);
  const minutes = Math.round((value % 3600) / 60);
  return `còn khoảng ${hours} giờ${minutes ? ` ${minutes} phút` : ""}`;
}

function typeLabel(type) {
  const value = String(type || "").toLowerCase();
  return { m3u8: "HLS", hls: "HLS", mp4: "MP4", dash: "DASH", rec: "REC", mega: "MEGA" }[value] || (value ? value.toUpperCase() : "VIDEO");
}

// A page that hides its video, opened by ViSUBLY in hidden windows: "Đang tải · 12:30 / 1:45:00" (part of the video
// recorded so far), or what it waits for.
function recordingStatusText(item) {
  const r = item.recording || {};
  if (r.stopRequested) return "Đang dừng…";
  if (r.needsUser) return "Cần bạn bấm phát trong cửa sổ trang";
  const d = Number(r.d) || 0;
  if (!d) return "Đang mở trang…";
  return `Đang tải · ${formatClock(Number(r.covered) || 0)} / ${formatClock(d)}`;
}

function recordingMeta(item) {
  const r = item.recording || {};
  const lanes = r.tier === "A" || r.tier === "B" ? (r.parts > 1 ? `${r.parts} luồng` : "") : "";
  return [item.host, "Ghi từ trình phát", lanes, r.bytes ? formatBytes(r.bytes) : ""];
}

function qualityText(item) {
  const match = String(item?.selectedQuality || "").match(/(\d{2,5})\s*[x×]\s*(\d{2,5})/i);
  if (match) return resolutionLabelFromSize(Number(match[1]), Number(match[2]));
  return "";
}

function sizeText(item) {
  if (item.status === "done" && item.fileSize) return formatBytes(item.fileSize);
  if (item.mega && item.mega.size) return formatBytes(item.mega.size);
  const duration = Number(item.estimatedDuration) || 0;
  const variant = Array.isArray(item.variants) ? item.variants.find((entry) => entry.url && entry.url === item.selectedUrl) : null;
  const bandwidth = Number(variant?.bandwidth) || 0;
  return duration && bandwidth ? `~${formatBytes((bandwidth * duration) / 8)}` : "";
}

function formatTimeOfDay(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (date.toDateString() === new Date().toDateString()) return time;
  return `${String(date.getDate()).padStart(2, "0")}/${String(date.getMonth() + 1).padStart(2, "0")} ${time}`;
}

function stripVideoExtension(name) {
  return String(name || "").replace(/\.(mp4|m4v|mov|mkv|webm|avi|wmv|flv|ts|m2ts|mts)$/i, "");
}

// ---------- Toast + intro ----------
function showToast(message) {
  let toast = document.getElementById("toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "toast";
    toast.className = "toast";
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    document.body.appendChild(toast);
  }
  // In fullscreen only the fullscreen element is drawn: show the toast inside it (no backdrop-filter, so it
  // does not take the video off the overlay path).
  const host = getFullscreenElement() || document.body;
  if (toast.parentElement !== host) host.appendChild(toast);
  toast.textContent = message;
  toast.classList.add("is-visible");
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove("is-visible"), 2600);
}

function introVersionKey() {
  return desktop.boot?.version || "dev";
}

function shouldShowIntro() {
  try {
    return window.localStorage.getItem(introKey) !== introVersionKey();
  } catch {
    return false;
  }
}

function dismissIntro() {
  if (!state.intro) return;
  state.intro = false;
  if (introTimer) window.clearTimeout(introTimer);
  introTimer = null;
  try {
    window.localStorage.setItem(introKey, introVersionKey());
  } catch {
    // Showing the splash again next launch is harmless.
  }
  const intro = document.querySelector("[data-intro]");
  if (!intro) return;
  intro.classList.add("is-leaving");
  window.setTimeout(() => intro.remove(), 240);
}


function currentFolderVideoIndex() {
  if (!state.player.videoPath || !state.folder.videos.length) return -1;
  return state.folder.videos.findIndex((video) => sameLocalPath(video.path, state.player.videoPath));
}

function sameLocalPath(a, b) {
  return normalizeLocalPath(a) === normalizeLocalPath(b);
}

function normalizeLocalPath(value) {
  return String(value || "").replaceAll("/", "\\").toLowerCase();
}

// A reused <video> (fullscreen patch, folder next/prev) may still point at the
// previous source: swap its src in place instead of creating a new element.
function ensureMainPlayerVideoSource(video) {
  const p = state.player;
  if (!p.videoUrl) return;
  if (video.dataset.sourceToken === String(p.sourceToken) && video.dataset.videoUrl === p.videoUrl) return;
  video.dataset.sourceToken = String(p.sourceToken);
  video.dataset.videoUrl = p.videoUrl;
  // Vault media is served with CORS headers: an anonymous-CORS load lets the sound chain (audio.js) read it.
  if (/^visubly-vault:/i.test(p.videoUrl)) video.crossOrigin = "anonymous";
  else video.removeAttribute("crossorigin");
  video.src = p.videoUrl;
  video.load();
}

function attachMainPlayer() {
  const video = document.getElementById("mainPlayerVideo");
  if (!video) return;

  ensureMainPlayerVideoSource(video);
  video.muted = state.player.muted;
  video.volume = Math.min(1, state.player.volume);
  if (typeof audioAttach === "function") audioAttach(video);
  const sourceToken = video.dataset.sourceToken;
  const isCurrentSource = () => sourceToken === String(state.player.sourceToken);

  const syncState = () => {
    if (!isCurrentSource()) return;
    state.player.currentTime = video.currentTime || 0;
    state.player.duration = Number.isFinite(video.duration) ? video.duration : state.player.duration;
    state.player.playing = !video.paused && !video.ended;
    updatePlayerUi();
  };

  video.onloadedmetadata = () => {
    if (!isCurrentSource()) return;
    state.player.duration = Number.isFinite(video.duration) ? video.duration : 0;
    // "Xem tiếp" resumes from the saved position once the duration is known.
    const resumeAt = state.player.resumeAt;
    state.player.resumeAt = 0;
    if (resumeAt > 0 && resumeAt < state.player.duration) state.player.currentTime = resumeAt;
    if (state.player.currentTime > 0 && state.player.currentTime < state.player.duration) {
      video.currentTime = state.player.currentTime;
    } else {
      video.currentTime = 0;
      state.player.currentTime = 0;
    }
    state.player.videoHeight = Number(video.videoHeight) || 0;
    const resChip = document.querySelector("[data-player-res]");
    if (resChip && !state.player.vault && state.player.videoHeight) {
      resChip.textContent = `${state.player.videoHeight}p`;
      resChip.hidden = false;
    }
    if (!video.videoWidth && !video.videoHeight && !state.player.mediaError) {
      // Audio decodes but the picture does not (typically HEVC without hardware support).
      state.player.mediaError = describeMissingVideoTrack();
      render();
      return;
    }
    updatePlayerUi();
    rememberPlayback(video);
  };
  video.ontimeupdate = () => {
    syncState();
    if (isCurrentSource() && !video.paused && Date.now() - lastRecentSaveAt > recentSaveIntervalMs) rememberPlayback(video);
  };
  video.onplay = () => {
    syncState();
    showPlayerControls();
  };
  video.onpause = () => {
    syncState();
    showPlayerControls();
    if (isCurrentSource()) rememberPlayback(video);
  };
  video.onended = () => {
    syncState();
    showPlayerControls();
    if (!isCurrentSource() || playerScrubbing) return;
    // Lists (library folder, Kho folder) continue with the next video after the "Tiếp theo" countdown.
    startNextUp();
  };
  video.onerror = () => {
    if (!isCurrentSource() || !video.error) return;
    state.player.playing = false;
    state.player.mediaError = describeMediaError(video.error, state.player.videoPath);
    render();
  };
  video.onvolumechange = () => {
    if (!isCurrentSource()) return;
    state.player.muted = video.muted || video.volume === 0;
    state.player.volume = volumeFromVideo(video);
    if (video.volume > 0) state.player.lastVolume = state.player.volume;
    savePlayerPrefs();
    updatePlayerUi();
  };

  const scrubber = document.querySelector("[data-player-scrubber]");
  if (scrubber) {
    scrubber.onpointerdown = (event) => {
      if (event.button !== 0 || !state.player.duration) return;
      event.preventDefault();
      playerScrubbing = true;
      scrubber.classList.add("is-scrubbing", "previewing");
      try {
        scrubber.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture is best effort.
      }
      updateScrubberPreview(scrubber, event.clientX);
      scrubPlayerTo(scrubber, event.clientX);
    };
    scrubber.onpointermove = (event) => {
      updateScrubberPreview(scrubber, event.clientX);
      if (playerScrubbing) scrubPlayerTo(scrubber, event.clientX);
    };
    const endScrub = (event) => {
      if (!playerScrubbing) return;
      playerScrubbing = false;
      scrubber.classList.remove("is-scrubbing");
      if (event.type === "pointerup") scrubPlayerTo(scrubber, event.clientX, true);
      try {
        scrubber.releasePointerCapture(event.pointerId);
      } catch {
        // Already released.
      }
      if (!scrubber.matches(":hover")) scrubber.classList.remove("previewing");
      schedulePlayerControlsHide();
    };
    scrubber.onpointerup = endScrub;
    scrubber.onpointercancel = endScrub;
    scrubber.onlostpointercapture = endScrub;
    scrubber.onpointerleave = () => {
      if (!playerScrubbing) scrubber.classList.remove("previewing");
    };
  }

  const volumeSlider = document.querySelector("[data-volume-slider]");
  if (volumeSlider) volumeSlider.oninput = (event) => {
    const value = Math.min(1, Math.max(0, Number(event.target.value) || 0));
    setMainPlayerVolume(value);
  };

  if (state.player.playing && video.paused) {
    video.play().catch(() => {
      state.player.playing = false;
      updatePlayerUi();
    });
  }
  updatePlayerUi();
}

function scrubPlayerTo(scrubber, clientX, final = false) {
  const duration = state.player.duration;
  const rect = scrubber.getBoundingClientRect();
  if (!duration || !rect.width) return;
  const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  const time = ratio * duration;
  state.player.currentTime = time;
  playerScrubPendingTime = time;
  updatePlayerUi();
  if (final) {
    if (playerScrubFrame) window.cancelAnimationFrame(playerScrubFrame);
    applyPlayerScrub();
    return;
  }
  // Coalesce seeks to one per frame while dragging.
  if (!playerScrubFrame) playerScrubFrame = window.requestAnimationFrame(applyPlayerScrub);
}

function applyPlayerScrub() {
  playerScrubFrame = 0;
  if (playerScrubPendingTime === null) return;
  const time = playerScrubPendingTime;
  playerScrubPendingTime = null;
  seekMainPlayer(time);
}

function describeMediaError(error, videoPath) {
  const ext = (pathExtension(videoPath) || "video").toUpperCase();
  const code = Number(error?.code || 0);
  const technical = String(error?.message || "").trim();
  const missing = code === 2 || /ERR_FILE_NOT_FOUND|ERR_ACCESS_DENIED|ERR_FILE_/i.test(technical);
  if (missing) {
    return {
      kind: "error",
      title: "Không đọc được file video này",
      detail: "Không mở được file. Có thể file đã bị chuyển, đổi tên, xóa, hoặc vẫn đang được tải về.",
      technical
    };
  }
  if (code === 3) {
    return {
      kind: "error",
      title: "Dừng phát: lỗi giải mã",
      detail: `Một phần file ${ext} bị hỏng hoặc dùng codec mà trình phát tích hợp không giải mã được. Hãy mở bằng trình phát hệ thống, hoặc chuyển sang MP4 (H.264 + AAC).`,
      technical
    };
  }
  const legacy = ["AVI", "WMV", "FLV", "ASF", "MPG", "MPEG", "VOB", "TS", "M2TS", "MTS", "3GP", "RM", "RMVB", "DIVX"];
  return {
    kind: "error",
    title: `File ${ext} này không phát được trong ViSUBLY`,
    detail: legacy.includes(ext)
      ? `${ext} dùng định dạng hoặc codec mà trình phát tích hợp không hỗ trợ. Hãy mở bằng trình phát hệ thống, hoặc chuyển sang MP4 (H.264 + AAC).`
      : "Codec video hoặc âm thanh chưa được hỗ trợ (thường là video HEVC/H.265 hoặc âm thanh AC3/DTS). Hãy mở bằng trình phát hệ thống, hoặc chuyển sang MP4 (H.264 + AAC).",
    technical
  };
}

function describeMissingVideoTrack() {
  return {
    kind: "warning",
    title: "Không có hình: không giải mã được video",
    detail: "Âm thanh vẫn có thể phát, nhưng codec video (thường là HEVC/H.265 khi máy không hỗ trợ phần cứng) chưa được trình phát tích hợp hỗ trợ. Hãy mở bằng trình phát hệ thống, hoặc chuyển sang MP4 (H.264 + AAC).",
    technical: ""
  };
}

async function openFolderVideo(index, fallbackPath = "") {
  const video = state.folder.videos[index];
  const videoPath = video?.path || fallbackPath;
  if (!videoPath) return;
  const wasPlayer = state.screen === "player";
  const token = await loadVideoPath(videoPath, {
    displayName: video?.name || "",
    subtitlePath: video?.subtitlePath || "",
    folderContext: {
      folderPath: state.folder.path,
      videoIndex: index,
      videoPath,
      groupName: video?.groupName || "Other"
    }
  });
  // A newer pick (fast next/next clicks) supersedes this one.
  if (token !== state.player.sourceToken) return;
  state.player.playing = true;
  // In fullscreen render() patches the stage in place, so fullscreen survives.
  if (wasPlayer && state.screen === "player") return render();
  return setScreen("player");
}

// ---------- Drag & drop anywhere in the window ----------
// Folders -> Thư viện (merged if several), videos -> play, .srt/.vtt -> captions.
let dropDepth = 0;
let dropOverlay = null;
let dropHideTimer = null;

// dragover keeps firing while a drag is over the window; if it stops (Esc, drag cancelled,
// a missed dragleave) hide the overlay anyway so it can never get stuck.
function armDropWatchdog() {
  clearTimeout(dropHideTimer);
  dropHideTimer = setTimeout(() => {
    dropDepth = 0;
    setDropActive(false);
  }, 1000);
}

function dragHasFiles(event) {
  return Array.from(event.dataTransfer?.types || []).includes("Files");
}

function setDropActive(active) {
  if (!dropOverlay) return;
  if (active) {
    dropOverlay.querySelector("[data-drop-text]").textContent = state.screen === "vault" || state.screen === "vault-jobs"
      ? "Thả video hoặc thư mục để chuyển vào Kho riêng"
      : state.screen === "folder"
        ? "Thả thư mục để mở trong Thư viện"
        : "Thả thư mục, video hoặc phụ đề để mở";
  }
  document.body.classList.toggle("is-dropping", active);
}

function initDropBridge() {
  dropOverlay = document.createElement("div");
  dropOverlay.className = "drop-overlay";
  dropOverlay.setAttribute("aria-hidden", "true");
  dropOverlay.innerHTML = `<div class="drop-overlay-card">${icon("folder", { size: 30, stroke: 2 })}<strong data-drop-text></strong><span>Thư mục · .mp4 .mkv .webm .mov · .srt .vtt</span></div>`;
  document.body.appendChild(dropOverlay);

  document.addEventListener("dragenter", (event) => {
    if (!dragHasFiles(event)) return;
    event.preventDefault();
    dropDepth += 1;
    setDropActive(true);
    armDropWatchdog();
  });
  document.addEventListener("dragover", (event) => {
    if (!dragHasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!document.body.classList.contains("is-dropping")) setDropActive(true);
    armDropWatchdog();
  });
  document.addEventListener("dragleave", (event) => {
    if (!dragHasFiles(event)) return;
    dropDepth = Math.max(0, dropDepth - 1);
    if (!dropDepth) setDropActive(false);
  });
  document.addEventListener("drop", (event) => {
    // Never let Chromium open the dropped item in place of the app.
    event.preventDefault();
    clearTimeout(dropHideTimer);
    dropDepth = 0;
    setDropActive(false);
    // Taken by the vault in the capture phase (a dialog that takes files or pictures, a card): nothing more here.
    if (event.visublyHandled || !dragHasFiles(event)) return;
    // Paths must be read synchronously, before the DataTransfer is cleared.
    const paths = Array.from(event.dataTransfer.files || [])
      .map((file) => (typeof desktop.getPathForFile === "function" ? desktop.getPathForFile(file) : file.path) || "")
      .filter(Boolean);
    handleDroppedPaths(paths).catch(() => showToast("Không mở được mục vừa thả"));
  });
}

async function handleDroppedPaths(paths) {
  if (!paths.length) return;
  // On the vault screen everything dropped goes to the transfer dialog (folders, videos, subtitles).
  if ((state.screen === "vault" || state.screen === "vault-jobs") && typeof vaultOnDrop === "function" && vaultOnDrop(paths)) return;
  const kinds = typeof desktop.fileKinds === "function"
    ? await desktop.fileKinds(paths)
    : paths.map((p) => ({ path: p, kind: pathExtension(p) ? "file" : "folder" }));
  const folders = kinds.filter((k) => k.kind === "folder").map((k) => k.path);
  const files = kinds.filter((k) => k.kind === "file").map((k) => k.path);
  const playable = files.filter((p) => isVideoPath(p) || isSubtitlePath(p));
  const skipped = files.length - playable.length;

  // On the upscale tab a dropped video becomes the video to upscale instead of playing it.
  if (state.screen === "upscale" && typeof upscaleOnDrop === "function") {
    const video = files.find((p) => isVideoPath(p));
    if (video) return upscaleOnDrop(video, files.length + folders.length);
  }

  if (folders.length) {
    await openDroppedFolders(folders);
    if (files.length) showToast(`Đã mở ${folders.length} thư mục; bỏ qua ${files.length} file lẻ`);
    return;
  }
  if (playable.length) {
    enqueueOpenFiles(playable);
    if (skipped) showToast(`Đã bỏ qua ${skipped} file không phải video hoặc phụ đề`);
    return;
  }
  showToast("ViSUBLY chưa mở được loại file này. Hãy thả thư mục, video hoặc file phụ đề.");
}

async function openDroppedFolders(folders) {
  dismissIntro();
  state.folder = { ...emptyFolderState(), path: folders[0], scanning: true };
  setScreen("folder");
  try {
    const result = folders.length > 1 && desktop.scanVideoFolders
      ? await desktop.scanVideoFolders(folders)
      : await desktop.scanVideoFolder(folders[0]);
    applyFolderScan(result);
    if (Array.isArray(result.failed) && result.failed.length) showToast(`Không quét được ${result.failed.length} thư mục`);
    else if (!state.folder.videos.length) showToast("Không tìm thấy video nào trong thư mục này");
  } catch (error) {
    state.folder = { ...state.folder, scanning: false, error: error?.message || "Không quét được thư mục này." };
  }
  render();
}

// ---------- Files opened from Windows (default app / "Open with") ----------
function pathDirName(pathValue) {
  const value = String(pathValue || "");
  const index = Math.max(value.lastIndexOf("\\"), value.lastIndexOf("/"));
  if (index < 0) return "";
  const dir = value.slice(0, index);
  return /^[A-Za-z]:$/.test(dir) ? `${dir}\\` : dir; // "E:" -> "E:\"
}

let openFilesChain = Promise.resolve();

function initOpenFilesBridge() {
  if (typeof desktop.app?.onOpenFiles === "function") {
    desktop.app.onOpenFiles((payload) => enqueueOpenFiles(payload?.paths));
  }
  // Files passed on the command line before the UI existed.
  if (typeof desktop.app?.takeOpenFiles === "function") {
    desktop.app.takeOpenFiles().then(enqueueOpenFiles).catch(() => {});
  }
}

function enqueueOpenFiles(paths) {
  if (!Array.isArray(paths) || !paths.length) return;
  // Serialize so a burst of launches can't interleave half-loaded videos.
  openFilesChain = openFilesChain.then(() => handleOpenFiles(paths)).catch(() => {});
}

async function handleOpenFiles(paths) {
  const videos = paths.filter(isVideoPath);
  const subtitles = paths.filter(isSubtitlePath);
  if (!videos.length && !subtitles.length) return;
  dismissIntro();
  if (videos.length) await openVideosFromSystem(videos);
  if (!subtitles.length) return;
  if (state.player.videoPath) {
    await loadSubtitlePath(subtitles[0]);
  } else {
    state.player.subtitleNotice = "Hãy mở video trước, rồi mở file phụ đề để nạp vào video đó.";
  }
  if (state.screen === "player") render();
  else setScreen("player");
}

async function openVideosFromSystem(videos) {
  const first = videos[0];
  let scan = null;
  if (videos.length > 1) {
    // Several files selected in Explorer: they become the playlist (sorted like the library).
    scan = {
      path: pathDirName(first),
      name: `${videos.length} video đã chọn`,
      videos: videos.map((p) => ({ path: p, name: pathBaseName(p), folder: "" }))
    };
    // Not scanned by main: ask which ones are only on iCloud / OneDrive (their cards must not read them).
    if (desktop.cloud && desktop.cloud.mark) {
      try {
        const marks = await desktop.cloud.mark(videos);
        for (const video of scan.videos) if (marks && marks[video.path]) video.cloud = marks[video.path];
      } catch {
        for (const video of scan.videos) if (/[\\/](iCloudDrive|iCloud Photos|OneDrive(?: - [^\\/]+)?)[\\/]/i.test(video.path)) video.cloud = { provider: "đám mây", only: true, unknown: true };
      }
    }
  } else {
    try {
      // Only this folder (not subfolders) so prev/next work without walking a whole drive.
      scan = await desktop.scanVideoFolder(pathDirName(first), { recursive: false });
    } catch {
      scan = null;
    }
  }
  if (scan && Array.isArray(scan.videos) && scan.videos.length) {
    applyFolderScan(scan);
    const index = videos.length > 1 ? 0 : state.folder.videos.findIndex((video) => sameLocalPath(video.path, first));
    if (index >= 0) return openFolderVideo(index, first);
  }
  const token = await loadVideoPath(first, { folderContext: null });
  if (token !== state.player.sourceToken) return;
  state.player.playing = true;
  return state.screen === "player" ? render() : setScreen("player");
}

function stepFolderVideo(delta) {
  const index = currentFolderVideoIndex();
  if (index < 0) return;
  const next = index + delta;
  if (next < 0 || next >= state.folder.videos.length) return;
  return openFolderVideo(next);
}

async function openVideoExternally() {
  if (state.player.vault) return;
  const videoPath = state.player.videoPath;
  if (!videoPath || typeof desktop.openInSystemPlayer !== "function") return;
  document.getElementById("mainPlayerVideo")?.pause();
  try {
    const result = await desktop.openInSystemPlayer(videoPath);
    if (result?.ok === false) throw new Error(result.error || "");
  } catch (error) {
    state.player.mediaError = {
      kind: "error",
      title: "Không mở được trình phát hệ thống",
      detail: error?.message || "Windows chưa có ứng dụng nào mở được loại file này.",
      technical: ""
    };
    render();
  }
}

function loadPlayerPrefs() {
  try {
    const prefs = JSON.parse(window.localStorage.getItem(playerPrefsKey) || "null");
    if (!prefs || typeof prefs !== "object") return;
    const volume = Number(prefs.volume);
    if (Number.isFinite(volume)) state.player.volume = Math.min(2, Math.max(0, volume));
    const lastVolume = Number(prefs.lastVolume);
    if (Number.isFinite(lastVolume) && lastVolume > 0) state.player.lastVolume = Math.min(2, lastVolume);
    state.player.muted = Boolean(prefs.muted);
    if (typeof prefs.theater === "boolean") state.player.theater = prefs.theater;
    if (typeof prefs.subtitleOn === "boolean") state.player.subtitleOn = prefs.subtitleOn;
    if (typeof prefs.panelOpen === "boolean") state.player.panelOpen = prefs.panelOpen;
    if (typeof prefs.autoNext === "boolean") state.player.autoNext = prefs.autoNext;
    const st = prefs.style && typeof prefs.style === "object" ? prefs.style : {};
    const size = Number(st.fontSize);
    if (Number.isFinite(size)) state.player.style.fontSize = Math.min(40, Math.max(14, Math.round(size)));
    const bottom = Number(st.bottom);
    if (Number.isFinite(bottom)) state.player.style.bottom = Math.min(150, Math.max(24, Math.round(bottom)));
    if (typeof st.background === "boolean") state.player.style.background = st.background;
    if (typeof st.outline === "boolean") state.player.style.outline = st.outline;
  } catch {
    // Preferences are a convenience; defaults are fine.
  }
}

function savePlayerPrefs() {
  try {
    window.localStorage.setItem(playerPrefsKey, JSON.stringify({
      volume: state.player.volume,
      lastVolume: state.player.lastVolume,
      muted: state.player.muted,
      theater: state.player.theater,
      subtitleOn: state.player.subtitleOn,
      panelOpen: state.player.panelOpen !== false,
      autoNext: state.player.autoNext !== false,
      style: { ...state.player.style }
    }));
  } catch {
    // Storage may be unavailable.
  }
}

function attachFolderThumbs() {
  const thumbs = [...document.querySelectorAll("[data-folder-thumb]")];
  const observer = "IntersectionObserver" in window
    ? new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const video = entry.target;
          observer.unobserve(video);
          queueFolderThumb(video);
        }
      }, {
        root: document.querySelector(".folder-screen"),
        rootMargin: "260px 0px",
        threshold: 0.01
      })
    : null;

  thumbs.forEach((video) => {
    const holder = video.closest(".folder-thumb");
    if (!holder) return;

    video.addEventListener("loadedmetadata", () => {
      const duration = Number(video.duration || 0);
      updateFolderResolution(video);
      if (!Number.isFinite(duration) || duration <= 0) return;
      try {
        video.currentTime = Math.min(4, Math.max(0.2, duration * 0.08));
      } catch {
        // Some codecs expose metadata but do not allow seeking before playback.
      }
    }, { once: true });

    video.addEventListener("loadeddata", () => {
      holder.classList.add("loaded");
      completeFolderThumb(video);
    }, { once: true });

    video.addEventListener("error", () => {
      holder.classList.add("broken");
      completeFolderThumb(video);
    }, { once: true });

    if (observer) observer.observe(video);
    else queueFolderThumb(video);
  });
}

function queueFolderThumb(video) {
  if (video.src || !video.dataset.src || video.dataset.queued === "true") return;
  video.dataset.queued = "true";
  folderThumbQueue.push(video);
  pumpFolderThumbQueue();
}

function pumpFolderThumbQueue() {
  if (state.screen !== "folder") return;
  while (folderThumbActive < maxFolderThumbLoads && folderThumbQueue.length) {
    const video = folderThumbQueue.shift();
    if (!video || video.src || !video.dataset.src) continue;
    folderThumbActive += 1;
    loadFolderThumb(video);
  }
}

function loadFolderThumb(video) {
  if (video.src || !video.dataset.src) return;
  video.src = video.dataset.src;
  video.load();
  window.setTimeout(() => completeFolderThumb(video), 1800);
}

function completeFolderThumb(video) {
  if (video.dataset.done === "true") return;
  video.dataset.done = "true";
  folderThumbActive = Math.max(0, folderThumbActive - 1);
  pumpFolderThumbQueue();
}

function updateFolderResolution(video) {
  const width = Number(video.videoWidth || 0);
  const height = Number(video.videoHeight || 0);
  const label = resolutionLabelFromSize(width, height);
  if (!label) return;

  const index = Number(video.dataset.videoIndex);
  if (Number.isInteger(index) && state.folder.videos[index]) {
    state.folder.videos[index].width = width;
    state.folder.videos[index].height = height;
    state.folder.videos[index].resolutionLabel = label;
  }

  const tag = document.querySelector(`[data-folder-resolution="${index}"]`);
  if (tag) tag.textContent = label;
}

function updateScrubberPreview(scrubber, clientX) {
  if (!state.player.duration) return;
  const rect = scrubber.getBoundingClientRect();
  if (!rect.width) return;
  const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  const previewTime = ratio * state.player.duration;
  const tooltip = scrubber.querySelector("[data-player-scrubber-tooltip]");
  scrubber.style.setProperty("--hover-x", `${ratio * 100}%`);
  scrubber.classList.add("previewing");
  if (tooltip) tooltip.textContent = formatHoverClock(previewTime);
  // The picture at that second and the subtitle line there (seek-preview.js).
  if (typeof seekPreviewShow === "function") seekPreviewShow(scrubber, previewTime);
}

function updatePlayerUi() {
  const p = state.player;
  const hasTrack = hasRealSubtitleTrack();
  const text = hasTrack ? activeSubtitleText(p.currentTime) : "";
  const subtitleBox = document.querySelector(".visubly-subtitle");
  if (subtitleBox) subtitleBox.classList.toggle("is-empty", !text);

  const subtitle = document.querySelector(".main-subtitle-text");
  if (subtitle && subtitle.textContent !== text) subtitle.textContent = text;

  const time = document.querySelector(".player-time");
  if (time) time.textContent = `${formatClock(p.currentTime)} / ${formatClock(p.duration)}`;

  const progress = p.duration ? Math.min(100, Math.max(0, (p.currentTime / p.duration) * 100)) : 0;
  const fill = document.querySelector("[data-player-scrubber-fill]");
  if (fill) fill.style.width = `${progress}%`;

  const scrubber = document.querySelector("[data-player-scrubber]");
  if (scrubber) {
    scrubber.setAttribute("aria-valuemax", String(Math.round(p.duration || 0)));
    scrubber.setAttribute("aria-valuenow", String(Math.round(p.currentTime || 0)));
    scrubber.setAttribute("aria-valuetext", `${formatClock(p.currentTime)} trên ${formatClock(p.duration)}`);
  }

  const cueIndex = hasTrack ? p.cues.findIndex((cue) => isCueActive(cue, p.currentTime)) : -1;
  if (cueIndex !== p.activeCueIndex) {
    p.activeCueIndex = cueIndex;
    document.querySelectorAll(".transcript-line.active").forEach((line) => line.classList.remove("active"));
    const activeLine = cueIndex >= 0 ? document.querySelector(`.transcript-line[data-cue-index="${cueIndex}"]`) : null;
    if (activeLine) {
      activeLine.classList.add("active");
      // Scroll the transcript panel only, never the page.
      scrollChildIntoContainer(activeLine.closest(".player-transcript"), activeLine, "smooth");
    }
  }

  const playButton = document.querySelector('[data-action="toggle-player"]');
  const playState = p.playing ? "playing" : "paused";
  if (playButton && playButton.dataset.state !== playState) {
    const label = p.playing ? "Tạm dừng (Space)" : "Phát (Space)";
    playButton.dataset.state = playState;
    playButton.innerHTML = icon(p.playing ? "pause" : "play");
    playButton.title = label;
    playButton.setAttribute("aria-label", label);
  }

  const muteButton = document.querySelector('[data-action="toggle-mute"]');
  const muteState = p.muted ? "muted" : "sound";
  if (muteButton && muteButton.dataset.state !== muteState) {
    const label = p.muted ? "Bật tiếng (M)" : "Tắt tiếng (M)";
    muteButton.dataset.state = muteState;
    muteButton.innerHTML = icon(p.muted ? "volumeOff" : "volume");
    muteButton.title = label;
    muteButton.setAttribute("aria-label", label);
    muteButton.setAttribute("aria-pressed", p.muted ? "true" : "false");
    muteButton.classList.toggle("danger", p.muted);
  }

  const volumeMax = typeof playerVolumeMax === "function" ? playerVolumeMax() : 1;
  const visibleVolume = p.muted ? 0 : Math.min(volumeMax, p.volume);
  const volumeSlider = document.querySelector("[data-volume-slider]");
  if (volumeSlider) {
    if (Number(volumeSlider.max) !== volumeMax) volumeSlider.max = String(volumeMax);
    if (document.activeElement !== volumeSlider || Number(volumeSlider.value) !== visibleVolume) volumeSlider.value = String(visibleVolume);
    volumeSlider.style.setProperty("--volume-level", `${(visibleVolume / volumeMax) * 100}%`);
    volumeSlider.setAttribute("aria-valuetext", `${Math.round(visibleVolume * 100)}%`);
  }

  const volumeValue = document.querySelector(".volume-value");
  if (volumeValue) volumeValue.textContent = `${Math.round(visibleVolume * 100)}%`;
}

function toggleMainPlayer() {
  const video = document.getElementById("mainPlayerVideo");
  if (!video || state.player.mediaError?.kind === "error") return;
  if (video.paused || video.ended) {
    video.play().catch(() => {
      state.player.playing = false;
      updatePlayerUi();
    });
  } else {
    video.pause();
  }
}

function toggleMainMute() {
  const video = document.getElementById("mainPlayerVideo");
  if (!video) return;
  if (video.muted || video.volume === 0) {
    const back = state.player.lastVolume || 0.8;
    state.player.volume = back;
    video.volume = Math.min(1, back);
    video.muted = false;
  } else {
    video.muted = true;
  }
  state.player.muted = video.muted;
  state.player.volume = volumeFromVideo(video);
  if (typeof audioVolumeChanged === "function") audioVolumeChanged();
  savePlayerPrefs();
  updatePlayerUi();
}

// The element's volume stops at 1; above that (200 % boost, audio.js) the extra part is a gain in the sound chain.
function volumeFromVideo(video) {
  return video.volume >= 0.999 && state.player.volume > 1 ? state.player.volume : video.volume;
}

function setMainPlayerVolume(value) {
  const video = document.getElementById("mainPlayerVideo");
  if (!video) return;
  const max = typeof playerVolumeMax === "function" ? playerVolumeMax() : 1;
  const nextVolume = Math.min(max, Math.max(0, Math.round((Number(value) || 0) * 100) / 100));
  state.player.volume = nextVolume;
  video.volume = Math.min(1, nextVolume);
  video.muted = nextVolume === 0;
  state.player.muted = video.muted;
  if (nextVolume > 0) state.player.lastVolume = nextVolume;
  if (typeof audioVolumeChanged === "function") audioVolumeChanged();
  savePlayerPrefs();
  updatePlayerUi();
  showPlayerControls();
}

function adjustMainPlayerVolume(delta) {
  const currentVolume = state.player.muted ? 0 : state.player.volume;
  setMainPlayerVolume(currentVolume + delta);
}

function suspendMainPlayerForNavigation() {
  const video = document.getElementById("mainPlayerVideo");
  state.player.lastSuspendedAt = Date.now();
  state.player.playing = false;
  clearPlayerControlsTimer();
  playerControlsHidden = false;
  if (!video) return;

  state.player.currentTime = video.currentTime || state.player.currentTime || 0;
  state.player.duration = Number.isFinite(video.duration) ? video.duration : state.player.duration;
  state.player.muted = video.muted || video.volume === 0;
  state.player.volume = volumeFromVideo(video);
  if (video.volume > 0) state.player.lastVolume = state.player.volume;

  try {
    video.pause();
  } catch {
    // Best-effort pause before replacing the screen.
  }
}

function togglePlayerPanel() {
  if (state.screen !== "player" || getFullscreenElement()) return;
  if (playerIsNarrow()) {
    state.player.panelDrawer = !state.player.panelDrawer; // narrow window: a drawer for now, the saved choice is untouched
  } else {
    state.player.panelOpen = state.player.panelOpen === false;
    savePlayerPrefs();
  }
  render();
}

function toggleTheaterMode() {
  if (state.screen !== "player" || !state.player.videoUrl) return;
  // Theater is the layout underneath fullscreen; change it after leaving fullscreen.
  if (getFullscreenElement()) return;
  state.player.theater = !state.player.theater;
  savePlayerPrefs(); // remembered for the next video, from the library or Kho riêng, and the next launch
  render();
  showPlayerControls();
}

async function togglePlayerFullscreen() {
  if (state.screen !== "player" || !state.player.videoUrl) return;
  if (getFullscreenElement()) {
    try {
      await exitDocumentFullscreen();
    } catch {
      syncFullscreenState();
    }
    return;
  }

  // Only the video stage (picture + subtitles + overlay bar) goes fullscreen.
  const stage = document.querySelector("[data-player-stage]");
  if (!stage) return;
  try {
    await requestElementFullscreen(stage);
  } catch {
    syncFullscreenState();
  }
}

function getFullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || document.msFullscreenElement || null;
}

function isDocumentFullscreen() {
  return Boolean(getFullscreenElement());
}

function isPlayerStageFullscreen() {
  const element = getFullscreenElement();
  return Boolean(element && element.isConnected && element.matches?.("[data-player-stage]"));
}

function requestElementFullscreen(element) {
  if (element.requestFullscreen) return Promise.resolve(element.requestFullscreen({ navigationUI: "hide" }));
  const request = element.webkitRequestFullscreen || element.msRequestFullscreen;
  if (!request) return Promise.resolve();
  return Promise.resolve(request.call(element));
}

function exitDocumentFullscreen() {
  const exit = document.exitFullscreen || document.webkitExitFullscreen || document.msExitFullscreen;
  if (!exit || !getFullscreenElement()) return Promise.resolve();
  return Promise.resolve(exit.call(document));
}

// Runs for every fullscreen enter/exit (button, F, double click, Esc, F11).
function syncFullscreenState() {
  state.player.fullscreen = isPlayerStageFullscreen();
  if (state.screen !== "player") return;
  // Entering: render() patches the fullscreen stage in place (overlay classes, exit icon).
  // Leaving: full render back to the window/theater layout, reusing the same <video>.
  render();
  showPlayerControls();
}

function showPlayerControls() {
  playerControlsHidden = false;
  document.querySelector("[data-player-stage]")?.classList.remove("is-controls-idle");
  schedulePlayerControlsHide();
}

function schedulePlayerControlsHide() {
  clearPlayerControlsTimer();
  const stage = document.querySelector("[data-player-stage]");
  if (!stage || !stage.classList.contains("is-overlay") || !state.player.playing) return;
  playerControlsIdleTimer = window.setTimeout(hidePlayerControlsWhenIdle, playerControlsIdleMs);
}

function hidePlayerControlsWhenIdle() {
  playerControlsIdleTimer = null;
  const stage = document.querySelector("[data-player-stage]");
  if (!stage || !stage.classList.contains("is-overlay") || !state.player.playing) return;
  if (playerControlsPinned(stage)) {
    schedulePlayerControlsHide();
    return;
  }
  hidePlayerControls(stage);
}

function hidePlayerControls(stage) {
  clearPlayerControlsTimer();
  playerControlsHidden = true;
  stage.classList.add("is-controls-idle");
}

// The overlay bar stays up while scrubbing, hovering the bar/playlist, showing an
// error, or while a control has keyboard focus.
function playerControlsPinned(stage) {
  if (playerScrubbing) return true;
  if (typeof audioPopOpen === "function" && audioPopOpen()) return true;
  if (stage.querySelector(".player-console:hover, .player-folder-rail:hover, .player-error")) return true;
  const active = document.activeElement;
  return Boolean(playerKeyboardModality && active && stage.contains(active) && active.closest(".player-console, .player-folder-rail"));
}

function syncPlayerControlsVisibility() {
  const stage = document.querySelector("[data-player-stage]");
  if (!stage || !stage.classList.contains("is-overlay")) {
    clearPlayerControlsTimer();
    playerControlsHidden = false;
    return;
  }
  if (!playerControlsHidden) schedulePlayerControlsHide();
}

function clearPlayerControlsTimer() {
  if (!playerControlsIdleTimer) return;
  window.clearTimeout(playerControlsIdleTimer);
  playerControlsIdleTimer = null;
}

function seekMainPlayer(seconds) {
  const video = document.getElementById("mainPlayerVideo");
  const duration = state.player.duration || (video && Number.isFinite(video.duration) ? video.duration : 0);
  let target = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  if (duration) target = Math.min(target, duration);
  state.player.currentTime = target;
  if (video) {
    video.currentTime = target;
    updatePlayerUi();
  } else {
    render();
  }
}

function seekMainPlayerBy(delta) {
  const video = document.getElementById("mainPlayerVideo");
  const now = video && video.readyState > 0 ? video.currentTime : state.player.currentTime;
  seekMainPlayer(now + delta);
}

function emptyFolderState() {
  return {
    path: "",
    paths: [],
    name: "",
    videos: [],
    visibleLimit: folderPageSize,
    scanning: false,
    error: "",
    scannedAt: "",
    skippedFolders: 0,
    truncated: false,
    pendingScrollPath: ""
  };
}

async function chooseVideoFolder() {
  state.folder = { ...state.folder, scanning: true, error: "" };
  render();

  try {
    const result = await desktop.selectVideoFolder();
    if (!result) {
      state.folder = { ...state.folder, scanning: false };
      render();
      return;
    }
    applyFolderScan(result);
  } catch (error) {
    state.folder = { ...state.folder, scanning: false, error: error?.message || "Không quét được thư mục này." };
  }

  render();
}

async function rescanVideoFolder() {
  if (!state.folder.path) return chooseVideoFolder();
  state.folder = { ...state.folder, scanning: true, error: "" };
  render();

  try {
    const roots = Array.isArray(state.folder.paths) ? state.folder.paths : [];
    const result = roots.length > 1 && desktop.scanVideoFolders
      ? await desktop.scanVideoFolders(roots)
      : await desktop.scanVideoFolder(state.folder.path);
    applyFolderScan(result);
  } catch (error) {
    state.folder = { ...state.folder, scanning: false, error: error?.message || "Không quét lại được thư mục này." };
  }

  render();
}

function extractVideoPrefix(name) {
  const base = name.replace(/\.[^.]+$/, '');
  const match = base.match(/^(.*?)[-_\s]*\d+.*$/);
  if (match && match[1].length >= 3) {
    return match[1].trim().toUpperCase();
  }
  return null;
}

function applyFolderScan(result = {}) {
  let videos = Array.isArray(result.videos) ? result.videos : [];
  
  videos.forEach(v => {
    v.folderName = v.folder || "Thư mục này";
    v.prefixRaw = extractVideoPrefix(v.name || pathBaseName(v.path));
  });

  const prefixCounts = {};
  videos.forEach(v => {
    if (v.prefixRaw) {
      const key = v.folderName + "::" + v.prefixRaw;
      prefixCounts[key] = (prefixCounts[key] || 0) + 1;
    }
  });

  videos.forEach(v => {
    if (v.prefixRaw) {
      const key = v.folderName + "::" + v.prefixRaw;
      v.prefixName = prefixCounts[key] >= 2 ? v.prefixRaw : null;
    } else {
      v.prefixName = null;
    }
    v.groupName = v.prefixName || "Other";
  });

  videos.sort((a, b) => {
    if (a.folderName !== b.folderName) return a.folderName.localeCompare(b.folderName);
    
    if (a.groupName !== b.groupName) {
      if (a.groupName === "Other") return 1;
      if (b.groupName === "Other") return -1;
      return a.groupName.localeCompare(b.groupName);
    }
    
    const nameA = a.name || "";
    const nameB = b.name || "";
    return nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
  });

  state.folder = {
    path: String(result.path || ""),
    // Roots of a merged library (several dropped folders); rescan scans them all again.
    paths: Array.isArray(result.paths) && result.paths.length ? result.paths.map(String) : (result.path ? [String(result.path)] : []),
    name: String(result.name || pathBaseName(result.path) || result.path || ""),
    videos: videos,
    visibleLimit: folderPageSize,
    renderReady: true,
    scanning: false,
    error: "",
    scannedAt: String(result.scannedAt || new Date().toISOString()),
    skippedFolders: Number(result.skippedFolders || 0),
    truncated: Boolean(result.truncated)
  };
}

// ---------- Videos only on iCloud Drive / OneDrive ----------
// Opening one makes the sync app download the whole file while the player waits blind (iCloud never streams), so
// every way into the player (Thư viện, Mở bằng, kéo thả, Xem tiếp, video kế) asks here first: size, about how long,
// free space on its drive. The download runs in main (cloud-files.js) with a cancel button; then the video plays.
const cloudAsk = { open: false, path: "", name: "", info: null, phase: "ask", startedAt: 0, error: "", cancelling: false, resolve: null, ticker: 0 };

/** true: the file is on this PC (or not a cloud file); false: the user said no, or another ask is open. */
async function ensureVideoLocal(pathValue, options = {}) {
  if (!pathValue || !desktop.cloud || !desktop.cloud.info) return true;
  let info = null;
  try {
    info = await desktop.cloud.info(pathValue);
  } catch {
    return true; // could not ask: open it as before
  }
  if (!info || !info.cloud || !info.cloudOnly) return true;
  if (cloudAsk.open) return false;
  return new Promise((resolve) => {
    Object.assign(cloudAsk, { open: true, path: pathValue, name: displayNameWithExtension(options.displayName, pathBaseName(pathValue)), info, phase: "ask", startedAt: 0, error: "", cancelling: false, resolve });
    if (state.intro && typeof dismissIntro === "function") dismissIntro();
    render();
    if (info.downloading) startCloudDownload(); // already on its way (asked again): wait for it
  });
}

function cloudDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${Math.max(1, s)} giây`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} phút` : `${Math.floor(m / 60)} giờ ${m % 60 ? `${m % 60} phút` : ""}`.trim();
}

function cloudElapsedText() {
  const s = cloudAsk.startedAt ? Math.floor((Date.now() - cloudAsk.startedAt) / 1000) : 0;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function renderCloudDialog() {
  if (!cloudAsk.open) return "";
  const info = cloudAsk.info || {};
  const provider = info.provider || "đám mây";
  const drive = info.drive || "";
  const phase = cloudAsk.phase;
  const eta = cloudDuration(info.estimateSec);
  const noSpace = info.enoughSpace === false;
  let body;
  if (phase === "downloading") {
    body = `
      <div class="cloud-progress" role="status">
        <span class="spinner" aria-hidden="true"></span>
        <div class="cloud-progress-text">
          <strong>${cloudAsk.cancelling ? "Đang huỷ…" : `Đang tải từ ${escapeHtml(provider)}…`}</strong>
          <span class="muted">Đã chờ <span class="mono" data-cloud-elapsed>${cloudElapsedText()}</span> · ước tính khoảng ${escapeHtml(eta)}</span>
        </div>
      </div>
      <p class="cloud-hint muted">${escapeHtml(provider)} chưa cho biết đã tải được bao nhiêu: video chỉ vào máy khi đã tải xong cả file. Tải xong, video tự phát.</p>`;
  } else {
    body = `
      <p class="cloud-text">Video này chỉ nằm trên ${escapeHtml(provider)}. Muốn xem, ViSUBLY phải tải cả file về máy trước (khoảng ${escapeHtml(eta)}). Xem xong, video vẫn ở trên máy cho tới khi ${escapeHtml(provider)} dọn bớt.</p>
      ${noSpace
        ? `<div class="note is-danger" role="alert"><strong>Ổ ${escapeHtml(drive)} không đủ chỗ.</strong> Còn ${escapeHtml(formatBytes(info.free))} trống, cần khoảng ${escapeHtml(formatBytes(info.need))} trong lúc tải (${escapeHtml(provider)} giữ thêm một bản tạm). Dọn bớt ổ ${escapeHtml(drive)} rồi thử lại.</div>`
        : info.free != null ? `<p class="cloud-space muted">Ổ ${escapeHtml(drive)} còn ${escapeHtml(formatBytes(info.free))} trống · cần khoảng ${escapeHtml(formatBytes(info.need))} trong lúc tải.</p>` : ""}
      ${phase === "error" ? `<div class="inline-error" role="alert">${escapeHtml(cloudAsk.error || "Không tải được video.")}</div>` : ""}`;
  }
  const actions = phase === "downloading"
    ? `<button type="button" class="btn secondary" data-cloud="cancel" ${cloudAsk.cancelling ? "disabled" : ""}>Huỷ tải</button>`
    : `
      <button type="button" class="btn ghost" data-cloud="close">Bỏ qua</button>
      <button type="button" class="btn primary" data-cloud="download" ${noSpace ? "disabled" : ""}>${icon("download", { size: 16 })}<span>${phase === "error" ? "Thử lại" : "Tải về và xem"}</span></button>`;
  return `
    <div class="dialog-overlay">
      <section class="dialog cloud-dialog" role="dialog" aria-modal="true" aria-labelledby="cloudTitle" data-cloud-dialog>
        <div class="dialog-head">
          <div class="dialog-titles">
            <div class="dialog-tags"><span class="tag-accent">${escapeHtml(provider.toUpperCase())}</span></div>
            <h2 id="cloudTitle" class="dialog-title">Video này chưa có trên máy</h2>
          </div>
          <button type="button" class="icon-btn filled" data-cloud="${phase === "downloading" ? "cancel" : "close"}" aria-label="${phase === "downloading" ? "Huỷ tải" : "Đóng"}" title="${phase === "downloading" ? "Huỷ tải (Esc)" : "Đóng (Esc)"}" ${cloudAsk.cancelling ? "disabled" : ""}>${icon("x", { size: 16 })}</button>
        </div>
        <div class="source-card">
          <span class="thumb source-thumb cloud-thumb">${icon("cloud", { size: 20 })}</span>
          <div class="source-text">
            <strong title="${escapeAttr(cloudAsk.name)}">${escapeHtml(cloudAsk.name)}</strong>
            <span>${escapeHtml([provider, info.size ? formatBytes(info.size) : ""].filter(Boolean).join(" · "))}</span>
          </div>
        </div>
        ${body}
        <div class="dialog-actions">${actions}</div>
      </section>
    </div>`;
}

function cloudModalKey() {
  return cloudAsk.open ? `cloud:${cloudAsk.phase}:${cloudAsk.cancelling ? 1 : 0}` : "";
}

async function startCloudDownload() {
  const target = cloudAsk.path;
  Object.assign(cloudAsk, { phase: "downloading", startedAt: Date.now(), error: "", cancelling: false });
  clearInterval(cloudAsk.ticker);
  // The elapsed time is written in place: a render per second would redraw the screen behind the dialog.
  cloudAsk.ticker = setInterval(() => {
    const el = document.querySelector("[data-cloud-elapsed]");
    if (el) el.textContent = cloudElapsedText();
  }, 1000);
  render();
  let result;
  try {
    result = await desktop.cloud.download(target);
  } catch (error) {
    result = { ok: false, error: (error && error.message) || "" };
  }
  if (!cloudAsk.open || cloudAsk.path !== target) return;
  clearInterval(cloudAsk.ticker);
  if (result && result.ok) return finishCloudAsk(true);
  if (result && result.cancelled) return finishCloudAsk(false);
  cloudAsk.phase = "error";
  cloudAsk.cancelling = false;
  cloudAsk.error = (result && result.code === "disk-full")
    ? "Ổ không đủ chỗ trống để tải video này về."
    : `Không tải được video từ ${(cloudAsk.info && cloudAsk.info.provider) || "đám mây"}. Kiểm tra mạng và ứng dụng ${(cloudAsk.info && cloudAsk.info.provider) || "đồng bộ"} rồi thử lại.`;
  // Free space may have changed: ask again so the dialog shows what is true now.
  try {
    const info = await desktop.cloud.info(target);
    if (info && cloudAsk.open && cloudAsk.path === target) {
      if (!info.cloudOnly) return finishCloudAsk(true);
      cloudAsk.info = info;
    }
  } catch {
    // keep the old numbers
  }
  render();
}

function finishCloudAsk(ok) {
  const { resolve, path: target } = cloudAsk;
  clearInterval(cloudAsk.ticker);
  Object.assign(cloudAsk, { open: false, path: "", name: "", info: null, phase: "ask", startedAt: 0, error: "", cancelling: false, resolve: null, ticker: 0 });
  // Downloaded: the Thư viện card can show its picture now.
  if (ok) for (const video of state.folder.videos || []) if (video.cloud && sameLocalPath(video.path, target)) video.cloud = { ...video.cloud, only: false };
  render();
  if (resolve) resolve(ok);
}

function closeCloudDialog() {
  if (!cloudAsk.open) return undefined;
  if (cloudAsk.phase === "downloading") {
    if (cloudAsk.cancelling) return undefined;
    cloudAsk.cancelling = true;
    render();
    // startCloudDownload ends the dialog when main says the download stopped.
    Promise.resolve(desktop.cloud.cancel(cloudAsk.path)).then((stopped) => { if (!stopped && cloudAsk.cancelling) finishCloudAsk(false); }).catch(() => finishCloudAsk(false));
    return undefined;
  }
  return finishCloudAsk(false);
}

document.addEventListener("click", (event) => {
  const el = event.target.closest("[data-cloud]");
  if (!el || el.disabled) return;
  const what = el.dataset.cloud;
  if (what === "download") startCloudDownload();
  else if (what === "close" || what === "cancel") closeCloudDialog();
});

/** Returns the player's new source token, or -1 when the video did not open (a cloud file the user did not fetch). */
async function loadVideoPath(pathValue, options = {}) {
  if (!pathValue) return state.player.sourceToken;
  if (!(await ensureVideoLocal(pathValue, options))) return -1;
  const sourceToken = setVideoPath(pathValue, options);
  try {
    const url = await desktop.toFileUrl(pathValue);
    if (sourceToken !== state.player.sourceToken) return sourceToken;
    if (url) state.player.videoUrl = url;
  } catch {
    if (sourceToken !== state.player.sourceToken) return sourceToken;
    state.player.videoUrl = localPathToFileUrl(pathValue);
  }

  if (desktop.watch?.get && state.settings?.saveResume !== false) {
    try {
      const saved = await desktop.watch.get(pathValue);
      if (sourceToken !== state.player.sourceToken) return sourceToken;
      if (saved && saved.position > 5 && !state.player.resumeAt) state.player.resumeAt = saved.position;
    } catch {
      // No shared position: start from the beginning.
    }
  }

  if (options.subtitlePath && await loadSubtitlePath(options.subtitlePath, sourceToken)) return sourceToken;

  try {
    const matchingSubtitle = await desktop.findMatchingSubtitle(pathValue);
    if (sourceToken !== state.player.sourceToken) return sourceToken;
    if (matchingSubtitle) await loadSubtitlePath(matchingSubtitle, sourceToken);
  } catch {
    // No sidecar subtitle: the video simply plays without captions (never demo text).
  }
  return sourceToken;
}

async function loadSubtitlePath(pathValue, sourceToken = state.player.sourceToken) {
  if (!pathValue) return false;
  let text = "";
  try {
    text = await desktop.readSubtitleText(pathValue);
  } catch {
    text = "";
  }
  if (sourceToken !== state.player.sourceToken) return false;
  const cues = parseSrt(text);
  if (!cues.length) {
    // Keep whatever track is already loaded and tell the user why nothing changed.
    state.player.subtitleNotice = `Không đọc được câu phụ đề nào từ ${pathBaseName(pathValue)}. Hãy kiểm tra đó là file SRT hoặc WebVTT hợp lệ.`;
    return false;
  }
  state.player.srtPath = pathValue;
  state.player.cues = cues;
  state.player.subtitleNotice = "";
  state.player.activeCueIndex = -1;
  // Do not touch currentTime: loading captions mid-video must not restart playback.
  return true;
}

function setVideoPath(pathValue, options = {}) {
  state.player.sourceToken += 1;
  const currentVideo = document.getElementById("mainPlayerVideo");
  if (currentVideo) {
    currentVideo.pause();
    currentVideo.removeAttribute("src");
    currentVideo.load();
  }

  const parts = pathValue.split(/[\\/]/);
  const fileName = parts[parts.length - 1] || "video.mkv";
  const displayFileName = displayNameWithExtension(options.displayName, fileName);
  if (state.player.vault && typeof vaultOnPlayerReplaced === "function") vaultOnPlayerReplaced();
  state.player.vault = null;
  state.player.videoPath = pathValue;
  state.player.displayName = displayFileName;
  state.player.videoUrl = localPathToFileUrl(pathValue);
  state.player.currentTime = 0;
  state.player.resumeAt = 0;
  state.player.duration = 0;
  state.player.playing = false;
  state.player.activeCueIndex = -1;
  // Drop the previous video's captions/errors so they never flash over the new file.
  state.player.srtPath = "";
  state.player.cues = [];
  state.player.subtitleNotice = "";
  state.player.mediaError = null;
  state.player.folderContext = options.folderContext || null;
  return state.player.sourceToken;
}

function hasRealSubtitleTrack() {
  return Boolean(state.player.srtPath && state.player.cues.length);
}

function isCueActive(cue, seconds) {
  const time = Number(seconds) || 0;
  return time >= cue.start && time < cue.end;
}

function activeSubtitleText(seconds) {
  if (!state.player.subtitleOn) return "";
  // Overlapping cues (two speakers, signs + dialogue) are shown together.
  return findActiveCues(seconds).map((cue) => cue.text).join("\n");
}

function findActiveCues(seconds) {
  return state.player.cues.filter((cue) => isCueActive(cue, seconds));
}

// Line-based SRT/WebVTT parser: tolerates a BOM, CRLF/CR line endings, whitespace-only
// "blank" lines, missing index lines, missing blank lines between cues, VTT headers,
// NOTE/STYLE blocks, cue settings and inline markup.
function parseSrt(text) {
  const lines = String(text || "")
    .replace(/^\uFEFF/, "")
    .replace(/\u0000/g, "")
    .split(/\r\n|\r|\n/);
  const cues = [];
  let current = null;
  let closed = false;

  const finish = () => {
    if (!current) return;
    const cueText = cleanCueText(current.lines.join("\n"));
    if (cueText && current.end > current.start) cues.push({ start: current.start, end: current.end, text: cueText });
    current = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const timing = parseCueTiming(line);
    if (timing) {
      // No blank line before this cue: the previous text's last line is its index.
      if (current && !closed && /^\d+$/.test(current.lines[current.lines.length - 1] || "")) current.lines.pop();
      finish();
      current = { ...timing, lines: [] };
      closed = false;
      continue;
    }
    if (!current || closed) continue;
    if (!line) {
      if (current.lines.length) closed = true;
      continue;
    }
    current.lines.push(line);
  }
  finish();
  return cues.sort((a, b) => a.start - b.start || a.end - b.end);
}

function parseCueTiming(line) {
  if (!line.includes("-->")) return null;
  const [left, right = ""] = line.split("-->");
  const start = parseSrtTime(left.trim().split(/\s+/).pop());
  const end = parseSrtTime(right.trim().split(/\s+/)[0]);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { start, end };
}

function cleanCueText(text) {
  return String(text || "")
    .replace(/\{\\[^}]*\}/g, "")
    .replace(/<[^>]*>/g, "")
    .replace(/\\N/g, "\n")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lrm;|&rlm;/gi, "")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

function parseSrtTime(value) {
  const match = String(value || "").trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[,.](\d{1,3}))?$/);
  if (!match) return Number.NaN;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  const millis = Number((match[4] || "0").padEnd(3, "0"));
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

function formatClock(seconds) {
  const value = Math.max(0, Number(seconds) || 0);
  const total = Math.floor(value);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours) return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

function formatHoverClock(seconds) {
  return formatClock(seconds);
}

function resolutionLabelFromSize(width, height) {
  const w = Number(width || 0);
  const h = Number(height || 0);
  if (!w || !h) return "";
  const edge = Math.min(w, h);
  if (edge >= 2160) return "2160p";
  if (edge >= 1440) return "1440p";
  if (edge >= 1080) return "1080p";
  if (edge >= 720) return "720p";
  if (edge >= 480) return "480p";
  if (edge >= 360) return "360p";
  return `${Math.round(edge)}p`;
}

function inferResolutionFromName(value) {
  const match = String(value || "").match(/(?:^|[^0-9])([248]80|360|540|720|1080|1440|2160|4320)p(?:[^0-9]|$)/i);
  return match ? `${match[1]}p` : "";
}

function hasFolderVideoSubtitle(video = {}) {
  return Boolean(
    video.hasSubtitle ||
    video.subtitlePath ||
    video.subtitleName ||
    hasSubbedVideoMarker(video.name || video.path)
  );
}

function hasSubbedVideoMarker(value) {
  const stem = pathBaseName(value).replace(/\.[^.]+$/, "");
  return /(?:^|[-_.\s])vs(?:$|[-_.\s])/i.test(stem);
}

// "~1.1 GB" / "~640 MB": an estimate, so fewer digits than formatBytes.
function formatApproxBytes(bytes) {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) return "";
  const gb = value / 1024 ** 3;
  if (gb >= 1) return `~${gb >= 10 ? Math.round(gb) : gb.toFixed(1)} GB`;
  const mb = value / 1024 ** 2;
  return `~${mb >= 10 ? Math.round(mb) : Math.max(0.1, mb).toFixed(1)} MB`;
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  const digits = size >= 100 || unitIndex === 0 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(digits)} ${units[unitIndex]}`;
}

function formatShortDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function localPathToFileUrl(pathValue) {
  const raw = String(pathValue || "");
  if (!raw || /^(file|https?|blob):/i.test(raw)) return raw;
  const normalized = raw.replace(/\\/g, "/");
  const prefixed = /^[A-Za-z]:\//.test(normalized) ? `/${normalized}` : normalized;
  return `file://${encodeURI(prefixed).replaceAll("#", "%23")}`;
}

function pathBaseName(pathValue) {
  const parts = String(pathValue || "").split(/[\\/]/);
  return parts[parts.length - 1] || "";
}

function pathExtension(pathValue) {
  const match = pathBaseName(pathValue).match(/\.([^.]+)$/);
  return match ? match[1].toLowerCase() : "";
}

function displayNameWithExtension(displayName, fallbackFileName) {
  const name = String(displayName || "").trim();
  if (!name) return fallbackFileName;
  if (/\.[^.\\/]+$/.test(name)) return name;
  const extension = pathExtension(fallbackFileName);
  return extension ? `${name}.${extension}` : name;
}

function isSubtitlePath(pathValue) {
  return ["srt", "vtt"].includes(pathExtension(pathValue));
}

function isVideoPath(pathValue) {
  // Accept every container the folder scanner lists; unsupported codecs get a clear error state.
  return ["mp4", "m4v", "mov", "mkv", "webm", "ogv", "avi", "wmv", "flv", "ts", "m2ts", "mts", "mpg", "mpeg", "3gp"].includes(pathExtension(pathValue));
}

function groupLabel(name) {
  return !name || name === "Other" ? "Khác" : String(name);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function escapeAttr(value) {
  return escapeHtml(value).replaceAll("\n", "&#10;");
}

function initAirPlayPairingBridge() {
  // The shared "Xem tiếp" changed (the TV or the iPhone saved a position): refresh Home.
  desktop.watch?.onChanged?.(() => {
    if (state.screen === "home") refreshRecent();
  });
  if (desktop.airplay?.onPairingRequested) {
    desktop.airplay.onPairingRequested((request) => {
      // New servers send { requestId, deviceName, pin }; a bare string is the old PIN-only event.
      const payload = typeof request === "object" && request ? request : { pin: request };
      state.remote.pairingRequestId = String(payload.requestId || "");
      state.remote.pairingDevice = String(payload.deviceName || "");
      state.remote.pairingPin = payload.pin ? String(payload.pin) : null;
      state.remote.pairingKind = payload.kind === "tv" ? "tv" : "phone";
      state.remote.pairingCode = payload.code ? String(payload.code) : "";
      state.remote.pairingModel = payload.model ? String(payload.model) : "";
      state.remote.pairingActive = true;
      state.remote.qrUrl = null;
      state.remote.loading = false;
      if (state.intro) dismissIntro();
      render();
    });
  }
  if (desktop.airplay?.onPairingResolved) {
    desktop.airplay.onPairingResolved((payload) => {
      if (!payload || payload.requestId !== state.remote.pairingRequestId) return;
      state.remote.pairingActive = false;
      state.remote.pairingPin = null;
      state.remote.pairingRequestId = "";
      render();
    });
  }
  if (desktop.airplay?.onPairingSuccess) {
    desktop.airplay.onPairingSuccess((device) => {
      const wasShowing = state.remote.pairingActive || Boolean(state.remote.qrUrl);
      state.remote.pairingPin = null;
      state.remote.pairingActive = false;
      state.remote.pairingRequestId = "";
      state.remote.qrUrl = null;
      showToast(`${device?.name || "Điện thoại"} đã kết nối`);
      if (wasShowing || state.screen === "settings") render();
    });
  }
  if (desktop.airplay?.onDevicesChanged) {
    desktop.airplay.onDevicesChanged((devices) => {
      state.remote.devices = Array.isArray(devices) ? devices : [];
      if (state.screen === "settings") render();
    });
  }
  if (desktop.airplay?.onHttpsChanged) desktop.airplay.onHttpsChanged((status) => applyRemoteHttps(status));
  refreshRemoteState();
  refreshRemoteHttps();
  if (desktop.airplay?.onPowerState) {
    desktop.airplay.onPowerState((payload) => {
      const nextAwake = Boolean(payload?.active);
      const changed = state.remote.awake !== nextAwake;
      state.remote.awake = nextAwake;
      state.remote.awakeReason = payload?.reason || "";
      if (changed) render();
    });
  }
}

async function bootstrap() {
  applyTheme(desktop.boot?.theme || "dark");
  state.intro = shouldShowIntro();
  loadPlayerPrefs();
  initDownloadBridge();
  initAfterAll();
  initCaptureBridge();
  initSettingsBridge();
  initAirPlayPairingBridge();
  render();
  initOpenFilesBridge();
  initDropBridge();
  initEnhanceBridge();
  if (state.intro) introTimer = window.setTimeout(dismissIntro, introDurationMs);
  await refreshSettings();
  refreshAppInfo();
  refreshRecent();
  refreshDiskSpace();
  startChromePolling();
}

bootstrap();
