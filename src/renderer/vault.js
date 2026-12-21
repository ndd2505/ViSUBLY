// "Kho riêng" (Vault) screen, its dialogs, the Settings section and the player hooks (renderer).
// Loaded after app.js and upscale.js; uses their globals: state, root, render, refreshSidebar, setScreen, icon,
// escapeHtml, escapeAttr, showToast, formatBytes, formatClock, parseSrt, modalKey, desktop.
// Job progress patches the DOM in place; thumbnails are kept as <img> elements across re-renders.
"use strict";

const vaultApi = desktop.vault;
const V_ACTIVE = new Set(["queued", "running", "paused", "waiting-unlock"]);
const V_PREEMPTABLE = new Set(["import", "encrypt-all", "decrypt-all", "previews"]); // vault-jobs.js PREEMPTABLE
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
const V_JOB_TYPES = { import: "Chuyển vào Kho", export: "Lấy ra", "encrypt-all": "Mã hoá Kho", "decrypt-all": "Giải mã Kho", move: "Đổi thư mục Kho", previews: "Video xem trước", "move-drive": "Chuyển sang ổ khác", check: "Kiểm tra Kho", repair: "Thay bằng bản gốc" };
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
  search: "",
  selected: [],
  encoders: null,
  pin: "",
  pinError: "",
  pinBusy: false,
  recovery: null, // { code, pin, error, busy } on the lock screen
  waitUntil: 0,
  modal: null,
  cloudFetches: new Map() // Kho trên iCloud GĐ4: item id -> { id, title, keep, play, startedAt } while it comes down
};
const vs = state.vault;
const V_SPIN_MS = 900; // one turn of .vault-mv-spin (styles.css)
const vaultThumbCache = new Map(); // thumb URL -> <img> (survives re-renders, dropped on lock)
let vaultWaitTimer = null;
let vaultResumeSaved = { id: "", at: 0 };

// ---- small helpers -----------------------------------------------------------------------------------

/** Sizes in the vault use the Vietnamese decimal comma (5,96 GB). */
function vBytes(bytes) {
  return (formatBytes(bytes) || "0 B").replace(".", ",");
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

/** Thẻ Sub: subtitle files kept with the video, or "Có phụ đề sẵn" (set by hand, or tracks inside the file). */
function vHasSub(item) {
  return Boolean(item && ((item.subtitles && item.subtitles.length) || item.subMark));
}

function vSubTitle(item) {
  const n = (item.subtitles || []).length;
  if (n) return `${n} phụ đề${item.subMark ? " · có phụ đề sẵn trong video" : ""}`;
  return "Có phụ đề sẵn trong video";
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

// ---- lock / unlock animation ------------------------------------------------------------------------
// Time-based phases, so the frequent sidebar/screen re-renders resume an animation where it was
// (--va = time already played) instead of restarting it.
const V_UNLOCK_MS = 850; // PIN screen stays under the unlock animation (vault-fx.js) until the egg bursts
const V_REVEAL_MS = 650; // vault content rises, "Tiến trình" slides into the sidebar
const V_LOCK_MS = 650; // "Tiến trình" and "Khoá nhanh" slide out of the sidebar
// Bảo mật Kho (1.11): the PIN of this PC is 4 / 6 / 8 digits or a password (state.pin); the 6-digit code may follow.
const V_CODE_HINT = "Mở ứng dụng xác thực trên điện thoại (Google Authenticator…), xem dòng “ViSUBLY · Kho riêng”.";

/** { kind: "digits", length } | { kind: "text" } of this PC's PIN (4 digits for a Kho locked before 1.11). */
function vPinSpec() {
  const p = vs.st && vs.st.pin;
  if (p && p.kind === "text") return { kind: "text" };
  if (p && p.kind === "digits" && [4, 6, 8].includes(p.length)) return { kind: "digits", length: p.length };
  return { kind: "digits", length: 4 };
}
function vPinHint(spec = vPinSpec()) {
  return spec.kind === "text" ? "Nhập mật khẩu của Kho để mở" : `Nhập mã PIN ${spec.length} số để mở`;
}
/** "Mã PIN 6 số" / "Mật khẩu": a PIN of this kind, for labels. */
function vPinName(spec = vPinSpec()) {
  return spec.kind === "text" ? "Mật khẩu" : `Mã PIN ${spec.length} số`;
}
/** A typed PIN fits the kind: null, or the sentence to show. fresh: a new PIN being chosen. */
function vPinProblem(pin, spec = vPinSpec(), { fresh = false } = {}) {
  const text = String(pin || "").trim();
  if (spec.kind === "text") return text.length >= 8 ? null : `${fresh ? "Mật khẩu mới" : "Mật khẩu"} phải có từ 8 ký tự.`;
  return new RegExp(`^\\d{${spec.length}}$`).test(text) ? null : `${fresh ? "Mã PIN mới" : "Mã PIN"} phải gồm đúng ${spec.length} chữ số.`;
}
let vaultAnimTimer = null;

function vaultReducedMotion() {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/** { phase: "opening" | "revealing" | "locking" | "", style } for the element that carries the animation. */
function vaultAnim() {
  const a = vs.anim;
  if (!a) return { phase: "", style: "" };
  const t = performance.now() - a.at;
  let phase = "";
  let played = t;
  if (a.kind === "unlock") {
    if (t < V_UNLOCK_MS) phase = "opening";
    else if (t < V_UNLOCK_MS + V_REVEAL_MS) {
      phase = "revealing";
      played = t - V_UNLOCK_MS;
    }
  } else if (t < V_LOCK_MS) {
    phase = "locking";
  }
  return { phase, style: phase ? `style="--va:${Math.max(0, Math.round(played))}ms"` : "" };
}

function startVaultAnim(kind) {
  if (vs.anim && vs.anim.kind === kind && performance.now() - vs.anim.at < 1500) return;
  // "Phím khẩn cấp": the Kho locks at once, nothing moves.
  if (kind === "lock" && vs.noFxUntil > performance.now()) {
    vs.anim = null;
    return;
  }
  clearTimeout(vaultAnimTimer);
  vaultAnimTimer = null;
  vaultMaybePlayFx(kind);
  if (vaultReducedMotion()) {
    vs.anim = null;
    return;
  }
  const at = performance.now();
  vs.anim = { kind, at };
  // Re-render at each phase boundary; the last one also drops the leaving "Tiến trình" item.
  const steps = kind === "unlock" ? [V_UNLOCK_MS, V_UNLOCK_MS + V_REVEAL_MS] : [V_LOCK_MS];
  const next = (i) => {
    vaultAnimTimer = setTimeout(() => {
      if (!vs.anim || vs.anim.at !== at) return;
      const last = i === steps.length - 1;
      if (last) vs.anim = null;
      vaultRerender();
      if (!last) next(i + 1);
    }, Math.max(0, at + steps[i] - performance.now()));
  };
  next(0);
}

/**
 * Full-screen egg animation (vault-fx.js). Unlock: always, from the PIN screen. Lock: when the user asked for it
 * (Khoá ngay, Khoá nhanh, Ctrl+L) or Kho riêng is on screen; never for a background auto-lock elsewhere.
 */
function vaultMaybePlayFx(kind) {
  if (typeof vaultFxPlay !== "function" || document.visibilityState !== "visible") return;
  const asked = vs.fxWanted && performance.now() - vs.fxWanted < 5000;
  if (kind === "unlock" ? state.screen !== "vault" : !(asked || vaultOnScreen())) return;
  vs.fxWanted = 0;
  vaultFxPlay(kind, {
    onEnd: (skipped) => {
      if (kind === "unlock") {
        if (skipped && vs.anim && vs.anim.kind === "unlock") {
          clearTimeout(vaultAnimTimer);
          vs.anim = null;
        }
        vaultRerender();
        return;
      }
      // Lock: the PIN screen egg takes over from the flying one and settles.
      const hero = document.querySelector("[data-vault-hero]");
      if (hero) {
        hero.classList.remove("is-hid");
        hero.classList.add("is-drop");
        setTimeout(() => hero.classList.remove("is-drop"), 520);
      }
      setTimeout(focusVaultPin, 0);
    }
  });
}

function vaultCanQuickLock() {
  const s = vs.st;
  return Boolean(vaultApi && s && s.status === "ready" && s.hasLock && !s.locked);
}

function vaultQuickLockSvg() {
  return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path class="vql-sh" d="M8 11V8a4 4 0 0 1 8 0v3"/><circle cx="12" cy="16" r="1" fill="currentColor" stroke="none"/></svg>`;
}

function vaultLockSvg(size) {
  return `<svg class="vault-lock-svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="vault-lock-shackle" d="M8 11V8a4 4 0 0 1 8 0v3"/><rect x="5" y="11" width="14" height="10" rx="2"/><circle cx="12" cy="16" r="1.2" fill="currentColor" stroke="none"/></svg>`;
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

function vaultOnScreen() {
  return state.screen === "vault" || state.screen === "vault-jobs";
}

/** Kho riêng is locked: downloads bound for it must not show their names anywhere (Tải xuống, Trang chủ). */
function vaultHidesDownloads() {
  const st = vs.st;
  return Boolean(st && st.status === "ready" && st.hasLock && st.locked);
}

function vaultRerender() {
  // Tải xuống / Trang chủ hide or show the rows of downloads going into the vault when it locks or unlocks: patched
  // in place there, so a "Tải video này?" dialog open over them is not rebuilt.
  if (vaultOnScreen() || state.screen === "settings" || String(modalKey()).startsWith("vault-")) render();
  else if ((state.screen === "download" || state.screen === "home") && typeof patchScreen === "function" && patchScreen()) refreshSidebar();
  else if (state.screen === "download" || state.screen === "home") render();
  else if (typeof refreshSidebar === "function") refreshSidebar();
}

function applyVaultState(s) {
  if (!s) return;
  const prev = vs.st;
  vs.st = s;
  vs.encryptSettling = false;
  const wasLocked = Boolean(prev && prev.status === "ready" && prev.hasLock && prev.locked);
  const isLocked = Boolean(s.status === "ready" && s.hasLock && s.locked);
  if (prev && prev.status === "ready" && s.status === "ready" && wasLocked !== isLocked) startVaultAnim(isLocked ? "lock" : "unlock");
  if (!vaultReady()) {
    vs.items = null;
    vs.itemsKey = null;
    vs.selected = [];
    if (prev && prev.mediaKey && !s.mediaKey) dropVaultThumbs();
  } else {
    const keyChanged = vs.itemsKey && s.mediaKey && vs.itemsKey !== s.mediaKey;
    const countChanged = prev && prev.stats && s.stats && prev.stats.count !== s.stats.count;
    const here = (st) => ((st && st.members) || []).map((m) => `${m.id}:${m.present ? 1 : 0}`).join(",");
    const drivesChanged = Boolean(prev) && here(prev) !== here(s);
    if (drivesChanged) noteVaultDrivesBack(prev, s);
    if (keyChanged) dropVaultThumbs();
    if (!vs.items || keyChanged || countChanged || drivesChanged) {
      if (state.screen === "vault" || vs.items) loadVaultItems();
    }
  }
  if (s.waitMs > 0) startVaultWait(s.waitMs);
  if (vs.codeStep && !(s.totp && s.totp.pending)) resetVaultCodeStep();
  if (vs.modal && vs.modal.needsOpen && !vaultReady()) vs.modal = null;
  maybeOpenHaltedMove();
  vaultRerender();
}

function applyVaultJobs(list) {
  const prev = vs.jobs;
  vs.jobs = Array.isArray(list) ? list : [];
  const sig = (arr) => arr.map((j) => `${j.id}:${j.order}:${j.status}:${j.pauseWanted ? 1 : 0}:${j.stage}:${j.duration || 0}:${j.size || 0}:${j.error ? 1 : 0}:${j.warning ? 1 : 0}:${(j.encode && j.encode.encoder) || ""}:${(j.encode && j.encode.q) || ""}:${(j.lanes || []).join(",")}:${j.ahead ? `${j.ahead.status}${j.ahead.keptOriginal ? "k" : ""}` : ""}${j.note ? ":n" : ""}:${j.type === "move-drive" ? `${j.doneCount}/${j.failedCount}/${(j.items || []).map((it) => it.st.slice(0, 2)).join("")}` : ""}`).join("|");
  const movedMore = vs.jobs.some((j) => j.type === "move-drive" && prev.some((p) => p.id === j.id && (p.doneCount || 0) < (j.doneCount || 0)));
  if (movedMore && vaultReady()) loadVaultItems();
  noteVaultMoveEnds(prev);
  noteVaultCheckEnds(prev);
  const newlyDone = vs.jobs.some((j) => j.status === "done" && !prev.some((p) => p.id === j.id && p.status === "done"));
  // "Mã hoá ngay" stays in its busy state from the end of the job until the vault state brings the new counts;
  // otherwise the button comes back for a moment with the old number.
  if (vs.jobs.some((j) => j.type === "encrypt-all" && V_FINISHED.has(j.status) && prev.some((p) => p.id === j.id && V_ACTIVE.has(p.status)))) vs.encryptSettling = true;
  if (newlyDone && vaultReady()) loadVaultItems();
  vaultCheckStagingJob();
  if (sig(prev) !== sig(vs.jobs)) {
    // Settings shows "Mã hoá ngay" / "Đang mã hoá…" from the job list too.
    if (vaultOnScreen() || state.screen === "settings") render();
    else {
      if (typeof refreshSidebar === "function") refreshSidebar();
      // The player's "Đang chờ mã hoá" list: rows come and go, states change (the video keeps playing).
      if (vaultStagingOnScreen() && typeof patchPlayerSide === "function") patchPlayerSide();
    }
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
    // Videos of a drive that is not here come in the same list, marked absent: kept apart so no action uses them.
    const all = r.items || [];
    vs.items = all.filter((i) => !i.absent);
    vs.absentItems = all.filter((i) => i.absent);
    vs.folders = r.folders || {};
    vs.itemsKey = r.mediaKey;
    vs.selected = vs.selected.filter((id) => vs.items.some((i) => i.id === id));
  } else if (r.error && !["locked", "busy", "no-vault"].includes(r.error.code)) {
    showToast(vError(r, "Không đọc được danh sách video trong Kho."));
  }
  if (vs.reloadItems) {
    vs.reloadItems = false;
    return loadVaultItems();
  }
  if (state.screen === "vault" || state.capture.queue.length) render();
}

function onVaultLocked(info) {
  if (info && info.reason === "panic") vs.noFxUntil = performance.now() + 3000;
  if (vs.st && vs.st.status === "ready" && vs.st.hasLock && !vs.st.locked) {
    vs.st = { ...vs.st, locked: true };
    startVaultAnim("lock");
  }
  stopVaultPreview();
  const wasPlaying = vaultUnloadPlayer();
  vs.cloudFetches.clear(); // the downloads go on in main; nothing about them is shown while locked
  vCloudTicker();
  dropVaultThumbs();
  vs.items = null;
  vs.itemsKey = null;
  vs.selected = [];
  vs.pin = "";
  vs.pinError = "";
  resetVaultCodeStep();
  vs.modal = null;
  vs.menu = null;
  vs.groupOpen = {};
  vs.groupSeeded = false;
  vs.drivePanel = null;
  vs.folders = {};
  const quick = vs.qlAt && performance.now() - vs.qlAt < 5000;
  vs.qlAt = 0;
  // "Tiến trình" is hidden while locked (job names are titles), so its screen goes to the PIN screen.
  // Khoá nhanh / Ctrl+L also go to the PIN screen, from anywhere.
  if (quick && state.screen !== "vault") setScreen("vault");
  else if ((wasPlaying && state.screen === "player") || (state.screen === "vault-jobs" && !(vs.st && vs.st.moving))) setScreen("vault");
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

// Ctrl+L locks the vault from anywhere in the app (same as Khoá nhanh).
if (vaultApi) {
  document.addEventListener("keydown", (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.repeat || String(event.key).toLowerCase() !== "l") return;
    if (!vaultCanQuickLock() || vs.qlAt) return;
    event.preventDefault();
    event.stopPropagation();
    handleVaultAction("quick-lock", { dataset: {} }).catch((error) => showToast(error.message || String(error)));
  }, true);
}

if (vaultApi) {
  vaultApi.onState((s) => applyVaultState(s));
  vaultApi.onJobs((list) => applyVaultJobs(list));
  vaultApi.onLocked((info) => onVaultLocked(info));
  // The 6-digit code was not typed within 3 minutes of the PIN: back to the PIN.
  if (vaultApi.onCodeExpired) vaultApi.onCodeExpired(() => {
    if (!vs.codeStep) return;
    resetVaultCodeStep();
    vs.pinError = "Đã quá lâu sau khi nhập mã PIN. Hãy nhập lại mã PIN.";
    vaultRerender();
    setTimeout(focusVaultPin, 0);
  });
  if (vaultApi.onPanic) vaultApi.onPanic(() => {
    vs.noFxUntil = performance.now() + 3000;
    vs.modal = null;
    vs.menu = null;
  });
  // PIN typed on the iPhone Remote: say so here, the unlock itself arrives as a normal state change.
  if (vaultApi.onRemoteUnlocked) vaultApi.onRemoteUnlocked((d) => showToast(`Kho riêng vừa được mở khoá từ ${(d && d.device) || "iPhone"}`));
  if (vaultApi.onMonitor) {
    vaultApi.onMonitor((sample) => { vs.meter = sample; patchVaultMeters(); });
    setInterval(syncVaultMonitor, 4000);
  }
  vaultApi.getState().then((r) => { if (r && r.ok) applyVaultState(r.state); }).catch(() => {});
  vaultApi.jobs().then((r) => { if (r && r.ok) applyVaultJobs(r.jobs); }).catch(() => {});

  // Thumbnails: one <img> per URL, moved into the fresh placeholder after every render (no reload/flicker).
  // An open folder's row sticks to the top while you scroll through its videos (CSS sticky, so with several
  // folders open it is always the one you are in); the class only squares it off and adds a shadow once stuck.
  document.addEventListener("scroll", (event) => {
    if (state.screen === "vault" && event.target && event.target.classList && event.target.classList.contains("screen")) scheduleVaultStuckRows();
  }, true);

  new MutationObserver(() => {
    if (state.screen === "vault") scheduleVaultStuckRows();
    syncVaultMonitor();
    if (document.querySelector("[data-vault-thumb]:empty")) hydrateVaultThumbs();
    syncVaultSpinners();
    // A re-render replaced the card under the mouse: the preview moves into the new card (or stops).
    if (vaultPreview && !vaultPreview.thumb.isConnected) reattachVaultPreview();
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

let vaultStuckFrame = 0;
function scheduleVaultStuckRows() {
  if (vaultStuckFrame) return;
  vaultStuckFrame = requestAnimationFrame(() => {
    vaultStuckFrame = 0;
    const screen = document.querySelector(".screen");
    if (!screen) return;
    const top = screen.getBoundingClientRect().top;
    document.querySelectorAll(".vault-sec.is-open > .vault-srow").forEach((row) => {
      const sec = row.parentElement.getBoundingClientRect();
      const stuck = sec.top < top - 1 && sec.bottom > top + row.offsetHeight;
      if (row.classList.contains("is-stuck") !== stuck) row.classList.toggle("is-stuck", stuck);
    });
  });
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
    } else if (img.parentElement && img.parentElement !== slot && img.isConnected) {
      img = img.cloneNode(); // same picture twice on screen (folder cover + its card): copy, served from the image cache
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
      el.classList.add("is-error");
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

// The locked PIN screen takes the keyboard (1.6.1): after every render (the PIN box can appear late, when the vault
// finishes opening, and a render puts focus back on the sidebar button that was clicked), when the window comes back
// to the front, and when a digit is typed while the cursor is somewhere else on that screen.
function vaultPinScreenUp() {
  const input = document.getElementById("vaultPinInput");
  return state.screen === "vault" && Boolean(input) && !input.disabled && !input.closest("[inert]");
}
function vaultFocusIdle() {
  const a = document.activeElement;
  return !a || a === document.body || a === document.documentElement || a.matches(".nav-item, .vlk-key, [data-vault=pin-key], [data-vault-hero]");
}
function vaultAfterRender() {
  if (vaultPinScreenUp() && vaultFocusIdle()) focusVaultPin();
}
window.addEventListener("focus", () => setTimeout(vaultAfterRender, 0));
document.addEventListener("visibilitychange", () => { if (!document.hidden) setTimeout(vaultAfterRender, 0); });
document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target && e.target.id === "vaultPinInput" && !vs.codeStep && vPinSpec().kind === "text") {
    e.preventDefault();
    if (vs.pin && !vs.pinBusy) vaultUnlock();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey || !(/^[0-9]$/.test(e.key) || e.key === "Backspace")) return;
  const t = e.target;
  if (!vaultPinScreenUp() || (t && t.id === "vaultPinInput") || (t && t.matches && t.matches("input, textarea, select, [contenteditable=true]"))) return;
  focusVaultPin(); // the key itself then lands in the PIN box
}, true);

// ---- screen hooks (called by app.js) -------------------------------------------------------------------

function vaultEnter() {
  if (!vaultApi) return;
  vaultApi.getState().then((r) => { if (r && r.ok) applyVaultState(r.state); }).catch(() => {});
  if (vaultReady() && !vs.items) loadVaultItems();
  vaultApi.touch().catch(() => {});
  setTimeout(focusVaultPin, 0);
}

function vaultLeave() {
  vs.stripDrives = false;
  vs.selected = [];
  stopVaultPreview();
}

/** Drop on the vault screen: everything goes to the transfer dialog. Returns true when handled.
 *  Dropped on a folder row (vs.dropInto, set by the capturing drop listener) -> that folder is the destination. */
function vaultOnDrop(paths) {
  if (!vaultApi) return false;
  const into = vs.dropInto;
  vs.dropInto = undefined;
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
  openVaultImport(paths, typeof into === "string" ? { into } : {});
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
  // Kho trên iCloud: a video only on the cloud is never opened as such (it would come down whole while the player
  // waits blind): GĐ4 asks, downloads it with a %, then plays it.
  if (item.cloud && item.cloud.only !== false) return openVaultCloudPlay(item);
  stopVaultPreview();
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
    playing: true, // start at once, like every other way of opening a video
    activeCueIndex: -1,
    srtPath: "",
    cues: [],
    subtitleNotice: "",
    mediaError: null,
    folderContext: null,
    vault: { id: item.id, title: item.title }
  });
  vaultResumeSaved = { id: item.id, at: 0 };
  // The video the player shows is never freed meanwhile (GĐ4: one downloaded to be watched goes back to the cloud after).
  if (vaultApi.holdCloud) vaultApi.holdCloud(item.id).catch(() => {});
  setScreen("player");
  if (item.subtitles && item.subtitles.length && token === state.player.sourceToken) await loadVaultPlayerSubtitle(item.id, 0);
}

/** Shows subtitle `index` of the vault video in the player (the first one, "Mặc định", when a video opens). */
async function loadVaultPlayerSubtitle(id, index) {
  const token = state.player.sourceToken;
  const r = await vaultApi.readSubtitle(id, index).catch(() => null);
  const v = state.player.vault;
  if (token !== state.player.sourceToken || !v || v.id !== id || !r || !r.ok) return false;
  const cues = parseSrt(r.text);
  if (!cues.length) {
    state.player.subtitleNotice = `Không đọc được câu phụ đề nào từ ${r.name || "phụ đề này"}.`;
    if (state.screen === "player") render();
    return false;
  }
  state.player.cues = cues;
  state.player.srtPath = r.name || "Phụ đề";
  state.player.activeCueIndex = -1;
  state.player.subtitleNotice = "";
  v.subIndex = Number(index) || 0;
  if (state.screen === "player") render();
  return true;
}

/** The subtitles of the video playing changed ("Phụ đề…"): keep the one shown if it is still there, else the first. */
function vaultPlayerSubsChanged(id, subtitles) {
  const v = state.player.vault;
  if (!v || v.id !== id || v.staging) return;
  const list = subtitles || [];
  if (!list.length) {
    Object.assign(state.player, { srtPath: "", cues: [], activeCueIndex: -1 });
    v.subIndex = 0;
    if (state.screen === "player") render();
    return;
  }
  const same = list.findIndex((s) => s.name === state.player.srtPath);
  loadVaultPlayerSubtitle(id, same >= 0 ? same : 0);
}

/** Player › Lời thoại: the subtitle list on top, only when the vault video has more than one. */
function vaultCuesSubPick() {
  const v = state.player.vault;
  const item = v && !v.staging ? findVaultItem(v.id) : null;
  return item && (item.subtitles || []).length > 1 ? renderVaultPlayerSubPick(item) : "";
}

/** Player › Thông tin: which subtitle of the vault video is shown (a list when it has more than one). */
function renderVaultPlayerSubPick(item) {
  const subs = (item && item.subtitles) || [];
  const v = state.player.vault;
  const cur = v && v.id === item.id ? Number(v.subIndex) || 0 : 0;
  const body = subs.length > 1
    ? `<select class="input" data-vault-player-sub aria-label="Phụ đề đang hiện">${subs.map((s, i) => `<option value="${i}" ${i === cur ? "selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select>`
    : `<span>${subs.length ? escapeHtml(subs[0].name) : "Chưa có. Bấm Phụ đề… để thêm."}</span>`;
  return `<div class="pv-sub-pick"><span class="muted">Phụ đề</span>${body}</div>`;
}

function vaultSaveResume(id, position, duration) {
  if (!vaultApi || !id) return;
  // Nothing to resume near the start or in the last few seconds (scaled down for short clips).
  const head = duration ? Math.min(5, duration * 0.1) : 5;
  const tail = duration ? Math.min(10, duration * 0.05) : 0;
  const finished = Boolean(duration && position >= duration - tail);
  const value = finished ? null : position > head ? Math.round(position * 10) / 10 : null;
  const item = (vs.items || []).find((i) => i.id === id);
  const current = item && item.resume ? item.resume.position : null;
  if (item && current === value && (!finished || item.watched)) return; // unchanged: no meta rewrite
  vaultApi.setResume(id, value, finished ? true : undefined).catch(() => {});
  if (item) {
    item.resume = value == null ? null : { position: value, updatedAt: new Date().toISOString() };
    if (finished) item.watched = true;
  }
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
  if (p.vault && p.vault.id && !p.resumeAt && p.duration > 0) vaultSaveResume(p.vault.id, Number(p.currentTime) || 0, Number(p.duration) || 0);
  if (p.vault && p.vault.staging) vaultReleaseStaging();
  if (vaultApi) vaultApi.setPlayback(false).catch(() => {});
  if (vaultApi && vaultApi.holdCloud) vaultApi.holdCloud("").catch(() => {});
}

// ---- "Đang chờ mã hoá": downloads into the vault, watchable from their staging copy until encrypted ----------
// The copy plays through visubly-vault://staging/<job id> (main serves it only while the vault is open). When its
// job finishes while it plays, the player asks (renderVaultStagingAsk); otherwise main deletes the copy when the
// player lets it go, when the vault locks, or on the next start.

function vaultPendingJobs() {
  return vs.jobs.filter((j) => j.type === "import" && j.origin === "download" && V_ACTIVE.has(j.status))
    .sort((a, b) => (a.order || 0) - (b.order || 0));
}

/** The player is showing a staging copy ("Đang chờ mã hoá"). */
function vaultStagingOnScreen() {
  return state.screen === "player" && Boolean(state.player.vault && state.player.vault.staging);
}

/** The player's "Đang chờ mã hoá" list: the waiting downloads, plus the one on screen even after its job ended. */
function vaultStagingList() {
  const v = state.player.vault;
  const now = (v && v.staging) || "";
  return vs.jobs.filter((j) => j.type === "import" && j.origin === "download" && (V_ACTIVE.has(j.status) || j.id === now))
    .sort((a, b) => (a.order || 0) - (b.order || 0));
}

// GĐ5: while the original comes down from iCloud, the bar shows that download (the copy has not started).
function vJobPct(j) {
  return j && j.stage === "download" && j.downPct != null ? j.downPct : (j && j.percent) || 0;
}

function vaultPendingStateText(j) {
  if (j.status === "waiting-unlock") return "Chờ mở khoá";
  if (vaultJobPaused(j)) return "Tạm dừng";
  if (j.status === "queued") {
    const pos = vaultQueuedJobs().findIndex((q) => q.id === j.id);
    return pos >= 0 ? `Chờ tới lượt · thứ ${pos + 1}` : "Chờ tới lượt";
  }
  const fmt = { hevc: " HEVC", av1: " AV1" }[(j.options && j.options.format) || ""] || "";
  const label = {
    download: "Đang tải về từ iCloud",
    prepare: "Đang chuẩn bị",
    analyze: "Đang phân tích chất lượng",
    encode: `Đang nén${fmt}`,
    copy: vs.st && vs.st.hasLock ? "Đang mã hoá" : "Đang chép vào Kho",
    encrypt: "Đang mã hoá",
    verify: "Đang kiểm tra",
    finalize: "Sắp xong"
  }[j.stage] || "Đang xử lý";
  return `${label} · ${Math.floor(vJobPct(j))} %`;
}

function renderVaultPendingCard(j) {
  const playing = Boolean(state.player.vault && state.player.vault.staging === j.id);
  const run = j.status === "running";
  return `
    <article class="vault-card vault-pend-card ${playing ? "is-playing" : ""}">
      <button type="button" class="vault-thumb" data-vault="play-staging" data-id="${escapeAttr(j.id)}" aria-label="Xem ngay ${escapeAttr(j.name)}">
        <span class="vault-thumb-empty">${icon("video", { size: 28 })}</span>
        <span class="vault-pend-play" aria-hidden="true">${playGlyph(16)}</span>
        ${j.duration ? `<span class="vault-pend-len mono">${formatClock(j.duration)}</span>` : ""}
        ${playing ? `<span class="vault-badges"><span class="vault-badge is-now">Đang xem</span></span>` : ""}
      </button>
      <div class="vault-pend-body">
        <strong title="${escapeAttr(j.name)}">${escapeHtml(j.name)}</strong>
        <span class="muted up-small vault-pend-to">Sẽ vào: ${escapeHtml((j.source && j.source.group) || "Video lẻ")}</span>
        <span class="vault-pend-state ${run ? "is-run" : ""}" data-vault-pend-state="${escapeAttr(j.id)}">${escapeHtml(vaultPendingStateText(j))}</span>
        <span class="vault-pend-bar"><span data-vault-pend-bar="${escapeAttr(j.id)}" style="width:${run ? Math.min(100, vJobPct(j)).toFixed(1) : 0}%"></span></span>
      </div>
    </article>`;
}

/** The special folder at the top of the list: only while there is something in it. */
function renderVaultPending() {
  const list = vaultPendingJobs();
  if (!list.length) return "";
  const open = vs.pendingOpen !== false;
  const running = list.filter((j) => j.status === "running").length;
  const waiting = list.length - running;
  const summary = [running ? `${running} đang xử lý` : "", waiting ? `${waiting} chờ tới lượt` : ""].filter(Boolean).join(", ");
  const downloading = (state.download.items || []).filter((i) => i.toVault && (i.status === "queued" || i.status === "retrying" || activeStatuses.has(i.status))).length;
  return `
    <section class="vault-sec vault-pend ${open ? "is-open" : ""}" aria-label="Thư mục Đang chờ mã hoá">
      <div class="vault-srow">
        <button type="button" class="vault-shead" data-vault="pending-toggle" aria-expanded="${open}" ${open ? 'aria-controls="vault-pend-body"' : ""}>
          <span class="vault-chev">${icon("chevronRight", { size: 18, stroke: 2.2 })}</span>
          <span class="vault-mosaic vault-pend-mos" aria-hidden="true">${icon("video", { size: 20 })}<span class="vault-pend-clock"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg></span></span>
          <span class="vault-stext"><strong>Đang chờ mã hoá</strong><span class="vault-sdesc">Vừa tải về, xem được ngay. Mã hoá xong tự sang đúng thư mục.</span><span class="muted up-small">${list.length} video${summary ? ` · ${summary}` : ""}</span></span>
          <span class="vault-pend-pill">${icon("unlock", { size: 12, stroke: 2.4 })}Chưa mã hoá</span>
        </button>
        <button type="button" class="btn small" data-screen="vault-jobs">Tiến trình</button>
      </div>
      ${open ? `<div class="vault-sbody" id="vault-pend-body">
        <div class="vault-pend-info">${icon("warn", { size: 16 })}<span>Bản tạm chưa mã hoá, nằm trong thư mục ẩn của Kho, chưa được khoá bằng mã PIN. Mã hoá xong, video tự sang thư mục ghi ở dưới (nhãn <strong>Mới</strong>) và bản tạm bị xoá hẳn. Đang xem dở thì app hỏi trước khi xoá.</span></div>
        <div class="vault-grid">${list.map(renderVaultPendingCard).join("")}</div>
        ${downloading ? `<button type="button" class="vault-pend-dl" data-screen="download">${downloading} video còn đang tải, chưa xem được · xem ở Tải xuống <span aria-hidden="true">›</span></button>` : ""}
      </div>` : ""}
    </section>`;
}

async function vaultPlayStaging(jobId) {
  const j = vs.jobs.find((x) => x.id === jobId);
  if (!j || !vs.st || !vs.st.mediaKey || !vaultReady()) return;
  const r = await vaultApi.holdStaging(jobId).catch((error) => ({ ok: false, error: { message: error.message } }));
  if (!r || !r.ok || !r.held) {
    showToast(vError(r, "Không mở được bản tạm của video này."));
    return;
  }
  stopVaultPreview();
  const current = document.getElementById("mainPlayerVideo");
  if (current) {
    try { current.pause(); } catch {}
    current.removeAttribute("src");
    try { current.load(); } catch {}
  }
  // Staging -> staging: main already moved its hold to the new copy.
  if (state.player.vault && !state.player.vault.staging) vaultOnPlayerReplaced();
  vs.stagingAsk = null;
  state.player.sourceToken += 1;
  Object.assign(state.player, {
    videoPath: "",
    displayName: displayNameWithExtension(j.name, "video.mp4"),
    videoUrl: `visubly-vault://staging/${encodeURIComponent(j.id)}?k=${encodeURIComponent(vs.st.mediaKey)}`,
    currentTime: 0,
    resumeAt: 0,
    duration: 0,
    playing: true,
    activeCueIndex: -1,
    srtPath: "",
    cues: [],
    subtitleNotice: "",
    mediaError: null,
    folderContext: null,
    vault: { id: "", staging: j.id, title: j.name, group: (j.source && j.source.group) || "" }
  });
  setScreen("player");
}

function vaultReleaseStaging() {
  vs.stagingAsk = null;
  if (vaultApi && vaultApi.holdStaging) vaultApi.holdStaging("").catch(() => {});
}

/** The job of the staging copy on screen changed: finished -> ask; failed or gone -> stop it. */
function vaultCheckStagingJob() {
  const v = state.player.vault;
  if (!v || !v.staging) return;
  const j = vs.jobs.find((x) => x.id === v.staging);
  if (j && V_ACTIVE.has(j.status)) return;
  if (j && j.status === "done") {
    if (vs.stagingAsk && vs.stagingAsk.jobId === j.id) return;
    vs.stagingAsk = { jobId: j.id, itemId: (j.result && j.result.itemId) || "", group: (j.source && j.source.group) || "", later: false };
    if (state.screen === "player") render();
    return;
  }
  // Error / cancelled: main.js saves the file to the download folder and "Tải xuống" shows why.
  vaultUnloadPlayer();
  vaultReleaseStaging();
  showToast("Video này không vào được Kho riêng: xem lý do ở Tải xuống.");
  if (state.screen === "player") render();
}

/** Bottom-right card over the player (board H). Solid colours only: nothing over the video blurs or blends. */
function renderVaultStagingAsk() {
  const a = vs.stagingAsk;
  const v = state.player.vault;
  if (!a || a.later || !v || v.staging !== a.jobId) return "";
  return `
    <div class="vault-sask" role="alertdialog" aria-labelledby="vaultSaskTitle" aria-describedby="vaultSaskText">
      <div class="vault-sask-head"><span class="vault-sask-icon" aria-hidden="true">${icon("check", { size: 18 })}</span><strong id="vaultSaskTitle">Đã mã hoá xong</strong></div>
      <span id="vaultSaskText" class="vault-sask-text">Video đã nằm an toàn trong thư mục <strong>${escapeHtml(a.group || "Video lẻ")}</strong>. Bạn đang xem bản tạm chưa mã hoá, bản này cần được xoá.</span>
      <div class="vault-sask-actions">
        <button type="button" class="btn primary" data-vault="staging-back">Xoá bản tạm và về Kho</button>
        <button type="button" class="btn secondary" data-vault="staging-switch" ${a.itemId ? "" : "disabled"}>Xem tiếp bằng bản trong Kho</button>
      </div>
      <span class="vault-sask-note">“Xem tiếp” giữ đúng giây đang xem và xoá bản tạm ngay. <button type="button" class="text-link" data-vault="staging-later">Để sau</button>: bản tạm tự xoá khi bạn tắt video hoặc khoá Kho.</span>
    </div>`;
}

async function vaultStagingChoice(choice) {
  const a = vs.stagingAsk;
  const v = state.player.vault;
  if (!a || !v || v.staging !== a.jobId) return;
  if (choice === "later") {
    a.later = true;
    showToast("Bản tạm sẽ tự xoá khi bạn tắt video hoặc khoá Kho");
    return render();
  }
  const video = document.getElementById("mainPlayerVideo");
  const at = video ? Number(video.currentTime) || 0 : Number(state.player.currentTime) || 0;
  if (choice === "switch" && a.itemId) {
    if (!vs.items || !vs.items.some((i) => i.id === a.itemId)) await loadVaultItems();
    const item = (vs.items || []).find((i) => i.id === a.itemId);
    if (item) {
      // Keep the exact second: the encrypted copy starts where the staging copy was.
      item.resume = at > 1 ? { position: at, updatedAt: new Date().toISOString() } : item.resume;
      await vaultPlay(item.id); // replaces the player: vaultOnPlayerReplaced lets the staging copy go
      showToast("Đang xem bản đã mã hoá · bản tạm đã xoá");
      return undefined;
    }
  }
  vaultUnloadPlayer();
  vaultReleaseStaging();
  setScreen("vault");
  if (a.itemId) requestAnimationFrame(() => vaultRevealCard(a.itemId));
  showToast("Đã xoá bản tạm chưa mã hoá.");
  return undefined;
}

/** Locked: stop and forget the vault video at once (Chromium must not keep playing from its buffer). */
function vaultUnloadPlayer() {
  if (!state.player.vault) return false;
  if (vaultApi && vaultApi.holdCloud) vaultApi.holdCloud("").catch(() => {});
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
  vs.stagingAsk = null;
  Object.assign(state.player, {
    videoUrl: "", videoPath: "", displayName: "", srtPath: "", cues: [], currentTime: 0, duration: 0, playing: false,
    resumeAt: 0, mediaError: null, activeCueIndex: -1, subtitleNotice: "", vault: null
  });
  return true;
}

// ---- Trình phát B: a Kho video plays with its folder beside it ------------------------------------------

function vaultPlayerItem() {
  const v = state.player.vault;
  return v ? findVaultItem(v.id) : null;
}

/** The videos of the item's folder ("" = Video lẻ) in episode order (Tập 1, Tập 2, …). */
function vaultPlayerGroupItems(item) {
  const group = item.group || "";
  return (vs.items || []).filter((i) => !i.broken && (i.group || "") === group).sort((a, b) => vCollator.compare(a.title || "", b.title || ""));
}

function vaultPlayerHeadInfo() {
  const v = state.player.vault;
  if (v && v.staging) {
    const j = vs.jobs.find((x) => x.id === v.staging);
    return { group: "Đang chờ mã hoá", chip: j && V_ACTIVE.has(j.status) ? "Bản tạm · chưa mã hoá" : "Bản tạm · đã mã hoá xong" };
  }
  const item = vaultPlayerItem();
  if (!item) return null;
  return { group: item.group || "Video lẻ", chip: [vRes(item), vCodec(item)].filter(Boolean).join(" · ") };
}

/** Prev / next / "Tiếp theo" only inside a real folder: loose videos are not a series. The staging copies
 *  ("Đang chờ mã hoá") are a list of their own, in queue order. */
function vaultPlayerSiblings() {
  const v = state.player.vault;
  if (v && v.staging) {
    const list = vaultStagingList();
    const i = list.findIndex((j) => j.id === v.staging);
    if (i < 0 || list.length < 2) return { inList: false };
    const next = list[i + 1];
    return { inList: true, hasPrev: i > 0, hasNext: Boolean(next), nextTitle: next ? next.name : "", group: "Đang chờ mã hoá" };
  }
  const item = vaultPlayerItem();
  if (!item || !item.group) return { inList: false };
  const list = vaultPlayerGroupItems(item);
  const i = list.findIndex((x) => x.id === item.id);
  if (i < 0 || list.length < 2) return { inList: false };
  const next = list[i + 1];
  return { inList: true, hasPrev: i > 0, hasNext: Boolean(next), nextTitle: next ? next.title : "", group: item.group };
}

function vaultPlayerStep(delta) {
  const v = state.player.vault;
  if (v && v.staging) {
    const list = vaultStagingList();
    const i = list.findIndex((j) => j.id === v.staging);
    const target = i >= 0 ? list[i + delta] : null;
    return target ? vaultPlayStaging(target.id) : undefined;
  }
  const item = vaultPlayerItem();
  if (!item || !item.group) return undefined;
  const list = vaultPlayerGroupItems(item);
  const target = list[list.findIndex((x) => x.id === item.id) + delta];
  return target ? vaultPlay(target.id) : undefined;
}

function vaultPlayerSide() {
  if (state.player.vault && state.player.vault.staging) return vaultStagingSide();
  const item = vaultPlayerItem();
  if (!item) return null;
  const folder = Boolean(item.group);
  const list = vaultPlayerGroupItems(item);
  const watched = list.filter((i) => i.watched).length;
  const left = list.reduce((sum, i) => sum + (i.watched ? 0 : Math.max(0, (i.duration || 0) - ((i.resume && i.resume.position) || 0))), 0);
  const rec = folder ? (vs.folders || {})[item.group] : null;
  const cover = folder ? vaultFolderCover(item.group, list, rec) : `<span class="vault-mosaic is-loose" aria-hidden="true">${icon("video", { size: 20 })}</span>`;
  const sib = vaultPlayerSiblings();
  const nextId = sib.hasNext ? list[list.findIndex((x) => x.id === item.id) + 1].id : "";
  const label = folder ? item.group : "Video lẻ";
  const headHtml = `
    <div class="pv-folder">
      <span class="pv-folder-cover">${cover}</span>
      <span class="pv-folder-text">
        <span class="eyebrow">${folder ? "THƯ MỤC TRONG KHO" : "KHO RIÊNG"}</span>
        <strong title="${escapeAttr(label)}">${escapeHtml(label)}</strong>
        <span class="muted up-small">${folder ? `Đã xem ${watched}/${list.length}` : `${list.length} video`}${left >= 60 ? ` · còn khoảng ${vDuration(left)}` : ""}</span>
        ${folder ? `<span class="vault-watched-bar"><span style="width:${((watched / Math.max(1, list.length)) * 100).toFixed(1)}%"></span></span>` : ""}
      </span>
    </div>`;
  const listHtml = `
    <div class="pv-list-head"><span class="muted">${folder ? "Theo thứ tự tập" : "Video lẻ trong Kho"}</span>${folder && list.length > 1 ? renderAutoNextToggle("Tự phát tập tiếp") : ""}</div>
    <div class="pv-list" data-pv-vault-list>${list.map((i) => renderVaultPlayerRow(i, i.id === item.id, i.id === nextId)).join("")}</div>
    <button type="button" class="pv-more" data-vault="back-to-vault"><span>Thư mục khác và video lẻ trong Kho</span><span aria-hidden="true">›</span></button>`;
  const saved = item.source && item.source.size > item.size ? Math.round((1 - item.size / item.source.size) * 100) : 0;
  const added = Date.parse(item.addedAt || "");
  const info = [
    ["Định dạng", [vCodec(item), vRes(item)].filter(Boolean).join(" · ") || "Chưa rõ"],
    ["Dung lượng", `${vBytes(item.size)}${saved > 0 ? ` (gốc ${vBytes(item.source.size)}, −${saved}%)` : ""}`],
    item.encode && item.encode.vmaf ? ["Chất lượng đo", `VMAF ${vNum(item.encode.vmaf)}`] : null,
    ["Mã hoá", item.encrypted ? "Có, cần PIN để mở" : "Chưa mã hoá"],
    Number.isFinite(added) ? ["Thêm vào", new Date(added).toLocaleDateString("vi-VN")] : null
  ].filter(Boolean);
  const infoHtml = `
    <dl class="pv-info">${info.map(([k, v]) => `<div><dt class="muted">${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`).join("")}</dl>
    ${renderVaultPlayerSubPick(item)}
    <div class="pv-info-actions">
      <button type="button" class="btn outline small" data-vault="subs" data-id="${escapeAttr(item.id)}">${icon("captions", { size: 15 })}<span>Phụ đề…</span></button>
      <button type="button" class="btn outline small" data-vault="rename" data-id="${escapeAttr(item.id)}">${icon("edit", { size: 15 })}<span>Đổi tên</span></button>
      <button type="button" class="btn outline small" data-vault="export" data-id="${escapeAttr(item.id)}">${icon("out", { size: 15 })}<span>Lấy ra khỏi Kho</span></button>
    </div>`;
  return { listLabel: folder ? `Trong thư mục ${list.length}` : `Video lẻ ${list.length}`, headHtml, listHtml, infoHtml };
}

/** Side panel while a staging copy plays: the "Đang chờ mã hoá" list, switchable without leaving the player. */
function vaultStagingSide() {
  const v = state.player.vault;
  const list = vaultStagingList();
  const i = list.findIndex((j) => j.id === v.staging);
  const cur = i >= 0 ? list[i] : null;
  const nextId = i >= 0 && list[i + 1] ? list[i + 1].id : "";
  const running = list.filter((j) => j.status === "running").length;
  const downloading = (state.download.items || []).filter((x) => x.toVault && (x.status === "queued" || x.status === "retrying" || activeStatuses.has(x.status))).length;
  const clock = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
  const headHtml = `
    <div class="pv-folder">
      <span class="pv-folder-cover"><span class="vault-mosaic vault-pend-mos" aria-hidden="true">${icon("video", { size: 20 })}<span class="vault-pend-clock">${clock}</span></span></span>
      <span class="pv-folder-text">
        <span class="eyebrow">KHO RIÊNG</span>
        <strong>Đang chờ mã hoá</strong>
        <span class="muted up-small">${list.length} video${running ? ` · ${running} đang xử lý` : ""}</span>
      </span>
    </div>`;
  const listHtml = `
    <div class="pv-list-head"><span class="muted">Bản tạm, xem được ngay</span>${list.length > 1 ? renderAutoNextToggle("Tự phát tiếp") : ""}</div>
    <div class="pv-list" data-pv-vault-list>${list.map((j) => renderVaultStagingRow(j, j.id === v.staging, j.id === nextId)).join("")}</div>
    ${downloading ? `<button type="button" class="pv-more" data-screen="download"><span>${downloading} video còn đang tải, tải xong sẽ hiện ở đây</span><span aria-hidden="true">›</span></button>` : ""}
    <button type="button" class="pv-more" data-vault="back-to-vault"><span>Thư mục và video khác trong Kho</span><span aria-hidden="true">›</span></button>`;
  const done = cur && !V_ACTIVE.has(cur.status);
  const info = cur ? [
    ["Trạng thái", done ? "Đã mã hoá xong, bản trong Kho đã sẵn sàng" : vaultPendingStateText(cur)],
    ["Sẽ vào", (cur.source && cur.source.group) || "Video lẻ"],
    ["Bản đang xem", "Bản tạm chưa mã hoá, tự xoá khi video vào Kho"],
    cur.duration ? ["Thời lượng", formatClock(cur.duration)] : null,
    cur.size ? ["Dung lượng bản tạm", vBytes(cur.size)] : null
  ].filter(Boolean) : [];
  const infoHtml = `
    <dl class="pv-info">${info.map(([k, val]) => `<div><dt class="muted">${escapeHtml(k)}</dt><dd>${escapeHtml(val)}</dd></div>`).join("")}</dl>
    <div class="pv-info-actions"><button type="button" class="btn outline small" data-screen="vault-jobs">${icon("sliders", { size: 15 })}<span>Xem ở Tiến trình</span></button></div>`;
  return { listLabel: `Đang chờ mã hoá ${list.length}`, headHtml, listHtml, infoHtml };
}

function renderVaultStagingRow(j, now, isNext) {
  const active = V_ACTIVE.has(j.status);
  const run = j.status === "running";
  const lead = now ? "Đang phát" : isNext ? "Tiếp theo" : "";
  const stateText = active ? vaultPendingStateText(j) : "Đã mã hoá xong";
  return `
    <button type="button" class="pv-row pv-stg-row ${now ? "is-now" : ""}" data-morph-key="stg-${escapeAttr(j.id)}" ${now ? 'aria-current="true"' : `data-vault="play-staging" data-id="${escapeAttr(j.id)}"`} title="${escapeAttr(j.name)}">
      <span class="pv-thumb">${icon("video", { size: 20 })}${j.duration ? `<span class="pv-len mono">${formatClock(j.duration)}</span>` : ""}</span>
      <span class="pv-row-text">
        <strong>${escapeHtml(j.name)}</strong>
        <span class="pv-row-meta">${lead ? `${lead} · ` : ""}<span class="pv-stg-state ${run ? "is-run" : ""} ${active ? "" : "is-done"}" ${active ? `data-vault-pend-state="${escapeAttr(j.id)}"` : ""}>${escapeHtml(stateText)}</span></span>
        <span class="pv-bar pv-stg-bar"><span ${active ? `data-vault-pend-bar="${escapeAttr(j.id)}"` : ""} style="width:${active ? (run ? Math.min(100, vJobPct(j)) : 0).toFixed(1) : "100.0"}%"></span></span>
      </span>
    </button>`;
}

function renderVaultPlayerRow(i, now, isNext) {
  const p = state.player;
  const prog = now ? (p.duration ? (p.currentTime / p.duration) * 100 : vProgress(i)) : i.watched ? 100 : vProgress(i);
  const meta = now ? "Đang phát" : isNext ? "Tiếp theo" : i.watched ? "Đã xem" : vIsResume(i) ? vRemain(i) : "Chưa xem";
  return `
    <button type="button" class="pv-row ${now ? "is-now" : ""}" ${now ? 'aria-current="true"' : `data-vault="play" data-id="${escapeAttr(i.id)}"`} title="${escapeAttr(i.title)}">
      <span class="pv-thumb">${i.thumbUrl ? `<span class="vault-thumb-img" data-vault-thumb="${escapeAttr(i.thumbUrl)}"></span>` : icon("video", { size: 20 })}${i.duration ? `<span class="pv-len mono">${formatClock(i.duration)}</span>` : ""}</span>
      <span class="pv-row-text">
        <strong>${escapeHtml(i.title)}</strong>
        <span class="pv-row-meta">${meta}</span>
        <span class="pv-bar"><span style="width:${Math.max(0, Math.min(100, prog)).toFixed(1)}%"></span></span>
      </span>
    </button>`;
}

/** "Về Kho riêng": open the video's folder in the grid and scroll to its card. */
function vaultBackFromPlayer() {
  if (state.player.vault && state.player.vault.staging) vs.pendingOpen = true;
  const item = vaultPlayerItem();
  if (item) {
    if (!vs.groupOpen) vs.groupOpen = {};
    vs.groupOpen[item.group || ""] = true;
  }
  setScreen("vault");
  if (item) requestAnimationFrame(() => vaultRevealCard(item.id));
}

function vaultRevealCard(id) {
  vs.reveal = { id, until: Date.now() + 2600 };
  const card = [...document.querySelectorAll("[data-vault-drag]")].find((el) => el.dataset.vaultDrag === id);
  if (!card) return;
  card.scrollIntoView({ block: "center" });
  card.classList.add("is-revealed");
  setTimeout(() => document.querySelectorAll(".vault-card.is-revealed").forEach((el) => el.classList.remove("is-revealed")), 2600);
}

/** Top of the grid while a Kho video is loaded in the player: where you stopped, one click back. */
function renderVaultNowPill() {
  const item = vaultPlayerItem();
  if (!item || !state.player.videoUrl) return "";
  const at = state.player.currentTime > 1 ? ` · dừng ở ${formatClock(state.player.currentTime)}` : "";
  return `<button type="button" class="vault-now-pill" data-screen="player">${icon("play", { size: 14 })}<span>Vừa xem: ${escapeHtml(item.group ? `${item.group} › ` : "")}${escapeHtml(item.title)}${at}</span><strong>Xem tiếp</strong></button>`;
}

// ---- hover preview ---------------------------------------------------------------------------------------
// Hovering a card plays the video itself, muted, jumping through a few points: no extra files, and it works with
// a locked vault too (visubly-vault:// decrypts in memory). One preview at a time, on its own <video>.

const V_PREVIEW_DELAY_MS = 450;
const V_PREVIEW_STEP_MS = 2200;
let vaultPreview = null; // { id, thumb, video, timer, stepTimer }

function vaultPreviewThumb(node) {
  return node && node.closest ? node.closest('.vault-thumb[data-vault="play"]') : null;
}

let vaultPointer = null; // last mouse position over the app: { x, y }

/** The card under the mouse was redrawn (each step of a move or an import redraws the screen): its preview goes
 *  into the new card and keeps playing, instead of falling back to the cover every few seconds. It stops when the
 *  video is gone or the new card is no longer under the mouse (the grid moved). */
function reattachVaultPreview() {
  const p = vaultPreview;
  const fresh = state.screen === "vault" && !vs.modal
    ? [...document.querySelectorAll('.vault-thumb[data-vault="play"]')].find((el) => el.dataset.id === p.id)
    : null;
  const under = fresh && vaultPointer ? document.elementFromPoint(vaultPointer.x, vaultPointer.y) : null;
  if (!fresh || !under || !fresh.contains(under)) return stopVaultPreview();
  p.thumb = fresh;
  if (!p.video) return undefined; // still in the hover delay: the timer starts it in the new card
  fresh.insertBefore(p.video, fresh.querySelector(".vault-badges"));
  if (p.video.readyState >= 2) fresh.classList.add("is-previewing");
  if (p.video.paused) p.video.play().catch(() => {});
  return undefined;
}

function stopVaultPreview() {
  const p = vaultPreview;
  if (!p) return;
  vaultPreview = null;
  clearTimeout(p.timer);
  clearInterval(p.stepTimer);
  if (p.video) {
    try { p.video.pause(); } catch {}
    p.video.removeAttribute("src");
    try { p.video.load(); } catch {}
    p.video.remove();
  }
  if (p.thumb) p.thumb.classList.remove("is-previewing");
}

function startVaultPreview(p, item) {
  // Only on the cloud and no preview clip: nothing to play on hover (the video itself would be downloaded).
  if (!item.previewUrl && item.cloud && item.cloud.only !== false) return;
  const video = document.createElement("video");
  video.className = "vault-preview";
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.disablePictureInPicture = true;
  video.setAttribute("aria-hidden", "true");
  p.video = video;
  if (item.previewUrl) {
    // The generated clip (A6): already a montage, so it just loops.
    video.loop = true;
    video.addEventListener("loadeddata", () => { if (vaultPreview === p) video.play().catch(() => {}); }, { once: true });
    video.addEventListener("playing", () => { if (vaultPreview === p) p.thumb.classList.add("is-previewing"); });
    video.addEventListener("error", () => { if (vaultPreview === p) stopVaultPreview(); });
    video.src = item.previewUrl;
    p.thumb.insertBefore(video, p.thumb.querySelector(".vault-badges"));
    return;
  }
  const dur = Number(item.duration) || 0;
  const points = dur >= 30 ? [0.12, 0.3, 0.48, 0.66, 0.84].map((f) => f * dur) : [Math.min(1, dur * 0.1)];
  let step = 0;
  video.addEventListener("loadedmetadata", () => {
    if (vaultPreview !== p) return;
    try { video.currentTime = points[0]; } catch {}
    if (points.length === 1) video.loop = true;
    video.play().catch(() => {});
    if (points.length > 1) {
      p.stepTimer = setInterval(() => {
        step = (step + 1) % points.length;
        try { video.currentTime = points[step]; } catch {}
      }, V_PREVIEW_STEP_MS);
    }
  }, { once: true });
  video.addEventListener("playing", () => { if (vaultPreview === p) p.thumb.classList.add("is-previewing"); });
  video.addEventListener("error", () => { if (vaultPreview === p) stopVaultPreview(); });
  video.src = item.mediaUrl;
  p.thumb.insertBefore(video, p.thumb.querySelector(".vault-badges"));
}

if (vaultApi) {
  const reducedMotion = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  root.addEventListener("mouseover", (event) => {
    if (state.screen !== "vault") return;
    const thumb = vaultPreviewThumb(event.target);
    if (!thumb || (vaultPreview && vaultPreview.thumb === thumb)) return;
    stopVaultPreview();
    if (vs.modal || (reducedMotion && reducedMotion.matches)) return;
    const item = findVaultItem(thumb.dataset.id);
    if (!item || item.broken || (!item.previewUrl && (!item.mediaUrl || !vaultCanPlay(item.format)))) return;
    const p = { id: item.id, thumb, video: null, stepTimer: null, timer: null };
    p.timer = setTimeout(() => {
      if (vaultPreview === p && p.thumb.isConnected && !vs.modal) startVaultPreview(p, item);
    }, V_PREVIEW_DELAY_MS);
    vaultPreview = p;
  });
  root.addEventListener("mousemove", (event) => {
    vaultPointer = { x: event.clientX, y: event.clientY };
  }, { passive: true });
  root.addEventListener("mouseout", (event) => {
    if (!vaultPreview) return;
    const from = vaultPreviewThumb(event.target);
    if (!from || from !== vaultPreview.thumb) return;
    if (event.relatedTarget && from.contains(event.relatedTarget)) return;
    stopVaultPreview();
  });
  window.addEventListener("blur", () => stopVaultPreview());
}

// ---- cover picture ("Đổi ảnh bìa") -------------------------------------------------------------------------
// Frames are drawn from the vault video onto a canvas (its own crossOrigin <video>, never the player's), images
// from a picked file or the clipboard are decoded in the page; either way the main process gets a JPEG.

const V_COVER_WIDTH = 640;
let vaultCoverUrls = [];

function releaseVaultCoverUrls() {
  for (const url of vaultCoverUrls) URL.revokeObjectURL(url);
  vaultCoverUrls = [];
}

async function vaultCanvasJpeg(source, width, height) {
  if (!width || !height) throw new Error("no-size");
  const scale = Math.min(1, V_COVER_WIDTH / width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const g = canvas.getContext("2d");
  g.imageSmoothingQuality = "high";
  g.drawImage(source, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.86));
  if (!blob) throw new Error("encode");
  const url = URL.createObjectURL(blob);
  vaultCoverUrls.push(url);
  return { jpeg: new Uint8Array(await blob.arrayBuffer()), url };
}

/** Grabs frames at the given times; onShot(index, shot) returns false to stop early. */
function vaultCaptureFrames(item, times, onShot) {
  return new Promise((resolve, reject) => {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.crossOrigin = "anonymous";
    let index = 0;
    let done = false;
    let timer = null;
    const arm = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(new Error("timeout")), ms);
    };
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeAttribute("src");
      try { video.load(); } catch {}
      if (error) reject(error);
      else resolve();
    };
    const seekNext = () => {
      if (index >= times.length) return finish();
      const dur = Number(video.duration) || 0;
      const wanted = Math.max(0.1, Number(times[index]) || 0);
      video.currentTime = dur ? Math.min(wanted, Math.max(0, dur - 0.5)) : wanted;
    };
    video.addEventListener("seeked", async () => {
      if (done) return;
      try {
        const shot = await vaultCanvasJpeg(video, video.videoWidth, video.videoHeight);
        if (onShot(index, shot) === false) return finish();
      } catch (error) {
        return finish(error);
      }
      index += 1;
      arm(15000);
      seekNext();
    });
    video.addEventListener("loadeddata", () => { if (!done) seekNext(); }, { once: true });
    video.addEventListener("error", () => finish(new Error("media")));
    arm(30000);
    video.src = item.mediaUrl;
  });
}

async function vaultImageJpeg(bytes) {
  const bitmap = await createImageBitmap(new Blob([bytes]));
  try {
    return await vaultCanvasJpeg(bitmap, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
}

async function openVaultCover(id) {
  const item = findVaultItem(id);
  if (!item || item.broken || !vaultApi) return;
  // Frames come from the video itself: one only on the cloud would have to come down first.
  if (item.cloud && item.cloud.only !== false) {
    showToast(`Video này đang ở trên ${item.cloud.provider || "iCloud Drive"}: tải về máy trước (menu ⋯ › Tải về và giữ trên máy này) rồi đổi ảnh bìa.`);
    return;
  }
  stopVaultPreview();
  releaseVaultCoverUrls();
  const dur = Number(item.duration) || 0;
  const times = [];
  const p = state.player;
  const playerVideo = document.getElementById("mainPlayerVideo");
  const now = p.vault && p.vault.id === id && playerVideo ? Number(playerVideo.currentTime) || 0 : 0;
  if (now > 0.5) times.push({ key: "now", label: `Đang xem · ${formatClock(now)}`, t: now });
  (dur > 0 ? [0.1, 0.25, 0.4, 0.55, 0.7, 0.85] : [0.1]).forEach((f, i) => times.push({ key: `f${i}`, label: dur > 0 ? formatClock(f * dur) : "Đầu video", t: f * dur }));
  const m = { type: "cover", id, title: item.title, slots: times.length, candidates: [], selected: "", loading: true, busy: false, error: "" };
  vs.modal = m;
  render();
  try {
    await vaultCaptureFrames(item, times.map((x) => x.t), (index, shot) => {
      if (vs.modal !== m) return false;
      m.candidates.push({ key: times[index].key, label: times[index].label, ...shot });
      if (!m.selected) m.selected = times[index].key;
      render();
      return true;
    });
  } catch {
    if (vs.modal === m && !m.candidates.length) m.error = "Không lấy được khung hình từ video này. Bạn vẫn chọn được ảnh từ máy hoặc dán ảnh.";
  }
  if (vs.modal !== m) return;
  m.loading = false;
  render();
}

async function addVaultCoverSource(kind) {
  const m = vs.modal;
  if (!m || m.type !== "cover" || m.busy) return;
  m.error = "";
  const r = kind === "file" ? await vaultApi.pickCoverImage() : await vaultApi.clipboardImage();
  if (vs.modal !== m) return;
  if (!r || !r.ok) {
    m.error = vError(r, "Không đọc được ảnh.");
    return render();
  }
  if (r.canceled) return undefined;
  if (r.empty) {
    m.error = "Bộ nhớ tạm không có ảnh. Hãy sao chép một ảnh rồi bấm Dán ảnh.";
    return render();
  }
  await useVaultCoverBytes(m, r.bytes, kind === "file" ? (r.name || "Ảnh từ máy") : "Ảnh đã dán");
  if (vs.modal === m) render();
  return undefined;
}

/** Picture bytes from any source into the open dialog: a new, selected choice in "Đổi ảnh bìa", or the folder
 *  picture in "Sửa thư mục". The page turns it into the JPEG that is stored (nothing is written to disk here). */
async function useVaultCoverBytes(m, bytes, label) {
  try {
    const shot = await vaultImageJpeg(bytes);
    if (vs.modal !== m) return false;
    if (m.type === "cover") {
      const key = `img-${Date.now()}`;
      m.candidates.unshift({ key, label, ...shot });
      m.selected = key;
    } else {
      m.image = shot.url;
      m.jpeg = shot.jpeg;
      m.mode = "image";
    }
    m.error = "";
    return true;
  } catch {
    if (vs.modal === m) m.error = "Không đọc được ảnh này. Hãy thử ảnh JPG, PNG hoặc WebP khác.";
    return false;
  }
}

/** A picture dropped on "Đổi ảnh bìa" / "Sửa thư mục" (or on a card): a file from Explorer, or a picture dragged
 *  from a web page, which the app downloads (main process, in memory only: the cover is then stored in the Kho,
 *  encrypted when the Kho has a lock, and no plain copy is left in Downloads). */
async function dropVaultCoverImage({ paths = [], web = [] }) {
  const m = vs.modal;
  if (!m || !(m.type === "cover" || m.type === "folder-edit") || m.busy || m.fetching) return;
  m.error = "";
  m.fetching = true;
  render();
  let ok = false;
  let failure = "";
  const file = paths.find((p) => V_IMAGE_RE.test(p));
  if (file) {
    const r = await vaultApi.readCoverImage(file).catch(() => null);
    if (vs.modal !== m) return;
    if (r && r.ok) ok = await useVaultCoverBytes(m, r.bytes, r.name || "Ảnh thả vào");
    else failure = vError(r, "Không đọc được ảnh này.");
  } else if (paths.length && !web.length) {
    failure = "Chỉ nhận ảnh JPG, PNG, WebP, GIF, BMP hoặc AVIF.";
  }
  for (const src of ok ? [] : web) {
    if (src.startsWith("data:")) {
      const bytes = vDataUrlBytes(src);
      if (bytes && (await useVaultCoverBytes(m, bytes, "Ảnh kéo từ trang web"))) ok = true;
    } else {
      const r = await vaultApi.fetchCoverImage(src).catch(() => null);
      if (vs.modal !== m) return;
      if (r && r.ok) ok = await useVaultCoverBytes(m, r.bytes, r.host ? `Ảnh từ ${r.host}` : "Ảnh từ trang web");
      else if (!failure) failure = (r && r.error && r.error.message) || "";
    }
    if (ok || vs.modal !== m) break;
  }
  if (vs.modal !== m) return;
  m.fetching = false;
  if (!ok) m.error = failure || m.error || "Không lấy được ảnh này. Trang web có thể chặn tải ảnh: chuột phải vào ảnh, chọn Sao chép hình ảnh, rồi bấm Dán ảnh.";
  render();
}

async function saveVaultCover() {
  const m = vs.modal;
  if (!m || m.type !== "cover" || m.busy) return;
  const chosen = m.candidates.find((c) => c.key === m.selected);
  if (!chosen) return;
  m.busy = true;
  m.error = "";
  render();
  const r = await vaultApi.setCover(m.id, chosen.jpeg);
  if (vs.modal !== m) return;
  m.busy = false;
  if (!r || !r.ok) {
    m.error = vError(r, "Không lưu được ảnh bìa.");
    return render();
  }
  vs.modal = null;
  forgetVaultThumb(m.id);
  releaseVaultCoverUrls();
  showToast("Đã đổi ảnh bìa.");
  await loadVaultItems();
  vaultRerender();
}

/** One click from the player: the frame on screen becomes the cover. */
async function setVaultCoverFromPlayer() {
  const p = state.player;
  const video = document.getElementById("mainPlayerVideo");
  const item = p.vault ? findVaultItem(p.vault.id) : null;
  if (!item || !video) return;
  const at = Number(video.currentTime) || 0;
  try {
    let shot = null;
    await vaultCaptureFrames(item, [at], (_index, s) => { shot = s; return false; });
    if (!shot) throw new Error("no-frame");
    const r = await vaultApi.setCover(item.id, shot.jpeg);
    releaseVaultCoverUrls();
    if (!r || !r.ok) return showToast(vError(r, "Không lưu được ảnh bìa."));
    forgetVaultThumb(item.id);
    showToast(`Đã đặt khung hình ${formatClock(at)} làm ảnh bìa.`);
    loadVaultItems();
  } catch {
    showToast("Không lấy được khung hình này.");
  }
  return undefined;
}

function forgetVaultThumb(id) {
  const item = findVaultItem(id);
  if (!item || !item.thumbUrl) return;
  const img = vaultThumbCache.get(item.thumbUrl);
  if (img) {
    img.removeAttribute("src");
    img.remove();
  }
  vaultThumbCache.delete(item.thumbUrl);
}

function renderVaultRunNowDialog(m) {
  return vDialog(`
    ${vDialogHead("Chạy việc này ngay?")}
    <p class="muted">“${escapeHtml(m.runningName)}” đang chạy (${m.percent}%) sẽ dừng lại và chạy lại từ đầu ngay sau việc này.</p>
    <div class="up-dialog-actions">
      <button type="button" class="btn ghost" data-vault="modal-close">Để sau</button>
      <button type="button" class="btn primary" data-vault="run-now-confirm">${icon("play", { size: 15 })}<span>Chạy ngay</span></button>
    </div>
  `, { narrow: true });
}

function renderVaultCoverDialog(m) {
  const tiles = m.candidates.map((c) => `
    <button type="button" class="vault-cover-opt ${m.selected === c.key ? "is-on" : ""}" data-vault="cover-pick" data-value="${escapeAttr(c.key)}" aria-pressed="${m.selected === c.key}" ${m.busy ? "disabled" : ""}>
      <img src="${escapeAttr(c.url)}" alt="">
      <span class="vault-cover-label">${escapeHtml(c.label)}</span>
      ${m.selected === c.key ? `<span class="vault-cover-check">${icon("check", { size: 14, stroke: 2.6 })}</span>` : ""}
    </button>`).join("");
  const waiting = m.loading ? Math.max(0, m.slots - m.candidates.filter((c) => /^(now|f\d)$/.test(c.key)).length) : 0;
  const placeholders = Array.from({ length: waiting }, () => `<div class="vault-cover-opt is-loading"><span class="spinner"></span></div>`).join("");
  const fetching = m.fetching ? `<div class="vault-cover-opt is-loading"><span class="spinner"></span></div>` : "";
  return vDialog(`
    ${vDialogHead("Đổi ảnh bìa", escapeHtml(m.title), !m.busy)}
    <div class="vault-cover-grid">${fetching}${tiles}${placeholders}</div>
    <div class="vault-cover-sources">
      <button type="button" class="btn small secondary" data-vault="cover-file" ${m.busy ? "disabled" : ""}>${icon("folder", { size: 15 })}<span>Chọn ảnh từ máy…</span></button>
      <button type="button" class="btn small secondary" data-vault="cover-paste" ${m.busy ? "disabled" : ""}>${icon("copy", { size: 15 })}<span>Dán ảnh</span></button>
      <span class="muted up-small">${m.fetching ? "Đang tải ảnh về…" : "Hoặc kéo thả ảnh từ máy, Google hay trang web khác vào đây."} Ảnh được lưu trong Kho${vs.st && vs.st.hasLock ? " và mã hoá như video" : ""}.</span>
    </div>
    ${m.error ? `<div class="inline-error">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions">
      <button type="button" class="btn ghost" data-vault="modal-close" ${m.busy ? "disabled" : ""}>Huỷ</button>
      <button type="button" class="btn primary" data-vault="cover-save" ${!m.selected || m.busy ? "disabled" : ""}>${m.busy ? "Đang lưu…" : "Lưu ảnh bìa"}</button>
    </div>
  `, { cls: "vault-cover-dialog vault-takes-drop" });
}

// ---- subtitles of a video in the Kho ("Phụ đề…" in its menu or in the player) ---------------------------------
// Each change is saved at once. A subtitle file dropped on the dialog, or on the video's card, is added too.

function openVaultSubs(id) {
  const item = findVaultItem(id);
  if (!item || item.broken || !vaultApi) return;
  stopVaultPreview();
  vs.modal = { type: "subs", id, title: item.title, busy: false, error: "", confirm: -1 };
  render();
}

function renderVaultSubsDialog(m) {
  const item = findVaultItem(m.id);
  const subs = (item && item.subtitles) || [];
  const dis = m.busy ? "disabled" : "";
  const rows = subs.map((s, i) => `
    <li class="vault-subs-row">
      <span class="vault-subs-name">${icon("captions", { size: 16 })}<span title="${escapeAttr(s.name)}">${escapeHtml(s.name)}</span>${i === 0 && subs.length > 1 ? `<span class="vault-tag">Mặc định</span>` : ""}</span>
      ${i > 0 ? `<button type="button" class="btn small ghost" data-vault="subs-first" data-value="${i}" ${dis}>Đặt mặc định</button>` : ""}
      <button type="button" class="btn small ${m.confirm === i ? "danger" : "ghost"}" data-vault="subs-remove" data-value="${i}" aria-label="Xoá phụ đề ${escapeAttr(s.name)}" ${dis}>${m.confirm === i ? "Xoá hẳn?" : icon("trash", { size: 15 })}</button>
    </li>`).join("");
  const full = subs.length >= V_MAX_SUBS;
  return vDialog(`
    ${vDialogHead("Phụ đề", escapeHtml(m.title), !m.busy)}
    <div class="vault-subs vault-takes-drop">
      ${subs.length ? `<ol class="vault-subs-list">${rows}</ol>` : `<p class="muted vault-subs-empty">Video này chưa có phụ đề.</p>`}
      <div class="vault-subs-drop">
        ${icon("captions", { size: 22 })}
        <span>${full ? `Đã đủ ${V_MAX_SUBS} phụ đề cho video này.` : "Kéo thả file SRT, VTT hoặc ASS vào đây"}</span>
        <button type="button" class="btn small secondary" data-vault="subs-add" ${dis || (full ? "disabled" : "")}>${m.busy ? "Đang lưu…" : "Chọn file phụ đề…"}</button>
      </div>
    </div>
    <p class="muted up-small">Phụ đề đầu danh sách tự bật khi mở video. ASS/SSA được đổi sang SRT: giữ lời, bỏ kiểu chữ${vs.st && vs.st.hasLock ? ". Phụ đề được mã hoá như video" : ""}.</p>
    <div class="setting-row vault-subs-mark">
      <div class="setting-text"><span class="setting-label">Video có phụ đề sẵn</span><span class="setting-hint">Phụ đề in sẵn trong hình, hoặc nằm trong file mà ViSUBLY không tách ra được: thẻ Sub hiện cạnh định dạng video và video có trong lọc “Có phụ đề”. Có file phụ đề ở trên thì thẻ tự hiện.</span></div>
      ${vSwitch("subs-mark", Boolean(item && item.subMark), "Video có phụ đề sẵn", Boolean(m.busy))}
    </div>
    ${m.error ? `<div class="inline-error" role="alert">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions">
      <button type="button" class="btn primary" data-vault="modal-close" ${dis}>Xong</button>
    </div>
  `, { cls: "vault-subs-dialog" });
}

/** keep: indexes of the current subtitles in the new order; add: subtitle file paths. Saved at once. */
async function changeVaultItemSubs(id, keep, add, okText) {
  const dialog = vs.modal && vs.modal.type === "subs" && vs.modal.id === id ? vs.modal : null;
  if (dialog) {
    if (dialog.busy) return false;
    dialog.busy = true;
    dialog.error = "";
    render();
  }
  const r = await vaultApi.setSubtitles(id, keep, add).catch((error) => ({ ok: false, error: { message: error.message } }));
  if (dialog) dialog.busy = false;
  if (!r || !r.ok) {
    const text = vError(r, "Không lưu được phụ đề.");
    if (dialog && vs.modal === dialog) {
      dialog.error = text;
      render();
    } else {
      showToast(text);
    }
    return false;
  }
  const item = findVaultItem(id);
  const subtitles = (r.item && r.item.subtitles) || [];
  if (item) item.subtitles = subtitles;
  vaultPlayerSubsChanged(id, subtitles);
  if (okText) showToast(okText);
  render();
  loadVaultItems();
  return true;
}

/** Subtitle files picked in, or dropped on, "Phụ đề…", or dropped on the video's card. */
function addVaultItemSubs(id, paths) {
  const item = findVaultItem(id);
  const add = (paths || []).filter((p) => V_SUB_RE.test(p));
  if (!item || !add.length) return Promise.resolve(false);
  const have = (item.subtitles || []).length;
  if (have + add.length > V_MAX_SUBS) {
    showToast(`Mỗi video giữ tối đa ${V_MAX_SUBS} phụ đề; video này đang có ${have}.`);
    return Promise.resolve(false);
  }
  const keep = (item.subtitles || []).map((_s, i) => i);
  return changeVaultItemSubs(id, keep, add, `Đã gắn ${add.length} phụ đề cho “${item.title}”.`);
}

// ---- actions -----------------------------------------------------------------------------------------

function findVaultItem(id) {
  return (vs.items || []).find((i) => i.id === id) || null;
}

/** Thẻ Sub by hand ("Video có phụ đề sẵn") for one video (its Phụ đề dialog) or the ticked ones. */
async function setVaultSubMark(ids, on) {
  const m = vs.modal;
  if (m && m.type === "subs") {
    m.busy = true;
    m.error = "";
    render();
  }
  const r = await vaultApi.setSubMark(ids, on);
  if (m && m.type === "subs") m.busy = false;
  if (!r || !r.ok) {
    const text = vError(r, "Không lưu được thẻ Sub.");
    if (m && m.type === "subs" && vs.modal === m) m.error = text;
    else showToast(text);
    return render();
  }
  for (const id of r.ids || []) {
    const item = findVaultItem(id);
    if (item) item.subMark = Boolean(r.on);
  }
  if (!(m && m.type === "subs")) showToast(r.on ? `Đã gắn thẻ Sub cho ${(r.ids || []).length} video.` : `Đã bỏ thẻ Sub khỏi ${(r.ids || []).length} video.`);
  return render();
}

async function openVaultFolderPlan(promise) {
  const r = await promise;
  if (!r || r.canceled) return;
  if (!r.ok) return showToast(vError(r, "Không dùng được thư mục này."));
  vs.modal = { type: "folder", plan: r.plan, busy: false };
  render();
}

/** Import dialog. options.into: folder every source goes to by default ("" = Video lẻ); each can still be changed. */
async function openVaultImport(paths, options = {}) {
  if (!paths || !paths.length) return;
  const prefs = (vs.st && vs.st.prefs) || {};
  vs.modal = {
    type: "import", needsOpen: true, loading: true, busy: false, prep: null, exclude: [],
    into: typeof options.into === "string" ? options.into : undefined,
    format: prefs.format || "keep", quality: prefs.quality || "visual", deleteOriginal: Boolean(prefs.deleteOriginal),
    purge: Boolean(state.settings && state.settings.skipRecycleBin === true), error: ""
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
    r.files.forEach((f, i) => { f.i = i; });
    m.prep = r;
    m.drive = {}; // Kho trên nhiều ổ: folder key -> drive id picked in its "Ổ" box
    m.rowDrive = {}; // file index -> drive id picked at the end of its row
    m.exclude = r.files.map((f, i) => (f.duplicateOf ? i : -1)).filter((i) => i >= 0);
    vImpScanPending(m);
  }
  render();
}

/**
 * Rows the quick check could not settle (not MP4, but the stream lengths disagree): the whole file is scanned in
 * the background, one at a time; the tag updates when each finishes. Submitting earlier is fine: the job scans
 * again (the result is shared) and asks in Tiến trình if over 5 minutes are missing.
 */
async function vImpScanPending(m) {
  for (const f of m.prep.files) {
    if (!f.gaps || !f.gaps.pending) continue;
    if (vs.modal !== m) return;
    const r = await vaultApi.scanGaps(f.path).catch(() => null);
    f.gaps = r && r.ok && r.gaps ? r.gaps : null;
    if (vs.modal === m && !m.busy) render();
  }
}

/** Tag (and the line under a row) for a video with holes: grey under 2 min, yellow 2–5 min, red over 5 min. */
function vImpGapTag(g) {
  if (!g) return "";
  if (g.pending) return `<span class="vault-tag">Đang kiểm tra chỗ thiếu…</span>`;
  if (g.level === "none") return "";
  const cls = g.level === "red" ? "is-danger" : g.level === "warn" ? "is-warn" : "";
  const squeezed = g.kind === "audio-squeezed" || g.kind === "video-squeezed" || g.kind === "mismatch";
  return `<span class="vault-tag ${cls}" title="${escapeAttr(vGapText(g))}">Thiếu ${escapeHtml(vSpanText(g.missingSec))}${squeezed ? " · lệch tiếng" : ""}</span>`;
}

// ---- subtitles in the transfer dialog ----------------------------------------------------------------------
// A subtitle file belongs to one video. Picked with "+ Phụ đề", dropped on a row, or matched by name; one whose
// name matches no video waits under "Phụ đề chưa gắn" for the user to pick its video (it used to be left out).

const V_MAX_SUBS = 12; // subtitles per video (vault-store.js MAX_SUBTITLES)
const V_SUB_RE = /\.(srt|vtt|ass|ssa)$/i;
const V_IMAGE_RE = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;

const vSamePath = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();

/** Same rule as vault-ipc.js subtitleMatches: "Phim.srt", "Phim.vi.srt", "Phim vi.srt", "Phim_vi.srt" go with "Phim.mp4". */
function vSubMatches(videoPath, subPath) {
  const stem = (p) => String(p || "").split(/[\\/]/).pop().replace(/\.[^.]+$/, "").toLowerCase();
  const v = stem(videoPath);
  const s = stem(subPath);
  return s === v || s.startsWith(`${v}.`) || s.startsWith(`${v} `) || s.startsWith(`${v}_`);
}

/** Gives subtitle files to row i (moved off any other row and out of "chưa gắn"). Returns how many were added. */
function vImpAddSubs(m, i, files) {
  const f = m.prep && m.prep.files[i];
  if (!f || f.error) return 0;
  f.subtitles = f.subtitles || [];
  let added = 0;
  for (const s of files) {
    if (f.subtitles.length >= V_MAX_SUBS) break;
    if (f.subtitles.some((x) => vSamePath(x.path, s.path))) continue;
    m.prep.files.forEach((o) => { if (o !== f && o.subtitles) o.subtitles = o.subtitles.filter((x) => !vSamePath(x.path, s.path)); });
    f.subtitles.push({ path: s.path, name: s.name });
    added += 1;
  }
  m.prep.unmatched = (m.prep.unmatched || []).filter((u) => !f.subtitles.some((x) => vSamePath(x.path, u.path)));
  return added;
}

/** Subtitles without a video: to the video their name matches, or to the only video of the list. */
function vImpPlaceSubs(m, files) {
  const usable = m.prep.files.map((f, i) => ({ f, i })).filter(({ f }) => !f.error);
  for (const s of files) {
    const owner = usable.find(({ f }) => vSubMatches(f.path, s.path)) || (usable.length === 1 ? usable[0] : null);
    if (owner) vImpAddSubs(m, owner.i, [s]);
    else if (!(m.prep.unmatched || []).some((u) => vSamePath(u.path, s.path))) m.prep.unmatched = [...(m.prep.unmatched || []), { path: s.path, name: s.name }];
  }
}

function renderVaultImportUnmatched(m) {
  const list = (m.prep && m.prep.unmatched) || [];
  if (!list.length) return "";
  const videos = m.prep.files.map((f, i) => ({ f, i })).filter(({ f }) => !f.error);
  return `
    <div class="vault-imp-unmatched" role="group" aria-label="Phụ đề chưa gắn">
      <div class="vault-imp-uhead"><strong>Phụ đề chưa gắn · ${list.length}</strong><span class="muted up-small">Tên không khớp video nào. Chọn video cho từng file, hoặc kéo file thả vào dòng video.</span></div>
      ${list.map((u, k) => `
        <div class="vault-imp-urow">
          <span class="vault-imp-uname" title="${escapeAttr(u.path)}">${icon("captions", { size: 15 })}<span>${escapeHtml(u.name)}</span></span>
          <select class="input" data-vault-subfor="${k}" aria-label="Gắn ${escapeAttr(u.name)} vào video">
            <option value="" selected>Gắn vào video…</option>
            ${videos.map(({ f, i }) => `<option value="${i}">${escapeHtml(f.name)}</option>`).join("")}
          </select>
          <button type="button" class="btn icon ghost small" data-vault="import-unmatched-remove" data-value="${k}" aria-label="Bỏ ${escapeAttr(u.name)}" title="Không chuyển file này">${icon("x", { size: 15 })}</button>
        </div>`).join("")}
    </div>`;
}

async function pickVaultImportSubs(i) {
  const m = vs.modal;
  if (!m || m.type !== "import" || !m.prep || m.busy) return;
  const r = await vaultApi.pickSubtitles();
  if (vs.modal !== m || !r || !r.ok || r.canceled) return;
  const added = vImpAddSubs(m, i, r.files || []);
  if (r.skipped) showToast(`Bỏ qua ${r.skipped} file không phải phụ đề hoặc lớn hơn 20 MB.`);
  else if (!added && (r.files || []).length) showToast("Video này đã có các phụ đề đó.");
  render();
}

/** Files dropped while the transfer dialog is open: subtitles go to the row under the mouse (or by name);
 *  videos and folders join the list instead of starting the dialog over. */
async function addToVaultImport(paths, row) {
  const m = vs.modal;
  if (!m || m.type !== "import" || !m.prep || m.busy) return;
  const subs = paths.filter((p) => V_SUB_RE.test(p));
  const others = paths.filter((p) => !V_SUB_RE.test(p));
  if (subs.length) {
    const r = await vaultApi.inspectSubtitles(subs).catch(() => null);
    if (vs.modal !== m) return;
    const files = (r && r.ok && r.files) || [];
    const target = Number.isInteger(row) && row >= 0 ? m.prep.files[row] : null;
    if (target && !target.error) {
      const n = vImpAddSubs(m, row, files);
      showToast(n ? `Đã gắn ${n} phụ đề cho ${target.name}.` : "Video này đã có các phụ đề đó.");
    } else {
      vImpPlaceSubs(m, files);
    }
    if (r && r.skipped) showToast(`Bỏ qua ${r.skipped} file phụ đề không đọc được hoặc lớn hơn 20 MB.`);
    render();
  }
  if (!others.length) return;
  m.merging = true;
  render();
  const r = await vaultApi.prepareImport(others).catch((error) => ({ ok: false, error: { message: error.message } }));
  if (vs.modal !== m) return;
  m.merging = false;
  if (!r.ok) {
    showToast(vError(r, "Không đọc được các file vừa thả."));
    return render();
  }
  const seen = new Set(m.prep.files.map((f) => f.path.toLowerCase()));
  const fresh = r.files.filter((f) => !seen.has(f.path.toLowerCase()));
  const base = m.prep.files.length;
  fresh.forEach((f, k) => {
    f.i = base + k;
    m.prep.files.push(f);
    if (f.duplicateOf) m.exclude.push(base + k);
  });
  m.prep.skipped = (m.prep.skipped || 0) + (r.skipped || 0);
  m.prep.truncated = Boolean(m.prep.truncated || r.truncated);
  // Subtitles still waiting may match the new videos now.
  const waiting = [...(m.prep.unmatched || []), ...(r.unmatched || [])];
  m.prep.unmatched = [];
  vImpPlaceSubs(m, waiting);
  showToast(fresh.length ? `Đã thêm ${fresh.length} video vào danh sách.` : "Các video vừa thả đã có trong danh sách.");
  render();
}

function vaultImportChosen(m) {
  if (!m || !m.prep) return [];
  return m.prep.files.filter((f, i) => !f.error && !m.exclude.includes(i));
}

async function submitVaultImport() {
  const m = vs.modal;
  if (!m || m.type !== "import" || m.busy) return;
  const groupOf = new Map();
  for (const source of vaultImportSources(m)) {
    const dest = vaultImportDest(m, source);
    for (const i of source.idx) groupOf.set(i, dest);
  }
  const files = m.prep.files
    .map((f, i) => ({ f, i }))
    .filter(({ f, i }) => !f.error && !m.exclude.includes(i))
    .map(({ f, i }) => ({ path: f.path, size: f.size, duration: f.duration || 0, fps: f.fps || 0, height: f.height || 0, group: groupOf.has(i) ? groupOf.get(i) : f.group, title: f.title, subtitles: (f.subtitles || []).map((x) => x.path), ...(f.subMark ? { subMark: true } : {}), ...vImpTarget(m, f) }));
  if (!files.length) return;
  if (vImpDrives(m) && vImpOver(m, vaultImportEstimate(m)).length) return;
  // Over 5 minutes missing: asked once more here; the answer goes with the files, so the jobs do not ask again.
  const red = m.prep.files.map((f, i) => ({ f, i })).filter(({ f, i }) => !f.error && !m.exclude.includes(i) && f.gaps && f.gaps.level === "red").map(({ i }) => i);
  if (red.length && !m.gapOk) {
    m.gapAsk = red;
    render();
    const go = root.querySelector("[data-vault='import-gap-go']");
    if (go) go.focus();
    return;
  }
  for (const file of files) {
    const f = m.prep.files.find((x) => x.path === file.path);
    if (m.gapOk && f && f.gaps && f.gaps.level === "red") file.gapsConfirmed = true;
  }
  m.busy = true;
  render();
  const r = await vaultApi.importFiles(files, { deleteOriginal: m.deleteOriginal, purgeOriginal: Boolean(m.purge), format: m.format, quality: m.quality });
  m.busy = false;
  if (!r.ok) {
    m.error = vError(r, "Không bắt đầu được.");
    return render();
  }
  vs.modal = null;
  if (state.screen !== "vault-jobs") setScreen("vault-jobs");
  else render();
  showToast(`Đã thêm ${files.length} video vào hàng chờ.`);
}

async function submitVaultPinModal() {
  const m = vs.modal;
  if (!m || m.busy) return;
  const s = vs.st || {};
  const totpOn = Boolean(s.totp && s.totp.on);
  const cur = vPinSpec();
  const codeOk = !totpOn || /^\d{6}$/.test(String(m.code || ""));
  m.error = "";
  if (m.type === "pin-new") {
    const spec = vKindSpec(m.kind);
    m.error = vPinProblem(m.pin1, spec) || (m.pin1 !== m.pin2 ? "Hai lần nhập không giống nhau." : "");
  } else if (m.type === "pin-change") {
    const spec = vKindSpec(m.kind);
    m.error = vPinProblem(m.old, cur) ? `Nhập ${cur.kind === "text" ? "mật khẩu" : "mã PIN"} hiện tại.` : vPinProblem(m.pin1, spec, { fresh: true })
      || (m.pin1 !== m.pin2 ? "Hai lần nhập mã mới không giống nhau." : !codeOk ? "Nhập mã 6 số đang hiện trong ứng dụng xác thực." : "");
  } else if (m.type === "pin-ask") {
    m.error = vPinProblem(m.pin, cur) ? `Nhập ${cur.kind === "text" ? "mật khẩu" : "mã PIN"}.` : !codeOk ? "Nhập mã 6 số đang hiện trong ứng dụng xác thực." : "";
  }
  if (m.error) return render();
  m.busy = true;
  render();
  let r;
  const failed = (result) => {
    m.busy = false;
    m.error = vError(result);
    // A code works once and a wrong one is gone anyway: empty the code box for the next one.
    if (result.error && ["wrong-code", "code-used", "clock"].includes(result.error.code)) m.code = "";
    render();
  };
  if (m.type === "pin-new") {
    r = await vaultApi.enableLock(m.pin1, { encryptExisting: m.encryptExisting !== false, pinSpec: vKindSpec(m.kind) });
    m.busy = false;
    if (!r.ok) return failed(r);
    vs.modal = { type: "recovery", code: r.recoveryCode, saved: false, toEncrypt: r.toEncrypt || 0, plainLeft: r.plainLeft || 0, first: true };
    return render();
  }
  if (m.type === "pin-change") {
    r = await vaultApi.changePin(m.old, m.pin1, { code: m.code, pinSpec: vKindSpec(m.kind) });
    m.busy = false;
    if (!r.ok) return failed(r);
    vs.modal = null;
    render();
    return showToast(m.kind === "text" ? "Đã đổi sang mật khẩu." : `Đã đổi mã PIN (${m.kind} số).`);
  }
  if (m.purpose === "recovery") {
    r = await vaultApi.newRecoveryCode(m.pin, m.code);
    m.busy = false;
    if (!r.ok) return failed(r);
    vs.modal = { type: "recovery", code: r.recoveryCode, saved: false, first: false };
    return render();
  }
  if (m.purpose === "disable") {
    r = await vaultApi.disableLock(m.pin, m.code);
    m.busy = false;
    if (!r.ok) return failed(r);
    vs.modal = null;
    if (r.jobId) {
      showToast(`Đang giải mã ${r.toDecrypt || ""} video. Khoá sẽ tắt khi xong.`);
    } else {
      showToast("Đã tắt khoá Kho riêng.");
    }
    return render();
  }
  m.busy = false;
  return render();
}

/** Bật / chuyển mã một lần: auth -> QR -> done (bảng T · A). */
async function vaultTotpStep() {
  const m = vs.modal;
  if (!m || m.type !== "totp" || m.busy) return;
  const s = vs.st || {};
  m.error = "";
  if (m.step === "auth") {
    const free = m.move && s.totp && s.totp.recoveryMove;
    if (m.move && !free && !/^\d{6}$/.test(String(m.code || ""))) m.error = "Nhập mã 6 số đang hiện trên điện thoại cũ.";
    else if (!m.move) m.error = vPinProblem(m.pin) ? `Nhập ${vPinSpec().kind === "text" ? "mật khẩu" : "mã PIN"}.` : "";
    if (m.error) return render();
    m.busy = true;
    render();
    const r = await vaultApi.totpBegin(m.move ? { code: m.code } : { pin: m.pin });
    m.busy = false;
    m.pin = "";
    m.code = "";
    if (!r.ok) {
      m.error = vError(r);
      return render();
    }
    Object.assign(m, { step: "scan", qr: r.qr, secret: r.secret, confirm: "" });
    render();
    setTimeout(() => { const el = document.getElementById("vaultTotpConfirm"); if (el) el.focus(); }, 0);
    return undefined;
  }
  if (m.step === "scan") {
    if (!/^\d{6}$/.test(String(m.confirm || ""))) {
      m.error = "Nhập mã 6 số đang hiện trong ứng dụng.";
      return render();
    }
    m.busy = true;
    render();
    const r = await vaultApi.totpConfirm(m.confirm);
    m.busy = false;
    m.confirm = "";
    if (!r.ok) {
      m.error = vError(r);
      if (r.error && r.error.code === "code-expired") Object.assign(m, { step: "auth", qr: "", secret: "" });
      return render();
    }
    Object.assign(m, { step: "done", qr: "", secret: "" });
    return render();
  }
  return undefined;
}

/** One step-up dialog (renderVaultAuthDialog): m.run(auth) does the action. */
async function submitVaultAuth() {
  const m = vs.modal;
  if (!m || m.type !== "auth" || m.busy) return;
  const { auth, error } = vAuthOf(m);
  if (error) {
    m.error = error;
    return render();
  }
  m.busy = true;
  m.error = "";
  render();
  const r = await m.run(auth);
  m.busy = false;
  if (!r.ok) {
    m.error = vError(r);
    if (r.error && ["wrong-code", "code-used", "clock"].includes(r.error.code)) m.code = "";
    return render();
  }
  vs.modal = null;
  render();
  if (m.done) showToast(m.done);
  return undefined;
}

async function openVaultUnlockLog() {
  vs.modal = { type: "unlock-log", loading: true, lines: [], clearing: false, pin: "", code: "", busy: false, error: "" };
  render();
  const r = await vaultApi.unlockLog();
  const m = vs.modal;
  if (!m || m.type !== "unlock-log") return;
  m.loading = false;
  if (r.ok) m.lines = r.lines || [];
  else m.error = vError(r, "Không đọc được nhật ký.");
  render();
}

async function submitVaultRecovery() {
  const rec = vs.recovery || { code: "", pin: "" };
  vs.recovery = rec;
  if (rec.busy) return;
  rec.error = "";
  const spec = vPinSpec();
  if (!String(rec.code || "").trim()) rec.error = "Nhập mã khôi phục.";
  else rec.error = vPinProblem(rec.pin, spec, { fresh: true }) || "";
  if (rec.error) return render();
  rec.busy = true;
  render();
  const r = await vaultApi.unlockRecovery(rec.code, rec.pin, spec);
  rec.busy = false;
  if (!r.ok) {
    rec.error = vError(r, "Mã khôi phục không đúng.");
    return render();
  }
  vs.recovery = null;
  resetVaultCodeStep();
  showToast(vPinSpec().kind === "text" ? "Đã mở Kho riêng và đặt mật khẩu cho máy này." : "Đã mở Kho riêng và đặt mã PIN cho máy này.");
}

function resetVaultCodeStep() {
  vs.codeStep = false;
  vs.code = "";
  vs.codeError = "";
  vs.codeClock = false;
}

async function vaultUnlock() {
  if (vs.pinBusy || vaultWaitSeconds()) return;
  vs.pinBusy = true;
  render();
  const r = await vaultApi.unlock(vs.pin).catch((error) => ({ ok: false, error: { message: error.message } }));
  vs.pinBusy = false;
  vs.pin = "";
  if (r.ok && r.needCode) {
    // Right PIN, the 6-digit code comes next (bảng R).
    vs.codeStep = true;
    vs.code = "";
    vs.codeError = "";
    vs.codeClock = false;
    vs.pinError = "";
    render();
    setTimeout(focusVaultPin, 0);
    return;
  }
  if (!r.ok) {
    vs.pinError = vError(r, "Sai mã PIN.");
    vs.pinShake = performance.now();
    if (r.error && r.error.code === "no-device-pin") vs.recovery = { code: "", pin: "", error: "" };
    if (r.error && r.error.waitMs) startVaultWait(r.error.waitMs);
    render();
    setTimeout(focusVaultPin, 0);
    // The egg rattles and the cells stay red for half a second, then the cells empty again.
    const shakeAt = vs.pinShake;
    setTimeout(() => {
      if (vs.pinShake !== shakeAt || state.screen !== "vault" || vs.pin) return;
      render();
      focusVaultPin();
    }, 560);
    return;
  }
  vs.pinError = "";
  render();
}

async function vaultUnlockCode() {
  if (vs.pinBusy || vaultWaitSeconds()) return;
  vs.pinBusy = true;
  render();
  const r = await vaultApi.unlockCode(vs.code).catch((error) => ({ ok: false, error: { message: error.message } }));
  vs.pinBusy = false;
  vs.code = "";
  if (r.ok) {
    resetVaultCodeStep();
    render();
    return;
  }
  const code = r.error && r.error.code;
  if (code === "code-expired") {
    resetVaultCodeStep();
    vs.pinError = vError(r, "Hãy nhập lại mã PIN.");
    render();
    setTimeout(focusVaultPin, 0);
    return;
  }
  vs.codeError = vError(r, "Mã không đúng.");
  vs.codeClock = code === "clock";
  vs.pinShake = performance.now();
  if (r.error && r.error.waitMs) startVaultWait(r.error.waitMs);
  render();
  setTimeout(focusVaultPin, 0);
  const shakeAt = vs.pinShake;
  setTimeout(() => {
    if (vs.pinShake !== shakeAt || state.screen !== "vault" || vs.code) return;
    render();
    focusVaultPin();
  }, 560);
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
  if (vs.menu && action !== "menu") vs.menu = null;
  if (action.startsWith("member-")) return vaultMemberAction(action, value);
  if (action.startsWith("absent-")) return vaultAbsentAction(action, id, value);
  if (action.startsWith("health-")) return vaultHealthAction(action, id, value);
  if (action.startsWith("chk-")) return vaultCheckAction(action, id);
  if (action.startsWith("vcloud-")) return vaultCloudAction(action, id);
  if (action.startsWith("mvd-")) {
    if (action === "mvd-show-folder") {
      hideVaultMoveToast();
      return setScreen("vault");
    }
    return vaultDriveMoveAction(action, id, value);
  }
  if (action.startsWith("setup-")) return vaultSetupAction(action, value);
  if (action === "strip-drives") {
    vs.stripDrives = !vs.stripDrives;
    return render();
  }
  if (action === "strip-drives-manage") {
    vs.stripDrives = false;
    if (typeof saveSettingsOpen === "function" && typeof settingsOpenState === "function") saveSettingsOpen({ ...settingsOpenState(), vault: true });
    setScreen("settings");
    setTimeout(() => { const el = document.querySelector(".vault-members"); if (el) el.scrollIntoView({ block: "start" }); }, 60);
    return undefined;
  }
  switch (action) {
    case "tab":
      return setScreen(value === "jobs" ? "vault-jobs" : "vault");
    case "cover":
      return openVaultCover(id);
    case "cover-pick":
      if (m && m.type === "cover" && !m.busy) {
        m.selected = value;
        m.error = "";
        render();
      }
      return undefined;
    case "cover-file":
      return addVaultCoverSource("file");
    case "cover-paste":
      return addVaultCoverSource("paste");
    case "cover-save":
      return saveVaultCover();
    case "cover-now":
      return setVaultCoverFromPlayer();
    case "subs":
      return openVaultSubs(id);
    case "subs-add": {
      if (!m || m.type !== "subs" || m.busy) return undefined;
      const r = await vaultApi.pickSubtitles();
      if (vs.modal !== m || !r || !r.ok || r.canceled) return undefined;
      if (r.skipped) showToast(`Bỏ qua ${r.skipped} file không phải phụ đề hoặc lớn hơn 20 MB.`);
      return addVaultItemSubs(m.id, (r.files || []).map((f) => f.path));
    }
    case "subs-mark": {
      const item = m && m.type === "subs" ? findVaultItem(m.id) : null;
      if (!item || m.busy) return undefined;
      return setVaultSubMark([item.id], !item.subMark);
    }
    case "sel-submark": {
      const ids = vs.selected.slice();
      if (!ids.length) return undefined;
      return setVaultSubMark(ids, !ids.map(findVaultItem).filter(Boolean).every((i) => i.subMark));
    }
    case "subs-first": {
      const item = m && m.type === "subs" ? findVaultItem(m.id) : null;
      const k = Number(value);
      if (!item || m.busy) return undefined;
      const keep = [k, ...(item.subtitles || []).map((_s, i) => i).filter((i) => i !== k)];
      return changeVaultItemSubs(m.id, keep, [], "Đã đổi phụ đề mặc định.");
    }
    case "subs-remove": {
      const item = m && m.type === "subs" ? findVaultItem(m.id) : null;
      const k = Number(value);
      if (!item || m.busy) return undefined;
      // Deleting from the Kho is for good: the first click asks, the second one deletes.
      if (m.confirm !== k) {
        m.confirm = k;
        return render();
      }
      m.confirm = -1;
      const keep = (item.subtitles || []).map((_s, i) => i).filter((i) => i !== k);
      return changeVaultItemSubs(m.id, keep, [], "Đã xoá phụ đề.");
    }
    case "drive-open":
      return openVaultDrivePanel();
    case "drive-pick": {
      const d = vs.drivePanel;
      const x = d && d.drives.find((y) => y.letter === value);
      if (x && !vaultDriveBlocked(x)) {
        d.pick = value;
        render();
      }
      return undefined;
    }
    case "drive-move":
      return startVaultDriveMove();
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
        setScreen("vault-jobs");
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
    case "import-filter":
      if (m && m.type === "import") m.filter = value;
      return render();
    case "import-group-toggle":
      if (m && m.type === "import") {
        const closed = m.collapsed || [];
        m.collapsed = closed.includes(value) ? closed.filter((k) => k !== value) : [...closed, value];
      }
      return render();
    case "import-group-check":
      if (m && m.type === "import" && m.prep) {
        const source = vaultImportSources(m).find((x) => x.key === value);
        if (source) {
          const eligible = source.idx.filter((i) => !m.prep.files[i].error);
          const allOn = eligible.every((i) => !m.exclude.includes(i));
          m.exclude = allOn ? [...new Set([...m.exclude, ...eligible])] : m.exclude.filter((i) => !eligible.includes(i));
        }
      }
      return render();
    case "import-awake":
      return updateSettings({ keepAwakeUntilDone: !(state.settings?.keepAwakeUntilDone !== false) });
    case "import-all":
      if (m && m.type === "import" && m.prep) m.exclude = m.exclude.length ? [] : m.prep.files.map((f, i) => i);
      return render();
    case "import-sub-add":
      return pickVaultImportSubs(Number(value));
    case "import-submark": {
      const f = m && m.type === "import" && m.prep ? m.prep.files[Number(value)] : null;
      if (f) f.subMark = !f.subMark;
      return render();
    }
    case "import-sub-remove": {
      const [i, k] = value.split(":").map(Number);
      const f = m && m.type === "import" && m.prep ? m.prep.files[i] : null;
      if (f && f.subtitles) f.subtitles = f.subtitles.filter((_x, n) => n !== k);
      return render();
    }
    case "import-unmatched-remove":
      if (m && m.type === "import" && m.prep) m.prep.unmatched = (m.prep.unmatched || []).filter((_u, n) => n !== Number(value));
      return render();
    case "import-fix-drive":
      // Every chosen video bound for the short drive goes to the drive with room instead.
      if (m && m.type === "import" && m.prep) {
        const est = vaultImportEstimate(m);
        const over = vImpOver(m, est).find((o) => o.drive.id === value);
        const to = over && vImpFixTarget(m, est, over);
        if (to) {
          for (const source of vaultImportSources(m)) if (vImpGroupDrive(m, source) === value) vImpSetGroupDrive(m, source.key, to.id);
          for (const f of est.files) if (vImpDriveOf(m, f) === value) vImpSetRowDrive(m, f.i, to.id);
        }
      }
      return render();
    case "import-submit":
      return submitVaultImport();
    case "import-gap-go":
      if (m && m.type === "import") {
        m.gapOk = true;
        m.gapAsk = null;
        return submitVaultImport();
      }
      return undefined;
    case "import-gap-back":
      if (m && m.type === "import") {
        m.gapAsk = null;
        return render();
      }
      return undefined;
    case "modal-close":
      return vaultCloseTopDialog();
    case "play":
      return vaultPlay(id);
    case "back-to-vault":
      return vaultBackFromPlayer();
    case "pending-toggle":
      vs.pendingOpen = vs.pendingOpen === false;
      return render();
    case "play-staging":
      return vaultPlayStaging(id);
    case "staging-back":
      return vaultStagingChoice("back");
    case "staging-switch":
      return vaultStagingChoice("switch");
    case "staging-later":
      return vaultStagingChoice("later");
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
      const { auth, error } = vAuthOf(m);
      if (error) {
        m.error = error;
        return render();
      }
      m.busy = true;
      render();
      const r = await vaultApi.exportItems(m.ids, m.dir, m.removeFromVault, auth);
      m.busy = false;
      if (!r.ok) {
        m.error = vError(r);
        if (r.error && ["wrong-code", "code-used", "clock"].includes(r.error.code)) m.code = "";
        if (r.error && r.error.code === "bad-pin") m.pin = "";
        return render();
      }
      vs.modal = null;
      vs.selected = [];
      setScreen("vault-jobs");
      return showToast(`Đang lấy ${m.ids.length} video ra khỏi Kho.`);
    }
    case "menu": {
      const key = el.dataset.menu || "";
      vs.menu = vs.menu === key ? null : key;
      patchVaultItems();
      if (vs.menu) {
        const first = document.querySelector(".vault-menu .vault-menu-item");
        if (first) first.focus({ preventScroll: true });
      } else {
        focusVaultMenuButton(key);
      }
      return undefined;
    }
    case "group-toggle": {
      if (!vs.groupOpen) vs.groupOpen = {};
      const open = !vs.groupOpen[value];
      vs.groupOpen[value] = open;
      vs.justOpened = open ? value : undefined;
      patchVaultItems();
      const head = [...document.querySelectorAll('[data-vault="group-toggle"]')].find((b) => (b.dataset.value || "") === value);
      if (head) head.focus({ preventScroll: true });
      return undefined;
    }
    case "groups-all":
      vs.groupOpen = {};
      if (value === "open") for (const item of vs.items || []) vs.groupOpen[item.broken ? "" : item.group || ""] = true;
      return patchVaultItems();
    case "filter":
      vs.filter = value || "all";
      vs.selected = [];
      return render();
    case "move":
    case "move-selected": {
      const ids = action === "move" ? [id] : vs.selected.slice();
      if (!ids.length) return undefined;
      const one = ids.length === 1 ? findVaultItem(ids[0]) : null;
      const current = one ? one.group || "" : null;
      vs.modal = { type: "move", needsOpen: true, ids, current, target: current === null ? "" : current, newName: "", busy: false, error: "" };
      return render();
    }
    case "move-pick":
      if (!m || m.type !== "move") return undefined;
      m.target = value;
      m.error = "";
      render();
      if (value === V_NEW_GROUP) {
        setTimeout(() => {
          const input = document.getElementById("vaultMoveNew");
          if (input) input.focus();
        }, 0);
      }
      return undefined;
    case "move-submit":
      return submitVaultMove();
    case "folder-edit":
      return openVaultFolderEdit(value);
    case "folder-new":
      return openVaultFolderCreate();
    case "folder-add":
      return openVaultAddTo(value);
    case "folder-import":
    case "addto-import": {
      if (action === "addto-import" && m && m.busy) return undefined;
      if (action === "addto-import") vs.modal = null;
      render();
      const r = await vaultApi.pickSources(false);
      if (r && r.ok && r.paths && r.paths.length) openVaultImport(r.paths, { into: value });
      return undefined;
    }
    case "folder-remove": {
      const r = await vaultApi.deleteFolder(value);
      if (!r.ok) return showToast(vError(r, "Không xoá được thư mục."));
      vs.folders = r.folders || {};
      if (vs.groupOpen) delete vs.groupOpen[value];
      showToast(`Đã xoá thư mục “${value}”.`);
      return render();
    }
    case "addto-all": {
      if (!m || m.type !== "add-to" || m.busy) return undefined;
      const visible = vaultAddCandidates(m).map((i) => i.id);
      const allOn = visible.length && visible.every((x) => m.pick.includes(x));
      m.pick = allOn ? m.pick.filter((x) => !visible.includes(x)) : [...new Set([...m.pick, ...visible])];
      return patchVaultAddTo(true);
    }
    case "addto-submit":
      return submitVaultAddTo();
    case "folder-edit-mode":
      if (!m || m.type !== "folder-edit") return undefined;
      m.mode = value;
      m.error = "";
      if (value === "item" && !m.itemId) {
        const first = vaultSortItems(vaultGroupItems(m.group), true).find((i) => i.thumbUrl);
        if (first) m.itemId = first.id;
      }
      return render();
    case "folder-edit-pick":
      if (!m || m.type !== "folder-edit") return undefined;
      m.itemId = id;
      return render();
    case "folder-edit-file":
      return addVaultFolderImage("file");
    case "folder-edit-paste":
      return addVaultFolderImage("paste");
    case "folder-edit-submit":
      return submitVaultFolderEdit();
    case "group-export":
    case "group-delete": {
      const ids = vaultGroupItems(value).map((i) => i.id);
      if (!ids.length) return undefined;
      vs.modal = action === "group-export"
        ? { type: "export", needsOpen: true, ids, dir: "", free: null, removeFromVault: false, busy: false, error: "" }
        : { type: "delete", needsOpen: true, ids, busy: false, error: "" };
      return render();
    }
    case "select-none":
      vs.selected = [];
      return render();
    case "select-all":
      vs.selected = vaultVisibleItems().filter((i) => !i.broken).map((i) => i.id);
      return render();
    case "job-cancel":
      return vaultApi.cancelJob(id);
    case "job-pause":
      return vaultApi.pauseJob(id);
    case "job-resume":
      return vaultApi.resumeJob(id);
    case "job-retry":
      return vaultApi.retryJob(id);
    case "job-confirm":
      return vaultApi.confirmJob(id);
    case "previews-retry": {
      const job = vs.jobs.find((j) => j.id === id);
      const ids = job && job.result && Array.isArray(job.result.failures) ? job.result.failures.map((x) => x.id).filter((x) => findVaultItem(x)) : [];
      if (!ids.length) return undefined;
      const r = await vaultApi.makePreviews(ids);
      if (!r.ok) return showToast(vError(r, "Không bắt đầu được."));
      await vaultApi.removeJob(id);
      return showToast(`Đang tạo lại video xem trước cho ${r.count || ids.length} video (xem trong Tiến trình).`);
    }
    case "job-top":
      return vaultPrioritize(id, false);
    case "job-now": {
      const running = vaultRunningJob();
      // Work already done on the running job is lost: ask first unless it has barely started.
      if (running && (running.percent || 0) >= 3) {
        vs.modal = { type: "run-now", id, runningName: running.name, percent: Math.floor(running.percent || 0) };
        return render();
      }
      return vaultPrioritize(id, true);
    }
    case "run-now-confirm":
      if (m && m.type === "run-now") {
        vs.modal = null;
        render();
        return vaultPrioritize(m.id, true);
      }
      return undefined;
    case "job-remove":
      return vaultApi.removeJob(id);
    case "job-play":
      if (findVaultItem(id)) return vaultPlay(id);
      return showToast("Video này không còn trong Kho.");
    case "job-reveal":
      return vaultApi.reveal(value);
    case "jobs-clear":
      return vaultApi.clearFinishedJobs();
    case "jobs-done-toggle": {
      const finished = vs.jobs.filter((x) => V_FINISHED.has(x.status));
      const open = vs.doneOpen == null ? finished.some((x) => x.status === "error") : vs.doneOpen;
      vs.doneOpen = !open;
      return render();
    }
    case "restored-dismiss":
      if (vs.st) vs.st.restoredQueue = null;
      render();
      return vaultApi.dismissRestored();
    case "lane-toggle": {
      const lanes = vaultLaneList(vaultRunningJobs());
      const busy = lanes.filter((l) => l.job || l.ahead).map((l) => l.key);
      const open = vs.laneOpen === "" ? "" : busy.includes(vs.laneOpen) ? vs.laneOpen : busy[0] || "";
      vs.laneOpen = open === value ? "" : value;
      return render();
    }
    case "keep-awake":
      return updateSettings({ keepAwakeUntilDone: !(state.settings?.keepAwakeUntilDone !== false) });
    case "jobs-pause":
      return vaultApi.pauseJobs();
    case "jobs-resume":
      return vaultApi.resumeJobs();
    case "quick-lock":
    case "lock-now": {
      if (!vaultCanQuickLock()) return undefined;
      vs.fxWanted = performance.now();
      if (action === "quick-lock") {
        vs.qlAt = performance.now();
        if (typeof refreshSidebar === "function") refreshSidebar();
      }
      const r = await vaultApi.lock(false);
      if (!r.ok) {
        vs.fxWanted = 0;
        if (r.error && r.error.code === "jobs-running") {
          vs.modal = { type: "lock-jobs", busy: false, quick: action === "quick-lock" };
          return render();
        }
        vs.qlAt = 0;
        if (typeof refreshSidebar === "function") refreshSidebar();
        showToast(vError(r));
      }
      return undefined;
    }
    case "lock-force":
      vs.fxWanted = performance.now();
      if (m && m.quick) vs.qlAt = performance.now();
      vs.modal = null;
      render();
      return vaultApi.lock(true);
    case "pin-key":
    case "pin-del": {
      const input = document.getElementById("vaultPinInput");
      if (!input || input.disabled) return undefined;
      const typed = vs.codeStep ? vs.code : vs.pin;
      const max = vs.codeStep ? 6 : vPinSpec().length || 0;
      const next = action === "pin-del" ? typed.slice(0, -1) : (typed + value).replace(/\D/g, "").slice(0, max);
      input.value = next;
      input.focus({ preventScroll: true });
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return undefined;
    }
    case "pin-submit":
      return submitVaultPinModal();
    case "pin-submit-text":
      if (vs.pin && !vs.pinBusy) vaultUnlock();
      return undefined;
    case "code-back":
      resetVaultCodeStep();
      vaultApi.unlockCancel().catch(() => {});
      render();
      setTimeout(focusVaultPin, 0);
      return undefined;
    case "time-settings":
      vaultApi.openWindowsSettings("time").catch(() => {});
      return undefined;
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
        if (m.first) {
          showToast(encrypting
            ? `Đã bật khoá. Đang mã hoá ${encrypting} video có sẵn trong Kho.`
            : m.plainLeft ? `Đã bật khoá. ${m.plainLeft} video có sẵn chưa mã hoá: mã hoá sau trong Cài đặt.` : "Đã bật khoá Kho riêng.");
        }
      }
      return undefined;
    case "encrypt-existing": {
      const r = await vaultApi.encryptAll();
      if (!r.ok) return showToast(vError(r));
      showToast(r.count ? `Đang mã hoá ${r.count} video (xem trong Tiến trình).` : "Mọi video trong Kho đã được mã hoá.");
      return render();
    }
    case "lock-enable":
      vs.modal = { type: "pin-new", needsOpen: true, kind: "6", pin1: "", pin2: "", encryptExisting: true, busy: false, error: "" };
      render();
      setTimeout(() => document.getElementById("vaultPin1") && document.getElementById("vaultPin1").focus(), 0);
      return undefined;
    case "lock-change":
      vs.modal = { type: "pin-change", needsOpen: true, kind: vSpecKind(vPinSpec()), old: "", pin1: "", pin2: "", code: "", busy: false, error: "" };
      render();
      setTimeout(() => document.getElementById("vaultPinOld") && document.getElementById("vaultPinOld").focus(), 0);
      return undefined;
    case "lock-recovery":
    case "lock-disable":
      vs.modal = { type: "pin-ask", needsOpen: true, purpose: action === "lock-disable" ? "disable" : "recovery", pin: "", code: "", busy: false, error: "" };
      render();
      setTimeout(() => document.getElementById("vaultPinAsk") && document.getElementById("vaultPinAsk").focus(), 0);
      return undefined;
    case "pin-kind":
      if (m && (m.type === "pin-new" || m.type === "pin-change") && !m.busy && value !== m.kind) {
        m.kind = value;
        m.pin1 = "";
        m.pin2 = "";
        m.error = "";
        render();
        setTimeout(() => { const el = document.getElementById("vaultPin1"); if (el) el.focus(); }, 0);
      }
      return undefined;
    case "totp-on":
    case "totp-move":
      vs.modal = { type: "totp", needsOpen: true, move: action === "totp-move", step: "auth", pin: "", code: "", confirm: "", busy: false, error: "" };
      render();
      if (action === "totp-move" && vs.st && vs.st.totp && vs.st.totp.recoveryMove) vaultTotpStep();
      else setTimeout(() => { const el = document.getElementById("vaultTotpAuth"); if (el) el.focus(); }, 0);
      return undefined;
    case "totp-next":
    case "totp-confirm":
      return vaultTotpStep();
    case "totp-cancel":
      vs.modal = null;
      vaultApi.totpCancel().catch(() => {});
      return render();
    case "totp-copy":
      if (m && m.secret) vaultCopy(m.secret.replace(/\s+/g, ""));
      return undefined;
    case "totp-off":
      vs.modal = {
        type: "auth", needsOpen: true, pin: "", code: "", busy: false, error: "", danger: true,
        title: "Tắt mã một lần 6 số",
        text: "Sau khi tắt, chỉ cần mã PIN là mở được Kho, cả từ iPhone. Ứng dụng xác thực trên điện thoại vẫn còn dòng “ViSUBLY · Kho riêng”: bạn tự xoá dòng đó.",
        submit: "Tắt mã một lần",
        done: "Đã tắt mã một lần 6 số.",
        run: (auth) => vaultApi.totpDisable(auth.code)
      };
      render();
      setTimeout(() => { const el = document.getElementById("vaultAuthAsk"); if (el) el.focus(); }, 0);
      return undefined;
    case "auth-submit":
      return submitVaultAuth();
    case "unlock-log":
      return openVaultUnlockLog();
    case "log-clear":
      if (m && m.type === "unlock-log") {
        Object.assign(m, { clearing: true, pin: "", code: "", error: "" });
        render();
        setTimeout(() => { const el = document.getElementById("vaultLogAuth"); if (el) el.focus(); }, 0);
      }
      return undefined;
    case "log-clear-cancel":
      if (m && m.type === "unlock-log") Object.assign(m, { clearing: false, error: "" });
      return render();
    case "log-clear-submit": {
      if (!m || m.type !== "unlock-log" || m.busy) return undefined;
      const { auth, error } = vAuthOf(m);
      if (error) {
        m.error = error;
        return render();
      }
      m.busy = true;
      render();
      const r = await vaultApi.clearUnlockLog(auth);
      m.busy = false;
      if (!r.ok) {
        m.error = vError(r);
        m.code = "";
        return render();
      }
      Object.assign(m, { clearing: false, error: "" });
      return openVaultUnlockLog();
    }
    case "alert-ack":
      if (vs.st) vs.st.unlockAlert = null;
      render();
      return vaultApi.ackUnlockAlert();
    case "pref-totp-ask":
      return vaultApi.updatePrefs({ totpAsk: value });
    case "pref-tray-lock":
      return vaultApi.updatePrefs({ lockOnTray: !(vs.st && vs.st.prefs && vs.st.prefs.lockOnTray !== false) });
    case "pref-panic": {
      const r = await vaultApi.updatePrefs({ panicOn: !(vs.st && vs.st.prefs && vs.st.prefs.panicOn !== false) });
      if (r && !r.ok) showToast(vError(r));
      return undefined;
    }
    case "pref-notify-wrong":
      return vaultApi.updatePrefs({ notifyWrong: !(vs.st && vs.st.prefs && vs.st.prefs.notifyWrong !== false) });
    case "panic-change":
      vs.modal = { type: "panic-key", key: "", busy: false, error: "" };
      render();
      setTimeout(() => { const el = document.querySelector("[data-vault-panic-capture]"); if (el) el.focus(); }, 0);
      return undefined;
    case "panic-save": {
      if (!m || m.type !== "panic-key" || !m.key || m.busy) return undefined;
      m.busy = true;
      render();
      const r = await vaultApi.updatePrefs({ panicKey: m.key });
      m.busy = false;
      if (r && !r.ok) {
        m.error = vError(r);
        m.key = "";
        return render();
      }
      vs.modal = null;
      render();
      return showToast(`Phím khẩn cấp: ${vKeyWords(m.key)}.`);
    }
    case "pref-format":
      return vaultApi.updatePrefs({ format: value });
    case "pref-quality":
      return vaultApi.updatePrefs({ quality: value });
    case "pref-parallel": {
      const n = value === "auto" ? null : Number(value);
      const p = vs.st && vs.st.parallel;
      if (n === 2 && p && (!p.hw || p.threads < 4)) {
        showToast(p.hw ? `Máy này chỉ có ${p.threads} luồng CPU: chạy 2 video cùng lúc có thể không nhanh hơn.` : "Máy này nén bằng CPU: chạy 2 video cùng lúc không nhanh hơn mà làm máy chậm.");
      }
      return vaultApi.updatePrefs({ parallel: n });
    }
    case "pref-autolock":
      return vaultApi.updatePrefs({ autoLockMin: Number(value) });
    case "pref-screenlock":
      return vaultApi.updatePrefs({ lockOnScreenLock: !(vs.st && vs.st.prefs && vs.st.prefs.lockOnScreenLock) });
    case "pref-sleepwork":
      return vaultApi.updatePrefs({ sleepKeepsWork: !(vs.st && vs.st.prefs && vs.st.prefs.sleepKeepsWork !== false) });
    case "pref-remote":
      return vaultApi.updatePrefs({ remote: !(vs.st && vs.st.prefs && vs.st.prefs.remote !== false) });
    case "pref-remote-unlock":
      return vaultApi.updatePrefs({ remoteUnlock: !(vs.st && vs.st.prefs && vs.st.prefs.remoteUnlock !== false) });
    case "pref-preview":
      return vaultApi.updatePrefs({ preview: !(vs.st && vs.st.prefs && vs.st.prefs.preview !== false) });
    case "vault-rescan": {
      const r = await vaultApi.rescan();
      if (!r.ok) return showToast(vError(r, "Không bắt đầu được."));
      showToast(`Đang quét ${r.count || 0} video trong Kho (xem trong Tiến trình).`);
      return render();
    }
    case "make-previews": {
      const r = await vaultApi.makePreviews();
      if (!r.ok) return showToast(vError(r, "Không bắt đầu được."));
      if (r.count) showToast(`Đang tạo video xem trước cho ${r.count} video (xem trong Tiến trình).`);
      return render();
    }
    case "pref-target-rule":
      return vaultApi.updatePrefs({ targetRule: value === "main" ? "main" : "same" });
    case "pref-disk-health":
      return vaultApi.updatePrefs({ diskHealth: !(vs.st && vs.st.prefs && vs.st.prefs.diskHealth !== false) });
    case "pref-embed-cover":
      return vaultApi.updatePrefs({ embedCover: !(vs.st && vs.st.prefs && vs.st.prefs.embedCover !== false) });
    case "pref-purge-original":
      return updateSettings({ skipRecycleBin: !(state.settings && state.settings.skipRecycleBin === true) });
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

// ---- drag & drop: vault videos onto a folder row; files from Explorer onto a folder row -----------------------

const V_DRAG_TYPE = "application/x-visubly-vault-items";
// Buttons whose action starts work or waits on the main process: disabled while it runs.
const V_ONE_SHOT = new Set([
  "encrypt-existing", "make-previews", "job-cancel", "job-pause", "job-resume", "job-retry", "job-confirm", "previews-retry", "vault-rescan", "job-top", "job-now", "job-remove", "jobs-clear",
  "jobs-pause", "jobs-resume", "lock-now", "drive-move", "folder-remove", "add", "add-folder", "folder-import", "reload", "cover-now",
  "member-add", "member-remove-yes", "member-forget-yes", "member-primary", "setup-open", "setup-create"
]);
let vaultDragIds = null;
let vaultDropTimer = null;

function vaultDragHas(event, type) {
  return Array.from((event.dataTransfer && event.dataTransfer.types) || []).includes(type);
}

/** Highlights one folder row; dragover keeps it lit, so it clears itself shortly after the drag leaves. */
function setVaultDropTarget(section) {
  document.querySelectorAll(".vault-sec.is-drop-target").forEach((el) => { if (el !== section) el.classList.remove("is-drop-target"); });
  clearTimeout(vaultDropTimer);
  if (!section) return;
  section.classList.add("is-drop-target");
  vaultDropTimer = setTimeout(() => setVaultDropTarget(null), 900); // a still mouse gets dragover only every ~350 ms
}

function vaultDropSection(event) {
  return state.screen === "vault" && event.target && event.target.closest ? event.target.closest("[data-vault-drop]") : null;
}

if (vaultApi) {
  document.addEventListener("dragstart", (event) => {
    const card = event.target && event.target.closest ? event.target.closest("[data-vault-drag]") : null;
    if (!card || state.screen !== "vault" || !event.dataTransfer) return;
    const id = card.dataset.vaultDrag;
    const ids = vs.selected.includes(id) ? vs.selected.slice() : [id];
    vaultDragIds = ids;
    event.dataTransfer.setData(V_DRAG_TYPE, JSON.stringify(ids));
    event.dataTransfer.effectAllowed = "move";
    if (ids.length > 1) {
      const ghost = document.createElement("div");
      ghost.className = "vault-drag-ghost";
      ghost.innerHTML = `${icon("video", { size: 16 })}<span>${ids.length} video</span>`;
      document.body.appendChild(ghost);
      event.dataTransfer.setDragImage(ghost, 18, 18);
      setTimeout(() => ghost.remove(), 0);
    }
    stopVaultPreview();
  });
  document.addEventListener("dragover", (event) => {
    if (vaultDragOverTarget(event)) return;
    if (state.screen !== "vault") return;
    if (vaultDragHas(event, V_DRAG_TYPE)) {
      const section = vaultDropSection(event);
      const group = section ? section.dataset.vaultDrop : null;
      const ok = Boolean(section && vaultDragIds && vaultDragIds.some((id) => {
        const item = findVaultItem(id);
        return item && (item.group || "") !== group;
      }));
      if (ok) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      }
      setVaultDropTarget(ok ? section : null);
      return;
    }
    if (!vaultDragHas(event, "Files")) return;
    // Files from Explorer: over a folder row they go straight into that folder.
    const section = vaultDropSection(event);
    setVaultDropTarget(section);
    // The hint card sits at the bottom, or at the top while the pointer is low, so it never covers the target row.
    document.body.classList.toggle("is-drop-low", event.clientY > window.innerHeight * 0.55);
    const text = document.querySelector("[data-drop-text]");
    if (text) {
      text.textContent = !section
        ? "Thả video hoặc thư mục để chuyển vào Kho riêng"
        : section.dataset.vaultDrop
          ? `Thả để chuyển vào thư mục “${section.dataset.vaultDrop}”`
          : "Thả để chuyển vào Kho, để ngoài thư mục (Video lẻ)";
    }
  });
  // Capture phase: runs before app.js's drop handler, which then calls vaultOnDrop (reads vs.dropInto).
  document.addEventListener("drop", (event) => {
    vs.dropInto = undefined;
    const section = vaultDropSection(event);
    setVaultDropTarget(null);
    if (vaultDragHas(event, V_DRAG_TYPE)) {
      event.preventDefault();
      let ids = vaultDragIds;
      if (!ids) {
        try { ids = JSON.parse(event.dataTransfer.getData(V_DRAG_TYPE) || "[]"); } catch { ids = []; }
      }
      vaultDragIds = null;
      if (section && Array.isArray(ids) && ids.length) {
        const group = section.dataset.vaultDrop;
        const moving = ids.filter((id) => { const item = findVaultItem(id); return item && (item.group || "") !== group; });
        if (moving.length) moveVaultItems(moving, group).catch((error) => showToast(error.message || String(error)));
      }
      return;
    }
    clearVaultDropMarks();
    if (vaultTakeDrop(event)) {
      event.preventDefault();
      event.visublyHandled = true; // app.js only clears its overlay
      return;
    }
    if (section && vaultDragHas(event, "Files")) vs.dropInto = section.dataset.vaultDrop;
  }, true);
  document.addEventListener("dragend", () => {
    vaultDragIds = null;
    setVaultDropTarget(null);
    clearVaultDropMarks();
  });
}

// ---- drops the vault takes itself: a dialog that takes files / pictures, a subtitle or picture on a card --------

/** Paths of dropped files (read during the drop event: the DataTransfer is emptied afterwards). */
function vDropPaths(dt) {
  if (!dt || !Array.from(dt.types || []).includes("Files")) return [];
  return Array.from(dt.files || [])
    .map((file) => (typeof desktop.getPathForFile === "function" ? desktop.getPathForFile(file) : file.path) || "")
    .filter(Boolean);
}

/** Pictures dragged from a web page (Chrome, Edge, Firefox): the <img> address first (the picture itself), then the
 *  dragged link and plain text. Only http(s) and data:image addresses; the HTML is parsed inert (nothing loads). */
function vaultDropImageSources(dt) {
  if (!dt) return [];
  const types = Array.from(dt.types || []);
  if (types.includes(V_DRAG_TYPE)) return [];
  const out = [];
  if (types.includes("text/html")) {
    try {
      const doc = new DOMParser().parseFromString(dt.getData("text/html") || "", "text/html");
      for (const img of doc.querySelectorAll("img")) {
        // srcset: the widest picture offered
        const set = String(img.getAttribute("srcset") || "").split(",").map((part) => part.trim().split(/\s+/)).filter((x) => x[0]);
        set.sort((a, b) => (parseFloat(b[1]) || 0) - (parseFloat(a[1]) || 0));
        if (set[0]) out.push(set[0][0]);
        if (img.getAttribute("src")) out.push(img.getAttribute("src"));
      }
    } catch {}
  }
  if (types.includes("text/uri-list")) out.push(...String(dt.getData("text/uri-list") || "").split(/\r?\n/).filter((l) => l && !l.startsWith("#")));
  if (types.includes("text/plain")) {
    const text = String(dt.getData("text/plain") || "").trim();
    if (/^https?:\/\/\S+$/i.test(text)) out.push(text);
  }
  const seen = new Set();
  return out.map((s) => s.trim()).filter((s) => /^https?:\/\//i.test(s) || /^data:image\/(?!svg)/i.test(s)).filter((s) => !seen.has(s) && seen.add(s)).slice(0, 4);
}

function vDataUrlBytes(url) {
  const m = /^data:image\/[a-z0-9.+-]+(;[^,]*)?,(.*)$/is.exec(url);
  if (!m) return null;
  try {
    if (/;base64/i.test(m[1] || "")) {
      const bin = atob(m[2]);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }
    return new TextEncoder().encode(decodeURIComponent(m[2]));
  } catch {
    return null;
  }
}

/** True when the drop is the vault's own: called in the capture phase, before app.js. */
function vaultTakeDrop(event) {
  const dt = event.dataTransfer;
  if (!dt || !vaultApi) return false;
  const m = vs.modal;
  const paths = vDropPaths(dt);
  const web = vaultDropImageSources(dt);
  if (m && (m.type === "cover" || m.type === "folder-edit")) {
    if (!paths.length && !web.length) return false;
    dropVaultCoverImage({ paths, web }).catch((error) => showToast(error.message || String(error)));
    return true;
  }
  if (m && m.type === "subs") {
    if (!paths.length) return false;
    const subs = paths.filter((p) => V_SUB_RE.test(p));
    if (subs.length) addVaultItemSubs(m.id, subs);
    else showToast("Chỉ nhận file phụ đề SRT, VTT, ASS hoặc SSA.");
    return true;
  }
  if (m && m.type === "import") {
    if (!paths.length) return false;
    if (!m.prep || m.busy || m.merging) {
      showToast("Đang đọc các file trước, hãy thả lại sau giây lát.");
      return true;
    }
    const rowEl = event.target && event.target.closest ? event.target.closest("[data-vault-imp-row]") : null;
    addToVaultImport(paths, rowEl ? Number(rowEl.dataset.vaultImpRow) : -1).catch((error) => showToast(error.message || String(error)));
    return true;
  }
  if (m || state.screen !== "vault" || !vaultReady()) return false;
  const card = event.target && event.target.closest ? event.target.closest("[data-vault-drag]") : null;
  if (!card) return false;
  const id = card.dataset.vaultDrag;
  if (paths.length && paths.every((p) => V_SUB_RE.test(p))) {
    addVaultItemSubs(id, paths);
    return true;
  }
  if ((paths.length === 1 && V_IMAGE_RE.test(paths[0])) || (!paths.length && web.length)) {
    openVaultCover(id);
    dropVaultCoverImage({ paths, web }).catch((error) => showToast(error.message || String(error)));
    return true;
  }
  return false;
}

let vaultDropMarkTimer = null;

/** Lights the element that will take the drop; a still mouse gets dragover only every ~350 ms, so it clears itself. */
function markVaultDrop(el, cls) {
  document.querySelectorAll(".is-drop-over, .is-sub-target, .is-drop-card").forEach((x) => { if (x !== el) x.classList.remove("is-drop-over", "is-sub-target", "is-drop-card"); });
  clearTimeout(vaultDropMarkTimer);
  if (!el) return;
  el.classList.add(cls);
  vaultDropMarkTimer = setTimeout(() => markVaultDrop(null), 900);
}

function clearVaultDropMarks() {
  markVaultDrop(null);
}

/** dragover on a target of vaultTakeDrop: accepts the drag (web pictures too, which app.js does not) and lights
 *  the target. True = handled here. */
function vaultDragOverTarget(event) {
  if (!vaultApi || vaultDragHas(event, V_DRAG_TYPE)) return false;
  const files = vaultDragHas(event, "Files");
  const webish = vaultDragHas(event, "text/uri-list") || vaultDragHas(event, "text/html");
  const m = vs.modal;
  const accept = () => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };
  const say = (text) => {
    const el = document.querySelector("[data-drop-text]");
    if (el) el.textContent = text;
  };
  if (m && (m.type === "cover" || m.type === "folder-edit" || m.type === "subs")) {
    if (!files && !(webish && m.type !== "subs")) return true;
    accept();
    markVaultDrop(document.querySelector(".vault-takes-drop"), "is-drop-over");
    return true;
  }
  if (m && m.type === "import") {
    if (!files) return true;
    const row = event.target && event.target.closest ? event.target.closest("[data-vault-imp-row]") : null;
    markVaultDrop(row, "is-sub-target");
    say(row ? `Thả phụ đề để gắn cho “${row.querySelector("strong")?.textContent || "video này"}”` : "Thả để thêm vào danh sách · thả phụ đề lên một dòng video để gắn cho video đó");
    return true; // app.js accepts Files drags
  }
  if (m || state.screen !== "vault" || !vaultReady()) return false;
  const card = event.target && event.target.closest ? event.target.closest("[data-vault-drag]") : null;
  if (!card) {
    markVaultDrop(null);
    return false;
  }
  const item = findVaultItem(card.dataset.vaultDrag);
  const kinds = Array.from(event.dataTransfer.items || []).map((x) => String(x.type || ""));
  const images = files && kinds.length === 1 && kinds[0].startsWith("image/");
  const videos = kinds.some((k) => k.startsWith("video/"));
  if (!files && !webish) return false;
  if (videos) return false; // videos dropped on a card go into its folder (vaultOnDrop)
  accept();
  markVaultDrop(card, "is-drop-card");
  say(images || !files
    ? `Thả ảnh để làm ảnh bìa cho “${item ? item.title : "video này"}”`
    : `Thả phụ đề để gắn cho “${item ? item.title : "video này"}”`);
  return true;
}

if (vaultApi) {
  // A row of the transfer dialog is a <label>: a click on a tag in it (the automatic “SUB”, “phụ đề trong file”, a
  // subtitle chip) looked like a control but unticked the video (QA-07, 16/12). Only the box and the text tick it.
  document.addEventListener("click", (event) => {
    const t = event.target instanceof Element ? event.target : null;
    if (t && t.closest(".vault-import-row .vault-subtag.is-auto, .vault-import-row .vault-tag") && !t.closest("button, a, input, select")) event.preventDefault();
  }, true);
  document.addEventListener("click", (event) => {
    const el = event.target.closest("[data-vault]");
    if (vs.menu && !event.target.closest(".vault-menu-wrap")) {
      vs.menu = null;
      patchVaultItems();
    }
    if (!el || el.disabled) return;
    // One-shot actions: the button stays disabled until the action is done (no double clicks, visible feedback).
    const oneShot = V_ONE_SHOT.has(el.dataset.vault);
    if (oneShot) {
      if (el.dataset.busy) return;
      el.dataset.busy = "1";
      el.disabled = true;
      el.classList.add("is-busy");
    }
    handleVaultAction(el.dataset.vault, el)
      .catch((error) => showToast(error.message || String(error)))
      .finally(() => {
        if (oneShot && el.isConnected) {
          delete el.dataset.busy;
          el.disabled = false;
          el.classList.remove("is-busy");
        }
      });
  });

  document.addEventListener("change", (event) => {
    const t = event.target;
    if (t.id === "vaultPreviewSec") {
      vaultApi.updatePrefs({ previewSec: Number(t.value) });
      return;
    }
    if (t.id === "vaultSort") {
      vs.sort = t.value;
      render();
      return;
    }
    if (t.matches("[data-vault-player-sub]") && state.player.vault) {
      loadVaultPlayerSubtitle(state.player.vault.id, Number(t.value));
      return undefined;
    }
    if (t.matches("[data-vault-select]")) {
      const id = t.dataset.vaultSelect;
      vs.selected = t.checked ? [...new Set([...vs.selected, id])] : vs.selected.filter((x) => x !== id);
      return render();
    }
    const m = vs.modal;
    if (t.matches("[data-vault-dest]") && m && m.type === "import") {
      m.dest = { ...(m.dest || {}), [t.dataset.vaultDest]: t.value };
      return render();
    }
    if (t.matches("[data-vault-gdrive]") && m && m.type === "import" && m.prep) {
      vImpSetGroupDrive(m, t.dataset.vaultGdrive, t.value);
      return render();
    }
    if (t.matches("[data-vault-rowdrive]") && m && m.type === "import" && m.prep) {
      vImpSetRowDrive(m, Number(t.dataset.vaultRowdrive), t.value);
      return render();
    }
    if (t.matches("[data-vault-subfor]") && m && m.type === "import" && m.prep) {
      const sub = (m.prep.unmatched || [])[Number(t.dataset.vaultSubfor)];
      const row = Number(t.value);
      if (sub && t.value !== "" && m.prep.files[row]) {
        vImpAddSubs(m, row, [sub]);
        showToast(`Đã gắn ${sub.name} cho ${m.prep.files[row].name}.`);
      }
      return render();
    }
    if (t.matches("[data-vault-cloudkeep]") && m && m.type === "cloud-play") {
      m.keep = t.checked;
      return render();
    }
    if (t.matches("[data-vault-cloudimp-delete]") && m && m.type === "cloud-import") {
      m.deleteOriginal = t.checked;
      return render();
    }
    if (t.matches("[data-vault-cloudimp-format]") && m && m.type === "cloud-import") {
      m.format = ["keep", "hevc", "av1"].includes(t.value) ? t.value : "keep";
      return render();
    }
    if (t.matches("[data-vault-cloudimp-group]") && m && m.type === "cloud-import") {
      // Not drawn again here: a click on the button right after typing must not land on a new one.
      m.group = t.value;
      return undefined;
    }
    if (t.matches("[data-vault-include]") && m && m.type === "import") {
      const index = Number(t.dataset.vaultInclude);
      m.exclude = t.checked ? m.exclude.filter((i) => i !== index) : [...m.exclude, index];
      return render();
    }
    if (t.matches("[data-vault-addpick]") && m && m.type === "add-to") {
      const id = t.dataset.vaultAddpick;
      m.pick = t.checked ? [...new Set([...m.pick, id])] : m.pick.filter((x) => x !== id);
      const row = t.closest(".vault-addto-row");
      if (row) row.classList.toggle("is-on", t.checked);
      return patchVaultAddTo(false);
    }
    if (t.matches("[data-vault-toggle]") && m) {
      m[t.dataset.vaultToggle] = t.checked;
      return render();
    }
    if (t.matches("[data-capture-vault-group]")) {
      state.capture.vaultGroup = t.value;
      state.capture.error = "";
      render();
      if (t.value === V_NEW_GROUP) setTimeout(() => { const input = document.getElementById("captureVaultNewName"); if (input) input.focus(); }, 0);
      return undefined;
    }
    return undefined;
  });

  document.addEventListener("input", (event) => {
    const t = event.target;
    if (t.id === "vaultPreviewSec") {
      const sec = Number(t.value) || 15;
      const len = document.querySelector("[data-vault-prev-len]");
      if (len) len.textContent = `${sec} giây`;
      const info = document.querySelector("[data-vault-prev-info]");
      if (info) info.textContent = `Ghép ${Math.max(3, Math.min(10, Math.round(sec / 3)))} đoạn · khoảng ${vNum(vaultPreviewMb(sec))} MB mỗi video`;
      return;
    }
    if (t.id === "vaultPinInput") {
      const spec = vPinSpec();
      const code = Boolean(vs.codeStep);
      if (!code && spec.kind === "text") {
        vs.pin = t.value;
      } else {
        const max = code ? 6 : spec.length;
        const digits = t.value.replace(/\D/g, "").slice(0, max);
        if (digits !== t.value) t.value = digits;
        if (code) vs.code = digits;
        else vs.pin = digits;
        patchVaultPinCells(digits);
        if (digits.length === max) setTimeout(() => (code ? vaultUnlockCode() : vaultUnlock()), 0);
      }
      const shown = code ? vs.codeError : vs.pinError;
      if (shown) {
        if (code) {
          vs.codeError = "";
          vs.codeClock = false;
        } else {
          vs.pinError = "";
        }
        const el = document.querySelector("[data-vault-pin-error]");
        if (el) {
          el.textContent = code ? V_CODE_HINT : vPinHint(spec);
          el.classList.remove("is-error");
        }
      }
      return;
    }
    if (t.matches("[data-capture-vault-newname]")) {
      state.capture.vaultNewName = t.value;
      return;
    }
    if (t.id === "vaultAddToSearch" && vs.modal && vs.modal.type === "add-to") {
      vs.modal.q = t.value;
      patchVaultAddTo(true);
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
      const rspec = vPinSpec();
      if (t.dataset.vaultRfield === "pin" && rspec.kind === "digits") {
        v = v.replace(/\D/g, "").slice(0, rspec.length);
        if (v !== t.value) t.value = v;
      }
      vs.recovery[t.dataset.vaultRfield] = v;
      return;
    }
    if (t.matches("[data-vault-field]") && vs.modal) {
      let v = t.value;
      if (t.dataset.vaultDigits !== undefined) {
        v = v.replace(/\D/g, "").slice(0, Number(t.dataset.vaultDigits) || 4);
        if (v !== t.value) t.value = v;
      }
      vs.modal[t.dataset.vaultField] = v;
      if (vs.modal.type === "folder-edit") patchVaultFolderPreview();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (vs.modal && vs.modal.type === "panic-key" && event.target && event.target.matches && event.target.matches("[data-vault-panic-capture]")) {
      if (event.key === "Escape" || event.key === "Tab") return;
      event.preventDefault();
      const m = vs.modal;
      const key = vAcceleratorOf(event);
      if (key === null) return; // only modifiers so far
      m.key = key || "";
      m.error = key ? "" : "Cần Ctrl hoặc Alt và một chữ cái, chữ số hay phím F.";
      render();
      setTimeout(() => { const el = document.querySelector("[data-vault-panic-capture]"); if (el) el.focus(); }, 0);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && (event.key === "v" || event.key === "V") && vs.modal && vs.modal.type === "folder-edit"
      && !(event.target && event.target.matches && event.target.matches("input, textarea"))) {
      event.preventDefault();
      vs.modal.mode = "image";
      addVaultFolderImage("paste");
      return;
    }
    if (vs.menu && document.querySelector(".vault-menu")) {
      const key = vs.menu;
      const entries = [...document.querySelectorAll(".vault-menu .vault-menu-item")];
      if (event.key === "Escape") {
        event.preventDefault();
        vs.menu = null;
        patchVaultItems();
        focusVaultMenuButton(key);
        return;
      }
      if ((event.key === "ArrowDown" || event.key === "ArrowUp") && entries.length) {
        event.preventDefault();
        const at = entries.indexOf(document.activeElement);
        const next = event.key === "ArrowDown" ? (at + 1) % entries.length : (at - 1 + entries.length) % entries.length;
        entries[next].focus();
        return;
      }
      if (event.key === "Tab") {
        vs.menu = null;
        patchVaultItems();
        focusVaultMenuButton(key);
      }
    }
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
    } else if (t.id === "vaultMoveNew") {
      event.preventDefault();
      submitVaultMove();
    } else if (t.id === "vaultFolderName") {
      event.preventDefault();
      submitVaultFolderEdit();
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

/** Two sidebar items: "Kho riêng" (the videos) and "Tiến trình" (its jobs). */
/** Sidebar block between the dividers: locked = only "Kho riêng" (opens the PIN screen); open = "Kho riêng" + "Tiến trình". */
function renderVaultNavItem() {
  if (!vaultApi) return "";
  const s = vs.st;
  const a = vaultAnim();
  const onVault = state.screen === "vault";
  const onJobs = state.screen === "vault-jobs";
  const locked = Boolean(s && s.status === "ready" && s.hasLock && s.locked);
  const lockAnim = a.phase === "revealing" || a.phase === "locking";
  const lock = s && s.status === "ready" && s.hasLock
    ? `<span class="vault-nav-lock ${locked ? "" : "is-open"} ${lockAnim ? "is-anim" : ""}" ${lockAnim ? a.style : ""} title="${locked ? "Đang khoá" : "Đang mở khoá"}">${icon(locked ? "lock" : "unlock", { size: 14, stroke: 2.2 })}<span class="sr-only">${locked ? "Đang khoá" : "Đang mở khoá"}</span></span>`
    : "";
  const jobsVisible = Boolean(s) && s.status !== "unconfigured" && (!locked || s.moving) && a.phase !== "opening";
  let jobsItem = "";
  if (jobsVisible) {
    const badge = vaultActiveJobs().length ? `<span class="up-nav-badge is-running" data-vault-nav-badge>${vaultNavBadgeText()}</span>` : "";
    const entering = a.phase === "revealing";
    jobsItem = `
    <button type="button" class="nav-item ${onJobs ? "active" : ""} ${entering ? "is-entering" : ""}" ${entering ? a.style : ""} data-screen="vault-jobs" title="Tiến trình" ${onJobs ? 'aria-current="page"' : ""}>
      ${icon("activity", { size: 20, stroke: 2 })}
      <span>Tiến trình</span>
      ${badge}
    </button>`;
  } else if (a.phase === "locking") {
    jobsItem = `
    <button type="button" class="nav-item is-leaving" ${a.style} disabled aria-hidden="true" tabindex="-1">
      ${icon("activity", { size: 20, stroke: 2 })}
      <span>Tiến trình</span>
    </button>`;
  }
  // Khoá nhanh: under "Tiến trình" while the vault is open and has a PIN (Ctrl+L does the same).
  let quickItem = "";
  if (s && s.status === "ready" && s.hasLock && !locked && a.phase !== "opening") {
    const pressed = Boolean(vs.qlAt);
    const entering = a.phase === "revealing";
    quickItem = `
    <button type="button" class="nav-item vault-ql ${pressed ? "is-locking" : ""} ${entering ? "is-entering" : ""}" ${entering ? a.style : ""} data-vault="quick-lock" aria-label="Khoá Kho riêng ngay (Ctrl+L)" title="Khoá Kho riêng ngay · Ctrl+L" ${pressed ? "disabled" : ""}>
      ${vaultQuickLockSvg()}
      <span>${pressed ? "Đang khoá…" : "Khoá nhanh"}</span>
      <kbd>Ctrl L</kbd>
    </button>`;
  } else if (a.phase === "locking" && s && s.hasLock) {
    quickItem = `
    <button type="button" class="nav-item vault-ql is-locking is-leaving" ${a.style} disabled aria-hidden="true" tabindex="-1">
      ${vaultQuickLockSvg()}
      <span>Đang khoá…</span>
      <kbd>Ctrl L</kbd>
    </button>`;
  }
  return `
    <button type="button" class="nav-item ${onVault ? "active" : ""}" data-screen="vault" title="Kho riêng${locked ? " · đang khoá" : ""}" ${onVault ? 'aria-current="page"' : ""}>
      ${icon("vault", { size: 20, stroke: 2 })}
      <span>Kho riêng</span>
      ${lock}
    </button>${jobsItem}${quickItem}
  `;
}

// ---- rendering: screen ---------------------------------------------------------------------------------

function renderVault() {
  const s = vs.st;
  const a = vaultAnim();
  const opening = a.phase === "opening";
  const open = vaultReady() && !opening;
  const headActions = open
    ? `<button type="button" class="btn primary" data-vault="add">${icon("plus")}<span>Thêm video</span></button>
       <button type="button" class="btn secondary" data-vault="add-folder">${icon("folder")}<span>Thêm thư mục</span></button>
       ${s.hasLock ? `<button type="button" class="btn lock" data-vault="lock-now" title="Khoá Kho ngay · Ctrl+L">${icon("lock")}<span>Khoá ngay</span></button>` : ""}`
    : "";
  let body;
  if (!vaultApi) body = `<section class="card vault-setup"><p class="muted">Kho riêng chỉ có trong ứng dụng ViSUBLY trên máy tính.</p></section>`;
  else if (!s) body = `<section class="card vault-setup"><p class="muted">Đang mở Kho riêng…</p></section>`;
  else if (s.status === "unconfigured") body = renderVaultSetup();
  else if (s.status !== "ready") body = renderVaultProblem();
  else if ((s.hasLock && s.locked) || opening) body = renderVaultLock();
  else body = renderVaultOpen();
  const revealing = a.phase === "revealing" && open;
  if (s && s.status === "ready" && ((s.hasLock && s.locked) || opening)) {
    return `<section class="screen vault-screen is-locked">${body}</section>`;
  }
  return `
    <section class="screen vault-screen ${revealing ? "is-revealing" : ""}" ${revealing ? a.style : ""}>
      <div class="vault-head">
        <div class="vault-titles">
          <h1 class="h1">Kho riêng</h1>
          <p class="muted">Video riêng tư, chỉ xem được trong ViSUBLY${s && s.hasLock ? " · khoá bằng mã PIN, video được mã hoá" : ""}.</p>
        </div>
        <div class="vault-head-actions">${headActions}</div>
      </div>
      ${renderVaultUnlockAlert()}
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

// ---- first run: pick a drive (1.7.0, bảng Q) ------------------------------------------------------------------
// The app looks for "ViSUBLY Vault" at the root of every internal drive (vault:listDrives): a Kho found there (new
// Windows, app reinstalled) is offered first; otherwise the Kho is created on the picked drive.

async function loadVaultSetupDrives(force = false) {
  if (vs.setupDrives && (vs.setupDrives.loading || (!force && vs.setupDrives.drives))) return undefined;
  vs.setupDrives = { loading: true, drives: (vs.setupDrives && vs.setupDrives.drives) || null, pick: (vs.setupDrives && vs.setupDrives.pick) || "", busy: false, error: "" };
  const r = await vaultApi.listDrives().catch((error) => ({ ok: false, error: { message: error.message } }));
  const d = vs.setupDrives;
  d.loading = false;
  if (!r.ok) {
    d.drives = d.drives || [];
    d.error = vError(r, "Không đọc được danh sách ổ đĩa.");
  } else {
    d.drives = r.drives || [];
    const usable = d.drives.filter((x) => x.kind === "create" && !x.blocked);
    if (!usable.some((x) => x.letter === d.pick)) {
      const best = usable.slice().sort((a, b) => (a.system - b.system) || (b.free - a.free))[0];
      d.pick = best ? best.letter : "";
    }
  }
  return render();
}

/** Kho found at drive roots, one entry per Kho (its drives grouped by keyId). */
function vaultSetupFound(drives) {
  const byKey = new Map();
  for (const x of drives) {
    if (x.kind !== "existing" || !x.existing || x.existing.error) continue;
    const key = x.existing.keyId || x.existing.id;
    const entry = byKey.get(key) || { key, drives: [], count: 0, hasLock: false, open: null };
    entry.drives.push(x);
    entry.count += x.existing.count || 0;
    entry.hasLock = entry.hasLock || Boolean(x.existing.hasLock);
    // Open it at the first drive (setId empty), or at any of its drives.
    if (!entry.open || !x.existing.setId) entry.open = x;
    byKey.set(key, entry);
  }
  return [...byKey.values()];
}

function renderVaultSetup() {
  const d = vs.setupDrives;
  if (!d && typeof vaultApi.listDrives === "function") setTimeout(() => loadVaultSetupDrives(), 0);
  const drives = (d && d.drives) || [];
  const found = vaultSetupFound(drives);
  const picks = drives.filter((x) => x.kind === "create" || (x.kind !== "existing" && x.blocked));
  const picked = picks.find((x) => x.letter === (d && d.pick) && x.kind === "create" && !x.blocked);
  const foundHtml = found.map((k) => {
    const letters = k.drives.map((x) => x.letter);
    const where = letters.length > 1 ? `Kho trên ${letters.length} ổ: ${letters.map((l) => (l === k.open.letter ? `${l} (Kho chính)` : l)).join(", ")}` : `Kho trên ổ ${letters[0]}`;
    return `
      <div class="vault-found">
        <div class="setting-text"><span class="setting-label">Tìm thấy Kho có sẵn trên máy này</span><span class="setting-hint">${escapeHtml(`${where} · ${k.count} video.`)}${k.hasLock ? " Mở bằng mã PIN, hoặc mã khôi phục nếu máy vừa cài lại Windows." : ""}</span></div>
        <button type="button" class="btn primary" data-vault="setup-open" data-value="${escapeAttr(k.open.dir)}" ${d && d.busy ? "disabled" : ""}>Mở Kho này</button>
      </div>`;
  }).join("");
  const cards = picks.map((x) => {
    const ok = x.kind === "create" && !x.blocked;
    const on = ok && picked && picked.letter === x.letter;
    const kind = x.label || (x.system ? "Ổ hệ thống" : x.driveType === "removable" ? "Ổ rời (USB)" : "Ổ đĩa");
    const best = ok && picks.filter((y) => y.kind === "create" && !y.blocked && !y.system).sort((a, b) => b.free - a.free)[0] === x;
    const note = !ok ? (x.blocked && x.blocked.message) || "Không dùng được ổ này." : x.system ? "Dùng được nhưng không nên: ổ Windows, cài lại Windows có thể xoá mất Kho." : best ? "Đề xuất: ổ trong máy còn nhiều chỗ nhất." : "Dùng được.";
    const usedPct = x.total ? Math.min(100, ((x.total - x.free) / x.total) * 100) : 0;
    return `
      <button type="button" class="vault-drive ${on ? "is-on" : ""} ${ok ? "" : "is-blocked"}" data-vault="setup-pick" data-value="${escapeAttr(x.letter)}" aria-pressed="${Boolean(on)}" ${ok ? "" : 'aria-disabled="true"'}>
        <span class="vault-drive-head"><span class="up-radio" aria-hidden="true"></span><strong>${escapeHtml(`${x.letter} · ${kind}`)}</strong><span class="muted up-small vault-drive-free">còn ${vBytes(x.free)}${x.total ? ` / ${vBytes(x.total)}` : ""}</span></span>
        <span class="vault-disk-bar" aria-hidden="true"><span class="is-used" style="width:${usedPct.toFixed(1)}%"></span></span>
        <span class="vault-drive-note ${ok ? (x.system ? "is-warn" : "muted") : "is-danger"} up-small">${escapeHtml(note)}</span>
      </button>`;
  }).join("");
  const loading = !d || (d.loading && !d.drives);
  return `
    <section class="card vault-setup">
      <span class="vault-hero-icon">${icon("vault", { size: 34, stroke: 1.8 })}</span>
      <h2 class="h2">Tạo Kho riêng</h2>
      <ul class="vault-points">
        <li>Video chuyển vào Kho chỉ xem được trong ViSUBLY, không hiện trong Thư viện hay mục Xem gần đây.</li>
        <li>Có thể khoá bằng mã PIN (6 số, 8 số hoặc mật khẩu) và mã một lần 6 số trên điện thoại: video được mã hoá, chương trình khác không mở được.</li>
        <li>Có thể nén lại bằng AV1 hoặc HEVC để tiết kiệm dung lượng mà mắt thường không thấy khác.</li>
        <li>Vẫn xem được trên iPhone qua Remote khi Kho đang mở trên máy tính.</li>
      </ul>
      ${foundHtml}
      ${loading
        ? `<div class="vault-drives is-flat" aria-busy="true"><div class="up-bar is-indeterminate"><span></span></div><span class="muted up-small">Đang tìm các ổ đĩa…</span></div>`
        : picks.length
          ? `<div class="vault-drives is-flat" role="group" aria-label="Chọn ổ cho Kho">
              <div class="setting-label">${found.length ? "Hoặc tạo Kho mới trên một ổ" : "Chọn ổ cho Kho"}</div>
              ${d.error ? `<div class="inline-error">${escapeHtml(d.error)}</div>` : ""}
              <div class="vault-drive-list">${cards}</div>
            </div>`
          : ""}
      <div class="vault-setup-actions">
        ${picks.length ? `<button type="button" class="btn ${found.length ? "secondary" : "primary"}" data-vault="setup-create" ${picked && !d.busy ? "" : "disabled"}>${d.busy ? "Đang tạo…" : picked ? `Tạo Kho trên ổ ${escapeHtml(picked.letter)}` : "Chọn ổ"}</button>` : ""}
        <button type="button" class="btn ${picks.length || found.length ? "ghost" : "primary"}" data-vault="choose-folder">${icon("folder")}<span>Chọn thư mục có sẵn…</span></button>
      </div>
      <p class="muted up-small">App tạo thư mục ẩn “ViSUBLY Vault” ở gốc ổ đã chọn; ổ này thành Kho chính. Thêm ổ khác lúc nào cũng được trong Cài đặt › Kho trên từng ổ; Kho vẫn là một, một mã PIN.</p>
      ${renderVaultKnownList()}
    </section>
  `;
}

async function vaultSetupAction(action, value) {
  const d = vs.setupDrives;
  if (action === "setup-pick") {
    const x = d && d.drives.find((y) => y.letter === value && y.kind === "create" && !y.blocked);
    if (x) {
      d.pick = value;
      render();
    }
    return undefined;
  }
  if (!d || d.busy) return undefined;
  const target = action === "setup-open" ? value : (d.drives.find((y) => y.letter === d.pick && y.kind === "create" && !y.blocked) || {}).dir;
  if (!target) return undefined;
  d.busy = true;
  render();
  const r = await vaultApi.setFolder(target, action === "setup-open" ? "open" : "create");
  d.busy = false;
  if (!r.ok) {
    showToast(vError(r, action === "setup-open" ? "Không mở được Kho này." : "Không tạo được Kho trên ổ này."));
    loadVaultSetupDrives(true);
    return render();
  }
  vs.setupDrives = null;
  return render();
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
  const spec = vPinSpec();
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
        <label class="vault-field"><span>${spec.kind === "text" ? "Mật khẩu mới (từ 8 ký tự)" : `Mã PIN mới (${spec.length} số)`}</span>
          <input class="input ${spec.kind === "text" ? "" : "vault-pin-small"}" id="vaultRecoveryPin" data-vault-rfield="pin" type="password" ${spec.kind === "text" ? 'maxlength="128"' : `inputmode="numeric" maxlength="${spec.length}"`} autocomplete="off" value="${escapeAttr(r.pin || "")}" ${r.busy ? "disabled" : ""}>
        </label>
        ${s.totp && s.totp.on ? '<p class="muted up-small">Mã khôi phục mở Kho mà không cần mã 6 số. Mất điện thoại thì sau khi mở, chuyển mã một lần sang điện thoại mới trong Cài đặt › Kho riêng.</p>' : ""}
        <div class="vault-pin-error" role="alert">${escapeHtml(r.error || "")}</div>
        <div class="up-dialog-actions">
          ${s.devicePin ? `<button type="button" class="btn ghost" data-vault="recovery-close">Quay lại</button>` : ""}
          <button type="button" class="btn primary" data-vault="recovery-submit" ${r.busy ? "disabled" : ""}>${r.busy ? "Đang mở…" : "Mở Kho"}</button>
        </div>
      </section>
    `;
  }
  const wait = vaultWaitSeconds();
  const a = vaultAnim();
  const opening = a.phase === "opening";
  const code = Boolean(vs.codeStep) && !opening;
  const message = opening ? "" : wait ? `Nhập sai nhiều lần. Thử lại sau ${wait} giây.` : code ? vs.codeError : vs.pinError;
  const disabled = Boolean(wait || vs.pinBusy || opening);
  const wrong = !opening && vs.pinShake && performance.now() - vs.pinShake < 520;
  const pin = opening ? "" : code ? vs.code || "" : vs.pin;
  const len = code ? 6 : spec.kind === "text" ? 0 : spec.length;
  const twoStep = Boolean(s.totp && s.totp.on && (code || s.totp.codeNext));
  const firstName = spec.kind === "text" ? "Mật khẩu" : "Mã PIN";
  const cellInner = (i) => (i < pin.length ? (code ? `<span class="vlk-digit">${escapeHtml(pin[i])}</span>` : '<span class="vlk-mini"></span>') : wrong && !pin && !code ? '<span class="vlk-mini"></span>' : "");
  // The PIN screen egg hides while the full-screen animation flies its own egg in or out.
  const hid = opening || (typeof vaultFxActive === "function" && vaultFxActive());
  const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "del"];
  const bg = !opening && vaultBackgroundCount();
  return `
    <div class="vlk">
      <div class="vlk-hero ${hid ? "is-hid" : ""} ${wrong ? "is-wrong" : ""}" data-vault-hero aria-hidden="true">${vaultEggHtml("vlk", false)}</div>
      <div class="vlk-titles">
        ${twoStep ? `<div class="vlk-steps" aria-label="Các bước mở Kho"><span class="vlk-step ${code ? "is-done" : "is-now"}">${code ? "✓ " : ""}${firstName}</span>${icon("chevronRight", { size: 14 })}<span class="vlk-step ${code ? "is-now" : ""}">Mã 6 số</span></div>` : ""}
        <h1 class="vlk-title">${code ? "Nhập mã 6 số" : "Kho riêng đang khoá"}</h1>
        <p class="vlk-hint ${message ? "is-error" : ""} ${code && vs.codeClock ? "is-warn" : ""}" role="alert" data-vault-pin-error>${escapeHtml(message || (code ? V_CODE_HINT : s.totp && s.totp.on && !s.totp.codeNext && s.totp.nextAskAt ? `${vPinHint(spec)} · hỏi lại mã 6 số sau ${vClock(s.totp.nextAskAt)}` : vPinHint(spec)))}</p>
        <span class="sr-only" role="status">${opening ? "Đã mở khoá Kho riêng" : ""}</span>
      </div>
      ${bg ? `<p class="vault-lock-bg up-small" role="status">${icon("activity", { size: 14 })}<span>${bg} việc vẫn đang chạy ngầm (nén, mã hoá). Kho khoá hẳn khi xong.</span></p>` : ""}
      ${len ? `<label class="vlk-cells ${code ? "is-code" : ""} ${len > 6 ? "is-long" : ""} ${wrong ? "is-wrong" : ""} ${disabled ? "is-disabled" : ""}">
        <input class="vault-pin-field" id="vaultPinInput" type="${code ? "text" : "password"}" inputmode="numeric" maxlength="${len}" autocomplete="${code ? "one-time-code" : "off"}" aria-label="${code ? "Mã 6 số" : vPinName(spec)}" value="${escapeAttr(pin)}" ${disabled ? "disabled" : ""}>
        ${Array.from({ length: len }, (_, i) => `${code && i === 3 ? '<span class="vlk-gap" aria-hidden="true"></span>' : ""}<span class="vlk-cell ${i === pin.length ? "is-cur" : ""}" data-vault-pin-dot aria-hidden="true">${cellInner(i)}</span>`).join("")}
      </label>` : `<div class="vlk-passrow ${wrong ? "is-wrong" : ""}">
        <input class="input vlk-pass" id="vaultPinInput" type="password" maxlength="128" autocomplete="off" aria-label="Mật khẩu của Kho" value="${escapeAttr(pin)}" ${disabled ? "disabled" : ""} data-vault-enter="pin-submit-text">
        <button type="button" class="btn primary" data-vault="pin-submit-text" ${disabled ? "disabled" : ""}>Mở</button>
      </div>`}
      ${code && vs.codeClock ? `<div class="vlk-clock"><button type="button" class="btn" data-vault="time-settings">Mở Cài đặt thời gian của Windows</button></div>` : ""}
      ${len ? `<div class="vlk-pad" role="group" aria-label="Bàn phím số">` : '<div class="vlk-pad" hidden>'}
        ${keys.map((k) => k
          ? `<button type="button" class="vlk-key" data-vault="${k === "del" ? "pin-del" : "pin-key"}" data-value="${k}" aria-label="${k === "del" ? "Xoá số vừa nhập" : `Số ${k}`}" ${disabled ? "disabled" : ""}>${k === "del" ? "⌫" : k}</button>`
          : '<span class="vlk-key is-blank" aria-hidden="true"></span>').join("")}
      </div>
      ${len ? '<span class="vlk-kbd">hoặc gõ bằng bàn phím</span>' : ""}
      <div class="vlk-foot">
        ${code ? `<button type="button" class="text-link" data-vault="code-back" ${vs.pinBusy ? "disabled" : ""}>Quay lại nhập ${spec.kind === "text" ? "mật khẩu" : "mã PIN"}</button>` : ""}
        <button type="button" class="text-link vlk-forgot" data-vault="recovery-open" ${opening ? "disabled" : ""}>${code ? "Không có điện thoại ở đây? Mở bằng mã khôi phục" : spec.kind === "text" ? "Quên mật khẩu? Mở bằng mã khôi phục" : "Quên mã PIN? Mở bằng mã khôi phục"}</button>
        <span class="vlk-note">${code ? "Mã đổi mỗi 30 giây và chỉ dùng được một lần." : s.deviceProtected ? `Video trong Kho được mã hoá; chỉ mở được trên máy này bằng ${spec.kind === "text" ? "mật khẩu" : "mã PIN"}.` : `Video trong Kho được mã hoá, cần ${spec.kind === "text" ? "mật khẩu" : "mã PIN"} để xem.`}</span>
      </div>
    </div>
  `;
}

/** Typing fills the cells (small eggs; the code's digits) without a full re-render (keeps focus and the caret). */
function patchVaultPinCells(digits) {
  const code = Boolean(vs.codeStep);
  document.querySelectorAll("[data-vault-pin-dot]").forEach((cell, i) => {
    const filled = i < digits.length;
    if (code) {
      const want = filled ? digits[i] : "";
      const has = cell.firstElementChild ? cell.firstElementChild.textContent : "";
      if (want !== has) cell.innerHTML = want ? `<span class="vlk-digit">${escapeHtml(want)}</span>` : "";
    } else if (filled !== Boolean(cell.firstElementChild)) {
      cell.innerHTML = filled ? '<span class="vlk-mini"></span>' : "";
    }
    cell.classList.toggle("is-cur", i === digits.length);
  });
}

/** Kho trên nhiều ổ: "Kho trên 3 ổ" + a popover with each drive (cards never name the drive). */
function renderVaultStripDrives(members) {
  const u = vMembersUi();
  const rows = members.map((m) => {
    const info = m.cloud ? null : (u.drives || []).find((d) => d.root.toUpperCase() === m.root) || null;
    const name = m.cloud ? `${m.cloud.provider} · trên mây` : `ổ ${vMemberLetter(m)} · ${m.primary ? "Kho chính" : (info && info.label) || "Ổ đĩa"}`;
    const free = m.free && m.free.total ? m.free : null;
    const used = free ? Math.min(100, ((free.total - free.free) / free.total) * 100) : 0;
    const note = !m.present ? (m.state === "missing" ? "Chưa cắm: video trên ổ này hiện mờ, cắm lại là xem được." : (m.error && m.error.message) || "Không mở được Kho trên ổ này.") : m.primary ? "Video mới vào Kho ở ổ này." : "";
    return `
      <div class="vault-sdrv-row ${m.present ? "" : "is-away"}">
        <strong>${escapeHtml(name)}</strong>
        <span class="vault-disk-bar is-thin" aria-hidden="true"><span class="is-used" style="width:${used.toFixed(1)}%"></span></span>
        <span class="vault-sdrv-free">${free ? `còn ${vBytes(free.free)}` : "—"}</span>
        <span class="muted">${m.count} video · ${vBytes(m.bytes)}</span>
        ${note ? `<span class="vault-sdrv-note ${m.present ? "muted" : "is-warn"}">${escapeHtml(note)}</span>` : ""}
      </div>`;
  }).join("");
  return `
    <div class="vault-sdrv-pop" role="dialog" aria-label="Các ổ của Kho">
      ${rows}
      <div class="vault-sdrv-foot"><span class="muted up-small">Thẻ video không ghi ổ; xem ở đây hoặc trong Chi tiết của việc.</span><button type="button" class="btn small" data-vault="strip-drives-manage">Quản lý ổ ›</button></div>
    </div>`;
}

function renderVaultStrip() {
  const s = vs.st;
  const stats = s.stats || { count: 0, bytes: 0 };
  const members = s.members || [];
  if (members.length > 1) {
    const u = vMembersUi();
    if (!u.drives && !u.loading) setTimeout(() => loadVaultDriveInfo(), 0);
    const freeAll = members.reduce((sum, m) => sum + (m.present && m.free ? m.free.free : 0), 0);
    const primary = members.find((m) => m.primary) || members[0];
    const primaryLow = primary.free && primary.free.free < (s.reserveBytes || 0) * 1.2;
    const away = members.filter((m) => !m.present).length;
    return `
      <div class="vault-strip">
        <button type="button" class="vault-strip-drives ${vs.stripDrives ? "is-on" : ""}" data-vault="strip-drives" aria-expanded="${Boolean(vs.stripDrives)}">${icon("drive", { size: 15, stroke: 1.9 })}<span>Kho trên ${members.length} ổ</span>${members.map((m) => `<span class="vault-dchip ${m.present ? "" : "is-away"}" title="${escapeAttr(m.present ? `Ổ ${vMemberLetter(m)}` : `Ổ ${vMemberLetter(m)} chưa cắm`)}">${escapeHtml(vMemberLetter(m))}${m.present ? "" : "<i></i>"}</span>`).join("")}${icon("chevronRight", { size: 12, stroke: 2.4 })}</button>
        <span>${stats.count} video · ${vBytes(stats.bytes)}${away ? ` · ${away} ổ chưa cắm` : ""}</span>
        <span class="${primaryLow ? "is-danger" : ""}">${primaryLow ? `Kho chính sắp đầy (còn ${vBytes(primary.free.free)})` : `còn ${vBytes(freeAll)} trống trên ${members.length - away} ổ`}</span>
        <span class="vault-strip-gap"></span>
        ${s.hasLock ? `<span class="vault-strip-lock">${icon("unlock", { size: 14 })}Đang mở khoá${s.autoLock && s.autoLock.autoLockMin ? ` · tự khoá sau ${s.autoLock.autoLockMin} phút không dùng` : ""}</span>` : `<span class="muted">Chưa bật khoá</span>`}
        ${vs.stripDrives ? renderVaultStripDrives(members) : ""}
      </div>
    `;
  }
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
  const banner = active.length
    ? `<button type="button" class="vault-jobs-banner" data-screen="vault-jobs">${icon("activity", { size: 15 })}<span data-vault-banner>${escapeHtml(vaultBannerText())}</span><span class="muted">Xem tiến trình ›</span></button>`
    : "";
  if (s.moving) {
    return `${renderVaultStrip()}<div class="up-warn">${icon("warn", { size: 16 })}<span>Kho đang được chuyển sang thư mục mới. Chờ xong để xem video.</span></div>${banner}`;
  }
  return `
    ${renderVaultStrip()}
    ${renderVaultHealthBanners()}
    ${renderVaultAbsentStrips()}
    ${banner}
    ${renderVaultNowPill()}${renderVaultContinue(vs.items || [])}
    <div class="vault-bar">${renderVaultToolbar()}</div>
    ${renderVaultDriveFilter()}
    <div class="vault-items" data-vault-items>${renderVaultItemsList()}</div>
    ${renderVaultSelectionBar()}
  `;
}

/** "Tiến trình" screen (its own sidebar item): every vault job. Hidden while the vault is locked (job names are titles). */
function renderVaultJobsScreen() {
  const s = vs.st;
  const active = vaultActiveJobs();
  const locked = Boolean(s && s.status === "ready" && s.hasLock && s.locked && !s.moving);
  const pausedAll = s && s.jobs && s.jobs.paused;
  const headActions = vaultApi && !locked && active.length
    ? (pausedAll
      ? `<button type="button" class="btn small primary" data-vault="jobs-resume">${icon("play", { size: 15 })}<span>Tiếp tục tất cả</span></button>`
      : `<button type="button" class="btn small" data-vault="jobs-pause">${icon("pause", { size: 15 })}<span>Tạm dừng tất cả</span></button>`)
    : "";
  let body;
  if (!vaultApi) {
    body = `<section class="card vault-setup"><p class="muted">Kho riêng chỉ có trong ứng dụng ViSUBLY trên máy tính.</p></section>`;
  } else if (locked) {
    body = `
      <div class="vault-empty">
        ${icon("lock", { size: 26 })}
        <strong>Kho riêng đang khoá</strong>
        <span class="muted">Mở khoá để xem tiến trình${active.length ? ` · ${active.length} việc đang chờ` : ""}.</span>
        <button type="button" class="btn primary" data-screen="vault">${icon("unlock", { size: 16 })}<span>Mở Kho riêng</span></button>
      </div>`;
  } else {
    body = `
      ${s && s.moving ? `<div class="up-warn">${icon("warn", { size: 16 })}<span>Kho đang được chuyển sang thư mục mới. Chờ xong để xem video.</span></div>` : ""}
      ${renderVaultJobs()}`;
  }
  return `
    <section class="screen vault-screen vault-jobs-screen">
      <div class="vault-head">
        <div class="vault-titles">
          <h1 class="h1">Tiến trình</h1>
          <p class="muted" data-vj-summary>${escapeHtml(locked ? "Các việc của Kho riêng: chuyển video vào, lấy ra, mã hoá, đổi thư mục." : vaultJobsSummary())}</p>
        </div>
        ${headActions ? `<div class="vault-head-actions">${headActions}</div>` : ""}
      </div>
      ${body}
    </section>
  `;
}

function vaultBannerText() {
  const active = vaultActiveJobs();
  const running = active.find((j) => j.status === "running");
  if (!running) return `${active.length} việc đang chờ`;
  return `${running.name} · ${Math.floor(running.percent || 0)}%${active.length > 1 ? ` · còn ${active.length - 1} việc chờ` : ""}`;
}

const V_FILTERS = [["all", "Tất cả"], ["hevc", "HEVC"], ["av1", "AV1"], ["sub", "Có phụ đề"]]; // "Đang xem dở" is its own section above the bar
const V_SORTS = [["added", "Mới thêm"], ["name", "Tên"], ["size", "Dung lượng"], ["duration", "Thời lượng"]];
const V_NEW_MS = 24 * 3600 * 1000; // "Mới": added in the last day and not played yet
const V_NEW_GROUP = "\u0001new";
const vCollator = new Intl.Collator("vi", { numeric: true, sensitivity: "base" });

/** Bulk actions float at the bottom of the screen while videos are ticked: no scrolling back up to find them. */
function renderVaultSelectionBar() {
  const sel = vs.selected.length;
  if (!sel) return "";
  return `
      <div class="vault-toolbar vault-selbar" role="toolbar" aria-label="Thao tác với ${sel} video đã chọn" data-steady="vault-selbar">
        <span class="vault-selected">Đã chọn ${sel}${vMoveOk() ? (() => { const its = vs.selected.map(findVaultItem).filter(Boolean); const at = vLetters(its.map((i) => i.memberId)); return ` video · ${vBytes(its.reduce((a, i) => a + (i.size || 0), 0))}${at ? ` · ổ ${at}` : ""}`; })() : ""}</span>
        <button type="button" class="btn small" data-vault="move-selected">${icon("folderMove", { size: 15 })}<span>Chuyển thư mục</span></button>
        ${(() => {
          const all = vs.selected.map(findVaultItem).filter(Boolean);
          const marked = all.length > 0 && all.every((i) => i.subMark);
          return `<button type="button" class="btn small" data-vault="sel-submark" title="${marked ? "Bỏ thẻ Sub (phụ đề có sẵn) khỏi các video đã chọn" : "Đánh dấu các video đã chọn là có phụ đề sẵn (in trong hình)"}">${icon("captions", { size: 15 })}<span>${marked ? "Bỏ thẻ Sub" : "Gắn thẻ Sub"}</span></button>`;
        })()}
        ${vMoveOk() ? `<button type="button" class="btn small primary" data-vault="mvd-selected">${icon("drive", { size: 15 })}<span>Chuyển sang ổ khác</span></button>` : ""}
        <button type="button" class="btn small" data-vault="export-selected">${icon("out", { size: 15 })}<span>Lấy ra</span></button>
        <button type="button" class="btn small danger-text" data-vault="delete-selected">${icon("trash", { size: 15 })}<span>Xoá</span></button>
        <button type="button" class="btn small ghost" data-vault="select-all">Chọn tất cả</button>
        <button type="button" class="btn small ghost" data-vault="select-none">Bỏ chọn</button>
      </div>`;
}

function renderVaultToolbar() {
  if (!V_FILTERS.some(([key]) => key === vs.filter)) vs.filter = "all";
  const filter = vs.filter;
  const sort = vs.sort || "added";
  return `
    <div class="vault-toolbar">
      <label class="vault-search-wrap">${icon("search", { size: 16 })}<input class="input vault-search" id="vaultSearch" type="search" placeholder="Tìm trong mọi thư mục" value="${escapeAttr(vs.search)}" autocomplete="off" spellcheck="false" aria-label="Tìm trong Kho"></label>
      <div class="vault-chips" role="group" aria-label="Lọc">
        ${V_FILTERS.map(([key, label]) => `<button type="button" class="vault-chip ${filter === key ? "is-on" : ""}" data-vault="filter" data-value="${key}" aria-pressed="${filter === key}">${label}</button>`).join("")}
      </div>
    </div>
    <label class="vault-sort"><span class="muted">Sắp xếp</span>
      <select class="input vault-sort-select" id="vaultSort">${V_SORTS.map(([key, label]) => `<option value="${key}" ${sort === key ? "selected" : ""}>${label}</option>`).join("")}</select>
    </label>
  `;
}

function vProgress(item) {
  return item && item.resume && item.duration ? Math.min(100, (item.resume.position / item.duration) * 100) : 0;
}

function vIsResume(item) {
  const p = vProgress(item);
  return p > 1 && p < 98;
}

function vIsNew(item) {
  const t = Date.parse((item && item.addedAt) || "");
  return Number.isFinite(t) && Date.now() - t < V_NEW_MS && !item.watched && !item.resume;
}

function vRemain(item) {
  const left = Math.max(0, (item.duration || 0) - ((item.resume && item.resume.position) || 0));
  const min = Math.max(1, Math.round(left / 60));
  if (min < 60) return `Còn ${min} phút`;
  return `Còn ${Math.floor(min / 60)} giờ${min % 60 ? ` ${min % 60} phút` : ""}`;
}

/** Inside a folder "Mới thêm" lists episodes by name (Tập 1, Tập 2, …); everything else follows the sort. */
function vaultSortItems(items, inFolder = false) {
  const sort = vs.sort || "added";
  const list = items.slice();
  if (sort === "name" || (sort === "added" && inFolder)) list.sort((a, b) => vCollator.compare(a.title || "", b.title || ""));
  else if (sort === "size") list.sort((a, b) => (b.size || 0) - (a.size || 0));
  else if (sort === "duration") list.sort((a, b) => (b.duration || 0) - (a.duration || 0));
  else list.sort((a, b) => String(b.addedAt || "").localeCompare(String(a.addedAt || "")));
  return list;
}

function vaultFiltering() {
  return Boolean(vs.search.trim()) || (vs.filter || "all") !== "all";
}

function vaultVisibleItems() {
  const items = [...(vs.items || []), ...vAbsentShown()];
  const q = vFold(vs.search.trim());
  const f = vs.filter || "all";
  const drive = vDriveFilter();
  return items.filter((i) => {
    if (drive && i.memberId !== drive) return false;
    if (q && !vFold(`${i.title} ${i.originalName || ""} ${i.group || ""}`).includes(q)) return false;
    if (f === "resume") return vIsResume(i);
    if (f === "hevc" || f === "av1") return !i.broken && vCodec(i) === (f === "hevc" ? "HEVC" : "AV1");
    if (f === "sub") return vHasSub(i);
    return true;
  });
}

function vaultGroupItems(name) {
  return (vs.items || []).filter((i) => !i.broken && (i.group || "") === name);
}

function vaultGroupNames() {
  const names = new Set((vs.items || []).filter((i) => !i.broken && i.group).map((i) => i.group));
  for (const name of vaultKeptFolders()) names.add(name);
  return [...names].sort((a, b) => vCollator.compare(a, b));
}

/** Folders made with “Thư mục mới”: they stay in the list while empty. */
function vaultKeptFolders() {
  return Object.entries(vs.folders || {}).filter(([, f]) => f && f.keep).map(([name]) => name);
}

function vaultNewFolderButton() {
  return `<button type="button" class="btn small secondary" data-vault="folder-new">${icon("folderPlus", { size: 15 })}<span>Thư mục mới</span></button>`;
}

/** Re-renders only the list (menus, folders opening): the toolbar and the search box keep their state. */
function patchVaultItems() {
  const box = document.querySelector("[data-vault-items]");
  if (!box) return;
  const steady = steadyKeys(box);
  // Keyboard focus in the list (an open ⋯ menu) comes back to the same control, as after a full render().
  const focus = box.contains(document.activeElement) ? captureFocus() : null;
  box.innerHTML = renderVaultItemsList();
  markSteady(box, steady);
  if (focus) restoreFocus(focus);
}

function focusVaultMenuButton(key) {
  const button = [...document.querySelectorAll('[data-vault="menu"]')].find((b) => b.dataset.menu === key);
  if (button) button.focus({ preventScroll: true });
}

function renderVaultMenu(key, label, entries, { id = "", value = "" } = {}) {
  const open = vs.menu === key;
  const target = id ? `data-id="${escapeAttr(id)}"` : `data-value="${escapeAttr(value)}"`;
  return `
    <div class="vault-menu-wrap">
      <button type="button" class="btn icon ghost small vault-menu-btn" data-vault="menu" data-menu="${escapeAttr(key)}" aria-haspopup="menu" aria-expanded="${open}" aria-label="${escapeAttr(label)}" title="Thao tác">${icon("more", { size: 18 })}</button>
      ${open ? `<div class="vault-menu" role="menu" aria-label="${escapeAttr(label)}" data-steady="menu:${escapeAttr(key)}">${entries.map((e) => (e
        ? `<button type="button" class="vault-menu-item ${e[3] ? "is-danger" : ""}" role="menuitem" tabindex="-1" data-vault="${e[0]}" ${target}>${icon(e[1], { size: 16 })}<span>${e[2]}</span></button>`
        : `<div class="vault-menu-sep" role="separator"></div>`)).join("")}</div>` : ""}
    </div>`;
}

function renderVaultItemsList() {
  return (vaultFiltering() ? "" : renderVaultPending()) + renderVaultItemsListInner();
}

function renderVaultItemsListInner() {
  if (!vs.items) return `<div class="vault-empty"><p class="muted">Đang đọc danh sách video…</p></div>`;
  if (!vs.items.length && !(vs.absentItems || []).length && !vaultKeptFolders().length) {
    return `
      <div class="vault-empty is-drop">
        ${icon("vault", { size: 34, stroke: 1.6 })}
        <strong>Kho đang trống</strong>
        <span class="muted">Kéo thả video hoặc thư mục vào đây, hoặc bấm Thêm video. Muốn xếp trước thì tạo thư mục rồi thêm video sau.</span>
        ${vaultNewFolderButton()}
      </div>
    `;
  }
  const items = vaultVisibleItems();
  if (vaultFiltering()) {
    if (!items.length) {
      return `<div class="vault-empty"><p class="muted">${vs.search.trim() ? `Không tìm thấy video nào khớp “${escapeHtml(vs.search)}”.` : "Không có video nào khớp bộ lọc."}</p></div>`;
    }
    return `
      <div class="vault-list-head"><h2>Kết quả lọc <span class="muted">${items.length} video</span></h2></div>
      <div class="vault-grid">${vaultSortItems(items).map((i) => renderVaultCard(i, { showGroup: true })).join("")}</div>`;
  }
  const groups = new Map();
  for (const item of items) {
    const key = item.broken ? "" : item.group || "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  if (!vDriveFilter()) for (const name of vaultKeptFolders()) if (!groups.has(name)) groups.set(name, []);
  const loose = groups.get("") || [];
  const names = [...groups.keys()].filter((k) => k !== "");
  if (!names.length) {
    return `
    <div class="vault-list-head"><h2>Video <span class="muted">${loose.length} video</span></h2>${vaultNewFolderButton()}</div>
    <div class="vault-grid">${vaultSortItems(loose).map((i) => renderVaultCard(i)).join("")}</div>`;
  }
  const sort = vs.sort || "added";
  const total = (list, field) => list.reduce((sum, i) => sum + (Number(i[field]) || 0), 0);
  const newest = (list, name) => list.reduce((max, i) => (String(i.addedAt || "") > max ? String(i.addedAt || "") : max), String(((vs.folders || {})[name] || {}).createdAt || ""));
  names.sort((a, b) => {
    const A = groups.get(a);
    const B = groups.get(b);
    if (sort === "name") return vCollator.compare(a, b);
    if (sort === "size") return total(B, "size") - total(A, "size");
    if (sort === "duration") return total(B, "duration") - total(A, "duration");
    return newest(B, b).localeCompare(newest(A, a));
  });
  if (!vs.groupOpen) vs.groupOpen = {};
  if (!vs.groupSeeded) {
    vs.groupSeeded = true;
    if (!Object.keys(vs.groupOpen).length) vs.groupOpen[names[0]] = true;
  }
  const keys = loose.length ? [...names, ""] : names;
  const allOpen = keys.every((k) => vs.groupOpen[k]);
  const justOpened = vs.justOpened;
  vs.justOpened = undefined;
  return `
    
    <div class="vault-list-head">
      <h2>Thư mục <span class="muted">${names.length} thư mục${loose.length ? ` · ${loose.length} video lẻ` : ""}</span></h2>
      <span class="vault-list-actions">
        ${vaultNewFolderButton()}
        <button type="button" class="btn small ghost" data-vault="groups-all" data-value="${allOpen ? "close" : "open"}">${allOpen ? "Thu gọn tất cả" : "Mở tất cả"}</button>
      </span>
    </div>
    <div class="vault-sections">${keys.map((k, i) => renderVaultSection(k, groups.get(k), i, justOpened === k)).join("")}</div>`;
}

/** One folder: a single row when closed; its videos drop down below it when open. "" = "Video lẻ". */
function renderVaultSection(name, items, index, animate) {
  const open = Boolean(vs.groupOpen[name]);
  const folder = name !== "";
  const label = folder ? name : "Video lẻ";
  const ordered = vaultSortItems(items, folder);
  const size = items.reduce((sum, i) => sum + (i.size || 0), 0);
  const fresh = items.filter((i) => !i.absent && vIsNew(i)).length;
  const away = items.filter((i) => i.absent);
  const awayAt = vLetters(away.map((i) => i.memberId));
  const usable = items.length > away.length;
  const rec = folder ? (vs.folders || {})[name] : null;
  const cover = folder ? vaultFolderCover(name, ordered, rec) : `<span class="vault-mosaic is-loose" aria-hidden="true">${icon("video", { size: 20 })}</span>`;
  const sid = `vault-sec-${index}`;
  return `
    <section class="vault-sec ${open ? "is-open" : ""} ${items.length ? "" : "is-empty"}" data-vault-drop="${escapeAttr(name)}">
      <div class="vault-srow">
        <button type="button" class="vault-shead" data-vault="group-toggle" data-value="${escapeAttr(name)}" aria-expanded="${open}" ${open ? `aria-controls="${sid}"` : ""}>
          <span class="vault-chev">${icon("chevronRight", { size: 18, stroke: 2.2 })}</span>
          ${cover}
          <span class="vault-stext"><strong title="${escapeAttr(label)}">${escapeHtml(label)}</strong>${rec && rec.desc ? `<span class="vault-sdesc" title="${escapeAttr(rec.desc)}">${escapeHtml(rec.desc)}</span>` : ""}<span class="muted up-small">${items.length ? `${items.length} video · ${vBytes(size)}${away.length ? `<span class="vault-away-meta"> · ${away.length} video trên ổ ${escapeHtml(awayAt)} không thấy</span>` : ""}` : "Thư mục trống"}</span></span>
          ${fresh ? `<span class="vault-new">Mới ${fresh}</span>` : ""}
          ${(() => { const n = vaultPendingJobs().filter((j) => ((j.source && j.source.group) || "") === name).length; return n ? `<span class="vault-pend-pill">+${n} đang chờ mã hoá</span>` : ""; })()}
        </button>
        ${renderVaultFailPill(items)}
        ${away.length ? `<span class="vault-away-pill" title="${escapeAttr(`${away.length} video nằm trên ổ ${awayAt}, ổ này không thấy`)}">Thiếu ổ ${escapeHtml(awayAt)}</span>` : ""}
        ${renderVaultMovePill(name)}
        ${folder ? `<button type="button" class="btn icon ghost small vault-add-btn" data-vault="folder-add" data-value="${escapeAttr(name)}" aria-label="Thêm video vào thư mục ${escapeAttr(label)}" title="Thêm video vào thư mục">${icon("plus", { size: 16 })}</button>` : ""}
        ${folder ? `<button type="button" class="btn icon ghost small vault-fe-btn" data-vault="folder-edit" data-value="${escapeAttr(name)}" aria-label="Sửa thư mục ${escapeAttr(label)}" title="Sửa tên, mô tả, ảnh bìa">${icon("edit", { size: 16 })}</button>` : ""}
        ${folder ? renderVaultMenu(`group:${name}`, `Thao tác với thư mục ${label}`, !usable && items.length ? [
          ["folder-add", "plus", "Thêm video trong Kho vào đây"],
          ["folder-import", "folder", "Thêm video từ máy tính…"],
          ["folder-edit", "edit", "Sửa tên, mô tả, ảnh bìa"]
        ] : items.length ? [
          ["folder-add", "plus", "Thêm video trong Kho vào đây"],
          ["folder-import", "folder", "Thêm video từ máy tính…"],
          ["folder-edit", "edit", "Sửa tên, mô tả, ảnh bìa"],
          ...(vMoveOk() ? [["mvd-folder", "drive", "Chuyển cả thư mục sang ổ khác…"]] : []),
          ...vCloudMenu(items, "folder"),
          ["group-export", "out", "Lấy cả thư mục ra khỏi Kho"],
          null,
          ["group-delete", "trash", "Xoá cả thư mục", true]
        ] : [
          ["folder-add", "plus", "Thêm video trong Kho vào đây"],
          ["folder-import", "folder", "Thêm video từ máy tính…"],
          ["folder-edit", "edit", "Sửa tên, mô tả, ảnh bìa"],
          null,
          ["folder-remove", "trash", "Xoá thư mục trống", true]
        ], { value: name }) : ""}
      </div>
      ${renderVaultMoveBar(name)}
      ${open ? `<div class="vault-sbody ${animate ? "is-new" : ""}" id="${sid}">${items.length
        ? `<div class="vault-grid">${ordered.map((i) => renderVaultCard(i)).join("")}</div>`
        : `<div class="vault-sempty">
            <span class="vault-sempty-icon" aria-hidden="true">${icon("folder", { size: 22 })}</span>
            <span class="vault-sempty-text"><strong>Thư mục trống</strong><span class="muted up-small">Kéo video trong Kho thả vào đây, kéo file từ máy tính vào, hoặc:</span></span>
            <button type="button" class="btn small" data-vault="folder-add" data-value="${escapeAttr(name)}">${icon("plus", { size: 15 })}<span>Thêm video trong Kho</span></button>
            <button type="button" class="btn small ghost" data-vault="folder-import" data-value="${escapeAttr(name)}">${icon("folder", { size: 15 })}<span>Thêm từ máy tính…</span></button>
          </div>`}</div>` : ""}
    </section>`;
}

function renderVaultContinue(items) {
  const list = items.filter((i) => !i.broken && vIsResume(i))
    .sort((a, b) => String((b.resume && b.resume.updatedAt) || "").localeCompare(String((a.resume && a.resume.updatedAt) || "")))
    .slice(0, 3);
  if (!list.length) return "";
  return `
    <section class="vault-continue" aria-labelledby="vaultContinueTitle">
      <h2 id="vaultContinueTitle">Đang xem dở</h2>
      <div class="vault-continue-row">${list.map((i) => `
        <button type="button" class="vault-cw" data-vault="play" data-id="${escapeAttr(i.id)}" aria-label="Xem tiếp ${escapeAttr(i.title)}">
          <span class="vault-cw-thumb">${i.thumbUrl ? `<span class="vault-thumb-img" data-vault-thumb="${escapeAttr(i.thumbUrl)}"></span>` : `<span class="vault-thumb-empty">${icon("video", { size: 22 })}</span>`}<span class="vault-resume"><span style="width:${vProgress(i).toFixed(1)}%"></span></span></span>
          <span class="vault-cw-text"><strong>${escapeHtml(i.title)}</strong><span class="muted up-small">${escapeHtml([vRemain(i), i.group].filter(Boolean).join(" · "))}</span></span>
        </button>`).join("")}</div>
    </section>`;
}

function renderVaultCard(item, { showGroup = false } = {}) {
  if (item.absent) return renderVaultAbsentCard(item, { showGroup });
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
  const meta = [showGroup ? item.group : "", vBytes(item.size), vRes(item)].filter(Boolean).join(" · ");
  const progress = vProgress(item);
  const saved = item.source && item.source.size > item.size ? Math.round((1 - item.size / item.source.size) * 100) : 0;
  return `
    <article class="vault-card ${selected ? "is-selected" : ""} ${playing ? "is-playing" : ""} ${vs.reveal && vs.reveal.id === item.id && Date.now() < vs.reveal.until ? "is-revealed" : ""}" draggable="true" data-vault-drag="${escapeAttr(item.id)}">
      <button type="button" class="vault-thumb" data-vault="play" data-id="${escapeAttr(item.id)}" aria-label="Phát ${escapeAttr(item.title)}">
        ${item.thumbUrl ? `<span class="vault-thumb-img" data-vault-thumb="${escapeAttr(item.thumbUrl)}"></span>` : `<span class="vault-thumb-empty">${icon("video", { size: 28 })}</span>`}
        <span class="vault-badges">
          ${renderVaultMoveBadge(item)}
          ${vCodec(item) ? `<span class="vault-badge ${item.format !== "keep" ? "is-accent" : ""}">${escapeHtml(vCodec(item))}</span>` : ""}
          ${vHasSub(item) ? `<span class="vault-badge is-sub" title="${escapeAttr(vSubTitle(item))}">SUB</span>` : ""}
          ${item.encrypted ? `<span class="vault-badge" title="Đã mã hoá">${icon("lock", { size: 12, stroke: 2.4 })}</span>` : ""}
          ${renderVaultCloudBadge(item)}
          ${playing ? `<span class="vault-badge is-now">Vừa xem</span>` : ""}
          ${vIsNew(item) ? `<span class="vault-badge is-new">Mới</span>` : ""}
          ${item.watched && !vIsResume(item) ? `<span class="vault-badge" title="Đã xem">Đã xem</span>` : ""}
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
          ${renderVaultMenu(`item:${item.id}`, `Thao tác với ${item.title}`, [
            ["rename", "edit", "Đổi tên"],
            ["cover", "image", "Đổi ảnh bìa"],
            ["subs", "captions", (item.subtitles || []).length ? `Phụ đề (${item.subtitles.length})…` : "Thêm phụ đề…"],
            ["move", "folderMove", "Chuyển sang thư mục khác"],
            ...(vMoveOk() ? [["mvd-item", "drive", "Chuyển sang ổ khác…"]] : []),
            ...vCloudMenu([item], "item"),
            ...vCloudWatchMenu(item),
            ["export", "out", "Lấy ra khỏi Kho"],
            null,
            ["delete", "trash", "Xoá", true]
          ], { id: item.id })}
        </div>
      </div>
    </article>
  `;
}

// ---- rendering: jobs ("Tiến trình") ----------------------------------------------------------------------

// ---- Tiến trình (A5): current job card, queue, "Đã xong" fold -----------------------------------------------

const V_COPY_BPS = 180 * 1024 * 1024; // rough copy/encrypt speed for estimates

/** Rough seconds a waiting job will take (null = unknown). Shown as "dự kiến ≈ …". */
// Encoders work in frames, not seconds: a 60 fps video takes twice as long as a 30 fps one. Until this PC has
// finished an encode of that kind (vaultEncodeStats, learned in the main process), these 1080p speeds are used.
function vEncodeBucket(height) {
  const h = Number(height) || 1080;
  return h <= 760 ? 720 : h <= 1100 ? 1080 : h <= 1500 ? 1440 : 2160;
}
const V_BUCKET_PIXELS = { 720: 0.45, 1080: 1, 1440: 1.78, 2160: 4 }; // relative to 1920×1080

function vaultEncodeSpeed(format, height) {
  const enc = vs.encoders && vs.encoders[format];
  const bucket = vEncodeBucket(height);
  const stat = enc && vs.st && vs.st.encodeStats ? vs.st.encodeStats[`${enc.name}|${enc.profile || ""}|${bucket}`] : null;
  const base = enc ? (enc.hw ? (enc.profile === "uhq" ? 60 : 150) : format === "av1" ? 22 : 18) : 60;
  const scale = V_BUCKET_PIXELS[bucket];
  return {
    fps: stat && stat.fps > 0 ? stat.fps : base / scale,
    analyzeSec: stat && stat.analyzeSec >= 0 ? stat.analyzeSec : 45 * scale,
    measured: Boolean(stat && stat.fps > 0)
  };
}

function vaultJobEstimateSec(j) {
  if (j.type === "import") {
    const format = (j.options && j.options.format) || "keep";
    if (format === "keep") return j.size ? j.size / V_COPY_BPS : null;
    if (!j.duration) return null;
    const fps = j.fps > 0 && j.fps < 300 ? j.fps : 30;
    const speed = vaultEncodeSpeed(format, j.height);
    return (j.duration * fps) / speed.fps + speed.analyzeSec + 10;
  }
  if (j.type === "export") return j.size ? j.size / V_COPY_BPS : null;
  return null;
}

/** Time left of the running job; early in an encode (before the main process has one) from the live speed. */
function vaultJobEta(j) {
  if (j.etaSec != null) return j.etaSec;
  const e = j.encode;
  if (j.stage === "encode" && e && e.speedX > 0 && j.duration > 0) return Math.max(0, (j.duration - (e.outTimeSec || 0)) / e.speedX) + 10;
  const est = vaultJobEstimateSec(j);
  return est == null ? null : est * (1 - Math.min(1, (j.percent || 0) / 100));
}

/** Time until every active job is done: { sec, unknown } (unknown = jobs without an estimate, left out of sec). */
function vaultJobsRemaining() {
  let unknown = 0;
  const parts = [];
  const running = vaultRunningJobs();
  const queued = vaultQueuedJobs();
  for (const j of [...running, ...queued]) {
    let part = null;
    if (j.status === "running") part = vaultJobEta(j);
    else if (j.status === "paused") {
      const est = vaultJobEstimateSec(j);
      part = est == null ? null : est * (1 - Math.min(1, (j.percent || 0) / 100));
    } else part = vaultJobEstimateSec(j);
    if (part == null) unknown += 1;
    else parts.push({ j, sec: part });
  }
  // Same rule as the main process: two lanes while the jobs can share the machine, one lane otherwise.
  const lanes = [0, 0];
  for (const { j, sec } of parts) {
    if (vaultJobParallelOk(j)) {
      const i = lanes[0] <= lanes[1] ? 0 : 1;
      lanes[i] += sec;
    } else {
      const end = Math.max(lanes[0], lanes[1]) + sec;
      lanes[0] = end;
      lanes[1] = end;
    }
  }
  return { sec: Math.max(lanes[0], lanes[1]), unknown };
}

/** “tổng ≈ 2 giờ 10 phút · xong khoảng 19:40” for the queue heading and the page summary ("" = nothing to say). */
function vaultJobsTotalText() {
  const { sec, unknown } = vaultJobsRemaining();
  if (!(sec > 0)) return "";
  // No clock time while something is paused: it would keep moving.
  const paused = vaultQueuePaused() || vaultRunningJobs().some(vaultJobPaused);
  const rest = unknown ? ` (chưa tính ${unknown} việc)` : "";
  return `tổng ≈ ${sec < 60 ? "dưới 1 phút" : vDuration(sec)}${paused ? "" : ` · xong khoảng ${vClockAt(sec)}`}${rest}`;
}

/** Seconds until every active job is done, or null when one of them cannot be estimated. */
function vaultJobsRemainingSec() {
  let total = 0;
  for (const j of vaultActiveJobs()) {
    if (j.status === "running") {
      const eta = vaultJobEta(j);
      if (eta == null) return null;
      total += eta;
    } else if (j.status === "paused") {
      const est = vaultJobEstimateSec(j);
      if (est == null) return null;
      total += est * (1 - Math.min(1, (j.percent || 0) / 100));
    } else {
      const est = vaultJobEstimateSec(j);
      if (est == null) return null;
      total += est;
    }
  }
  return total;
}

function vaultJobsSummary() {
  const runningAll = vaultRunningJobs();
  const running = runningAll[0];
  const queued = vaultQueuedJobs().length;
  const paused = vaultQueuePaused();
  if (!running && !queued) return "Các việc của Kho riêng: chuyển video vào, lấy ra, mã hoá, đổi thư mục.";
  const parts = [];
  const stopped = runningAll.filter(vaultJobPaused).length;
  if (running && stopped === runningAll.length) parts.push(`${runningAll.length} đang tạm dừng`);
  else if (running && stopped) parts.push(`${runningAll.length - stopped} đang chạy · ${stopped} tạm dừng`);
  else if (running) parts.push(`${runningAll.length} ${runningAll.length > 1 ? "đang chạy cùng lúc" : "đang chạy"}`);
  else if (paused) parts.push("Đã tạm dừng");
  if (queued) parts.push(`${queued} đang chờ`);
  const total = vaultJobsTotalText();
  if (total) parts.push(total.replace(/^tổng/, "còn").replace("xong khoảng", "xong hết khoảng"));
  return parts.join(" · ");
}

function vNum(n, digits = 1) {
  return String(Math.round(n * 10 ** digits) / 10 ** digits).replace(".", ",");
}

function vaultJobTitle(j) {
  return j.currentName && j.count ? `${j.name}: ${j.currentName}` : j.name;
}

function renderVaultJobStats(j) {
  const e = j.encode;
  const stats = [];
  if (j.stage === "encode" && e && (e.liveFps || e.speedX)) {
    stats.push(["Tốc độ", [e.liveFps ? `${Math.round(e.liveFps)} khung/giây` : "", e.speedX ? `${vNum(e.speedX)}× thời lượng` : ""].filter(Boolean).join(" · ")]);
  } else if (j.speed > 0) {
    stats.push(["Tốc độ", `${vBytes(j.speed)}/s`]);
  } else if (j.stage === "analyze") {
    stats.push(["Đang làm", "Thử vài đoạn ngắn để chọn mức nén"]);
  }
  if (j.type === "import" && e && e.predictedTotal > 0 && !e.keptOriginal && j.size > 0) {
    const pct = Math.round((1 - e.predictedTotal / j.size) * 100);
    stats.push(["Dung lượng dự kiến", `${vBytes(j.size)} → ${vBytes(e.predictedTotal)}${pct > 0 ? ` (−${pct}%)` : ""}`]);
  } else if (j.size > 0) {
    stats.push(["Dung lượng", vBytes(j.size)]);
  }
  if (e && e.vmaf) stats.push(["Chất lượng đo được", `VMAF ${vNum(e.vmaf)} · mục tiêu ${vNum(e.target)}`]);
  else if (e && j.stage === "analyze") stats.push(["Chất lượng đo được", "đang đo…"]);
  if (j.count) stats.push(["Đã xong", `${j.doneCount || 0}/${j.count} video`]);
  const members = (vs.st && vs.st.members) || [];
  const member = j.type === "import" && j.memberId && members.length > 1 ? members.find((x) => x.id === j.memberId) : null;
  if (member) stats.push(["Lưu ở", `ổ ${String(member.root || "").slice(0, 2)}${j.memberNote ? ` · ${j.memberNote}` : ""}`]);
  return stats.map(([k, v]) => `<div class="vault-now-stat"><dt class="muted up-small">${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`).join("");
}

function vaultJobEtaText(j) {
  if (vaultJobPaused(j) || (vaultQueuePaused() && j.status !== "running")) return "Đang tạm dừng";
  const eta = vaultJobEta(j);
  if (eta != null) return `còn khoảng ${vDuration(eta) || "vài giây"}`;
  return j.stage === "analyze" ? "đang ước tính thời gian…" : "";
}

// ---- Tiến trình meters: what limits the speed right now ------------------------------------------------------
function vaultMonitorWanted() {
  const j = state.screen === "vault-jobs" ? vaultRunningJob() : null;
  return Boolean(j && (j.stage === "analyze" || j.stage === "encode") && j.status === "running");
}

function syncVaultMonitor() {
  if (!vaultApi || !vaultApi.monitor) return;
  const want = vaultMonitorWanted();
  const now = Date.now();
  if (want && (!vs.monitorOn || now - (vs.monitorAt || 0) > 3500)) {
    vs.monitorOn = true;
    vs.monitorAt = now;
    vaultApi.monitor(true).catch(() => {});
  } else if (!want && vs.monitorOn) {
    vs.monitorOn = false;
    vs.meter = null;
    vaultApi.monitor(false).catch(() => {});
  }
}

function renderVaultMeters(j) {
  const m = vs.meter && Date.now() - vs.meter.at < 4000 ? vs.meter : null;
  if (!m) return `<p class="muted up-small vault-meters-wait">Đang đo tải của máy…</p>`;
  const g = m.gpu;
  const meter = (label, value, hint = "") => {
    const v = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
    return `
      <div class="vault-meter ${v != null && v >= 85 ? "is-full" : ""}" title="${escapeAttr(hint || label)}">
        <span class="vault-meter-top"><span>${escapeHtml(label)}</span><strong class="mono">${v == null ? "—" : `${v}%`}</strong></span>
        <span class="vault-meter-bar"><span style="width:${v || 0}%"></span></span>
      </div>`;
  };
  const cells = g
    ? [meter("Bộ nén video (NVENC)", g.enc, "Chip nén video riêng của card, nơi HEVC/AV1 được nén"), meter("GPU 3D / CUDA", g.sm, "Phần Task Manager hiện trên biểu đồ 3D"), meter("Bộ giải mã (NVDEC)", g.dec), meter("CPU", m.cpu, "Giải mã video gốc, đo chất lượng, đổi 10-bit")]
    : [meter("CPU", m.cpu)];
  let hint = "";
  if (j && j.stage === "analyze") hint = "Đang đo chất lượng bằng CPU: GPU nghỉ ở bước này là bình thường.";
  else if (g && g.enc >= 85) hint = "Bộ nén NVENC đang chạy gần hết sức: đây là giới hạn tốc độ của card. GPU 3D/CUDA thấp là bình thường (Task Manager: xem biểu đồ “Video Encode”).";
  else if (g && g.enc < 60 && m.cpu >= 85) hint = "CPU đang là nút thắt (giải mã video gốc), bộ nén NVENC phải chờ.";
  else if (!g) hint = "Chỉ đo được GPU NVIDIA; card khác chỉ hiện CPU.";
  const watt = g && g.watt != null ? `<span class="muted up-small mono">${Math.round(g.watt)} W${g.powerLimit ? ` / ${Math.round(g.powerLimit)} W` : ""}${g.name ? ` · ${escapeHtml(g.name)}` : ""}</span>` : "";
  return `<div class="vault-meter-grid ${g ? "" : "is-cpu"}">${cells.join("")}</div>${hint || watt ? `<p class="vault-meter-hint up-small"><span>${escapeHtml(hint)}</span>${watt}</p>` : ""}`;
}

function patchVaultMeters() {
  const box = document.querySelector("[data-vault-meters]");
  if (box) box.innerHTML = renderVaultMeters(vaultRunningJob());
}

function renderVaultNowCard(j, withMeters = true) {
  if (j.type === "move-drive") return renderVaultMoveCard(j);
  // Each card pauses / resumes its own job: two imports run side by side, one can stop while the other goes on.
  const paused = vaultJobPaused(j);
  const stages = Array.isArray(j.stages) ? j.stages : [];
  const now = stages.findIndex((s) => s.key === j.stage);
  const steps = stages.length > 1 ? `<ol class="vault-steps" aria-label="Các bước">${stages.map((s, i) => {
    const cls = now >= 0 && i < now ? "is-done" : i === now ? "is-now" : "";
    return `<li class="vault-step ${cls}" ${i === now ? 'aria-current="step"' : ""}>${cls === "is-done" ? icon("check", { size: 13, stroke: 2.6 }) : ""}<span>${escapeHtml(s.label)}</span></li>`;
  }).join("")}</ol>` : "";
  const e = j.encode;
  const encLine = e ? [`${e.format === "av1" ? "AV1" : "HEVC"} · ${e.label || e.encoder || ""}`, e.quality === "compact" ? "Nhỏ gọn hơn" : "Như bản gốc", e.fallbackFrom ? `đã chuyển từ ${e.fallbackFrom} vì lỗi` : "",
    e.resumedAt > 0 ? `nén tiếp từ phút ${formatClock(e.resumedAt)}: phần trước đã nén xong ở lần mở app trước` : e.kept ? "dùng kết quả phân tích của lần trước" : ""].filter(Boolean).join(" · ") : "";
  return `
    <section class="vault-now ${paused ? "is-paused" : ""}" data-vault-job="${escapeAttr(j.id)}" aria-label="Việc đang chạy">
      <div class="vault-now-head">
        <div class="vault-now-title">
          <span class="vault-now-kind muted up-small">${escapeHtml(V_JOB_TYPES[j.type] || j.type)}</span>
          <strong title="${escapeAttr(j.detail || j.name)}">${escapeHtml(vaultJobTitle(j))}</strong>
        </div>
        <div class="vault-now-actions">
          ${paused
            ? `<button type="button" class="btn small primary" data-vault="job-resume" data-id="${escapeAttr(j.id)}">${icon("play", { size: 14 })}<span>Tiếp tục</span></button>`
            : `<button type="button" class="btn small" data-vault="job-pause" data-id="${escapeAttr(j.id)}">${icon("pause", { size: 14 })}<span>Tạm dừng</span></button>`}
          <button type="button" class="btn small danger-text" data-vault="job-cancel" data-id="${escapeAttr(j.id)}">Huỷ</button>
        </div>
      </div>
      ${steps}
      <div class="vault-now-progress">
        <strong class="vault-now-pct" data-vj-pct>${Math.floor(vJobPct(j))}%</strong>
        <span class="muted" data-vj-eta>${escapeHtml(vaultJobEtaText(j))}</span>
      </div>
      <div class="up-bar ${paused ? "is-paused" : ""}"><span data-vj-bar style="width:${Math.min(100, vJobPct(j)).toFixed(1)}%"></span></div>
      <dl class="vault-now-stats" data-vj-stats>${renderVaultJobStats(j)}</dl>
      ${withMeters && (j.stage === "analyze" || j.stage === "encode") ? `<div class="vault-meters" data-vault-meters aria-label="Tải của máy">${renderVaultMeters(j)}</div>` : ""}
      ${encLine ? `<div class="muted up-small vault-now-enc">${escapeHtml(encLine)}</div>` : ""}
    </section>`;
}

function renderVaultQueue(queue) {
  const rows = queue.map((j, i) => {
    const est = vaultJobEstimateSec(j);
    const format = j.type === "import" && j.options && j.options.format && j.options.format !== "keep" ? (j.options.format === "av1" ? "AV1" : "HEVC") : "";
    const meta = j.status === "waiting-unlock"
      ? "Chờ mở khoá Kho để tiếp tục"
      : [V_JOB_TYPES[j.type] || j.type, format, j.size ? vBytes(j.size) : "", est != null ? `dự kiến ≈ ${est < 60 ? "dưới 1 phút" : vDuration(est)}` : "", vaultAheadNote(j)].filter(Boolean).join(" · ");
    return `
      <div class="vault-qrow" data-vault-job="${escapeAttr(j.id)}">
        <span class="vault-qpos" aria-hidden="true">${i + 1}</span>
        <span class="vault-qtext"><strong title="${escapeAttr(j.detail || j.name)}">${escapeHtml(j.name)}</strong><span class="muted up-small">${escapeHtml(meta)}</span></span>
        <span class="vault-qactions">${vaultQueueButtons(j)}<button type="button" class="btn small ghost danger-text" data-vault="job-cancel" data-id="${escapeAttr(j.id)}">Huỷ</button></span>
      </div>`;
  }).join("");
  return `
    <section class="vault-qsec">
      <h2 class="vault-qhead">Hàng đợi <span class="muted">${queue.length}</span><span class="vault-qtotal" data-vj-qtotal>${escapeHtml(vaultJobsTotalText())}</span></h2>
      <div class="vault-queue">${rows}</div>
    </section>`;
}

/** One line for a finished job (also used by the error card). */
function vaultJobDoneText(j) {
  if (j.status === "cancelled") return j.type === "import" ? "Đã huỷ. Video gốc vẫn còn nguyên." : "Đã huỷ.";
  const r = j.result || {};
  if (j.type === "import") {
    // GĐ5: into the Kho on iCloud Drive: it is up only once iCloud has it (the original goes then, when asked).
    const up = r.cloud ? ` · lên ${r.cloud.provider} khi nó nhận đủ${r.cloud.deleteLater ? ", rồi xoá bản gốc" : ""}` : "";
    if (up) return `${r.format && r.format !== "keep" ? `${vBytes(r.sizeBefore)} → ${vBytes(r.sizeAfter)}` : `Đã mã hoá ${vBytes(r.sizeBefore)}`}${up}`;
    if (r.keptOriginal) return `Giữ nguyên bản gốc: ${(j.encode && j.encode.reason) || "nén lại không nhỏ hơn đáng kể."}`;
    if (r.format && r.format !== "keep") return `${vBytes(r.sizeBefore)} → ${vBytes(r.sizeAfter)}${r.saved > 0 ? ` · tiết kiệm ${vBytes(r.saved)} (${Math.round((r.saved / r.sizeBefore) * 100)}%)` : ""}`;
    return `Đã chuyển ${vBytes(r.sizeBefore)}${r.encrypted ? " · đã mã hoá" : ""}`;
  }
  if (j.type === "export") return `Đã lưu: ${r.path || ""}${r.coverEmbedded ? " · có ảnh bìa" : ""}${j.options && j.options.removeFromVault ? " · đã xoá khỏi Kho" : ""}`;
  if (j.type === "encrypt-all" || j.type === "decrypt-all") return `Đã chuyển đổi ${r.converted || 0} video${j.type === "decrypt-all" && j.options && j.options.removeLockOnDone ? " · đã tắt khoá" : ""}`;
  if (j.type === "move") return `Kho đã chuyển sang ${r.dir || ""}`;
  if (j.type === "check") return r.problems ? `${r.good}/${r.total} video tốt · ${r.problems} vấn đề, xem trong Cài đặt › Kho riêng` : `${r.good}/${r.total} video tốt`;
  if (j.type === "repair") return r.kept === false ? "Đã thay bằng bản gốc (giữ nguyên định dạng gốc)" : "Đã thay bằng bản gốc";
  if (j.type === "previews" && r.scan) {
    const parts = [`Đã quét ${r.checked || 0} video`];
    const gaps = r.gapItems || [];
    parts.push(gaps.length ? `${gaps.length} video thiếu đoạn hoặc lệch tiếng` : "không video nào thiếu đoạn");
    if (r.made) parts.push(`tạo ${r.made} video xem trước`);
    if (r.failed) parts.push(`${r.failed} video không tạo được video xem trước`);
    return parts.join(" · ");
  }
  if (j.type === "previews") return `Đã tạo video xem trước cho ${r.made || 0} video${r.failed ? ` · ${r.failed} video không tạo được` : ""}`;
  return "Xong.";
}

/** "Quét lại Kho": the videos with holes or sound out of step, worst first (the first few), coloured by level. */
function vaultGapItemsText(j) {
  const list = j.type === "previews" && j.result && Array.isArray(j.result.gapItems) ? j.result.gapItems : [];
  if (!list.length) return "";
  const rows = list.slice(0, 8).map((g) => {
    const item = findVaultItem(g.id);
    const title = (item && item.title) || g.title || "Video";
    let what = `thiếu khoảng ${vSpanText(g.missingSec)}${g.holes > 1 ? ` (${g.holes} chỗ)` : ""}`;
    if (Math.abs(g.driftSec) > 2) what += g.fixed ? ", tiếng đã chỉnh khớp" : `, tiếng lệch hình ${vSpanText(Math.abs(g.driftSec))}`;
    const cls = g.level === "red" ? "is-danger" : g.level === "warn" ? "is-warn" : "muted";
    return `<span class="vault-row-note ${cls}">${escapeHtml(`${title}: ${what}`)}</span>`;
  });
  if (list.length > 8) rows.push(`<span class="muted up-small">và ${list.length - 8} video khác</span>`);
  const unfixed = list.some((g) => Math.abs(g.driftSec) > 2 && !g.fixed);
  if (unfixed) rows.push(`<span class="muted up-small">Video lệch tiếng vào Kho trước khi có bản sửa này. Bản gốc trên máy (nếu còn) chuyển lại vào Kho sẽ được chỉnh khớp.</span>`);
  return `<span class="vault-gap-list">${rows.join("")}</span>`;
}

/** The reasons previews failed, one line per video (the first few), under a finished previews job. */
function vaultPreviewFailuresText(j) {
  const list = j.type === "previews" && j.result && Array.isArray(j.result.failures) ? j.result.failures : [];
  if (!list.length) return "";
  const lines = list.slice(0, 4).map((x) => {
    const item = findVaultItem(x.id);
    return `${(item && item.title) || x.title || "Video"}: ${x.reason}`;
  });
  if (list.length > 4) lines.push(`và ${list.length - 4} video khác`);
  return `<span class="muted up-small vault-fail-list">${lines.map((l) => escapeHtml(l)).join("<br>")}</span>`;
}

/** "Cách sửa" line under an error. */
function vaultJobFixHint(j) {
  const code = (j.error && j.error.code) || "";
  const msg = (j.error && j.error.message) || "";
  let hint;
  if (code === "disk-full") hint = `giải phóng chỗ trống trên ${vDrive(vs.st && vs.st.dir)}${j.size ? ` (cần khoảng ${vBytes(j.size)})` : ""} rồi bấm Thử lại.`;
  else if (code === "source-missing") hint = "đưa file gốc về chỗ cũ, hoặc chọn lại file rồi chuyển lại.";
  else if (code === "no-duration" || code === "not-video") hint = "chuyển lại video này với định dạng Giữ nguyên.";
  else if (code === "encoder-failed" || code === "encode-incomplete") hint = "bấm Thử lại; nếu vẫn lỗi, chuyển lại video này với định dạng Giữ nguyên.";
  else if (code === "locked") hint = "mở khoá Kho rồi bấm Thử lại.";
  else hint = "bấm Thử lại.";
  const keep = j.type === "import" && !/gốc/.test(msg) ? " Video gốc vẫn còn nguyên." : "";
  return `Cách sửa: ${hint}${keep}`;
}

function renderVaultDoneFold(finished) {
  const errors = finished.filter((j) => j.status === "error");
  const rest = finished.filter((j) => j.status !== "error");
  const open = vs.doneOpen == null ? errors.length > 0 : vs.doneOpen;
  const today = new Date().toDateString();
  const allToday = finished.every((j) => j.finishedAt && new Date(j.finishedAt).toDateString() === today);
  const saved = finished.reduce((sum, j) => sum + (j.status === "done" && j.result && j.result.saved > 0 ? j.result.saved : 0), 0);
  const errorCards = errors.map((j) => `
    <div class="vault-errcard" data-vault-job="${escapeAttr(j.id)}" role="group" aria-label="Lỗi: ${escapeAttr(j.name)}">
      <span class="vault-err-icon" aria-hidden="true">${icon("warn", { size: 18 })}</span>
      <span class="vault-err-text">
        <strong title="${escapeAttr(j.detail || j.name)}">${escapeHtml(j.name)}</strong>
        <span>${escapeHtml((j.error && j.error.message) || "Lỗi.")}</span>
        <span class="muted up-small">${escapeHtml(vaultJobFixHint(j))}</span>
      </span>
      <span class="vault-err-actions">
        <button type="button" class="btn small" data-vault="job-retry" data-id="${escapeAttr(j.id)}">${icon("retry", { size: 14 })}<span>Thử lại</span></button>
        <button type="button" class="vault-icon-btn" data-vault="job-remove" data-id="${escapeAttr(j.id)}" aria-label="Xoá khỏi danh sách" title="Xoá khỏi danh sách">${icon("x", { size: 15 })}</button>
      </span>
    </div>`).join("");
  const rows = rest.map((j) => {
    let actions = "";
    if (j.status === "cancelled") actions += `<button type="button" class="btn small" data-vault="job-retry" data-id="${escapeAttr(j.id)}">${icon("retry", { size: 14 })}<span>Thử lại</span></button>`;
    if (j.status === "done" && j.type === "import" && j.result && j.result.itemId) actions += `<button type="button" class="btn small" data-vault="job-play" data-id="${escapeAttr(j.result.itemId)}">${icon("play", { size: 14 })}<span>Xem</span></button>`;
    if (j.status === "done" && j.type === "export" && j.result && j.result.path) actions += `<button type="button" class="btn small" data-vault="job-reveal" data-value="${escapeAttr(j.result.path)}">${icon("folder", { size: 14 })}<span>Mở thư mục</span></button>`;
    // Previews that failed (twice): make just those again.
    const failedIds = j.type === "previews" && j.result && Array.isArray(j.result.failures) ? j.result.failures.map((x) => x.id).filter((id) => findVaultItem(id)) : [];
    if (j.status === "done" && failedIds.length) actions += `<button type="button" class="btn small" data-vault="previews-retry" data-id="${escapeAttr(j.id)}">${icon("retry", { size: 14 })}<span>Thử lại ${failedIds.length} video</span></button>`;
    return `
      <div class="vault-drow is-${j.status}" data-vault-job="${escapeAttr(j.id)}">
        <span class="vault-drow-icon" aria-hidden="true">${icon(j.status === "done" ? "check" : "x", { size: 14, stroke: 2.4 })}</span>
        <span class="vault-drow-text">
          <strong title="${escapeAttr(j.detail || j.name)}">${escapeHtml(j.name)}</strong>
          <span class="muted up-small">${escapeHtml(vaultJobDoneText(j))}</span>
          ${j.warning ? `<span class="vault-row-note ${j.warning.level === "note" ? "muted" : j.warning.level === "red" ? "is-danger" : "is-warn"}">${escapeHtml(j.warning.message)}</span>` : ""}
          ${vaultGapItemsText(j)}
          ${vaultPreviewFailuresText(j)}
        </span>
        <span class="vault-drow-actions">${actions}<button type="button" class="vault-icon-btn" data-vault="job-remove" data-id="${escapeAttr(j.id)}" aria-label="Xoá khỏi danh sách" title="Xoá khỏi danh sách">${icon("x", { size: 15 })}</button></span>
      </div>`;
  }).join("");
  return `
    <section class="vault-done ${open ? "is-open" : ""}">
      <button type="button" class="vault-fold" data-vault="jobs-done-toggle" aria-expanded="${open}">
        <span class="vault-chev" aria-hidden="true">${icon("chevronRight", { size: 16, stroke: 2.2 })}</span>
        <strong>${allToday ? "Đã xong hôm nay" : "Đã xong"} · ${finished.length} việc</strong>
        ${saved > 0 ? `<span class="muted up-small">tiết kiệm ${vBytes(saved)}</span>` : ""}
        ${errors.length ? `<span class="vault-errpill">${errors.length} lỗi</span>` : ""}
      </button>
      ${open ? `
        <div class="vault-done-body">
          ${errorCards}${rows}
          <div class="vault-done-foot"><button type="button" class="btn small ghost" data-vault="jobs-clear">Xoá các việc đã xong</button></div>
        </div>` : ""}
    </section>`;
}

/** "Nén cùng lúc: 1 / 2 video" (encode lanes; copies have a lane per drive): picked from this PC by default. */
function renderVaultParallelCard() {
  const p = vs.st && vs.st.parallel;
  if (!p) return "";
  const eff = p.effective;
  const seg = (n, label) => `<button type="button" class="seg-btn ${eff === n ? "is-on" : ""}" data-vault="pref-parallel" data-value="${n}" aria-pressed="${eff === n}">${label}</button>`;
  const why = p.hw ? `có ${p.encoder || "bộ nén phần cứng"}, ${p.threads} luồng CPU` : p.known ? "nén bằng CPU" : "đang kiểm tra bộ nén";
  const hint = p.value == null
    ? `Tự chọn theo máy: ${p.recommended} video (${why}).`
    : `Bạn chọn ${p.value} video · máy này đề xuất ${p.recommended} (${why}).`;
  const weak = eff === 2 && p.known && (!p.hw || p.threads < 4);
  const warn = !p.hw ? "Máy này nén bằng CPU: 2 video cùng lúc không nhanh hơn mà làm máy chậm. Nên để 1." : `Chỉ ${p.threads} luồng CPU: 2 video cùng lúc có thể không nhanh hơn.`;
  return `
    <div class="vault-awake-card vault-par-card">
      <span class="vault-awake-text">
        <strong>Nén cùng lúc</strong>
        <span class="muted up-small">${escapeHtml(hint)}${p.value != null && p.value !== p.recommended ? ` <button type="button" class="text-link" data-vault="pref-parallel" data-value="auto">Dùng đề xuất</button>` : ""}</span>
        ${weak ? `<span class="vault-par-warn up-small" role="alert">${icon("warn", { size: 14 })}<span>${escapeHtml(warn)}</span></span>` : ""}
      </span>
      <div class="segmented" role="group" aria-label="Số video nén cùng lúc">${seg(1, "1 video")}${seg(2, "2 video")}</div>
    </div>`;
}

function renderVaultJobs() {
  const runningAll = vaultRunningJobs();
  const queue = vaultQueuedJobs();
  const finished = vs.jobs.filter((j) => V_FINISHED.has(j.status)).sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
  const keepAwake = state.settings ? state.settings.keepAwakeUntilDone !== false : true;
  const awake = `
    <div class="vault-awake-card">
      <span class="vault-awake-text"><strong>Giữ máy chạy tới khi xong</strong><span class="muted up-small">Cho cả Tải xuống và Kho riêng. Máy không tự ngủ, khoá máy hay tắt màn hình vẫn chạy tiếp. Tự tắt khi hết việc.</span></span>
      <button type="button" class="switch ${keepAwake ? "is-on" : ""}" role="switch" aria-checked="${keepAwake}" aria-label="Giữ máy chạy tới khi xong" data-vault="keep-awake"><span class="switch-knob"></span></button>
    </div>`;
  const runOpts = `<div class="vault-run-opts">${awake}${typeof renderAfterAllCard === "function" ? renderAfterAllCard() : ""}${renderVaultParallelCard()}</div>`;
  if (!vs.jobs.length) {
    return `${runOpts}<div class="vault-empty"><strong>Chưa có việc nào</strong><span class="muted">Khi chuyển video vào Kho, lấy ra hoặc đổi thư mục, tiến trình hiện ở đây. Vẫn dùng app bình thường được trong lúc chạy.</span></div>`;
  }
  const waiting = vs.jobs.filter((j) => j.status === "confirm");
  return `
    ${renderVaultRestoredBanner()}
    ${waiting.length ? renderVaultConfirmCards(waiting) : ""}
    ${runOpts}
    ${runningAll.length ? renderVaultLanes(runningAll) : ""}
    ${queue.length ? renderVaultQueue(queue) : ""}
    ${finished.length ? renderVaultDoneFold(finished) : ""}`;
}

/** "18 phút" / "45 giây" / "1 giờ 5 phút" (missing parts of a video). */
function vSpanText(sec) {
  const s = Math.max(0, Number(sec) || 0);
  if (s < 60) return `${Math.max(1, Math.round(s))} giây`;
  const min = Math.round(s / 60);
  return min < 60 ? `${min} phút` : `${Math.floor(min / 60)} giờ${min % 60 ? ` ${min % 60} phút` : ""}`;
}

/** What a gap report (media-gaps.js summary) means, in one sentence for the dialog / cards. */
function vGapText(g) {
  if (!g || g.pending) return "";
  const where = g.holes > 1 ? `${g.holes} chỗ` : "1 chỗ";
  let text = `Thiếu khoảng ${vSpanText(g.missingSec)} (${where}): ở đó hình đứng yên, tiếng im.`;
  if (g.kind === "audio-squeezed" || g.kind === "video-squeezed") {
    text += g.fixable ? ` Tiếng đang lệch hình ${vSpanText(Math.abs(g.driftSec))}; Kho sẽ chỉnh lại cho khớp.` : ` Tiếng lệch hình ${vSpanText(Math.abs(g.driftSec))}.`;
  } else if (g.kind === "mismatch") {
    text = `Thiếu khoảng ${vSpanText(g.missingSec)}, tiếng lệch hình ${vSpanText(Math.abs(g.driftSec))} và không tự chỉnh được.`;
  }
  return text;
}

/** "Cần xác nhận": imports that found over 5 minutes missing and were not confirmed when they were added. */
function renderVaultConfirmCards(list) {
  const cards = list.map((j) => {
    const g = j.confirm || j.gaps || {};
    return `
    <div class="vault-errcard vault-confirmcard is-${escapeAttr(g.level || "red")}" data-vault-job="${escapeAttr(j.id)}" role="group" aria-label="Cần xác nhận: ${escapeAttr(j.name)}">
      <span class="vault-err-icon" aria-hidden="true">${icon("warn", { size: 18 })}</span>
      <span class="vault-err-text">
        <strong title="${escapeAttr(j.detail || j.name)}">${escapeHtml(j.name)}</strong>
        <span>${escapeHtml(vGapText(g) || "Video thiếu nhiều đoạn.")}</span>
        <span class="muted up-small">Video gốc đã bị thiếu khi tải về. Vẫn chuyển thì Kho giữ đúng như vậy; huỷ thì video gốc vẫn còn nguyên.</span>
      </span>
      <span class="vault-err-actions">
        <button type="button" class="btn small primary" data-vault="job-confirm" data-id="${escapeAttr(j.id)}">Vẫn chuyển</button>
        <button type="button" class="btn small ghost danger-text" data-vault="job-cancel" data-id="${escapeAttr(j.id)}">Huỷ</button>
      </span>
    </div>`;
  }).join("");
  return `
    <section class="vault-qsec" aria-label="Cần xác nhận">
      <h2 class="vault-qhead">Cần xác nhận <span class="muted">${list.length}</span></h2>
      <div class="vault-queue">${cards}</div>
    </section>`;
}

/** "Đã nhớ hàng đợi từ lần trước": the queue kept at the last quit came back (bảng L). */
function renderVaultRestoredBanner() {
  const r = vs.st && vs.st.restoredQueue;
  if (!r || !r.count) return "";
  const at = r.at ? new Date(r.at) : null;
  const when = at ? `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}${new Date().toDateString() === at.toDateString() ? "" : ` ngày ${at.getDate()}/${at.getMonth() + 1}`}` : "";
  const parts = [`App tắt${when ? ` lúc ${when}` : ""} khi còn ${r.count} việc. Hàng đợi chạy tiếp đúng thứ tự cũ.`];
  if (r.continued && r.continued.length) parts.push(`${r.continued.join(", ")} đang nén dở nên sẽ nén tiếp từ chỗ đã dừng, không phải làm lại từ đầu.`);
  if (r.restarted && r.restarted.length) parts.push(`${r.restarted.join(", ")} đang chạy dở nên được làm lại từ đầu: phần làm dở đã dọn, bản gốc vẫn nguyên.`);
  if (r.waited) parts.push("Lúc mở app Kho đang khoá nên hàng đợi đã chờ tới khi bạn mở khoá.");
  const paused = vaultQueuePaused();
  return `
    <section class="vault-restored" role="status">
      <span class="vault-restored-icon" aria-hidden="true">${icon("retry", { size: 18 })}</span>
      <div class="vault-restored-text"><strong>Đã nhớ hàng đợi từ lần trước</strong><span class="muted up-small">${escapeHtml(parts.join(" "))}</span></div>
      <div class="vault-restored-actions">
        ${paused ? "" : `<button type="button" class="btn small" data-vault="jobs-pause">${icon("pause", { size: 14 })}<span>Tạm dừng hàng đợi</span></button>`}
        <button type="button" class="btn small primary" data-vault="restored-dismiss">Đã hiểu</button>
      </div>
    </section>`;
}


// ---- Ổ sắp hỏng (1.7.0, bảng J / M) ---------------------------------------------------------------------------

const V_HEALTH_RAW = { Healthy: "Tốt", Warning: "Cảnh báo", Unhealthy: "Hỏng" };

function vHealthWord(h) {
  return h ? `${V_HEALTH_RAW[h.raw] || h.raw || "không rõ"}${h.raw && V_HEALTH_RAW[h.raw] ? ` (${h.raw})` : ""}` : "";
}

/** "Windows: tình trạng Cảnh báo (Warning) · WDC WD10EZEX 1 TB · kiểm tra lúc 08:15 · lần sau 14:15". */
function vHealthDetail(h) {
  if (!h) return "";
  const parts = [`Windows: tình trạng ${vHealthWord(h)}`];
  if (h.model) parts.push(`${h.model}${h.size ? ` ${vBytes(h.size)}` : ""}`);
  if (h.at) parts.push(`kiểm tra lúc ${vClock(h.at)}`);
  if (h.next) parts.push(`lần sau ${vClock(h.next).replace(" hôm nay", "")}`);
  return parts.join(" · ");
}

/** Cài đặt line under the switch: when it was last asked. */
function vHealthLine(members) {
  const at = Math.max(0, ...members.map((m) => (m.health && m.health.at) || 0));
  if (!at || !(vs.st.prefs && vs.st.prefs.diskHealth !== false)) return "";
  const bad = members.filter((m) => m.present && m.failing).map((m) => vMemberLetter(m));
  return ` Lần cuối ${vClock(at)}: ${bad.length ? `ổ ${bad.join(", ")} báo có vấn đề` : "mọi ổ đều tốt"}.`;
}

function vHealthSnoozed(m) {
  const until = vs.st && vs.st.healthSnooze && vs.st.healthSnooze[m.id];
  return Boolean(until && until > Date.now());
}

/** Another drive of the Kho that can take the failing drive's videos: here, healthy, most free space. */
function vHealthTarget(m) {
  return vMembers().filter((x) => x.id !== m.id && x.present && !x.failing && !x.cloud).sort((a, b) => ((b.free && b.free.free) || 0) - ((a.free && a.free.free) || 0))[0] || null;
}

function renderVaultHealthBanners() {
  return vMembers().filter((m) => m.present && m.failing && (m.count || 0) > 0).map((m) => {
    const letter = vMemberLetter(m);
    const moving = vMoveJobs().find((j) => V_ACTIVE.has(j.status) && (j.items || []).some((it) => it.from === m.id));
    if (moving) {
      const to = vMoveTo(moving);
      const eta = vaultJobEtaText(moving);
      return `
        <section class="vault-health is-moving" role="status" aria-label="Đang chuyển video khỏi ổ ${escapeAttr(letter)}">
          <div class="vault-health-head">${vSpin()}<strong>Đang chuyển ${moving.count} video từ ổ ${escapeHtml(letter)} sang ổ ${escapeHtml(to)}</strong></div>
          <span class="vault-health-text">${Math.floor(moving.percent || 0)} %${eta ? ` · ${escapeHtml(eta)}` : ""} · chép → kiểm → mới xoá trên ${escapeHtml(letter)}</span>
          <span class="up-bar"><span data-mv-gbar="${escapeAttr(moving.id)}" style="width:${Math.min(100, moving.percent || 0).toFixed(1)}%"></span></span>
          <div class="vault-health-actions"><button type="button" class="btn small" data-screen="vault-jobs">Xem trong Tiến trình</button></div>
        </section>`;
    }
    if (vHealthSnoozed(m)) return "";
    const bad = m.health && m.health.status === "bad";
    const target = vHealthTarget(m);
    const free = target && target.free ? target.free.free : null;
    const room = target ? (free == null ? ` Có thể chuyển sang ổ ${vMemberLetter(target)}.` : free >= (m.bytes || 0) + V_MOVE_RESERVE ? ` Ổ ${vMemberLetter(target)} còn trống ${vBytes(free)}, đủ chỗ.` : ` Ổ ${vMemberLetter(target)} còn trống ${vBytes(free)}, chưa đủ chỗ cho tất cả: chuyển bớt từng thư mục, hoặc thêm Kho trên ổ khác.`) : " Kho chưa có ổ nào khác khoẻ: thêm Kho trên một ổ khác để chuyển video sang.";
    const text = bad
      ? `${m.count} video · ${vBytes(m.bytes)} trong Kho nằm trên ổ này. Nên chuyển ngay. Lúc này đọc chậm hoặc lỗi là có thể; video nào đọc lỗi được ghi lại để thử lại, video khác vẫn chuyển tiếp.${room}`
      : `${m.count} video · ${vBytes(m.bytes)} trong Kho nằm trên ổ này. Nên chuyển sang ổ khác sớm, trước khi ổ hỏng hẳn.${room}${target ? " Video không phải nén lại." : ""}`;
    const open = vs.healthDetail === m.id;
    return `
      <section class="vault-health ${bad ? "is-bad" : ""}" role="alert" aria-labelledby="vaultHealth-${escapeAttr(m.id)}">
        <div class="vault-health-head">${icon("warn", { size: 18 })}<strong id="vaultHealth-${escapeAttr(m.id)}">${bad ? `Windows báo ổ ${escapeHtml(letter)} đang hỏng` : `Windows báo ổ ${escapeHtml(letter)} có dấu hiệu sắp hỏng`}</strong></div>
        <span class="vault-health-text">${escapeHtml(text)}</span>
        ${open ? `<span class="vault-health-detail mono">${escapeHtml(vHealthDetail(m.health))}</span>` : ""}
        <div class="vault-health-actions">
          ${target ? `<button type="button" class="btn small primary" data-vault="mvd-drive" data-value="${escapeAttr(m.id)}">Chuyển ${m.count} video sang ổ khác…</button>` : `<button type="button" class="btn small primary" data-vault="health-add">Thêm Kho trên ổ khác…</button>`}
          <button type="button" class="btn small" data-vault="health-snooze" data-id="${escapeAttr(m.id)}" data-value="${bad ? 1 : 24}">${bad ? "Nhắc lại sau 1 giờ" : "Nhắc lại sau 1 ngày"}</button>
          <button type="button" class="btn small ghost" data-vault="health-detail" data-id="${escapeAttr(m.id)}" aria-expanded="${open}">Chi tiết từ Windows</button>
        </div>
      </section>`;
  }).join("");
}

/** Folder row: "9 video trên ổ D: sắp hỏng". */
function renderVaultFailPill(items) {
  const byDrive = new Map();
  for (const i of items) {
    if (i.absent) continue;
    const m = vMembers().find((x) => x.id === i.memberId);
    if (m && m.present && m.failing) byDrive.set(m, (byDrive.get(m) || 0) + 1);
  }
  return [...byDrive].map(([m, n]) => {
    const bad = m.health && m.health.status === "bad";
    return `<span class="vault-fail-pill ${bad ? "is-bad" : ""}">${n} video trên ổ ${escapeHtml(vMemberLetter(m))} ${bad ? "đang hỏng" : "sắp hỏng"}</span>`;
  }).join("");
}

async function vaultHealthAction(action, id, value) {
  switch (action) {
    case "health-snooze":
      await vaultApi.snoozeHealth({ id, hours: Number(value) || 24 });
      return undefined;
    case "health-detail":
      vs.healthDetail = vs.healthDetail === id ? "" : id;
      return render();
    case "health-add":
      vMembersUi().adding = true;
      loadVaultDriveInfo(true);
      saveSettingsOpen({ vault: true });
      return setScreen("settings");
    default:
      return undefined;
  }
}

// ---- Kiểm tra Kho (1.7.0, bảng N) -------------------------------------------------------------------------------
// Settings › An toàn dữ liệu starts it; the job runs in Tiến trình (background lane, waits while a video plays).
// The result dialog has a tab per drive: tiles, the lock part, then each problem with what can be done about it.

const V_CHECK_SPEED = 40 * 1024 * 1024; // bytes/s before a first check has measured this PC

function vCheckJob() {
  return vs.jobs.find((j) => j.type === "check" && V_ACTIVE.has(j.status)) || null;
}

function vRepairJob(id) {
  return vs.jobs.filter((j) => j.type === "repair" && j.itemId === id).pop() || null;
}

function vDayMonth(ts) {
  const d = new Date(ts);
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function vHm(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 41:37 or 1:02:05 */
function vChkTime(sec) {
  const t = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Problems still open on a drive of the result (kept, deleted and fixed ones are not). */
function vCheckOpen(d) {
  if (!d || d.skipped) return 0;
  return (d.partial || []).filter((p) => !p.kept && !p.done).length + (d.missing || []).filter((p) => !p.done).length + (d.orphans && d.orphans.count ? 1 : 0) + (d.cloud && Array.isArray(d.cloud.sizeOff) ? d.cloud.sizeOff.length : 0);
}

function vCheckLast(sum) {
  if (!sum || !sum.finishedAt) return "Chưa kiểm tra lần nào.";
  const open = (sum.drives || []).reduce((n, d) => n + (d.problems || 0), 0);
  const skipped = (sum.drives || []).filter((d) => d.skipped).map((d) => vLetterOf(d.id) || d.letter);
  return `Lần cuối ${vDayMonth(sum.finishedAt)} · ${sum.good}/${sum.total} video tốt${open ? ` · ${open} vấn đề chưa xử lý` : sum.found ? " · đã xử lý hết vấn đề" : ""}${skipped.length ? ` · ổ ${skipped.join(", ")} chưa kiểm tra` : ""}`;
}

/** "khoảng 3 giờ cho 351 GB": the speed of the last check on this PC, or a careful guess. */
function vCheckEstimate() {
  const members = (vs.st && vs.st.members) || [];
  const bytes = members.filter((m) => m.present).reduce((n, m) => n + (m.bytes || 0), 0);
  if (!bytes) return "";
  const sum = vs.st && vs.st.lastCheck;
  const ms = sum ? (sum.drives || []).reduce((n, d) => n + (d.ms || 0), 0) : 0;
  const done = sum ? (sum.drives || []).reduce((n, d) => n + (d.bytes || 0), 0) : 0;
  const speed = ms > 60000 && done ? done / (ms / 1000) : V_CHECK_SPEED;
  return `khoảng ${vDuration(bytes / speed)} cho ${vBytes(bytes)}`;
}

function renderVaultCheckRow() {
  const s = vs.st;
  const job = vCheckJob();
  const sum = s.lastCheck;
  const verb = s.hasLock ? "Giải mã lại" : "Đọc lại";
  const est = vCheckEstimate();
  const canOpen = vaultReady() && sum && sum.finishedAt;
  return `
    <div class="setting-row vault-check-setting">
      <div class="setting-text"><span class="setting-label">Kiểm tra Kho</span><span class="setting-hint">Chỉ chạy khi bạn bấm. ${verb} từng video trên mọi ổ có Kho và so với mã kiểm tra lúc chuyển vào${est ? `: ${escapeHtml(est)}` : ""}, chạy nền trong Tiến trình ở ưu tiên thấp, tự tạm dừng khi bạn đang xem video.</span><span class="setting-hint vault-chk-last ${sum && sum.problems ? "is-warn" : ""}">${escapeHtml(job ? (job.status === "queued" ? "Đang chờ trong Tiến trình…" : job.note || `Đang kiểm tra${job.count ? ` · ${job.doneCount || 0}/${job.count} video` : "…"}`) : vCheckLast(sum))}${!vaultReady() && sum && sum.finishedAt ? " · mở khoá Kho để xem chi tiết" : ""}</span></div>
      <div class="vault-chk-row-actions">
        ${canOpen && !job ? `<button type="button" class="btn ghost" data-vault="chk-open">Xem kết quả</button>` : ""}
        ${job
          ? `<button type="button" class="btn secondary" data-screen="vault-jobs">Xem trong Tiến trình</button>`
          : `<button type="button" class="btn secondary" data-vault="chk-start" ${vaultReady() ? "" : "disabled"}>Kiểm tra Kho</button>`}
      </div>
    </div>`;
}

async function openVaultCheckResult(tab = "") {
  vs.modal = { type: "check", needsOpen: true, result: null, tab, confirm: {}, error: "" };
  render();
  const r = await vaultApi.checkResult();
  if (!vs.modal || vs.modal.type !== "check") return;
  if (!r || !r.ok || !r.result) {
    vs.modal = null;
    showToast((r && r.error && r.error.message) || "Chưa có kết quả Kiểm tra Kho.");
    return render();
  }
  vs.modal.result = r.result;
  render();
}

async function refreshVaultCheckResult() {
  const m = vs.modal;
  if (!m || m.type !== "check") return;
  const r = await vaultApi.checkResult().catch(() => null);
  if (r && r.ok && r.result && vs.modal === m) {
    m.result = r.result;
    render();
  }
}

/** A check finished: its result opens when something needs a decision, otherwise a short note. */
function noteVaultCheckEnds(prev) {
  const ended = vs.jobs.find((j) => j.type === "check" && j.status === "done" && prev.some((p) => p.id === j.id && p.status !== "done"));
  if (ended && ended.result) {
    const r = ended.result;
    if (r.problems && !vs.modal && vaultReady()) openVaultCheckResult();
    else showToast(r.problems ? `Kiểm tra Kho xong: ${r.problems} vấn đề. Xem trong Cài đặt › Kho riêng.` : `Kiểm tra Kho xong: ${r.good}/${r.total} video tốt.`);
  }
  const repaired = vs.jobs.some((j) => j.type === "repair" && V_FINISHED.has(j.status) && prev.some((p) => p.id === j.id && !V_FINISHED.has(p.status)));
  if (repaired) refreshVaultCheckResult();
}

function vChkProblemText(p, letter, encrypted) {
  if (p.whole) return "Không mở được file: phần đầu file hỏng hoặc thiếu dữ liệu. Thường do ổ ghi lỗi hoặc file bị cắt ngắn.";
  if (p.hashOnly || !(p.ranges || []).length) return "Đọc được hết nhưng không khớp mã kiểm tra lúc chuyển vào: file đã bị thay đổi hoặc ổ ghi lỗi. Video có thể vẫn xem được.";
  const n = p.ranges.reduce((sum, r) => sum + Math.max(1, r.chunks || 1), 0);
  const where = p.ranges.slice(0, 3).map((r) => (r.to > r.from ? `${vChkTime(r.from)}–${vChkTime(r.to)}` : vChkTime(r.from))).join(", ");
  return `${n} đoạn không ${encrypted ? "giải mã" : "đọc"} được, khoảng ${where}${p.ranges.length > 3 ? "…" : ""}. Thường do ổ ${letter} ghi lỗi. Phần còn lại xem bình thường.`;
}

function renderVaultCheckProblem(p, kind, letter, m) {
  const where = [p.group || "Ngoài thư mục", p.duration ? vChkTime(p.duration) : "", p.size ? vBytes(p.size) : ""].filter(Boolean).join(" · ");
  const rj = vRepairJob(p.id);
  const repairing = rj && V_ACTIVE.has(rj.status);
  const repairErr = rj && rj.status === "error" && !p.done ? rj.error && rj.error.message : "";
  const confirm = m.confirm[p.id];
  let done = "";
  if (p.done === "repaired") done = kind === "missing" ? "Đã tìm thấy và gắn lại file." : "Đã thay bằng bản gốc. Video xem lại bình thường.";
  else if (p.done === "deleted") done = "Đã xoá khỏi Kho.";
  else if (p.done === "removed") done = "Đã gỡ khỏi danh sách.";
  else if (p.kept) done = "Giữ nguyên, lần sau không báo lại. Xem tới đoạn hỏng thì video có thể dừng.";
  else if (repairing) done = "Đã thêm việc “Thay bằng bản gốc” vào Tiến trình.";
  const tag = kind === "missing" ? `<span class="vault-chk-tag is-warn">Không thấy file</span>` : `<span class="vault-chk-tag is-bad">Hỏng một phần</span>`;
  const text = kind === "missing" ? `Danh sách có video này nhưng file trên ổ ${escapeHtml(letter)} đã mất, có thể do bị xoá bằng tay hoặc ổ lỗi. Chọn bản gốc để gắn lại.` : escapeHtml(vChkProblemText(p, letter, vs.st && vs.st.hasLock));
  const acts = kind === "missing"
    ? `<button type="button" class="btn small primary" data-vault="chk-repair" data-id="${escapeAttr(p.id)}">Tìm file…</button>
       <button type="button" class="btn small danger-text" data-vault="chk-remove" data-id="${escapeAttr(p.id)}">${confirm === "chk-remove" ? "Bấm lần nữa để gỡ" : "Gỡ khỏi danh sách"}</button>`
    : `<button type="button" class="btn small primary" data-vault="chk-repair" data-id="${escapeAttr(p.id)}">Thay bằng bản gốc…</button>
       <button type="button" class="btn small" data-vault="chk-keep" data-id="${escapeAttr(p.id)}">Giữ như hiện tại</button>
       <button type="button" class="btn small danger-text" data-vault="chk-delete" data-id="${escapeAttr(p.id)}">${confirm === "chk-delete" ? "Bấm lần nữa để xoá" : "Xoá khỏi Kho"}</button>`;
  return `
    <div class="vault-chk-prob ${done ? "is-done" : ""}">
      <div class="vault-chk-prob-head">${tag}<strong title="${escapeAttr(p.title)}">${escapeHtml(p.title || "Video")}</strong></div>
      <div class="vault-chk-where muted up-small">${escapeHtml(where)}</div>
      ${done ? "" : `<p class="vault-chk-text">${text}</p>`}
      ${repairErr ? `<div class="inline-error">${escapeHtml(repairErr)}</div>` : ""}
      ${done ? `<div class="vault-chk-done">${icon("check", { size: 14, stroke: 2.6 })}<span>${escapeHtml(done)}</span>${repairing ? `<button type="button" class="btn small ghost" data-screen="vault-jobs">Xem trong Tiến trình</button>` : ""}</div>` : `<div class="vault-chk-acts">${acts}</div>`}
    </div>`;
}

function renderVaultCheckDrive(d, m) {
  const letter = vLetterOf(d.id) || d.letter;
  if (d.skipped) {
    return `<div class="vault-chk-skip">${icon("warn", { size: 16 })}<span>Ổ ${escapeHtml(letter)} không thấy lúc bấm Kiểm tra Kho nên được bỏ qua: chưa kiểm tra. Cắm lại ổ rồi bấm Kiểm tra Kho lần nữa.</span></div>`;
  }
  const member = ((vs.st && vs.st.members) || []).find((x) => x.id === d.id);
  const failing = member && member.present && member.failing;
  const open = vCheckOpen(d);
  const orph = d.orphans || { count: 0, bytes: 0 };
  const tile = (n, label, cls) => `<div class="vault-chk-tile ${cls}"><strong>${n}</strong><span>${escapeHtml(label)}</span></div>`;
  const sameAs = d.lock ? (d.lock.sameAsIds || []).map((x, i) => vLetterOf(x) || (d.lock.sameAs || [])[i] || "?") : [];
  const places = [...(d.lock && d.lock.sameAsIds ? sameAs : (d.lock && d.lock.sameAs) || []).map((l) => `trên ổ ${l}`), d.lock && d.lock.local ? "trên máy này" : ""].filter(Boolean);
  const lockLine = !d.lock
    ? ""
    : places.length
      ? `<div class="vault-chk-lock">${icon("check", { size: 14, stroke: 2.6 })}<span>Phần khoá trên ổ ${escapeHtml(letter)} khớp với bản sao ${escapeHtml(places.join(" và "))}.</span></div>`
      : `<div class="vault-chk-lock is-warn">${icon("warn", { size: 14 })}<span>Phần khoá trên ổ ${escapeHtml(letter)} chưa có bản sao nào khớp. Mở lại Kho để app chép lại bản sao.</span></div>`;
  const word = member && member.health && member.health.status === "bad" ? "đang hỏng" : "sắp hỏng";
  const failBox = failing
    ? `<div class="vault-chk-fail">${icon("warn", { size: 16 })}<div><p>${open ? `Windows báo ổ ${escapeHtml(letter)} ${word}. Nên chuyển video sang ổ khác sớm, trước khi có thêm video hỏng.` : `Video trên ổ ${escapeHtml(letter)} hôm nay vẫn tốt, nhưng Windows báo ổ này ${word}. Kết quả tốt không có nghĩa ổ an toàn: vẫn nên chuyển video sang ổ khác.`}</p>
        ${member.count ? `<button type="button" class="btn small primary" data-vault="mvd-drive" data-value="${escapeAttr(d.id)}">Chuyển ${member.count} video sang ổ khác…</button>` : ""}</div></div>`
    : "";
  const files = vs.st && vs.st.hasLock ? "file mã hoá" : "file";
  const orphRow = orph.count
    ? `<div class="vault-chk-prob">
        <div class="vault-chk-prob-head"><span class="vault-chk-tag is-warn">File thừa</span><strong>${orph.count} ${files} không thuộc video nào · ${vBytes(orph.bytes)}</strong></div>
        <div class="vault-chk-where muted up-small">Thư mục ẩn của Kho trên ổ ${escapeHtml(letter)}</div>
        <p class="vault-chk-text">Sót lại khi app bị tắt giữa lúc đang chuyển vào Kho. Không mở được thành video vì thiếu phần thông tin.</p>
        <div class="vault-chk-acts"><button type="button" class="btn small primary" data-vault="chk-clean" data-id="${escapeAttr(d.id)}">Dọn, lấy lại ${vBytes(orph.bytes)}</button></div>
      </div>`
    : orph.cleaned
      ? `<div class="vault-chk-prob is-done"><div class="vault-chk-done">${icon("check", { size: 14, stroke: 2.6 })}<span>Đã dọn file thừa, lấy lại ${vBytes(orph.cleaned)}.</span></div></div>`
      : "";
  const probs = [...(d.partial || []).map((p) => renderVaultCheckProblem(p, "partial", letter, m)), ...(d.missing || []).map((p) => renderVaultCheckProblem(p, "missing", letter, m))].join("") + orphRow;
  return `
    <p class="vault-chk-drive">${d.primary ? "Kho chính " : ""}<strong>${escapeHtml(letter)}</strong> · ${d.count} video · ${vBytes(d.bytes)} · mất ${escapeHtml(vDuration(d.ms / 1000) || "dưới 1 phút")}</p>
    ${failBox}
    <div class="vault-chk-tiles">
      ${tile(d.good, "video tốt", "is-good")}
      ${tile((d.partial || []).length, "hỏng một phần", (d.partial || []).length ? "is-bad" : "")}
      ${tile((d.missing || []).length, "không thấy file", (d.missing || []).length ? "is-warn" : "")}
      ${tile(orph.count, orph.count ? `file thừa · ${vBytes(orph.bytes)}` : "file thừa", orph.count ? "is-warn" : "")}
      ${d.cloud ? tile(d.cloud.count, "chỉ trên mây", "") : ""}
    </div>
    ${d.cloud && d.cloud.count ? `<div class="vault-chk-lock">${icon("cloud", { size: 14, stroke: 2.2 })}<span>${d.cloud.count} video chỉ có trên ${escapeHtml(d.cloud.provider)} (${vBytes(d.cloud.bytes)}): không tải về để giải mã lại, chỉ so cỡ file với bản mã hoá.${(d.cloud.sizeOff || []).length ? ` ${d.cloud.sizeOff.length} video sai cỡ: ${escapeHtml(d.cloud.sizeOff.slice(0, 5).map((p) => p.title || "Video").join(", "))}${d.cloud.sizeOff.length > 5 ? "…" : ""}.` : " Cỡ file đều đúng."}</span></div>` : ""}
    ${lockLine}
    ${probs ? `<div class="vault-chk-probs">${probs}</div>` : `<p class="muted vault-chk-allgood">Không có vấn đề nào trên ổ ${escapeHtml(letter)}.</p>`}`;
}

function renderVaultCheckDialog(m) {
  const r = m.result;
  if (!r) return vDialog(`${vDialogHead("Kết quả Kiểm tra Kho")}<p class="muted">Đang đọc kết quả…</p>`, { cls: "vault-chk-dialog" });
  const drives = r.drives || [];
  const cur = drives.find((d) => d.id === m.tab) || drives.find((d) => vCheckOpen(d)) || drives[0];
  const verb = vs.st && vs.st.hasLock ? "giải mã lại" : "đọc lại";
  const sameDay = new Date(r.at).toDateString() === new Date(r.finishedAt).toDateString();
  const sub = `Bấm lúc ${vHm(r.at)} ${vDayMonth(r.at)}, xong ${vHm(r.finishedAt)}${sameDay ? "" : ` ${vDayMonth(r.finishedAt)}`} · ${verb} từng video trên ${drives.length} ổ và so với mã kiểm tra lúc chuyển vào`;
  const tabs = drives.length > 1
    ? `<div class="vault-chk-tabs" role="tablist">${drives.map((d) => {
        const open = vCheckOpen(d);
        const badge = d.skipped ? `<span class="vault-chk-badge">chưa kiểm tra</span>` : open ? `<span class="vault-chk-badge is-bad">${open} vấn đề</span>` : `<span class="vault-chk-badge is-good">tốt</span>`;
        return `<button type="button" role="tab" class="vault-chk-tab ${d === cur ? "is-on" : ""}" aria-selected="${d === cur}" data-vault="chk-tab" data-id="${escapeAttr(d.id)}">Ổ ${escapeHtml(vLetterOf(d.id) || d.letter)}${badge}</button>`;
      }).join("")}</div>`
    : "";
  return vDialog(`
    ${vDialogHead("Kết quả Kiểm tra Kho", escapeHtml(sub))}
    ${tabs}
    <div class="vault-chk-body">${cur ? renderVaultCheckDrive(cur, m) : ""}</div>
    ${m.error ? `<div class="inline-error">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions vault-chk-foot">
      <span class="muted up-small">Chưa bấm thì không có gì bị sửa hay xoá. Lần sau mở Cài đặt Kho vẫn thấy kết quả này.</span>
      <button type="button" class="btn ghost" data-vault="chk-report">Lưu báo cáo</button>
      <button type="button" class="btn primary" data-vault="modal-close">Đóng</button>
    </div>
  `, { cls: "vault-chk-dialog" });
}

/** Plain text of the result for "Lưu báo cáo". */
function vCheckReport(r) {
  const lines = ["Kết quả Kiểm tra Kho (ViSUBLY)", `Bấm lúc ${vHm(r.at)} ${vDayMonth(r.at)}, xong ${vHm(r.finishedAt)} ${vDayMonth(r.finishedAt)}`, `${r.good}/${r.total} video tốt`, ""];
  for (const d of r.drives || []) {
    const letter = vLetterOf(d.id) || d.letter;
    if (d.skipped) {
      lines.push(`Ổ ${letter}: không thấy lúc kiểm tra, chưa kiểm tra`, "");
      continue;
    }
    lines.push(`Ổ ${letter}${d.primary ? " (Kho chính)" : ""}: ${d.count} video · ${vBytes(d.bytes)} · ${d.good} tốt`);
    for (const p of d.partial || []) lines.push(`  Hỏng một phần: ${p.title} (${p.group || "Ngoài thư mục"}) · ${vChkProblemText(p, letter, vs.st && vs.st.hasLock)}${p.kept ? " · giữ nguyên" : p.done ? ` · ${p.done === "deleted" ? "đã xoá" : "đã thay bằng bản gốc"}` : ""}`);
    for (const p of d.missing || []) lines.push(`  Không thấy file: ${p.title} (${p.group || "Ngoài thư mục"})${p.done ? ` · ${p.done === "removed" ? "đã gỡ khỏi danh sách" : "đã gắn lại file"}` : ""}`);
    if (d.orphans && d.orphans.count) lines.push(`  File thừa: ${d.orphans.count} · ${vBytes(d.orphans.bytes)}`);
    if (d.lock) lines.push(`  Phần khoá: ${(d.lock.sameAs || []).length || d.lock.local ? "khớp bản sao" : "chưa có bản sao khớp"}`);
    lines.push("");
  }
  return lines.join("\r\n");
}

async function vaultCheckAction(action, id) {
  const m = vs.modal && vs.modal.type === "check" ? vs.modal : null;
  const fail = (r) => {
    const msg = (r && r.error && r.error.message) || "Không làm được, thử lại sau.";
    if (m) {
      m.error = msg;
      render();
    } else showToast(msg);
  };
  switch (action) {
    case "chk-start": {
      const r = await vaultApi.checkStart();
      if (!r || !r.ok) return fail(r);
      showToast("Đã thêm “Kiểm tra Kho” vào Tiến trình · chạy nền ở ưu tiên thấp.");
      return render();
    }
    case "chk-open":
      return openVaultCheckResult();
    case "chk-tab":
      if (m) m.tab = id;
      return render();
    case "chk-keep": {
      const r = await vaultApi.checkMark({ id, how: "kept" });
      if (!r || !r.ok) return fail(r);
      if (m && r.result) m.result = r.result;
      return render();
    }
    case "chk-delete":
    case "chk-remove": {
      if (!m) return undefined;
      if (m.confirm[id] !== action) {
        m.confirm[id] = action;
        setTimeout(() => {
          if (m.confirm[id] === action) {
            delete m.confirm[id];
            if (vs.modal === m) render();
          }
        }, 4000);
        return render();
      }
      delete m.confirm[id];
      const del = await vaultApi.deleteItems([id]);
      if (!del || !del.ok) return fail(del);
      if (!del.deleted) return fail({ error: { message: "Video này đang được dùng (đang lấy ra hoặc chuyển sang ổ khác). Thử lại khi việc đó xong." } });
      const r = await vaultApi.checkMark({ id, how: action === "chk-delete" ? "deleted" : "removed" });
      if (r && r.ok && r.result) m.result = r.result;
      if (vaultReady()) loadVaultItems();
      return render();
    }
    case "chk-repair": {
      const r = await vaultApi.checkRepair({ id });
      if (!r || !r.ok) return fail(r);
      return render();
    }
    case "chk-clean": {
      const r = await vaultApi.checkClean({ memberId: id });
      if (!r || !r.ok) return fail(r);
      if (m && r.result) m.result = r.result;
      showToast(r.freed ? `Đã dọn, lấy lại ${vBytes(r.freed)}.` : "Không còn file thừa nào để dọn.");
      return render();
    }
    case "chk-report": {
      if (!m || !m.result) return undefined;
      const r = await vaultApi.checkSaveReport({ text: vCheckReport(m.result) });
      if (r && r.ok && r.saved) showToast("Đã lưu báo cáo.");
      return undefined;
    }
    default:
      return undefined;
  }
}

// ---- Ổ không thấy (1.7.0, bảng M) ---------------------------------------------------------------------------

const V_HIDE_ABSENT_KEY = "visubly.vault.hideAbsent";
const V_BACK_MS = 15000;

function vHideAbsent() {
  if (vs.hideAbsent === undefined) {
    try { vs.hideAbsent = localStorage.getItem(V_HIDE_ABSENT_KEY) === "1"; } catch { vs.hideAbsent = false; }
  }
  return vs.hideAbsent;
}

/** Videos of drives that are not here, as shown: faded, unless "Ẩn video ổ không thấy". */
function vAbsentShown() {
  return vHideAbsent() ? [] : vs.absentItems || [];
}

/** The drive picked in the chips above the list ("" = every drive). Dropped when that drive left the Kho. */
function vDriveFilter() {
  const id = vs.driveFilter || "";
  if (id && !vMembers().some((m) => m.id === id)) vs.driveFilter = "";
  return vs.driveFilter || "";
}

function vMemberLabel(m) {
  const info = ((vMembersUi().drives) || []).find((d) => d.root.toUpperCase() === m.root) || null;
  return (info && info.label) || (info && info.system ? "Ổ hệ thống" : "Ổ dữ liệu");
}

/** A drive came back while the app runs: the mint line "Đã thấy lại ổ F:" for a while. */
function noteVaultDrivesBack(prev, next) {
  const was = new Map(((prev && prev.members) || []).map((m) => [m.id, m.present]));
  const back = ((next && next.members) || []).filter((m) => m.present && was.get(m.id) === false);
  if (!back.length) return;
  vs.drivesBack = back.map((m) => ({ id: m.id, letter: vMemberLetter(m), count: m.count || 0 }));
  clearTimeout(vs.drivesBackTimer);
  vs.drivesBackTimer = setTimeout(() => {
    vs.drivesBack = null;
    if (vaultOnScreen()) render();
  }, V_BACK_MS);
}

function renderVaultAbsentStrips() {
  const away = vMembers().filter((m) => !m.present && m.state === "missing");
  const rows = away.map((m) => {
    const n = (vs.absentItems || []).filter((i) => i.memberId === m.id).length || m.count || 0;
    const letter = vMemberLetter(m);
    const hidden = vHideAbsent();
    const what = n ? ` · ${n} video ${hidden ? "đang ẩn" : "mờ đi, không phát được"}` : "";
    return `
      <div class="vault-absent-strip" role="status">
        ${icon("drive", { size: 18, stroke: 1.9 })}
        <span class="vault-absent-text"><strong>Không thấy ổ ${escapeHtml(letter)} (${escapeHtml(vMemberLabel(m))})${escapeHtml(what)}.</strong> Thường do lỏng dây, ổ tắt nguồn hoặc Windows đổi ký tự ổ. Ổ có lại là xem được ngay, không cần mở lại app.</span>
        ${n ? `<button type="button" class="btn small ghost" data-vault="absent-toggle" aria-pressed="${hidden}">${hidden ? "Hiện video ổ không thấy" : "Ẩn video ổ không thấy"}</button>` : ""}
      </div>`;
  });
  for (const b of vs.drivesBack || []) {
    if (!vMembers().some((m) => m.id === b.id && m.present)) continue;
    rows.push(`
      <div class="vault-absent-strip is-back" role="status">
        ${icon("check", { size: 18, stroke: 2.4 })}
        <span class="vault-absent-text"><strong>Đã thấy lại ổ ${escapeHtml(b.letter)}${b.count ? ` · ${b.count} video xem được` : ""}.</strong> Bản sao phần khoá trên ổ ${escapeHtml(b.letter)} đã cập nhật.</span>
        <button type="button" class="btn icon ghost small" data-vault="absent-back-close" aria-label="Đóng">${icon("x", { size: 14 })}</button>
      </div>`);
  }
  return rows.join("");
}

/** "Tất cả ổ · 238", "E: · 151", "F: · 23 · không thấy" (bảng M): only when the Kho is on several drives. */
function renderVaultDriveFilter() {
  const ms = vMembers();
  if (ms.length < 2) return "";
  const drive = vDriveFilter();
  const count = (id) => (vs.items || []).filter((i) => i.memberId === id).length + (vs.absentItems || []).filter((i) => i.memberId === id).length;
  const total = (vs.items || []).length + (vs.absentItems || []).length;
  const chip = (id, label, extra = "", cls = "") => `<button type="button" class="vault-chip ${cls} ${drive === id ? "is-on" : ""}" data-vault="absent-drive" data-value="${escapeAttr(id)}" aria-pressed="${drive === id}">${extra}${label}</button>`;
  return `
    <div class="vault-chips vault-dfilter" role="group" aria-label="Lọc theo ổ">
      ${chip("", `Tất cả ổ · ${total}`)}
      ${ms.map((m) => chip(m.id, `${escapeHtml(vMemberLetter(m))} · ${count(m.id)}${m.present ? "" : " · không thấy"}`, m.failing ? icon("warn", { size: 13 }) : "", m.present ? (m.failing ? "is-warn" : "") : "is-away")).join("")}
    </div>`;
}

function renderVaultAbsentCard(item, { showGroup = false } = {}) {
  const letter = vLetterOf(item.memberId) || "?";
  const meta = [showGroup ? item.group : "", `Trên ổ ${letter} · không thấy`].filter(Boolean).join(" · ");
  return `
    <article class="vault-card is-absent">
      <button type="button" class="vault-thumb" data-vault="absent-play" data-id="${escapeAttr(item.id)}" data-value="${escapeAttr(letter)}" aria-label="${escapeAttr(`${item.title}: ổ ${letter} không thấy`)}">
        <span class="vault-thumb-empty vault-absent-cover">${icon("drive", { size: 26, stroke: 1.7 })}<span>Ổ ${escapeHtml(letter)} không thấy</span></span>
        ${item.duration ? `<span class="vault-duration mono">${formatClock(item.duration)}</span>` : ""}
      </button>
      <div class="vault-card-body">
        <div class="vault-card-text">
          <strong title="${escapeAttr(item.title)}">${escapeHtml(item.title)}</strong>
          <span class="muted up-small">${escapeHtml(meta)}${item.size ? ` · ${vBytes(item.size)}` : ""}</span>
        </div>
      </div>
    </article>`;
}

function vaultAbsentAction(action, id, value) {
  switch (action) {
    case "absent-play":
      showToast(`Ổ ${value} không thấy: cắm lại ổ là xem được ngay, không cần mở lại app.`);
      return undefined;
    case "absent-toggle":
      vs.hideAbsent = !vHideAbsent();
      try { localStorage.setItem(V_HIDE_ABSENT_KEY, vs.hideAbsent ? "1" : "0"); } catch {}
      return render();
    case "absent-back-close":
      vs.drivesBack = null;
      return render();
    case "absent-drive":
      vs.driveFilter = value || "";
      return render();
    default:
      return undefined;
  }
}

// ---- Chuyển sang ổ khác (1.7.0, bảng O / O2) -----------------------------------------------------------------

const V_MOVE_DRIVE_BPS = 80 * 1024 * 1024; // rough drive-to-drive copy + read back, for the estimate
const V_MOVE_RESERVE = 5 * 1024 ** 3;
// Kept free on the disk of iCloud Drive: 1 GB, 5 GB when it is the Windows drive (main sends it: local.reserve).
const vCloudReserve = (m) => (m && m.local && m.local.reserve) || V_MOVE_RESERVE;
const V_MOVE_RECENT_MS = 8000;

function vMembers() {
  return (vs.st && vs.st.members) || [];
}

/** "Chuyển sang ổ khác" shows when the Kho is open on at least two drives that are here (iCloud counts: GĐ3). */
function vMoveOk() {
  const ms = vMembers();
  return vaultReady() && ms.length > 1 && ms.filter((m) => m.present).length > 1;
}

// ---- Kho trên iCloud GĐ3: "Đẩy lên iCloud" / "Kéo về máy" ----------------------------------------------------
const V_CLOUD_UP_BPS = 3 * 1024 * 1024; // iCloud upload measured 21/12: ~3 MB/s
const V_CLOUD_DOWN_BPS = 13 * 1024 * 1024; // download: 13-18 MB/s (GĐ0)
const V_CLOUD_STAGE = 1.7; // a download holds ~1.7x the video on the iCloud Drive's disk (+ 512 MB)
const vRootOf = (m) => String((m && m.root) || "").slice(0, 2).toUpperCase();

/** The cloud drive of the Kho (here or not), or null. */
function vCloudMember() {
  return vMembers().find((m) => m.cloud) || null;
}

function vIsOnCloud(item) {
  const c = vCloudMember();
  return Boolean(c && item && item.memberId === c.id);
}

/** What moving items to drive d means (bảng O + GĐ3): sizes, room, the iCloud parts. */
function vMovePlan(items, d) {
  const moving = items.filter((i) => !i.absent && i.memberId !== d.id);
  const size = moving.reduce((a, i) => a + (i.size || 0), 0);
  const cloud = vCloudMember();
  if (d.cloud) {
    const disk = vRootOf(d);
    const direct = moving.filter((i) => vRootOf(vMembers().find((m) => m.id === i.memberId)) === disk);
    const copied = moving.filter((i) => !direct.includes(i));
    const biggest = copied.reduce((a, i) => Math.max(a, i.size || 0), 0);
    const room = d.local && d.local.free != null ? d.local.free : null;
    const needRoom = copied.length ? biggest + vCloudReserve(d) : 0;
    // Copies wait for the videos renamed in to go up and free the room; with none of those the room must be there.
    const short = copied.length > 0 && !direct.length && room != null && room < needRoom;
    const copiedSize = copied.reduce((a, i) => a + (i.size || 0), 0);
    return { up: true, moving, size, direct, copied, disk, room, needRoom, short, seconds: size / V_CLOUD_UP_BPS + copiedSize / V_MOVE_DRIVE_BPS };
  }
  const down = cloud ? moving.filter((i) => i.memberId === cloud.id) : [];
  const free = d.free && d.free.free != null ? d.free.free : null;
  const plan = { up: false, moving, size, down, free, short: free != null && free < size + V_MOVE_RESERVE, downShort: false, downNeed: 0, cloudDisk: "", cloudRoom: null, seconds: size / V_MOVE_DRIVE_BPS };
  if (down.length) {
    const biggest = down.reduce((a, i) => Math.max(a, i.size || 0), 0);
    plan.cloudDisk = vRootOf(cloud);
    plan.cloudRoom = cloud.local && cloud.local.free != null ? cloud.local.free : null;
    plan.downNeed = Math.ceil(biggest * V_CLOUD_STAGE) + 512 * 1024 ** 2 + vCloudReserve(cloud) + (vRootOf(d) === plan.cloudDisk ? biggest : 0);
    plan.downShort = plan.cloudRoom != null && plan.cloudRoom < plan.downNeed;
    plan.seconds += down.reduce((a, i) => a + (i.size || 0), 0) / V_CLOUD_DOWN_BPS;
  }
  return plan;
}

/** Menu entries of a folder / a video for iCloud (only with a cloud drive that is here). */
function vCloudMenu(items, kind) {
  const c = vCloudMember();
  if (!c || !c.present || !vaultReady()) return [];
  const usable = items.filter((i) => !i.absent);
  const up = usable.some((i) => i.memberId !== c.id);
  const down = usable.some((i) => i.memberId === c.id);
  const what = kind === "folder" ? "cả thư mục " : "";
  return [
    ...(up ? [[`mvd-up-${kind}`, "cloudUp", `Đẩy ${what}lên ${c.label || "iCloud"}…`]] : []),
    ...(down ? [[`mvd-down-${kind}`, "cloudDown", `Kéo ${what}về máy…`]] : [])
  ];
}

// ---- Kho trên iCloud GĐ4: watching a video that is only on the cloud ------------------------------------------
// Phát downloads the whole video first (iCloud never streams; a % when iCloud's staging copy can be read), then it
// plays. Unless "Giữ trên máy này" is ticked, main frees it again once the player lets it go and nothing read it for a
// minute (VaultSet.settleCloudViews). Closing the dialog ("Tải nền") does not stop the download (vs.cloudFetches):
// the card says it is coming down, a toast says when it is here.
const V_CLOUD_TICK_MS = 1000;
let vCloudTimer = 0;

/** "only" (only on the cloud) | "down" (coming down) | "kept" (pinned here) | "here" (here for now) | "". */
function vCloudState(item) {
  if (!item || !item.cloud) return "";
  if (vs.cloudFetches.has(item.id) || item.cloud.downloading) return "down";
  if (item.cloud.only !== false) return "only";
  return item.cloud.kept ? "kept" : "here";
}

function renderVaultCloudBadge(item) {
  const c = item.cloud;
  if (!c) return "";
  if (c.uploading) return `<span class="vault-badge is-moving" title="${escapeAttr(`Đang tải lên ${c.provider}: bản trên ổ cũ được xoá khi ${c.provider} nhận đủ`)}">${icon("cloudUp", { size: 12, stroke: 2.4 })}Đang tải lên</span>`;
  const st = vCloudState(item);
  // A pull ("Kéo về") shows its own badge (renderVaultMoveBadge).
  if (st === "down") return vMoveStateOf(item.id) ? "" : `<span class="vault-badge is-moving" title="${escapeAttr(`Đang tải về từ ${c.provider}`)}">${vSpin()}Đang tải về</span>`;
  const title = st === "only" ? `Chỉ có trên ${c.provider}: bấm để tải về và xem`
    : st === "kept" ? `Trên ${c.provider}, giữ trên máy này`
      : `Trên ${c.provider}, đang có trên máy này: tự giải phóng sau khi xem`;
  return `<span class="vault-badge ${st === "only" ? "is-cloud" : st === "kept" ? "is-cloud-kept" : ""}" title="${escapeAttr(title)}">${icon(st === "only" ? "cloud" : st === "kept" ? "check" : "cloudDown", { size: 12, stroke: 2.4 })}</span>`;
}

/** Menu ⋯ of a video on the cloud drive: download it to keep, keep it, free it, or stop its download. */
function vCloudWatchMenu(item) {
  const c = vCloudMember();
  if (!c || !c.present || !vaultReady() || !item || item.absent || !item.cloud || item.memberId !== c.id) return [];
  const st = vCloudState(item);
  if (st === "down") return vs.cloudFetches.has(item.id) ? [["vcloud-cancel", "x", "Huỷ tải về máy này"]] : [];
  if (st === "only") return [["vcloud-fetch", "download", "Tải về và giữ trên máy này"]];
  if (item.cloud.uploading) return [];
  return [
    ...(st === "here" ? [["vcloud-keep", "check", "Giữ trên máy này"]] : []),
    ["vcloud-free", "cloud", "Giải phóng trên máy này"]
  ];
}

/** The video came down (or was here already): the card and Phát know at once, before the list is read again. */
function vCloudMarkHere(id, kept) {
  const item = findVaultItem(id);
  if (item && item.cloud) item.cloud = { ...item.cloud, only: false, downloading: false, kept: Boolean(kept) || Boolean(item.cloud.kept) };
}

async function openVaultCloudPlay(item, { play = true } = {}) {
  stopVaultPreview();
  const running = vs.cloudFetches.get(item.id);
  const provider = (item.cloud && item.cloud.provider) || "iCloud Drive";
  vs.modal = {
    type: "cloud-play", needsOpen: true, id: item.id, title: item.title, provider, info: null, reading: !running,
    keep: running ? running.keep : false, play, phase: running ? "downloading" : "ask", startedAt: running ? running.startedAt : 0,
    error: "", cancelling: false, bytes: null, total: item.size || 0
  };
  if (running) {
    running.play = play;
    render();
    return vCloudTick();
  }
  render();
  const r = await vaultApi.cloudInfo(item.id).catch(() => null);
  const m = vs.modal;
  if (!m || m.type !== "cloud-play" || m.id !== item.id) return undefined;
  m.reading = false;
  if (!r || !r.ok) {
    Object.assign(m, { phase: "error", error: vError(r, `Không đọc được trạng thái của video trên ${provider}.`) });
    return render();
  }
  m.info = r.info;
  if (r.info.size) m.total = r.info.size;
  if (r.info.here) {
    vs.modal = null;
    vCloudMarkHere(item.id, r.info.kept);
    render();
    return play ? vaultPlay(item.id) : undefined;
  }
  if (r.info.downloading) return vCloudStart(m); // coming down already ("Kéo về", "Tải về máy này"): wait for it
  return render();
}

/** Starts (or joins) the download of job.id; job: the dialog's state, or { id, title, keep, play } from the menu. */
async function vCloudStart(job) {
  const id = job.id;
  const run = { id, title: job.title, keep: Boolean(job.keep), play: Boolean(job.play), startedAt: Date.now() };
  vs.cloudFetches.set(id, run);
  Object.assign(job, { phase: "downloading", startedAt: run.startedAt, error: "", cancelling: false, bytes: null });
  vCloudTicker();
  render();
  const r = await vaultApi.cloudFetch(id, run.keep).catch((error) => ({ ok: false, error: { code: "failed", message: error.message } }));
  const mine = vs.cloudFetches.get(id) === run;
  if (mine) vs.cloudFetches.delete(id);
  vCloudTicker();
  // Locked meanwhile (onVaultLocked forgot it): no title on the screen, the card shows it next time.
  if (!mine || !vs.st || (vs.st.hasLock && vs.st.locked)) return undefined;
  const open = vs.modal && vs.modal.type === "cloud-play" && vs.modal.id === id ? vs.modal : null;
  const provider = (open && open.provider) || "iCloud Drive";
  if (r && r.ok) {
    vCloudMarkHere(id, run.keep || r.kept);
    if (open) {
      vs.modal = null;
      render();
      return run.play ? vaultPlay(id) : showToast(`Đã tải xong “${run.title}”: giữ trên máy này.`);
    }
    showToast(run.keep ? `Đã tải xong “${run.title}”: giữ trên máy này.` : `Đã tải xong “${run.title}”: bấm vào video để xem.`);
    return render();
  }
  if (r && r.error && r.error.code === "cancelled") {
    if (open) vs.modal = null;
    return render();
  }
  if (open) {
    Object.assign(open, { phase: "error", error: vError(r, `Không tải được video từ ${provider}.`), cancelling: false });
    return render();
  }
  showToast(vError(r, `Không tải được “${run.title}” từ ${provider}.`));
  return render();
}

/** One timer while something comes down: the % of the dialog on screen, written in place. */
function vCloudTicker() {
  const need = vs.cloudFetches.size > 0;
  if (need && !vCloudTimer) vCloudTimer = setInterval(vCloudTick, V_CLOUD_TICK_MS);
  if (!need && vCloudTimer) {
    clearInterval(vCloudTimer);
    vCloudTimer = 0;
  }
}

async function vCloudTick() {
  const m = vs.modal && vs.modal.type === "cloud-play" && vs.modal.phase === "downloading" ? vs.modal : null;
  if (!m) return;
  const p = await vaultApi.cloudProgress(m.id).catch(() => null);
  if (vs.modal !== m) return;
  if (p && p.ok) {
    m.bytes = p.bytes;
    if (p.total) m.total = p.total;
  }
  // In place: a render per second would redraw the screen behind the dialog.
  const pct = vCloudPct(m);
  const bar = document.querySelector("[data-vcloud-bar]");
  const text = document.querySelector("[data-vcloud-text]");
  if (bar) {
    bar.classList.toggle("is-indeterminate", pct == null);
    if (bar.firstElementChild) bar.firstElementChild.style.width = pct == null ? "" : `${pct}%`;
  }
  if (text) text.textContent = vCloudLine(m);
}

// 99 at most: all of it in iCloud's copy, it still takes a few seconds to be put in place (~6 s for 40 MB, 21/12).
function vCloudPct(m) {
  return m.bytes != null && m.total > 0 ? Math.min(99, Math.floor((m.bytes / m.total) * 100)) : null;
}

/** "khoảng 3 phút" / "dưới 1 phút". */
function vCloudEta(m) {
  const info = m.info || {};
  const eta = vDuration(info.estimateSec || (m.total ? Math.ceil(m.total / V_CLOUD_DOWN_BPS) + 2 : 0)) || "dưới 1 phút";
  return eta.startsWith("dưới") ? eta : `khoảng ${eta}`;
}

function vCloudLine(m) {
  const pct = vCloudPct(m);
  // Right after a cancelled download iCloud waits ~2 min before it sends anything (measured 21/12, any pin state).
  if (pct == null && Date.now() - m.startedAt > 20000) return `${vWaited(m.startedAt).replace(/^đ/, "Đ")} · chưa thấy iCloud gửi dữ liệu về (ngay sau một lần huỷ, iCloud có thể chờ khoảng 2 phút)`;
  if (pct == null) return `${vWaited(m.startedAt).replace(/^đ/, "Đ")} · ước tính ${vCloudEta(m)}`;
  return `${vBytes(m.bytes)} / ${vBytes(m.total)} · ${pct} % · ${vWaited(m.startedAt)}`;
}

function renderVaultCloudPlayDialog(m) {
  const info = m.info || {};
  const provider = escapeHtml(m.provider);
  const drive = escapeHtml(info.drive || "");
  const noSpace = info.enoughSpace === false;
  let body;
  if (m.reading) {
    body = `<p class="muted vault-cloud-wait"><span class="spinner" aria-hidden="true"></span>Đang xem video đã có trên máy chưa…</p>`;
  } else if (m.phase === "downloading") {
    const pct = vCloudPct(m);
    body = `
      <div class="vault-cloud-progress" role="status">
        <div class="up-bar vault-cloud-bar ${pct == null ? "is-indeterminate" : ""}" data-vcloud-bar><span style="${pct == null ? "" : `width:${pct}%`}"></span></div>
        <span class="muted up-small mono" data-vcloud-text>${escapeHtml(vCloudLine(m))}</span>
      </div>
      <p class="muted up-small">${m.cancelling ? "Đang huỷ…" : m.play ? `Tải xong, video tự phát (${provider} không cho xem khi đang tải).` : "Tải xong, video được giữ trên máy này."} Đóng hộp này thì video vẫn tải tiếp.</p>`;
  } else {
    body = `
      <p>Muốn xem, ViSUBLY tải cả video về máy trước (${escapeHtml(vCloudEta(m))}): ${provider} không cho xem khi đang tải. Video vẫn mã hoá như trên ổ.</p>
      ${noSpace
        ? `<div class="note is-danger" role="alert"><strong>Ổ ${drive} không đủ chỗ.</strong> Còn ${vBytes(info.free)} trống, cần khoảng ${vBytes(info.need)} trong lúc tải (${provider} giữ thêm một bản tạm). Dọn bớt ổ ${drive} rồi thử lại.</div>`
        : info.free != null ? `<p class="muted up-small">Ổ ${drive} còn ${vBytes(info.free)} trống · cần khoảng ${vBytes(info.need)} trong lúc tải · video ${vBytes(m.total)}.</p>` : ""}
      <label class="vault-check-row"><input type="checkbox" data-vault-cloudkeep ${m.keep ? "checked" : ""}><span><strong>Giữ trên máy này</strong><span class="muted up-small">Không tự giải phóng sau khi xem. Bỏ chọn thì xem xong, video lại chỉ có trên ${provider} và ${drive ? `ổ ${drive} lấy lại chỗ` : "máy lấy lại chỗ"}.</span></span></label>
      ${m.phase === "error" ? `<div class="inline-error" role="alert">${escapeHtml(m.error)}</div>` : ""}`;
  }
  const actions = m.reading
    ? `<button type="button" class="btn ghost" data-vault="modal-close">Đóng</button>`
    : m.phase === "downloading"
      ? `<button type="button" class="btn ghost" data-vault="vcloud-cancel" data-id="${escapeAttr(m.id)}" ${m.cancelling ? "disabled" : ""}>Huỷ tải</button>
        <button type="button" class="btn secondary" data-vault="vcloud-hide">Tải nền</button>`
      : `<button type="button" class="btn ghost" data-vault="modal-close">Bỏ qua</button>
        <button type="button" class="btn primary" data-vault="vcloud-start" ${noSpace ? "disabled" : ""}>${icon("download", { size: 16 })}<span>${m.phase === "error" ? "Thử lại" : m.play ? "Tải về và xem" : "Tải về"}</span></button>`;
  return vDialog(`
    ${vDialogHead(`Video này đang ở trên ${provider}`, escapeHtml(m.title))}
    ${body}
    <div class="up-dialog-actions">${actions}</div>
  `, { narrow: true, cls: "vault-cloud-dialog" });
}

// ---- Kho trên iCloud GĐ5: videos in the clear in iCloud Drive brought into the Kho there ------------------------

/** "Đưa video từ iCloud vào Kho…": a folder of iCloud Drive (its names, sizes and states only: nothing is read). */
async function openVaultCloudImport() {
  const r = await vaultApi.pickCloudFolder().catch(() => null);
  if (!r || !r.ok) return showToast(vError(r, "Không chọn được thư mục."));
  if (r.canceled) return undefined;
  vs.modal = { type: "cloud-import", reading: true, dir: r.dir, format: "keep", deleteOriginal: true, group: "", plan: null, error: "", busy: false };
  render();
  const p = await vaultApi.cloudImportPlan(r.dir).catch(() => null);
  const m = vs.modal;
  if (!m || m.type !== "cloud-import" || m.dir !== r.dir) return undefined;
  m.reading = false;
  if (!p || !p.ok) {
    m.error = vError(p, "Không đọc được thư mục này.");
    return render();
  }
  m.plan = p;
  m.group = p.name;
  return render();
}

/** What the folder means on the disk of iCloud Drive: each video passes there alone (download, then encrypted). */
function vCloudImportEstimate(m) {
  const p = m.plan;
  const reserve = p.reserve || 1024 ** 3;
  const out = (s) => (m.format === "keep" ? s : Math.round(s * 0.6));
  const need = (f) => (f.only ? Math.max(Math.ceil(f.size * V_CLOUD_STAGE) + 512 * 1024 ** 2, f.size + out(f.size)) : out(f.size)) + reserve;
  const fits = p.free == null ? p.files : p.files.filter((f) => need(f) <= p.free);
  const tooBig = p.files.filter((f) => !fits.includes(f));
  const sum = (list, fn) => list.reduce((a, f) => a + fn(f), 0);
  const size = sum(fits, (f) => f.size);
  const only = fits.filter((f) => f.only);
  // Downloads and encryption go one video at a time; iCloud uploads meanwhile (~3 MB/s): the slower of the two.
  const seconds = Math.max(sum(only, (f) => f.size) / V_CLOUD_DOWN_BPS, sum(fits, (f) => out(f.size)) / V_CLOUD_UP_BPS);
  const groups = new Map();
  for (const f of fits) {
    const g = vCloudImportGroup(m, f);
    groups.set(g, (groups.get(g) || 0) + 1);
  }
  return { fits, tooBig, size, only: only.length, seconds, groups, biggestNeed: tooBig.reduce((a, f) => Math.max(a, need(f)), 0), outSize: sum(fits, (f) => out(f.size)) };
}

/** Its folder in the Kho: the name given, then its subfolders as they are in iCloud Drive ("Phim › Phần 2"). */
function vCloudImportGroup(m, f) {
  const base = String(m.group || "").trim() || m.plan.name;
  return f.sub ? `${base} › ${f.sub}` : base;
}

function renderVaultCloudImportDialog(m) {
  const p = m.plan;
  const provider = escapeHtml((p && p.provider) || "iCloud Drive");
  if (m.reading || !p) {
    return vDialog(`
      ${vDialogHead(`Đưa video từ ${provider} vào Kho`)}
      ${m.error ? `<div class="inline-error" role="alert">${escapeHtml(m.error)}</div>` : `<p class="muted vault-cloud-wait"><span class="spinner" aria-hidden="true"></span>Đang xem thư mục có những video nào…</p>`}
      <div class="up-dialog-actions"><button type="button" class="btn ghost" data-vault="modal-close">Đóng</button></div>
    `, { narrow: true, cls: "vault-cloud-dialog" });
  }
  const e = vCloudImportEstimate(m);
  const drive = escapeHtml(p.drive || "");
  const encoders = vs.encoders;
  const fmtOk = (k) => k === "keep" || (Boolean(encoders && encoders[k]) && vaultCanPlay(k));
  const groupList = [...e.groups.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true, sensitivity: "base" }));
  const groupsText = groupList.slice(0, 6).map(([g, n]) => `${g} (${n})`).join(" · ") + (groupList.length > 6 ? ` · và ${groupList.length - 6} thư mục nữa` : "");
  const none = !e.fits.length;
  return vDialog(`
    ${vDialogHead(`Đưa video từ ${provider} vào Kho`, escapeHtml(p.name))}
    <p>${p.files.length ? `<strong>${p.files.length} video</strong> · ${vBytes(p.files.reduce((a, f) => a + f.size, 0))}${e.only ? ` · ${e.only} video chỉ có trên ${provider}` : ""}` : "Thư mục này không có video nào."}${p.truncated ? " · chỉ lấy 1000 video đầu" : ""}</p>
    <p class="muted up-small">Từng video một: tải về ổ ${drive}, mã hoá, rồi lên lại ${provider} vào Kho ở đó. Trên mây chỉ còn bản đã mã hoá, xếp như ở đây; máy này không giữ lại bản nào.</p>
    <label class="vault-field"><span>Thư mục trong Kho</span><input type="text" class="input" data-vault-cloudimp-group value="${escapeAttr(m.group)}" maxlength="150" placeholder="${escapeAttr(p.name)}"></label>
    ${groupList.length > 1 ? `<p class="muted up-small">Thư mục con giữ nguyên: ${escapeHtml(groupsText)}</p>` : ""}
    <label class="vault-field"><span>Định dạng</span><select class="input" data-vault-cloudimp-format>
      ${["keep", "hevc", "av1"].map((k) => `<option value="${k}" ${m.format === k ? "selected" : ""} ${fmtOk(k) ? "" : "disabled"}>${escapeHtml(V_FORMATS[k].name)}${k === "keep" ? " · nhanh nhất" : fmtOk(k) ? " · nhỏ hơn, nén lâu" : " · máy này không dùng được"}</option>`).join("")}
    </select></label>
    <label class="vault-check-row"><input type="checkbox" data-vault-cloudimp-delete ${m.deleteOriginal ? "checked" : ""}><span><strong>Xoá bản gốc trên ${provider} sau khi bản mã hoá đã lên</strong><span class="muted up-small">Xoá ngay trong ${provider}, không qua Thùng rác của Windows (nó sẽ giữ một bản chưa mã hoá trên máy). Apple giữ bản gốc trong “Đã xoá gần đây” trên iCloud.com 30 ngày. Bỏ chọn thì bản gốc ở lại, chỉ trên mây.</span></span></label>
    ${p.free != null ? `<p class="muted up-small">Ổ ${drive} còn ${vBytes(p.free)} trống: mỗi video cần chỗ gấp khoảng 2 lần cỡ của nó trong lúc đi qua (luôn chừa ${vBytes(p.reserve)} dự phòng). Khi ổ đầy, việc tự chờ ${provider} tải lên xong bớt rồi đi tiếp.</p>` : ""}
    ${e.tooBig.length ? `<div class="up-warn is-over" role="alert">${icon("warn", { size: 16 })}<span>${e.tooBig.length} video quá lớn để đi qua ổ ${drive} lúc này (video lớn nhất cần khoảng ${vBytes(e.biggestNeed)} trống) nên được để lại. Dọn bớt ổ ${drive} rồi chọn lại thư mục này để đưa nốt.</span></div>` : ""}
    ${e.fits.length ? `<p class="muted up-small">Đưa vào: ${e.fits.length} video · ${vBytes(e.size)} · ${e.seconds < 60 ? "dưới 1 phút" : `khoảng ${escapeHtml(vDuration(e.seconds))}`}${m.format !== "keep" ? " cộng thời gian nén" : ""} (${provider} tải lên khoảng 3 MB/s). Cứ để ViSUBLY mở; tắt app thì lần mở sau làm tiếp.</p>` : ""}
    <p class="muted up-small">Gói ${provider} cần thêm chỗ bằng các bản mã hoá (khoảng ${vBytes(e.outSize)}) cho tới khi bản gốc được xoá; bản gốc trong “Đã xoá gần đây” có thể vẫn chiếm chỗ tới khi xoá hẳn trên iCloud.com.</p>
    ${m.error ? `<div class="inline-error" role="alert">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions">
      <button type="button" class="btn ghost" data-vault="modal-close">Huỷ</button>
      <button type="button" class="btn primary" data-vault="vcloud-import-go" ${none || m.busy ? "disabled" : ""}>${icon("cloud", { size: 16 })}<span>${m.busy ? "Đang xếp hàng…" : `Đưa ${e.fits.length} video vào Kho`}</span></button>
    </div>
  `, { cls: "vault-cloud-dialog" });
}

async function submitVaultCloudImport() {
  const m = vs.modal;
  if (!m || m.type !== "cloud-import" || !m.plan || m.busy) return undefined;
  const typed = document.querySelector("[data-vault-cloudimp-group]");
  if (typed) m.group = typed.value;
  const e = vCloudImportEstimate(m);
  if (!e.fits.length) return undefined;
  m.busy = true;
  m.error = "";
  render();
  const files = e.fits.map((f) => ({ path: f.path, size: f.size, title: f.title, group: vCloudImportGroup(m, f), subtitles: f.subtitles || [] }));
  const r = await vaultApi.cloudImport({ files, deleteOriginal: m.deleteOriginal, format: m.format }).catch(() => null);
  if (vs.modal !== m) return undefined;
  m.busy = false;
  if (!r || !r.ok) {
    m.error = vError(r, "Không bắt đầu được.");
    return render();
  }
  vs.modal = null;
  if (state.screen !== "vault-jobs") setScreen("vault-jobs");
  else render();
  return showToast(`Đã xếp ${files.length} video vào hàng chờ: từng video tải về, mã hoá rồi lên lại ${m.plan.provider}.`);
}

async function vaultCloudAction(action, id) {
  const m = vs.modal && vs.modal.type === "cloud-play" ? vs.modal : null;
  const itemId = id || (m && m.id) || "";
  const item = findVaultItem(itemId);
  const provider = (item && item.cloud && item.cloud.provider) || (m && m.provider) || "iCloud Drive";
  switch (action) {
    case "vcloud-import":
      return openVaultCloudImport();
    case "vcloud-import-go":
      return submitVaultCloudImport();
    case "vcloud-start":
      if (!m || m.reading || m.phase === "downloading") return undefined;
      return vCloudStart(m);
    case "vcloud-hide":
      vs.modal = null;
      return render();
    case "vcloud-cancel": {
      if (m && m.id === itemId) {
        m.cancelling = true;
        render();
      }
      // vCloudStart ends it when main says the download stopped.
      await vaultApi.cloudCancel(itemId).catch(() => null);
      return undefined;
    }
    case "vcloud-fetch":
      if (!item || vs.cloudFetches.has(itemId)) return undefined;
      showToast(`Đang tải “${item.title}” về máy này. Xong sẽ báo.`);
      return vCloudStart({ id: itemId, title: item.title, keep: true, play: false });
    case "vcloud-keep":
    case "vcloud-free": {
      if (!item) return undefined;
      const keep = action === "vcloud-keep";
      const r = await vaultApi.cloudKeep(itemId, keep).catch(() => null);
      if (!r || !r.ok) return showToast(vError(r, keep ? "Không giữ được video trên máy này." : "Không giải phóng được video."));
      if (item.cloud) item.cloud = { ...item.cloud, only: !keep, kept: keep };
      showToast(keep ? `Đã giữ “${item.title}” trên máy này: ${provider} không tự giải phóng nó.` : `Đã giải phóng “${item.title}”: video chỉ còn trên ${provider}, máy này lấy lại ${vBytes(item.size)}.`);
      return render();
    }
    default:
      return undefined;
  }
}

function vLetterOf(memberId) {
  const m = vMembers().find((x) => x.id === memberId);
  return m ? vMemberLetter(m) : "";
}

function vLetters(ids) {
  const list = [...new Set(ids.map((id) => vLetterOf(id)).filter(Boolean))];
  return list.length > 1 ? `${list.slice(0, -1).join(", ")} và ${list[list.length - 1]}` : list[0] || "";
}

function vMemberName(m) {
  const info = ((vMembersUi().drives) || []).find((d) => d.root.toUpperCase() === m.root) || null;
  return m.primary ? "Kho chính" : (info && info.label) || (info && info.system ? "Ổ hệ thống" : "Ổ dữ liệu");
}

function vMoveJobs() {
  return vs.jobs.filter((j) => j.type === "move-drive");
}

/** The move (running, or ended a moment ago) that has this video. */
function vMoveStateOf(itemId) {
  for (const j of vMoveJobs()) {
    const recent = V_ACTIVE.has(j.status) || Date.now() - (j.finishedAt || 0) < 5 * 60 * 1000;
    if (!recent) continue;
    const it = (j.items || []).find((x) => x.id === itemId);
    if (it) return { job: j, it };
  }
  return null;
}

/** The target drive letter of a move: today's letter, or the one saved when it started. */
function vMoveTo(j) {
  return vLetterOf(j.options.to) || j.options.toLetter || "";
}

/** The drive a video moves from: today's letter, or the one saved when the move started (the drive may be gone after "Gộp vào ổ khác rồi gỡ"). */
function vItFrom(it) {
  return vLetterOf(it.from) || it.fromLetter || "";
}

function vMoveFromLetters(j) {
  const list = [...new Set((j.items || []).map(vItFrom).filter(Boolean))];
  return (list.length > 1 ? `${list.slice(0, -1).join(", ")} và ${list[list.length - 1]}` : list[0]) || "cũ";
}

function vMoveItemPct(j, it) {
  if (it.st !== "copy" || !it.size) return it.pct || 0;
  return Math.max(0, Math.min(100, Math.round(((j.bytesDone - (it.startBytes || 0)) / it.size) * 100)));
}

/** "đã chờ 3:20" since a moment (uploads and downloads of iCloud have no %). */
function vWaited(at) {
  const sec = Math.max(0, Math.round((Date.now() - (at || Date.now())) / 1000));
  return `đã chờ ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

function vMoveItemText(j, it) {
  const from = vItFrom(it) || "ổ cũ";
  const cloud = vCloudMember();
  const provider = (cloud && cloud.cloud && cloud.cloud.provider) || "iCloud";
  switch (it.st) {
    case "done":
      if (it.skipped) return "đã ở ổ này";
      if (j.options.cloud === "up") return `đã lên ${provider} · ${vBytes(it.size)}`;
      return `${it.how === "down" ? "đã kéo về" : "đã chuyển"} · ${vBytes(it.size)}`;
    case "copy": return `đang chép ${vMoveItemPct(j, it)} %${j.speed > 0 ? ` · ${vBytes(j.speed)}/s` : ""}`;
    case "verify": return "đang kiểm tra";
    case "move": return `đang đưa vào ${provider}`;
    case "upload": return `đang tải lên ${provider} · ${vWaited(it.upAt)}`;
    case "download": return `đang tải về từ ${provider} · ${it.downPct != null ? `${it.downPct} % · ` : ""}${vWaited(it.downAt)}`;
    case "delete": return `đang xoá bản trên ${from}`;
    case "error": return j.options.cloud ? `${it.err || "không chuyển được"} · vẫn ở ${from}` : `đọc lỗi · vẫn ở ${from}`;
    default: return vaultJobPaused(j) ? "tạm dừng" : `chờ${it.size ? ` · ${vBytes(it.size)}` : ""}`;
  }
}

function vMoveRunLine(j) {
  const eta = vaultJobEtaText(j);
  return `${j.doneCount || 0}/${j.count || 0} video · ${vBytes(j.movedBytes || 0)} / ${vBytes(j.size || 0)}${eta ? ` · ${eta}` : ""}`;
}

function vMoveNowLine(j) {
  const items = j.items || [];
  const i = items.findIndex((it) => ["copy", "verify", "delete", "move", "download"].includes(it.st));
  if (i < 0) {
    const ups = items.filter((it) => it.st === "upload");
    return ups.length ? `Đang chờ iCloud tải lên ${ups.length} video · ${vWaited(Math.min(...ups.map((it) => it.upAt || Date.now())))}` : "";
  }
  const it = items[i];
  const next = items.slice(i + 1).find((x) => x.st === "wait");
  const what = it.st === "copy" ? "Đang chép" : it.st === "verify" ? "Đang kiểm tra" : it.st === "move" ? "Đang đưa vào iCloud" : it.st === "download" ? "Đang tải về từ iCloud" : "Đang xoá bản cũ";
  const pct = it.st === "copy" ? vMoveItemPct(j, it) : it.st === "download" && it.downPct != null ? it.downPct : null;
  return `${what}: <strong>${escapeHtml(it.title)}</strong>${pct != null ? ` · ${pct} %` : ""}${next ? ` · tiếp theo: ${escapeHtml(next.title)}` : ""}`;
}

/** The move of a folder (running, or ended a moment ago): the pill and thin bar on its row (bảng O2). */
function vMoveForGroup(name) {
  const ids = new Set(vaultGroupItems(name).map((i) => i.id));
  if (!ids.size) return null;
  let best = null;
  for (const j of vMoveJobs()) {
    const mine = (j.items || []).filter((it) => ids.has(it.id));
    if (!mine.length) continue;
    const active = V_ACTIVE.has(j.status);
    const keep = j.failedCount ? 60000 : V_MOVE_RECENT_MS;
    if (!active && !(j.status === "done" && Date.now() - (j.finishedAt || 0) < keep)) continue;
    if (!best || active) best = { job: j, done: mine.filter((it) => it.st === "done").length, total: mine.length, failed: mine.filter((it) => it.st === "error").length, active, keep };
  }
  if (best && !best.active && !vs.moveRerender) {
    vs.moveRerender = setTimeout(() => { vs.moveRerender = null; if (vaultOnScreen()) render(); }, best.keep + 200);
  }
  return best;
}

function renderVaultMovePill(name) {
  const mv = vMoveForGroup(name);
  if (!mv) return "";
  const to = vMoveTo(mv.job);
  if (mv.active) return `<button type="button" class="vault-mv-pill" data-vault="mvd-open" data-id="${escapeAttr(mv.job.id)}" title="Mở lại hộp Chuyển sang ổ khác">${vSpin()}Đang chuyển sang ${escapeHtml(to)} · ${mv.done}/${mv.total}</button>`;
  if (mv.failed) return `<span class="vault-mv-pill is-warn">Đã chuyển ${mv.done}/${mv.total} · ${mv.failed} video vẫn ở ổ ${escapeHtml(vMoveFromLetters(mv.job))}</span>`;
  return `<span class="vault-mv-pill is-ok">Đã chuyển sang ${escapeHtml(to)}</span>`;
}

/** A move spinner. Each item step of a move redraws the screen; syncVaultSpinners() then sets the phase of the fresh
 *  ones from the clock, so they keep turning smoothly instead of jumping back to the top. */
function vSpin() {
  return `<span class="vault-mv-spin" aria-hidden="true"></span>`;
}

function syncVaultSpinners() {
  const fresh = document.querySelectorAll(".vault-mv-spin:not([data-spin])");
  if (!fresh.length) return;
  const delay = `-${Math.round(performance.now() % V_SPIN_MS)}ms`;
  fresh.forEach((el) => {
    el.dataset.spin = "1";
    el.style.animationDelay = delay;
  });
}

function renderVaultMoveBar(name) {
  const mv = vMoveForGroup(name);
  if (!mv || !mv.active) return "";
  return `<div class="vault-mv-bar" aria-hidden="true"><span data-mv-gbar="${escapeAttr(mv.job.id)}" style="width:${Math.min(100, mv.job.percent || 0).toFixed(1)}%"></span></div>`;
}

function renderVaultMoveBadge(item) {
  const mv = vMoveStateOf(item.id);
  if (!mv) return "";
  if (["copy", "verify", "delete", "move"].includes(mv.it.st)) return `<span class="vault-badge is-moving">${vSpin()}Đang chuyển</span>`;
  if (mv.it.st === "download") return `<span class="vault-badge is-moving">${vSpin()}Đang tải về</span>`;
  if (mv.it.st === "error") return `<span class="vault-badge is-warn-badge">${mv.job.options.cloud ? "Không chuyển được" : "Đọc lỗi"} · vẫn ở ${escapeHtml(vItFrom(mv.it) || "ổ cũ")}</span>`;
  return "";
}

function openVaultDriveMove(ids, { kind = "sel", name = "", group = null, from = "", to = "" } = {}) {
  const list = ids.filter((id) => findVaultItem(id));
  if (!list.length) return render();
  hideVaultMoveToast();
  const items = list.map(findVaultItem);
  // A drive to suggest: the one asked for ("Đẩy lên iCloud"), else the Kho chính or the roomiest drive (never iCloud).
  const ms = vMembers().filter((m) => m.present && !m.failing && !m.cloud);
  const away = (m) => items.filter((i) => i.memberId !== m.id).length;
  const primary = ms.find((m) => m.primary && away(m) === items.length);
  const roomy = ms.filter((m) => away(m) > 0).sort((a, b) => ((b.free && b.free.free) || 0) - ((a.free && a.free.free) || 0))[0];
  vs.modal = { type: "drive-move", needsOpen: true, ids: list, kind, name, group, to: to || (primary || roomy || {}).id || "", phase: "pick", jobId: "", busy: false, error: "", from };
  return render();
}

function vMoveSrcLine(m) {
  const items = m.ids.map(findVaultItem).filter(Boolean);
  const size = items.reduce((a, i) => a + (i.size || 0), 0);
  const at = vLetters(items.map((i) => i.memberId));
  const where = at ? ` · đang ở ổ ${at}` : "";
  if (m.kind === "folder") return `Thư mục ${m.name} · ${items.length} video · ${vBytes(size)}${where}`;
  if (m.kind === "drive" || m.kind === "merge") return `Kho trên ổ ${vLetterOf(m.from)} · ${items.length} video · ${vBytes(size)}${m.kind === "merge" ? " · chuyển xong thì gỡ Kho khỏi ổ này" : ""}`;
  if (m.kind === "video" && items[0]) return `${items[0].title} · ${items[0].group || "Video lẻ"} · ${vBytes(size)}${where}`;
  const groups = [...new Set(items.map((i) => i.group || ""))];
  return `${items.length} video đã chọn${groups.length === 1 && groups[0] ? ` · ${groups[0]}` : ""} · ${vBytes(size)}${where}`;
}

function vMovePhase(m) {
  if (m.phase !== "run") return m.phase;
  const j = vs.jobs.find((x) => x.id === m.jobId);
  if (!j) return "run";
  if (j.status === "done") return "done";
  if (j.status === "cancelled" || j.status === "error") return "halt";
  return "run";
}

/** The line under a drive of the pick dialog, and whether it can be picked (GĐ3: iCloud, and videos coming down). */
function vMovePickRow(items, d) {
  const plan = vMovePlan(items, d);
  const here = plan.moving.length === 0;
  const already = items.length - plan.moving.length;
  if (here) return { plan, off: true, warn: false, note: d.cloud ? `Đã ở ${d.cloud.provider}` : "Đang ở ổ này" };
  if (!d.present) return { plan, off: true, warn: false, note: d.cloud ? `Không thấy thư mục Kho trong ${d.cloud.provider}` : "Không thấy ổ này" };
  if (d.cloud) {
    const parts = [];
    if (plan.direct.length) parts.push(`${plan.direct.length} video trên ổ ${plan.disk} chuyển thẳng, không tốn chỗ`);
    if (plan.copied.length) parts.push(`${plan.copied.length} video chép tạm qua ổ ${plan.disk} (cần ${vBytes(plan.needRoom)} trống, gồm ${vBytes(vCloudReserve(d))} dự phòng; còn ${plan.room != null ? vBytes(plan.room) : "?"})`);
    parts.push(`tải lên khoảng ${vDuration(plan.size / V_CLOUD_UP_BPS)}`);
    if (already) parts.push(`${already} video đã ở đó`);
    if (plan.short) return { plan, off: true, warn: true, note: `Thiếu chỗ tạm trên ổ ${plan.disk}: cần ${vBytes(plan.needRoom)}, còn ${vBytes(plan.room)}` };
    return { plan, off: false, warn: plan.copied.length > 0 && plan.room != null && plan.room < plan.needRoom, note: parts.join(" · ") };
  }
  if (d.failing) return { plan, off: true, warn: true, note: "Windows báo ổ này sắp hỏng: không nhận video mới" };
  if (plan.short) return { plan, off: true, warn: true, note: `Thiếu chỗ: cần ${vBytes(plan.size + V_MOVE_RESERVE)} (gồm 5 GB dự phòng), còn ${vBytes(plan.free)}` };
  if (plan.downShort) return { plan, off: true, warn: true, note: `Thiếu chỗ trên ổ ${plan.cloudDisk} để tải về từ iCloud: cần ${vBytes(plan.downNeed)}, còn ${vBytes(plan.cloudRoom)}` };
  const downText = plan.down.length ? ` · ${plan.down.length} video tải về từ iCloud trước` : "";
  return { plan, off: false, warn: false, note: `Sau khi chuyển còn ${plan.free != null ? vBytes(plan.free - plan.size) : "?"} · ổ tốt${downText}${already ? ` · ${already} video đã ở ổ này` : ""}` };
}

function renderVaultMovePick(m) {
  const items = m.ids.map(findVaultItem).filter(Boolean);
  const rows = vMembers().map((d) => {
    const r = vMovePickRow(items, d);
    const free = d.cloud ? null : d.free && d.free.free != null ? d.free.free : null;
    const off = r.off;
    const short = r.warn;
    const note = r.note;
    const on = !off && m.to === d.id;
    return `
      <label class="vault-mv-drive ${on ? "is-on" : ""} ${off ? "is-off" : ""}">
        <input type="radio" name="vaultMoveDrive" data-vault="mvd-pick" data-value="${escapeAttr(d.id)}" ${on ? "checked" : ""} ${off || m.busy ? "disabled" : ""}>
        <span class="vault-mv-drive-text">
          <span class="vault-mv-drive-top"><strong>${d.cloud ? `${icon("cloud", { size: 14, stroke: 2 })} ${escapeHtml(d.cloud.provider)} · luôn mã hoá` : `${escapeHtml(vMemberLetter(d))} · ${escapeHtml(vMemberName(d))}`}</strong><span class="muted up-small">${free != null ? `còn ${vBytes(free)}` : ""}</span></span>
          <span class="up-small ${d.failing || short ? "vault-mv-warn" : "muted"}">${escapeHtml(note)}</span>
        </span>
      </label>`;
  }).join("");
  const target = vMembers().find((d) => d.id === m.to);
  const picked = target ? vMovePickRow(items, target) : null;
  const plan = picked ? picked.plan : { moving: [], size: 0, seconds: 0, down: [] };
  const moving = plan.moving;
  const need = plan.size;
  const ok = Boolean(target && picked && !picked.off && moving.length);
  const toCloud = Boolean(target && target.cloud);
  const pulling = !toCloud && (plan.down || []).length > 0;
  const provider = toCloud ? target.cloud.provider : (vCloudMember() && vCloudMember().cloud && vCloudMember().cloud.provider) || "iCloud";
  const title = toCloud ? `Đẩy lên ${provider}` : pulling && plan.down.length === moving.length ? "Kéo về máy" : "Chuyển sang ổ khác";
  const info = toCloud
    ? `
        <span><strong>Từng video một:</strong> đưa vào ${escapeHtml(provider)} → ${escapeHtml(provider)} tải lên → khi ${escapeHtml(provider)} nhận đủ mới bỏ bản trên máy và xoá bản trên ổ cũ.</span>
        <span><strong>Luôn mã hoá:</strong> lên mây đúng các file đã mã hoá như trên ổ (tên video, thư mục, ảnh bìa đều khoá), cùng mã PIN. Ảnh bìa và thông tin video vẫn ở trên máy; video chỉ còn trên mây.${need ? ` Ước tính khoảng ${vDuration(plan.seconds)} cho ${vBytes(need)} (${escapeHtml(provider)} tải lên ~3 MB/s).` : ""}</span>
        <span>Tắt app giữa chừng: không mất video nào. Video đã vào ${escapeHtml(provider)} vẫn được tải lên, lần mở sau app làm nốt việc xoá bản cũ.</span>`
    : pulling
      ? `
        <span><strong>Từng video một:</strong> tải về từ ${escapeHtml(provider)} → chép vào Kho ổ ${escapeHtml(vMemberLetter(target))} → đọc lại để kiểm tra → mới xoá bản trên ${escapeHtml(provider)}.</span>
        <span><strong>Không nén lại, không mã hoá lại.</strong> ${escapeHtml(provider)} tải cả video một lần (không có %), cần chỗ trống tạm trên ổ ${escapeHtml(plan.cloudDisk || "")} khoảng 1,7 lần video.${need ? ` Ước tính khoảng ${vDuration(plan.seconds)} cho ${vBytes(need)}.` : ""}</span>
        <span>Tắt app hay bấm Dừng giữa chừng: video chưa kéo về vẫn ở trên ${escapeHtml(provider)}, phần đã tải dở được trả lại mây.</span>`
      : `
        <span><strong>Từng video một:</strong> chép sang Kho ổ mới → đọc lại để kiểm tra → mới xoá bản trên ổ cũ.</span>
        <span><strong>Không nén lại, không mã hoá lại:</strong> các ổ dùng chung chìa Kho nên file được chép nguyên vẹn, chỉ tốn thời gian chép.${need ? ` Ước tính khoảng ${Math.max(1, Math.round(need / V_MOVE_DRIVE_BPS / 60))} phút cho ${vBytes(need)}.` : ""}</span>
        <span>Tắt app giữa chừng: video đã chuyển nằm ở ổ mới, video chưa chuyển vẫn ở ổ cũ, phần chép dở được dọn ở lần mở sau.</span>`;
  const label = toCloud ? `Đẩy ${moving.length} video lên ${escapeHtml(provider)}`
    : pulling && plan.down.length === moving.length ? `Kéo ${moving.length} video về ổ ${escapeHtml(vMemberLetter(target))}`
      : `Chuyển ${moving.length} video sang ${escapeHtml(target ? vMemberLetter(target) : "")}${m.kind === "merge" ? ` rồi gỡ ${escapeHtml(vLetterOf(m.from))}` : ""}`;
  return vDialog(`
    ${vDialogHead(escapeHtml(title), escapeHtml(vMoveSrcLine(m)), !m.busy)}
    <div class="vault-mv-body">
      <span class="vault-mv-label" id="vaultMvLabel">Chuyển tới Kho trên ổ</span>
      <div class="vault-mv-drives" role="radiogroup" aria-labelledby="vaultMvLabel">${rows}</div>
      <div class="vault-mv-info up-small">${info}
      </div>
      ${m.error ? `<div class="inline-error">${escapeHtml(m.error)}</div>` : ""}
    </div>
    <div class="up-dialog-actions">
      <button type="button" class="btn ghost" data-vault="modal-close">Huỷ</button>
      <button type="button" class="btn primary" data-vault="mvd-start" ${ok && !m.busy ? "" : "disabled"}>${m.busy ? "Đang bắt đầu…" : ok ? label : "Chọn ổ"}</button>
    </div>`, { cls: "vault-mv-dialog" });
}

function renderVaultMoveRun(j) {
  const toLetter = vMoveTo(j);
  const list = (j.items || []).map((it) => {
    const ico = it.st === "done" ? icon("check", { size: 15, stroke: 2.8 }) : it.st === "error" ? icon("warn", { size: 15 })
      : ["copy", "verify", "delete", "move", "upload", "download"].includes(it.st) ? `${vSpin()}` : `<span class="vault-mv-dot" aria-hidden="true"></span>`;
    return `<li class="vault-mv-it is-${it.st}"><span class="vault-mv-ico">${ico}</span><span class="vault-mv-name" title="${escapeAttr(it.title)}">${escapeHtml(it.title)}</span><span class="vault-mv-st up-small" data-mv-it="${escapeAttr(it.id)}">${escapeHtml(vMoveItemText(j, it))}</span></li>`;
  }).join("");
  return vDialog(`
    ${vDialogHead(j.options.cloud === "up" ? `Đang đẩy lên ${escapeHtml(toLetter)}` : j.options.cloud === "down" ? `Đang kéo về ổ ${escapeHtml(toLetter)}` : `Đang chuyển sang ổ ${escapeHtml(toLetter)}`, escapeHtml(j.name), true)}
    <div class="vault-mv-body" data-mv-job="${escapeAttr(j.id)}">
      <div class="vault-mv-top"><strong class="vault-mv-pct" data-mv-pct>${Math.floor(j.percent || 0)}%</strong><span class="muted up-small" data-mv-line>${escapeHtml(vMoveRunLine(j))}</span></div>
      <span class="up-bar ${vaultJobPaused(j) ? "is-paused" : ""}"><span data-mv-bar style="width:${Math.min(100, j.percent || 0).toFixed(1)}%"></span></span>
      <ol class="vault-mv-list" aria-label="Từng video">${list}</ol>
      <span class="muted up-small">${j.options.cloud === "up"
        ? "Đóng hộp này thì việc vẫn chạy và hiện trong Tiến trình. Video đang tải lên vẫn xem được; bản trên ổ cũ chỉ bị xoá khi iCloud đã nhận đủ. Tắt app cũng không sao: lần mở sau app làm nốt."
        : "Đóng hộp này thì việc vẫn chạy và hiện trong Tiến trình. Video đang chuyển vẫn xem được, bản trên ổ cũ chỉ bị xoá khi bản mới đã kiểm tra xong."}</span>
    </div>
    <div class="up-dialog-actions">
      <button type="button" class="btn danger-text" data-vault="mvd-stop" data-id="${escapeAttr(j.id)}">Dừng</button>
      <button type="button" class="btn" data-vault="mvd-bg">Chạy nền</button>
    </div>`, { cls: "vault-mv-dialog" });
}

function renderVaultMoveDone(j) {
  const toLetter = vMoveTo(j);
  const failed = j.failedCount || 0;
  const from = vMoveFromLetters(j);
  const removed = Boolean(j.options.removeAfter) && !vMembers().some((x) => x.id === j.options.removeAfter);
  const up = j.options.cloud === "up";
  const down = j.options.cloud === "down";
  const verb = up ? "Đã đẩy" : down ? "Đã kéo" : "Đã chuyển";
  const where = up ? `lên ${toLetter}` : down ? `về ổ ${toLetter}` : `sang ổ ${toLetter}`;
  const title = failed ? `${verb} ${j.doneCount}/${j.count} video ${where}` : `${verb} ${j.doneCount} video ${where}`;
  const freed = vBytes((j.result && j.result.freedBytes) || j.movedBytes || 0);
  const text = failed
    ? `${failed} video ${j.options.cloud ? "không chuyển được" : `đọc lỗi trên ổ ${from}`} nên vẫn để ở ổ đó, xem được như cũ.`
    : up
      ? `${toLetter} đã nhận đủ, ổ ${from} trống thêm ${freed}. Trên máy chỉ còn ảnh bìa và thông tin video; video ở trên mây, vẫn mã hoá như trên ổ.`
      : down
        ? `Video đã về Kho ổ ${toLetter} và được xoá khỏi ${vLetterOf(j.items[0] && j.items[0].from) || "iCloud"}. Thư mục, chỗ đang xem dở và ảnh bìa giữ nguyên.`
        : `${removed ? `Đã gỡ Kho khỏi ổ ${from}.` : `Ổ ${from} trống thêm ${freed}.`} Video vẫn ở đúng thư mục cũ, chỗ đang xem dở và ảnh bìa giữ nguyên.`;
  return vDialog(`
    ${vDialogHead(failed ? "Chuyển xong, còn video lỗi" : "Đã chuyển xong", "", true)}
    <div class="vault-mv-done">
      <span class="vault-mv-done-icon ${failed ? "is-warn" : ""}" aria-hidden="true">${icon(failed ? "warn" : "check", { size: 28, stroke: 2.6 })}</span>
      <strong>${escapeHtml(title)}</strong>
      <span class="muted">${escapeHtml(text)}</span>
    </div>
    <div class="up-dialog-actions">
      <button type="button" class="btn ${failed ? "" : "primary"}" data-vault="modal-close">Đóng</button>
      ${failed ? `<button type="button" class="btn primary" data-vault="mvd-retry" data-id="${escapeAttr(j.id)}">Thử lại ${failed} video</button>` : ""}
    </div>`, { narrow: true, cls: "vault-mv-dialog" });
}

/** Stopped here (job cancelled or failed), or found at the next start (m.halted from state.haltedMoves). */
function renderVaultMoveHalt(m, j) {
  const h = m.halted;
  const toLetter = (h && (vLetterOf(h.to) || h.toLetter)) || (j && vMoveTo(j)) || vLetterOf(m.to);
  // Pushed videos still going up are not "left": iCloud finishes them by itself (the old copy goes then).
  const uploading = !h && j ? (j.items || []).filter((it) => it.st === "upload").length : 0;
  const left = h ? h.items.length : j ? (j.items || []).filter((it) => it.st !== "done" && it.st !== "upload").length : 0;
  const moved = h ? h.moved : j ? j.doneCount || 0 : 0;
  const from = h ? vLetters(h.items.map((it) => (findVaultItem(it.id) || {}).memberId).filter(Boolean)) || "ổ cũ" : j ? vMoveFromLetters(j) : "ổ cũ";
  const quit = Boolean(h);
  const err = !quit && j && j.status === "error" && j.error ? j.error.message : "";
  const head = quit ? `Lần trước app tắt khi đang chuyển sang ổ ${toLetter}` : `Đã dừng chuyển sang ổ ${toLetter}`;
  const sub = quit ? "Không có video nào bị mất. App đã kiểm tra và dọn lúc mở." : err ? `${err} Không có video nào bị mất.` : "Không có video nào bị mất.";
  const clean = quit
    ? (h.cleanedBytes ? `Đã dọn ${vBytes(h.cleanedBytes)} chép dở trong Kho trên ổ ${toLetter}` : "Không còn phần chép dở nào trong Kho")
    : `Bản trên ổ ${from} còn nguyên, phần chép dở trên ổ ${toLetter} đã được dọn`;
  return vDialog(`
    ${vDialogHead(quit ? "Mở lại app" : "Đã dừng", "", true)}
    <div class="vault-mv-body">
      <div class="vault-mv-halt">${icon("warn", { size: 20 })}<span><strong>${escapeHtml(head)}</strong>${escapeHtml(sub)}</span></div>
      <ul class="vault-mv-bullets">
        <li>${moved} video đã sang ổ ${escapeHtml(toLetter)} (đã kiểm tra, bản trên ổ cũ đã xoá)</li>
        ${uploading ? `<li>${uploading} video đã vào ${escapeHtml(toLetter)} và đang được tải lên: bản trên ổ cũ được xoá khi tải xong, kể cả khi app tắt rồi mở lại</li>` : ""}
        <li>${left} video vẫn ở ổ ${escapeHtml(from)} và xem bình thường</li>
        <li>${escapeHtml(clean)}</li>
      </ul>
      ${m.error ? `<div class="inline-error">${escapeHtml(m.error)}</div>` : ""}
    </div>
    <div class="up-dialog-actions">
      <button type="button" class="btn ghost" data-vault="mvd-leave">Để vậy</button>
      ${left > 0 ? `<button type="button" class="btn primary" data-vault="mvd-resume" ${m.busy ? "disabled" : ""}>${m.busy ? "Đang bắt đầu…" : `Chuyển tiếp ${left} video`}</button>` : ""}
    </div>`, { narrow: true, cls: "vault-mv-dialog" });
}

function renderVaultDriveMoveDialog(m) {
  const phase = vMovePhase(m);
  const j = m.jobId ? vs.jobs.find((x) => x.id === m.jobId) : null;
  if (phase === "pick") return renderVaultMovePick(m);
  if (phase === "run" && j) return renderVaultMoveRun(j);
  if (phase === "done" && j) return renderVaultMoveDone(j);
  if (phase === "halt") return renderVaultMoveHalt(m, j);
  return "";
}

async function startVaultMoveJob(ids, to, { name = "", detail = "", removeAfter = "" } = {}) {
  const m = vs.modal;
  if (m) {
    m.busy = true;
    m.error = "";
    render();
  }
  const r = await vaultApi.moveToDrive({ ids, to, name, detail, removeAfter });
  if (!r.ok) {
    if (m) {
      m.busy = false;
      m.error = vError(r, "Không bắt đầu chuyển được.");
      render();
    } else showToast(vError(r, "Không bắt đầu chuyển được."));
    return null;
  }
  const jobId = (r.jobIds || [])[0] || "";
  vs.modal = { type: "drive-move", needsOpen: true, ids, kind: "job", name, to, phase: "run", jobId, busy: false, error: "" };
  render();
  return jobId;
}

async function vaultDriveMoveAction(action, id, value) {
  const m = vs.modal && vs.modal.type === "drive-move" ? vs.modal : null;
  switch (action) {
    case "mvd-item": {
      const item = findVaultItem(id);
      return openVaultDriveMove([id], { kind: "video", name: item ? item.title : "", group: item ? item.group || "" : null });
    }
    case "mvd-selected":
      return openVaultDriveMove(vs.selected.slice(), { kind: "sel" });
    case "mvd-folder":
      return openVaultDriveMove(vaultGroupItems(value).map((i) => i.id), { kind: "folder", name: value || "Video lẻ", group: value });
    // Kho trên iCloud GĐ3: the same dialog, iCloud (up) or the roomiest drive of this PC (down) picked.
    case "mvd-up-folder":
    case "mvd-down-folder": {
      const up = action === "mvd-up-folder";
      const c = vCloudMember();
      const ids = vaultGroupItems(value).filter((i) => !i.absent && (up ? !vIsOnCloud(i) : vIsOnCloud(i))).map((i) => i.id);
      return openVaultDriveMove(ids, { kind: "folder", name: value || "Video lẻ", group: value, to: up && c ? c.id : "" });
    }
    case "mvd-up-item":
    case "mvd-down-item": {
      const item = findVaultItem(id);
      const c = vCloudMember();
      return openVaultDriveMove([id], { kind: "video", name: item ? item.title : "", group: item ? item.group || "" : null, to: action === "mvd-up-item" && c ? c.id : "" });
    }
    case "mvd-drive":
    case "mvd-merge": {
      const ids = vs.items.filter((i) => i.memberId === value).map((i) => i.id);
      return openVaultDriveMove(ids, { kind: action === "mvd-merge" ? "merge" : "drive", name: `Video trên ổ ${vLetterOf(value)}`, from: value });
    }
    case "mvd-some":
      vs.driveFilter = value;
      return setScreen("vault");
    case "mvd-pick":
      if (!m) return undefined;
      m.to = value;
      return render();
    case "mvd-start":
      if (!m || m.busy || !m.to) return undefined;
      return startVaultMoveJob(m.ids, m.to, { name: m.kind === "sel" ? "" : m.name, detail: m.kind === "folder" && m.group ? m.group : "", removeAfter: m.kind === "merge" ? m.from : "" });
    case "mvd-stop":
      if (id) await vaultApi.cancelJob(id);
      return undefined;
    case "mvd-bg": {
      const j = m && vs.jobs.find((x) => x.id === m.jobId);
      vs.modal = null;
      render();
      if (j) vaultMoveToast("run", `Đang chuyển ${j.count} video sang ổ ${vMoveTo(j)}`, "Chạy nền, vẫn dùng app bình thường. Theo dõi ở Tiến trình hoặc bấm nhãn trên thư mục.", [{ label: "Xem tiến độ", action: "mvd-open", id: j.id }]);
      return undefined;
    }
    case "mvd-open": {
      hideVaultMoveToast();
      const j = vs.jobs.find((x) => x.id === id);
      if (!j) return undefined;
      vs.modal = { type: "drive-move", needsOpen: true, ids: (j.items || []).map((it) => it.id), kind: "job", name: j.name, to: j.options.to, phase: "run", jobId: j.id, busy: false, error: "" };
      return render();
    }
    case "mvd-retry": {
      hideVaultMoveToast();
      const j = vs.jobs.find((x) => x.id === id);
      if (!j) return undefined;
      return startVaultMoveJob((j.items || []).filter((it) => it.st === "error").map((it) => it.id), j.options.to, { name: j.name, detail: j.detail || "" });
    }
    case "mvd-resume": {
      if (!m) return undefined;
      if (m.halted) return startVaultMoveJob(m.halted.items.map((it) => it.id), m.halted.to, { name: m.halted.name });
      const j = vs.jobs.find((x) => x.id === m.jobId);
      if (!j) return undefined;
      return startVaultMoveJob((j.items || []).filter((it) => it.st !== "done" && it.st !== "upload").map((it) => it.id), j.options.to, { name: j.name, detail: j.detail || "", removeAfter: j.options.removeAfter || "" });
    }
    case "mvd-leave":
      if (m && m.halted) vaultApi.dismissHaltedMoves();
      vs.modal = null;
      return render();
    case "mvd-toast-close":
      hideVaultMoveToast();
      return undefined;
    default:
      return undefined;
  }
}

/** The found-at-start notice (bảng O "Mở lại app"): a move cut off by the last quit, asked once. */
function maybeOpenHaltedMove() {
  const h = vs.st && vs.st.haltedMoves && vs.st.haltedMoves[0];
  if (!h || vs.modal || !vaultReady()) return;
  const key = `${h.to}:${h.items.map((it) => it.id).join(",")}`;
  if (vs.haltSeen === key) return;
  vs.haltSeen = key;
  hideVaultMoveToast();
  vs.modal = { type: "drive-move", needsOpen: true, ids: h.items.map((it) => it.id), kind: "job", name: h.name, to: h.to, phase: "halt", jobId: "", halted: h, busy: false, error: "" };
}

let vaultMoveToastTimer = null;
/** The corner notice of a move running in the background (bảng O2): title, text, buttons. Nothing blurred. */
function vaultMoveToast(kind, title, text, actions = []) {
  let el = document.getElementById("vaultMoveToast");
  if (!el) {
    el = document.createElement("div");
    el.id = "vaultMoveToast";
    el.className = "vault-mv-toast";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    document.body.appendChild(el);
  }
  const ico = kind === "run" ? `${vSpin()}` : icon(kind === "ok" ? "check" : "warn", { size: 18, stroke: 2.4 });
  const buttons = actions.map((a) => `<button type="button" class="btn small ${a.primary ? "primary" : ""}" data-vault="${a.action}" ${a.id ? `data-id="${escapeAttr(a.id)}"` : ""} ${a.value != null ? `data-value="${escapeAttr(a.value)}"` : ""}>${escapeHtml(a.label)}</button>`).join("");
  el.innerHTML = `
    <span class="vault-mv-toast-icon is-${kind}">${ico}</span>
    <span class="vault-mv-toast-text"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(text)}</span>${buttons ? `<span class="vault-mv-toast-actions">${buttons}</span>` : ""}</span>
    <button type="button" class="btn icon ghost small" data-vault="mvd-toast-close" aria-label="Đóng thông báo">${icon("x", { size: 14 })}</button>`;
  el.dataset.kind = kind;
  el.classList.add("is-visible");
  clearTimeout(vaultMoveToastTimer);
  vaultMoveToastTimer = setTimeout(hideVaultMoveToast, kind === "err" ? 15000 : 7000);
}

function hideVaultMoveToast() {
  clearTimeout(vaultMoveToastTimer);
  const el = document.getElementById("vaultMoveToast");
  if (el) el.classList.remove("is-visible");
}

/** A move ended while its box was closed: the corner notice says how it went. */
function noteVaultMoveEnds(prev) {
  for (const j of vMoveJobs()) {
    const before = prev.find((p) => p.id === j.id);
    if (!before || !V_ACTIVE.has(before.status) || V_ACTIVE.has(j.status)) continue;
    const toast = document.getElementById("vaultMoveToast");
    if (toast && toast.dataset.kind === "run") hideVaultMoveToast();
    if (vs.modal && vs.modal.type === "drive-move" && vs.modal.jobId === j.id) continue;
    const to = vMoveTo(j);
    if (j.status === "done" && !j.failedCount) {
      vaultMoveToast("ok", `Đã chuyển ${j.doneCount} video sang ổ ${to}`, `${j.detail ? `Thư mục ${j.detail} · ` : ""}ổ ${vMoveFromLetters(j)} trống thêm ${vBytes(j.movedBytes || 0)}.`, j.detail ? [{ label: "Xem thư mục", action: "mvd-show-folder", value: j.detail }] : []);
    } else if (j.status === "done") {
      vaultMoveToast("err", `Đã chuyển ${j.doneCount}/${j.count} video sang ổ ${to}`, `${j.failedCount} video đọc lỗi trên ổ ${vMoveFromLetters(j)} nên vẫn để ở đó, xem được như cũ.`, [{ label: `Thử lại ${j.failedCount} video`, action: "mvd-retry", id: j.id, primary: true }, { label: "Chi tiết", action: "mvd-open", id: j.id }]);
    } else if (j.status === "error") {
      vaultMoveToast("err", `Đã dừng chuyển sang ổ ${to}`, (j.error && j.error.message) || "Có lỗi khi chuyển.", [{ label: "Chi tiết", action: "mvd-open", id: j.id }]);
    }
  }
}

function patchVaultMove() {
  const box = document.querySelector("[data-mv-job]");
  if (box) {
    const j = vs.jobs.find((x) => x.id === box.dataset.mvJob);
    if (j) {
      const set = (sel, fn) => { const el = box.querySelector(sel); if (el) fn(el); };
      set("[data-mv-pct]", (el) => { el.textContent = `${Math.floor(j.percent || 0)}%`; });
      set("[data-mv-bar]", (el) => { el.style.width = `${Math.min(100, j.percent || 0).toFixed(1)}%`; });
      set("[data-mv-line]", (el) => { el.textContent = vMoveRunLine(j); });
      for (const it of j.items || []) {
        const el = box.querySelector(`[data-mv-it="${CSS.escape(it.id)}"]`);
        if (el) el.textContent = vMoveItemText(j, it);
      }
    }
  }
  for (const bar of document.querySelectorAll("[data-mv-gbar]")) {
    const j = vs.jobs.find((x) => x.id === bar.dataset.mvGbar);
    if (j) bar.style.width = `${Math.min(100, j.percent || 0).toFixed(1)}%`;
  }
  for (const card of document.querySelectorAll(".vault-mv-card[data-vault-job]")) {
    const j = vs.jobs.find((x) => x.id === card.dataset.vaultJob);
    if (!j) continue;
    const line = card.querySelector("[data-mv-line]");
    if (line) line.textContent = vMoveRunLine(j) + (j.speed > 0 ? ` · ${vBytes(j.speed)}/s` : "");
    const now = card.querySelector("[data-mv-now]");
    if (now) {
      const html = vMoveNowLine(j);
      if (now.innerHTML !== html) now.innerHTML = html;
    }
  }
}

/** Tiến trình: the move's own card (bảng O2). */
function renderVaultMoveCard(j) {
  const paused = vaultJobPaused(j);
  const to = vMoveTo(j);
  return `
    <section class="vault-now vault-mv-card ${paused ? "is-paused" : ""}" data-vault-job="${escapeAttr(j.id)}" aria-label="Việc chuyển sang ổ khác">
      <div class="vault-now-head">
        <div class="vault-now-title">
          <span class="vault-now-kind muted up-small">${j.options.cloud === "up" ? "Đẩy lên iCloud" : j.options.cloud === "down" ? "Kéo về máy" : "Chuyển sang ổ khác"}</span>
          <strong title="${escapeAttr(j.name)}">${escapeHtml(j.name)} · ${j.count} video · ${escapeHtml(vMoveFromLetters(j))} → ${escapeHtml(to)}</strong>
        </div>
        <div class="vault-now-actions">
          <button type="button" class="btn small" data-vault="mvd-open" data-id="${escapeAttr(j.id)}">Mở hộp</button>
          ${paused
            ? `<button type="button" class="btn small primary" data-vault="job-resume" data-id="${escapeAttr(j.id)}">${icon("play", { size: 14 })}<span>Tiếp tục</span></button>`
            : `<button type="button" class="btn small" data-vault="job-pause" data-id="${escapeAttr(j.id)}">${icon("pause", { size: 14 })}<span>Tạm dừng</span></button>`}
          <button type="button" class="btn small danger-text" data-vault="job-cancel" data-id="${escapeAttr(j.id)}">Dừng</button>
        </div>
      </div>
      <div class="vault-mv-top"><strong class="vault-mv-pct" data-vj-pct>${Math.floor(j.percent || 0)}%</strong><span class="muted up-small" data-mv-line>${escapeHtml(vMoveRunLine(j))}${j.speed > 0 ? ` · ${vBytes(j.speed)}/s` : ""}</span></div>
      <span class="up-bar ${paused ? "is-paused" : ""}"><span data-vj-bar style="width:${Math.min(100, j.percent || 0).toFixed(1)}%"></span></span>
      <span class="up-small vault-mv-now" data-mv-now>${vMoveNowLine(j)}</span>
    </section>`;
}

// ---- Tiến trình theo làn (1.7.0, bảng L) -------------------------------------------------------------------
// The main process runs each job in a lane (job.lanes): "enc" (Nén 1, Nén 2), "copy:<drive>" (Chép · ổ X:, one per
// drive), "bg" (Việc nền: video xem trước) or "excl" (cả Kho, alone). Next to them "Phân tích trước" analyses the
// next video to encode (job.ahead). Every lane is listed while something runs, idle ones say what they take.

const vLaneOf = (j) => (j && Array.isArray(j.lanes) && j.lanes[0]) || "";
const vAheadBusy = (j) => Boolean(j && j.ahead && (j.ahead.status === "running" || j.ahead.status === "paused"));

function vaultLaneList(running) {
  const st = vs.st || {};
  const excl = running.find((j) => vLaneOf(j) === "excl");
  if (excl) return [{ key: "excl", name: "Cả Kho", sub: "chạy một mình, các làn khác chờ", kind: "excl", job: excl }];
  const lanes = [];
  const enc = running.filter((j) => vLaneOf(j) === "enc");
  const e = vs.encoders && (vs.encoders.hevc || vs.encoders.av1);
  const slots = Math.max(enc.length, e ? Math.max(1, (st.parallel && st.parallel.effective) || 1) : 0);
  const encSub = e ? (e.hw ? `card đồ hoạ · ${e.label || "bộ nén phần cứng"}` : "CPU") : "";
  for (let i = 0; i < slots; i += 1) {
    lanes.push({ key: `enc${i}`, name: slots > 1 ? `Nén ${i + 1}` : "Nén", sub: encSub, kind: "enc", job: enc[i] || null, idle: "Rảnh · chờ video cần nén HEVC / AV1" });
  }
  if (e) {
    lanes.push({ key: "ana", name: "Phân tích trước", sub: "CPU · ưu tiên thấp nhất", kind: "ana", ahead: vs.jobs.find(vAheadBusy) || null, idle: "Rảnh · khi làn nén bận, chọn sẵn mức nén cho video kế tiếp" });
  }
  const members = st.members || [];
  const multi = members.length > 1;
  const copies = multi ? members.map((m) => ({ key: `copy:${m.id}`, letter: vMemberLetter(m), m })) : [{ key: "copy:", letter: "", m: null }];
  for (const c of copies) {
    const idle = c.m && !c.m.present ? `Không thấy ổ ${c.letter} · việc cần ổ này chờ tới khi cắm lại` : multi ? `Rảnh · nhận video giữ bản gốc, lấy ra, chuyển giữa các ổ trên ổ ${c.letter}` : "Rảnh · nhận video giữ bản gốc, lấy ra";
    lanes.push({ key: c.key, name: multi ? `Chép · ổ ${c.letter}` : "Chép", sub: "mã hoá, giữ bản gốc, lấy ra", kind: "copy", job: running.find((j) => (j.lanes || []).includes(c.key)) || null, idle });
  }
  // Kho trên iCloud GĐ3: a push / pull waiting for iCloud (uploads, a download) leaves its copy lanes for this one.
  const cloud = members.find((m) => m.cloud);
  if (cloud) lanes.push({ key: "cloud", name: cloud.label || "iCloud", sub: "chờ iCloud tải lên, tải về", kind: "copy", job: running.find((j) => (j.lanes || []).includes("cloud")) || null, idle: `Rảnh · đẩy lên, kéo về ${cloud.cloud.provider}${cloud.uploading ? ` · ${cloud.uploading} video đang tải lên` : ""}` });
  lanes.push({ key: "bg", name: "Việc nền", sub: "không chiếm làn nén", kind: "bg", job: running.find((j) => vLaneOf(j) === "bg") || null, idle: "Rảnh · video xem trước tạo sau khi video đã vào Kho" });
  return lanes;
}

function renderVaultLanes(running) {
  const lanes = vaultLaneList(running);
  const busy = lanes.filter((l) => l.job || l.ahead).map((l) => l.key);
  // vs.laneOpen: undefined = the first busy lane; "" = all closed; a lane gone idle falls back to the first busy one.
  const open = vs.laneOpen === "" ? "" : busy.includes(vs.laneOpen) ? vs.laneOpen : busy[0] || "";
  return `
    <section class="vault-lanes-card" aria-labelledby="vaultLanesTitle">
      <div class="vault-lanes-head"><h2 class="vault-qhead" id="vaultLanesTitle">Đang chạy</h2><span class="muted up-small">Bấm một việc để xem chi tiết (ổ lưu, mức nén, thư mục)</span></div>
      <div class="vault-lanes" role="list">${lanes.map((l) => renderVaultLane(l, l.key === open)).join("")}</div>
    </section>`;
}

function vaultAheadPct(a) {
  return Math.max(0, Math.min(100, Math.round(((a && a.percent) || 0) * 10))); // the analysis counts 0–10 of a job's 100
}

function renderVaultLane(l, open) {
  const j = l.job;
  const owner = l.ahead;
  const a = owner && owner.ahead;
  let body;
  if (j) {
    const paused = vaultJobPaused(j);
    const stage = (j.stages || []).find((s) => s.key === j.stage);
    const mvTo = j.type === "move-drive" ? (vMoveTo(j)) : "";
    const label = paused ? "Tạm dừng" : j.note ? j.note : j.type === "move-drive" && l.key === "cloud" ? vMoveNowLine(j).replace(/<[^>]+>/g, "") || "Chờ iCloud" : j.type === "move-drive" ? `${l.key === `copy:${j.options.to}` ? "Đang ghi" : "Đang đọc"} cho việc chuyển ${vMoveFromLetters(j)} → ${mvTo}` : j.type === "previews" && j.currentName ? `${stage ? stage.label : ""} · ${j.currentName}` : stage ? stage.label : "";
    body = `
      <span class="vault-lane-title"><strong title="${escapeAttr(j.detail || j.name)}">${escapeHtml(vaultJobTitle(j))}</strong>${label ? `<span class="vault-lane-stage">${escapeHtml(label)}</span>` : ""}</span>
      <span class="vault-lane-prog"><span class="up-bar ${paused ? "is-paused" : ""}"><span data-vl-bar style="width:${Math.min(100, vJobPct(j)).toFixed(1)}%"></span></span><span class="muted up-small" data-vl-pct>${escapeHtml(vaultLanePctText(j))}</span></span>`;
  } else if (a) {
    body = `
      <span class="vault-lane-title"><strong title="${escapeAttr(owner.detail || owner.name)}">${escapeHtml(owner.name)}</strong><span class="vault-lane-stage">${escapeHtml(a.status === "paused" ? "Tạm dừng" : "Thử mức nén")}</span></span>
      <span class="vault-lane-prog" data-vault-lane-ahead="${escapeAttr(owner.id)}"><span class="up-bar"><span data-vl-bar style="width:${vaultAheadPct(a)}%"></span></span><span class="muted up-small" data-vl-pct>${vaultAheadPct(a)}% · xong trước khi làn nén rảnh</span></span>`;
  } else {
    body = `<span class="muted up-small vault-lane-idle">${escapeHtml(l.idle)}</span>`;
  }
  const busy = Boolean(j || a);
  return `
    <div class="vault-lane is-${l.kind} ${busy ? "" : "is-idle"} ${open ? "is-open" : ""}" role="listitem" ${j ? `data-vault-lane-job="${escapeAttr(j.id)}"` : ""}>
      <button type="button" class="vault-lane-head" data-vault="lane-toggle" data-value="${escapeAttr(l.key)}" ${busy ? `aria-expanded="${open}"` : "disabled"}>
        <span class="vault-lane-dot" aria-hidden="true"></span>
        <span class="vault-lane-name"><strong>${escapeHtml(l.name)}</strong><span class="muted up-small">${escapeHtml(l.sub)}</span></span>
        <span class="vault-lane-body">${body}</span>
        ${busy ? `<span class="vault-lane-chev" aria-hidden="true">${icon("chevronRight", { size: 16 })}</span>` : ""}
      </button>
      ${open && j ? `<div class="vault-lane-detail">${renderVaultNowCard(j, l.kind === "enc")}</div>` : ""}
      ${open && a ? `<div class="vault-lane-detail">${renderVaultAheadDetail(owner)}</div>` : ""}
    </div>`;
}

function vaultLanePctText(j) {
  const eta = vaultJobEtaText(j);
  return `${Math.floor(vJobPct(j))}%${eta ? ` · ${eta}` : ""}`;
}

function renderVaultAheadDetail(owner) {
  const a = owner.ahead || {};
  const e = a.encode || {};
  const rows = [
    ["Video", owner.name],
    e.label ? ["Bộ nén", `${e.format === "av1" ? "AV1" : "HEVC"} · ${e.label}`] : null,
    e.q ? ["Mức nén", `q ${e.q}${e.vmaf ? ` · VMAF ${vNum(e.vmaf)}` : ""}`] : null,
    ["Vì sao có làn này", "Phân tích chất lượng chạy trong lúc làn nén đang bận, để làn nén rảnh là nén ngay."],
    ["Nén không nhỏ hơn được 10 %", "Video giữ bản gốc, chuyển thẳng sang làn chép, không chờ làn nén."]
  ].filter(Boolean);
  return `<dl class="vault-now-stats vault-ahead-stats">${rows.map(([k, v]) => `<div class="vault-now-stat"><dt class="muted up-small">${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`).join("")}</dl>`;
}

/** A waiting video already analysed ahead: what it found. */
function vaultAheadNote(j) {
  // "Nén tiếp": kept from before the app was closed (vault-jobs job.resume)
  if (j.resume) {
    const pct = j.resume.at > 0 && j.resume.of > 0 ? Math.min(99, Math.floor((j.resume.at / j.resume.of) * 100)) : 0;
    return pct > 0 ? `nén tiếp từ khoảng ${pct} % video` : "đã phân tích lần trước, không phải phân tích lại";
  }
  const a = j.ahead;
  if (!a) return "";
  if (a.status === "running" || a.status === "paused") return "đang phân tích trước";
  if (a.status !== "done") return "";
  if (a.keptOriginal) return "giữ bản gốc (nén không nhỏ hơn được 10 %), chép ngay khi làn chép rảnh";
  return a.encode && a.encode.q ? `đã chọn mức nén q ${a.encode.q}` : "đã phân tích";
}

/** Waiting jobs in run order (the main process runs the lowest `order` first). */
function vaultQueuedJobs() {
  return vs.jobs.filter((j) => j.status === "queued" || j.status === "waiting-unlock").sort((a, b) => (a.order || 0) - (b.order || 0));
}

function vaultRunningJob() {
  return vaultRunningJobs()[0] || null;
}

/** This job is paused or stops at its next step (its own "Tạm dừng", or "Tạm dừng tất cả"). */
function vaultJobPaused(j) {
  return j.status === "paused" || Boolean(j.pauseWanted);
}

/** "Tạm dừng tất cả" is on: nothing new starts. */
function vaultQueuePaused() {
  return Boolean(vs.st && vs.st.jobs && vs.st.jobs.paused);
}

/** Every running / paused job, oldest first (up to two imports run side by side). */
function vaultRunningJobs() {
  return vs.jobs.filter((j) => j.status === "running" || j.status === "paused").sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
}

/** Jobs finishing on the kept keys behind a screens-only lock (they were already here when the vault locked). */
function vaultBackgroundCount() {
  return vs.st && vs.st.locked ? vs.jobs.filter((j) => j.lockGrace && ["queued", "running", "paused"].includes(j.status)).length : 0;
}

/** Imports that may share the machine (plain copy or hardware encoder), like the main process's parallelOk. */
function vaultJobParallelOk(j) {
  if (!j || j.type !== "import") return false;
  const format = (j.options && j.options.format) || "keep";
  if (format === "keep") return true;
  const enc = vs.encoders && vs.encoders[format];
  return Boolean(enc && enc.hw);
}

/** "Đưa lên đầu" / "Chạy ngay" buttons of a waiting job. */
function vaultQueueButtons(j) {
  if (j.status !== "queued" && j.status !== "waiting-unlock") return "";
  const first = vaultQueuedJobs()[0];
  const running = vaultRunningJob();
  const paused = vs.st && vs.st.jobs && vs.st.jobs.paused;
  let html = "";
  if (first && first.id !== j.id) {
    html += `<button type="button" class="btn small" data-vault="job-top" data-id="${escapeAttr(j.id)}" title="Chạy việc này ngay sau việc đang chạy">${icon("arrowUp", { size: 14 })}<span>Đưa lên đầu</span></button>`;
  }
  if (j.status === "queued" && ((running && V_PREEMPTABLE.has(running.type)) || paused)) {
    html += `<button type="button" class="btn small" data-vault="job-now" data-id="${escapeAttr(j.id)}" title="${running ? "Dừng việc đang chạy, chạy việc này trước" : "Tiếp tục hàng đợi, bắt đầu từ việc này"}">${icon("play", { size: 14 })}<span>Chạy ngay</span></button>`;
  }
  return html;
}

async function vaultPrioritize(id, now) {
  const r = await vaultApi.prioritizeJob(id, now).catch(() => null);
  if (!r || !r.ok || !r.changed) return showToast("Việc này đã chạy hoặc đã xong.");
  if (r.preempted) showToast("Việc đang chạy đã dừng và sẽ chạy lại sau việc này.");
  return undefined;
}

function patchVaultJobs() {
  const badge = document.querySelector("[data-vault-nav-badge]");
  if (badge && vaultActiveJobs().length) badge.textContent = vaultNavBadgeText();
  patchVaultMove();
  if (!vaultOnScreen() && !vaultStagingOnScreen()) return;
  const banner = document.querySelector("[data-vault-banner]");
  if (banner) banner.textContent = vaultBannerText();
  const summary = document.querySelector("[data-vj-summary]");
  if (summary && state.screen === "vault-jobs" && vaultReady()) summary.textContent = vaultJobsSummary();
  const qtotal = document.querySelector("[data-vj-qtotal]");
  if (qtotal) qtotal.textContent = vaultJobsTotalText();
  for (const row of document.querySelectorAll("[data-vault-lane-job]")) {
    const j = vs.jobs.find((x) => x.id === row.dataset.vaultLaneJob);
    if (!j) continue;
    const bar = row.querySelector(".vault-lane-head [data-vl-bar]");
    if (bar) bar.style.width = `${Math.min(100, vJobPct(j)).toFixed(1)}%`;
    const pct = row.querySelector(".vault-lane-head [data-vl-pct]");
    if (pct) pct.textContent = vaultLanePctText(j);
  }
  for (const box of document.querySelectorAll("[data-vault-lane-ahead]")) {
    const owner = vs.jobs.find((x) => x.id === box.dataset.vaultLaneAhead);
    if (!owner || !owner.ahead) continue;
    const bar = box.querySelector("[data-vl-bar]");
    if (bar) bar.style.width = `${vaultAheadPct(owner.ahead)}%`;
    const pct = box.querySelector("[data-vl-pct]");
    if (pct) pct.textContent = `${vaultAheadPct(owner.ahead)}% · xong trước khi làn nén rảnh`;
  }
  for (const j of vaultRunningJobs()) {
    const pendState = document.querySelector(`[data-vault-pend-state="${CSS.escape(j.id)}"]`);
    if (pendState) pendState.textContent = vaultPendingStateText(j);
    const pendBar = document.querySelector(`[data-vault-pend-bar="${CSS.escape(j.id)}"]`);
    if (pendBar) pendBar.style.width = `${Math.min(100, vJobPct(j)).toFixed(1)}%`;
    const card = document.querySelector(`.vault-now[data-vault-job="${CSS.escape(j.id)}"]`);
    if (!card) continue;
    const set = (sel, fn) => { const el = card.querySelector(sel); if (el) fn(el); };
    set("[data-vj-bar]", (el) => { el.style.width = `${Math.min(100, vJobPct(j)).toFixed(1)}%`; });
    set("[data-vj-pct]", (el) => { el.textContent = `${Math.floor(vJobPct(j))}%`; });
    set("[data-vj-eta]", (el) => { el.textContent = vaultJobEtaText(j); });
    set("[data-vj-stats]", (el) => { const html = renderVaultJobStats(j); if (el.innerHTML !== html) el.innerHTML = html; });
  }
}

// ---- Cài đặt: move the vault to another drive (A6) ----------------------------------------------------------

const V_MOVE_BPS = 120 * 1024 * 1024; // rough cross-drive copy + verify speed, for the estimate

async function openVaultDrivePanel() {
  if (vs.drivePanel) {
    vs.drivePanel = null;
    return render();
  }
  vs.drivePanel = { loading: true, drives: [], current: null, pick: "", error: "", busy: false };
  render();
  const r = await vaultApi.listDrives().catch((error) => ({ ok: false, error: { message: error.message } }));
  const d = vs.drivePanel;
  if (!d) return undefined;
  d.loading = false;
  if (!r.ok) d.error = vError(r, "Không đọc được danh sách ổ đĩa.");
  else {
    d.drives = r.drives || [];
    d.current = r.current || { bytes: 0, count: 0 };
    const usable = d.drives.filter((x) => !vaultDriveBlocked(x));
    // Preselect the usable drive with the most free space.
    d.pick = usable.length ? usable.sort((a, b) => b.free - a.free)[0].letter : "";
  }
  return render();
}

/** Why the vault cannot go to this drive ("" = it can). */
function vaultDriveBlocked(x) {
  if (x.current) return "Kho đang ở ổ này.";
  if (x.blocked) return x.blocked.message;
  if (x.kind === "existing") return `Ổ này đã có một Kho (${x.dir}). Dùng “Đổi…” để mở Kho đó.`;
  if (!x.move) return "Không chuyển được Kho sang ổ này.";
  if (!x.move.allowed) return x.move.reason || "Không chuyển được Kho sang ổ này.";
  return "";
}

function vaultDriveName(x) {
  const kind = x.label || (x.system ? "Ổ hệ thống" : x.driveType === "removable" ? "Ổ rời (USB)" : "Ổ đĩa");
  return `${x.letter} · ${kind}`;
}

function renderVaultDrivePanel() {
  const d = vs.drivePanel;
  if (!d) return "";
  if (d.loading) {
    return `<div class="vault-drives" aria-busy="true"><div class="up-bar is-indeterminate"><span></span></div><span class="muted up-small">Đang đọc các ổ đĩa…</span></div>`;
  }
  if (d.error) return `<div class="vault-drives"><div class="inline-error">${escapeHtml(d.error)}</div></div>`;
  const need = (d.current && d.current.bytes) || 0;
  const cards = d.drives.map((x) => {
    const reason = vaultDriveBlocked(x);
    const ok = !reason;
    const on = ok && d.pick === x.letter;
    const usedPct = x.total ? Math.min(100, ((x.total - x.free) / x.total) * 100) : 0;
    const addPct = ok && x.total ? Math.min(100 - usedPct, (need / x.total) * 100) : 0;
    const secs = need / V_MOVE_BPS;
    const note = ok ? `Sau khi chuyển còn khoảng ${vBytes(Math.max(0, x.free - need))} · ước tính ${secs < 60 ? "dưới 1 phút" : vDuration(secs)}` : reason;
    return `
      <button type="button" class="vault-drive ${on ? "is-on" : ""} ${ok ? "" : "is-blocked"} ${x.current ? "is-current" : ""}" data-vault="drive-pick" data-value="${escapeAttr(x.letter)}" aria-pressed="${on}" ${ok ? "" : 'aria-disabled="true"'}>
        <span class="vault-drive-head"><span class="up-radio" aria-hidden="true"></span><strong>${escapeHtml(vaultDriveName(x))}</strong>${x.current ? `<span class="vault-tag">đang dùng</span>` : ""}<span class="muted up-small vault-drive-free">còn ${vBytes(x.free)} / ${vBytes(x.total)}</span></span>
        <span class="vault-disk-bar" aria-hidden="true"><span class="is-used" style="width:${usedPct.toFixed(1)}%"></span><span class="is-need" style="width:${addPct.toFixed(1)}%"></span></span>
        <span class="vault-drive-note ${ok ? "muted" : "is-danger"} up-small">${escapeHtml(note)}</span>
        ${ok && x.warnings && x.warnings.length ? `<span class="vault-drive-note is-warn up-small">${escapeHtml(x.warnings.join(" "))}</span>` : ""}
      </button>`;
  }).join("");
  const picked = d.drives.find((x) => x.letter === d.pick && !vaultDriveBlocked(x));
  return `
    <div class="vault-drives" role="group" aria-label="Chuyển cả Kho sang ổ đĩa khác">
      <div class="setting-label">Chuyển cả Kho sang ổ đĩa khác</div>
      <div class="vault-drive-list">${cards || `<span class="muted">Không thấy ổ đĩa nào khác.</span>`}</div>
      <span class="setting-hint">Chép sang → kiểm tra từng file → mới xoá ở chỗ cũ. Bị ngắt giữa chừng (mất điện, tắt máy) thì Kho ở chỗ cũ vẫn nguyên, lần mở sau ViSUBLY tự dọn phần dở dang. Chạy trong Tiến trình, có % và thời gian còn lại.</span>
      <div class="vault-drive-actions">
        <button type="button" class="btn primary" data-vault="drive-move" ${picked && !d.busy ? "" : "disabled"}>${d.busy ? "Đang bắt đầu…" : picked ? `Chuyển ${vBytes(need)} sang ${escapeHtml(picked.letter)}` : "Chọn ổ đĩa"}</button>
      </div>
    </div>`;
}

async function startVaultDriveMove() {
  const d = vs.drivePanel;
  if (!d || d.busy) return undefined;
  const x = d.drives.find((y) => y.letter === d.pick && !vaultDriveBlocked(y));
  if (!x) return undefined;
  d.busy = true;
  render();
  const r = await vaultApi.setFolder(x.dir, "move");
  d.busy = false;
  if (!r.ok) {
    d.error = "";
    showToast(vError(r, "Không chuyển được Kho sang ổ này."));
    return render();
  }
  vs.drivePanel = null;
  if (r.jobId) {
    setScreen("vault-jobs");
    showToast(`Đang chuyển Kho sang ${x.letter}`);
  } else render();
  return undefined;
}

// ---- Cài đặt: Kho trên từng ổ (1.7.0, bảng J) ------------------------------------------------------------------
// One Kho folder per drive, one Kho in the app. Drive labels and sizes come from vault:drives (PowerShell, slow):
// read once when the section is shown, again after a change.

function vMembersUi() {
  if (!vs.membersUi) vs.membersUi = { open: "", adding: false, drives: null, loading: false, error: "", pick: "", busy: "", confirm: "" };
  return vs.membersUi;
}

async function loadVaultDriveInfo(force = false) {
  const u = vMembersUi();
  if (u.loading || (u.drives && !force)) return undefined;
  u.loading = true;
  const r = await vaultApi.drives().catch((error) => ({ ok: false, error: { message: error.message } }));
  u.loading = false;
  if (r.ok) {
    u.drives = r.drives || [];
    u.icloud = r.icloud || null;
    u.error = "";
    const usable = u.drives.filter((d) => d.add && d.add.allowed);
    if (!usable.some((d) => d.letter === u.pick)) {
      // Preselect the internal drive with the most free space, the system drive last.
      const best = usable.slice().sort((a, b) => (a.system - b.system) || (b.free - a.free))[0];
      u.pick = best ? best.letter : "";
    }
  } else {
    u.drives = u.drives || [];
    u.error = vError(r, "Không đọc được danh sách ổ đĩa.");
  }
  return render();
}

function vMemberLetter(m) {
  if (m && m.cloud) return m.label || "iCloud";
  return String(m.root || "").slice(0, 2) || "?";
}

function vMemberStatus(m) {
  if (m.cloud) return m.present ? { label: "Trên mây", cls: "is-ok" } : m.state === "missing" ? { label: "Không thấy", cls: "is-away" } : { label: "Lỗi", cls: "is-danger" };
  if (m.present && m.health && m.health.status === "bad") return { label: "Đang hỏng", cls: "is-danger" };
  if (m.present && m.failing) return { label: "Sắp hỏng", cls: "is-warn" };
  if (m.present) return { label: "Tốt", cls: "is-ok" };
  if (m.state === "missing") return { label: "Chưa cắm", cls: "is-away" };
  if (m.state === "in-use") return { label: "Đang mở ở nơi khác", cls: "is-away" };
  return { label: "Lỗi", cls: "is-danger" };
}

function renderVaultMembers({ ready, locked, busy }) {
  const s = vs.st;
  const u = vMembersUi();
  const members = (s && s.members) || [];
  if (!ready || !members.length) return "";
  if (!u.drives && !u.loading) setTimeout(() => loadVaultDriveInfo(), 0);
  const several = members.length > 1;
  const total = members.reduce((sum, m) => ({ count: sum.count + (m.count || 0), bytes: sum.bytes + (m.bytes || 0) }), { count: 0, bytes: 0 });
  const busyTitle = busy ? 'disabled title="Chờ các việc trong Tiến trình xong"' : "";
  const cards = members.map((m) => {
    if (m.cloud) return renderVaultCloudMember(m, { busyTitle });
    const info = (u.drives || []).find((d) => d.root.toUpperCase() === m.root) || null;
    const name = (info && info.label) || (info && info.system ? "Ổ hệ thống" : "Ổ đĩa");
    const st = vMemberStatus(m);
    const free = m.free && m.free.total ? m.free : null;
    const vaultPct = free ? Math.min(100, (m.bytes / free.total) * 100) : 0;
    const otherPct = free ? Math.max(0, Math.min(100 - vaultPct, ((free.total - free.free - m.bytes) / free.total) * 100)) : 0;
    const meta = `${m.count} video · ${vBytes(m.bytes)} trong Kho${free ? ` · còn trống ${vBytes(free.free)} / ${vBytes(free.total)}` : m.present ? "" : " · không đọc được dung lượng trống"}`;
    const open = u.open === m.id;
    let note = "";
    let actions = "";
    if (u.confirm === `remove:${m.id}`) {
      note = `Xoá thư mục Kho trống trên ${vMemberLetter(m)}? Ổ này không còn video nào trong Kho.`;
      actions = `<button type="button" class="btn small danger" data-vault="member-remove-yes" data-value="${escapeAttr(m.id)}" ${u.busy ? "disabled" : ""}>${u.busy === m.id ? "Đang gỡ…" : `Gỡ Kho khỏi ${vMemberLetter(m)}`}</button>
        <button type="button" class="btn small ghost" data-vault="member-confirm-no">Thôi</button>`;
    } else if (u.confirm === `forget:${m.id}`) {
      note = `Kho thôi nhớ ổ ${vMemberLetter(m)}. Video trên ổ đó không bị xoá: cắm lại ổ rồi bấm “Thêm Kho trên ổ khác”, chọn ổ đó là thấy lại.`;
      actions = `<button type="button" class="btn small danger" data-vault="member-forget-yes" data-value="${escapeAttr(m.id)}" ${u.busy ? "disabled" : ""}>${u.busy === m.id ? "Đang quên…" : "Quên ổ này"}</button>
        <button type="button" class="btn small ghost" data-vault="member-confirm-no">Thôi</button>`;
    } else if (several && m.present && m.failing) {
      note = `Windows báo ổ này có dấu hiệu hỏng${m.health && m.health.at ? ` (${m.health.status === "bad" ? "Hỏng" : "Cảnh báo"}) lúc ${vClock(m.health.at)}` : ""}.${m.count ? ` Nên chuyển ${m.count} video sang ổ khác sớm.` : ""}`;
      actions = m.count > 0 && !locked ? `
        <button type="button" class="btn small primary" data-vault="mvd-merge" data-value="${escapeAttr(m.id)}">Chuyển hết sang ổ khác rồi gỡ</button>
        <button type="button" class="btn small" data-vault="mvd-some" data-value="${escapeAttr(m.id)}">Chuyển một số video…</button>` : "";
    } else if (m.primary) {
      note = several
        ? "Kho chính: video mới vào Kho ở ổ này. Không gỡ được khi còn Kho trên ổ khác; muốn đổi thì đặt ổ khác làm Kho chính."
        : "Kho chính: video mới vào Kho ở ổ này. Thêm ổ khác bên dưới khi ổ này sắp đầy: Kho vẫn là một, một mã PIN.";
      actions = several ? (m.count > 0 && !locked && vMoveOk() ? `<button type="button" class="btn small" data-vault="mvd-drive" data-value="${escapeAttr(m.id)}">Chuyển video sang ổ khác…</button>` : "") : `
        ${!locked && m.count > 0 ? `<button type="button" class="btn small" data-vault="drive-open" aria-expanded="${Boolean(vs.drivePanel)}" ${busyTitle}>${vs.drivePanel ? "Đóng" : "Chuyển cả Kho sang ổ khác"}</button>` : ""}`;
    } else if (m.present) {
      note = m.count > 0
        ? `Gỡ Kho khỏi ổ này: chuyển hết video sang ổ khác trước (từng video một) rồi mới xoá thư mục Kho trên ${vMemberLetter(m)}.`
        : `Ổ này chưa có video nào trong Kho: gỡ được ngay.`;
      const canMove = m.count > 0 && !locked && vMoveOk();
      actions = `
        ${canMove ? `<button type="button" class="btn small" data-vault="mvd-drive" data-value="${escapeAttr(m.id)}">Chuyển video sang ổ khác…</button>
        <button type="button" class="btn small danger-text" data-vault="mvd-merge" data-value="${escapeAttr(m.id)}">Gộp vào ổ khác rồi gỡ</button>` : ""}
        <button type="button" class="btn small" data-vault="member-primary" data-value="${escapeAttr(m.id)}" ${busyTitle || (u.busy ? "disabled" : "")}>${u.busy === `primary:${m.id}` ? "Đang đổi…" : "Đặt làm Kho chính"}</button>
        ${m.count === 0 ? `<button type="button" class="btn small danger-text" data-vault="member-remove" data-value="${escapeAttr(m.id)}" ${busyTitle}>Gỡ Kho khỏi ổ này</button>` : ""}`;
    } else {
      note = m.state === "missing"
        ? "Không thấy ổ này (rút dây, ổ tắt nguồn, Windows đổi ký tự ổ). Video trên ổ này hiện mờ trong Kho, cắm lại là xem được ngay, không cần mở lại app. Windows đổi ký tự ổ thì bấm “Thêm Kho trên ổ khác” và chọn ổ đó."
        : (m.error && m.error.message) || "Không mở được Kho trên ổ này.";
      actions = `<button type="button" class="btn small danger-text" data-vault="member-forget" data-value="${escapeAttr(m.id)}" ${busyTitle}>Quên ổ này…</button>`;
    }
    return `
      <div class="vault-member ${m.present ? "" : "is-away"} ${m.present && m.failing ? "is-failing" : ""}">
        <button type="button" class="vault-member-head" data-vault="member-toggle" data-value="${escapeAttr(m.id)}" aria-expanded="${open}">
          <span class="vault-member-icon">${icon("drive", { size: 18, stroke: 1.9 })}</span>
          <span class="vault-member-main">
            <span class="vault-member-title"><strong class="vault-member-letter">${escapeHtml(vMemberLetter(m))}</strong><span class="vault-member-name">${escapeHtml(name)}</span>${m.primary ? `<span class="vault-tag is-accent">Kho chính</span>` : ""}</span>
            <span class="vault-disk-bar is-thin" aria-hidden="true"><span class="is-used" style="width:${otherPct.toFixed(1)}%"></span><span class="is-need" style="width:${vaultPct.toFixed(1)}%"></span></span>
            <span class="muted up-small">${escapeHtml(meta)}</span>
          </span>
          <span class="vault-member-pill ${st.cls}">${escapeHtml(st.label)}</span>
          <span class="vault-member-chev" aria-hidden="true">${icon("chevronRight", { size: 16 })}</span>
        </button>
        ${open ? `<div class="vault-member-body"><span class="up-small ${m.present || m.state === "missing" ? "muted" : "is-danger"}">${escapeHtml(note)}</span>${actions.trim() ? `<div class="vault-member-actions">${actions}</div>` : ""}</div>` : ""}
      </div>`;
  }).join("");
  return `
    <div class="vault-members" role="group" aria-labelledby="vaultMembersLabel">
      <div class="vault-members-head">
        <span class="setting-label" id="vaultMembersLabel">Kho trên từng ổ</span>
        <span class="muted up-small">${total.count} video · ${vBytes(total.bytes)}</span>
      </div>
      <span class="setting-hint">Mỗi ổ có một thư mục Kho riêng, nhưng trong app vẫn là một Kho: một mã PIN mở tất cả, thư mục và video gộp chung một danh sách.</span>
      <div class="vault-member-list">${cards}</div>
      ${renderVaultDrivePanel()}
      <div class="vault-members-foot">
        <span class="setting-hint">Ổ không thấy (rút dây, ổ tắt nguồn, Windows đổi ký tự ổ): video trên ổ đó hiện mờ, ổ có lại là xem được ngay. Ổ rời (USB, thẻ nhớ) không dùng làm Kho.</span>
        <button type="button" class="btn secondary" data-vault="member-add-open" aria-expanded="${u.adding}" ${busyTitle}>${u.adding ? "Đóng" : "Thêm Kho trên ổ khác"}</button>
      </div>
      ${u.adding ? renderVaultMemberAdd(locked) : ""}
      ${renderVaultIcloudAdd(busyTitle)}
      ${members.filter((x) => !x.cloud).length > 1 ? renderVaultTargetRule(members) : ""}
    </div>`;
}

// ---- Kho trên iCloud (GĐ2) -----------------------------------------------------------------------------------
// iCloud Drive as one drive of the Kho: same PIN, everything on it encrypted, never where a new video goes. Pushing
// folders up and bringing them back is GĐ3; until then the card says so.

/** The card of the cloud drive in "Kho trên từng ổ". */
function renderVaultCloudMember(m, { busyTitle }) {
  const u = vMembersUi();
  const provider = (m.cloud && m.cloud.provider) || "iCloud Drive";
  const st = vMemberStatus(m);
  const open = u.open === m.id;
  const local = m.local && m.local.total ? m.local : null;
  const disk = String(m.root || "").slice(0, 2);
  const meta = `${m.count} video · ${vBytes(m.bytes)} trong Kho${local ? ` · ổ ${disk} còn trống ${vBytes(local.free)}` : ""}`;
  let note;
  let actions = "";
  if (u.confirm === `remove:${m.id}`) {
    note = `Xoá thư mục Kho trống trong ${provider}? Ổ này không còn video nào trong Kho.`;
    actions = `<button type="button" class="btn small danger" data-vault="member-remove-yes" data-value="${escapeAttr(m.id)}" ${u.busy ? "disabled" : ""}>${u.busy === m.id ? "Đang gỡ…" : `Gỡ Kho khỏi ${escapeHtml(provider)}`}</button>
      <button type="button" class="btn small ghost" data-vault="member-confirm-no">Thôi</button>`;
  } else if (u.confirm === `forget:${m.id}`) {
    note = `Kho thôi nhớ thư mục trong ${provider}. Video trên đó không bị xoá: bật lại iCloud Drive rồi bấm “Thêm Kho trên ${provider}” là thấy lại.`;
    actions = `<button type="button" class="btn small danger" data-vault="member-forget-yes" data-value="${escapeAttr(m.id)}" ${u.busy ? "disabled" : ""}>${u.busy === m.id ? "Đang quên…" : "Quên thư mục này"}</button>
      <button type="button" class="btn small ghost" data-vault="member-confirm-no">Thôi</button>`;
  } else if (m.present) {
    note = `Video trên ${provider} luôn được mã hoá như trên ổ: tên video, thư mục, ảnh bìa đều khoá, Apple chỉ thấy các file đã mã hoá. Video mới không vào thẳng đây: mở menu ⋯ của một thư mục hay video › "Đẩy lên ${m.label || "iCloud"}…" (và "Kéo về máy…" để lấy lại).${m.uploading ? ` Đang tải lên ${m.uploading} video: bản trên ổ cũ được xoá khi ${provider} nhận đủ.` : ""}${local ? ` Video trên ổ ${disk} chuyển thẳng vào, video ở ổ khác cần chỗ tạm trên ổ ${disk} bằng cỡ của nó cộng ${vBytes(vCloudReserve(m))} dự phòng (ổ ${disk} còn ${vBytes(local.free)}).` : ""}`;
    actions = `<button type="button" class="btn small secondary" data-vault="vcloud-import" ${busyTitle}>${icon("cloud", { size: 14 })}<span>Đưa video từ ${escapeHtml(provider)} vào Kho…</span></button>`;
    if (m.count === 0) actions += `<button type="button" class="btn small danger-text" data-vault="member-remove" data-value="${escapeAttr(m.id)}" ${busyTitle}>Gỡ Kho khỏi ${escapeHtml(provider)}</button>`;
  } else {
    note = m.state === "missing"
      ? `Không thấy thư mục Kho trong ${provider} (iCloud cho Windows đang tắt hoặc đã đăng xuất?). Video trên đó hiện mờ trong Kho, bật lại là xem được.`
      : (m.error && m.error.message) || `Không mở được Kho trong ${provider}.`;
    actions = `<button type="button" class="btn small danger-text" data-vault="member-forget" data-value="${escapeAttr(m.id)}" ${busyTitle}>Quên thư mục này…</button>`;
  }
  return `
      <div class="vault-member is-cloud ${m.present ? "" : "is-away"}">
        <button type="button" class="vault-member-head" data-vault="member-toggle" data-value="${escapeAttr(m.id)}" aria-expanded="${open}">
          <span class="vault-member-icon">${icon("cloud", { size: 18, stroke: 1.9 })}</span>
          <span class="vault-member-main">
            <span class="vault-member-title"><strong class="vault-member-letter">${escapeHtml(provider)}</strong><span class="vault-tag">Trên mây · luôn mã hoá</span></span>
            <span class="muted up-small">${escapeHtml(meta)}</span>
          </span>
          <span class="vault-member-pill ${st.cls}">${escapeHtml(st.label)}</span>
          <span class="vault-member-chev" aria-hidden="true">${icon("chevronRight", { size: 16 })}</span>
        </button>
        ${open ? `<div class="vault-member-body"><span class="up-small ${m.present || m.state === "missing" ? "muted" : "is-danger"}">${escapeHtml(note)}</span>${actions.trim() ? `<div class="vault-member-actions">${actions}</div>` : ""}</div>` : ""}
      </div>`;
}

/** "Thêm Kho trên iCloud Drive": when this PC has iCloud Drive and the Kho has no cloud drive yet. */
function renderVaultIcloudAdd(busyTitle) {
  const u = vMembersUi();
  const c = u.icloud;
  if (!c || c.member) return "";
  const local = c.local && c.local.total ? c.local : null;
  const disk = String(c.dir || "").slice(0, 2);
  const text = c.allowed
    ? `Một ổ nữa của Kho, nằm trong ${c.provider} (${c.target}). Dùng chung mã PIN; mọi thứ lên đó đều mã hoá trước, Apple chỉ thấy các file đã khoá.${local ? ` Ổ ${disk} còn ${vBytes(local.free)}.` : ""}`
    : c.reason;
  return `
    <div class="vault-icloud-add">
      <span class="vault-member-icon">${icon("cloud", { size: 18, stroke: 1.9 })}</span>
      <div class="vault-icloud-text"><strong>Kho trên ${escapeHtml(c.provider)}</strong><span class="${c.allowed ? "muted" : "is-warn"} up-small">${escapeHtml(text)}</span></div>
      <button type="button" class="btn secondary" data-vault="member-icloud" ${c.allowed && !u.busy ? busyTitle : "disabled"}>${u.busy === "icloud" ? "Đang tạo…" : `Thêm Kho trên ${escapeHtml(c.provider)}`}</button>
    </div>`;
}

/** Cài đặt › "Video mới vào Kho ở ổ nào" (bảng J): the Kho on the source's drive, or always the Kho chính. */
function renderVaultTargetRule(members) {
  const rule = (vs.st && vs.st.prefs && vs.st.prefs.targetRule) || "same";
  const main = members.find((x) => x.primary) || members[0];
  const letter = main ? String(main.root || "").slice(0, 2) : "";
  const lines = rule === "same"
    ? [
      `Đỡ chép qua lại giữa các ổ: video nằm trên ổ có Kho thì vào Kho của ổ đó, nhanh hơn và không chiếm chỗ ổ ${letter}.`,
      `File gốc ở ổ không có Kho (như C:, Desktop) thì vào Kho chính ${letter}.`
    ]
    : [`Mọi video mới vào Kho chính ${letter}, kể cả video đang nằm trên ổ khác (phải chép qua, lâu hơn).`];
  lines.push("Video tải về: bản thay thế vào ổ của bản cũ, video của thư mục có sẵn vào ổ giữ nhiều video của thư mục đó nhất, còn lại vào Kho chính.");
  lines.push("Ổ không đủ chỗ hay đang báo sắp hỏng thì chọn ổ còn nhiều chỗ nhất và báo lý do. Hộp thoại Chuyển vào Kho đổi được cho từng thư mục, từng video.");
  return `
    <div class="vault-target-rule">
      <span class="setting-label" id="vaultTargetRuleLabel">Video mới vào Kho ở ổ nào</span>
      <div class="segmented is-fit" role="group" aria-labelledby="vaultTargetRuleLabel">
        ${vSeg("pref-target-rule", "same", "Cùng ổ với file gốc · đề xuất", rule === "same")}${vSeg("pref-target-rule", "main", `Luôn vào Kho chính (${letter})`, rule === "main")}
      </div>
      <ul class="vault-target-lines setting-hint">${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>
    </div>`;
}

function renderVaultMemberAdd(locked) {
  const u = vMembersUi();
  if (locked) return `<div class="vault-drives"><span class="muted up-small">Mở khoá Kho rồi mới thêm được ổ.</span><button type="button" class="btn small" data-screen="vault">${icon("unlock", { size: 15 })}<span>Mở khoá</span></button></div>`;
  if (!u.drives) return `<div class="vault-drives" aria-busy="true"><div class="up-bar is-indeterminate"><span></span></div><span class="muted up-small">Đang đọc các ổ đĩa…</span></div>`;
  const candidates = u.drives.filter((d) => !d.member);
  const cards = candidates.map((d) => {
    const ok = Boolean(d.add && d.add.allowed);
    const on = ok && u.pick === d.letter;
    const kind = d.label || (d.system ? "Ổ hệ thống" : d.driveType === "removable" ? "Ổ rời (USB)" : "Ổ đĩa");
    const note = !ok ? (d.add && d.add.reason) || "Không dùng được ổ này." : d.system ? "Ổ hệ thống: cài lại Windows có thể xoá mất Kho. Không đề xuất." : "Ổ gắn trong máy.";
    const usedPct = d.total ? Math.min(100, ((d.total - d.free) / d.total) * 100) : 0;
    return `
      <button type="button" class="vault-drive ${on ? "is-on" : ""} ${ok ? "" : "is-blocked"}" data-vault="member-add-pick" data-value="${escapeAttr(d.letter)}" aria-pressed="${on}" ${ok ? "" : 'aria-disabled="true"'}>
        <span class="vault-drive-head"><span class="up-radio" aria-hidden="true"></span><strong>${escapeHtml(`${d.letter} · ${kind}`)}</strong>${d.fs ? `<span class="muted up-small">${escapeHtml(d.fs)}</span>` : ""}<span class="muted up-small vault-drive-free">còn ${vBytes(d.free)}${d.total ? ` / ${vBytes(d.total)}` : ""}</span></span>
        <span class="vault-disk-bar" aria-hidden="true"><span class="is-used" style="width:${usedPct.toFixed(1)}%"></span></span>
        <span class="vault-drive-note ${ok ? (d.system ? "is-warn" : "muted") : "is-danger"} up-small">${escapeHtml(note)}</span>
      </button>`;
  }).join("");
  const picked = candidates.find((d) => d.letter === u.pick && d.add && d.add.allowed);
  return `
    <div class="vault-drives" role="group" aria-label="Tạo Kho trên ổ khác">
      <div class="setting-label">Tạo Kho trên ổ</div>
      ${u.error ? `<div class="inline-error">${escapeHtml(u.error)}</div>` : ""}
      <div class="vault-drive-list">${cards || `<span class="muted">Không thấy ổ đĩa nào khác.</span>`}</div>
      <span class="setting-hint">Dùng chung mã PIN và mã khôi phục đang có, không phải đặt lại. Thư mục Kho trên ổ mới cũng luôn ẩn trong Explorer.</span>
      <div class="vault-drive-actions">
        <button type="button" class="btn primary" data-vault="member-add" ${picked && !u.busy ? "" : "disabled"}>${u.busy === "add" ? "Đang tạo…" : picked ? `Tạo Kho trên ${escapeHtml(picked.letter)}` : "Chọn ổ"}</button>
      </div>
    </div>`;
}

/** "An toàn dữ liệu": where the copies of the lock part are, and the admin key line (own PC only). */
function renderVaultSafety() {
  const s = vs.st;
  const members = (s && s.members) || [];
  if (!s || s.status !== "ready" || !members.length) return "";
  const chip = (label, ok) => `<span class="vault-safe-chip ${ok ? "" : "is-off"}">${ok ? icon("check", { size: 12, stroke: 3 }) : icon("x", { size: 12, stroke: 3 })}${escapeHtml(label)}</span>`;
  return `
    <div class="setting-stack">
      <div class="setting-text"><span class="setting-label">Bản sao phần khoá</span><span class="setting-hint">Phần khoá là nơi giữ chìa mở Kho (đã khoá bằng mã PIN, không chứa PIN). ${members.length > 1 ? "Mỗi ổ giữ thêm bản sao phần khoá của các ổ kia, máy này giữ thêm một bản." : "Máy này giữ thêm một bản; thêm ổ khác thì mỗi ổ cũng giữ bản sao của nhau."} Phần khoá trên một ổ bị hỏng thì app tự chép lại, video không mất.</span></div>
      <div class="vault-safe-chips">${members.map((m) => chip(`Ổ ${vMemberLetter(m)}`, m.present)).join("")}${chip("Máy này", true)}</div>
    </div>
    <div class="setting-row">
      <div class="setting-text"><span class="setting-label">Báo khi ổ sắp hỏng</span><span class="setting-hint">Hỏi Windows tình trạng ổ lúc mở app và mỗi 6 giờ. Ổ báo Cảnh báo hoặc Hỏng mà có video trong Kho thì hiện băng nhắc chuyển video sang ổ khác.${vHealthLine(members)}</span></div>
      ${vSwitch("pref-disk-health", s.prefs && s.prefs.diskHealth !== false, "Báo khi ổ sắp hỏng")}
    </div>
    ${renderVaultCheckRow()}
    ${s.adminKey ? `
    <div class="setting-row">
      <div class="setting-text"><span class="setting-label">Chìa quản trị <span class="vault-tag">Chỉ máy này</span></span><span class="setting-hint">Đã gắn. Dùng khi quên cả mã PIN lẫn mã khôi phục, bằng công cụ riêng nằm ngoài app. Dòng này chỉ hiện trên máy có chìa.</span></div>
    </div>` : ""}`;
}

async function vaultMemberAction(action, value) {
  const u = vMembersUi();
  switch (action) {
    case "member-toggle":
      u.open = u.open === value ? "" : value;
      u.confirm = "";
      return render();
    case "member-add-open":
      u.adding = !u.adding;
      if (u.adding) loadVaultDriveInfo(true);
      return render();
    case "member-add-pick": {
      const d = (u.drives || []).find((x) => x.letter === value);
      if (d && d.add && d.add.allowed) {
        u.pick = value;
        render();
      }
      return undefined;
    }
    case "member-add": {
      const d = (u.drives || []).find((x) => x.letter === u.pick && x.add && x.add.allowed);
      if (!d || u.busy) return undefined;
      u.busy = "add";
      render();
      const r = await vaultApi.addMember(d.root);
      u.busy = "";
      if (!r.ok) {
        showToast(vError(r, "Không tạo được Kho trên ổ này."));
        return render();
      }
      u.adding = false;
      showToast(r.member && !r.member.created ? `Đã gắn lại Kho trên ${d.letter}` : `Đã tạo Kho trên ${d.letter}`);
      return loadVaultDriveInfo(true);
    }
    case "member-icloud": {
      if (u.busy || !u.icloud || !u.icloud.allowed) return undefined;
      u.busy = "icloud";
      render();
      const r = await vaultApi.addCloudMember();
      u.busy = "";
      const name = (u.icloud && u.icloud.provider) || "iCloud Drive";
      if (!r.ok) {
        showToast(vError(r, `Không tạo được Kho trên ${name}.`));
        return render();
      }
      showToast(r.member && !r.member.created ? `Đã gắn lại Kho trên ${name}` : `Đã tạo Kho trên ${name}`);
      return loadVaultDriveInfo(true);
    }
    case "member-remove":
    case "member-forget":
      u.confirm = `${action === "member-remove" ? "remove" : "forget"}:${value}`;
      u.open = value;
      return render();
    case "member-confirm-no":
      u.confirm = "";
      return render();
    case "member-remove-yes":
    case "member-forget-yes": {
      if (u.busy) return undefined;
      u.busy = value;
      render();
      const r = await vaultApi.removeMember(value, action === "member-forget-yes");
      u.busy = "";
      u.confirm = "";
      if (!r.ok) showToast(vError(r, "Không gỡ được ổ này."));
      else showToast(action === "member-forget-yes" ? "Kho đã thôi nhớ ổ này" : "Đã gỡ Kho khỏi ổ này");
      return loadVaultDriveInfo(true);
    }
    case "member-primary": {
      if (u.busy) return undefined;
      u.busy = `primary:${value}`;
      render();
      const r = await vaultApi.setPrimary(value);
      u.busy = "";
      if (!r.ok) showToast(vError(r, "Không đổi được Kho chính."));
      else showToast("Đã đổi Kho chính");
      return render();
    }
    default:
      return undefined;
  }
}

/** Rough size of one preview clip (H.264 480p, capped at 1.2 Mbit/s; ~0.05 MB/s in practice). */
function vaultPreviewMb(sec) {
  return Math.max(0.2, sec * 0.06);
}

function vaultPreviewMissing(sec) {
  return (vs.items || []).filter((i) => !i.broken && i.previewSec !== sec);
}

function renderVaultPreviewSetting(prefs, open) {
  const on = prefs.preview !== false;
  const sec = Number(prefs.previewSec) || 15;
  const clips = Math.max(3, Math.min(10, Math.round(sec / 3)));
  const missing = open ? vaultPreviewMissing(sec) : [];
  const running = vs.jobs.some((j) => j.type === "previews" && V_ACTIVE.has(j.status));
  const scanning = vs.jobs.some((j) => j.type === "previews" && j.options && j.options.scan && V_ACTIVE.has(j.status));
  const rescan = open ? `
        <div class="vault-prev-batch">
          <span class="setting-hint">Quét lại Kho: tìm video bị thiếu đoạn hoặc tiếng lệch hình (chỉ đọc phần mục lục của từng video, nhanh)${on ? ", tạo lại video xem trước còn thiếu hoặc bị lỗi" : ""}. Kết quả hiện trong Tiến trình.</span>
          <button type="button" class="btn small" data-vault="vault-rescan" ${scanning ? "disabled" : ""}>${scanning ? "Đang quét…" : "Quét lại Kho"}</button>
        </div>` : "";
  const other = missing.filter((i) => i.previewSec).length;
  return `
    <div class="setting-stack is-divided vault-prev">
      <div class="vault-prev-row">
        <div class="setting-text"><span class="setting-label">Video xem trước khi rê chuột</span><span class="setting-hint">Ghép vài đoạn ngắn rải đều trong video, không tiếng, 480p, mã hoá như video chính. Tạo ngay khi video vào Kho; rê chuột lên thẻ là phát ngay, không phải đọc cả video.</span></div>
        ${vSwitch("pref-preview", on, "Tự tạo video xem trước")}
      </div>
      ${on ? `
        <div class="vault-prev-len">
          <label class="setting-label" for="vaultPreviewSec">Độ dài</label>
          <input type="range" id="vaultPreviewSec" min="5" max="60" step="5" value="${sec}" aria-describedby="vaultPreviewInfo">
          <output for="vaultPreviewSec" data-vault-prev-len>${sec} giây</output>
        </div>
        <span class="setting-hint" id="vaultPreviewInfo" data-vault-prev-info>Ghép ${clips} đoạn · khoảng ${vNum(vaultPreviewMb(sec))} MB mỗi video</span>
        ${missing.length ? `
          <div class="vault-prev-batch">
            <span class="setting-hint">${missing.length} video chưa có video xem trước${other ? ` (${other} video có bản dài khác)` : ""} · ước tính ${missing.length * 4 < 60 ? "dưới 1 phút" : `khoảng ${vDuration(missing.length * 4)}`}, chạy trong Tiến trình</span>
            <button type="button" class="btn small" data-vault="make-previews" ${running ? "disabled" : ""}>${running ? "Đang tạo…" : `Tạo cho ${missing.length} video`}</button>
          </div>` : ""}` : ""}
      ${rescan}
    </div>`;
}

// ---- rendering: settings ---------------------------------------------------------------------------------

// The "Kho riêng" group of Settings: closed-row summary, status pill and the body (app.js renders the group).
function vaultSettingsGroup() {
  if (!vaultApi) return null;
  const s = vs.st;
  if (!s) return null;
  const prefs = s.prefs || {};
  const ready = s.status === "ready";
  const stats = s.stats || { count: 0, bytes: 0 };
  const parts = [];
  if (!s.configured) parts.push("Chưa chọn thư mục");
  else {
    parts.push(s.dir || "");
    if (ready) parts.push(`${stats.count} video, ${vBytes(stats.bytes)}`);
  }
  if (ready && s.hasLock) {
    parts.push(s.locked ? "đang khoá" : "khoá PIN");
    const auto = V_AUTOLOCK.find(([v]) => v === Number(prefs.autoLockMin));
    if (auto) parts.push(auto[0] ? `tự khoá sau ${auto[1]}` : "tự khoá khi thoát app");
  } else if (ready) parts.push("chưa đặt khoá");
  const plainLeft = ready && s.hasLock && !s.locked ? (stats.plain || 0) : 0;
  let pill = "";
  if (s.configured && !ready) pill = `<span class="sg-pill is-danger"><span class="sg-dot"></span>Chưa mở được Kho</span>`;
  else if (plainLeft) pill = `<span class="sg-pill is-warn">${icon("warn", { size: 13 })}${plainLeft} video chưa mã hoá</span>`;
  return { summary: parts.filter(Boolean).join(" · "), pill, body: renderVaultSettingsBody };
}

function renderVaultSettingsBody() {
  const s = vs.st;
  if (!s) return "";
  const prefs = s.prefs || {};
  const ready = s.status === "ready";
  const locked = ready && s.hasLock && s.locked;
  const busy = vaultActiveJobs().length > 0;
  const stats = s.stats || { count: 0, bytes: 0 };
  const several = ((s.members || []).length) > 1;
  const folderHint = !s.configured
    ? "Chưa chọn thư mục."
    : !ready
      ? escapeHtml((s.error && s.error.message) || "Chưa mở được Kho.")
      : several
        ? `Kho trên ${s.members.length} ổ · ${stats.count} video, ${vBytes(stats.bytes)}`
        : `${s.free ? `${vDrive(s.dir)} còn ${vBytes(s.free.free)} trống · ` : ""}${stats.count} video, ${vBytes(stats.bytes)}`;
  let lockButtons;
  if (!ready) lockButtons = `<span class="muted up-small">Mở được Kho rồi mới đặt khoá.</span>`;
  else if (!s.hasLock) lockButtons = `<button type="button" class="btn secondary" data-vault="lock-enable">${icon("lock", { size: 16 })}<span>Bật khoá…</span></button>`;
  else if (locked) lockButtons = `<button type="button" class="btn secondary" data-screen="vault">${icon("unlock", { size: 16 })}<span>Mở khoá để đổi</span></button>`;
  else {
    const plainLeft = (stats && stats.plain) || 0;
    lockButtons = `
      ${plainLeft ? (vs.encryptSettling || vaultActiveJobs().some((j) => j.type === "encrypt-all")
        ? `<span class="vault-plain-left is-busy"><span class="spinner" aria-hidden="true"></span><span>Đang mã hoá ${plainLeft} video…</span><button type="button" class="btn small ghost" data-screen="vault-jobs">Xem Tiến trình</button></span>`
        : `<span class="vault-plain-left">${icon("warn", { size: 15 })}<span>${plainLeft} video chưa mã hoá, mở được không cần PIN</span><button type="button" class="btn small primary" data-vault="encrypt-existing">Mã hoá ngay</button></span>`) : ""}
      <button type="button" class="btn small" data-vault="lock-change">${vPinSpec().kind === "text" ? "Đổi mật khẩu" : "Đổi mã PIN"}</button>
      <button type="button" class="btn small" data-vault="lock-recovery">Mã khôi phục mới</button>
      ${s.cloud
        ? `<button type="button" class="btn small danger-text" disabled title="${escapeAttr(`Kho đang nằm trong ${s.cloud.provider}: tắt khoá sẽ đưa video không mã hoá lên mây. Chuyển Kho ra khỏi ${s.cloud.provider} trước.`)}">Tắt khoá</button>`
        : `<button type="button" class="btn small danger-text" data-vault="lock-disable">Tắt khoá</button>`}`;
  }
  const formatOk = (k) => k === "keep" || !vs.encoders || Boolean(vs.encoders[k]);
  return `
    <div class="setting-row">
      <div class="setting-text"><span class="setting-hint">Thư mục video riêng tư: khoá bằng mã PIN, nén lại để tiết kiệm dung lượng, xem được trên iPhone khi đang mở.</span></div>
      <button type="button" class="btn secondary" data-screen="vault">${icon("vault", { size: 16 })}<span>Mở Kho riêng</span></button>
    </div>
    <div class="vault-settings-grid">
      <div class="vault-settings-col">
        <div class="sg-sub">Lưu trữ</div>
        <div class="setting-row">
          <div class="setting-text"><span class="setting-label">${several ? "Thư mục Kho chính" : "Thư mục Kho"}</span><span class="setting-mono" title="${escapeAttr(s.dir || "")}">${escapeHtml(s.dir || "Chưa chọn")}</span><span class="setting-hint">${folderHint}</span></div>
          <span class="vault-folder-btns">
            <button type="button" class="btn secondary" data-vault="choose-folder" title="Mở hoặc tạo một Kho khác" ${busy ? 'disabled title="Chờ các việc trong Tiến trình xong"' : ""}>${s.configured ? "Đổi…" : "Chọn…"}</button>
          </span>
        </div>
        ${ready ? renderVaultMembers({ ready, locked, busy }) : ""}
        <div class="setting-stack">
          <div class="setting-text"><span class="setting-label" id="vaultFormatLabel">Định dạng mặc định khi chuyển vào Kho</span><span class="setting-hint">${escapeHtml((V_FORMATS[prefs.format] || V_FORMATS.keep).desc)}</span></div>
          <div class="segmented is-fit" role="group" aria-labelledby="vaultFormatLabel">
            ${["keep", "hevc", "av1"].map((k) => vSeg("pref-format", k, V_FORMATS[k].name, (prefs.format || "keep") === k, !formatOk(k))).join("")}
          </div>
        </div>
        <div class="setting-stack">
          <div class="setting-text"><span class="setting-label" id="vaultQualityLabel">Chất lượng khi nén</span><span class="setting-hint">${escapeHtml((V_QUALITY[prefs.quality] || V_QUALITY.visual).desc)}</span></div>
          <div class="segmented is-fit" role="group" aria-labelledby="vaultQualityLabel">
            ${["visual", "compact"].map((k) => vSeg("pref-quality", k, V_QUALITY[k].name, (prefs.quality || "visual") === k)).join("")}
          </div>
        </div>
        <div class="setting-row">
          <div class="setting-text"><span class="setting-label">Xoá hẳn file, không qua Thùng rác</span><span class="setting-hint">Dùng chung với Tải xuống. Ở Kho: bản gốc khi chọn “Xoá bản gốc” lúc chuyển vào (đổi được cho từng lần ngay trong hộp đó). Ổ trống ngay và Thùng rác không giữ lại bản chưa mã hoá. Bản gốc chỉ bị xoá sau khi bản trong Kho đã được kiểm tra đầy đủ, và không lấy lại được.</span></div>
          ${vSwitch("pref-purge-original", state.settings ? state.settings.skipRecycleBin === true : false, "Xoá hẳn file, không qua Thùng rác")}
        </div>
        ${renderVaultPreviewSetting(prefs, ready && !locked)}
        <div class="setting-row">
          <div class="setting-text"><span class="setting-label">Gắn ảnh bìa vào file khi lấy ra khỏi Kho</span><span class="setting-hint">Ảnh bìa của video nằm luôn trong file MP4, nên Explorer, iPhone, TV đều thấy. Chỉ chép lại, không nén lại; file MKV và định dạng khác giữ nguyên.</span></div>
          ${vSwitch("pref-embed-cover", prefs.embedCover !== false, "Gắn ảnh bìa vào file khi lấy ra khỏi Kho")}
        </div>
        <div class="setting-row">
          <div class="setting-text"><span class="setting-label">Hiện trên iPhone (Remote)</span><span class="setting-hint">Chỉ khi Kho đang mở trên máy tính. Khoá Kho là iPhone mất quyền xem ngay.</span></div>
          ${vSwitch("pref-remote", prefs.remote !== false, "Hiện Kho riêng trên iPhone")}
        </div>
        <div class="setting-row">
          <div class="setting-text"><span class="setting-label">Cho phép mở khoá từ iPhone</span><span class="setting-hint">Nhập mã PIN (và mã 6 số nếu đã bật) ngay trên Remote khi Kho đang khoá. Chỉ qua kết nối an toàn (HTTPS); nhập sai được tính chung với máy tính.</span></div>
          ${vSwitch("pref-remote-unlock", prefs.remote !== false && prefs.remoteUnlock !== false, "Cho phép mở khoá Kho riêng từ iPhone", prefs.remote === false)}
        </div>
      </div>
      <div class="vault-settings-col">
        <div class="sg-sub">Bảo mật</div>
        <div class="setting-stack">
          <div class="setting-text"><span class="setting-label">Khoá Kho</span><span class="setting-hint">${ready && s.hasLock ? (s.deviceProtected ? `Đang bật · video được mã hoá, ${vPinSpec().kind === "text" ? "mật khẩu" : "mã PIN"} gắn với máy này (Windows bảo vệ).` : "Đang bật · video được mã hoá.") : "Đang tắt · ai mở thư mục Kho cũng xem được video."}</span></div>
          <div class="vault-lock-buttons">${lockButtons}</div>
        </div>
        <div class="setting-stack">
          <div class="setting-text"><span class="setting-label" id="vaultAutoLockLabel">Tự khoá khi không dùng</span><span class="setting-hint">Không khoá giữa lúc đang xem video. Việc đang chạy (chuyển, nén video) vẫn chạy tiếp khi Kho khoá.</span></div>
          <div class="segmented is-fit vault-seg-4" role="group" aria-labelledby="vaultAutoLockLabel">
            ${V_AUTOLOCK.map(([v, label]) => vSeg("pref-autolock", String(v), label, Number(prefs.autoLockMin) === v, !(ready && s.hasLock))).join("")}
          </div>
        </div>
        <div class="setting-row">
          <div class="setting-text"><span class="setting-label">Khoá khi khoá màn hình Windows</span><span class="setting-hint">Cả khi máy ngủ (Sleep).</span></div>
          ${vSwitch("pref-screenlock", prefs.lockOnScreenLock !== false, "Khoá khi khoá màn hình Windows", !(ready && s.hasLock))}
        </div>
        <div class="setting-row">
          <div class="setting-text"><span class="setting-label">Máy ngủ vẫn chạy tiếp việc của Kho</span><span class="setting-hint">Kho vẫn khoá, mở app phải nhập PIN; việc đang nén chạy tiếp khi máy thức, không cần PIN. Tắt: việc chờ bạn nhập PIN.</span></div>
          ${vSwitch("pref-sleepwork", prefs.sleepKeepsWork !== false, "Máy ngủ vẫn chạy tiếp việc của Kho", !(ready && s.hasLock))}
        </div>
        ${renderVaultSecurity(s, prefs, ready, locked)}
        ${renderVaultSafety()}
        ${renderVaultKnownList(true)}
      </div>
    </div>
  `;
}

/** Cài đặt › Kho riêng › Bảo mật (bảng S): loại mã, mã một lần, khoá khi thu xuống khay, phím khẩn cấp, nhật ký. */
function renderVaultSecurity(s, prefs, ready, locked) {
  const open = ready && s.hasLock && !locked;
  const totp = s.totp || {};
  const spec = vPinSpec();
  const pinWord = spec.kind === "text" ? "mật khẩu" : `mã PIN ${spec.length} số`;
  const askMode = prefs.totpAsk || "start12";
  const cannot = !ready ? "Mở được Kho rồi mới đổi." : !s.hasLock ? "Bật khoá trước." : locked ? "Mở khoá Kho để đổi." : "";
  const pinLegacy = s.hasLock && spec.kind === "digits" && spec.length === 4;
  const totpRow = totp.on
    ? `
        <div class="setting-stack">
          <div class="setting-text"><span class="setting-label">Mã một lần 6 số <span class="sg-pill is-ok vault-pill-inline">Đang bật</span></span><span class="setting-hint">Hỏi sau ${escapeHtml(pinWord)}. Mở từ iPhone luôn hỏi; lấy video ra, tắt khoá, đổi mã PIN, tạo mã khôi phục mới cũng hỏi.</span></div>
          <div class="segmented is-fit" role="group" aria-label="Khi nào hỏi mã 6 số">
            ${[["start12", "Mở app + mỗi 12 giờ"], ["each", "Mỗi lần mở Kho"], ["day", "Mỗi ngày một lần"]].map(([k, label]) => vSeg("pref-totp-ask", k, label, askMode === k, !open)).join("")}
          </div>
          ${open ? `<div class="vault-lock-buttons"><button type="button" class="btn small" data-vault="totp-move">Chuyển sang điện thoại khác…</button><button type="button" class="btn small danger-text" data-vault="totp-off">Tắt mã một lần…</button></div>` : `<span class="muted up-small">${escapeHtml(cannot)}</span>`}
        </div>`
    : `
        <div class="setting-row">
          <div class="setting-text"><span class="setting-label">Mã một lần 6 số</span><span class="setting-hint">Dùng Google Authenticator hay ứng dụng xác thực khác. Người biết mã PIN mà không cầm điện thoại của bạn vẫn không mở được Kho.</span></div>
          <button type="button" class="btn secondary" data-vault="totp-on" ${open ? "" : `disabled title="${escapeAttr(cannot)}"`}>Bật…</button>
        </div>`;
  return `
        <div class="sg-sub">Bảo mật mở khoá</div>
        ${s.hasLock ? `
        <div class="setting-row">
          <div class="setting-text"><span class="setting-label">Loại mã của máy này</span><span class="setting-hint">${pinLegacy ? "Đang dùng 4 số (cách cũ). Nên đổi sang 6 số trở lên: dò hết 4 số chỉ mất vài phút." : `Đang dùng ${escapeHtml(pinWord)}.`} Đổi loại mã trong “Đổi mã PIN”.</span></div>
          ${pinLegacy ? `<span class="sg-pill is-warn">${icon("warn", { size: 13 })}4 số</span>` : ""}
        </div>` : ""}
        ${totpRow}
        <div class="setting-row">
          <div class="setting-text"><span class="setting-label">Khoá khi thu xuống khay</span><span class="setting-hint">Bấm X để ẩn app, Kho khoá luôn. Việc đang chạy vẫn chạy tiếp.</span></div>
          ${vSwitch("pref-tray-lock", prefs.lockOnTray !== false, "Khoá Kho khi thu xuống khay", !(ready && s.hasLock))}
        </div>
        <div class="setting-stack">
          <div class="setting-row vault-row-flat">
            <div class="setting-text"><span class="setting-label">Phím khẩn cấp</span><span class="setting-hint">Bấm ở bất kỳ đâu, cả khi đang ở app khác: Kho khoá ngay, video dừng, cửa sổ ẩn xuống khay, không hiện thông báo.</span></div>
            ${vSwitch("pref-panic", prefs.panicOn !== false, "Phím khẩn cấp")}
          </div>
          <div class="vault-panic-row"><span class="vault-kbd-row">${vKeyCaps(prefs.panicKey || "Control+Alt+L")}</span><button type="button" class="btn small" data-vault="panic-change" ${prefs.panicOn === false ? "disabled" : ""}>Đổi phím…</button>${s.panicProblem ? `<span class="inline-error">${escapeHtml(s.panicProblem)}</span>` : ""}</div>
        </div>
        <div class="setting-row">
          <div class="setting-text"><span class="setting-label">Báo khi có người nhập sai</span><span class="setting-hint">Hiện thông báo Windows khi có người nhập sai mã từ iPhone. Trên máy này: báo ở lần mở khoá kế tiếp.</span></div>
          ${vSwitch("pref-notify-wrong", prefs.notifyWrong !== false, "Báo khi có người nhập sai")}
        </div>
        <div class="setting-row">
          <div class="setting-text"><span class="setting-label">Nhật ký mở khoá</span><span class="setting-hint">Giờ mở, khoá, nhập sai và từ đâu. Không ghi tên video hay mã đã nhập.</span></div>
          <button type="button" class="btn secondary" data-vault="unlock-log" ${ready ? "" : "disabled"}>Xem…</button>
        </div>`;
}

// ---- rendering: dialogs --------------------------------------------------------------------------------

function vaultModalKey() {
  const m = vs.modal;
  if (!m) return "";
  // The cover dialog fills in frame by frame: one key for its whole life (no re-opening animation).
  return `vault-${m.type}${m.loading && m.type !== "cover" ? ":loading" : ""}`;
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
    case "move": return renderVaultMoveDialog(m);
    case "add-to": return renderVaultAddToDialog(m);
    case "folder-edit": return renderVaultFolderEditDialog(m);
    case "cover": return renderVaultCoverDialog(m);
    case "subs": return renderVaultSubsDialog(m);
    case "run-now": return renderVaultRunNowDialog(m);
    case "delete": return renderVaultDeleteDialog(m);
    case "export": return renderVaultExportDialog(m);
    case "drive-move": return renderVaultDriveMoveDialog(m);
    case "check": return renderVaultCheckDialog(m);
    case "lock-jobs": return renderVaultLockJobsDialog();
    case "totp": return renderVaultTotpDialog(m);
    case "auth": return renderVaultAuthDialog(m);
    case "unlock-log": return renderVaultLogDialog(m);
    case "panic-key": return renderVaultPanicDialog(m);
    case "cloud-play": return renderVaultCloudPlayDialog(m);
    case "cloud-import": return renderVaultCloudImportDialog(m);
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

/** Rows grouped by where they came from: each dropped folder, then the files picked on their own. */
function vaultImportSources(m) {
  const map = new Map();
  m.prep.files.forEach((f, i) => {
    const key = f.source || "";
    if (!map.has(key)) {
      const name = key ? (f.group || key.split(/[\\/]/).filter(Boolean).pop() || key) : "File lẻ";
      map.set(key, { key, name, folder: Boolean(key), idx: [], defaultDest: key ? name : (f.group || "") });
    }
    map.get(key).idx.push(i);
  });
  const list = [...map.values()];
  return [...list.filter((s) => s.folder), ...list.filter((s) => !s.folder)];
}

function vaultImportDest(m, source) {
  if (Object.prototype.hasOwnProperty.call(m.dest || {}, source.key)) return m.dest[source.key];
  return typeof m.into === "string" ? m.into : source.defaultDest;
}

// ---- Kho trên nhiều ổ: the "Ổ" column (bảng K) ----------------------------------------------------------

/** The drives of the Kho when it spans several, else null (a single drive: no "Ổ" column). */
function vImpDrives(m) {
  const d = m && m.prep && m.prep.drives;
  return d && d.length > 1 ? d : null;
}

function vImpDrive(m, id) {
  return (vImpDrives(m) || []).find((d) => d.id === id) || null;
}

const vImpLetter = (d) => (d && d.root ? d.root.slice(0, 2).toUpperCase() : "");

/** Where a video goes when its own row was not changed: its folder's pick, else the rule's suggestion. */
function vImpRowDefault(m, f) {
  const key = f.source || "";
  if (m.drive && m.drive[key]) return m.drive[key];
  return (f.suggest && f.suggest.memberId) || "";
}

function vImpDriveOf(m, f) {
  return (m.rowDrive && m.rowDrive[f.i]) || vImpRowDefault(m, f);
}

/** The drive in a folder's "Ổ" box: picked for it, else where most of its videos go. */
function vImpGroupDrive(m, source) {
  if (m.drive && m.drive[source.key]) return m.drive[source.key];
  const count = new Map();
  for (const i of source.idx) {
    const id = vImpRowDefault(m, m.prep.files[i]);
    if (id) count.set(id, (count.get(id) || 0) + 1);
  }
  let best = "";
  let n = 0;
  for (const [id, c] of count) if (c > n) [best, n] = [id, c];
  const primary = (vImpDrives(m) || []).find((d) => d.primary);
  return best || (primary ? primary.id : "");
}

/** Storing on the Kho of the file's own disk is a rename (no copy) when the original goes away and nothing changes. */
function vImpSameDisk(m, f) {
  return vImpDrives(m) ? Boolean(f.onMember && f.onMember === vImpDriveOf(m, f)) : Boolean(f.sameVolume);
}

/** { memberId, memberNote } sent with a video (multi-drive only); the note is shown in the job's details. */
function vImpTarget(m, f) {
  if (!vImpDrives(m)) return {};
  const memberId = vImpDriveOf(m, f);
  const note = f.suggest && f.suggest.memberId === memberId ? f.suggest.reason || "" : "";
  return { memberId, memberNote: note };
}

function vImpSetGroupDrive(m, key, id) {
  m.drive = { ...(m.drive || {}), [key]: id };
  const rows = { ...(m.rowDrive || {}) };
  for (const f of m.prep.files) if ((f.source || "") === key && rows[f.i] === id) delete rows[f.i];
  m.rowDrive = rows;
}

function vImpSetRowDrive(m, index, id) {
  const f = m.prep.files[index];
  if (!f) return;
  const rows = { ...(m.rowDrive || {}) };
  if (id === vImpRowDefault(m, f)) delete rows[index];
  else rows[index] = id;
  m.rowDrive = rows;
}

/** The line under a folder: why its videos go where they go (another disk = a slower copy). */
function vImpHint(m, source, groupDrive) {
  const p = m.prep;
  const files = source.idx.map((i) => p.files[i]).filter((f) => !f.error);
  if (!files.length) return "";
  const roots = new Set(files.map((f) => f.path.slice(0, 2).toUpperCase()));
  if (roots.size > 1) return "";
  const src = [...roots][0];
  const target = vImpDrive(m, groupDrive);
  if (!target) return "";
  const to = vImpLetter(target);
  const toLabel = target.primary ? `Kho chính ${to}` : `Kho ổ ${to}`;
  const on = files[0].onMember ? vImpDrive(m, files[0].onMember) : null;
  if (on && on.id === target.id) return "";
  if (!on) return target.primary ? `Ổ ${src} không có Kho → vào Kho chính ${to}` : `Ổ ${src} không có Kho · đang chọn Kho ổ ${to}`;
  if (on.failing) return `Ổ ${src} đang báo sắp hỏng → vào ${toLabel}, phải chép sang nên lâu hơn`;
  const why = files.find((f) => f.suggest && f.suggest.reason && f.suggest.memberId === target.id);
  if (why) return why.suggest.reason;
  return `File gốc ở ổ ${src} → phải chép sang ổ ${to}, lâu hơn`;
}

/** The options of an "Ổ" box: a failing drive or one that is away takes no new videos. */
function vImpDriveOptions(m, selected) {
  return (vImpDrives(m) || []).map((d) => {
    const off = d.failing || !d.present;
    const label = `${vImpLetter(d)}${d.failing ? " · sắp hỏng" : !d.present ? " · không thấy ổ" : ""}`;
    return `<option value="${escapeAttr(d.id)}" ${d.id === selected ? "selected" : ""} ${off ? "disabled" : ""}>${escapeHtml(label)}</option>`;
  }).join("");
}

/** Drives that would end up short: [{ drive, load }] (need + the reserve ViSUBLY always keeps). */
function vImpOver(m, est) {
  const reserve = (m.prep && m.prep.reserveBytes) || 0;
  const out = [];
  for (const [id, load] of est.byDrive || []) {
    const d = vImpDrive(m, id);
    if (d && d.free && load.need + reserve > d.free.free) out.push({ drive: d, load });
  }
  return out;
}

/** The drive that can take a short drive's videos: here, healthy, with room for them on top of its own. */
function vImpFixTarget(m, est, over) {
  const reserve = (m.prep && m.prep.reserveBytes) || 0;
  const room = (d) => (d.free ? d.free.free : 0) - reserve - ((est.byDrive.get(d.id) || { need: 0 }).need);
  return (vImpDrives(m) || [])
    .filter((d) => d.id !== over.drive.id && d.present && !d.failing && room(d) >= over.load.need)
    .sort((a, b) => room(b) - room(a))[0] || null;
}

/** Size and time for one format. Speeds are rough (x real time) and shown as estimates. */
function vaultImportEstimateFor(m, format) {
  const files = vaultImportChosen(m);
  const encrypted = m.prep && m.prep.encrypted;
  const ratio = format === "av1" ? 0.45 : format === "hevc" ? 0.6 : 1;
  let need = 0;
  let bytes = 0;
  let duration = 0;
  const multi = Boolean(vImpDrives(m));
  const byDrive = new Map(); // drive id -> { n, need, copy } (multi-drive)
  for (const f of files) {
    bytes += f.size || 0;
    duration += f.duration || 0;
    const rename = format === "keep" && !encrypted && m.deleteOriginal && vImpSameDisk(m, f); // a plain rename
    const add = rename ? 0 : (f.size || 0) * ratio;
    need += add;
    if (multi) {
      const id = vImpDriveOf(m, f);
      const load = byDrive.get(id) || { n: 0, need: 0, copy: 0 };
      load.n += 1;
      load.need += add;
      if (!rename) load.copy += f.size || 0;
      byDrive.set(id, load);
    }
  }
  let seconds = 0;
  if (format === "keep") {
    // One copy lane per drive: drives copy side by side, so the busiest one sets the time.
    seconds = multi ? Math.max(0, ...[...byDrive.values()].map((l) => l.copy)) / (180 * 1024 * 1024) : bytes / (180 * 1024 * 1024);
  } else {
    const enc = vs.encoders && vs.encoders[format];
    const speed = enc ? (enc.hw ? (enc.profile === "uhq" ? 2 : 5) : format === "av1" ? 0.8 : 0.6) : 0;
    seconds = speed ? duration / speed + files.length * 30 : 0; // + quality check per video
  }
  return { files, need, size: bytes, duration, seconds, byDrive };
}

/** "08:15 hôm nay" or "08:15 01/12" for a past time (ms). */
function vClock(ts) {
  const d = new Date(ts);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date().toDateString() ? `${hm} hôm nay` : `${hm} ${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** Wall-clock time (HH:MM) when something taking `seconds` from now finishes. */
function vClockAt(seconds) {
  const d = new Date(Date.now() + seconds * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function vaultImportEstimate(m) {
  return vaultImportEstimateFor(m, m.format);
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
  const total = p.free ? p.free.total : null;
  const short = free !== null && est.need + (p.reserveBytes || 0) > free;
  const encoders = vs.encoders;
  const sources = vaultImportSources(m);
  const existing = vaultGroupNames();
  const filter = m.filter || "all";
  const dupCount = p.files.filter((f) => f.duplicateOf && !f.error).length;
  const errCount = p.files.filter((f) => f.error).length;
  const showRow = (f) => (filter === "dup" ? Boolean(f.duplicateOf) && !f.error : filter === "error" ? Boolean(f.error) : true);
  const chosen = est.files.length;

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
      else line = `Nén bằng ${enc.label}${enc.profile === "uhq" ? " · chế độ nén kỹ nhất của card" : enc.hw ? " · nhanh" : k === "av1" ? " · chậm" : " · chậm"}`;
    }
    const e = vaultImportEstimateFor(m, k);
    const estText = chosen && !blocked ? `${k === "keep" ? "" : "≈ "}${vBytes(e.need)}${e.seconds ? ` · ${e.seconds < 60 ? "dưới 1 phút" : `khoảng ${vDuration(e.seconds)}`}` : ""}` : "";
    return `
      <button type="button" class="vault-format ${on ? "is-on" : ""} ${blocked ? "is-blocked" : ""}" data-vault="import-format" data-value="${k}" aria-pressed="${on}" ${blocked ? "disabled" : ""}>
        <span class="vault-format-title"><span class="up-radio" aria-hidden="true"></span><strong>${V_FORMATS[k].name}</strong>${estText ? `<span class="vault-format-est">${escapeHtml(estText)}</span>` : ""}</span>
        <span class="vault-format-desc">${V_FORMATS[k].desc}</span>
        ${line ? `<span class="vault-format-enc ${blocked ? "is-danger" : ""}">${escapeHtml(line)}</span>` : ""}
      </button>`;
  };
  const formatBlocked = m.format !== "keep" && ((encoders && !encoders[m.format]) || !vaultCanPlay(m.format));

  const drives = vImpDrives(m);
  const row = (f, i, gDrive) => {
    const checked = !f.error && !m.exclude.includes(i);
    const rDrive = drives && !f.error ? vImpDriveOf(m, f) : "";
    const diff = Boolean(rDrive && rDrive !== gDrive);
    const info = [vBytes(f.size), f.duration ? formatClock(f.duration) : "", vRes(f), vCodec({ format: "keep", videoCodec: f.videoCodec }), f.hdr ? "HDR" : ""].filter(Boolean).join(" · ");
    // Subtitles going in with the video: one chip each (× takes it off), "+ Phụ đề" picks more; a subtitle file
    // dropped on the row lands here too.
    const subs = (f.subtitles || []).map((x, k) => `<span class="vault-tag vault-imp-sub" title="${escapeAttr(x.path)}">${icon("captions", { size: 13 })}<span class="vault-imp-subname">${escapeHtml(x.name)}</span><button type="button" class="vault-imp-subx" data-vault="import-sub-remove" data-value="${i}:${k}" aria-label="Bỏ phụ đề ${escapeAttr(x.name)}" title="Bỏ phụ đề này">${icon("x", { size: 12, stroke: 2.4 })}</button></span>`).join("");
    const subAdd = !f.error && (f.subtitles || []).length < V_MAX_SUBS
      ? `<button type="button" class="vault-imp-subadd" data-vault="import-sub-add" data-value="${i}" title="Chọn file phụ đề (SRT, VTT, ASS) cho video này, hoặc kéo thả file vào dòng này">${icon("plus", { size: 12, stroke: 2.4 })}Phụ đề</button>`
      : "";
    const tags = [
      subs,
      f.embeddedSubtitles ? `<span class="vault-tag">phụ đề trong file</span>` : "",
      f.duplicateOf ? `<span class="vault-tag is-warn" title="${escapeAttr(f.duplicateOf)}">Đã có trong Kho</span>` : "",
      // Only on iCloud Drive / OneDrive: not read to list it (no length, resolution); the import downloads it first.
      f.cloud && f.cloud.only ? `<span class="vault-tag is-warn" title="${escapeAttr(`Video chỉ có trên ${f.cloud.provider}: khi chuyển vào Kho, cả file được tải về trước`)}">${icon("cloud", { size: 13 })}Trên ${escapeHtml(f.cloud.provider)}</span>` : "",
      f.error ? "" : vImpGapTag(f.gaps),
      f.error ? `<span class="vault-tag is-danger">${escapeHtml(f.error.message)}</span>` : ""
    ].join("");
    const gapNote = !f.error && f.gaps && (f.gaps.level === "warn" || f.gaps.level === "red")
      ? `<span class="vault-row-note ${f.gaps.level === "red" ? "is-danger" : "is-warn"}">${escapeHtml(vGapText(f.gaps))}</span>`
      : "";
    return `
      <label class="vault-import-row ${f.error ? "is-error" : ""} ${checked ? "" : "is-off"}" ${f.error ? "" : `data-vault-imp-row="${i}"`}>
        <input type="checkbox" data-vault-include="${i}" ${checked ? "checked" : ""} ${f.error ? "disabled" : ""} aria-label="${escapeAttr(f.name)}">
        <span class="vault-import-text">
          <strong title="${escapeAttr(f.path)}">${escapeHtml(f.name)}</strong>
          <span class="vault-imp-info"><span class="muted up-small">${escapeHtml(info)}</span>${f.error ? "" : vImpSubTag(f, i)}</span>
          ${tags || subAdd ? `<span class="vault-imp-tags">${tags}${subAdd}</span>` : ""}
          ${gapNote}
        </span>
        ${rDrive ? `<select class="input vault-imp-drv is-row ${diff ? "is-diff" : "is-quiet"}" data-vault-rowdrive="${i}" aria-label="Ổ lưu ${escapeAttr(f.name)}">${vImpDriveOptions(m, rDrive)}</select>` : ""}
      </label>`;
  };

  const groups = sources.map((s) => {
    const visible = s.idx.filter((i) => showRow(p.files[i]));
    if (!visible.length) return "";
    const eligible = s.idx.filter((i) => !p.files[i].error);
    const on = eligible.filter((i) => !m.exclude.includes(i));
    const checkState = !on.length ? "false" : on.length === eligible.length ? "true" : "mixed";
    const size = on.reduce((sum, i) => sum + (p.files[i].size || 0), 0);
    const open = filter !== "all" || !(m.collapsed || []).includes(s.key);
    const dest = vaultImportDest(m, s);
    const opt = (value, label) => `<option value="${escapeAttr(value)}" ${dest === value ? "selected" : ""}>${escapeHtml(label)}</option>`;
    const options = [
      s.folder ? opt(s.name, existing.includes(s.name) ? "Thư mục cùng tên (đã có)" : "Thư mục mới cùng tên") : "",
      ...existing.filter((n) => !(s.folder && n === s.name)).map((n) => opt(n, `Gộp vào “${n}”`)),
      opt("", "Để ngoài · Video lẻ")
    ].join("");
    const destLabel = dest === "" ? "Video lẻ" : existing.includes(dest) ? `thư mục “${dest}”` : `thư mục mới “${dest}”`;
    const gDrive = drives ? vImpGroupDrive(m, s) : "";
    const hint = drives ? vImpHint(m, s, gDrive) : "";
    return `
      <section class="vault-imp-group ${open ? "is-open" : ""}">
        <div class="vault-imp-ghead">
          <button type="button" class="vault-imp-chev" data-vault="import-group-toggle" data-value="${escapeAttr(s.key)}" aria-expanded="${open}" aria-label="${open ? "Thu gọn" : "Mở"} ${escapeAttr(s.name)}">${icon("chevronRight", { size: 16, stroke: 2.2 })}</button>
          <button type="button" class="vault-gcheck" role="checkbox" aria-checked="${checkState}" data-vault="import-group-check" data-value="${escapeAttr(s.key)}" aria-label="Chọn cả ${escapeAttr(s.name)}" ${eligible.length ? "" : "disabled"}><span></span></button>
          <span class="vault-imp-gicon">${icon(s.folder ? "folder" : "video", { size: 18 })}</span>
          <span class="vault-imp-gtext"><strong title="${escapeAttr(s.name)}">${escapeHtml(s.name)}${drives ? `<span class="muted vault-imp-gcount is-inline"> · ${on.length}/${s.idx.length} · ${vBytes(size)}</span>` : ""}</strong><span class="muted up-small" title="${escapeAttr(s.key)}">${escapeHtml(s.folder ? s.key : `${s.idx.length} file chọn riêng`)}</span></span>
          ${drives ? "" : `<span class="muted up-small vault-imp-gcount">${on.length}/${s.idx.length} · ${vBytes(size)}</span>`}
          <label class="vault-imp-dest"><span class="muted up-small" aria-hidden="true">Vào</span><span class="sr-only">Đưa ${escapeHtml(s.name)} vào</span><select class="input" data-vault-dest="${escapeAttr(s.key)}">${options}</select></label>
          ${drives ? `<label class="vault-imp-dest"><span class="muted up-small" aria-hidden="true">Ổ</span><span class="sr-only">Lưu ${escapeHtml(s.name)} vào Kho trên ổ</span><select class="input vault-imp-drv" data-vault-gdrive="${escapeAttr(s.key)}">${vImpDriveOptions(m, gDrive)}</select></label>` : ""}
        </div>
        ${hint ? `<div class="vault-imp-hint up-small">${escapeHtml(hint)}</div>` : ""}
        ${open ? `<div class="vault-imp-rows">${visible.map((i) => row(p.files[i], i, gDrive)).join("")}</div>` : `<div class="vault-imp-closed muted up-small">${on.length} video sẽ vào: ${escapeHtml(destLabel)}${drives ? ` · Kho ổ ${escapeHtml(vImpLetter(vImpDrive(m, gDrive)))}` : ""}</div>`}
      </section>`;
  }).join("");

  const notes = [
    p.skipped ? `Bỏ qua ${p.skipped} file không phải video.` : "",
    p.truncated ? "Chỉ lấy 500 video đầu tiên." : ""
  ].filter(Boolean);
  const folderCount = sources.filter((s) => s.folder).length;
  const looseCount = sources.filter((s) => !s.folder).reduce((sum, s) => sum + s.idx.length, 0);
  const sub = [folderCount ? `${folderCount} thư mục` : "", looseCount ? `${looseCount} file lẻ` : "", `${p.files.length} video`, vBytes(p.files.reduce((sum, f) => sum + (f.size || 0), 0))].filter(Boolean).join(" · ");
  const chip = (key, label, count) => `<button type="button" class="vault-chip ${filter === key ? "is-on" : ""}" data-vault="import-filter" data-value="${key}" aria-pressed="${filter === key}">${label}${count !== null ? ` ${count}` : ""}</button>`;
  const usedPct = total ? Math.min(100, ((total - free) / total) * 100) : 0;
  const needPct = total ? Math.min(100 - usedPct, (est.need / total) * 100) : 0;
  const keepAwake = state.settings ? state.settings.keepAwakeUntilDone !== false : true;
  const overs = drives ? vImpOver(m, est) : [];
  return vDialog(`
    ${vDialogHead("Chuyển vào Kho riêng", sub)}
    <div class="vault-imp-body">
      <div class="vault-imp-left">
        <div class="vault-imp-tools">
          <div class="vault-chips" role="group" aria-label="Lọc danh sách">
            ${chip("all", "Tất cả", p.files.length)}${dupCount ? chip("dup", "Trùng", dupCount) : ""}${errCount ? chip("error", "Lỗi", errCount) : ""}
          </div>
          <span class="muted up-small">Đã chọn ${chosen}/${p.files.length} · ${vBytes(est.size)}${drives ? " · Cột Ổ: Kho trên ổ nào sẽ giữ video" : ""}</span>
          <button type="button" class="btn small ghost" data-vault="import-all">${m.exclude.length ? "Chọn tất cả" : "Bỏ chọn tất cả"}</button>
        </div>
        <div class="vault-imp-list">${groups || `<div class="vault-imp-empty muted">Không có video nào khớp bộ lọc.</div>`}</div>
        ${renderVaultImportUnmatched(m)}
        ${m.merging ? `<div class="muted up-small">Đang đọc các file vừa thả…</div>` : ""}
        ${notes.length ? `<div class="muted up-small">${notes.map(escapeHtml).join(" ")}</div>` : ""}
      </div>
      <div class="vault-imp-right">
        <div class="up-block">
          <div class="up-label">Định dạng trong Kho</div>
          <div class="vault-formats is-stack">${["keep", "hevc", "av1"].map(formatCard).join("")}</div>
        </div>
        ${m.format !== "keep" ? `
          <div class="up-block">
            <div class="up-label">Chất lượng</div>
            <div class="up-chips">${["visual", "compact"].map((k) => `<button type="button" class="up-chip ${m.quality === k ? "is-on" : ""}" data-vault="import-quality" data-value="${k}" aria-pressed="${m.quality === k}">${V_QUALITY[k].name}</button>`).join("")}</div>
            <span class="muted up-small">${escapeHtml(V_QUALITY[m.quality].desc)} Không giữ được chất lượng, hoặc nhỏ đi chưa tới 10 %, thì giữ nguyên bản gốc.</span>
          </div>` : ""}
        <label class="vault-check-row">
          <input type="checkbox" data-vault-toggle="deleteOriginal" ${m.deleteOriginal ? "checked" : ""}>
          <span><strong>Xoá bản gốc</strong><span class="muted up-small">Chỉ xoá sau khi bản trong Kho đã được kiểm tra đầy đủ. File phụ đề nằm cạnh video cũng được xoá; phụ đề chọn từ thư mục khác thì giữ nguyên.</span></span>
        </label>
        ${m.deleteOriginal ? `<label class="vault-check-row is-sub">
          <input type="checkbox" data-vault-toggle="purge" ${m.purge ? "checked" : ""}>
          <span><strong>Xoá hẳn, không qua Thùng rác</strong><span class="muted up-small">${escapeHtml(vPurgeHint(Boolean(m.purge), Boolean(p.encrypted), m.format))}</span></span>
        </label>` : ""}
        <div class="vault-imp-awake">
          <span><strong>Giữ máy chạy tới khi xong</strong><span class="muted up-small">Khoá máy, tắt màn hình vẫn chạy. Dùng chung với Tải xuống.</span></span>
          <button type="button" class="switch ${keepAwake ? "is-on" : ""}" role="switch" aria-checked="${keepAwake}" aria-label="Giữ máy chạy tới khi xong" data-vault="import-awake"><span class="switch-knob"></span></button>
        </div>
        ${drives ? renderVaultImportTargets(m, est) : free !== null ? `
          <div class="vault-disk" aria-label="Dung lượng ổ chứa Kho">
            <div class="vault-disk-head"><strong>${escapeHtml(vDrive(vs.st && vs.st.dir))}</strong><span class="muted up-small">còn ${vBytes(free)}${total ? ` / ${vBytes(total)}` : ""}</span></div>
            <div class="vault-disk-bar"><span class="is-used" style="width:${usedPct.toFixed(1)}%"></span><span class="is-need ${short ? "is-over" : ""}" style="width:${needPct.toFixed(1)}%"></span></div>
            <span class="muted up-small">Cần ${m.format === "keep" ? "" : "khoảng "}${vBytes(est.need)} · sau khi xong còn ${vBytes(Math.max(0, free - est.need))}${est.seconds && chosen ? ` · xong khoảng ${vClockAt(est.seconds)} (${est.seconds < 60 ? "dưới 1 phút" : vDuration(est.seconds)})` : ""}</span>
          </div>` : ""}
      </div>
    </div>
    <div class="vault-import-foot">
      ${drives ? renderVaultImportOver(m, est, overs) : short ? `<div class="up-warn is-over" role="alert">${icon("warn", { size: 16 })}<span>Ổ chứa Kho có thể không đủ chỗ (ViSUBLY luôn chừa ${vBytes(p.reserveBytes)} dự phòng và tự dừng khi ổ sắp đầy).</span></div>` : ""}
      ${m.error ? `<div class="inline-error">${escapeHtml(m.error)}</div>` : ""}
      ${m.gapAsk ? renderVaultImportGapAsk(m) : `<div class="up-dialog-actions">
        <span class="muted up-small vault-imp-note">${drives && est.seconds && chosen ? `Xong khoảng ${vClockAt(est.seconds)} (${est.seconds < 60 ? "dưới 1 phút" : vDuration(est.seconds)})${est.byDrive.size > 1 ? ` · ${est.byDrive.size} ổ chép song song` : ""}. ` : ""}${p.encrypted ? `${icon("lock", { size: 13 })} Video được mã hoá trong Kho.` : "Kho chưa bật khoá: video được chép nguyên."} Chạy nền trong Tiến trình, vẫn dùng app bình thường.</span>
        <button type="button" class="btn ghost" data-vault="modal-close">Huỷ</button>
        <button type="button" class="btn primary" data-vault="import-submit" ${!chosen || m.busy || formatBlocked || overs.length ? "disabled" : ""}>${m.busy ? "Đang bắt đầu…" : overs.length ? "Không đủ chỗ trên ổ" : `Chuyển ${chosen} video vào Kho`}</button>
      </div>`}
    </div>
  `, { cls: "vault-import" });
}

/**
 * Thẻ Sub on an import row, next to the codec. On by itself while subtitle files go in with the video (or the file
 * holds subtitle tracks); otherwise a switch for a video whose subtitles are already in the picture.
 */
function vImpSubTag(f, i) {
  const files = (f.subtitles || []).length;
  if (files || f.embeddedSubtitles) {
    const why = files ? `${files} file phụ đề đi kèm` : "Phụ đề nằm trong file video";
    return `<span class="vault-subtag is-on is-auto" title="${escapeAttr(`${why}: thẻ Sub tự bật`)}">${icon("captions", { size: 12 })}SUB</span>`;
  }
  const on = f.subMark === true;
  return `<button type="button" class="vault-subtag ${on ? "is-on" : ""}" data-vault="import-submark" data-value="${i}" aria-pressed="${on}" title="${on ? "Bỏ thẻ Sub" : "Video đã có phụ đề sẵn (in trong hình)? Bấm để gắn thẻ Sub"}">${icon(on ? "captions" : "plus", { size: 12 })}SUB</button>`;
}

/** Hint under "Xoá hẳn, không qua Thùng rác" in the import dialog (default: settings.skipRecycleBin). */
function vPurgeHint(on, encrypted, format) {
  if (!on) {
    return `Đang để bản gốc vào Thùng rác: lấy lại được, nhưng ổ chưa trống cho tới khi dọn Thùng rác.${encrypted ? " Bản nằm trong Thùng rác không được mã hoá." : ""}`;
  }
  return `Ổ trống ngay${encrypted ? ", Thùng rác không giữ bản chưa mã hoá" : ""}. Không lấy lại được.${format !== "keep" ? " Video được nén lại thì chỉ còn bản đã nén trong Kho." : ""}`;
}

/** Asked once more before submitting when a chosen video misses over 5 minutes ("Vẫn chuyển" is the default). */
function renderVaultImportGapAsk(m) {
  const list = m.gapAsk.map((i) => m.prep.files[i]).filter(Boolean);
  const names = list.slice(0, 4).map((f) => `<li><strong>${escapeHtml(f.name)}</strong>: ${escapeHtml(vGapText(f.gaps))}</li>`).join("");
  return `
      <div class="vault-imp-gapask" role="alertdialog" aria-labelledby="vaultGapAskTitle">
        <div class="vault-imp-gapask-head">${icon("warn", { size: 18 })}<strong id="vaultGapAskTitle">${list.length} video thiếu hơn 5 phút</strong></div>
        <ul class="vault-imp-gapask-list">${names}${list.length > 4 ? `<li class="muted">và ${list.length - 4} video khác</li>` : ""}</ul>
        <span class="muted up-small">Các đoạn này đã thiếu từ lúc tải về. Vẫn chuyển thì Kho giữ video như vậy (hình đứng yên, tiếng im ở chỗ thiếu; tiếng lệch sẽ được chỉnh khớp nếu được).</span>
        <div class="up-dialog-actions">
          <button type="button" class="btn ghost" data-vault="import-gap-back">Xem lại</button>
          <button type="button" class="btn primary" data-vault="import-gap-go">${m.busy ? "Đang bắt đầu…" : "Vẫn chuyển"}</button>
        </div>
      </div>`;
}

/** "Lưu vào": one card per drive getting videos (count, need, free after), bảng K. */
function renderVaultImportTargets(m, est) {
  const reserve = m.prep.reserveBytes || 0;
  const approx = m.format === "keep" ? "" : "≈ ";
  const order = (vImpDrives(m) || []).filter((d) => est.byDrive.has(d.id));
  const cards = order.map((d) => {
    const load = est.byDrive.get(d.id);
    const free = d.free ? d.free.free : null;
    const total = d.free ? d.free.total : 0;
    const over = free !== null && load.need + reserve > free;
    const usedPct = total ? Math.min(100, ((total - free) / total) * 100) : 0;
    const needPct = total ? Math.max(load.need ? 0.8 : 0, Math.min(100 - usedPct, (load.need / total) * 100)) : 0;
    const note = free === null ? "Không đọc được dung lượng trống" : over ? `Không đủ chỗ: còn ${vBytes(free)} (luôn chừa ${vBytes(reserve)} dự phòng)` : `còn ${vBytes(Math.max(0, free - load.need))} sau khi xong`;
    return `
      <div class="vault-dcard ${over ? "is-over" : ""}">
        <div class="vault-disk-head"><strong>${escapeHtml(`${d.primary ? "Kho chính" : "Kho ổ"} ${vImpLetter(d)}`)}</strong><span class="muted up-small">${load.n} video · cần ${approx}${vBytes(load.need)}</span></div>
        <div class="vault-disk-bar is-thin" aria-hidden="true"><span class="is-used" style="width:${usedPct.toFixed(1)}%"></span><span class="is-need ${over ? "is-over" : ""}" style="width:${needPct.toFixed(1)}%"></span></div>
        <span class="up-small ${over ? "is-danger" : "muted"}">${escapeHtml(note)}</span>
      </div>`;
  }).join("");
  const failing = (vImpDrives(m) || []).filter((d) => d.failing).map(vImpLetter);
  const rule = m.prep.targetRule === "main" ? "Video mới vào Kho chính (Cài đặt › Kho riêng)." : "Tự chọn Kho cùng ổ với file gốc (đỡ chép qua lại).";
  return `
    <div class="up-block" aria-label="Lưu vào Kho trên các ổ">
      <div class="up-label">Lưu vào</div>
      ${cards || `<span class="muted up-small">Chưa chọn video nào.</span>`}
      ${failing.length ? `<span class="up-small vault-imp-warnline">Ổ ${escapeHtml(failing.join(", "))} đang báo sắp hỏng nên không nhận video mới.</span>` : ""}
      <span class="muted up-small">${rule} Đổi cho cả thư mục ở ô Ổ, cho từng video ở cuối dòng.</span>
    </div>`;
}

/** A drive that would run short: say so and offer the drive with room (bảng K). */
function renderVaultImportOver(m, est, overs) {
  if (!overs.length) return "";
  const o = overs[0];
  const to = vImpFixTarget(m, est, o);
  const from = vImpLetter(o.drive);
  const text = `Ổ ${from} không đủ chỗ: cần ${vBytes(o.load.need)}, còn ${vBytes(o.drive.free.free)} (luôn chừa ${vBytes(m.prep.reserveBytes || 0)} dự phòng).`;
  return `
    <div class="up-warn is-over vault-imp-over" role="alert">${icon("warn", { size: 16 })}
      <span>${escapeHtml(text)} ${to ? escapeHtml(`Chuyển những video này sang Kho ổ ${vImpLetter(to)} (còn ${vBytes(to.free.free)})?`) : "Không ổ nào của Kho còn đủ chỗ: bỏ bớt video, hoặc chọn định dạng nén cho nhỏ hơn."}</span>
      ${to ? `<button type="button" class="btn small" data-vault="import-fix-drive" data-value="${escapeAttr(o.drive.id)}">${escapeHtml(`Lưu vào ${vImpLetter(to)}`)}</button>` : ""}
    </div>`;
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

/** spec: the PIN's kind (default this PC's). A password is a plain password field; digits keep to their count. */
function vPinField(id, field, label, value, disabled, spec = vPinSpec()) {
  const text = spec.kind === "text";
  return `<label class="vault-field"><span>${label}</span><input class="input ${text ? "" : "vault-pin-small"}" id="${id}" type="password" ${text ? 'maxlength="128"' : `inputmode="numeric" maxlength="${spec.length}" data-vault-digits="${spec.length}"`} autocomplete="off" data-vault-field="${field}" data-vault-pinfield value="${escapeAttr(value || "")}" ${disabled ? "disabled" : ""}></label>`;
}

/** The 6-digit code of the authenticator app (bảo mật Kho). */
function vCodeField(id, field, label, value, disabled) {
  return `<label class="vault-field"><span>${label}</span><input class="input vault-pin-small vault-code-field" id="${id}" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code" data-vault-field="${field}" data-vault-digits="6" value="${escapeAttr(value || "")}" ${disabled ? "disabled" : ""}></label>`;
}

/** Sensitive actions: the 6-digit code when it is on, else the PIN (nothing for a Kho without a lock). */
function vAuthField(m, id = "vaultAuth") {
  const s = vs.st || {};
  if (!s.hasLock) return "";
  if (s.totp && s.totp.on) return vCodeField(id, "code", "Mã 6 số trong ứng dụng xác thực", m.code, m.busy);
  return vPinField(id, "pin", vPinSpec().kind === "text" ? "Mật khẩu" : "Mã PIN", m.pin, m.busy);
}

/** The values a sensitive action sends, or the sentence to show when they are not filled in yet. */
function vAuthOf(m) {
  const s = vs.st || {};
  if (!s.hasLock) return { auth: {} };
  if (s.totp && s.totp.on) return /^\d{6}$/.test(String(m.code || "")) ? { auth: { code: m.code } } : { error: "Nhập mã 6 số đang hiện trong ứng dụng xác thực." };
  const problem = vPinProblem(m.pin);
  return problem ? { error: problem } : { auth: { pin: m.pin } };
}

const V_PIN_KINDS = [["4", "4 số"], ["6", "6 số"], ["8", "8 số"], ["text", "Mật khẩu"]];
const vKindSpec = (k) => (k === "text" ? { kind: "text" } : { kind: "digits", length: Number(k) || 6 });
const vSpecKind = (spec) => (spec.kind === "text" ? "text" : String(spec.length));
const V_KIND_NOTE = {
  4: "4 số: nhanh nhất nhưng dễ dò nhất. Nếu kẻ gian đã chạy được chương trình trong tài khoản Windows của bạn, dò hết 4 số chỉ mất vài phút.",
  6: "6 số (nên dùng): cùng trường hợp đó, dò hết mất khoảng vài ngày.",
  8: "8 số: dò hết mất nhiều năm.",
  text: "Mật khẩu từ 8 ký tự: mạnh nhất, gõ lâu hơn; trên iPhone hiện bàn phím chữ."
};

function vPinKindPicker(m) {
  return `
    <div class="setting-stack vault-pin-kind">
      <span class="setting-label" id="vaultPinKindLabel">Loại mã</span>
      <div class="segmented is-fit" role="group" aria-labelledby="vaultPinKindLabel">
        ${V_PIN_KINDS.map(([k, label]) => vSeg("pin-kind", k, label, m.kind === k, m.busy)).join("")}
      </div>
      <span class="setting-hint">${escapeHtml(V_KIND_NOTE[m.kind] || "")}</span>
    </div>`;
}

function renderVaultPinDialog(m) {
  const s = vs.st || {};
  const totpOn = Boolean(s.totp && s.totp.on);
  const cur = vPinSpec();
  const curName = cur.kind === "text" ? "Mật khẩu" : "Mã PIN";
  let title;
  let text;
  let fields;
  let submit;
  if (m.type === "pin-new") {
    const spec = vKindSpec(m.kind);
    const name = spec.kind === "text" ? "Mật khẩu" : "Mã PIN";
    title = "Bật khoá Kho riêng";
    const plain = (vs.st && vs.st.stats && vs.st.stats.plain) || 0;
    text = `${spec.kind === "text" ? "Đặt mật khẩu (từ 8 ký tự)" : `Đặt mã PIN ${spec.length} số`}. Video chuyển vào Kho từ lúc này sẽ được mã hoá. Sau đó ViSUBLY cho bạn một mã khôi phục để lưu lại.`;
    fields = vPinKindPicker(m) + vPinField("vaultPin1", "pin1", name, m.pin1, m.busy, spec) + vPinField("vaultPin2", "pin2", spec.kind === "text" ? "Nhập lại mật khẩu" : "Nhập lại mã PIN", m.pin2, m.busy, spec)
      + (plain ? `<label class="vault-check-row vault-pin-encrypt"><input type="checkbox" data-vault-toggle="encryptExisting" ${m.encryptExisting !== false ? "checked" : ""} ${m.busy ? "disabled" : ""}><span><strong>Mã hoá luôn ${plain} video đang có trong Kho</strong><span class="muted up-small">Chạy trong Tiến trình, vẫn xem được trong lúc chạy. Bỏ chọn thì các video này vẫn mở được mà không cần PIN, cho tới khi bạn bấm “Mã hoá ngay” trong Cài đặt.</span></span></label>` : "");
    submit = "Bật khoá";
  } else if (m.type === "pin-change") {
    const spec = vKindSpec(m.kind);
    const name = spec.kind === "text" ? "Mật khẩu mới" : "Mã PIN mới";
    title = "Đổi mã PIN hoặc loại mã";
    text = "Mã mới chỉ dùng trên máy này, cho Kho trên mọi ổ. Mã khôi phục không đổi.";
    fields = vPinField("vaultPinOld", "old", `${curName} hiện tại`, m.old, m.busy, cur) + vPinKindPicker(m)
      + vPinField("vaultPin1", "pin1", name, m.pin1, m.busy, spec) + vPinField("vaultPin2", "pin2", spec.kind === "text" ? "Nhập lại mật khẩu mới" : "Nhập lại mã PIN mới", m.pin2, m.busy, spec)
      + (totpOn ? vCodeField("vaultPinCode", "code", "Mã 6 số trong ứng dụng xác thực", m.code, m.busy) : "");
    submit = "Đổi mã";
  } else if (m.purpose === "disable") {
    title = "Tắt khoá Kho riêng";
    text = "Các video sẽ được giải mã lại (chạy trong Tiến trình); khoá tắt khi xong. Sau đó ai mở thư mục Kho cũng xem được video.";
    fields = vPinField("vaultPinAsk", "pin", curName, m.pin, m.busy, cur) + (totpOn ? vCodeField("vaultPinCode", "code", "Mã 6 số trong ứng dụng xác thực", m.code, m.busy) : "");
    submit = "Tắt khoá";
  } else {
    title = "Tạo mã khôi phục mới";
    text = "Mã khôi phục cũ sẽ không dùng được nữa.";
    fields = vPinField("vaultPinAsk", "pin", curName, m.pin, m.busy, cur) + (totpOn ? vCodeField("vaultPinCode", "code", "Mã 6 số trong ứng dụng xác thực", m.code, m.busy) : "");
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

// ---- Bảo mật Kho (1.11): mã một lần 6 số, nhật ký mở khoá, phím khẩn cấp (bảng S, T) ----------------------

function vTotpSteps(step) {
  const n = { auth: 0, scan: 1, confirm: 1, done: 2 }[step] || 0;
  return `<div class="vault-totp-steps" aria-hidden="true">${[0, 1, 2].map((i) => `<span class="vault-totp-step ${i <= n ? "is-on" : ""}">${i + 1}</span>`).join("")}</div>`;
}

function renderVaultTotpDialog(m) {
  const s = vs.st || {};
  let body;
  let actions;
  if (m.step === "auth") {
    const free = m.move && s.totp && s.totp.recoveryMove;
    body = `
      <h3 class="vault-totp-title">${m.move ? "Chuyển mã một lần sang điện thoại khác" : "Bật mã một lần 6 số"}</h3>
      <p class="muted">${m.move
        ? (free ? "Bạn vừa mở Kho bằng mã khôi phục, nên không cần mã của điện thoại cũ. Bước sau hiện mã QR mới; mã của điện thoại cũ thôi dùng được." : "Nhập mã 6 số đang hiện trên điện thoại cũ. Mất điện thoại cũ: khoá Kho rồi mở bằng mã khôi phục, sau đó quay lại đây.")
        : "Sau mã PIN, ViSUBLY sẽ hỏi thêm mã 6 số từ ứng dụng xác thực trên điện thoại (Google Authenticator, Microsoft Authenticator, 1Password hay ứng dụng Mật khẩu của iPhone). Người chỉ biết mã PIN của bạn vẫn không mở được Kho."}</p>
      <div class="vault-pin-fields">${m.move ? (free ? "" : vCodeField("vaultTotpAuth", "code", "Mã 6 số trên điện thoại cũ", m.code, m.busy)) : vPinField("vaultTotpAuth", "pin", vPinSpec().kind === "text" ? "Mật khẩu" : "Mã PIN", m.pin, m.busy)}</div>`;
    actions = `<button type="button" class="btn ghost" data-vault="totp-cancel" ${m.busy ? "disabled" : ""}>Huỷ</button><button type="button" class="btn primary" data-vault="totp-next" ${m.busy ? "disabled" : ""}>${m.busy ? "Đang xử lý…" : "Tiếp"}</button>`;
  } else if (m.step === "scan") {
    body = `
      <h3 class="vault-totp-title">Quét mã bằng ứng dụng xác thực</h3>
      <div class="vault-totp-scan">
        <img class="vault-totp-qr" src="${escapeAttr(m.qr || "")}" width="200" height="200" alt="Mã QR để thêm Kho riêng vào ứng dụng xác thực">
        <div class="vault-totp-side">
          <span class="muted up-small">Ứng dụng sẽ có dòng “ViSUBLY · Kho riêng”. Không quét được? Nhập khoá này trong ứng dụng:</span>
          <div class="vault-totp-secret"><span class="mono">${escapeHtml(m.secret || "")}</span><button type="button" class="btn small" data-vault="totp-copy">${icon("copy", { size: 14 })}<span>Chép</span></button></div>
          ${vCodeField("vaultTotpConfirm", "confirm", "Nhập mã 6 số đang hiện", m.confirm, m.busy)}
          <span class="muted up-small">Để chắc điện thoại đã lưu đúng. Mã đổi mỗi 30 giây.</span>
        </div>
      </div>`;
    actions = `<button type="button" class="btn ghost" data-vault="totp-cancel" ${m.busy ? "disabled" : ""}>Huỷ</button><button type="button" class="btn primary" data-vault="totp-confirm" ${m.busy ? "disabled" : ""}>${m.busy ? "Đang kiểm tra…" : m.move ? "Chuyển" : "Bật"}</button>`;
  } else {
    body = `
      <h3 class="vault-totp-title">${m.move ? "Đã chuyển sang điện thoại mới" : "Đã bật mã một lần"}</h3>
      <p class="muted">${escapeHtml(vTotpAskText((s.prefs && s.prefs.totpAsk) || "start12"))}</p>
      <div class="up-warn">${icon("warn", { size: 16 })}<span>Mất điện thoại thì chỉ còn mã khôi phục 32 ký tự mở được Kho. Bạn còn giữ mã đó chứ? Không chắc thì tạo mã mới ngay.</span></div>`;
    actions = `<button type="button" class="btn ghost" data-vault="lock-recovery">Tạo mã khôi phục mới</button><button type="button" class="btn primary" data-vault="modal-close">Xong</button>`;
  }
  return vDialog(`
    ${vDialogHead("Mã một lần 6 số", "", !m.busy)}
    ${vTotpSteps(m.step)}
    ${body}
    ${m.error ? `<div class="inline-error" role="alert">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions">${actions}</div>
  `, { narrow: m.step !== "scan", cls: "vault-totp" });
}

function vTotpAskText(mode) {
  if (mode === "each") return "Từ giờ, mỗi lần mở Kho trên máy này, ViSUBLY hỏi mã 6 số ngay sau mã PIN. Mở từ iPhone cũng luôn hỏi.";
  if (mode === "day") return "Từ giờ, lần đầu mở Kho sau khi bật app và lần đầu mỗi ngày, ViSUBLY hỏi mã 6 số ngay sau mã PIN. Mở từ iPhone thì luôn hỏi.";
  return "Từ giờ, lần đầu mở Kho sau khi bật app và sau mỗi 12 giờ, ViSUBLY hỏi mã 6 số ngay sau mã PIN. Mở từ iPhone thì luôn hỏi.";
}

/** Step-up for one action (tắt mã một lần, xoá nhật ký…): the code, or the PIN. */
function renderVaultAuthDialog(m) {
  return vDialog(`
    ${vDialogHead(m.title, "", !m.busy)}
    <p class="muted">${escapeHtml(m.text || "")}</p>
    <div class="vault-pin-fields">${vAuthField(m, "vaultAuthAsk")}</div>
    ${m.error ? `<div class="inline-error" role="alert">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions">
      <button type="button" class="btn ghost" data-vault="modal-close" ${m.busy ? "disabled" : ""}>Huỷ</button>
      <button type="button" class="btn ${m.danger ? "danger-text" : "primary"}" data-vault="auth-submit" ${m.busy ? "disabled" : ""}>${m.busy ? "Đang xử lý…" : escapeHtml(m.submit)}</button>
    </div>
  `, { narrow: true });
}

const V_LOG_LOCK = { manual: "Khoá", idle: "Tự khoá vì không dùng", suspend: "Khoá khi máy ngủ", "screen-lock": "Khoá khi khoá màn hình Windows", panic: "Khoá bằng phím khẩn cấp", tray: "Khoá khi thu xuống khay", remote: "Khoá từ iPhone" };
const V_LOG_OPEN = { pin: "Mở bằng mã PIN", "pin+code": "Mở bằng mã PIN + mã 6 số", recovery: "Mở bằng mã khôi phục", hello: "Mở bằng Windows Hello", key: "Mở bằng khoá bảo mật" };
const V_LOG_CHANGE = { "lock-on": "Bật khoá Kho", "lock-off": "Tắt khoá Kho", pin: "Đổi mã PIN", recovery: "Tạo mã khôi phục mới", "totp-on": "Bật mã một lần 6 số", "totp-moved": "Chuyển mã một lần sang điện thoại khác", "totp-off": "Tắt mã một lần 6 số", "log-cleared": "Xoá nhật ký" };

function vWaitWords(ms) {
  const sec = Math.ceil(ms / 1000);
  return sec < 90 ? `${sec} giây` : `${Math.ceil(sec / 60)} phút`;
}

/** { what, tone: ok | warn | bad | quiet } of one line of the unlock log (no names, nothing typed). */
function vLogLine(l) {
  const times = l.count > 1 ? ` ${l.count} lần` : "";
  const wait = l.waitMs ? `, chờ ${vWaitWords(l.waitMs)}` : "";
  if (l.kind === "ok") return { what: V_LOG_OPEN[l.method] || "Mở Kho", tone: "ok" };
  if (l.kind === "lock") return { what: V_LOG_LOCK[l.reason] || "Khoá", tone: "quiet" };
  if (l.kind === "wrong-pin") return { what: `Sai mã PIN${times}${wait}`, tone: "bad" };
  if (l.kind === "wrong-code") return { what: l.clock && !l.waitMs && !(l.count > 1) ? "Mã 6 số lệch giờ" : `Đúng PIN, sai mã 6 số${times}${wait}`, tone: "warn" };
  return { what: V_LOG_CHANGE[l.what] || "Đổi cài đặt khoá", tone: "quiet" };
}

/** "Hôm nay 14:02", "Hôm qua 21:40", "18/12 09:15". */
function vWhen(ts) {
  const d = new Date(ts);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return `Hôm nay ${hm}`;
  if (d.toDateString() === yesterday.toDateString()) return `Hôm qua ${hm}`;
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")} ${hm}`;
}

function renderVaultLogRows(lines) {
  if (!lines.length) return `<p class="muted">Chưa có dòng nào.</p>`;
  return `<div class="vault-log">${lines.map((l) => {
    const x = vLogLine(l);
    return `<div class="vault-log-row"><span class="vault-log-dot is-${x.tone}" aria-hidden="true"></span><span class="vault-log-when">${escapeHtml(vWhen(l.at))}</span><span class="vault-log-where">${l.where === "iphone" ? "iPhone" : "Máy này"}</span><span class="vault-log-what">${escapeHtml(x.what)}</span></div>`;
  }).join("")}</div>`;
}

function renderVaultLogDialog(m) {
  return vDialog(`
    ${vDialogHead("Nhật ký mở khoá", "200 dòng gần nhất · không ghi tên video hay mã đã nhập", !m.busy)}
    ${m.loading ? `<p class="muted"><span class="spinner" aria-hidden="true"></span> Đang đọc…</p>` : renderVaultLogRows(m.lines || [])}
    ${m.clearing ? `<div class="vault-pin-fields">${vAuthField(m, "vaultLogAuth")}</div>` : ""}
    ${m.error ? `<div class="inline-error" role="alert">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions">
      ${m.clearing
        ? `<button type="button" class="btn ghost" data-vault="log-clear-cancel" ${m.busy ? "disabled" : ""}>Không xoá</button><button type="button" class="btn danger-text" data-vault="log-clear-submit" ${m.busy ? "disabled" : ""}>${m.busy ? "Đang xoá…" : "Xoá nhật ký"}</button>`
        : `<button type="button" class="btn ghost" data-vault="log-clear" ${m.loading || !(m.lines || []).length ? "disabled" : ""}>Xoá nhật ký…</button><button type="button" class="btn primary" data-vault="modal-close">Đóng</button>`}
    </div>
  `, { cls: "vault-log-dialog" });
}

/** A key press -> "Control+Alt+L"; null while only modifiers are down; "" for a key that cannot be used. */
function vAcceleratorOf(e) {
  const code = String(e.code || "");
  let key = "";
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) key = code;
  else if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return null;
  if (!key || !(e.ctrlKey || e.altKey)) return "";
  return [e.ctrlKey ? "Control" : "", e.altKey ? "Alt" : "", e.shiftKey ? "Shift" : "", key].filter(Boolean).join("+");
}

/** "Control+Alt+L" -> "Ctrl + Alt + L". */
function vKeyWords(accel) {
  return String(accel || "").replace(/Control/g, "Ctrl").split("+").join(" + ");
}
function vKeyCaps(accel) {
  return String(accel || "").replace(/Control/g, "Ctrl").split("+").map((k) => `<span class="vault-kbd">${escapeHtml(k)}</span>`).join("");
}

function renderVaultPanicDialog(m) {
  return vDialog(`
    ${vDialogHead("Đổi phím khẩn cấp", "", !m.busy)}
    <p class="muted">Bấm tổ hợp phím mới: Ctrl hoặc Alt (thêm Shift nếu muốn) và một chữ cái, chữ số hay phím F. Phím này dùng được cả khi đang ở app khác.</p>
    <div class="vault-panic-capture" tabindex="0" data-vault-panic-capture aria-label="Bấm tổ hợp phím mới">${m.key ? vKeyCaps(m.key) : '<span class="muted">Đang chờ bạn bấm phím…</span>'}</div>
    ${m.error ? `<div class="inline-error" role="alert">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions">
      <button type="button" class="btn ghost" data-vault="modal-close" ${m.busy ? "disabled" : ""}>Huỷ</button>
      <button type="button" class="btn primary" data-vault="panic-save" ${!m.key || m.busy ? "disabled" : ""}>Lưu</button>
    </div>
  `, { narrow: true });
}

/** "Có người thử mở Kho từ lần mở trước" (bảng R, last case): after an unlock with wrong tries before it. */
function renderVaultUnlockAlert() {
  const a = vs.st && vs.st.unlockAlert;
  if (!a || !a.lines || !a.lines.length) return "";
  const parts = a.lines.slice(-4).map((l) => `${vWhen(l.at)} · ${vLogLine(l).what.toLowerCase()}${l.where === "iphone" ? " từ iPhone" : " trên máy này"}`);
  return `
    <section class="vault-unlock-alert" role="status">
      <span class="vault-unlock-alert-icon" aria-hidden="true">${icon("warn", { size: 18 })}</span>
      <div class="vault-restored-text"><strong>Có người thử mở Kho từ lần mở trước</strong><span class="muted up-small">${escapeHtml(parts.join(". "))}.</span></div>
      <div class="vault-restored-actions">
        <button type="button" class="btn small" data-vault="unlock-log">Xem nhật ký</button>
        <button type="button" class="btn small primary" data-vault="alert-ack">Đã biết</button>
      </div>
    </section>`;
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

function renderVaultMoveDialog(m) {
  const names = vaultGroupNames();
  const count = (name) => vaultGroupItems(name).length;
  const here = (name) => (m.current === name ? " · đang ở đây" : "");
  const opt = (value, label, sub, key) => `
    <label class="vault-move-opt ${m.target === value ? "is-on" : ""}">
      <input type="radio" name="vaultMoveTarget" id="vaultMoveOpt-${key}" data-vault="move-pick" data-value="${escapeAttr(value)}" ${m.target === value ? "checked" : ""} ${m.busy ? "disabled" : ""}>
      <span><strong>${escapeHtml(label)}</strong>${sub ? `<span class="muted up-small">${escapeHtml(sub)}</span>` : ""}</span>
    </label>`;
  return vDialog(`
    ${vDialogHead(m.ids.length === 1 ? "Chuyển sang thư mục khác" : `Chuyển ${m.ids.length} video sang thư mục khác`, "", !m.busy)}
    <div class="vault-move-list" role="radiogroup" aria-label="Thư mục đích">
      ${names.map((n, i) => opt(n, n, `${count(n)} video${here(n)}`, i)).join("")}
      ${opt("", "Video lẻ", `Không thuộc thư mục nào${here("")}`, "loose")}
      ${opt(V_NEW_GROUP, "Thư mục mới…", "", "new")}
    </div>
    ${m.target === V_NEW_GROUP ? `<label class="vault-field"><span>Tên thư mục mới</span><input class="input" id="vaultMoveNew" data-vault-field="newName" value="${escapeAttr(m.newName)}" maxlength="200" autocomplete="off" ${m.busy ? "disabled" : ""}></label>` : ""}
    ${m.error ? `<div class="inline-error">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions">
      <button type="button" class="btn ghost" data-vault="modal-close">Huỷ</button>
      <button type="button" class="btn primary" data-vault="move-submit" ${m.busy ? "disabled" : ""}>${m.busy ? "Đang chuyển…" : "Chuyển"}</button>
    </div>
  `, { narrow: true });
}

async function submitVaultMove() {
  const m = vs.modal;
  if (!m || m.type !== "move" || m.busy) return;
  const group = m.target === V_NEW_GROUP ? String(m.newName || "").trim() : m.target;
  if (m.target === V_NEW_GROUP && !group) {
    m.error = "Nhập tên thư mục mới.";
    return render();
  }
  m.busy = true;
  render();
  const r = await vaultApi.setGroup(m.ids, group);
  m.busy = false;
  if (!r.ok) {
    m.error = vError(r);
    return render();
  }
  vs.modal = null;
  applyVaultMove(r, m.ids);
}

/** After vault:setGroup succeeded: local items, folders (an emptied folder may be gone), selection, toast. */
function applyVaultMove(r, ids) {
  for (const item of r.items || []) {
    const local = findVaultItem(item.id);
    if (local) local.group = item.group;
  }
  if (r.folders) vs.folders = r.folders;
  vs.selected = [];
  if (!vs.groupOpen) vs.groupOpen = {};
  if (!vs.groupOpen[r.group]) vs.justOpened = r.group;
  vs.groupOpen[r.group] = true;
  showToast(`Đã chuyển ${ids.length} video ${r.group ? `vào “${r.group}”` : "ra Video lẻ"}.`);
  render();
}

/** Drag & drop and the “Thêm video” picker. */
async function moveVaultItems(ids, group) {
  const r = await vaultApi.setGroup(ids, group);
  if (!r.ok) {
    showToast(vError(r, "Không chuyển được video."));
    return false;
  }
  applyVaultMove(r, ids);
  return true;
}

// ---- “Thêm video” into a folder: pick videos that are elsewhere in the vault --------------------------------

function openVaultAddTo(group) {
  vs.modal = { type: "add-to", needsOpen: true, group, q: "", pick: [], busy: false, error: "", created: false };
  render();
  setTimeout(() => {
    const input = document.getElementById("vaultAddToSearch");
    if (input) input.focus();
  }, 0);
}

function vaultAddCandidates(m) {
  const q = vFold(String(m.q || "").trim());
  return (vs.items || [])
    .filter((i) => !i.broken && (i.group || "") !== m.group && (!q || vFold(`${i.title} ${i.originalName || ""} ${i.group || ""}`).includes(q)))
    .sort((a, b) => vCollator.compare(a.group || "", b.group || "") || vCollator.compare(a.title || "", b.title || ""));
}

function renderVaultAddToList(m) {
  const list = vaultAddCandidates(m);
  if (!list.length) {
    return `<p class="muted vault-addto-empty">${String(m.q || "").trim() ? `Không có video nào khớp “${escapeHtml(m.q)}”.` : "Mọi video trong Kho đều đã ở thư mục này. Bấm “Thêm từ máy tính…” để chọn file trên máy."}</p>`;
  }
  return list.map((i) => {
    const on = m.pick.includes(i.id);
    const meta = [i.group || "Video lẻ", i.duration ? formatClock(i.duration) : "", vBytes(i.size)].filter(Boolean).join(" · ");
    return `
      <label class="vault-addto-row ${on ? "is-on" : ""}">
        <input type="checkbox" data-vault-addpick="${escapeAttr(i.id)}" ${on ? "checked" : ""} ${m.busy ? "disabled" : ""}>
        <span class="vault-addto-thumb">${i.thumbUrl ? `<span class="vault-thumb-img" data-vault-thumb="${escapeAttr(i.thumbUrl)}"></span>` : icon("video", { size: 16 })}</span>
        <span class="vault-addto-text"><strong title="${escapeAttr(i.title)}">${escapeHtml(i.title)}</strong><span class="muted up-small">${escapeHtml(meta)}</span></span>
      </label>`;
  }).join("");
}

function vaultAddToLabels(m) {
  const visible = vaultAddCandidates(m);
  const allOn = visible.length > 0 && visible.every((i) => m.pick.includes(i.id));
  const n = m.pick.length;
  return { all: allOn ? "Bỏ chọn hết" : "Chọn hết", submit: m.busy ? "Đang chuyển…" : n ? `Thêm ${n} video` : "Thêm", disabled: !n || m.busy, visible: visible.length };
}

function renderVaultAddToDialog(m) {
  const total = vaultAddCandidates({ ...m, q: "" }).length;
  const l = vaultAddToLabels(m);
  const sub = m.created ? "Đã tạo thư mục. Chọn video có sẵn trong Kho để đưa vào, hoặc bỏ qua." : total ? "Chọn video đang ở thư mục khác hoặc ở Video lẻ." : "";
  return vDialog(`
    ${vDialogHead(`Thêm video vào “${escapeHtml(m.group)}”`, sub, !m.busy)}
    ${total ? `<div class="vault-addto-bar">
      <label class="vault-search-wrap">${icon("search", { size: 16 })}<input class="input vault-search" id="vaultAddToSearch" type="search" placeholder="Tìm video" value="${escapeAttr(m.q)}" autocomplete="off" spellcheck="false" aria-label="Tìm video để thêm"></label>
      <button type="button" class="btn small ghost" data-vault="addto-all" data-vault-addto-all ${l.visible ? "" : "disabled"}>${l.all}</button>
    </div>` : ""}
    <div class="vault-addto-list" data-vault-addto-list role="group" aria-label="Video để thêm">${renderVaultAddToList(m)}</div>
    ${m.error ? `<div class="inline-error" role="alert">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions vault-addto-actions">
      <button type="button" class="btn ghost" data-vault="addto-import" data-value="${escapeAttr(m.group)}" ${m.busy ? "disabled" : ""}>${icon("folder", { size: 15 })}<span>Thêm từ máy tính…</span></button>
      <span class="vault-addto-spacer"></span>
      <button type="button" class="btn ghost" data-vault="modal-close">${m.created ? "Bỏ qua" : "Huỷ"}</button>
      <button type="button" class="btn primary" data-vault="addto-submit" data-vault-addto-submit ${l.disabled ? "disabled" : ""}>${l.submit}</button>
    </div>
  `, { cls: "vault-addto-dialog" });
}

/** Updates the picker without re-rendering the dialog (keeps focus in the search box / on the checkbox). */
function patchVaultAddTo(list) {
  const m = vs.modal;
  if (!m || m.type !== "add-to") return;
  if (list) {
    const box = document.querySelector("[data-vault-addto-list]");
    if (box) box.innerHTML = renderVaultAddToList(m);
  }
  const l = vaultAddToLabels(m);
  const all = document.querySelector("[data-vault-addto-all]");
  if (all) {
    all.textContent = l.all;
    all.disabled = !l.visible;
  }
  const submit = document.querySelector("[data-vault-addto-submit]");
  if (submit) {
    submit.textContent = l.submit;
    submit.disabled = l.disabled;
  }
}

async function submitVaultAddTo() {
  const m = vs.modal;
  if (!m || m.type !== "add-to" || m.busy || !m.pick.length) return;
  m.busy = true;
  m.error = "";
  render();
  const r = await vaultApi.setGroup(m.pick, m.group);
  m.busy = false;
  if (!r.ok) {
    m.error = vError(r, "Không chuyển được video.");
    return render();
  }
  vs.modal = null;
  applyVaultMove(r, m.pick);
}

// ---- “Thư mục mới”: an empty folder (the folder dialog in create mode) -------------------------------------

function openVaultFolderCreate() {
  vs.modal = { type: "folder-edit", create: true, needsOpen: true, group: "", name: "", desc: "", mode: "auto", itemId: "", image: null, jpeg: null, busy: false, error: "" };
  render();
  setTimeout(() => {
    const input = document.getElementById("vaultFolderName");
    if (input) input.focus();
  }, 0);
}

async function submitVaultFolderCreate(m) {
  const name = String(m.name || "").trim();
  let cover = { kind: "auto" };
  if (m.mode === "image") {
    if (!m.jpeg) {
      m.error = "Chọn hoặc dán một ảnh.";
      return render();
    }
    cover = { kind: "image", jpeg: m.jpeg };
  }
  m.busy = true;
  render();
  const r = await vaultApi.createFolder(name, { desc: String(m.desc || ""), cover });
  m.busy = false;
  if (!r.ok) {
    m.error = vError(r);
    return render();
  }
  vs.folders = r.folders || {};
  if (!vs.groupOpen) vs.groupOpen = {};
  vs.groupOpen[r.name] = true;
  vs.justOpened = r.name;
  releaseVaultCoverUrls();
  vs.modal = null;
  // Videos already in the vault can go straight in; with none, the empty folder says how to add some.
  if ((vs.items || []).some((i) => !i.broken)) {
    openVaultAddTo(r.name);
    vs.modal.created = true;
    render();
  } else {
    showToast(`Đã tạo thư mục “${r.name}”.`);
    render();
  }
}

function openVaultFolderEdit(name) {
  const rec = (vs.folders || {})[name] || { desc: "", cover: { kind: "auto" }, image: null };
  vs.modal = {
    type: "folder-edit", needsOpen: true, group: name, name, desc: rec.desc || "",
    mode: (rec.cover && rec.cover.kind) || "auto", itemId: (rec.cover && rec.cover.itemId) || "", image: rec.image || null, jpeg: null,
    busy: false, error: ""
  };
  render();
  setTimeout(() => {
    const input = document.getElementById("vaultFolderName");
    if (input) { input.focus(); input.select(); }
  }, 0);
}

/** Folder cover: custom picture, one video's cover, or the covers of up to 4 videos. */
function vaultFolderCover(name, items, rec) {
  const cover = rec && rec.cover ? rec.cover : { kind: "auto" };
  const single = (url) => `<span class="vault-mosaic is-n1" aria-hidden="true"><span class="vault-mosaic-cell" data-vault-thumb="${escapeAttr(url)}"></span></span>`;
  if (cover.kind === "image" && rec.image) return single(rec.image);
  if (cover.kind === "item") {
    const item = items.find((i) => i.id === cover.itemId && i.thumbUrl);
    if (item) return single(item.thumbUrl);
  }
  const thumbs = items.filter((i) => i.thumbUrl).slice(0, 4);
  if (!thumbs.length) return `<span class="vault-mosaic is-loose" aria-hidden="true">${icon(name ? "folder" : "video", { size: 20 })}</span>`;
  return `<span class="vault-mosaic is-n${thumbs.length}" aria-hidden="true">${thumbs.map((t) => `<span class="vault-mosaic-cell" data-vault-thumb="${escapeAttr(t.thumbUrl)}"></span>`).join("")}</span>`;
}

function patchVaultFolderPreview() {
  const m = vs.modal;
  if (!m || m.type !== "folder-edit") return;
  const name = document.querySelector("[data-vfe-name]");
  const desc = document.querySelector("[data-vfe-desc]");
  const count = document.querySelector("[data-vfe-count]");
  if (name) name.textContent = String(m.name || "").trim() || "Thư mục chưa đặt tên";
  if (desc) desc.textContent = String(m.desc || "").trim() || "Chưa có mô tả";
  if (count) count.textContent = `${String(m.desc || "").length}/120`;
}

function renderVaultFolderEditDialog(m) {
  const items = m.create ? [] : vaultSortItems(vaultGroupItems(m.group), true);
  const size = items.reduce((sum, i) => sum + (i.size || 0), 0);
  const tiles = items.filter((i) => i.thumbUrl).slice(0, 12);
  const dis = m.busy ? "disabled" : "";
  const preview = vaultFolderCover(m.group, items, { cover: { kind: m.mode, itemId: m.itemId }, image: m.image });
  const modes = [["auto", "Tự ghép 4 ảnh"], ["item", "Ảnh của 1 video"], ["image", "Ảnh từ máy"]].filter(([k]) => !(m.create && k === "item"));
  return vDialog(`
    ${vDialogHead(m.create ? "Thư mục mới" : "Sửa thư mục", m.create ? "Thư mục trống; thêm video sau khi tạo" : `${items.length} video · ${vBytes(size)}`, !m.busy)}
    <div class="vault-fe-preview" aria-hidden="true">
      <span class="vault-chev">${icon("chevronRight", { size: 18, stroke: 2.2 })}</span>
      ${preview}
      <span class="vault-stext"><strong data-vfe-name>${escapeHtml(String(m.name || "").trim() || "Thư mục chưa đặt tên")}</strong><span class="vault-sdesc" data-vfe-desc>${escapeHtml(String(m.desc || "").trim() || "Chưa có mô tả")}</span><span class="muted up-small">${items.length} video · ${vBytes(size)}</span></span>
      <span class="muted up-small">Xem trước</span>
    </div>
    <label class="vault-field"><span>Tên thư mục</span><input class="input" id="vaultFolderName" data-vault-field="name" value="${escapeAttr(m.name)}" maxlength="200" autocomplete="off" ${dis}></label>
    <label class="vault-field"><span class="vault-field-row"><span>Mô tả</span><span data-vfe-count>${String(m.desc || "").length}/120</span></span><textarea class="input vault-fe-desc" id="vaultFolderDesc" data-vault-field="desc" rows="2" maxlength="120" ${dis}>${escapeHtml(m.desc || "")}</textarea></label>
    <div class="vault-field vault-takes-drop">
      <span id="vaultFeCoverLabel">Ảnh bìa thư mục</span>
      <div class="segmented is-wide" role="group" aria-labelledby="vaultFeCoverLabel">${modes.map(([k, label]) => vSeg("folder-edit-mode", k, label, m.mode === k, m.busy || (k === "item" && !tiles.length))).join("")}</div>
      ${m.mode === "auto" ? `<span class="muted up-small">Ghép ảnh bìa của 4 video đầu thư mục, tự đổi khi thêm video.</span>` : ""}
      ${m.mode === "item" ? `<div class="vault-fe-tiles" role="radiogroup" aria-label="Chọn ảnh bìa của một video">${tiles.map((i) => `<button type="button" class="vault-fe-tile ${m.itemId === i.id ? "is-on" : ""}" role="radio" aria-checked="${m.itemId === i.id}" aria-label="Ảnh bìa ${escapeAttr(i.title)}" title="${escapeAttr(i.title)}" data-vault="folder-edit-pick" data-id="${escapeAttr(i.id)}" ${dis}><span class="vault-thumb-img" data-vault-thumb="${escapeAttr(i.thumbUrl)}"></span></button>`).join("")}</div>` : ""}
      ${m.mode === "image" ? `<div class="vault-fe-file">
        <button type="button" class="btn small" data-vault="folder-edit-file" ${dis}>${icon("image", { size: 15 })}<span>Chọn ảnh từ máy</span></button>
        <button type="button" class="btn small" data-vault="folder-edit-paste" ${dis}><span>Dán ảnh · Ctrl+V</span></button>
        <span class="muted up-small">${m.fetching ? "Đang tải ảnh về… " : m.image ? "Đã có ảnh. " : ""}JPG, PNG, WebP; hoặc kéo thả ảnh từ máy, Google hay trang web khác vào đây${vs.st && vs.st.hasLock ? " · được mã hoá như video" : ""}.</span>
      </div>` : ""}
    </div>
    ${m.error ? `<div class="inline-error" role="alert">${escapeHtml(m.error)}</div>` : ""}
    <div class="up-dialog-actions">
      <button type="button" class="btn ghost" data-vault="modal-close">Huỷ</button>
      <button type="button" class="btn primary" data-vault="folder-edit-submit" ${dis}>${m.busy ? "Đang lưu…" : m.create ? "Tạo thư mục" : "Lưu"}</button>
    </div>
  `, { cls: "vault-fe-dialog" });
}

async function addVaultFolderImage(kind) {
  const m = vs.modal;
  if (!m || m.type !== "folder-edit" || m.busy) return undefined;
  m.error = "";
  const r = kind === "file" ? await vaultApi.pickCoverImage() : await vaultApi.clipboardImage();
  if (vs.modal !== m) return undefined;
  if (!r || !r.ok) {
    m.error = vError(r, "Không đọc được ảnh.");
    return render();
  }
  if (r.canceled) return undefined;
  if (r.empty) {
    m.error = "Bộ nhớ tạm không có ảnh. Hãy sao chép một ảnh rồi bấm Dán ảnh.";
    return render();
  }
  await useVaultCoverBytes(m, r.bytes, "");
  if (vs.modal === m) render();
  return undefined;
}

async function submitVaultFolderEdit() {
  const m = vs.modal;
  if (!m || m.type !== "folder-edit" || m.busy) return;
  const name = String(m.name || "").trim();
  if (!name) {
    m.error = "Tên thư mục không được để trống.";
    return render();
  }
  if (m.create) return submitVaultFolderCreate(m);
  let cover = { kind: "auto" };
  if (m.mode === "item") {
    if (!m.itemId) {
      m.error = "Chọn ảnh bìa của một video.";
      return render();
    }
    cover = { kind: "item", itemId: m.itemId };
  } else if (m.mode === "image") {
    if (!m.jpeg && !m.image) {
      m.error = "Chọn hoặc dán một ảnh.";
      return render();
    }
    cover = m.jpeg ? { kind: "image", jpeg: m.jpeg } : { kind: "image" };
  }
  m.busy = true;
  render();
  const r = await vaultApi.updateFolder(m.group, { newName: name, desc: String(m.desc || ""), cover });
  m.busy = false;
  if (!r.ok) {
    m.error = vError(r);
    return render();
  }
  vs.modal = null;
  vs.folders = r.folders || {};
  if (r.name !== m.group) {
    for (const item of vs.items || []) if (!item.broken && item.group === m.group) item.group = r.name;
    if (vs.groupOpen) {
      vs.groupOpen[r.name] = Boolean(vs.groupOpen[r.name] || vs.groupOpen[m.group]);
      delete vs.groupOpen[m.group];
    }
  }
  releaseVaultCoverUrls();
  showToast("Đã lưu thư mục.");
  render();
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
    ${vs.st && vs.st.hasLock ? `<div class="vault-pin-fields vault-export-auth">${vAuthField(m, "vaultExportAuth")}<span class="muted up-small">File lấy ra không còn được mã hoá, nên ViSUBLY hỏi lại ${vs.st.totp && vs.st.totp.on ? "mã 6 số" : vPinSpec().kind === "text" ? "mật khẩu" : "mã PIN"} trước khi lấy.</span></div>` : ""}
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
/** Folder chosen in the download dialog: "" = Video lẻ, a name, or null when "Thư mục mới…" has no name yet. */
function captureVaultGroup() {
  const c = state.capture;
  if (c.vaultGroup !== V_NEW_GROUP) return c.vaultGroup || "";
  const name = String(c.vaultNewName || "").trim().slice(0, 200);
  return name || null;
}

function renderVaultCaptureSwitch(on, busy, cover, group = "", newName = "") {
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
      ${value ? renderVaultCaptureFolder(group, newName, busy, st) : ""}
      ${value ? renderVaultCaptureDrive(group, busy, st) : ""}
      ${value ? `
      <label class="capture-cover">
        <input type="checkbox" data-action="toggle-capture-cover" ${cover !== false ? "checked" : ""} ${busy ? "disabled" : ""}>
        <span><strong>Gắn ảnh bìa</strong><span>Ảnh đại diện của trang; không có thì lấy một khung hình trong video. Chỉ với file MP4.</span></span>
      </label>` : ""}
    </div>`;
}

function renderVaultCaptureFolder(group, newName, busy, st) {
  // The folder list needs the item list; the dialog may open before the vault screen was ever visited.
  if (!vs.items && !vs.loadingItems && vaultReady()) setTimeout(loadVaultItems, 0);
  const names = vaultGroupNames();
  if (group && group !== V_NEW_GROUP && !names.includes(group)) names.push(group); // chosen earlier this session
  const value = group;
  const opt = (v, label) => `<option value="${escapeAttr(v)}" ${value === v ? "selected" : ""}>${escapeHtml(label)}</option>`;
  return `
      <div class="capture-folder">
        <label class="capture-folder-row"><span>Vào thư mục</span>
          <select class="input" data-capture-vault-group ${busy ? "disabled" : ""}>
            ${opt("", "Video lẻ (không thuộc thư mục)")}
            ${names.map((n) => opt(n, n)).join("")}
            ${opt(V_NEW_GROUP, "Thư mục mới…")}
          </select>
        </label>
        ${value === V_NEW_GROUP ? `<input class="input" id="captureVaultNewName" data-capture-vault-newname placeholder="Tên thư mục mới" value="${escapeAttr(newName)}" maxlength="200" autocomplete="off" ${busy ? "disabled" : ""}>` : ""}
        ${st.locked ? `<span class="capture-folder-note">Kho đang khoá nên chưa hiện các thư mục có sẵn. Mở khoá Kho để chọn.</span>` : ""}
      </div>`;
}

// ---- "Tải video này?" › Lưu ở ổ (Kho trên nhiều ổ, bảng P) ----------------------------------------------------
function capDriveUi() {
  if (!vs.capDrive) vs.capDrive = { key: "", captureId: "", data: null, pick: "", open: false, seq: 0 };
  return vs.capDrive;
}

/** Estimated size of the chosen quality (0 = the stream does not say). */
function captureVaultNeed(capture) {
  const variants = (capture && capture.variants) || [];
  const v = variants.find((x) => variantKey(x) === state.capture.quality) || null;
  if (!v) return 0;
  const bw = Number(v.bandwidth) || 0;
  const dur = typeof captureDuration === "function" ? captureDuration(capture) : Number(capture.durationSec) || 0;
  return Math.round(Number(v.estBytes) || (bw && dur ? (bw * dur) / 8 : 0));
}

/** The drive the user picked for the capture on screen ("" = the app picks). */
function captureVaultDrivePick() {
  const u = capDriveUi();
  const capture = state.capture.queue[0];
  return capture && u.captureId === capture.captureId ? u.pick : "";
}

function loadCaptureDrive(capture, group, replace, need) {
  const u = capDriveUi();
  if (u.captureId !== capture.captureId) Object.assign(u, { captureId: capture.captureId, pick: "", open: false, data: null, key: "" });
  const key = JSON.stringify([group, replace, Math.round(need / 1e7), u.pick]);
  if (u.key === key) return;
  u.key = key;
  const seq = ++u.seq;
  vaultApi.downloadDrive({ group, replace, need, pick: u.pick }).then((r) => {
    if (seq !== u.seq) return;
    u.data = r && r.ok && r.several ? r : null;
    if (state.capture.queue[0] === capture) render();
  }).catch(() => {});
}

/** "Lưu ở ổ": the drive the download is staged on and stored in, picked by the rules; "Đổi ổ" for this video only. */
function renderVaultCaptureDrive(group, busy, st) {
  if (((st && st.members) || []).length < 2) return "";
  const capture = state.capture.queue[0];
  if (!capture) return "";
  const info = typeof captureDupInfo === "function" ? captureDupInfo(capture) : null;
  const replace = info && info.replace && (info.m.kind === "vault" || info.m.kind === "download") ? { kind: info.m.kind, id: info.m.id } : null;
  const need = captureVaultNeed(capture);
  loadCaptureDrive(capture, group === V_NEW_GROUP ? "" : group, replace, need);
  const u = capDriveUi();
  const d = u.data;
  if (!d) return `<div class="capture-drive"><div class="capture-drive-row"><span class="capture-drive-label">Lưu ở ổ</span><span class="muted up-small">Đang chọn ổ…</span></div></div>`;
  const byId = new Map(d.drives.map((x) => [x.id, x]));
  const chosen = byId.get(d.chosen.memberId);
  const auto = d.auto;
  const isAuto = !d.chosen.manual;
  const name = (x) => `ổ ${x.letter}${x.primary ? " · Kho chính" : ""}`;
  const free = chosen && chosen.free ? chosen.free.free : null;
  const why = `${isAuto ? auto.why : "Bạn chọn"}${free != null ? ` · còn ${vBytes(free)}${need ? `, sau khi tải còn khoảng ${vBytes(Math.max(0, free - need))}` : ""}` : ""}`;
  const warn = isAuto && auto.reason ? auto.reason : "";
  const list = u.open ? d.drives.map((x) => {
    const on = x.id === d.chosen.memberId;
    const sub = x.failing ? "Đang báo sắp hỏng: không nhận video mới"
      : !x.present ? "Không thấy ổ"
        : !x.fits ? `Không đủ chỗ: còn ${vBytes(x.free.free)}, cần ${need ? `${vBytes(need)} + ` : ""}${vBytes(d.reserve)} chừa lại`
          : `Còn ${x.free ? vBytes(x.free.free) : "?"}${x.id === auto.memberId ? " · app chọn" : ""}`;
    return `<button type="button" class="capture-drive-opt ${on ? "is-on" : ""}" role="radio" aria-checked="${on}" data-action="capture-drive-pick" data-value="${escapeAttr(x.id)}" ${x.fits && !busy ? "" : "disabled"}><span class="up-radio" aria-hidden="true"></span><span class="capture-drive-opt-text"><strong>${escapeHtml(name(x))}</strong><span class="muted up-small">${escapeHtml(sub)}</span></span></button>`;
  }).join("") : "";
  return `
    <div class="capture-drive">
      <div class="capture-drive-row">
        <span class="capture-drive-label">Lưu ở ổ</span>
        <span class="capture-drive-main"><span class="capture-drive-name"><strong>${escapeHtml(chosen ? name(chosen) : "")}</strong>${isAuto ? `<span class="vault-tag">Tự chọn</span>` : ""}</span><span class="muted up-small">${escapeHtml(why)}</span></span>
        <button type="button" class="btn small ghost" data-action="capture-drive-toggle" aria-expanded="${u.open}" ${busy ? "disabled" : ""}>${u.open ? "Xong" : "Đổi ổ"}</button>
      </div>
      ${u.open ? `<div class="capture-drive-list" role="radiogroup" aria-label="Lưu ở ổ">${list}</div>${isAuto ? "" : `<button type="button" class="text-link up-small capture-drive-reset" data-action="capture-drive-pick" data-value="">Để app tự chọn lại</button>`}` : ""}
      ${warn ? `<span class="capture-drive-warn up-small">${icon("warn", { size: 14 })}<span>${escapeHtml(warn)}</span></span>` : ""}
    </div>`;
}

function captureDriveAction(action, value) {
  const u = capDriveUi();
  if (action === "capture-drive-toggle") u.open = !u.open;
  else if (action === "capture-drive-pick") {
    u.pick = value;
    if (!value) u.open = false;
  }
  render();
}

/** "Tải xuống" › log: where a download into a Kho on several drives is stored (details only, never on the card). */
function vaultDownloadDriveLine(item) {
  const drive = item && item.toVault && item.toVault.drive;
  if (!drive || !drive.letter) return "";
  return `Lưu ở ổ ${drive.letter} · vào thư mục ${item.toVault.group || "Video lẻ"}${drive.note ? ` · ${drive.note}` : ""}`;
}

/**
 * A vault download the app stopped (bảng P, lower part): its drive got under 5 GB free, or went away.
 * { status, cls, meta, actions, busy }; the other drive offered is here, healthy and has room for what is left.
 */
function vaultDownloadBlocked(item) {
  const b = item && item.status === "blocked" && item.blocked;
  if (!b) return null;
  const letter = b.letter || "?";
  const id = escapeAttr(item.id);
  if (b.moving) {
    return { status: `Đang chuyển sang ổ ${b.to || ""}…`, cls: "is-warn", meta: `Đang chuyển phần đã tải sang ổ ${b.to || ""}. Xong thì tải tiếp phần còn lại.`, actions: "", busy: true };
  }
  const reserve = 5 * 1024 ** 3;
  const cur = item.toVault && item.toVault.drive && item.toVault.drive.memberId;
  const need = b.reason === "space" ? Math.max(0, (b.totalBytes || 0) - (b.doneBytes || 0)) : b.totalBytes || 0;
  const alt = ((vs.st && vs.st.members) || [])
    .filter((m) => m.present && !m.failing && m.id !== cur && vMemberLetter(m) !== letter && (!m.free || !m.free.free || m.free.free >= need + reserve))
    .sort((x, y) => ((y.free && y.free.free) || 0) - ((x.free && x.free.free) || 0))[0] || null;
  const altLetter = alt ? vMemberLetter(alt) : "";
  if (b.reason === "space") {
    const done = b.doneBytes ? `Đã tải ${vBytes(b.doneBytes)}${b.totalBytes > b.doneBytes ? ` / ${vBytes(b.totalBytes)}` : ""}. ` : "";
    const roomAgain = b.free >= reserve;
    return {
      status: `Tạm dừng · ổ ${letter} sắp đầy`,
      cls: "is-warn",
      meta: roomAgain
        ? `${done}Ổ ${letter} đã có lại ${vBytes(b.free)} trống: bấm Tải tiếp để tải phần còn lại.`
        : `${done}Ổ ${letter} còn dưới 5 GB nên app dừng tải để ổ không đầy hẳn.${alt ? "" : ` Không ổ nào khác của Kho còn đủ chỗ: dọn bớt ổ ${letter} rồi bấm Tải tiếp.`}`,
      actions: [
        alt && !roomAgain ? `<button type="button" class="btn primary" data-action="unblock-download" data-id="${id}" data-member="${escapeAttr(alt.id)}">${b.doneBytes ? `Chuyển phần đã tải sang ổ ${escapeHtml(altLetter)} rồi tải tiếp` : `Tải lại từ đầu vào ổ ${escapeHtml(altLetter)}`}</button>` : "",
        roomAgain || !alt ? `<button type="button" class="btn ${roomAgain ? "primary" : "secondary"}" data-action="unblock-download" data-id="${id}">Tải tiếp</button>` : ""
      ].join("")
    };
  }
  return {
    status: `Không thấy ổ ${letter}`,
    cls: "is-warn",
    meta: `Ổ ${letter} vừa mất (lỏng cáp, đổi ký tự ổ). Phần đã tải nằm trên ổ ${letter}. Ổ có lại thì app tự tải tiếp.`,
    actions: alt ? `<button type="button" class="btn secondary" data-action="unblock-download" data-id="${id}" data-member="${escapeAttr(alt.id)}" data-fresh="1">Tải lại từ đầu vào ổ ${escapeHtml(altLetter)}</button>` : ""
  };
}

/** Status of a "Tải xuống" row whose video goes to the vault: { text, cls, pending } or null. */
function vaultDownloadStatus(item) {
  if (!item || !item.toVault || item.status !== "done") return null;
  const v = item.vault || {};
  switch (v.state) {
    case "running": return { text: "Đang chuyển vào Kho riêng…", cls: "is-warn", pending: true };
    case "waiting-unlock": return { text: "Chờ mở khoá Kho riêng", cls: "is-warn", pending: true };
    case "waiting-drive": return { text: "Chờ ổ của Kho riêng · cắm lại ổ để chuyển tiếp", cls: "is-warn", pending: true };
    case "paused": return { text: "Kho riêng đang tạm dừng", cls: "is-warn", pending: true };
    case "moving-out": return { text: "Đang lưu về thư mục tải…", cls: "is-warn", pending: true };
    case "confirm": return { text: "Thiếu nhiều · chờ bạn xác nhận trong Kho riêng", cls: "is-danger", pending: true };
    case "failed": return { text: "Xong · chưa vào Kho riêng", cls: "is-danger", pending: false, error: v.error || "" };
    default: return { text: "Chờ chuyển vào Kho riêng", cls: "is-warn", pending: true };
  }
}
