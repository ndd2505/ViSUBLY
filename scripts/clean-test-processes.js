// Finds processes left behind by test runs of the app (E2E harnesses, Claude sessions) and ends the orphaned ones.
// Leftover test renderers once kept ~40 % of the CPU busy for hours and looked like app lag, so packaging
// (`npm run package:win`) runs this with --kill first.
//
// A test run = the app (electron.exe / Visubly Studio.exe) started with a --user-data-dir in %TEMP% or with a
// --remote-debugging-port, plus everything it started (ffmpeg, the engine, conhost). FFmpeg / engine processes
// whose command line points into a test folder (%TEMP%\claude\…, a scratchpad, visubly-e2e…) count too once their
// parent is gone. A run is orphaned when the process that started it is gone; a run whose driver is still alive
// is in use: it is listed, and ended only with --all.
// Never touched: the installed app (data in %APPDATA%), a dev run (`npm start`, data in .runtime), anything they
// started even when it works in %TEMP% (Remote HLS, thumbnails), and this script's own process tree.
//
// Run: node scripts/clean-test-processes.js                 list only
//      node scripts/clean-test-processes.js --kill          end orphaned runs, then check they are gone
//      node scripts/clean-test-processes.js --kill --all    also end runs that are still in use
"use strict";

const { spawnSync } = require("node:child_process");

const APP_EXE = /^(electron|visubly studio)\.exe$/i;
const TOOL_EXE = /^(ffmpeg|ffprobe|python|pythonw|nvidia-smi|visubly-[\w.-]+|hls2mp4[\w.-]*)\.exe$/i;
const TEMP_DIR = /[\\/]appdata[\\/]local[\\/]temp[\\/]/i;
const TEST_DIR = /[\\/]temp[\\/]claude[\\/]|[\\/]scratchpad[\\/]|visubly-e2e/i;

function userDataDir(cmd) {
  const m = /--user-data-dir=(?:"([^"]+)"|(\S+))/i.exec(cmd || "");
  return m ? m[1] || m[2] : "";
}

/** The app started for a test: its data folder is in %TEMP%, or a harness drives it over the debug port. */
function appTestMark(p) {
  if (!APP_EXE.test(p.name || "")) return false;
  const dir = userDataDir(p.cmd);
  return Boolean(dir && TEMP_DIR.test(dir)) || /--remote-debugging-port=/i.test(p.cmd || "");
}

/**
 * Groups test processes into runs. `list`: [{ pid, ppid, name, cmd, created }] (created: ISO time or "").
 * Returns [{ root, members: [pid…], orphan, why }]; root = the top test process of the run.
 */
function classify(list, { selfPid = 0 } = {}) {
  const byPid = new Map(list.map((p) => [p.pid, p]));
  const children = new Map();
  for (const p of list) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p);
  }
  // A parent id that now belongs to a younger process was reused: the real parent is gone.
  const parentOf = (p) => {
    const parent = byPid.get(p.ppid);
    if (!parent || parent.pid === p.pid) return null;
    if (parent.created && p.created && parent.created > p.created) return null;
    return parent;
  };
  const ancestors = (p) => {
    const out = [];
    const seen = new Set([p.pid]);
    for (let a = parentOf(p); a && !seen.has(a.pid); a = parentOf(a)) {
      out.push(a);
      seen.add(a.pid);
    }
    return out;
  };
  const self = selfPid ? byPid.get(selfPid) : null;
  const protectedPids = new Set(self ? [self.pid, ...ancestors(self).map((a) => a.pid)] : []);

  const test = new Set(list.filter(appTestMark).map((p) => p.pid));
  // The app's main process carries no flags of its own: it belongs to the run its own children mark.
  for (const p of list) {
    if (test.has(p.pid) || !APP_EXE.test(p.name || "")) continue;
    if ((children.get(p.pid) || []).some((c) => test.has(c.pid) && c.name.toLowerCase() === p.name.toLowerCase())) test.add(p.pid);
  }
  // FFmpeg / engine left in a test folder after their app went away.
  for (const p of list) {
    if (test.has(p.pid) || !TOOL_EXE.test(p.name || "") || !TEST_DIR.test(p.cmd || "")) continue;
    if (!parentOf(p)) test.add(p.pid);
  }

  const roots = new Map();
  for (const pid of test) {
    let root = byPid.get(pid);
    for (let up = parentOf(root); up && test.has(up.pid); up = parentOf(root)) root = up;
    roots.set(root.pid, root);
  }
  const runs = [];
  for (const root of roots.values()) {
    const above = ancestors(root);
    // Started by the installed app or a dev run (it is not marked as a test): theirs, not a leftover.
    if (above.some((a) => APP_EXE.test(a.name || "") && !test.has(a.pid))) continue;
    const members = [];
    const stack = [root];
    while (stack.length) {
      const p = stack.pop();
      if (members.includes(p.pid)) continue;
      members.push(p.pid);
      for (const c of children.get(p.pid) || []) if (parentOf(c) === p) stack.push(c);
    }
    if (members.some((pid) => protectedPids.has(pid))) continue;
    const parent = parentOf(root);
    runs.push({
      root: root.pid,
      members,
      orphan: !parent,
      why: parent ? `started by ${parent.name} ${parent.pid}, still running` : `its parent ${root.ppid} is gone`
    });
  }
  return runs.sort((a, b) => a.root - b.root);
}

