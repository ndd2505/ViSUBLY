// Kho trên iCloud GĐ2 + GĐ3 + GĐ4 + GĐ5 end to end (21/12). Local only: needs iCloud for Windows signed in (iCloud Drive on this PC),
// Electron and vendor/ (FFmpeg for the test video, visubly-upscaler.exe with cloud-pin --stdin / --flat).
// The dev app runs over CDP with its own runtime folder (its own Kho, never the user's). Steps:
//   Kho        a new Kho in the runtime folder; iCloud Drive refused while it has no PIN
//   Add        with a PIN, "Thêm Kho trên iCloud Drive" (a test folder inside iCloud Drive): the folder and its
//              small files are pinned, .lock is on this PC outside iCloud, the header goes up, Cài đặt shows the card
//   Video      a video of the Kho copied onto the cloud drive by hand (pushing is GĐ3), then freed to the cloud:
//              listed as only on the cloud; Phát, the Kho media link, Lấy ra and Quét lại never download it
//   Kéo về     (GĐ3) "Kéo về máy": downloaded, copied to the Kho chính, checked, the cloud copy deleted; it plays
//   Đẩy lên    (GĐ3) "Đẩy lên iCloud" from the Kho chính (another disk: copied up): waits until iCloud has it,
//              then frees it and deletes the Kho chính copy; on the cloud only encrypted files with no plain name
//   Xem        (GĐ4) Phát on it: the dialog, "Tải về và xem", it comes down and plays; let go, it is freed again.
//              "Tải về và giữ trên máy này" pins it (stays); "Giải phóng trên máy này" frees it
//   Từ iCloud  (GĐ5) a folder of plain videos in iCloud Drive (one only on the cloud, one in a subfolder, a subtitle):
//              the plan, the dialog, "Đưa 2 video vào Kho": the one on the cloud comes down (a %), both are encrypted
//              into the Kho there in their folders, freed; once iCloud has them, the originals are deleted in iCloud
//   Remove     the video deleted, the cloud drive removed: its folder and its live folder are gone
// The test folder is removed at the end (iCloud keeps it in its Recently Deleted for 30 days).
// Run: node scripts/e2e-icloud-vault.js
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { createCloudFiles } = require("../src/main/cloud-files");
const { MOVED_MARK } = require("../src/main/vault-set");

const ROOT = path.resolve(__dirname, "..");
const HELPER = path.join(ROOT, "vendor", "upscaler", "visubly-upscaler.exe");
const FFMPEG = path.join(ROOT, "vendor", "ffmpeg", "ffmpeg.exe");
const PIN = "246810";
// How long iCloud may take to take a new file: seconds on a good day, 229 s for 64 KB seen 21/12 evening.
const UP_MS = Number(process.env.E2E_UP_MS) || 900000;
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
const attrsOf = (s) => parseInt(String(s.attrs || "0x0").slice(2), 16) || 0;
const onCloud = (file) => { const s = state(file); return Boolean(s.cloudOnly && (s.onDisk || 0) < 65536); };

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
const api = (cdp, call) => cdp.eval(`const r = await window.visublyDesktop.vault.${call}; return JSON.parse(JSON.stringify(r));`);
// The page's CSP has no connect-src for visubly-vault: (fetch fails there), so a media link is tried the way the
// player does: a <video> that loads its metadata ("ok") or errors ("error").
const tryMedia = (cdp, url) => cdp.eval(`return await new Promise((resolve) => {
  const v = document.createElement("video");
  v.muted = true;
  v.preload = "metadata";
  const done = (r) => { clearTimeout(t); v.removeAttribute("src"); v.load(); resolve(r); };
  const t = setTimeout(() => done("timeout"), 20000);
  v.onloadedmetadata = () => done("ok:" + Math.round(v.duration));
  v.onerror = () => done("error:" + (v.error && v.error.code));
  v.src = ${JSON.stringify(url)};
})`);
// A screenshot waits for a frame: with the screen off or locked none comes (21/12: it waited 80 min). 20 s at most.
async function shoot(cdp, name) {
  if (!process.env.E2E_SHOTS) return;
  const shot = await Promise.race([cdp.send("Page.captureScreenshot", { format: "png" }), sleep(20000).then(() => null)]);
  if (shot) fs.writeFileSync(path.join(process.env.E2E_SHOTS, name), Buffer.from(shot.data, "base64"));
  else console.log(`     screenshot ${name} skipped (no frame in 20 s: screen off or locked?)`);
}

