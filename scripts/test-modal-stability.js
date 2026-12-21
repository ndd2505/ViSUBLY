// Dialogs stay put (16/12): ticking a box, a switch, an option or a tab inside any dialog must not redraw the dialog
// (no flash, no entrance animation again) nor throw any of its lists back to the top. render() patches the open
// dialog in place (app.js morphOverlays); this test holds every dialog of the app to that.
//
// Part 1 (static, no Electron): every dialog the renderer can draw is listed in DIALOGS below. A new dialog (a new
// case in renderVaultModals, a new function drawing class="dialog-overlay") fails this part until it gets an entry
// here: give it an `open` snippet with made-up data, and part 2 checks it like the others.
// Part 2 (the dev app over CDP, own runtime folder in %TEMP%, a short window so every dialog scrolls): opens each
// dialog, then for each control: scrolls it into view, clicks it and checks that
//   - the dialog and its overlay are still the same DOM nodes and no entrance animation runs again,
//   - every box that scrolls is still where it was (a box that got shorter may stop at its new end),
//   - the clicked control is still the same node,
//   - the patched DOM equals a fresh render of the same state (nothing left stale by the patch).
// Needs vendor/ffmpeg (npm run build:vendor) for the videos of the "Chuyển vào Kho" dialog.
//
// Run: node scripts/test-modal-stability.js            both parts
//      node scripts/test-modal-stability.js --static   part 1 only (CI)
//      node scripts/test-modal-stability.js --legacy   part 2 with the patching switched off: must fail (proves the test)
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn, spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const RENDERER = path.join(ROOT, "src", "renderer");
const args = new Set(process.argv.slice(2));
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail !== undefined ? ` :: ${String(detail).slice(0, 600)}` : ""}`);
}

// ---- the dialogs ------------------------------------------------------------------------------------------------
// open: page-side code that puts the dialog on screen with made-up data (helpers from PAGE_HELPERS).
// ready: page-side expression, true once the dialog is drawn in full (default: it has a .dialog).
const DIALOGS = {
  capture: { open: "openCapture()" },
  "remote-tv": { open: "Object.assign(state.remote, { pairingActive: true, pairingKind: 'tv', pairingDevice: 'TV phòng khách', pairingModel: 'Android TV', pairingCode: '483920' }); render()" },
  "remote-phone": { open: "Object.assign(state.remote, { pairingActive: true, pairingKind: 'phone', pairingDevice: 'iPhone', pairingPin: '1234' }); render()" },
  "remote-qr": { open: "Object.assign(state.remote, { pairingActive: false, qrUrl: TINY_PNG, loading: false, addresses: ['192.168.1.5'] }); render()" },
  mega: { open: "openMega()" },
  "cloud-ask": { open: "Object.assign(cloudAsk, { open: true, path: 'D:\\\\iCloudDrive\\\\Phim\\\\Video thử.mp4', name: 'Video thử.mp4', info: { provider: 'iCloud Drive', cloud: true, cloudOnly: true, size: 2.8e9, drive: 'D:', free: 4.9e9, need: 5.3e9, estimateSec: 210, enoughSpace: false }, phase: 'ask', startedAt: 0, error: '', cancelling: false }); render()" },
  "cloud-downloading": { open: "Object.assign(cloudAsk, { open: true, path: 'D:\\\\iCloudDrive\\\\Phim\\\\Video thử.mp4', name: 'Video thử.mp4', info: { provider: 'iCloud Drive', cloud: true, cloudOnly: true, size: 2.8e9, drive: 'D:', free: 4.9e9, need: 5.3e9, estimateSec: 210, enoughSpace: true }, phase: 'downloading', startedAt: 0, error: '', cancelling: false }); render()" },
  "upscale-close": { open: "up.closeRequest = { kind: 'upscale', name: 'Video thử', percent: 30, etaSec: 90 }; render()" },
  "upscale-close-move": { open: "up.closeRequest = { kind: 'vault', move: { to: 'D:', from: 'C:', total: 6, moved: 2 } }; render()" },
  "upscale-compare": { open: "openCompare()" },
  "vault:import": { open: "openVaultImport(IMPORT_FILES)", ready: "vs.modal && vs.modal.type === 'import' && !vs.modal.loading && document.querySelector('.vault-import-row')" },
  "vault:folder": { open: "vs.modal = { type: 'folder', plan: fakePlan(), busy: false }; render()" },
  "vault:recovery": { open: "vs.modal = { type: 'recovery', code: 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-2345-6789', saved: false, first: true }; render()" },
  "vault:pin-new": { open: "vs.modal = { type: 'pin-new', needsOpen: true, pin1: '', pin2: '', encryptExisting: true, busy: false, error: '' }; render()" },
  "vault:pin-change": { open: "vs.modal = { type: 'pin-change', needsOpen: true, old: '', pin1: '', pin2: '', busy: false, error: '' }; render()" },
  "vault:pin-ask": { open: "vs.modal = { type: 'pin-ask', purpose: 'recovery', pin: '', busy: false, error: '' }; render()" },
  "vault:rename": { open: "vs.modal = { type: 'rename', needsOpen: true, id: ITEMS[0].id, title: ITEMS[0].title, busy: false, error: '' }; render()" },
  "vault:move": { open: "vs.modal = { type: 'move', needsOpen: true, ids: [ITEMS[0].id], current: ITEMS[0].group, target: ITEMS[0].group, newName: '', busy: false, error: '' }; render()" },
  "vault:add-to": { open: "vs.modal = { type: 'add-to', needsOpen: true, group: 'Thư mục 01', q: '', pick: [], busy: false, error: '', created: false }; render()" },
  "vault:folder-edit": { open: "vs.modal = { type: 'folder-edit', create: false, needsOpen: true, group: 'Thư mục 01', name: 'Thư mục 01', desc: 'Mô tả', mode: 'auto', itemId: '', image: null, jpeg: null, busy: false, error: '' }; render()" },
  "vault:cover": { open: "openCover()" },
  "vault:subs": { open: "vs.modal = { type: 'subs', id: ITEMS[0].id, title: ITEMS[0].title, busy: false, error: '', confirm: -1 }; render()" },
  "vault:run-now": { open: "vs.modal = { type: 'run-now', id: 'job-1', runningName: 'Video đang chạy', percent: 42 }; render()" },
  "vault:delete": { open: "vs.modal = { type: 'delete', needsOpen: true, ids: [ITEMS[0].id, ITEMS[1].id], busy: false, error: '' }; render()" },
  "vault:export": { open: "vs.modal = { type: 'export', needsOpen: true, ids: ITEMS.slice(0, 5).map((i) => i.id), dir: 'C:\\\\Video', free: { free: 5e11, total: 1e12 }, removeFromVault: false, busy: false, error: '' }; render()" },
  "vault:drive-move": { open: "openDriveMove()" },
  "vault:check": { open: "openCheck()" },
  "vault:lock-jobs": { open: "vs.modal = { type: 'lock-jobs', busy: false, quick: false }; render()" },
  "vault:totp": { open: "vs.modal = { type: 'totp', needsOpen: true, move: false, step: 'scan', pin: '', code: '', confirm: '', secret: 'JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP', qr: TINY_PNG, busy: false, error: '' }; render()" },
  "vault:auth": { open: "vs.modal = { type: 'auth', needsOpen: true, pin: '', code: '', busy: false, error: '', danger: true, title: 'Tắt mã một lần 6 số', text: 'Sau khi tắt, chỉ cần mã PIN là mở được Kho.', submit: 'Tắt mã một lần', done: 'Đã tắt.', run: async () => ({ ok: true }) }; render()" },
  "vault:unlock-log": { open: "vs.modal = { type: 'unlock-log', loading: false, clearing: false, pin: '', code: '', busy: false, error: '', lines: Array.from({ length: 40 }, (_, i) => ({ at: Date.now() - i * 3600e3, where: i % 3 ? 'pc' : 'iphone', kind: ['ok', 'lock', 'wrong-pin', 'wrong-code', 'change'][i % 5], method: 'pin', reason: 'idle', count: i % 4 + 1, what: 'pin' })) }; render()" },
  "vault:panic-key": { open: "vs.modal = { type: 'panic-key', key: '', busy: false, error: '' }; render()" },
  "vault:cloud-play": { open: "vs.modal = { type: 'cloud-play', needsOpen: true, id: ITEMS[0].id, title: ITEMS[0].title, provider: 'iCloud Drive', reading: false, info: { cloud: true, here: false, kept: false, downloading: false, size: 2.8e9, drive: 'D:', free: 4.9e9, need: 5.3e9, estimateSec: 210, enoughSpace: false }, keep: false, play: true, phase: 'ask', startedAt: 0, error: '', cancelling: false, bytes: null, total: 2.8e9 }; render()" },
  "vault:cloud-import": { open: "vs.modal = { type: 'cloud-import', needsOpen: true, reading: false, dir: 'D:/iCloudDrive/Phim', format: 'keep', deleteOriginal: true, group: 'Phim', error: '', busy: false, plan: { dir: 'D:/iCloudDrive/Phim', name: 'Phim', provider: 'iCloud Drive', drive: 'D:', free: 6.4e9, reserve: 1073741824, truncated: false, files: [{ path: 'D:/iCloudDrive/Phim/a.mp4', name: 'a.mp4', title: 'a', size: 1.2e9, sub: '', only: true, subtitles: [] }, { path: 'D:/iCloudDrive/Phim/P2/b.mp4', name: 'b.mp4', title: 'b', size: 2.1e9, sub: 'P2', only: false, subtitles: [] }, { path: 'D:/iCloudDrive/Phim/c.mp4', name: 'c.mp4', title: 'c', size: 4.5e9, sub: '', only: true, subtitles: [] }] } }; render()" }
};

// Functions that draw a dialog overlay, with how many each draws; vault dialogs all go through vDialog.
const DIALOG_FUNCTIONS = {
  "app.js": { renderCaptureDialog: 1, renderRemoteModal: 3, renderCloudDialog: 1 },
  "mega.js": { renderMegaDialog: 1 },
  "upscale.js": { renderUpscaleCloseDialog: 1, renderVaultMoveCloseDialog: 1, renderUpscaleCompare: 1 },
  "vault.js": { vDialog: 1 }
};

// ---- part 1: every dialog is known ------------------------------------------------------------------------------
function staticPart() {
  const found = {};
  for (const file of fs.readdirSync(RENDERER).filter((f) => f.endsWith(".js"))) {
    let fn = "";
    for (const line of fs.readFileSync(path.join(RENDERER, file), "utf8").split(/\r?\n/)) {
      const m = /^(?:async )?function (\w+)/.exec(line);
      if (m) fn = m[1];
      const n = (line.match(/class="dialog-overlay/g) || []).length;
      if (!n) continue;
      found[file] = found[file] || {};
      found[file][fn] = (found[file][fn] || 0) + n;
    }
  }
  const same = JSON.stringify(sortKeys(found)) === JSON.stringify(sortKeys(DIALOG_FUNCTIONS));
  check("every function that draws a dialog is known to this test", same,
    `found ${JSON.stringify(found)}: a new dialog needs an entry in DIALOGS and DIALOG_FUNCTIONS (scripts/test-modal-stability.js)`);

  const vault = fs.readFileSync(path.join(RENDERER, "vault.js"), "utf8");
  const body = /function renderVaultModals\(\) \{([\s\S]*?)\n\}/.exec(vault);
  const kinds = body ? [...body[1].matchAll(/case "([a-z0-9-]+)":/g)].map((m) => m[1]) : [];
  check("renderVaultModals read", kinds.length > 10, kinds.length);
  const missing = kinds.filter((k) => !DIALOGS[`vault:${k}`]);
  check("every vault dialog has an entry", !missing.length, `missing: ${missing.join(", ")}: add vault:<kind> to DIALOGS`);
  const stale = Object.keys(DIALOGS).filter((k) => k.startsWith("vault:") && !kinds.includes(k.slice(6)));
  check("no entry for a vault dialog that is gone", !stale.length, stale.join(", "));
}

function sortKeys(o) {
  return Object.fromEntries(Object.keys(o).sort().map((k) => [k, typeof o[k] === "object" ? sortKeys(o[k]) : o[k]]));
}

// ---- part 2: the real app ---------------------------------------------------------------------------------------
const PAGE_HELPERS = String.raw`
const TINY_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
function hex(n) { return n.toString(16).padStart(32, "0"); }
const MEMBERS = ["C:", "D:", "E:", "F:"].map((root, i) => ({ id: hex(0xa0 + i), root: root + "\\", dir: root + "\\Kho", present: true, primary: i === 0, free: { free: 4e11 - i * 1e11, total: 1e12 }, name: "Ổ " + root }));
const ITEMS = Array.from({ length: 48 }, (_, i) => ({
  id: hex(i + 1), title: "Video thử " + String(i + 1).padStart(2, "0"), group: i < 40 ? "Thư mục " + String((i % 14) + 1).padStart(2, "0") : "",
  size: 2e8 + i * 1e6, duration: 600 + i, width: 1920, height: 1080, videoCodec: "h264", format: "keep", encrypted: false,
  subtitles: i === 0 ? Array.from({ length: 6 }, (_, k) => ({ name: "Phụ đề " + (k + 1) + ".srt", lang: "vi" })) : [],
  addedAt: new Date(Date.now() - i * 3600e3).toISOString(), thumbUrl: "", memberId: MEMBERS[i % 2].id
}));
function useFakeVault() {
  vs.items = ITEMS.map((i) => ({ ...i }));
  vs.st = { ...vs.st, members: MEMBERS };
}
function closeAll() {
  state.capture.queue = [];
  Object.assign(state.remote, { pairingActive: false, qrUrl: "", loading: false });
  if (typeof mg !== "undefined") Object.assign(mg, { open: false, loading: false, data: null, error: "", busy: false });
  up.closeRequest = null;
  up.compare = null;
  vs.modal = null;
  if (typeof cloudAsk !== "undefined") Object.assign(cloudAsk, { open: false, phase: "ask", resolve: null });
  render();
}
function openCapture() {
  const variants = [2160, 1440, 1080, 720, 480, 360].map((h, i) => ({ url: "https://example.com/" + h + ".m3u8", height: h, resolution: (h * 16 / 9) + "x" + h, bandwidth: 9e6 - i * 1e6 }));
  state.capture.queue = [{ captureId: "test-cap", origin: "chrome", name: "Video thử", pageTitle: "Video thử", pageUrl: "https://example.com/v", host: "example.com", type: "hls", variants, duration: 3600 }];
  state.capture.handled = 0;
  state.capture.name = "Video thử";
  render();
}
function openMega() {
  const files = Array.from({ length: 40 }, (_, i) => ({ handle: "h" + i, name: "Tập " + (i + 1) + ".mp4", size: 3e8 + i, path: "Mùa " + (1 + Math.floor(i / 20)), video: true }));
  Object.assign(mg, { open: true, link: "https://mega.nz/folder/test", loading: false, error: "", busy: false, toVault: false,
    data: { kind: "folder", title: "Thư mục MEGA", files, link: "https://mega.nz/folder/test" }, pick: new Set(files.map((f) => f.handle)) });
  render();
}
function openCompare() {
  up.video = up.video || { name: "Video thử.mp4", height: 720, fps: 30 };
  const variants = ["a", "b", "c", "d"].map((k, i) => ({ key: k, ok: i < 3, label: "Cấu hình " + k, steps: "x2", fps: 40 - i * 5, wholeSeconds: 600, wholeBytes: 2e9 }));
  const frames = Array.from({ length: 6 }, () => ({ before: TINY_PNG, after: { a: TINY_PNG, b: TINY_PNG, c: TINY_PNG } }));
  up.compare = { status: "done", data: { variants, frames, width: 1280, height: 720 }, tab: "a", frame: 0, split: 50 };
  render();
}
function openCover() {
  useFakeVault();
  const candidates = Array.from({ length: 7 }, (_, i) => ({ key: "f" + i, label: "0:" + String(i * 7).padStart(2, "0"), url: TINY_PNG }));
  vs.modal = { type: "cover", id: ITEMS[0].id, title: ITEMS[0].title, slots: 7, candidates, selected: "f0", loading: false, busy: false, error: "" };
  render();
}
function openDriveMove() {
  useFakeVault();
  vs.modal = { type: "drive-move", needsOpen: true, ids: ITEMS.slice(0, 6).map((i) => i.id), kind: "items", name: "6 video", group: "", to: MEMBERS[2].id, phase: "pick", jobId: "", busy: false, error: "", from: "" };
  render();
}
function openCheck() {
  useFakeVault();
  const problem = (i, k) => ({ id: ITEMS[i].id, title: ITEMS[i].title, group: ITEMS[i].group, ranges: [{ from: 60 * k, to: 60 * k + 5, chunks: 2 }] });
  const drives = MEMBERS.slice(0, 2).map((m, d) => ({ id: m.id, letter: m.root.slice(0, 2), primary: d === 0, count: 24, bytes: 5e9, good: 18,
    partial: Array.from({ length: 4 }, (_, k) => problem(d * 8 + k, k)), missing: Array.from({ length: 3 }, (_, k) => ({ id: ITEMS[d * 8 + 4 + k].id, title: ITEMS[d * 8 + 4 + k].title, group: "" })), orphans: { count: 2, bytes: 1e6 } }));
  vs.modal = { type: "check", needsOpen: true, result: { at: Date.now() - 3600e3, finishedAt: Date.now(), total: 48, good: 36, drives }, tab: MEMBERS[0].id, confirm: {}, error: "" };
  render();
}
function fakePlan() {
  return { kind: "existing", dir: "D:\\Kho cũ", current: { dir: vs.st && vs.st.dir, count: 48, available: true },
    options: { open: { allowed: true }, move: { allowed: true }, new: { allowed: true } }, target: { count: 12 } };
}

