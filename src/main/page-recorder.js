"use strict";
// "Ghi từ trình phát" (record from the page's own player), driver. For the few pages that hide their video
// (encrypted playlist, pieces disguised as images...), the Chrome extension only sends the page link here; ViSUBLY
// opens the page itself in hidden windows of its own built-in Chromium, so the Chrome tab can be closed at once.
// The page's own scripts do all the decoding (whatever they are called, however often they change); rec-page/hook.js
// copies what its players append to MediaSource and recorder.js rebuilds the video.
//   Tier A: the page uses an hls.js-style player -> extra hidden players inside that page, one part of the video each.
//   Tier B: any other player -> one hidden copy of the page per part, each driving its own player over its part.
//   Tier C: one copy, one pass (short videos, or when B is not possible).
// Each recording gets its own in-memory browser session (cookies from Chrome, if any); everything is closed and
// wiped when it ends. An add-on: nothing here is used by the normal download queue.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { BrowserWindow, ipcMain, session, screen } = require("electron");

const HOOK_SRC = fs.readFileSync(path.join(__dirname, "rec-page", "hook.js"), "utf8");
const PRELOAD = path.join(__dirname, "rec-page", "preload.js");

const MAX_JOBS = 2;
const OVERLAP_SEC = 20; // each part also loads this far into the next one: the rebuild aligns players on it
const MIN_PART_SEC = 120; // never split finer than this
const KICK_AT_MS = [3000, 9000, 20000]; // try to start a player that waits for a click
const SHOW_AFTER_MS = 25000; // still no player: show the window so the user can click play / pass a check
const GIVE_UP_MS = 3 * 60 * 1000;
const TIER_A_START_MS = 30000; // hidden players must make progress by then, else drive the page's own player
const STALL_MS = 90000; // no data at all for this long: stop with what we have
const SPARE_WINDOW_GIVE_UP_MS = 60000; // a copy of the page that shows no player by then is closed

const byContents = new Map(); // webContents.id -> { job, w }
const preparedPartitions = new Set();
let ipcReady = false;

function installIpc() {
  if (ipcReady) return;
  ipcReady = true;
  // Only windows of a recording get the hook; any other sender gets nothing.
  ipcMain.on("vrec:boot", (e) => {
    const entry = byContents.get(e.sender.id);
    e.returnValue = entry && !entry.job.ended ? entry.job.boot : null;
  });
  ipcMain.on("vrec:event", (e, msg) => {
    const entry = byContents.get(e.sender.id);
    if (entry && msg && typeof msg === "object") entry.job.handleEvent(entry.w, e.senderFrame, msg);
  });
  ipcMain.on("vrec:chunk", (e, meta, data) => {
    const entry = byContents.get(e.sender.id);
    if (entry && data && data.byteLength) entry.job.handleChunk(entry.w, e.senderFrame, meta || {}, data);
  });
}

const frameKey = (frame) => (frame ? `${frame.processId}-${frame.routingId}` : "0-0");
const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ""; } };
const siteOf = (url) => hostOf(url).split(".").slice(-2).join(".");
const clock = (sec) => {
  const v = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(v / 3600), m = Math.floor((v % 3600) / 60), s = v % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
};

