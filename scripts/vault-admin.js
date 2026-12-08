#!/usr/bin/env node
// Admin key of the Vault ("Kho riêng"), for the developer's own PC only (1.7.0, decision 08/12).
//
//   node scripts/vault-admin.js keygen [--out <folder>] [--force]
//       New X25519 key pair in admin-key/ (git-ignored): vault-admin.key (PKCS#8, AES-256 with a passphrase) and
//       vault-admin.pub. Keep the .key out of cloud sync; without the passphrase it is useless.
//   node scripts/vault-admin.js install-pub [--pub <file>] [--user-data <folder>]
//       Puts vault-admin.pub into ViSUBLY's user data on this PC (installed app and dev runs). From the next
//       unlock, the vaults of THIS PC keep the master key sealed to it (vault-set.js ensureEscrow). The released
//       app never ships the key, so other people's vaults never get such a copy.
//   node scripts/vault-admin.js status <vault folder>
//       Drives of the Kho, lock, devices, admin copies (no key needed).
//   node scripts/vault-admin.js recover <vault folder> [--key <file>]
//       Opens the admin copy with the private key and writes a NEW recovery code (printed once). Then in
//       ViSUBLY: "Quên mã PIN? Dùng mã khôi phục" with that code, and set a new PIN. Quit ViSUBLY first.
//
// The passphrase comes from VISUBLY_ADMIN_PASS or is asked for (hidden).
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vc = require("../src/main/vault-crypto");
const store = require("../src/main/vault-store");
const { aadEscrow, readCopies } = require("../src/main/vault-set");

const projectRoot = path.resolve(__dirname, "..");
const DEFAULT_KEY_DIR = path.join(projectRoot, "admin-key");
const KEY_FILE = "vault-admin.key";
const PUB_FILE = "vault-admin.pub";

function arg(args, name, fallback = "") {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

/** Hidden prompt (raw mode), or VISUBLY_ADMIN_PASS. */
function askPassphrase(question) {
  if (process.env.VISUBLY_ADMIN_PASS) return Promise.resolve(process.env.VISUBLY_ADMIN_PASS);
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) return reject(new Error("Không có bàn phím: đặt VISUBLY_ADMIN_PASS."));
    process.stdout.write(question);
    let text = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (ch) => {
      if (ch === "\r" || ch === "\n") {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener("data", onData);
        process.stdout.write("\n");
        resolve(text);
      } else if (ch === "\u0003") {
        stdin.setRawMode(false);
        process.stdout.write("\n");
        reject(new Error("Đã huỷ."));
      } else if (ch === "\u0008" || ch === "\u007f") {
        text = text.slice(0, -1);
      } else {
        text += ch;
      }
    };
    stdin.on("data", onData);
  });
}

/** Where ViSUBLY keeps its user data on this PC: installed app (%APPDATA%) and dev runs (.runtime). */
function userDataDirs() {
  const out = [];
  if (process.env.APPDATA) out.push(path.join(process.env.APPDATA, "Visubly Studio", "user-data"));
  out.push(path.join(projectRoot, ".runtime", "user-data"));
  return out;
}

function keygen({ out = DEFAULT_KEY_DIR, passphrase, force = false }) {
  if (!passphrase || passphrase.length < 12) throw new Error("Mật khẩu cần ít nhất 12 ký tự.");
  const keyPath = path.join(out, KEY_FILE);
  const pubPath = path.join(out, PUB_FILE);
  if (!force && (fs.existsSync(keyPath) || fs.existsSync(pubPath))) throw new Error(`Đã có khoá trong ${out} (thêm --force để thay, khoá cũ sẽ không mở được bản sao cũ).`);
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase }
  });
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(keyPath, privateKey, { mode: 0o600 });
  fs.writeFileSync(pubPath, publicKey, { mode: 0o644 });
  return { keyPath, pubPath, kid: vc.escrowKid(crypto.createPublicKey(publicKey)) };
}

function installPub({ pub = path.join(DEFAULT_KEY_DIR, PUB_FILE), userData = [] }) {
  const pem = fs.readFileSync(pub, "utf8");
  const key = crypto.createPublicKey(pem);
  if (key.asymmetricKeyType !== "x25519") throw new Error("Đây không phải khoá X25519.");
  const targets = userData.length ? userData : userDataDirs().filter((d) => fs.existsSync(d));
  if (!targets.length) throw new Error("Chưa thấy thư mục dữ liệu của ViSUBLY: hãy mở app một lần trước.");
  for (const dir of targets) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, PUB_FILE), pem);
  }
  return { targets, kid: vc.escrowKid(key) };
}

async function status(dir) {
  const header = await store.readHeader(path.resolve(dir));
  const keyId = store.keyIdOf(header);
  const copies = (await readCopies(path.join(dir, store.SET_DIR))).filter((r) => store.keyIdOf(r.header) === keyId);
  const lock = header.lock;
  return {
    dir: path.resolve(dir),
    id: header.id,
    keyId,
    member: Boolean(header.setId),
    drives: copies.map((r) => ({ id: r.header.id, dir: r.dir, here: fs.existsSync(r.dir) })),
    hasLock: Boolean(lock),
    lockVersion: Number(header.lockVersion || 0),
    devices: lock ? lock.devices.map((d) => d.name || d.id) : [],
    escrow: lock && Array.isArray(lock.escrow) ? lock.escrow.map((e) => ({ kid: e.kid, at: e.at })) : []
  };
}