// What a box that scrolls looks like, and a stable name for it (its path from the overlay).
function scrollers(root) {
  const list = [root, ...root.querySelectorAll("*")].filter((el) => {
    if (el.scrollHeight <= el.clientHeight + 4) return false;
    const oy = getComputedStyle(el).overflowY;
    return oy === "auto" || oy === "scroll";
  });
  return list;
}
function nodePath(el, top) {
  const parts = [];
  for (let n = el; n && n !== top; n = n.parentElement) parts.unshift(n.tagName + ":" + [...n.parentElement.children].indexOf(n));
  return parts.join("/");
}
function byPath(top, p) {
  let n = top;
  for (const part of p ? p.split("/") : []) {
    const [tag, index] = part.split(":");
    n = n && n.children[Number(index)];
    if (!n || n.tagName !== tag) return null;
  }
  return n;
}
// Where every scrolling box of the overlay is, by its path (a redrawn dialog has new nodes at the same paths).
function scrollState(overlay) {
  return scrollers(overlay).map((el) => ({ path: nodePath(el, overlay), top: el.scrollTop }));
}
function scrollMoves(before, overlay, label) {
  const out = [];
  for (const b of before) {
    const el = byPath(overlay, b.path);
    if (!el) continue;
    const end = el.scrollHeight - el.clientHeight;
    if (Math.abs(el.scrollTop - b.top) > 1 && !(el.scrollTop >= end - 1 && end < b.top)) out.push(label + "scroll " + b.path + " " + b.top + " -> " + el.scrollTop);
  }
  return out;
}
// The live overlays against a fresh parse of the last rendered HTML: the first difference, or "".
function diffDom(a, b, where = "") {
  if (a.nodeType !== b.nodeType) return where + " nodeType";
  if (a.nodeType === 3 || a.nodeType === 8) return a.nodeValue === b.nodeValue ? "" : where + " text " + JSON.stringify(a.nodeValue).slice(0, 80) + " vs " + JSON.stringify(b.nodeValue).slice(0, 80);
  if (a.tagName !== b.tagName) return where + " tag " + a.tagName + " vs " + b.tagName;
  // checked / value / selected: what counts is the live state (compared below), not the attribute a tick leaves alone.
  const attrs = (el) => [...el.attributes].filter((x) => !["class", "checked", "value", "selected"].includes(x.name)).map((x) => x.name + "=" + x.value).sort().join("|");
  if (attrs(a) !== attrs(b)) return where + "/" + a.tagName + " attrs " + attrs(a).slice(0, 200) + " vs " + attrs(b).slice(0, 200);
  const cls = (el) => [...el.classList].filter((c) => c !== "is-steady").sort().join(" ");
  if (cls(a) !== cls(b)) return where + "/" + a.tagName + " class " + cls(a) + " vs " + cls(b);
  if (a.tagName === "INPUT" && (a.type === "checkbox" || a.type === "radio") && a.checked !== b.hasAttribute("checked")) return where + "/INPUT checked " + a.checked;
  if (a.tagName === "INPUT" && a.type !== "checkbox" && a.type !== "radio" && a.type !== "file" && a !== document.activeElement && a.value !== (b.getAttribute("value") ?? "")) return where + "/INPUT value";
  if (a.tagName === "SELECT") {
    const want = [...b.options].findIndex((o) => o.hasAttribute("selected"));
    if (a.selectedIndex !== (want === -1 ? (a.options.length ? 0 : -1) : want)) return where + "/SELECT selectedIndex " + a.selectedIndex + " vs " + want;
  }
  if (a.hasAttribute("data-vault-thumb") || ["VIDEO", "AUDIO", "CANVAS", "TEXTAREA"].includes(a.tagName)) return "";
  if (a.childNodes.length !== b.childNodes.length) return where + "/" + a.tagName + " children " + a.childNodes.length + " vs " + b.childNodes.length;
  for (let i = 0; i < a.childNodes.length; i += 1) {
    const d = diffDom(a.childNodes[i], b.childNodes[i], where + "/" + a.tagName + ":" + i);
    if (d) return d;
  }
  return "";
}
function liveOverlayNodes() {
  const shell = root.firstElementChild;
  const out = [];
  let inside = false;
  for (const n of shell.childNodes) {
    if (n.nodeType === 8 && n.data === "overlays") { inside = true; continue; }
    if (n.nodeType === 8 && n.data === "/overlays") break;
    if (inside) out.push(n);
  }
  return out;
}
// The dialogs as a full render would draw them now (the same calls as render() in app.js).
function freshOverlays() {
  return renderCaptureDialog() + renderRemoteModal() + (typeof renderMegaDialog === "function" ? renderMegaDialog() : "")
    + renderUpscaleModals() + renderVaultModals() + (typeof renderCloudDialog === "function" ? renderCloudDialog() : "");
}
function freshDiff() {
  const t = document.createElement("template");
  t.innerHTML = freshOverlays();
  const live = liveOverlayNodes().filter((n) => !(n.nodeType === 3 && !n.nodeValue.trim()));
  const fresh = [...t.content.childNodes].filter((n) => !(n.nodeType === 3 && !n.nodeValue.trim()));
  if (live.length !== fresh.length) return "overlay count " + live.length + " vs " + fresh.length;
  for (let i = 0; i < live.length; i += 1) {
    const d = diffDom(live[i], fresh[i], "overlay" + i);
    if (d) return d;
  }
  return "";
}
const CONTROL = 'input[type=checkbox], input[type=radio], [role=switch], [role=tab], [aria-pressed]';
const frames = (n = 2) => new Promise((resolve) => { const step = () => (n-- > 0 ? requestAnimationFrame(step) : resolve()); step(); });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
function topDialog() {
  const overlays = [...document.querySelectorAll(".dialog-overlay")];
  const overlay = overlays[overlays.length - 1] || null;
  return { overlay, dialog: overlay ? overlay.querySelector(".dialog") : null };
}
function entranceRunning(overlay, dialog) {
  return [overlay, dialog].flatMap((el) => el.getAnimations()).filter((a) => /^(fade-in|dialog-in)$/.test(a.animationName || "") && a.playState === "running").map((a) => a.animationName);
}

