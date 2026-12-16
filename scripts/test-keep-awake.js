// "Giữ máy chạy tới khi xong" really keeps the PC awake (16/12, 1.9.1): src/main/keep-awake.js runs
// `visubly-upscaler.exe keep-awake` (a SYSTEM_REQUIRED power request) while any kind of work holds it.
// Part 1 (no helper needed, CI): the holder logic with a fake spawn.
// Part 2 (--real, needs vendor/upscaler from build:vendor): the real helper shows under SYSTEM in powercfg /requests,
// goes away when released, and ends by itself when its parent process is gone.
// Also static checks that downloads, the Kho, the upscale tab and Remote all hold it.
// Run: node scripts/test-keep-awake.js [--real]
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { spawn, spawnSync } = require("node:child_process");
const { createKeepAwake } = require("../src/main/keep-awake");

const ROOT = path.join(__dirname, "..");
const results = [];
const check = (name, ok, detail = "") => {
  const line = `${ok ? "ok  " : "FAIL"} - ${name}${ok || !detail ? "" : "  (" + String(detail).slice(0, 300) + ")"}`;
  results.push(line);
  console.log(line);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeSpawner() {
  const procs = [];
  const fn = (file, args) => {
    const p = new EventEmitter();
    p.file = file;
    p.args = args;
    p.ended = false;
    p.killed = false;
    p.stdin = new EventEmitter();
    p.stdin.end = () => {
      p.ended = true;
      setImmediate(() => p.emit("exit", 0));
    };
    p.kill = () => { p.killed = true; };
    procs.push(p);
    return p;
  };
  fn.procs = procs;
  return fn;
}

async function part1() {
  const helper = __filename; // any file that exists
  const sp = fakeSpawner();
  const logs = [];
  const ka = createKeepAwake({ helperPath: helper, spawn: sp, log: (l, m) => logs.push(`${l} ${m}`), parentPid: 4242, retryMs: 20 });
  check("nothing held: no helper", sp.procs.length === 0 && !ka.held());
  ka.hold("downloads", true);
  check("a hold starts the helper with keep-awake --parent", sp.procs.length === 1 && sp.procs[0].args.join(" ") === "keep-awake --parent 4242" && ka.held());
  ka.hold("vault", true);
  ka.hold("downloads", true);
  check("more holds, same helper", sp.procs.length === 1 && ka.tags().sort().join(",") === "downloads,vault");
  ka.hold("downloads", false);
  check("one tag still holds: the helper stays", !sp.procs[0].ended && ka.held());
  ka.hold("vault", false);
  check("last release: stdin closed (the helper ends)", sp.procs[0].ended && !ka.held());
  ka.hold("vault", false);
  check("releasing twice does nothing", sp.procs.length === 1);

  // The helper dies while held: started again.
  ka.hold("upscale", true);
  check("held again: a new helper", sp.procs.length === 2);
  sp.procs[1].emit("exit", 1);
  await sleep(60);
  check("the helper ended on its own while held: started again", sp.procs.length === 3 && ka.held());
  // It keeps dying: given up after 5 starts within a minute.
  for (let i = 0; i < 6; i += 1) {
    const last = sp.procs[sp.procs.length - 1];
    last.emit("exit", 1);
    await sleep(40);
  }
  check("a helper that keeps ending is given up (5 starts a minute)", sp.procs.length === 5 && logs.some((l) => /given up/.test(l)), `${sp.procs.length} starts`);
  ka.dispose();

  // No helper (dev without build:vendor): nothing started, one warning.
  const sp2 = fakeSpawner();
  const logs2 = [];
  const ka2 = createKeepAwake({ helperPath: path.join(ROOT, "no-such-helper.exe"), spawn: sp2, log: (l, m) => logs2.push(`${l} ${m}`) });
  ka2.hold("downloads", true);
  ka2.hold("vault", true);
  check("no helper: nothing started, one warning", sp2.procs.length === 0 && logs2.filter((l) => /not found/.test(l)).length === 1);

  // spawn throws: retried, no crash.
  let tries = 0;
  const ka3 = createKeepAwake({ helperPath: helper, spawn: () => { tries += 1; throw new Error("EACCES"); }, log: () => {}, retryMs: 10 });
  ka3.hold("downloads", true);
  await sleep(80);
  check("spawn throws: retried without a crash", tries >= 2, `${tries} tries`);
  ka3.dispose();

  // dispose ends the helper and ignores later holds (app quitting).
  const sp4 = fakeSpawner();
  const ka4 = createKeepAwake({ helperPath: helper, spawn: sp4, log: () => {} });
  ka4.hold("remote", true);
  ka4.dispose();
  ka4.hold("downloads", true);
  check("dispose ends the helper, later holds do nothing", sp4.procs.length === 1 && sp4.procs[0].ended && !ka4.held());
}

function staticChecks() {
  const main = fs.readFileSync(path.join(ROOT, "src/main/main.js"), "utf8");
  const vault = fs.readFileSync(path.join(ROOT, "src/main/vault-ipc.js"), "utf8");
  const upscale = fs.readFileSync(path.join(ROOT, "src/main/upscale-ipc.js"), "utf8");
  const program = fs.readFileSync(path.join(ROOT, "tools/upscaler/Program.cs"), "utf8");
  check("static: downloads hold it", /keepAwake\.hold\("downloads", busy\)/.test(main));
  check("static: Remote holds and releases it", /keepAwake\.hold\("remote", true\)/.test(main) && /keepAwake\.hold\("remote", false\)/.test(main));
  check("static: the Kho holds it", /ctx\.keepAwake\.hold\("vault",/.test(vault));
  check("static: the upscale tab holds it", /ctx\.keepAwake\.hold\("upscale", active\)/.test(upscale));
  check("static: ends on quit", /keepAwake\.dispose\(\)/.test(main));
  check("static: the helper has the keep-awake command", /"keep-awake" => KeepAwake\.Run/.test(program));
  // Created before the vault / upscale set-up that take it (a later const would throw at start: TDZ).
  const made = main.indexOf("const keepAwake = createKeepAwake(");
  check("static: created before setupUpscale / setupVault use it", made > 0 && made < main.indexOf("setupUpscale({") && made < main.indexOf("setupVault({"));
}

function systemRequests() {
  const out = String(spawnSync("powercfg", ["/requests"], { encoding: "utf8" }).stdout || "");
  const block = out.split(/\r?\n\s*\r?\n/).find((b) => /^\s*SYSTEM:/m.test(b)) || "";
  return block;
}

async function part2() {
  const exe = path.join(ROOT, "vendor", "upscaler", "visubly-upscaler.exe");
  if (!fs.existsSync(exe)) {
    check("--real: vendor/upscaler/visubly-upscaler.exe exists (npm run build:vendor)", false);
    return;
  }
  const ka = createKeepAwake({ helperPath: exe, log: () => {} });
  ka.hold("downloads", true);
  await sleep(1500);
  check("--real: held -> SYSTEM request from the helper", /visubly-upscaler\.exe/i.test(systemRequests()), systemRequests());
  ka.hold("downloads", false);
  await sleep(1500);
  check("--real: released -> the request is gone", !/visubly-upscaler\.exe/i.test(systemRequests()), systemRequests());

  // The parent dies without a word: the helper ends by itself (checks every 5 s).
  const parent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const child = spawn(exe, ["keep-awake", "--parent", String(parent.pid)], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  let exited = false;
  child.on("exit", () => { exited = true; });
  await sleep(1500);
  check("--real: a helper for another parent holds too", /visubly-upscaler\.exe/i.test(systemRequests()));
  parent.kill();
  const t0 = Date.now();
  while (!exited && Date.now() - t0 < 12000) await sleep(200);
  check("--real: the parent is gone -> the helper ends by itself", exited, `${Date.now() - t0} ms`);
  if (!exited) { try { child.kill(); } catch {} }
  await sleep(500);
  check("--real: nothing left under SYSTEM", !/visubly-upscaler\.exe/i.test(systemRequests()), systemRequests());
}

(async () => {
  await part1();
  staticChecks();
  if (process.argv.includes("--real")) await part2();
  const failed = results.filter((l) => l.startsWith("FAIL")).length;
  console.log(failed ? `${failed} FAILED` : `all ${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
