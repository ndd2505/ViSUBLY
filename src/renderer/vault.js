// "Kho riêng" (Vault) screen, its dialogs, the Settings section and the player hooks (renderer).
// Loaded after app.js and upscale.js; uses their globals: state, root, render, refreshSidebar, setScreen, icon,
// escapeHtml, escapeAttr, showToast, formatBytes, formatClock, parseSrt, modalKey, desktop.
// Job progress patches the DOM in place; thumbnails are kept as <img> elements across re-renders.
"use strict";

const vaultApi = desktop.vault;
const V_ACTIVE = new Set(["queued", "running", "paused", "waiting-unlock"]);
const V_FINISHED = new Set(["done", "error", "cancelled"]);
const V_FORMATS = {
  keep: { name: "Giữ nguyên", desc: "Chép nguyên file. Nhanh nhất, chất lượng không đổi." },
  hevc: { name: "HEVC (H.265)", desc: "Thường nhỏ hơn 30–50 %. Nhanh nếu máy có card đồ hoạ. iPhone phát trực tiếp." },
  av1: { name: "AV1", desc: "Nhỏ nhất, thêm khoảng 20 % so với HEVC. Nén lâu hơn; iPhone đời cũ xem qua chuyển mã." }
};
const V_QUALITY = {
  visual: { name: "Như bản gốc", desc: "Mắt thường không thấy khác (VMAF 95)." },
  compact: { name: "Nhỏ gọn hơn", desc: "Gần như không thấy khác (VMAF 92), file nhỏ hơn nữa." }
};
const V_JOB_TYPES = { import: "Chuyển vào Kho", export: "Lấy ra", "encrypt-all": "Mã hoá Kho", "decrypt-all": "Giải mã Kho", move: "Đổi thư mục Kho" };
const V_STATUS = { queued: "Đang chờ", running: "Đang chạy", paused: "Tạm dừng", "waiting-unlock": "Chờ mở khoá", done: "Xong", error: "Lỗi", cancelled: "Đã huỷ" };
const V_AUTOLOCK = [[5, "5 phút"], [15, "15 phút"], [30, "30 phút"], [0, "Khi thoát app"]];
const V_PLAY_PROBE = { hevc: 'video/mp4; codecs="hvc1.1.6.L93.B0"', av1: 'video/mp4; codecs="av01.0.05M.08"' };

state.vault = {
  st: null, // public state from the main process (vault-ipc publicState)
  items: null, // null = not loaded / locked
  itemsKey: null,
  loadingItems: false,
  reloadItems: false,
  jobs: [],
  tab: "items",
  search: "",
  selected: [],
  encoders: null,
  pin: "",
  pinError: "",
  pinBusy: false,
  recovery: null, // { code, pin, error, busy } on the lock screen
  waitUntil: 0,
  modal: null
};
const vs = state.vault;
const vaultThumbCache = new Map(); // thumb URL -> <img> (survives re-renders, dropped on lock)
let vaultWaitTimer = null;
let vaultResumeSaved = { id: "", at: 0 };

// ---- small helpers -----------------------------------------------------------------------------------

function vBytes(bytes) {
  return formatBytes(bytes) || "0 B";
}

function vDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return "";
  if (sec < 60) return "dưới 1 phút";
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} phút`;
  return `${Math.floor(m / 60)} giờ ${m % 60} phút`;
}

function vRes(item) {
  const h = Number(item && item.height) || 0;
  if (!h) return "";
  return h >= 2100 ? "4K" : h >= 1400 ? "1440p" : h >= 1060 ? "1080p" : h >= 700 ? "720p" : `${h}p`;
}

function vCodec(item) {
  const c = (item && (item.format !== "keep" ? item.format : item.videoCodec)) || "";
  return { av1: "AV1", hevc: "HEVC", h264: "H.264", vp9: "VP9", mpeg4: "MPEG-4" }[c] || String(c).toUpperCase();
}

function vFold(text) {
  return String(text || "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase();
}

function vDrive(dir) {
  const m = /^([a-z]:)/i.exec(String(dir || ""));
  return m ? `Ổ ${m[1].toUpperCase()}` : "Ổ chứa Kho";
}

function vaultReady() {
  const s = vs.st;
  return Boolean(s && s.status === "ready" && !(s.hasLock && s.locked) && !s.moving);
}

function vaultActiveJobs() {
  return vs.jobs.filter((j) => V_ACTIVE.has(j.status));
}

function vaultCanPlay(format) {
  if (!V_PLAY_PROBE[format]) return true;
  try {
    return document.createElement("video").canPlayType(V_PLAY_PROBE[format]) !== "";
  } catch {
    return false;
  }
}

function vSeg(action, value, label, on, disabled = false) {
  return `<button type="button" class="seg-btn ${on ? "is-on" : ""}" data-vault="${action}" data-value="${escapeAttr(value)}" aria-pressed="${on}" ${disabled ? "disabled" : ""}>${escapeHtml(label)}</button>`;
}

function vSwitch(action, on, label, disabled = false) {
  return `<button type="button" class="switch ${on ? "is-on" : ""}" role="switch" aria-checked="${on}" aria-label="${escapeAttr(label)}" data-vault="${action}" ${disabled ? "disabled" : ""}><span class="switch-knob"></span></button>`;
}

function vError(result, fallback) {
  return (result && result.error && result.error.message) || fallback || "Đã xảy ra lỗi.";
}

// ---- bridge ------------------------------------------------------------------------------------------

function vaultRerender() {
  if (state.screen === "vault" || state.screen === "settings" || String(modalKey()).startsWith("vault-")) render();
  else if (typeof refreshSidebar === "function") refreshSidebar();
}

function applyVaultState(s) {
  if (!s) return;
  const prev = vs.st;
  vs.st = s;
  if (!vaultReady()) {
    vs.items = null;
    vs.itemsKey = null;
    vs.selected = [];
    if (prev && prev.mediaKey && !s.mediaKey) dropVaultThumbs();
  } else {
    const keyChanged = vs.itemsKey && s.mediaKey && vs.itemsKey !== s.mediaKey;
    const countChanged = prev && prev.stats && s.stats && prev.stats.count !== s.stats.count;
    if (keyChanged) dropVaultThumbs();
    if (!vs.items || keyChanged || countChanged) {
      if (state.screen === "vault" || vs.items) loadVaultItems();
    }
  }
  if (s.waitMs > 0) startVaultWait(s.waitMs);
  if (vs.modal && vs.modal.needsOpen && !vaultReady()) vs.modal = null;
  vaultRerender();
}

function applyVaultJobs(list) {
  const prev = vs.jobs;
  vs.jobs = Array.isArray(list) ? list : [];
  const sig = (arr) => arr.map((j) => `${j.id}:${j.status}:${j.stage}:${j.error ? 1 : 0}:${j.warning ? 1 : 0}:${(j.encode && j.encode.encoder) || ""}:${(j.encode && j.encode.q) || ""}`).join("|");
  const newlyDone = vs.jobs.some((j) => j.status === "done" && !prev.some((p) => p.id === j.id && p.status === "done"));
  if (newlyDone && vaultReady()) loadVaultItems();
  if (sig(prev) !== sig(vs.jobs)) {
    if (state.screen === "vault") render();
    else if (typeof refreshSidebar === "function") refreshSidebar();
  } else {
    patchVaultJobs();
  }
}

async function loadVaultItems() {
  if (!vaultApi) return;
  if (vs.loadingItems) {
    vs.reloadItems = true;
    return;
  }
  vs.loadingItems = true;
  const r = await vaultApi.list().catch((error) => ({ ok: false, error: { message: error.message } }));
  vs.loadingItems = false;
  if (r.ok) {
    vs.items = r.items || [];
    vs.itemsKey = r.mediaKey;
    vs.selected = vs.selected.filter((id) => vs.items.some((i) => i.id === id));
  } else if (r.error && !["locked", "busy", "no-vault"].includes(r.error.code)) {
    showToast(vError(r, "Không đọc được danh sách video trong Kho."));
  }
  if (vs.reloadItems) {
    vs.reloadItems = false;
    return loadVaultItems();
  }
  if (state.screen === "vault") render();
}

function onVaultLocked() {
  const wasPlaying = vaultUnloadPlayer();
  dropVaultThumbs();
  vs.items = null;
  vs.itemsKey = null;
  vs.selected = [];
  vs.pin = "";
  vs.pinError = "";
  vs.modal = null;
  if (wasPlaying && state.screen === "player") setScreen("vault");
  else vaultRerender();
  setTimeout(focusVaultPin, 0);
}

function dropVaultThumbs() {
  for (const img of vaultThumbCache.values()) {
    img.removeAttribute("src");
    img.remove();
  }
  vaultThumbCache.clear();
}

if (vaultApi) {
  vaultApi.onState((s) => applyVaultState(s));
  vaultApi.onJobs((list) => applyVaultJobs(list));
  vaultApi.onLocked(() => onVaultLocked());
  vaultApi.getState().then((r) => { if (r && r.ok) applyVaultState(r.state); }).catch(() => {});
  vaultApi.jobs().then((r) => { if (r && r.ok) applyVaultJobs(r.jobs); }).catch(() => {});

  // Thumbnails: one <img> per URL, moved into the fresh placeholder after every render (no reload/flicker).
  new MutationObserver(() => {
    if (document.querySelector("[data-vault-thumb]:empty")) hydrateVaultThumbs();
  }).observe(root, { childList: true, subtree: true });

  // Auto-lock never fires while a vault video plays.
  document.addEventListener("play", (event) => {
    if (event.target && event.target.id === "mainPlayerVideo" && state.player.vault) vaultApi.setPlayback(true).catch(() => {});
  }, true);
  for (const type of ["pause", "ended", "emptied"]) {
    document.addEventListener(type, (event) => {
      if (event.target && event.target.id === "mainPlayerVideo") vaultApi.setPlayback(false).catch(() => {});
    }, true);
  }
}

function hydrateVaultThumbs() {
  document.querySelectorAll("[data-vault-thumb]:empty").forEach((slot) => {
    const url = slot.dataset.vaultThumb;
    if (!url) return;
    let img = vaultThumbCache.get(url);
    if (!img) {
      img = new Image();
      img.alt = "";
      img.decoding = "async";
      img.draggable = false;
      img.src = url;
      vaultThumbCache.set(url, img);
    }
    slot.appendChild(img);
  });
}

function startVaultWait(ms) {
  vs.waitUntil = Date.now() + ms;
  clearInterval(vaultWaitTimer);
  vaultWaitTimer = setInterval(() => {
    const left = vaultWaitSeconds();
    const el = document.querySelector("[data-vault-pin-error]");
    if (!left) {
      clearInterval(vaultWaitTimer);
      vaultWaitTimer = null;
      vs.waitUntil = 0;
      vs.pinError = "";
      if (state.screen === "vault") {
        render();
        focusVaultPin();
      }
    } else if (el) {
      el.textContent = `Nhập sai nhiều lần. Thử lại sau ${left} giây.`;
    }
  }, 1000);
}

function vaultWaitSeconds() {
  return vs.waitUntil > Date.now() ? Math.ceil((vs.waitUntil - Date.now()) / 1000) : 0;
}

function focusVaultPin() {
  const input = document.getElementById("vaultPinInput") || document.getElementById("vaultRecoveryCode");
  if (input && !input.disabled && !input.closest("[inert]")) input.focus({ preventScroll: true });
}

// ---- screen hooks (called by app.js) -------------------------------------------------------------------

function vaultEnter() {
  if (!vaultApi) return;
  vaultApi.getState().then((r) => { if (r && r.ok) applyVaultState(r.state); }).catch(() => {});
  if (vaultReady() && !vs.items) loadVaultItems();
  vaultApi.touch().catch(() => {});
  setTimeout(focusVaultPin, 0);
}

function vaultLeave() {
  vs.selected = [];
}

/** Drop on the vault screen: everything goes to the transfer dialog. Returns true when handled. */
function vaultOnDrop(paths) {
  if (!vaultApi) return false;
  const s = vs.st;
  if (!s || s.status === "unconfigured") {
    showToast("Hãy chọn thư mục cho Kho riêng trước.");
    return true;
  }
  if (s.status !== "ready") {
    showToast("Kho riêng chưa mở được.");
    return true;
  }
  if (s.hasLock && s.locked) {
    showToast("Hãy mở khoá Kho riêng trước.");
    return true;
  }
  if (s.moving) {
    showToast("Kho đang được chuyển sang thư mục khác.");
    return true;
  }
  openVaultImport(paths);
  return true;
}

function vaultCloseTopDialog() {
  const m = vs.modal;
  if (!m) return false;
  if (m.busy) return true;
  if (m.type === "recovery" && !m.saved) return true; // the code must be saved first
  vs.modal = null;
  render();
  return true;
}

// ---- player ------------------------------------------------------------------------------------------

async function vaultPlay(id) {
  const item = (vs.items || []).find((i) => i.id === id);
  if (!item || item.broken) return;
  const current = document.getElementById("mainPlayerVideo");
  if (current) {
    try { current.pause(); } catch {}
    current.removeAttribute("src");
    try { current.load(); } catch {}
  }
  if (state.player.vault) vaultOnPlayerReplaced();
  state.player.sourceToken += 1;
  const token = state.player.sourceToken;
  const resume = item.resume && item.resume.position > 0 && (!item.duration || item.resume.position < item.duration) ? item.resume.position : 0;
  Object.assign(state.player, {
    videoPath: "",
    displayName: displayNameWithExtension(item.title, `video${item.ext || ".mp4"}`),
    videoUrl: item.mediaUrl,
    currentTime: 0,
    resumeAt: resume,
    duration: 0,
    playing: false,
    activeCueIndex: -1,
    srtPath: "",
    cues: [],
    subtitleNotice: "",
    mediaError: null,
    folderContext: null,
    vault: { id: item.id, title: item.title }
  });
  vaultResumeSaved = { id: item.id, at: 0 };
  setScreen("player");
  if (item.subtitles && item.subtitles.length) {
    const r = await vaultApi.readSubtitle(item.id, 0).catch(() => null);
    if (token !== state.player.sourceToken || !r || !r.ok) return;
    const cues = parseSrt(r.text);
    if (cues.length) {
      state.player.cues = cues;
      state.player.srtPath = r.name || "Phụ đề";
      state.player.activeCueIndex = -1;
      if (state.screen === "player") render();
    }
  }
}

function vaultSaveResume(id, position, duration) {
  if (!vaultApi || !id) return;
  // Nothing to resume near the start or in the last few seconds (scaled down for short clips).
  const head = duration ? Math.min(5, duration * 0.1) : 5;
  const tail = duration ? Math.min(10, duration * 0.05) : 0;
  const value = duration && position >= duration - tail ? null : position > head ? Math.round(position * 10) / 10 : null;
  const item = (vs.items || []).find((i) => i.id === id);
  const current = item && item.resume ? item.resume.position : null;
  if (item && current === value) return; // unchanged: no meta rewrite
  vaultApi.setResume(id, value).catch(() => {});
  if (item) item.resume = value == null ? null : { position: value };
}

/** Called from app.js rememberPlayback (every few seconds while playing, on pause). */
function vaultRememberPlayback(video) {
  const p = state.player;
  if (!p.vault) return;
  const now = Date.now();
  if (p.resumeAt > 0 || !(video.readyState >= 1)) return; // metadata not loaded / resume point not applied yet
  if (vaultResumeSaved.id === p.vault.id && now - vaultResumeSaved.at < 10000 && !video.paused) return;
  vaultResumeSaved = { id: p.vault.id, at: now };
  vaultSaveResume(p.vault.id, Number(video.currentTime) || 0, Number(video.duration) || p.duration);
}

/** Another video replaces a vault video in the player (app.js setVideoPath). */
function vaultOnPlayerReplaced() {
  const p = state.player;
  if (p.vault && !p.resumeAt && p.duration > 0) vaultSaveResume(p.vault.id, Number(p.currentTime) || 0, Number(p.duration) || 0);
  if (vaultApi) vaultApi.setPlayback(false).catch(() => {});
}

/** Locked: stop and forget the vault video at once (Chromium must not keep playing from its buffer). */
function vaultUnloadPlayer() {
  if (!state.player.vault) return false;
  try {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  } catch {}
  const video = document.getElementById("mainPlayerVideo");
  if (video) {
    try { video.pause(); } catch {}
    video.removeAttribute("src");
    try { video.load(); } catch {}
  }
  state.player.sourceToken += 1;
  Object.assign(state.player, {
    videoUrl: "", videoPath: "", displayName: "", srtPath: "", cues: [], currentTime: 0, duration: 0, playing: false,
    resumeAt: 0, mediaError: null, activeCueIndex: -1, subtitleNotice: "", vault: null
  });
  return true;
}

function renderVaultPlayerActions() {
  return `<button type="button" class="btn outline" data-vault="back-to-vault">${icon("arrowL")}<span>Về Kho riêng</span></button>`;
}

// ---- actions -----------------------------------------------------------------------------------------

function findVaultItem(id) {
  return (vs.items || []).find((i) => i.id === id) || null;
}

async function openVaultFolderPlan(promise) {
  const r = await promise;
  if (!r || r.canceled) return;
  if (!r.ok) return showToast(vError(r, "Không dùng được thư mục này."));
  vs.modal = { type: "folder", plan: r.plan, busy: false };
  render();
}

async function openVaultImport(paths) {
  if (!paths || !paths.length) return;
  const prefs = (vs.st && vs.st.prefs) || {};
  vs.modal = {
    type: "import", needsOpen: true, loading: true, busy: false, prep: null, exclude: [],
    format: prefs.format || "keep", quality: prefs.quality || "visual", deleteOriginal: Boolean(prefs.deleteOriginal), error: ""
  };
  render();
  if (!vs.encoders) {
    vaultApi.encoders(false).then((r) => {
      if (r && r.ok) {
        vs.encoders = { hevc: r.hevc, av1: r.av1 };
        if (vs.modal && vs.modal.type === "import") render();
      }
    }).catch(() => {});
  }
  const r = await vaultApi.prepareImport(paths).catch((error) => ({ ok: false, error: { message: error.message } }));
  const m = vs.modal;
  if (!m || m.type !== "import") return;
  m.loading = false;
  if (!r.ok) {
    m.error = vError(r, "Không đọc được các file này.");
  } else {
    m.prep = r;
    m.exclude = r.files.map((f, i) => (f.duplicateOf ? i : -1)).filter((i) => i >= 0);
  }
  render();
}

function vaultImportChosen(m) {
  if (!m || !m.prep) return [];
  return m.prep.files.filter((f, i) => !f.error && !m.exclude.includes(i));
}

async function submitVaultImport() {
  const m = vs.modal;
  if (!m || m.type !== "import" || m.busy) return;
  const files = vaultImportChosen(m).map((f) => ({ path: f.path, size: f.size, group: f.group, title: f.title, subtitles: (f.subtitles || []).map((s) => s.path) }));
  if (!files.length) return;
  m.busy = true;
  render();
  const r = await vaultApi.importFiles(files, { deleteOriginal: m.deleteOriginal, format: m.format, quality: m.quality });
  m.busy = false;
  if (!r.ok) {
    m.error = vError(r, "Không bắt đầu được.");
    return render();
  }
  vs.modal = null;
  vs.tab = "jobs";
  if (state.screen !== "vault") setScreen("vault");
  else render();
  showToast(`Đã thêm ${files.length} video vào hàng chờ.`);
}

async function submitVaultPinModal() {
  const m = vs.modal;
  if (!m || m.busy) return;
  const digits = (v) => /^\d{4}$/.test(String(v || ""));
  m.error = "";
  if (m.type === "pin-new") {
    if (!digits(m.pin1)) m.error = "Mã PIN phải gồm đúng 4 chữ số.";
    else if (m.pin1 !== m.pin2) m.error = "Hai lần nhập mã PIN không giống nhau.";
  } else if (m.type === "pin-change") {
    if (!digits(m.old)) m.error = "Nhập mã PIN hiện tại (4 số).";
    else if (!digits(m.pin1)) m.error = "Mã PIN mới phải gồm đúng 4 chữ số.";
    else if (m.pin1 !== m.pin2) m.error = "Hai lần nhập mã PIN mới không giống nhau.";
  } else if (m.type === "pin-ask" && !digits(m.pin)) {
    m.error = "Nhập mã PIN (4 số).";
  }
  if (m.error) return render();
  m.busy = true;
  render();
  let r;
  if (m.type === "pin-new") {
    r = await vaultApi.enableLock(m.pin1);
    m.busy = false;
    if (!r.ok) return Object.assign(m, { error: vError(r) }) && render();
    vs.modal = { type: "recovery", code: r.recoveryCode, saved: false, toEncrypt: r.toEncrypt || 0, first: true };
    return render();
  }
  if (m.type === "pin-change") {
    r = await vaultApi.changePin(m.old, m.pin1);
    m.busy = false;
    if (!r.ok) return Object.assign(m, { error: vError(r) }) && render();
    vs.modal = null;
    render();
    return showToast("Đã đổi mã PIN.");
  }
  if (m.purpose === "recovery") {
    r = await vaultApi.newRecoveryCode(m.pin);
    m.busy = false;
    if (!r.ok) return Object.assign(m, { error: vError(r) }) && render();
    vs.modal = { type: "recovery", code: r.recoveryCode, saved: false, first: false };
    return render();
  }
  if (m.purpose === "disable") {
    r = await vaultApi.disableLock(m.pin);
    m.busy = false;
    if (!r.ok) return Object.assign(m, { error: vError(r) }) && render();
    vs.modal = null;
    if (r.jobId) {
      vs.tab = "jobs";
      showToast(`Đang giải mã ${r.toDecrypt || ""} video. Khoá sẽ tắt khi xong.`);
    } else {
      showToast("Đã tắt khoá Kho riêng.");
    }
    return render();
  }
  m.busy = false;
  return render();
}

async function submitVaultRecovery() {
  const rec = vs.recovery || { code: "", pin: "" };
  vs.recovery = rec;
  if (rec.busy) return;
  rec.error = "";
  if (!String(rec.code || "").trim()) rec.error = "Nhập mã khôi phục.";
  else if (!/^\d{4}$/.test(String(rec.pin || ""))) rec.error = "Mã PIN mới phải gồm đúng 4 chữ số.";
  if (rec.error) return render();
  rec.busy = true;
  render();
  const r = await vaultApi.unlockRecovery(rec.code, rec.pin);
  rec.busy = false;
  if (!r.ok) {
    rec.error = vError(r, "Mã khôi phục không đúng.");
    return render();
  }
  vs.recovery = null;
  showToast("Đã mở Kho riêng và đặt mã PIN cho máy này.");
}

async function vaultUnlock() {
  if (vs.pinBusy || vaultWaitSeconds()) return;
  vs.pinBusy = true;
  render();
  const r = await vaultApi.unlock(vs.pin).catch((error) => ({ ok: false, error: { message: error.message } }));
  vs.pinBusy = false;
  vs.pin = "";
  if (!r.ok) {
    vs.pinError = vError(r, "Sai mã PIN.");
    if (r.error && r.error.code === "no-device-pin") vs.recovery = { code: "", pin: "", error: "" };
    if (r.error && r.error.waitMs) startVaultWait(r.error.waitMs);
    render();
    setTimeout(focusVaultPin, 0);
    return;
  }
  vs.pinError = "";
  render();
}

async function vaultCopy(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch {}
    area.remove();
    return ok;
  }
}

async function handleVaultAction(action, el) {
  const value = el.dataset.value || "";
  const id = el.dataset.id || "";
  const m = vs.modal;
  switch (action) {
    case "tab":
      vs.tab = value === "jobs" ? "jobs" : "items";
      return render();
    case "choose-folder":
      return openVaultFolderPlan(vaultApi.selectFolder());
    case "open-known":
      return openVaultFolderPlan(vaultApi.inspectFolder(value));
    case "forget-known": {
      const r = await vaultApi.forgetKnown(value);
      if (!r.ok) showToast(vError(r));
      return undefined;
    }
    case "reload": {
      const r = await vaultApi.reload();
      if (r.ok) applyVaultState(r.state);
      return undefined;
    }
    case "folder-apply": {
      if (!m || m.type !== "folder" || m.busy) return undefined;
      m.busy = true;
      render();
      const r = await vaultApi.setFolder(m.plan.chosen, value);
      m.busy = false;
      if (!r.ok) {
        m.error = vError(r, "Không đổi được thư mục.");
        return render();
      }
      vs.modal = null;
      if (r.jobId) {
        vs.tab = "jobs";
        if (state.screen !== "vault") setScreen("vault");
        showToast("Đang chuyển Kho sang thư mục mới.");
      } else {
        showToast(value === "open" ? "Đã mở Kho." : "Đã tạo Kho riêng.");
      }
      return render();
    }
    case "add":
    case "add-folder": {
      const r = await vaultApi.pickSources(action === "add-folder");
      if (r && r.ok && r.paths && r.paths.length) openVaultImport(r.paths);
      return undefined;
    }
    case "import-format":
      if (m && m.type === "import") m.format = value;
      return render();
    case "import-quality":
      if (m && m.type === "import") m.quality = value;
      return render();
    case "import-all":
      if (m && m.type === "import" && m.prep) m.exclude = m.exclude.length ? [] : m.prep.files.map((f, i) => i);
      return render();
    case "import-submit":
      return submitVaultImport();
    case "modal-close":
      return vaultCloseTopDialog();
    case "play":
      return vaultPlay(id);
    case "back-to-vault":
      return setScreen("vault");
    case "rename": {
      const item = findVaultItem(id);
      if (!item) return undefined;
      vs.modal = { type: "rename", needsOpen: true, id, title: item.title, busy: false, error: "" };
      render();
      setTimeout(() => {
        const input = document.getElementById("vaultRenameInput");
        if (input) { input.focus(); input.select(); }
      }, 0);
      return undefined;
    }
    case "rename-submit":
      return submitVaultRename();
    case "delete":
    case "delete-selected": {
      const ids = action === "delete" ? [id] : vs.selected.slice();
      if (!ids.length) return undefined;
      vs.modal = { type: "delete", needsOpen: true, ids, busy: false, error: "" };
      return render();
    }
    case "delete-submit": {
      if (!m || m.type !== "delete" || m.busy) return undefined;
      m.busy = true;
      render();
      const r = await vaultApi.deleteItems(m.ids);
      m.busy = false;
      if (!r.ok) {
        m.error = vError(r);
        return render();
      }
      vs.modal = null;
      vs.selected = vs.selected.filter((x) => !m.ids.includes(x));
      showToast(r.deleted < m.ids.length ? `Đã xoá ${r.deleted} video (video đang được lấy ra thì chưa xoá).` : `Đã xoá ${r.deleted} video khỏi Kho.`);
      return loadVaultItems();
    }
    case "export":
    case "export-selected": {
      const ids = action === "export" ? [id] : vs.selected.slice();
      if (!ids.length) return undefined;
      vs.modal = { type: "export", needsOpen: true, ids, dir: "", free: null, removeFromVault: false, busy: false, error: "" };
      return render();
    }
    case "export-dir": {
      if (!m || m.type !== "export") return undefined;
      const r = await vaultApi.selectExportDir();
      if (r && r.ok && r.dir) {
        m.dir = r.dir;
        m.free = r.free;
        render();
      }
      return undefined;
    }
    case "export-submit": {
      if (!m || m.type !== "export" || m.busy || !m.dir) return undefined;
      m.busy = true;
      render();
      const r = await vaultApi.exportItems(m.ids, m.dir, m.removeFromVault);
      m.busy = false;
      if (!r.ok) {
        m.error = vError(r);
        return render();
      }
      vs.modal = null;
      vs.selected = [];
      vs.tab = "jobs";
      render();
      return showToast(`Đang lấy ${m.ids.length} video ra khỏi Kho.`);
    }
    case "select-none":
      vs.selected = [];
      return render();
    case "select-all":
      vs.selected = vaultVisibleItems().filter((i) => !i.broken).map((i) => i.id);
      return render();
    case "job-cancel":
      return vaultApi.cancelJob(id);
    case "job-retry":
      return vaultApi.retryJob(id);
    case "job-remove":
      return vaultApi.removeJob(id);
    case "job-play":
      if (findVaultItem(id)) return vaultPlay(id);
      return showToast("Video này không còn trong Kho.");
    case "job-reveal":
      return vaultApi.reveal(value);
    case "jobs-clear":
      return vaultApi.clearFinishedJobs();
    case "jobs-pause":
      return vaultApi.pauseJobs();
    case "jobs-resume":
      return vaultApi.resumeJobs();
    case "lock-now": {
      const r = await vaultApi.lock(false);
      if (!r.ok && r.error && r.error.code === "jobs-running") {
        vs.modal = { type: "lock-jobs", busy: false };
        return render();
      }
      if (!r.ok) showToast(vError(r));
      return undefined;
    }
    case "lock-force":
      vs.modal = null;
      render();
      return vaultApi.lock(true);
    case "pin-submit":
      return submitVaultPinModal();
    case "recovery-open":
      vs.recovery = { code: "", pin: "", error: "", busy: false };
      render();
      setTimeout(focusVaultPin, 0);
      return undefined;
    case "recovery-close":
      vs.recovery = null;
      render();
      setTimeout(focusVaultPin, 0);
      return undefined;
    case "recovery-submit":
      return submitVaultRecovery();
    case "copy-code":
      if (m && m.type === "recovery") {
        const ok = await vaultCopy(m.code);
        showToast(ok ? "Đã sao chép mã khôi phục." : "Không sao chép được: hãy chép tay.");
      }
      return undefined;
    case "recovery-done":
      if (m && m.type === "recovery" && m.saved) {
        const encrypting = m.toEncrypt;
        vs.modal = null;
        render();
        if (m.first) showToast(encrypting ? `Đã bật khoá. Đang mã hoá ${encrypting} video có sẵn trong Kho.` : "Đã bật khoá Kho riêng.");
      }
      return undefined;
    case "lock-enable":
      vs.modal = { type: "pin-new", needsOpen: true, pin1: "", pin2: "", busy: false, error: "" };
      render();
      setTimeout(() => document.getElementById("vaultPin1") && document.getElementById("vaultPin1").focus(), 0);
      return undefined;
    case "lock-change":
      vs.modal = { type: "pin-change", needsOpen: true, old: "", pin1: "", pin2: "", busy: false, error: "" };
      render();
      setTimeout(() => document.getElementById("vaultPinOld") && document.getElementById("vaultPinOld").focus(), 0);
      return undefined;
    case "lock-recovery":
    case "lock-disable":
      vs.modal = { type: "pin-ask", purpose: action === "lock-disable" ? "disable" : "recovery", pin: "", busy: false, error: "" };
      render();
      setTimeout(() => document.getElementById("vaultPinAsk") && document.getElementById("vaultPinAsk").focus(), 0);
      return undefined;
    case "pref-format":
      return vaultApi.updatePrefs({ format: value });
    case "pref-quality":
      return vaultApi.updatePrefs({ quality: value });
    case "pref-autolock":
      return vaultApi.updatePrefs({ autoLockMin: Number(value) });
    case "pref-screenlock":
      return vaultApi.updatePrefs({ lockOnScreenLock: !(vs.st && vs.st.prefs && vs.st.prefs.lockOnScreenLock) });
    case "pref-remote":
      return vaultApi.updatePrefs({ remote: !(vs.st && vs.st.prefs && vs.st.prefs.remote !== false) });
    default:
      return undefined;
  }
}

async function submitVaultRename() {
  const m = vs.modal;
  if (!m || m.type !== "rename" || m.busy) return;
  const title = String(m.title || "").trim();
  if (!title) {
    m.error = "Tên không được để trống.";
    return render();
  }
  m.busy = true;
  render();
  const r = await vaultApi.rename(m.id, title);
  m.busy = false;
  if (!r.ok) {
    m.error = vError(r);
    return render();
  }
  vs.modal = null;
  const item = findVaultItem(m.id);
  if (item) item.title = title;
  if (state.player.vault && state.player.vault.id === m.id) {
    state.player.vault.title = title;
    state.player.displayName = displayNameWithExtension(title, state.player.displayName);
  }
  render();
}

if (vaultApi) {
  document.addEventListener("click", (event) => {
    const el = event.target.closest("[data-vault]");
    if (!el || el.disabled) return;
    handleVaultAction(el.dataset.vault, el).catch((error) => showToast(error.message || String(error)));
  });

  document.addEventListener("change", (event) => {
    const t = event.target;
    if (t.matches("[data-vault-select]")) {
      const id = t.dataset.vaultSelect;
      vs.selected = t.checked ? [...new Set([...vs.selected, id])] : vs.selected.filter((x) => x !== id);
      return render();
    }
    const m = vs.modal;
    if (t.matches("[data-vault-include]") && m && m.type === "import") {
      const index = Number(t.dataset.vaultInclude);
      m.exclude = t.checked ? m.exclude.filter((i) => i !== index) : [...m.exclude, index];
      return render();
    }
    if (t.matches("[data-vault-toggle]") && m) {
      m[t.dataset.vaultToggle] = t.checked;
      return render();
    }
    return undefined;
  });

  document.addEventListener("input", (event) => {
    const t = event.target;
    if (t.id === "vaultPinInput") {
      const digits = t.value.replace(/\D/g, "").slice(0, 4);
      if (digits !== t.value) t.value = digits;
      vs.pin = digits;
      if (vs.pinError) {
        vs.pinError = "";
        const el = document.querySelector("[data-vault-pin-error]");
        if (el) el.textContent = "";
      }
      if (digits.length === 4) vaultUnlock();
      return;
    }
    if (t.id === "vaultSearch") {
      vs.search = t.value;
      const grid = document.querySelector("[data-vault-items]");
      if (grid) grid.innerHTML = renderVaultItemsList();
      return;
    }
    if (t.matches("[data-vault-rfield]")) {
      vs.recovery = vs.recovery || { code: "", pin: "" };
      let v = t.value;
      if (t.dataset.vaultRfield === "pin") {
        v = v.replace(/\D/g, "").slice(0, 4);
        if (v !== t.value) t.value = v;
      }
      vs.recovery[t.dataset.vaultRfield] = v;
      return;
    }
    if (t.matches("[data-vault-field]") && vs.modal) {
      let v = t.value;
      if (t.dataset.vaultDigits !== undefined) {
        v = v.replace(/\D/g, "").slice(0, 4);
        if (v !== t.value) t.value = v;
      }
      vs.modal[t.dataset.vaultField] = v;
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && vs.modal && document.querySelector(".vault-dialog")) {
      event.preventDefault();
      vaultCloseTopDialog();
      return;
    }
    if (event.key !== "Enter" || event.isComposing) return;
    const t = event.target;
    if (!t || !t.id) return;
    if (t.id === "vaultRenameInput") {
      event.preventDefault();
      submitVaultRename();
    } else if (t.id === "vaultRecoveryCode" || t.id === "vaultRecoveryPin") {
      event.preventDefault();
      submitVaultRecovery();
    } else if (t.matches("[data-vault-pinfield]")) {
      event.preventDefault();
      submitVaultPinModal();
    }
  });
}

// ---- rendering: sidebar --------------------------------------------------------------------------------

function vaultNavBadgeText() {
  const jobs = vaultActiveJobs();
  const running = jobs.find((j) => j.status === "running");
  return running ? `${Math.floor(running.percent || 0)}%` : String(jobs.length);
}

function renderVaultNavItem() {
  if (!vaultApi) return "";
  const active = state.screen === "vault";
  const s = vs.st;
  let badge = "";
  if (vaultActiveJobs().length) badge = `<span class="up-nav-badge is-running" data-vault-nav-badge>${vaultNavBadgeText()}</span>`;
  else if (s && s.status === "ready" && s.hasLock) {
    badge = `<span class="vault-nav-lock ${s.locked ? "" : "is-open"}" title="${s.locked ? "Đang khoá" : "Đang mở khoá"}">${icon(s.locked ? "lock" : "unlock", { size: 14, stroke: 2.2 })}</span>`;
  }
  return `
    <button type="button" class="nav-item ${active ? "active" : ""}" data-screen="vault" ${active ? 'aria-current="page"' : ""}>
      ${icon("vault", { size: 20, stroke: 2 })}
      <span>Kho riêng</span>
      ${badge}
    </button>
  `;
}

// ---- rendering: screen ---------------------------------------------------------------------------------

function renderVault() {
  const s = vs.st;
  const open = vaultReady();
  const headActions = open
    ? `<button type="button" class="btn primary" data-vault="add">${icon("plus")}<span>Thêm video</span></button>
       <button type="button" class="btn secondary" data-vault="add-folder">${icon("folder")}<span>Thêm thư mục</span></button>
       ${s.hasLock ? `<button type="button" class="btn outline" data-vault="lock-now">${icon("lock")}<span>Khoá ngay</span></button>` : ""}`
    : "";
  let body;
  if (!vaultApi) body = `<section class="card vault-setup"><p class="muted">Kho riêng chỉ có trong ứng dụng ViSUBLY trên máy tính.</p></section>`;
  else if (!s) body = `<section class="card vault-setup"><p class="muted">Đang mở Kho riêng…</p></section>`;
  else if (s.status === "unconfigured") body = renderVaultSetup();
  else if (s.status !== "ready") body = renderVaultProblem();
  else if (s.hasLock && s.locked) body = renderVaultLock();
  else body = renderVaultOpen();
  return `
    <section class="screen vault-screen">
      <div class="vault-head">
        <div class="vault-titles">
          <h1 class="h1">Kho riêng</h1>
          <p class="muted">Video riêng tư, chỉ xem được trong ViSUBLY${s && s.hasLock ? " · khoá bằng mã PIN, video được mã hoá" : ""}.</p>
        </div>
        <div class="vault-head-actions">${headActions}</div>
      </div>
      ${body}
    </section>
  `;
}

function renderVaultKnownList(compact = false) {
  const known = ((vs.st && vs.st.knownDirs) || []).filter((k) => !(vs.st.dir && k.dir.toLowerCase() === vs.st.dir.toLowerCase()));
  if (!known.length) return "";
  return `
    <div class="vault-known ${compact ? "is-compact" : ""}">
      <div class="up-label">Kho đã dùng trước đây</div>
      ${known.map((k) => `
        <div class="vault-known-row">
          <span class="setting-mono" title="${escapeAttr(k.dir)}">${escapeHtml(k.dir)}</span>
          ${k.exists ? `<button type="button" class="btn small" data-vault="open-known" data-value="${escapeAttr(k.dir)}">Mở</button>` : `<span class="muted up-small">Không tìm thấy</span>`}
          <button type="button" class="btn small ghost" data-vault="forget-known" data-value="${escapeAttr(k.dir)}">Quên</button>
        </div>`).join("")}
    </div>
  `;
}

function renderVaultSetup() {
  return `
    <section class="card vault-setup">
      <span class="vault-hero-icon">${icon("vault", { size: 34, stroke: 1.8 })}</span>
      <h2 class="h2">Tạo Kho riêng</h2>
      <ul class="vault-points">
        <li>Video chuyển vào Kho chỉ xem được trong ViSUBLY, không hiện trong Thư viện hay mục Xem gần đây.</li>
        <li>Có thể khoá bằng mã PIN 4 số: video được mã hoá, chương trình khác không mở được.</li>
        <li>Có thể nén lại bằng AV1 hoặc HEVC để tiết kiệm dung lượng mà mắt thường không thấy khác.</li>
        <li>Vẫn xem được trên iPhone qua Remote khi Kho đang mở trên máy tính.</li>
      </ul>
      <div class="vault-setup-actions">
        <button type="button" class="btn primary" data-vault="choose-folder">${icon("folder")}<span>Chọn thư mục cho Kho…</span></button>
      </div>
      <p class="muted up-small">Nên chọn ổ còn nhiều chỗ trống. Có thể đổi thư mục sau trong Cài đặt.</p>
      ${renderVaultKnownList()}
    </section>
  `;
}

function renderVaultProblem() {
  const s = vs.st;
  const titles = { missing: "Không tìm thấy Kho", "in-use": "Kho đang được dùng ở nơi khác", broken: "Không mở được Kho" };
  const hints = {
    missing: "Nếu Kho nằm trên ổ rời hoặc ổ mạng, hãy cắm lại ổ rồi bấm Thử lại.",
    "in-use": "Kho đang mở trong một cửa sổ ViSUBLY khác (hoặc trên máy khác, nếu Kho nằm trên ổ mạng). Đóng nơi đó rồi bấm Thử lại.",
    broken: "Thông tin của Kho bị hỏng hoặc được tạo bởi phiên bản ViSUBLY mới hơn."
  };
  return `
    <section class="card vault-setup">
      <span class="vault-hero-icon is-warn">${icon("warn", { size: 30, stroke: 1.8 })}</span>
      <h2 class="h2">${titles[s.status] || "Không mở được Kho"}</h2>
      <p class="muted">${escapeHtml((s.error && s.error.message) || "")}</p>
      <p class="muted up-small">${hints[s.status] || ""}</p>
      <div class="vault-setup-actions">
        <button type="button" class="btn primary" data-vault="reload">${icon("retry")}<span>Thử lại</span></button>
        <button type="button" class="btn secondary" data-vault="choose-folder">${icon("folder")}<span>Chọn thư mục khác…</span></button>
      </div>
      ${renderVaultKnownList()}
    </section>
  `;
}

function renderVaultLock() {
  const s = vs.st;
  const rec = vs.recovery;
  if (rec || !s.devicePin) {
    const r = rec || { code: "", pin: "", error: "" };
    return `
      <section class="card vault-lock">
        <span class="vault-hero-icon">${icon("key", { size: 30, stroke: 1.8 })}</span>
        <h2 class="h2">${s.devicePin ? "Mở bằng mã khôi phục" : "Mở Kho trên máy này"}</h2>
        <p class="muted">${s.devicePin
          ? "Nhập mã khôi phục (đã lưu khi bật khoá) và đặt mã PIN mới cho máy này."
          : "Kho này được khoá trên máy khác, hoặc Windows đã được cài lại. Nhập mã khôi phục rồi đặt mã PIN cho máy này."}</p>
        <label class="vault-field"><span>Mã khôi phục</span>
          <input class="input mono" id="vaultRecoveryCode" data-vault-rfield="code" value="${escapeAttr(r.code || "")}" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" autocomplete="off" spellcheck="false" ${r.busy ? "disabled" : ""}>
        </label>
        <label class="vault-field"><span>Mã PIN mới (4 số)</span>
          <input class="input vault-pin-small" id="vaultRecoveryPin" data-vault-rfield="pin" type="password" inputmode="numeric" maxlength="4" autocomplete="off" value="${escapeAttr(r.pin || "")}" ${r.busy ? "disabled" : ""}>
        </label>
        <div class="vault-pin-error" role="alert">${escapeHtml(r.error || "")}</div>
        <div class="up-dialog-actions">
          ${s.devicePin ? `<button type="button" class="btn ghost" data-vault="recovery-close">Quay lại</button>` : ""}
          <button type="button" class="btn primary" data-vault="recovery-submit" ${r.busy ? "disabled" : ""}>${r.busy ? "Đang mở…" : "Mở Kho"}</button>
        </div>
      </section>
    `;
  }
  const wait = vaultWaitSeconds();
  const message = wait ? `Nhập sai nhiều lần. Thử lại sau ${wait} giây.` : vs.pinError;
  return `
    <section class="card vault-lock">
      <span class="vault-hero-icon">${icon("lock", { size: 30, stroke: 1.8 })}</span>
      <h2 class="h2">Kho riêng đang khoá</h2>
      <p class="muted">Nhập mã PIN 4 số để mở.</p>
      <input class="vault-pin-input mono" id="vaultPinInput" type="password" inputmode="numeric" maxlength="4" autocomplete="off" aria-label="Mã PIN" value="${escapeAttr(vs.pin)}" ${wait || vs.pinBusy ? "disabled" : ""}>
      <div class="vault-pin-error" role="alert" data-vault-pin-error>${escapeHtml(message || "")}</div>
      <button type="button" class="text-link" data-vault="recovery-open">Quên mã PIN? Dùng mã khôi phục</button>
    </section>
  `;
}

function renderVaultStrip() {
  const s = vs.st;
  const stats = s.stats || { count: 0, bytes: 0 };
  const free = s.free ? s.free.free : null;
  const low = free !== null && free < (s.reserveBytes || 0) * 1.2;
  return `
    <div class="vault-strip">
      <span class="vault-strip-dir" title="${escapeAttr(s.dir)}">${icon("folder", { size: 15 })}<span class="mono">${escapeHtml(s.dir)}</span></span>
      <span>${stats.count} video · ${vBytes(stats.bytes)}</span>
      ${free !== null ? `<span class="${low ? "is-danger" : ""}">${vDrive(s.dir)} còn ${vBytes(free)} trống</span>` : ""}
      ${s.hasLock ? `<span class="vault-strip-lock">${icon("unlock", { size: 14 })}Đang mở khoá${s.autoLock && s.autoLock.autoLockMin ? ` · tự khoá sau ${s.autoLock.autoLockMin} phút không dùng` : ""}</span>` : `<span class="muted">Chưa bật khoá</span>`}
    </div>
  `;
}

function renderVaultOpen() {
  const s = vs.st;
  const active = vaultActiveJobs();
  const count = s.stats ? s.stats.count : (vs.items || []).length;
  const tabs = `
    <div class="segmented vault-tabs" role="tablist" aria-label="Kho riêng">
      <button type="button" role="tab" class="seg-btn ${vs.tab === "items" ? "is-on" : ""}" aria-selected="${vs.tab === "items"}" data-vault="tab" data-value="items">Video (${count})</button>
      <button type="button" role="tab" class="seg-btn ${vs.tab === "jobs" ? "is-on" : ""}" aria-selected="${vs.tab === "jobs"}" data-vault="tab" data-value="jobs">Tiến trình${active.length ? ` (${active.length})` : ""}</button>
    </div>
  `;
  if (s.moving || (s.status === "ready" && s.moving)) {
    return `${renderVaultStrip()}${tabs}<div class="up-warn">${icon("warn", { size: 16 })}<span>Kho đang được chuyển sang thư mục mới. Chờ xong để xem video.</span></div>${renderVaultJobs()}`;
  }
  return `
    ${renderVaultStrip()}
    <div class="vault-bar">${tabs}${vs.tab === "items" ? renderVaultToolbar() : renderVaultJobsToolbar()}</div>
    ${vs.tab === "items" && active.length ? `<button type="button" class="vault-jobs-banner" data-vault="tab" data-value="jobs">${icon("retry", { size: 15 })}<span data-vault-banner>${escapeHtml(vaultBannerText())}</span><span class="muted">Xem tiến trình ›</span></button>` : ""}
    ${vs.tab === "items" ? `<div class="vault-items" data-vault-items>${renderVaultItemsList()}</div>` : renderVaultJobs()}
  `;
}

function vaultBannerText() {
  const active = vaultActiveJobs();
  const running = active.find((j) => j.status === "running");
  if (!running) return `${active.length} việc đang chờ`;
  return `${running.name} · ${Math.floor(running.percent || 0)}%${active.length > 1 ? ` · còn ${active.length - 1} việc chờ` : ""}`;
}

function renderVaultToolbar() {
  const sel = vs.selected.length;
  if (sel) {
    return `
      <div class="vault-toolbar">
        <span class="vault-selected">Đã chọn ${sel}</span>
        <button type="button" class="btn small" data-vault="export-selected">${icon("out", { size: 15 })}<span>Lấy ra</span></button>
        <button type="button" class="btn small danger-text" data-vault="delete-selected">${icon("trash", { size: 15 })}<span>Xoá</span></button>
        <button type="button" class="btn small ghost" data-vault="select-all">Chọn tất cả</button>
        <button type="button" class="btn small ghost" data-vault="select-none">Bỏ chọn</button>
      </div>
    `;
  }
  return `
    <div class="vault-toolbar">
      <label class="vault-search-wrap">${icon("search", { size: 16 })}<input class="input vault-search" id="vaultSearch" type="search" placeholder="Tìm trong Kho" value="${escapeAttr(vs.search)}" autocomplete="off" spellcheck="false" aria-label="Tìm trong Kho"></label>
    </div>
  `;
}

function vaultVisibleItems() {
  const items = vs.items || [];
  const q = vFold(vs.search.trim());
  if (!q) return items;
  return items.filter((i) => vFold(`${i.title} ${i.originalName || ""} ${i.group || ""}`).includes(q));
}

function renderVaultItemsList() {
  if (!vs.items) return `<div class="vault-empty"><p class="muted">Đang đọc danh sách video…</p></div>`;
  if (!vs.items.length) {
    return `
      <div class="vault-empty is-drop">
        ${icon("vault", { size: 34, stroke: 1.6 })}
        <strong>Kho đang trống</strong>
        <span class="muted">Kéo thả video hoặc thư mục vào đây, hoặc bấm Thêm video.</span>
      </div>
    `;
  }
  const items = vaultVisibleItems();
  if (!items.length) return `<div class="vault-empty"><p class="muted">Không tìm thấy video nào khớp “${escapeHtml(vs.search)}”.</p></div>`;
  const groups = new Map();
  for (const item of items) {
    const key = item.group || "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const showHeads = groups.size > 1;
  const keys = [...groups.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b, "vi", { numeric: true })));
  return keys.map((key) => `
    ${showHeads ? `<div class="vault-group-title">${escapeHtml(key || "Khác")} <span class="muted">${groups.get(key).length}</span></div>` : ""}
    <div class="vault-grid">${groups.get(key).map(renderVaultCard).join("")}</div>
  `).join("");
}

function renderVaultCard(item) {
  const selected = vs.selected.includes(item.id);
  const playing = state.player.vault && state.player.vault.id === item.id;
  if (item.broken) {
    return `
      <article class="vault-card is-broken">
        <div class="vault-thumb"><span class="vault-thumb-empty">${icon("warn", { size: 26 })}</span></div>
        <div class="vault-card-body">
          <div class="vault-card-text"><strong>Video bị hỏng</strong><span class="muted up-small">Không đọc được thông tin (${escapeHtml(item.error || "")}).</span></div>
          <div class="vault-card-actions"><button type="button" class="btn icon ghost small" data-vault="delete" data-id="${escapeAttr(item.id)}" title="Xoá" aria-label="Xoá">${icon("trash", { size: 16 })}</button></div>
        </div>
      </article>`;
  }
  const meta = [vBytes(item.size), vRes(item), item.subtitles && item.subtitles.length ? "có phụ đề" : ""].filter(Boolean).join(" · ");
  const progress = item.resume && item.duration ? Math.min(100, (item.resume.position / item.duration) * 100) : 0;
  const saved = item.source && item.source.size > item.size ? Math.round((1 - item.size / item.source.size) * 100) : 0;
  return `
    <article class="vault-card ${selected ? "is-selected" : ""} ${playing ? "is-playing" : ""}">
      <button type="button" class="vault-thumb" data-vault="play" data-id="${escapeAttr(item.id)}" aria-label="Phát ${escapeAttr(item.title)}">
        ${item.thumbUrl ? `<span class="vault-thumb-img" data-vault-thumb="${escapeAttr(item.thumbUrl)}"></span>` : `<span class="vault-thumb-empty">${icon("video", { size: 28 })}</span>`}
        <span class="vault-badges">
          ${vCodec(item) ? `<span class="vault-badge ${item.format !== "keep" ? "is-accent" : ""}">${escapeHtml(vCodec(item))}</span>` : ""}
          ${item.encrypted ? `<span class="vault-badge" title="Đã mã hoá">${icon("lock", { size: 12, stroke: 2.4 })}</span>` : ""}
        </span>
        ${item.duration ? `<span class="vault-duration mono">${formatClock(item.duration)}</span>` : ""}
        ${progress > 1 ? `<span class="vault-resume"><span style="width:${progress.toFixed(1)}%"></span></span>` : ""}
        <span class="vault-play-dot">${icon("play", { size: 18 })}</span>
      </button>
      <div class="vault-card-body">
        <label class="vault-check" title="Chọn"><input type="checkbox" data-vault-select="${escapeAttr(item.id)}" ${selected ? "checked" : ""} aria-label="Chọn ${escapeAttr(item.title)}"></label>
        <div class="vault-card-text">
          <strong title="${escapeAttr(item.title)}">${escapeHtml(item.title)}</strong>
          <span class="muted up-small">${escapeHtml(meta)}${saved > 0 ? ` · nhỏ hơn ${saved}%` : ""}</span>
        </div>
        <div class="vault-card-actions">
          <button type="button" class="btn icon ghost small" data-vault="rename" data-id="${escapeAttr(item.id)}" title="Đổi tên" aria-label="Đổi tên">${icon("edit", { size: 16 })}</button>
          <button type="button" class="btn icon ghost small" data-vault="export" data-id="${escapeAttr(item.id)}" title="Lấy ra khỏi Kho" aria-label="Lấy ra khỏi Kho">${icon("out", { size: 16 })}</button>
          <button type="button" class="btn icon ghost small" data-vault="delete" data-id="${escapeAttr(item.id)}" title="Xoá" aria-label="Xoá">${icon("trash", { size: 16 })}</button>
        </div>
      </div>
    </article>
  `;
}

// ---- rendering: jobs ("Tiến trình") ----------------------------------------------------------------------

function renderVaultJobsToolbar() {
  const active = vaultActiveJobs().length;
  const finished = vs.jobs.some((j) => V_FINISHED.has(j.status));
  const paused = vs.st && vs.st.jobs && vs.st.jobs.paused;
  return `
    <div class="vault-toolbar">
      ${active ? (paused
        ? `<button type="button" class="btn small primary" data-vault="jobs-resume">${icon("play", { size: 15 })}<span>Tiếp tục tất cả</span></button>`
        : `<button type="button" class="btn small" data-vault="jobs-pause">${icon("pause", { size: 15 })}<span>Tạm dừng tất cả</span></button>`) : ""}
      ${finished ? `<button type="button" class="btn small ghost" data-vault="jobs-clear">Xoá các việc đã xong</button>` : ""}
    </div>
  `;
}

function vaultJobProgressText(j) {
  if (j.status === "queued") return "Đang chờ tới lượt";
  if (j.status === "waiting-unlock") return "Chờ mở khoá Kho để tiếp tục";
  const parts = [`${Math.floor(j.percent || 0)}%`];
  if (j.status === "paused") parts.push("tạm dừng");
  else if (j.stage === "encode" && j.encode) {
    if (j.encode.liveFps) parts.push(`${Math.round(j.encode.liveFps)} khung/giây`);
    if (j.encode.speedX) parts.push(`${String(Math.round(j.encode.speedX * 10) / 10).replace(".", ",")}× thời lượng`);
  } else if (j.stage === "analyze") {
    parts.push("đang thử vài đoạn ngắn để chọn mức nén");
  } else if (j.speed > 0) {
    parts.push(`${vBytes(j.speed)}/s`);
  }
  if (j.count) parts.push(`${j.doneCount || 0}/${j.count} video`);
  if (j.etaSec != null && j.status === "running") parts.push(`còn khoảng ${vDuration(j.etaSec) || "vài giây"}`);
  return parts.join(" · ");
}

function vaultEncodeLine(j) {
  const e = j.encode;
  if (!e) return "";
  const format = e.format === "av1" ? "AV1" : "HEVC";
  const bits = [`${format} · ${escapeHtml(e.label || e.encoder || "")}`, e.quality === "compact" ? "Nhỏ gọn hơn" : "Như bản gốc"];
  if (e.vmaf) bits.push(`chất lượng đo được ${String(e.vmaf).replace(".", ",")} (mục tiêu ${e.target})`);
  // Known right after the analysis, long before the encode ends (the finished card shows the real numbers).
  if (e.predictedTotal > 0 && !e.keptOriginal && j.status !== "done" && j.size > 0) {
    const pct = Math.round((1 - e.predictedTotal / j.size) * 100);
    bits.push(`dự kiến còn khoảng ${vBytes(e.predictedTotal)}${pct > 0 ? ` (nhỏ hơn ${pct}%)` : ""}`);
  }
  if (e.fallbackFrom) bits.push(`đã chuyển từ ${escapeHtml(e.fallbackFrom)} vì lỗi`);
  return `<div class="vault-job-encode muted up-small">${bits.join(" · ")}</div>`;
}

function vaultJobResult(j) {
  if (j.status === "error") return `<div class="vault-job-msg is-danger">${escapeHtml((j.error && j.error.message) || "Lỗi.")}</div>`;
  if (j.status === "cancelled") return `<div class="vault-job-msg muted">Đã huỷ. Video gốc vẫn còn nguyên.</div>`;
  if (j.status !== "done" || !j.result) return "";
  const r = j.result;
  let text = "";
  if (j.type === "import") {
    if (r.keptOriginal) text = `Giữ nguyên bản gốc: ${(j.encode && j.encode.reason) || "nén lại không nhỏ hơn đáng kể."}`;
    else if (r.format && r.format !== "keep") text = `${vBytes(r.sizeBefore)} → ${vBytes(r.sizeAfter)}${r.saved > 0 ? ` · tiết kiệm ${vBytes(r.saved)} (${Math.round((r.saved / r.sizeBefore) * 100)}%)` : ""}`;
    else text = `Đã chuyển ${vBytes(r.sizeBefore)}${r.encrypted ? " · đã mã hoá" : ""}`;
  } else if (j.type === "export") {
    text = `Đã lưu: ${r.path || ""}${j.options && j.options.removeFromVault ? " · đã xoá khỏi Kho" : ""}`;
  } else if (j.type === "encrypt-all" || j.type === "decrypt-all") {
    text = `Đã chuyển đổi ${r.converted || 0} video${j.type === "decrypt-all" && j.options && j.options.removeLockOnDone ? " · đã tắt khoá" : ""}`;
  } else if (j.type === "move") {
    text = `Kho đã chuyển sang ${r.dir || ""}`;
  }
  const warn = j.warning ? `<div class="vault-job-msg is-warn">${escapeHtml(j.warning.message)}</div>` : "";
  return `<div class="vault-job-msg is-ok">${escapeHtml(text)}</div>${warn}`;
}

function renderVaultJob(j) {
  const active = V_ACTIVE.has(j.status);
  const stages = Array.isArray(j.stages) ? j.stages : [];
  const now = stages.findIndex((s) => s.key === j.stage);
  const stageHtml = stages.length > 1 ? `<div class="vault-stages">${stages.map((s, i) => {
    const cls = j.status === "done" || (now >= 0 && i < now) ? "is-done" : i === now && active ? "is-now" : "";
    return `<span class="vault-stage ${cls}">${escapeHtml(s.label)}</span>`;
  }).join("")}</div>` : "";
  let actions = "";
  if (active) actions = `<button type="button" class="btn small danger-text" data-vault="job-cancel" data-id="${escapeAttr(j.id)}">Huỷ</button>`;
  else {
    if (j.status === "error" || j.status === "cancelled") actions += `<button type="button" class="btn small" data-vault="job-retry" data-id="${escapeAttr(j.id)}">${icon("retry", { size: 14 })}<span>Thử lại</span></button>`;
    if (j.status === "done" && j.type === "import" && j.result && j.result.itemId) actions += `<button type="button" class="btn small" data-vault="job-play" data-id="${escapeAttr(j.result.itemId)}">${icon("play", { size: 14 })}<span>Xem</span></button>`;
    if (j.status === "done" && j.type === "export" && j.result && j.result.path) actions += `<button type="button" class="btn small" data-vault="job-reveal" data-value="${escapeAttr(j.result.path)}">${icon("folder", { size: 14 })}<span>Mở thư mục</span></button>`;
    actions += `<button type="button" class="btn small ghost" data-vault="job-remove" data-id="${escapeAttr(j.id)}">Xoá khỏi danh sách</button>`;
  }
  return `
    <div class="vault-job is-${j.status}" data-vault-job="${escapeAttr(j.id)}">
      <div class="vault-job-head">
        <div class="vault-job-title"><span class="up-tag">${escapeHtml(V_JOB_TYPES[j.type] || j.type)}</span><strong title="${escapeAttr(j.detail || j.name)}">${escapeHtml(j.currentName && active ? `${j.name}: ${j.currentName}` : j.name)}</strong></div>
        <span class="vault-job-status is-${j.status}">${V_STATUS[j.status] || j.status}</span>
      </div>
      ${stageHtml}
      ${active ? `<div class="up-bar ${j.status !== "running" ? "is-paused" : ""}"><span data-vj-bar style="width:${Math.min(100, j.percent || 0).toFixed(1)}%"></span></div>
      <div class="vault-job-meta muted up-small" data-vj-text>${escapeHtml(vaultJobProgressText(j))}</div>` : ""}
      ${vaultEncodeLine(j)}
      ${vaultJobResult(j)}
      <div class="vault-job-actions">${actions}</div>
    </div>
  `;
}

function renderVaultJobs() {
  if (!vs.jobs.length) {
    return `<div class="vault-empty"><strong>Chưa có việc nào</strong><span class="muted">Khi chuyển video vào Kho, lấy ra hoặc đổi thư mục, tiến trình hiện ở đây. Vẫn dùng app bình thường được trong lúc chạy.</span></div>`;
  }
  const order = (j) => (j.status === "running" || j.status === "paused" ? 0 : V_ACTIVE.has(j.status) ? 1 : 2);
  const jobs = vs.jobs.slice().sort((a, b) => order(a) - order(b) || (order(a) === 2 ? (b.finishedAt || 0) - (a.finishedAt || 0) : (a.createdAt || 0) - (b.createdAt || 0)));
  return `<div class="vault-jobs">${jobs.map(renderVaultJob).join("")}</div>`;
}

function patchVaultJobs() {
  const badge = document.querySelector("[data-vault-nav-badge]");
  if (badge && vaultActiveJobs().length) badge.textContent = vaultNavBadgeText();
  if (state.screen !== "vault") return;
  const banner = document.querySelector("[data-vault-banner]");
  if (banner) banner.textContent = vaultBannerText();
  for (const j of vs.jobs) {
    const row = document.querySelector(`[data-vault-job="${CSS.escape(j.id)}"]`);
    if (!row) continue;
    const bar = row.querySelector("[data-vj-bar]");
    if (bar) bar.style.width = `${Math.min(100, j.percent || 0).toFixed(1)}%`;
    const text = row.querySelector("[data-vj-text]");
    if (text) text.textContent = vaultJobProgressText(j);
  }
}

// ---- rendering: settings ---------------------------------------------------------------------------------

function renderVaultSettings() {
  if (!vaultApi) return "";
  const s = vs.st;
  if (!s) return "";
  const prefs = s.prefs || {};
  const ready = s.status === "ready";
  const locked = ready && s.hasLock && s.locked;
  const busy = vaultActiveJobs().length > 0;
  const stats = s.stats || { count: 0, bytes: 0 };
  const folderHint = !s.configured
    ? "Chưa chọn thư mục."
    : !ready
      ? escapeHtml((s.error && s.error.message) || "Chưa mở được Kho.")
      : `${s.free ? `${vDrive(s.dir)} còn ${vBytes(s.free.free)} trống · ` : ""}${stats.count} video, ${vBytes(stats.bytes)}`;
  let lockButtons;
  if (!ready) lockButtons = `<span class="muted up-small">Mở được Kho rồi mới đặt khoá.</span>`;
  else if (!s.hasLock) lockButtons = `<button type="button" class="btn secondary" data-vault="lock-enable">${icon("lock", { size: 16 })}<span>Bật khoá…</span></button>`;
  else if (locked) lockButtons = `<button type="button" class="btn secondary" data-screen="vault">${icon("unlock", { size: 16 })}<span>Mở khoá để đổi</span></button>`;
  else {
    lockButtons = `
      <button type="button" class="btn small" data-vault="lock-change">Đổi mã PIN</button>
      <button type="button" class="btn small" data-vault="lock-recovery">Mã khôi phục mới</button>
      <button type="button" class="btn small danger-text" data-vault="lock-disable">Tắt khoá</button>`;
  }
  const formatOk = (k) => k === "keep" || !vs.encoders || Boolean(vs.encoders[k]);
  return `
    <div class="settings-divider" role="separator"></div>
    <section class="card settings-card vault-settings" aria-labelledby="vaultSettingsTitle">
      <div class="vault-settings-head">
        <div class="setting-text">
          <h2 class="h2" id="vaultSettingsTitle">Kho riêng</h2>
          <span class="setting-hint">Thư mục video riêng tư: khoá bằng mã PIN, nén lại để tiết kiệm dung lượng, xem được trên iPhone khi đang mở.</span>
        </div>
        <button type="button" class="btn secondary" data-screen="vault">${icon("vault", { size: 16 })}<span>Mở Kho riêng</span></button>
      </div>
      <div class="vault-settings-grid">
        <div class="vault-settings-col">
          <div class="setting-row">
            <div class="setting-text"><span class="setting-label">Thư mục Kho</span><span class="setting-mono" title="${escapeAttr(s.dir || "")}">${escapeHtml(s.dir || "Chưa chọn")}</span><span class="setting-hint">${folderHint}</span></div>
            <button type="button" class="btn secondary" data-vault="choose-folder" ${busy ? 'disabled title="Chờ các việc trong Tiến trình xong"' : ""}>${s.configured ? "Đổi…" : "Chọn…"}</button>
          </div>
          <div class="setting-stack is-divided">
            <div class="setting-text"><span class="setting-label" id="vaultFormatLabel">Định dạng mặc định khi chuyển vào Kho</span><span class="setting-hint">${escapeHtml((V_FORMATS[prefs.format] || V_FORMATS.keep).desc)}</span></div>
            <div class="segmented is-wide" role="group" aria-labelledby="vaultFormatLabel">
              ${["keep", "hevc", "av1"].map((k) => vSeg("pref-format", k, V_FORMATS[k].name, (prefs.format || "keep") === k, !formatOk(k))).join("")}
            </div>
          </div>
          <div class="setting-stack is-divided">
            <div class="setting-text"><span class="setting-label" id="vaultQualityLabel">Chất lượng khi nén</span><span class="setting-hint">${escapeHtml((V_QUALITY[prefs.quality] || V_QUALITY.visual).desc)}</span></div>
            <div class="segmented is-wide" role="group" aria-labelledby="vaultQualityLabel">
              ${["visual", "compact"].map((k) => vSeg("pref-quality", k, V_QUALITY[k].name, (prefs.quality || "visual") === k)).join("")}
            </div>
          </div>
          <div class="setting-row is-divided">
            <div class="setting-text"><span class="setting-label">Hiện trên iPhone (Remote)</span><span class="setting-hint">Chỉ khi Kho đang mở trên máy tính. Khoá Kho là iPhone mất quyền xem ngay.</span></div>
            ${vSwitch("pref-remote", prefs.remote !== false, "Hiện Kho riêng trên iPhone")}
          </div>
        </div>
        <div class="vault-settings-col">
          <div class="setting-stack">
            <div class="setting-text"><span class="setting-label">Khoá bằng mã PIN</span><span class="setting-hint">${ready && s.hasLock ? (s.deviceProtected ? "Đang bật · video được mã hoá, mã PIN gắn với máy này (Windows bảo vệ)." : "Đang bật · video được mã hoá.") : "Đang tắt · ai mở thư mục Kho cũng xem được video."}</span></div>
            <div class="vault-lock-buttons">${lockButtons}</div>
          </div>
          <div class="setting-stack is-divided">
            <div class="setting-text"><span class="setting-label" id="vaultAutoLockLabel">Tự khoá khi không dùng</span><span class="setting-hint">Không khoá giữa lúc đang xem video hoặc đang chuyển video.</span></div>
            <div class="segmented is-wide vault-seg-4" role="group" aria-labelledby="vaultAutoLockLabel">
              ${V_AUTOLOCK.map(([v, label]) => vSeg("pref-autolock", String(v), label, Number(prefs.autoLockMin) === v, !(ready && s.hasLock))).join("")}
            </div>
          </div>
          <div class="setting-row is-divided">
            <div class="setting-text"><span class="setting-label">Khoá khi khoá màn hình Windows</span><span class="setting-hint">Cả khi máy ngủ (Sleep).</span></div>
            ${vSwitch("pref-screenlock", prefs.lockOnScreenLock !== false, "Khoá khi khoá màn hình Windows", !(ready && s.hasLock))}
          </div>
          ${renderVaultKnownList(true)}
        </div>
      </div>
    </section>
  `;
}

// ---- rendering: dialogs --------------------------------------------------------------------------------

function vaultModalKey() {
  const m = vs.modal;
  if (!m) return "";
  return `vault-${m.type}${m.loading ? ":loading" : ""}`;
}

function renderVaultModals() {
  const m = vs.modal;
  if (!m) return "";
  switch (m.type) {
    case "import": return renderVaultImportDialog(m);
    case "folder": return renderVaultFolderDialog(m);
    case "recovery": return renderVaultRecoveryDialog(m);
    case "pin-new":
    case "pin-change":
    case "pin-ask": return renderVaultPinDialog(m);
    case "rename": return renderVaultRenameDialog(m);
    case "delete": return renderVaultDeleteDialog(m);
    case "export": return renderVaultExportDialog(m);
    case "lock-jobs": return renderVaultLockJobsDialog();
    default: return "";
  }
}

function vDialog(content, { narrow = false, cls = "", label = "vaultDialogTitle" } = {}) {
  return `
    <div class="dialog-overlay" role="presentation">
      <section class="dialog ${narrow ? "is-narrow" : ""} vault-dialog ${cls}" role="dialog" aria-modal="true" aria-labelledby="${label}">
        ${content}
      </section>
    </div>
  `;
}

function vDialogHead(title, sub = "", closable = true) {
  return `
    <div class="dialog-head">
      <div class="dialog-titles"><h2 class="h2" id="vaultDialogTitle">${title}</h2>${sub ? `<span class="muted up-small">${sub}</span>` : ""}</div>
      ${closable ? `<button type="button" class="btn icon ghost" data-vault="modal-close" aria-label="Đóng">${icon("x", { size: 18 })}</button>` : ""}
    </div>
  `;
}

function vaultImportEstimate(m) {
  const files = vaultImportChosen(m);
  const encrypted = m.prep && m.prep.encrypted;
  const ratio = m.format === "av1" ? 0.45 : m.format === "hevc" ? 0.6 : 1;
  let need = 0;
  for (const f of files) {
    if (m.format === "keep" && !encrypted && m.deleteOriginal && f.sameVolume) continue; // a plain rename
    need += (f.size || 0) * ratio;
  }
  return { files, need, size: files.reduce((sum, f) => sum + (f.size || 0), 0), duration: files.reduce((sum, f) => sum + (f.duration || 0), 0) };
}

function renderVaultImportDialog(m) {
  if (m.loading) {
    return vDialog(`${vDialogHead("Chuyển vào Kho riêng")}<div class="vault-wait"><div class="up-bar is-indeterminate"><span></span></div><span class="muted">Đang đọc các video…</span></div>`, { cls: "vault-import" });
  }
  if (!m.prep) {
    return vDialog(`${vDialogHead("Chuyển vào Kho riêng")}<div class="inline-error">${escapeHtml(m.error || "Không đọc được các file này.")}</div><div class="up-dialog-actions"><button type="button" class="btn primary" data-vault="modal-close">Đóng</button></div>`, { cls: "vault-import" });
  }
  const p = m.prep;
  const est = vaultImportEstimate(m);
  const free = p.free ? p.free.free : null;
  const short = free !== null && est.need + (p.reserveBytes || 0) > free;
  const encoders = vs.encoders;
  const formatCard = (k) => {
    const on = m.format === k;
    const enc = k === "keep" ? null : encoders ? encoders[k] : undefined;
    const noEncoder = k !== "keep" && encoders && !enc;
    const noPlay = k !== "keep" && !vaultCanPlay(k);
    const blocked = noEncoder || noPlay;
    let line = "";
    if (k !== "keep") {
      if (noEncoder) line = "Máy này không có bộ nén dùng được.";
      else if (noPlay) line = "Máy này không phát được định dạng này.";
      else if (enc === undefined) line = "Đang kiểm tra bộ nén…";
      else line = `Nén bằng ${enc.label}${enc.profile === "uhq" ? " · chế độ nén kỹ nhất của card" : enc.hw ? " · nhanh" : k === "av1" ? " · chậm (có thể lâu hơn thời lượng video)" : " · chậm"}`;
    }
    return `
      <button type="button" class="vault-format ${on ? "is-on" : ""} ${blocked ? "is-blocked" : ""}" data-vault="import-format" data-value="${k}" aria-pressed="${on}" ${blocked ? "disabled" : ""}>
        <span class="vault-format-title"><span class="up-radio" aria-hidden="true"></span><strong>${V_FORMATS[k].name}</strong></span>
        <span class="vault-format-desc">${V_FORMATS[k].desc}</span>
        ${line ? `<span class="vault-format-enc ${blocked ? "is-danger" : ""}">${escapeHtml(line)}</span>` : ""}
      </button>`;
  };
  const formatBlocked = m.format !== "keep" && ((encoders && !encoders[m.format]) || !vaultCanPlay(m.format));
  const rows = p.files.map((f, i) => {
    const checked = !f.error && !m.exclude.includes(i);
    const info = [vBytes(f.size), f.duration ? formatClock(f.duration) : "", vRes(f), vCodec({ format: "keep", videoCodec: f.videoCodec }), f.hdr ? "HDR" : "",
      f.subtitles && f.subtitles.length ? `${f.subtitles.length} phụ đề` : "", f.embeddedSubtitles ? "phụ đề trong file" : ""].filter(Boolean).join(" · ");
    return `
      <label class="vault-import-row ${f.error ? "is-error" : ""} ${checked ? "" : "is-off"}">
        <input type="checkbox" data-vault-include="${i}" ${checked ? "checked" : ""} ${f.error ? "disabled" : ""}>
        <span class="vault-import-text">
          <strong title="${escapeAttr(f.path)}">${escapeHtml(f.name)}</strong>
          <span class="muted up-small">${escapeHtml(info)}${f.group ? ` · ${escapeHtml(f.group)}` : ""}</span>
          ${f.duplicateOf ? `<span class="vault-row-note is-warn">Đã có trong Kho: ${escapeHtml(f.duplicateOf)}</span>` : ""}
          ${f.error ? `<span class="vault-row-note is-danger">${escapeHtml(f.error.message)}</span>` : ""}
        </span>
      </label>`;
  }).join("");
  const notes = [
    p.skipped ? `Bỏ qua ${p.skipped} file không phải video.` : "",
    p.unmatchedSubtitles ? `${p.unmatchedSubtitles} file phụ đề không khớp video nào nên không được chuyển.` : "",
    p.truncated ? "Chỉ lấy 500 video đầu tiên." : ""
  ].filter(Boolean);
  const chosen = est.files.length;
  const sub = `${p.files.length} video · ${vBytes(p.files.reduce((s, f) => s + (f.size || 0), 0))}`;
  return vDialog(`
    ${vDialogHead("Chuyển vào Kho riêng", sub)}
    <div class="vault-import-head">
      <span class="muted up-small">Đã chọn ${chosen}/${p.files.length}</span>
      <button type="button" class="btn small ghost" data-vault="import-all">${m.exclude.length ? "Chọn tất cả" : "Bỏ chọn tất cả"}</button>
    </div>
    <div class="vault-import-list">${rows || `<div class="muted">Không có video nào.</div>`}</div>
    ${notes.length ? `<div class="muted up-small">${notes.map(escapeHtml).join(" ")}</div>` : ""}
    <div class="up-block">
      <div class="up-label">Định dạng trong Kho</div>
      <div class="vault-formats">${["keep", "hevc", "av1"].map(formatCard).join("")}</div>
    </div>
    ${m.format !== "keep" ? `
      <div class="up-block">
        <div class="up-label">Chất lượng</div>
        <div class="up-chips">${["visual", "compact"].map((k) => `<button type="button" class="up-chip ${m.quality === k ? "is-on" : ""}" data-vault="import-quality" data-value="${k}" aria-pressed="${m.quality === k}">${V_QUALITY[k].name}</button>`).join("")}</div>
        <div class="up-explain" role="note"><span class="up-i" aria-hidden="true">i</span><span>${escapeHtml(V_QUALITY[m.quality].desc)} Trước khi nén, ViSUBLY thử vài đoạn ngắn và đo chất lượng để chọn mức nén nhỏ nhất vẫn đạt mục tiêu. Nếu không giữ được chất lượng đó, hoặc file không nhỏ hơn ít nhất 10 %, video được giữ nguyên bản gốc. Phụ đề nằm trong file được giữ lại thành file .srt.</span></div>
      </div>` : ""}
    <label class="vault-check-row">
      <input type="checkbox" data-vault-toggle="deleteOriginal" ${m.deleteOriginal ? "checked" : ""}>
      <span><strong>Xoá bản gốc (chuyển vào Thùng rác)</strong><span class="muted up-small">Chỉ xoá sau khi bản trong Kho đã được đọc lại và kiểm tra đầy đủ.</span></span>
    </label>
    <div class="vault-import-foot">
      <div class="muted up-small">
        ${p.encrypted ? `${icon("lock", { size: 13 })} Video sẽ được mã hoá. ` : "Kho chưa bật khoá: video được chép nguyên. "}
        Cần ${m.format === "keep" ? "" : "khoảng "}${vBytes(est.need)}${free !== null ? ` · ${vDrive(vs.st && vs.st.dir)} còn ${vBytes(free)}` : ""}${m.format !== "keep" && est.duration ? ` · ${est.files.length} video dài ${vDuration(est.duration)}` : ""}
      </div>
      ${short ? `<div class="up-warn is-over" role="alert">${icon("warn", { size: 16 })}<span>Ổ chứa Kho có thể không đủ chỗ (ViSUBLY luôn chừa ${vBytes(p.reserveBytes)} dự phòng và sẽ tự dừng khi ổ sắp đầy).</span></div>` : ""}
      ${m.error ? `<div class="inline-error">${escapeHtml(m.error)}</div>` : ""}
      <div class="up-dialog-actions">
        <button type="button" class="btn ghost" data-vault="modal-close">Huỷ</button>
        <button type="button" class="btn primary" data-vault="import-submit" ${!chosen || m.busy || formatBlocked ? "disabled" : ""}>${m.busy ? "Đang bắt đầu…" : `Chuyển ${chosen} video vào Kho`}</button>
      </div>
    </div>
  `, { cls: "vault-import" });
}

function renderVaultFolderDialog(m) {
  const p = m.plan;
  const cur = p.current;
  const o = p.options || {};
  const busy = m.busy;
  const option = (mode, title, desc, allowed = true, reason = "") => `
    <button type="button" class="vault-option ${allowed ? "" : "is-blocked"}" data-vault="folder-apply" data-value="${mode}" ${!allowed || busy ? "disabled" : ""}>
      <strong>${title}</strong>
      <span class="muted up-small">${desc}</span>
      ${reason ? `<span class="vault-row-note is-danger">${escapeHtml(reason)}</span>` : ""}
    </button>`;
  let body = "";
  if (p.blocked) {
    body = `<div class="inline-error">${escapeHtml(p.blocked.message)}</div>`;
  } else if (p.kind === "same") {
    body = `<p class="muted">Đây đã là thư mục Kho hiện tại.</p>`;
  } else {
    const opts = [];
    if (o.open) {
      const ex = p.existing || {};
      opts.push(option("open", "Mở Kho có sẵn ở đây", `${ex.count || 0} video${ex.hasLock ? " · có khoá (cần mã PIN hoặc mã khôi phục)" : ""}.${cur && cur.available ? " Kho hiện tại vẫn được giữ trong danh sách Kho đã dùng." : ""}`));
    }
    if (o.move) {
      opts.push(option("move", `Chuyển toàn bộ Kho sang đây`, `${cur.count} video, ${vBytes(cur.bytes)}. ${p.sameVolume ? "Cùng ổ đĩa nên chỉ mất vài giây." : "Chép sang, kiểm tra từng file rồi mới xoá ở chỗ cũ."}`, o.move.allowed, o.move.allowed ? "" : o.move.reason));
    }
    if (o.newVault) opts.push(option("new", "Tạo Kho mới trống ở đây", "Giữ nguyên Kho cũ; mở lại được trong Cài đặt › Kho đã dùng."));
    if (o.create) opts.push(option("create", "Tạo Kho ở đây", p.subfolder ? `Thư mục đã có file khác nên ViSUBLY tạo thư mục con “${escapeHtml(p.dir.split(/[\\/]/).pop())}”.` : "Thư mục trống, dùng làm Kho."));
    body = `<div class="vault-options">${opts.join("")}</div>`;
  }
  const warnings = (p.warnings || []).map((w) => `<div class="up-warn">${icon("warn", { size: 16 })}<span>${escapeHtml(w.message)}</span></div>`).join("");
  return vDialog(`
    ${vDialogHead("Thư mục Kho riêng", "", !busy)}
    <div class="vault-plan-dir"><span class="up-label">Thư mục</span><span class="setting-mono" title="${escapeAttr(p.dir)}">${escapeHtml(p.dir)}</span>
      ${p.free ? `<span class="muted up-small">${vDrive(p.dir)} còn ${vBytes(p.free.free)} trống${p.volume && p.volume.fs ? ` · ${escapeHtml(p.volume.fs)}` : ""}</span>` : ""}</div>
    ${warnings}
    ${body}
    ${m.error ? `<div class="inline-error">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions"><button type="button" class="btn ghost" data-vault="modal-close" ${busy ? "disabled" : ""}>${p.blocked || p.kind === "same" ? "Đóng" : "Huỷ"}</button></div>
  `, { narrow: false, cls: "vault-folder" });
}

