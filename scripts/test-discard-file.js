// Tests src/main/discard-file.js: "Xoá hẳn file, không qua Thùng rác" (settings.skipRecycleBin).
// Run: node scripts/test-discard-file.js
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { purgeFile, discardFile } = require("../src/main/discard-file");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail ? "  -> " + detail : ""}`);
const err = (code) => Object.assign(new Error(code), { code });

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-discard-"));
  const make = (name) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "video bytes");
    return file;
  };
  try {
    // Setting on: deleted for good, the Recycle Bin is never asked.
    let trashed = [];
    const trash = async (f) => { trashed.push(f); fs.rmSync(f, { force: true }); };
    let file = make("a.mp4");
    let how = await discardFile(file, { purge: true, trash });
    check("on: deleted for good", how === "purged" && !fs.existsSync(file) && trashed.length === 0, how);

    // Setting off: the Recycle Bin, as before.
    file = make("b.mp4");
    how = await discardFile(file, { purge: false, trash });
    check("off: Recycle Bin", how === "trashed" && trashed.length === 1 && trashed[0] === file, how);

    // Off, the Recycle Bin refuses (a drive without one): an error, unless fallbackPurge ("Xoá video").
    file = make("c.mp4");
    const refuse = async () => { throw new Error("no recycle bin"); };
    let threw = "";
    try { await discardFile(file, { purge: false, trash: refuse }); } catch (e) { threw = e.message; }
    check("off, bin refuses: error, file kept", threw === "no recycle bin" && fs.existsSync(file), threw);
    how = await discardFile(file, { purge: false, trash: refuse, fallbackPurge: true });
    check("off, bin refuses, fallbackPurge: deleted", how === "purged-no-bin" && !fs.existsSync(file), how);

    // A file held open a moment is tried again; one already gone counts as deleted.
    let calls = 0;
    const flaky = async (f) => { calls += 1; if (calls < 3) throw err("EBUSY"); fs.rmSync(f); };
    file = make("d.mp4");
    await purgeFile(file, { unlink: flaky, waitMs: 5 });
    check("held a moment: tried again until deleted", calls === 3 && !fs.existsSync(file), String(calls));
    await purgeFile(path.join(dir, "gone.mp4"));
    check("already gone: no error", true);

    // Held for good: gives up after the tries with the error (the caller reports it).
    calls = 0;
    const held = async () => { calls += 1; throw err("EPERM"); };
    file = make("e.mp4");
    threw = "";
    try { await purgeFile(file, { unlink: held, waitMs: 5, tries: 3 }); } catch (e) { threw = e.code; }
    check("held for good: EPERM after 3 tries, file kept", threw === "EPERM" && calls === 3 && fs.existsSync(file), `${threw} ${calls}`);

    // Other errors are not tried again.
    calls = 0;
    const bad = async () => { calls += 1; throw err("EISDIR"); };
    threw = "";
    try { await purgeFile(file, { unlink: bad, waitMs: 5 }); } catch (e) { threw = e.code; }
    check("other errors: no retry", threw === "EISDIR" && calls === 1, `${threw} ${calls}`);

    // A purge that fails with the setting on is not sent to the bin instead.
    trashed = [];
    threw = "";
    try { await discardFile(file, { purge: true, trash, purgeOptions: { unlink: held, waitMs: 5, tries: 2 } }); } catch (e) { threw = e.code; }
    check("on, delete fails: error, nothing in the bin", threw === "EPERM" && trashed.length === 0 && fs.existsSync(file), threw);

    // Wiring: main.js and vault-ipc.js read the app-wide setting, the vault-only key is gone.
    const main = fs.readFileSync(path.join(__dirname, "../src/main/main.js"), "utf8");
    const ipc = fs.readFileSync(path.join(__dirname, "../src/main/vault-ipc.js"), "utf8");
    check("main: skipRecycleBin default off + sanitized", /skipRecycleBin: false/.test(main) && /next\.skipRecycleBin = input\.skipRecycleBin/.test(main));
    check("main: no direct shell.trashItem left outside throwAwayFile", (main.match(/shell\.trashItem\(/g) || []).length === 1 && /trash: \(f\) => shell\.trashItem\(f\)/.test(main));
    check("vault import: default from skipRecycleBin, old key gone", /settings\(\)\.skipRecycleBin === true/.test(ipc) && !/vaultPurgeOriginal/.test(ipc));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(results.join("\n"));
  const failed = results.filter((r) => r.startsWith("FAIL")).length;
  console.log(failed ? `${failed} FAILED` : `${results.length}/${results.length} passed`);
  process.exitCode = failed ? 1 : 0;
})();
