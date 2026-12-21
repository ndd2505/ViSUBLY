// Cryptography for the Vault ("Kho riêng"). Pure Node, no Electron: tested by scripts/test-vault-crypto.js.
//
// Keys
//   master key (MK)   32 random bytes per vault, only ever in memory while the vault is unlocked.
//   PIN wrap          KEK = HKDF(scrypt(PIN) || device secret). The device secret is protected by Windows DPAPI
//                     (vault-device.js), so a 4-digit PIN cannot be brute-forced from the files alone.
//   recovery wrap     KEK = HKDF(recovery code), 160-bit code shown once; opens the vault on another PC.
//   file key          32 random bytes per item, stored inside the item's encrypted meta.
//
// Encrypted video file (.vsv): 32-byte header, then chunks of 64 KiB plaintext sealed with AES-256-GCM.
//   header  "VSV1" | version u8 | chunk log2 u8 | 0 u16 | file nonce (16) | plain size u64 BE
//   chunk i nonce = file nonce[0..4) | u64 BE i ; AAD = header[0..24) | last-chunk flag
//   Random access (seeking) decrypts only the chunks it needs; tampering, truncation and size edits are detected.
// Small encrypted blobs (meta, thumbnail, subtitles): "VSB1" | iv (12) | ciphertext | tag (16).
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const { Readable } = require("node:stream");

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const FILE_MAGIC = Buffer.from("VSV1", "ascii");
const BLOB_MAGIC = Buffer.from("VSB1", "ascii");
const FILE_VERSION = 1;
const FILE_HEADER_BYTES = 32;
const FILE_AAD_BYTES = 24;
const DEFAULT_CHUNK_LOG2 = 16; // 64 KiB
const READ_BATCH_CHUNKS = 16; // ~1 MiB per disk read
const SCRYPT_PARAMS = Object.freeze({ N: 1 << 15, r: 8, p: 1 }); // PINs set before 1.11 (their entries keep it)
// PINs set from 1.11 (bảo mật Kho): 4x the work and memory (128 MiB), about 0.4 s on an i3-10100F.
const SCRYPT_PARAMS_STRONG = Object.freeze({ N: 1 << 17, r: 8, p: 1 });
// What the PIN of a device entry is: digits of one length, or a password ("text", 8+ characters). Entries made
// before 1.11 have none and are 4 digits. New locks default to 6 digits.
const LEGACY_PIN_SPEC = Object.freeze({ kind: "digits", length: 4 });
const DEFAULT_PIN_SPEC = Object.freeze({ kind: "digits", length: 6 });
const PIN_LENGTHS = Object.freeze([4, 6, 8]);
const TEXT_PIN_MIN = 8;
const TEXT_PIN_MAX = 128;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const RECOVERY_BYTES = 20; // 160 bits -> 32 base32 characters

function vaultError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function randomKey() {
  return crypto.randomBytes(KEY_BYTES);
}

function randomId() {
  return crypto.randomBytes(16).toString("hex");
}

function wipe(buffer) {
  if (Buffer.isBuffer(buffer)) buffer.fill(0);
}

/** { kind: "digits", length: 4 | 6 | 8 } or { kind: "text" }; anything else -> null. */
function sanitizePinSpec(spec) {
  if (!spec || typeof spec !== "object") return null;
  if (spec.kind === "text") return { kind: "text" };
  if (spec.kind === "digits" && PIN_LENGTHS.includes(Number(spec.length))) return { kind: "digits", length: Number(spec.length) };
  return null;
}

/** The kind a PIN typed without one says: 4, 6 or 8 digits, else a password. */
function pinSpecOf(pin) {
  const text = String(pin == null ? "" : pin).normalize("NFKC").trim();
  const digits = /^[0-9]+$/.test(text) ? text.length : 0;
  return PIN_LENGTHS.includes(digits) ? { kind: "digits", length: digits } : { kind: "text" };
}

const samePinSpec = (a, b) => Boolean(a && b && a.kind === b.kind && (a.kind === "text" || a.length === b.length));

