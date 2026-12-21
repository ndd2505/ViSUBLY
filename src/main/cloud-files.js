"use strict";
// Files in iCloud Drive / OneDrive (Windows Cloud Files sync roots) that may be only on the cloud. Reading one, even a
// byte of it, makes the sync app download the whole file first: iCloud for Windows always downloads all of it, at
// 13-18 MB/s, and holds up to ~1.7x its size on the drive while it stages it (HANDOFF › iCloud Drive — đo GĐ0). So
// ViSUBLY asks a file's attributes first (visubly-upscaler cloud-state --quick: no handle on the file), never opens a
// cloud-only file by itself (thumbnails, resolution, previews), and downloads one only when the user says so.

const childProcess = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const NOT_LOCAL = 0x1000 | 0x40000 | 0x400000; // OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS
const PINNED = 0x80000; // FILE_ATTRIBUTE_PINNED: "Always keep on this device"
const SYNC_ROOT_KEY = "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager";
// Before the registry answers (or when it cannot be read): the usual folder names.
const NAME_GUESS = /^(.*?[\\/](?:iCloudDrive|iCloud Photos|OneDrive(?: - [^\\/]+)?))(?:[\\/]|$)/i;
const PROVIDER_NAMES = { iclouddrive: "iCloud Drive", icloudphotos: "Ảnh iCloud", onedrive: "OneDrive", dropbox: "Dropbox", box: "Box" };
// A download needs this much free space on the file's drive: iCloud stages the whole file, then copies it in place.
const STAGE_FACTOR = 1.7;
const STAGE_MARGIN = 512 * 1024 * 1024;
// What the user sees as a time estimate (GĐ0: 13-18 MB/s, ~1.2 s before the first byte).
const ESTIMATE_BYTES_PER_SEC = 13 * 1024 * 1024;
const FALLBACK_LIMIT = 12;

function providerName(id) {
  const key = String(id || "").replace(/[^a-z]/gi, "").toLowerCase();
  return PROVIDER_NAMES[key] || String(id || "") || "Đám mây";
}

/** [{ provider, dir }] from `reg query <SyncRootManager> /s` (every user's roots: a path in any of them is cloud). */
function parseSyncRoots(text) {
  const roots = [];
  let key = "";
  for (const line of String(text || "").split(/\r?\n/)) {
    if (/^HKEY_/i.test(line)) {
      key = line.trim();
      continue;
    }
    if (!/\\UserSyncRoots$/i.test(key)) continue;
    const m = /^\s+S-1-[\d-]+\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/.exec(line);
    if (!m || !path.win32.isAbsolute(m[1])) continue;
    const parts = key.split("\\");
    const id = (parts[parts.length - 2] || "").split("!")[0];
    const dir = path.win32.normalize(m[1]).replace(/[\\/]+$/, "");
    if (!roots.some((r) => r.dir.toLowerCase() === dir.toLowerCase())) roots.push({ provider: providerName(id), id, dir });
  }
  // Longest first: a root inside another one wins.
  return roots.sort((a, b) => b.dir.length - a.dir.length);
}

function inside(filePath, dir) {
  const p = path.win32.normalize(String(filePath || "")).toLowerCase();
  const d = dir.toLowerCase();
  return p === d || p.startsWith(`${d}\\`);
}

function guessRoot(filePath) {
  const m = NAME_GUESS.exec(path.win32.normalize(String(filePath || "")));
  if (!m) return null;
  const name = m[1].split(/[\\/]/).pop();
  return { provider: providerName(/^onedrive/i.test(name) ? "OneDrive" : name), id: name, dir: m[1], guessed: true };
}

/** One state line of cloud-state into what ViSUBLY uses (inSync / pin: only without --quick, else null). */
function toState(line) {
  const attrs = typeof line.attrs === "string" ? parseInt(line.attrs, 16) : Number(line.attrs) || 0;
  return {
    exists: Boolean(line.exists),
    dir: Boolean(line.dir),
    size: Number(line.size) || 0,
    onDisk: line.onDisk == null ? null : Number(line.onDisk),
    attrs,
    cloudOnly: Boolean(line.exists) && Boolean(attrs & NOT_LOCAL),
    pinned: Boolean(attrs & PINNED),
    inSync: line.inSync == null ? null : Boolean(line.inSync),
    pin: line.pin || null
  };
}

