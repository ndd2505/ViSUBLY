// Keeps the vault folder out of sight when someone browses the disk ("Kho riêng" is always hidden).
//   Windows: Hidden + System + Not-content-indexed on the vault folder, Not-content-indexed on everything inside.
//            Explorer skips Hidden+System folders even with "show hidden files" on (only "show protected
//            operating system files" reveals them); Windows Search skips not-indexed items.
//            shallow (a Kho folder inside iCloud Drive): the folder only. Attributes set on every file inside would
//            touch files that are only on the cloud.
//   macOS:   the Finder "hidden" flag.
// This hides the folder from casual browsing only: the PIN lock is what actually protects the videos.
// No Electron: tested by scripts/test-vault-store.js.
"use strict";

const path = require("node:path");
const { execFile } = require("node:child_process");

/** A drive or volume root ("D:\", "/") can't be hidden and must never be touched. */
function canHide(dir) {
  if (!dir || typeof dir !== "string") return false;
  const resolved = path.resolve(dir);
  return path.parse(resolved).root.toLowerCase() !== resolved.toLowerCase();
}

function attribExe(env = process.env) {
  const root = env.SystemRoot || env.windir || "C:\\Windows";
  return path.join(root, "System32", "attrib.exe");
}

/** The commands that hide dir, in order: [[file, args], ...]. Empty when dir can't be hidden on this platform. */
function hideCommands(dir, { platform = process.platform, env = process.env, shallow = false } = {}) {
  if (!canHide(dir)) return [];
  const target = path.resolve(dir);
  if (platform === "win32") {
    const exe = attribExe(env);
    const own = [exe, ["+h", "+s", "+i", target]];
    return shallow ? [own] : [own, [exe, ["+i", path.join(target, "*"), "/s", "/d"]]];
  }
  if (platform === "darwin") return [["/usr/bin/chflags", ["hidden", target]]];
  return [];
}

function runFile(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 60000 }, (error) => (error ? reject(error) : resolve()));
  });
}

/** Hides dir. Resolves true when something was applied; never throws (logs through onError). */
async function hideVaultFolder(dir, { platform = process.platform, env = process.env, run = runFile, onError = () => {}, shallow = false } = {}) {
  const commands = hideCommands(dir, { platform, env, shallow });
  if (!commands.length) return false;
  try {
    for (const [file, args] of commands) await run(file, args);
    return true;
  } catch (error) {
    onError(error);
    return false;
  }
}

module.exports = { canHide, hideCommands, hideVaultFolder };