async function main() {
  if (!fs.existsSync(HELPER) || !fs.existsSync(FFMPEG)) return check("vendor/ (npm run build:vendor)", false);
  const pinHelp = spawnSync(HELPER, ["cloud-pin", "--flat", "--stdin"], { input: "", encoding: "utf8", windowsHide: true });
  if (!/"type":"done"/.test(String(pinHelp.stdout))) return check("visubly-upscaler.exe has cloud-pin --stdin (npm run build:upscaler)", false, pinHelp.stderr);
  const roots = await createCloudFiles({ helperPath: HELPER }).loadRoots();
  const icloud = roots.find((r) => r.id === "iCloudDrive");
  if (!icloud) return check("iCloud Drive is set up on this PC", false);
  const dir = path.join(icloud.dir, `ViSUBLY test ${crypto.randomBytes(3).toString("hex")}`);
  const cloudKho = path.join(dir, "ViSUBLY Vault");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-e2e-icloud-vault-"));
  const kho = path.join(work, "Kho");
  const video = path.join(work, "Phim thử Kho.mp4");
  const liveRoot = path.join(path.parse(icloud.dir).root, ".visubly-live");
  const liveRootExisted = fs.existsSync(liveRoot);
  let liveDir = "";
  let app = null;
  let cdp = null;
  try {
    fs.mkdirSync(dir);
    const made = spawnSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=8:size=640x360:rate=25",
      "-f", "lavfi", "-i", "sine=duration=8", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", video]);
    check("test video made", made.status === 0, String(made.stderr || ""));

    const electron = require(path.join(ROOT, "node_modules", "electron"));
    const port = 9800 + Math.floor(Math.random() * 150);
    app = spawn(electron, [".", `--remote-debugging-port=${port}`], { cwd: ROOT, env: { ...process.env, VISUBLY_RUNTIME_DIR: path.join(work, "rt") }, stdio: "ignore" });
    const target = await until(async () => (await getJson(`http://127.0.0.1:${port}/json/list`)).find((t) => t.type === "page" && /index\.html/.test(t.url)), 45000, 500);
    if (!target) throw new Error("the app did not open a window");
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await until(() => cdp.eval("return typeof render === 'function' && typeof vs !== 'undefined' && Boolean(window.visublyDesktop)"), 30000);
    await cdp.eval("if (state.intro && typeof dismissIntro === 'function') dismissIntro(); return true");

    // ---- a Kho of its own ----
    const created = await api(cdp, `setFolder(${JSON.stringify(kho)}, "create")`);
    const ready = await until(async () => { const s = await api(cdp, "getState()"); return s.ok && s.state.status === "ready" ? s.state : null; }, 20000);
    check("Kho: made in the runtime folder", created.ok && ready, JSON.stringify(created));
    const noPin = await api(cdp, `addCloudMember(${JSON.stringify(cloudKho)})`);
    check("Add: refused while the Kho has no PIN", !noPin.ok && noPin.error.code === "no-lock" && !fs.existsSync(cloudKho), JSON.stringify(noPin));
    const drives0 = await api(cdp, "drives()");
    check("Add: Cài đặt says why (PIN first)", drives0.ok && drives0.icloud && !drives0.icloud.allowed && /mã PIN/.test(drives0.icloud.reason), JSON.stringify(drives0.icloud));
    const lockOn = await api(cdp, `enableLock(${JSON.stringify(PIN)})`);
    check("Kho: PIN set", lockOn.ok, JSON.stringify(lockOn));
    // The run waits on iCloud for 10+ minutes with no user activity: no auto-lock (15 min) in the middle of it.
    await api(cdp, "updatePrefs({ autoLockMin: 0 })");
    const primaryAsCloud = await api(cdp, `setFolder(${JSON.stringify(path.join(dir, "Kho chính"))}, "create")`);
    check("Kho chính: still never inside iCloud Drive", !primaryAsCloud.ok && primaryAsCloud.error.code === "cloud" && !fs.existsSync(path.join(dir, "Kho chính")), JSON.stringify(primaryAsCloud));

    // ---- add iCloud Drive ----
    const added = await api(cdp, `addCloudMember(${JSON.stringify(cloudKho)})`);
    check("Add: iCloud Drive is a drive of the Kho", added.ok && added.member && added.member.cloud && added.member.cloud.provider === "iCloud Drive", JSON.stringify(added));
    const memberId = added.ok ? added.member.id : "";
    liveDir = path.join(liveRoot, memberId);
    check("Add: .lock on this PC (live folder), none in iCloud", fs.existsSync(path.join(liveDir, ".lock")) && !fs.existsSync(path.join(cloudKho, ".lock")), liveDir);
    const folder = state(cloudKho);
    check("Add: the Kho folder is pinned and hidden", folder.pinnedAttr === true && (attrsOf(folder) & 0x2) !== 0, JSON.stringify(folder));
    check("Add: items/ pinned too", state(path.join(cloudKho, "items")).pinnedAttr === true);
    const header = path.join(cloudKho, "visubly-vault.json");
    check("Add: the header is pinned", state(header).pinnedAttr === true, JSON.stringify(state(header)));
    const upHeader = await until(() => state(header).inSync === true, UP_MS, 1500);
    check("Add: the header went up to iCloud", Boolean(upHeader), JSON.stringify(state(header)));
    const headerText = fs.readFileSync(header, "utf8");
    check("Add: the header on iCloud holds no key in the clear", !/"mk"|masterKey|"pin"\s*:\s*"\d/.test(headerText) && /"lock"/.test(headerText));
    const drives1 = await api(cdp, "drives()");
    const cm = drives1.ok ? drives1.members.find((m) => m.cloud) : null;
    check("Cài đặt: the cloud drive listed, no free space of its own", Boolean(cm && cm.id === memberId && cm.free === null && cm.label === "iCloud" && drives1.icloud && drives1.icloud.member === memberId), JSON.stringify(cm));
    const card = await cdp.eval(`await loadVaultDriveInfo(true); vs.st = (await window.visublyDesktop.vault.getState()).state; return renderVaultCloudMember(vs.st.members.find((m) => m.cloud), { busyTitle: "" });`);
    check("Cài đặt: the card says iCloud Drive, on the cloud, always encrypted", /iCloud Drive/.test(card) && /Trên mây/.test(card) && /luôn mã hoá/.test(card), card.slice(0, 300));
    const again = await api(cdp, `addCloudMember(${JSON.stringify(path.join(dir, "Kho thứ hai"))})`);
    check("Add: a second Kho in iCloud Drive refused", !again.ok && again.error.code === "same-drive", JSON.stringify(again));

    // ---- a video on the cloud drive ----
    const size = fs.statSync(video).size;
    const imp = await api(cdp, `importFiles([{ path: ${JSON.stringify(video)}, size: ${size}, group: "Thử" }], { format: "keep" })`);
    check("Video: imported into the Kho", imp.ok, JSON.stringify(imp));
    const item = await until(async () => { const l = await api(cdp, "list()"); return l.ok && l.items.find((i) => !i.broken) ? l.items.find((i) => !i.broken) : null; }, 60000, 500);
    check("Video: in the Kho chính, not on the cloud drive", Boolean(item && item.memberId !== memberId && !item.cloud), JSON.stringify(item && { m: item.memberId, c: item.cloud }));
    await until(async () => { const j = await api(cdp, "jobs()"); return j.ok && !j.jobs.some((x) => ["queued", "running"].includes(x.status)); }, 60000, 500);
    const from = path.join(kho, "items", item.id);
    const to = path.join(cloudKho, "items", item.id);
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
    const vfile = path.join(to, "video.vsv");
    check("Video: copied by hand into the cloud drive inherits the pin of items/", state(vfile).pinnedAttr === true && state(path.join(to, "meta.vsm")).pinnedAttr === true);
    const up = await until(() => state(vfile).inSync === true, UP_MS, 1500);
    check("Video: went up to iCloud", Boolean(up), JSON.stringify(state(vfile)));
    spawnSync(HELPER, ["cloud-unpin", "--path", vfile], { windowsHide: true });
    const freed = await until(() => onCloud(vfile), 90000, 1000);
    check("Video: freed, only on the cloud now (meta still here)", Boolean(freed) && !state(path.join(to, "meta.vsm")).cloudOnly, JSON.stringify(state(vfile)));
    const listed = await until(async () => { const l = await api(cdp, "list()"); const it = l.ok && l.items.find((i) => i.id === item.id); return it && it.cloud && it.cloud.only === true ? it : null; }, 30000, 1000);
    check("Kho: listed on the cloud drive as only on the cloud", Boolean(listed && listed.memberId === memberId), JSON.stringify(listed && listed.cloud));
    // GĐ4: Phát asks first (nothing comes down until "Tải về và xem").
    await cdp.eval(`vs.st = (await window.visublyDesktop.vault.getState()).state; vs.items = (await window.visublyDesktop.vault.list()).items; window.__toast = ""; const t = showToast; showToast = (m) => { window.__toast = String(m); return t(m); }; await vaultPlay(${JSON.stringify(item.id)}); return true`);
    const ask = await until(() => cdp.eval(`const m = vs.modal; const el = document.querySelector(".vault-cloud-dialog"); return m && m.type === "cloud-play" && !m.reading && el ? { phase: m.phase, info: m.info, text: el.innerText, vault: Boolean(state.player.vault) } : null`), 20000, 300);
    check("Phát: asks (iCloud Drive, Tải về và xem, Giữ trên máy này) and opens nothing", Boolean(ask && ask.phase === "ask" && !ask.vault && /iCloud Drive/.test(ask.text) && /Tải về và xem/.test(ask.text) && /Giữ trên máy này/.test(ask.text)), JSON.stringify(ask && { phase: ask.phase, text: ask.text.slice(0, 400) }));
    check("Phát: the dialog knows the room on the drive of iCloud Drive", Boolean(ask && ask.info && ask.info.drive && ask.info.need > ask.info.size && ask.info.enoughSpace === true), JSON.stringify(ask && ask.info));
    await shoot(cdp, "watch-ask.png");
    await cdp.eval("vs.modal = null; render(); return true");
    const media = await tryMedia(cdp, listed.mediaUrl);
    check("Media link: refused (no data read)", /^error:/.test(media), String(media));
    const exp = await api(cdp, `exportItems([${JSON.stringify(item.id)}], ${JSON.stringify(work)}, false, { pin: ${JSON.stringify(PIN)} })`);
    check("Lấy ra: refused, says why", !exp.ok && exp.error.code === "cloud-only" && /iCloud Drive/.test(exp.error.message), JSON.stringify(exp));
    const rescan = await api(cdp, "rescan()");
    check("Quét lại: the cloud video left out", rescan.ok && rescan.cloudSkipped === 1, JSON.stringify(rescan));
    await sleep(8000);
    check("Video: after all that, still only on the cloud (nothing downloaded it)", onCloud(vfile), JSON.stringify(state(vfile)));
    const primaryId = (await api(cdp, "getState()")).state.members.find((m) => m.primary).id;
    const jobDone = async (jobId, ms) => until(async () => {
      const j = await api(cdp, "jobs()");
      const job = j.ok && j.jobs.find((x) => x.id === jobId);
      return job && !["queued", "running", "paused"].includes(job.status) ? job : null;
    }, ms, 1000);

    // ---- Kéo về máy (GĐ3) ----
    const t0 = Date.now();
    const pull = await api(cdp, `moveToDrive({ ids: [${JSON.stringify(item.id)}], to: ${JSON.stringify(primaryId)} })`);
    check("Kéo về: the job starts", pull.ok && pull.jobIds && pull.jobIds.length === 1, JSON.stringify(pull));
    const pj = pull.ok ? await jobDone(pull.jobIds[0], 300000) : null;
    const pit = pj && pj.items && pj.items[0];
    check("Kéo về: done, it was a pull (downloaded first)", Boolean(pj && pj.status === "done" && pj.options.cloud === "down" && pit && pit.how === "down"), JSON.stringify(pj && { s: pj.status, e: pj.error, it: pit }));
    console.log(`     pull took ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    check("Kéo về: the video is in the Kho chính, no mark", fs.existsSync(path.join(from, "video.vsv")) && !fs.existsSync(path.join(from, ".moved-to")), fs.existsSync(from) ? fs.readdirSync(from).join(",") : "no folder");
    const cloudLeft = fs.existsSync(to) ? fs.readdirSync(to).join(",") : "";
    const t0b = Date.now();
    // A video read in the last 60 s counts as being watched (IN_USE_MS, vault-set): the preview clip made at import
    // read it, so the cloud copy often goes up to a minute after that (seen 20-35 s after the job, 21/12).
    const goneCloud = cloudLeft ? await until(() => !fs.existsSync(to), 75000, 500) : true;
    check("Kéo về: the cloud copy is deleted", Boolean(goneCloud), cloudLeft);
    console.log(`     cloud copy ${cloudLeft ? `still there at the end of the job (${cloudLeft}), gone ${((Date.now() - t0b) / 1000).toFixed(1)} s later` : "gone when the job ended"}`);
    const back = await until(async () => { const l = await api(cdp, "list()"); const it = l.ok && l.items.find((i) => i.id === item.id); return it && it.memberId === primaryId && !it.cloud ? it : null; }, 20000, 500);
    check("Kéo về: listed in the Kho chính, no cloud mark", Boolean(back), "");
    const media2 = back ? await tryMedia(cdp, back.mediaUrl) : "";
    const media2b = back ? await tryMedia(cdp, `${back.mediaUrl}&e2e=${Date.now()}`) : "";
    console.log(`     media link after the pull: same link ${media2}, a fresh link ${media2b}`);
    if (!/^ok:/.test(media2)) {
      // The app says why a media link was refused (vault-ipc handleProtocol): those lines, for the next look.
      try {
        const lines = fs.readFileSync(path.join(work, "rt", "logs", "main.log"), "utf8").split(/\r?\n/).filter((l) => /protocol media|keep-awake|vault/.test(l));
        console.log(`     main.log:\n       ${lines.slice(-12).join("\n       ")}`);
      } catch { /* no log yet */ }
    }
    check("Kéo về: it plays (8 s video, from the Kho media link)", /^ok:8$/.test(media2), String(media2));
    // The dialog of "Đẩy lên iCloud…" (menu ⋯ of the video): the iCloud row, how it goes, the button.
    const dlg = await cdp.eval(`
      vs.st = (await window.visublyDesktop.vault.getState()).state;
      vs.items = (await window.visublyDesktop.vault.list()).items;
      const item = findVaultItem(${JSON.stringify(item.id)});
      const menu = vCloudMenu([item], "item").map((m) => m[0]);
      await vaultDriveMoveAction("mvd-up-item", item.id, "");
      await new Promise((r) => setTimeout(r, 400));
      const el = document.querySelector(".vault-mv-dialog");
      return { menu, text: el ? el.innerText : "" };`);
    check("Giao diện: the video's menu offers Đẩy lên (not Kéo về)", JSON.stringify(dlg.menu) === '["mvd-up-item"]', JSON.stringify(dlg.menu));
    check("Giao diện: the dialog has the iCloud row (always encrypted) and the push button", /iCloud Drive · luôn mã hoá/.test(dlg.text) && /Đẩy 1 video lên iCloud Drive/.test(dlg.text) && /chép tạm qua ổ D:/.test(dlg.text), dlg.text.slice(0, 600));
    await shoot(cdp, "push-dialog.png");
    await cdp.eval("vs.modal = null; render(); return true");

    // ---- Đẩy lên iCloud (GĐ3) ----
    const t1 = Date.now();
    const push = await api(cdp, `moveToDrive({ ids: [${JSON.stringify(item.id)}], to: ${JSON.stringify(memberId)} })`);
    check("Đẩy lên: the job starts", push.ok && push.jobIds && push.jobIds.length === 1, JSON.stringify(push));
    const waiting = push.ok ? await until(async () => { const j = await api(cdp, "jobs()"); const job = j.ok && j.jobs.find((x) => x.id === push.jobIds[0]); return job && job.items[0] && ["upload", "done"].includes(job.items[0].st) ? job : null; }, 120000, 500) : null;
    check("Đẩy lên: copied up (another disk), then waits for iCloud", Boolean(waiting && waiting.items[0].how === "up"), JSON.stringify(waiting && waiting.items[0]));
    // Right away (before any screenshot): the old copy stays, marked, until iCloud has the new one.
    const kept = waiting && waiting.items[0].st === "upload" ? fs.existsSync(path.join(from, "video.vsv")) && fs.existsSync(path.join(from, MOVED_MARK)) : null;
    if (kept === null) console.log("     (iCloud had it before the first look: the kept copy is not checked)");
    check("Đẩy lên: meanwhile the Kho chính copy is kept, marked", kept !== false, fs.existsSync(from) ? fs.readdirSync(from).join(",") : "gone");
    if (process.env.E2E_SHOTS && waiting && waiting.items[0].st === "upload") {
      await cdp.eval(`vs.modal = { type: "drive-move", needsOpen: true, ids: [${JSON.stringify(item.id)}], kind: "video", name: "", group: null, to: ${JSON.stringify(memberId)}, phase: "run", jobId: ${JSON.stringify(push.jobIds[0])}, busy: false, error: "", from: "" }; render(); return true`);
      await sleep(1500);
      await shoot(cdp, "push-running.png");
      await cdp.eval("vs.modal = null; render(); return true");
    }
    const uj = push.ok ? await jobDone(push.jobIds[0], UP_MS + 600000) : null;
    check("Đẩy lên: done once iCloud has it", Boolean(uj && uj.status === "done" && uj.options.cloud === "up" && uj.doneCount === 1), JSON.stringify(uj && { s: uj.status, e: uj.error, w: uj.warning, it: uj.items[0] }));
    console.log(`     push took ${((Date.now() - t1) / 1000).toFixed(1)} s (from the job: ${uj && uj.finishedAt && uj.startedAt ? ((uj.finishedAt - uj.startedAt) / 1000).toFixed(1) : "?"} s)`);
    check("Đẩy lên: the Kho chính copy is deleted", !fs.existsSync(from));
    const freed2 = await until(() => onCloud(vfile), 90000, 1000);
    check("Đẩy lên: the video is freed, only on the cloud; meta and cover stay on this PC", Boolean(freed2) && !state(path.join(to, "meta.vsm")).cloudOnly, JSON.stringify(state(vfile)));
    const names = fs.readdirSync(to);
    const meta = fs.readFileSync(path.join(to, "meta.vsm"));
    check("Đẩy lên: on iCloud only encrypted files, no plain name or title", names.every((n) => /\.(vsv|vsm|vsb)$/.test(n)) && !meta.includes(Buffer.from("Phim thử")) && !meta.includes(Buffer.from("Thử")), names.join(","));
    const listed3 = await until(async () => { const l = await api(cdp, "list()"); const it = l.ok && l.items.find((i) => i.id === item.id); return it && it.memberId === memberId && it.cloud && it.cloud.only === true && !it.cloud.uploading ? it : null; }, 30000, 1000);
    check("Đẩy lên: listed on the cloud drive, only on the cloud, no longer uploading", Boolean(listed3));
    check("Đẩy lên: nothing pending in the live folder", !fs.existsSync(path.join(liveDir, "cloud-moves.json")) || JSON.parse(fs.readFileSync(path.join(liveDir, "cloud-moves.json"), "utf8")).length === 0);

    // ---- Xem video chỉ có trên iCloud (GĐ4) ----
    const views = () => { try { return JSON.parse(fs.readFileSync(path.join(liveDir, "cloud-views.json"), "utf8")); } catch { return []; } };
    await cdp.eval(`vs.st = (await window.visublyDesktop.vault.getState()).state; vs.items = (await window.visublyDesktop.vault.list()).items; await vaultPlay(${JSON.stringify(item.id)}); return true`);
    await until(() => cdp.eval(`return Boolean(vs.modal && vs.modal.type === "cloud-play" && !vs.modal.reading && document.querySelector('[data-vault="vcloud-start"]'))`), 20000, 300);
    const t2 = Date.now();
    await cdp.eval(`document.querySelector('[data-vault="vcloud-start"]').click(); return true`);
    // What the dialog showed while it came down (a % when iCloud's staging copy could be read).
    const seen = [];
    const played = await until(async () => {
      const s = await cdp.eval(`const m = vs.modal; return { phase: m && m.type === "cloud-play" ? m.phase : "", bytes: m && m.bytes, total: m && m.total, vault: state.player.vault ? state.player.vault.id : "" }`);
      if (s.phase === "downloading") seen.push(s.bytes);
      return s.vault ? s : null;
    }, 300000, 250);
    console.log(`     watch: came down and opened in ${((Date.now() - t2) / 1000).toFixed(1)} s; bytes seen: ${JSON.stringify(seen.filter((b) => b != null).slice(-6))} (${seen.length} looks)`);
    check("Xem: Tải về và xem -> downloaded, then the player opens it", Boolean(played && played.vault === item.id), JSON.stringify(played));
    check("Xem: here now, not pinned (will be freed after)", !onCloud(vfile) && state(vfile).pinnedAttr !== true, JSON.stringify(state(vfile)));
    check("Xem: noted in the live folder to be freed after (not in iCloud)", views().some((v) => v.id === item.id) && !fs.existsSync(path.join(cloudKho, "cloud-views.json")), JSON.stringify(views()));
    const playing = await until(() => cdp.eval(`const v = document.getElementById("mainPlayerVideo"); return v && v.readyState >= 1 && Math.round(v.duration) === 8 ? Math.round(v.duration) : null`), 20000, 300);
    check("Xem: the player has it (8 s)", playing === 8, String(playing));
    await shoot(cdp, "watch-playing.png");
    await sleep(20000); // more than one settle (15 s) while the player shows it
    check("Xem: not freed while the player shows it", !onCloud(vfile) && views().some((v) => v.id === item.id && v.watched), JSON.stringify(views()));
    const t3 = Date.now();
    await cdp.eval("vaultUnloadPlayer(); setScreen('vault'); return true");
    // Freed once nothing read it for IN_USE_MS (60 s) and a settle ran (15 s), then iCloud frees it (1-6 s).
    const freed3 = await until(() => onCloud(vfile), 180000, 1000);
    check("Xem: let go -> freed again, only on the cloud", Boolean(freed3), JSON.stringify(state(vfile)));
    console.log(`     freed ${((Date.now() - t3) / 1000).toFixed(1)} s after the player let it go`);
    check("Xem: the note is gone", !views().some((v) => v.id === item.id), JSON.stringify(views()));

    // "Tải về và giữ trên máy này" (menu ⋯), then "Giải phóng trên máy này".
    const menu4 = await cdp.eval(`vs.items = (await window.visublyDesktop.vault.list()).items; return vCloudWatchMenu(findVaultItem(${JSON.stringify(item.id)})).map((m) => m[0])`);
    check("Giao diện: only on the cloud -> the menu offers Tải về và giữ", JSON.stringify(menu4) === '["vcloud-fetch"]', JSON.stringify(menu4));
    await cdp.eval(`window.__toast = ""; vaultCloudAction("vcloud-fetch", ${JSON.stringify(item.id)}); return true`);
    const keptHere = await until(async () => { const l = await api(cdp, "list()"); const it = l.ok && l.items.find((i) => i.id === item.id); return it && it.cloud && it.cloud.only === false && it.cloud.kept === true ? it : null; }, 300000, 1000);
    check("Giữ: downloaded and kept (pinned)", Boolean(keptHere) && state(vfile).pinnedAttr === true && !onCloud(vfile), JSON.stringify(state(vfile)));
    const toast4 = await until(() => cdp.eval("return /Đã tải xong/.test(window.__toast) ? window.__toast : null"), 10000, 300);
    check("Giữ: a toast says it is done", Boolean(toast4), String(toast4));
    await sleep(20000);
    check("Giữ: never freed by itself, no note", !onCloud(vfile) && !views().some((v) => v.id === item.id));
    const menu5 = await cdp.eval(`vs.items = (await window.visublyDesktop.vault.list()).items; return vCloudWatchMenu(findVaultItem(${JSON.stringify(item.id)})).map((m) => m[0])`);
    check("Giao diện: kept -> the menu offers Giải phóng", JSON.stringify(menu5) === '["vcloud-free"]', JSON.stringify(menu5));
    await cdp.eval(`await vaultCloudAction("vcloud-free", ${JSON.stringify(item.id)}); return true`);
    const freed4 = await until(() => onCloud(vfile), 90000, 1000);
    check("Giải phóng: only on the cloud again, not pinned", Boolean(freed4) && state(vfile).pinnedAttr !== true, JSON.stringify(state(vfile)));

    // ---- Đưa video từ iCloud vào Kho (GĐ5) ----
    const plainDir = path.join(dir, "Phim thường");
    fs.mkdirSync(path.join(plainDir, "Phần 2"), { recursive: true });
    const p1 = path.join(plainDir, "Tập một.mp4");
    const p2 = path.join(plainDir, "Phần 2", "Tập hai.mp4");
    const s1 = path.join(plainDir, "Tập một.srt");
    for (const [out, src] of [[p1, "testsrc2=duration=6:size=640x360:rate=25"], [p2, "smptebars=duration=5:size=640x360:rate=25"]]) {
      const r = spawnSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", src, "-f", "lavfi", "-i", "sine=duration=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", out]);
      check(`Từ iCloud: test video ${path.basename(out)} made in iCloud Drive`, r.status === 0, String(r.stderr || ""));
    }
    fs.writeFileSync(s1, "1\n00:00:01,000 --> 00:00:03,000\nXin chào\n");
    const upPlain = await until(() => [p1, p2, s1].every((f) => state(f).inSync === true), UP_MS, 1500);
    check("Từ iCloud: the plain videos went up", Boolean(upPlain), JSON.stringify([p1, p2, s1].map((f) => state(f).inSync)));
    spawnSync(HELPER, ["cloud-unpin", "--path", p1], { windowsHide: true });
    check("Từ iCloud: one of them freed (only on the cloud)", Boolean(await until(() => onCloud(p1), 90000, 1000)), JSON.stringify(state(p1)));
    const plan5 = await api(cdp, `cloudImportPlan(${JSON.stringify(plainDir)})`);
    const f1 = plan5.ok && plan5.files.find((f) => f.path === p1);
    const f2 = plan5.ok && plan5.files.find((f) => f.path === p2);
    check("Plan: 2 videos, which one is only on the cloud, the subfolder, the subtitle", plan5.ok && plan5.files.length === 2 && f1 && f1.only === true && f1.sub === "" && f1.subtitles.length === 1 && f2 && f2.only === false && f2.sub === "Phần 2", JSON.stringify(plan5));
    check("Plan: the room on the drive of iCloud Drive", plan5.ok && plan5.free > 0 && plan5.drive === path.parse(icloud.dir).root.slice(0, 2) && plan5.reserve > 0, JSON.stringify(plan5.ok && { free: plan5.free, drive: plan5.drive, reserve: plan5.reserve }));
    const inKho = await api(cdp, `cloudImportPlan(${JSON.stringify(cloudKho)})`);
    check("Plan: the Kho's own folder refused", !inKho.ok && inKho.error.code === "inside-vault", JSON.stringify(inKho));
    const outside = await api(cdp, `cloudImport({ files: [{ path: ${JSON.stringify(video)}, size: 1, title: "x", group: "x" }] })`);
    check("Start: a video outside iCloud Drive refused", !outside.ok && outside.error.code === "nothing", JSON.stringify(outside));
    // The dialog (the folder picker is the system's: the plan is given to it as the picker would).
    await cdp.eval(`vs.modal = { type: "cloud-import", reading: false, dir: ${JSON.stringify(plainDir)}, format: "keep", deleteOriginal: true, group: "", plan: null, error: "", busy: false }; const p = await window.visublyDesktop.vault.cloudImportPlan(${JSON.stringify(plainDir)}); vs.modal.plan = p; vs.modal.group = p.name; render(); return true`);
    const dlg5 = await until(() => cdp.eval(`const el = document.querySelector(".vault-cloud-dialog"); return el && vs.modal && vs.modal.type === "cloud-import" ? el.innerText : null`), 10000, 300);
    check("Dialog: 2 videos, 1 only on the cloud, the subfolder kept, delete after it is up", Boolean(dlg5) && /2 video/.test(dlg5) && /1 video chỉ có trên iCloud Drive/.test(dlg5) && /Phim thường › Phần 2 \(1\)/.test(dlg5) && /Xoá bản gốc trên iCloud Drive sau khi bản mã hoá đã lên/.test(dlg5) && /Đưa 2 video vào Kho/.test(dlg5), String(dlg5).slice(0, 600));
    await shoot(cdp, "import-ask.png");
    const t5 = Date.now();
    await cdp.eval(`window.__toast = ""; document.querySelector('[data-vault="vcloud-import-go"]').click(); return true`);
    const queued5 = await until(() => cdp.eval("return /Đã xếp 2 video/.test(window.__toast) && state.screen === 'vault-jobs' ? true : null"), 20000, 300);
    check("Start: queued, the jobs screen shows", Boolean(queued5));
    const stages5 = new Set();
    const pcts5 = [];
    let shot5 = false;
    const done5 = await until(async () => {
      const j = await api(cdp, "jobs()");
      const mine = j.ok ? j.jobs.filter((x) => x.type === "import" && x.source && [p1, p2].includes(x.source.path)) : [];
      for (const x of mine) {
        if (x.stage) stages5.add(`${path.basename(x.source.path)}:${x.stage}`);
        if (x.stage === "download" && x.downPct != null) pcts5.push(x.downPct);
        if (x.stage === "download" && !shot5) {
          shot5 = true;
          await shoot(cdp, "import-download.png");
        }
      }
      return mine.length === 2 && mine.every((x) => !["queued", "running", "paused"].includes(x.status)) ? mine : null;
    }, 400000, 500);
    console.log(`     from iCloud: 2 videos in ${((Date.now() - t5) / 1000).toFixed(1)} s; stages ${JSON.stringify([...stages5])}; % seen ${JSON.stringify(pcts5.slice(-5))}`);
    check("Jobs: both done", Boolean(done5) && done5.every((x) => x.status === "done"), JSON.stringify(done5 && done5.map((x) => [x.status, x.error])));
    const j1 = done5 && done5.find((x) => x.source.path === p1);
    const j2 = done5 && done5.find((x) => x.source.path === p2);
    check("Jobs: the one on the cloud came down first, the other did not", Boolean(j1 && j1.stages[0].key === "download" && j2 && j2.stages[0].key !== "download"), JSON.stringify([j1 && j1.stages, j2 && j2.stages]));
    check("Jobs: no Xoá bản gốc step in them (the original goes once it is up)", Boolean(j1 && !j1.stages.some((s) => s.key === "trash")), JSON.stringify(j1 && j1.stages));
    const l5 = await api(cdp, "list()");
    const n1 = l5.ok && l5.items.find((i) => i.title === "Tập một");
    const n2 = l5.ok && l5.items.find((i) => i.title === "Tập hai");
    check("Kho: both on the cloud drive, encrypted, in their folders", Boolean(n1 && n2) && n1.memberId === memberId && n2.memberId === memberId && n1.encrypted && n1.group === "Phim thường" && n2.group === "Phim thường › Phần 2", JSON.stringify([n1 && [n1.memberId, n1.group, n1.encrypted], n2 && [n2.memberId, n2.group]]));
    check("Kho: with its subtitle", Boolean(n1 && (n1.subtitles || []).length === 1), JSON.stringify(n1 && n1.subtitles));
    const files5 = n1 ? fs.readdirSync(path.join(cloudKho, "items", n1.id)) : [];
    check("iCloud: only encrypted files with no plain name in the new item", files5.length > 0 && files5.every((f) => /^(video\.vsv|meta\.vsm|thumb\.vsb|preview\.vsb|sub-\d+\.vsb)$/.test(f)), JSON.stringify(files5));
    check("iCloud: nothing half-written left in the Kho there", !fs.existsSync(path.join(cloudKho, ".tmp")) && !fs.existsSync(path.join(cloudKho, ".resume")));
    const notes5 = () => { try { return JSON.parse(fs.readFileSync(path.join(liveDir, "cloud-moves.json"), "utf8")); } catch { return []; } };
    const t6 = Date.now();
    const gone5 = await until(() => ![p1, p2, s1].some((f) => fs.existsSync(f)), UP_MS + 600000, 2000);
    console.log(`     originals deleted ${((Date.now() - t6) / 1000).toFixed(1)} s after the jobs`);
    check("iCloud: once the copies are up, the originals (and the subtitle) are deleted in iCloud Drive", Boolean(gone5), JSON.stringify([p1, p2, s1].map((f) => fs.existsSync(f))));
    const v5 = n1 ? path.join(cloudKho, "items", n1.id, "video.vsv") : "";
    check("iCloud: the new video freed, only on the cloud", Boolean(v5 && (await until(() => onCloud(v5), 90000, 1000))), JSON.stringify(v5 && state(v5)));
    check("Kho: the notes are gone", !notes5().some((m) => m.id === (n1 && n1.id) || m.id === (n2 && n2.id)), JSON.stringify(notes5()));
    const job5 = await cdp.eval(`vs.jobs = (await window.visublyDesktop.vault.jobs()).jobs; const j = vs.jobs.find((x) => x.id === ${JSON.stringify(j1 && j1.id)}); return j ? vaultJobDoneText(j) : ""`);
    check("Giao diện: the job says it goes up, then the original is deleted", /lên iCloud Drive khi nó nhận đủ, rồi xoá bản gốc/.test(job5), job5);
    const del5 = await api(cdp, `deleteItems(${JSON.stringify([n1, n2].filter(Boolean).map((i) => i.id))})`);
    check("Từ iCloud: the two new videos deleted from the Kho", del5.ok, JSON.stringify(del5));

    // ---- remove ----
    const del = await api(cdp, `deleteItems([${JSON.stringify(item.id)}])`);
    check("Remove: the video deleted", del.ok, JSON.stringify(del));
    const removed = await api(cdp, `removeMember(${JSON.stringify(memberId)})`);
    check("Remove: the cloud drive removed, its folder and live folder gone", removed.ok && !fs.existsSync(path.join(cloudKho, "visubly-vault.json")) && !fs.existsSync(liveDir), JSON.stringify(removed));
  } finally {
    if (cdp) cdp.close();
    if (app) {
      spawnSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { windowsHide: true });
      await sleep(1500);
    }
    if (process.env.E2E_SHOTS) try { fs.copyFileSync(path.join(work, "rt", "logs", "main.log"), path.join(process.env.E2E_SHOTS, "main.log")); } catch { /* no log */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (error) { console.log(`     could not remove the test folder: ${error.message}`); }
    // iCloud can put the (empty) folder back while it syncs the deletes (seen 21/12): watch it for a minute.
    for (let t = 0; t < 12; t += 1) {
      await sleep(5000);
      if (fs.existsSync(dir)) try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* next round */ }
    }
    if (fs.existsSync(dir)) console.log(`     the test folder came back: ${dir}`);
    if (liveDir) try { fs.rmSync(liveDir, { recursive: true, force: true }); } catch { /* gone */ }
    if (!liveRootExisted) try { fs.rmdirSync(liveRoot); } catch { /* not empty or gone */ }
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* temp */ }
  }
}

main().catch((error) => check("e2e ran", false, error.stack || error.message)).finally(() => {
  const failed = results.filter((r) => !r).length;
  console.log(failed ? `${failed} FAILED` : `all ${results.length} passed`);
  process.exit(failed ? 1 : 0);
});
