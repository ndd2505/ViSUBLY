// Tests for subtitles of videos in the Vault ("Kho riêng"): Vault.setSubtitles (add, reorder, remove, plain and
// encrypted, files cleaned up, nothing left half-written), ASS / SSA sidecars at import (stored as SRT) and the real
// ASS -> SRT conversion when vendor/ffmpeg is there. No Electron. Run: node scripts/test-vault-subtitles.js
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const store = require("../src/main/vault-store");
const { VaultJobs } = require("../src/main/vault-jobs");
const encoding = require("../src/main/vault-encode");

const FFMPEG = path.join(__dirname, "..", "vendor", "ffmpeg", "ffmpeg.exe");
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
const device = { id: "device-a", name: "PC-A", secret: crypto.randomBytes(32) };
const srt = (text) => Buffer.from(`1\n00:00:01,000 --> 00:00:02,000\n${text}\n`, "utf8");
const ASS = `[Script Info]
ScriptType: v4.00+

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,{\\b1}Chào buổi sáng{\\b0}\\Nhai dòng
`;

function makeJobs(getVault, extra = {}) {
  return new VaultJobs({
    getVault,
    probe: async () => ({ duration: 12.5, width: 1280, height: 720, videoCodec: "h264" }),
    makeThumb: async () => Buffer.from("fake-jpeg-bytes"),
    trash: async (file) => fs.rmSync(file, { force: true }),
    freeSpace: async () => ({ free: 500 * 1024 ** 3, total: 1000 * 1024 ** 3 }),
    reserveBytes: 0,
    ...extra
  });
}
const idle = (jobs) => (jobs.isActive() ? new Promise((resolve) => jobs.once("idle", resolve)) : Promise.resolve());
const texts = async (vault, id) => {
  const meta = (await vault.listItems()).find((it) => it.id === id);
  const out = [];
  for (const sub of meta.subtitles) out.push((await vault.readSubtitle(id, sub.index)).buffer.toString("utf8"));
  return out;
};

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-vault-subs-"));
  const src = path.join(root, "source");
  fs.mkdirSync(src);
  try {
    const vault = await store.Vault.create(path.join(root, "vault"));
    // An ASS sidecar at import: turned into SRT by the encoder adapter (faked here: the real one is checked below).
    const converted = [];
    const jobs = makeJobs(() => vault, {
      encoder: {
        pick: async () => null,
        extractSubtitles: async () => [],
        convertSubtitle: async ({ buffer, format }) => {
          converted.push(format);
          return buffer.includes("Chào") ? srt("Chào buổi sáng") : null;
        }
      }
    });
    const video = path.join(src, "Phim.mp4");
    fs.writeFileSync(video, crypto.randomBytes(256 * 1024));
    fs.writeFileSync(path.join(src, "Phim.ass"), ASS);
    fs.writeFileSync(path.join(src, "Phim.broken.ssa"), "not a subtitle");
    jobs.enqueueImport([{ path: video, subtitles: [path.join(src, "Phim.ass"), path.join(src, "Phim.broken.ssa")] }], { deleteOriginal: false });
    await idle(jobs);
    let [item] = await vault.listItems();
    check("import: ASS sidecar stored as SRT", item && item.subtitles.length === 1 && item.subtitles[0].name === "Phim.srt" && item.subtitles[0].ext === ".srt", JSON.stringify(item && item.subtitles));
    check("import: both ASS / SSA went through the converter, a failed one is skipped", converted.join(",") === "ass,ssa");
    check("import: converted text reads back", (await texts(vault, item.id))[0].includes("Chào buổi sáng"));
    const dir = vault.itemDir(item.id);

    // --- plain vault: add, reorder, remove ---------------------------------------------------------------------
    item = await vault.setSubtitles(item.id, [{ keep: 0 }, { buffer: srt("Tiếng Anh"), name: "Phim.en.srt", ext: ".srt" }, { buffer: Buffer.from("WEBVTT\n\n00:01.000 --> 00:02.000\nPháp\n"), name: "Phim.fr.vtt", ext: ".vtt" }]);
    check("plain: two added after the kept one", item.subtitles.map((s) => s.name).join("|") === "Phim.srt|Phim.en.srt|Phim.fr.vtt");
    check("plain: readable file names", ["Phim.srt", "Phim.2.srt", "Phim.3.vtt"].every((f) => fs.existsSync(path.join(dir, f))), fs.readdirSync(dir).join(","));
    let t = await texts(vault, item.id);
    check("plain: each reads back in its place", t[0].includes("Chào") && t[1].includes("Tiếng Anh") && t[2].includes("Pháp"));
    item = await vault.setSubtitles(item.id, [{ keep: 2 }, { keep: 0 }, { keep: 1 }]);
    t = await texts(vault, item.id);
    check("plain: reorder (the first is the default)", item.subtitles[0].name === "Phim.fr.vtt" && t[0].includes("Pháp") && t[1].includes("Chào") && t[2].includes("Tiếng Anh"));
    item = await vault.setSubtitles(item.id, [{ keep: 0 }, { keep: 2 }]);
    t = await texts(vault, item.id);
    const subFiles = (d) => fs.readdirSync(d).filter((f) => /\.(srt|vtt|vsb)$/.test(f) && !/^thumb|^preview/.test(f)).sort();
    check("plain: remove keeps the others", item.subtitles.length === 2 && t[0].includes("Pháp") && t[1].includes("Tiếng Anh"));
    check("plain: no file left behind", subFiles(dir).length === 2, subFiles(dir).join(","));

    // --- refusals and no half-written state ---------------------------------------------------------------------
    const before = JSON.stringify((await vault.listItems())[0].subtitles);
    const filesBefore = subFiles(dir).join(",");
    check("refused: unknown type", (await errorCode(() => vault.setSubtitles(item.id, [{ buffer: srt("x"), name: "a.ass", ext: ".ass" }]))) === "bad-subtitle");
    check("refused: empty", (await errorCode(() => vault.setSubtitles(item.id, [{ buffer: Buffer.alloc(0), name: "a.srt", ext: ".srt" }]))) === "bad-subtitle");
    check("refused: over 20 MB", (await errorCode(() => vault.setSubtitles(item.id, [{ buffer: Buffer.alloc(20 * 1024 * 1024 + 1, 65), name: "a.srt", ext: ".srt" }]))) === "too-large");
    check("refused: more than 12", (await errorCode(() => vault.setSubtitles(item.id, Array.from({ length: 13 }, (_v, i) => ({ buffer: srt(`s${i}`), name: `s${i}.srt`, ext: ".srt" }))))) === "too-many");
    check("refused: a kept index that does not exist", (await errorCode(() => vault.setSubtitles(item.id, [{ keep: 0 }, { keep: 9 }]))) === "no-subtitle");
    check("refused: a bad entry after a good new one writes nothing", (await errorCode(() => vault.setSubtitles(item.id, [{ keep: 0 }, { buffer: srt("mới"), name: "b.srt", ext: ".srt" }, { buffer: srt("x"), name: "c.txt", ext: ".txt" }]))) === "bad-subtitle"
      && JSON.stringify((await vault.listItems())[0].subtitles) === before && subFiles(dir).join(",") === filesBefore, subFiles(dir).join(","));
    item = await vault.setSubtitles(item.id, []);
    check("plain: remove all", item.subtitles.length === 0 && subFiles(dir).length === 0, subFiles(dir).join(","));

    // --- encrypted vault ----------------------------------------------------------------------------------------
    item = await vault.setSubtitles(item.id, [{ buffer: srt("Một"), name: "Phim.vi.srt", ext: ".srt" }, { buffer: srt("Hai"), name: "Phim.en.srt", ext: ".srt" }]);
    await vault.enableLock("2468", device);
    jobs.enqueueEncryptAll();
    await idle(jobs);
    [item] = await vault.listItems();
    const encDir = vault.itemDir(item.id);
    check("encrypted: subtitles survive encrypt-all", item.encrypted && (await texts(vault, item.id)).join("|").includes("Một"));
    item = await vault.setSubtitles(item.id, [{ keep: 1 }, { keep: 0 }, { buffer: srt("Ba"), name: "Phim.fr.srt", ext: ".srt" }]);
    t = await texts(vault, item.id);
    check("encrypted: reorder + add read back (each file bound to its new place)", t[0].includes("Hai") && t[1].includes("Một") && t[2].includes("Ba"), t.join("|"));
    const encFiles = fs.readdirSync(encDir).filter((f) => f.startsWith("sub-"));
    check("encrypted: no readable names, nothing in clear", encFiles.length === 3 && encFiles.every((f) => f.endsWith(".vsb"))
      && encFiles.every((f) => !fs.readFileSync(path.join(encDir, f)).includes(Buffer.from("Hai"))), encFiles.join(","));
    item = await vault.setSubtitles(item.id, [{ keep: 2 }]);
    t = await texts(vault, item.id);
    check("encrypted: remove, the moved one still reads", item.subtitles.length === 1 && t[0].includes("Ba") && fs.readdirSync(encDir).filter((f) => f.startsWith("sub-")).length === 1);
    vault.lock();
    check("encrypted: refused while locked", (await errorCode(() => vault.setSubtitles(item.id, [{ keep: 0 }]))) === "locked");
    await vault.unlockWithPin("2468", device);
    check("encrypted: unlocked again, the subtitle is still there", (await texts(vault, item.id))[0].includes("Ba"));

    // --- real ASS -> SRT ---------------------------------------------------------------------------------------
    if (fs.existsSync(FFMPEG)) {
      const out = await encoding.convertTextSubtitle({ ffmpegPath: FFMPEG, text: ASS, format: "ass" });
      const text = out ? out.toString("utf8") : "";
      check("ffmpeg: ASS -> SRT keeps the words and timing", /00:00:01,000 --> 00:00:03,500/.test(text) && text.includes("Chào buổi sáng") && text.includes("hai dòng"), text);
      check("ffmpeg: SSA name works too", Boolean(await encoding.convertTextSubtitle({ ffmpegPath: FFMPEG, text: ASS, format: "ssa" })));
      check("ffmpeg: junk -> null", (await encoding.convertTextSubtitle({ ffmpegPath: FFMPEG, text: "not a subtitle", format: "ass" })) === null);
    } else {
      check("ffmpeg: skipped (no vendor/ffmpeg)", true);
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
