// When the Vault locks itself. No Electron: tested by scripts/test-vault-session.js.
//   - after N minutes without vault activity (5 / 15 / 30; 0 = only when the app closes);
//     a vault video that is playing counts as activity, a paused one does not;
//   - right away when Windows goes to sleep;
//   - when Windows locks the screen (setting, default on), unless jobs are running: then right after they finish,
//     so a long transfer can run overnight;
//   - an idle timeout during a running job also waits for the job to finish.
// The session only decides; vault-ipc.js does the locking when "lock" fires.
"use strict";

const { EventEmitter } = require("node:events");

const AUTO_LOCK_CHOICES = Object.freeze([5, 15, 30, 0]);
const TOUCH_THROTTLE_MS = 5000;

class VaultSession extends EventEmitter {
  constructor({ now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, autoLockMin = 15, lockOnScreenLock = true, jobsActive = () => false } = {}) {
    super();
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.jobsActive = jobsActive;
    this.autoLockMin = AUTO_LOCK_CHOICES.includes(autoLockMin) ? autoLockMin : 15;
    this.lockOnScreenLock = lockOnScreenLock !== false;
    this.isUnlocked = false;
    this.playback = false;
    this.pending = null;
    this.lastActivity = now();
    this.timer = null;
  }

  configure({ autoLockMin, lockOnScreenLock } = {}) {
    if (AUTO_LOCK_CHOICES.includes(autoLockMin)) this.autoLockMin = autoLockMin;
    if (typeof lockOnScreenLock === "boolean") this.lockOnScreenLock = lockOnScreenLock;
    this._arm();
  }

  unlocked() {
    this.isUnlocked = true;
    this.pending = null;
    this.lastActivity = this.now();
    this._arm();
  }

  locked() {
    this.isUnlocked = false;
    this.pending = null;
    this.playback = false;
    this._clear();
  }

  /** Any vault activity (browsing, reading bytes). Cheap to call often. */
  touch() {
    const now = this.now();
    if (now - this.lastActivity < TOUCH_THROTTLE_MS && this.timer) return;
    this.lastActivity = now;
    this._arm();
  }

  setPlayback(active) {
    this.playback = Boolean(active);
    this.lastActivity = this.now();
    this._arm();
  }

  onSuspend() {
    if (this.isUnlocked) this._lock("suspend");
  }

  onScreenLock() {
    if (!this.isUnlocked || !this.lockOnScreenLock) return;
    if (this.jobsActive()) {
      this.pending = "screen-lock";
      this.emit("pending", this.pending);
    } else {
      this._lock("screen-lock");
    }
  }

  /** Jobs finished: apply a lock that was waiting for them. */
  onJobsIdle() {
    if (this.isUnlocked && this.pending) this._lock(this.pending);
    else this._arm();
  }

  status() {
    return {
      autoLockMin: this.autoLockMin,
      lockOnScreenLock: this.lockOnScreenLock,
      pending: this.pending,
      lockAt: this.isUnlocked && this.autoLockMin && !this.playback ? this.lastActivity + this.autoLockMin * 60000 : null
    };
  }

  _clear() {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
  }

  _arm() {
    this._clear();
    if (!this.isUnlocked || !this.autoLockMin) return;
    const wait = Math.max(0, this.lastActivity + this.autoLockMin * 60000 - this.now());
    this.timer = this.setTimer(() => this._onTimer(), wait);
    if (this.timer && this.timer.unref) this.timer.unref();
  }

  _onTimer() {
    this.timer = null;
    if (!this.isUnlocked || !this.autoLockMin) return;
    if (this.now() < this.lastActivity + this.autoLockMin * 60000) return this._arm();
    if (this.playback) {
      // Watching a vault video: look again later.
      this.lastActivity = this.now();
      return this._arm();
    }
    if (this.jobsActive()) {
      this.pending = "idle";
      this.emit("pending", this.pending);
      return undefined;
    }
    return this._lock("idle");
  }

  _lock(reason) {
    this.pending = null;
    this._clear();
    this.emit("lock", reason);
  }
}

module.exports = { VaultSession, AUTO_LOCK_CHOICES };
