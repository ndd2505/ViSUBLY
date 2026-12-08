"use strict";

// Background work (downloads, vault encodes and their quality checks, thumbnails, cover art) runs at "Below normal"
// priority. With a free CPU it is as fast as before; when the CPU is busy, the app window, the video being watched
// and the user's other programs come first. Windows hands the class on to the processes these start (the engine's
// ffmpeg), so one call per spawn covers the whole tree.
//
// The vault's quality analysis (sample encodes + CPU VMAF) runs one step lower, at "Idle": measured on an
// i3-10100F, its VMAF pushed the CPU to 90-100 % and slowed the other lane's full encode by ~25 % while both were
// "Below normal". At "Idle" the full encodes' decoding comes first and the analysis takes the CPU left over.

const os = require("os");

function setClass(child, priority) {
  const pid = child && child.pid;
  if (!pid) return child;
  try {
    os.setPriority(pid, priority);
  } catch {
    // The process may already have exited; it then needs no priority.
  }
  return child;
}

function lowerPriority(child) {
  return setClass(child, os.constants.priority.PRIORITY_BELOW_NORMAL);
}

function idlePriority(child) {
  return setClass(child, os.constants.priority.PRIORITY_LOW);
}

module.exports = { lowerPriority, idlePriority };
