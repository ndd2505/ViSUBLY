"use strict";
// MEGA public links (mega.nz): read a file / folder link, list it, decrypt names and data. Used by main.js (the
// "Tải từ MEGA" dialog) and by mega-runner.js (the download itself, a child process).
//
// Protocol, checked against the live API on 14/12:
//  - The key is after "#" in the link (the server never sees it). Folder link: 16-byte AES key of the shared folder;
//    file link: the file's 32-byte key.
//  - POST https://g.api.mega.co.nz/cs?id=<seq>[&n=<folder id>] with a JSON array of commands; the answer is an array
//    of results, or a negative number (an error code) for the whole call or one command.
//  - Folder: {a:"f", c:1, ca:1, r:1} -> {f: [{h, p, t (0 file, 1 folder), a, k, s, ts}]}. k = "h1:key1/h2:key2":
//    the part whose handle is the shared root is the node key encrypted (AES-128-ECB) with the folder key. File key
//    (32 bytes) -> AES key = first 16 XOR last 16, CTR nonce = bytes 16..24, meta-MAC = bytes 24..32; folder key = 16.
//  - a = attributes, AES-128-CBC (zero IV) with that AES key: "MEGA{"n":"name",...}" + zero padding.
//  - Download link: {a:"g", g:1, ssl:1, n:<node>} with &n=<folder id> (folder), or {a:"g", g:1, ssl:1, p:<id>}
//    (file) -> {s: size, at, g: url}. Data: <url>/<start>-<end> (or a Range header), AES-128-CTR with the counter
//    = nonce (8 bytes) + block index (offset / 16, big-endian).
//  - Integrity: CBC-MAC of each chunk (128 KiB, 256 KiB … 1 MiB, then 1 MiB each; IV = nonce + nonce), chained by
//    CBC with a zero IV; the last block folded to 8 bytes must equal the meta-MAC (macState).
const crypto = require("crypto");