/**
 * "1234" (also full-width digits) -> "1234" for a 4-digit spec; a password is kept as typed (NFKC, ends trimmed),
 * 8-128 characters. Anything else -> null.
 */
function normalizePin(pin, spec = LEGACY_PIN_SPEC) {
  const s = sanitizePinSpec(spec) || LEGACY_PIN_SPEC;
  const text = String(pin == null ? "" : pin).normalize("NFKC").trim();
  if (s.kind === "text") return text.length >= TEXT_PIN_MIN && text.length <= TEXT_PIN_MAX ? text : null;
  return new RegExp(`^[0-9]{${s.length}}$`).test(text) ? text : null;
}

/** The sentence shown when a PIN does not fit its spec. fresh: a new PIN being chosen ("Mã PIN mới …"). */
function pinRule(spec, { fresh = false } = {}) {
  const s = sanitizePinSpec(spec) || LEGACY_PIN_SPEC;
  if (s.kind === "text") return `${fresh ? "Mật khẩu mới" : "Mật khẩu"} phải có từ ${TEXT_PIN_MIN} ký tự.`;
  return `${fresh ? "Mã PIN mới" : "Mã PIN"} phải gồm đúng ${s.length} chữ số.`;
}

// ---- recovery code (Crockford base32, groups of 4) ---------------------------------------------------

function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const char of text) {
    const index = CROCKFORD.indexOf(char);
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

function generateRecoveryCode() {
  const raw = base32Encode(crypto.randomBytes(RECOVERY_BYTES));
  return raw.match(/.{1,4}/g).join("-");
}

/** Accepts lower case, spaces/dashes and the usual look-alikes (O->0, I/L->1). Returns the 20 raw bytes or null. */
function parseRecoveryCode(input) {
  const cleaned = String(input || "")
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (cleaned.length !== 32) return null;
  const bytes = base32Decode(cleaned);
  return bytes && bytes.length === RECOVERY_BYTES ? bytes : null;
}

// ---- key derivation and wrapping ----------------------------------------------------------------------

function scryptAsync(secret, salt, params) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(secret, salt, KEY_BYTES, { N: params.N, r: params.r, p: params.p, maxmem: SCRYPT_MAXMEM }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function hkdf(ikm, salt, info) {
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from(info, "utf8"), KEY_BYTES));
}

async function derivePinKey(pin, deviceSecret, salt, params = SCRYPT_PARAMS, spec = LEGACY_PIN_SPEC) {
  const normalized = normalizePin(pin, spec);
  if (!normalized) throw vaultError("bad-pin", pinRule(spec));
  if (!Buffer.isBuffer(deviceSecret) || deviceSecret.length < 16) throw vaultError("no-device-key", "Thiếu khoá thiết bị.");
  const stretched = await scryptAsync(Buffer.from(normalized, "utf8"), salt, params);
  try {
    return hkdf(Buffer.concat([stretched, deviceSecret]), salt, "visubly-vault/pin/v1");
  } finally {
    wipe(stretched);
  }
}

function deriveRecoveryKey(codeBytes, salt) {
  return hkdf(codeBytes, salt, "visubly-vault/recovery/v1");
}

/** Key that seals the secret of the "mã một lần 6 số" in the lock part (vault-totp.js). */
function deriveTotpKey(masterKey, vaultId) {
  return hkdf(masterKey, Buffer.from(String(vaultId), "utf8"), "visubly-vault/totp/v1");
}

/** Key for item meta files, derived from the master key. */
function deriveMetaKey(masterKey, vaultId) {
  return hkdf(masterKey, Buffer.from(String(vaultId), "utf8"), "visubly-vault/meta/v1");
}

