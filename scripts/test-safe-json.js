// Small JSON files that must not be lost (16/12, QA-02/10/11/12): src/main/safe-json.js and the files that use it
// (watch-state "Xem tiếp", settings in main.js). No Electron. Run: node scripts/test-safe-json.js
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readJsonFile, keepAside, writeJsonAtomic } = require("../src/main/safe-json");
const { createWatchState } = require("../src/main/watch-state");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail ? `  (${detail})` : ""}`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-safe-json-"));
try {
  const file = path.join(dir, "a.json");
  check("missing file -> missing, no error", readJsonFile(file).missing === true);
  writeJsonAtomic(file, { x: 1 });
  check("atomic write reads back, no side file", readJsonFile(file).data.x === 1 && !fs.readdirSync(dir).some((n) => n.endsWith(".tmp")));
  fs.writeFileSync(file, "\uFEFF{\"y\":2}");
  check("a BOM is read past", readJsonFile(file).data && readJsonFile(file).data.y === 2);
  fs.writeFileSync(file, "{ half");
  const bad = readJsonFile(file);
  check("damaged JSON -> error, not busy", bad.error && bad.busy === false);
  let calls = 0;
  const held = readJsonFile(file, { tries: 4, waitMs: 5, readFile: () => { calls += 1; throw Object.assign(new Error("held"), { code: "EBUSY" }); } });
  check("held file: read 4 times, then error + busy", held.error && held.busy === true && calls === 4);
  calls = 0;
  const later = readJsonFile(file, { tries: 4, waitMs: 5, readFile: () => { calls += 1; if (calls < 3) throw Object.assign(new Error("held"), { code: "EBUSY" }); return "{\"ok\":true}"; } });
  check("held for a moment: the third try reads it", later.data && later.data.ok === true && calls === 3);
  const other = readJsonFile(file, { readFile: () => { throw Object.assign(new Error("no"), { code: "EISDIR" }); } });
  check("other read errors are not retried", other.error && other.busy === false);
  const aside = keepAside(file);
  check("keepAside copies next to it as <name>.unreadable-<time>.json", aside && /a\.unreadable-.+\.json$/.test(aside) && fs.readFileSync(aside, "utf8") === "{ half" && fs.existsSync(file));

  // "Xem tiếp": nothing written when nothing changed; an unreadable file is kept and not replaced by an empty list.
  const wfile = path.join(dir, "watch-state.json");
  const w1 = createWatchState({ file: wfile });
  w1.flush();
  check("watch state: a flush with no change writes nothing", !fs.existsSync(wfile));
  w1.save({ id: "id1", path: "C:\\v.mp4", name: "v", position: 120, duration: 600 });
  w1.flush();
  const saved = fs.existsSync(wfile) ? fs.readFileSync(wfile, "utf8") : "";
  check("watch state: a change is written", saved.includes("id1"), saved.slice(0, 80));
  fs.writeFileSync(wfile, "{ not json");
  const logs = [];
  const w2 = createWatchState({ file: wfile, log: (level, message) => logs.push(`${level} ${message}`) });
  w2.flush(); // as before-quit does, also in a second instance
  check("watch state: unreadable file not overwritten by a quit", fs.readFileSync(wfile, "utf8") === "{ not json");
  check("watch state: unreadable file kept aside and logged", fs.readdirSync(dir).some((n) => /^watch-state\.unreadable-/.test(n)) && logs.some((l) => /unreadable/.test(l)), logs.join(" | "));

  // main.js: settings read through safe-json, the read-only flag declared before the early start code uses it.
  const main = fs.readFileSync(path.join(__dirname, "..", "src", "main", "main.js"), "utf8").replace(/\r\n/g, "\n");
  const load = main.slice(main.indexOf("function loadSettings("), main.indexOf("\n}\n", main.indexOf("function loadSettings(")));
  check("main.js: settings are read with retries and kept aside, never defaults over a held file", /readJsonFile\(settingsPath\)/.test(load) && /keepAside\(settingsPath\)/.test(load) && /settingsReadOnly/.test(load));
  const flagAt = main.indexOf("let settingsReadOnly");
  const firstUse = main.search(/\n\s+settings = loadSettings\(|\n\s+let settings = loadSettings\(|loadSettings\(legacy|loadSettings\(migrat/);
  check("main.js: settingsReadOnly is declared before the start code reads the settings (no TDZ)", flagAt > 0 && firstUse > flagAt, `${flagAt} vs ${firstUse}`);
  check("main.js: Windows ending the session saves the queues (session-end)", /mainWindow\.on\("session-end", saveForSessionEnd\)/.test(main));
  check("main.js: Khởi động lại ngay goes through quitNow", /ipcMain\.handle\("app:relaunch"[\s\S]{0,400}quitNow\(\)/.test(main) && /if \(relaunchAfterQuit\) app\.relaunch\(\)/.test(main));
  check("main.js: a test runtime never takes the old dev queue", /if \(process\.env\.VISUBLY_RUNTIME_DIR\) return result;/.test(main));
} catch (error) {
  check("no crash", false, error.stack.split("\n").slice(0, 3).join(" | "));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(results.join("\n"));
const failed = results.filter((l) => l.startsWith("FAIL")).length;
console.log(failed ? `${failed} FAILED` : `ALL PASSED (${results.length})`);
process.exitCode = failed ? 1 : 0;