/** True when mk opens the encrypted meta of an item (or there is no encrypted item to test). */
async function checkMasterKey(vault, mk) {
  const metaKey = vc.deriveMetaKey(mk, vault.keyId);
  try {
    let entries = [];
    try {
      entries = await fs.promises.readdir(vault.itemsDir());
    } catch {}
    for (const id of entries.filter((n) => store.ITEM_ID_RE.test(n))) {
      const file = path.join(vault.itemDir(id), "meta.vsm");
      if (!fs.existsSync(file)) continue;
      vc.decryptBlob(metaKey, await fs.promises.readFile(file), `meta:${id}`);
      return true;
    }
    return true;
  } catch {
    return false;
  } finally {
    vc.wipe(metaKey);
  }
}

/**
 * New recovery code from the admin copy. Writes it to dir and to the other drives of the Kho that are here
 * (the rest get it from ViSUBLY when they are back: newest lock wins).
 */
async function recover(dir, { privateKey }) {
  const vault = await store.Vault.open(path.resolve(dir));
  await vault.acquire().catch((error) => {
    throw new Error(error.code === "in-use" ? "Kho đang mở trong ViSUBLY: hãy thoát ViSUBLY trước." : error.message);
  });
  try {
    const lock = vault.header.lock;
    if (!lock) throw new Error("Kho này không có mã PIN, không cần khôi phục.");
    const kid = vc.escrowKid(crypto.createPublicKey(privateKey));
    const entry = (lock.escrow || []).find((e) => e && e.kid === kid);
    if (!entry) throw new Error("Kho này không có bản sao cho khoá quản trị này (chỉ có sau khi mở khoá một lần trên máy đã cài khoá).");
    const mk = vc.escrowOpen(entry, privateKey, aadEscrow(vault.keyId, kid));
    try {
      if (!(await checkMasterKey(vault, mk))) throw new Error("Bản sao khoá không khớp với video trong Kho: không ghi gì.");
      const code = vc.generateRecoveryCode();
      const recovery = vault._recoveryEntry(mk, code, vault.header);
      await vault._saveHeader({ ...vault.header, lock: { ...lock, recovery } });
      const updated = [vault.dir];
      for (const record of await readCopies(path.join(vault.dir, store.SET_DIR))) {
        if (store.keyIdOf(record.header) !== vault.keyId || !fs.existsSync(record.dir)) continue;
        try {
          const other = await store.Vault.open(record.dir);
          if (other.keyId !== vault.keyId) continue;
          await other.acquire();
          try {
            await other.adoptLock(vault.header);
            updated.push(other.dir);
          } finally {
            await other.release();
          }
        } catch {}
      }
      return { recoveryCode: code, updated };
    } finally {
      vc.wipe(mk);
    }
  } finally {
    await vault.release();
  }
}

async function main(argv) {
  const [command, ...args] = argv;
  if (command === "keygen") {
    const passphrase = await askPassphrase("Mật khẩu cho khoá quản trị (ít nhất 12 ký tự): ");
    const again = process.env.VISUBLY_ADMIN_PASS ? passphrase : await askPassphrase("Nhập lại: ");
    if (passphrase !== again) throw new Error("Hai lần nhập không khớp.");
    const r = keygen({ out: path.resolve(arg(args, "--out", DEFAULT_KEY_DIR)), passphrase, force: args.includes("--force") });
    console.log(`Đã tạo khoá ${r.kid}\n  ${r.keyPath}\n  ${r.pubPath}\nTiếp theo: node scripts/vault-admin.js install-pub`);
  } else if (command === "install-pub") {
    const userData = arg(args, "--user-data") ? [path.resolve(arg(args, "--user-data"))] : [];
    const r = installPub({ pub: path.resolve(arg(args, "--pub", path.join(DEFAULT_KEY_DIR, PUB_FILE))), userData });
    console.log(`Đã cài khoá công khai ${r.kid} vào:\n  ${r.targets.join("\n  ")}\nKho của máy này có bản sao ở lần mở khoá tới.`);
  } else if (command === "status" && args[0]) {
    console.log(JSON.stringify(await status(args[0]), null, 2));
  } else if (command === "recover" && args[0]) {
    const keyFile = path.resolve(arg(args, "--key", path.join(DEFAULT_KEY_DIR, KEY_FILE)));
    const passphrase = await askPassphrase("Mật khẩu khoá quản trị: ");
    let privateKey;
    try {
      privateKey = crypto.createPrivateKey({ key: fs.readFileSync(keyFile, "utf8"), passphrase });
    } catch {
      throw new Error("Sai mật khẩu hoặc file khoá hỏng.");
    }
    const r = await recover(args[0], { privateKey });
    console.log(`Mã khôi phục mới (chỉ hiện một lần, mã cũ hết dùng được):\n\n  ${r.recoveryCode}\n\nĐã ghi vào: ${r.updated.join(", ")}`);
    console.log("Trong ViSUBLY: Quên mã PIN? Dùng mã khôi phục, rồi đặt mã PIN mới.");
  } else {
    console.log(fs.readFileSync(__filename, "utf8").split("\n").slice(1, 20).join("\n"));
    process.exitCode = command ? 1 : 0;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}

module.exports = { keygen, installPub, status, recover, userDataDirs };
