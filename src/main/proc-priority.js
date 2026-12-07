"use strict";

// Background work (downloads, vault encodes and their quality checks, thumbnails, cover art) runs at "Below normal"
// priority. With a free CPU it is as fast as before; when the CPU is busy, the app window, the video being watched
// and the user's other programs come first. Windows hands the class on to the processes these start (the engine's
// ffmpeg), so one call per spawn covers the whole tree.

const os = require("os");

function lowerPriority(child) {
  const pid = child && child.pid;
  if (!pid) return child;
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // The process may already have exited; it then needs no priority.
  }
  return child;
}

module.exports = { lowerPriority };