// ---- admin escrow (Kho trên nhiều ổ, 1.7.0) ---------------------------------------------------------------
// Only on the developer's own PC: an extra copy of the master key sealed to an admin X25519 public key, added
// when <userData>/vault-admin.pub exists (never shipped with the app). scripts/vault-admin.js opens it with the
// password-protected private key and writes a new recovery code. ECDH(ephemeral, admin) -> HKDF-SHA256
// (salt = ephemeral raw ‖ admin raw) -> AES-256-GCM over the master key, AAD bound to the vault.
const ESCROW_INFO = "visubly-vault/escrow/v1";
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

function x25519Raw(publicKey) {
  const spki = publicKey.export({ type: "spki", format: "der" });
  return spki.subarray(spki.length - 32);
}

/** Short id of an admin public key: the first 16 bytes of sha256(SPKI DER), hex. */
function escrowKid(publicKey) {
  return crypto.createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest().subarray(0, 16).toString("hex");
}

function escrowKek(shared, ephemeralRaw, adminRaw) {
  return Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.concat([ephemeralRaw, adminRaw]), Buffer.from(ESCROW_INFO, "utf8"), KEY_BYTES));
}

/** { kid, epk, key, at }: masterKey sealed so that only the admin private key opens it. */
function escrowSeal(masterKey, adminPublicKey, aad) {
  if (!adminPublicKey || adminPublicKey.asymmetricKeyType !== "x25519") throw vaultError("bad-admin-key", "Khoá quản trị không hợp lệ.");
  const ephemeral = crypto.generateKeyPairSync("x25519");
  const shared = crypto.diffieHellman({ privateKey: ephemeral.privateKey, publicKey: adminPublicKey });
  const ephemeralRaw = x25519Raw(ephemeral.publicKey);
  const kek = escrowKek(shared, ephemeralRaw, x25519Raw(adminPublicKey));
  try {
    return { kid: escrowKid(adminPublicKey), epk: ephemeralRaw.toString("base64"), key: seal(kek, masterKey, aad), at: new Date().toISOString() };
  } finally {
    wipe(kek);
    wipe(shared);
  }
}

/** The master key from an escrow entry, with the admin private key (KeyObject). */
function escrowOpen(entry, adminPrivateKey, aad) {
  const adminPublic = crypto.createPublicKey(adminPrivateKey);
  if (!entry || entry.kid !== escrowKid(adminPublic)) throw vaultError("wrong-admin-key", "Khoá quản trị này không mở được Kho.");
  const ephemeralRaw = Buffer.from(String(entry.epk || ""), "base64");
  if (ephemeralRaw.length !== 32) throw vaultError("corrupt", "Bản khoá quản trị trong Kho bị hỏng.");
  const ephemeral = crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, ephemeralRaw]), format: "der", type: "spki" });
  const shared = crypto.diffieHellman({ privateKey: adminPrivateKey, publicKey: ephemeral });
  const kek = escrowKek(shared, ephemeralRaw, x25519Raw(adminPublic));
  try {
    return unseal(kek, entry.key, aad);
  } finally {
    wipe(kek);
    wipe(shared);
  }
}

/** AES-256-GCM seal into a JSON-safe object. */
function seal(key, plaintext, aad) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, "utf8"));
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv: iv.toString("base64"), data: data.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
}

function unseal(key, sealed, aad) {
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
    if (aad) decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]);
  } catch {
    throw vaultError("bad-key", "Sai mã hoặc dữ liệu đã bị thay đổi.");
  }
}

function encryptBlob(key, plaintext, aad) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([BLOB_MAGIC, iv, data, cipher.getAuthTag()]);
}

function decryptBlob(key, blob, aad) {
  if (!Buffer.isBuffer(blob) || blob.length < BLOB_MAGIC.length + IV_BYTES + TAG_BYTES || !blob.subarray(0, 4).equals(BLOB_MAGIC)) {
    throw vaultError("corrupt", "File trong Kho bị hỏng.");
  }
  try {
    const iv = blob.subarray(4, 4 + IV_BYTES);
    const tag = blob.subarray(blob.length - TAG_BYTES);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(blob.subarray(4 + IV_BYTES, blob.length - TAG_BYTES)), decipher.final()]);
  } catch {
    throw vaultError("corrupt", "File trong Kho bị hỏng hoặc đã bị thay đổi.");
  }
}

