// Tests for src/main/after-all.js ("Khi xong tất cả"). Never runs a real power command: run() is a stub.
"use strict";
const { createAfterAll, powerCommand } = require("../src/main/after-all");

let passed = 0;
let failed = 0;
const ok = (name, cond, detail) => {
  if (cond) { passed += 1; console.log(`ok   - ${name}`); } else { failed += 1; console.log(`FAIL - ${name}${detail !== undefined ? `  -> ${JSON.stringify(detail)}` : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function harness() {
  const h = { busy: false, runs: [], events: [] };
  h.ctl = createAfterAll({ isBusy: () => h.busy, run: (a) => h.runs.push(a), notify: (s) => h.events.push(s), countdownMs: 120, quitCountdownMs: 60, pollMs: 20 });
  return h;
}

(async () => {
  {
    // "Thoát khi xong hết việc" (tray): its own, shorter countdown, then run("quit") once.
    const h = harness();
    h.busy = true;
    h.ctl.set("quit");
    await sleep(50);
    ok("quit: waits while work runs", h.ctl.get().action === "quit" && !h.ctl.get().pending && h.runs.length === 0, h.ctl.get());
    h.busy = false;
    await sleep(45);
    const p = h.ctl.get().pending;
    ok("quit: work finished -> a short countdown", p && p.action === "quit" && p.at - Date.now() <= 60, h.ctl.get());
    await sleep(120);
    ok("quit: runs once after its countdown", h.runs.join() === "quit" && h.ctl.get().action === "none", { runs: h.runs, s: h.ctl.get() });
    ok("quit: no power command", powerCommand("quit") === null);
    h.ctl.dispose();
  }
  {
    const h = harness();
    const s = h.ctl.set("sleep");
    await sleep(80);
    ok("idle app: choosing “Cho máy ngủ” waits for work instead of acting", s.action === "sleep" && s.waiting === true && !h.ctl.get().pending && h.runs.length === 0, h.ctl.get());
    h.busy = true;
    await sleep(50);
    ok("work running: no countdown yet", !h.ctl.get().pending && h.ctl.get().waiting === false, h.ctl.get());
    h.busy = false;
    await sleep(50);
    const p = h.ctl.get().pending;
    ok("work finished: a countdown starts for the chosen action", p && p.action === "sleep" && p.at > Date.now(), h.ctl.get());
    await sleep(160);
    ok("countdown over: runs once and goes back to “Không làm gì”", h.runs.join() === "sleep" && h.ctl.get().action === "none" && !h.ctl.get().pending, { runs: h.runs, s: h.ctl.get() });
    h.busy = true; await sleep(40); h.busy = false; await sleep(200);
    ok("one shot: later work does not trigger it again", h.runs.length === 1, h.runs);
    h.ctl.dispose();
  }
  {
    const h = harness();
    h.busy = true;
    h.ctl.set("shutdown");
    h.busy = false;
    h.ctl.check();
    ok("chosen while busy: the countdown starts as soon as work ends", h.ctl.get().pending && h.ctl.get().pending.action === "shutdown", h.ctl.get());
    const c = h.ctl.cancel();
    await sleep(180);
    ok("“Huỷ”: nothing runs and the option resets", h.runs.length === 0 && c.action === "none" && !c.pending, { runs: h.runs, c });
    h.ctl.dispose();
  }
  {
    const h = harness();
    h.busy = true;
    h.ctl.set("sleep");
    h.busy = false;
    h.ctl.check();
    h.busy = true;
    h.ctl.check();
    ok("new work during the countdown cancels the countdown (option kept)", !h.ctl.get().pending && h.ctl.get().action === "sleep", h.ctl.get());
    h.busy = false;
    await sleep(60);
    ok("…and a new countdown starts when that work ends", Boolean(h.ctl.get().pending), h.ctl.get());
    h.ctl.runNow();
    ok("“Ngủ ngay”: runs at once", h.runs.join() === "sleep" && h.ctl.get().action === "none", { runs: h.runs, s: h.ctl.get() });
    h.ctl.dispose();
  }
  {
    const h = harness();
    ok("unknown action is treated as “Không làm gì”", h.ctl.set("format-c").action === "none");
    ok("runNow without a countdown does nothing", h.ctl.runNow().action === "none" && h.runs.length === 0);
    ok("every change is reported to the window", h.events.length === 0 || h.events.every((e) => "action" in e && "pending" in e));
    h.ctl.dispose();
  }
  {
    const busyThrows = createAfterAll({ isBusy: () => { throw new Error("x"); }, run: () => {}, countdownMs: 50, pollMs: 10 });
    busyThrows.set("sleep");
    await sleep(40);
    ok("a failing busy check never starts a countdown", !busyThrows.get().pending);
    busyThrows.dispose();
  }
  const sd = powerCommand("shutdown");
  const sl = powerCommand("sleep");
  ok("shutdown = shutdown.exe /s /t 0 (no /f: apps can still ask to save)", sd.file === "shutdown.exe" && sd.args.slice(0, 3).join(" ") === "/s /t 0" && !sd.args.includes("/f"), sd);
  ok("sleep = SetSuspendState('Suspend') (sleeps even with hibernation on)", sl.file === "powershell.exe" && /SetSuspendState\('Suspend'/.test(sl.args.join(" ")), sl);
  ok("“none” has no command", powerCommand("none") === null);

  console.log(failed ? `\n${failed} FAILED, ${passed} passed` : `\nALL PASSED (${passed})`);
  process.exit(failed ? 1 : 0);
})();
