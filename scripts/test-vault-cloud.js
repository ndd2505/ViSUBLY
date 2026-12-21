// Tests for Kho trên iCloud GĐ2 (vault-set.js "cloud" drives, vault-store liveDir / swapDir, the jobs passing by
// videos only on the cloud) and GĐ3 ("Đẩy lên iCloud" / "Kéo về máy": rename in or copy up, wait until it is up,
// free it, delete the old copy; download then copy down; room, cancel, a quit in between, lanes). Temp folders only:
// iCloud Drive is faked (o.cloud), "<root>/D/iCloudDrive" plays it, Sets say which files are only on the cloud and
// whether iCloud has them yet. The real iCloud is in scripts/e2e-icloud.js and scripts/e2e-icloud-vault.js.
// Run: node scripts/test-vault-cloud.js
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vc = require("../src/main/vault-crypto");
const store = require("../src/main/vault-store");
const { VaultSet, cloudFileKind, cloudLabel, MOVED_MARK } = require("../src/main/vault-set");
const { VaultJobs } = require("../src/main/vault-jobs");
const { hideCommands } = require("../src/main/vault-hide");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail ? "  -> " + detail : ""}`);
async function errorOf(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error;
  }
}
const codeOf = async (fn) => {
  const e = await errorOf(fn);
  return e ? e.code || e.message : null;
};
const readAll = async (reader) => {
  const parts = [];
  for await (const piece of reader.chunks(0, reader.size - 1)) parts.push(piece);
  await reader.close();
  return Buffer.concat(parts);
};
const device = { id: "device-a", name: "PC-A", secret: crypto.randomBytes(32) };
const lc = (p) => path.resolve(p).toLowerCase();
// "Drives" are temp folders <root>/E, <root>/D: a path is on a vault's drive when it sits under that vault's parent.
const fakeDrive = async (a, b) => path.resolve(a).toLowerCase().startsWith(path.dirname(path.resolve(b)).toLowerCase() + path.sep);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(15);
  }
}

function walk(dir) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function makeJobs(getVault, extra = {}) {
  return new VaultJobs({
    getVault,
    probe: async () => ({ duration: 12.5, width: 1280, height: 720, videoCodec: "h264" }),
    makeThumb: async () => Buffer.from("fake-jpeg-bytes"),
    trash: async (file) => fs.rmSync(file, { force: true }),
    freeSpace: async () => ({ free: 500 * 1024 ** 3, total: 1000 * 1024 ** 3 }),
    reserveBytes: 0,
    isPlaying: () => false,
    ...extra
  });
}
function idle(jobs) {
  if (!jobs.isActive()) return Promise.resolve();
  return new Promise((resolve) => jobs.once("idle", resolve));
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-vaultcloud-"));
  const E = path.join(root, "E", "ViSUBLY Vault");
  const D = path.join(root, "D", "ViSUBLY Vault");
  const cloudRoot = path.join(root, "D", "iCloudDrive");
  const C = path.join(cloudRoot, "ViSUBLY Vault");
  const liveBase = path.join(root, "D", ".visubly-live");
  const copiesDir = path.join(root, "userdata", "vault-headers");
  const src = path.join(root, "src");
  for (const d of [path.dirname(E), path.dirname(D), cloudRoot, src]) fs.mkdirSync(d, { recursive: true });

  // ---- the fake iCloud Drive ----------------------------------------------------------------------------------
  const cloudOnly = new Set();
  const pinned = new Set();
  const pinCalls = [];
  let statesWork = true;
  // GĐ3: uploadsHeld = iCloud has not taken anything yet (inSync false for every file in iCloud Drive).
  let uploadsHeld = false;
  let syncAsks = 0;
  const downloads = [];
  let downloadFail = false;
  let downloadHold = null; // { resolve } while a download waits for cancelDownload
  // GĐ4: "Free up space" stays set on a video: iCloud frees it again whenever it comes down, unless its pin state is
  // changed first (unspecified / pinned). active: downloads running; roomForView: free on the drive of iCloud Drive.
  const unpinned = new Set();
  const pinStates = [];
  const active = new Set();
  let roomForView = 500 * 1024 ** 3;
  const inCloud = (p) => store.isInside(path.resolve(p), cloudRoot);
  // Same volume: the first folder under root (E, D): D:\ViSUBLY Vault and D:\iCloudDrive share one.
  const volOf = (p) => path.relative(root, path.resolve(p)).split(path.sep)[0].toLowerCase();
  const fakeVolume = async (a, b) => volOf(a) === volOf(b);
  const fake = {
    rootOf: (dir) => (store.samePath(dir, cloudRoot) || store.isInside(path.resolve(dir), cloudRoot) ? { provider: "iCloud Drive", dir: cloudRoot } : null),
    liveDir: (id) => path.join(liveBase, id),
    tree: async (dir) => walk(dir).map((f) => ({ path: f, exists: true, dir: false, size: fs.statSync(f).size, cloudOnly: cloudOnly.has(lc(f)), pinned: pinned.has(lc(f)) })),
    states: async (paths, { sync = false } = {}) => {
      if (sync) syncAsks += 1;
      return new Map(statesWork ? paths.map((p) => [p, fs.existsSync(p) ? { exists: true, cloudOnly: cloudOnly.has(lc(p)), pinned: pinned.has(lc(p)), inSync: sync ? !(uploadsHeld && inCloud(p)) : null } : { exists: false }]) : []);
    },
    setPin: async (paths, pin, { flat = false } = {}) => {
      pinCalls.push({ paths: paths.map(lc), pin, flat });
      for (const p of paths) (pin ? pinned.add(lc(p)) : pinned.delete(lc(p)));
      for (const p of paths) (pin ? unpinned.delete(lc(p)) : unpinned.add(lc(p)));
      // iCloud frees an unpinned video that is up ("Free up space": 1-6 s).
      if (!pin) for (const p of paths) if (inCloud(p) && !uploadsHeld && cloudFileKind(C, p) === "video") cloudOnly.add(lc(p));
      // GĐ5: an original in iCloud Drive (outside the Kho) is up long ago: freed whatever the Kho's uploads do.
      if (!pin) for (const p of paths) if (inCloud(p) && !store.isInside(path.resolve(p), C) && /\.(mp4|mkv|mov)$/i.test(p)) cloudOnly.add(lc(p));
      return { files: paths.length, failed: 0 };
    },
    download: async (file) => {
      downloads.push(lc(file));
      active.add(lc(file));
      try {
        if (downloadHold) {
          const r = await new Promise((resolve) => { downloadHold.resolve = resolve; });
          if (r === "cancel") return { ok: false, cancelled: true };
        }
        if (downloadFail) return { ok: false, error: "fake" };
        cloudOnly.delete(lc(file));
        if (unpinned.has(lc(file))) cloudOnly.add(lc(file)); // iCloud frees it again at once
        return { ok: true };
      } finally {
        active.delete(lc(file));
      }
    },
    setPinState: async (paths, state) => {
      pinStates.push({ paths: paths.map(lc), state });
      for (const p of paths) {
        pinned.delete(lc(p));
        unpinned.delete(lc(p));
        if (state === "pinned") pinned.add(lc(p));
        if (state === "unpinned") unpinned.add(lc(p));
      }
      return { files: paths.length, failed: 0 };
    },
    info: async (file) => {
      const here = fs.existsSync(file);
      const size = here ? fs.statSync(file).size : 0;
      const only = cloudOnly.has(lc(file));
      const need = Math.ceil(size * 1.7) + 512 * 1024 ** 2;
      return { cloud: true, provider: "iCloud Drive", exists: here, cloudOnly: only, size, ...(only ? { drive: "D:", free: roomForView, need, estimateSec: 3, enoughSpace: roomForView >= need } : {}) };
    },
    downloading: (file) => active.has(lc(file)),
    progress: async (file, total) => (active.has(lc(file)) ? { bytes: Math.floor(total / 2), total } : null),
    cancelDownload: (file) => {
      if (downloadHold && downloadHold.resolve) downloadHold.resolve("cancel");
      return Boolean(file);
    }
  };
  const open = (extra = {}) => VaultSet.open(E, { copiesDir, sameDrive: fakeDrive, sameVolume: fakeVolume, cloud: fake, ...extra });
  let set = null;
  try {
    // ---- helpers with no vault ------------------------------------------------------------------------------
    const id32 = "a".repeat(32);
    check("kind: the video of an item", cloudFileKind(C, path.join(C, "items", id32, "video.vsv")) === "video");
    check("kind: a plain video too (any other name in an item)", cloudFileKind(C, path.join(C, "items", id32, "Phim hay.mp4")) === "video");
    check("kind: meta, cover, preview, subtitles are small", ["meta.vsm", "meta.json", "thumb.vsb", "thumb.jpg", "preview.vsb", "preview.mp4", "sub-0.vsb", "sub-11.vsb", "Phim hay.srt", ".moved-to"].every((n) => cloudFileKind(C, path.join(C, "items", id32, n)) === "small"));
    check("kind: header, folders and .set copies are small", ["visubly-vault.json", "visubly-vault.json.bak", "folders.vsm"].every((n) => cloudFileKind(C, path.join(C, n)) === "small") && cloudFileKind(C, path.join(C, ".set", `${id32}.json`)) === "small");
    check("kind: half-written temp files and other folders are left alone", cloudFileKind(C, path.join(C, "items", id32, "meta.vsm.tmp-0123abcd")) === "" && cloudFileKind(C, path.join(C, ".tmp", "x", "video.vsv")) === "" && cloudFileKind(C, path.join(root, "elsewhere.vsv")) === "");
    check("label: iCloud Drive -> iCloud", cloudLabel({ provider: "iCloud Drive" }) === "iCloud" && cloudLabel({ provider: "OneDrive" }) === "OneDrive");
    const shallow = hideCommands(C, { platform: "win32", env: { SystemRoot: "C:\\Windows" }, shallow: true });
    const deep = hideCommands(C, { platform: "win32", env: { SystemRoot: "C:\\Windows" } });
    check("hide: a cloud folder gets the folder only, never every file inside", shallow.length === 1 && deep.length === 2 && shallow[0][1].includes("+h"));
    let sizesOk = true;
    for (const n of [0, 1, 4096, 65535, 65536, 65537, 200000]) {
      const file = path.join(root, `size-${n}.vsv`);
      const w = await vc.EncryptedFileWriter.create(file, vc.randomKey());
      if (n) await w.write(crypto.randomBytes(n));
      await w.finish();
      if (fs.statSync(file).size !== vc.encryptedSize(n)) sizesOk = false;
    }
    check("encryptedSize: the size EncryptedFileWriter writes (0 B to 200 kB)", sizesOk);

    // ---- a Kho on E (primary) and D, then iCloud Drive --------------------------------------------------------
    await store.Vault.create(E);
    set = await open();
    await set.acquire();
    await set.prepare();
    const dRes = await set.addMember(D);
    check("setup: a Kho on D next to E", set.entries.length === 2 && !dRes.cloud);
    check("no lock: iCloud Drive refused (everything on it must be encrypted)", (await codeOf(() => set.addMember(C))) === "no-lock" && !fs.existsSync(path.join(C, store.HEADER_FILE)));
    await set.enableLock("1234", device);
    const added = await set.addMember(C);
    const ce = set.entries.find((e) => e.id === added.id);
    check("add: iCloud Drive becomes a drive of the Kho", Boolean(added.created && added.cloud && added.cloud.provider === "iCloud Drive" && ce && ce.cloud && ce.vault));
    check("add: next to the Kho on D (one Kho per disk does not count a cloud folder)", set.entries.length === 3 && set.present().length === 3);
    check("add: same keyId and lock as the other drives", ce.vault.keyId === set.keyId && store.sameLock(ce.vault.header, set.primary.header));
    const m = set.members.find((x) => x.id === added.id);
    check("members: cloud { provider } and the label iCloud", Boolean(m && m.cloud && m.cloud.provider === "iCloud Drive" && m.label === "iCloud") && set.letterOf(added.id) === "iCloud" && set.isCloudMember(added.id) && !set.isCloudMember(set.primaryEntry.id));
    const live = path.join(liveBase, added.id);
    check("live: .lock is on this PC, outside iCloud", fs.existsSync(path.join(live, store.LOCK_FILE)) && !fs.existsSync(path.join(C, store.LOCK_FILE)));
    check("live: staging is outside iCloud too", store.samePath(ce.vault.tmpDir(), path.join(live, store.TMP_DIR)) && store.samePath(ce.vault.swapDir(), path.join(C, store.TMP_DIR)));
    const flat = pinCalls.filter((c) => c.flat && c.pin);
    check("pins: the folders get a flat pin (what comes later inherits it)", flat.some((c) => c.paths.includes(lc(C)) && c.paths.includes(lc(path.join(C, store.ITEMS_DIR)))));
    check("pins: the header is pinned on its own", pinned.has(lc(path.join(C, store.HEADER_FILE))));
    check("same: a second Kho in iCloud Drive is refused", (await codeOf(() => set.addMember(path.join(cloudRoot, "Kho khác")))) === "same-drive");
    check("primary: a local drive with the same letter as iCloud Drive is still one per disk", (await codeOf(() => set.addMember(path.join(root, "D", "Kho hai")))) === "same-drive");

    // ---- where new videos go ----------------------------------------------------------------------------------
    const info = await set.drivesInfo();
    const ci = info.find((d) => d.id === added.id);
    check("drivesInfo: a cloud drive has no free space, label iCloud", ci && ci.free === null && ci.label === "iCloud" && ci.cloud && !ci.failing);
    const p1 = await set.pickTarget({ prefer: added.id, need: 1000, info });
    check("pickTarget: never the cloud drive, even when asked for it", p1.memberId !== added.id && /iCloud Drive không nhận video mới/.test(p1.reason), JSON.stringify(p1));
    const p2 = await set.pickTarget({ source: path.join(cloudRoot, "phim.mp4"), need: 1000, rule: "same", info });
    check("pickTarget: a file inside iCloud Drive goes to the Kho of its disk, not to iCloud", p2.memberId !== added.id);
    const near = await set.memberOnDriveOf(path.join(cloudRoot, "phim.mp4"));
    check("memberOnDriveOf: never the cloud drive", !near || near.id !== added.id);

    // ---- a video on the cloud drive (put there by hand: pushing is GĐ3) --------------------------------------
    const video = crypto.randomBytes(300 * 1024 + 17);
    fs.writeFileSync(path.join(src, "a.mp4"), video);
    const jobs = makeJobs(() => set);
    jobs.enqueueImport([{ path: path.join(src, "a.mp4"), group: "Phim" }], { format: "keep" });
    await idle(jobs);
    const [item] = await set.listItems();
    check("setup: one encrypted video in the Kho chính", Boolean(item && item.encrypted && item.memberId === set.primaryEntry.id));
    fs.cpSync(set.primary.itemDir(item.id), ce.vault.itemDir(item.id), { recursive: true });
    fs.rmSync(set.primary.itemDir(item.id), { recursive: true, force: true });
    set.itemMap.clear();
    const listed = (await set.listItems()).find((i) => i.id === item.id);
    check("list: the video is on the cloud drive, marked cloud (on this PC)", Boolean(listed && listed.memberId === added.id && listed.cloud && listed.cloud.provider === "iCloud Drive" && listed.cloud.only === false), JSON.stringify(listed && listed.cloud));
    const opened = await set.openVideo(item.id);
    check("open: a video of the cloud drive that is on this PC plays", (await readAll(opened.reader)).equals(video));
    const vfile = path.join(ce.vault.itemDir(item.id), "video.vsv");
    cloudOnly.add(lc(vfile));
    set.cloudLocal.clear();
    set.cloudTrees.clear();
    check("open: only on the cloud -> cloud-only (never read)", (await codeOf(() => set.openVideo(item.id))) === "cloud-only");
    const listed2 = (await set.listItems()).find((i) => i.id === item.id);
    check("list: only on the cloud -> cloud.only", Boolean(listed2 && listed2.cloud && listed2.cloud.only === true));
    check("cloudOnlyIds: has it", (await set.cloudOnlyIds()).has(item.id));
    cloudOnly.delete(lc(vfile));
    set.cloudLocal.clear();
    statesWork = false;
    check("open: state not readable -> counts as only on the cloud", (await codeOf(() => set.openVideo(item.id))) === "cloud-only");
    statesWork = true;
    check("open: back on this PC -> plays again", Boolean(await set.openVideo(item.id).then((o) => o.reader.close().then(() => true))));

    // ---- moves to and from the cloud (GĐ3; the jobs are tested at the end) ---------------------------------------
    cloudOnly.add(lc(vfile));
    set.cloudLocal.clear();
    check("move: from the cloud drive, the video must be here first (never read from the cloud)", (await codeOf(() => set.moveStage(item.id, set.primaryEntry.id))) === "cloud-only");
    cloudOnly.delete(lc(vfile));
    set.cloudLocal.clear();
    const downStage = await set.moveStage(item.id, set.primaryEntry.id);
    check("move: from the cloud drive with the video here: staged on the new drive", store.isInside(downStage, E));
    fs.rmSync(downStage, { recursive: true, force: true });
    fs.writeFileSync(path.join(src, "b.mp4"), crypto.randomBytes(100 * 1024));
    jobs.enqueueImport([{ path: path.join(src, "b.mp4"), group: "Phim" }], { format: "keep" });
    await idle(jobs);
    const local = (await set.listItems()).find((i) => i.id !== item.id);
    check("import: the new video went to a local drive", Boolean(local && !set.isCloudMember(local.memberId) && !local.cloud));
    const upStage = await set.moveStage(local.id, added.id);
    check("move: to the cloud drive stages on this PC (live folder, same volume as iCloud Drive)", store.isInside(upStage, live));
    fs.rmSync(upStage, { recursive: true, force: true });
    const dl = await set.pickDownloadTarget({ group: "Phim", need: 1000 });
    check("download: never to the cloud drive (even for a folder that has videos there)", dl.memberId !== added.id);

    // ---- staging, swaps, cleanup ------------------------------------------------------------------------------
    const stage = await set.stageDir(`${item.id}.new`, added.id);
    check("stage: a cloud drive stages on this PC (liveDir)", store.isInside(stage, live));
    check("paths: contains / isIncoming know the live folder", set.contains(path.join(live, store.TMP_DIR, "x")) && set.isIncoming(path.join(live, store.INCOMING_DIR, "d.mp4")) && !set.isIncoming(path.join(C, store.INCOMING_DIR, "d.mp4")));
    fs.cpSync(ce.vault.itemDir(item.id), stage, { recursive: true });
    await set.swapItem(item.id, stage);
    check("swap: the item is replaced in place, nothing left in either .tmp", fs.existsSync(path.join(ce.vault.itemDir(item.id), "video.vsv")) && !fs.existsSync(path.join(C, store.TMP_DIR, `${item.id}.old`)) && !fs.existsSync(stage));
    // A swap cut off after the old folder was parked: the next open puts it back (old in the cloud .tmp, new on this PC).
    fs.mkdirSync(path.join(C, store.TMP_DIR), { recursive: true });
    fs.renameSync(ce.vault.itemDir(item.id), path.join(C, store.TMP_DIR, `${item.id}.old`));
    await ce.vault.cleanupTemp();
    check("cleanup: a parked old folder in the cloud .tmp goes back", fs.existsSync(path.join(ce.vault.itemDir(item.id), "video.vsv")) && !fs.existsSync(path.join(C, store.TMP_DIR)));

    // ---- small files stay on this PC ----------------------------------------------------------------------------
    pinned.delete(lc(path.join(ce.vault.itemDir(item.id), "meta.vsm")));
    pinned.delete(lc(ce.vault.itemDir(item.id)));
    const kept = await set.keepCloudLocal(ce);
    check("keep: an unpinned meta and item folder are pinned again", kept && kept.files >= 1 && kept.dirs >= 1 && pinned.has(lc(path.join(ce.vault.itemDir(item.id), "meta.vsm"))));
    check("keep: a video is never pinned (no download by surprise)", !pinCalls.some((c) => c.pin && c.paths.some((p) => p.endsWith("video.vsv"))));
    check("keep: item folders only ever get a flat pin", !pinCalls.some((c) => !c.flat && c.paths.some((p) => p === lc(ce.vault.itemDir(item.id)) || p === lc(C))));

    // ---- jobs pass by videos only on the cloud ------------------------------------------------------------------
    cloudOnly.add(lc(vfile));
    set.cloudLocal.clear();
    set.cloudTrees.clear();
    let previewCalls = 0;
    const pjobs = makeJobs(() => set, {
      previewSource: async () => { previewCalls += 1; throw new Error("not here"); },
      encoder: { makePreview: async () => { previewCalls += 1; return Buffer.from("clip"); } }
    });
    const [pid] = pjobs.enqueuePreviews([item.id], { sec: 15 });
    await idle(pjobs);
    const pj = pjobs.list().find((j) => j.id === pid);
    check("previews: a video only on the cloud is passed by, not read", previewCalls === 0 && pj && pj.result && pj.result.cloudSkipped === 1 && pj.result.made === 0, JSON.stringify(pj && pj.result));
    const [kid] = pjobs.enqueueCheck();
    await idle(pjobs);
    const kj = pjobs.list().find((j) => j.id === kid);
    const kd = kj && kj.result && kj.result.drives.find((d) => d.id === added.id);
    check("check: counted as on the cloud, size right, not read back", Boolean(kd && kd.cloud && kd.cloud.count === 1 && kd.cloud.sizeOff.length === 0 && kd.good === 0 && kj.result.cloud.count === 1 && kj.status === "done"), JSON.stringify(kj && { status: kj.status, err: kj.error, d: kd }));
    fs.appendFileSync(vfile, Buffer.from([1]));
    const [kid2] = pjobs.enqueueCheck();
    await idle(pjobs);
    const kj2 = pjobs.list().find((j) => j.id === kid2);
    const kd2 = kj2 && kj2.result && kj2.result.drives.find((d) => d.id === added.id);
    check("check: a cloud file of the wrong size is a problem", Boolean(kd2 && kd2.cloud.sizeOff.length === 1 && kj2.result.problems >= 1));
    fs.truncateSync(vfile, fs.statSync(vfile).size - 1);
    await set.unlockWithPin("1234", device);
    const [did] = pjobs.enqueueDecryptAll({ removeLockOnDone: true });
    await idle(pjobs);
    const dj = pjobs.list().find((j) => j.id === did);
    check("decrypt-all: refused while the Kho has a cloud drive", Boolean(dj && dj.status === "error" && dj.error && dj.error.code === "cloud") && set.hasLock, JSON.stringify(dj && { status: dj.status, error: dj.error }));

    // ---- reopen, away and back, remove --------------------------------------------------------------------------
    const memberList = set.memberList();
    await set.release();
    check("release: the live .lock is gone", !fs.existsSync(path.join(live, store.LOCK_FILE)));
    set = await open({ members: memberList });
    await set.acquire();
    await set.prepare();
    const ce2 = set.entries.find((e) => e.id === added.id);
    check("reopen: the cloud drive is found again, cloud and liveDir set", Boolean(ce2 && ce2.cloud && ce2.vault && store.samePath(ce2.vault.liveDir, live) && fs.existsSync(path.join(live, store.LOCK_FILE))));
    fs.renameSync(C, `${C} away`);
    const gone = await set.refreshPresence();
    const msg = (set.members.find((x) => x.id === added.id) || {}).error;
    check("away: iCloud Drive folder gone -> the drive is away", gone.gone.includes(added.id) && msg && /iCloud Drive/.test(msg.message), JSON.stringify(msg));
    pinned.delete(lc(path.join(C, store.HEADER_FILE)));
    fs.renameSync(`${C} away`, C);
    const backAgain = await set.refreshPresence();
    check("back: found again, and its small files kept on this PC", backAgain.back.includes(added.id) && pinned.has(lc(path.join(C, store.HEADER_FILE))));
    await set.unlockWithPin("1234", device);
    check("remove: refused while it has videos", (await codeOf(() => set.removeMember(added.id))) === "not-empty");
    await set.deleteItem(item.id);
    await set.removeMember(added.id);
    check("remove: an empty cloud drive goes, its live folder too", !set.entries.some((e) => e.id === added.id) && !fs.existsSync(live) && !fs.existsSync(path.join(C, store.HEADER_FILE)));

    // ==== GĐ3: "Đẩy lên iCloud" / "Kéo về máy" ===============================================================
    const up = await set.addMember(C);
    const cid = up.id;
    const live3 = path.join(liveBase, cid);
    const dId = set.entries.find((e) => !e.primary && !e.cloud).id;
    const eId = set.primaryEntry.id;
    let roomOnD = 500 * 1024 ** 3;
    const cjobs = makeJobs(() => set, {
      cloudPollMs: 20,
      freeSpace: async (dir) => ({ free: volOf(dir) === "d" ? roomOnD : 500 * 1024 ** 3, total: 1000 * 1024 ** 3 })
    });
    const jobOf = (jid) => cjobs.list().find((j) => j.id === jid);
    const itOf = (jid, id) => ((jobOf(jid) || {}).items || []).find((x) => x.id === id) || {};
    const bytesX = crypto.randomBytes(200 * 1024 + 5);
    const bytesY = crypto.randomBytes(150 * 1024 + 9);
    fs.writeFileSync(path.join(src, "x.mp4"), bytesX);
    fs.writeFileSync(path.join(src, "y.mp4"), bytesY);
    cjobs.enqueueImport([{ path: path.join(src, "x.mp4"), group: "Mây" }, { path: path.join(src, "y.mp4"), group: "Mây" }], { format: "keep" });
    await idle(cjobs);
    const fresh = (await set.listItems()).filter((i) => i.group === "Mây");
    const x = fresh.find((i) => i.size && i.title && /x/.test(i.title)) || fresh[0];
    const y = fresh.find((i) => i !== x);
    check("gđ3 setup: two videos in the Kho chính (E)", Boolean(x && y && x.memberId === eId && y.memberId === eId));
    const play = async (id) => readAll((await set.openVideo(id)).reader);
    set.o.inUseMs = 0; // a video played a moment ago counts as in use for 15 s: not here

    // drive to drive still the same (y to D)
    const [jd] = cjobs.enqueueMoveDrive({ ids: [y.id], to: dId });
    await idle(cjobs);
    check("copy: a move between local drives still works (y to D)", jobOf(jd).status === "done" && set.memberIdOfItem(y.id) === dId && !fs.existsSync(set.primary.itemDir(y.id)) && (await play(y.id)).equals(bytesY));

    // ---- up by rename: y on D, the volume of iCloud Drive -------------------------------------------------------
    uploadsHeld = true;
    const [j1] = cjobs.enqueueMoveDrive({ ids: [y.id], to: cid });
    check("up: the job is a push (options.cloud up)", jobOf(j1).options.cloud === "up");
    await until(() => itOf(j1, y.id).st === "upload");
    const ceUp = set.entries.find((e) => e.id === cid);
    const dEntry = set.entries.find((e) => e.id === dId);
    check("rename: y went in at once (D copy gone, cloud has it), it waits for iCloud", itOf(j1, y.id).how === "rename" && !fs.existsSync(dEntry.vault.itemDir(y.id)) && fs.existsSync(path.join(ceUp.vault.itemDir(y.id), "video.vsv")), JSON.stringify(itOf(j1, y.id)));
    check("rename: noted in the live folder (cloud-moves.json), not in iCloud", set.cloudPendingIds().has(y.id) && fs.existsSync(path.join(live3, "cloud-moves.json")) && !fs.existsSync(path.join(C, "cloud-moves.json")));
    const ly = (await set.listItems()).find((i) => i.id === y.id);
    check("list: y on the cloud drive, uploading, still plays (on this PC)", Boolean(ly && ly.memberId === cid && ly.cloud && ly.cloud.uploading === true && ly.cloud.only === false) && (await play(y.id)).equals(bytesY), JSON.stringify(ly && ly.cloud));
    await until(() => (jobOf(j1).lanes || [])[0] === "cloud");
    check("lanes: while it waits for iCloud the job holds only the lane cloud", JSON.stringify(jobOf(j1).lanes) === '["cloud"]' && jobOf(j1).stage === "cloud-up", JSON.stringify(jobOf(j1).lanes));
    const [jimp] = cjobs.enqueueImport([{ path: path.join(src, "x.mp4"), group: "Khác" }], { format: "keep", memberId: dId });
    await until(() => ["done", "error"].includes((jobOf(jimp) || {}).status));
    check("lanes: an import onto D runs meanwhile (D's copy lane is free)", jobOf(jimp).status === "done" && jobOf(j1).status === "running", JSON.stringify({ imp: jobOf(jimp).status, mv: jobOf(j1).status }));
    check("busy: a second push / pull while one runs is refused", (await codeOf(() => cjobs.enqueueMoveDrive({ ids: [x.id], to: cid }))) === "busy");
    check("wait: asked for the in-sync state (attributes only)", syncAsks > 0);
    const yVideo = lc(path.join(ceUp.vault.itemDir(y.id), "video.vsv"));
    check("wait: nothing freed before iCloud has it", !pinCalls.some((c) => !c.pin && c.paths.includes(yVideo)));
    uploadsHeld = false;
    await idle(cjobs);
    check("up: done once iCloud has it", jobOf(j1).status === "done" && itOf(j1, y.id).st === "done" && jobOf(j1).doneCount === 1, JSON.stringify(jobOf(j1).status));
    check("free: then its video was freed on this PC (unpinned), nothing else", pinCalls.some((c) => !c.pin && c.paths.length === 1 && c.paths[0] === yVideo) && cloudOnly.has(yVideo));
    check("free: the note is gone", !set.cloudPendingIds().has(y.id) && JSON.parse(fs.readFileSync(path.join(live3, "cloud-moves.json"), "utf8")).length === 0);
    set.cloudLocal.clear();
    check("free: y now only on the cloud (never read)", (await codeOf(() => set.openVideo(y.id))) === "cloud-only");

    // ---- up by copy: x on E (another volume), cut off by a quit --------------------------------------------------
    uploadsHeld = true;
    const [j2] = cjobs.enqueueMoveDrive({ ids: [x.id], to: cid });
    await until(() => itOf(j2, x.id).st === "upload");
    check("copy up: x copied, read back and put in iCloud Drive (how up)", itOf(j2, x.id).how === "up" && fs.existsSync(path.join(ceUp.vault.itemDir(x.id), "video.vsv")));
    check("copy up: the copy on E stays (marked) until iCloud has it", fs.existsSync(path.join(set.primary.itemDir(x.id), MOVED_MARK)) && fs.existsSync(path.join(set.primary.itemDir(x.id), "video.vsv")));
    const lx = (await set.listItems()).filter((i) => i.id === x.id);
    check("list: x listed once, on the cloud drive", lx.length === 1 && lx[0].memberId === cid && lx[0].cloud.uploading === true);
    check("copy up: the staging folder is gone", !fs.existsSync(path.join(live3, store.TMP_DIR, `${x.id}.mv`)));
    cjobs.cancel(j2);
    await idle(cjobs);
    check("stop: x stays on the cloud drive, still waiting, E copy kept", jobOf(j2).status === "cancelled" && set.cloudPendingIds().has(x.id) && fs.existsSync(set.primary.itemDir(x.id)));
    const members3 = set.memberList();
    await set.release();
    set = await open({ members: members3 });
    await set.acquire();
    await set.prepare();
    await set.cleanupTemp();
    await set.unlockWithPin("1234", device);
    set.o.inUseMs = 0;
    check("quit: after a reopen the E copy is still kept, the note too", fs.existsSync(path.join(set.primary.itemDir(x.id), "video.vsv")) && set.cloudPendingIds().has(x.id));
    const lx2 = (await set.listItems()).filter((i) => i.id === x.id);
    check("quit: x listed once, on the cloud drive, uploading", lx2.length === 1 && lx2[0].memberId === cid && lx2[0].cloud.uploading === true, JSON.stringify(lx2.map((i) => [i.memberId === cid, i.cloud])));
    let r = await set.settleCloudMoves();
    check("settle: still not up -> waiting, nothing deleted", r.waiting.includes(x.id) && fs.existsSync(set.primary.itemDir(x.id)));
    uploadsHeld = false;
    r = await set.settleCloudMoves();
    const xVideo = lc(path.join(set.entries.find((e) => e.id === cid).vault.itemDir(x.id), "video.vsv"));
    check("settle: up -> freed here, then the E copy deleted", r.done.includes(x.id) && !fs.existsSync(set.primary.itemDir(x.id)) && cloudOnly.has(xVideo) && !set.cloudPendingIds().has(x.id), JSON.stringify(r));

    // ---- down: x back to E (downloaded first) --------------------------------------------------------------------
    const cjobs2 = makeJobs(() => set, { cloudPollMs: 20, freeSpace: async (dir) => ({ free: volOf(dir) === "d" ? roomOnD : 500 * 1024 ** 3, total: 1000 * 1024 ** 3 }) });
    const jobOf2 = (jid) => cjobs2.list().find((j) => j.id === jid);
    const itOf2 = (jid, id) => ((jobOf2(jid) || {}).items || []).find((q) => q.id === id) || {};
    const [j3] = cjobs2.enqueueMoveDrive({ ids: [x.id], to: eId });
    await idle(cjobs2);
    check("down: x downloaded once, then copied to E", downloads.filter((d) => d === xVideo).length === 1 && jobOf2(j3).status === "done" && itOf2(j3, x.id).how === "down" && set.memberIdOfItem(x.id) === eId, JSON.stringify({ st: jobOf2(j3).status, it: itOf2(j3, x.id), dl: downloads.length }));
    check("down: the copy on the cloud is deleted, no mark left on E", !fs.existsSync(path.join(C, store.ITEMS_DIR, x.id)) && !fs.existsSync(path.join(set.primary.itemDir(x.id), MOVED_MARK)));
    check("down: the video plays from E, the same bytes", (await play(x.id)).equals(bytesX));
    check("down: the job says it was a pull", jobOf2(j3).options.cloud === "down" && jobOf2(j3).result.cloud === "down");

    downloadFail = true;
    const [j4] = cjobs2.enqueueMoveDrive({ ids: [y.id], to: eId });
    await idle(cjobs2);
    check("down failed: iCloud did not give it -> y stays on the cloud, said why", set.memberIdOfItem(y.id) === cid && itOf2(j4, y.id).st === "error" && /iCloud không tải/.test(itOf2(j4, y.id).err) && jobOf2(j4).warning, JSON.stringify(itOf2(j4, y.id)));
    downloadFail = false;
    downloadHold = {};
    const [j5] = cjobs2.enqueueMoveDrive({ ids: [y.id], to: eId });
    await until(() => itOf2(j5, y.id).st === "download");
    check("download: lanes given back while iCloud downloads", JSON.stringify(jobOf2(j5).lanes) === '["cloud"]');
    cjobs2.cancel(j5);
    await idle(cjobs2);
    downloadHold = null;
    check("download cancelled: y stays on the cloud, nothing copied", jobOf2(j5).status === "cancelled" && set.memberIdOfItem(y.id) === cid && !fs.existsSync(set.primary.itemDir(y.id)) && !fs.existsSync(path.join(set.primary.tmpDir(), `${y.id}.mv`)));

    // ---- room on the iCloud Drive's volume ----------------------------------------------------------------------
    roomOnD = 10;
    const [j6] = cjobs2.enqueueMoveDrive({ ids: [x.id], to: cid });
    await idle(cjobs2);
    const j6s = jobOf2(j6);
    check("room: no room on D for the copy up -> stops, says which drive", j6s.status === "error" && j6s.error && j6s.error.code === "disk-full" && /iCloud Drive/.test(j6s.error.message) && set.memberIdOfItem(x.id) === eId, JSON.stringify(j6s.error));
    check("room: nothing left in the live staging folder", !fs.existsSync(path.join(live3, store.TMP_DIR, `${x.id}.mv`)));
    roomOnD = 500 * 1024 ** 3;

    // ---- deleted while it waits for iCloud --------------------------------------------------------------------
    uploadsHeld = true;
    const [j7] = cjobs2.enqueueMoveDrive({ ids: [x.id], to: cid });
    await until(() => itOf2(j7, x.id).st === "upload");
    cjobs2.cancel(j7);
    await idle(cjobs2);
    await set.deleteItem(x.id);
    check("delete while waiting: the cloud copy, the old E copy and the note all go", !fs.existsSync(path.join(C, store.ITEMS_DIR, x.id)) && !fs.existsSync(set.primary.itemDir(x.id)) && !set.cloudPendingIds().has(x.id));
    set.itemMap.clear();
    await set.cleanupTemp();
    check("delete while waiting: it does not come back at the next open", !(await set.listItems()).some((i) => i.id === x.id));
    uploadsHeld = false;

    // ==== GĐ4: watching a video that is only on the cloud ======================================================
    set.cloudLocal.clear();
    const cloudEntry = () => set.entries.find((e) => e.id === cid);
    const yFile = path.join(cloudEntry().vault.itemDir(y.id), "video.vsv");
    const yv = lc(yFile);
    await fake.setPin([yFile], false); // freed before, like after a push (the failed pull above left it unspecified)
    check("gđ4 setup: y only on the cloud, freed before (unpinned)", cloudOnly.has(yv) && unpinned.has(yv));
    const vinfo = await set.cloudVideoInfo(y.id);
    check("info: on the cloud, not here, its size, the room needed on the drive of iCloud Drive", vinfo.cloud && !vinfo.here && !vinfo.kept && !vinfo.downloading && vinfo.size === fs.statSync(yFile).size && vinfo.drive === "D:" && vinfo.need > vinfo.size && vinfo.enoughSpace, JSON.stringify(vinfo));
    downloadHold = {};
    const fetching = set.fetchCloudVideo(y.id);
    await until(() => active.has(yv));
    const prog = await set.cloudVideoProgress(y.id);
    check("progress: while it comes down, bytes of the total", prog.downloading && prog.total === fs.statSync(yFile).size && prog.bytes === Math.floor(prog.total / 2), JSON.stringify(prog));
    check("list: y says it is coming down", (await set.listItems()).find((i) => i.id === y.id).cloud.downloading === true);
    check("watch: pin state set to unspecified before the download", pinStates.some((p) => p.state === "unspecified" && p.paths.includes(yv)));
    check("watch: noted to be freed later, in the live folder (not in iCloud)", set.cloudViewIds().has(y.id) && fs.existsSync(path.join(live3, "cloud-views.json")) && !fs.existsSync(path.join(C, "cloud-views.json")));
    downloadHold.resolve("go");
    let fr = await fetching;
    downloadHold = null;
    check("watch: downloaded and it stays (iCloud does not free it again), it plays", fr.ok && !fr.kept && !cloudOnly.has(yv) && (await play(y.id)).equals(bytesY), JSON.stringify(fr));
    set.holdCloudVideo(y.id);
    await set.cloudViewsChain;
    let r6 = await set.settleCloudMoves();
    check("held: the video the player shows is not freed", !r6.views.includes(y.id) && !cloudOnly.has(yv) && set.cloudViewIds().has(y.id));
    check("held: the note says it was watched", (await set.cloudViews(cloudEntry())).find((v) => v.id === y.id).watched === true);
    check("free (menu): refused while the player shows it", (await codeOf(() => set.keepCloudVideo(y.id, false))) === "in-use");
    set.holdCloudVideo("");
    r6 = await set.settleCloudMoves();
    check("let go: freed again (unpinned), the note gone", r6.views.includes(y.id) && cloudOnly.has(yv) && !set.cloudViewIds().has(y.id) && JSON.parse(fs.readFileSync(path.join(live3, "cloud-views.json"), "utf8")).length === 0, JSON.stringify(r6));
    set.cloudLocal.clear();
    check("let go: only on the cloud again (never read)", (await codeOf(() => set.openVideo(y.id))) === "cloud-only");

    // The race seen on real iCloud (21/12): a settle while the fetch has noted it but the download has not started
    // (pin state first) unpinned it a moment later, which stopped iCloud and left the video here for good.
    let psHold = null;
    const realPinState = fake.setPinState;
    fake.setPinState = async (...a) => { await new Promise((resolve) => { psHold = resolve; }); return realPinState(...a); };
    const racing = set.fetchCloudVideo(y.id);
    await until(() => psHold);
    const pinsBefore = pinCalls.length;
    const rr = await set.settleCloudMoves();
    check("race: a settle while a fetch starts leaves it alone (no unpin, the note stays)", !rr.views.includes(y.id) && set.cloudViewIds().has(y.id) && !pinCalls.slice(pinsBefore).some((p) => !p.pin && p.paths.includes(yv)), JSON.stringify(rr));
    fake.setPinState = realPinState;
    psHold();
    fr = await racing;
    check("race: then it comes down and stays", fr.ok && !cloudOnly.has(yv), JSON.stringify(fr));
    const vw = set.o.viewWaitMs;
    set.o.viewWaitMs = 0;
    rr.views = (await set.settleCloudMoves()).views;
    set.o.viewWaitMs = vw;
    check("race: freed by a later settle, as it should", rr.views.includes(y.id) && cloudOnly.has(yv));
    set.cloudLocal.clear();

    fr = await set.fetchCloudVideo(y.id);
    r6 = await set.settleCloudMoves();
    check("background: downloaded, not watched yet -> kept for now", fr.ok && !r6.views.includes(y.id) && !cloudOnly.has(yv) && set.cloudViewIds().has(y.id));
    set.o.viewWaitMs = 0;
    r6 = await set.settleCloudMoves();
    check("background: after the wait -> freed", r6.views.includes(y.id) && cloudOnly.has(yv));

    fr = await set.fetchCloudVideo(y.id);
    const members4 = set.memberList();
    await set.release();
    set = await open({ members: members4 });
    await set.acquire();
    await set.prepare();
    await set.unlockWithPin("1234", device);
    set.o.inUseMs = 0;
    set.o.viewWaitMs = 0;
    check("quit: the note is read back at the next open", fr.ok && set.cloudViewIds().has(y.id));
    r6 = await set.settleCloudMoves();
    check("quit: freed at the first settle", r6.views.includes(y.id) && cloudOnly.has(yv));

    fr = await set.fetchCloudVideo(y.id, { keep: true });
    check("keep: downloaded and pinned, not noted", fr.ok && fr.kept && pinned.has(yv) && !cloudOnly.has(yv) && !set.cloudViewIds().has(y.id), JSON.stringify(fr));
    r6 = await set.settleCloudMoves();
    const ly4 = (await set.listItems()).find((i) => i.id === y.id);
    check("keep: never freed, listed as kept here", !r6.views.includes(y.id) && !cloudOnly.has(yv) && ly4.cloud.kept === true && ly4.cloud.only === false && ly4.cloud.downloading === false, JSON.stringify(ly4.cloud));
    await set.keepCloudVideo(y.id, false);
    check("free (menu): unpinned, back to the cloud only", !pinned.has(yv) && cloudOnly.has(yv));
    check("keep (menu): refused while it is only on the cloud", (await codeOf(() => set.keepCloudVideo(y.id, true))) === "cloud-only");

    fr = await set.fetchCloudVideo(y.id);
    pinned.add(yv);
    r6 = await set.settleCloudMoves();
    check("pinned in Explorer meanwhile: left alone, the note dropped", fr.ok && !r6.views.includes(y.id) && !cloudOnly.has(yv) && !set.cloudViewIds().has(y.id));
    pinned.delete(yv);
    await set.keepCloudVideo(y.id, false);

    downloadHold = {};
    const fetching2 = set.fetchCloudVideo(y.id);
    await until(() => active.has(yv));
    const stopped = await set.cancelBringVideo(y.id);
    const fr2 = await fetching2;
    downloadHold = null;
    check("cancel: the download stops, y stays only on the cloud", stopped && fr2.cancelled && !fr2.ok && cloudOnly.has(yv), JSON.stringify(fr2));
    await set.settleCloudMoves();
    check("cancel: the note is cleared", !set.cloudViewIds().has(y.id));

    roomForView = 1024;
    const info2 = await set.cloudVideoInfo(y.id);
    check("room: too little free on the drive of iCloud Drive -> says so", info2.enoughSpace === false && info2.free === 1024, JSON.stringify(info2));
    roomForView = 500 * 1024 ** 3;

    fr = await set.fetchCloudVideo(y.id);
    await set.deleteItem(y.id);
    await set.settleCloudMoves();
    check("deleted after watching: the note goes too", fr.ok && !set.cloudViewIds().has(y.id));

    // ==== GĐ5: videos in the clear in iCloud Drive brought into the Kho on the cloud drive =======================
    const srcDir = path.join(cloudRoot, "Phim riêng");
    fs.mkdirSync(path.join(srcDir, "Phần 2"), { recursive: true });
    const orig = (name, freed) => {
      const p = path.join(srcDir, name);
      fs.writeFileSync(p, crypto.randomBytes(150000 + Math.floor(Math.random() * 50000)));
      if (freed) {
        cloudOnly.add(lc(p));
        unpinned.add(lc(p));
      }
      return p;
    };
    const o1 = orig("Tập 1.mp4", true);
    const o2 = orig(path.join("Phần 2", "Tập 2.mp4"), false);
    const sub1 = path.join(srcDir, "Tập 1.srt");
    fs.writeFileSync(sub1, "1\n00:00:01,000 --> 00:00:02,000\nXin chào\n");
    const bytes1 = fs.readFileSync(o1);
    let roomOnD5 = 500 * 1024 ** 3;
    const trashed = [];
    const gjobs = makeJobs(() => set, {
      inCloud, cloudPollMs: 20, systemDrive: "Z:",
      trash: async (file) => { trashed.push(lc(file)); fs.rmSync(file, { force: true }); },
      freeSpace: async (dir) => ({ free: volOf(dir) === "d" ? roomOnD5 : 500 * 1024 ** 3, total: 1000 * 1024 ** 3 })
    });
    const gjob = (jid) => gjobs.jobs.find((j) => j.id === jid);
    set.cloudLocal.clear();
    pinStates.length = 0;
    pinCalls.length = 0;
    downloads.length = 0;
    uploadsHeld = true; // iCloud has not taken the new copies yet
    downloadHold = {};
    const ids5 = gjobs.enqueueImport([
      { path: o1, size: bytes1.length, title: "Tập 1", group: "Phim riêng", subtitles: [sub1], memberId: cid },
      { path: o2, size: fs.statSync(o2).size, title: "Tập 2", group: "Phần 2", subtitles: [], memberId: cid }
    ], { deleteOriginal: true });
    await until(() => active.has(lc(o1)));
    const g1 = gjob(ids5[0]);
    check("gđ5: an original only on the cloud comes down first (pin state unspecified)", g1.stage === "download" && g1.stages[0] === "download" && pinStates.some((p) => p.state === "unspecified" && p.paths.includes(lc(o1))), JSON.stringify({ stage: g1.stage, stages: g1.stages }));
    await until(() => g1.downPct != null, 4000);
    check("gđ5: its % from iCloud's copy in the making", g1.downPct >= 49 && g1.downPct <= 50, String(g1.downPct));
    check("gđ5: one original from iCloud at a time (the next waits)", gjob(ids5[1]).status === "queued" && gjobs._lanesOf(g1).includes("icloud-in"));
    downloadHold.resolve("go");
    downloadHold = null;
    await idle(gjobs);
    check("gđ5: both done", g1.status === "done" && gjob(ids5[1]).status === "done", JSON.stringify([g1.status, g1.error, gjob(ids5[1]).status, gjob(ids5[1]).error]));
    check("gđ5: an original already here is not downloaded", downloads.filter((d) => d === lc(o2)).length === 0 && !gjob(ids5[1]).stages.includes("download"));
    let items5 = await set.listItems();
    const it1 = items5.find((i) => i.title === "Tập 1");
    const it2 = items5.find((i) => i.title === "Tập 2");
    check("gđ5: in the Kho on the cloud drive, encrypted, in its folders, waiting for iCloud", Boolean(it1 && it2) && it1.memberId === cid && it2.memberId === cid && it1.encrypted && it1.group === "Phim riêng" && it2.group === "Phần 2" && it1.cloud && it1.cloud.uploading === true, JSON.stringify(it1 && { m: it1.memberId, g: it1.group, c: it1.cloud }));
    check("gđ5: with its subtitle and a preview made right away", (it1.subtitles || []).length === 1 && fs.existsSync(path.join(C, "items", it1.id, "meta.vsm")));
    check("gđ5: nothing half-written in iCloud Drive (staged in the live folder)", !fs.existsSync(path.join(C, ".tmp")) && !fs.existsSync(path.join(C, ".resume")) && !walk(C).some((f) => /\.part$|\.tmp$/i.test(f)));
    check("gđ5: the encrypted copy plays, same bytes", (await play(it1.id)).equals(bytes1));
    check("gđ5: the originals stay until the copies are up, freed meanwhile", fs.existsSync(o1) && fs.existsSync(o2) && fs.existsSync(sub1) && cloudOnly.has(lc(o1)) && cloudOnly.has(lc(o2)));
    check("gđ5: the Recycle Bin is never used for an original in iCloud", trashed.length === 0);
    const notes5 = JSON.parse(fs.readFileSync(path.join(live3, "cloud-moves.json"), "utf8"));
    const n1 = notes5.find((m) => m.id === it1.id);
    check("gđ5: noted to wait for iCloud, with the originals to delete (video, its subtitle)", Boolean(n1) && n1.from === "" && n1.deleteSource.map(lc).includes(lc(o1)) && n1.deleteSource.map(lc).includes(lc(sub1)), JSON.stringify(n1));
    let r5 = await set.settleCloudMoves();
    check("gđ5: not up yet -> nothing deleted", r5.waiting.includes(it1.id) && fs.existsSync(o1) && fs.existsSync(sub1));
    uploadsHeld = false;
    r5 = await set.settleCloudMoves();
    check("gđ5: up -> the new video freed, the originals deleted in iCloud Drive", r5.done.includes(it1.id) && r5.done.includes(it2.id) && !fs.existsSync(o1) && !fs.existsSync(sub1) && !fs.existsSync(o2) && cloudOnly.has(lc(path.join(C, "items", it1.id, "video.vsv"))), JSON.stringify(r5));
    check("gđ5: no longer uploading", (await set.listItems()).find((i) => i.id === it1.id).cloud.uploading === false);

    // Kept originals: freed, never deleted.
    const o3 = orig("Tập 3.mp4", true);
    const [id3] = gjobs.enqueueImport([{ path: o3, size: fs.statSync(o3).size, title: "Tập 3", group: "Phim riêng", subtitles: [], memberId: cid }], { deleteOriginal: false });
    await idle(gjobs);
    r5 = await set.settleCloudMoves();
    const it3 = (await set.listItems()).find((i) => i.title === "Tập 3");
    check("gđ5: originals kept -> in the Kho, the original only on the cloud again", gjob(id3).status === "done" && Boolean(it3) && r5.done.includes(it3.id) && fs.existsSync(o3) && cloudOnly.has(lc(o3)));

    // Not enough room on the drive of iCloud Drive: refused before anything comes down.
    const o4 = orig("Tập 4.mp4", true);
    roomOnD5 = 1024 ** 3; // the 1 GB reserve and nothing more
    const [id4] = gjobs.enqueueImport([{ path: o4, size: fs.statSync(o4).size, title: "Tập 4", group: "Phim riêng", subtitles: [], memberId: cid }], { deleteOriginal: true });
    await idle(gjobs);
    check("gđ5: no room on the drive -> disk-full, says which drive and what to do, nothing downloaded", gjob(id4).status === "error" && gjob(id4).error.code === "disk-full" && /Dọn bớt ổ/.test(gjob(id4).error.message) && !downloads.includes(lc(o4)) && fs.existsSync(o4) && cloudOnly.has(lc(o4)), JSON.stringify(gjob(id4).error));
    roomOnD5 = 500 * 1024 ** 3;

    // Cancel while it comes down: stopped, the original stays on the cloud only, nothing in the Kho.
    const o5 = orig("Tập 5.mp4", true);
    downloadHold = {};
    const before5 = (await set.listItems()).length;
    const [id5] = gjobs.enqueueImport([{ path: o5, size: fs.statSync(o5).size, title: "Tập 5", group: "Phim riêng", subtitles: [], memberId: cid }], { deleteOriginal: true });
    await until(() => active.has(lc(o5)));
    gjobs.cancel(id5);
    await idle(gjobs);
    downloadHold = null;
    check("gđ5: cancel while it comes down -> cancelled, the original still only on the cloud", gjob(id5).status === "cancelled" && fs.existsSync(o5) && cloudOnly.has(lc(o5)) && (await set.listItems()).length === before5, JSON.stringify([gjob(id5).status, gjob(id5).error]));

    // Deleted from the Kho before its copy is up: the original is never deleted.
    const o7 = orig("Tập 7.mp4", true);
    uploadsHeld = true;
    const [id7] = gjobs.enqueueImport([{ path: o7, size: fs.statSync(o7).size, title: "Tập 7", group: "Phim riêng", subtitles: [], memberId: cid }], { deleteOriginal: true });
    await idle(gjobs);
    const it7 = (await set.listItems()).find((i) => i.title === "Tập 7");
    await set.deleteItem(it7.id);
    uploadsHeld = false;
    await set.settleCloudMoves();
    check("gđ5: deleted from the Kho while waiting for iCloud -> the original stays", gjob(id7).status === "done" && fs.existsSync(o7) && !JSON.parse(fs.readFileSync(path.join(live3, "cloud-moves.json"), "utf8")).some((m) => m.id === it7.id));

    // No room while copies still wait for iCloud: it waits (saying so) instead of failing, then goes on.
    const o8 = orig("Tập 8.mp4", true);
    const o9 = orig("Tập 9.mp4", true);
    uploadsHeld = true;
    const [id8] = gjobs.enqueueImport([{ path: o8, size: fs.statSync(o8).size, title: "Tập 8", group: "Phim riêng", subtitles: [], memberId: cid }], { deleteOriginal: true });
    await idle(gjobs);
    roomOnD5 = 1024 ** 3;
    const [id9] = gjobs.enqueueImport([{ path: o9, size: fs.statSync(o9).size, title: "Tập 9", group: "Phim riêng", subtitles: [], memberId: cid }], { deleteOriginal: true });
    await until(() => /Chờ iCloud tải lên/.test(gjob(id9).note || ""), 4000);
    check("gđ5: no room while a copy waits for iCloud -> waits, says so, nothing downloaded yet", gjob(id8).status === "done" && gjob(id9).status === "running" && /Chờ iCloud tải lên 1 video để ổ/.test(gjob(id9).note) && !downloads.includes(lc(o9)), JSON.stringify([gjob(id9).status, gjob(id9).note]));
    uploadsHeld = false;
    roomOnD5 = 500 * 1024 ** 3;
    await idle(gjobs);
    check("gđ5: once iCloud has it -> goes on and is done", gjob(id9).status === "done" && !gjob(id9).note && !fs.existsSync(o8), JSON.stringify([gjob(id9).status, gjob(id9).error]));
    await set.settleCloudMoves();

    // Into a drive of this PC (the normal "Chuyển vào Kho"): downloaded with a % too, the original deleted in iCloud.
    const o6 = orig("Tập 6.mp4", true);
    const [id6] = gjobs.enqueueImport([{ path: o6, size: fs.statSync(o6).size, title: "Tập 6", group: "", subtitles: [], memberId: set.primaryEntry.id }], { deleteOriginal: true });
    await idle(gjobs);
    const it6 = (await set.listItems()).find((i) => i.title === "Tập 6");
    check("gđ5: from iCloud into a local drive -> downloaded first, original deleted in iCloud (not the Recycle Bin)", gjob(id6).status === "done" && gjob(id6).stages[0] === "download" && Boolean(it6) && it6.memberId === set.primaryEntry.id && !fs.existsSync(o6) && trashed.length === 0, JSON.stringify([gjob(id6).status, gjob(id6).error, trashed]));
  } finally {
    if (set) await set.release().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main()
  .catch((error) => results.push(`FAIL - crashed: ${error.stack || error.message}`))
  .finally(() => {
    for (const line of results) console.log(line);
    const failed = results.filter((l) => l.startsWith("FAIL")).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    process.exit(failed ? 1 : 0);
  });
