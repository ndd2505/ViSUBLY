"use strict";
// MEGA download runner: a child process (main.js starts the app's own exe with ELECTRON_RUN_AS_NODE=1), so the
// download queue treats it like the Python engine: same JSON-lines events on stdout (and --event-log-file), killed
// with its process tree on Huỷ, parts kept for Thử lại.
//
//   mega-runner.js download --item-file <json> [--event-log-file <jsonl>]
//   item: {id, output, overwrite, workers, mega: {link (key included), handle, size}}
//
// Parts of PART_BYTES are fetched in parallel (<url>/<start>-<end>), decrypted (AES-128-CTR at their offset) and
// saved in <output folder>/.extracting_video_tmp/mega_<id>/ with a ledger (done.list), so a stopped or failed run
// continues. Then they are joined in order into the output while the MEGA meta-MAC is checked (mega.MacState).
// Exit: 0 done, 1 failed, 3 MEGA transfer quota used up (event "quota" {seconds}: the app waits, then retries).
// Logs never hold the link, its key or the file name.
const fs = require("fs");
const path = require("path");
const mega = require("./mega");

const PART_BYTES = 8 * 1024 * 1024;
const LEDGER = "done.list";
const PART_TRIES = 6;
const QUOTA_DEFAULT_SEC = 30 * 60;

let logHandle = null;
let itemId = "";

function emit(event, payload = {}) {
  const line = JSON.stringify({ event, time: new Date().toISOString(), item_id: itemId, ...payload });
  process.stdout.write(`${line}\n`);
  if (logHandle !== null) {
    try {
      fs.writeSync(logHandle, `${line}\n`);
    } catch {}
  }
}

