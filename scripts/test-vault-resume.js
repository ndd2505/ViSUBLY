// "Nén tiếp" (R1–R4, 14/12): a vault encode cut off by a quit goes on where it stopped after the next start.
// Part 1 (no GPU): the cut finder on fragmented MP4 cut anywhere, half-written encrypted files.
// Part 2 (NVENC, outside the Claude Code sandbox): the real vault-ipc.js wiring (fake Electron) imports with HEVC,
// the app quits mid-encode (Kho with a PIN at ~30 %, without at ~80 % and then again during the continued run),
// the next start skips the analysis, continues, and the result matches an encode that never stopped.
// Run: node scripts/test-vault-resume.js   (part 2 is skipped without hevc_nvenc)
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const vc = require("../src/main/vault-crypto");
const vr = require("../src/main/vault-resume");
const enc = require("../src/main/vault-encode");
const { setupVault, VAULT_SETTING_DEFAULTS } = require("../src/main/vault-ipc");

const ROOT = path.join(__dirname, "..");
const FFMPEG = path.join(ROOT, "vendor", "ffmpeg", "ffmpeg.exe");
const FFPROBE = path.join(ROOT, "vendor", "ffmpeg", "ffprobe.exe");
const results = [];
const check = (name, ok, detail = "") => {
  const line = `${ok ? "ok  " : "FAIL"} - ${name}${ok || !detail ? "" : "  (" + String(detail).slice(0, 300) + ")"}`;
  results.push(line);
  console.log(line);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ff(args) {
  const r = spawnSync(FFMPEG, ["-hide_banner", "-v", "error", "-y", ...args], { maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${String(r.stderr).slice(-400)}`);
}

function packets(file, sel) {
  const r = spawnSync(FFPROBE, ["-v", "error", "-select_streams", sel, "-show_entries", "packet=pts_time,dts_time", "-of", "csv=p=0", file], { maxBuffer: 256 * 1024 * 1024 });
  return String(r.stdout).trim().split(/\r?\n/).filter(Boolean);
}

/** Same packets, times within one tick of the stream clock (the muxer rounds its shift up when it moves streams). */
function samePackets(a, b) {
  if (a.length !== b.length) return { ok: false, why: `${a.length} vs ${b.length} packets` };
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i].split(",").map(Number);
    const y = b[i].split(",").map(Number);
    if (x.some((v, k) => Math.abs(v - y[k]) > 0.0001)) return { ok: false, why: `packet ${i}: ${a[i]} vs ${b[i]}` };
  }
  return { ok: true };
}

async function cutOfBuffer(buf) {
  return vr.fmp4Cut(async (pos, len) => buf.subarray(pos, Math.min(buf.length, pos + len)), buf.length);
}

// Every encode the Kho starts (vault-ipc calls this module's encode at run time): sleep-keep breaks one.
const encodeRuns = [];
const realEncode = enc.encode;
enc.encode = (o) => {
  const run = realEncode(o);
  encodeRuns.push(run);
  return run;
};

// Notifications the Kho showed (the sleep case: "Kho riêng đã khoá khi máy ngủ").
const shownNotes = [];
class FakeNote {
  static isSupported() { return true; }
  constructor(o) { this.o = o; }
  on() {}
  show() { shownNotes.push(this.o); }
}

function harness(tmp, settingsRef, logs) {
  const handlers = new Map();
  const ctx = {
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    dialog: {}, shell: {}, powerSaveBlocker: { start: () => 1, stop: () => {} }, Notification: FakeNote,
    safeStorage: { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from("x" + s), decryptString: (b) => b.toString().slice(1) },
    userDataDir: path.join(tmp, "userdata"),
    ffmpegPath: FFMPEG,
    ffprobePath: FFPROBE,
    getMainWindow: () => null,
    getSettings: () => settingsRef.value,
    saveSettings: async (partial) => { settingsRef.value = { ...settingsRef.value, ...partial }; return settingsRef.value; },
    sendToRenderer: () => {},
    log: (level, message) => logs.push(`${level} ${message}`)
  };
  const v = setupVault(ctx);
  const call = async (channel, arg) => handlers.get(channel)({}, arg);
  return { v, call };
}

async function until(test, ms = 60000, every = 100) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (await test()) return true;
    await sleep(every);
  }
  return false;
}

async function quit(h) {
  // As main.js does it: the close dialog stops the jobs (the queue is kept first), then will-quit shuts the vault.
  await h.v.stopForQuit();
  try { h.v.shutdown(); } catch {}
  try { h.v.remote.stop(); } catch {}
}

function resumeFiles(dir) {
  try {
    return fs.readdirSync(path.join(dir, ".resume"));
  } catch {
    return [];
  }
}

async function part1(tmp) {
  // A 40 s fragmented MP4 like vault-encode writes (libx264 here: the cut finder only reads boxes).
  const src = path.join(tmp, "p1.mp4");
  ff(["-f", "lavfi", "-i", "testsrc2=d=40:s=320x180:r=25", "-f", "lavfi", "-i", "sine=f=440:d=40", "-c:v", "libx264", "-preset", "ultrafast", "-g", "50", "-bf", "2",
    "-c:a", "aac", "-movflags", "+frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", src]);
  const full = fs.readFileSync(src);
  const whole = await cutOfBuffer(full);
  check("cut finder: whole file -> the last key frame", whole && whole.k > 37 && whole.k < 40 && whole.fragments >= 18, JSON.stringify(whole));
  check("cut finder: first and second picture, sound packets", whole && whole.firstPts >= 0 && whole.secondPts > whole.firstPts && Array.isArray(whole.soundTimes) && whole.soundTimes.length >= 3, JSON.stringify(whole));
  // Cut anywhere: never throws, the cut is a moof at or before the end, k grows with the size, nothing under 10 s.
  let ok = true;
  let lastK = 0;
  let detail = "";
  for (let n = 0; n <= 60; n += 1) {
    const size = Math.floor((full.length * n) / 60);
    const cut = await cutOfBuffer(full.subarray(0, size));
    if (cut) {
      const atMoof = full.toString("latin1", cut.byte + 4, cut.byte + 8) === "moof";
      if (!atMoof || cut.byte > size || cut.k + 1e-9 < lastK || cut.k - cut.firstPts < vr.MIN_KEEP_SEC) {
        ok = false;
        detail = `size ${size}: ${JSON.stringify(cut)}`;
      }
      lastK = cut.k;
    }
  }
  check("cut finder: cut at 61 places, always a whole moof, never past the end, moving forward", ok, detail);
  check("cut finder: under 10 s done -> start again", (await cutOfBuffer(full.subarray(0, Math.floor(full.length * 0.15)))) === null);
  check("cut finder: not an MP4 -> null", (await cutOfBuffer(crypto.randomBytes(200000))) === null);

  // Half-written encrypted output: written in pieces, the writer stopped as the app quits (abort keep).
  const key = vc.randomKey();
  const vsv = path.join(tmp, "p1.vsv");
  const writer = await vc.EncryptedFileWriter.create(vsv, key);
  const stopAt = Math.floor(full.length * 0.6);
  for (let pos = 0; pos < stopAt; pos += 70001) await writer.write(full.subarray(pos, Math.min(stopAt, pos + 70001)));
  await writer.abort({ keep: true });
  check("writer abort keep leaves the file", fs.existsSync(vsv));
  const p = await vr.openPartial(vsv, key);
  const plain = await p.readAt(0, p.size);
  check("partial reader: whole chunks only, the exact bytes", p.size > stopAt - 70 * 1024 && p.size <= stopAt && plain.equals(full.subarray(0, p.size)), `${p.size} of ${stopAt}`);
  const cutEnc = await vr.fmp4Cut((pos, len) => p.readAt(pos, len), p.size);
  const cutPlain = await cutOfBuffer(full.subarray(0, p.size));
  check("partial reader: same cut as the plain bytes", cutEnc && cutPlain && cutEnc.byte === cutPlain.byte && cutEnc.k === cutPlain.k, `${JSON.stringify(cutEnc)} vs ${JSON.stringify(cutPlain)}`);
  const chunks = [];
  for await (const c of p.chunks(0, cutEnc.byte - 1)) chunks.push(c);
  check("partial reader: chunks() up to the cut", Buffer.concat(chunks).equals(full.subarray(0, cutEnc.byte)));
  await p.close();
  let wrongKey = null;
  try {
    const q = await vr.openPartial(vsv, vc.randomKey());
    try { await q.readAt(0, 100); } finally { await q.close(); }
  } catch (error) {
    wrongKey = error;
  }
  check("partial reader: another key does not read", Boolean(wrongKey));
  // A finished file (the job stopped after the encode, before the commit) reads as a whole file.
  const vsv2 = path.join(tmp, "p1-done.vsv");
  const w2 = await vc.EncryptedFileWriter.create(vsv2, key);
  await w2.write(full);
  await w2.finish();
  const p2 = await vr.openPartial(vsv2, key);
  check("partial reader: a finished file reads whole", p2.size === full.length && (await vr.fmp4Cut((pos, len) => p2.readAt(pos, len), p2.size)).k === whole.k);
  await p2.close();
  vc.wipe(key);
}

/** One import of src into a fresh Kho; quits when the encode passes `stops` (fractions), continuing each time. */
/**
 * mode "sleep": instead of a quit, Windows goes to sleep with "Máy ngủ vẫn chạy tiếp" off (powerMonitor suspend: the
 * Kho locks for good) and the PIN is given again: the encode must go on from where it was, not from the start (15/12).
 * mode "sleep-keep" (the default since 16/12): the sleep locks only the screens; after the wake the GPU encoder fails
 * once (as a reset device can) and the job goes on from its part by itself, without the PIN or a notification.
 */
async function scenario(tmp, { name, pin, stops, src, duration, mode = "quit" }) {
  const logs = [];
  const settingsRef = { value: { ...VAULT_SETTING_DEFAULTS, vaultDir: path.join(tmp, `Kho-${name}`), notifyOnComplete: false, vaultPreview: false, vaultEmbedCover: false, vaultSleepKeepsWork: mode !== "sleep" } };
  const queueFile = path.join(tmp, "userdata", "vault-queue.json");
  let h = harness(tmp, settingsRef, logs);
  const out = { logs };
  const power = {};
  try {
    await h.v.start({ protocol: { handle: () => {} }, powerMonitor: { on: (event, fn) => { power[event] = fn; } } });
    let r = await h.call("vault:setFolder", { dir: settingsRef.value.vaultDir, mode: "create" });
    if (!r.ok) r = await h.call("vault:setFolder", settingsRef.value.vaultDir);
    if (pin) {
      r = await h.call("vault:enableLock", { pin, encryptExisting: false });
      check(`${name}: Kho with a PIN`, r.ok, JSON.stringify(r));
    }
    r = await h.call("vault:import", { files: [{ path: src, group: "" }], format: "hevc", quality: "visual" });
    check(`${name}: import queued`, r.ok, JSON.stringify(r));
    const job = async () => ((await h.call("vault:jobs")).jobs || []).find((j) => j.type === "import");
    let lastAt = 0;
    for (const [i, stop] of stops.entries()) {
      const reached = await until(async () => {
        const j = await job();
        return j && j.stage === "encode" && j.encode && j.encode.outTimeSec > duration * stop;
      }, 600000, 50);
      const before = await job();
      check(`${name}: run ${i + 1} reaches ${Math.round(stop * 100)} %`, reached, JSON.stringify(before && [before.status, before.stage, before.error]));
      if (i > 0) {
        check(`${name}: run ${i + 1} skipped the analysis`, before.encode.kept === true, JSON.stringify(before.encode));
        check(`${name}: run ${i + 1} continued after the last stop`, before.encode.resumedAt > lastAt - 8, `${before.encode.resumedAt} vs ${lastAt}`);
      }
      lastAt = before.encode.outTimeSec;
      if (mode === "sleep-keep") {
        shownNotes.length = 0;
        power.suspend();
        await sleep(1500);
        const st = (await h.call("vault:getState")).state;
        const jj = await job();
        check(`${name}: sleep ${i + 1}: the Kho screens lock`, st.locked === true, JSON.stringify(st.locked));
        check(`${name}: sleep ${i + 1}: the job keeps running behind the lock`, jj && jj.status === "running" && st.backgroundJobs === 1, JSON.stringify([jj && jj.status, st.backgroundJobs]));
        check(`${name}: sleep ${i + 1}: the videos need the PIN`, (await h.call("vault:list")).ok === false);
        power.resume();
        // The GPU encoder fails right after the wake: the job must go on from its part (vault-jobs onWake).
        const run = encodeRuns[encodeRuns.length - 1];
        check(`${name}: wake ${i + 1}: an encode is running to break`, Boolean(run));
        if (run) run.kill();
        await sleep(5000);
        check(`${name}: wake ${i + 1}: no notification (nothing waits for the PIN)`, shownNotes.length === 0, JSON.stringify(shownNotes));
        continue;
      }
      if (mode === "sleep") {
        power.suspend();
        const waiting = await until(async () => { const j = await job(); return j && j.status === "waiting-unlock"; }, 30000);
        check(`${name}: sleep ${i + 1}: the job waits for the PIN`, waiting, JSON.stringify(await job()));
        const kept = resumeFiles(settingsRef.value.vaultDir);
        check(`${name}: sleep ${i + 1} keeps the half-written encode`, kept.length >= 1 && kept.every((f) => /^[0-9a-f]{32}\.vsv$/.test(f)), kept.join(","));
        check(`${name}: sleep ${i + 1}: the Kho is locked`, (await h.call("vault:getState")).state.locked === true);
        shownNotes.length = 0;
        power.resume();
        await sleep(5000);
        const note = shownNotes[0];
        check(`${name}: wake ${i + 1}: one notification asks for the PIN, no title in it`, shownNotes.length === 1 && /nhập PIN để chạy tiếp 1 việc/.test(note.body) && !JSON.stringify(note).includes("Phim nén tiếp"), JSON.stringify(shownNotes));
        r = await h.call("vault:unlock", { pin });
        check(`${name}: unlock after the sleep`, r.ok, JSON.stringify(r));
        continue;
      }
      await quit(h);
      const kept = fs.readdirSync(path.join(settingsRef.value.vaultDir, ".resume"));
      check(`${name}: quit ${i + 1} keeps the half-written encode`, kept.length >= 1 && kept.every((f) => /^[0-9a-f]{32}\.(vsv|mp4)$/.test(f)), kept.join(","));
      const raw = fs.readFileSync(queueFile, "utf8");
      if (pin) check(`${name}: kept queue sealed: no path or key readable`, JSON.parse(raw).sealed && !raw.includes(".resume") && !/[0-9a-f]{64}/.test(raw));
      // The next start.
      h = harness(tmp, settingsRef, logs);
      await h.v.start({ protocol: { handle: () => {} }, powerMonitor: { on: () => {} } });
      if (pin) {
        r = await h.call("vault:unlock", { pin });
        check(`${name}: unlock`, r.ok, JSON.stringify(r));
      }
      const back = await until(async () => Boolean(await job()), 15000);
      const st = (await h.call("vault:getState")).state;
      check(`${name}: restart ${i + 1}: the job is back`, back);
      check(`${name}: restart ${i + 1}: banner says it continues`, st.restoredQueue && (st.restoredQueue.continued || []).length === 1 && !(st.restoredQueue.restarted || []).length, JSON.stringify(st.restoredQueue));
      const j = await job();
      check(`${name}: restart ${i + 1}: card says from where`, j && j.resume && j.resume.of > 0, JSON.stringify(j && j.resume));
    }
    const finished = await until(async () => {
      const j = await job();
      return j && (j.status === "done" || j.status === "error");
    }, 600000, 200);
    const j = await job();
    check(`${name}: the continued job ends`, finished && j.status === "done", JSON.stringify(j && [j.status, j.error]));
    if (mode === "sleep-keep") {
      check(`${name}: done behind the lock, without the PIN`, (await h.call("vault:getState")).state.locked === true);
      check(`${name}: main.log: the encoder failure after the wake continued from the kept part`, logs.some((l) => /failed right after the PC woke up, continuing from the kept part/.test(l)), logs.filter((l) => /woke|sleep/i.test(l)).join(" | "));
      const wiped = await until(async () => logs.some((l) => /keys leave memory/.test(l)), 15000);
      check(`${name}: the keys leave memory once the work is done`, wiped);
      r = await h.call("vault:unlock", { pin });
      check(`${name}: unlock to take the video out`, r.ok, JSON.stringify(r));
    }
    check(`${name}: it continued (not from the start)`, j && j.encode && j.encode.resumedAt > lastAt - 8 && j.encode.kept === true, JSON.stringify(j && j.encode));
    check(`${name}: the .resume folder is cleaned`, resumeFiles(settingsRef.value.vaultDir).length === 0, resumeFiles(settingsRef.value.vaultDir).join(","));
    out.q = j && j.encode && j.encode.q;
    out.profile = (j && j.encode && j.encode.profile) || "";
    // The video back out of the Kho, to compare.
    const dest = path.join(tmp, `out-${name}`);
    fs.mkdirSync(dest, { recursive: true });
    const list = await h.call("vault:list");
    const item = list.items && list.items[0];
    r = await h.call("vault:export", { ids: [item.id], destDir: dest, pin }); // 1.11: out of a Kho with a PIN asks it
    await until(async () => ((await h.call("vault:jobs")).jobs || []).some((x) => x.type === "export" && x.status === "done"), 60000);
    out.file = fs.readdirSync(dest).filter((f) => f.endsWith(".mp4")).map((f) => path.join(dest, f))[0];
    check(`${name}: exported`, Boolean(out.file), JSON.stringify(r));
  } catch (error) {
    check(`${name}: no crash`, false, error.stack.split("\n").slice(0, 3).join(" | "));
  } finally {
    await quit(h).catch(() => {});
  }
  return out;
}

async function part2(tmp) {
  const encoders = await enc.detectEncoders(FFMPEG);
  if (!encoders.hevc || encoders.hevc.name !== "hevc_nvenc") {
    console.log("part 2 skipped: no hevc_nvenc here (run outside the sandbox on a PC with an NVIDIA card)");
    return;
  }
  fs.mkdirSync(path.join(tmp, "userdata"), { recursive: true });
  const duration = 150;
  // A source whose picture starts 0.4 s after its sound (as many downloads do), long enough to quit mid-encode.
  const raw = path.join(tmp, "raw.mkv");
  ff(["-f", "lavfi", "-i", `testsrc2=d=${duration}:s=1280x720:r=30000/1001`, "-f", "lavfi", "-i", `sine=f=440:d=${duration + 0.4}:sample_rate=48000`,
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-c:a", "aac", raw]);
  const src = path.join(tmp, "Phim nén tiếp.mp4");
  ff(["-itsoffset", "0.4", "-i", raw, "-i", raw, "-map", "0:v", "-map", "1:a", "-c", "copy", src]);

  const scenarios = [{ name: "pin-30", pin: "2468", stops: [0.3] }, { name: "plain-80-90", pin: "", stops: [0.8, 0.9] }, { name: "pin-sleep-40", pin: "1357", stops: [0.4], mode: "sleep" },
    { name: "pin-sleep-keep-50", pin: "8642", stops: [0.5], mode: "sleep-keep" }];
  // RESUME_ONLY=plain-80-90 runs one of them.
  for (const sc of scenarios.filter((x) => !process.env.RESUME_ONLY || x.name === process.env.RESUME_ONLY)) {
    const out = await scenario(tmp, { ...sc, src, duration });
    if (!out.file || !out.q) continue;
    // What an encode that never stopped gives with the same settings.
    const probeRaw = JSON.parse(spawnSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,avg_frame_rate,pix_fmt,width,height,channels", "-of", "json", src]).stdout);
    const v = probeRaw.streams.find((s) => s.codec_type === "video");
    const [a, b] = v.avg_frame_rate.split("/").map(Number);
    const probe = { duration: Number(probeRaw.format.duration), fps: a / b, pixFmt: v.pix_fmt, width: v.width, height: v.height, videoCodec: v.codec_name,
      audio: probeRaw.streams.filter((s) => s.codec_type === "audio").map((s) => ({ codec: s.codec_name, channels: s.channels })) };
    const ref = path.join(tmp, `ref-${sc.name}.mp4`);
    const run = enc.encode({ ffmpegPath: FFMPEG, src, probe, encoder: "hevc_nvenc", q: out.q, tenBitOk: encoders.hevc.tenBit, profile: out.profile, onProgress() {} });
    const fd = fs.openSync(ref, "w");
    for await (const piece of run.stream) fs.writeSync(fd, piece);
    fs.closeSync(fd);
    await run.wait();
    const sv = samePackets(packets(ref, "v:0"), packets(out.file, "v:0"));
    const sa = samePackets(packets(ref, "a:0"), packets(out.file, "a:0"));
    check(`${sc.name}: picture timing = an encode that never stopped`, sv.ok, sv.why);
    check(`${sc.name}: sound = an encode that never stopped`, sa.ok, sa.why);
    if (!sa.ok || !sv.ok) console.log(out.logs.filter((l) => /import|encode|gap|resume/i.test(l)).join("\n"));
    const dec = spawnSync(FFMPEG, ["-v", "error", "-i", out.file, "-f", "null", "-"]);
    check(`${sc.name}: decodes without an error`, !String(dec.stderr).trim(), String(dec.stderr));
    const ps = String(spawnSync(FFMPEG, ["-v", "info", "-i", out.file, "-i", ref, "-filter_complex", "[0:v][1:v]psnr", "-f", "null", "-"]).stderr).match(/PSNR .*average:([\d.inf]+)/);
    check(`${sc.name}: same picture as an encode that never stopped (PSNR ${ps && ps[1]})`, ps && (ps[1] === "inf" || Number(ps[1]) > 40), ps && ps[0]);
    const logText = out.logs.join("\n");
    check(`${sc.name}: logs say it continued, no title`, /continuing the encode at/.test(logText) && !logText.includes("Phim nén tiếp"));
  }
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-resume-"));
  try {
    await part1(tmp);
    if (process.env.RESUME_PART !== "1") await part2(tmp);
  } catch (error) {
    check("no crash", false, error.stack.split("\n").slice(0, 3).join(" | "));
  } finally {
    await sleep(500);
    if (process.env.RESUME_KEEP && results.some((l) => l.startsWith("FAIL"))) {
      console.log(`kept for a look: ${tmp}`);
      setTimeout(() => process.exit(1), 600);
      return;
    }
    try { spawnSync("attrib", ["-s", "-h", "-r", path.join(tmp, "*"), "/S", "/D"], { stdio: "ignore" }); } catch {}
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (error) { check("temp folder removed", false, error.message); }
  }
  const failed = results.filter((l) => l.startsWith("FAIL")).length;
  console.log(failed ? `${failed} FAILED` : `ALL PASSED (${results.length})`);
  setTimeout(() => process.exit(failed ? 1 : 0), 600);
})();
