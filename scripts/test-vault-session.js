// Tests for the Vault auto-lock rules (vault-session.js), wrong-PIN back-off + device key (vault-device.js),
// and the pure helpers of vault-ipc.js (Range parsing, settings). Run: node scripts/test-vault-session.js
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { VaultSession } = require("../src/main/vault-session");
const { DeviceStore, AttemptLimiter } = require("../src/main/vault-device");
const { parseRange, sanitizeVaultSettings, VAULT_SETTING_DEFAULTS } = require("../src/main/vault-ipc");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail ? "  -> " + detail : ""}`);

// Fake clock + timers: advance(ms) fires due timers in order.
function fakeTime() {
  let now = 1_000_000;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimer: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    }
  };
}

function makeSession(opts = {}) {
  const t = fakeTime();
  let jobs = false;
  const locks = [];
  const session = new VaultSession({ now: t.now, setTimer: t.setTimer, clearTimer: t.clearTimer, jobsActive: () => jobs, ...opts });
  session.on("lock", (reason) => {
    locks.push(reason);
    session.locked();
  });
  return { t, session, locks, setJobs: (v) => { jobs = v; } };
}

const MIN = 60000;

// --- auto-lock after idle --------------------------------------------------------------------------------
{
  const { t, session, locks } = makeSession({ autoLockMin: 15 });
  session.unlocked();
  t.advance(14 * MIN);
  check("not locked before 15 min", locks.length === 0);
  t.advance(1 * MIN + 10);
  check("locked after 15 min idle", locks[0] === "idle");
}
{
  const { t, session, locks } = makeSession({ autoLockMin: 5 });
  session.unlocked();
  t.advance(4 * MIN);
  session.touch();
  t.advance(4 * MIN);
  check("activity pushes the idle timer", locks.length === 0);
  t.advance(1 * MIN + 10);
  check("locks 5 min after the last activity", locks[0] === "idle");
}
{
  const { t, session, locks } = makeSession({ autoLockMin: 5 });
  session.unlocked();
  session.setPlayback(true);
  t.advance(60 * MIN);
  check("never locks while a vault video plays", locks.length === 0);
  session.setPlayback(false);
  t.advance(5 * MIN + 10);
  check("locks 5 min after playback paused", locks[0] === "idle");
}
{
  const { t, session, locks } = makeSession({ autoLockMin: 0 });
  session.unlocked();
  t.advance(24 * 60 * MIN);
  check("0 = only when the app closes", locks.length === 0 && session.status().lockAt === null);
}
{
  const { t, session, locks, setJobs } = makeSession({ autoLockMin: 5 });
  session.unlocked();
  setJobs(true);
  t.advance(10 * MIN);
  check("idle timeout waits for running jobs", locks.length === 0 && session.status().pending === "idle");
  setJobs(false);
  session.onJobsIdle();
  check("then locks when the jobs finish", locks[0] === "idle");
}
{
  const { t, session, locks } = makeSession({ autoLockMin: 15 });
  session.unlocked();
  t.advance(1 * MIN);
  session.configure({ autoLockMin: 5 });
  t.advance(4 * MIN + 10);
  check("changing the setting re-arms the timer", locks[0] === "idle");
}

// --- Windows events -------------------------------------------------------------------------------------
{
  const { session, locks, setJobs } = makeSession();
  session.unlocked();
  setJobs(true);
  session.onSuspend();
  check("sleep locks right away, even with jobs", locks[0] === "suspend");
}
{
  const { session, locks, setJobs } = makeSession();
  session.unlocked();
  session.onScreenLock();
  check("screen lock locks right away when idle", locks[0] === "screen-lock");
  session.unlocked();
  setJobs(true);
  session.onScreenLock();
  check("screen lock with jobs waits", locks.length === 1 && session.status().pending === "screen-lock");
  setJobs(false);
  session.onJobsIdle();
  check("then locks when the jobs finish", locks[1] === "screen-lock");
}
{
  const { session, locks } = makeSession({ lockOnScreenLock: false });
  session.unlocked();
  session.onScreenLock();
  check("screen lock setting off", locks.length === 0);
}
{
  const { session, locks } = makeSession();
  session.onSuspend();
  session.onScreenLock();
  check("nothing happens while already locked", locks.length === 0);
}

// --- device store + wrong-PIN back-off ------------------------------------------------------------------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-vault-session-"));
try {
  const file = path.join(dir, "vault-device.json");
  // Fake DPAPI: XOR with a constant, so the stored bytes differ from the secret.
  const xor = (b) => Buffer.from(b.map((x) => x ^ 0x5a));
  const make = (ok = true) => new DeviceStore({ file, canProtect: () => ok, protect: xor, unprotect: xor });
  const a = make().device();
  check("device identity created + protected", a.id && a.secret.length === 32 && a.protected);
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  check("secret not stored in clear", Buffer.from(raw.secret, "base64").equals(xor(a.secret)) && !Buffer.from(raw.secret, "base64").equals(a.secret));
  const b = make().device();
  check("same identity after restart", b.id === a.id && b.secret.equals(a.secret));
  const broken = new DeviceStore({ file, canProtect: () => true, protect: xor, unprotect: () => { throw new Error("DPAPI: wrong user"); } });
  const c = broken.device();
  check("undecryptable secret -> new identity (recovery code needed)", c.id !== a.id && !c.secret.equals(a.secret));
  // QA-02: the old key is kept aside (restoring Windows' key later can still open it), never just overwritten.
  const aside = fs.readdirSync(dir).filter((n) => /^vault-device\.unreadable-.+\.json$/.test(n));
  check("undecryptable secret: the old file is kept aside", aside.length === 1 && JSON.parse(fs.readFileSync(path.join(dir, aside[0]), "utf8")).id === a.id, aside.join(","));
  const cFile = fs.readFileSync(file, "utf8");
  // Held file (EBUSY at login, antivirus): read again, then "try later"; the file is not replaced.
  let reads = 0;
  const heldRead = () => { reads += 1; throw Object.assign(new Error("busy"), { code: "EBUSY" }); };
  const held = new DeviceStore({ file, canProtect: () => true, protect: xor, unprotect: xor, readOptions: { tries: 3, waitMs: 5, readFile: heldRead } });
  let heldError = null;
  try { held.device(); } catch (error) { heldError = error; }
  check("held device file -> tried again, then device-busy; nothing written", heldError && heldError.code === "device-busy" && reads === 3 && fs.readFileSync(file, "utf8") === cFile, heldError && heldError.message);
  check("held device file: the wrong-PIN counter still answers", held.getAttempts("v9").count === 0);
  // Protected key while Windows protection is not ready yet: wait, never replace it.
  const early = new DeviceStore({ file, canProtect: () => false, protect: xor, unprotect: xor });
  let earlyError = null;
  try { early.device(); } catch (error) { earlyError = error; }
  check("protection not ready -> device-busy, the key file is untouched", earlyError && earlyError.code === "device-busy" && fs.readFileSync(file, "utf8") === cFile);
  check("…and it reads fine once protection is there", make().device().id === c.id);
  // Damaged file (not JSON): kept aside, new identity.
  fs.writeFileSync(file, "{ half a fi");
  const damaged = make().device();
  check("damaged file -> kept aside, new identity", damaged.id !== c.id && fs.readdirSync(dir).filter((n) => /^vault-device\.unreadable-/.test(n)).length === 2);

  let now = 5_000_000;
  const limiterStore = make();
  const limiter = new AttemptLimiter({ store: limiterStore, now: () => now });
  for (let i = 0; i < 4; i += 1) limiter.fail("v1");
  check("4 wrong PINs: no wait yet", limiter.check("v1").allowed);
  let r = limiter.fail("v1");
  check("5th wrong PIN waits 30 s", r.waitMs === 30000 && !limiter.check("v1").allowed);
  now += 30001;
  r = limiter.fail("v1");
  check("6th waits 60 s", r.waitMs === 60000);
  const restarted = new AttemptLimiter({ store: make(), now: () => now });
  check("waiting survives an app restart", !restarted.check("v1").allowed);
  for (let i = 0; i < 20; i += 1) r = limiter.fail("v1");
  check("wait capped at 15 min", r.waitMs === 15 * MIN);
  check("other vaults unaffected", limiter.check("v2").allowed);
  limiter.success("v1");
  check("right PIN resets the counter", limiter.check("v1").allowed && limiter.check("v1").failures === 0);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- Range header ---------------------------------------------------------------------------------------
check("no range", parseRange(null, 100) === null);
check("bytes=0-", JSON.stringify(parseRange("bytes=0-", 100)) === "[0,99]");
check("bytes=10-19", JSON.stringify(parseRange("bytes=10-19", 100)) === "[10,19]");
check("end past size is clamped", JSON.stringify(parseRange("bytes=90-500", 100)) === "[90,99]");
check("suffix range", JSON.stringify(parseRange("bytes=-10", 100)) === "[90,99]");
check("start past size invalid", parseRange("bytes=100-", 100) === "invalid");
check("garbage invalid", parseRange("items=1-2", 100) === "invalid" && parseRange("bytes=-", 100) === "invalid");
check("first of multiple ranges", JSON.stringify(parseRange("bytes=0-9, 20-29", 100)) === "[0,9]");

// --- settings sanitizing --------------------------------------------------------------------------------
const base = { ...VAULT_SETTING_DEFAULTS };
const good = sanitizeVaultSettings({ vaultDir: "E:\\Kho", vaultFormat: "hevc", vaultAutoLockMin: 30, vaultLockOnScreenLock: false, vaultDeleteOriginal: true, vaultKnownDirs: ["F:\\Old", "F:\\Old", "relative"] }, base);
check("valid vault settings kept", good.vaultDir === path.normalize("E:\\Kho") && good.vaultFormat === "hevc" && good.vaultAutoLockMin === 30 && good.vaultLockOnScreenLock === false && good.vaultDeleteOriginal === true);
check("known dirs: absolute + unique", good.vaultKnownDirs.length === 1);
const bad = sanitizeVaultSettings({ vaultDir: "relative\\dir", vaultFormat: "vp9", vaultAutoLockMin: 7 }, base);
check("invalid vault settings fall back", bad.vaultDir === "" && bad.vaultFormat === "keep" && bad.vaultAutoLockMin === 15);

console.log(results.join("\n"));
const failed = results.filter((line) => line.startsWith("FAIL")).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
