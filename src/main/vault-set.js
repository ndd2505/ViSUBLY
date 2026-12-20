// Kho trên nhiều ổ (1.7.0): one vault folder per drive, shown and used as one Kho. VaultSet has the same API as
// Vault (vault-store.js), so vault-ipc, vault-jobs and the iPhone Remote work on it unchanged. No Electron:
// tested by scripts/test-vault-set.js.
//
//   primary   the drive at settings.vaultDir. It must be there to open the Kho; new videos go to it (GĐ 3 adds
//             the choice of drive). Any drive of the Kho can be the primary: they all share keyId / the master key.
//   members   every drive, primary included: { id, dir, vault, state }. A drive that is not there (unplugged,
//             letter changed, broken header) stays listed with vault = null; its videos are simply not listed.
//   lock      the same lock part on every drive. A PIN change while a drive is away is copied to it when it is
//             back (newest lockVersion wins, syncLock). Setting or removing the PIN needs every drive.
//   folders   folder names / covers: written to every drive; the newest file wins when a drive comes back.
//   copies    every drive keeps the other drives' headers in .set/, and this PC keeps them in userData too:
//             a reinstall still finds every drive, and a lost header is rebuilt from a copy.
//   known     the video list of each drive as last seen (vault-ipc keeps it sealed in userData): the videos of
//             a drive that is not here are still listed, faded (absentItems). refreshPresence() notices a
//             drive that comes back or goes away while the app runs.
//   escrow    own PC only: when <userData>/vault-admin.pub exists, the lock also holds the master key sealed
//             to that key (scripts/vault-admin.js recover). Never added on other PCs.
"use strict";

const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const vc = require("./vault-crypto");
const store = require("./vault-store");

const { vaultError } = vc;
const STAGE_NAME = /^([0-9a-f]{32})(\.new)?$/;
const MAX_MEMBERS = 8;
const MAX_ESCROW = 4;

// The owner-lock token of a drive that went away while this app held it (dir -> token): when it comes back the
// lock file on it is still ours, so it is taken back instead of being read as "open in another ViSUBLY".
const LOST_LOCKS = new Map();
const lostKey = (dir) => path.resolve(String(dir)).toLowerCase();
function adoptLostLock(vault) {
  const token = LOST_LOCKS.get(lostKey(vault.dir));
  if (token && !vault.lockToken) vault.lockToken = token;
}

const aadEscrow = (keyId, kid) => `visubly-vault:${keyId}:escrow:${kid}`;

/** "412 GB", "1,8 TB" (the screens' style, comma decimals). */
function formatGb(bytes) {
  const gb = Number(bytes || 0) / 1024 ** 3;
  if (gb >= 1000) return `${(gb / 1024).toFixed(1).replace(".", ",")} TB`;
  if (gb >= 10) return `${Math.round(gb)} GB`;
  return `${gb.toFixed(1).replace(".", ",")} GB`;
}

/** The part of a listed video kept for when its drive is away. */
function slimItem(it) {
  return {
    id: String(it.id),
    title: String(it.title || ""),
    group: String(it.group || ""),
    size: Number(it.size) || 0,
    duration: Number(it.duration) || 0,
    width: Number(it.width) || 0,
    height: Number(it.height) || 0,
    videoCodec: String(it.videoCodec || ""),
    format: String(it.format || "keep"),
    addedAt: it.addedAt || "",
    encrypted: Boolean(it.encrypted),
    watched: Boolean(it.watched),
    resume: it.resume || null,
    tenBit: Boolean(it.tenBit),
    quick: String(it.quick || ""),
    srcKeys: it.srcKeys || null
  };
}

function driveRoot(dir) {
  return path.parse(path.resolve(String(dir || ""))).root.toUpperCase();
}

async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

/** Header copies in a folder: [{ dir, savedAt, header }] (valid headers only). */
async function readCopies(dir) {
  let names = [];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!/^[0-9a-f]{32}\.json$/.test(name)) continue;
    const record = await readJson(path.join(dir, name));
    if (record && typeof record.dir === "string" && path.isAbsolute(record.dir) && store.validHeader(record.header)) out.push(record);
  }
  return out;
}