/** 8 groups of 4 -> two lines of 4 groups (never broken in the middle of a group). */
function vaultCodeLines(code) {
  const groups = String(code || "").split("-");
  if (groups.length < 8) return escapeHtml(code);
  return `<span>${escapeHtml(groups.slice(0, 4).join("-"))}-</span><span>${escapeHtml(groups.slice(4).join("-"))}</span>`;
}

function renderVaultRecoveryDialog(m) {
  return vDialog(`
    ${vDialogHead(m.first ? "Đã bật khoá · lưu mã khôi phục" : "Mã khôi phục mới", "", false)}
    <p class="muted">Mã này mở được Kho khi quên mã PIN, sau khi cài lại Windows hoặc trên máy khác. ViSUBLY không giữ bản nào khác: mất mã này và quên mã PIN thì không lấy lại được video.${m.first ? "" : " Mã cũ không dùng được nữa."}</p>
    <div class="vault-code mono" aria-label="Mã khôi phục">${vaultCodeLines(m.code)}</div>
    <div><button type="button" class="btn secondary" data-vault="copy-code">${icon("copy", { size: 16 })}<span>Sao chép</span></button></div>
    <label class="vault-check-row"><input type="checkbox" data-vault-toggle="saved" ${m.saved ? "checked" : ""}><span><strong>Tôi đã lưu mã này ở nơi an toàn</strong><span class="muted up-small">Ví dụ: trình quản lý mật khẩu, hoặc viết ra giấy cất kỹ.</span></span></label>
    <div class="up-dialog-actions"><button type="button" class="btn primary" data-vault="recovery-done" ${m.saved ? "" : "disabled"}>Xong</button></div>
  `, { narrow: true, cls: "vault-recovery" });
}

