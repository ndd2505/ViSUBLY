// Kho trên iCloud GĐ2 + GĐ3 end to end (21/12). Local only: needs iCloud for Windows signed in (iCloud Drive on this PC),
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
    const upHeader = await until(() => state(header).inSync === true, 180000, 1500);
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
    const up = await until(() => state(vfile).inSync === true, 240000, 1500);
    check("Video: went up to iCloud", Boolean(up), JSON.stringify(state(vfile)));
    spawnSync(HELPER, ["cloud-unpin", "--path", vfile], { windowsHide: true });
    const freed = await until(() => onCloud(vfile), 90000, 1000);
    check("Video: freed, only on the cloud now (meta still here)", Boolean(freed) && !state(path.join(to, "meta.vsm")).cloudOnly, JSON.stringify(state(vfile)));
    const listed = await until(async () => { const l = await api(cdp, "list()"); const it = l.ok && l.items.find((i) => i.id === item.id); return it && it.cloud && it.cloud.only === true ? it : null; }, 30000, 1000);
    check("Kho: listed on the cloud drive as only on the cloud", Boolean(listed && listed.memberId === memberId), JSON.stringify(listed && listed.cloud));
    await cdp.eval(`vs.items = (await window.visublyDesktop.vault.list()).items; window.__toast = ""; const t = showToast; showToast = (m) => { window.__toast = String(m); return t(m); }; await vaultPlay(${JSON.stringify(item.id)}); return true`);
    const toast = await cdp.eval(`return { toast: window.__toast, vault: Boolean(state.player.vault) }`);
    check("Phát: says it is only on iCloud Drive and opens nothing", /chỉ có trên iCloud Drive/.test(toast.toast) && !toast.vault, JSON.stringify(toast));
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
    const uj = push.ok ? await jobDone(push.jobIds[0], 600000) : null;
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
