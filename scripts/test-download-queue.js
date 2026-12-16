// The download queue across a restart (16/12, 1.9.1). 1.9.0 read the queue before a constant it needs was
// declared, threw on every row with missing parts, started with an empty queue and then deleted the videos in
// the Kho's waiting folder (.incoming) that no row pointed to any more.
//   node scripts/test-download-queue.js           static checks + three real starts of the app (needs vendor/ffmpeg)
//   node scripts/test-download-queue.js --static  static checks only (CI)
// The app part starts Electron with a temp VISUBLY_RUNTIME_DIR: nothing of the real data is read or written.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const args = new Set(process.argv.slice(2));
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` -- ${detail}`}`);
}

// ---- static: the order of main.js ---------------------------------------------------------------------------
function staticPart() {
  const src = fs.readFileSync(path.join(ROOT, "src", "main", "main.js"), "utf8").replace(/\r\n/g, "\n");
  const lines = src.split("\n");
  // 1.9.0 called it inside the single-instance block near the top (indented): that fails here.
  const calls = lines.map((l, i) => [l, i]).filter(([l]) => /\bloadDownloadQueue\(\)/.test(l) && !/^function /.test(l) && !/^\s*(\/\/|\*)/.test(l));
  check("main.js: the queue is read in one place, at the top level", calls.length === 1 && /^\S/.test(calls[0][0]), calls.map(([l, i]) => `${i + 1}: ${l}`).join(" | "));
  const at = calls.length ? calls[0][1] : -1;
  // Every top-level const / let / class must be declared before that line: functions reached from the load see them.
  const later = lines.map((l, i) => [l, i]).filter(([l, i]) => i > at && /^(const|let|class)\s/.test(l));
  check("main.js: the queue is read after every top-level declaration (no TDZ)", at > 0 && !later.length, later.map(([l, i]) => `${i + 1}: ${l.slice(0, 60)}`).join(" | "));
  const persist = src.slice(src.indexOf("function persistDownloadQueue()"), src.indexOf("\n}\n", src.indexOf("function persistDownloadQueue()")));
  check("main.js: the queue file is written to a side file and renamed", /\.tmp`/.test(persist) && /renameSync\(/.test(persist));
  const clean = src.slice(src.indexOf("async function cleanVaultStaging()"), src.indexOf("\n}\n", src.indexOf("async function cleanVaultStaging()")));
  check("main.js: the Kho's waiting folder is left alone after an unclean queue read", /downloadQueueLoad\.clean/.test(clean));
  check("main.js: a whole video without its row is rescued, not deleted", /rescueStagingVideo\(target/.test(src));
}

// ---- the app ---------------------------------------------------------------------------------------------------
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

async function launch(work) {
  const electron = require(path.join(ROOT, "node_modules", "electron"));
  const port = 9400 + Math.floor(Math.random() * 400);
  const app = spawn(electron, [".", `--remote-debugging-port=${port}`], { cwd: ROOT, env: { ...process.env, VISUBLY_RUNTIME_DIR: path.join(work, "rt") }, stdio: "ignore" });
  const stop = async () => {
    spawnSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
    await sleep(1200);
  };
  try {
    const target = await until(async () => (await getJson(`http://127.0.0.1:${port}/json/list`)).find((t) => t.type === "page" && /index\.html/.test(t.url)), 45000, 500);
    if (!target) throw new Error("the app did not open a window");
    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    // The preload API comes before app.js has run: wait for the first screen too.
    await until(() => cdp.eval("return Boolean(window.visublyDesktop && window.visublyDesktop.vault && typeof setScreen === 'function' && document.querySelector('.nav-item'))"), 30000);
    return { cdp, stop: async () => { cdp.close(); await stop(); } };
  } catch (error) {
    await stop();
    throw error;
  }
}

