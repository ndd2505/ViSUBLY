// Tải xuống 20/12: Tạm dừng / Tiếp tục / Tải ngay / tiếp tục sau khi mở lại, on the real app and engine against a
// slow local "CDN" (nothing leaves the PC). Starts Electron with a temp VISUBLY_RUNTIME_DIR.
//   node scripts/test-download-pause.js            (needs vendor/ffmpeg; Python for the engine in dev)
//   VISUBLY_TEST_SHOTS=<folder> also saves screenshots of the Tải xuống screen there.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const FFMPEG = path.join(ROOT, "vendor", "ffmpeg", "ffmpeg.exe");
const FFPROBE = path.join(ROOT, "vendor", "ffmpeg", "ffprobe.exe");
const SHOTS = process.env.VISUBLY_TEST_SHOTS || "";
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : ` -- ${detail}`}`);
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

// ---- the slow CDN: Range requests, ~2 MB/s per connection, every request logged ------------------------------
function startCdn(dir) {
  const log = [];
  const server = http.createServer((req, res) => {
    const file = path.join(dir, decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, ""));
    if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end();
      return;
    }
    const size = fs.statSync(file).size;
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
    log.push({ path: path.basename(file), range: m ? `${start}-${end}` : "", at: Date.now() });
    const head = { "Content-Length": String(end - start + 1), "Accept-Ranges": "bytes", "Content-Type": file.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : file.endsWith(".png") ? "image/png" : "application/octet-stream" };
    if (m) head["Content-Range"] = `bytes ${start}-${end}/${size}`;
    res.writeHead(m ? 206 : 200, head);
    if (req.method === "HEAD") return res.end();
    const fd = fs.openSync(file, "r");
    let open = true;
    const close = () => { if (open) { open = false; fs.closeSync(fd); } };
    let pos = start;
    // ~2 MB/s per connection; ?kbps=N slows a file further, .ts segments go at 256 KB/s (a 60 s HLS takes ~10 s)
    const kbps = Number(new URL(req.url, "http://x").searchParams.get("kbps")) || (file.endsWith(".ts") ? 256 : 2048);
    const slow = !file.endsWith(".m3u8") && !file.endsWith(".png");
    const step = () => {
      if (res.destroyed || !open) return close();
      const n = Math.min(64 * 1024, end + 1 - pos);
      if (n <= 0) {
        close();
        return res.end();
      }
      const buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, pos);
      pos += n;
      res.write(buf);
      setTimeout(step, slow ? Math.round((64 * 1000) / kbps) : 0);
    };
    res.on("close", close);
    step();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, log, base: `http://127.0.0.1:${server.address().port}` })));
}

// ---- the app ------------------------------------------------------------------------------------------------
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

const started = [];
async function launch(work, env = {}) {
  const electron = require(path.join(ROOT, "node_modules", "electron"));
  const port = 9400 + Math.floor(Math.random() * 400);
  const app = spawn(electron, [".", `--remote-debugging-port=${port}`], { cwd: ROOT, env: { ...process.env, VISUBLY_RUNTIME_DIR: path.join(work, "rt"), ...env }, stdio: "ignore" });
  started.push(app.pid);
  const stop = async () => {
    spawnSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
    await sleep(1500);
  };
  try {
    const target = await until(async () => (await getJson(`http://127.0.0.1:${port}/json/list`)).find((t) => t.type === "page" && /index\.html/.test(t.url)), 45000, 500);
    if (!target) throw new Error("the app did not open a window");
    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await until(() => cdp.eval("return Boolean(window.visublyDesktop && typeof setScreen === 'function' && document.querySelector('.nav-item'))"), 30000);
    return { cdp, stop: async () => { cdp.close(); await stop(); } };
  } catch (error) {
    await stop();
    throw error;
  }
}

