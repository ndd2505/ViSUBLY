// Pictures over the seek bar (renderer seek-preview.js): the renderer makes them itself with a hidden <video>,
// so every format the player opens works. This side only keeps them for files on this PC, so they show at once
// the next time: cache/seek-preview/<sha1>.vsp, keyed by path + size + modified time (a changed file gets new
// pictures). Kho videos never come here: their pictures stay in the renderer's memory.
// It also tells cloud files that are not on this PC yet (iCloud Drive / OneDrive placeholders) apart: reading
// them for pictures would download the whole file, so they get no pictures.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFile } = require("node:child_process");

const VERSION = 1;
const MAGIC = "VSP1";
const MAX_FILE = 16 * 1024 * 1024; // 600 small JPEGs are ~4 MB
const MAX_TOTAL = 400 * 1024 * 1024;
const CLOUD_DIR = /[\\/](iCloudDrive|iCloud Photos|OneDrive(?: - [^\\/]+)?)[\\/]/i;
// FILE_ATTRIBUTE_OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS: the data is not on this PC.
const NOT_LOCAL = 0x1000 | 0x40000 | 0x400000;

function cacheKey(filePath, stat) {
  return createHash("sha1").update(`${VERSION}|${path.resolve(filePath).toLowerCase()}|${stat.size}|${Math.round(stat.mtimeMs)}`).digest("hex");
}

/** A .vsp file: "VSP1", uint32 LE header length, JSON header, then the JPEGs one after another. */
function looksValid(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || buf.length > MAX_FILE) return false;
  if (buf.toString("latin1", 0, 4) !== MAGIC) return false;
  const len = buf.readUInt32LE(4);
  if (len < 2 || 8 + len > buf.length) return false;
  try {
    const head = JSON.parse(buf.toString("utf8", 8, 8 + len));
    const sizes = Array.isArray(head.sizes) ? head.sizes : null;
    if (!sizes || head.v !== VERSION) return false;
    const body = sizes.reduce((sum, n) => sum + (Number.isInteger(n) && n >= 0 ? n : NaN), 0);
    return 8 + len + body === buf.length;
  } catch {
    return false;
  }
}

/** Default attribute reader: PowerShell, only for files under a cloud folder (the path goes in as a literal).
 *  null = could not tell (PowerShell's first run can take seconds: "Preparing modules for first use"). */
function readAttributes(filePath) {
  return new Promise((resolve) => {
    const literal = `'${String(filePath).replace(/'/g, "''")}'`;
    const script = `[int64](Get-Item -LiteralPath ${literal} -Force).Attributes`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { windowsHide: true, timeout: 15000 }, (error, stdout) => {
      const text = String(stdout || "").trim();
      const n = Number(text);
      resolve(error || !text || !Number.isFinite(n) ? null : n);
    });
  });
}

// inCloudDir: is the path in a sync root (main.js passes cloud-files.js, which reads them from the registry).
function createSeekPreviewStore({ dir, readAttrs = readAttributes, inCloudDir = (p) => CLOUD_DIR.test(p), platform = process.platform, maxTotal = MAX_TOTAL, log = () => {} }) {
  const cloudCache = new Map(); // path -> { at, cloud }

  async function isCloudPlaceholder(filePath) {
    if (platform !== "win32" || !(CLOUD_DIR.test(filePath) || inCloudDir(filePath))) return false;
    const hit = cloudCache.get(filePath);
    if (hit && Date.now() - hit.at < 60000) return hit.cloud;
    const attrs = await readAttrs(filePath);
    // Could not tell: treat it as not on this PC. Reading it for pictures could download the whole file.
    if (attrs == null) return true;
    const cloud = Boolean(attrs & NOT_LOCAL);
    cloudCache.set(filePath, { at: Date.now(), cloud });
    return cloud;
  }

  async function statFile(filePath) {
    if (typeof filePath !== "string" || !path.isAbsolute(filePath)) return null;
    try {
      const stat = await fs.promises.stat(filePath);
      return stat.isFile() ? stat : null;
    } catch {
      return null;
    }
  }

  /** { ok, cloud, data: Buffer|null } for a video file the player opened. */
  async function open(filePath) {
    const stat = await statFile(filePath);
    if (!stat) return { ok: false, cloud: false, data: null };
    const cloud = await isCloudPlaceholder(filePath);
    if (cloud) return { ok: true, cloud: true, data: null };
    const file = path.join(dir, `${cacheKey(filePath, stat)}.vsp`);
    try {
      const data = await fs.promises.readFile(file);
      if (!looksValid(data)) {
        await fs.promises.rm(file, { force: true });
        return { ok: true, cloud: false, data: null };
      }
      const now = new Date();
      fs.promises.utimes(file, now, now).catch(() => {}); // most recently used: pruned last
      return { ok: true, cloud: false, data };
    } catch {
      return { ok: true, cloud: false, data: null };
    }
  }

  async function prune() {
    let entries = [];
    try {
      entries = await Promise.all((await fs.promises.readdir(dir)).filter((n) => n.endsWith(".vsp")).map(async (n) => {
        const p = path.join(dir, n);
        const s = await fs.promises.stat(p);
        return { p, size: s.size, at: s.mtimeMs };
      }));
    } catch {
      return;
    }
    let total = entries.reduce((sum, e) => sum + e.size, 0);
    for (const e of entries.sort((a, b) => a.at - b.at)) {
      if (total <= maxTotal) break;
      await fs.promises.rm(e.p, { force: true }).catch(() => {});
      total -= e.size;
    }
  }

  /** Keeps the pictures of a file on this PC. Refuses anything that is not a whole, well-formed .vsp. */
  async function save(filePath, bytes) {
    const data = Buffer.isBuffer(bytes) ? bytes : bytes instanceof Uint8Array ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
    if (!data || !looksValid(data)) return { ok: false };
    const stat = await statFile(filePath);
    if (!stat || (await isCloudPlaceholder(filePath))) return { ok: false };
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      const file = path.join(dir, `${cacheKey(filePath, stat)}.vsp`);
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, data);
      await fs.promises.rename(tmp, file);
      await prune();
      return { ok: true };
    } catch (error) {
      log("warn", `Seek preview not saved: ${error.message}`);
      return { ok: false };
    }
  }

  return { open, save, isCloudPlaceholder, prune };
}

module.exports = { createSeekPreviewStore, looksValid, cacheKey, MAGIC, VERSION, MAX_TOTAL };