/** Every header copy kept on this PC (userData/vault-headers/<keyId>/<member id>.json). */
async function readLocalCopies(copiesDir) {
  if (!copiesDir) return [];
  let sets = [];
  try {
    sets = await fsp.readdir(copiesDir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of sets) if (/^[0-9a-f]{32}$/.test(name)) out.push(...(await readCopies(path.join(copiesDir, name))));
  return out;
}

const newestCopy = (records) => records.slice().sort((a, b) => String(b.savedAt || "").localeCompare(String(a.savedAt || "")))[0] || null;

/**
 * Opens dir; a folder that still has its videos (items/) but lost its header gets it back from a copy.
 * pick(records) chooses the copy that belongs there.
 */
async function openOrRepair(dir, copies, pick, log) {
  try {
    return await store.Vault.open(dir);
  } catch (error) {
    if (!["not-vault", "broken"].includes(error.code) || !fs.existsSync(path.join(dir, store.ITEMS_DIR))) throw error;
    const record = newestCopy(pick(copies));
    if (!record) throw error;
    await store.writeHeader(dir, record.header);
    if (log) log("warn", `vault header rebuilt from a copy (${dir})`);
    return store.Vault.open(dir);
  }
}

// In items/<id> of the old drive once the copy on the new drive is in place (a move between drives): { to }.
// That copy is the one to use; the old one is deleted when nothing reads it (or at the next open).
const MOVED_MARK = ".moved-to";
// A copy on its way to another drive: <new drive>/.tmp/<id>.mv (removed by cleanupTemp when a move was cut off).
const MOVE_STAGE = /^([0-9a-f]{32})\.mv$/;
const IN_USE_MS = 60 * 1000;

class VaultSet {
  /**
   * @param {object} o
   * @param {Array<object>} o.entries   [{ id, dir, vault, state, error, primary }], primary first
   * @param {string} [o.copiesDir]      userData/vault-headers
   * @param {() => (import("node:crypto").KeyObject|null)} [o.adminKey]  admin public key (own PC only)
   * @param {(level: string, message: string) => void} [o.log]
   * @param {(a: string, b: string) => Promise<boolean>} [o.sameDrive]  tests: temp folders all sit on one drive
   * @param {(dir: string) => boolean} [o.isFailing]  Windows says this disk is failing (GĐ4)
   */
  constructor({ entries, copiesDir = "", adminKey = null, log = null, sameDrive = null, isFailing = null }) {
    this.entries = entries;
    this.o = { copiesDir, adminKey, log, sameDrive, isFailing };
    this.itemMap = new Map(); // item id -> entry
    this.isVaultSet = true;
    this.readers = new Map(); // item id -> { open, at }: a video being played (a move deletes its old copy later)
    this.lastCleanup = { movedBytes: 0 };
    this.known = new Map(); // member id -> { at, count, bytes, items | null }: its list as last seen
    this.knownDirty = false;
  }

  /**
   * Opens the Kho whose primary drive is primaryDir. members: [{ id, dir }] remembered by this PC; the drives
   * listed in the primary's .set/ are added (new PC, reinstall). Only reads, except a header rebuilt from a copy:
   * the rest of the repairs (lock, folders, copies) wait for prepare(), after acquire().
   */
  static async open(primaryDir, { members = [], copiesDir = "", adminKey = null, log = null, sameDrive = null, isFailing = null } = {}) {
    const local = await readLocalCopies(copiesDir);
    const primary = await openOrRepair(path.resolve(primaryDir), local, (all) => all.filter((r) => store.samePath(r.dir, primaryDir)), log);
    const keyId = primary.keyId;
    const onDrive = await readCopies(path.join(primary.dir, store.SET_DIR));
    const copies = [...onDrive, ...local].filter((r) => store.keyIdOf(r.header) === keyId);
    const wanted = new Map();
    for (const m of members) if (m && /^[0-9a-f]{32}$/.test(String(m.id)) && typeof m.dir === "string" && path.isAbsolute(m.dir)) wanted.set(m.id, path.resolve(m.dir));
    for (const r of onDrive) if (store.keyIdOf(r.header) === keyId && !wanted.has(r.header.id)) wanted.set(r.header.id, path.resolve(r.dir));
    wanted.delete(primary.id);
    const entries = [{ id: primary.id, dir: primary.dir, vault: primary, state: "ready", error: null, primary: true }];
    for (const [id, dir] of [...wanted].slice(0, MAX_MEMBERS - 1)) {
      if (store.samePath(dir, primary.dir)) continue;
      entries.push(await VaultSet._openMember(id, dir, keyId, copies, log));
    }
    return new VaultSet({ entries, copiesDir, adminKey, log, sameDrive, isFailing });
  }

  static async _openMember(id, dir, keyId, copies, log) {
    const entry = { id, dir, vault: null, state: "missing", error: null, primary: false };
    if (!fs.existsSync(dir)) {
      entry.error = { code: "drive-missing", message: `Không thấy ổ ${driveRoot(dir)}` };
      return entry;
    }
    try {
      const vault = await openOrRepair(dir, copies, (all) => all.filter((r) => r.header.id === id), log);
      if (vault.keyId !== keyId || vault.id !== id) {
        entry.state = "foreign";
        entry.error = { code: "foreign", message: "Thư mục này giờ là một Kho khác." };
        return entry;
      }
      entry.vault = vault;
      entry.state = "ready";
    } catch (error) {
      entry.state = error.code === "not-vault" ? "missing" : "broken";
      entry.error = { code: error.code || "broken", message: error.message };
    }
    return entry;
  }

  // ---- who is where ---------------------------------------------------------------------------------------

  get primaryEntry() {
    return this.entries[0];
  }

  get primary() {
    return this.entries[0].vault;
  }

  /** Drives that are here and open. */
  present() {
    return this.entries.filter((e) => e.vault);
  }

  /** For the screens: every drive of the Kho. */
  get members() {
    return this.entries.map((e) => ({ id: e.id, dir: e.dir, root: driveRoot(e.dir), primary: Boolean(e.primary), present: Boolean(e.vault), state: e.state, error: e.error }));
  }

  /** What settings.vaultMembers keeps: the drives other than the primary. */
  memberList() {
    return this.entries.filter((e) => !e.primary).map((e) => ({ id: e.id, dir: e.dir }));
  }

  /** One folder per drive: same letter, or (for a drive that is here) the same volume. */
  async _sameDrive(dir, entry) {
    if (this.o.sameDrive) return this.o.sameDrive(dir, entry.dir);
    if (driveRoot(dir) === driveRoot(entry.dir)) return true;
    return Boolean(entry.vault) && store.sameVolume(dir, entry.dir);
  }

  _requireAll(message) {
    const away = this.entries.find((e) => !e.vault);
    if (away) throw vaultError("drive-missing", `${message} (không thấy ổ ${driveRoot(away.dir)}).`);
  }

  _entryByPath(p) {
    return this.present().find((e) => store.samePath(p, e.dir) || store.isInside(p, e.dir)) || null;
  }

  /** The drive holding item id, or null. */
  _find(id) {
    const known = this.itemMap.get(id);
    if (known && known.vault && fs.existsSync(known.vault.itemDir(id))) return known;
    for (const e of this.present()) {
      if (fs.existsSync(e.vault.itemDir(id))) {
        this.itemMap.set(id, e);
        return e;
      }
    }
    return null;
  }

  /** The drive holding item id; the primary when no drive has it (its errors, like not-found, are the right ones). */
  _of(id) {
    return this._find(id) || this.primaryEntry;
  }

  // ---- Vault API: identity and keys -----------------------------------------------------------------------

  get id() {
    return this.primary.keyId;
  }

  get keyId() {
    return this.primary.keyId;
  }

  get dir() {
    return this.primary.dir;
  }

  get header() {
    return this.primary.header;
  }

  get mk() {
    return this.primary.mk;
  }

  get metaKey() {
    return this.primary.metaKey;
  }

  get uiLocked() {
    return this.primary.uiLocked;
  }

  get hasLock() {
    return this.primary.hasLock;
  }

  get isLocked() {
    return this.primary.isLocked;
  }

  get hasKey() {
    return this.primary.hasKey;
  }

  requireKey() {
    this.primary.requireKey();
  }

  requireUnlocked() {
    this.primary.requireUnlocked();
  }

  hasDevicePin(deviceId) {
    return this.primary.hasDevicePin(deviceId);
  }

  pinSpecFor(deviceId) {
    return this.primary.pinSpecFor(deviceId);
  }

  get hasTotp() {
    return this.primary.hasTotp;
  }

  openTotp(mk) {
    return this.primary.openTotp(mk);
  }

  lockUi() {
    for (const e of this.present()) e.vault.lockUi();
  }

  lock() {
    for (const e of this.present()) e.vault.lock();
  }

  _setMasterKey(mk) {
    this.primary._setMasterKey(mk);
    this._shareKey();
  }

  /** The primary's keys to every other drive (each keeps and wipes its own copy). */
  _shareKey() {
    const p = this.primary;
    for (const e of this.present()) {
      if (e.vault === p) continue;
      if (p.mk) e.vault._setMasterKey(Buffer.from(p.mk));
      else e.vault.lock();
    }
  }

  async _saveHeader(header, opts) {
    await this.primary._saveHeader(header, opts);
    await this._spreadLock();
  }

  /** The primary's lock part to every other drive that is here. */
  async _spreadLock() {
    const source = this.primary.header;
    for (const e of this.present()) {
      if (e.vault === this.primary) continue;
      const h = e.vault.header;
      if (store.sameLock(h, source) && Number(h.lockVersion || 0) === Number(source.lockVersion || 0)) continue;
      await e.vault.adoptLock(source);
    }
    await this.writeCopies().catch((error) => this._log("warn", `header copies: ${error.message}`));
  }

  async unlockWithPin(pin, device) {
    await this.primary.unlockWithPin(pin, device);
    this._shareKey();
    await this.ensureEscrow().catch((error) => this._log("warn", `escrow: ${error.message}`));
  }

  /** First step of a two-step unlock (PIN, then the code): the master key, not yet given to the drives. */
  async unwrapWithPin(pin, device) {
    return this.primary.unwrapWithPin(pin, device);
  }

  async unlockWithKey(mk) {
    this._setMasterKey(mk);
    await this.ensureEscrow().catch((error) => this._log("warn", `escrow: ${error.message}`));
  }

  async verifyPin(pin, device) {
    return this.primary.verifyPin(pin, device);
  }

  async unlockWithRecovery(code) {
    await this.primary.unlockWithRecovery(code);
    this._shareKey();
    await this.ensureEscrow().catch((error) => this._log("warn", `escrow: ${error.message}`));
  }

  async setDevicePin(pin, device, spec = null, mk = null) {
    await this.primary.setDevicePin(pin, device, spec, mk);
    await this._spreadLock();
  }

  async changePin(oldPin, newPin, device, spec = null) {
    await this.primary.changePin(oldPin, newPin, device, spec);
    await this._spreadLock();
  }

  async setTotp(secret) {
    await this.primary.setTotp(secret);
    await this._spreadLock();
  }

  async clearTotp() {
    await this.primary.clearTotp();
    await this._spreadLock();
  }

  async newRecoveryCode() {
    const code = await this.primary.newRecoveryCode();
    await this._spreadLock();
    return code;
  }

  /** Same lock and master key on every drive, so every drive is needed. */
  async enableLock(pin, device, spec) {
    this._requireAll("Cần cắm đủ các ổ của Kho để đặt mã PIN");
    const folders = await this.readFolders();
    const result = await this.primary.enableLock(pin, device, spec);
    for (const e of this.present()) if (e.vault !== this.primary) await e.vault.adoptLock(this.primary.header);
    this._shareKey();
    await this.writeFolders(folders);
    await this.ensureEscrow().catch((error) => this._log("warn", `escrow: ${error.message}`));
    await this.writeCopies().catch(() => {});
    return result;
  }

  async removeLock() {
    if (!this.hasLock) return;
    this._requireAll("Cần cắm đủ các ổ của Kho để bỏ mã PIN");
    this.requireUnlocked();
    const items = await this.listItems();
    if (items.some((item) => item.encrypted || item.broken)) throw vaultError("still-encrypted", "Vẫn còn video đang được mã hoá trong Kho.");
    const folders = await this.readFolders();
    for (const e of this.present()) await e.vault.removeLock(folders);
    await this.writeCopies().catch(() => {});
  }

  /** Own PC only: the master key sealed to the admin key in the lock part, once per admin key. */
  async ensureEscrow() {
    const adminKey = this.o.adminKey ? this.o.adminKey() : null;
    const p = this.primary;
    if (!adminKey || !p.hasLock || !p.mk) return false;
    const kid = vc.escrowKid(adminKey);
    const lock = p.header.lock;
    if ((lock.escrow || []).some((e) => e && e.kid === kid)) return false;
    const entry = vc.escrowSeal(p.mk, adminKey, aadEscrow(p.keyId, kid));
    const escrow = [...(lock.escrow || []).filter((e) => e && e.kid !== kid), entry].slice(-MAX_ESCROW);
    await p._saveHeader({ ...p.header, lock: { ...lock, escrow } });
    await this._spreadLock();
    this._log("info", "admin escrow added to the vault lock");
    return true;
  }

  // ---- owner lock files --------------------------------------------------------------------------------------

  /** The primary must be free (throws in-use); a drive held by another ViSUBLY is left out. */
  async acquire(opts) {
    await this.primary.acquire(opts);
    for (const e of this.present()) {
      if (e.vault === this.primary) continue;
      try {
        adoptLostLock(e.vault);
        await e.vault.acquire(opts);
        LOST_LOCKS.delete(lostKey(e.dir));
      } catch (error) {
        e.vault = null;
        e.state = error.code === "in-use" ? "in-use" : "broken";
        e.error = { code: error.code || "failed", message: error.message };
      }
    }
  }

  async release() {
    for (const e of this.present()) await e.vault.release();
  }

  releaseSync() {
    for (const e of this.present()) e.vault.releaseSync();
  }

  /** After acquire(): same lock and folders on every drive, header copies up to date. */
  async prepare() {
    await this.syncLock();
    await this.syncFolders();
    await this.writeCopies();
  }

  /** Newest lock part wins (a PIN changed while a drive was away). */
  async syncLock() {
    const present = this.present();
    if (present.length < 2) return false;
    let newest = present[0];
    for (const e of present) if (store.compareLock(e.vault.header, newest.vault.header) > 0) newest = e;
    const source = newest.vault.header;
    let changed = false;
    for (const e of present) {
      if (e === newest) continue;
      const h = e.vault.header;
      if (store.sameLock(h, source) && Number(h.lockVersion || 0) === Number(source.lockVersion || 0)) continue;
      if (!source.lock && h.lock) {
        // Never drop the lock of a drive that still has encrypted videos (their key would be lost).
        const st = await e.vault.stats();
        if (st.count > (st.plain || 0)) {
          this._log("warn", `lock not copied: ${e.dir} still has encrypted videos`);
          continue;
        }
      }
      await e.vault.adoptLock(source);
      changed = true;
    }
    if (changed && newest.vault !== this.primary && this.primary.mk) this._shareKey();
    return changed;
  }

  /** The newest folder file (names, covers) to every drive: a byte copy, no key needed. */
  async syncFolders() {
    const present = this.present();
    if (present.length < 2) return;
    let best = null;
    for (const e of present) {
      for (const name of store.FOLDERS_FILES) {
        try {
          const st = await fsp.stat(path.join(e.dir, name));
          if (!best || st.mtimeMs > best.mtime) best = { e, name, mtime: st.mtimeMs };
        } catch {}
      }
    }
    if (!best) return;
    const data = await fsp.readFile(path.join(best.e.dir, best.name));
    for (const e of present) {
      if (e === best.e) continue;
      let same = false;
      try {
        same = (await fsp.readFile(path.join(e.dir, best.name))).equals(data);
      } catch {}
      if (!same) await store.writeFileAtomic(path.join(e.dir, best.name), data);
      for (const other of store.FOLDERS_FILES) if (other !== best.name) await fsp.unlink(path.join(e.dir, other)).catch(() => {});
    }
  }

  /** Every drive keeps the other drives' headers in .set/; this PC keeps all of them in userData. */
  async writeCopies() {
    const present = this.present();
    const savedAt = new Date().toISOString();
    const names = new Set(this.entries.map((e) => `${e.id}.json`));
    for (const e of present) {
      const setDir = path.join(e.dir, store.SET_DIR);
      let existing = [];
      try {
        existing = await fsp.readdir(setDir);
      } catch {}
      for (const name of existing) if (!names.has(name) || name === `${e.id}.json`) await fsp.rm(path.join(setDir, name), { force: true }).catch(() => {});
      const others = present.filter((o) => o !== e);
      if (!others.length) continue;
      await fsp.mkdir(setDir, { recursive: true });
      for (const o of others) await store.writeFileAtomic(path.join(setDir, `${o.id}.json`), JSON.stringify({ dir: o.dir, savedAt, header: o.vault.header }));
    }
    if (this.o.copiesDir) {
      const dir = path.join(this.o.copiesDir, this.id);
      await fsp.mkdir(dir, { recursive: true });
      let existing = [];
      try {
        existing = await fsp.readdir(dir);
      } catch {}
      for (const name of existing) if (!names.has(name)) await fsp.rm(path.join(dir, name), { force: true }).catch(() => {});
      for (const o of present) await store.writeFileAtomic(path.join(dir, `${o.id}.json`), JSON.stringify({ dir: o.dir, savedAt, header: o.vault.header }));
    }
  }

  // ---- adding / removing a drive -----------------------------------------------------------------------------

  /**
   * Adds a drive: dir is created as a vault with this Kho's setId and lock, or an existing drive of this Kho is
   * attached again. One folder per drive. The vault must be unlocked when it has a PIN (folders are sealed).
   * The caller checks the drive type (no USB, no FAT32, no network drive).
   */
  async addMember(dir) {
    const p = this.primary;
    if (p.hasLock && !p.mk) throw vaultError("locked", "Hãy mở khoá Kho trước.");
    const resolved = await store.resolveVaultFolder(path.resolve(String(dir || "")));
    if (resolved.kind === "invalid") throw vaultError("invalid", "Không dùng được thư mục này.");
    const found = resolved.kind === "existing" ? await store.readHeader(resolved.dir).catch(() => null) : null;
    if (resolved.kind === "existing" && !found) throw vaultError("broken", "Kho ở thư mục này bị hỏng hoặc được tạo bởi phiên bản ViSUBLY mới hơn.");
    if (found && store.keyIdOf(found) !== this.id) throw vaultError("other-vault", "Ổ này đã có một Kho khác. Hãy chọn thư mục khác.");
    // A drive of this Kho coming back (forgotten, or its letter changed): attached again in its old place.
    const back = found ? this.entries.find((e) => e.id === found.id) : null;
    if (back && back.vault) {
      if (store.samePath(back.dir, resolved.dir)) return { id: back.id, dir: back.dir, created: false };
      throw vaultError("duplicate", "Ổ này là bản chép của một ổ đang có trong Kho.");
    }
    if (!back && this.entries.length >= MAX_MEMBERS) throw vaultError("too-many", `Kho có tối đa ${MAX_MEMBERS} ổ.`);
    for (const e of this.entries) {
      if (e === back) continue;
      if (store.samePath(resolved.dir, e.dir) || store.isInside(resolved.dir, e.dir) || store.isInside(e.dir, resolved.dir)) {
        throw vaultError("nested", "Thư mục này trùng hoặc nằm trong một ổ của Kho.");
      }
      if (await this._sameDrive(resolved.dir, e)) throw vaultError("same-drive", `Ổ ${driveRoot(e.dir)} đã có Kho.`);
    }
    let vault;
    if (found) {
      vault = await store.Vault.open(resolved.dir);
    } else {
      if (!resolved.inspection.writable) throw vaultError("not-writable", "Không ghi được vào ổ này.");
      vault = await store.Vault.create(resolved.dir, { setId: this.id, lock: p.header.lock, lockVersion: p.header.lockVersion || 0, lockAt: p.header.lockAt || "" });
    }
    await vault.acquire();
    const entry = { id: vault.id, dir: vault.dir, vault, state: "ready", error: null, primary: false };
    if (back) this.entries.splice(this.entries.indexOf(back), 1, entry);
    else this.entries.push(entry);
    if (store.compareLock(vault.header, p.header) > 0) await this.syncLock();
    else if (!store.sameLock(vault.header, p.header) || Number(vault.header.lockVersion || 0) !== Number(p.header.lockVersion || 0)) await vault.adoptLock(p.header);
    if (p.mk) vault._setMasterKey(Buffer.from(p.mk));
    await this.syncFolders();
    await this.writeCopies();
    return { id: entry.id, dir: entry.dir, created: !found };
  }

  /**
   * Takes a drive out of the Kho. A drive that is here must be empty (its vault files are deleted); one that is
   * away is only forgotten with forget: true (its files stay on it).
   */
  async removeMember(id, { forget = false } = {}) {
    const index = this.entries.findIndex((e) => e.id === id);
    if (index < 0) return false;
    const e = this.entries[index];
    if (e.primary) throw vaultError("primary", "Không gỡ được Kho chính. Hãy đặt ổ khác làm Kho chính trước.");
    if (e.vault) {
      const st = await e.vault.stats();
      if (st.count > 0) throw vaultError("not-empty", "Ổ này còn video. Hãy chuyển các video sang ổ khác trước.");
      e.vault.lock();
      await e.vault.release();
      await store.removeVaultData(e.dir);
    } else if (!forget) {
      throw vaultError("drive-missing", `Không thấy ổ ${driveRoot(e.dir)}.`);
    }
    this.entries.splice(index, 1);
    for (const [itemId, owner] of this.itemMap) if (owner === e) this.itemMap.delete(itemId);
    await this.writeCopies();
    return true;
  }

  // ---- where new videos go (GĐ3: K2, bảng K / P) -------------------------------------------------------------

  /** Every drive with its free space (null when away or unreadable). */
  async drivesInfo() {
    const out = [];
    for (const e of this.entries) {
      let free = null;
      if (e.vault) {
        try {
          free = await store.freeSpace(e.dir);
        } catch {}
      }
      out.push({ id: e.id, dir: e.dir, root: driveRoot(e.dir), primary: Boolean(e.primary), present: Boolean(e.vault), failing: Boolean(e.vault && this._failing(e)), free });
    }
    return out;
  }

  /** GĐ4: Windows says the disk is failing (o.isFailing). Such a drive takes no new videos. */
  _failing(entry) {
    return Boolean(this.o.isFailing && this.o.isFailing(entry.dir));
  }

  /** The drive of this Kho on the same disk as p (a source file), or null. */
  async memberOnDriveOf(p) {
    for (const e of this.present()) if (await this._sameDrive(p, e)) return e;
    return null;
  }

  /**
   * Where a new video goes. rule "same": the Kho on the source's drive when there is one (no copy across drives),
   * else the Kho chính; rule "main": the Kho chính. A drive that is away, failing or short of need + reserve bytes
   * is passed over for the one with the most free space; reason says why (shown in the dialog / job details).
   * prefer: a drive picked before (download rules 1–2, a folder's drive), tried first. info: drivesInfo() read once
   * for many files; here: the drive of the source, when the caller knows it (memberOnDriveOf, cached per drive).
   * fallback "primary" (imports, bảng K): Kho chính next, then the roomiest; "roomiest" (downloads, bảng P): straight
   * to the drive with the most free space.
   * Returns { memberId, dir, reason, short } (short: no drive has room; the job will stop on disk-full).
   */
  async pickTarget({ source = "", need = 0, reserve = 0, rule = "same", prefer = "", info = null, here, fallback = "primary" } = {}) {
    if (!info) info = await this.drivesInfo();
    const byId = new Map(info.map((d) => [d.id, d]));
    const roomy = (d) => d && d.present && !d.failing && (!d.free || d.free.free >= need + reserve);
    const letter = (d) => d.root.slice(0, 2);
    const primary = info.find((d) => d.primary);
    let first = null;
    let why = "";
    if (prefer && byId.has(prefer)) first = byId.get(prefer);
    else if (rule === "same" && source) {
      const on = here !== undefined ? here : await this.memberOnDriveOf(source);
      first = (on && byId.get(on.id)) || primary;
    } else first = primary;
    if (roomy(first)) return { memberId: first.id, dir: first.dir, reason: "", short: false };
    if (!first.present) why = `Ổ ${letter(first)} không có mặt`;
    else if (first.failing) why = `Ổ ${letter(first)} đang báo sắp hỏng nên không nhận video mới`;
    else why = `Ổ ${letter(first)} không đủ chỗ (còn ${formatGb(first.free.free)})`;
    // Next: the Kho chính, then the drive with the most free space.
    if (fallback === "primary" && first !== primary && roomy(primary)) return { memberId: primary.id, dir: primary.dir, reason: `${why}: vào Kho chính ${letter(primary)}`, short: false };
    const best = info.filter(roomy).sort((a, b) => (b.free ? b.free.free : 0) - (a.free ? a.free.free : 0))[0];
    if (best) return { memberId: best.id, dir: best.dir, reason: `${why}: vào ổ ${letter(best)}, ổ còn nhiều chỗ nhất`, short: false };
    const last = first.present && !first.failing ? first : info.find((d) => d.present && !d.failing) || primary;
    return { memberId: last.id, dir: last.dir, reason: `${why}; không ổ nào của Kho còn đủ chỗ`, short: true };
  }

  /** The drive (member id) of a path inside this Kho, e.g. a download staged in <drive>/.incoming; "" if none. */
  memberIdOf(p) {
    const e = this._entryByPath(p);
    return e ? e.id : "";
  }

  /** The drive holding item id; "" when no drive here has it. */
  memberIdOfItem(id) {
    const e = this._find(id);
    return e ? e.id : "";
  }

  /**
   * Where a download into the Kho is staged (bảng P), decided when it starts: 1. it replaces a copy -> that copy's
   * drive (replaceItemId: a video in the Kho; replaceFile: an older download still in a drive's .incoming); 2. it goes
   * into a folder that has videos -> the drive holding most of them; 3. else the Kho chính. 4. That drive away,
   * failing or short of need + reserve -> the drive with the most free space, reason given.
   * Returns { memberId, dir, why, reason, short }: why = the rule used (job details), reason = why it moved.
   */
  async pickDownloadTarget({ replaceItemId = "", replaceFile = "", group = "", need = 0, reserve = 0 } = {}) {
    let prefer = "";
    let why = "";
    const old = replaceItemId ? this.memberIdOfItem(replaceItemId) : replaceFile ? this.memberIdOf(replaceFile) : "";
    if (old) {
      prefer = old;
      why = `Thay bản cũ: cùng ổ với bản cũ (${this.letterOf(old)})`;
    } else if (group && this.hasLock && !this.hasKey) {
      why = "Kho chính (Kho khoá nên chưa biết thư mục nằm ở ổ nào)";
    } else if (group) {
      const count = new Map();
      const items = await this.listItems().catch(() => []);
      for (const item of items) if (item.group === group && item.memberId) count.set(item.memberId, (count.get(item.memberId) || 0) + 1);
      let n = 0;
      for (const [id, c] of count) if (c > n && this.hasMember(id)) [prefer, n] = [id, c];
      if (prefer) why = count.size > 1 ? `Thư mục “${group}” có nhiều video nhất ở ổ ${this.letterOf(prefer)}` : `Thư mục “${group}” ở ổ ${this.letterOf(prefer)}`;
    }
    if (!prefer) {
      prefer = this.primaryEntry.id;
      why = why || "Kho chính";
    }
    const picked = await this.pickTarget({ prefer, need, reserve, fallback: "roomiest" });
    return { ...picked, why };
  }

  /** The folder of a drive that is here (throws drive-missing). */
  memberDir(memberId) {
    const e = memberId ? this.present().find((x) => x.id === memberId) : this.primaryEntry;
    if (!e || !e.vault) throw vaultError("drive-missing", "Không thấy ổ lưu của video này.");
    return e.dir;
  }

  hasMember(memberId) {
    return this.present().some((e) => e.id === memberId);
  }

  /** "E:" for a drive of this Kho. */
  letterOf(memberId) {
    const e = this.entries.find((x) => x.id === memberId);
    return e ? driveRoot(e.dir).slice(0, 2) : "";
  }

  // ---- Vault API: paths and items ----------------------------------------------------------------------------

  itemsDir() {
    return this.primary.itemsDir();
  }

  itemDir(id) {
    return this._of(id).vault.itemDir(id);
  }

  tmpDir() {
    return this.primary.tmpDir();
  }

  /** The folder of the drive holding item id (space checks); the primary for a new item. */
  dirOf(id) {
    return id ? this._of(id).dir : this.primary.dir;
  }

  contains(p) {
    return this.entries.some((e) => store.samePath(p, e.dir) || store.isInside(p, e.dir));
  }

  isIncoming(p) {
    return this.entries.some((e) => store.isInside(p, path.join(e.dir, store.INCOMING_DIR)));
  }

  /** <id> / <id>.new of an item: staged on that item's drive (renames stay on one volume). */
  async stageDir(name, memberId = "") {
    let entry = this.primaryEntry;
    if (memberId) {
      entry = this.present().find((e) => e.id === memberId);
      if (!entry) throw vaultError("drive-missing", "Không thấy ổ lưu của video này.");
    } else {
      const match = STAGE_NAME.exec(String(name));
      if (match) entry = this._find(match[1]) || entry;
    }
    return entry.vault.stageDir(name);
  }

  async commitStaged(stagedDir, id) {
    const entry = this._entryByPath(stagedDir) || this.primaryEntry;
    await entry.vault.commitStaged(stagedDir, id);
    this.itemMap.set(id, entry);
  }

  async swapItem(id, newDir) {
    return this._of(id).vault.swapItem(id, newDir);
  }

  fileKeyOf(meta) {
    return this.primary.fileKeyOf(meta);
  }

  async readMeta(id, dir) {
    const entry = dir ? this._entryByPath(dir) || this.primaryEntry : this._of(id);
    return entry.vault.readMeta(id, dir);
  }

  async writeMeta(meta, dir) {
    const entry = dir ? this._entryByPath(dir) || this.primaryEntry : this._of(meta.id);
    return entry.vault.writeMeta(meta, dir);
  }

  async writeItemBlob(dir, fileName, buffer, opts) {
    return (this._entryByPath(dir) || this.primaryEntry).vault.writeItemBlob(dir, fileName, buffer, opts);
  }

  async readItemBlob(meta, fileName, aad, dir) {
    const entry = dir ? this._entryByPath(dir) || this.primaryEntry : this._of(meta.id);
    return entry.vault.readItemBlob(meta, fileName, aad, dir);
  }

  /** Every item of every drive that is here, newest first; memberId says which drive. */
  async listItems(opts) {
    const byId = new Map();
    for (const e of this.present()) {
      const list = await e.vault.listItems(opts);
      this._remember(e, list);
      for (const item of list) {
        const known = byId.get(item.id);
        if (known) {
          // The same video on two drives (a move between drives): the new copy, else the readable one.
          const knownOld = this._isMovedCopy(this.itemMap.get(item.id), item.id);
          const thisOld = this._isMovedCopy(e, item.id);
          const better = (knownOld && !thisOld) || (knownOld === thisOld && known.broken && !item.broken);
          if (!better) continue;
        }
        byId.set(item.id, { ...item, memberId: e.id });
        this.itemMap.set(item.id, e);
      }
    }
    return [...byId.values()].sort((a, b) => String(b.addedAt || "").localeCompare(String(a.addedAt || "")));
  }

  /** A drive's list as it is now, kept for when the drive is away (no thumbnails or previews: they live on it). */
  _remember(e, list) {
    if (!fs.existsSync(e.dir)) return; // the drive went away while listing: keep the list it had
    const items = list.filter((it) => !it.broken && !this._isMovedCopy(e, it.id)).map(slimItem);
    const sig = JSON.stringify(items);
    const prev = this.known.get(e.id);
    if (prev && prev.sig === sig) return;
    this.known.set(e.id, { at: Date.now(), count: items.length, bytes: items.reduce((sum, it) => sum + (it.size || 0), 0), items, sig });
    this.knownDirty = true;
  }

  /** The videos of the drives that are not here, from their last list: shown faded, not playable (bảng M). */
  absentItems(listed = []) {
    const seen = new Set(listed.map((it) => it.id));
    const out = [];
    for (const e of this.entries) {
      if (e.vault) continue;
      const k = this.known.get(e.id);
      if (!k || !k.items) continue;
      for (const it of k.items) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        out.push({ ...it, memberId: e.id, absent: true, hasThumb: false, previewSec: 0 });
      }
    }
    return out;
  }

  /** What vault-ipc saves: the lists of the drives still in the Kho. */
  knownLists() {
    const ids = new Set(this.entries.map((e) => e.id));
    return [...this.known].filter(([id, k]) => ids.has(id) && k.items).map(([id, k]) => ({ id, at: k.at, count: k.count, bytes: k.bytes, items: k.items }));
  }

  /** Lists read back at open: items null while the Kho is locked (count and bytes only). */
  loadKnown(list) {
    for (const k of Array.isArray(list) ? list : []) {
      if (!k || !/^[0-9a-f]{32}$/.test(String(k.id)) || !this.entries.some((e) => e.id === k.id)) continue;
      const cur = this.known.get(k.id);
      if (cur && cur.items && !k.items) continue;
      const items = Array.isArray(k.items) ? k.items.filter((it) => it && store.ITEM_ID_RE.test(String(it.id))).map(slimItem) : null;
      this.known.set(k.id, { at: Number(k.at) || 0, count: Number(k.count) || 0, bytes: Number(k.bytes) || 0, items, sig: items ? JSON.stringify(items) : "" });
    }
  }

  /**
   * Drives that came back or went away since the last look, without a restart. A drive back is opened, locked
   * for this PC, given the master key and brought up to date (lock part, folders, header copies).
   */
  async refreshPresence(acquireOpts) {
    const back = [];
    const gone = [];
    let copies = null;
    for (const e of this.entries) {
      if (e.primary) continue;
      if (e.vault) {
        if (fs.existsSync(e.dir)) continue;
        if (e.vault.lockToken) LOST_LOCKS.set(lostKey(e.dir), e.vault.lockToken);
        try {
          e.vault.releaseSync();
        } catch {}
        e.vault = null;
        e.state = "missing";
        e.error = { code: "drive-missing", message: `Không thấy ổ ${driveRoot(e.dir)}` };
        for (const [id, entry] of this.itemMap) if (entry === e) this.itemMap.delete(id);
        gone.push(e.id);
        continue;
      }
      if (e.state !== "missing" || !fs.existsSync(e.dir)) continue;
      if (!copies) copies = [...(await readCopies(path.join(this.primary.dir, store.SET_DIR))), ...(await readLocalCopies(this.o.copiesDir))].filter((r) => store.keyIdOf(r.header) === this.keyId);
      const fresh = await VaultSet._openMember(e.id, e.dir, this.keyId, copies, this.o.log);
      if (!fresh.vault) {
        if (fresh.state !== "missing") Object.assign(e, { state: fresh.state, error: fresh.error });
        continue;
      }
      try {
        adoptLostLock(fresh.vault);
        await fresh.vault.acquire(acquireOpts);
        LOST_LOCKS.delete(lostKey(e.dir));
      } catch (error) {
        e.state = error.code === "in-use" ? "in-use" : "broken";
        e.error = { code: error.code || "failed", message: error.message };
        continue;
      }
      Object.assign(e, { vault: fresh.vault, state: "ready", error: null });
      back.push(e.id);
    }
    if (back.length) {
      this._shareKey();
      await this.syncLock().catch((error) => this._log("warn", `lock sync after a drive came back: ${error.message}`));
      await this.syncFolders().catch(() => {});
      await this.writeCopies().catch((error) => this._log("warn", `header copies: ${error.message}`));
      await this.resolveMoves().catch(() => {});
    }
    return { back, gone };
  }

  async openVideo(id) {
    const opened = await this._of(id).vault.openVideo(id);
    // Who reads what: a move between drives deletes the old copy only when nothing plays it.
    const use = this.readers.get(id) || { open: 0, at: 0 };
    use.open += 1;
    use.at = Date.now();
    this.readers.set(id, use);
    const close = opened.reader.close.bind(opened.reader);
    let closed = false;
    opened.reader.close = async () => {
      if (!closed) {
        closed = true;
        use.open = Math.max(0, use.open - 1);
        use.at = Date.now();
      }
      return close();
    };
    return opened;
  }

  /** A video of the Kho is being watched (a reader open, or read in the last ms): "Kiểm tra Kho" waits. */
  playingNow(ms = 15000) {
    const now = Date.now();
    for (const use of this.readers.values()) if (use.open > 0 || now - use.at < ms) return true;
    return false;
  }

  /** Per drive that is here: the other drives and this PC holding the same lock part (Kiểm tra Kho, bảng N). */
  async lockReport() {
    const local = await readLocalCopies(this.o.copiesDir);
    const present = this.present();
    return present.map((e) => ({
      id: e.id,
      sameAs: present.filter((o) => o !== e && store.sameLock(o.vault.header, e.vault.header)).map((o) => o.id),
      local: local.some((r) => r.header && r.header.id === e.id && store.sameLock(r.header, e.vault.header))
    }));
  }

  /** The video is being played, or was a moment ago. */
  inUse(id) {
    const use = this.readers.get(id);
    return Boolean(use && (use.open > 0 || Date.now() - use.at < (this.o.inUseMs ?? IN_USE_MS)));
  }

  // ---- moving videos between drives (GĐ4, bảng O) ----------------------------------------------------------

  _isMovedCopy(entry, id) {
    return Boolean(entry && entry.vault && fs.existsSync(path.join(entry.vault.itemDir(id), MOVED_MARK)));
  }

  /** The drive with this id, here and open; throws drive-missing otherwise. */
  entryOf(memberId) {
    const entry = this.present().find((e) => e.id === memberId);
    if (!entry) throw vaultError("drive-missing", `Không thấy ổ ${this.letterOf(memberId) || ""}`.trim());
    return entry;
  }

  /** Where a copy of item id is staged on the drive memberId (.tmp/<id>.mv, emptied first). */
  async moveStage(id, memberId) {
    return this.entryOf(memberId).vault.stageDir(`${id}.mv`);
  }

  /**
   * The copy staged on toId (checked) becomes the item: the old drive's folder is marked first, so a stop between the
   * two steps never leaves two copies that both look current. Returns the old drive's entry.
   */
  async commitMove(id, staged, toId) {
    const from = this._find(id);
    const to = this.entryOf(toId);
    if (!from) throw vaultError("not-found", "Không thấy video trong Kho.");
    if (from === to) throw vaultError("same-drive", "Video đã ở ổ này.");
    await store.writeFileAtomic(path.join(from.vault.itemDir(id), MOVED_MARK), JSON.stringify({ to: to.id, at: new Date().toISOString() }));
    try {
      if (fs.existsSync(to.vault.itemDir(id))) await store.rmRetry(to.vault.itemDir(id));
      await to.vault.commitStaged(staged, id);
    } catch (error) {
      await fsp.unlink(path.join(from.vault.itemDir(id), MOVED_MARK)).catch(() => {});
      throw error;
    }
    this.itemMap.set(id, to);
    return from;
  }

  /** Deletes the old copy of a moved item (false: still being played, or the delete failed; the next open retries). */
  async retireMoved(id, fromId) {
    const from = this.present().find((e) => e.id === fromId);
    if (!from) return true;
    const dir = from.vault.itemDir(id);
    if (!fs.existsSync(dir)) return true;
    if (!fs.existsSync(path.join(dir, MOVED_MARK)) || this.inUse(id)) return false;
    try {
      await store.rmRetry(dir);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * At open: moves between drives that stopped half-way. A marked old copy goes when the new drive has the item,
   * loses its mark when the new copy never landed. Copies being staged are measured (cleanupTemp removes them).
   */
  async resolveMoves() {
    let movedBytes = 0;
    for (const e of this.present()) {
      let names = [];
      try {
        names = await fsp.readdir(e.vault.itemsDir());
      } catch {}
      for (const id of names.filter((n) => store.ITEM_ID_RE.test(n))) {
        const mark = path.join(e.vault.itemDir(id), MOVED_MARK);
        if (!fs.existsSync(mark)) continue;
        let to = "";
        try {
          to = JSON.parse(await fsp.readFile(mark, "utf8")).to || "";
        } catch {}
        const target = this.entries.find((x) => x.id === to);
        if (target && !target.vault) continue; // new drive away: keep both, decide when it is back
        const landed = target && target.vault && ["meta.vsm", "meta.json"].some((m) => fs.existsSync(path.join(target.vault.itemDir(id), m)));
        if (landed) await store.rmRetry(e.vault.itemDir(id)).catch(() => {});
        else await fsp.unlink(mark).catch(() => {});
      }
      try {
        for (const name of await fsp.readdir(e.vault.tmpDir())) {
          if (MOVE_STAGE.test(name)) movedBytes += (await store.dirStats(path.join(e.vault.tmpDir(), name))).bytes;
        }
      } catch {}
    }
    this.itemMap.clear();
    this.lastCleanup = { movedBytes };
    return this.lastCleanup;
  }

  async readThumb(id) {
    return this._of(id).vault.readThumb(id);
  }

  async setThumb(id, jpeg) {
    return this._of(id).vault.setThumb(id, jpeg);
  }

  async readPreview(id) {
    return this._of(id).vault.readPreview(id);
  }

  async setPreview(id, mp4, sec) {
    return this._of(id).vault.setPreview(id, mp4, sec);
  }

  async readSubtitle(id, index) {
    return this._of(id).vault.readSubtitle(id, index);
  }

  async setSubtitles(id, list) {
    return this._of(id).vault.setSubtitles(id, list);
  }

  async updateMeta(id, patch) {
    return this._of(id).vault.updateMeta(id, patch);
  }

  async deleteItem(id) {
    const entry = this._find(id);
    if (!entry) return;
    await entry.vault.deleteItem(id);
    this.itemMap.delete(id);
  }

  /** The newest folder file of the drives that are here. */
  async readFolders() {
    this.requireUnlocked();
    let best = null;
    for (const e of this.present()) {
      for (const name of store.FOLDERS_FILES) {
        try {
          const st = await fsp.stat(path.join(e.dir, name));
          if (!best || st.mtimeMs > best.mtime) best = { e, mtime: st.mtimeMs };
        } catch {}
      }
    }
    return best ? best.e.vault.readFolders() : {};
  }

  async writeFolders(folders) {
    this.requireUnlocked();
    const present = this.present();
    let clean = {};
    for (const e of present) clean = await e.vault.writeFolders(folders, { keepEmpty: this.entries.length > 1 });
    return clean;
  }

  /** Sum of the drives that are here, plus each drive. */
  async stats() {
    const total = { count: 0, bytes: 0, largest: 0, plain: 0, members: [] };
    for (const e of this.entries) {
      if (!e.vault) {
        const k = this.known.get(e.id);
        total.members.push({ id: e.id, dir: e.dir, present: false, count: k ? k.count : 0, bytes: k ? k.bytes : 0, known: Boolean(k) });
        continue;
      }
      const st = await e.vault.stats();
      total.count += st.count;
      total.bytes += st.bytes;
      total.largest = Math.max(total.largest, st.largest);
      total.plain += st.plain || 0;
      total.members.push({ id: e.id, dir: e.dir, present: true, count: st.count, bytes: st.bytes });
    }
    return total;
  }

  async cleanupTemp() {
    await this.resolveMoves().catch((error) => this._log("warn", `vault move recovery failed: ${error.message}`));
    for (const e of this.present()) await e.vault.cleanupTemp().catch(() => {});
  }

  _log(level, message) {
    if (this.o.log) this.o.log(level, message);
  }
}

module.exports = { MOVED_MARK, VaultSet, aadEscrow, readCopies, driveRoot, formatGb, MAX_MEMBERS };
