// Nhật ký mở khoá (bảo mật Kho, 20/12): when the Kho was opened, locked, or someone typed a wrong PIN / code, on
// this PC or from the iPhone. Wrong tries happen while the Kho is locked (no key), so the file is plain JSON in the
// app's data folder and holds only time, place and result: never a video or folder name, never what was typed.
// Keeps the last 200 lines. Wrong tries in a row from one place are one line with a count ("Sai mã PIN 3 lần").
// After an unlock, the wrong tries since the previous unlock become the "Có người thử mở Kho" notice until seen.
// No Electron: tested by scripts/test-vault-totp.js.
"use strict";

const { readJsonFile, writeJsonAtomic } = require("./safe-json");

const MAX_LINES = 200;
const MERGE_MS = 10 * 60 * 1000;
const WHERE = new Set(["pc", "iphone"]);
// ok: opened (method: pin | pin+code | recovery | hello | key); lock: locked (reason); wrong-pin / wrong-code:
// failed tries (count, waitMs); change: a lock setting changed (what).
const KINDS = new Set(["ok", "lock", "wrong-pin", "wrong-code", "change"]);
const FAIL = new Set(["wrong-pin", "wrong-code"]);
const SHORT = /^[a-z0-9+-]{1,24}$/;

function cleanLine(raw) {
  if (!raw || typeof raw !== "object" || !KINDS.has(raw.kind)) return null;
  const at = Number(raw.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  const line = { at: Math.round(at), kind: raw.kind, where: WHERE.has(raw.where) ? raw.where : "pc" };
  if (FAIL.has(raw.kind)) {
    line.count = Math.min(9999, Math.max(1, Math.round(Number(raw.count) || 1)));
    if (Number(raw.waitMs) > 0) line.waitMs = Math.min(24 * 3600 * 1000, Math.round(Number(raw.waitMs)));
    if (raw.clock) line.clock = true;
    if (Number(raw.firstAt) > 0) line.firstAt = Math.round(Number(raw.firstAt));
  }
  for (const key of ["method", "reason", "what"]) if (typeof raw[key] === "string" && SHORT.test(raw[key])) line[key] = raw[key];
  return line;
}

class UnlockLog {
  constructor({ file, now = Date.now, log = null } = {}) {
    this.file = file;
    this.now = now;
    this.log = log;
    this.state = null;
  }

  load() {
    if (this.state) return this.state;
    const read = this.file ? readJsonFile(this.file) : { missing: true };
    const data = read.data && typeof read.data === "object" ? read.data : {};
    const lines = Array.isArray(data.lines) ? data.lines.map(cleanLine).filter(Boolean).slice(-MAX_LINES) : [];
    const alert = data.alert && Array.isArray(data.alert.lines) ? { lines: data.alert.lines.map(cleanLine).filter(Boolean).slice(-20) } : null;
    this.state = { lines, alert: alert && alert.lines.length ? alert : null };
    return this.state;
  }

  _save() {
    if (!this.file) return;
    try {
      writeJsonAtomic(this.file, { v: 1, lines: this.state.lines, alert: this.state.alert });
    } catch (error) {
      if (this.log) this.log("warn", `Could not save the unlock log: ${error.message}`);
    }
  }

  /** Adds a line (merging a wrong try into the last line of the same kind and place). Returns the line. */
  add(entry) {
    const s = this.load();
    const line = cleanLine({ ...entry, at: entry.at || this.now() });
    if (!line) return null;
    const last = s.lines[s.lines.length - 1];
    if (FAIL.has(line.kind) && last && last.kind === line.kind && last.where === line.where && line.at - last.at < MERGE_MS) {
      last.firstAt = last.firstAt || last.at;
      last.at = line.at;
      last.count += line.count;
      if (line.waitMs) last.waitMs = line.waitMs;
      else delete last.waitMs;
      if (line.clock) last.clock = true;
      this._save();
      return last;
    }
    s.lines.push(line);
    if (s.lines.length > MAX_LINES) s.lines.splice(0, s.lines.length - MAX_LINES);
    if (line.kind === "ok") s.alert = this._failsBefore(s.lines.length - 1);
    this._save();
    return line;
  }

  /** The wrong tries between the previous unlock and the line at index (the one just added). */
  _failsBefore(index) {
    const s = this.state;
    const fails = [];
    for (let i = index - 1; i >= 0; i -= 1) {
      const line = s.lines[i];
      if (line.kind === "ok") break;
      if (FAIL.has(line.kind)) fails.unshift({ ...line });
    }
    return fails.length ? { lines: fails.slice(-20) } : null;
  }

  /** Newest first. */
  list(limit = MAX_LINES) {
    return this.load().lines.slice(-limit).reverse().map((line) => ({ ...line }));
  }

  /** "Có người thử mở Kho từ lần mở trước": the wrong tries before the last unlock, until acknowledged. */
  alert() {
    const a = this.load().alert;
    return a ? { lines: a.lines.map((line) => ({ ...line })) } : null;
  }

  ackAlert() {
    const s = this.load();
    if (!s.alert) return;
    s.alert = null;
    this._save();
  }

  clear() {
    this.state = { lines: [], alert: null };
    this._save();
  }
}

module.exports = { UnlockLog, MAX_LINES };