// ---- chunked encrypted files --------------------------------------------------------------------------

function chunkNonce(fileNonce, index) {
  const nonce = Buffer.alloc(IV_BYTES);
  fileNonce.copy(nonce, 0, 0, 4);
  nonce.writeBigUInt64BE(BigInt(index), 4);
  return nonce;
}

function chunkAad(headerPrefix, last) {
  return Buffer.concat([headerPrefix, Buffer.from([last ? 1 : 0])]);
}

function encryptChunk(key, fileNonce, headerPrefix, index, plaintext, last) {
  const cipher = crypto.createCipheriv("aes-256-gcm", key, chunkNonce(fileNonce, index));
  cipher.setAAD(chunkAad(headerPrefix, last));
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function decryptChunk(key, fileNonce, headerPrefix, index, sealedChunk, last) {
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, chunkNonce(fileNonce, index));
    decipher.setAAD(chunkAad(headerPrefix, last));
    decipher.setAuthTag(sealedChunk.subarray(sealedChunk.length - TAG_BYTES));
    return Buffer.concat([decipher.update(sealedChunk.subarray(0, sealedChunk.length - TAG_BYTES)), decipher.final()]);
  } catch {
    throw vaultError("corrupt", "Video trong Kho bị hỏng hoặc đã bị thay đổi.");
  }
}

function buildHeader(fileNonce, chunkLog2, plainSize) {
  const header = Buffer.alloc(FILE_HEADER_BYTES);
  FILE_MAGIC.copy(header, 0);
  header.writeUInt8(FILE_VERSION, 4);
  header.writeUInt8(chunkLog2, 5);
  fileNonce.copy(header, 8);
  header.writeBigUInt64BE(BigInt(plainSize), 24);
  return header;
}

/** Bytes of the .vsv file of a video of plainSize bytes (what EncryptedFileReader.open expects). */
function encryptedSize(plainSize, chunkLog2 = DEFAULT_CHUNK_LOG2) {
  const size = Math.max(0, Number(plainSize) || 0);
  return FILE_HEADER_BYTES + size + Math.max(1, Math.ceil(size / 2 ** chunkLog2)) * TAG_BYTES;
}

/** Streams plaintext into an encrypted .vsv file; finish() patches the size into the header and fsyncs. */
class EncryptedFileWriter {
  static async create(filePath, fileKey, { chunkLog2 = DEFAULT_CHUNK_LOG2 } = {}) {
    const handle = await fs.promises.open(filePath, "w");
    const writer = new EncryptedFileWriter(filePath, handle, fileKey, chunkLog2);
    await handle.write(buildHeader(writer.fileNonce, chunkLog2, 0), 0, FILE_HEADER_BYTES, 0);
    return writer;
  }

  constructor(filePath, handle, fileKey, chunkLog2) {
    this.filePath = filePath;
    this.handle = handle;
    this.key = fileKey;
    this.chunkSize = 2 ** chunkLog2;
    this.chunkLog2 = chunkLog2;
    this.fileNonce = crypto.randomBytes(16);
    this.headerPrefix = buildHeader(this.fileNonce, chunkLog2, 0).subarray(0, FILE_AAD_BYTES);
    this.pending = [];
    this.pendingBytes = 0;
    this.index = 0;
    this.position = FILE_HEADER_BYTES;
    this.plainSize = 0;
    this.hash = crypto.createHash("sha256");
    this.closed = false;
  }

