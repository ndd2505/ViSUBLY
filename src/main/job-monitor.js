// Live machine load for the Tiến trình meters: GPU 3D/CUDA ("sm"), the video encoder chip (NVENC), the video decoder
// (NVDEC) and power from `nvidia-smi dmon` (NVIDIA only), CPU from os.cpus(). Runs only while someone watches.
"use strict";
const os = require("node:os");
const { spawn } = require("node:child_process");

function cpuTimes() {
  return os.cpus().reduce((a, c) => {
    const t = c.times;
    a.idle += t.idle;
    a.total += t.user + t.nice + t.sys + t.idle + t.irq;
    return a;
  }, { idle: 0, total: 0 });
}

/** Parses one `nvidia-smi dmon -s pu` row: "# gpu pwr gtemp mtemp sm mem enc dec jpg ofa". */
function parseDmonLine(line) {
  const text = String(line || "").trim();
  if (!text || text.startsWith("#")) return null;
  const c = text.split(/\s+/);
  const num = (v) => (/^\d+(\.\d+)?$/.test(v || "") ? Number(v) : null);
  if (c.length < 8 || num(c[0]) === null) return null;
  return { watt: num(c[1]), sm: num(c[4]), enc: num(c[6]), dec: num(c[7]) };
}

function createJobMonitor({ onSample, spawnFn = spawn, intervalMs = 1000 } = {}) {
  let dmon = null;
  let timer = null;
  let gpu = null;
  let gpuInfo = null; // { name, powerLimit }, looked up once in the background
  let infoAsked = false;
  let noNvidia = false; // nvidia-smi is missing: CPU only from then on
  let last = null;

  // Never spawnSync here: it would block the main process (and every IPC reply) for a second or two.
  function askGpuInfo() {
    if (infoAsked || noNvidia) return;
    infoAsked = true;
    try {
      const p = spawnFn("nvidia-smi", ["--query-gpu=name,power.limit", "--format=csv,noheader,nounits"], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      p.stdout.on("data", (d) => { out += d; });
      p.on("error", () => { noNvidia = true; });
      p.on("close", () => {
        const [name, limit] = String(out).split(/\r?\n/)[0].split(",").map((x) => x.trim());
        if (name && !name.startsWith("#")) gpuInfo = { name, powerLimit: Number(limit) || null };
      });
    } catch {
      noNvidia = true;
    }
  }

  function start() {
    if (timer) return;
    last = cpuTimes();
    askGpuInfo();
    if (!noNvidia) {
      try {
        dmon = spawnFn("nvidia-smi", ["dmon", "-s", "pu", "-d", "1"], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
        let buf = "";
        dmon.stdout.on("data", (d) => {
          buf += d;
          const lines = buf.split(/\r?\n/);
          buf = lines.pop();
          for (const l of lines) { const row = parseDmonLine(l); if (row) gpu = row; }
        });
        dmon.on("error", () => { dmon = null; gpu = null; noNvidia = true; });
        dmon.on("close", () => { dmon = null; });
      } catch {
        dmon = null;
      }
    }
    timer = setInterval(() => {
      const now = cpuTimes();
      const cpu = now.total > last.total ? Math.round(100 * (1 - (now.idle - last.idle) / (now.total - last.total))) : null;
      last = now;
      try { onSample({ cpu, gpu: gpu ? { ...gpu, name: gpuInfo && gpuInfo.name, powerLimit: gpuInfo && gpuInfo.powerLimit } : null, at: Date.now() }); } catch {}
    }, intervalMs);
    if (timer.unref) timer.unref();
  }

  function stop() {
    clearInterval(timer);
    timer = null;
    gpu = null;
    if (dmon) { try { dmon.kill(); } catch {} dmon = null; }
  }

  return { start, stop, running: () => Boolean(timer) };
}

module.exports = { createJobMonitor, parseDmonLine };
