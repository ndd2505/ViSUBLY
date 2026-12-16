// Small JSON files that must never be lost (settings, device key, pairings, "Xem tiếp"), 16/12 (QA-02, 10, 11, 12):
// a read that fails for a moment (antivirus, backup, EBUSY at login) is tried again instead of being taken as "no
// file"; a file that really cannot be read is kept aside before anything new is written; writes go to a side file
// first and are renamed over the old one (a crash never leaves half a file).
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const BUSY = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN", "EMFILE", "ENFILE"]);

function pause(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* no Atomics: spin (never in Electron / Node) */ }
  }
}

/**
 * -> { data } (parsed), { missing: true } (no file) or { error, busy } (could not be read / parsed).
 * busy: the file is there but was held each time it was tried: it is probably fine, do not replace it.
 */
function readJsonFile(file, { tries = 4, waitMs = 150, readFile = fs.readFileSync } = {}) {
  let lastError = null;
  for (let i = 0; i < tries; i += 1) {
    let text;
    try {
      text = readFile(file, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") return { missing: true };
      lastError = error;
      if (!BUSY.has(error && error.code)) return { error, busy: false };
      if (i < tries - 1) pause(waitMs);
      continue;
    }
    try {
      return { data: JSON.parse(String(text).replace(/^﻿/, "")) };
    } catch (error) {
      return { error, busy: false };
    }
  }
  return { error: lastError, busy: true };
}

/** Copies a file that could not be used to "<name>.unreadable-<time><ext>" next to it. -> the copy or "". */
function keepAside(file, label = "unreadable") {
  const ext = path.extname(file);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = path.join(path.dirname(file), `${path.basename(file, ext)}.${label}-${stamp}${ext}`);
  try {
    fs.copyFileSync(file, target);
    return target;
  } catch {
    return "";
  }
}

/** JSON written to "<file>.<pid>.tmp" and renamed over the file; a held file is written in place as a last resort. */
function writeJsonAtomic(file, value, { space = 0 } = {}) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, space || undefined);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const side = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(side, text, "utf8");
  for (let i = 0; ; i += 1) {
    try {
      fs.renameSync(side, file);
      return;
    } catch (error) {
      if (i < 3 && BUSY.has(error && error.code)) {
        pause(100);
        continue;
      }
      try {
        fs.writeFileSync(file, text, "utf8");
      } finally {
        fs.rmSync(side, { force: true });
      }
      return;
    }
  }
}

module.exports = { readJsonFile, keepAside, writeJsonAtomic, pause };
