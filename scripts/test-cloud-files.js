// iCloud GĐ1 (21/12): files only on iCloud Drive / OneDrive are never read by themselves (src/main/cloud-files.js).
// Part 1 (CI, no helper): sync roots from the registry text, which paths count as cloud, batch states through a fake
//   helper, the PowerShell fallback limit, free space for a download, download / cancel.
// Static checks: the Thư viện draws no <video> for a cloud-only file, every way into the player asks first, the
//   folder scan marks cloud videos, the Kho refuses cloud folders and "Tắt khoá" there.
// Part 2 (--real, needs vendor/upscaler from build:upscaler): the real helper's cloud-state --stdin with Vietnamese
//   names, and the real sync roots of this PC.
// Part 3 (--icloud, needs iCloud for Windows signed in, ~2 min, ~40 MB up and down): a made-up file in a new test
//   folder of iCloud Drive goes up, is freed from this PC, shows as cloud-only, is not downloaded by info(), a
//   cancelled download, then a download that brings it back. The test folder is removed at the end.
// Run: node scripts/test-cloud-files.js [--real] [--icloud]
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { spawn: realSpawn, spawnSync } = require("node:child_process");
const { createCloudFiles, parseSyncRoots, downloadNeeds, guessRoot, STAGE_FACTOR, STAGE_MARGIN } = require("../src/main/cloud-files");

