// iCloud GĐ1 end to end (21/12). Local only: needs iCloud for Windows signed in (iCloud Drive on this PC), Electron
// and vendor/ (npm run build:vendor: FFmpeg for the test video, visubly-upscaler.exe with the cloud-* commands).
// The dev app runs over CDP with its own runtime folder. A new test folder in iCloud Drive gets made-up files:
//   "Phim trên máy 01.mp4"  a small real video that stays on this PC
//   "Phim mây 02.mp4"       the same video, freed to the cloud
//   "Phim lớn 03.mp4"       200 MB of random bytes, freed to the cloud (for the cancel)
// Then, in the app:
//   Thư viện   the cloud cards draw no <video>, showing them downloads nothing (10 s), the local card gets its picture
//   Player     a click asks first; Bỏ qua leaves the file on the cloud and the screen as it was;
//              "Tải về và xem" downloads it, the player opens and plays it, its card then gets a picture
//   Cancel     Huỷ tải on the big one closes the dialog and the file stays on the cloud (iCloud does not finish it)
//   Esc        cancels the same way
//   Explorer   "Mở bằng ViSUBLY" of a cloud file asks too
//   Kho        a new Kho inside iCloud Drive is refused and nothing is created there
// The test folder is removed at the end (iCloud keeps it in its Recently Deleted for 30 days).
// Run: node scripts/e2e-icloud.js
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { createCloudFiles } = require("../src/main/cloud-files");

