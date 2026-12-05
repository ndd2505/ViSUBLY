// Tests for src/main/job-monitor.js (Tiến trình meters): nvidia-smi dmon parsing and the start/stop lifecycle.
"use strict";
const fs = require("node:fs");
const { EventEmitter } = require("node:events");
const { parseDmonLine, createJobMonitor } = require("../src/main/job-monitor");

let passed = 0;
let failed = 0;
const ok = (name, cond, detail) => {
  if (cond) { passed += 1; console.log(`ok   - ${name}`); } else { failed += 1; console.log(`FAIL - ${name}${detail !== undefined ? `  -> ${JSON.stringify(detail)}` : ""}`); }
};

ok("header lines are skipped", parseDmonLine("# gpu    pwr  gtemp  mtemp     sm    mem    enc    dec    jpg    ofa") === null);
ok("units line is skipped", parseDmonLine("# Idx      W      C      C      %      %      %      %      %      %") === null);
const row = parseDmonLine("    0     62     55      -     20     11     97      2      0      0");
ok("a data row gives W / SM / NVENC / NVDEC", row && row.watt === 62 && row.sm === 20 && row.enc === 97 && row.dec === 2, row);
const dash = parseDmonLine("    0     30     40      -      -      -      -      -      -      -");
ok("“-” values become null", dash && dash.sm === null && dash.enc === null && dash.watt === 30, dash);
ok("garbage is ignored", parseDmonLine("No devices were found") === null && parseDmonLine("") === null);

(async () => {
  const samples = [];
  let spawned = 0;
  let killed = 0;
  const NL = String.fromCharCode(10);
  const fakeSpawn = (_file, args) => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter();
    p.kill = () => { killed += 1; };
    if (args[0] !== "dmon") {
      setTimeout(() => { p.stdout.emit("data", `NVIDIA Test GPU, 170.00${NL}`); p.emit("close", 0); }, 2);
      return p;
    }
    spawned += 1;
    setTimeout(() => p.stdout.emit("data", `# gpu pwr${NL}    0     70     55      -     25     11     95      1      0      0${NL}`), 5);
    return p;
  };
  const mon = createJobMonitor({ onSample: (s) => samples.push(s), spawnFn: fakeSpawn, intervalMs: 30 });
  mon.start();
  mon.start();
  await new Promise((r) => setTimeout(r, 120));
  mon.stop();
  const n = samples.length;
  await new Promise((r) => setTimeout(r, 80));
  ok("samples arrive about every interval with CPU %", n >= 2 && samples.every((s) => s.cpu === null || (s.cpu >= 0 && s.cpu <= 100)), samples.length);
  const g = samples.length ? samples[samples.length - 1].gpu : null;
  const src = fs.readFileSync(require.resolve("../src/main/job-monitor"), "utf8").split(NL).filter((l) => !l.trim().startsWith("//")).join(NL);
  ok("GPU name / power limit come from a background query (no blocking spawnSync)", g && g.name === "NVIDIA Test GPU" && g.powerLimit === 170 && g.enc === 95 && !/spawnSync/.test(src), g);
  ok("start twice does not start twice; stop ends sampling", samples.length === n && spawned === 1 && killed === 1, { spawned, killed, n, after: samples.length });
  console.log(failed ? `\n${failed} FAILED, ${passed} passed` : `\nALL PASSED (${passed})`);
  process.exit(failed ? 1 : 0);
})();