function vPinField(id, field, label, value, disabled) {
  return `<label class="vault-field"><span>${label}</span><input class="input vault-pin-small" id="${id}" type="password" inputmode="numeric" maxlength="4" autocomplete="off" data-vault-field="${field}" data-vault-digits data-vault-pinfield value="${escapeAttr(value || "")}" ${disabled ? "disabled" : ""}></label>`;
}

function renderVaultPinDialog(m) {
  let title;
  let text;
  let fields;
  let submit;
  if (m.type === "pin-new") {
    title = "Bật khoá Kho riêng";
    text = "Đặt mã PIN 4 số. Các video đang có trong Kho sẽ được mã hoá (chạy trong Tiến trình). Sau đó ViSUBLY cho bạn một mã khôi phục để lưu lại.";
    fields = vPinField("vaultPin1", "pin1", "Mã PIN", m.pin1, m.busy) + vPinField("vaultPin2", "pin2", "Nhập lại mã PIN", m.pin2, m.busy);
    submit = "Bật khoá";
  } else if (m.type === "pin-change") {
    title = "Đổi mã PIN";
    text = "Mã PIN mới chỉ dùng trên máy này. Mã khôi phục không đổi.";
    fields = vPinField("vaultPinOld", "old", "Mã PIN hiện tại", m.old, m.busy) + vPinField("vaultPin1", "pin1", "Mã PIN mới", m.pin1, m.busy) + vPinField("vaultPin2", "pin2", "Nhập lại mã PIN mới", m.pin2, m.busy);
    submit = "Đổi mã PIN";
  } else if (m.purpose === "disable") {
    title = "Tắt khoá Kho riêng";
    text = "Các video sẽ được giải mã lại (chạy trong Tiến trình); khoá tắt khi xong. Sau đó ai mở thư mục Kho cũng xem được video.";
    fields = vPinField("vaultPinAsk", "pin", "Mã PIN", m.pin, m.busy);
    submit = "Tắt khoá";
  } else {
    title = "Tạo mã khôi phục mới";
    text = "Mã khôi phục cũ sẽ không dùng được nữa.";
    fields = vPinField("vaultPinAsk", "pin", "Mã PIN", m.pin, m.busy);
    submit = "Tạo mã mới";
  }
  return vDialog(`
    ${vDialogHead(title, "", !m.busy)}
    <p class="muted">${text}</p>
    <div class="vault-pin-fields">${fields}</div>
    ${m.error ? `<div class="inline-error" role="alert">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions">
      <button type="button" class="btn ghost" data-vault="modal-close" ${m.busy ? "disabled" : ""}>Huỷ</button>
      <button type="button" class="btn ${m.purpose === "disable" ? "danger-text" : "primary"}" data-vault="pin-submit" ${m.busy ? "disabled" : ""}>${m.busy ? "Đang xử lý…" : submit}</button>
    </div>
  `, { narrow: true });
}

function renderVaultRenameDialog(m) {
  return vDialog(`
    ${vDialogHead("Đổi tên", "", !m.busy)}
    <label class="vault-field"><span>Tên hiển thị trong Kho</span><input class="input" id="vaultRenameInput" data-vault-field="title" value="${escapeAttr(m.title)}" maxlength="200" autocomplete="off" ${m.busy ? "disabled" : ""}></label>
    ${m.error ? `<div class="inline-error">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions">
      <button type="button" class="btn ghost" data-vault="modal-close">Huỷ</button>
      <button type="button" class="btn primary" data-vault="rename-submit" ${m.busy ? "disabled" : ""}>Lưu</button>
    </div>
  `, { narrow: true });
}

function renderVaultDeleteDialog(m) {
  const items = m.ids.map(findVaultItem).filter(Boolean);
  const size = items.reduce((sum, i) => sum + (i.size || 0), 0);
  const name = items.length === 1 ? `“${escapeHtml(items[0].title || "Video")}”` : `${m.ids.length} video`;
  return vDialog(`
    ${vDialogHead("Xoá khỏi Kho?", "", !m.busy)}
    <p class="muted">Xoá hẳn ${name}${size ? ` (${vBytes(size)})` : ""} khỏi Kho. Video không vào Thùng rác và không lấy lại được. Muốn giữ video thì dùng Lấy ra.</p>
    ${m.error ? `<div class="inline-error">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions">
      <button type="button" class="btn ghost" data-vault="modal-close">Huỷ</button>
      <button type="button" class="btn danger" data-vault="delete-submit" ${m.busy ? "disabled" : ""}>${m.busy ? "Đang xoá…" : "Xoá hẳn"}</button>
    </div>
  `, { narrow: true });
}

function renderVaultExportDialog(m) {
  const items = m.ids.map(findVaultItem).filter(Boolean);
  const size = items.reduce((sum, i) => sum + (i.size || 0), 0);
  const short = m.free && m.free.free < size + 100 * 1024 * 1024;
  return vDialog(`
    ${vDialogHead("Lấy video ra khỏi Kho", `${items.length} video · ${vBytes(size)}`, !m.busy)}
    <p class="muted">Video được giải mã (nếu Kho có khoá) và lưu thành file bình thường, kèm phụ đề.</p>
    <div class="setting-row">
      <div class="setting-text"><span class="setting-label">Lưu vào</span><span class="setting-mono">${escapeHtml(m.dir || "Chưa chọn")}</span>${m.free ? `<span class="setting-hint">Còn ${vBytes(m.free.free)} trống</span>` : ""}</div>
      <button type="button" class="btn secondary" data-vault="export-dir">${m.dir ? "Đổi…" : "Chọn…"}</button>
    </div>
    ${short ? `<div class="up-warn is-over">${icon("warn", { size: 16 })}<span>Ổ này không đủ chỗ.</span></div>` : ""}
    <label class="vault-check-row"><input type="checkbox" data-vault-toggle="removeFromVault" ${m.removeFromVault ? "checked" : ""}><span><strong>Xoá khỏi Kho sau khi lấy ra</strong><span class="muted up-small">Chỉ xoá khi file lấy ra đã được kiểm tra khớp với bản trong Kho.</span></span></label>
    ${m.error ? `<div class="inline-error">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions">
      <button type="button" class="btn ghost" data-vault="modal-close">Huỷ</button>
      <button type="button" class="btn primary" data-vault="export-submit" ${!m.dir || m.busy || short ? "disabled" : ""}>Lấy ra</button>
    </div>
  `, { narrow: true });
}

function renderVaultLockJobsDialog() {
  return vDialog(`
    ${vDialogHead("Khoá Kho ngay?")}
    <p class="muted">Đang có video được chuyển vào Kho. Khoá bây giờ sẽ dừng việc đó; nó chạy lại từ đầu sau khi mở khoá. Video gốc vẫn còn nguyên.</p>
    <div class="up-dialog-actions">
      <button type="button" class="btn ghost" data-vault="modal-close">Thôi</button>
      <button type="button" class="btn primary" data-vault="lock-force">${icon("lock", { size: 16 })}<span>Vẫn khoá</span></button>
    </div>
  `, { narrow: true });
}

// ---- downloads straight into the vault (app.js capture dialog + "Tải xuống" rows) ----------------------------

/** True when a download can be sent to the vault now (set up and reachable; it may be locked). */
function vaultAcceptsDownloads() {
  const st = vs.st;
  return Boolean(st && st.configured && st.status === "ready" && !st.moving);
}

/** The "Lưu thẳng vào Kho riêng" row of the capture dialog; "" when no vault is set up. */
function renderVaultCaptureSwitch(on, busy) {
  const st = vs.st;
  if (!st || !st.configured) return "";
  const ready = vaultAcceptsDownloads();
  const format = (st.prefs && st.prefs.format) || "keep";
  const how = format === "hevc" ? "nén HEVC" : format === "av1" ? "nén AV1" : "giữ nguyên định dạng";
  let note;
  if (!ready) note = "Kho riêng chưa sẵn sàng. Mở mục Kho riêng để kiểm tra.";
  else if (st.locked) note = `Tải xong sẽ chờ bạn mở khoá Kho rồi chuyển vào (${how}).`;
  else note = `Tải xong tự chuyển vào Kho (${how}), không để lại file ở thư mục tải.`;
  const value = Boolean(on && ready);
  return `
    <div class="capture-vault ${value ? "is-on" : ""}">
      <span class="capture-vault-icon" aria-hidden="true">${icon("lock", { size: 16 })}</span>
      <div class="capture-vault-text">
        <strong>Lưu thẳng vào Kho riêng</strong>
        <span>${escapeHtml(note)}</span>
      </div>
      <button type="button" class="switch ${value ? "is-on" : ""}" role="switch" aria-checked="${value}" aria-label="Lưu thẳng vào Kho riêng" data-action="toggle-capture-vault" ${busy || !ready ? "disabled" : ""}><span class="switch-knob"></span></button>
    </div>`;
}

/** Status of a "Tải xuống" row whose video goes to the vault: { text, cls, pending } or null. */
function vaultDownloadStatus(item) {
  if (!item || !item.toVault || item.status !== "done") return null;
  const v = item.vault || {};
  switch (v.state) {
    case "running": return { text: "Đang chuyển vào Kho riêng…", cls: "is-warn", pending: true };
    case "waiting-unlock": return { text: "Chờ mở khoá Kho riêng", cls: "is-warn", pending: true };
    case "paused": return { text: "Kho riêng đang tạm dừng", cls: "is-warn", pending: true };
    case "moving-out": return { text: "Đang lưu về thư mục tải…", cls: "is-warn", pending: true };
    case "failed": return { text: "Xong · chưa vào Kho riêng", cls: "is-danger", pending: false, error: v.error || "" };
    default: return { text: "Chờ chuyển vào Kho riêng", cls: "is-warn", pending: true };
  }
}