function makeVideo(file, seconds = 2) {
  const ffmpeg = path.join(ROOT, "vendor", "ffmpeg", "ffmpeg.exe");
  const r = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `testsrc=duration=${seconds}:size=320x180:rate=25`,
    "-f", "lavfi", "-i", `sine=duration=${seconds}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file]);
  return r.status === 0 && fs.existsSync(file);
}

function aged(file) {
  const t = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(file, t, t);
}

const id = () => crypto.randomUUID();
const deadUrl = (n) => `http://127.0.0.1:9/never-${n}.m3u8`; // a closed port: no traffic leaves the PC

async function appPart() {
  const ffmpeg = path.join(ROOT, "vendor", "ffmpeg", "ffmpeg.exe");
  if (!fs.existsSync(ffmpeg)) {
    check("vendor/ffmpeg is there (npm run build:vendor)", false);
    return;
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-e2e-queue-"));
  const user = path.join(work, "rt", "user-data");
  const queueFile = path.join(user, "download-queue.json");
  const kho = path.join(work, "Kho");
  const incoming = path.join(kho, ".incoming");
  const mainLog = path.join(work, "rt", "logs", "main.log");
  const logText = () => { try { return fs.readFileSync(mainLog, "utf8"); } catch { return ""; } };
  const aside = (label) => fs.readdirSync(user).filter((f) => f.startsWith(`download-queue.${label}-`));
  let run = null;
  try {
    // 0. A Kho (no PIN), kept as is: format "keep" so the hand-overs finish in seconds.
    run = await launch(work);
    const made = await run.cdp.eval(`return await window.visublyDesktop.vault.setFolder(${JSON.stringify(kho)}, "create")`);
    check("setup: a Kho", made && made.ok, JSON.stringify(made));
    await run.stop();
    run = null;
    const settingsFile = path.join(user, "settings.json");
    const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    check("setup: the Kho is in the settings", settings.vaultDir && path.resolve(settings.vaultDir) === path.resolve(kho), settings.vaultDir);
    fs.writeFileSync(settingsFile, JSON.stringify({ ...settings, vaultFormat: "keep", notifyOnComplete: false }));
    fs.mkdirSync(incoming, { recursive: true });

    // 1. A clean queue with every kind of row the restart touches, and leftovers in the waiting folder.
    const ids = { missing: id(), blocked: id(), replaces: id(), pending: id(), plain: id(), orphan: id() };
    const stage = (key) => path.join(incoming, `${ids[key]}.mp4`);
    check("videos made", makeVideo(stage("missing")) && makeVideo(stage("pending")) && makeVideo(stage("orphan"), 3));
    const plainOut = path.join(work, "downloads", "Bản tải thường.mp4");
    fs.mkdirSync(path.dirname(plainOut), { recursive: true });
    makeVideo(plainOut);
    const junk = path.join(incoming, `${id()}.mp4`);
    fs.writeFileSync(junk, crypto.randomBytes(40000)); // a run cut short: not a readable video
    const junkText = path.join(incoming, "ghi-chu.txt");
    fs.writeFileSync(junkText, "x");
    for (const f of [stage("orphan"), junk, junkText]) aged(f);
    const now = new Date().toISOString();
    const toVault = { format: "keep", quality: "visual", cover: false, group: "" };
    const rows = [
      { id: ids.missing, name: "Hàng thiếu đoạn", type: "m3u8", url: deadUrl(1), output: stage("missing"), status: "done", phase: "done", finishedAt: now, toVault,
        missing: { count: 40, total: 400, seconds: 420, review: "pending", reviewUntil: Date.now() + 60000 } },
      { id: ids.blocked, name: "Hàng chờ ổ đĩa", type: "m3u8", url: deadUrl(2), output: path.join(work, "downloads", "b.mp4"), status: "blocked", phase: "blocked",
        blocked: { reason: "space", letter: "Z:", free: 1, at: Date.now(), doneBytes: 10, totalBytes: 100 } },
      { id: ids.replaces, name: "Hàng tải lại", type: "m3u8", url: deadUrl(3), output: path.join(work, "downloads", "r.mp4"), status: "canceled", phase: "canceled",
        replaces: { kind: "file", id: "", name: "Bản cũ", height: 480 } },
      { id: ids.pending, name: "Hàng chờ vào Kho", type: "m3u8", url: deadUrl(4), output: stage("pending"), status: "done", phase: "done", finishedAt: now, toVault, vault: { state: "queued", jobId: "x", error: "" } },
      { id: ids.plain, name: "Bản tải thường", type: "mp4", url: deadUrl(5), output: plainOut, status: "done", phase: "done", finishedAt: now }
    ];
    const seeded = JSON.stringify({ items: rows, parallelItems: 1, localWorkers: 4, downloadDir: path.join(work, "downloads") });
    fs.writeFileSync(queueFile, seeded);

    run = await launch(work);
    const state1 = await until(async () => {
      const st = await run.cdp.eval("return await window.visublyDesktop.download.getState()");
      return st && Array.isArray(st.items) && st.items.length ? st : null;
    }, 20000);
    const has = (st, key) => Boolean(st && st.items.some((r) => r.id === ids[key]));
    check("clean start: no 'Could not load download queue' in the log", !/Could not load download queue/.test(logText()));
    check("clean start: the blocked row is back, still blocked", state1 && state1.items.some((r) => r.id === ids.blocked && r.status === "blocked"), JSON.stringify(state1 && state1.items.map((r) => [r.name, r.status])));
    check("clean start: the re-download row is back with what it replaces", state1 && state1.items.some((r) => r.id === ids.replaces && r.replaces && r.replaces.kind === "file"));
    check("clean start: the plain row is back", has(state1, "plain"));
    check("clean start: the copy of a good read is kept (.bak)", fs.existsSync(`${queueFile}.bak`) && fs.readFileSync(`${queueFile}.bak`, "utf8") === seeded);
    // The rows waiting for the Kho, the one that asked about missing parts and the orphan all end up in the Kho.
    const titles = async () => {
      const l = await run.cdp.eval("return await window.visublyDesktop.vault.list()");
      return l && Array.isArray(l.items) ? l.items.map((x) => x.title) : [];
    };
    const inKho = await until(async () => {
      const t = await titles();
      return t.includes("Hàng thiếu đoạn") && t.includes("Hàng chờ vào Kho") && t.some((x) => /^Video khôi phục \d\d\/\d\d\/\d{4} \d\d:\d\d$/.test(x)) ? t : null;
    }, 90000, 500);
    const got = inKho || (await titles().catch(() => []));
    check("clean start: the row with missing parts went into the Kho (Vẫn lưu after a restart)", got.includes("Hàng thiếu đoạn"), got.length + " videos");
    check("clean start: the row waiting for the Kho went into the Kho", got.includes("Hàng chờ vào Kho"));
    check("clean start: a whole video without its row is rescued into the Kho as 'Video khôi phục …'", got.some((x) => /^Video khôi phục /.test(x)), got.filter((x) => !/^Hàng/.test(x)).length + " other");
    check("clean start: the cut-short file is deleted", !fs.existsSync(junk));
    check("clean start: other leftovers are deleted", !fs.existsSync(junkText));
    const rescueLog = logText();
    check("log: the rescue is written without a title", /handed to the Kho again \(Video khôi phục\)/.test(rescueLog) && !rescueLog.includes("Hàng chờ vào Kho"));
    await sleep(1500);
    let kept = null;
    try { kept = JSON.parse(fs.readFileSync(queueFile, "utf8")); } catch {}
    check("clean start: the queue file reads whole, no side file left", kept && Array.isArray(kept.items) && !fs.existsSync(`${queueFile}.tmp`));
    check("clean start: the rows that went into the Kho left the queue, the others stayed", kept && !kept.items.some((r) => r.id === ids.pending || r.id === ids.missing)
      && [ids.blocked, ids.replaces, ids.plain].every((x) => kept.items.some((r) => r.id === x)), JSON.stringify(kept && kept.items.map((r) => r.name)));
    await run.stop();
    run = null;

    // 2. A row that cannot be restored: the others come back, it is set aside, the waiting folder is not touched.
    const leftover = path.join(incoming, `${id()}.mp4`);
    fs.writeFileSync(leftover, crypto.randomBytes(30000));
    aged(leftover);
    const good = { id: id(), name: "Hàng tốt", type: "m3u8", url: deadUrl(6), output: path.join(work, "downloads", "g.mp4"), status: "canceled", phase: "canceled" };
    fs.writeFileSync(queueFile, JSON.stringify({ items: [null, good, { ...rows[1] }], parallelItems: 1, localWorkers: 4 }));
    run = await launch(work);
    const state2 = await until(async () => {
      const st = await run.cdp.eval("return await window.visublyDesktop.download.getState()");
      return st && st.items.length >= 2 ? st : null;
    }, 20000);
    check("bad row: the good rows are back", state2 && state2.items.some((r) => r.id === good.id) && state2.items.some((r) => r.id === ids.blocked), JSON.stringify(state2 && state2.items.map((r) => r.name)));
    await sleep(4000); // the vault starts and would clean its waiting folder by now
    const rejected = aside("rejected");
    check("bad row: set aside in download-queue.rejected-*.json", rejected.length === 1 && JSON.parse(fs.readFileSync(path.join(user, rejected[0]), "utf8")).items.length === 1, rejected.join(","));
    check("bad row: the waiting folder is left alone this time", fs.existsSync(leftover));
    check("bad row: the log says why", /left as they are: the download queue did not come back cleanly/.test(logText()));
    check("bad row: the copy of the last good read is not replaced", fs.readFileSync(`${queueFile}.bak`, "utf8") === seeded);
    await run.stop();
    run = null;

    // 3. A queue file cut in half (power cut while writing, before 1.9.1): kept aside, the last good copy is used.
    const half = seeded.slice(0, Math.floor(seeded.length / 2));
    fs.writeFileSync(queueFile, half);
    run = await launch(work);
    const state3 = await until(async () => {
      const st = await run.cdp.eval("return await window.visublyDesktop.download.getState()");
      return st && st.items.length ? st : null;
    }, 20000);
    const bad = aside("bad");
    check("half file: kept as download-queue.bad-*.json", bad.length === 1 && fs.readFileSync(path.join(user, bad[0]), "utf8") === half, bad.join(","));
    check("half file: the rows of the last good read are back", state3 && [ids.blocked, ids.replaces, ids.plain].every((x) => state3.items.some((r) => r.id === x)), JSON.stringify(state3 && state3.items.map((r) => r.name)));
    await sleep(4000);
    check("half file: the waiting folder is left alone", fs.existsSync(leftover));
    await run.stop();
    run = null;

    // 4. QA-05: the drive holding the waiting folder is not there at start -> the row waits for it (not failed for
    // good) and goes into the Kho once the folder is back.
    const away = `${incoming}-away`;
    const late = { id: id(), name: "Hàng chờ ổ Kho", type: "m3u8", url: deadUrl(7), output: path.join(incoming, `${id()}.mp4`), status: "done", phase: "done", finishedAt: now, toVault, vault: { state: "queued", jobId: "x", error: "" } };
    makeVideo(late.output);
    fs.rmSync(leftover, { force: true });
    fs.renameSync(incoming, away);
    fs.writeFileSync(queueFile, JSON.stringify({ items: [late], parallelItems: 1, localWorkers: 4 }));
    run = await launch(work);
    const waiting = await until(async () => {
      const st = await run.cdp.eval("return await window.visublyDesktop.download.getState()");
      const row = st && st.items.find((r) => r.id === late.id);
      return row && row.vault && row.vault.state === "waiting-drive" ? row : null;
    }, 20000);
    check("drive away: the row waits for the drive (waiting-drive), not failed", Boolean(waiting));
    const rowText = await run.cdp.eval("setScreen('download'); await new Promise((r) => setTimeout(r, 800)); return document.body.innerText");
    const at = rowText.indexOf("Hàng chờ ổ Kho");
    check("drive away: the row says it waits for the Kho's drive", /Chờ ổ của Kho riêng/.test(rowText), at >= 0 ? rowText.slice(at, at + 200).replace(/\s+/g, " ") : `row not shown: ${rowText.slice(0, 300).replace(/\s+/g, " ")}`);
    if (fs.existsSync(incoming)) {
      for (const n of fs.readdirSync(away)) fs.renameSync(path.join(away, n), path.join(incoming, n));
    } else {
      fs.renameSync(away, incoming);
    }
    const lateIn = await until(async () => {
      const l = await run.cdp.eval("return await window.visublyDesktop.vault.list()");
      return l && Array.isArray(l.items) && l.items.some((x) => x.title === "Hàng chờ ổ Kho");
    }, 45000, 1000);
    check("drive back: handed over within the 15 s check and in the Kho", lateIn);
    await run.stop();
    run = null;
  } finally {
    if (run) await run.stop().catch(() => {});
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
