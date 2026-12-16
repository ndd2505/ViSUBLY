// One real "do not sleep" for the whole app (16/12, 1.9.1). Electron's powerSaveBlocker "prevent-app-suspension"
// is an EXECUTION power request: on S3 PCs it does not stop idle sleep (the user's PC slept 1 hour after its last
// use with downloads and Kho jobs left, twice in one evening). The helper `visubly-upscaler.exe keep-awake` holds a
// SYSTEM_REQUIRED request instead (the display may still turn off; a Sleep chosen by the user still happens).
//
// Each kind of work holds it under its own tag (downloads, vault, upscale, remote); the helper runs while any tag
// holds it and is told to stop (stdin closed) when none does. It ends on its own when the app is gone (--parent).
// No helper (dev without build:vendor): nothing more than Electron's blocker, which the callers keep using anyway.
"use strict";

const childProcess = require("node:child_process");
const fs = require("node:fs");

function createKeepAwake({ helperPath = "", spawn = childProcess.spawn, log = () => {}, parentPid = process.pid, now = Date.now, retryMs = 2000 } = {}) {
  const holders = new Set();
  let child = null;
  let starts = []; // recent start times: a helper that keeps dying is not started again and again
  let retryTimer = null;
  let gaveUp = false;
  let disposed = false;

  function usable() {
    try {
      return Boolean(helperPath) && fs.existsSync(helperPath);
    } catch {
      return false;
    }
  }

  function start() {
    if (child || gaveUp || disposed || !holders.size) return;
    if (!usable()) {
      gaveUp = true;
      log("warn", "keep-awake helper not found: only Electron's blocker keeps the PC awake (idle sleep may still happen)");
      return;
    }
    const t = now();
    starts = starts.filter((s) => t - s < 60000);
    if (starts.length >= 5) {
      gaveUp = true;
      log("warn", "keep-awake helper keeps ending: given up for this run");
      return;
    }
    starts.push(t);
    let proc;
    try {
      proc = spawn(helperPath, ["keep-awake", "--parent", String(parentPid)], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    } catch (error) {
      log("warn", `keep-awake helper could not start: ${error.message}`);
      scheduleRetry();
      return;
    }
    child = proc;
    const gone = () => {
      if (child !== proc) return;
      child = null;
      if (holders.size && !disposed) scheduleRetry();
    };
    proc.on("exit", gone);
    proc.on("error", (error) => {
      log("warn", `keep-awake helper: ${error.message}`);
      gone();
    });
    if (proc.stdin) proc.stdin.on("error", () => {});
    log("info", `keep-awake on (${[...holders].join(", ")})`);
  }

  function scheduleRetry() {
    if (retryTimer || gaveUp || disposed) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      start();
    }, retryMs);
    if (retryTimer.unref) retryTimer.unref();
  }

  function stop() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    const proc = child;
    if (!proc) return;
    child = null;
    try { proc.stdin.end(); } catch {}
    // Ends on its own once stdin closes; killed if it does not.
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 3000);
    if (timer.unref) timer.unref();
    proc.once && proc.once("exit", () => clearTimeout(timer));
    log("info", "keep-awake off");
  }

  return {
    /** tag holds (on = true) or lets go of the keep-awake. */
    hold(tag, on) {
      if (disposed) return;
      const had = holders.has(tag);
      if (on) holders.add(tag);
      else holders.delete(tag);
      if (had === Boolean(on)) return;
      if (holders.size) start();
      else stop();
    },
    held: () => Boolean(child),
    tags: () => [...holders],
    dispose() {
      disposed = true;
      holders.clear();
      stop();
    }
  };
}

module.exports = { createKeepAwake };