/** Bytes the drive needs free to download a file of this size, and a rough time for it. */
function downloadNeeds(size) {
  const bytes = Math.max(0, Number(size) || 0);
  return { bytes: Math.ceil(bytes * STAGE_FACTOR) + STAGE_MARGIN, seconds: Math.ceil(bytes / ESTIMATE_BYTES_PER_SEC) + 2 };
}

/**
 * Where iCloud for Windows writes a download (measured 21/12, 40 MB): it grows in <iCloud Drive>Cache\Apple Inc\
 * CloudKit\iCloudDrive\MMCS\tmpm-0x… (D:\iCloudDrive -> D:\iCloudDriveCache), is renamed whole to
 * iCloudDriveAppData\Staging\<guid>.bin (same birth time) and copied in place in the last ~0.5-2 s; the file
 * itself stays empty until then. iCloud's own folders: they may move with a version, so they only give a % and are
 * looked up each time. Both bases: next to iCloud Drive, and in the user folder.
 */
const ICLOUD_STAGES = [["CloudKit", "iCloudDrive", "MMCS"], ["iCloudDriveAppData", "Staging"]];
const STAGE_NAME_RE = /^tmpm-|\.bin$/i;
function icloudStagingDirs(root) {
  if (!root || !/icloud/i.test(String(root.provider || "") + String(root.id || ""))) return [];
  const bases = [`${String(root.dir).replace(/[\\/]+$/, "")}Cache`, path.join(os.homedir(), "iCloudDriveCache")];
  return bases.flatMap((base) => ICLOUD_STAGES.map((tail) => path.join(base, "Apple Inc", ...tail)));
}

/** PowerShell fallback (no helper): attributes of one file. null when they cannot be read. */
function powershellAttributes(filePath, execFile = childProcess.execFile) {
  return new Promise((resolve) => {
    const literal = `'${String(filePath).replace(/'/g, "''")}'`;
    const script = `$i = Get-Item -LiteralPath ${literal} -Force; '' + [int64]$i.Attributes + '|' + $i.Length`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { windowsHide: true, timeout: 15000 }, (error, stdout) => {
      const [a, l] = String(stdout || "").trim().split("|");
      const attrs = Number(a);
      resolve(error || !a || !Number.isFinite(attrs) ? null : { attrs, size: Number(l) || 0 });
    });
  });
}

/**
 * @param {object} o
 * @param {string} [o.helperPath]  visubly-upscaler.exe (cloud-state / cloud-hydrate); "" = PowerShell fallback
 */
