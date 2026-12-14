// "Khi xong tất cả": sleep or shut down the PC, or just quit ViSUBLY (the tray icon's "Thoát khi xong hết việc"), once
// every download, Kho riêng job and upscale has finished.
// Session only (each launch starts at "none"), fires once, and always after a visible countdown that can be cancelled.
"use strict";

const ACTIONS = new Set(["none", "quit", "sleep", "shutdown"]);

/**
 * @param {object} o
 * @param {() => boolean} o.isBusy   true while anything (downloads, vault jobs, upscale) is still running or queued
 * @param {(action: string) => void} o.run  puts the PC to sleep / shuts it down
 * @param {(state: object) => void} [o.notify]  called on every change (renderer + notification)
 * @param {number} [o.countdownMs]
 * @param {number} [o.quitCountdownMs]  shorter: quitting only closes the app
 * @param {number} [o.pollMs]
 */
function createAfterAll({ isBusy, run, notify = () => {}, countdownMs = 60000, quitCountdownMs = 15000, pollMs = 3000, now = () => Date.now() }) {
  let action = "none";
  let sawWork = false; // only act after work that ran while the option was on, never on an idle app
  let pending = null; // { action, at }
  let timer = null;
  let poller = null;

  const snapshot = () => ({ action, waiting: action !== "none" && !pending && !sawWork, pending: pending ? { ...pending } : null });
  const emit = () => { try { notify(snapshot()); } catch {} };

  function clearPending() {
    clearTimeout(timer);
    timer = null;
    pending = null;
  }

  function fire() {
    const what = pending && pending.action;
    clearPending();
    if (!what) return;
    if (safeBusy()) { // new work arrived during the countdown: wait for it instead
      emit();
      return;
    }
    action = "none"; // one shot
    sawWork = false;
    emit();
    try { run(what); } catch {}
  }

  function safeBusy() {
    try { return Boolean(isBusy()); } catch { return false; }
  }

  function check() {
    if (action === "none") return;
    const busy = safeBusy();
    if (busy) {
      sawWork = true;
      if (pending) { clearPending(); emit(); }
      return;
    }
    if (sawWork && !pending) {
      const wait = action === "quit" ? quitCountdownMs : countdownMs;
      pending = { action, at: now() + wait };
      timer = setTimeout(fire, wait);
      emit();
    }
  }

  function ensurePoller() {
    if (action !== "none" && !poller) {
      poller = setInterval(check, pollMs);
      if (poller.unref) poller.unref();
    } else if (action === "none" && poller) {
      clearInterval(poller);
      poller = null;
    }
  }

  return {
    get: snapshot,
    set(next) {
      const value = ACTIONS.has(next) ? next : "none";
      if (value === action) return snapshot();
      action = value;
      clearPending();
      sawWork = action !== "none" && safeBusy();
      ensurePoller();
      emit();
      return snapshot();
    },
    /** "Huỷ" in the countdown: nothing happens and the option goes back to "Không làm gì". */
    cancel() {
      clearPending();
      action = "none";
      sawWork = false;
      ensurePoller();
      emit();
      return snapshot();
    },
    /** "Ngủ ngay" / "Tắt máy ngay" in the countdown. */
    runNow() {
      if (!pending) return snapshot();
      clearTimeout(timer);
      fire();
      ensurePoller();
      return snapshot();
    },
    /** Called on queue/job changes for a quick reaction (the poller covers everything else). */
    check,
    dispose() {
      clearPending();
      if (poller) clearInterval(poller);
      poller = null;
    }
  };
}

/** Windows commands. VISUBLY_POWER_DRYRUN=<file> records the action instead (tests must never sleep/shut down the PC). */
function powerCommand(action) {
  if (action === "shutdown") return { file: "shutdown.exe", args: ["/s", "/t", "0", "/c", "ViSUBLY: đã xong tất cả việc"] };
  if (action === "sleep") {
    // SetSuspendState("Suspend") sleeps even when hibernation is on (rundll32 powrprof would hibernate then).
    return {
      file: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", "Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)"]
    };
  }
  return null;
}

module.exports = { createAfterAll, powerCommand, ACTIONS };
