// "Đã nhớ hàng đợi từ lần trước" (1.7.0, bảng L) through the real vault-ipc.js wiring (fake Electron): the queue is
// kept at quit (sealed with the vault key, no readable title or path), waits for the PIN on the next start, comes
// back in its old order and runs; the banner says so. Temp folders only.
// Run: node scripts/test-vault-queue.js
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { setupVault, VAULT_SETTING_DEFAULTS } = require("../src/main/vault-ipc");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${detail ? "  (" + detail + ")" : ""}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function harness(tmp, settingsRef) {
  const handlers = new Map();
  const events = [];
  const ctx = {
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    dialog: {}, shell: {}, powerSaveBlocker: { start: () => 1, stop: () => {} }, Notification: null,
    safeStorage: { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from("x" + s), decryptString: (b) => b.toString().slice(1) },
    userDataDir: path.join(tmp, "userdata"),
    getMainWindow: () => null,
    getSettings: () => settingsRef.value,
    saveSettings: async (partial) => { settingsRef.value = { ...settingsRef.value, ...partial }; return settingsRef.value; },
    sendToRenderer: (channel, payload) => events.push([channel, payload]),
    log: () => {}
  };
  const v = setupVault(ctx);
  const call = async (channel, arg) => handlers.get(channel)({}, arg);
  return { v, call, events };
}