  async write(data) {
    if (this.closed) throw new Error("Writer is closed.");
    if (!data || !data.length) return;
    this.hash.update(data);
    this.plainSize += data.length;
    this.pending.push(data);
    this.pendingBytes += data.length;
    // Keep at least one byte (or one full chunk) back: the last chunk is sealed with the "last" flag in finish().
    if (this.pendingBytes <= this.chunkSize) return;
    const buffer = Buffer.concat(this.pending, this.pendingBytes);
    const full = Math.floor((buffer.length - 1) / this.chunkSize);
    const sealed = [];
    for (let i = 0; i < full; i += 1) {
      const piece = buffer.subarray(i * this.chunkSize, (i + 1) * this.chunkSize);
      sealed.push(encryptChunk(this.key, this.fileNonce, this.headerPrefix, this.index, piece, false));
      this.index += 1;
    }
    const rest = buffer.subarray(full * this.chunkSize);
    this.pending = [Buffer.from(rest)];
    this.pendingBytes = rest.length;
    const out = Buffer.concat(sealed);
    await this.handle.write(out, 0, out.length, this.position);
    this.position += out.length;
  }

  /** Returns { plainSize, sha256 } of everything written. */
  async finish() {
    if (this.closed) throw new Error("Writer is closed.");
    const last = Buffer.concat(this.pending, this.pendingBytes);
    const sealed = encryptChunk(this.key, this.fileNonce, this.headerPrefix, this.index, last, true);
    await this.handle.write(sealed, 0, sealed.length, this.position);
    this.position += sealed.length;
    await this.handle.write(buildHeader(this.fileNonce, this.chunkLog2, this.plainSize), 0, FILE_HEADER_BYTES, 0);
    await this.handle.sync();
    await this.handle.close();
    this.closed = true;
    this.pending = [];
    return { plainSize: this.plainSize, sha256: this.hash.digest("hex") };
  }

  /** keep: leave what was written (whole chunks) for "Nén tiếp" (vault-resume.js); otherwise the file goes. */
  async abort({ keep = false } = {}) {
    if (!this.closed) {
      this.closed = true;
      try { await this.handle.close(); } catch {}
    }
    if (!keep) try { await fs.promises.unlink(this.filePath); } catch {}
  }
}

/** Plain file writer with the same interface (used when the vault has no lock). */
class PlainFileWriter {
  static async create(filePath) {
    const handle = await fs.promises.open(filePath, "w");
    return new PlainFileWriter(filePath, handle);
  }

  constructor(filePath, handle) {
    this.filePath = filePath;
    this.handle = handle;
    this.position = 0;
    this.hash = crypto.createHash("sha256");
    this.closed = false;
  }

  async write(data) {
    if (!data || !data.length) return;
    this.hash.update(data);
    await this.handle.write(data, 0, data.length, this.position);
    this.position += data.length;
  }

  async finish() {
    await this.handle.sync();
    await this.handle.close();
    this.closed = true;
    return { plainSize: this.position, sha256: this.hash.digest("hex") };
  }

  /** keep: leave what was written (whole chunks) for "Nén tiếp" (vault-resume.js); otherwise the file goes. */
  async abort({ keep = false } = {}) {
    if (!this.closed) {
      this.closed = true;
      try { await this.handle.close(); } catch {}
    }
    if (!keep) try { await fs.promises.unlink(this.filePath); } catch {}
  }
}