// Clicks up to max controls of the open dialog, one by one, and reports what broke.
async function exerciseDialog(max = 12) {
  const report = { controls: 0, scrolled: 0, problems: [] };
  let { overlay, dialog } = topDialog();
  if (!dialog) return { ...report, problems: ["no dialog on screen"] };
  await pause(260); // the entrance animation of the first open ends
  const key = modalKey();
  const token = Math.random();
  overlay.__stay = token;
  dialog.__stay = token;
  // A plain re-render (a background tick) leaves it alone too.
  const all = scrollers(overlay);
  all.forEach((el) => { el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) / 2); });
  report.scrolled = all.length;
  const before0 = scrollState(overlay);
  render();
  await frames();
  ({ overlay, dialog } = topDialog());
  if (!dialog || dialog.__stay !== token) report.problems.push("re-render without change: dialog redrawn");
  else report.problems.push(...scrollMoves(before0, overlay, "re-render without change: "));

  const controls = [...dialog.querySelectorAll(CONTROL)].filter((el) => !el.disabled && el.offsetParent !== null);
  const pickIdx = controls.length <= max ? controls.map((_, i) => i) : Array.from({ length: max }, (_, k) => Math.round((k * (controls.length - 1)) / (max - 1)));
  for (const idx of [...new Set(pickIdx)].reverse()) { // from the bottom up: the lists are scrolled when it matters
    ({ overlay, dialog } = topDialog());
    if (!dialog || modalKey() !== key) break;
    const live = [...dialog.querySelectorAll(CONTROL)].filter((el) => !el.disabled && el.offsetParent !== null);
    const el = live[idx];
    if (!el) continue;
    el.scrollIntoView({ block: "center" });
    await frames();
    const before = scrollState(overlay);
    const label = (el.getAttribute("aria-label") || el.textContent || el.closest("label")?.textContent || el.outerHTML).replace(/\s+/g, " ").trim().slice(0, 50);
    el.click();
    report.controls += 1;
    await pause(120);
    await frames();
    const now = topDialog();
    if (modalKey() !== key) { report.problems.push("'" + label + "': the dialog changed to " + (modalKey() || "nothing")); break; }
    if (!now.dialog || now.dialog.__stay !== token || now.overlay.__stay !== token) { report.problems.push("'" + label + "': dialog redrawn (flash)"); overlay = now.overlay; dialog = now.dialog; if (dialog) { overlay.__stay = token; dialog.__stay = token; } }
    const anim = now.overlay && now.dialog ? entranceRunning(now.overlay, now.dialog) : [];
    if (anim.length) report.problems.push("'" + label + "': entrance animation again " + anim.join(","));
    if (now.overlay) report.problems.push(...scrollMoves(before, now.overlay, "'" + label + "': "));
    if (!el.isConnected && (el.matches("input, [role=switch]"))) report.problems.push("'" + label + "': the control was replaced");
    // One more render of the state as it is now (some clicks only change the state): the patched DOM must then be
    // exactly what a full redraw would give.
    render();
    await frames();
    const diff = freshDiff();
    if (diff) report.problems.push("'" + label + "': patched DOM differs from a fresh render at " + diff);
  }
  return report;
}
`;

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.wait = new Map();
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (!m.id || !this.wait.has(m.id)) return;
      const { resolve, reject } = this.wait.get(m.id);
      this.wait.delete(m.id);
      if (m.error) reject(new Error(m.error.message));
      else resolve(m.result);
    };
  }
  open() { return new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; }); }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.wait.set(id, { resolve, reject }));
  }
  async eval(body) {
    const r = await this.send("Runtime.evaluate", { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch { /* gone */ } }
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let d = "";
      res.on("data", (c) => { d += c; });
      res.on("end", () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on("error", reject);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000, step = 200) {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    try { last = await fn(); } catch { last = null; }
    if (last) return last;
    await sleep(step);
  }
  return last;
}

function makeVideos(dir) {
  const ffmpeg = path.join(ROOT, "vendor", "ffmpeg", "ffmpeg.exe");
  if (!fs.existsSync(ffmpeg)) return [];
  const first = path.join(dir, "Video gốc 01.mp4");
  const r = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=2:size=320x180:rate=25",
    "-f", "lavfi", "-i", "sine=duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", first]);
  if (r.status !== 0) return [];
  const bytes = fs.readFileSync(first);
  const files = [first];
  for (let i = 2; i <= 22; i += 1) {
    const file = path.join(dir, `Video gốc ${String(i).padStart(2, "0")}.mp4`);
    fs.writeFileSync(file, Buffer.concat([bytes, Buffer.from(`pad-${i}-${Math.random()}`)])); // trailing bytes: another file
    files.push(file);
  }
  fs.writeFileSync(path.join(dir, "Video gốc 01.srt"), "1\r\n00:00:00,000 --> 00:00:01,000\r\nXin chào\r\n");
  return files;
}

async function appPart() {
  const electron = require(path.join(ROOT, "node_modules", "electron"));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-e2e-modals-"));
  const src = path.join(work, "src");
  fs.mkdirSync(src);
  const videos = makeVideos(src);
  check("test videos made (vendor/ffmpeg)", videos.length > 10, "run npm run build:vendor first");
  const port = 9400 + Math.floor(Math.random() * 400);
  const app = spawn(electron, [".", `--remote-debugging-port=${port}`], { cwd: ROOT, env: { ...process.env, VISUBLY_RUNTIME_DIR: path.join(work, "rt") }, stdio: "ignore" });
  let cdp = null;
  try {
    const target = await until(async () => (await getJson(`http://127.0.0.1:${port}/json/list`)).find((t) => t.type === "page" && /index\.html/.test(t.url)), 45000, 500);
    if (!target) throw new Error("the app did not open a window");
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1100, height: 600, deviceScaleFactor: 1, mobile: false });
    await until(() => cdp.eval("return typeof vs !== 'undefined' && typeof render === 'function' && typeof up !== 'undefined' && Boolean(window.visublyDesktop)"), 30000);
    await cdp.eval(`${PAGE_HELPERS}; Object.assign(window, { closeAll, exerciseDialog, useFakeVault, openCapture, openMega, openCompare, openCover, openDriveMove, openCheck, fakePlan, ITEMS, MEMBERS, TINY_PNG }); return true`);
    const made = await cdp.eval(`return await window.visublyDesktop.vault.setFolder(${JSON.stringify(path.join(work, "Kho"))}, "create")`);
    check("a Kho to work with", made && made.ok, JSON.stringify(made));
    await until(() => cdp.eval("return vs.st && vs.st.status === 'ready'"), 15000);
    await cdp.eval(`window.IMPORT_FILES = ${JSON.stringify(videos)}; return true`);
    if (args.has("--legacy")) await cdp.eval("morphOverlays = () => false; return true");

    for (const [name, d] of Object.entries(DIALOGS)) {
      try {
        await cdp.eval("closeAll(); useFakeVault(); return true");
        await cdp.eval(`${d.open}; return true`);
        const shown = await until(() => cdp.eval(`return Boolean(${d.ready || "document.querySelector('.dialog-overlay .dialog')"})`), 20000);
        if (!shown) {
          check(`${name}: opens`, false, await cdp.eval("return modalKey() + ' ' + (document.querySelector('.dialog-overlay') ? 'overlay' : 'no overlay')"));
          continue;
        }
        const r = await cdp.eval("return await exerciseDialog()");
        check(`${name}: stays put (${r.controls} controls, ${r.scrolled} scrolling boxes)`, !r.problems.length, r.problems.join(" | "));
      } catch (error) {
        check(`${name}: runs`, false, error.message);
      }
    }
    // The lists that used to jump really were tested scrolled.
    await cdp.eval("closeAll(); openMega(); return true");
    await sleep(300);
    const megaScroll = await cdp.eval("const l = document.querySelector('.mega-list'); return l ? l.scrollHeight > l.clientHeight : false");
    check("the MEGA list scrolls in the test window", megaScroll);
    await cdp.eval("closeAll(); return true");
  } finally {
    if (cdp) cdp.close();
    spawnSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
    await sleep(800);
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* a file still held: %TEMP% clears it */ }
  }
}

(async () => {
  staticPart();
  if (!args.has("--static")) {
    try {
      await appPart();
    } catch (error) {
      check("app part", false, error.stack);
    }
  }
  const failed = results.filter((x) => !x).length;
  console.log(failed ? `${failed} FAILED` : `ALL PASSED (${results.length})`);
  process.exitCode = failed ? 1 : 0;
})();
