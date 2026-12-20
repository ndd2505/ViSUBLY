// Mã một lần 6 số for the Kho (bảo mật Kho, 20/12): RFC 6238 TOTP, HMAC-SHA1, 30 s, 6 digits, the format Google
// Authenticator, Microsoft Authenticator, 1Password and the iPhone's Passwords app read from an otpauth:// QR.
// The secret is sealed with the vault's master key (vault-store.js), so the code is checked after the PIN has opened
// the key: an app-side gate against someone who only knows the PIN, not a second encryption key.
// No Electron: tested by scripts/test-vault-totp.js (RFC 6238 test vectors).
"use strict";

const crypto = require("node:crypto");

const PERIOD = 30;
const DIGITS = 6;
const SECRET_BYTES = 20; // 160 bits, the RFC 4226 recommendation
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
// When to ask the code on the PC: every unlock, the first one after the app starts and then 12 h after the last code
// (default), or the first one after the app starts and then once a day. The iPhone always asks.
const ASK_MODES = Object.freeze(["each", "start12", "day"]);
const ASK_DEFAULT = "start12";
const REASK_MS = 12 * 3600 * 1000;

/** RFC 4648 base32 (A-Z 2-7), no padding. */
function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** Lower case, spaces, dashes and "=" padding allowed. Null when a character is not base32. */
function base32Decode(text) {
  const clean = String(text || "").toUpperCase().replace(/[\s=-]+/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const char of clean) {
    const index = B32.indexOf(char);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateSecret() {
  return crypto.randomBytes(SECRET_BYTES);
}

/** "JBSW Y3DP EHPK 3PXP …": the key shown under the QR for typing into the app by hand. */
function formatSecret(secret) {
  return base32Encode(secret).match(/.{1,4}/g).join(" ");
}

/** RFC 4226 HOTP. algorithm: sha1 (the apps' default), sha256 or sha512 (for the RFC 6238 vectors). */
function hotp(secret, counter, { digits = DIGITS, algorithm = "sha1" } = {}) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac(algorithm, secret).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, "0");
}

const stepOf = (ms, period = PERIOD) => Math.floor(ms / 1000 / period);

function totp(secret, ms, opts = {}) {
  return hotp(secret, stepOf(ms, opts.period || PERIOD), opts);
}

/** "318 264", "318-264", full-width digits -> "318264"; anything but 6 digits -> null. */
function normalizeCode(input, digits = DIGITS) {
  const text = String(input == null ? "" : input).normalize("NFKC").replace(/[\s-]+/g, "");
  return new RegExp(`^[0-9]{${digits}}$`).test(text) ? text : null;
}

function sameCode(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * Checks a code at now, one step either side (phones and PCs drift a little). lastStep: the step of the last code
 * accepted, so a code is used only once. Codes that match 2-20 steps away (1-10 min) are refused as "clock" with
 * the drift in minutes, so the screen can say the clock is off instead of "wrong code".
 * -> { ok: true, step } | { ok: false, reason: "format" | "wrong" | "used" | "clock", driftMin }
 */
function verifyTotp(secret, input, { now = Date.now(), lastStep = -1, window = 1, clockSteps = 20, period = PERIOD } = {}) {
  const code = normalizeCode(input);
  if (!code) return { ok: false, reason: "format" };
  const current = stepOf(now, period);
  for (let d = -window; d <= window; d += 1) {
    const step = current + d;
    if (step < 0 || !sameCode(hotp(secret, step), code)) continue;
    if (step <= lastStep) return { ok: false, reason: "used" };
    return { ok: true, step };
  }
  for (let d = window + 1; d <= clockSteps; d += 1) {
    for (const step of [current - d, current + d]) {
      if (step >= 0 && sameCode(hotp(secret, step), code)) {
        return { ok: false, reason: "clock", driftMin: Math.round(((step - current) * period) / 60) };
      }
    }
  }
  return { ok: false, reason: "wrong" };
}

/** otpauth://totp/ViSUBLY:Kho%20ri%C3%AAng?secret=…&issuer=ViSUBLY: the apps list it as "ViSUBLY (Kho riêng)". */
function otpauthUri(secret, { issuer = "ViSUBLY", account = "Kho riêng" } = {}) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const query = `secret=${base32Encode(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${PERIOD}`;
  return `otpauth://totp/${label}?${query}`;
}

const localDay = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};

/**
 * When an unlock needs the code after the PIN. Lives in memory only: a new app start always asks again.
 * Also keeps the step of the last accepted code (a code works once).
 */
class TotpGate {
  constructor({ now = Date.now, mode = ASK_DEFAULT } = {}) {
    this.now = now;
    this.mode = ASK_MODES.includes(mode) ? mode : ASK_DEFAULT;
    this.lastCodeAt = 0;
    this.lastStep = -1;
  }

  configure({ mode } = {}) {
    if (ASK_MODES.includes(mode)) this.mode = mode;
  }

  /** via: "pc" | "iphone". */
  needsCode({ via = "pc" } = {}) {
    if (via !== "pc" || this.mode === "each" || !this.lastCodeAt) return true;
    const now = this.now();
    if (this.mode === "day") return localDay(now) !== localDay(this.lastCodeAt);
    return now - this.lastCodeAt >= REASK_MS;
  }

  /** When the code will be asked again on the PC (ms), for "hỏi lại sau 21:12"; 0 = at the next unlock. */
  nextAskAt() {
    if (!this.lastCodeAt || this.mode === "each") return 0;
    if (this.mode === "day") {
      const d = new Date(this.lastCodeAt);
      return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    }
    return this.lastCodeAt + REASK_MS;
  }

  /** A code was accepted (or the recovery code opened the Kho, which stands in for it). */
  passed(step = null) {
    this.lastCodeAt = this.now();
    if (Number.isInteger(step) && step > this.lastStep) this.lastStep = step;
  }

  /** The code was turned off or set up again: forget everything. */
  reset() {
    this.lastCodeAt = 0;
    this.lastStep = -1;
  }
}

module.exports = {
  PERIOD,
  DIGITS,
  ASK_MODES,
  ASK_DEFAULT,
  base32Encode,
  base32Decode,
  generateSecret,
  formatSecret,
  hotp,
  totp,
  normalizeCode,
  verifyTotp,
  otpauthUri,
  TotpGate
};
