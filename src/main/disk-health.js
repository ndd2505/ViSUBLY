// Windows disk health (1.7.0 GĐ4, bảng M): asks the Storage module whether the disk under a drive letter says
// Healthy / Warning / Unhealthy (the worse of Get-PhysicalDisk and Get-Disk). Read-only, no admin needed.
// No Electron: tested by scripts/test-disk-health.js.
//
//   VISUBLY_TEST_DISK_HEALTH="E=Warning,F=Unhealthy"   fakes the answer (tests, screenshots): no PowerShell.
"use strict";

const { execFile } = require("node:child_process");

const STATUS = { healthy: "ok", warning: "warning", unhealthy: "bad" };
const RANK = { unknown: 0, ok: 1, warning: 2, bad: 3 };
const HEALTH_EVERY_MS = 6 * 3600 * 1000;

/** "Healthy" -> "ok", "Warning" -> "warning", "Unhealthy" -> "bad", anything else -> "unknown". */
function parseStatus(raw) {
  return STATUS[String(raw || "").trim().toLowerCase()] || "unknown";
}

/** Lines "E|<physical>|<disk>|<model>|<size>" -> Map("E:" -> { status, raw, model, size, at }). */
function parseOutput(stdout, at) {
  const map = new Map();
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const [letter = "", physical = "", disk = "", model = "", size = ""] = line.trim().split("|");
    if (!/^[A-Z]$/i.test(letter)) continue;
    const a = parseStatus(physical);
    const b = parseStatus(disk);
    const worse = RANK[a] >= RANK[b];
    map.set(`${letter.toUpperCase()}:`, { status: worse ? a : b, raw: String((worse ? physical : disk) || "").trim(), model: model.trim().slice(0, 120), size: Number(size) || 0, at });
  }
  return map;
}

function parseOverride(text, letters, at) {
  const wanted = new Map();
  for (const part of String(text || "").split(",")) {
    const [l = "", raw = ""] = part.split("=");
    if (/^[A-Z]:?$/i.test(l.trim())) wanted.set(l.trim()[0].toUpperCase(), raw.trim());
  }
  const map = new Map();
  for (const l of letters) {
    const raw = wanted.get(l) || "Healthy";
    map.set(`${l}:`, { status: parseStatus(raw), raw, model: "TEST DISK 1 TB", size: 1e12, at });
  }
  return map;
}

/** Health of the disks under these drive letters ("E:", "F:\\", "G"). Missing letters are left out. */
function queryHealth(letters, { env = process.env, exec = execFile, now = Date.now, platform = process.platform } = {}) {
  const list = [...new Set((letters || []).map((l) => String(l || "").slice(0, 1).toUpperCase()).filter((l) => /^[A-Z]$/.test(l)))];
  const at = now();
  if (env.VISUBLY_TEST_DISK_HEALTH) return Promise.resolve(parseOverride(env.VISUBLY_TEST_DISK_HEALTH, list, at));
  if (platform !== "win32" || !list.length) return Promise.resolve(new Map());
  const command = [
    `$out = foreach ($l in @(${list.map((l) => `'${l}'`).join(",")})) {`,
    "try { $d = Get-Partition -DriveLetter $l -ErrorAction Stop | Get-Disk -ErrorAction Stop;",
    "$p = Get-PhysicalDisk -ErrorAction SilentlyContinue | Where-Object { $_.DeviceId -eq [string]$d.Number } | Select-Object -First 1;",
    "$h = if ($p) { $p.HealthStatus } else { '' };",
    "'{0}|{1}|{2}|{3}|{4}' -f $l, $h, $d.HealthStatus, $d.FriendlyName, $d.Size } catch { }",
    "}; $out"
  ].join(" ");
  return new Promise((resolve) => {
    exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, timeout: 30000, encoding: "utf8" }, (error, stdout) => {
      resolve(parseOutput(error && !stdout ? "" : stdout, at));
    });
  });
}

/** Warning or worse: the drive takes no new videos and the Kho shows the banner. */
function isFailingStatus(status) {
  return status === "warning" || status === "bad";
}

module.exports = { queryHealth, parseOutput, parseStatus, isFailingStatus, HEALTH_EVERY_MS };