const ROOT = path.resolve(__dirname, "..");
const HELPER = path.join(ROOT, "vendor", "upscaler", "visubly-upscaler.exe");
const FFMPEG = path.join(ROOT, "vendor", "ffmpeg", "ffmpeg.exe");
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail !== undefined ? ` :: ${String(detail).slice(0, 500)}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000, step = 250) {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    try { last = await fn(); } catch { last = null; }
    if (last) return last;
    await sleep(step);
  }
  return last;
}

function state(file) {
  const r = spawnSync(HELPER, ["cloud-state", "--path", file], { encoding: "utf8", windowsHide: true });
  const line = String(r.stdout || "").split(/\r?\n/).find((l) => l.startsWith("{"));
  return line ? JSON.parse(line) : {};
}
const onCloud = (file) => { const s = state(file); return Boolean(s.cloudOnly && (s.onDisk || 0) < 65536); };

async function freeToCloud(file) {
  const t0 = Date.now();
  while (state(file).inSync !== true && Date.now() - t0 < 240000) await sleep(1500);
  if (state(file).inSync !== true) return false;
  spawnSync(HELPER, ["cloud-unpin", "--path", file], { windowsHide: true });
  return Boolean(await until(() => onCloud(file), 90000, 1000));
}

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

async function main() {
  if (!fs.existsSync(HELPER) || !fs.existsSync(FFMPEG)) return check("vendor/ (npm run build:vendor)", false);
  const roots = await createCloudFiles({ helperPath: HELPER }).loadRoots();
  const icloud = roots.find((r) => r.id === "iCloudDrive");
  if (!icloud) return check("iCloud Drive is set up on this PC", false);
  const dir = path.join(icloud.dir, `ViSUBLY test ${crypto.randomBytes(3).toString("hex")}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-e2e-icloud-"));
  const local = path.join(dir, "Phim trên máy 01.mp4");
  const small = path.join(dir, "Phim mây 02.mp4");
  const big = path.join(dir, "Phim lớn 03.mp4");
  let app = null;
  let cdp = null;
  try {
    fs.mkdirSync(dir);
    const made = spawnSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=6:size=640x360:rate=25",
      "-f", "lavfi", "-i", "sine=duration=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", local]);
    check("test video made", made.status === 0, String(made.stderr || ""));
    fs.copyFileSync(local, small);
    fs.appendFileSync(small, Buffer.from(`pad-${Math.random()}`));
    const fd = fs.openSync(big, "w");
    for (let i = 0; i < 25; i += 1) fs.writeSync(fd, crypto.randomBytes(8 * 1024 * 1024));
    fs.closeSync(fd);
    console.log("     uploading the test files to iCloud and freeing two of them…");
    const freed = await Promise.all([freeToCloud(small), freeToCloud(big)]);
    check("two files only on the cloud now", freed[0] && freed[1], JSON.stringify([state(small), state(big)]));
    check("the local one is on this PC", !state(local).cloudOnly);

    const electron = require(path.join(ROOT, "node_modules", "electron"));
    const port = 9800 + Math.floor(Math.random() * 150);
    app = spawn(electron, [".", `--remote-debugging-port=${port}`], { cwd: ROOT, env: { ...process.env, VISUBLY_RUNTIME_DIR: path.join(work, "rt") }, stdio: "ignore" });
    const target = await until(async () => (await getJson(`http://127.0.0.1:${port}/json/list`)).find((t) => t.type === "page" && /index\.html/.test(t.url)), 45000, 500);
    if (!target) throw new Error("the app did not open a window");
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await until(() => cdp.eval("return typeof render === 'function' && typeof cloudAsk !== 'undefined' && Boolean(window.visublyDesktop)"), 30000);
    await cdp.eval("if (state.intro && typeof dismissIntro === 'function') dismissIntro(); return true");

    // ---- Thư viện ----
    await cdp.eval(`await openDroppedFolders([${JSON.stringify(dir)}]); return true`);
    const cards = await until(() => cdp.eval(`
      const cards = [...document.querySelectorAll(".folder-video-card")];
      if (cards.length < 3) return null;
      return cards.map((c) => ({ path: c.dataset.videoPath, cloud: Boolean(c.querySelector(".folder-thumb.is-cloud")), video: Boolean(c.querySelector("video")), tag: (c.querySelector(".folder-video-tag.cloud") || {}).textContent || "" }));`), 30000);
    const byPath = (p) => (cards || []).find((c) => c.path === p) || {};
    check("Thư viện: 3 cards", cards && cards.length === 3, JSON.stringify(cards));
    check("Thư viện: cloud cards have no <video>, say Trên mây", byPath(small).cloud && !byPath(small).video && byPath(big).cloud && !byPath(big).video && /Trên mây/.test(byPath(small).tag), JSON.stringify(cards));
    check("Thư viện: the local card keeps its <video> picture and says Đã có trên máy", !byPath(local).cloud && byPath(local).video && /Đã có trên máy/.test(byPath(local).tag), JSON.stringify(byPath(local)));
    const pic = await until(() => cdp.eval(`return Boolean([...document.querySelectorAll(".folder-video-card")].find((c) => c.dataset.videoPath === ${JSON.stringify(local)} && c.querySelector(".folder-thumb.loaded")))`), 15000);
    check("Thư viện: the local card got its picture", pic);
    await sleep(10000);
    check("Thư viện: showing the cloud cards downloaded nothing (10 s)", onCloud(small) && onCloud(big), JSON.stringify([state(small), state(big)]));

    // ---- Player: ask, Bỏ qua ----
    const clickCard = (p) => cdp.eval(`const c = [...document.querySelectorAll(".folder-video-card")].find((x) => x.dataset.videoPath === ${JSON.stringify(p)}); c.click(); return true`);
    await clickCard(small);
    const ask = await until(() => cdp.eval(`const d = document.querySelector("[data-cloud-dialog]"); return d ? { text: d.innerText, download: Boolean(d.querySelector('[data-cloud="download"]:not([disabled])')) } : null`), 10000);
    check("player: a click on a cloud video asks first", ask && /chưa có trên máy/i.test(ask.text) && /ICLOUD DRIVE/.test(ask.text) && ask.download, JSON.stringify(ask));
    check("player: the ask shows the drive's free space", ask && /còn .* trống/.test(ask.text), ask && ask.text);
    await cdp.eval(`document.querySelector('[data-cloud="close"]').click(); return true`);
    const after = await until(() => cdp.eval(`return !document.querySelector("[data-cloud-dialog]") ? { screen: state.screen, video: state.player.videoPath } : null`), 5000);
    check("Bỏ qua: dialog gone, still on Thư viện, nothing opened", after && after.screen === "folder" && after.video !== small, JSON.stringify(after));
    await sleep(3000);
    check("Bỏ qua: the file stays on the cloud", onCloud(small), JSON.stringify(state(small)));

    // ---- Player: download and play ----
    await clickCard(small);
    await until(() => cdp.eval(`return Boolean(document.querySelector('[data-cloud="download"]'))`), 10000);
    await cdp.eval(`document.querySelector('[data-cloud="download"]').click(); return true`);
    const playing = await until(() => cdp.eval(`const v = document.getElementById("mainPlayerVideo"); return state.screen === "player" && state.player.videoPath === ${JSON.stringify(small)} && v && v.readyState >= 2 && !document.querySelector("[data-cloud-dialog]") ? { t: v.currentTime } : null`), 90000, 500);
    check("Tải về và xem: the player opens and plays it", Boolean(playing), JSON.stringify(await cdp.eval(`return { screen: state.screen, path: state.player.videoPath, cloud: cloudAsk.phase, err: cloudAsk.error }`)));
    check("Tải về và xem: the file is on this PC now", !state(small).cloudOnly, JSON.stringify(state(small)));
    await cdp.eval(`setScreen("folder"); return true`);
    const cardNow = await until(() => cdp.eval(`const c = [...document.querySelectorAll(".folder-video-card")].find((x) => x.dataset.videoPath === ${JSON.stringify(small)}); return c && c.querySelector("video") && !c.querySelector(".folder-thumb.is-cloud") ? true : null`), 10000);
    check("Thư viện: its card is a normal card now", cardNow);

    // ---- Cancel ----
    await clickCard(big);
    await until(() => cdp.eval(`return Boolean(document.querySelector('[data-cloud="download"]'))`), 10000);
    await cdp.eval(`document.querySelector('[data-cloud="download"]').click(); return true`);
    const dl = await until(() => cdp.eval(`return cloudAsk.phase === "downloading" && document.querySelector('[data-cloud="cancel"]') ? document.querySelector("[data-cloud-dialog]").innerText : null`), 10000);
    check("Huỷ tải: the dialog shows the download with the time waited", dl && /Đang tải từ iCloud Drive/.test(dl) && /Đã chờ/.test(dl), dl);
    await sleep(2500);
    await cdp.eval(`document.querySelector('.dialog-actions [data-cloud="cancel"]').click(); return true`);
    const gone = await until(() => cdp.eval(`return !cloudAsk.open && !document.querySelector("[data-cloud-dialog]") ? { screen: state.screen } : null`), 20000);
    check("Huỷ tải: the dialog closes, the screen stays", gone && gone.screen === "folder", JSON.stringify(gone));
    await sleep(15000);
    check("Huỷ tải: 15 s later the big file is still only on the cloud (iCloud stopped too)", onCloud(big), JSON.stringify(state(big)));

    // ---- Esc ----
    await clickCard(big);
    await until(() => cdp.eval(`return Boolean(document.querySelector('[data-cloud="download"]'))`), 10000);
    await cdp.eval(`document.querySelector('[data-cloud="download"]').click(); return true`);
    await until(() => cdp.eval(`return cloudAsk.phase === "downloading"`), 10000);
    await sleep(1500);
    await cdp.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true`);
    const escGone = await until(() => cdp.eval(`return !cloudAsk.open`), 20000);
    check("Esc: cancels the download and closes", escGone);
    await sleep(12000);
    check("Esc: the big file is still only on the cloud", onCloud(big), JSON.stringify(state(big)));

    // ---- Explorer "Mở bằng" ----
    await cdp.eval(`enqueueOpenFiles([${JSON.stringify(big)}]); return true`);
    const opened = await until(() => cdp.eval(`return cloudAsk.open && document.querySelector("[data-cloud-dialog]") ? true : null`), 15000);
    check("Mở bằng ViSUBLY: a cloud file asks too", opened);
    await cdp.eval(`closeCloudDialog(); return true`);
    check("Mở bằng ViSUBLY: still on the cloud after Bỏ qua", onCloud(big));

    // ---- Kho ----
    const khoDir = path.join(dir, "Kho thử");
    const kho = await cdp.eval(`try { const r = await window.visublyDesktop.vault.setFolder(${JSON.stringify(khoDir)}, "create"); return JSON.stringify(r); } catch (e) { return "throw:" + e.message; }`);
    check("Kho: a new Kho inside iCloud Drive is refused", /cloud|iCloud Drive/.test(kho) && !/"ok":true/.test(kho), kho);
    check("Kho: nothing was created there", !fs.existsSync(khoDir));
  } finally {
    if (cdp) cdp.close();
    if (app) {
      try { app.kill(); } catch { /* gone */ }
      await sleep(1500);
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (error) { console.log(`     could not remove the test folder: ${error.message}`); }
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* temp */ }
  }
}

main().catch((error) => check("e2e ran", false, error.stack || error.message)).finally(() => {
  const failed = results.filter((r) => !r).length;
  console.log(failed ? `${failed} FAILED` : `all ${results.length} passed`);
  process.exit(failed ? 1 : 0);
});
