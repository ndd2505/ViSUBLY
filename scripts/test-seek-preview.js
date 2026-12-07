// Seek bar pictures kept for files on this PC (src/main/seek-preview.js): format check, cache key, cloud files.
// Run: node scripts/test-seek-preview.js
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createSeekPreviewStore, looksValid, cacheKey } = require("../src/main/seek-preview");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${detail ? "  (" + detail + ")" : ""}`);

function vsp(sizes, { v = 1 } = {}) {
  const head = Buffer.from(JSON.stringify({ v, step: 5, count: sizes.length, duration: sizes.length * 5, w: 240, h: 135, sizes }));
  const len = Buffer.alloc(4);
  len.writeUInt32LE(head.length, 0);
  return Buffer.concat([Buffer.from("VSP1", "latin1"), len, head, ...sizes.map((n) => Buffer.alloc(n, 7))]);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-seek-preview-"));
  try {
    const good = vsp([10, 0, 12]);
    check("well-formed file accepted", looksValid(good));
    check("wrong magic refused", !looksValid(Buffer.concat([Buffer.from("XXXX"), good.subarray(4)])));
    check("truncated refused", !looksValid(good.subarray(0, good.length - 1)));
    check("extra bytes refused", !looksValid(Buffer.concat([good, Buffer.alloc(1)])));
    check("other version refused", !looksValid(vsp([4], { v: 2 })));
    const negHead = Buffer.from(JSON.stringify({ v: 1, sizes: [-1, 1] }));
    const negLen = Buffer.alloc(4);
    negLen.writeUInt32LE(negHead.length, 0);
    check("negative / broken sizes refused", !looksValid(Buffer.concat([Buffer.from("VSP1", "latin1"), negLen, negHead])) &&!looksValid(Buffer.from("VSP1\u0002\u0000\u0000\u0000{]", "latin1")));

    const video = path.join(tmp, "Phim.mp4");
    fs.writeFileSync(video, Buffer.alloc(1000, 1));
    const store = createSeekPreviewStore({ dir: path.join(tmp, "cache"), platform: "win32", readAttrs: async () => 0 });
    let r = await store.open(video);
    check("first open: no pictures yet", r.ok && !r.cloud && r.data === null);
    check("save refuses junk", (await store.save(video, Buffer.from("hello"))).ok === false);
    check("save refuses a relative path", (await store.save("Phim.mp4", good)).ok === false);
    check("save keeps a whole file", (await store.save(video, new Uint8Array(good))).ok === true);
    r = await store.open(video);
    check("next open gives them back", r.data && Buffer.compare(r.data, good) === 0);
    const k1 = cacheKey(video, fs.statSync(video));
    fs.writeFileSync(video, Buffer.alloc(2000, 1));
    check("changed file -> new key", cacheKey(video, fs.statSync(video)) !== k1);
    r = await store.open(video);
    check("changed file: old pictures not used", r.ok && r.data === null);
    check("missing file", (await store.open(path.join(tmp, "none.mp4"))).ok === false);

    // a damaged cache file is dropped, not handed over
    await store.save(video, good);
    const file = path.join(tmp, "cache", `${cacheKey(video, fs.statSync(video))}.vsp`);
    fs.writeFileSync(file, Buffer.from("VSP1broken"));
    r = await store.open(video);
    check("damaged cache file dropped", r.ok && r.data === null && !fs.existsSync(file));

    // cloud placeholders: only files under a cloud folder are asked about; offline/recall bits = not on this PC
    const asked = [];
    const cloudDir = path.join(tmp, "iCloudDrive", "Phim");
    fs.mkdirSync(cloudDir, { recursive: true });
    const placeholder = path.join(cloudDir, "Tap 1.mp4");
    const local = path.join(cloudDir, "Tap 2.mp4");
    fs.writeFileSync(placeholder, Buffer.alloc(10));
    fs.writeFileSync(local, Buffer.alloc(10));
    const cloudStore = createSeekPreviewStore({
      dir: path.join(tmp, "cache2"), platform: "win32",
      readAttrs: async (p) => { asked.push(p); return p === placeholder ? 0x400000 | 0x20 : 0x20; }
    });
    r = await cloudStore.open(placeholder);
    check("iCloud placeholder: cloud, no pictures", r.ok && r.cloud === true && r.data === null);
    check("…and nothing saved for it", (await cloudStore.save(placeholder, good)).ok === false);
    check("iCloud file already on this PC: normal", (await cloudStore.open(local)).cloud === false);
    await cloudStore.open(video);
    check("files outside cloud folders are not asked about", !asked.includes(video));
    const before = asked.length;
    await cloudStore.open(placeholder);
    check("answer remembered for a minute", asked.length === before);
    const odStore = createSeekPreviewStore({ dir: path.join(tmp, "cache3"), platform: "win32", readAttrs: async () => 0x1000 });
    const od = path.join(tmp, "OneDrive - Cty", "a.mp4");
    fs.mkdirSync(path.dirname(od), { recursive: true });
    fs.writeFileSync(od, Buffer.alloc(10));
    check("OneDrive offline file: cloud", (await odStore.open(od)).cloud === true);
    const unsure = createSeekPreviewStore({ dir: path.join(tmp, "cache6"), platform: "win32", readAttrs: async () => null });
    check("cloud folder, attributes unknown: no pictures (safe side)", (await unsure.open(local)).cloud === true);
    check("other systems: never asked", (await createSeekPreviewStore({ dir: path.join(tmp, "c4"), platform: "darwin", readAttrs: async () => { throw new Error("asked"); } }).open(placeholder)).cloud === false);

    // the cache stays under its size: oldest used go first
    const small = createSeekPreviewStore({ dir: path.join(tmp, "cache5"), platform: "win32", readAttrs: async () => 0, maxTotal: good.length * 2 + 10 });
    const vids = [0, 1, 2].map((i) => { const p = path.join(tmp, `v${i}.mp4`); fs.writeFileSync(p, Buffer.alloc(100 + i)); return p; });
    for (const p of vids) {
      await small.save(p, good);
      await new Promise((res) => setTimeout(res, 30));
    }
    const kept = await Promise.all(vids.map(async (p) => Boolean((await small.open(p)).data)));
    check("over the size: the oldest is dropped", kept.join(",") === "false,true,true", kept.join(","));
  } catch (error) {
    check("no crash", false, error.stack.split("\n").slice(0, 3).join(" | "));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(results.join("\n"));
  const failed = results.filter((x) => x.startsWith("FAIL")).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
