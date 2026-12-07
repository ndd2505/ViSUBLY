// The vault PIN typed on the iPhone Remote (1.6.1), through the real vault-ipc.js wiring (fake Electron):
// canUnlock follows the PC settings, wrong tries share the PC keypad's wait, the PC hears about it.
// Run: node scripts/test-vault-phone-unlock.js
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setupVault, VAULT_SETTING_DEFAULTS } = require("../src/main/vault-ipc");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${detail ? "  (" + detail + ")" : ""}`);

// The limiter keeps the clock it was built with: shift that clock to step past a wait.
const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-phone-unlock-"));
  const handlers = new Map();
  const events = [];
  let settings = { ...VAULT_SETTING_DEFAULTS, vaultDir: path.join(tmp, "Kho") };
  const ctx = {
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    dialog: {}, shell: {}, powerSaveBlocker: { start: () => 1, stop: () => {} }, Notification: null,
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
  try {
    await v.start({ protocol: { handle: () => {} }, powerMonitor: { on: () => {} } });
    let r = await call("vault:setFolder", { dir: settings.vaultDir, mode: "create" });
    if (!r.ok) r = await call("vault:setFolder", settings.vaultDir);
    r = await call("vault:enableLock", { pin: "2468", encryptExisting: false });
    check("vault with a PIN", r.ok, JSON.stringify(r).slice(0, 160));
    const remote = v.remote;
    check("open vault: nothing to unlock from the phone", !remote.canUnlock());
    await call("vault:lock", { force: true });
    let list = await remote.listForClient();
    check("locked: the phone list offers the PIN", list.available === false && list.canUnlock === true);

    await call("vault:updatePrefs", { remoteUnlock: false });
    check("PC setting off → no PIN on the phone", (await remote.listForClient()).canUnlock === false && (await remote.unlock("2468")).code === "no-unlock");
    await call("vault:updatePrefs", { remoteUnlock: true, remote: false });
    check("Kho not shown on the iPhone → no PIN there either", (await remote.listForClient()).canUnlock === false);
    await call("vault:updatePrefs", { remote: true });
    const st = await call("vault:getState");
    check("state carries the setting for the Settings switch", st.ok && st.state && st.state.prefs && st.state.prefs.remoteUnlock === true);

    // wrong tries from the phone and the PC count together
    const w1 = await remote.unlock("1111", { device: "iPhone 15" });
    check("phone: wrong PIN", w1.ok === false && w1.code === "wrong-pin");
    let pc = null;
    for (let i = 0; i < 6 && !(pc && pc.error && pc.error.waitMs); i++) pc = await call("vault:unlock", { pin: "0000" });
    check("PC keypad: wrong tries reach the wait (counted with the phone's)", pc && pc.error && pc.error.waitMs > 0, JSON.stringify(pc && pc.error));
    const blocked = await remote.unlock("2468", { device: "iPhone 15" });
    check("phone during that wait: even the right PIN waits", blocked.ok === false && blocked.code === "wait" && blocked.waitMs > 0, JSON.stringify(blocked));
    // the wait ends (move the limiter clock past it)
    shift = 10 * 60 * 1000;
    {
      events.length = 0;
      const ok = await remote.unlock("2468", { device: "iPhone 15" });
      check("right PIN from the phone opens the vault", ok.ok === true && !(await call("vault:getState")).state.locked, JSON.stringify(ok));
      check("the PC is told which phone opened it", events.some(([c, p]) => c === "vault:remoteUnlocked" && p.device === "iPhone 15"));
      check("…and gets the new state", events.some(([c, p]) => c === "vault:state" && p && p.locked === false));
      list = await remote.listForClient();
      check("phone list is the open vault now", list.available === true && list.canLock === true);
    }
  } catch (error) {
    check("no crash", false, error.stack.split("\n").slice(0, 3).join(" | "));
  } finally {
    try { v.remote.stop(); } catch {}
    try { await v.stopForQuit(); } catch {}
    setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }, 100);
  }
  console.log(results.join("\n"));
  const failed = results.filter((l) => l.startsWith("FAIL")).length;
  console.log(failed ? `${failed} FAILED` : `ALL PASSED (${results.length})`);
  setTimeout(() => process.exit(failed ? 1 : 0), 300);
})();
