// clean-test-processes.js: which processes count as a leftover test run, and which are never touched.
// Run: node scripts/test-clean-test-processes.js
"use strict";

const { classify } = require("./clean-test-processes");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${detail ? "  (" + detail + ")" : ""}`);

const T = (h) => `2026-12-07T${String(h).padStart(2, "0")}:00:00.0000000Z`;
const TEMP = "C:\\Users\\U\\AppData\\Local\\Temp";
const ELECTRON = "D:\\Projects\\ViSUBLY\\node_modules\\electron\\dist\\electron.exe";
const APP = "E:\\Visubly Studio\\Visubly Studio.exe";
const p = (pid, ppid, name, cmd, h) => ({ pid, ppid, name, cmd, created: T(h) });
const ud = (dir) => `--user-data-dir="${dir}"`;

const list = [
  p(4, 0, "System", "", 0),
  p(100, 4, "explorer.exe", "C:\\Windows\\explorer.exe", 1),
  // the installed app: data in %APPDATA%, its FFmpeg works in %TEMP% (Remote HLS) — never a test
  p(200, 100, "Visubly Studio.exe", `"${APP}"`, 2),
  p(201, 200, "Visubly Studio.exe", `"${APP}" --type=renderer ${ud("C:\\Users\\U\\AppData\\Roaming\\Visubly Studio")}`, 2),
  p(202, 200, "ffmpeg.exe", `ffmpeg.exe -i x.mp4 ${TEMP}\\visubly-hls\\abc\\index.m3u8`, 3),
  // the installed app's FFmpeg left alone after a crash: not a test either
  p(210, 9999, "ffmpeg.exe", `ffmpeg.exe -i x.mp4 ${TEMP}\\visubly-hls\\def\\index.m3u8`, 3),
  // a dev run (npm start): data in .runtime
  p(300, 100, "electron.exe", `${ELECTRON} .`, 4),
  p(301, 300, "electron.exe", `${ELECTRON} --type=renderer ${ud("D:\\Projects\\ViSUBLY\\.runtime\\user-data")}`, 4),
  // orphaned renderers of an old E2E (browser process died)
  p(400, 8888, "Visubly Studio.exe", `"${APP}" --type=renderer ${ud(`${TEMP}\\claude\\s\\1\\scratchpad\\e2e\\rt-focus\\user-data`)}`, 5),
  p(401, 8887, "electron.exe", `${ELECTRON} --type=renderer ${ud(`${TEMP}\\claude\\s\\1\\scratchpad\\e2e\\rt-dbg\\user-data`)}`, 5),
  // a running E2E: node driver alive, app on the debug port, its FFmpeg and conhost
  p(500, 100, "node.exe", "node e2e-stg.js", 6),
  p(501, 500, "electron.exe", `${ELECTRON} D:/Projects/ViSUBLY --remote-debugging-port=9363`, 6),
  p(502, 501, "electron.exe", `${ELECTRON} --type=gpu-process ${ud(`${TEMP}\\visubly-e2e-1207\\run-stg\\runtime\\user-data`)}`, 6),
  p(503, 501, "ffmpeg.exe", `ffmpeg.exe -i ${TEMP}\\visubly-e2e-1207\\run-stg\\Kho\\.incoming\\a.mp4`, 7),
  p(504, 503, "conhost.exe", "conhost.exe 0x4", 7),
  // an E2E harness without the debug port whose driver died: main has no flags, its children mark it
  p(600, 7777, "electron.exe", `${ELECTRON} D:\\Projects\\ViSUBLY`, 8),
  p(601, 600, "electron.exe", `${ELECTRON} --type=renderer ${ud(`${TEMP}\\visubly-e2e-record\\runtime\\user-data`)}`, 8),
  p(602, 600, "python.exe", `python.exe hls2mp4_runner.py --out ${TEMP}\\visubly-e2e-record\\out\\a.mp4`, 8),
  // an FFmpeg left in a scratchpad, its app gone
  p(700, 6666, "ffmpeg.exe", `ffmpeg.exe -i ${TEMP}\\claude\\s\\2\\scratchpad\\clip.mp4 out.mp4`, 9),
  // the parent id was reused by a younger process: the run is orphaned all the same
  p(800, 801, "electron.exe", `${ELECTRON} --type=renderer ${ud(`${TEMP}\\visubly-e2e-old\\user-data`)}`, 10),
  p(801, 100, "notepad.exe", "notepad.exe", 11),
  // Chrome with a profile in %TEMP%: not ours
  p(900, 100, "chrome.exe", `chrome.exe ${ud(`${TEMP}\\some-profile`)} --remote-debugging-port=9222`, 12),
  // this script itself, inside a test folder
  p(950, 100, "node.exe", "node clean-test-processes.js", 13)
];

const runs = classify(list, { selfPid: 950 });
const byRoot = new Map(runs.map((r) => [r.root, r]));
const all = new Set(runs.flatMap((r) => r.members));

check("installed app and everything it started: untouched", ![200, 201, 202].some((pid) => all.has(pid)));
check("installed app's orphaned FFmpeg in %TEMP% (not a test folder): untouched", !all.has(210));
check("dev run (npm start): untouched", !all.has(300) && !all.has(301));
check("Chrome with a %TEMP% profile and a debug port: untouched", !all.has(900));
check("this script and its parents: untouched", !all.has(950) && !all.has(100));
check("orphaned packaged-app renderer = orphaned run", byRoot.get(400) && byRoot.get(400).orphan === true);
check("orphaned dev electron renderer = orphaned run", byRoot.get(401) && byRoot.get(401).orphan === true);
const live = byRoot.get(501);
check("running E2E: one run rooted at the app, in use", live && live.orphan === false, JSON.stringify(live));
check("running E2E: its GPU process, FFmpeg and conhost belong to it", live && [502, 503, 504].every((pid) => live.members.includes(pid)));
check("running E2E: the node driver is not part of it", live && !live.members.includes(500));
const harness = byRoot.get(600);
check("harness without debug port: main joins its children, driver gone = orphaned", harness && harness.orphan && [601, 602].every((pid) => harness.members.includes(pid)), JSON.stringify(harness));
check("FFmpeg left in a scratchpad = orphaned run", byRoot.get(700) && byRoot.get(700).orphan === true);
check("parent id reused by a younger process = orphaned", byRoot.get(800) && byRoot.get(800).orphan === true);
check("nothing else", runs.length === 6, runs.map((r) => r.root).join(","));

console.log(results.join("\n"));
const failed = results.filter((r) => r.startsWith("FAIL")).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
