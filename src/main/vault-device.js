// Per-device identity for the Vault: a random id + 32-byte secret, stored in user-data/vault-device.json and
// protected with Windows DPAPI (Electron safeStorage) when available. The secret is mixed into the PIN key
// (vault-crypto.derivePinKey), so a stolen drive cannot be unlocked by trying all 10 000 PINs.
// Also persists the wrong-PIN counters, so restarting the app does not reset the waiting time.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

class DeviceStore {
  /**
   * @param {object} o
   * @param {string} o.file           JSON file path
   * @param {() => boolean} [o.canProtect]
   * @param {(plain: Buffer) => Buffer} [o.protect]
   * @param {(stored: Buffer) => Buffer} [o.unprotect]
   * @param {(level: string, message: string) => void} [o.log]
   */
  constructor(o) {
    this.o = o;
    this.state = null;
  }

  _protectAvailable() {
    try {
      return Boolean(this.o.canProtect && this.o.canProtect() && this.o.protect && this.o.unprotect);
    } catch {
      return false;
    }
  }

  _read() {
    try {
      return JSON.parse(fs.readFileSync(this.o.file, "utf8"));
    } catch {
      return null;
    }
  }

  _write() {
    const s = this.state;
    const stored = s.protected ? this.o.protect(s.secret) : s.secret;
    const data = { v: 1, id: s.id, name: s.name, protected: s.protected, secret: stored.toString("base64"), attempts: s.attempts };
    fs.mkdirSync(path.dirname(this.o.file), { recursive: true });
    const temp = `${this.o.file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(temp, this.o.file);
  }

  /** Loads (or creates) the identity. A secret that can no longer be decrypted becomes a new identity. */
  load() {
    if (this.state) return this.state;
    const raw = this._read();
    if (raw && raw.id && raw.secret) {
      try {
        const stored = Buffer.from(raw.secret, "base64");
        const secret = raw.protected ? this.o.unprotect(stored) : stored;
        if (secret.length === 32) {
          this.state = { id: raw.id, name: raw.name || os.hostname(), secret, protected: Boolean(raw.protected), attempts: raw.attempts || {} };
          // Upgrade an unprotected secret once DPAPI works.
          if (!this.state.protected && this._protectAvailable()) {
            this.state.protected = true;
            this._write();
          }
          return this.state;
        }
      } catch (error) {
        if (this.o.log) this.o.log("warn", `Vault device key unreadable (new Windows profile?): ${error.message}. A new device identity is created; the recovery code opens existing vaults.`);
      }
    }
    this.state = {
      id: crypto.randomUUID(),
      name: os.hostname(),
      secret: crypto.randomBytes(32),
      protected: this._protectAvailable(),
      attempts: {}
    };
    if (!this.state.protected && this.o.log) this.o.log("warn", "Vault device key stored without DPAPI protection (safeStorage unavailable).");
    this._write();
    return this.state;
  }

  device() {
    const s = this.load();
    return { id: s.id, name: s.name, secret: s.secret, protected: s.protected };
  }

  getAttempts(vaultId) {
    const s = this.load();
    return { count: 0, until: 0, ...(s.attempts[vaultId] || {}) };
  }

  setAttempts(vaultId, record) {
    const s = this.load();
    if (!record || (!record.count && !record.until)) delete s.attempts[vaultId];
    else s.attempts[vaultId] = { count: record.count || 0, until: record.until || 0 };
    try {
      this._write();
    } catch (error) {
      if (this.o.log) this.o.log("warn", `Could not save vault attempts: ${error.message}`);
    }
  }
}

/** Wrong-PIN back-off: the 5th wrong PIN waits 30 s, every further one doubles it (max 15 min). */
class AttemptLimiter {
  constructor({ store, now = Date.now, freeTries = 4, firstWaitMs = 30000, maxWaitMs = 15 * 60 * 1000 }) {
    this.store = store;
    this.now = now;
    this.freeTries = freeTries;
    this.firstWaitMs = firstWaitMs;
    this.maxWaitMs = maxWaitMs;
  }

  /** { allowed, waitMs } */
  check(vaultId) {
    const record = this.store.getAttempts(vaultId);
    const waitMs = Math.max(0, (record.until || 0) - this.now());
    return { allowed: waitMs === 0, waitMs, failures: record.count || 0 };
  }

  fail(vaultId) {
    const record = this.store.getAttempts(vaultId);
    const count = (record.count || 0) + 1;
    let waitMs = 0;
    if (count > this.freeTries) waitMs = Math.min(this.maxWaitMs, this.firstWaitMs * 2 ** (count - this.freeTries - 1));
    this.store.setAttempts(vaultId, { count, until: waitMs ? this.now() + waitMs : 0 });
    return { waitMs, failures: count };
  }

  success(vaultId) {
    this.store.setAttempts(vaultId, null);
  }
}

module.exports = { DeviceStore, AttemptLimiter };
