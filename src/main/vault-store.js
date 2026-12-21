// The Vault folder on disk ("Kho riêng"). No Electron: tested by scripts/test-vault-store.js.
//
//   <vault>/visubly-vault.json (+ .bak)   header: id, lock (PIN wraps per device + recovery wrap), movedFrom
//   <vault>/items/<32 hex id>/            one folder per video; no central index, each item carries its meta
//        locked vault:  meta.vsm, video.vsv, thumb.vsb, sub-<n>.vsb       (everything encrypted)
//        no lock:       meta.json, <Title>.<ext>, thumb.jpg, <Title>.srt  (plain, readable names)
//   <vault>/.tmp/                         staging for jobs, cleaned when the vault opens
//   <vault>/.incoming/                    downloads going straight into the vault (main.js), named <download id>.mp4;
//                                         imported with discardSource (deleted for good, never to the Recycle Bin)
//   <vault>/.lock                         owner (pid/host/heartbeat), so two ViSUBLY copies never write at once
//   <vault>/.move.json                    journal while the vault is being moved to another folder
//   <vault>/.set/<member id>.json         Kho trên nhiều ổ (1.7.0): copies of the other drives' headers, to find
//                                         them again (new PC / reinstall) and to repair a lost header
//
// Kho trên iCloud (GĐ2): a drive of the Kho inside iCloud Drive gets a liveDir on this PC, outside the sync folder
// on the same volume: .lock (a heartbeat every minute) and .tmp (files being written) live there, so iCloud
// uploads only finished items, renamed in whole. Swapped-out item folders (.tmp/<id>.old) stay inside the vault
// folder (swapDir): moving a cloud file out of the sync folder would make iCloud download it first.
//
// Kho trên nhiều ổ: one vault folder per drive, shown as one Kho (vault-set.js). The first one keeps its id; the
// others are created with setId = that id. Every key derivation and AAD that names the vault uses keyId
// (setId || id), so all of them share the master key and an item folder moves between drives byte for byte.
// The lock part of the header is the same on every drive; lockVersion / lockAt tell which copy is newest.
"use strict";

const fs = require("node:fs");
const fsp = fs.promises;
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const vc = require("./vault-crypto");

const { vaultError } = vc;
const HEADER_FILE = "visubly-vault.json";
const HEADER_BACKUP = "visubly-vault.json.bak";
const ITEMS_DIR = "items";
const TMP_DIR = ".tmp";
const MOVING_DIR = ".moving";
const INCOMING_DIR = ".incoming";
// Half-written encodes kept across a restart ("Nén tiếp", vault-resume.js): <random>.vsv / .mp4, referenced by the
// kept queue; any other file in it is deleted once the queue has been read back (vault-ipc cleanResumeFiles).
const RESUME_DIR = ".resume";
// In a staged import that renamed the original in (no lock, same drive): { from, file }. Removed before the commit.
const ORIGIN_FILE = ".origin.json";
const MOVE_JOURNAL = ".move.json";
const LOCK_FILE = ".lock";
const SET_DIR = ".set";
// Folder name -> { desc, cover: { kind: "auto" | "item" | "image", itemId, jpeg (base64) }, updatedAt }.
// Sealed with the meta key while the vault has a lock (folder names and pictures are private too).
const FOLDERS_PLAIN = "folders.json";
const FOLDERS_SEALED = "folders.vsm";
const DEFAULT_SUBFOLDER = "ViSUBLY Vault";
const FORMAT = "visubly-vault";
// 2: a member of a Kho trên nhiều ổ (setId). A lone vault is still written as 1, so older versions open it.
const VERSION = 2;
const MAX_DEVICES = 10;
const LOCK_STALE_MS = 3 * 60 * 1000;
const LOCK_HEARTBEAT_MS = 60 * 1000;
const ITEM_ID_RE = /^[0-9a-f]{32}$/;
const MAX_THUMB_BYTES = 2 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 24 * 1024 * 1024;
const MAX_SUBTITLE_BYTES = 20 * 1024 * 1024; // one subtitle file (vault-jobs.js takes the same at import)
const MAX_SUBTITLES = 12; // subtitle tracks kept per video
const SUBTITLE_EXTS = new Set([".srt", ".vtt"]); // stored as given; ASS / SSA are turned into SRT first (vault-encode.js)
// Entries Windows puts in drive roots: a folder holding only these counts as empty.
const IGNORABLE_ENTRIES = new Set(["system volume information", "$recycle.bin", "desktop.ini", "thumbs.db", ".ds_store", "recycler"]);
const VIDEO_MIME = {
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/mp4", ".mkv": "video/webm", ".webm": "video/webm",
  ".ts": "video/mp2t", ".mts": "video/mp2t", ".m2ts": "video/mp2t", ".avi": "video/x-msvideo", ".wmv": "video/x-ms-wmv", ".flv": "video/x-flv"
};

// ---- small fs helpers ---------------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Windows: antivirus / indexer can hold a fresh file for a moment; retry renames and removals briefly. */
async function retry(fn, attempts = 6) {
  for (let i = 0; ; i += 1) {
    try {
      return await fn();
    } catch (error) {
      if (i >= attempts - 1 || !["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"].includes(error.code)) throw error;
      await sleep(80 * (i + 1));
    }
  }
}

const renameRetry = (from, to) => retry(() => fsp.rename(from, to));
const rmRetry = (target) => retry(() => fsp.rm(target, { recursive: true, force: true }));

async function exists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

async function writeFileAtomic(target, data) {
  const temp = `${target}.tmp-${crypto.randomBytes(4).toString("hex")}`;
  const handle = await fsp.open(temp, "w");
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await renameRetry(temp, target);
}