// Tests point the API at a local fake server (127.0.0.1 only).
const API_URL = /^http:\/\/127\.0\.0\.1:\d+\//.test(process.env.VISUBLY_MEGA_API || "") ? process.env.VISUBLY_MEGA_API : "https://g.api.mega.co.nz/cs";
const VIDEO_EXTS = new Set([".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".wmv", ".flv", ".ts", ".m2ts", ".mts", ".mpg", ".mpeg", ".3gp", ".ogv", ".vob", ".f4v", ".rmvb"]);

const ERRORS = {
  [-2]: ["bad-link", "Link MEGA không hợp lệ."],
  [-3]: ["busy", "MEGA đang bận, thử lại sau ít phút."],
  [-4]: ["rate-limit", "MEGA đang giới hạn số lần hỏi, thử lại sau ít phút."],
  [-9]: ["gone", "Link MEGA không còn: file hoặc thư mục đã bị xoá."],
  [-11]: ["no-access", "Không có quyền mở link MEGA này."],
  [-14]: ["bad-key", "Khoá trong link MEGA không đúng."],
  [-16]: ["blocked", "MEGA đã chặn file hoặc thư mục này."],
  [-17]: ["quota", "Hết hạn mức tải của MEGA."],
  [-18]: ["unavailable", "MEGA tạm thời không trả lời, thử lại sau."]
};
const RETRY_CODES = new Set([-3, -4, -18]);

function megaError(code, message) {
  const known = ERRORS[code];
  const error = new Error(message || (known ? known[1] : `MEGA báo lỗi ${code}.`));
  error.code = known ? known[0] : "mega";
  error.megaCode = code;
  return error;
}

function fromB64(text) {
  return Buffer.from(String(text || "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function toB64(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * "https://mega.nz/folder/ID#KEY[/folder|file/SUB]", "https://mega.nz/file/ID#KEY", "/embed/ID#KEY", the old
 * "#F!ID!KEY[!SUB]" / "#!ID!KEY" forms, mega.co.nz too. -> {kind: "folder"|"file", id, key: Buffer, sub, link}
 * (link: the canonical form, key included) or null.
 */
function parseLink(text) {
  const s = String(text || "").trim();
  let kind;
  let id;
  let key;
  let sub = null;
  let m = s.match(/^(?:https?:\/\/)?(?:www\.)?mega(?:\.co)?\.nz\/(folder|file|embed)\/([\w-]{8})#([\w-]{22,43})(?:\/(folder|file)\/([\w-]{8}))?/i);
  if (m) {
    kind = m[1].toLowerCase() === "folder" ? "folder" : "file";
    [, , id, key] = m;
    if (kind === "folder" && m[4]) sub = { kind: m[4].toLowerCase(), id: m[5] };
  } else {
    m = s.match(/^(?:https?:\/\/)?(?:www\.)?mega(?:\.co)?\.nz\/#(F?)!([\w-]{8})!([\w-]{22,43})(?:!([\w-]{8}))?/i);
    if (!m) return null;
    kind = m[1] ? "folder" : "file";
    [, , id, key] = m;
    if (kind === "folder" && m[4]) sub = { kind: "folder", id: m[4] };
  }
  const raw = fromB64(key);
  if ((kind === "folder" && raw.length !== 16) || (kind === "file" && raw.length !== 32)) return null;
  const link = `https://mega.nz/${kind}/${id}#${key}${sub ? `/${sub.kind}/${sub.id}` : ""}`;
  return { kind, id, key: raw, sub, link };
}

/** True when the text looks like a MEGA link (even a broken one): the paste box opens the MEGA dialog for it. */
function looksLikeMega(text) {
  return /^(?:https?:\/\/)?(?:www\.)?mega(?:\.co)?\.nz\//i.test(String(text || "").trim());
}

let seq = Math.floor(Math.random() * 1e9);

/** One API call (commands: array). Retries busy answers; a command's own error code is thrown as a megaError. */
async function api(commands, { folder = "", signal, tries = 6, fetchImpl = fetch, apiUrl = API_URL } = {}) {
  let wait = 500;
  for (let attempt = 1; ; attempt += 1) {
    seq += 1;
    let body;
    try {
      const res = await fetchImpl(`${apiUrl}?id=${seq}${folder ? `&n=${encodeURIComponent(folder)}` : ""}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(commands),
        signal
      });
      if (res.status === 429 || res.status >= 500) throw megaError(-3);
      body = await res.json();
    } catch (error) {
      if (signal && signal.aborted) throw error;
      if (attempt >= tries) throw error.megaCode ? error : megaError(-18, `Không kết nối được MEGA (${error.message}).`);
      await sleep(wait, signal);
      wait = Math.min(8000, wait * 2);
      continue;
    }
    const code = typeof body === "number" ? body : Array.isArray(body) && typeof body[0] === "number" && body[0] < 0 ? body[0] : 0;
    if (code < 0) {
      if (RETRY_CODES.has(code) && attempt < tries) {
        await sleep(wait, signal);
        wait = Math.min(8000, wait * 2);
        continue;
      }
      throw megaError(code);
    }
    return body;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (signal) signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason || new Error("aborted")); }, { once: true });
  });
}

function aesEcbDecrypt(key, data) {
  const usable = data.subarray(0, data.length - (data.length % 16));
  const d = crypto.createDecipheriv("aes-128-ecb", key, null);
  d.setAutoPadding(false);
  return Buffer.concat([d.update(usable), d.final()]);
}

function aesEcbEncrypt(key, data) {
  const c = crypto.createCipheriv("aes-128-ecb", key, null);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(data), c.final()]);
}

/** A file's 32-byte key -> {aes, nonce (8), mac (8)}; a folder's 16-byte key -> {aes}. */
function splitKey(raw) {
  if (raw.length >= 32) {
    const aes = Buffer.alloc(16);
    for (let i = 0; i < 16; i += 1) aes[i] = raw[i] ^ raw[i + 16];
    return { aes, nonce: Buffer.from(raw.subarray(16, 24)), mac: Buffer.from(raw.subarray(24, 32)) };
  }
  return { aes: Buffer.from(raw.subarray(0, 16)) };
}

/** Attributes ("a") with the node's AES key -> {n: name, ...} or null when the key is wrong. */
function decryptAttrs(aes, a) {
  const data = fromB64(a);
  if (!data.length || data.length % 16) return null;
  const d = crypto.createDecipheriv("aes-128-cbc", aes, Buffer.alloc(16));
  d.setAutoPadding(false);
  const text = Buffer.concat([d.update(data), d.final()]).toString("utf8").replace(/\0+$/, "");
  if (!text.startsWith("MEGA{")) return null;
  try {
    return JSON.parse(text.slice(4));
  } catch {
    return null;
  }
}

function encryptAttrs(aes, attrs) {
  let data = Buffer.from(`MEGA${JSON.stringify(attrs)}`, "utf8");
  const pad = (16 - (data.length % 16)) % 16;
  data = Buffer.concat([data, Buffer.alloc(pad)]);
  const c = crypto.createCipheriv("aes-128-cbc", aes, Buffer.alloc(16));
  c.setAutoPadding(false);
  return toB64(Buffer.concat([c.update(data), c.final()]));
}

/** The node key from "h1:key1/h2:key2": the part of the shared root (any part that decrypts its name otherwise). */
function nodeKey(node, folderKey, rootHandle) {
  const parts = String(node.k || "").split("/").map((p) => p.split(":")).filter((p) => p.length === 2);
  const ordered = [...parts.filter((p) => p[0] === rootHandle), ...parts.filter((p) => p[0] !== rootHandle)];
  for (const [, enc] of ordered) {
    const raw = aesEcbDecrypt(folderKey, fromB64(enc));
    if ((node.t === 0 && raw.length !== 32) || (node.t === 1 && raw.length !== 16)) continue;
    const key = splitKey(raw);
    const attrs = decryptAttrs(key.aes, node.a);
    if (attrs) return { raw, attrs };
  }
  return null;
}

function isVideoName(name) {
  const dot = String(name || "").lastIndexOf(".");
  return dot > 0 && VIDEO_EXTS.has(String(name).slice(dot).toLowerCase());
}

function cleanName(name) {
  return String(name || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 400);
}

/**
 * What a link holds -> {kind, title, files: [{handle, name, size, path, ts, key (b64 of 32 bytes), video}]}.
 * A folder link with a sub-folder lists only that sub-folder (path is relative to it); a sub-file, only that file.
 */
async function listLink(input, options = {}) {
  const link = typeof input === "string" ? parseLink(input) : input;
  if (!link) throw megaError(-2);
  if (link.kind === "file") {
    const [r] = await api([{ a: "g", p: link.id }], options);
    const key = splitKey(link.key);
    const attrs = decryptAttrs(key.aes, r.at);
    if (!attrs) throw megaError(-14);
    const name = cleanName(attrs.n) || `${link.id}.mp4`;
    return { kind: "file", title: name, files: [{ handle: link.id, name, size: Number(r.s) || 0, path: "", ts: 0, key: toB64(link.key), video: isVideoName(name) }] };
  }
  const [r] = await api([{ a: "f", c: 1, ca: 1, r: 1 }], { ...options, folder: link.id });
  const nodes = Array.isArray(r && r.f) ? r.f : [];
  const handles = new Set(nodes.map((n) => n.h));
  const root = nodes.find((n) => n.t === 1 && !handles.has(n.p)) || nodes[0];
  if (!root) throw megaError(-9);
  const byHandle = new Map();
  let unreadable = 0;
  for (const n of nodes) {
    if (n.t !== 0 && n.t !== 1) continue;
    const k = nodeKey(n, link.key, root.h);
    if (!k) {
      unreadable += 1;
      continue;
    }
    byHandle.set(n.h, { handle: n.h, parent: n.p, folder: n.t === 1, name: cleanName(k.attrs.n), size: Number(n.s) || 0, ts: Number(n.ts) || 0, raw: k.raw });
  }
  if (!byHandle.has(root.h)) throw megaError(-14);
  const top = link.sub ? link.sub.id : root.h;
  if (!byHandle.has(top)) throw megaError(-9, "Thư mục con trong link MEGA không còn.");
  const pathOf = (handle) => {
    const names = [];
    let node = byHandle.get(handle);
    while (node && node.handle !== top) {
      names.unshift(node.name);
      node = byHandle.get(node.parent);
    }
    return node ? names : null; // null: not under the listed folder
  };
  const files = [];
  for (const node of byHandle.values()) {
    if (node.folder) continue;
    if (link.sub && link.sub.kind === "file" && node.handle !== top) continue;
    const names = link.sub && link.sub.kind === "file" ? [node.name] : pathOf(node.handle);
    if (!names) continue;
    files.push({ handle: node.handle, name: node.name, size: node.size, path: names.slice(0, -1).join("/"), ts: node.ts, key: toB64(node.raw), video: isVideoName(node.name) });
  }
  files.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { kind: "folder", title: byHandle.get(top).name, files, unreadable };
}

/** A download link for one file of a link -> {url, size}. */
async function downloadUrl(input, handle, options = {}) {
  const link = typeof input === "string" ? parseLink(input) : input;
  if (!link) throw megaError(-2);
  const command = link.kind === "file" ? { a: "g", g: 1, ssl: 1, p: link.id } : { a: "g", g: 1, ssl: 1, n: handle };
  const [r] = await api([command], { ...options, folder: link.kind === "folder" ? link.id : "" });
  if (r && typeof r.e === "number" && r.e < 0) throw megaError(r.e);
  if (!r || !r.g) {
    const error = megaError(-17);
    if (Number(r && r.tl) > 0) error.retryAfterSec = Number(r.tl);
    if (!(Number(r && r.tl) > 0)) {
      error.code = "no-link";
      error.message = "MEGA không đưa link tải cho file này.";
    }
    throw error;
  }
  return { url: String(Array.isArray(r.g) ? r.g[0] : r.g), size: Number(r.s) || 0 };
}

/** A CTR decipher (or cipher: the same) for data starting at offset (a multiple of 16). */
function ctrAt(fileKey, offset) {
  const { aes, nonce } = splitKey(fileKey);
  const iv = Buffer.alloc(16);
  nonce.copy(iv, 0);
  iv.writeBigUInt64BE(BigInt(Math.floor(offset / 16)), 8);
  return crypto.createDecipheriv("aes-128-ctr", aes, iv);
}

/** Streaming MEGA meta-MAC over the plain bytes, in order. check() -> true when it matches the key's. */
class MacState {
  constructor(fileKey) {
    const { aes, nonce, mac } = splitKey(fileKey);
    this.aes = aes;
    this.expected = mac;
    this.chunkIv = Buffer.concat([nonce, nonce]);
    this.meta = crypto.createCipheriv("aes-128-cbc", aes, Buffer.alloc(16));
    this.meta.setAutoPadding(false);
    this.metaLast = Buffer.alloc(16);
    this.index = 1;
    this.left = MacState.chunkSize(1);
    this.cipher = null;
    this.last = null;
    this.pending = Buffer.alloc(0); // bytes not yet a whole block
    this.bytes = 0;
  }

  static chunkSize(index) {
    return Math.min(index, 8) * 131072;
  }

  update(data) {
    let buf = data;
    this.bytes += buf.length;
    while (buf.length) {
      const take = Math.min(this.left, buf.length);
      this._feed(buf.subarray(0, take));
      this.left -= take;
      buf = buf.subarray(take);
      if (!this.left) this._endChunk();
    }
  }

  _feed(part) {
    if (!this.cipher) {
      this.cipher = crypto.createCipheriv("aes-128-cbc", this.aes, this.chunkIv);
      this.cipher.setAutoPadding(false);
    }
    let data = this.pending.length ? Buffer.concat([this.pending, part]) : part;
    const whole = data.length - (data.length % 16);
    if (whole) {
      const out = this.cipher.update(data.subarray(0, whole));
      if (out.length >= 16) this.last = out.subarray(out.length - 16);
    }
    this.pending = Buffer.from(data.subarray(whole));
  }

  _endChunk() {
    if (!this.cipher) return;
    if (this.pending.length) {
      const block = Buffer.concat([this.pending, Buffer.alloc(16 - this.pending.length)]);
      this.last = this.cipher.update(block);
      this.pending = Buffer.alloc(0);
    }
    this.cipher = null;
    this.metaLast = this.meta.update(this.last);
    this.index += 1;
    this.left = MacState.chunkSize(this.index);
  }

  digest() {
    if (this.cipher) this._endChunk();
    const m = this.metaLast;
    const out = Buffer.alloc(8);
    for (let i = 0; i < 4; i += 1) {
      out[i] = m[i] ^ m[i + 4];
      out[i + 4] = m[i + 8] ^ m[i + 12];
    }
    return out;
  }

  check() {
    return this.digest().equals(this.expected);
  }
}

/** Tests: a random 32-byte file key whose meta-MAC matches data (what MEGA writes when a file is uploaded). */
function makeFileKey(data) {
  // raw = (aes ^ nonce‖mac) ‖ nonce ‖ mac: the AES key stays the same whatever the MAC part holds.
  const aes = crypto.randomBytes(16);
  const nonce = crypto.randomBytes(8);
  const raw = Buffer.alloc(32);
  const build = (mac) => {
    for (let i = 0; i < 16; i += 1) raw[i] = aes[i] ^ (i < 8 ? nonce[i] : mac[i - 8]);
    nonce.copy(raw, 16);
    mac.copy(raw, 24);
  };
  build(Buffer.alloc(8));
  const probe = new MacState(raw);
  probe.update(data);
  build(probe.digest());
  return raw;
}

module.exports = {
  API_URL,
  VIDEO_EXTS,
  parseLink,
  looksLikeMega,
  api,
  listLink,
  downloadUrl,
  splitKey,
  nodeKey,
  decryptAttrs,
  encryptAttrs,
  aesEcbEncrypt,
  aesEcbDecrypt,
  ctrAt,
  MacState,
  makeFileKey,
  megaError,
  isVideoName,
  fromB64,
  toB64
};