const sha1 = (file) => crypto.createHash("sha1").update(fs.readFileSync(file)).digest("hex");
const alive = (pid) => Boolean(pid) && /\d/.test(spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH"], { encoding: "utf8" }).stdout.replace(/INFO:.*/g, ""));
const ledgerLines = (file) => { try { return fs.readFileSync(file, "utf8").split(/\s+/).filter(Boolean); } catch { return []; } };

async function appPart() {
  if (!fs.existsSync(FFMPEG)) {
    check("vendor/ffmpeg is there (npm run build:vendor)", false);
    return;
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-e2e-pause-"));
  const cdnDir = path.join(work, "cdn");
  const downloads = path.join(work, "downloads");
  const user = path.join(work, "rt", "user-data");
  fs.mkdirSync(cdnDir, { recursive: true });
  fs.mkdirSync(downloads, { recursive: true });
  fs.mkdirSync(user, { recursive: true });
  // 48 MB "movie" (bytes only: the MP4 path copies ranges) and a 60 s HLS made by ffmpeg.
  const movie = path.join(cdnDir, "movie.mp4");
  const seed = crypto.createHash("sha256").update("visubly").digest();
  const big = Buffer.alloc(48 * 1024 * 1024);
  for (let i = 0; i < big.length; i += 32) seed.copy(big, i, 0, Math.min(32, big.length - i)), big.writeUInt32LE(i, i);
  fs.writeFileSync(movie, big);
  const want = sha1(movie);
  const hlsDir = path.join(cdnDir, "hls");
  fs.mkdirSync(hlsDir);
  spawnSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=60:size=640x360:rate=25", "-f", "lavfi", "-i", "sine=duration=60",
    "-c:v", "libx264", "-b:v", "1500k", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "-f", "hls", "-hls_time", "2", "-hls_list_size", "0", "-hls_segment_filename", path.join(hlsDir, "s%03d.ts"), path.join(hlsDir, "index.m3u8")]);
  check("setup: HLS made", fs.existsSync(path.join(hlsDir, "index.m3u8")));
  fs.writeFileSync(path.join(user, "settings.json"), JSON.stringify({ downloadDir: downloads, maxParallelDownloads: 1, segmentWorkers: 4, notifyOnComplete: false, keepAwakeUntilDone: false }));
  const cdn = await startCdn(cdnDir);
  const id = () => crypto.randomUUID();
  const row = (name, url, type = "mp4") => ({ id: id(), name, type, url, selectedUrl: url, output: path.join(downloads, `${name}.mp4`), status: "queued", phase: "queued", workers: 4 });
  const workDir = (prefix, item) => path.join(downloads, ".extracting_video_tmp", `${prefix}${item.id}`);
  let run = null;
  const state = () => run.cdp.eval("return await window.visublyDesktop.download.getState()");
  const item = async (itemId) => (await state()).items.find((r) => r.id === itemId);
  const call = (expr) => run.cdp.eval(`return await window.visublyDesktop.download.${expr}`);
  const shot = async (name) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    const r = await run.cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(r.data, "base64"));
  };
  try {
    // "full <folder>" in this file makes that folder look under 5 GB free (main.js downloadTestState)
    const flag = path.join(work, "drive-flag.txt");
    fs.writeFileSync(flag, "");
    const testEnv = { VISUBLY_TEST_DRIVE_FLAG: flag, VISUBLY_TEST_DRIVE_TICK_MS: "1000" };
    const poster = path.join(cdnDir, "poster.png");
    spawnSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=1", "-frames:v", "1", poster]);
    run = await launch(work, testEnv);

    // 1. MP4 (Range): pause once some 4 MB chunks are done -> process gone, parts kept; resume fetches only the rest.
    const a = row("Phim A", `${cdn.base}/movie.mp4`);
    await call(`enqueueItems([${JSON.stringify(a)}])`);
    await call("startQueue()");
    const ledgerA = path.join(workDir("mp4fast_", a), "done.list");
    const early = await until(() => (ledgerLines(ledgerA).length >= 3 ? ledgerLines(ledgerA) : null), 60000, 100);
    check("mp4: chunks finish one by one into the ledger", Boolean(early), ledgerLines(ledgerA).join(" "));
    const running = await item(a.id);
    const pid = running && running.pid;
    const t0 = Date.now();
    const r1 = await call(`pauseItem(${JSON.stringify(a.id)})`);
    const pauseMs = Date.now() - t0;
    check("mp4: Tạm dừng accepted", r1 && r1.ok, JSON.stringify(r1));
    const paused = await until(async () => { const r = await item(a.id); return r && r.status === "paused" ? r : null; }, 15000);
    check("mp4: row is paused", Boolean(paused), JSON.stringify(await item(a.id)));
    await sleep(800);
    check("mp4: the engine process is gone", pid && !alive(pid), `pid ${pid}`);
    const kept = ledgerLines(ledgerA);
    check("mp4: work folder and ledger kept", fs.existsSync(workDir("mp4fast_", a)) && kept.length >= 3, `${kept.length} at pause ${early ? early.length : 0}; t=${pauseMs} ms; ${JSON.stringify((paused && paused.logs || []).slice(-8))}`);
    check("mp4: progress kept, resumable", paused && paused.progress > 0 && paused.paused && paused.paused.resumable === true, paused && JSON.stringify({ p: paused.progress, paused: paused.paused }));
    check("mp4: no partial output file", !fs.existsSync(a.output));
    await run.cdp.eval("setScreen('download'); await new Promise((r) => setTimeout(r, 600)); return true");
    const ui = await run.cdp.eval(`const row = document.querySelector('[data-download-row="${a.id}"]'); return row ? { text: row.innerText, resume: Boolean(row.querySelector('[data-action="resume-download"]')), overview: Boolean(document.querySelector('.dl-overview')), resumeAll: Boolean(document.querySelector('[data-action="resume-all-downloads"]')) } : null`);
    check("ui: paused row shows Tạm dừng · % and Tiếp tục", ui && /Tạm dừng · \d+%/.test(ui.text) && ui.resume, ui && ui.text.replace(/\s+/g, " "));
    check("ui: overview strip and Tiếp tục tất cả", ui && ui.overview && ui.resumeAll);
    const menu = await run.cdp.eval(`document.querySelector('[data-download-row="${a.id}"] .dl-more').click(); await new Promise((r) => setTimeout(r, 300)); const m = document.querySelector('.dl-menu'); const t = m ? m.innerText : ''; document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await new Promise((r) => setTimeout(r, 300)); return { t, closed: !document.querySelector('.dl-menu') }`);
    check("ui: ⋯ menu has queue order and Huỷ và xoá, Esc closes it", /Đưa lên đầu hàng đợi/.test(menu.t) && /Huỷ và xoá phần đã tải/.test(menu.t) && menu.closed, JSON.stringify(menu));
    await shot("1-paused");
    const before = cdn.log.length;
    const keptRanges = new Set(kept.map((k) => k.split("|")[1]));
    const r2 = await call(`resumeItem(${JSON.stringify(a.id)})`);
    check("mp4: Tiếp tục accepted", r2 && r2.ok, JSON.stringify(r2));
    const doneA = await until(async () => { const r = await item(a.id); return r && (r.status === "done" || r.status === "failed") ? r : null; }, 90000, 300);
    check("mp4: finished after resume", doneA && doneA.status === "done", JSON.stringify(doneA && { s: doneA.status, e: doneA.error }));
    const again = cdn.log.slice(before).filter((e) => e.path === "movie.mp4" && e.range && e.range !== "0-0").map((e) => e.range);
    check("mp4: resume fetched none of the chunks kept", again.length > 0 && !again.some((r) => keptRanges.has(r)), JSON.stringify({ again: again.length, overlap: again.filter((r) => keptRanges.has(r)) }));
    check("mp4: the file is byte-identical", fs.existsSync(a.output) && sha1(a.output) === want);
    check("mp4: work folder gone after success", !fs.existsSync(workDir("mp4fast_", a)));

    // 2. Tải ngay beyond the parallel setting (1), then Huỷ deletes the parts.
    const b = row("Phim B", `${cdn.base}/movie.mp4`);
    const c = row("Phim C", `${cdn.base}/movie.mp4`);
    await call(`enqueueItems(${JSON.stringify([b, c])})`);
    await call("startQueue()");
    await until(async () => { const r = await item(b.id); return r && ["active", "preparing"].includes(r.status); }, 15000);
    check("start now: C waits while B runs (1 at a time)", (await item(c.id)).status === "queued");
    const r3 = await call(`startNow(${JSON.stringify(c.id)})`);
    const both = await until(async () => { const s = await state(); const x = s.items.find((r) => r.id === c.id); return x && ["active", "preparing"].includes(x.status) ? x : null; }, 15000);
    check("start now: C runs too, marked Tải ngay", r3 && r3.ok && both && both.startNow === true, JSON.stringify({ r3, c: both && { s: both.status, now: both.startNow } }));
    await run.cdp.eval("await new Promise((r) => setTimeout(r, 900)); return true");
    await shot("2-start-now");
    await until(() => (ledgerLines(path.join(workDir("mp4fast_", c), "done.list")).length >= 1 ? true : null), 30000, 200);
    await call(`cancelItem(${JSON.stringify(b.id)})`);
    await call(`cancelItem(${JSON.stringify(c.id)})`);
    await sleep(3500);
    check("cancel: the parts are deleted", !fs.existsSync(workDir("mp4fast_", b)) && !fs.existsSync(workDir("mp4fast_", c)));

    // 3. HLS: pause and resume, the video is whole.
    const h = row("Phim HLS", `${cdn.base}/hls/index.m3u8`, "m3u8");
    await call(`enqueueItems([${JSON.stringify(h)}])`);
    await call("startQueue()");
    // a plain TS playlist goes the hls_ way, fMP4 / AES ones hlsfast_: both keep a ledger
    const ledgerOf = () => ["hls_", "hlsfast_"].map((x) => path.join(workDir(x, h), "done.list")).find((f) => fs.existsSync(f)) || "";
    const hlsEarly = await until(() => (ledgerLines(ledgerOf()).length >= 6 ? true : null), 60000, 100);
    check("hls: segments in the ledger", Boolean(hlsEarly), ledgerLines(ledgerOf()).length);
    await call(`pauseItem(${JSON.stringify(h.id)})`);
    const hp = await until(async () => { const r = await item(h.id); return r && r.status === "paused" ? r : null; }, 15000);
    check("hls: paused with segments kept", hp && ledgerLines(ledgerOf()).length >= 6, hp && hp.status);
    await call(`resumeItem(${JSON.stringify(h.id)})`);
    const hd = await until(async () => { const r = await item(h.id); return r && (r.status === "done" || r.status === "failed") ? r : null; }, 120000, 300);
    check("hls: finished after resume", hd && hd.status === "done", JSON.stringify(hd && { s: hd.status, e: hd.error }));
    const dur = Number(spawnSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", h.output], { encoding: "utf8" }).stdout.trim());
    check("hls: the video is whole (~60 s)", Math.abs(dur - 60) < 1.5, dur);

    // 4. Restart: a paused row stays paused, a row running when the app stopped continues by itself.
    // slower here (512 KB/s a connection, ~25 s a file): E must still be running when the app stops
    const d = row("Phim D", `${cdn.base}/movie.mp4?kbps=512`);
    const e = row("Phim E", `${cdn.base}/movie.mp4?kbps=512`);
    await call(`enqueueItems(${JSON.stringify([d, e])})`);
    await call("startQueue()");
    await until(() => (ledgerLines(path.join(workDir("mp4fast_", d), "done.list")).length >= 2 ? true : null), 60000, 100);
    await call(`pauseItem(${JSON.stringify(d.id)})`);
    await until(async () => { const r = await item(d.id); return r && r.status === "paused"; }, 15000);
    const eRun = await until(async () => { const r = await item(e.id); return r && r.status === "active" && ledgerLines(path.join(workDir("mp4fast_", e), "done.list")).length >= 2 ? r : null; }, 60000, 100);
    check("restart: E runs before the app stops", Boolean(eRun));
    await sleep(2500); // the queue file is written at most every 2 s while progress ticks
    await run.stop();
    run = null;
    let onDisk = null;
    try { onDisk = JSON.parse(fs.readFileSync(path.join(user, "download-queue.json"), "utf8")).items.find((r) => r.id === e.id); } catch {}
    check("restart: E is still running in the queue file", onDisk && ["active", "preparing"].includes(onDisk.status), onDisk && JSON.stringify({ s: onDisk.status, p: onDisk.progress, err: onDisk.error, log: (onDisk.logs || []).slice(-4) }));
    run = await launch(work, testEnv);
    const back = await until(async () => { const s = await state(); return s.items.length ? s : null; }, 20000);
    const dBack = back.items.find((r) => r.id === d.id);
    const eBack = await until(async () => { const r = await item(e.id); return r && ["active", "preparing", "muxing", "done"].includes(r.status) ? r : null; }, 20000);
    check("restart: the paused row is still paused", dBack && dBack.status === "paused", dBack && dBack.status);
    check("restart: the running row continues by itself", Boolean(eBack), JSON.stringify(await item(e.id)));
    check("restart: the window is told (2 → 1 continued, 1 paused)", back.restart && back.restart.resumed === 1 && back.restart.paused === 1, JSON.stringify(back.restart));
    await run.cdp.eval("setScreen('download'); await new Promise((r) => setTimeout(r, 3500)); return true");
    const banner = await run.cdp.eval("const b = document.querySelector('.dl-banner'); return b ? b.innerText : ''");
    check("restart: banner Đang tải tiếp 1 video …", /Đang tải tiếp 1 video dừng khi đóng app/.test(banner) && /1 video bạn đã tạm dừng/.test(banner), banner);
    await shot("3-restart");
    const eDone = await until(async () => { const r = await item(e.id); return r && (r.status === "done" || r.status === "failed") ? r : null; }, 90000, 300);
    check("restart: E finishes, byte-identical", eDone && eDone.status === "done" && sha1(e.output) === want, eDone && eDone.status);
    await call(`cancelItem(${JSON.stringify(d.id)})`);

    // 5. Tự thử lại: a network error waits and tries again by itself; Tạm dừng stops the waiting.
    const n = row("Phim mất mạng", "http://127.0.0.1:9/never.mp4");
    await call(`enqueueItems([${JSON.stringify(n)}])`);
    await call("startQueue()");
    // the engine says "failed" a moment before it exits; only then does the row go to retrying
    const waiting = (await until(async () => { const r = await item(n.id); return r && r.status === "retrying" ? r : null; }, 60000, 300)) || (await item(n.id));
    check("retry: a network error waits to try again", waiting && waiting.status === "retrying" && waiting.retry && waiting.retry.reason === "network" && waiting.retry.tries === 1 && waiting.retry.at > Date.now(), JSON.stringify(waiting && { s: waiting.status, r: waiting.retry, e: waiting.error, logs: (waiting.logs || []).slice(-12) }));
    const rowText = await run.cdp.eval(`await new Promise((r) => setTimeout(r, 1200)); const el = document.querySelector('[data-download-row="${n.id}"]'); return el ? el.innerText : ""`);
    check("retry: the row counts down (Mất mạng · thử lại sau)", /Mất mạng · thử lại sau \d+:\d\d/.test(rowText) && /Thử ngay/.test(rowText), rowText.replace(/\s+/g, " "));
    await shot("4-retry");
    await call(`pauseItem(${JSON.stringify(n.id)})`);
    check("retry: Tạm dừng stops the waiting", (await item(n.id)).status === "paused");
    await call(`removeItem(${JSON.stringify(n.id)})`);

    // 6. A2: under 5 GB free -> the row waits ("Ổ … sắp đầy"), room again -> it goes by itself.
    fs.writeFileSync(flag, `full ${downloads}\n`);
    const g = row("Phim ổ đầy", `${cdn.base}/movie.mp4`);
    await call(`enqueueItems([${JSON.stringify(g)}])`);
    await call("startQueue()");
    const full = await until(async () => { const r = await item(g.id); return r && r.status === "blocked" ? r : null; }, 15000);
    check("disk: a download does not start on a full drive", full && full.blocked && full.blocked.reason === "space", JSON.stringify(await item(g.id)));
    const fullText = await run.cdp.eval(`await new Promise((r) => setTimeout(r, 600)); const el = document.querySelector('[data-download-row="${g.id}"]'); return el ? el.innerText : ""`);
    check("disk: the row says the drive is nearly full", /sắp đầy · đã dừng/.test(fullText), fullText.replace(/\s+/g, " "));
    await shot("5-disk");
    fs.writeFileSync(flag, "");
    const gDone = await until(async () => { const r = await item(g.id); return r && (r.status === "done" || r.status === "failed") ? r : null; }, 60000, 300);
    check("disk: room again -> it continues by itself and finishes", gDone && gDone.status === "done" && sha1(g.output) === want, gDone && gDone.status);

    // 7. A3: a row with a page image gets a small copy for its thumbnail.
    const t = { ...row("Phim có ảnh", `${cdn.base}/movie.mp4`), pageImage: `${cdn.base}/poster.png` };
    await call(`enqueueItems([${JSON.stringify(t)}])`);
    const thumb = await until(async () => { const r = await item(t.id); return r && r.thumb ? r : null; }, 20000, 300);
    check("thumb: made from the page image", thumb && thumb.thumbUrl && /^file:/.test(thumb.thumbUrl) && fs.existsSync(thumb.thumb), JSON.stringify(thumb && { thumb: thumb.thumb, url: thumb.thumbUrl }));
    const img = await until(async () => (await run.cdp.eval(`const el = document.querySelector('[data-download-row="${t.id}"] .dl-thumb-img'); return el ? el.naturalWidth : 0`)) || null, 8000, 200);
    check("thumb: shown in the row", img > 0, img);
    await call(`removeItem(${JSON.stringify(t.id)})`);

    // 8. B6: the same video pasted again while its row is paused -> "Tải tiếp dòng cũ bằng link mới".
    const f = row("Phim F", `${cdn.base}/movie.mp4`);
    await call(`enqueueItems([${JSON.stringify(f)}])`);
    await call("startQueue()");
    const ledgerF = path.join(workDir("mp4fast_", f), "done.list");
    await until(() => (ledgerLines(ledgerF).length >= 3 ? true : null), 60000, 100);
    await call(`pauseItem(${JSON.stringify(f.id)})`);
    await until(async () => { const r = await item(f.id); return r && r.status === "paused"; }, 15000);
    const keptF = new Set(ledgerLines(ledgerF).map((k) => k.split("|")[1]));
    const prep = await run.cdp.eval(`return await window.visublyDesktop.capture.prepareManual(${JSON.stringify(`${cdn.base}/movie.mp4?sig=new`)})`);
    const capId = prep && prep.capture && prep.capture.captureId;
    const dups = capId ? await run.cdp.eval(`return await window.visublyDesktop.capture.duplicates(${JSON.stringify(capId)}, "Phim F")`) : null;
    const resumable = dups && dups.matches && dups.matches.find((m) => m.state === "resumable");
    check("continue: the paused row is offered (resumable)", resumable && resumable.id === f.id && resumable.progress > 0, JSON.stringify(dups));
    const beforeF = cdn.log.length;
    // QC-03: the old row keeps its destination: a plain row does not silently take the Kho switch (nor the reverse)
    const wrongPlace = capId ? await run.cdp.eval(`return await window.visublyDesktop.capture.confirm(${JSON.stringify({ captureId: capId, name: "Phim F", quality: "", toVault: true, continueId: f.id, start: true })})`) : null;
    check("continue: refused when the Kho switch differs from the old row", wrongPlace && wrongPlace.ok === false && /Kho/.test(wrongPlace.error || "") && (await item(f.id)).status === "paused", JSON.stringify(wrongPlace && { ok: wrongPlace.ok, e: wrongPlace.error }));
    const conf = capId ? await run.cdp.eval(`return await window.visublyDesktop.capture.confirm(${JSON.stringify({ captureId: capId, name: "Phim F", quality: "", toVault: false, continueId: f.id, start: true })})`) : null;
    check("continue: confirm continues the old row", conf && conf.ok && conf.continued && conf.item && conf.item.id === f.id, JSON.stringify(conf && { ok: conf.ok, c: conf.continued, e: conf.error }));
    const fDone = await until(async () => { const r = await item(f.id); return r && (r.status === "done" || r.status === "failed") ? r : null; }, 60000, 300);
    const againF = cdn.log.slice(beforeF).filter((e) => e.path === "movie.mp4" && e.range && e.range !== "0-0").map((e) => e.range);
    check("continue: finished with the new link, kept chunks not fetched again", fDone && fDone.status === "done" && sha1(f.output) === want && !againF.some((r) => keptF.has(r)), JSON.stringify({ s: fDone && fDone.status, overlap: againF.filter((r) => keptF.has(r)).length }));
    check("continue: still one row for that video", (await state()).items.filter((r) => r.name === "Phim F").length === 1);

    // 9. QC fixes: a finished row cannot be cancelled; ticks hidden by a filter are not acted on.
    const doneCancel = await call(`cancelItem(${JSON.stringify(f.id)})`);
    check("QC: Huỷ on a finished row is refused", doneCancel && doneCancel.ok === false && (await item(f.id)).status === "done", JSON.stringify(doneCancel && { ok: doneCancel.ok, e: doneCancel.error }));
    const hid = row("Phim ẩn", `${cdn.base}/movie.mp4?kbps=512`);
    await call(`enqueueItems([${JSON.stringify(hid)}])`);
    await call(`startNow(${JSON.stringify(hid.id)})`);
    await until(async () => { const r = await item(hid.id); return r && r.status === "active" ? r : null; }, 20000);
    const hiddenSel = await run.cdp.eval(`setScreen('download'); state.download.filter = 'all'; render(); await new Promise((r) => setTimeout(r, 300));
      document.querySelector('[data-download-row="${hid.id}"] .dl-check').click();
      await new Promise((r) => setTimeout(r, 200));
      document.querySelector('[data-action="filter-downloads"][data-value="done"]').click();
      await new Promise((r) => setTimeout(r, 300));
      return { selected: state.download.selected.slice(), bar: Boolean(document.querySelector('.dl-selbar')) };`);
    check("QC: changing the filter drops ticks on rows it hides", hiddenSel && !hiddenSel.selected.includes(hid.id) && !hiddenSel.bar, JSON.stringify(hiddenSel));
    await run.cdp.eval("state.download.filter = 'all'; state.download.selected = []; render(); return true");
    await call(`cancelItem(${JSON.stringify(hid.id)})`);
    const canceledH = await item(hid.id);
    check("QC: a cancelled row forgets the % of the parts it deleted", canceledH && canceledH.status === "canceled" && !canceledH.progress && !canceledH.bytesDone, JSON.stringify(canceledH && { s: canceledH.status, p: canceledH.progress, b: canceledH.bytesDone }));
    await call(`removeItem(${JSON.stringify(hid.id)})`);
    await run.stop();
    run = null;
  } finally {
    if (run) await run.stop().catch(() => {});
    cdn.server.close();
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* a file still held: %TEMP% clears it */ }
  }
}

(async () => {
  try {
    await appPart();
  } catch (error) {
    check("app part", false, error.stack);
  }
  // Nothing this test started may stay behind (E2E process cleanup, 12/07).
  for (const pid of started) spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  const failed = results.filter((x) => !x).length;
  console.log(failed ? `${failed} FAILED` : `ALL PASSED (${results.length})`);
  process.exitCode = failed ? 1 : 0;
})();