function listProcesses() {
  const ps = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = [string]$_.Name; cmd = [string]$_.CommandLine; created = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' } } } | ConvertTo-Json -Compress"
  ].join("; ");
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  if (r.status !== 0 || !r.stdout.trim()) throw new Error(`could not list processes: ${(r.stderr || "").trim().slice(0, 300)}`);
  const data = JSON.parse(r.stdout);
  return (Array.isArray(data) ? data : [data]).map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name || "", cmd: p.cmd || "", created: p.created || "" }));
}

function describe(run, byPid) {
  const root = byPid.get(run.root);
  const dir = userDataDir(root.cmd);
  const where = dir || (root.cmd || "").slice(0, 140);
  return `${run.orphan ? "orphaned" : "in use  "}  ${root.name} ${root.pid} (+${run.members.length - 1})  since ${root.created.slice(0, 16).replace("T", " ")} UTC  ${run.why}\n            ${where}`;
}

function main() {
  const kill = process.argv.includes("--kill");
  const all = process.argv.includes("--all");
  if (process.platform !== "win32") {
    console.log("clean-test-processes: Windows only, nothing to do.");
    return 0;
  }
  const list = listProcesses();
  const byPid = new Map(list.map((p) => [p.pid, p]));
  const runs = classify(list, { selfPid: process.pid });
  if (!runs.length) {
    console.log("No test processes running.");
    return 0;
  }
  for (const run of runs) console.log(describe(run, byPid));
  const targets = runs.filter((r) => r.orphan || all);
  const inUse = runs.filter((r) => !r.orphan && !all);
  if (!kill) {
    console.log(`\n${targets.length} run(s) would be ended with --kill${inUse.length ? `, ${inUse.length} still in use (--all ends them too)` : ""}.`);
    return 0;
  }
  const want = new Map();
  for (const run of targets) {
    spawnSync("taskkill", ["/PID", String(run.root), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    for (const pid of run.members) want.set(pid, byPid.get(pid).created);
  }
  // taskkill /T misses children whose parent already died: end what is left one by one, then check.
  let left = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    left = listProcesses().filter((p) => want.has(p.pid) && want.get(p.pid) === p.created);
    if (!left.length) break;
    for (const p of left) spawnSync("taskkill", ["/PID", String(p.pid), "/F"], { stdio: "ignore", windowsHide: true });
    spawnSync("powershell.exe", ["-NoProfile", "-Command", "Start-Sleep -Milliseconds 800"], { windowsHide: true });
  }
  console.log(`\nEnded ${targets.length} run(s), ${want.size} process(es).`);
  if (inUse.length) console.log(`Still in use (left running): ${inUse.map((r) => `${byPid.get(r.root).name} ${r.root}`).join(", ")}. End them with --kill --all once their tests are done.`);
  if (left.length) {
    console.error(`Could not end: ${left.map((p) => `${p.name} ${p.pid}`).join(", ")}`);
    return 1;
  }
  return 0;
}

if (require.main === module) process.exit(main());

module.exports = { classify, appTestMark, userDataDir };
