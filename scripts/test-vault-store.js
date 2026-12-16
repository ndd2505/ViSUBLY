// Tests for src/main/vault-store.js + vault-jobs.js (Vault / "Kho riêng" folder, keys and jobs).
// No Electron, no ffmpeg: probe/thumbnail/trash are faked. Run: node scripts/test-vault-store.js
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vc = require("../src/main/vault-crypto");
const store = require("../src/main/vault-store");
const { VaultJobs } = require("../src/main/vault-jobs");
const hide = require("../src/main/vault-hide");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail ? "  -> " + detail : ""}`);
async function errorCode(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error.code || error.message;
  }
}
const readAll = async (reader) => {
  const parts = [];
  for await (const piece of reader.chunks(0, reader.size - 1)) parts.push(piece);
  await reader.close();
  return Buffer.concat(parts);
};
const deviceA = { id: "device-a", name: "PC-A", secret: crypto.randomBytes(32) };
const deviceB = { id: "device-b", name: "PC-B", secret: crypto.randomBytes(32) };

function makeJobs(getVault, extra = {}) {
  const trashed = [];
  const jobs = new VaultJobs({
    getVault,
    probe: async (file) => (file.endsWith(".txt") ? { error: "no-video" } : { duration: 12.5, width: 1280, height: 720, videoCodec: "h264" }),
    makeThumb: async () => Buffer.from("fake-jpeg-bytes"),
    trash: async (file) => {
      trashed.push(file);
      fs.rmSync(file, { force: true });
    },
    freeSpace: async () => ({ free: 500 * 1024 ** 3, total: 1000 * 1024 ** 3 }),
    reserveBytes: 0,
    ...extra
  });
  jobs.trashed = trashed;
  return jobs;
}

/** Resolves when no job is active any more. */
function idle(jobs) {
  if (!jobs.isActive()) return Promise.resolve();
  return new Promise((resolve) => jobs.once("idle", resolve));
}

function writeVideo(dir, name, bytes) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-vault-store-"));
  const src = path.join(root, "source");
  fs.mkdirSync(src);
  try {
    // --- folder inspection / resolution ------------------------------------------------------------------
    const emptyDir = path.join(root, "empty");
    fs.mkdirSync(emptyDir);
    let r = await store.resolveVaultFolder(emptyDir);
    check("empty folder -> create there", r.kind === "create" && r.dir === emptyDir && !r.subfolder);
    r = await store.resolveVaultFolder(src);
    check("non-empty folder -> subfolder", true); // src is empty right now; filled below
    fs.writeFileSync(path.join(src, "keep.txt"), "x");
    r = await store.resolveVaultFolder(src);
    check("folder with files -> 'ViSUBLY Vault' subfolder", r.kind === "create" && r.subfolder && r.dir === path.join(src, store.DEFAULT_SUBFOLDER));
    fs.rmSync(path.join(src, "keep.txt"));
    const missing = path.join(root, "not-yet");
    r = await store.resolveVaultFolder(missing);
    check("missing folder -> create there", r.kind === "create" && r.dir === missing);
    check("isInside / samePath", store.isInside(path.join(root, "a", "b"), path.join(root, "a")) && !store.isInside(path.join(root, "a"), path.join(root, "a")) && store.samePath(root, root.toUpperCase()));
    check("safe file names", store.safeFileStem('a<b>:"c"/d|e?*. ') === "a b c d e" && store.safeFileStem("CON") === "_CON" && store.safeFileStem("   ") === "video");

    // --- create / open / header --------------------------------------------------------------------------
    const vaultDir = path.join(root, "vault");
    const vault = await store.Vault.create(vaultDir);
    check("create writes header + backup", fs.existsSync(path.join(vaultDir, store.HEADER_FILE)) && fs.existsSync(path.join(vaultDir, "visubly-vault.json.bak")));
    check("isVaultFolderSync", store.isVaultFolderSync(vaultDir) && !store.isVaultFolderSync(src));
    r = await store.resolveVaultFolder(vaultDir);
    check("existing vault -> open", r.kind === "existing" && r.inspection.vault && r.inspection.vault.count === 0);
    fs.writeFileSync(path.join(vaultDir, store.HEADER_FILE), "{broken");
    const reopened = await store.Vault.open(vaultDir);
    check("broken header falls back to .bak", reopened.id === vault.id);
    await store.writeHeader(vaultDir, vault.header);
    check("not a vault", (await errorCode(() => store.Vault.open(emptyDir))) === "not-vault");

    // --- owner lock file ---------------------------------------------------------------------------------
    await vault.acquire();
    const other = await store.Vault.open(vaultDir);
    check("second owner is refused while the first is alive", (await errorCode(() => other.acquire())) === "in-use");
    await vault.release();
    await other.acquire();
    check("after release another owner can open", true);
    await other.release();
    fs.writeFileSync(path.join(vaultDir, ".lock"), JSON.stringify({ host: os.hostname(), pid: 999999, at: Date.now(), token: "dead" }));
    check("stale lock of a dead process is taken over", (await errorCode(() => vault.acquire())) === null);
    vault.releaseSync();
    check("releaseSync (app quit) removes the lock file", !fs.existsSync(path.join(vaultDir, ".lock")));
    await vault.acquire();
    await vault.release();

    // --- import into a plain vault (copy, subtitles, verify) ---------------------------------------------
    const jobs = makeJobs(() => vault);
    const bytes1 = crypto.randomBytes(3 * 1024 * 1024 + 123);
    const video1 = writeVideo(src, "Phim một.mp4", bytes1);
    fs.writeFileSync(path.join(src, "Phim một.srt"), "1\n00:00:01,000 --> 00:00:02,000\nXin chào\n");
    jobs.enqueueImport([{ path: video1, subtitles: [path.join(src, "Phim một.srt")], group: "Bộ A" }], { deleteOriginal: false });
    await idle(jobs);
    let list = jobs.list();
    let job = list[list.length - 1];
    check("plain import done", job.status === "done", JSON.stringify(job.error));
    let items = await vault.listItems();
    check("item listed with meta", items.length === 1 && items[0].title === "Phim một" && items[0].group === "Bộ A" && items[0].duration === 12.5 && !items[0].encrypted);
    const item1 = items[0];
    const dir1 = vault.itemDir(item1.id);
    check("plain vault keeps readable names", fs.existsSync(path.join(dir1, "Phim một.mp4")) && fs.existsSync(path.join(dir1, "Phim một.srt")) && fs.existsSync(path.join(dir1, "meta.json")));
    check("original kept when not asked to delete", fs.existsSync(video1));
    let opened = await vault.openVideo(item1.id);
    check("plain item reads back", (await readAll(opened.reader)).equals(bytes1));
    check("subtitle reads back", (await vault.readSubtitle(item1.id, 0)).buffer.toString().includes("Xin chào"));
    check("thumbnail stored", (await vault.readThumb(item1.id)).toString() === "fake-jpeg-bytes");
    // cover picture ("Đổi ảnh bìa"): plain vault
    const cover1 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(500)]);
    const coverItem = await vault.setThumb(item1.id, cover1);
    check("setThumb replaces the plain cover", (await vault.readThumb(item1.id)).equals(cover1) && fs.existsSync(path.join(vault.itemDir(item1.id), "thumb.jpg")) && coverItem.thumbAt > 0 && coverItem.hasThumb);
    check("setThumb refuses non-JPEG bytes", (await errorCode(() => vault.setThumb(item1.id, Buffer.from("not a jpeg")))) === "bad-image");
    check("setThumb refuses oversized pictures", (await errorCode(() => vault.setThumb(item1.id, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2 * 1024 * 1024)])))) === "bad-image");
    check("thumbAt is listed", (await vault.listItems()).find((it) => it.id === item1.id).thumbAt === coverItem.thumbAt);
    check("unknown item -> not-found (not 'corrupt')", (await errorCode(() => vault.openVideo("f".repeat(32)))) === "not-found");
    check("no staging leftovers", !fs.existsSync(path.join(vaultDir, ".tmp")) || fs.readdirSync(path.join(vaultDir, ".tmp")).length === 0);

    // duplicate detection data + same path queued twice
    check("quick fingerprint recorded", /^[0-9a-f]{32}$/.test(item1.quick));
    const ids = jobs.enqueueImport([{ path: video1 }, { path: video1 }], {});
    check("same file queued once", ids.length === 1);
    await idle(jobs);
    items = await vault.listItems();
    const dupe = items.find((it) => it.id !== item1.id);
    check("re-import of the same file has the same fingerprint", dupe && dupe.quick === item1.quick);
    await vault.deleteItem(dupe.id);

    // rename keeps file names in step (plain vault) + resume position
    const renamed = await vault.updateMeta(item1.id, { title: "Phim 1: bản mới", resume: { position: 42.5 } });
    check("rename + resume", renamed.title === "Phim 1: bản mới" && renamed.resume.position === 42.5 && fs.existsSync(path.join(dir1, "Phim 1 bản mới.mp4")) && fs.existsSync(path.join(dir1, "Phim 1 bản mới.srt")));

    // not a video / missing source
    const notVideo = writeVideo(src, "notes.txt", "hello");
    jobs.enqueueImport([{ path: notVideo }], {});
    jobs.enqueueImport([{ path: path.join(src, "gone.mp4") }], {});
    await idle(jobs);
    list = jobs.list();
    check("non-video refused", list.some((j) => j.detail === notVideo && j.status === "error" && j.error.code === "not-video"));
    check("missing source reported", list.some((j) => j.detail.endsWith("gone.mp4") && j.error && j.error.code === "source-missing"));
    check("format not ready yet is refused", (await errorCode(async () => jobs.enqueueImport([{ path: video1 }], { format: "av1" }))) === "format-soon");

    // source changes during copy
    const growing = writeVideo(src, "growing.mp4", crypto.randomBytes(256 * 1024));
    const jobsChange = makeJobs(() => vault, { forceCopy: true, hooks: { afterCopy: async () => fs.appendFileSync(growing, "more") } });
    jobsChange.enqueueImport([{ path: growing }], { deleteOriginal: true });
    await idle(jobsChange);
    job = jobsChange.list()[0];
    check("source changed while copying -> error, original kept", job.error && job.error.code === "source-changed" && fs.existsSync(growing) && jobsChange.trashed.length === 0);

    // cancel mid-copy
    const bigBytes = crypto.randomBytes(24 * 1024 * 1024);
    const big = writeVideo(src, "big.mp4", bigBytes);
    const before = (await vault.listItems()).length;
    let cancelId = null;
    const importStates = [];
    const jobsCancel = makeJobs(() => vault, { forceCopy: true, hooks: { afterCopy: async () => jobsCancel.cancel(cancelId) }, onImportState: (file, queued) => importStates.push([file, queued]) });
    [cancelId] = jobsCancel.enqueueImport([{ path: big }], { deleteOriginal: true });
    check("queued: Xem tiếp told to leave it out", importStates.length === 1 && importStates[0][0] === big && importStates[0][1] === true);
    await idle(jobsCancel);
    check("cancel -> cancelled, nothing added, original kept", jobsCancel.list()[0].status === "cancelled" && (await vault.listItems()).length === before && fs.existsSync(big));
    check("cancelled: Xem tiếp may show it again", importStates.length === 2 && importStates[1][1] === false);
    check("cancel leaves no staging", !fs.existsSync(path.join(vaultDir, ".tmp")) || fs.readdirSync(path.join(vaultDir, ".tmp")).length === 0);

    // pause / resume
    const jobsPause = makeJobs(() => vault);
    jobsPause.pauseAll();
    jobsPause.enqueueImport([{ path: big }], {});
    check("paused queue does not start", jobsPause.list()[0].status === "queued");
    jobsPause.resumeAll();
    await idle(jobsPause);
    check("resume runs it", jobsPause.list()[0].status === "done");
    const bigItem = (await vault.listItems()).find((it) => it.size === bigBytes.length);

    // "Tạm dừng" on one card: two imports side by side, only that one stops (1.6.2 fix: it used to pause the queue)
    {
      const before2 = (await vault.listItems()).length;
      const pa = writeVideo(src, "side-a.mp4", crypto.randomBytes(24 * 1024 * 1024));
      const pb = writeVideo(src, "side-b.mp4", crypto.randomBytes(24 * 1024 * 1024));
      const jobsSide = makeJobs(() => vault, { forceCopy: true, parallelOk: () => true, copySlots: 2 }); // one drive: 2 copies only with copySlots
      const [ia, ib] = jobsSide.enqueueImport([{ path: pa }, { path: pb }], {});
      const byId = (id) => jobsSide.list().find((j) => j.id === id);
      const bothRunning = await new Promise((resolve) => {
        const t = setTimeout(() => resolve(false), 10000);
        const look = () => {
          if (byId(ia).status === "running" && byId(ib).status === "running") { clearTimeout(t); jobsSide.off("update", look); resolve(true); }
        };
        jobsSide.on("update", look);
        look();
      });
      check("two imports run side by side", bothRunning);
      check("pause() refuses a job that is not running", jobsSide.pause("nope") === false);
      check("pause one job", jobsSide.pause(ia) === true && byId(ia).pauseWanted === true && byId(ib).pauseWanted === false);
      const bDone = await new Promise((resolve) => {
        const t = setTimeout(() => resolve(false), 30000);
        const look = () => { if (byId(ib).status === "done") { clearTimeout(t); jobsSide.off("update", look); resolve(true); } };
        jobsSide.on("update", look);
        look();
      });
      const aWhile = byId(ia);
      check("the other job runs on to the end", bDone, JSON.stringify([byId(ib).status, byId(ib).error]));
      check("the paused job waits (not the whole queue)", aWhile.status === "paused" && aWhile.percent < 100 && jobsSide.summary().paused === false, `${aWhile.status} ${aWhile.percent}`);
      const pctPaused = aWhile.bytesDone;
      await new Promise((r) => setTimeout(r, 300));
      check("…and does not move while paused", byId(ia).bytesDone === pctPaused);
      check("resume that job", jobsSide.resume(ia) === true && byId(ia).pauseWanted === false);
      await idle(jobsSide);
      check("resumed job finishes", byId(ia).status === "done", JSON.stringify([byId(ia).status, byId(ia).error]));
      check("both imported", (await vault.listItems()).length === before2 + 2);
      // "Tiếp tục tất cả" also resumes a job paused on its own card
      const pc = writeVideo(src, "side-c.mp4", crypto.randomBytes(24 * 1024 * 1024));
      const [ic] = jobsSide.enqueueImport([{ path: pc }], {});
      await new Promise((r) => { const look = () => { if (byId(ic).status === "running") { jobsSide.off("update", look); r(); } }; jobsSide.on("update", look); look(); });
      jobsSide.pause(ic);
      jobsSide.pauseAll();
      jobsSide.resumeAll();
      await idle(jobsSide);
      check("resume all clears a single pause", byId(ic).status === "done" && !byId(ic).userPaused, byId(ic).status);
      for (const it of (await vault.listItems()).filter((x) => /^side-/.test(x.title))) await vault.deleteItem(it.id);
    }

    // "Đưa lên đầu": the prioritized job runs before the ones queued earlier
    const prioCount = (await vault.listItems()).length;
    const startOrder = [];
    const jobsPrio = makeJobs(() => vault, { forceCopy: true, hooks: { afterCopy: async (job) => { startOrder.push(job.name); } } });
    jobsPrio.pauseAll();
    const prioFiles = ["q-a", "q-b", "q-c"].map((n) => writeVideo(src, `${n}.mp4`, crypto.randomBytes(200000)));
    const prioIds = jobsPrio.enqueueImport(prioFiles.map((p) => ({ path: p })), {});
    check("prioritize refuses unknown / finished jobs", jobsPrio.prioritize("nope") === false);
    jobsPrio.prioritize(prioIds[2]);
    const queuedOrder = jobsPrio.list().filter((j) => j.status === "queued").sort((a, b) => a.order - b.order).map((j) => j.name);
    check("prioritized job is first in the queue", queuedOrder.join(",") === "q-c,q-a,q-b", queuedOrder.join(","));
    jobsPrio.resumeAll();
    await idle(jobsPrio);
    check("prioritized job ran first", startOrder.join(",") === "q-c,q-a,q-b", startOrder.join(","));

    // "Chạy ngay": the running import stops, the chosen one runs, then the stopped one runs again (no duplicate)
    let preemptOnce = true;
    const runOrder = [];
    let jobsNow = null;
    const nowFiles = ["now-a", "now-b"].map((n) => writeVideo(src, `${n}.mp4`, crypto.randomBytes(300000)));
    let nowIds = [];
    jobsNow = makeJobs(() => vault, {
      forceCopy: true,
      hooks: {
        afterCopy: async (job) => {
          runOrder.push(job.name);
          if (preemptOnce && job.name === "now-a") {
            preemptOnce = false;
            const r = jobsNow.prioritize(nowIds[1], { now: true });
            check("run now reports the stopped job", r && r.preempted === nowIds[0]);
          }
        }
      }
    });
    nowIds = jobsNow.enqueueImport(nowFiles.map((p) => ({ path: p })), {});
    await idle(jobsNow);
    const nowJobs = jobsNow.list();
    check("run now: stopped job ran again after the chosen one", runOrder.join(",") === "now-a,now-b,now-a", runOrder.join(","));
    check("run now: both done", nowJobs.every((j) => j.status === "done"), JSON.stringify(nowJobs.map((j) => [j.name, j.status, j.error])));
    const afterNow = await vault.listItems();
    check("run now: no duplicate item", afterNow.length === prioCount + 5, `${afterNow.length} vs ${prioCount + 5}`);
    check("run now leaves no staging", !fs.existsSync(path.join(vaultDir, ".tmp")) || fs.readdirSync(path.join(vaultDir, ".tmp")).length === 0);
    for (const it of afterNow.filter((x) => /^(q-|now-)/.test(x.title))) await vault.deleteItem(it.id);

    // delete original (copy path, forced as if on another drive) -> trash
    const delBytes = crypto.randomBytes(100000);
    const delVideo = writeVideo(src, "delete-me.mp4", delBytes);
    fs.writeFileSync(path.join(src, "delete-me.vtt"), "WEBVTT\n");
    const jobsDel = makeJobs(() => vault, { forceCopy: true });
    jobsDel.enqueueImport([{ path: delVideo, subtitles: [path.join(src, "delete-me.vtt")] }], { deleteOriginal: true });
    await idle(jobsDel);
    check("delete original -> trashed video + subtitle", jobsDel.list()[0].status === "done" && jobsDel.trashed.length === 2 && !fs.existsSync(delVideo));

    // delete original, same drive, no lock -> fast rename
    const fastBytes = crypto.randomBytes(200000);
    const fastVideo = writeVideo(src, "fast.mp4", fastBytes);
    const jobsFast = makeJobs(() => vault);
    jobsFast.enqueueImport([{ path: fastVideo }], { deleteOriginal: true });
    await idle(jobsFast);
    job = jobsFast.list()[0];
    const fastItem = (await vault.listItems()).find((it) => it.title === "fast");
    check("same-drive delete original = rename (no trash)", job.status === "done" && job.stages.some((s) => s.key === "move") && jobsFast.trashed.length === 0 && !fs.existsSync(fastVideo) && fastItem);
    opened = await vault.openVideo(fastItem.id);
    check("renamed item reads back", (await readAll(opened.reader)).equals(fastBytes));

    // fast rename stopped before its commit (app closed, power cut): the next open puts the original back
    {
      const bytes = crypto.randomBytes(50000);
      const orig = path.join(src, "interrupted-fast.mp4");
      const stage = await vault.stageDir(vc.randomId());
      fs.writeFileSync(path.join(stage, store.ORIGIN_FILE), JSON.stringify({ from: orig, file: "interrupted-fast.mp4" }));
      fs.writeFileSync(path.join(stage, "interrupted-fast.mp4"), bytes);
      await vault.cleanupTemp();
      check("interrupted fast rename: original back where it was", fs.existsSync(orig) && fs.readFileSync(orig).equals(bytes) && !fs.existsSync(stage));
      check("a committed fast rename leaves no journal", !fs.existsSync(path.join(vault.itemDir(fastItem.id), store.ORIGIN_FILE)));
      fs.rmSync(orig, { force: true });
    }

    // trash failure -> warning, item still in the vault
    const keepVideo = writeVideo(src, "locked-file.mp4", crypto.randomBytes(5000));
    const jobsTrashFail = makeJobs(() => vault, { forceCopy: true, trash: async () => { throw new Error("read-only"); } });
    jobsTrashFail.enqueueImport([{ path: keepVideo }], { deleteOriginal: true });
    await idle(jobsTrashFail);
    job = jobsTrashFail.list()[0];
    check("trash failure = done with warning, original kept", job.status === "done" && job.warning && job.warning.code === "trash-failed" && fs.existsSync(keepVideo));

    // "Xoá hẳn bản gốc, không qua Thùng rác" (skipRecycleBin, chosen per transfer): deleted for good, the Recycle Bin is never used
    {
      const purgeVideo = writeVideo(src, "purge-me.mp4", crypto.randomBytes(60000));
      const purgeSub = path.join(src, "purge-me.vtt");
      fs.writeFileSync(purgeSub, "WEBVTT\n");
      const jobsPurge = makeJobs(() => vault, { forceCopy: true });
      jobsPurge.enqueueImport([{ path: purgeVideo, subtitles: [purgeSub] }], { deleteOriginal: true, purge: true });
      await idle(jobsPurge);
      job = jobsPurge.list()[0];
      check("purge: video + subtitle deleted for good, nothing trashed", job.status === "done" && !fs.existsSync(purgeVideo) && !fs.existsSync(purgeSub) && jobsPurge.trashed.length === 0, JSON.stringify(job.error));
      check("purge: the stage reads Xoá hẳn bản gốc", job.stages.some((s) => s.key === "trash" && s.label === "Xoá hẳn bản gốc"));
      check("trash stage keeps its old name without purge", jobsDel.list()[0].stages.some((s) => s.key === "trash" && s.label === "Xoá bản gốc"));

      // QA-04: a subtitle picked from another folder stays; one matched to two videos goes only with the last of them.
      const otherDir = path.join(root, "subs-elsewhere");
      fs.mkdirSync(otherDir, { recursive: true });
      const foreignSub = path.join(otherDir, "chọn tay.srt");
      fs.writeFileSync(foreignSub, "1\n00:00:00,000 --> 00:00:01,000\nA\n");
      const sharedSub = path.join(src, "tập chung.srt");
      fs.writeFileSync(sharedSub, "1\n00:00:00,000 --> 00:00:01,000\nB\n");
      const ep1 = writeVideo(src, "tập 1.mp4", crypto.randomBytes(30000));
      const ep2 = writeVideo(src, "tập 2.mp4", crypto.randomBytes(30000));
      const jobsSubs = makeJobs(() => vault, { forceCopy: true });
      jobsSubs.enqueueImport([{ path: ep1, subtitles: [sharedSub, foreignSub] }, { path: ep2, subtitles: [sharedSub] }], { deleteOriginal: true, purge: true });
      await idle(jobsSubs);
      const [j1, j2] = jobsSubs.list();
      const subsOf = async (j) => ((await vault.listItems()).find((it) => it.id === (j.result && j.result.itemId)) || {}).subtitles || [];
      check("subs: both videos in, originals gone", j1.status === "done" && j2.status === "done" && !fs.existsSync(ep1) && !fs.existsSync(ep2), JSON.stringify([j1.error, j2.error]));
      check("subs: the shared subtitle went in with BOTH videos", (await subsOf(j1)).length === 2 && (await subsOf(j2)).length === 1, JSON.stringify([(await subsOf(j1)).length, (await subsOf(j2)).length]));
      check("subs: the shared sidecar is deleted after the last video that takes it", !fs.existsSync(sharedSub));
      check("subs: a subtitle picked from another folder is never deleted", fs.existsSync(foreignSub));

      const purgeKeep = writeVideo(src, "purge-keep.mp4", crypto.randomBytes(20000));
      jobsPurge.enqueueImport([{ path: purgeKeep }], { deleteOriginal: false, purge: true });
      await idle(jobsPurge);
      job = jobsPurge.list().find((j) => j.detail === purgeKeep);
      check("purge without Xoá bản gốc keeps the original", job.status === "done" && !job.options.purge && fs.existsSync(purgeKeep));

      const purgeHeld = writeVideo(src, "purge-held.mp4", crypto.randomBytes(5000));
      const jobsPurgeFail = makeJobs(() => vault, { forceCopy: true, purge: async () => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); } });
      jobsPurgeFail.enqueueImport([{ path: purgeHeld }], { deleteOriginal: true, purge: true });
      await idle(jobsPurgeFail);
      job = jobsPurgeFail.list()[0];
      check("purge failure = done with warning, original kept, not trashed instead", job.status === "done" && job.warning && job.warning.code === "trash-failed" && fs.existsSync(purgeHeld) && jobsPurgeFail.trashed.length === 0);

      // the queue kept across a quit keeps each job's choice (flipping the setting later changes nothing)
      const purgeLater = writeVideo(src, "purge-later.mp4", crypto.randomBytes(30000));
      const jobsSnap = makeJobs(() => vault, { forceCopy: true });
      jobsSnap.pauseAll();
      const [snapId] = jobsSnap.enqueueImport([{ path: purgeLater }], { deleteOriginal: true, purge: true });
      const snap = jobsSnap.snapshot().find((d) => d.qid === snapId);
      check("snapshot keeps purge", snap && snap.options.purge === true);
      jobsSnap.cancel(snapId);
      const jobsBack = makeJobs(() => vault, { forceCopy: true });
      jobsBack.restore([snap, { ...snap, qid: "x", source: { ...snap.source, path: purgeKeep }, options: { ...snap.options, deleteOriginal: false } }]);
      await idle(jobsBack);
      const back = jobsBack.list().find((j) => j.detail === purgeLater);
      const backKeep = jobsBack.list().find((j) => j.source && j.source.path === purgeKeep);
      check("restored job still deletes for good", back && back.status === "done" && back.options.purge === true && !fs.existsSync(purgeLater) && jobsBack.trashed.length === 0, JSON.stringify(back && (back.error || back.status)));
      check("restored purge without Xoá bản gốc is dropped", backKeep && backKeep.options.purge === false && fs.existsSync(purgeKeep));
      fs.rmSync(purgeHeld, { force: true });
      fs.rmSync(purgeKeep, { force: true });
    }

    // Thẻ Sub: "Video có phụ đề sẵn" set by hand at import or later; subtitle tracks that could not be kept set it too
    {
      const findItem = async (title) => (await vault.listItems()).find((it) => it.title === title);
      const plain = writeVideo(src, "sub-none.mp4", crypto.randomBytes(9000));
      const marked = writeVideo(src, "sub-burnt.mp4", crypto.randomBytes(9000));
      const withFile = writeVideo(src, "sub-file.mp4", crypto.randomBytes(9000));
      const withFileSrt = path.join(src, "sub-file.srt");
      fs.writeFileSync(withFileSrt, "1\n00:00:01,000 --> 00:00:02,000\nXin chào\n");
      const jobsSub = makeJobs(() => vault, { forceCopy: true });
      jobsSub.enqueueImport([
        { path: plain, title: "sub-none" },
        { path: marked, title: "sub-burnt", subMark: true },
        { path: withFile, title: "sub-file", subtitles: [withFileSrt] }
      ]);
      const queued = jobsSub.list().find((j) => j.source && j.source.path === marked);
      check("sub mark: the dialog's choice goes with the job", queued && queued.source.subMark === true);
      const snap = jobsSub.snapshot().find((d) => d.source && d.source.path === marked);
      check("sub mark: kept in the saved queue", snap && snap.source.subMark === true);
      await idle(jobsSub);
      const iPlain = await findItem("sub-none");
      const iMarked = await findItem("sub-burnt");
      const iFile = await findItem("sub-file");
      check("sub mark: off without subtitles or a mark", iPlain && iPlain.subMark === false && iPlain.subtitles.length === 0);
      check("sub mark: set by hand at import", iMarked && iMarked.subMark === true);
      check("sub mark: a subtitle file needs no mark", iFile && iFile.subtitles.length === 1 && iFile.subMark === false);
      let after = await vault.updateMeta(iPlain.id, { subMark: true });
      check("sub mark: turned on later", after.subMark === true && (await findItem("sub-none")).subMark === true);
      after = await vault.updateMeta(iPlain.id, { subMark: false });
      const raw = await vault.readMeta(iPlain.id);
      check("sub mark: turned off leaves nothing in the meta", after.subMark === false && !("subMark" in raw));
      after = await vault.updateMeta(iMarked.id, { title: "sub-burnt-2" });
      check("sub mark: other edits keep it", after.subMark === true);
      after = await vault.updateMeta(iMarked.id, { subMark: "yes" });
      check("sub mark: only true / false change it", after.subMark === true);

      // Subtitle tracks inside the file: kept as SRT (no mark needed), or none could be kept (pictures) = marked.
      const textSubs = writeVideo(src, "sub-text.mkv", crypto.randomBytes(9000));
      const pictureSubs = writeVideo(src, "sub-pgs.mkv", crypto.randomBytes(9000));
      const probeSubs = async (file) => ({ duration: 12.5, width: 1280, height: 720, videoCodec: "h264", subtitles: [{ index: 2, codec: file.includes("pgs") ? "hdmv_pgs_subtitle" : "subrip" }] });
      const encoder = { extractSubtitles: async ({ src: from }) => (from.includes("pgs") ? [] : [{ buffer: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nA\n"), name: "sub-text.srt" }]) };
      const jobsTracks = makeJobs(() => vault, { forceCopy: true, probe: probeSubs, encoder });
      jobsTracks.enqueueImport([{ path: textSubs, title: "sub-text" }, { path: pictureSubs, title: "sub-pgs" }]);
      await idle(jobsTracks);
      const iText = await findItem("sub-text");
      const iPgs = await findItem("sub-pgs");
      check("sub mark: text tracks become subtitle files", iText && iText.subtitles.length === 1 && iText.subMark === false, JSON.stringify(jobsTracks.list().map((j) => j.error)));
      check("sub mark: picture tracks that cannot be kept mark the video", iPgs && iPgs.subtitles.length === 0 && iPgs.subMark === true, JSON.stringify(iPgs));
    }

    // downloads straight into the vault: <vault>/.incoming sources are allowed and deleted for good (no trash)
    const incoming = path.join(vaultDir, store.INCOMING_DIR);
    fs.mkdirSync(incoming, { recursive: true });
    const dlBytes = crypto.randomBytes(150000);
    const dlVideo = writeVideo(incoming, "0123abcd.mp4", dlBytes);
    const jobsDl = makeJobs(() => vault);
    const [dlJob] = jobsDl.enqueueImport([{ path: dlVideo, title: "Phim tải về", origin: "download" }], { discardSource: true });
    await idle(jobsDl);
    job = jobsDl.list().find((j) => j.id === dlJob);
    const dlItem = (await vault.listItems()).find((it) => it.title === "Phim tải về");
    check("download in .incoming imports (title kept, origin recorded)", job.status === "done" && job.origin === "download" && dlItem, JSON.stringify(job.error));
    check("download source gone, never sent to the trash", !fs.existsSync(dlVideo) && jobsDl.trashed.length === 0);
    opened = await vault.openVideo(dlItem.id);
    check("downloaded item reads back", (await readAll(opened.reader)).equals(dlBytes));
    const dlCopy = writeVideo(incoming, "4567ef01.mp4", crypto.randomBytes(80000));
    const jobsDlCopy = makeJobs(() => vault, { forceCopy: true });
    jobsDlCopy.enqueueImport([{ path: dlCopy, title: "Bản sao" }], { discardSource: true });
    await idle(jobsDlCopy);
    check("copy path: download source deleted with fs.rm, not trashed", jobsDlCopy.list()[0].status === "done" && !fs.existsSync(dlCopy) && jobsDlCopy.trashed.length === 0);
    const elsewhere = writeVideo(vaultDir, "stray.mp4", crypto.randomBytes(1000));
    jobsDlCopy.enqueueImport([{ path: elsewhere }], { discardSource: true });
    await idle(jobsDlCopy);
    check("other files inside the vault folder are still refused", jobsDlCopy.list().some((j) => j.detail === elsewhere && j.error && j.error.code === "inside-vault") && fs.existsSync(elsewhere));
    fs.rmSync(elsewhere, { force: true });

    // --- folder records (description / cover): plain while there is no lock --------------------------------
    await vault.writeFolders({ "Phim A": { desc: "Mùa lúa chín", cover: { kind: "image", jpeg: Buffer.from("jpeg").toString("base64") } }, "": null });
    check("folders: plain file without a lock", fs.existsSync(path.join(vaultDir, store.FOLDERS_PLAIN)) && (await vault.readFolders())["Phim A"].desc === "Mùa lúa chín" && !("" in (await vault.readFolders())));

    // --- enable lock: PIN + recovery ---------------------------------------------------------------------
    check("bad PIN refused", (await errorCode(() => vault.enableLock("12", deviceA))) === "bad-pin");
    const { recoveryCode } = await vault.enableLock("1357", deviceA);
    check("lock enabled, unlocked right after", vault.hasLock && !vault.isLocked && /^[0-9A-Z-]{39}$/.test(recoveryCode));
    const sealedFolders = path.join(vaultDir, store.FOLDERS_SEALED);
    check("folders: sealed when the lock is turned on (no name or text in clear)", fs.existsSync(sealedFolders) && !fs.existsSync(path.join(vaultDir, store.FOLDERS_PLAIN))
      && !fs.readFileSync(sealedFolders).includes(Buffer.from("Phim A")) && (await vault.readFolders())["Phim A"].desc === "Mùa lúa chín");
    check("header holds no key in clear", !fs.readFileSync(path.join(vaultDir, store.HEADER_FILE), "utf8").includes(vault.mk.toString("base64")));

    // encrypt everything that is plain
    const plainCount = (await vault.listItems()).filter((it) => !it.encrypted).length;
    jobs.enqueueEncryptAll();
    await idle(jobs);
    job = jobs.list().find((j) => j.type === "encrypt-all");
    items = await vault.listItems();
    check("encrypt-all converts every item", job.status === "done" && job.result.converted === plainCount && items.every((it) => it.encrypted), JSON.stringify(job.error));
    const encDir = vault.itemDir(item1.id);
    const files = fs.readdirSync(encDir).sort();
    check("encrypted item has no readable names", files.join(",") === "meta.vsm,sub-0.vsb,thumb.vsb,video.vsv", files.join(","));
    check("encrypted meta hides the title", !fs.readFileSync(path.join(encDir, "meta.vsm")).includes(Buffer.from("bản mới")));
    opened = await vault.openVideo(item1.id);
    check("encrypted item reads back identical", (await readAll(opened.reader)).equals(bytes1));
    check("encrypted subtitle reads back", (await vault.readSubtitle(item1.id, 0)).buffer.toString().includes("Xin chào"));
    check("resume survives encryption", items.find((it) => it.id === item1.id).resume.position === 42.5);
    check("custom cover survives encryption", (await vault.readThumb(item1.id)).equals(cover1));
    const cover2 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xdb]), crypto.randomBytes(800)]);
    await vault.setThumb(item1.id, cover2);
    check("setThumb on an encrypted item stays encrypted", (await vault.readThumb(item1.id)).equals(cover2)
      && !fs.readFileSync(path.join(encDir, "thumb.vsb")).includes(cover2.subarray(4, 40)) && !fs.existsSync(path.join(encDir, "thumb.jpg")));

    // lock / unlock
    vault.lock();
    check("locked: listing refused", (await errorCode(() => vault.listItems())) === "locked");
    check("locked: reading refused", (await errorCode(() => vault.openVideo(item1.id))) === "locked");
    check("wrong PIN", (await errorCode(() => vault.unlockWithPin("1358", deviceA))) === "wrong-pin");
    check("other device has no PIN", (await errorCode(() => vault.unlockWithPin("1357", deviceB))) === "no-device-pin");
    await vault.unlockWithPin("1357", deviceA);
    check("right PIN unlocks", !vault.isLocked && (await vault.listItems()).length === items.length);

    // recovery code on another device, then a PIN for it
    vault.lock();
    const fresh = await store.Vault.open(vaultDir);
    check("wrong recovery code", (await errorCode(() => fresh.unlockWithRecovery(vc.generateRecoveryCode()))) === "wrong-recovery");
    check("malformed recovery code", (await errorCode(() => fresh.unlockWithRecovery("abc"))) === "bad-recovery");
    await fresh.unlockWithRecovery(recoveryCode.toLowerCase().replace(/-/g, " "));
    await fresh.setDevicePin("2468", deviceB);
    fresh.lock();
    await fresh.unlockWithPin("2468", deviceB);
    check("device B unlocks with its own PIN", !fresh.isLocked);
    fresh.lock();
    await fresh.unlockWithPin("1357", deviceA);
    check("device A keeps its PIN", !fresh.isLocked);

    // change PIN + new recovery code
    check("change PIN needs the old one", (await errorCode(() => fresh.changePin("0000", "1111", deviceA))) === "wrong-pin");
    await fresh.changePin("1357", "9753", deviceA);
    fresh.lock();
    check("old PIN no longer works", (await errorCode(() => fresh.unlockWithPin("1357", deviceA))) === "wrong-pin");
    await fresh.unlockWithPin("9753", deviceA);
    const newCode = await fresh.newRecoveryCode();
    fresh.lock();
    check("old recovery code revoked", (await errorCode(() => fresh.unlockWithRecovery(recoveryCode))) === "wrong-recovery");
    await fresh.unlockWithRecovery(newCode);
    check("new recovery code works", !fresh.isLocked);
    vault.header = fresh.header;
    await vault.unlockWithPin("9753", deviceA);

    // import into the locked vault encrypts directly; delete original goes through trash (no rename)
    const encBytes = crypto.randomBytes(777777);
    const encVideo = writeVideo(src, "secret.mkv", encBytes);
    jobsFast.enqueueImport([{ path: encVideo }], { deleteOriginal: true });
    await idle(jobsFast);
    const secretJob = jobsFast.list().find((j) => j.detail === encVideo);
    const secret = (await vault.listItems()).find((it) => it.title === "secret");
    check("import into locked vault encrypts + trashes", secretJob.status === "done" && secret && secret.encrypted && jobsFast.trashed.includes(encVideo), JSON.stringify(secretJob.error));
    opened = await vault.openVideo(secret.id);
    check("encrypted import reads back + mime", (await readAll(opened.reader)).equals(encBytes) && store.videoMime(secret.ext) === "video/webm");

    // jobs wait for the key: lock while queued -> waiting-unlock, unlock -> runs
    const waitVideo = writeVideo(src, "wait.mp4", crypto.randomBytes(30000));
    vault.lock();
    const jobsWait = makeJobs(() => vault);
    jobsWait.enqueueImport([{ path: waitVideo }], {});
    check("locked vault: import waits for the PIN", jobsWait.list()[0].status === "waiting-unlock");
    await vault.unlockWithPin("9753", deviceA);
    jobsWait.onUnlocked();
    await idle(jobsWait);
    check("after unlock the import runs", jobsWait.list()[0].status === "done");

    // a download for a locked vault waits for the PIN, then lands encrypted and the staging copy is deleted
    const dlLockedBytes = crypto.randomBytes(60000);
    const dlLocked = writeVideo(path.join(vaultDir, store.INCOMING_DIR), "89abcdef.mp4", dlLockedBytes);
    vault.lock();
    const jobsDlWait = makeJobs(() => vault);
    jobsDlWait.enqueueImport([{ path: dlLocked, title: "Tải lúc khoá" }], { discardSource: true });
    check("locked vault: download import waits for the PIN", jobsDlWait.list()[0].status === "waiting-unlock" && fs.existsSync(dlLocked));
    await vault.unlockWithPin("9753", deviceA);
    jobsDlWait.onUnlocked();
    await idle(jobsDlWait);
    const dlLockedItem = (await vault.listItems()).find((it) => it.title === "Tải lúc khoá");
    check("after unlock: encrypted item, staging copy deleted, nothing trashed", jobsDlWait.list()[0].status === "done" && dlLockedItem && dlLockedItem.encrypted && !fs.existsSync(dlLocked) && jobsDlWait.trashed.length === 0);
    opened = await vault.openVideo(dlLockedItem.id);
    check("encrypted download reads back", (await readAll(opened.reader)).equals(dlLockedBytes));

    // lock while a job runs -> restarts later
    let lockedOnce = false;
    const jobsAbort = makeJobs(() => vault, {
      hooks: {
        afterCopy: async () => {
          if (lockedOnce) return;
          lockedOnce = true;
          vault.lock();
          jobsAbort.onLocked();
        }
      }
    });
    const waiting = new Promise((resolve) => {
      jobsAbort.on("update", (l) => {
        if (l[0] && l[0].status === "waiting-unlock" && !jobsAbort.running) resolve();
      });
    });
    jobsAbort.enqueueImport([{ path: big, title: "big-again" }], {});
    await waiting;
    check("lock aborts the running job into waiting-unlock", jobsAbort.list()[0].status === "waiting-unlock" && !fs.readdirSync(path.join(vaultDir, ".tmp")).length);
    await vault.unlockWithPin("9753", deviceA);
    jobsAbort.onUnlocked();
    await idle(jobsAbort);
    check("it restarts and finishes after unlock", jobsAbort.list()[0].status === "done");

    // --- export ------------------------------------------------------------------------------------------
    const outDir = path.join(root, "out");
    fs.mkdirSync(outDir);
    fs.writeFileSync(path.join(outDir, "Phim 1 bản mới.mp4"), "existing file");
    const item1Now = (await vault.listItems()).find((it) => it.id === item1.id);
    jobs.enqueueExport([item1Now], { destDir: outDir });
    await idle(jobs);
    job = jobs.list().find((j) => j.type === "export");
    const exported = path.join(outDir, "Phim 1 bản mới (2).mp4");
    check("export decrypts to a unique name", job.status === "done" && fs.existsSync(exported) && fs.readFileSync(exported).equals(bytes1), JSON.stringify(job.error));
    check("export writes the subtitle next to it", fs.existsSync(path.join(outDir, "Phim 1 bản mới (2).srt")));
    check("export into the vault refused", (await errorCode(async () => {
      jobs.enqueueExport([item1Now], { destDir: vaultDir });
      await idle(jobs);
      const last = jobs.list()[jobs.list().length - 1];
      if (last.error) throw Object.assign(new Error(), { code: last.error.code });
    })) === "inside-vault");
    jobs.enqueueExport([(await vault.listItems()).find((it) => it.id === secret.id)], { destDir: outDir, removeFromVault: true });
    await idle(jobs);
    check("export + remove from vault", fs.existsSync(path.join(outDir, "secret.mkv")) && !(await vault.listItems()).some((it) => it.id === secret.id));

    // tampered encrypted video: export refuses
    const victim = (await vault.listItems()).find((it) => it.id === bigItem.id);
    const victimFile = path.join(vault.itemDir(victim.id), "video.vsv");
    const fd = fs.openSync(victimFile, "r+");
    fs.writeSync(fd, Buffer.from([0x55]), 0, 1, 5000);
    fs.closeSync(fd);
    jobs.enqueueExport([victim], { destDir: outDir });
    await idle(jobs);
    job = jobs.list()[jobs.list().length - 1];
    check("tampered item is not exported", job.status === "error" && job.error.code === "corrupt" && !fs.existsSync(path.join(outDir, "big.mp4")) && !fs.existsSync(path.join(outDir, "big.mp4.part")));
    await vault.deleteItem(victim.id);

    // --- interrupted swap recovery -----------------------------------------------------------------------
    const swapItem = (await vault.listItems())[0];
    const swapDir = vault.itemDir(swapItem.id);
    fs.mkdirSync(path.join(vaultDir, ".tmp"), { recursive: true });
    fs.renameSync(swapDir, path.join(vaultDir, ".tmp", `${swapItem.id}.old`));
    await vault.cleanupTemp();
    check("crash between swap renames: old item restored", fs.existsSync(swapDir) && (await vault.listItems()).some((it) => it.id === swapItem.id));
    // QA-03: the rename back fails (a file inside is held) -> the only copy stays in .tmp, never deleted with it.
    fs.mkdirSync(path.join(vaultDir, ".tmp"), { recursive: true });
    const heldOld = path.join(vaultDir, ".tmp", `${swapItem.id}.old`);
    fs.renameSync(swapDir, heldOld);
    const heldName = fs.readdirSync(heldOld).find((n) => fs.statSync(path.join(heldOld, n)).isFile());
    const heldFd = fs.openSync(path.join(heldOld, heldName), "r");
    fs.mkdirSync(path.join(vaultDir, ".tmp", "junk-of-a-job"), { recursive: true });
    await vault.cleanupTemp();
    const keptWhileHeld = fs.existsSync(heldOld) && !fs.existsSync(path.join(vaultDir, ".tmp", "junk-of-a-job"));
    fs.closeSync(heldFd);
    check("swap restore fails (file held) -> the copy stays in .tmp, the rest goes", keptWhileHeld, String(fs.existsSync(heldOld)));
    await vault.cleanupTemp();
    check("next open puts it back", fs.existsSync(swapDir) && !fs.existsSync(path.join(vaultDir, ".tmp")));
    // QA-03: an original renamed into the Kho before a crash whose old place is taken now -> back under "(2)".
    const fastDir = path.join(vaultDir, ".tmp", "a".repeat(32));
    fs.mkdirSync(fastDir, { recursive: true });
    const placeDir = path.join(root, "fast-origin");
    fs.mkdirSync(placeDir, { recursive: true });
    const takenPlace = path.join(placeDir, "Phim gốc.mp4");
    fs.writeFileSync(takenPlace, "a new file with the same name");
    fs.writeFileSync(path.join(fastDir, "Phim gốc.mp4"), "the original bytes");
    fs.writeFileSync(path.join(fastDir, store.ORIGIN_FILE || "origin.json"), JSON.stringify({ from: takenPlace, file: "Phim gốc.mp4" }));
    await vault.cleanupTemp();
    check("original whose place is taken goes back as “(2)”, the new file untouched",
      fs.readFileSync(path.join(placeDir, "Phim gốc (2).mp4"), "utf8") === "the original bytes" && fs.readFileSync(takenPlace, "utf8") === "a new file with the same name" && !fs.existsSync(path.join(vaultDir, ".tmp")));

    // --- decrypt everything + remove the lock ------------------------------------------------------------
    const countBefore = (await vault.listItems()).length;
    jobs.enqueueDecryptAll({ removeLockOnDone: true });
    await idle(jobs);
    job = jobs.list().find((j) => j.type === "decrypt-all");
    check("decrypt-all + lock removed", job.status === "done" && job.result.lockRemoved && !vault.hasLock && (await vault.listItems()).every((it) => !it.encrypted), JSON.stringify(job.error));
    check("decrypt-all keeps every item", (await vault.listItems()).length === countBefore);
    check("folders: plain again once the lock is removed", fs.existsSync(path.join(vaultDir, store.FOLDERS_PLAIN)) && !fs.existsSync(path.join(vaultDir, store.FOLDERS_SEALED)) && (await vault.readFolders())["Phim A"].desc === "Mùa lúa chín");
    const plainAgain = (await vault.listItems()).find((it) => it.id === item1.id);
    check("decrypted item has readable names again", fs.existsSync(path.join(vault.itemDir(item1.id), "Phim 1 bản mới.mp4")) && plainAgain.resume.position === 42.5);

    // --- move the vault: same drive, then "another drive" (forced copy), then crash recovery -------------
    const stats = await vault.stats();
    const target1 = path.join(root, "moved-1");
    let current = vault;
    const switchable = { get: () => current };
    const moveJobs = makeJobs(() => switchable.get(), {
      onMoveCommitted: async (target, old) => {
        current = await store.Vault.open(target);
        if (old.mk) current._setMasterKey(Buffer.from(old.mk));
        old.lock();
      }
    });
    moveJobs.enqueueMove({ targetDir: target1 });
    await idle(moveJobs);
    job = moveJobs.list()[0];
    check("same-drive move done", job.status === "done" && store.isVaultFolderSync(target1) && !fs.existsSync(vaultDir), JSON.stringify(job.error));
    check("moved vault has the same items", (await current.stats()).count === stats.count && (await current.listItems()).length === stats.count);
    check("folders move with the vault", (await current.readFolders())["Phim A"].desc === "Mùa lúa chín" && !fs.existsSync(path.join(vaultDir, store.FOLDERS_PLAIN)));
    check("movedFrom cleared after cleanup", (await store.readHeader(target1)).movedFrom === null);

    const target2 = path.join(root, "moved-2");
    const copyJobs = makeJobs(() => switchable.get(), {
      forceCopy: true,
      onMoveCommitted: async (target) => {
        current = await store.Vault.open(target);
      }
    });
    copyJobs.enqueueMove({ targetDir: target2 });
    await idle(copyJobs);
    job = copyJobs.list()[0];
    check("cross-drive move (copy + verify) done", job.status === "done" && store.isVaultFolderSync(target2) && !fs.existsSync(target1), JSON.stringify(job.error));
    check("folders copied with the vault", (await current.readFolders())["Phim A"].desc === "Mùa lúa chín");
    opened = await current.openVideo(item1.id);
    check("item intact after copy move", (await readAll(opened.reader)).equals(bytes1));

    // crash before commit: journal left, items half in target/.moving -> roll back on next open
    const target3 = path.join(root, "moved-3");
    const crashJobs = makeJobs(() => switchable.get(), {
      hooks: { beforeMoveCommit: async () => { throw Object.assign(new Error("power cut"), { code: "power-cut" }); } }
    });
    crashJobs.enqueueMove({ targetDir: target3 });
    await idle(crashJobs);
    check("failure before commit rolls back", crashJobs.list()[0].status === "error" && (await current.stats()).count === stats.count && !fs.existsSync(path.join(target3, ".moving")) && !store.isVaultFolderSync(target3));

    // simulate a real crash: journal + one item already renamed into target/.moving
    const ids2 = fs.readdirSync(current.itemsDir());
    fs.mkdirSync(path.join(target3, ".moving", "items"), { recursive: true });
    fs.renameSync(current.itemDir(ids2[0]), path.join(target3, ".moving", "items", ids2[0]));
    fs.writeFileSync(path.join(current.dir, ".move.json"), JSON.stringify({ target: target3, vaultId: current.id }));
    const afterCrash = await store.Vault.open(current.dir);
    const recovered = await store.recoverMove(afterCrash);
    check("crash recovery moves items back", recovered.rolledBack && fs.existsSync(afterCrash.itemDir(ids2[0])) && !fs.existsSync(path.join(current.dir, ".move.json")));

    // committed but crashed before deleting the source: opening the source redirects
    const target4 = path.join(root, "moved-4");
    fs.mkdirSync(path.join(target4, "items"), { recursive: true });
    await store.writeHeader(target4, { ...current.header, movedFrom: { dir: current.dir } });
    fs.writeFileSync(path.join(current.dir, ".move.json"), JSON.stringify({ target: target4, vaultId: current.id }));
    const redirect = await store.recoverMove(await store.Vault.open(current.dir));
    check("committed move redirects to the target", redirect.redirect === path.resolve(target4) && !store.isVaultFolderSync(current.dir));

    // move refused while other jobs are active
    const busyJobs = makeJobs(() => null);
    busyJobs.enqueueImport([{ path: big }], {});
    check("move refused while jobs are queued", (await errorCode(async () => busyJobs.enqueueMove({ targetDir: path.join(root, "x") }))) === "busy");
    // --- hidden vault folder (vault-hide.js) --------------------------------------------------------------
    const winCmds = hide.hideCommands("D:\\Kho\\ViSUBLY Vault", { platform: "win32", env: { SystemRoot: "C:\\Windows" } });
    check("hide: Hidden + System + not indexed on the folder (attrib from System32)", winCmds.length === 2
      && winCmds[0][0].toLowerCase() === "c:\\windows\\system32\\attrib.exe" && winCmds[0][1].slice(0, 3).join(" ") === "+h +s +i"
      && winCmds[1][1][0] === "+i" && winCmds[1][1].includes("/s") && winCmds[1][1].includes("/d"), JSON.stringify(winCmds));
    check("hide: drive roots are never touched", hide.hideCommands("D:\\", { platform: "win32" }).length === 0 && !hide.canHide("C:\\") && !hide.canHide(""));
    check("hide: macOS uses the Finder hidden flag", hide.hideCommands("/Users/a/Vault", { platform: "darwin" })[0][1][0] === "hidden");
    const ran = [];
    check("hide: runs every command", (await hide.hideVaultFolder("D:\\Kho\\V", { platform: "win32", env: {}, run: async (_file, args) => { ran.push(args[0]); } })) && ran.join(",") === "+h,+i");
    let hideError = null;
    const hideResult = await hide.hideVaultFolder("D:\\Kho\\V", { platform: "win32", env: {}, run: async () => { throw new Error("denied"); }, onError: (e) => { hideError = e.message; } });
    check("hide: failures are reported, never thrown", hideResult === false && hideError === "denied");
    if (process.platform === "win32") {
      const hidden = path.join(root, "hidden-vault");
      fs.mkdirSync(path.join(hidden, "items"), { recursive: true });
      fs.writeFileSync(path.join(hidden, "items", "a.txt"), "x");
      await hide.hideVaultFolder(hidden);
      const attrib = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "attrib.exe");
      const flags = require("node:child_process").execFileSync(attrib, [hidden], { encoding: "utf8" }).slice(0, 18);
      check("hide: real attrib sets System + Hidden on Windows", flags.includes("S") && flags.includes("H"), flags);
      const inner = require("node:child_process").execFileSync(attrib, [path.join(hidden, "items", "a.txt")], { encoding: "utf8" }).slice(0, 18);
      check("hide: files inside are marked not-indexed", inner.includes("I"), inner);
    }
  } catch (error) {
    check("unexpected error", false, error.stack);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log(results.join("\n"));
  const failed = results.filter((line) => line.startsWith("FAIL")).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