function createPageRecorder({ recorder, onProgress = () => {}, onEnd = () => {}, log = () => {}, icon = undefined, workers: defaultWorkers = 4 } = {}) {
  installIpc();
  const jobs = new Map();

  const note = (job, text) => { try { log(job.id, text); } catch { /* ignore */ } };

  function sendCmd(f, cmd) {
    try { if (f && f.frame) f.frame.send("vrec:cmd", cmd); } catch { /* frame gone */ }
  }

  // ---------- sessions ----------
  async function prepareSession(job) {
    const ses = session.fromPartition(job.partition); // no "persist:" = memory only
    if (!preparedPartitions.has(job.partition)) {
      preparedPartitions.add(job.partition);
      ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
      ses.setPermissionCheckHandler(() => false);
      ses.on("will-download", (e) => e.preventDefault());
    }
    await ses.clearStorageData().catch(() => {});
    const ua = job.userAgent || ses.getUserAgent().replace(/\s(Electron|visubly[\w-]*|Visubly Studio)\/\S+/gi, "");
    ses.setUserAgent(ua);
    job.userAgent = ua;
    for (const c of job.cookies) {
      for (const pair of String(c.cookie || "").split(";")) {
        const i = pair.indexOf("=");
        if (i <= 0) continue;
        const name = pair.slice(0, i).trim();
        const value = pair.slice(i + 1).trim();
        if (!name) continue;
        await ses.cookies.set({ url: c.url, name, value, secure: /^https:/i.test(c.url) }).catch(() => {});
      }
    }
    job.ses = ses;
  }

  async function wipeSession(job) {
    const ses = job.ses;
    if (!ses) return;
    await Promise.allSettled([ses.clearStorageData(), ses.clearCache(), ses.clearAuthCache()]);
  }

  // ---------- windows ----------
  function openWindow(job, index) {
    const win = new BrowserWindow({
      show: false, width: 1920, height: 1080, title: "ViSUBLY · đang mở trang để tải", icon, autoHideMenuBar: true,
      skipTaskbar: true, paintWhenInitiallyHidden: true,
      webPreferences: {
        partition: job.partition, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: true,
        preload: PRELOAD, backgroundThrottling: false, autoplayPolicy: "no-user-gesture-required", disableDialogs: true,
        spellcheck: false, webviewTag: false, devTools: false,
      },
    });
    // loads: page loads in this window (part of the player key: a reloaded page is a new player);
    // fresh: nothing assigned since the page (re)loaded.
    const w = { index, win, wcId: win.webContents.id, frames: new Map(), part: null, pf: null, openedAt: Date.now(), kicks: 0, shown: false, gone: false, loads: 1, fresh: true };
    job.windows.push(w);
    byContents.set(w.wcId, { job, w });
    const wc = win.webContents;
    wc.setAudioMuted(true);
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", (e, url) => {
      if (siteOf(url) && siteOf(url) === siteOf(job.pageUrl)) return;
      e.preventDefault();
      note(job, `[${index}] blocked a jump to ${hostOf(url) || "another page"}`);
    });
    wc.on("render-process-gone", (_e, d) => { note(job, `[${index}] page crashed (${d && d.reason})`); windowLost(job, w); });
    win.on("page-title-updated", (e) => e.preventDefault());
    win.on("closed", () => {
      byContents.delete(w.wcId);
      const byUser = !w.gone && !job.ended && w.shown;
      w.gone = true;
      if (byUser) { note(job, "the page window was closed"); cancelJob(job, true); }
    });
    wc.loadURL(job.pageUrl, { httpReferrer: job.referer || undefined, userAgent: job.userAgent || undefined })
      .catch((err) => note(job, `[${index}] load: ${err.message}`));
    return w;
  }

  function closeWindow(w) {
    w.gone = true;
    byContents.delete(w.wcId);
    try { if (!w.win.isDestroyed()) w.win.destroy(); } catch { /* ignore */ }
  }

  function windowLost(job, w) {
    closeWindow(w);
    if (job.ended) return;
    if (w.part) { const p = w.part; w.part = null; p.w = null; p.tries += 1; if (p.tries > 2) { p.done = true; p.failed = true; } }
    const alive = job.windows.filter((x) => !x.gone);
    if (job.phase === "loading" || job.tier === "A") { fail(job, "Trang bị lỗi khi đang mở trong ViSUBLY."); return; }
    if (!alive.length && job.parts.some((p) => !p.done)) openWindow(job, job.windows.length);
  }

  function showToUser(job, w) {
    job.needsUser = true;
    w.shown = true;
    try {
      const area = screen.getPrimaryDisplay().workArea;
      const width = Math.min(1200, area.width - 80);
      const height = Math.min(800, area.height - 80);
      w.win.setBounds({ x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round((area.height - height) / 2), width, height });
      w.win.setTitle("ViSUBLY · bấm phát video (hoặc vượt bước kiểm tra) trong cửa sổ này, ViSUBLY sẽ tự tải tiếp");
      w.win.setSkipTaskbar(false);
      w.win.show();
      w.win.focus();
    } catch { /* ignore */ }
    note(job, "no player yet: page window shown so you can start it");
    report(job);
  }

  function hideFromUser(job, w) {
    job.needsUser = false;
    w.shown = false;
    try {
      w.win.hide();
      w.win.setSkipTaskbar(true);
      w.win.setSize(1920, 1080);
    } catch { /* ignore */ }
  }

  function kick(job, w) {
    for (const f of w.frames.values()) sendCmd(f, { t: "kick" });
    const top = [...w.frames.values()].find((f) => f.state && f.state.top && f.state.target);
    const at = top ? top.state.target : { x: 960, y: 540 };
    try {
      w.win.webContents.sendInputEvent({ type: "mouseDown", x: at.x, y: at.y, button: "left", clickCount: 1 });
      w.win.webContents.sendInputEvent({ type: "mouseUp", x: at.x, y: at.y, button: "left", clickCount: 1 });
    } catch { /* ignore */ }
  }

  /** The frame playing the page's MediaSource video (duration known), or null. */
  function playerFrame(w) {
    const now = Date.now();
    let best = null;
    let score = 0;
    for (const f of w.frames.values()) {
      const s = f.state;
      if (!s || now - f.seenAt > 5000) continue;
      for (const v of s.videos || []) {
        if (!(v.duration > 0) || !(v.blob || f.mse)) continue;
        const sc = (v.blob ? 2 : 0) + (f.mse ? 1 : 0) + (s.hls ? 1 : 0);
        if (sc > score) { score = sc; best = { f, v }; }
      }
    }
    return best;
  }

  /** A plain (not MediaSource) video file is playing: nothing hidden, the normal download handles it. */
  function directVideo(w) {
    for (const f of w.frames.values()) for (const v of (f.state && f.state.videos) || []) if (v.src && v.duration > 0 && !v.blob) return v.src;
    return "";
  }

  // ---------- parts ----------
  function splitParts(duration, count, prefix = "p") {
    const n = Math.max(1, Math.min(count, Math.ceil(duration / MIN_PART_SEC)));
    const size = duration / n;
    const now = Date.now();
    return Array.from({ length: n }, (_, i) => ({
      id: `${prefix}${i}`, from: i * size, to: i === n - 1 ? duration : (i + 1) * size, at: i * size, lastAt: now, done: false, failed: false, tries: 0, w: null,
    }));
  }

  function startTierA(job, f) {
    job.tier = "A";
    job.phase = "working";
    job.tierStartedAt = Date.now();
    job.chunksAtTier = job.chunks;
    job.aFrame = f;
    job.parts = splitParts(job.duration, job.workerCount);
    sendCmd(f, { t: "spawn", ranges: job.parts.map((p) => ({ id: p.id, from: p.from, to: p.to })), overlap: OVERLAP_SEC });
    note(job, `tier A: ${job.parts.length} hidden player(s) using the page's own player and loader, video ${clock(job.duration)}`);
  }

  function startTierBC(job) {
    const many = job.workerCount > 1 && job.duration > MIN_PART_SEC * 1.5;
    job.tier = many ? "B" : "C";
    job.phase = "working";
    job.tierStartedAt = Date.now();
    job.parts = splitParts(job.duration, many ? job.workerCount : 1);
    const w0 = job.windows.find((w) => !w.gone);
    if (w0) assignNext(job, w0);
    for (let i = 1; i < job.parts.length; i += 1) openWindow(job, job.windows.length);
    note(job, job.tier === "B"
      ? `tier B: ${job.parts.length} hidden copies of the page, each driving its own player over one part, video ${clock(job.duration)}`
      : `tier C: one pass with the page's own player, video ${clock(job.duration)}`);
  }

  function fallbackFromA(job, why) {
    note(job, `hidden players did not work (${why}); driving the page's own player instead`);
    sendCmd(job.aFrame, { t: "stopWorkers" });
    job.aFrame = null;
    startTierBC(job);
  }

  function assignNext(job, w) {
    const pf = playerFrame(w);
    if (!pf) return false;
    const part = job.parts.find((p) => !p.done && !p.w);
    if (!part) {
      if (w.index > 0 || job.windows.some((x) => !x.gone && x !== w && x.part)) closeWindow(w);
      return false;
    }
    // A retried hole needs a page whose player has not loaded the hole yet: its player still believes it holds the
    // low-quality piece and would not fetch it again.
    if (part.hole && !w.fresh) { freshCopy(w); return false; }
    w.fresh = false;
    part.w = w;
    part.lastAt = Date.now();
    w.part = part;
    w.pf = pf.f;
    const from = part.at > part.from + 5 ? part.at - 5 : part.from;
    // A retried hole (missing in the main quality) was recorded in a lower one: warm the player up past it, drop
    // that low-quality piece, then fetch it again (see hook.js startScan).
    const warm = part.hole ? { clearFrom: part.hole[0], clearTo: part.hole[1] } : null;
    sendCmd(pf.f, { t: "scan", from, to: part.to, overlap: part.hole ? 5 : OVERLAP_SEC, warm });
    note(job, `[${w.index}] part ${clock(part.from)}-${clock(part.to)}${from > part.from ? ` (again from ${clock(from)})` : ""}`);
    return true;
  }

  function findPart(job, id) { return job.parts.find((p) => p.id === id); }

  function partDone(job, id, at, w) {
    const p = findPart(job, id);
    if (!p || p.done) return;
    p.done = true;
    p.at = Math.max(p.at, Number(at) || p.to);
    if (w) { w.part = null; p.w = null; if (job.tier !== "A") assignNext(job, w); }
  }

  function partTrouble(job, id, why, at, w) {
    const p = findPart(job, id);
    if (!p || p.done) return;
    p.tries += 1;
    if (Number(at) > p.at) p.at = Number(at);
    note(job, `part ${clock(p.from)}-${clock(p.to)}: ${why} (try ${p.tries})`);
    if (job.tier === "A") {
      if (p.tries <= 2) sendCmd(job.aFrame, { t: "respawn", id: p.id, from: Math.max(p.from, p.at - 5), to: p.to, overlap: OVERLAP_SEC });
      else { p.done = true; p.failed = true; }
      p.lastAt = Date.now();
      return;
    }
    if (w) w.part = null;
    p.w = null;
    if (p.tries > 2) { p.done = true; p.failed = true; }
    if (w && !w.gone) freshCopy(w); // then it takes the next part (maybe this one again)
  }

  function freshCopy(w) {
    w.frames.clear();
    w.pf = null;
    w.openedAt = Date.now();
    w.kicks = 0;
    w.loads += 1;
    w.fresh = true;
    try { w.win.webContents.reload(); } catch { /* ignore */ }
  }

  function retryHoles(job, holes) {
    const extra = holes.map(([a, b], i) => ({ id: `h${i}`, from: Math.max(0, a - 5), to: Math.min(job.duration, b), at: Math.max(0, a - 5), lastAt: Date.now(), done: false, failed: false, tries: 0, w: null, hole: [a, b] }));
    job.parts.push(...extra);
    note(job, `missing ${holes.map(([a, b]) => `${clock(a)}-${clock(b)}`).join(", ")}: trying those parts again`);
    if (job.tier === "A" && job.aFrame) {
      sendCmd(job.aFrame, { t: "spawn", ranges: extra.map((p) => ({ id: p.id, from: p.from, to: p.to })), overlap: 5 });
      return;
    }
    const idle = job.windows.filter((w) => !w.gone && !w.part);
    for (const w of idle) assignNext(job, w);
    if (!job.windows.some((w) => !w.gone)) openWindow(job, job.windows.length);
  }

  // ---------- events from the pages ----------
  function handleEvent(job, w, frame, msg) {
    if (job.ended) return;
    const key = frameKey(frame);
    let f = w.frames.get(key);
    if (!f) { f = { key, frame, state: null, seenAt: 0, mse: false, hls: false }; w.frames.set(key, f); }
    if (frame) f.frame = frame;
    switch (msg.t) {
      case "state": f.state = msg; f.seenAt = Date.now(); break;
      case "sb": f.mse = true; break;
      case "hls": f.hls = true; break;
      case "emeTried": job.emeTried = true; break;
      case "drm": fail(job, "Video có DRM (khoá bản quyền) nên không ghi được."); break;
      case "log": note(job, `[${w.index}] ${String(msg.text || "").slice(0, 300)}`); break;
      case "wdone": partDone(job, String(msg.id), msg.at); break;
      case "wfail": partTrouble(job, String(msg.id), `hidden player failed: ${String(msg.reason || "").slice(0, 80)}`); break;
      case "wstall": partTrouble(job, String(msg.id), "hidden player stalled", msg.at); break;
      case "spawnFailed": if (job.tier === "A") fallbackFromA(job, String(msg.reason || "")); break;
      case "scanDone": if (w.part) partDone(job, w.part.id, msg.at, w); break;
      case "scanStall": case "scanFailed": if (w.part) partTrouble(job, w.part.id, msg.t === "scanStall" ? "player stalled" : "no video to drive", msg.at, w); break;
      default: break;
    }
  }

  function handleChunk(job, w, frame, meta, data) {
    if (job.ended) return;
    job.lastChunkAt = Date.now();
    job.chunks += 1;
    const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const tso = Number(meta.tso);
    recorder.addChunk(job.id, { track: String(meta.track || "0").slice(0, 20), mime: String(meta.mime || "").slice(0, 200), player: `${w.index}.${w.loads}.${frameKey(frame)}.${meta.player}`, tso: Number.isFinite(tso) ? tso : 0 }, buf)
      .catch((err) => { if (err && err.status === 410) cancelJob(job, false); else note(job, `chunk: ${err && err.message}`); });
  }

  // ---------- the clock ----------
  function tick(job) {
    if (job.ended) return;
    const now = Date.now();
    if (job.phase === "loading") { tickLoading(job, now); return; }
    tickWorking(job, now);
  }

  function tickLoading(job, now) {
    const w0 = job.windows[0];
    if (!w0 || w0.gone) return;
    const pf = playerFrame(w0);
    if (!pf) {
      const age = now - w0.openedAt;
      if (w0.kicks < KICK_AT_MS.length && age > KICK_AT_MS[w0.kicks]) { w0.kicks += 1; kick(job, w0); }
      if (!job.needsUser && age > SHOW_AFTER_MS) showToUser(job, w0);
      if (age > GIVE_UP_MS) {
        const direct = directVideo(w0);
        fail(job, direct ? "Trang phát file video trực tiếp, không giấu: dùng nút “Tải bằng ViSUBLY” thường."
          : job.emeTried ? "Trình phát của trang không chạy được trong ViSUBLY (trang có thể dùng DRM)."
            : "Không thấy trình phát video trên trang (đã chờ 3 phút).");
      }
      return;
    }
    if (!job.playerSeenAt) job.playerSeenAt = now;
    const hlsReady = Boolean(pf.f.state.hls && pf.f.state.hls.levels > 0);
    if (!hlsReady && now - job.playerSeenAt < 3000) return; // give an hls.js player a moment to show itself
    job.duration = pf.v.duration;
    if (job.needsUser) hideFromUser(job, w0);
    for (const f of w0.frames.values()) if (f !== pf.f) sendCmd(f, { t: "pauseAll" });
    if (hlsReady) startTierA(job, pf.f);
    else startTierBC(job);
    report(job);
  }

  function tickWorking(job, now) {
    if (job.tier === "A") {
      const s = job.aFrame && job.aFrame.state;
      for (const wk of (s && s.workers) || []) {
        const p = findPart(job, String(wk.id));
        if (p && wk.at > p.at + 0.01) { p.at = wk.at; p.lastAt = now; }
      }
      const moved = job.parts.some((p) => p.at > p.from + 1) || job.chunks > job.chunksAtTier + 4;
      if (!moved && now - job.tierStartedAt > TIER_A_START_MS) { fallbackFromA(job, "no progress"); return; }
    } else {
      for (const w of job.windows) {
        if (w.gone) continue;
        if (!w.part) {
          if (assignNext(job, w)) continue;
          const age = now - w.openedAt;
          if (!playerFrame(w)) {
            if (w.kicks < KICK_AT_MS.length && age > KICK_AT_MS[w.kicks]) { w.kicks += 1; kick(job, w); }
            if (age > SPARE_WINDOW_GIVE_UP_MS && job.windows.some((x) => !x.gone && x !== w)) { note(job, `[${w.index}] no player in this copy of the page; closed`); closeWindow(w); }
          }
          continue;
        }
        const s = w.pf && w.pf.state;
        if (s && s.scan && s.scan.at > w.part.at + 0.01) { w.part.at = s.scan.at; w.part.lastAt = now; }
      }
      if (!job.windows.some((w) => !w.gone) && job.parts.some((p) => !p.done)) openWindow(job, job.windows.length);
    }
    if (job.lastChunkAt && now - job.lastChunkAt > STALL_MS) {
      note(job, "no data for 90 s: saving what was recorded");
      for (const p of job.parts) if (!p.done) { p.done = true; p.failed = true; }
      job.retryRound = 1;
    }
    if (job.parts.length && job.parts.every((p) => p.done)) {
      const holes = recorder.holes(job.id, job.duration, 3);
      if (holes.length && job.retryRound < 1) { job.retryRound += 1; retryHoles(job, holes); }
      else { end(job, holes.length ? "done with gaps" : "complete"); return; }
    }
    report(job);
  }

  function report(job) {
    try {
      onProgress(job.id, {
        tier: job.tier, duration: job.duration, covered: recorder.covered(job.id), needsUser: job.needsUser,
        parts: job.parts.length, active: job.parts.filter((p) => !p.done).length,
        windows: job.windows.filter((w) => !w.gone).length, phase: job.phase,
      });
    } catch { /* ignore */ }
  }

  // ---------- endings ----------
  function teardown(job) {
    job.ended = true;
    clearInterval(job.timer);
    for (const w of job.windows) closeWindow(w);
    jobs.delete(job.id);
    wipeSession(job).catch(() => {});
  }
  function end(job, reason) {
    if (job.ended) return;
    note(job, `recording ended: ${reason}`);
    teardown(job);
    onEnd(job.id, { reason });
  }
  function fail(job, message) {
    if (job.ended) return;
    note(job, `recording failed: ${message}`);
    teardown(job);
    onEnd(job.id, { error: message });
  }
  function cancelJob(job, tell) {
    if (job.ended) return;
    teardown(job);
    if (tell) onEnd(job.id, { canceled: true });
  }

  // ---------- API ----------
  function start({ id, pageUrl, referer = "", userAgent = "", cookies = [], workers } = {}) {
    if (!/^https?:\/\//i.test(String(pageUrl || ""))) throw Object.assign(new Error("Link trang không hợp lệ"), { status: 400 });
    if (jobs.size >= MAX_JOBS) throw Object.assign(new Error("ViSUBLY đang tải 2 trang kiểu này: chờ một trang xong rồi thử lại."), { status: 429 });
    const used = new Set([...jobs.values()].map((j) => j.partition));
    const partition = ["vrec-1", "vrec-2", "vrec-3"].find((p) => !used.has(p));
    const nonce = crypto.randomBytes(12).toString("hex");
    const job = {
      id: String(id), pageUrl: String(pageUrl), referer: String(referer || ""), userAgent: String(userAgent || ""),
      cookies: Array.isArray(cookies) ? cookies : [], partition, ses: null, nonce,
      boot: { nonce, src: HOOK_SRC.replace("__VREC_CFG__", () => JSON.stringify({ nonce })) },
      windows: [], phase: "loading", tier: "", duration: 0, parts: [], startedAt: Date.now(), lastChunkAt: 0, chunks: 0,
      chunksAtTier: 0, retryRound: 0, needsUser: false, ended: false, emeTried: false, tierStartedAt: 0, playerSeenAt: 0,
      workerCount: Math.max(1, Math.min(6, Number(workers) || defaultWorkers)), aFrame: null, timer: null,
    };
    job.handleEvent = (w, frame, msg) => handleEvent(job, w, frame, msg);
    job.handleChunk = (w, frame, meta, data) => handleChunk(job, w, frame, meta, data);
    jobs.set(job.id, job);
    note(job, `opening ${hostOf(job.pageUrl)} in a hidden window (cookies for ${job.cookies.length} address(es))`);
    prepareSession(job)
      .then(() => { if (!job.ended) openWindow(job, 0); })
      .catch((err) => fail(job, `Không mở được trang: ${err.message}`));
    job.timer = setInterval(() => tick(job), 1000);
    return { id: job.id };
  }

  /** "Dừng và lưu": keep what was recorded. */
  function stop(id) {
    const job = jobs.get(String(id));
    if (!job) return false;
    end(job, "stopped");
    return true;
  }

  /** Cancel / remove / app quitting: close everything, no callback. */
  function cancel(id) {
    const job = jobs.get(String(id));
    if (!job) return false;
    cancelJob(job, false);
    return true;
  }

  function cancelAll() { for (const job of [...jobs.values()]) cancelJob(job, false); }
  const isActive = (id) => jobs.has(String(id));

  return { start, stop, cancel, cancelAll, isActive };
}

module.exports = { createPageRecorder };