const ROOT = path.join(__dirname, "..");
const HELPER = path.join(ROOT, "vendor", "upscaler", "visubly-upscaler.exe");
const results = [];
const check = (name, ok, detail = "") => {
  const line = `${ok ? "ok  " : "FAIL"} - ${name}${ok || !detail ? "" : "  (" + String(detail).slice(0, 400) + ")"}`;
  results.push(line);
  console.log(line);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const REG_TEXT = [
  "",
  "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\iCloudDrive!S-1-5-21-1-2-3-1000!Personal",
  "    DisplayNameResource    REG_SZ    iCloud Drive",
  "",
  "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\iCloudDrive!S-1-5-21-1-2-3-1000!Personal\\UserSyncRoots",
  "    S-1-5-21-1-2-3-1000    REG_SZ    D:\\iCloudDrive",
  "",
  "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\OneDrive!S-1-5-21-1-2-3-1000!Business1|abc\\UserSyncRoots",
  "    S-1-5-21-1-2-3-1000    REG_EXPAND_SZ    C:\\Users\\Nguyễn\\OneDrive - Công ty\\",
  "",
  "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\Dropbox!S-1-5-21-1-2-3-1000!x\\UserSyncRoots",
  "    S-1-5-21-1-2-3-1000    REG_SZ    D:\\iCloudDrive\\Dropbox inside",
  "    (Default)    REG_SZ    not a path",
  ""
].join("\r\n");

/** A spawn that answers like the helper: states for cloud-state --stdin, hydrated for cloud-hydrate. */
function fakeHelper({ attrsFor = () => "0x20", sizeFor = () => 1000, hydrate = { ok: true, delayMs: 30 }, fail = false } = {}) {
  const calls = [];
  const fn = (file, args) => {
    const p = new EventEmitter();
    p.args = args;
    p.input = "";
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.killed = false;
    calls.push(p);
    const close = (code) => setImmediate(() => p.emit("close", code));
    p.kill = () => {
      if (p.killed) return;
      p.killed = true;
      clearTimeout(p.timer);
      close(1);
    };
    p.stdin = {
      end: (text) => {
        p.input = String(text || "");
        if (fail) {
          p.stderr.emit("data", "usage: visubly-upscaler probe | bench");
          return close(2);
        }
        const paths = p.input.split("\n").filter(Boolean);
        for (const q of paths) {
          p.stdout.emit("data", `${JSON.stringify({ type: "state", path: q, exists: true, dir: false, size: sizeFor(q), attrs: attrsFor(q), onDisk: attrsFor(q) === "0x20" ? sizeFor(q) : 0 })}\n`);
        }
        p.stdout.emit("data", `${JSON.stringify({ type: "done", files: paths.length })}\n`);
        close(0);
      }
    };
    if (args[0] === "cloud-hydrate") {
      p.timer = setTimeout(() => {
        p.stdout.emit("data", `${JSON.stringify({ type: "hydrated", path: args[2], ok: hydrate.ok, message: hydrate.ok ? null : "The cloud operation was not completed." })}\n`);
        close(hydrate.ok ? 0 : 4);
      }, hydrate.delayMs);
    }
    if (args[0] === "cloud-unpin") {
      setImmediate(() => {
        p.stdout.emit("data", `${JSON.stringify({ type: "pin", path: args[2], pin: "unpinned", ok: true })}\n`);
        close(0);
      });
    }
    if (args[0] === "cloud-state" && args[1] === "--path") {
      setImmediate(() => {
        p.stdout.emit("data", `${JSON.stringify({ type: "state", path: args[2], exists: true, size: sizeFor(args[2]), attrs: attrsFor(args[2]) })}\n`);
        close(0);
      });
    }
    return p;
  };
  fn.calls = calls;
  return fn;
}

const regExec = (text = REG_TEXT, counter = { n: 0 }) => (file, args, options, cb) => {
  counter.n += 1;
  if (file === "reg") return setImmediate(() => cb(null, text, ""));
  // powershell fallback: "attrs|size"
  setImmediate(() => cb(null, "5242912|2000\r\n", ""));
};

async function part1() {
  // ---- sync roots ----
  const roots = parseSyncRoots(REG_TEXT);
  check("registry: three sync roots read (keys without UserSyncRoots and non-paths skipped)", roots.length === 3, JSON.stringify(roots));
  check("registry: names of the providers", roots.map((r) => r.provider).sort().join(",") === "Dropbox,OneDrive,iCloud Drive", roots.map((r) => r.provider).join(","));
  check("registry: trailing backslash dropped, Vietnamese kept", roots.some((r) => r.dir === "C:\\Users\\Nguyễn\\OneDrive - Công ty"));
  check("registry: a root inside another comes before it", roots.findIndex((r) => r.provider === "Dropbox") < roots.findIndex((r) => r.provider === "iCloud Drive"));
  check("registry: no key at all -> no roots", parseSyncRoots("").length === 0);

  const cf = createCloudFiles({ platform: "win32", helperPath: __filename, execFile: regExec(), spawn: fakeHelper() });
  await cf.loadRoots();
  check("path inside iCloud Drive", cf.rootOfSync("D:\\iCloudDrive\\Phim\\a.mp4")?.provider === "iCloud Drive");
  check("the root folder itself counts", cf.rootOfSync("d:\\icloudDRIVE")?.provider === "iCloud Drive");
  check("a neighbour folder with the same start does not (D:\\iCloudDriveCache)", cf.rootOfSync("D:\\iCloudDriveCache\\x.bin") === null);
  check("nested root wins", cf.rootOfSync("D:\\iCloudDrive\\Dropbox inside\\v.mp4")?.provider === "Dropbox");
  check("forward slashes are fine", cf.rootOfSync("C:/Users/Nguyễn/OneDrive - Công ty/v.mkv")?.provider === "OneDrive");
  check("a plain folder is not cloud", cf.rootOfSync("E:\\Phim\\v.mp4") === null);
  check("relative / empty paths are not cloud", cf.rootOfSync("iCloudDrive\\v.mp4") === null && cf.rootOfSync("") === null);
  check("name guess (before the registry answers): iCloudDrive / OneDrive - Org", guessRoot("F:\\iCloudDrive\\v.mp4")?.provider === "iCloud Drive" && guessRoot("C:\\U\\OneDrive - Acme\\v.mp4")?.provider === "OneDrive" && guessRoot("C:\\Video\\v.mp4") === null);
  const mac = createCloudFiles({ platform: "darwin", execFile: regExec(), spawn: fakeHelper() });
  check("not Windows: nothing is a cloud file here (yet)", mac.rootOfSync("D:\\iCloudDrive\\v.mp4") === null && (await mac.states(["D:\\iCloudDrive\\v.mp4"])).size === 0);

  // ---- states in one batch ----
  const sp = fakeHelper({ attrsFor: (p) => (/cloud/.test(p) ? "0x500020" : "0x20"), sizeFor: (p) => (/cloud/.test(p) ? 3e9 : 5e6) });
  const cf2 = createCloudFiles({ platform: "win32", helperPath: __filename, execFile: regExec(), spawn: sp });
  const list = ["D:\\iCloudDrive\\a cloud.mp4", "D:\\iCloudDrive\\b local.mp4", "E:\\Phim\\c cloud.mp4", "D:\\iCloudDrive\\a cloud.mp4"];
  const st = await cf2.states(list);
  check("one helper run for the whole list (cloud-state --stdin --quick)", sp.calls.length === 1 && sp.calls[0].args.join(" ") === "cloud-state --stdin --quick", sp.calls.map((c) => c.args.join(" ")).join(" | "));
  check("only paths in a sync root are asked, once each", sp.calls[0].input === "D:\\iCloudDrive\\a cloud.mp4\nD:\\iCloudDrive\\b local.mp4\n", JSON.stringify(sp.calls[0].input));
  check("cloud-only from RECALL_ON_DATA_ACCESS, local from plain attributes", st.get("D:\\iCloudDrive\\a cloud.mp4")?.cloudOnly === true && st.get("D:\\iCloudDrive\\b local.mp4")?.cloudOnly === false);
  check("a file outside sync roots is left out (it is on this PC)", !st.has("E:\\Phim\\c cloud.mp4"));
  check("size comes back", st.get("D:\\iCloudDrive\\a cloud.mp4")?.size === 3e9);

  // ---- old helper (no cloud-*): PowerShell for a few, the rest counts as cloud-only ----
  const counter = { n: 0 };
  const cf3 = createCloudFiles({ platform: "win32", helperPath: __filename, execFile: regExec(REG_TEXT, counter), spawn: fakeHelper({ fail: true }), log: () => {} });
  const many = Array.from({ length: 40 }, (_, i) => `D:\\iCloudDrive\\v${i}.mp4`);
  const st3 = await cf3.states(many);
  const unknown = [...st3.values()].filter((s) => s.unknown).length;
  check("old helper: every path still gets a state", st3.size === 40);
  check("old helper: PowerShell for at most 12 files, the rest unknown = cloud-only", counter.n - 1 === 12 && unknown === 28 && [...st3.values()].filter((s) => s.unknown).every((s) => s.cloudOnly), `${counter.n - 1} PS, ${unknown} unknown`);
  const cf4 = createCloudFiles({ platform: "win32", helperPath: path.join(os.tmpdir(), "no-such-helper.exe"), execFile: regExec(), spawn: () => { throw new Error("must not spawn"); } });
  check("no helper file: PowerShell attributes", (await cf4.states(["D:\\iCloudDrive\\x.mp4"])).get("D:\\iCloudDrive\\x.mp4")?.cloudOnly === true);

  // ---- info: free space and the ask's numbers ----
  const size = 3e9;
  const needs = downloadNeeds(size);
  check("needs ~1.7x the size + margin while it downloads", needs.bytes === Math.ceil(size * STAGE_FACTOR) + STAGE_MARGIN);
  check("estimate ~13 MB/s", needs.seconds > 200 && needs.seconds < 240, needs.seconds);
  const cf5 = createCloudFiles({ platform: "win32", helperPath: __filename, execFile: regExec(), spawn: fakeHelper({ attrsFor: () => "0x500020", sizeFor: () => size }), statfs: async () => ({ bavail: 4.9e9 / 4096, bsize: 4096 }) });
  const info = await cf5.info("D:\\iCloudDrive\\phim.mp4");
  check("info: cloud-only, provider, size", info.cloud && info.cloudOnly && info.provider === "iCloud Drive" && info.size === size && info.root === "D:\\iCloudDrive");
  check("info: drive and free space", info.drive === "D:" && Math.round(info.free) === 4.9e9);
  check("info: 4.9 GB free is not enough for 3 GB (needs ~5.6 GB)", info.enoughSpace === false && info.need > 5e9);
  const cf6 = createCloudFiles({ platform: "win32", helperPath: __filename, execFile: regExec(), spawn: fakeHelper({ attrsFor: () => "0x500020", sizeFor: () => 1e9 }), statfs: async () => ({ bavail: 4.9e9 / 4096, bsize: 4096 }) });
  check("info: 1 GB fits in 4.9 GB", (await cf6.info("D:\\iCloudDrive\\nho.mp4")).enoughSpace === true);
  check("info: a local file asks nothing more", (await cf6.info("E:\\Phim\\x.mp4")).cloud === false);

  // ---- download / cancel ----
  const sp7 = fakeHelper({ hydrate: { ok: true, delayMs: 60 } });
  const cf7 = createCloudFiles({ platform: "win32", helperPath: __filename, execFile: regExec(), spawn: sp7 });
  const p1 = cf7.download("D:\\iCloudDrive\\a.mp4");
  const p2 = cf7.download("d:\\icloudDrive\\A.mp4");
  check("download: cloud-hydrate --path, one run per file", sp7.calls.length === 1 && sp7.calls[0].args.join(" ") === "cloud-hydrate --path D:\\iCloudDrive\\a.mp4" && cf7.busy());
  const [r1, r2] = await Promise.all([p1, p2]);
  check("download: both askers get the result", r1.ok && r2.ok && !cf7.busy(), JSON.stringify([r1, r2]));
  const sp8 = fakeHelper({ hydrate: { ok: true, delayMs: 5000 } });
  const cf8 = createCloudFiles({ platform: "win32", helperPath: __filename, execFile: regExec(), spawn: sp8 });
  const p3 = cf8.download("D:\\iCloudDrive\\b.mp4");
  await sleep(20);
  const stopped = cf8.cancelDownload("D:\\iCloudDrive\\b.mp4");
  const r3 = await p3;
  check("cancel: the helper is stopped, result says cancelled", stopped && sp8.calls[0].killed && r3.cancelled && !r3.ok, JSON.stringify(r3));
  check("cancel: then the file is unpinned (or iCloud finishes the download by itself)", sp8.calls.length === 2 && sp8.calls[1].args.join(" ") === "cloud-unpin --path D:\\iCloudDrive\\b.mp4", sp8.calls.map((c) => c.args.join(" ")).join(" | "));
  check("cancel of nothing: false", cf8.cancelDownload("D:\\iCloudDrive\\none.mp4") === false);
  const cf9 = createCloudFiles({ platform: "win32", helperPath: __filename, execFile: regExec(), spawn: fakeHelper({ hydrate: { ok: false, delayMs: 10 } }) });
  const r4 = await cf9.download("D:\\iCloudDrive\\c.mp4");
  check("failed download: the helper's message", !r4.ok && !r4.cancelled && /not completed/.test(r4.error), JSON.stringify(r4));
  const sp10 = fakeHelper({ hydrate: { ok: true, delayMs: 5000 } });
  const cf10 = createCloudFiles({ platform: "win32", helperPath: __filename, execFile: regExec(), spawn: sp10 });
  const p5 = cf10.download("D:\\iCloudDrive\\d.mp4");
  cf10.dispose();
  check("quit: running downloads are stopped", (await p5).cancelled && sp10.calls[0].killed);

  // GĐ4: pin state (a freed video must be "unspecified" before it comes down) and the % from iCloud's staging copy.
  const sp11 = fakeHelper();
  const cf11 = createCloudFiles({ platform: "win32", helperPath: __filename, execFile: regExec(), spawn: sp11 });
  const ps = await cf11.setPinState(["D:\\iCloudDrive\\e.mp4", "C:\\Video\\not-cloud.mp4"], "unspecified");
  check("pin state: only the cloud file goes to the helper", sp11.calls.length === 1 && sp11.calls[0].args.join(" ") === "cloud-pinstate --state unspecified --stdin" && sp11.calls[0].input === "D:\\iCloudDrive\\e.mp4\n" && ps.files === 1 && ps.failed === 0, JSON.stringify(ps));
  check("pin state: no other state than unspecified, pinned, unpinned", (await cf11.setPinState(["D:\\iCloudDrive\\e.mp4"], "excluded").then(() => "", (e) => e.message)) === "pin state excluded");
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-stage-"));
  const mmcs = path.join(stageRoot, "MMCS");
  const stage = path.join(stageRoot, "Staging");
  fs.mkdirSync(mmcs);
  fs.mkdirSync(stage);
  try {
    const cf12 = createCloudFiles({ platform: "win32", helperPath: __filename, execFile: regExec(), spawn: fakeHelper({ hydrate: { ok: true, delayMs: 3000 } }), stagingDirs: () => [path.join(stageRoot, "none"), mmcs, stage] });
    const f12 = "D:\\iCloudDrive\\f.mp4";
    check("progress: nothing coming down -> null", (await cf12.progress(f12, 1000)) === null && !cf12.downloading(f12));
    const p12 = cf12.download(f12);
    check("progress: coming down, no staging copy yet -> null", cf12.downloading(f12) && (await cf12.progress(f12, 1000)) === null);
    const tmpm = path.join(mmcs, "tmpm-0x000000000000014e");
    fs.writeFileSync(tmpm, Buffer.alloc(400));
    fs.writeFileSync(path.join(mmcs, "tmpm-0x000000000000014f"), Buffer.alloc(300));
    check("progress: two new copies in the making -> cannot tell, null", (await cf12.progress(f12, 1000)) === null);
    fs.rmSync(path.join(mmcs, "tmpm-0x000000000000014f"));
    fs.writeFileSync(path.join(mmcs, "tmpm-0x0000000000000150"), Buffer.alloc(2000));
    fs.writeFileSync(path.join(mmcs, "ckcache.db"), Buffer.alloc(10));
    // Left over from an earlier download (not written since this one began): not a candidate.
    const old = path.join(mmcs, "tmpm-0x000000000000004e");
    fs.writeFileSync(old, Buffer.alloc(200));
    fs.utimesSync(old, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
    const g1 = await cf12.progress(f12, 1000);
    check("progress: the one new copy in MMCS no bigger than the file", g1 && g1.bytes === 400 && g1.total === 1000, JSON.stringify(g1));
    await sleep(20);
    fs.writeFileSync(path.join(mmcs, "tmpm-0x0000000000000151"), Buffer.alloc(100));
    fs.appendFileSync(tmpm, Buffer.alloc(300));
    const g2 = await cf12.progress(f12, 1000);
    check("progress: keeps to that copy once found", g2 && g2.bytes === 700, JSON.stringify(g2));
    fs.appendFileSync(tmpm, Buffer.alloc(300));
    fs.renameSync(tmpm, path.join(stage, "0495E99A-1111-2222-3333-444455556666.bin"));
    const g2b = await cf12.progress(f12, 1000);
    check("progress: followed into Staging (renamed whole, same birth time)", g2b && g2b.bytes === 1000, JSON.stringify(g2b));
    fs.rmSync(path.join(stage, "0495E99A-1111-2222-3333-444455556666.bin"));
    const g3 = await cf12.progress(f12, 1000);
    check("progress: the copy gone (iCloud puts it in place) -> all of it", g3 && g3.bytes === 1000, JSON.stringify(g3));
    cf12.cancelDownload(f12);
    await p12;
    check("progress: after the download -> null", (await cf12.progress(f12, 1000)) === null);
    check("staging folders: iCloud's, next to iCloud Drive and in the user folder", (() => {
      const { icloudStagingDirs } = require("../src/main/cloud-files");
      const d = icloudStagingDirs({ dir: "D:\\iCloudDrive", provider: "iCloud Drive" });
      return d.length === 4 && d[0] === "D:\\iCloudDriveCache\\Apple Inc\\CloudKit\\iCloudDrive\\MMCS" && d[1] === "D:\\iCloudDriveCache\\Apple Inc\\iCloudDriveAppData\\Staging"
        && /iCloudDriveCache\\Apple Inc\\CloudKit\\iCloudDrive\\MMCS$/.test(d[2]) && /iCloudDriveCache\\Apple Inc\\iCloudDriveAppData\\Staging$/.test(d[3])
        && icloudStagingDirs({ dir: "C:\\Users\\x\\OneDrive", provider: "OneDrive" }).length === 0;
    })());
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

function staticChecks() {
  const app = read("src/renderer/app.js");
  const card = /function renderFolderVideoCard\([\s\S]*?\n}\n/.exec(app);
  check("Thư viện card read", Boolean(card));
  const body = card ? card[0] : "";
  check("Thư viện: a cloud-only card has no <video> (no picture, no resolution read)", /cloudOnly\s*\n?\s*\?\s*`<span class="folder-thumb-cloud">/.test(body) && /: `<video class="folder-thumb-video"/.test(body));
  check("Thư viện: no 'Đang đọc' for a cloud-only file", /\(cloudOnly \? "" : "Đang đọc"\)/.test(body));
  const load = /async function loadVideoPath\([\s\S]*?\n}\n/.exec(app);
  check("player: loadVideoPath asks for a cloud file before anything else", Boolean(load) && /ensureVideoLocal\(pathValue, options\)\)\) return -1;\n\s*const sourceToken = setVideoPath/.test(load[0]));
  // Every caller either checks the token (-1 never matches) or just redraws.
  const files = { "src/renderer/app.js": app, "src/renderer/upscale.js": read("src/renderer/upscale.js") };
  const bad = [];
  for (const [file, text] of Object.entries(files)) {
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (!/await loadVideoPath\(/.test(line) || /^\s*async function/.test(line)) return;
      const next = lines.slice(i, i + 14).join("\n").split(/\n\s*(?:async )?function /)[0];
      if (/!== state\.player\.sourceToken/.test(next) || /return render\(\);/.test(next)) return;
      bad.push(`${file}:${i + 1}`);
    });
  }
  check("player: every caller of loadVideoPath stops when the video did not open", !bad.length, bad.join(", "));
  check("player: Esc on the cloud dialog closes it first (cancels a download)", /function closeTopDialog\(\) \{\n\s*if \(cloudAsk\.open\) return closeCloudDialog\(\);/.test(app));
  check("player: the cloud dialog is drawn with the others and keyed", app.includes("${renderCloudDialog()}") && /const cloud = cloudModalKey\(\);/.test(app));

  const main = read("src/main/main.js");
  check("scan: the folder scan marks cloud videos", /await markCloudVideos\(videos\);\n\n\s*return \{\n\s*path: rootPath,/.test(main));
  check("seek preview: attributes through the helper, sync roots from the registry", /readAttrs: \(filePath\) => cloudFiles\.attributes\(filePath\)/.test(main) && /inCloudDir: \(filePath\) => Boolean\(cloudFiles\.rootOfSync\(filePath\)\)/.test(main));
  check("download: keeps the PC awake while it runs", /keepAwake\.hold\("cloud", true\);[\s\S]{0,400}cloudFiles\.download\(target\)/.test(main));
  check("download: refused without the free space", /if \(!info\.enoughSpace\) return \{ ok: false, code: "disk-full"/.test(main));
  check("quit: cloud downloads stopped", /keepAwake\.dispose\(\);\n\s*cloudFiles\.dispose\(\);/.test(main));
  check("Kho: gets the cloud check", /cloudRootOf: \(dir\) => cloudFiles\.rootOfSync\(dir\)/.test(main));
  const preload = read("src/main/preload.js");
  check("preload: cloud.info / download / cancel / mark", ["cloud:info", "cloud:download", "cloud:cancel", "cloud:mark"].every((c) => preload.includes(`"${c}"`) && main.includes(`"${c}"`)));
  check("Explorer: several videos opened together are marked too (no scan for them)", /const marks = await desktop\.cloud\.mark\(videos\);/.test(app));

  const ipc = read("src/main/vault-ipc.js");
  const blocked = /function blockedReason\(dir, \{ member = false \} = \{\}\) \{[\s\S]*?\n {2}\}\n/.exec(ipc);
  // GĐ2: never the Kho chính (new Kho, open, move); a drive of the Kho only in iCloud Drive (vault:addMember, member: true).
  check("Kho: a folder in iCloud / OneDrive is refused as the Kho chính (new Kho, open, move)", Boolean(blocked) && /const cloud = cloudRootOf\(dir\);\n\s*if \(cloud && !member\) return \{ code: "cloud"/.test(blocked[0]));
  check("Kho: as a drive of the Kho, iCloud Drive only (not OneDrive)", Boolean(blocked) && /if \(cloud && !\/\^iCloud Drive\$\/i\.test\(String\(cloud\.provider\)\)\) return \{ code: "cloud"/.test(blocked[0]) && /const blocked = blockedReason\(target, \{ member: true \}\);/.test(ipc) && (ipc.match(/blockedReason\([^)]*\{ member: true \}\)/g) || []).length === 1);
  const disable = /handle\("vault:disableLock"[\s\S]*?withPin\(/.exec(ipc);
  check("Kho: Tắt khoá refused before the PIN when a Kho folder is in the cloud", Boolean(disable) && /vaultCloudRoot\(v\);\n\s*if \(cloud\) throw vaultError\("cloud"/.test(disable[0]));
  check("Kho: the state says so (button off in Cài đặt)", /cloud: \(\(\) => \{\n\s*const root = vaultCloudRoot\(\);/.test(ipc) && /s\.cloud\n\s*\? `<button type="button" class="btn small danger-text" disabled/.test(read("src/renderer/vault.js")));

  check("Kho import list: no ffprobe / fingerprint for a cloud-only file", /const info = remote \? null : await probeMedia\(c\.path\);/.test(ipc) && /const quick = remote \? "" : await quickFingerprint/.test(ipc) && /cloudStates: \(paths(, opts)?\) => cloudFiles\.states\(paths(, opts)?\)/.test(main));
  check("Kho import: a cloud file is copied, never moved by a rename", /!\(this\.o\.inCloud && this\.o\.inCloud\(src\.path\)\)/.test(read("src/main/vault-jobs.js")) && /inCloud: \(file\) => Boolean\(cloudRootOf\(file\)\)/.test(ipc));
  const cs = read("tools/upscaler/CloudFiles.cs");
  check("helper: cloud-state --stdin reads UTF-8", /opts\.Str\("stdin"\) != null/.test(cs) && /new StreamReader\(Console\.OpenStandardInput\(\), new System\.Text\.UTF8Encoding\(false\)\)/.test(cs));
  check("helper: --quick opens no handle (size from the directory entry)", /if \(quick\)\n\s*\{[\s\S]*?new FileInfo\(path\)\.Length[\s\S]*?return new Info\(path, true, dir, size, attrs, false/.test(cs));
  check("helper: no cloud-free left in the usage text", !/cloud-free/.test(read("tools/upscaler/Program.cs")));
}

function helperLines(args, input) {
  const r = spawnSync(HELPER, args, { input, encoding: "utf8", windowsHide: true, timeout: 30000 });
  return String(r.stdout || "").split(/\r?\n/).filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
}

async function part2() {
  if (!fs.existsSync(HELPER)) return check("--real: vendor/upscaler/visubly-upscaler.exe (npm run build:upscaler)", false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-cloud-"));
  const names = ["Phim thử ổ đĩa.mp4", "Tập 1 — “ngoặc” & 'nháy'.mkv"];
  names.forEach((n, i) => fs.writeFileSync(path.join(dir, n), Buffer.alloc(1000 + i, 7)));
  const paths = names.map((n) => path.join(dir, n));
  const lines = helperLines(["cloud-state", "--stdin", "--quick"], `${paths.join("\n")}\n${path.join(dir, "khong-co.mp4")}\n`);
  const states = lines.filter((l) => l.type === "state");
  check("--real: one state per line, names kept (UTF-8 both ways)", states.length === 3 && states[0].path === paths[0] && states[1].path === paths[1], JSON.stringify(states.map((s) => s.path)));
  check("--real: local files: not cloud-only, size and allocated size", states[0].exists && !states[0].cloudOnly && states[0].size === 1000 && states[1].size === 1001 && states[0].onDisk >= 1000);
  check("--real: a missing file says so", states[2].exists === false);
  check("--real: done line", lines.some((l) => l.type === "done" && l.files === 3));
  const cf = createCloudFiles({ helperPath: HELPER });
  const roots = await cf.loadRoots();
  console.log(`     sync roots here: ${roots.map((r) => `${r.provider} (${r.dir})`).join(", ") || "none"}`);
  check("--real: a temp folder is not in a sync root", cf.rootOfSync(paths[0]) === null && (await cf.info(paths[0])).cloud === false);
  fs.rmSync(dir, { recursive: true, force: true });
}

async function part3() {
  if (!fs.existsSync(HELPER)) return check("--icloud: needs the helper", false);
  const cf = createCloudFiles({ helperPath: HELPER, log: (l, m) => console.log(`     [${l}] ${m}`) });
  const roots = await cf.loadRoots();
  const icloud = roots.find((r) => r.id === "iCloudDrive");
  if (!icloud) return check("--icloud: iCloud Drive is set up on this PC", false);
  const dir = path.join(icloud.dir, `ViSUBLY test ${crypto.randomBytes(3).toString("hex")}`);
  fs.mkdirSync(dir);
  const file = path.join(dir, "Video thử mây.mp4");
  const state = () => helperLines(["cloud-state", "--path", file])[0] || {};
  try {
    fs.writeFileSync(file, crypto.randomBytes(40 * 1024 * 1024));
    const sha = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    let t0 = Date.now();
    while (state().inSync !== true && Date.now() - t0 < 180000) await sleep(1000);
    check("--icloud: the test file went up", state().inSync === true, `${Math.round((Date.now() - t0) / 1000)} s`);
    helperLines(["cloud-unpin", "--path", file]);
    t0 = Date.now();
    while (!(state().cloudOnly && (state().onDisk || 0) < 65536) && Date.now() - t0 < 90000) await sleep(1000);
    const freed = state();
    check("--icloud: freed from this PC (cloud-only, nothing allocated)", freed.cloudOnly && (freed.onDisk || 0) < 65536, JSON.stringify(freed));
    const info = await cf.info(file);
    check("--icloud: info says cloud-only with its size and free space", info.cloud && info.cloudOnly && info.size === 40 * 1024 * 1024 && info.free > 0 && info.provider === "iCloud Drive", JSON.stringify(info));
    const scan = await cf.states([file]);
    await sleep(4000);
    const after = state();
    check("--icloud: asking (info, states) downloaded nothing", scan.get(file)?.cloudOnly && after.cloudOnly && (after.onDisk || 0) < 65536, JSON.stringify(after));
    // Cancel early, then see whether iCloud goes on by itself.
    const pending = cf.download(file);
    await sleep(800);
    cf.cancelDownload(file);
    const cancelled = await pending;
    check("--icloud: a cancelled download says so", cancelled.cancelled === true, JSON.stringify(cancelled));
    await sleep(12000);
    const afterCancel = state();
    console.log(`     after cancel + 12 s: cloudOnly=${afterCancel.cloudOnly} onDisk=${afterCancel.onDisk}`);
    // 40 MB may be here before the cancel lands (~3 s): then iCloud frees it again, it is unpinned now.
    let t1 = Date.now();
    while (!state().cloudOnly && Date.now() - t1 < 30000) await sleep(1000);
    check("--icloud: after a cancel the file ends up only on the cloud again", state().cloudOnly, JSON.stringify(state()));
    if (!state().cloudOnly) {
      // iCloud finished it anyway: free it again for the real download below.
      helperLines(["cloud-unpin", "--path", file]);
      t0 = Date.now();
      while (!state().cloudOnly && Date.now() - t0 < 60000) await sleep(1000);
    }
    t0 = Date.now();
    // GĐ4: how far it got, from iCloud's staging copy (the file itself stays empty until the last ~2 s).
    const total = fs.statSync(file).size;
    const going = cf.download(file);
    const seenBytes = [];
    let finished = false;
    going.then(() => { finished = true; });
    while (!finished) {
      const g = await cf.progress(file, total);
      seenBytes.push(g ? g.bytes : null);
      await sleep(300);
    }
    const done = await going;
    const known = seenBytes.filter((b) => b != null);
    console.log(`     progress: ${seenBytes.length} looks, ${known.length} with bytes: ${known.slice(0, 4).concat(known.length > 8 ? ["…"] : [], known.slice(-4)).map((b) => (typeof b === "number" ? Math.round(b / 1048576) + " MB" : b)).join(", ")}`);
    check("--icloud: progress from the staging copy, going up, never past the file", known.length > 0 && known.every((b, i) => b <= total && (i === 0 || b >= known[i - 1])), JSON.stringify(seenBytes));
    const back = state();
    check("--icloud: download brings the whole file back", done.ok && !back.cloudOnly && back.onDisk >= back.size, `${JSON.stringify(done)} ${JSON.stringify(back)}`);
    const sha2 = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    check("--icloud: same bytes as written", sha2 === sha);
    // Right after the cancel above iCloud waits ~110 s before it sends anything, then goes on from its copy (21/12).
    console.log(`     download: ${Math.round((Date.now() - t0) / 100) / 10} s for 40 MB, right after a cancel`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  await part1();
  staticChecks();
  if (process.argv.includes("--real")) await part2();
  if (process.argv.includes("--icloud")) await part3();
  const failed = results.filter((l) => l.startsWith("FAIL")).length;
  console.log(failed ? `${failed} FAILED` : `all ${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