function humanSpeed(bytesPerSec) {
  if (!(bytesPerSec > 0)) return "";
  const mb = bytesPerSec / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB/s` : `${Math.round(bytesPerSec / 1024)} KB/s`;
}

function workDirFor(output, id) {
  const tag = String(id || "").replace(/[^0-9A-Za-z-]/g, "").slice(0, 64) || "x";
  return path.join(path.dirname(output), ".extracting_video_tmp", `mega_${tag}`);
}

class QuotaError extends Error {
  constructor(seconds) {
    super("Hết hạn mức tải của MEGA.");
    this.code = "quota";
    this.seconds = seconds;
  }
}

function quotaSeconds(res) {
  for (const name of ["x-mega-time-left", "retry-after"]) {
    const value = Number(res.headers.get(name));
    if (value > 0) return value;
  }
  return QUOTA_DEFAULT_SEC;
}

/** Folder of parts: reused when it belongs to the same file, emptied otherwise. -> Set of finished part numbers. */
function openWorkDir(dir, signature, parts) {
  fs.mkdirSync(dir, { recursive: true });
  const sigFile = path.join(dir, "jobs.sig");
  let previous = null;
  try {
    previous = fs.readFileSync(sigFile, "utf8").trim();
  } catch {}
  if (previous !== null && previous !== signature) {
    for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
  fs.writeFileSync(sigFile, signature);
  const done = new Set();
  let lines = [];
  try {
    lines = fs.readFileSync(path.join(dir, LEDGER), "utf8").split(/\s+/).filter(Boolean);
  } catch {}
  for (const line of lines) {
    const index = Number(line);
    if (!Number.isInteger(index) || index < 0 || index >= parts.length) continue;
    try {
      if (fs.statSync(partFile(dir, index)).size === parts[index].length) done.add(index);
    } catch {}
  }
  return done;
}

function partFile(dir, index) {
  return path.join(dir, `part_${String(index).padStart(6, "0")}.bin`);
}

function writeAll(stream, data) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    stream.once("error", onError);
    if (stream.write(data)) {
      stream.off("error", onError);
      resolve();
    } else {
      stream.once("drain", () => {
        stream.off("error", onError);
        resolve();
      });
    }
  });
}

function closeStream(stream) {
  return new Promise((resolve, reject) => {
    stream.once("error", reject);
    stream.end(resolve);
  });
}

async function run(item) {
  const output = path.resolve(String(item.output || ""));
  const info = item.mega || {};
  const link = mega.parseLink(info.link);
  if (!link) throw new Error("Link MEGA không hợp lệ.");
  const handle = String(info.handle || link.id);
  emit("phase", { phase: "preflight", status: "started" });
  const files = await mega.listLink(link).catch((error) => {
    if (error.code === "quota") throw new QuotaError(error.retryAfterSec || QUOTA_DEFAULT_SEC);
    throw error;
  });
  const file = files.files.find((f) => f.handle === handle);
  if (!file) throw Object.assign(new Error("File này không còn trong link MEGA."), { code: "gone" });
  const fileKey = mega.fromB64(file.key);
  let source = await getUrl(link, handle);
  const size = source.size || file.size;
  if (!(size > 0)) throw new Error("MEGA không cho biết dung lượng file.");
  emit("phase", { phase: "preflight", status: "completed", size });

  const parts = [];
  for (let start = 0; start < size; start += PART_BYTES) parts.push({ start, length: Math.min(PART_BYTES, size - start) });
  const dir = workDirFor(output, item.id);
  const done = openWorkDir(dir, `${handle}|${size}`, parts);
  const ledger = fs.openSync(path.join(dir, LEDGER), "a");
  const workers = Math.max(2, Math.min(6, Number(item.workers) || 4));
  emit("phase", { phase: "mega_download", status: "started", total_segments: parts.length, workers });
  if (done.size) emit("log", { phase: "mega_download", message: `Continuing: ${done.size}/${parts.length} parts already downloaded.` });

  // ---- progress ----
  const started = Date.now();
  let bytesDone = [...done].reduce((sum, i) => sum + parts[i].length, 0);
  const startBytes = bytesDone;
  const window = [];
  let lastEmit = 0;
  const report = (force = false) => {
    const now = Date.now();
    window.push([now, bytesDone]);
    while (window.length > 2 && now - window[0][0] > 6000) window.shift();
    if (!force && now - lastEmit < 400) return;
    lastEmit = now;
    const [t0, b0] = window[0];
    const rate = now - t0 > 500 ? ((bytesDone - b0) * 1000) / (now - t0) : 0;
    const fetched = bytesDone - startBytes;
    const elapsed = (now - started) / 1000;
    const eta = rate > 0 ? (size - bytesDone) / rate : fetched > 0 ? ((size - bytesDone) * elapsed) / fetched : null;
    emit("progress", {
      phase: "mega_download", percent: Math.round((bytesDone / size) * 10000) / 100, elapsed: Math.round(elapsed),
      eta: eta === null ? null : Math.round(eta), speed: humanSpeed(rate) || `${done.size}/${parts.length} phần`,
      completed_segments: done.size, total_segments: parts.length,
      rate_bps: Math.round(rate), bytes_done: bytesDone, bytes_total: size
    });
  };
  report(true);

  // ---- parts in parallel ----
  const abort = new AbortController();
  let urlAt = Date.now();
  let refreshing = null;
  const refreshUrl = async () => {
    if (Date.now() - urlAt < 5000) return; // a link MEGA just gave is not asked for again at once
    if (!refreshing) {
      refreshing = getUrl(link, handle).then((next) => {
        source = next;
        urlAt = Date.now();
      }).finally(() => {
        refreshing = null;
      });
    }
    await refreshing;
  };

  const fetchPart = async (index) => {
    const part = parts[index];
    const tmp = `${partFile(dir, index)}.tmp`;
    let wait = 1000;
    for (let attempt = 1; ; attempt += 1) {
      let got = 0;
      try {
        const res = await fetch(`${source.url}/${part.start}-${part.start + part.length - 1}`, { signal: abort.signal });
        if (res.status === 509) throw new QuotaError(quotaSeconds(res));
        if (res.status === 403 || res.status === 404 || res.status === 410) {
          await refreshUrl();
          throw Object.assign(new Error(`HTTP ${res.status}`), { transient: true });
        }
        if (!res.ok || !res.body) throw Object.assign(new Error(`HTTP ${res.status}`), { transient: true });
        const decipher = mega.ctrAt(fileKey, part.start);
        const out = fs.createWriteStream(tmp);
        try {
          for await (const chunk of res.body) {
            const plain = decipher.update(Buffer.from(chunk));
            got += plain.length;
            bytesDone += plain.length;
            await writeAll(out, plain);
            report();
          }
          await closeStream(out);
        } catch (error) {
          out.destroy();
          throw error;
        }
        if (got !== part.length) throw Object.assign(new Error(`short part (${got}/${part.length} bytes)`), { transient: true });
        fs.renameSync(tmp, partFile(dir, index));
        fs.writeSync(ledger, `${index}\n`);
        done.add(index);
        report();
        return;
      } catch (error) {
        bytesDone -= got;
        fs.rmSync(tmp, { force: true });
        if (error instanceof QuotaError || abort.signal.aborted) throw error;
        if (attempt >= PART_TRIES) throw new Error(`Không tải được một phần của file từ MEGA (${error.message}).`);
        emit("warning", { phase: "mega_download", message: `Part ${index + 1}/${parts.length} failed (${error.message}); trying again.` });
        await new Promise((resolve) => setTimeout(resolve, wait));
        wait = Math.min(16000, wait * 2);
      }
    }
  };

  const queue = parts.map((_, i) => i).filter((i) => !done.has(i));
  let failure = null;
  await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, async () => {
    while (queue.length && !failure) {
      const index = queue.shift();
      try {
        await fetchPart(index);
      } catch (error) {
        if (!failure) failure = error;
        abort.abort();
      }
    }
  }));
  fs.closeSync(ledger);
  if (failure) throw failure;
  report(true);
  emit("phase", { phase: "mega_download", status: "completed" });

  // ---- join + MEGA integrity check ----
  emit("phase", { phase: "mega_verify", status: "started" });
  const mac = new mega.MacState(fileKey);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const out = fs.createWriteStream(output, { flags: item.overwrite ? "w" : "wx" });
  let joined = 0;
  let lastJoin = 0;
  try {
    for (let i = 0; i < parts.length; i += 1) {
      const data = fs.readFileSync(partFile(dir, i));
      if (data.length !== parts[i].length) throw new Error("Một phần đã tải bị thiếu, bấm Thử lại.");
      mac.update(data);
      await writeAll(out, data);
      joined += data.length;
      if (Date.now() - lastJoin > 400) {
        lastJoin = Date.now();
        emit("progress", { phase: "mega_verify", percent: Math.round((joined / size) * 10000) / 100, speed: "Đang ghép và kiểm tra…", eta: null });
      }
    }
    await closeStream(out);
  } catch (error) {
    out.destroy();
    fs.rmSync(output, { force: true });
    throw error;
  }
  if (!mac.check()) {
    fs.rmSync(output, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error("File tải từ MEGA bị hỏng (mã kiểm tra của MEGA không khớp). Bấm Thử lại để tải lại.");
  }
  emit("progress", { phase: "mega_verify", percent: 100, speed: "", eta: 0 });
  emit("log", { phase: "mega_verify", message: `MEGA integrity check passed (${parts.length} parts).` });
  fs.rmSync(dir, { recursive: true, force: true });
  try {
    fs.rmdirSync(path.dirname(dir));
  } catch {}
  emit("done", { output });
}

async function getUrl(link, handle) {
  try {
    return await mega.downloadUrl(link, handle);
  } catch (error) {
    if (error.code === "quota") throw new QuotaError(error.retryAfterSec || QUOTA_DEFAULT_SEC);
    throw error;
  }
}

function parseArgs(argv) {
  const out = { command: argv[0] || "" };
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === "--item-file") out.itemFile = argv[++i];
    else if (argv[i] === "--event-log-file") out.eventLog = argv[++i];
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.command !== "download" || !args.itemFile) {
    process.stderr.write("usage: mega-runner.js download --item-file <json> [--event-log-file <jsonl>]\n");
    return 2;
  }
  if (args.eventLog) {
    fs.mkdirSync(path.dirname(args.eventLog), { recursive: true });
    logHandle = fs.openSync(args.eventLog, "a");
  }
  let item;
  try {
    item = JSON.parse(fs.readFileSync(args.itemFile, "utf8"));
  } catch (error) {
    emit("error", { phase: "preflight", message: `Could not read the item file: ${error.message}` });
    return 1;
  }
  itemId = String(item.id || "");
  try {
    await run(item);
    return 0;
  } catch (error) {
    if (error instanceof QuotaError) {
      emit("quota", { seconds: Math.round(error.seconds) });
      emit("warning", { phase: "mega_download", message: `MEGA transfer quota used up; continuing in about ${Math.ceil(error.seconds / 60)} min.` });
      return 3;
    }
    emit("error", { phase: "mega_download", message: error.message || String(error), code: error.code || "" });
    emit("failed", { output: item.output || "", exit_code: 1 });
    return 1;
  }
}

if (require.main === module) {
  main().then((code) => {
    if (logHandle !== null) {
      try {
        fs.closeSync(logHandle);
      } catch {}
    }
    process.exitCode = code;
  });
}

module.exports = { run, workDirFor, PART_BYTES };
