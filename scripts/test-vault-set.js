// Tests for src/main/vault-set.js (Kho trên nhiều ổ, 1.7.0) + the admin escrow (vault-crypto, scripts/vault-admin.js).
// Temp folders only (they all sit on one drive, so "one folder per drive" is faked with sameDrive).
// Run: node scripts/test-vault-set.js
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vc = require("../src/main/vault-crypto");
const store = require("../src/main/vault-store");
const { VaultSet, aadEscrow } = require("../src/main/vault-set");
const { VaultJobs } = require("../src/main/vault-jobs");
const admin = require("./vault-admin");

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
const device = { id: "device-a", name: "PC-A", secret: crypto.randomBytes(32) };
const notSameDrive = async () => false;
// "Drives" are temp folders <root>/E, <root>/F...: a path is on a vault's drive when it sits under that vault's parent.
const fakeDrive = async (a, b) => path.resolve(a).toLowerCase().startsWith(path.dirname(path.resolve(b)).toLowerCase() + path.sep);

function makeJobs(getVault, extra = {}) {
  return new VaultJobs({
    ...extra,
    getVault,
    probe: async () => ({ duration: 12.5, width: 1280, height: 720, videoCodec: "h264" }),
    makeThumb: async () => Buffer.from("fake-jpeg-bytes"),
    trash: async (file) => fs.rmSync(file, { force: true }),
    freeSpace: async () => ({ free: 500 * 1024 ** 3, total: 1000 * 1024 ** 3 }),
    reserveBytes: 0,
    ...extra
  });
}
function waitFor(test, ms) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => (test() ? resolve(true) : Date.now() - started > ms ? resolve(false) : setTimeout(tick, 25));
    tick();
  });
}
function idle(jobs) {
  if (!jobs.isActive()) return Promise.resolve();
  return new Promise((resolve) => jobs.once("idle", resolve));
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-vaultset-"));
  const E = path.join(root, "E", "ViSUBLY Vault");
  const F = path.join(root, "F", "ViSUBLY Vault");
  const G = path.join(root, "G", "ViSUBLY Vault");
  const copiesDir = path.join(root, "userdata", "vault-headers");
  const src = path.join(root, "src");
  fs.mkdirSync(src, { recursive: true });
  for (const d of [E, F, G]) fs.mkdirSync(path.dirname(d), { recursive: true });
  const open = (extra = {}) => VaultSet.open(E, { copiesDir, sameDrive: fakeDrive, ...extra });
  let set = null;
  try {
    // ---- one drive: same as before ------------------------------------------------------------------------
    await store.Vault.create(E);
    set = await open();
    await set.acquire();
    await set.prepare();
    check("one drive: opens as a set of one", set.entries.length === 1 && set.members[0].primary && set.isVaultSet);
    check("one drive: id is the vault id (keyId), dir is the folder", set.id === set.primary.id && store.samePath(set.dir, E));
    const header1 = JSON.parse(fs.readFileSync(path.join(E, store.HEADER_FILE), "utf8"));
    check("lone vault still written as version 1 (older ViSUBLY opens it)", header1.version === 1 && !header1.setId);
    check("one drive: no .set copies written", !fs.existsSync(path.join(E, store.SET_DIR)));
    check("one drive: header copy kept on this PC", fs.existsSync(path.join(copiesDir, set.id, `${set.primary.id}.json`)));

    // PIN on the lone vault, then a second drive.
    const { recoveryCode } = await set.enableLock("1234", device);
    check("PIN set on the primary", set.hasLock && !set.isLocked);
    const lv0 = Number(set.header.lockVersion || 0);
    check("enabling the lock bumps lockVersion", lv0 >= 1, String(lv0));

    // Import one video into E through the jobs, while the set has one drive.
    const jobs = makeJobs(() => set);
    fs.writeFileSync(path.join(src, "a.mp4"), crypto.randomBytes(300 * 1024));
    jobs.enqueueImport([{ path: path.join(src, "a.mp4"), group: "Phim" }], { format: "keep" });
    await idle(jobs);
    let items = await set.listItems();
    check("import into the set lands on the primary", items.length === 1 && items[0].memberId === set.primary.id && items[0].encrypted, JSON.stringify(jobs.list().map((j) => j.error)));
    await set.writeFolders({ Phim: { desc: "phim bộ", cover: { kind: "auto" } } });

    // ---- add a drive -----------------------------------------------------------------------------------------
    check("adding a drive needs the Kho unlocked", await errorCode(async () => {
      set.lockUi();
      try {
        set.lock();
        await set.addMember(F);
      } finally {
        await set.unlockWithPin("1234", device);
      }
    }) === "locked");
    check("same drive refused (default check: same drive letter)", await errorCode(() => {
      const strict = new VaultSet({ entries: set.entries, copiesDir });
      return strict.addMember(path.join(path.parse(E).root, "Other Vault"));
    }) === "same-drive");
    const added = await set.addMember(F);
    check("drive added: created with setId", added.created && set.entries.length === 2);
    const fHeader = JSON.parse(fs.readFileSync(path.join(F, store.HEADER_FILE), "utf8"));
    check("member header: version 2, setId = the Kho id, own id", fHeader.version === 2 && fHeader.setId === set.id && fHeader.id !== set.id);
    check("member got the same lock and lockVersion", store.sameLock(fHeader, set.header) && Number(fHeader.lockVersion) === Number(set.header.lockVersion));
    check("member got the folder names (byte copy)", fs.existsSync(path.join(F, store.FOLDERS_SEALED)));
    check(".set copies: each drive lists the other", fs.existsSync(path.join(E, store.SET_DIR, `${added.id}.json`)) && fs.existsSync(path.join(F, store.SET_DIR, `${set.primary.id}.json`)));
    check("nested folder refused", await errorCode(() => set.addMember(path.join(F, "sub"))) === "nested");
    const otherVault = path.join(root, "H", "Other");
    await store.Vault.create(otherVault);
    check("a different Kho refused", await errorCode(() => set.addMember(otherVault)) === "other-vault");

    // A video on F (staged on F by memberId), readable through the set with the shared key.
    const fEntry = set.entries.find((e) => e.id === added.id);
    const stage = await set.stageDir(vc.randomId(), added.id);
    check("stageDir(memberId) stages on that drive", store.isInside(stage, F));
    const newId = vc.randomId();
    const stageF = await set.stageDir(newId, added.id);
    const fileKey = vc.randomKey();
    const writer = await vc.EncryptedFileWriter.create(path.join(stageF, "video.vsv"), fileKey);
    const payload = crypto.randomBytes(200 * 1024);
    await writer.write(payload);
    const done = await writer.finish();
    await set.writeMeta({ v: 1, id: newId, title: "Trên ổ F", ext: ".mp4", size: payload.length, sha256: done.sha256, addedAt: new Date().toISOString(), group: "Phim", encrypted: true, fileKey: fileKey.toString("base64"), video: "video.vsv", thumb: null, subtitles: [], resume: null }, stageF);
    await set.commitStaged(stageF, newId);
    await fs.promises.rm(stage, { recursive: true, force: true });
    items = await set.listItems();
    const onF = items.find((i) => i.id === newId);
    check("list merges both drives with memberId", items.length === 2 && onF && onF.memberId === added.id);
    check("item dir routed to its drive", store.isInside(set.itemDir(newId), F) && store.samePath(set.dirOf(newId), F));
    check("video on F plays through the set", (await readAll((await set.openVideo(newId)).reader)).equals(payload));
    await set.updateMeta(newId, { title: "Đổi tên trên F" });
    check("meta update on F", (await set.readMeta(newId)).title === "Đổi tên trên F");

    // Byte copy of an item folder from F to E: readable on E (same master key and keyId) — what "move" relies on.
    const movedId = newId;
    await fs.promises.cp(path.join(F, "items", movedId), path.join(E, "items", movedId), { recursive: true });
    await fs.promises.rm(path.join(F, "items", movedId), { recursive: true });
    set.itemMap.clear();
    check("item folder copied byte for byte to another drive still opens", (await readAll((await set.openVideo(movedId)).reader)).equals(payload) && store.isInside(set.itemDir(movedId), E));

    // contains / isIncoming
    check("contains(): any drive of the Kho", set.contains(path.join(F, "items")) && set.contains(E) && !set.contains(src));
    check("isIncoming(): staging of any drive", set.isIncoming(path.join(F, ".incoming", "x.mp4")) && !set.isIncoming(path.join(F, "items", "x")));

    // stats
    const st = await set.stats();
    check("stats sum the drives and list each", st.count === 2 && st.members.length === 2 && st.members.every((m) => m.present));

    // ---- where new videos go (GĐ3: K2) ----------------------------------------------------------------------
    const fSrc = path.join(root, "F", "Phim");
    const cSrc = path.join(root, "C", "Desktop");
    fs.mkdirSync(fSrc, { recursive: true });
    fs.mkdirSync(cSrc, { recursive: true });
    let pick = await set.pickTarget({ source: path.join(fSrc, "x.mp4"), need: 1024, rule: "same" });
    check("rule same: a file on F goes to the Kho on F", pick.memberId === added.id && !pick.reason, JSON.stringify(pick));
    pick = await set.pickTarget({ source: path.join(cSrc, "x.mp4"), need: 1024, rule: "same" });
    check("rule same: a drive without a Kho -> Kho chính", pick.memberId === set.primary.id);
    pick = await set.pickTarget({ source: path.join(fSrc, "x.mp4"), need: 1024, rule: "main" });
    check("rule main: always the Kho chính", pick.memberId === set.primary.id);
    set.o.isFailing = (dir) => store.samePath(dir, F);
    pick = await set.pickTarget({ source: path.join(fSrc, "x.mp4"), need: 1024, rule: "same" });
    check("a failing drive takes no new videos (reason shown)", pick.memberId === set.primary.id && /sắp hỏng/.test(pick.reason), pick.reason);
    set.o.isFailing = null;
    pick = await set.pickTarget({ source: path.join(fSrc, "x.mp4"), need: 1e18, rule: "same" });
    check("no drive has room: short + reason", pick.short && /không đủ chỗ/.test(pick.reason), pick.reason);
    check("drivesInfo: every drive with free space", (await set.drivesInfo()).every((d) => d.present && d.free && d.free.total > 0));
    // Imports follow the drive: rule, explicit pick, explicit pick of a drive that is away.
    fs.writeFileSync(path.join(fSrc, "onF.mp4"), crypto.randomBytes(64 * 1024));
    fs.writeFileSync(path.join(fSrc, "toE.mp4"), crypto.randomBytes(64 * 1024));
    fs.writeFileSync(path.join(cSrc, "away.mp4"), crypto.randomBytes(64 * 1024));
    const rjobs = makeJobs(() => set);
    rjobs.enqueueImport([
      { path: path.join(fSrc, "onF.mp4"), group: "Định tuyến" },
      { path: path.join(fSrc, "toE.mp4"), group: "Định tuyến", memberId: set.primary.id },
      { path: path.join(cSrc, "away.mp4"), group: "Định tuyến", memberId: "a".repeat(32) }
    ], { format: "keep" });
    await idle(rjobs);
    const routed = (await set.listItems()).filter((i) => i.group === "Định tuyến");
    const byTitle = Object.fromEntries(routed.map((i) => [i.title, i]));
    check("import by rule: file on F -> stored on F", byTitle.onF && byTitle.onF.memberId === added.id, JSON.stringify(rjobs.list().map((j) => j.error)));
    check("import with a picked drive -> stored there", byTitle.toE && byTitle.toE.memberId === set.primary.id);
    const awayJob = rjobs.list().find((j) => j.name === "away");
    check("picked drive away when it runs -> rules decide, note says why", byTitle.away && byTitle.away.memberId === set.primary.id && /không có mặt/.test(awayJob.memberNote || ""), awayJob && awayJob.memberNote);
    check("job tells which drive it used (details only)", rjobs.list().every((j) => /^[0-9a-f]{32}$/.test(j.memberId)));
    // Downloads into the Kho (bảng P): 1 replace -> old copy's drive, 2 folder -> its main drive, 3 Kho chính, 4 fallback.
    let dl = await set.pickDownloadTarget({ replaceItemId: byTitle.onF.id, need: 1024 });
    check("download rule 1: replacing a copy -> that copy's drive", dl.memberId === added.id && /Thay bản cũ/.test(dl.why), JSON.stringify(dl));
    dl = await set.pickDownloadTarget({ replaceFile: path.join(F, ".incoming", "x.mp4"), need: 1024 });
    check("download rule 1: an older download staged on F -> F", dl.memberId === added.id);
    dl = await set.pickDownloadTarget({ group: "Định tuyến", need: 1024 });
    check("download rule 2: folder -> the drive with most of its videos", dl.memberId === set.primary.id && /nhiều video nhất/.test(dl.why), dl.why);
    dl = await set.pickDownloadTarget({ group: "", need: 1024 });
    check("download rule 3: otherwise the Kho chính", dl.memberId === set.primary.id && dl.why === "Kho chính");
    set.o.isFailing = (dir) => store.samePath(dir, F);
    dl = await set.pickDownloadTarget({ replaceItemId: byTitle.onF.id, need: 1024 });
    check("download rule 4: that drive failing -> roomiest drive, reason given", dl.memberId === set.primary.id && /sắp hỏng/.test(dl.reason) && /ổ còn nhiều chỗ nhất/.test(dl.reason), dl.reason);
    set.o.isFailing = null;
    check("memberIdOf: a staged download names its drive", set.memberIdOf(path.join(F, ".incoming", "a.mp4")) === added.id && set.memberIdOf(path.join(root, "C", "x.mp4")) === "");
    for (const i of routed) await set.deleteItem(i.id);
    check("routed test videos removed again", (await set.listItems()).length === 2);

    // ---- lanes (bảng L): one copy lane per drive, re-encodes in their own lane, analysis ahead, previews after ----
    {
      const eSrc = path.join(root, "E", "Phim");
      fs.mkdirSync(eSrc, { recursive: true });
      const big = (dir, n) => { const p = path.join(dir, n); fs.writeFileSync(p, crypto.randomBytes(12 * 1024 * 1024)); return p; };
      const ljobs = makeJobs(() => set);
      let maxRun = 0;
      let overlap = false;
      const watch = () => {
        const run = ljobs.list().filter((j) => j.status === "running" || j.status === "paused");
        maxRun = Math.max(maxRun, run.length);
        const lanes = run.map((j) => (j.lanes || [""])[0]);
        if (new Set(lanes).size !== lanes.length) overlap = true;
      };
      ljobs.on("update", watch);
      ljobs.enqueueImport([
        { path: big(fSrc, "lane-f1.mp4"), group: "Làn", memberId: added.id },
        { path: big(fSrc, "lane-f2.mp4"), group: "Làn", memberId: added.id },
        { path: big(eSrc, "lane-e1.mp4"), group: "Làn", memberId: set.primary.id }
      ], { format: "keep" });
      await idle(ljobs);
      ljobs.off("update", watch);
      check("lanes: copies to two drives run side by side", maxRun === 2, String(maxRun));
      check("lanes: never two copies on one drive at once", !overlap);
      check("lanes: all copies done", ljobs.list().every((j) => j.status === "done"), JSON.stringify(ljobs.list().map((j) => [j.name, j.status, j.error])));

      // Analysis ahead: a (1 encode lane) is stuck analysing; b is analysed meanwhile, keeps its original and goes
      // through F's copy lane at once, without a second analysis.
      let releaseA;
      const gate = new Promise((resolve) => { releaseA = resolve; });
      const analyzed = [];
      const previewsMade = [];
      const fakeEncoder = {
        pick: async () => ({ name: "fake_nvenc", label: "Fake NVENC", hw: true, profile: "" }),
        fallback: async () => null,
        analyze: async ({ src, beforeStep, onProgress }) => {
          const name = path.basename(src);
          analyzed.push(name);
          if (name.startsWith("ahead-a")) await gate;
          await beforeStep();
          onProgress({ step: 1, totalSteps: 1 });
          return { q: 30, score: 95, minScore: 94, targetVmaf: 95, reachedTarget: true, predictedVideoBytes: 1000, sourceVideoBytes: 1000, fps: 30, keepOriginal: true, reason: "too-small" };
        },
        extractSubtitles: async () => [],
        makePreview: async ({ src }) => { previewsMade.push(src); return Buffer.from("fake-preview-mp4"); }
      };
      const ajobs = makeJobs(() => set, {
        encoder: fakeEncoder,
        parallelOk: () => false,
        previewSettings: () => ({ enabled: true, sec: 15 }),
        previewSource: async (id) => ({ input: `vault-item:${id}`, close: async () => {} })
      });
      const [ja, jb] = ajobs.enqueueImport([{ path: big(fSrc, "ahead-a.mp4"), memberId: added.id }, { path: big(fSrc, "ahead-b.mp4"), memberId: added.id }], { format: "hevc" });
      const byId = (id) => ajobs.list().find((j) => j.id === id);
      const bDone = await waitFor(() => byId(jb).status === "done", 15000);
      check("analysis ahead: the next video is analysed while the encode lane is busy", analyzed.includes("ahead-b.mp4"), analyzed.join(","));
      check("analysis ahead: kept original -> copy lane, done before the first", bDone && byId(ja).status === "running", `${byId(jb).status} ${byId(ja).status}`);
      check("analysis ahead: used as is (one analysis)", byId(jb).encode && byId(jb).encode.ahead === true && byId(jb).result.keptOriginal && analyzed.filter((n) => n === "ahead-b.mp4").length === 1);
      releaseA();
      await idle(ajobs);
      check("analysis ahead: the first one finishes too", byId(ja).status === "done", JSON.stringify(byId(ja).error));
      const pj = ajobs.list().filter((j) => j.type === "previews");
      const ids = [byId(ja).result.itemId, byId(jb).result.itemId];
      check("previews: made in the background lane after the import, batched", pj.length >= 1 && pj.every((j) => j.status === "done" && j.options.background) && ids.every((id) => previewsMade.includes(`vault-item:${id}`)), JSON.stringify(pj.map((j) => [j.status, j.options.ids.length, j.error])));
      check("previews: stored on the item", (await set.listItems()).filter((i) => ids.includes(i.id)).every((i) => i.previewSec === 15));
      for (const i of (await set.listItems()).filter((x) => x.group === "Làn" || /^ahead-/.test(x.title))) await set.deleteItem(i.id);
      check("lane test videos removed again", (await set.listItems()).length === 2);
    }

    // ---- PIN changes reach every drive ------------------------------------------------------------------------
    const lvBefore = Number(set.header.lockVersion);
    await set.changePin("1234", "5678", device);
    const fNow = JSON.parse(fs.readFileSync(path.join(F, store.HEADER_FILE), "utf8"));
    check("PIN change copied to the other drive", store.sameLock(fNow, set.header) && Number(fNow.lockVersion) === lvBefore + 1);

    // folders written to every drive, newest wins
    await set.writeFolders({ Phim: { desc: "mô tả mới", cover: { kind: "auto" } } });
    check("folders read back (newest file)", (await set.readFolders()).Phim.desc === "mô tả mới");

    // ---- a drive away while the PIN changes -------------------------------------------------------------------
    set.lock();
    await set.release();
    const away = path.join(root, "F", "away");
    fs.renameSync(F, away);
    set = await open({ members: [{ id: added.id, dir: F }] });
    await set.acquire();
    await set.prepare();
    check("absent drive listed as missing", set.entries.length === 2 && set.members.find((m) => m.id === added.id).state === "missing" && !set.members.find((m) => m.id === added.id).present);
    await set.unlockWithPin("5678", device);
    check("Kho opens with a drive away; its videos are not listed", (await set.listItems()).length === 2 - 0 && set.present().length === 1);
    check("setting/removing the PIN needs every drive", await errorCode(() => set.removeLock()) === "drive-missing");
    await set.changePin("5678", "2468", device);
    await set.writeFolders({ Phim: { desc: "khi F vắng mặt", cover: { kind: "auto" } } });
    set.lock();
    await set.release();
    fs.renameSync(away, F);
    // Settings lost (reinstall): the drives are found from E's .set/.
    set = await open({ members: [] });
    await set.acquire();
    await set.prepare();
    const back = set.entries.find((e) => e.id === added.id);
    check("drive found again from .set/ without settings", back && back.state === "ready");
    check("newest lock copied to the drive that was away", store.sameLock(back.vault.header, set.header));
    await set.unlockWithPin("2468", device);
    check("new PIN opens the drive that was away", Boolean(back.vault.mk) && back.vault.mk.equals(set.mk));
    check("newest folder file copied to the drive that was away", (await back.vault.readFolders()).Phim.desc === "khi F vắng mặt");

    // ---- header rebuilt from a copy ---------------------------------------------------------------------------
    set.lock();
    await set.release();
    fs.rmSync(path.join(F, store.HEADER_FILE));
    fs.rmSync(path.join(F, store.HEADER_BACKUP), { force: true });
    set = await open({ members: [{ id: added.id, dir: F }] });
    check("lost header of a drive rebuilt from a copy", set.entries.find((e) => e.id === added.id).state === "ready");
    await set.acquire();
    await set.prepare();
    await set.unlockWithPin("2468", device);

    // ---- recovery code works on every drive -------------------------------------------------------------------
    set.lock();
    await set.unlockWithRecovery(recoveryCode);
    check("recovery code (made before the drive was added) opens the whole Kho", set.entries.every((e) => e.vault && e.vault.mk && e.vault.mk.equals(set.mk)));

    // ---- encrypt-all / decrypt-all across drives -------------------------------------------------------------
    // A plain video on F through the jobs (no lock yet would be plain; here it is encrypted): decrypt everything.
    const jobs2 = makeJobs(() => set);
    fs.writeFileSync(path.join(src, "b.mp4"), crypto.randomBytes(150 * 1024));
    jobs2.enqueueImport([{ path: path.join(src, "b.mp4"), group: "" }], { format: "keep" });
    await idle(jobs2);
    // move b's folder to F to have encrypted items on both drives
    const bItem = (await set.listItems()).find((i) => i.title === "b");
    await fs.promises.rename(path.join(E, "items", bItem.id), path.join(F, "items", bItem.id));
    set.itemMap.clear();
    jobs2.enqueueDecryptAll({ removeLockOnDone: true });
    await idle(jobs2);
    const errs = jobs2.list().filter((j) => j.error).map((j) => j.error.message);
    check("decrypt-all converts the items of every drive", (await set.listItems()).every((i) => !i.encrypted), errs.join("; "));
    check("lock removed on every drive", !set.hasLock && set.entries.every((e) => !e.vault.hasLock));
    check("decrypted item stayed on its drive", fs.existsSync(path.join(F, "items", bItem.id, "meta.json")));
    await set.enableLock("1357", device);
    check("PIN set again: every drive gets the lock", set.entries.every((e) => e.vault.hasLock && store.sameLock(e.vault.header, set.header)));
    jobs2.enqueueEncryptAll();
    await idle(jobs2);
    check("encrypt-all converts the items of every drive", (await set.listItems()).every((i) => i.encrypted) && fs.existsSync(path.join(F, "items", bItem.id, "meta.vsm")));
    check("folders sealed on every drive after the new PIN", set.entries.every((e) => fs.existsSync(path.join(e.dir, store.FOLDERS_SEALED)) && !fs.existsSync(path.join(e.dir, store.FOLDERS_PLAIN))));

    // ---- lock safety: a drive with encrypted videos never loses its lock --------------------------------------
    const fv = set.entries.find((e) => e.id === added.id).vault;
    const savedLock = fv.header;
    const pv = set.primary;
    await pv._saveHeader({ ...pv.header, lock: null, lockVersion: Number(pv.header.lockVersion) + 5 }, { syncedLock: true });
    await set.syncLock();
    check("newer 'no lock' is not copied onto a drive with encrypted videos", Boolean(fv.header.lock));
    await pv._saveHeader({ ...pv.header, lock: savedLock.lock, lockVersion: savedLock.lockVersion, lockAt: savedLock.lockAt }, { syncedLock: true });

    // ---- admin escrow (own PC only) ----------------------------------------------------------------------------
    const keyDir = path.join(root, "admin-key");
    const passphrase = "a long test passphrase";
    const gen = admin.keygen({ out: keyDir, passphrase });
    check("keygen writes an encrypted private key and a public key", fs.readFileSync(gen.keyPath, "utf8").includes("ENCRYPTED PRIVATE KEY") && fs.existsSync(gen.pubPath));
    check("keygen refuses to overwrite", await errorCode(async () => admin.keygen({ out: keyDir, passphrase })) !== null);
    const userData = path.join(root, "userdata");
    admin.installPub({ pub: gen.pubPath, userData: [userData] });
    const adminPub = crypto.createPublicKey(fs.readFileSync(path.join(userData, "vault-admin.pub"), "utf8"));
    check("no admin key installed: no escrow", !(set.header.lock.escrow || []).length);
    set.o.adminKey = () => adminPub;
    set.lock();
    await set.unlockWithPin("1357", device);
    const escrow = set.header.lock.escrow || [];
    check("after unlock with the admin key installed: one escrow entry", escrow.length === 1 && escrow[0].kid === gen.kid);
    check("escrow copied to every drive", set.entries.every((e) => (e.vault.header.lock.escrow || []).length === 1));
    await set.unlockWithPin("1357", device).catch(() => {});
    set.lock();
    await set.unlockWithPin("1357", device);
    check("escrow added once per admin key", (set.header.lock.escrow || []).length === 1);
    const privateKey = crypto.createPrivateKey({ key: fs.readFileSync(gen.keyPath, "utf8"), passphrase });
    const opened = vc.escrowOpen(escrow[0], privateKey, aadEscrow(set.id, gen.kid));
    check("escrow opens to the master key", opened.equals(set.mk));
    const wrong = crypto.generateKeyPairSync("x25519").privateKey;
    check("another admin key cannot open it", await errorCode(async () => vc.escrowOpen(escrow[0], wrong, aadEscrow(set.id, gen.kid))) === "wrong-admin-key");
    check("escrow bound to this Kho (AAD)", await errorCode(async () => vc.escrowOpen(escrow[0], privateKey, aadEscrow("0".repeat(32), gen.kid))) === "bad-key");
    check("status shows the drives and the admin copy", (await admin.status(E)).escrow.length === 1 && (await admin.status(E)).drives.length === 1);

    // recover: PIN forgotten -> CLI writes a new recovery code (app closed: lock files released).
    set.lock();
    await set.release();
    const rec = await admin.recover(E, { privateKey });
    check("recover writes the new code to every drive that is here", rec.updated.length === 2 && /^[0-9A-Z-]{32,}$/.test(rec.recoveryCode.replace(/\s/g, "")));
    set = await open({ members: [{ id: added.id, dir: F }] });
    await set.acquire();
    await set.prepare();
    check("old recovery code no longer works", await errorCode(() => set.unlockWithRecovery(recoveryCode)) === "wrong-recovery");
    await set.unlockWithRecovery(rec.recoveryCode);
    check("new recovery code opens the Kho and every drive", set.entries.every((e) => e.vault.mk && e.vault.mk.equals(set.mk)));
    const fReader = await set.openVideo(bItem.id);
    check("videos on the other drive play after the admin recovery", (await readAll(fReader.reader)).length === 150 * 1024);
    check("recover refuses while ViSUBLY holds the Kho", await errorCode(() => admin.recover(E, { privateKey })) !== null);

    // ---- removing a drive ---------------------------------------------------------------------------------------
    check("a drive with videos cannot be removed", await errorCode(() => set.removeMember(added.id)) === "not-empty");
    check("the primary cannot be removed", await errorCode(() => set.removeMember(set.primary.id)) === "primary");
    const g = await set.addMember(G);
    await set.removeMember(g.id);
    check("an empty drive is removed and its vault files deleted", set.entries.length === 2 && !fs.existsSync(path.join(G, store.HEADER_FILE)));
    check("its copies are gone too", !fs.existsSync(path.join(E, store.SET_DIR, `${g.id}.json`)) && !fs.existsSync(path.join(copiesDir, set.id, `${g.id}.json`)));
    check("whole-Kho move refused with several drives", await errorCode(async () => {
      const j = makeJobs(() => set);
      j.enqueueMove({ targetDir: path.join(root, "moved") });
      await idle(j);
      const failed = j.list().find((x) => x.error);
      if (failed) throw failed.error;
    }) === "multi-drive");

    // ---- moving videos between drives (GĐ4, bảng O): copy -> read back -> delete the old copy ---------------------
    {
      const eId = set.primary.id;
      const fId = added.id;
      const moveSrc = path.join(root, "src-move");
      fs.mkdirSync(moveSrc, { recursive: true });
      const doneCalls = [];
      const mjobs = makeJobs(() => set, { retireEveryMs: 80, onMoveDriveDone: (job) => doneCalls.push(job.id) });
      // b is on F (moved by hand above): to E through the job
      const bBytes = await readAll((await set.openVideo(bItem.id)).reader);
      set.readers.clear();
      mjobs.enqueueMoveDrive({ ids: [bItem.id], to: eId, titles: { [bItem.id]: "b" } });
      await idle(mjobs);
      let mj = mjobs.list()[0];
      check("move: the job ends done", mj.status === "done" && mj.result.moved === 1 && mj.items[0].st === "done", JSON.stringify(mj.error || mj.items));
      check("move: the item is on E, gone from F", fs.existsSync(path.join(E, "items", bItem.id, "meta.vsm")) && !fs.existsSync(path.join(F, "items", bItem.id)));
      check("move: listed once, on E", (await set.listItems()).filter((i) => i.id === bItem.id).map((i) => i.memberId).join() === eId);
      check("move: plays back the same bytes", (await readAll((await set.openVideo(bItem.id)).reader)).equals(bBytes));
      check("move: no staging left on E", !fs.existsSync(path.join(E, ".tmp", `${bItem.id}.mv`)));
      check("move: onMoveDriveDone heard", doneCalls.length === 1);
      check("move: nothing to do when already there", await errorCode(async () => mjobs.enqueueMoveDrive({ ids: [bItem.id], to: eId })) === "nothing-to-move");

      // two videos E -> F: the job holds the copy lane of both drives
      for (const n of ["m1", "m2"]) fs.writeFileSync(path.join(moveSrc, `${n}.mp4`), crypto.randomBytes(3 * 1024 * 1024));
      mjobs.enqueueImport([{ path: path.join(moveSrc, "m1.mp4"), group: "Chuyển ổ" }, { path: path.join(moveSrc, "m2.mp4"), group: "Chuyển ổ" }], { format: "keep" });
      await idle(mjobs);
      const pair = (await set.listItems()).filter((i) => i.group === "Chuyển ổ");
      check("move: two test videos on E", pair.length === 2 && pair.every((i) => i.memberId === eId));
      set.readers.clear();
      let seenLanes = null;
      const seeLanes = () => { const r = mjobs.list().find((j) => j.type === "move-drive" && j.status === "running"); if (r && !seenLanes) seenLanes = r.lanes; };
      mjobs.on("update", seeLanes);
      mjobs.enqueueMoveDrive({ ids: pair.map((i) => i.id), to: fId, name: "Chuyển ổ" });
      await idle(mjobs);
      mjobs.off("update", seeLanes);
      mj = mjobs.list().find((j) => j.type === "move-drive" && j.name === "Chuyển ổ");
      check("move: holds the copy lanes of both drives", Array.isArray(seenLanes) && seenLanes.includes(`copy:${eId}`) && seenLanes.includes(`copy:${fId}`), JSON.stringify(seenLanes));
      check("move: both videos on F", mj.status === "done" && pair.every((i) => fs.existsSync(path.join(F, "items", i.id)) && !fs.existsSync(path.join(E, "items", i.id))));
      check("move: folder and title kept", (await set.listItems()).filter((i) => i.group === "Chuyển ổ" && i.memberId === fId).length === 2);

      // a video being played: the new copy is used at once, the old one goes when the player lets go
      const [p1, p2] = pair;
      set.o.inUseMs = 60;
      const playing = await set.openVideo(p1.id);
      mjobs.enqueueMoveDrive({ ids: [p1.id], to: eId });
      await idle(mjobs);
      check("move while playing: new copy on E in place", fs.existsSync(path.join(E, "items", p1.id, "meta.vsm")));
      check("move while playing: old copy kept (marked) while it plays", fs.existsSync(path.join(F, "items", p1.id, ".moved-to")));
      check("move while playing: listed once, on E", (await set.listItems()).filter((i) => i.id === p1.id).map((i) => i.memberId).join() === eId);
      await readAll(playing.reader); // closes it
      const gone = await waitFor(() => !fs.existsSync(path.join(F, "items", p1.id)), 3000);
      check("move while playing: old copy deleted after the player let go", gone);

      // a read error on the old drive: that video stays there, the next one still moves
      const realCopy = mjobs._copyTreeTracked.bind(mjobs);
      fs.writeFileSync(path.join(moveSrc, "m3.mp4"), crypto.randomBytes(256 * 1024));
      mjobs.enqueueImport([{ path: path.join(moveSrc, "m3.mp4"), group: "Chuyển ổ", memberId: fId }], { format: "keep" });
      await idle(mjobs);
      const p3 = (await set.listItems()).find((i) => i.title === "m3");
      mjobs._copyTreeTracked = async (job, from, to, spaceDir, it) => {
        if (it.id === p2.id) { const e = new Error("i/o error"); e.code = "EIO"; throw e; }
        return realCopy(job, from, to, spaceDir, it);
      };
      mjobs.enqueueMoveDrive({ ids: [p2.id, p3.id], to: eId, name: "Lỗi đọc" });
      await idle(mjobs);
      mjobs._copyTreeTracked = realCopy;
      mj = mjobs.list().find((j) => j.name === "Lỗi đọc");
      check("move with a read error: job done with a warning", mj.status === "done" && mj.failedCount === 1 && mj.warning && /đọc lỗi/.test(mj.warning.message), JSON.stringify([mj.status, mj.warning, mj.error]));
      check("move with a read error: that video stays on F, readable", fs.existsSync(path.join(F, "items", p2.id, "meta.vsm")) && !fs.existsSync(path.join(F, "items", p2.id, ".moved-to")) && mj.items.find((it) => it.id === p2.id).st === "error");
      check("move with a read error: the other video moved", fs.existsSync(path.join(E, "items", p3.id)) && !fs.existsSync(path.join(F, "items", p3.id)));
      check("move with a read error: no staging left", !fs.existsSync(path.join(E, ".tmp", `${p2.id}.mv`)));

      // stopped half-way: the copy being made goes, the original stays
      fs.writeFileSync(path.join(moveSrc, "m4.mp4"), crypto.randomBytes(24 * 1024 * 1024));
      mjobs.enqueueImport([{ path: path.join(moveSrc, "m4.mp4"), group: "Chuyển ổ", memberId: eId }], { format: "keep" });
      await idle(mjobs);
      const p4 = (await set.listItems()).find((i) => i.title === "m4");
      const [stopId] = mjobs.enqueueMoveDrive({ ids: [p4.id], to: fId, name: "Dừng" });
      await waitFor(() => { const j = mjobs.list().find((x) => x.id === stopId); return j && j.items[0].st === "copy" && j.bytesDone > 0; }, 5000);
      mjobs.cancel(stopId);
      await idle(mjobs);
      mj = mjobs.list().find((j) => j.id === stopId);
      check("stopped move: job cancelled, video waiting again", mj.status === "cancelled" && mj.items[0].st === "wait", JSON.stringify([mj.status, mj.items]));
      check("stopped move: original untouched on E, staging gone on F", fs.existsSync(path.join(E, "items", p4.id, "meta.vsm")) && !fs.existsSync(path.join(E, "items", p4.id, ".moved-to")) && !fs.existsSync(path.join(F, ".tmp", `${p4.id}.mv`)));

      // the queue remembers a move cut off by the quit (vault-ipc asks before going on)
      const [snapId] = mjobs.enqueueMoveDrive({ ids: [p4.id], to: fId, name: "Nhớ" });
      mjobs.pauseAll();
      const snap = mjobs.snapshot().find((d) => d.type === "move-drive");
      check("snapshot keeps a move with its videos still to go", snap && snap.items.length === 1 && snap.items[0].id === p4.id && snap.options.to === fId);
      mjobs.cancel(snapId);
      mjobs.resumeAll();
      await idle(mjobs);

      // app closed between the steps: resolveMoves at the next open
      const fake = (dir, id) => fs.writeFileSync(path.join(dir, "items", id, ".moved-to"), JSON.stringify({ to: fId }));
      // (a) marked on E and complete on F -> E's copy goes
      fs.cpSync(path.join(E, "items", p4.id), path.join(F, "items", p4.id), { recursive: true });
      fake(E, p4.id);
      // (b) marked on E but never landed on F -> mark removed, copy kept
      fake(E, p3.id);
      // (c) a copy staged half-way on F
      fs.mkdirSync(path.join(F, ".tmp", `${p1.id}.mv`), { recursive: true });
      fs.writeFileSync(path.join(F, ".tmp", `${p1.id}.mv`, "video.bin"), crypto.randomBytes(4096));
      await set.cleanupTemp();
      check("recovery: marked old copy removed when the new drive has it", !fs.existsSync(path.join(E, "items", p4.id)) && fs.existsSync(path.join(F, "items", p4.id, "meta.vsm")));
      check("recovery: a move that never landed keeps its copy, mark removed", fs.existsSync(path.join(E, "items", p3.id, "meta.vsm")) && !fs.existsSync(path.join(E, "items", p3.id, ".moved-to")));
      check("recovery: half-copied staging measured and cleaned", set.lastCleanup.movedBytes >= 4096 && !fs.existsSync(path.join(F, ".tmp", `${p1.id}.mv`)));
      check("recovery: every test video listed once", (await set.listItems()).filter((i) => i.group === "Chuyển ổ").length === 4);
      for (const i of (await set.listItems()).filter((x) => x.group === "Chuyển ổ")) await set.deleteItem(i.id);
      set.o.inUseMs = undefined;
    }

    // ---- a drive unplugged / plugged back while the app runs (GĐ4, bảng M) ---------------------------------------
    {
      const fId = added.id;
      const absentSrc = path.join(root, "src-absent");
      fs.mkdirSync(absentSrc, { recursive: true });
      fs.writeFileSync(path.join(absentSrc, "vắng.mp4"), crypto.randomBytes(96 * 1024));
      const aj = makeJobs(() => set);
      aj.enqueueImport([{ path: path.join(absentSrc, "vắng.mp4"), group: "Vắng", memberId: fId }], { format: "keep" });
      await idle(aj);
      const onF = (await set.listItems()).filter((i) => i.memberId === fId);
      check("absent: test video on F", onF.some((i) => i.title === "vắng"));
      check("absent: F's list remembered", set.known.get(fId) && set.known.get(fId).count === onF.length && set.knownDirty);
      const lists = set.knownLists();
      check("absent: kept lists hold titles and folders, no picture data", lists.find((k) => k.id === fId).items.some((i) => i.title === "vắng" && i.group === "Vắng") && lists.every((k) => k.items.every((i) => !("hasThumb" in i) && !("previewSec" in i))));
      const unplugged = `${F}-unplugged`;
      fs.renameSync(F, unplugged);
      let r = await set.refreshPresence();
      check("unplugged: noticed without a restart", r.gone.join() === fId && !r.back.length && !set.members.find((m) => m.id === fId).present, JSON.stringify(r));
      let listed = await set.listItems();
      check("unplugged: its videos not in the readable list", listed.every((i) => i.memberId !== fId));
      const ab = set.absentItems(listed);
      check("unplugged: its videos listed faded from the kept list", ab.length === onF.length && ab.every((i) => i.absent && i.memberId === fId && !i.hasThumb && !i.previewSec) && ab.some((i) => i.title === "vắng"));
      check("unplugged: listing again keeps the old list", set.known.get(fId).count === onF.length);
      check("unplugged: drive count from the kept list", (await set.stats()).members.find((m) => m.id === fId).count === onF.length);
      // a restart with the drive still away: the saved lists (as vault-ipc keeps them) are read back
      set.lock();
      await set.release();
      set = await open({ members: [{ id: fId, dir: F }] });
      await set.acquire();
      await set.prepare();
      set.loadKnown(lists.map((k) => ({ ...k, items: null })));
      check("restart while locked: counts known, no titles", (await set.stats()).members.find((m) => m.id === fId).count === onF.length && set.absentItems([]).length === 0);
      await set.unlockWithPin("1357", device);
      set.loadKnown(JSON.parse(JSON.stringify(lists)));
      listed = await set.listItems();
      check("restart: away videos listed from the saved list", set.absentItems(listed).filter((i) => i.memberId === fId).length === onF.length);
      set.loadKnown(lists.map((k) => ({ ...k, items: null })));
      check("a read without titles does not wipe a readable list", set.absentItems(listed).length === onF.length);
      // the PIN changes while it is away, then it is plugged back in
      await set.changePin("1357", "9753", device);
      fs.renameSync(unplugged, F);
      r = await set.refreshPresence();
      const backE = set.entries.find((e) => e.id === fId);
      check("plugged back: noticed without a restart", r.back.join() === fId && backE.state === "ready", JSON.stringify(r));
      check("plugged back: key shared, newest lock copied", Boolean(backE.vault.mk) && backE.vault.mk.equals(set.mk) && store.sameLock(backE.vault.header, set.header));
      listed = await set.listItems();
      check("plugged back: its videos readable again, nothing faded", onF.every((i) => listed.some((x) => x.id === i.id && x.memberId === fId)) && set.absentItems(listed).length === 0);
      const vid = onF.find((i) => i.title === "vắng");
      check("plugged back: plays", (await readAll((await set.openVideo(vid.id)).reader)).length === 96 * 1024);
      set.readers.clear();
      r = await set.refreshPresence();
      check("nothing changed: nothing reported", !r.back.length && !r.gone.length);
      for (const i of listed.filter((x) => x.group === "Vắng")) await set.deleteItem(i.id);
      await set.changePin("9753", "1357", device);
    }

    // ---- Kiểm tra Kho (GĐ4, bảng N): decrypt again, compare with the sha256 kept at import ----------------------
    {
      const eId = set.primary.id;
      const fId = added.id;
      const chkSrc = path.join(root, "src-check");
      fs.mkdirSync(chkSrc, { recursive: true });
      for (const n of ["c1", "c2", "c3"]) fs.writeFileSync(path.join(chkSrc, `${n}.mp4`), crypto.randomBytes(5 * 1024 * 1024 + 1234));
      const cj = makeJobs(() => set, { playingPollMs: 30 });
      cj.enqueueImport([{ path: path.join(chkSrc, "c1.mp4"), group: "Kiểm tra", memberId: eId }, { path: path.join(chkSrc, "c2.mp4"), group: "Kiểm tra", memberId: fId }, { path: path.join(chkSrc, "c3.mp4"), group: "Kiểm tra", memberId: fId }], { format: "keep" });
      await idle(cj);
      const mine = (await set.listItems()).filter((i) => i.group === "Kiểm tra");
      check("check: three test videos (encrypted)", mine.length === 3 && mine.every((i) => i.encrypted));
      const all = (await set.listItems()).length;
      const doneJobs = [];
      cj.o.onCheckDone = (job) => doneJobs.push(job.id);
      cj.enqueueCheck();
      check("check: one at a time", await errorCode(async () => cj.enqueueCheck()) === "busy");
      check("check: background lane", cj.list().find((j) => j.type === "check").lanes.join() === "bg");
      await idle(cj);
      let cjob = cj.list().filter((j) => j.type === "check").pop();
      let res = cjob.result;
      check("check: every video good", cjob.status === "done" && res && res.good === all && res.problems === 0, JSON.stringify([cjob.status, cjob.error, res && res.good, all, res && res.problems]));
      check("check: onCheckDone heard", doneJobs.length === 1);
      const dE = res.drives.find((d) => d.id === eId);
      const dF = res.drives.find((d) => d.id === fId);
      check("check: per drive counts", dE && dF && dE.count + dF.count === all && !dE.skipped);
      check("check: lock part matches the other drive and this PC", dE.lock && dE.lock.sameAs.length === 1 && dE.lock.local === true && dF.lock.local === true, JSON.stringify([dE.lock, dF.lock]));

      // damage: bytes flipped in the middle of c2, c3's video file gone, a leftover folder on F
      const [c1, c2, c3] = ["c1", "c2", "c3"].map((t) => mine.find((i) => i.title === t));
      const videoOf = (dir, id) => { const d = path.join(dir, "items", id); return fs.readdirSync(d).map((n) => path.join(d, n)).sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0]; };
      const c2file = videoOf(F, c2.id);
      const fd = fs.openSync(c2file, "r+");
      fs.writeSync(fd, crypto.randomBytes(64), 0, 64, Math.floor(fs.statSync(c2file).size / 2));
      fs.closeSync(fd);
      fs.rmSync(videoOf(F, c3.id));
      const orphan = path.join(F, "items", crypto.randomBytes(16).toString("hex"));
      fs.mkdirSync(orphan);
      fs.writeFileSync(path.join(orphan, "video.vsv"), crypto.randomBytes(70000));
      // a video is being watched: the check waits
      set.readers.set(c1.id, { open: 1, at: Date.now() });
      cj.enqueueCheck();
      const waited = await waitFor(() => { const j = cj.list().filter((x) => x.type === "check").pop(); return j && j.note && /đang xem/.test(j.note); }, 5000);
      check("check: waits while a video is watched", waited);
      set.readers.clear();
      await idle(cj);
      cjob = cj.list().filter((j) => j.type === "check").pop();
      res = cjob.result;
      const rF = res.drives.find((d) => d.id === fId);
      const bad = rF.partial.find((p) => p.id === c2.id);
      check("check: damaged video found with its place", bad && !bad.whole && bad.ranges.length === 1 && bad.ranges[0].to >= bad.ranges[0].from && bad.title === "c2", JSON.stringify(rF.partial));
      check("check: missing video file found", rF.missing.length === 1 && rF.missing[0].id === c3.id && rF.missing[0].title === "c3");
      check("check: leftover folder found with its size", rF.orphans.count === 1 && rF.orphans.bytes === 70000 && rF.orphans.names[0] === path.basename(orphan));
      check("check: the rest still good, three problems", res.problems === 3 && res.good === all - 2, JSON.stringify([res.problems, res.good, all]));
      check("check: nothing was changed", fs.existsSync(c2file) && fs.existsSync(orphan) && fs.existsSync(path.join(F, "items", c3.id)));
      // a drive away is skipped
      const fEntry = set.entries.find((e) => e.id === fId);
      const keep = fEntry.vault;
      fEntry.vault = null;
      cj.enqueueCheck();
      await idle(cj);
      res = cj.list().filter((j) => j.type === "check").pop().result;
      fEntry.vault = keep;
      check("check: a drive that is not here is skipped", res.drives.find((d) => d.id === fId).skipped && res.drives.find((d) => d.id === eId).count > 0);
      // "Thay bằng bản gốc" / "Tìm file…": the original goes back in place, a wrong file is refused
      cj.enqueueRepair({ id: c2.id, file: path.join(chkSrc, "c1.mp4"), title: "c2" });
      await idle(cj);
      let rj = cj.list().filter((j) => j.type === "repair").pop();
      check("repair: a file that is not the original is refused", rj.status === "error" && rj.error.code === "not-original", JSON.stringify([rj.status, rj.error]));
      check("repair: copy lane of the drive holding the video", cj._lanesOf(rj).join() === `copy:${fId}`, JSON.stringify(cj._lanesOf(rj)));
      cj.enqueueRepair({ id: c2.id, file: path.join(chkSrc, "c2.mp4"), title: "c2" });
      cj.enqueueRepair({ id: c3.id, file: path.join(chkSrc, "c3.mp4"), title: "c3" });
      await idle(cj);
      const reps = cj.list().filter((j) => j.type === "repair").slice(-2);
      check("repair: damaged and missing videos written again", reps.every((j) => j.status === "done" && j.result && j.result.kept), JSON.stringify(reps.map((j) => [j.status, j.error])));
      check("repair: no temp file left", !fs.readdirSync(path.join(F, "items", c2.id)).some((n) => n.startsWith(".repair-")));
      fs.rmSync(orphan, { recursive: true, force: true });
      cj.enqueueCheck();
      await idle(cj);
      res = cj.list().filter((j) => j.type === "check").pop().result;
      check("repair: the next check finds every video good", res.problems === 0 && res.good === all, JSON.stringify([res.problems, res.good, all]));
      const back = (await set.listItems()).find((i) => i.id === c2.id);
      check("repair: title and folder kept", back && back.title === "c2" && back.group === "Kiểm tra");
      for (const i of (await set.listItems()).filter((x) => x.group === "Kiểm tra")) await set.deleteItem(i.id);
      check("check: test videos removed", !(await set.listItems()).some((x) => x.group === "Kiểm tra"));
    }

    // ---- any drive can be the primary ---------------------------------------------------------------------------
    set.lock();
    await set.release();
    set = await VaultSet.open(F, { members: [], copiesDir, sameDrive: fakeDrive });
    await set.acquire();
    await set.prepare();
    check("F as primary: same Kho id, E found from F's .set/", set.id === store.keyIdOf(JSON.parse(fs.readFileSync(path.join(E, store.HEADER_FILE), "utf8"))) && set.entries.length === 2 && set.entries[1].state === "ready");
    await set.unlockWithRecovery(rec.recoveryCode);
    check("F as primary: every video still listed", (await set.listItems()).length === 3);
  } finally {
    try {
      if (set) {
        set.lock();
        set.releaseSync();
      }
    } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }

  const failed = results.filter((r) => r.startsWith("FAIL"));
  console.log(results.join("\n"));
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