/** Random-access reader for .vsv files. read ranges with chunks(start, end) (end inclusive). */
class EncryptedFileReader {
  static async open(filePath, fileKey) {
    const handle = await fs.promises.open(filePath, "r");
    try {
      const header = Buffer.alloc(FILE_HEADER_BYTES);
      const { bytesRead } = await handle.read(header, 0, FILE_HEADER_BYTES, 0);
      if (bytesRead !== FILE_HEADER_BYTES || !header.subarray(0, 4).equals(FILE_MAGIC)) throw vaultError("corrupt", "Video trong Kho bị hỏng.");
      const version = header.readUInt8(4);
      const chunkLog2 = header.readUInt8(5);
      if (version !== FILE_VERSION) throw vaultError("unsupported", "Video này được tạo bởi phiên bản ViSUBLY mới hơn.");
      if (chunkLog2 < 12 || chunkLog2 > 24) throw vaultError("corrupt", "Video trong Kho bị hỏng.");
      const plainSize = Number(header.readBigUInt64BE(24));
      const chunkSize = 2 ** chunkLog2;
      const chunkCount = Math.max(1, Math.ceil(plainSize / chunkSize));
      const expected = FILE_HEADER_BYTES + plainSize + chunkCount * TAG_BYTES;
      const { size } = await handle.stat();
      if (size !== expected) throw vaultError("corrupt", "Video trong Kho bị thiếu dữ liệu hoặc bị hỏng.");
      return new EncryptedFileReader(handle, fileKey, header, plainSize, chunkSize, chunkCount);
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  /**
   * A file whose writer never finished (the app stopped mid-encode, vault-resume.js): the header has no size and
   * the last chunk is missing. Only the whole chunks already written are read (all sealed with last = false).
   */
  static async openPartial(filePath, fileKey) {
    const handle = await fs.promises.open(filePath, "r");
    try {
      const header = Buffer.alloc(FILE_HEADER_BYTES);
      const { bytesRead } = await handle.read(header, 0, FILE_HEADER_BYTES, 0);
      if (bytesRead !== FILE_HEADER_BYTES || !header.subarray(0, 4).equals(FILE_MAGIC)) throw vaultError("corrupt", "Phần nén dở bị hỏng.");
      const chunkLog2 = header.readUInt8(5);
      if (header.readUInt8(4) !== FILE_VERSION || chunkLog2 < 12 || chunkLog2 > 24) throw vaultError("corrupt", "Phần nén dở bị hỏng.");
      const chunkSize = 2 ** chunkLog2;
      const { size } = await handle.stat();
      const chunkCount = Math.max(0, Math.floor((size - FILE_HEADER_BYTES) / (chunkSize + TAG_BYTES)));
      const reader = new EncryptedFileReader(handle, fileKey, header, chunkCount * chunkSize, chunkSize, chunkCount);
      reader.partial = true;
      return reader;
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  constructor(handle, fileKey, header, plainSize, chunkSize, chunkCount) {
    this.handle = handle;
    this.key = fileKey;
    this.fileNonce = Buffer.from(header.subarray(8, 24));
    this.headerPrefix = Buffer.from(header.subarray(0, FILE_AAD_BYTES));
    this.size = plainSize;
    this.chunkSize = chunkSize;
    this.chunkCount = chunkCount;
    this.partial = false;
    this.closed = false;
  }

  /** Yields plaintext buffers covering bytes [start, end] (inclusive). */
  async *chunks(start = 0, end = this.size - 1) {
    if (this.size === 0 || end < start) return;
    start = Math.max(0, start);
    end = Math.min(this.size - 1, end);
    const first = Math.floor(start / this.chunkSize);
    const lastChunk = Math.floor(end / this.chunkSize);
    for (let batchStart = first; batchStart <= lastChunk; batchStart += READ_BATCH_CHUNKS) {
      const batchEnd = Math.min(lastChunk, batchStart + READ_BATCH_CHUNKS - 1);
      const sizes = [];
      for (let i = batchStart; i <= batchEnd; i += 1) {
        const plain = i === this.chunkCount - 1 ? this.size - i * this.chunkSize : this.chunkSize;
        sizes.push(plain + TAG_BYTES);
      }
      const length = sizes.reduce((a, b) => a + b, 0);
      const offset = FILE_HEADER_BYTES + batchStart * (this.chunkSize + TAG_BYTES);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await this.handle.read(buffer, 0, length, offset);
      if (bytesRead !== length) throw vaultError("corrupt", "Video trong Kho bị thiếu dữ liệu.");
      let cursor = 0;
      for (let i = batchStart; i <= batchEnd; i += 1) {
        const sealedChunk = buffer.subarray(cursor, cursor + sizes[i - batchStart]);
        cursor += sizes[i - batchStart];
        const plain = decryptChunk(this.key, this.fileNonce, this.headerPrefix, i, sealedChunk, !this.partial && i === this.chunkCount - 1);
        const chunkStart = i * this.chunkSize;
        const from = Math.max(start, chunkStart) - chunkStart;
        const to = Math.min(end, chunkStart + plain.length - 1) - chunkStart + 1;
        yield from === 0 && to === plain.length ? plain : plain.subarray(from, to);
      }
    }
  }

  /**
   * Every chunk in order, each read and decrypted on its own: { index, start, length, plain }, plain = null when
   * it does not decrypt or cannot be read (written wrong, disk error). "Kiểm tra Kho": a bad chunk does not stop it.
   */
  async *scan() {
    for (let i = 0; i < this.chunkCount; i += 1) {
      const length = i === this.chunkCount - 1 ? this.size - i * this.chunkSize : this.chunkSize;
      const sealedLength = length + TAG_BYTES;
      const buffer = Buffer.alloc(sealedLength);
      let plain = null;
      try {
        const { bytesRead } = await this.handle.read(buffer, 0, sealedLength, FILE_HEADER_BYTES + i * (this.chunkSize + TAG_BYTES));
        if (bytesRead === sealedLength) plain = decryptChunk(this.key, this.fileNonce, this.headerPrefix, i, buffer, i === this.chunkCount - 1);
      } catch {
        plain = null;
      }
      yield { index: i, start: i * this.chunkSize, length, plain };
    }
  }


  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.handle.close().catch(() => {});
  }
}

/** Plain file reader with the same interface as EncryptedFileReader. */
class PlainFileReader {
  static async open(filePath) {
    const handle = await fs.promises.open(filePath, "r");
    const { size } = await handle.stat();
    return new PlainFileReader(handle, size);
  }

  constructor(handle, size) {
    this.handle = handle;
    this.size = size;
    this.closed = false;
  }

  async *chunks(start = 0, end = this.size - 1) {
    if (this.size === 0 || end < start) return;
    start = Math.max(0, start);
    end = Math.min(this.size - 1, end);
    const step = 1024 * 1024;
    for (let pos = start; pos <= end; pos += step) {
      const length = Math.min(step, end - pos + 1);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await this.handle.read(buffer, 0, length, pos);
      if (bytesRead !== length) throw vaultError("corrupt", "File trong Kho bị thiếu dữ liệu.");
      yield buffer;
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.handle.close().catch(() => {});
  }
}

/** Reads [offset, offset + length) of a reader (plain or encrypted) into one Buffer (clamped to the size). */
async function readRange(reader, offset, length) {
  const end = Math.min(reader.size, offset + length) - 1;
  if (end < offset) return Buffer.alloc(0);
  const parts = [];
  for await (const piece of reader.chunks(offset, end)) parts.push(piece);
  return Buffer.concat(parts);
}

/** Node Readable over reader.chunks(start, end); closes the reader when done or destroyed. */
function readerStream(reader, start, end, { onData } = {}) {
  async function* generate() {
    try {
      for await (const piece of reader.chunks(start, end)) {
        if (onData) onData(piece.length);
        yield piece;
      }
    } finally {
      await reader.close();
    }
  }
  return Readable.from(generate(), { objectMode: false });
}

module.exports = {
  encryptedSize,
  KEY_BYTES,
  SCRYPT_PARAMS,
  SCRYPT_PARAMS_STRONG,
  LEGACY_PIN_SPEC,
  DEFAULT_PIN_SPEC,
  PIN_LENGTHS,
  FILE_HEADER_BYTES,
  TAG_BYTES,
  DEFAULT_CHUNK_LOG2,
  vaultError,
  randomKey,
  randomId,
  wipe,
  normalizePin,
  sanitizePinSpec,
  pinSpecOf,
  samePinSpec,
  pinRule,
  generateRecoveryCode,
  parseRecoveryCode,
  derivePinKey,
  deriveRecoveryKey,
  deriveMetaKey,
  deriveTotpKey,
  seal,
  unseal,
  escrowKid,
  escrowSeal,
  escrowOpen,
  encryptBlob,
  decryptBlob,
  EncryptedFileWriter,
  PlainFileWriter,
  EncryptedFileReader,
  PlainFileReader,
  readerStream,
  readRange
};
