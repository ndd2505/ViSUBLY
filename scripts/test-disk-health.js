// Tests for src/main/disk-health.js (Windows disk health, 1.7.0 GĐ4). No PowerShell is run: exec is faked,
// except one real read-only query of drive C: on Windows (skipped elsewhere).
// Run: node scripts/test-disk-health.js
"use strict";

const health = require("../src/main/disk-health");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail ? "  -> " + detail : ""}`);

async function main() {
  check("statuses", health.parseStatus("Healthy") === "ok" && health.parseStatus(" warning ") === "warning" && health.parseStatus("Unhealthy") === "bad" && health.parseStatus("Unknown") === "unknown" && health.parseStatus("") === "unknown");
  const out = health.parseOutput("C|Healthy|Healthy|Lexar 128GB SSD|128035676160\r\nD|Warning|Healthy|WDC WD10EZEX|1000204886016\nE||Unhealthy|USB disk|0\njunk line\n", 5);
  check("parse: every letter", [...out.keys()].join() === "C:,D:,E:");
  check("parse: healthy disk", out.get("C:").status === "ok" && out.get("C:").model === "Lexar 128GB SSD" && out.get("C:").size === 128035676160 && out.get("C:").at === 5);
  check("parse: the worse of physical disk and disk wins", out.get("D:").status === "warning" && out.get("D:").raw === "Warning");
  check("parse: disk status when the physical disk is not found", out.get("E:").status === "bad" && out.get("E:").raw === "Unhealthy");
  check("failing = warning or bad", health.isFailingStatus("warning") && health.isFailingStatus("bad") && !health.isFailingStatus("ok") && !health.isFailingStatus("unknown"));

  let seen = null;
  const fakeExec = (file, args, opts, cb) => {
    seen = { file, args, opts };
    cb(null, "E|Healthy|Healthy|Disk E|100\nF|Unhealthy|Warning|Disk F|200\n");
  };
  const r = await health.queryHealth(["E:\\", "f:", "E", "", "?"], { exec: fakeExec, env: {}, platform: "win32", now: () => 9 });
  check("query: one PowerShell call for unique letters", seen && seen.file === "powershell.exe" && /@\('E','F'\)/.test(seen.args.join(" ")) && seen.opts.windowsHide === true, seen && seen.args.join(" "));
  check("query: answers mapped", r.get("E:").status === "ok" && r.get("F:").status === "bad" && r.get("F:").at === 9);
  const failed = await health.queryHealth(["E"], { exec: (f, a, o, cb) => cb(new Error("boom"), ""), env: {}, platform: "win32" });
  check("query: PowerShell failing -> nothing known", failed.size === 0);
  check("query: not Windows -> nothing known", (await health.queryHealth(["E"], { exec: fakeExec, env: {}, platform: "linux" })).size === 0);
  const fake = await health.queryHealth(["E:", "F:"], { env: { VISUBLY_TEST_DISK_HEALTH: "F=Warning" }, exec: () => { throw new Error("no exec"); } });
  check("test override: no PowerShell, listed letters only", fake.get("F:").status === "warning" && fake.get("E:").status === "ok" && fake.size === 2);

  if (process.platform === "win32") {
    const real = await health.queryHealth(["C:"], { env: {} });
    check("real query of C: answers a known status", real.has("C:") && ["ok", "warning", "bad", "unknown"].includes(real.get("C:").status), JSON.stringify([...real]));
  }
}

main()
  .catch((error) => results.push(`FAIL - crashed: ${error.stack || error}`))
  .finally(() => {
    for (const line of results) console.log(line);
    const failed = results.filter((l) => l.startsWith("FAIL")).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    process.exitCode = failed ? 1 : 0;
  });
