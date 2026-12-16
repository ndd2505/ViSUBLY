// How the app throws a user's file away: the Recycle Bin, or deleted for good when the setting "Xoá hẳn file, không
// qua Thùng rác" (settings.skipRecycleBin) is on. Used by Tải xuống ("Xoá video", the older copy on a re-download) and
// by the Kho riêng (the original after a transfer: vault-jobs.js, chosen per transfer). No Electron: the Recycle Bin
// call is passed in. Tested by scripts/test-discard-file.js.
"use strict";

const fsp = require("node:fs/promises");

const RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Deletes a file for good. A file held open a moment (a player, the antivirus, the thumbnail cache) is tried again a
 * few times; one already gone counts as deleted.
 * @param {string} file
 * @param {{ tries?: number, waitMs?: number, unlink?: (file: string) => Promise<void> }} [o]
 */
async function purgeFile(file, o = {}) {
  const tries = Number.isInteger(o.tries) ? o.tries : 4;
  const waitMs = Number.isFinite(o.waitMs) ? o.waitMs : 400;
  const unlink = o.unlink || ((f) => fsp.unlink(f));
  for (let attempt = 1; ; attempt += 1) {
    try {
      await unlink(file);
      return;
    } catch (error) {
      const code = error && error.code;
      if (code === "ENOENT") return;
      if (attempt >= tries || !RETRY_CODES.has(code)) throw error;
      await sleep(waitMs * attempt);
    }
  }
}

/**
 * Throws a file away the way the setting says. Returns how: "purged" (deleted for good), "trashed" (Recycle Bin) or
 * "purged-no-bin" (the Recycle Bin refused, e.g. a drive without one, and fallbackPurge allowed deleting instead).
 * @param {string} file
 * @param {{ purge: boolean, trash: (file: string) => Promise<void>, fallbackPurge?: boolean, purgeOptions?: object }} o
 */
async function discardFile(file, o) {
  if (o.purge) {
    await purgeFile(file, o.purgeOptions);
    return "purged";
  }
  try {
    await o.trash(file);
    return "trashed";
  } catch (error) {
    if (!o.fallbackPurge) throw error;
    await purgeFile(file, o.purgeOptions);
    return "purged-no-bin";
  }
}

module.exports = { purgeFile, discardFile };