function normalizeForCompare(target) {
  const resolved = path.resolve(String(target || ""));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function samePath(a, b) {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

/** True when child is strictly inside parent. */
function isInside(child, parent) {
  const rel = path.relative(normalizeForCompare(parent), normalizeForCompare(child));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** A title usable as a Windows file name (plain vaults keep readable names). */
const GAP_KINDS = new Set(["none", "synced", "audio-squeezed", "video-squeezed", "mismatch"]);
const GAP_LEVELS = new Set(["none", "note", "warn", "red"]);

/** A gap report kept in an item's meta: { kind, missingSec, holes, level, driftSec, fixed, checkedAt }. */
function cleanGaps(g) {
  const num = (x) => (Number.isFinite(Number(x)) ? Math.round(Number(x) * 1000) / 1000 : 0);
  return {
    kind: GAP_KINDS.has(g.kind) ? g.kind : "none",
    missingSec: Math.max(0, num(g.missingSec)),
    holes: Math.max(0, Math.round(num(g.holes))),
    level: GAP_LEVELS.has(g.level) ? g.level : "none",
    driftSec: num(g.driftSec),
    fixed: Boolean(g.fixed),
    checkedAt: Math.max(0, Math.round(num(g.checkedAt)))
  };
}

function safeFileStem(title) {
  let stem = String(title || "")
    .normalize("NFC")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  if (stem.length > 120) stem = stem.slice(0, 120).trim();
  if (!stem) stem = "video";
  if (WINDOWS_RESERVED.test(stem)) stem = `_${stem}`;
  return stem;
}

function videoMime(ext) {
  return VIDEO_MIME[String(ext || "").toLowerCase()] || "video/mp4";
}

/** Free/total bytes of the volume holding dir (walks up to an existing folder). */
async function freeSpace(dir) {
  let probe = path.resolve(String(dir || "."));
  for (;;) {
    try {
      const stats = await fsp.statfs(probe);
      return { free: Number(stats.bavail) * Number(stats.bsize), total: Number(stats.blocks) * Number(stats.bsize) };
    } catch (error) {
      const parent = path.dirname(probe);
      if (parent === probe) throw error;
      probe = parent;
    }
  }
}

/** Volume identity (Windows: volume serial number) of the nearest existing folder. */
async function volumeKey(target) {
  let probe = path.resolve(String(target || "."));
  for (;;) {
    try {
      return (await fsp.stat(probe)).dev;
    } catch (error) {
      const parent = path.dirname(probe);
      if (parent === probe) throw error;
      probe = parent;
    }
  }
}

async function sameVolume(a, b) {
  try {
    return (await volumeKey(a)) === (await volumeKey(b));
  } catch {
    return false;
  }
}

async function dirStats(dir) {
  let bytes = 0;
  let largest = 0;
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return { bytes: 0, largest: 0 };
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = await dirStats(full);
      bytes += sub.bytes;
      largest = Math.max(largest, sub.largest);
    } else if (entry.isFile()) {
      try {
        const { size } = await fsp.stat(full);
        bytes += size;
        largest = Math.max(largest, size);
      } catch {}
    }
  }
  return { bytes, largest };
}

// ---- header -------------------------------------------------------------------------------------------

function validHeader(header) {
  return Boolean(header && header.format === FORMAT && typeof header.id === "string" && /^[0-9a-f]{32}$/.test(header.id)
    && (header.setId == null || (typeof header.setId === "string" && /^[0-9a-f]{32}$/.test(header.setId))));
}

/** The id every key and AAD of the vault is bound to: shared by all the drives of one Kho. */
const keyIdOf = (header) => (header && header.setId) || (header && header.id) || "";

/** Which copy of the lock is newer (> 0: a). */
function compareLock(a, b) {
  const va = Number((a && a.lockVersion) || 0);
  const vb = Number((b && b.lockVersion) || 0);
  if (va !== vb) return va - vb;
  return String((a && a.lockAt) || "").localeCompare(String((b && b.lockAt) || ""));
}

const sameLock = (a, b) => JSON.stringify((a && a.lock) || null) === JSON.stringify((b && b.lock) || null);

async function readHeader(dir) {
  let sawFile = false;
  for (const name of [HEADER_FILE, HEADER_BACKUP]) {
    const file = path.join(dir, name);
    let text;
    try {
      text = await fsp.readFile(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      if (error.code === "EACCES" || error.code === "EPERM") throw vaultError("no-access", "Không có quyền đọc thư mục Kho.");
      continue;
    }
    sawFile = true;
    try {
      const header = JSON.parse(text);
      if (!validHeader(header)) continue;
      if (Number(header.version) > VERSION) throw vaultError("unsupported", "Kho này được tạo bởi phiên bản ViSUBLY mới hơn. Hãy cập nhật ViSUBLY.");
      return header;
    } catch (error) {
      if (error.code === "unsupported") throw error;
    }
  }
  if (sawFile) throw vaultError("broken", "Thông tin Kho bị hỏng.");
  throw vaultError("not-vault", "Thư mục này không phải là Kho riêng.");
}

async function writeHeader(dir, header) {
  const text = JSON.stringify(header, null, 2);
  await writeFileAtomic(path.join(dir, HEADER_FILE), text);
  try {
    await writeFileAtomic(path.join(dir, HEADER_BACKUP), text);
  } catch {
    // The main copy is written; the backup is best effort.
  }
}

function isVaultFolderSync(dir) {
  try {
    return fs.existsSync(path.join(dir, HEADER_FILE)) || fs.existsSync(path.join(dir, HEADER_BACKUP));
  } catch {
    return false;
  }
}

const aadDevice = (vaultId, deviceId) => `visubly-vault:${vaultId}:device:${deviceId}`;
const aadRecovery = (vaultId) => `visubly-vault:${vaultId}:recovery`;
const aadTotp = (vaultId) => `visubly-vault:${vaultId}:totp`;

// ---- the vault ----------------------------------------------------------------------------------------

class Vault {
  constructor(dir, header, { liveDir = "" } = {}) {
    this.dir = path.resolve(dir);
    // Where .lock and .tmp are: the vault folder itself, or for a drive inside iCloud a folder outside it (GĐ2).
    this.liveDir = liveDir ? path.resolve(liveDir) : this.dir;
    this.header = header;
    this.mk = null;
    this.metaKey = null;
    this.lockToken = null;
    this.heartbeat = null;
  }

  /** setId (+ the lock copy): a new drive of an existing Kho (vault-set.js addMember). */
  static async create(dir, { setId = null, lock = null, lockVersion = 0, lockAt = "", liveDir = "" } = {}) {
    const target = path.resolve(dir);
    await fsp.mkdir(path.join(target, ITEMS_DIR), { recursive: true });
    const header = { format: FORMAT, version: setId ? 2 : 1, id: vc.randomId(), createdAt: new Date().toISOString(), lock: setId ? lock : null, movedFrom: null };
    if (setId) {
      header.setId = setId;
      if (lockVersion) {
        header.lockVersion = lockVersion;
        header.lockAt = lockAt;
      }
    }
    await writeHeader(target, header);
    return new Vault(target, header, { liveDir });
  }

  static async open(dir, { liveDir = "" } = {}) {
    const target = path.resolve(dir);
    const header = await readHeader(target);
    await fsp.mkdir(path.join(target, ITEMS_DIR), { recursive: true }).catch(() => {});
    return new Vault(target, header, { liveDir });
  }

  get id() {
    return this.header.id;
  }

  /** setId || id: what the keys are bound to (the same on every drive of one Kho). */
  get keyId() {
    return keyIdOf(this.header);
  }

  /** The folder of the drive holding item id: always this one (vault-set.js routes between drives). */
  dirOf() {
    return this.dir;
  }

  /** p is this vault folder or inside it. */
  contains(p) {
    return samePath(p, this.dir) || isInside(p, this.dir);
  }

  /** p is inside the download staging folder (.incoming). */
  isIncoming(p) {
    return isInside(p, path.join(this.liveDir, INCOMING_DIR));
  }

  get hasLock() {
    return Boolean(this.header.lock);
  }

  /** Locked for every screen: keys gone, or only the screens locked while jobs finish on the kept keys (lockUi). */
  get isLocked() {
    return this.hasLock && (!this.mk || Boolean(this.uiLocked));
  }

  /** The keys are in memory (also during a screens-only lock): what the job runner needs. */
  get hasKey() {
    return !this.hasLock || Boolean(this.mk);
  }

  requireKey() {
    if (!this.hasKey) throw vaultError("locked", "Kho riêng đang khoá.");
  }

  /** Locks the screens but keeps the keys for the jobs already running; lock() wipes them once those are done. */
  lockUi() {
    if (this.hasLock && this.mk) this.uiLocked = true;
  }

  hasDevicePin(deviceId) {
    return Boolean(this.hasLock && this.header.lock.devices.some((entry) => entry.id === deviceId));
  }

  /** The kind of PIN this device types: its entry's (4 digits for one made before 1.11), else the default for a new one. */
  pinSpecFor(deviceId) {
    const entry = this.hasLock ? this.header.lock.devices.find((d) => d.id === deviceId) : null;
    if (!entry) return { ...vc.DEFAULT_PIN_SPEC };
    return vc.sanitizePinSpec(entry.pin) || { ...vc.LEGACY_PIN_SPEC };
  }

  /** "Mã một lần 6 số" is on: its secret is sealed in the lock part (bảo mật Kho, 1.11). */
  get hasTotp() {
    return Boolean(this.hasLock && this.header.lock.totp && this.header.lock.totp.key);
  }

  requireUnlocked() {
    if (this.isLocked) throw vaultError("locked", "Kho riêng đang khoá.");
  }

  /** A change of the lock part bumps lockVersion (newest copy wins between drives), unless it is a copy (syncedLock). */
  async _saveHeader(header, { syncedLock = false } = {}) {
    let next = header;
    if (!syncedLock && !sameLock(header, this.header)) {
      next = { ...header, lockVersion: Number(this.header.lockVersion || 0) + 1, lockAt: new Date().toISOString() };
    }
    await writeHeader(this.dir, next);
    this.header = next;
  }

  /** Takes the lock part (and its version) of another drive of the same Kho. */
  async adoptLock(source) {
    if (keyIdOf(source) !== this.keyId) throw vaultError("foreign", "Ổ này thuộc một Kho khác.");
    const next = { ...this.header, lock: source.lock || null, lockVersion: Number(source.lockVersion || 0), lockAt: String(source.lockAt || "") };
    await this._saveHeader(next, { syncedLock: true });
  }

  // -- owner lock file ---------------------------------------------------------------------------------

  async acquire({ host = os.hostname(), pid = process.pid, now = Date.now } = {}) {
    const file = path.join(this.liveDir, LOCK_FILE);
    if (this.liveDir !== this.dir) await fsp.mkdir(this.liveDir, { recursive: true });
    const token = crypto.randomBytes(8).toString("hex");
    try {
      const current = JSON.parse(await fsp.readFile(file, "utf8"));
      const age = now() - Number(current.at || 0);
      let alive = current.host !== host; // another computer: trust the heartbeat age only
      if (current.host === host && current.pid) {
        try {
          process.kill(current.pid, 0);
          alive = true;
        } catch (error) {
          alive = error.code === "EPERM";
        }
      }
      if (current.token !== this.lockToken && age < LOCK_STALE_MS && alive) {
        throw vaultError("in-use", "Kho đang được mở ở một ViSUBLY khác.");
      }
    } catch (error) {
      if (error.code === "in-use") throw error;
    }
    this.lockToken = token;
    const write = () => writeFileAtomic(file, JSON.stringify({ host, pid, at: now(), token })).catch(() => {});
    await write();
    clearInterval(this.heartbeat);
    this.heartbeat = setInterval(write, LOCK_HEARTBEAT_MS);
    if (this.heartbeat.unref) this.heartbeat.unref();
  }

  async release() {
    clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (!this.lockToken) return;
    const file = path.join(this.liveDir, LOCK_FILE);
    try {
      const current = JSON.parse(await fsp.readFile(file, "utf8"));
      if (current.token === this.lockToken) await fsp.unlink(file);
    } catch {}
    this.lockToken = null;
  }

  /** Same as release(), synchronous: for app quit, where async work may never finish. */
  releaseSync() {
    clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (!this.lockToken) return;
    const file = path.join(this.liveDir, LOCK_FILE);
    try {
      const current = JSON.parse(fs.readFileSync(file, "utf8"));
      if (current.token === this.lockToken) fs.unlinkSync(file);
    } catch {}
    this.lockToken = null;
  }

  // -- keys ----------------------------------------------------------------------------------------------

  _setMasterKey(mk) {
    this.lock();
    this.mk = mk;
    this.metaKey = vc.deriveMetaKey(mk, this.keyId);
  }

  /** Forgets the keys (the vault becomes locked if it has a lock). */
  lock() {
    vc.wipe(this.mk);
    vc.wipe(this.metaKey);
    this.mk = null;
    this.metaKey = null;
    this.uiLocked = false;
  }

  /** An entry made now: the PIN's kind and the stronger scrypt are kept in it (older entries use lock.kdf, 4 digits). */
  async _deviceEntry(mk, pin, device, header, spec = vc.DEFAULT_PIN_SPEC) {
    const pinSpec = vc.sanitizePinSpec(spec) || { ...vc.DEFAULT_PIN_SPEC };
    if (!vc.normalizePin(pin, pinSpec)) throw vaultError("bad-pin", vc.pinRule(pinSpec, { fresh: true }));
    const salt = crypto.randomBytes(16);
    const kdf = { alg: "scrypt", ...vc.SCRYPT_PARAMS_STRONG };
    const kek = await vc.derivePinKey(pin, device.secret, salt, kdf, pinSpec);
    try {
      return {
        id: device.id,
        name: String(device.name || "").slice(0, 64),
        salt: salt.toString("base64"),
        key: vc.seal(kek, mk, aadDevice(keyIdOf(header), device.id)),
        addedAt: new Date().toISOString(),
        pin: pinSpec,
        kdf
      };
    } finally {
      vc.wipe(kek);
    }
  }

  _recoveryEntry(mk, code, header) {
    const salt = crypto.randomBytes(16);
    const kek = vc.deriveRecoveryKey(vc.parseRecoveryCode(code), salt);
    try {
      return { salt: salt.toString("base64"), key: vc.seal(kek, mk, aadRecovery(keyIdOf(header))), createdAt: new Date().toISOString() };
    } finally {
      vc.wipe(kek);
    }
  }

  /** The master key from this device's PIN; the caller owns it (wipe it or hand it to unlockWithKey). */
  async unwrapWithPin(pin, device) {
    if (!this.hasLock) throw vaultError("no-lock", "Kho này không có khoá.");
    const entry = this.header.lock.devices.find((d) => d.id === device.id);
    if (!entry) throw vaultError("no-device-pin", "Máy này chưa có mã PIN cho Kho này. Hãy mở bằng mã khôi phục.");
    const spec = vc.sanitizePinSpec(entry.pin) || vc.LEGACY_PIN_SPEC;
    if (!vc.normalizePin(pin, spec)) throw vaultError("bad-pin", vc.pinRule(spec));
    const kek = await vc.derivePinKey(pin, device.secret, Buffer.from(entry.salt, "base64"), entry.kdf || this.header.lock.kdf, spec);
    try {
      return vc.unseal(kek, entry.key, aadDevice(this.keyId, device.id));
    } catch {
      throw vaultError("wrong-pin", "Sai mã PIN.");
    } finally {
      vc.wipe(kek);
    }
  }

  /** Turns the lock on (empty or plain vault). Returns the recovery code (shown once). spec: the PIN's kind (none: read from the PIN). */
  async enableLock(pin, device, spec = null) {
    if (this.hasLock) throw vaultError("already-locked", "Kho đã có khoá.");
    const pinSpec = vc.sanitizePinSpec(spec) || vc.pinSpecOf(pin);
    if (!vc.normalizePin(pin, pinSpec)) throw vaultError("bad-pin", vc.pinRule(pinSpec));
    const folders = await this.readFolders();
    const mk = vc.randomKey();
    const recoveryCode = vc.generateRecoveryCode();
    const header = { ...this.header, lock: { kdf: { alg: "scrypt", ...vc.SCRYPT_PARAMS_STRONG }, devices: [], recovery: null } };
    header.lock.devices = [await this._deviceEntry(mk, pin, device, header, pinSpec)];
    header.lock.recovery = this._recoveryEntry(mk, recoveryCode, header);
    await this._saveHeader(header);
    this._setMasterKey(mk);
    await this.writeFolders(folders); // plain -> sealed
    return { recoveryCode };
  }

  async unlockWithPin(pin, device) {
    this._setMasterKey(await this.unwrapWithPin(pin, device));
  }

  /** Second step of a two-step unlock: the key unwrapped earlier by the PIN, once the code checked out. */
  unlockWithKey(mk) {
    this._setMasterKey(mk);
  }

  /** Checks a PIN without changing the lock state. Throws wrong-pin / no-device-pin. */
  async verifyPin(pin, device) {
    vc.wipe(await this.unwrapWithPin(pin, device));
    return true;
  }

  async unlockWithRecovery(code) {
    if (!this.hasLock) throw vaultError("no-lock", "Kho này không có khoá.");
    const bytes = vc.parseRecoveryCode(code);
    if (!bytes) throw vaultError("bad-recovery", "Mã khôi phục phải gồm 32 ký tự.");
    const recovery = this.header.lock.recovery;
    const kek = vc.deriveRecoveryKey(bytes, Buffer.from(recovery.salt, "base64"));
    try {
      this._setMasterKey(vc.unseal(kek, recovery.key, aadRecovery(this.keyId)));
    } catch {
      throw vaultError("wrong-recovery", "Sai mã khôi phục.");
    } finally {
      vc.wipe(kek);
    }
  }

  /**
   * Sets (or replaces) this device's PIN. Needs the vault unlocked, or mk (a key just unwrapped by the old PIN).
   * spec: the PIN's kind; default: the kind this device has now (a device without a PIN: read from the PIN).
   */
  async setDevicePin(pin, device, spec = null, mk = null) {
    if (!mk) this.requireUnlocked();
    if (!this.hasLock) throw vaultError("no-lock", "Kho này không có khoá.");
    const kind = spec || (this.hasDevicePin(device.id) ? this.pinSpecFor(device.id) : vc.pinSpecOf(pin));
    const entry = await this._deviceEntry(mk || this.mk, pin, device, this.header, kind);
    const others = this.header.lock.devices.filter((d) => d.id !== device.id);
    const header = { ...this.header, lock: { ...this.header.lock, devices: [entry, ...others].slice(0, MAX_DEVICES) } };
    await this._saveHeader(header);
  }

  /** spec: the new PIN's kind (4/6/8 digits or a password); default: the kind it has now. */
  async changePin(oldPin, newPin, device, spec = null) {
    const nextSpec = vc.sanitizePinSpec(spec) || this.pinSpecFor(device.id);
    if (!vc.normalizePin(newPin, nextSpec)) throw vaultError("bad-pin", vc.pinRule(nextSpec, { fresh: true }));
    const mk = await this.unwrapWithPin(oldPin, device);
    try {
      await this.setDevicePin(newPin, device, nextSpec, mk);
    } finally {
      vc.wipe(mk);
    }
  }

  /** The secret of the mã một lần, opened with mk (default: the key in memory). The caller wipes it. */
  openTotp(mk = this.mk) {
    if (!this.hasTotp) throw vaultError("no-totp", "Kho chưa bật mã một lần.");
    if (!mk) throw vaultError("locked", "Kho riêng đang khoá.");
    const key = vc.deriveTotpKey(mk, this.keyId);
    try {
      return vc.unseal(key, this.header.lock.totp.key, aadTotp(this.keyId));
    } finally {
      vc.wipe(key);
    }
  }

  /** Turns the mã một lần on (or moves it to a new phone): the secret sealed with the master key. Needs the keys. */
  async setTotp(secret) {
    if (!this.hasLock) throw vaultError("no-lock", "Kho này không có khoá.");
    this.requireKey();
    const key = vc.deriveTotpKey(this.mk, this.keyId);
    let totp;
    try {
      totp = { key: vc.seal(key, secret, aadTotp(this.keyId)), createdAt: new Date().toISOString() };
    } finally {
      vc.wipe(key);
    }
    await this._saveHeader({ ...this.header, lock: { ...this.header.lock, totp } });
  }

  async clearTotp() {
    if (!this.hasTotp) return;
    const { totp, ...rest } = this.header.lock;
    await this._saveHeader({ ...this.header, lock: rest });
  }

  /** New recovery code; the old one stops working. Needs the vault unlocked. */
  async newRecoveryCode() {
    this.requireUnlocked();
    if (!this.hasLock) throw vaultError("no-lock", "Kho này không có khoá.");
    const recoveryCode = vc.generateRecoveryCode();
    await this._saveHeader({ ...this.header, lock: { ...this.header.lock, recovery: this._recoveryEntry(this.mk, recoveryCode, this.header) } });
    return recoveryCode;
  }

  /** Removes the lock once no item is encrypted any more (after a decrypt-all job). folders: from every drive. */
  async removeLock(folders = null) {
    this.requireUnlocked();
    if (!this.hasLock) return;
    const items = await this.listItems();
    if (items.some((item) => item.encrypted || item.broken)) throw vaultError("still-encrypted", "Vẫn còn video đang được mã hoá trong Kho.");
    if (!folders) folders = await this.readFolders();
    await this._saveHeader({ ...this.header, lock: null });
    await this.writeFolders(folders); // sealed -> plain
    this.lock();
  }

  // -- paths ---------------------------------------------------------------------------------------------

  itemsDir() {
    return path.join(this.dir, ITEMS_DIR);
  }

  itemDir(id) {
    if (!ITEM_ID_RE.test(String(id))) throw vaultError("bad-item", "Mã video không hợp lệ.");
    return path.join(this.dir, ITEMS_DIR, id);
  }

  tmpDir() {
    return path.join(this.liveDir, TMP_DIR);
  }

  /** Where swapItem parks the old folder: always inside the vault folder (the same as tmpDir but on iCloud). */
  swapDir() {
    return path.join(this.dir, TMP_DIR);
  }

  /** A fresh staging folder under .tmp. */
  async stageDir(name) {
    const dir = path.join(this.tmpDir(), name);
    await rmRetry(dir);
    await fsp.mkdir(dir, { recursive: true });
    return dir;
  }

  async commitStaged(stagedDir, id) {
    const target = this.itemDir(id);
    if (await exists(target)) throw vaultError("exists", "Video đã tồn tại trong Kho.");
    await fsp.mkdir(this.itemsDir(), { recursive: true });
    await renameRetry(stagedDir, target);
  }

  /** Replaces items/<id> with newDir: old -> .tmp/<id>.old, new -> items/<id>, then drop old. */
  async swapItem(id, newDir) {
    const target = this.itemDir(id);
    const old = path.join(this.swapDir(), `${id}.old`);
    await rmRetry(old);
    await fsp.mkdir(this.swapDir(), { recursive: true });
    await renameRetry(target, old);
    try {
      await renameRetry(newDir, target);
    } catch (error) {
      await renameRetry(old, target).catch(() => {});
      throw error;
    }
    await rmRetry(old).catch(() => {});
  }

  // -- item files ---------------------------------------------------------------------------------------

  fileKeyOf(meta) {
    if (!meta.encrypted) return null;
    if (!meta.fileKey) throw vaultError("corrupt", "Thông tin video bị hỏng.");
    return Buffer.from(meta.fileKey, "base64");
  }

  async readMeta(id, dir = this.itemDir(id)) {
    const encryptedFile = path.join(dir, "meta.vsm");
    let meta;
    if (await exists(encryptedFile)) {
      if (!this.metaKey) throw vaultError("locked", "Kho riêng đang khoá.");
      const blob = await fsp.readFile(encryptedFile);
      meta = JSON.parse(vc.decryptBlob(this.metaKey, blob, `meta:${id}`).toString("utf8"));
    } else {
      if (!(await exists(dir))) throw vaultError("not-found", "Video này không còn trong Kho.");
      try {
        meta = JSON.parse(await fsp.readFile(path.join(dir, "meta.json"), "utf8"));
      } catch {
        throw vaultError("corrupt", "Thông tin video bị hỏng hoặc bị thiếu.");
      }
    }
    if (!meta || meta.id !== id) throw vaultError("corrupt", "Thông tin video bị hỏng.");
    return meta;
  }

  async writeMeta(meta, dir = this.itemDir(meta.id)) {
    if (meta.encrypted) {
      if (!this.metaKey) throw vaultError("locked", "Kho riêng đang khoá.");
      await writeFileAtomic(path.join(dir, "meta.vsm"), vc.encryptBlob(this.metaKey, Buffer.from(JSON.stringify(meta), "utf8"), `meta:${meta.id}`));
      await fsp.unlink(path.join(dir, "meta.json")).catch(() => {});
    } else {
      await writeFileAtomic(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2));
      await fsp.unlink(path.join(dir, "meta.vsm")).catch(() => {});
    }
  }

  /** Writes a small item file (thumbnail, subtitle): encrypted with the file key, or plain. */
  async writeItemBlob(dir, fileName, buffer, { fileKey = null, aad = "" } = {}) {
    await writeFileAtomic(path.join(dir, fileName), fileKey ? vc.encryptBlob(fileKey, buffer, aad) : buffer);
  }

  async readItemBlob(meta, fileName, aad, dir = this.itemDir(meta.id)) {
    const buffer = await fsp.readFile(path.join(dir, fileName));
    return meta.encrypted ? vc.decryptBlob(this.fileKeyOf(meta), buffer, aad) : buffer;
  }

  static publicItem(meta) {
    return {
      id: meta.id,
      title: meta.title,
      originalName: meta.originalName,
      ext: meta.ext,
      size: meta.size,
      duration: meta.duration || 0,
      width: meta.width || 0,
      height: meta.height || 0,
      videoCodec: meta.videoCodec || "",
      addedAt: meta.addedAt,
      group: meta.group || "",
      format: meta.format || "keep",
      encrypted: Boolean(meta.encrypted),
      hasThumb: Boolean(meta.thumb),
      thumbAt: meta.thumbAt || 0,
      previewSec: (meta.preview && meta.preview.sec) || 0,
      previewAt: (meta.preview && meta.preview.at) || 0,
      subtitles: (meta.subtitles || []).map((s, index) => ({ index, name: s.name, ext: s.ext })),
      // "Có phụ đề sẵn" (thẻ Sub): set by hand (subtitles burnt into the picture), or at import for subtitle tracks
      // inside the file that could not be kept as separate files. Subtitle files show the tag on their own.
      subMark: Boolean(meta.subMark),
      resume: meta.resume || null,
      watched: Boolean(meta.watched),
      quick: meta.quick || "",
      tenBit: Boolean(meta.tenBit),
      media: meta.media || null,
      encode: meta.encode || null,
      source: meta.source ? { size: meta.source.size || 0, videoCodec: meta.source.videoCodec || "" } : null,
      // Hashed page / media keys of a download (download-dups.js): duplicate check in the download dialog.
      srcKeys: meta.srcKeys && typeof meta.srcKeys === "object" ? { page: String(meta.srcKeys.page || ""), media: String(meta.srcKeys.media || "") } : null,
      // Holes in the video (media-gaps.js), from the import or "Quét lại Kho".
      gaps: meta.gaps && typeof meta.gaps === "object" ? cleanGaps(meta.gaps) : null
    };
  }

  /** Every item, newest first. Broken items are listed with broken: true. Needs the vault unlocked. */
  /** forJobs: the job runner during a screens-only lock (needs the keys, not unlocked screens). */
  async listItems({ forJobs = false } = {}) {
    if (forJobs) this.requireKey();
    else this.requireUnlocked();
    let entries = [];
    try {
      entries = await fsp.readdir(this.itemsDir(), { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    const items = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !ITEM_ID_RE.test(entry.name)) continue;
      try {
        items.push(Vault.publicItem(await this.readMeta(entry.name)));
      } catch (error) {
        if (error.code === "locked") throw error;
        items.push({ id: entry.name, broken: true, error: error.code || "corrupt", title: "", encrypted: false, size: 0 });
      }
    }
    items.sort((a, b) => String(b.addedAt || "").localeCompare(String(a.addedAt || "")));
    return items;
  }

  /** { reader, meta } for the video of an item. The caller closes the reader. */
  async openVideo(id) {
    const meta = await this.readMeta(id);
    const file = path.join(this.itemDir(id), meta.video);
    const reader = meta.encrypted ? await vc.EncryptedFileReader.open(file, this.fileKeyOf(meta)) : await vc.PlainFileReader.open(file);
    return { reader, meta };
  }

  async readThumb(id) {
    const meta = await this.readMeta(id);
    if (!meta.thumb) return null;
    return this.readItemBlob(meta, meta.thumb, `thumb:${id}`);
  }

  /** Replaces the cover picture with JPEG bytes (encrypted with the item's file key when the item is). */
  async setThumb(id, jpeg) {
    if (!Buffer.isBuffer(jpeg) || jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) {
      throw vaultError("bad-image", "Ảnh bìa không hợp lệ.");
    }
    if (jpeg.length > MAX_THUMB_BYTES) throw vaultError("bad-image", "Ảnh bìa quá lớn.");
    const meta = await this.readMeta(id);
    const dir = this.itemDir(id);
    const name = meta.encrypted ? "thumb.vsb" : "thumb.jpg";
    await this.writeItemBlob(dir, name, jpeg, { fileKey: this.fileKeyOf(meta), aad: `thumb:${id}` });
    if (meta.thumb && meta.thumb !== name) await fsp.unlink(path.join(dir, meta.thumb)).catch(() => {});
    const next = { ...meta, thumb: name, thumbAt: Date.now() };
    await this.writeMeta(next);
    return Vault.publicItem(next);
  }

  /** The hover preview clip (MP4 bytes) or null. */
  async readPreview(id) {
    const meta = await this.readMeta(id);
    if (!meta.preview || !meta.preview.file) return null;
    return this.readItemBlob(meta, meta.preview.file, `preview:${id}`);
  }

  /** Stores the hover preview clip (encrypted with the item's file key when the item is). */
  async setPreview(id, mp4, sec) {
    if (!Buffer.isBuffer(mp4) || mp4.length < 16 || mp4.length > MAX_PREVIEW_BYTES) throw vaultError("bad-preview", "Video xem trước không hợp lệ.");
    const meta = await this.readMeta(id);
    const dir = this.itemDir(id);
    const name = meta.encrypted ? "preview.vsb" : "preview.mp4";
    await this.writeItemBlob(dir, name, mp4, { fileKey: this.fileKeyOf(meta), aad: `preview:${id}` });
    if (meta.preview && meta.preview.file && meta.preview.file !== name) await fsp.unlink(path.join(dir, meta.preview.file)).catch(() => {});
    const next = { ...meta, preview: { file: name, sec: Number(sec) || 0, at: Date.now() } };
    await this.writeMeta(next);
    return Vault.publicItem(next);
  }

  async readSubtitle(id, index) {
    const meta = await this.readMeta(id);
    const sub = (meta.subtitles || [])[Number(index)];
    if (!sub) throw vaultError("no-subtitle", "Không có phụ đề này.");
    return { buffer: await this.readItemBlob(meta, sub.file, `sub:${id}:${Number(index)}`), name: sub.name, ext: sub.ext };
  }

  /**
   * Replaces the subtitle list of an item ("Phụ đề…" on a video already in the vault). list, in the new order:
   * { keep: <old index> } or { buffer, name, ext } for a new one. The encryption binds each file to its place in
   * the list (aad sub:<id>:<index>), so a kept subtitle that changes place is written again. New files never
   * overwrite one the old list still uses: the meta is the switch, and old files go only after it is written.
   */
  async setSubtitles(id, list) {
    if (!Array.isArray(list)) throw vaultError("bad-subtitle", "Danh sách phụ đề không hợp lệ.");
    if (list.length > MAX_SUBTITLES) throw vaultError("too-many", `Mỗi video giữ tối đa ${MAX_SUBTITLES} phụ đề.`);
    const meta = await this.readMeta(id);
    const dir = this.itemDir(id);
    const fileKey = this.fileKeyOf(meta);
    const old = meta.subtitles || [];
    const stem = path.basename(meta.video || "video", meta.ext || "");
    const oldFiles = new Set(old.map((sub) => sub.file));
    const next = [];
    const written = [];
    try {
      for (const [index, entry] of list.entries()) {
        if (entry && Number.isInteger(entry.keep)) {
          const sub = old[entry.keep];
          if (!sub) throw vaultError("no-subtitle", "Không có phụ đề này.");
          if (entry.keep === index) {
            next.push({ file: sub.file, name: sub.name, ext: sub.ext });
            continue;
          }
          const buffer = await this.readItemBlob(meta, sub.file, `sub:${id}:${entry.keep}`);
          next.push({ buffer, name: sub.name, ext: sub.ext });
          continue;
        }
        const ext = String((entry && entry.ext) || "").toLowerCase();
        const buffer = entry && entry.buffer;
        if (!SUBTITLE_EXTS.has(ext) || !Buffer.isBuffer(buffer) || !buffer.length) throw vaultError("bad-subtitle", "File phụ đề không hợp lệ.");
        if (buffer.length > MAX_SUBTITLE_BYTES) throw vaultError("too-large", "File phụ đề quá lớn (tối đa 20 MB).");
        const name = String(entry.name || `${stem}${ext}`).normalize("NFC").replace(/[\u0000-\u001f]/g, "").slice(0, 200);
        next.push({ buffer, name, ext });
      }
      const taken = new Set(next.filter((sub) => !sub.buffer).map((sub) => sub.file));
      for (const [index, sub] of next.entries()) {
        if (!sub.buffer) continue;
        let file = meta.encrypted ? `sub-${index}.vsb` : index === 0 ? `${stem}${sub.ext}` : `${stem}.${index + 1}${sub.ext}`;
        if (oldFiles.has(file) || taken.has(file)) {
          const tag = crypto.randomBytes(3).toString("hex");
          file = meta.encrypted ? `sub-${index}-${tag}.vsb` : `${stem}.${index + 1}-${tag}${sub.ext}`;
        }
        await this.writeItemBlob(dir, file, sub.buffer, { fileKey, aad: `sub:${id}:${index}` });
        written.push(file);
        taken.add(file);
        next[index] = { file, name: sub.name, ext: sub.ext };
      }
      const updated = { ...meta, subtitles: next };
      await this.writeMeta(updated);
      const keep = new Set(next.map((sub) => sub.file));
      for (const file of oldFiles) if (!keep.has(file)) await fsp.unlink(path.join(dir, file)).catch(() => {});
      return Vault.publicItem(updated);
    } catch (error) {
      for (const file of written) await fsp.unlink(path.join(dir, file)).catch(() => {});
      throw error;
    }
  }

  // -- folders ------------------------------------------------------------------------------------------

  async readFolders() {
    this.requireUnlocked();
    const sealed = path.join(this.dir, FOLDERS_SEALED);
    const plain = path.join(this.dir, FOLDERS_PLAIN);
    try {
      if (await exists(sealed)) {
        if (!this.metaKey) return {}; // lock removed but the file was not rewritten (crash): automatic look
        return JSON.parse(vc.decryptBlob(this.metaKey, await fsp.readFile(sealed), `folders:${this.keyId}`).toString("utf8")) || {};
      }
      if (await exists(plain)) return JSON.parse(await fsp.readFile(plain, "utf8")) || {};
    } catch (error) {
      if (error.code === "locked") throw error;
      return {}; // unreadable: folders keep their automatic look
    }
    return {};
  }

  /** keepEmpty: write {} instead of deleting the file (several drives: the newest file wins, so a drive that was
   *  away does not bring back folders that were removed meanwhile). */
  async writeFolders(folders, { keepEmpty = false } = {}) {
    this.requireUnlocked();
    const clean = {};
    for (const [name, record] of Object.entries(folders || {})) if (name && record && typeof record === "object") clean[name] = record;
    const sealed = path.join(this.dir, FOLDERS_SEALED);
    const plain = path.join(this.dir, FOLDERS_PLAIN);
    if (!Object.keys(clean).length && !keepEmpty) {
      await fsp.unlink(sealed).catch(() => {});
      await fsp.unlink(plain).catch(() => {});
    } else if (this.hasLock) {
      await writeFileAtomic(sealed, vc.encryptBlob(this.metaKey, Buffer.from(JSON.stringify(clean), "utf8"), `folders:${this.keyId}`));
      await fsp.unlink(plain).catch(() => {});
    } else {
      await writeFileAtomic(plain, JSON.stringify(clean));
      await fsp.unlink(sealed).catch(() => {});
    }
    return clean;
  }

  /** Title / resume position / watched / group / subMark (thẻ Sub set by hand). */
  async updateMeta(id, patch = {}) {
    const meta = await this.readMeta(id);
    const next = { ...meta };
    if (typeof patch.title === "string" && patch.title.trim()) next.title = patch.title.trim().slice(0, 200);
    if (patch.resume === null) next.resume = null;
    else if (patch.resume && Number.isFinite(Number(patch.resume.position))) {
      next.resume = { position: Math.max(0, Number(patch.resume.position)), updatedAt: new Date().toISOString() };
    }
    if (typeof patch.watched === "boolean") next.watched = patch.watched;
    if (typeof patch.subMark === "boolean") {
      if (patch.subMark) next.subMark = true;
      else delete next.subMark;
    }
    if (typeof patch.group === "string") next.group = patch.group.trim().slice(0, 200);
    // What "Quét lại Kho" found about holes in the video (media-gaps.js): numbers only.
    if (patch.gaps === null) delete next.gaps;
    else if (patch.gaps && typeof patch.gaps === "object") next.gaps = cleanGaps(patch.gaps);
    // Plain vaults keep the file name in step with the title.
    if (!next.encrypted && next.title !== meta.title) {
      const dir = this.itemDir(id);
      const stem = safeFileStem(next.title);
      const videoName = `${stem}${meta.ext}`;
      if (videoName !== meta.video) {
        await renameRetry(path.join(dir, meta.video), path.join(dir, videoName));
        next.video = videoName;
        next.subtitles = [];
        for (const [index, sub] of (meta.subtitles || []).entries()) {
          const subName = index === 0 ? `${stem}${sub.ext}` : `${stem}.${index + 1}${sub.ext}`;
          await renameRetry(path.join(dir, sub.file), path.join(dir, subName)).catch(() => {});
          next.subtitles.push({ ...sub, file: subName });
        }
      }
    }
    await this.writeMeta(next);
    return Vault.publicItem(next);
  }

  async deleteItem(id) {
    await rmRetry(this.itemDir(id));
  }

  /** Item count, bytes and the largest file, read from the disk without decrypting anything. */
  async stats() {
    let entries = [];
    try {
      entries = await fsp.readdir(this.itemsDir(), { withFileTypes: true });
    } catch {
      return { count: 0, bytes: 0, largest: 0 };
    }
    let count = 0;
    let bytes = 0;
    let largest = 0;
    let plain = 0; // items not encrypted (meta.json): readable without the PIN
    for (const entry of entries) {
      if (!entry.isDirectory() || !ITEM_ID_RE.test(entry.name)) continue;
      count += 1;
      if (await exists(path.join(this.itemsDir(), entry.name, "meta.json"))) plain += 1;
      const sub = await dirStats(path.join(this.itemsDir(), entry.name));
      bytes += sub.bytes;
      largest = Math.max(largest, sub.largest);
    }
    return { count, bytes, largest, plain };
  }

  /** Recovers interrupted item swaps, then empties .tmp (and, on iCloud, the vault folder's own .tmp). */
  async cleanupTemp() {
    const tmp = this.tmpDir();
    const swap = this.swapDir();
    const split = swap !== tmp;
    let entries = [];
    let swapped = [];
    try {
      entries = await fsp.readdir(tmp, { withFileTypes: true });
    } catch {}
    if (split) {
      try {
        swapped = await fsp.readdir(swap, { withFileTypes: true });
      } catch {}
    } else swapped = entries;
    if (!entries.length && !swapped.length) {
      if (split) await fsp.rmdir(swap).catch(() => {});
      return;
    }
    // What could not be put back stays in .tmp for the next open: never deleted with the rest (QA-03, 16/12: a
    // failed rename used to be followed by deleting the only copy).
    const keep = new Set();
    const keepSwap = new Set();
    for (const entry of swapped) {
      const match = /^([0-9a-f]{32})\.old$/.exec(entry.name);
      if (!match || !entry.isDirectory()) continue;
      const id = match[1];
      const target = this.itemDir(id);
      if (await exists(target)) continue;
      const fresh = path.join(tmp, `${id}.new`);
      const freshDone = (await exists(path.join(fresh, "meta.json"))) || (await exists(path.join(fresh, "meta.vsm")));
      try {
        await renameRetry(freshDone ? fresh : path.join(swap, entry.name), target);
      } catch {
        keepSwap.add(entry.name);
        keep.add(`${id}.new`);
      }
    }
    if (split) {
      if (!keepSwap.size) await rmRetry(swap).catch(() => {});
      else for (const entry of swapped) if (!keepSwap.has(entry.name)) await rmRetry(path.join(swap, entry.name)).catch(() => {});
    } else for (const name of keepSwap) keep.add(name);
    // An import that renamed the original in and stopped before its commit: the original goes back where it was
    // (next to it under another name when that place is taken now).
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      let journal = null;
      try {
        journal = JSON.parse(await fsp.readFile(path.join(tmp, entry.name, ORIGIN_FILE), "utf8"));
      } catch {
        continue;
      }
      const moved = path.join(tmp, entry.name, path.basename(String((journal && journal.file) || "")));
      if (!journal || !journal.from || !path.isAbsolute(journal.from) || !(await exists(moved))) continue;
      try {
        await fsp.mkdir(path.dirname(journal.from), { recursive: true });
        let back = journal.from;
        const ext = path.extname(back);
        for (let n = 2; (await exists(back)) && n < 100; n += 1) back = `${journal.from.slice(0, journal.from.length - ext.length)} (${n})${ext}`;
        if (await exists(back)) throw new Error("no free name");
        await renameRetry(moved, back);
      } catch {
        keep.add(entry.name);
      }
    }
    if (!keep.size) {
      await rmRetry(tmp).catch(() => {});
      return;
    }
    for (const entry of entries) if (!keep.has(entry.name)) await rmRetry(path.join(tmp, entry.name)).catch(() => {});
  }
}

// ---- folder inspection --------------------------------------------------------------------------------

/** What is in a folder, as far as choosing it for the vault goes. Never throws. */
async function canWriteIn(dir) {
  const probe = path.join(dir, `.visubly-write-test-${crypto.randomBytes(4).toString("hex")}`);
  try {
    await fsp.writeFile(probe, "");
    await fsp.unlink(probe);
    return true;
  } catch {
    return false;
  }
}

async function inspectFolder(dir) {
  const target = path.resolve(String(dir || ""));
  const info = { dir: target, exists: false, isDirectory: false, writable: false, empty: true, entries: 0, isVault: false, vault: null, error: null };
  let stat;
  try {
    stat = await fsp.stat(target);
  } catch (error) {
    if (error.code !== "ENOENT") info.error = error.code;
    // Not there yet (e.g. D:\ViSUBLY Vault from the drive picker): it can be created if its parent is writable.
    else info.writable = await canWriteIn(path.dirname(target));
    return info;
  }
  info.exists = true;
  info.isDirectory = stat.isDirectory();
  if (!info.isDirectory) return info;
  try {
    const entries = await fsp.readdir(target);
    const meaningful = entries.filter((name) => !IGNORABLE_ENTRIES.has(name.toLowerCase()));
    info.entries = meaningful.length;
    info.empty = meaningful.length === 0;
  } catch (error) {
    info.error = error.code;
  }
  if (isVaultFolderSync(target)) {
    info.isVault = true;
    try {
      const vault = await Vault.open(target);
      info.vault = { id: vault.id, keyId: vault.keyId, setId: vault.header.setId || null, hasLock: vault.hasLock, createdAt: vault.header.createdAt, ...(await vault.stats()) };
    } catch (error) {
      info.vault = { error: error.code || "broken" };
    }
  }
  const probe = path.join(target, `.visubly-write-test-${crypto.randomBytes(4).toString("hex")}`);
  try {
    await fsp.writeFile(probe, "");
    await fsp.unlink(probe);
    info.writable = true;
  } catch {}
  return info;
}

/**
 * The folder that will actually hold the vault when the user picks dir:
 *   a vault           -> open it
 *   empty / missing   -> create the vault there
 *   anything else     -> a "ViSUBLY Vault" subfolder (or an existing vault in it)
 */
async function resolveVaultFolder(dir) {
  const chosen = await inspectFolder(dir);
  if (chosen.isVault) return { dir: chosen.dir, kind: "existing", subfolder: false, inspection: chosen };
  if (!chosen.exists || (chosen.isDirectory && chosen.empty)) return { dir: chosen.dir, kind: "create", subfolder: false, inspection: chosen };
  if (!chosen.isDirectory) return { dir: chosen.dir, kind: "invalid", subfolder: false, inspection: chosen };
  for (let n = 1; n <= 20; n += 1) {
    const candidate = path.join(chosen.dir, n === 1 ? DEFAULT_SUBFOLDER : `${DEFAULT_SUBFOLDER} ${n}`);
    const info = await inspectFolder(candidate);
    if (info.isVault) return { dir: candidate, kind: "existing", subfolder: true, inspection: info, parent: chosen };
    if (!info.exists || (info.isDirectory && info.empty)) return { dir: candidate, kind: "create", subfolder: true, inspection: { ...info, writable: chosen.writable }, parent: chosen };
  }
  return { dir: chosen.dir, kind: "invalid", subfolder: false, inspection: chosen };
}

/** Deletes every vault file in dir (items, staging, header, journal, lock), then the folder if it is empty. */
async function removeVaultData(dir) {
  for (const name of [ITEMS_DIR, TMP_DIR, RESUME_DIR, MOVING_DIR, MOVE_JOURNAL, LOCK_FILE, FOLDERS_PLAIN, FOLDERS_SEALED, SET_DIR, HEADER_FILE, HEADER_BACKUP]) {
    await rmRetry(path.join(dir, name)).catch(() => {});
  }
  // Download staging: only when empty. A download still running there finishes, is refused by the moved vault
  // and lands in the download folder instead (main.js), so nothing is lost.
  for (const sub of [path.join(INCOMING_DIR, ".extracting_video_tmp"), INCOMING_DIR]) {
    await fsp.rmdir(path.join(dir, sub)).catch(() => {});
  }
  try {
    await fsp.rmdir(dir);
  } catch {}
}

/**
 * Called when a vault folder is opened. Handles a move that was interrupted (app crash, power cut):
 *   - the target already has this vault's header -> the move was committed; finish deleting the source and
 *     return { redirect: target } so the caller switches to it;
 *   - otherwise roll back: items renamed into target/.moving go back, copies are deleted.
 * Also finishes a committed move recorded in header.movedFrom.
 */
async function recoverMove(vault) {
  const journalPath = path.join(vault.dir, MOVE_JOURNAL);
  let journal = null;
  try {
    journal = JSON.parse(await fsp.readFile(journalPath, "utf8"));
  } catch {}
  if (journal && journal.target) {
    let targetHeader = null;
    try {
      targetHeader = await readHeader(journal.target);
    } catch {}
    if (targetHeader && targetHeader.id === vault.id) {
      await removeVaultData(vault.dir);
      return { redirect: path.resolve(journal.target) };
    }
    const moving = path.join(journal.target, MOVING_DIR, ITEMS_DIR);
    let ids = [];
    try {
      ids = (await fsp.readdir(moving)).filter((name) => ITEM_ID_RE.test(name));
    } catch {}
    for (const id of ids) {
      const back = vault.itemDir(id);
      if (await exists(back)) await rmRetry(path.join(moving, id)).catch(() => {});
      else await renameRetry(path.join(moving, id), back).catch(() => {});
    }
    await rmRetry(path.join(journal.target, MOVING_DIR)).catch(() => {});
    await fsp.unlink(journalPath).catch(() => {});
    return { rolledBack: true };
  }
  const movedFrom = vault.header.movedFrom && vault.header.movedFrom.dir;
  if (movedFrom) {
    try {
      const sourceHeader = await readHeader(movedFrom);
      if (sourceHeader.id === vault.id) await removeVaultData(movedFrom);
    } catch {}
    await vault._saveHeader({ ...vault.header, movedFrom: null });
    return { finishedMove: true };
  }
  return {};
}

module.exports = {
  HEADER_FILE,
  HEADER_BACKUP,
  FOLDERS_PLAIN,
  FOLDERS_SEALED,
  ITEMS_DIR,
  TMP_DIR,
  RESUME_DIR,
  MOVING_DIR,
  INCOMING_DIR,
  ORIGIN_FILE,
  MOVE_JOURNAL,
  SET_DIR,
  LOCK_FILE,
  FOLDERS_FILES: [FOLDERS_SEALED, FOLDERS_PLAIN],
  DEFAULT_SUBFOLDER,
  ITEM_ID_RE,
  Vault,
  readHeader,
  writeHeader,
  validHeader,
  keyIdOf,
  compareLock,
  sameLock,
  aadRecovery,
  isVaultFolderSync,
  inspectFolder,
  resolveVaultFolder,
  removeVaultData,
  recoverMove,
  freeSpace,
  sameVolume,
  dirStats,
  safeFileStem,
  videoMime,
  samePath,
  isInside,
  exists,
  renameRetry,
  rmRetry,
  writeFileAtomic
};
