// Tải xuống 20/12: auto-retry decisions, retry schedule and grouped notices (src/main/download-control.js).
// Run: node scripts/test-download-control.js
const c = require("../src/main/download-control");
const { statusLines } = require("../src/main/background-tray");

let failed = 0;
function ok(name, cond, detail) {
  if (cond) console.log(`ok   ${name}`);
  else {
    failed += 1;
    console.log(`FAIL ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)}`}`);
  }
}

// retryReason: network / 5xx / 429 retry; expired links, gone videos, disk, DRM, mux errors do not
const cases = [
  ["download failed: <urlopen error [WinError 10060] A connection attempt failed> timed out", "network"],
  ["curl: (6) Could not resolve host: cdn.example", "network"],
  ["ECONNRESET", "network"],
  ["fetch failed: getaddrinfo ENOTFOUND g.api.mega.co.nz", "network"],
  ["[tcp @ 0001] Connection to tcp://127.0.0.1:9 failed: Error number -138 occurred", "network"],
  ["[https @ 0001] Failed to resolve hostname cdn.example: Unknown host", "network"],
  ["HTTP Error 503: Service Unavailable", "server"],
  ["server returned 502", "server"],
  ["HTTP Error 429: Too Many Requests", "busy"],
  ["12/40 parts failed (server may limit connections); retrying with 4 connection(s).\nRunner exited with code 1.", "busy"],
  ["HTTP Error 403: Forbidden", ""],
  ["HTTP Error 404: Not Found", ""],
  ["Source incomplete: the server no longer has 30 of 40 segments", ""],
  ["OSError: [Errno 28] No space left on device", ""],
  ["Download folder is not available: E:\\x (EPERM)", ""],
  ["SAMPLE-AES is not supported", ""],
  ["Could not write header for output file", ""],
  ["Runner exited with code 1.", ""]
];
for (const [text, want] of cases) ok(`retryReason ${JSON.stringify(text.slice(0, 50))} = ${want || "none"}`, c.retryReason(text) === want, c.retryReason(text));
// a 403 in the log wins over a network word: an expired link does not loop
ok("403 + timeout words -> no retry", c.retryReason("HTTP Error 403: Forbidden\nread timed out") === "");

// schedule: 30 s, 2, 5, 10, 30, 30 min then give up; 429 starts at 2 min
ok("network delays", [1, 2, 3, 4, 5, 6].map((n) => c.retryDelay(n, "network")).join() === "30,120,300,600,1800,1800");
ok("busy delays", [1, 2, 3, 4, 5, 6].map((n) => c.retryDelay(n, "busy")).join() === "120,300,600,1800,1800,1800");
ok("7th try = give up", c.retryDelay(7, "network") === null && c.retryDelay(0, "server") === null);

// notice grouping with a fake clock
function grouper(busy) {
  const shown = [];
  let timer = null;
  const g = c.createNotifyGrouper({
    windowMs: 30000,
    isBusy: () => busy.value,
    show: (batch) => shown.push(batch.map((e) => `${e.item.name}:${e.ok ? "ok" : "fail"}`).join(",")),
    setTimer: (fn) => (timer = fn),
    clearTimer: () => (timer = null)
  });
  return { g, shown, fire: () => timer && timer() };
}
{
  const busy = { value: false };
  const t = grouper(busy);
  t.g.add({ item: { name: "A" }, ok: true });
  ok("nothing else running: shown at once", t.shown.join("|") === "A:ok", t.shown);
}
{
  const busy = { value: true };
  const t = grouper(busy);
  t.g.add({ item: { name: "A" }, ok: true });
  t.g.add({ item: { name: "B" }, ok: false });
  ok("others still running: held", t.shown.length === 0 && t.g.pending() === 2);
  busy.value = false;
  t.g.poke();
  ok("last of the batch: one notice for both", t.shown.join("|") === "A:ok,B:fail", t.shown);
}
{
  const busy = { value: true };
  const t = grouper(busy);
  t.g.add({ item: { name: "A" }, ok: true });
  t.fire();
  ok("30 s window ends: shown even while others run", t.shown.join("|") === "A:ok", t.shown);
  t.g.add({ item: { name: "C" }, ok: true, urgent: true });
  ok("urgent (missing parts to review): at once", t.shown.join("|") === "A:ok|C:ok", t.shown);
}

// grouped text: names (not for Kho rows), "· 1 lỗi"
const n1 = c.groupedNotice([{ item: { name: "Một" }, ok: true }, { item: { name: "Hai" }, ok: true }, { item: { name: "Ba" }, ok: true }, { item: { name: "Bốn" }, ok: true }, { item: { name: "Lỗi" }, ok: false }]);
ok("grouped title", n1.title === "Đã tải xong 4 video · 1 lỗi", n1);
ok("grouped body: 3 names and the rest", n1.body === "Một, Hai, Ba và 2 video khác", n1);
const n2 = c.groupedNotice([{ item: { name: "Bí mật", toVault: true }, ok: true }, { item: { name: "Kho 2", toVault: true }, ok: true }]);
ok("Kho rows: no names", n2.body === "2 video cho Kho riêng" && !/Bí mật/.test(n2.body), n2);
const n3 = c.groupedNotice([{ item: { name: "X" }, ok: false }, { item: { name: "Y" }, ok: false }]);
ok("all failed title", n3.title === "2 video tải không thành công", n3);

// tray: paused downloads are counted
ok("tray: paused counted", statusLines({ downloads: { active: 2, queued: 3, percent: 58, paused: 1 } }).join("|") === "Tải xuống: 2 video · 58 % · 3 chờ · 1 tạm dừng", statusLines({ downloads: { active: 2, queued: 3, percent: 58, paused: 1 } }));
ok("tray: only paused", statusLines({ downloads: { active: 0, queued: 0, percent: 0, paused: 2 } }).join("|") === "Tải xuống: 2 tạm dừng");

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
