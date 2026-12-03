// Unit tests for src/main/vault-crypto.js (Vault / "Kho riêng" cryptography).
// Run: node scripts/test-vault-crypto.js
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vc = require("../src/main/vault-crypto");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail ? "  -> " + detail : ""}`);
async function rejects(promiseFactory, code) {
  try {
    await promiseFactory();
    return false;
  } catch (error) {
    return !code || error.code === code;
  }
}
async function collect(reader, start, end) {
  const parts = [];
  for await (const piece of reader.chunks(start, end)) parts.push(piece);
  return Buffer.concat(parts);
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-vault-crypto-"));
  try {
    // --- PIN ---------------------------------------------------------------------------------------------
    check("PIN 4 digits", vc.normalizePin("0123") === "0123");
    check("PIN trims + full-width digits", vc.normalizePin(" １２３４ ") === "1234");
    check("PIN rejects 3/5 digits and letters", [vc.normalizePin("123"), vc.normalizePin("12345"), vc.normalizePin("12a4"), vc.normalizePin(null)].every((v) => v === null));

    // --- recovery code -----------------------------------------------------------------------------------
    const code = vc.generateRecoveryCode();
    check("recovery code format", /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/.test(code), code);
    const raw = vc.parseRecoveryCode(code);
    check("recovery code parses to 20 bytes", raw && raw.length === 20);
    const messy = code.toLowerCase().replace(/-/g, " ").replace(/0/g, "o").replace(/1/g, "l");
    check("recovery code tolerant parse", raw && vc.parseRecoveryCode(messy)?.equals(raw));
    check("recovery code rejects short/invalid", vc.parseRecoveryCode(code.slice(0, -1)) === null && vc.parseRecoveryCode("U".repeat(32)) === null);
    check("recovery codes are random", vc.generateRecoveryCode() !== code);

    // --- key derivation + wrap ---------------------------------------------------------------------------
    const deviceA = crypto.randomBytes(32);
    const deviceB = crypto.randomBytes(32);
    const salt = crypto.randomBytes(16);
    const kekA = await vc.derivePinKey("2468", deviceA, salt);
    const kekA2 = await vc.derivePinKey("2468", deviceA, salt);
    const kekOtherDevice = await vc.derivePinKey("2468", deviceB, salt);
    const kekOtherPin = await vc.derivePinKey("2469", deviceA, salt);
    check("PIN key is deterministic", kekA.equals(kekA2));
    check("PIN key depends on device secret", !kekA.equals(kekOtherDevice));
    check("PIN key depends on PIN", !kekA.equals(kekOtherPin));
    check("bad PIN rejected before derivation", await rejects(() => vc.derivePinKey("12", deviceA, salt), "bad-pin"));
    const mk = vc.randomKey();
    const sealed = vc.seal(kekA, mk, "aad-1");
    check("unseal with right key + aad", vc.unseal(kekA, sealed, "aad-1").equals(mk));
    check("unseal with other device fails", await rejects(async () => vc.unseal(kekOtherDevice, sealed, "aad-1"), "bad-key"));
    check("unseal with other aad fails", await rejects(async () => vc.unseal(kekA, sealed, "aad-2"), "bad-key"));
    const recKey = vc.deriveRecoveryKey(raw, salt);
    check("recovery key from parsed messy code matches", recKey.equals(vc.deriveRecoveryKey(vc.parseRecoveryCode(messy), salt)));

    // --- blobs -------------------------------------------------------------------------------------------
    const blob = vc.encryptBlob(mk, Buffer.from("xin chào Kho riêng"), "meta:1");
    check("blob round trip", vc.decryptBlob(mk, blob, "meta:1").toString() === "xin chào Kho riêng");
    check("blob hides plaintext", !blob.includes(Buffer.from("Kho riêng")));
    const tampered = Buffer.from(blob);
    tampered[10] ^= 1;
    check("tampered blob rejected", await rejects(async () => vc.decryptBlob(mk, tampered, "meta:1"), "corrupt"));
    check("blob with other aad rejected", await rejects(async () => vc.decryptBlob(mk, blob, "meta:2"), "corrupt"));

    // --- chunked files: sizes around chunk boundaries (chunk = 4 KiB here to keep it fast) ---------------
    const chunkLog2 = 12;
    const chunk = 2 ** chunkLog2;
    for (const size of [0, 1, chunk - 1, chunk, chunk + 1, 3 * chunk, 3 * chunk + 1234, 40 * chunk + 7]) {
      const plain = crypto.randomBytes(size);
      const fileKey = vc.randomKey();
      const file = path.join(dir, `size-${size}.vsv`);
      const writer = await vc.EncryptedFileWriter.create(file, fileKey, { chunkLog2 });
      // Uneven writes, like a read stream would deliver.
      for (let pos = 0; pos < size;) {
        const step = Math.min(size - pos, 1 + Math.floor(Math.random() * chunk * 3));
        await writer.write(plain.subarray(pos, pos + step));
        pos += step;
      }
      const done = await writer.finish();
      const reader = await vc.EncryptedFileReader.open(file, fileKey);
      const back = await collect(reader, 0, size - 1);
      await reader.close();
      const expectedFile = vc.FILE_HEADER_BYTES + size + Math.max(1, Math.ceil(size / chunk)) * vc.TAG_BYTES;
      check(`file round trip ${size} B`, back.equals(plain) && done.plainSize === size && fs.statSync(file).size === expectedFile);
      check(`file sha256 ${size} B`, done.sha256 === crypto.createHash("sha256").update(plain).digest("hex"));
    }

    // --- random ranges -----------------------------------------------------------------------------------
    const big = crypto.randomBytes(37 * chunk + 999);
    const bigKey = vc.randomKey();
    const bigFile = path.join(dir, "big.vsv");
    const bigWriter = await vc.EncryptedFileWriter.create(bigFile, bigKey, { chunkLog2 });
    await bigWriter.write(big);
    await bigWriter.finish();
    const bigReader = await vc.EncryptedFileReader.open(bigFile, bigKey);
    let rangesOk = true;
    let failure = "";
    for (let i = 0; i < 300 && rangesOk; i += 1) {
      const a = Math.floor(Math.random() * big.length);
      const b = Math.min(big.length - 1, a + Math.floor(Math.random() * chunk * (i % 5 === 0 ? 20 : 2)));
      const got = await collect(bigReader, a, b);
      if (!got.equals(big.subarray(a, b + 1))) {
        rangesOk = false;
        failure = `${a}-${b}`;
      }
    }
    for (const [a, b] of [[0, 0], [chunk - 1, chunk], [chunk, chunk], [big.length - 1, big.length - 1], [0, big.length + 50]]) {
      const got = await collect(bigReader, a, b);
      if (!got.equals(big.subarray(a, Math.min(b, big.length - 1) + 1))) {
        rangesOk = false;
        failure = `${a}-${b}`;
      }
    }
    check("300 random ranges + edges", rangesOk, failure);
    const streamed = [];
    await new Promise((resolve, reject) => {
      vc.readerStream(bigReader, 5000, 5000 + 3 * chunk).on("data", (d) => streamed.push(d)).on("end", resolve).on("error", reject);
    });
    check("readerStream yields the range and closes the reader", Buffer.concat(streamed).equals(big.subarray(5000, 5001 + 3 * chunk)) && bigReader.closed);

    // --- tamper / truncate / wrong key -------------------------------------------------------------------
    const flip = path.join(dir, "flip.vsv");
    fs.copyFileSync(bigFile, flip);
    const fd = fs.openSync(flip, "r+");
    const one = Buffer.alloc(1);
    fs.readSync(fd, one, 0, 1, vc.FILE_HEADER_BYTES + 5 * (chunk + 16) + 100);
    one[0] ^= 0x40;
    fs.writeSync(fd, one, 0, 1, vc.FILE_HEADER_BYTES + 5 * (chunk + 16) + 100);
    fs.closeSync(fd);
    const flipReader = await vc.EncryptedFileReader.open(flip, bigKey);
    check("flipped byte detected in its chunk", await rejects(() => collect(flipReader, 5 * chunk, 5 * chunk + 10), "corrupt"));
    check("other chunks of a flipped file still read", (await collect(flipReader, 0, 10)).equals(big.subarray(0, 11)));
    await flipReader.close();

    const cut = path.join(dir, "cut.vsv");
    fs.writeFileSync(cut, fs.readFileSync(bigFile).subarray(0, fs.statSync(bigFile).size - (chunk + 16)));
    check("truncated file rejected on open", await rejects(() => vc.EncryptedFileReader.open(cut, bigKey), "corrupt"));

    // Lie about the size (drop the last chunk and shrink the header): the new last chunk lacks the "last" flag.
    const shrunk = path.join(dir, "shrunk.vsv");
    const bytes = Buffer.from(fs.readFileSync(bigFile));
    const fullChunks = Math.floor(big.length / chunk);
    const trimmed = bytes.subarray(0, vc.FILE_HEADER_BYTES + fullChunks * (chunk + 16));
    trimmed.writeBigUInt64BE(BigInt(fullChunks * chunk), 24);
    fs.writeFileSync(shrunk, trimmed);
    const shrunkReader = await vc.EncryptedFileReader.open(shrunk, bigKey);
    check("size lie detected at the last chunk", await rejects(() => collect(shrunkReader, fullChunks * chunk - 10, fullChunks * chunk - 1), "corrupt"));
    await shrunkReader.close();

    const wrongReader = await vc.EncryptedFileReader.open(bigFile, vc.randomKey());
    check("wrong file key rejected", await rejects(() => collect(wrongReader, 0, 10), "corrupt"));
    await wrongReader.close();

    const garbage = path.join(dir, "garbage.vsv");
    fs.writeFileSync(garbage, crypto.randomBytes(500));
    check("non-vault file rejected", await rejects(() => vc.EncryptedFileReader.open(garbage, bigKey), "corrupt"));

    // --- plain reader/writer share the interface ---------------------------------------------------------
    const plainFile = path.join(dir, "plain.bin");
    const pw = await vc.PlainFileWriter.create(plainFile);
    await pw.write(big.subarray(0, 100000));
    const pDone = await pw.finish();
    const pr = await vc.PlainFileReader.open(plainFile);
    check("plain writer/reader", pDone.plainSize === 100000 && (await collect(pr, 99, 70000)).equals(big.subarray(99, 70001)));
    await pr.close();

    // --- abort removes the partial file ------------------------------------------------------------------
    const abortFile = path.join(dir, "abort.vsv");
    const aw = await vc.EncryptedFileWriter.create(abortFile, vc.randomKey(), { chunkLog2 });
    await aw.write(crypto.randomBytes(3 * chunk));
    await aw.abort();
    check("abort deletes the partial file", !fs.existsSync(abortFile));
  } catch (error) {
    check("unexpected error", false, error.stack);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(results.join("\n"));
  const failed = results.filter((line) => line.startsWith("FAIL")).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