function createCloudFiles({
  helperPath = "", platform = process.platform, execFile = childProcess.execFile, spawn = childProcess.spawn,
  exists = fs.existsSync, statfs = (p) => fs.promises.statfs(p), log = () => {}, now = Date.now, rootsTtl = 5 * 60 * 1000,
  stagingDirs = icloudStagingDirs
} = {}) {
  let roots = null;
  let rootsAt = 0;
  let rootsLoading = null;
  const downloads = new Map(); // lower-case path -> { child, promise, startedAt, size }

  const enabled = platform === "win32";
  const hasHelper = () => Boolean(helperPath) && exists(helperPath);

  function loadRoots() {
    if (!enabled) return Promise.resolve([]);
    if (roots && now() - rootsAt < rootsTtl) return Promise.resolve(roots);
    if (rootsLoading) return rootsLoading;
    rootsLoading = new Promise((resolve) => {
      execFile("reg", ["query", SYNC_ROOT_KEY, "/s"], { windowsHide: true, timeout: 10000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
        // No key at all (no sync app ever installed) is an error from reg.exe: an empty list, not a failure.
        const list = parseSyncRoots(error ? "" : stdout);
        if (error && !/unable to find|không tìm thấy/i.test(String(error.message || ""))) log("warn", `cloud: sync roots not read: ${error.message}`);
        roots = list;
        rootsAt = now();
        rootsLoading = null;
        resolve(list);
      });
    });
    return rootsLoading;
  }

  /** The sync root a path is in ({ provider, dir }), from the last registry read; null if none. */
  function rootOfSync(filePath) {
    if (!enabled || !filePath || !path.win32.isAbsolute(String(filePath))) return null;
    const hit = (roots || []).find((r) => inside(filePath, r.dir));
    return hit || guessRoot(filePath);
  }

  async function rootOf(filePath) {
    await loadRoots();
    return rootOfSync(filePath);
  }

  /**
   * Map(path -> state) for the paths inside a sync root; paths elsewhere are left out (they are on this PC).
   * sync: also whether each is up on the cloud (inSync; Kho trên iCloud GĐ3). That opens each file for its attributes
   * only (no data): safe on a cloud-only file and while iCloud uploads it (measured 21/12, 8 polls during an upload).
   */
  async function states(paths, { sync = false } = {}) {
    await loadRoots();
    const wanted = [...new Set((paths || []).map(String).filter((p) => rootOfSync(p)))];
    const out = new Map();
    if (!wanted.length) return out;
    if (hasHelper()) {
      const lines = await runHelper(["cloud-state", "--stdin", ...(sync ? [] : ["--quick"])], `${wanted.join("\n")}\n`, sync ? 120000 : 30000).catch((error) => {
        log("warn", `cloud: cloud-state failed: ${error.message}`);
        return null;
      });
      if (lines) {
        const byLower = new Map(wanted.map((p) => [p.toLowerCase(), p]));
        for (const line of lines) {
          if (line.type !== "state") continue;
          const key = byLower.get(String(line.path || "").toLowerCase());
          if (key) out.set(key, toState(line));
        }
        if (out.size === wanted.length) return out;
      }
    }
    // Fallback, one PowerShell per file (a few only: a big folder would take minutes). A cloud file whose
    // attributes are not read counts as cloud-only: the player asks again before it opens it.
    let asked = 0;
    for (const p of wanted) {
      if (out.has(p)) continue;
      const r = asked++ < FALLBACK_LIMIT ? await powershellAttributes(p, execFile) : null;
      out.set(p, r ? toState({ exists: true, attrs: r.attrs, size: r.size }) : { exists: true, dir: false, size: 0, onDisk: null, attrs: 0, cloudOnly: true, unknown: true });
    }
    return out;
  }

  /** { cloud, provider, root, cloudOnly, size, onDisk } for one file. cloud false: not in a sync root. */
  async function info(filePath) {
    const root = await rootOf(filePath);
    if (!root) return { cloud: false, cloudOnly: false };
    const st = (await states([filePath])).get(String(filePath)) || null;
    const base = { cloud: true, provider: root.provider, root: root.dir, downloading: downloads.has(String(filePath).toLowerCase()) };
    if (!st) return { ...base, exists: false, cloudOnly: false, size: 0 };
    const result = { ...base, exists: st.exists, cloudOnly: st.cloudOnly, size: st.size, onDisk: st.onDisk, unknown: Boolean(st.unknown) };
    if (st.cloudOnly) {
      const needs = downloadNeeds(st.size);
      const drive = path.win32.parse(path.win32.resolve(String(filePath))).root;
      let free = null;
      try {
        const s = await statfs(drive);
        free = Number(s.bavail) * Number(s.bsize);
      } catch {
        free = null;
      }
      Object.assign(result, { drive: drive.replace(/\\$/, ""), free, need: needs.bytes, estimateSec: needs.seconds, enoughSpace: free == null || free >= needs.bytes });
    }
    return result;
  }

  /**
   * Every file under dir (inside a sync root) with its state, in one helper run: [{ path, ...state }]. Reads the
   * directory entries only, never a file. null when it cannot be read (no helper, dir not in a sync root).
   */
  async function tree(dir) {
    await loadRoots();
    if (!rootOfSync(dir) || !hasHelper()) return null;
    const lines = await runHelper(["cloud-state", "--dir", String(dir), "--recurse", "--quick"], null, 60000).catch((error) => {
      log("warn", `cloud: tree state failed: ${error.message}`);
      return null;
    });
    if (!lines) return null;
    return lines.filter((l) => l.type === "state" && l.path).map((l) => ({ path: String(l.path), ...toState(l) }));
  }

  /**
   * "Always keep on this device" (pinned) / "Free up space" (unpinned) for many paths in one run. flat: a folder
   * gets the pin alone (what is put in it later inherits it; what is in it now keeps its own: measured 21/12, a
   * flat-pinned folder never pulled down a cloud-only file inside it). Without flat a folder pins everything in it.
   * Resolves { files, failed }; paths outside a sync root are left out.
   */
  async function setPin(paths, pinned, { flat = false } = {}) {
    await loadRoots();
    const wanted = [...new Set((paths || []).map(String).filter((p) => rootOfSync(p)))];
    if (!wanted.length) return { files: 0, failed: 0 };
    if (!hasHelper()) throw new Error("no helper");
    const args = [pinned ? "cloud-pin" : "cloud-unpin", "--stdin"];
    if (flat) args.push("--flat");
    const lines = await runHelper(args, `${wanted.join("\n")}\n`, 60000);
    const done = lines.find((l) => l.type === "done");
    const failed = lines.filter((l) => l.type === "pin" && !l.ok);
    if (failed.length) log("warn", `cloud: ${pinned ? "pin" : "unpin"} failed for ${failed.length} of ${wanted.length} (${failed[0].hresult})`);
    return { files: done ? Number(done.files) || 0 : wanted.length, failed: failed.length };
  }

  /**
   * Sets the pin state as such (Kho trên iCloud GĐ4): "unspecified" before a video is downloaded to be watched, so
   * a video freed earlier ("unpinned") is not freed again by iCloud while it plays. Resolves { files, failed }.
   */
  async function setPinState(paths, pinState, { flat = false } = {}) {
    if (!["unspecified", "pinned", "unpinned"].includes(pinState)) throw new Error(`pin state ${pinState}`);
    await loadRoots();
    const wanted = [...new Set((paths || []).map(String).filter((p) => rootOfSync(p)))];
    if (!wanted.length) return { files: 0, failed: 0 };
    if (!hasHelper()) throw new Error("no helper");
    const args = ["cloud-pinstate", "--state", pinState, "--stdin"];
    if (flat) args.push("--flat");
    const lines = await runHelper(args, `${wanted.join("\n")}\n`, 60000);
    const done = lines.find((l) => l.type === "done");
    const failed = lines.filter((l) => l.type === "pin" && !l.ok);
    if (failed.length) log("warn", `cloud: pin state ${pinState} failed for ${failed.length} of ${wanted.length} (${failed[0].hresult})`);
    return { files: done ? Number(done.files) || 0 : wanted.length, failed: failed.length };
  }

  /**
   * How far a download of filePath got: { bytes, total } from iCloud's copy in the making (MMCS, then Staging: see
   * icloudStagingDirs; the file itself stays empty until the last moment), or null when that cannot be told (no
   * download running, no such folder, or more than one copy being written that could be this one). Once found the
   * copy is followed by its birth time, which its rename from MMCS to Staging keeps. total: the file's size, known by the caller.
   */
  async function progress(filePath, total = 0) {
    const job = downloads.get(String(filePath).toLowerCase());
    if (!job) return null;
    const root = rootOfSync(filePath);
    const dirs = root ? stagingDirs(root) : [];
    const found = [];
    let looked = false;
    for (const dir of dirs) {
      let names;
      try {
        names = await fs.promises.readdir(dir);
      } catch {
        continue;
      }
      looked = true;
      for (const name of names) {
        if (!STAGE_NAME_RE.test(name)) continue;
        try {
          const st = await fs.promises.stat(path.join(dir, name));
          // Written since this download began (the clocks of one PC; 2 s of slack), never bigger than the file. Not by
          // birth: after a cancel iCloud goes on from the copy it had begun (measured 21/12), born before this one.
          if (st.isFile() && st.mtimeMs >= job.startedAt - 2000 && (!total || st.size <= total)) found.push({ birth: st.birthtimeMs, size: st.size });
        } catch {
          // renamed or gone meanwhile
        }
      }
    }
    if (!looked) return null;
    if (job.stageBirth != null) {
      const mine = found.find((f) => Math.abs(f.birth - job.stageBirth) < 1);
      // In neither folder: iCloud is copying it in place (the last moment).
      return { bytes: mine ? mine.size : total, total };
    }
    if (found.length !== 1) return null;
    job.stageBirth = found[0].birth;
    return { bytes: found[0].size, total };
  }

  /** A download of this file is running now. */
  function downloading(filePath) {
    return downloads.has(String(filePath).toLowerCase());
  }

  /** For seek-preview.js: the attributes of a file (null when they cannot be read). */
  async function attributes(filePath) {
    if (hasHelper()) {
      const lines = await runHelper(["cloud-state", "--path", String(filePath), "--quick"], null, 15000).catch(() => null);
      const line = lines && lines.find((l) => l.type === "state");
      if (line) return line.exists ? toState(line).attrs : null;
    }
    const r = await powershellAttributes(filePath, execFile);
    return r ? r.attrs : null;
  }

  /**
   * Downloads a cloud-only file now (the whole file: iCloud never streams). Resolves { ok, cancelled, error, ms }.
   * One download per file: asking again while it runs returns the same promise. A cancel also unpins the file, or
   * iCloud would finish the download by itself.
   */
  function download(filePath) {
    const key = String(filePath).toLowerCase();
    const running = downloads.get(key);
    if (running) return running.promise;
    const startedAt = now();
    let child = null;
    let cancelled = false;
    const job = { child: null, startedAt, cancel: () => {} };
    job.promise = new Promise((resolve) => {
      if (!hasHelper()) {
        // No helper: reading the first byte makes the provider bring the whole file (blocks until it is here).
        fs.open(String(filePath), "r", (openError, fd) => {
          if (openError) return resolve({ ok: false, error: openError.message, ms: now() - startedAt });
          fs.read(fd, Buffer.alloc(1), 0, 1, 0, (readError) => {
            fs.close(fd, () => {});
            resolve(cancelled ? { ok: false, cancelled: true, ms: now() - startedAt } : readError ? { ok: false, error: readError.message, ms: now() - startedAt } : { ok: true, ms: now() - startedAt });
          });
        });
        job.cancel = () => { cancelled = true; };
        return;
      }
      child = spawn(helperPath, ["cloud-hydrate", "--path", String(filePath)], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      job.child = child;
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("error", (error) => resolve({ ok: false, error: error.message, ms: now() - startedAt }));
      child.on("close", (code) => {
        // Stopping cloud-hydrate does not stop iCloud: it goes on and puts the whole file here ~10 s later (measured
        // 21/12, 200 MB). "Free up space" (unpin) right after does stop it: the file stays only on the cloud.
        if (cancelled) {
          return runHelper(["cloud-unpin", "--path", String(filePath)], null, 15000)
            .catch((error) => log("warn", `cloud: unpin after cancel failed: ${error.message}`))
            .then(() => resolve({ ok: false, cancelled: true, ms: now() - startedAt }));
        }
        const line = parseLines(stdout).find((l) => l.type === "hydrated");
        if (code === 0 && line && line.ok) return resolve({ ok: true, ms: now() - startedAt });
        resolve({ ok: false, error: (line && line.message) || stderr.trim() || `cloud-hydrate exit ${code}`, ms: now() - startedAt });
      });
      job.cancel = () => {
        cancelled = true;
        try {
          child.kill();
        } catch {
          // already gone
        }
      };
    }).finally(() => downloads.delete(key));
    downloads.set(key, job);
    log("info", "cloud: download started");
    return job.promise;
  }

  function cancelDownload(filePath) {
    const job = downloads.get(String(filePath).toLowerCase());
    if (!job) return false;
    job.cancel();
    return true;
  }

  function busy() {
    return downloads.size > 0;
  }

  function dispose() {
    for (const job of downloads.values()) job.cancel();
  }

  function runHelper(args, input, timeoutMs) {
    return new Promise((resolve, reject) => {
      const child = spawn(helperPath, args, { windowsHide: true, stdio: [input == null ? "ignore" : "pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // gone
        }
        reject(new Error("timeout"));
      }, timeoutMs);
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const lines = parseLines(stdout);
        // An old helper (no cloud-* commands) prints usage on stderr and exits non-zero.
        if (code !== 0 && !lines.length) return reject(new Error(stderr.trim().split(/\r?\n/)[0] || `exit ${code}`));
        resolve(lines);
      });
      if (input != null) child.stdin.end(input, "utf8");
    });
  }

  /** The sync roots of this PC (registry, 5-minute cache): [{ provider, id, dir }]. */
  async function roots_() {
    return (await loadRoots()).slice();
  }

  return { enabled, loadRoots, roots: roots_, rootOf, rootOfSync, states, tree, setPin, setPinState, info, attributes, download, cancelDownload, busy, downloading, progress, dispose };
}

function parseLines(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // not ours
    }
  }
  return out;
}

module.exports = { createCloudFiles, parseSyncRoots, downloadNeeds, guessRoot, icloudStagingDirs, NOT_LOCAL, PINNED, STAGE_FACTOR, STAGE_MARGIN };