async function until(test, ms = 15000) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (await test()) return true;
    await sleep(50);
  }
  return false;
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-queue-"));
  fs.mkdirSync(path.join(tmp, "userdata"), { recursive: true });
  const src = path.join(tmp, "Nguồn");
  fs.mkdirSync(src, { recursive: true });
  const names = ["Phim riêng A", "Phim riêng B", "Phim riêng C"];
  const files = [...names, "Phim riêng D"].map((n) => {
    const p = path.join(src, `${n}.mp4`);
    fs.writeFileSync(p, crypto.randomBytes(6 * 1024 * 1024));
    return p;
  });
  const settingsRef = { value: { ...VAULT_SETTING_DEFAULTS, vaultDir: path.join(tmp, "Kho"), notifyOnComplete: false } };
  const queueFile = path.join(tmp, "userdata", "vault-queue.json");
  let first = harness(tmp, settingsRef);
  let second = null;
  try {
    await first.v.start({ protocol: { handle: () => {} }, powerMonitor: { on: () => {} } });
    let r = await first.call("vault:setFolder", { dir: settingsRef.value.vaultDir, mode: "create" });
    if (!r.ok) r = await first.call("vault:setFolder", settingsRef.value.vaultDir);
    r = await first.call("vault:enableLock", { pin: "2468", encryptExisting: false });
    check("vault with a PIN", r.ok, JSON.stringify(r).slice(0, 160));

    // Three imports into a folder, the queue paused before they start: then the app quits.
    await first.call("vault:pauseJobs");
    r = await first.call("vault:import", { files: files.map((p) => ({ path: p, group: "Thư mục riêng tư" })), format: "keep" });
    check("four imports queued", r.ok && r.jobIds.length === 4, JSON.stringify(r).slice(0, 160));
    await first.v.stopForQuit();
    const raw = fs.existsSync(queueFile) ? fs.readFileSync(queueFile, "utf8") : "";
    check("quit keeps the queue", raw.length > 0);
    const kept = raw ? JSON.parse(raw) : {};
    check("kept queue is sealed (Kho has a PIN)", Boolean(kept.sealed) && !kept.jobs);
    check("no title, folder or path readable in it", raw && !/Phim riêng|Thư mục riêng tư|Nguồn/.test(raw) && !raw.includes(src.replace(/\\/g, "\\\\")));
    // D ends while the Kho is locked (keys gone, the sealed list cannot be rewritten): only its random id leaves "live".
    check("kept queue lists the job ids still to do", Array.isArray(kept.live) && kept.live.length === 4 && kept.live.every((id) => /^[0-9a-f-]{36}$/.test(id)));
    if (Array.isArray(kept.live)) fs.writeFileSync(queueFile, JSON.stringify({ ...kept, live: kept.live.slice(0, 3) }));
    try { first.v.shutdown(); } catch {}
    try { first.v.remote.stop(); } catch {}
    first = null;

    // Next start: the Kho opens locked; the queue waits for the PIN, then comes back in order and runs.
    second = harness(tmp, settingsRef);
    await second.v.start({ protocol: { handle: () => {} }, powerMonitor: { on: () => {} } });
    let st = (await second.call("vault:getState")).state;
    check("next start: Kho locked", st.locked === true);
    let jobs = (await second.call("vault:jobs")).jobs || [];
    check("locked: nothing restored yet", jobs.length === 0, JSON.stringify(jobs).slice(0, 120));
    r = await second.call("vault:unlock", { pin: "2468" });
    check("unlock with the PIN", r.ok, JSON.stringify(r).slice(0, 160));
    const back = await until(async () => ((await second.call("vault:jobs")).jobs || []).length === 3);
    jobs = (await second.call("vault:jobs")).jobs || [];
    check("after the PIN: the three jobs are back", back, String(jobs.length));
    const order = jobs.slice().sort((a, b) => a.order - b.order).map((j) => j.name);
    check("in their old order", order.join("|") === names.join("|"), order.join("|"));
    check("restored jobs keep their folder", jobs.every((j) => j.source && j.source.group === "Thư mục riêng tư"));
    st = (await second.call("vault:getState")).state;
    check("banner: Đã nhớ hàng đợi", st.restoredQueue && st.restoredQueue.count === 3 && st.restoredQueue.waited === true && st.restoredQueue.at > 0, JSON.stringify(st.restoredQueue));
    const done = await until(async () => ((await second.call("vault:jobs")).jobs || []).every((j) => j.status === "done"), 30000);
    check("the restored queue runs to the end", done, JSON.stringify(((await second.call("vault:jobs")).jobs || []).map((j) => [j.status, j.error && j.error.code])));
    const list = await second.call("vault:list");
    check("a job no longer in live is not done again", !jobs.some((j) => j.name === "Phim riêng D"));
    check("all three videos are in the Kho, in the folder", list.ok && list.items.filter((i) => i.group === "Thư mục riêng tư").length === 3, JSON.stringify(list).slice(0, 160));
    await until(async () => !fs.existsSync(queueFile), 3000);
    check("queue file gone once nothing is left to do", !fs.existsSync(queueFile));
    r = await second.call("vault:dismissRestored");
    st = (await second.call("vault:getState")).state;
    check("Đã hiểu hides the banner", r.ok && !st.restoredQueue);
  } catch (error) {
    check("no crash", false, error.stack.split("\n").slice(0, 3).join(" | "));
  } finally {
    for (const h of [first, second]) {
      if (!h) continue;
      try { h.v.remote.stop(); } catch {}
      try { await h.v.stopForQuit(); } catch {}
      try { h.v.shutdown(); } catch {}
    }
    await sleep(300);
  }
  // QA-06: Kho A quits with a queue; at the next start A's drive is away and another Kho (B) is opened and used.
  // A's queue must not be lost: it comes back when A opens again.
  {
    const qa = path.join(tmp, "qa06");
    fs.mkdirSync(path.join(qa, "userdata"), { recursive: true });
    const srcA = path.join(qa, "src");
    fs.mkdirSync(srcA, { recursive: true });
    const vids = ["A1", "A2", "B1"].map((n) => {
      const p = path.join(srcA, `${n}.mp4`);
      fs.writeFileSync(p, crypto.randomBytes(512 * 1024));
      return p;
    });
    const khoA = path.join(qa, "KhoA");
    const khoB = path.join(qa, "KhoB");
    const ref = { value: { ...VAULT_SETTING_DEFAULTS, vaultDir: khoA, notifyOnComplete: false } };
    let h = harness(qa, ref);
    try {
      await h.v.start({ protocol: { handle: () => {} }, powerMonitor: { on: () => {} } });
      let r = await h.call("vault:setFolder", { dir: khoA, mode: "create" });
      await h.call("vault:pauseJobs");
      r = await h.call("vault:import", { files: vids.slice(0, 2).map((p) => ({ path: p, group: "" })), format: "keep" });
      check("QA-06: two jobs queued in Kho A", r.ok && r.jobIds.length === 2, JSON.stringify(r).slice(0, 120));
      await h.v.stopForQuit();
      try { h.v.shutdown(); } catch {}
      try { h.v.remote.stop(); } catch {}
      // Next start with A's drive away: B is created and a video goes into it.
      fs.renameSync(khoA, `${khoA}-away`);
      h = harness(qa, ref);
      await h.v.start({ protocol: { handle: () => {} }, powerMonitor: { on: () => {} } });
      r = await h.call("vault:setFolder", { dir: khoB, mode: "create" });
      check("QA-06: Kho B opened while A is away", r.ok, JSON.stringify(r).slice(0, 160));
      r = await h.call("vault:import", { files: [{ path: vids[2], group: "" }], format: "keep" });
      const bDone = await until(async () => ((await h.call("vault:jobs")).jobs || []).some((j) => j.status === "done"), 20000);
      await sleep(1500);
      check("QA-06: B's job ran", bDone);
      check("QA-06: A's queue was set aside, not deleted", fs.readdirSync(path.join(qa, "userdata")).some((n) => /^vault-queue-.+\.json$/.test(n)), fs.readdirSync(path.join(qa, "userdata")).join(","));
      // A's drive is back: open A again.
      fs.renameSync(`${khoA}-away`, khoA);
      r = await h.call("vault:setFolder", { dir: khoA, mode: "open" });
      check("QA-06: Kho A opened again", r.ok, JSON.stringify(r).slice(0, 160));
      const back = await until(async () => ((await h.call("vault:jobs")).jobs || []).filter((j) => /A\d/.test(j.name) && j.status !== "done").length === 2, 10000);
      check("QA-06: A's two jobs are back", back, JSON.stringify(((await h.call("vault:jobs")).jobs || []).map((j) => [j.name, j.status])));
    } catch (error) {
      check("QA-06: no crash", false, error.stack.split("\n").slice(0, 3).join(" | "));
    } finally {
      try { h.v.remote.stop(); } catch {}
      try { await h.v.stopForQuit(); } catch {}
      try { h.v.shutdown(); } catch {}
      await sleep(300);
    }
  }
  {
    try { require("node:child_process").execFileSync("attrib", ["-s", "-h", "-r", path.join(tmp, "*"), "/S", "/D"], { stdio: "ignore" }); } catch {}
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (error) { check("temp folder removed", false, error.message); }
  }
  console.log(results.join("\n"));
  const failed = results.filter((l) => l.startsWith("FAIL")).length;
  console.log(failed ? `${failed} FAILED` : `ALL PASSED (${results.length})`);
  setTimeout(() => process.exit(failed ? 1 : 0), 600);
})();
