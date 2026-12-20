// Bảo mật Kho (1.11): the 6-digit code (RFC 6238 vectors, drift, reuse, when it is asked), PIN kinds and the
// stronger scrypt, the TOTP secret in the lock part, the unlock log, and the two-step unlock through the real
// vault-ipc.js wiring (fake Electron) on the PC and the iPhone, step-up for sensitive actions, panic / tray lock.
// Run: node scripts/test-vault-totp.js
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const totp = require("../src/main/vault-totp");
const vc = require("../src/main/vault-crypto");
const store = require("../src/main/vault-store");
const { UnlockLog, MAX_LINES } = require("../src/main/vault-unlock-log");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail ? "  -> " + detail : ""}`);

// Every clock in the app reads Date.now: shift it to step past a 30 s code or a wait. Real time does not move
// it (a few slow PIN checks could cross a 30 s step and make a "same code" check use a new code): 1 s into a step.
const realNow = Date.now;
const frozenNow = Math.floor(realNow() / 30000) * 30000 + 1000;
let shift = 0;
Date.now = () => frozenNow + shift;

async function errorCode(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error.code || error.message;
  }
}

function totpTests() {
  // RFC 6238 appendix B (8 digits; SHA-1 / SHA-256 / SHA-512 seeds).
  const seeds = {
    sha1: Buffer.from("12345678901234567890"),
    sha256: Buffer.from("12345678901234567890123456789012"),
    sha512: Buffer.from("1234567890123456789012345678901234567890123456789012345678901234")
  };
  const vectors = [
    [59, "94287082", "46119246", "90693936"],
    [1111111109, "07081804", "68084774", "25091201"],
    [1111111111, "14050471", "67062674", "99943326"],
    [1234567890, "89005924", "91819424", "93441116"],
    [2000000000, "69279037", "90698825", "38618901"],
    [20000000000, "65353130", "77737706", "47863826"]
  ];
  let all = true;
  const bad = [];
  for (const [t, s1, s256, s512] of vectors) {
    for (const [algorithm, want] of [["sha1", s1], ["sha256", s256], ["sha512", s512]]) {
      const got = totp.totp(seeds[algorithm], t * 1000, { digits: 8, algorithm });
      if (got !== want) { all = false; bad.push(`${algorithm}@${t}: ${got} != ${want}`); }
    }
  }
  check("RFC 6238 test vectors (18)", all, bad.join(", "));
  check("RFC 4226 HOTP vector (counter 1 = 287082)", totp.hotp(seeds.sha1, 1) === "287082");

  check("base32: RFC 4648 'foobar' = MZXW6YTBOI", totp.base32Encode(Buffer.from("foobar")) === "MZXW6YTBOI");
  const secret = totp.generateSecret();
  check("secret: 160 bits", secret.length === 20);
  check("base32 round trip (spaces, lower case)", totp.base32Decode(totp.formatSecret(secret).toLowerCase()).equals(secret));
  check("base32: a bad character -> null", totp.base32Decode("ABC1") === null);

  const now = 1_800_000_000_000;
  const step = Math.floor(now / 30000);
  const code = totp.totp(secret, now);
  check("code: 6 digits", /^\d{6}$/.test(code));
  check("code: accepted, with its step", (() => { const r = totp.verifyTotp(secret, code, { now }); return r.ok && r.step === step; })());
  check("code: spaces and full-width digits are fine", totp.verifyTotp(secret, `${code.slice(0, 3)} ${code.slice(3)}`.replace(/0/g, "０"), { now }).ok);
  check("code: 30 s late still accepted", totp.verifyTotp(secret, code, { now: now + 30000 }).ok);
  check("code: 30 s early accepted", totp.verifyTotp(secret, totp.totp(secret, now + 30000), { now }).ok);
  check("code: used once only", totp.verifyTotp(secret, code, { now, lastStep: step }).reason === "used");
  check("code: an older step after a newer one is refused", totp.verifyTotp(secret, totp.totp(secret, now - 30000), { now, lastStep: step }).reason === "used");
  const drift = totp.verifyTotp(secret, totp.totp(secret, now - 4 * 60000), { now });
  check("code from a clock 4 min off -> clock, -4 min", drift.reason === "clock" && drift.driftMin === -4, JSON.stringify(drift));
  check("code from 30 min ago -> wrong", totp.verifyTotp(secret, totp.totp(secret, now - 30 * 60000), { now }).reason === "wrong");
  check("5 digits -> format", totp.verifyTotp(secret, "12345", { now }).reason === "format");
  const other = String((Number(code) + 1) % 1e6).padStart(6, "0");
  check("another code -> wrong (or a near step)", ["wrong", "clock"].includes(totp.verifyTotp(secret, other, { now }).reason) || totp.verifyTotp(secret, other, { now }).ok);

  const uri = totp.otpauthUri(Buffer.from("12345678901234567890"));
  check("otpauth URI: issuer, account, secret, SHA1/6/30",
    uri === "otpauth://totp/ViSUBLY:Kho%20ri%C3%AAng?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=ViSUBLY&algorithm=SHA1&digits=6&period=30", uri);

  // When the PC asks the code.
  let t = new Date(2026, 11, 20, 9, 0).getTime();
  const gate = new totp.TotpGate({ now: () => t });
  check("gate: first unlock after the app starts asks", gate.needsCode());
  gate.passed(100);
  check("gate: after a code, the PC does not ask again", !gate.needsCode());
  check("gate: the iPhone always asks", gate.needsCode({ via: "iphone" }));
  check("gate: asks again at +12 h (21:00)", gate.nextAskAt() === t + 12 * 3600 * 1000);
  t += 12 * 3600 * 1000 - 1000;
  check("gate: 11 h 59 m later: still no", !gate.needsCode());
  t += 1000;
  check("gate: 12 h later: asks", gate.needsCode());
  gate.configure({ mode: "each" });
  gate.passed(101);
  check("gate 'each': every unlock asks", gate.needsCode());
  gate.configure({ mode: "day" });
  gate.passed(102);
  check("gate 'day': same day no", !gate.needsCode());
  t = new Date(2026, 11, 22, 0, 5).getTime();
  check("gate 'day': next day asks", gate.needsCode());
  gate.configure({ mode: "bogus" });
  check("gate: unknown mode ignored", gate.mode === "day");
  check("gate: lastStep kept, never goes back", (gate.passed(50), gate.lastStep === 102));
  gate.reset();
  check("gate: reset forgets", gate.needsCode() && gate.lastStep === -1);
}

function pinSpecTests() {
  const d6 = { kind: "digits", length: 6 };
  check("PIN: legacy default is 4 digits", vc.normalizePin("1234") === "1234" && vc.normalizePin("123456") === null);
  check("PIN: 6 digits", vc.normalizePin("123456", d6) === "123456" && vc.normalizePin("1234", d6) === null);
  check("PIN: 8 digits, full-width", vc.normalizePin("１２３４５６７８", { kind: "digits", length: 8 }) === "12345678");
  check("PIN: password 8+ chars, ends trimmed", vc.normalizePin("  mật khẩu 1 ", { kind: "text" }) === "mật khẩu 1" && vc.normalizePin("ngắn", { kind: "text" }) === null);
  check("PIN: bad spec falls back to 4 digits", vc.normalizePin("1234", { kind: "digits", length: 5 }) === "1234");
  check("PIN spec of a typed PIN", JSON.stringify(["1234", "123456", "12345678", "12345", "abc12345"].map((p) => vc.pinSpecOf(p))) === JSON.stringify([{ kind: "digits", length: 4 }, d6, { kind: "digits", length: 8 }, { kind: "text" }, { kind: "text" }]));
  check("PIN rule sentences", vc.pinRule(d6) === "Mã PIN phải gồm đúng 6 chữ số." && vc.pinRule({ kind: "text" }, { fresh: true }) === "Mật khẩu mới phải có từ 8 ký tự.");
  check("sanitizePinSpec", vc.sanitizePinSpec({ kind: "digits", length: "8" }).length === 8 && vc.sanitizePinSpec({ kind: "digits", length: 7 }) === null && vc.sanitizePinSpec({ kind: "text", length: 3 }).length === undefined);
}

async function storeTests(tmp) {
  const deviceA = { id: "device-a", name: "PC-A", secret: crypto.randomBytes(32) };
  const deviceB = { id: "device-b", name: "PC-B", secret: crypto.randomBytes(32) };
  const dir = path.join(tmp, "store");
  fs.mkdirSync(dir, { recursive: true });
  const vault = await store.Vault.create(dir);
  await vault.enableLock("mật khẩu dài 1", deviceA, { kind: "text" });
  const entry = vault.header.lock.devices[0];
  check("store: entry keeps its PIN kind and the stronger scrypt", entry.pin.kind === "text" && entry.kdf.N === 1 << 17 && entry.kdf.r === 8);
  check("store: pinSpecFor", vault.pinSpecFor(deviceA.id).kind === "text" && vault.pinSpecFor("nobody").length === 6);
  vault.lock();
  check("store: password unlocks", (await errorCode(() => vault.unlockWithPin("mật khẩu dài 1", deviceA))) === null && !vault.isLocked);
  vault.lock();
  check("store: short password -> bad-pin (not counted as wrong)", (await errorCode(() => vault.unlockWithPin("1234", deviceA))) === "bad-pin");
  check("store: wrong password -> wrong-pin", (await errorCode(() => vault.unlockWithPin("mật khẩu dài 2", deviceA))) === "wrong-pin");

  // two-step: unwrap, then give the key
  const mk = await vault.unwrapWithPin("mật khẩu dài 1", deviceA);
  check("store: unwrap leaves the vault locked", vault.isLocked && mk.length === 32);
  vault.unlockWithKey(mk);
  check("store: unlockWithKey opens it", !vault.isLocked);

  // TOTP secret sealed in the lock part
  const before = Number(vault.header.lockVersion || 0);
  check("store: no code yet", !vault.hasTotp && (await errorCode(() => vault.openTotp())) === "no-totp");
  const secret = totp.generateSecret();
  await vault.setTotp(secret);
  check("store: code on, lock part changed (version bumped)", vault.hasTotp && Number(vault.header.lockVersion) === before + 1);
  check("store: header holds no plain secret", !JSON.stringify(vault.header).includes(totp.base32Encode(secret)) && !JSON.stringify(vault.header).includes(secret.toString("base64")));
  check("store: opens with the key in memory", vault.openTotp().equals(secret));
  const mk2 = await vault.unwrapWithPin("mật khẩu dài 1", deviceA);
  check("store: opens with an unwrapped key", vault.openTotp(mk2).equals(secret));
  check("store: a wrong key cannot open it", (await errorCode(() => vault.openTotp(crypto.randomBytes(32)))) === "bad-key");
  vc.wipe(mk2);
  const reopened = await store.Vault.open(dir);
  check("store: survives a reopen", reopened.hasTotp);
  await vault.clearTotp();
  check("store: code off", !vault.hasTotp && !vault.header.lock.totp);

  // change the PIN's kind; a second device keeps its own
  const recovery = await vault.newRecoveryCode();
  const other = await store.Vault.open(dir);
  await other.unlockWithRecovery(recovery);
  await other.setDevicePin("2468", deviceB);
  check("store: a new device's PIN kind is read from the PIN (4 digits)", other.pinSpecFor(deviceB.id).length === 4);
  check("store: change PIN to 8 digits", (await errorCode(() => other.changePin("2468", "13572468", deviceB, { kind: "digits", length: 8 }))) === null && other.pinSpecFor(deviceB.id).length === 8);
  check("store: a new PIN of the wrong kind -> bad-pin before the old PIN is tried", (await errorCode(() => other.changePin("0000", "123", deviceB))) === "bad-pin");
  other.lock();
  check("store: 8-digit PIN unlocks", (await errorCode(() => other.unlockWithPin("13572468", deviceB))) === null);
  check("store: device A still uses its password", (await store.Vault.open(dir)).pinSpecFor(deviceA.id).kind === "text");

  // an entry from before 1.11 (no pin, no kdf of its own): 4 digits with lock.kdf
  const legacyDir = path.join(tmp, "legacy");
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacy = await store.Vault.create(legacyDir);
  await legacy.enableLock("1357", deviceA);
  const h = JSON.parse(JSON.stringify(legacy.header));
  const salt = crypto.randomBytes(16);
  const kek = await vc.derivePinKey("1357", deviceA.secret, salt, vc.SCRYPT_PARAMS);
  h.lock.kdf = { alg: "scrypt", ...vc.SCRYPT_PARAMS };
  h.lock.devices = [{ id: deviceA.id, name: "old", salt: salt.toString("base64"), key: vc.seal(kek, legacy.mk, `visubly-vault:${legacy.keyId}:device:${deviceA.id}`), addedAt: "2026-01-01T00:00:00.000Z" }];
  fs.writeFileSync(path.join(legacyDir, "vault.json"), JSON.stringify(h));
  fs.rmSync(path.join(legacyDir, "vault.json.bak"), { force: true });
  const old = await store.Vault.open(legacyDir);
  check("legacy entry: 4 digits", old.pinSpecFor(deviceA.id).length === 4);
  check("legacy entry: unlocks with lock.kdf", (await errorCode(() => old.unlockWithPin("1357", deviceA))) === null && !old.isLocked);
}

function logTests(tmp) {
  let t = 1_800_000_000_000;
  const file = path.join(tmp, "log.json");
  const log = new UnlockLog({ file, now: () => t });
  log.add({ kind: "ok", where: "pc", method: "pin" });
  t += 1000;
  log.add({ kind: "lock", where: "pc", reason: "idle" });
  t += 60000;
  log.add({ kind: "wrong-pin", where: "iphone" });
  t += 5000;
  log.add({ kind: "wrong-pin", where: "iphone", waitMs: 30000 });
  t += 5000;
  log.add({ kind: "wrong-pin", where: "iphone" });
  t += 5000;
  log.add({ kind: "wrong-code", where: "pc" });
  let lines = log.list();
  check("log: newest first, wrong tries in a row from one place merge", lines.length === 4 && lines[0].kind === "wrong-code" && lines[1].kind === "wrong-pin" && lines[1].count === 3 && lines[1].firstAt < lines[1].at);
  check("log: no alert before the next unlock", log.alert() === null);
  t += 1000;
  log.add({ kind: "ok", where: "pc", method: "pin+code" });
  const alert = log.alert();
  check("log: unlock -> alert lists the wrong tries since the last unlock", alert && alert.lines.length === 2 && alert.lines[0].count === 3 && alert.lines[0].where === "iphone");
  const again = new UnlockLog({ file, now: () => t });
  check("log: kept on disk (alert too)", again.list().length === 5 && again.alert() && again.alert().lines.length === 2);
  again.ackAlert();
  check("log: alert acknowledged", new UnlockLog({ file }).alert() === null);
  log.state = null;
  log.add({ kind: "ok", where: "pc", method: "pin" });
  check("log: an unlock without wrong tries before -> no alert", log.alert() === null);
  check("log: junk lines dropped (bad kind, names)", log.add({ kind: "hack", where: "pc" }) === null && !("what" in (log.add({ kind: "change", what: "Phim của tôi.mp4" }) || {})));
  for (let i = 0; i < MAX_LINES + 30; i += 1) { t += MERGE_GAP; log.add({ kind: "lock", reason: "manual" }); }
  check(`log: at most ${MAX_LINES} lines`, log.list().length === MAX_LINES);
  log.clear();
  check("log: clear", log.list().length === 0 && new UnlockLog({ file }).list().length === 0);
  const text = fs.readFileSync(file, "utf8");
  check("log: nothing typed is stored", !/\d{6}/.test(text.replace(/"at":\d+|"firstAt":\d+|"waitMs":\d+/g, "")));
}
const MERGE_GAP = 11 * 60 * 1000;

async function ipcTests(tmp) {
  const { setupVault, VAULT_SETTING_DEFAULTS, sanitizeAccelerator, sanitizeVaultSettings } = require("../src/main/vault-ipc");
  check("accelerator: Ctrl+Alt+L", sanitizeAccelerator("Ctrl+Alt+l") === "Control+Alt+L");
  check("accelerator: F-keys and Shift", sanitizeAccelerator("Control+Shift+F12") === "Control+Shift+F12");
  check("accelerator: refused without Ctrl/Alt, junk, or 2 keys", [sanitizeAccelerator("Shift+L"), sanitizeAccelerator("L"), sanitizeAccelerator("Control+Alt+Enter"), sanitizeAccelerator("Control+Q+L"), sanitizeAccelerator(5)].every((x) => x === null));
  const sv = sanitizeVaultSettings({ vaultTotpAsk: "nope", vaultPanicKey: "Shift+X", vaultLockOnTray: false }, VAULT_SETTING_DEFAULTS);
  check("settings: defaults and sanitizing", sv.vaultTotpAsk === "start12" && sv.vaultPanicKey === "Control+Alt+L" && sv.vaultLockOnTray === false && sv.vaultPanicOn === true && sv.vaultNotifyWrong === true);

  const handlers = new Map();
  const events = [];
  const notes = [];
  let settings = { ...VAULT_SETTING_DEFAULTS, vaultDir: path.join(tmp, "Kho") };
  class FakeNotification { constructor(o) { this.o = o; } show() { notes.push(this.o); } }
  const ctx = {
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    dialog: {}, shell: {}, powerSaveBlocker: { start: () => 1, stop: () => {} }, Notification: FakeNotification,
    safeStorage: { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from("x" + s), decryptString: (b) => b.toString().slice(1) },
    userDataDir: tmp,
    getMainWindow: () => null,
    getSettings: () => settings,
    saveSettings: async (partial) => { settings = { ...settings, ...partial }; return settings; },
    sendToRenderer: (channel, payload) => events.push([channel, payload]),
    log: () => {}
  };
  const v = setupVault(ctx);
  const call = (channel, arg) => handlers.get(channel)({}, arg);
  const state = async () => (await call("vault:getState")).state;
  let secret = null;
  const code = () => totp.totp(secret, Date.now());
  const nextStep = () => { shift += 30000; };
  try {
    await v.start({ protocol: { handle: () => {} }, powerMonitor: { on: () => {} } });
    let r = await call("vault:setFolder", { dir: settings.vaultDir, mode: "create" });
    r = await call("vault:enableLock", { pin: "246810", encryptExisting: false, pinSpec: { kind: "digits", length: 6 } });
    check("ipc: lock with a 6-digit PIN", r.ok, JSON.stringify(r).slice(0, 200));
    let st = await state();
    check("ipc: state says 6 digits, code off", st.pin.kind === "digits" && st.pin.length === 6 && st.totp.on === false);

    r = await call("vault:totpBegin", { pin: "000000" });
    check("ipc: turning the code on asks the PIN", !r.ok && r.error.code === "wrong-pin");
    r = await call("vault:totpBegin", { pin: "246810" });
    check("ipc: QR + key to type", r.ok && r.qr.startsWith("data:image/png;base64,") && /^[A-Z2-7]{4}( [A-Z2-7]{4}){7}$/.test(r.secret) && r.move === false, JSON.stringify(r).slice(0, 120));
    secret = totp.base32Decode(r.secret);
    r = await call("vault:totpConfirm", { code: String((Number(code()) + 500000) % 1e6).padStart(6, "0") });
    check("ipc: a wrong first code is refused", !r.ok && ["wrong-code", "clock"].includes(r.error.code));
    check("ipc: not on yet", (await state()).totp.on === false);
    r = await call("vault:totpConfirm", { code: code() });
    st = await state();
    check("ipc: right code -> on", r.ok && st.totp.on === true && st.totp.codeNext === false, JSON.stringify(r));

    // the default rule: no code until 12 h later or the next app start
    await call("vault:lock", {});
    r = await call("vault:unlock", { pin: "246810" });
    check("ipc: within 12 h of the code, the PIN alone opens", r.ok && !r.needCode && !(await state()).locked, JSON.stringify(r));

    await call("vault:updatePrefs", { totpAsk: "each" });
    await call("vault:lock", {});
    events.length = 0;
    r = await call("vault:unlock", { pin: "246810" });
    st = await state();
    check("ipc 'each': right PIN -> needCode, still locked, pending", r.ok && r.needCode === true && st.locked && st.totp.pending, JSON.stringify(r));
    r = await call("vault:unlockCode", { code: "12345" });
    check("ipc: 5 digits -> bad-code", !r.ok && r.error.code === "bad-code");
    r = await call("vault:unlockCode", { code: code() });
    check("ipc: the code used to turn it on cannot open (same 30 s)", !r.ok && r.error.code === "code-used", JSON.stringify(r));
    nextStep();
    r = await call("vault:unlockCode", { code: code() });
    st = await state();
    check("ipc: fresh code opens the Kho", r.ok && !st.locked && !st.totp.pending, JSON.stringify(r));

    // expiry of the PIN's key
    await call("vault:lock", {});
    r = await call("vault:unlock", { pin: "246810" });
    shift += 4 * 60 * 1000;
    r = await call("vault:unlockCode", { code: code() });
    check("ipc: code more than 3 min after the PIN -> code-expired", !r.ok && r.error.code === "code-expired", JSON.stringify(r));
    // "Quay lại"
    r = await call("vault:unlock", { pin: "246810" });
    await call("vault:unlockCancel", {});
    check("ipc: back from the code step drops the key", !(await state()).totp.pending);
    r = await call("vault:unlockCode", { code: code() });
    check("ipc: …so a code alone opens nothing", !r.ok && r.error.code === "code-expired");

    // wrong codes count with wrong PINs
    await call("vault:unlock", { pin: "246810" });
    let w = null;
    for (let i = 0; i < 6 && !(w && w.error && w.error.waitMs); i++) {
      w = await call("vault:unlockCode", { code: String((Number(code()) + 111111 * (i + 1)) % 1e6).padStart(6, "0") });
      if (w && w.error && w.error.code === "clock") w = null;
    }
    check("ipc: wrong codes reach the wait", w && w.error && w.error.code === "wrong-code" && w.error.waitMs > 0, JSON.stringify(w && w.error));
    r = await call("vault:unlockCode", { code: code() });
    check("ipc: during the wait even the right code waits", !r.ok && r.error.code === "wait");
    shift += 20 * 60 * 1000;
    r = await call("vault:unlock", { pin: "246810" });
    check("ipc: wrong codes did not reset on the right PIN", r.ok && r.needCode && (await state()).waitMs === 0);
    r = await call("vault:unlockCode", { code: code() });
    st = await state();
    check("ipc: opens after the wait; banner lists the wrong tries", r.ok && !st.locked && st.unlockAlert && st.unlockAlert.lines.some((l) => l.kind === "wrong-code" && l.count >= 5), JSON.stringify(st.unlockAlert));
    await call("vault:ackUnlockAlert", {});
    check("ipc: 'Đã biết' clears the banner", (await state()).unlockAlert === null);

    // step-up: sensitive actions want a fresh code even while open
    nextStep();
    r = await call("vault:export", { ids: [], destDir: tmp });
    check("ipc: export out of the Kho without the code -> bad-code", !r.ok && r.error.code === "bad-code");
    r = await call("vault:export", { ids: [], destDir: tmp, code: code() });
    check("ipc: export with the code goes on", r.ok, JSON.stringify(r));
    nextStep();
    r = await call("vault:changePin", { oldPin: "246810", newPin: "1234567a" });
    check("ipc: change PIN: new PIN of the wrong kind -> bad-pin", !r.ok && r.error.code === "bad-pin");
    r = await call("vault:changePin", { oldPin: "246810", newPin: "13572468", pinSpec: { kind: "digits", length: 8 } });
    check("ipc: change PIN without the code -> bad-code", !r.ok && r.error.code === "bad-code");
    r = await call("vault:changePin", { oldPin: "246810", newPin: "13572468", pinSpec: { kind: "digits", length: 8 }, code: code() });
    check("ipc: change PIN to 8 digits with the code", r.ok && (await state()).pin.length === 8, JSON.stringify(r));
    nextStep();
    r = await call("vault:newRecoveryCode", { pin: "13572468", code: code() });
    check("ipc: new recovery code with PIN + code", r.ok && /^[0-9A-Z]{4}(-[0-9A-Z]{4}){7}$/.test(r.recoveryCode));
    const recoveryCode = r.recoveryCode;

    // the iPhone: always the code
    await call("vault:updatePrefs", { totpAsk: "start12" });
    await call("vault:lock", {});
    const remote = v.remote;
    const list = await remote.listForClient();
    check("phone: list says 8 cells and a code step", list.canUnlock && list.unlock && list.unlock.pin.length === 8 && list.unlock.code === true, JSON.stringify(list.unlock));
    notes.length = 0;
    r = await remote.unlock("00000000", { device: "iPhone" });
    check("phone: wrong PIN", !r.ok && r.code === "wrong-pin");
    check("phone: the PC shows a Windows notice", notes.length === 1 && /iPhone/.test(notes[0].body), JSON.stringify(notes));
    r = await remote.unlock("13572468", { device: "iPhone" });
    check("phone: right PIN -> needCode", r.ok && r.needCode === true, JSON.stringify(r));
    r = await call("vault:unlockCode", { code: code() });
    check("phone: the PC cannot finish the phone's unlock", !r.ok && r.error.code === "code-expired");
    nextStep();
    events.length = 0;
    r = await remote.unlockCode(code(), { device: "iPhone" });
    check("phone: code opens; the PC hears it", r.ok && !(await state()).locked && events.some(([c]) => c === "vault:remoteUnlocked"), JSON.stringify(r));

    // the recovery code stands in for the code and may move it to a new phone
    await call("vault:lock", {});
    r = await call("vault:unlockRecovery", { code: recoveryCode });
    st = await state();
    check("recovery: opens without the code, may move it", r.ok && !st.locked && st.totp.recoveryMove, JSON.stringify(r));
    r = await call("vault:totpBegin", {});
    check("recovery: new phone without the old one's code", r.ok && r.move === true, JSON.stringify(r).slice(0, 100));
    secret = totp.base32Decode(r.secret);
    r = await call("vault:totpConfirm", { code: code() });
    check("recovery: moved to the new secret", r.ok && (await state()).totp.on);

    // turn it off
    nextStep();
    r = await call("vault:totpDisable", { code: "000000" });
    check("off: wrong code refused", !r.ok);
    nextStep();
    r = await call("vault:totpDisable", { code: code() });
    st = await state();
    check("off: with the code", r.ok && st.totp.on === false);
    r = await call("vault:export", { ids: [], destDir: tmp });
    check("off: export now asks the PIN instead", !r.ok && r.error.code === "bad-pin");
    r = await call("vault:export", { ids: [], destDir: tmp, pin: "13572468" });
    check("off: …and goes on with it", r.ok);

    // unlock log
    r = await call("vault:unlockLog", {});
    const kinds = new Set(r.lines.map((l) => `${l.kind}:${l.method || l.reason || l.what || ""}`));
    check("log: unlocks, locks, changes and wrong tries are there", ["ok:pin+code", "ok:recovery", "lock:manual", "change:totp-on", "change:totp-moved", "change:totp-off", "change:pin", "wrong-pin:", "wrong-code:"].every((k) => kinds.has(k)), [...kinds].join(" "));
    r = await call("vault:clearUnlockLog", { pin: "00000000" });
    check("log: clearing needs the PIN", !r.ok);
    r = await call("vault:clearUnlockLog", { pin: "13572468" });
    check("log: cleared, one line says so", r.ok && r.lines.length === 1 && r.lines[0].what === "log-cleared");

    // panic and tray
    events.length = 0;
    check("panic: locks", v.panicLock() === true && (await state()).locked && events.some(([c, p]) => c === "vault:locked" && p.reason === "panic"));
    check("panic: nothing to lock -> false", v.panicLock() === false);
    await call("vault:unlock", { pin: "13572468" });
    await call("vault:updatePrefs", { lockOnTray: false });
    check("tray: off -> stays open", v.trayLock() === false && !(await state()).locked);
    await call("vault:updatePrefs", { lockOnTray: true });
    check("tray: on -> locks", v.trayLock() === true && (await state()).locked);
    r = await call("vault:updatePrefs", { panicKey: "Shift+P" });
    check("prefs: a bad panic key is refused", !r.ok && r.error.code === "bad-key");
    r = await call("vault:updatePrefs", { panicKey: "Ctrl+Alt+K" });
    check("prefs: panic key saved", r.ok && (await state()).prefs.panicKey === "Control+Alt+K");
  } catch (error) {
    check("no crash", false, error.stack.split("\n").slice(0, 4).join(" | "));
  } finally {
    try { v.remote.stop(); } catch {}
    try { await v.stopForQuit(); } catch {}
    try { v.shutdown(); } catch {}
  }
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-vault-totp-"));
  try {
    totpTests();
    pinSpecTests();
    await storeTests(tmp);
    logTests(tmp);
    await ipcTests(tmp);
  } catch (error) {
    check("no crash", false, error.stack.split("\n").slice(0, 4).join(" | "));
  }
  setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }, 100);
  console.log(results.join("\n"));
  const failed = results.filter((l) => l.startsWith("FAIL")).length;
  console.log(failed ? `${failed} FAILED` : `ALL PASSED (${results.length})`);
  setTimeout(() => process.exit(failed ? 1 : 0), 300);
})();
