// Tests for src/main/vault-remote.js: the vault on the iPhone Remote (direct Range, HLS byte-range from the
// mfra index, live H.264 transcode with encrypted temp segments, WebVTT subtitles, revoke on lock).
// Needs vendor/ffmpeg (npm run build:vendor); FFmpeg / ffprobe act as the phone. Hardware H.264 (NVENC, ...)
// is only found outside the Claude Code sandbox; otherwise libx264 is used.
// Run: node scripts/test-vault-remote.js
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const enc = require("../src/main/vault-encode");
const store = require("../src/main/vault-store");
const vc = require("../src/main/vault-crypto");
const { VaultJobs } = require("../src/main/vault-jobs");
const { VaultRemote, BoxSplitter, directInfo } = require("../src/main/vault-remote");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail ? "  -> " + detail : ""}`);
const root = path.resolve(__dirname, "..");
const ffmpegPath = path.join(root, "vendor", "ffmpeg", "ffmpeg.exe");
const ffprobePath = path.join(root, "vendor", "ffmpeg", "ffprobe.exe");
const device = { id: "device-r", name: "PC-R", secret: crypto.randomBytes(32) };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function idle(jobs) {
  if (!jobs.isActive()) return Promise.resolve();
  return new Promise((resolve) => jobs.once("idle", resolve));
}

function probe(file) {
  const r = spawnSync(ffprobePath, ["-v", "error", "-show_entries",
    "format=duration,format_name:stream=codec_type,codec_name,codec_tag_string,width,height,pix_fmt,avg_frame_rate,channels", "-of", "json", file],
  { encoding: "utf8", windowsHide: true });
  const json = JSON.parse(r.stdout || "{}");
  const streams = json.streams || [];
  const video = streams.find((s) => s.codec_type === "video");
  return {
    duration: Number(json.format && json.format.duration) || 0,
    container: (json.format && json.format.format_name) || "",
    width: (video && video.width) || 0,
    height: (video && video.height) || 0,
    videoCodec: (video && video.codec_name) || "",
    videoTag: (video && video.codec_tag_string) || "",
    pixFmt: (video && video.pix_fmt) || "",
    fps: 30,
    audio: streams.filter((s) => s.codec_type === "audio").map((s) => ({ codec: s.codec_name, channels: s.channels || 2 })),
    subtitles: [],
    error: video ? null : "no-video"
  };
}

/** ffprobe/ffmpeg as the "phone": decode everything, count video frames. */
function playAll(url, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const child = spawn(ffprobePath, ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=codec_name,nb_read_frames:format=duration", "-of", "json", url], { windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        const json = JSON.parse(out);
        const s = (json.streams || [])[0] || {};
        resolve({ code, codec: s.codec_name, frames: Number(s.nb_read_frames) || 0, duration: Number(json.format && json.format.duration) || 0, err: err.trim() });
      } catch {
        resolve({ code, frames: 0, err: err.trim() || out });
      }
    });
  });
}

function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    }).on("error", reject);
  });
}

function make(file, args) {
  const r = spawnSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", ...args, file], { windowsHide: true, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
  return file;
}

function pureTests() {
  // box splitter: boxes split across chunks
  const box = (type, bodyLen) => {
    const b = Buffer.alloc(8 + bodyLen, 7);
    b.writeUInt32BE(8 + bodyLen, 0);
    b.write(type, 4, "latin1");
    return b;
  };
  const stream = Buffer.concat([box("ftyp", 12), box("moov", 40), box("moof", 30), box("mdat", 5000), box("moof", 30), box("mdat", 10)]);
  const seen = [];
  const splitter = new BoxSplitter((type, b) => seen.push(`${type}:${b.length}`));
  for (let i = 0; i < stream.length; i += 7) splitter.push(stream.subarray(i, i + 7));
  check("box splitter handles boxes split across chunks", seen.join(",") === "ftyp:20,moov:48,moof:38,mdat:5008,moof:38,mdat:18", seen.join(","));
  // direct-play rules
  check("direct: MP4 H.264 + AAC", directInfo({ ext: ".mp4", videoCodec: "h264", media: { container: "mov,mp4,m4a,3gp,3g2,mj2", audio: ["aac"] } }).direct);
  check("not direct: MKV", !directInfo({ ext: ".mkv", videoCodec: "h264", media: { container: "matroska,webm", audio: ["aac"] } }).direct);
  check("not direct: HEVC tagged hev1", !directInfo({ ext: ".mp4", videoCodec: "hevc", media: { container: "mov,mp4", videoTag: "hev1", audio: ["aac"] } }).direct);
  check("not direct: FLAC audio", !directInfo({ ext: ".mp4", videoCodec: "h264", media: { container: "mov,mp4", audio: ["flac"] } }).direct);
  check("vault encodes: direct + fragmented", JSON.stringify(directInfo({ ext: ".mp4", videoCodec: "av1", media: { container: "mp4", fragmented: true, audio: ["aac"] } })) === '{"direct":true,"fragmented":true}');
  check("old items without media info: by extension", directInfo({ ext: ".mp4", videoCodec: "h264" }).direct && !directInfo({ ext: ".avi", videoCodec: "h264" }).direct);
}

async function serverTests() {
  const detected = await enc.detectEncoders(ffmpegPath, { force: true });
  results.push(`info - transcode encoder: ${detected.h264 && detected.h264.name}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-vault-remote-test-"));
  const tmpRoot = path.join(tmp, "remote-tmp");
  let server;
  let remote;
  try {
    const src = path.join(tmp, "src");
    fs.mkdirSync(src);
    const mp4 = make(path.join(src, "Direct.mp4"), ["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-f", "lavfi", "-i", "sine=frequency=500", "-t", "10",
      "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart"]);
    const mkv = make(path.join(src, "Transcode.mkv"), ["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-f", "lavfi", "-i", "sine=frequency=300", "-t", "30",
      "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "flac"]);
    fs.writeFileSync(path.join(src, "Transcode.srt"), "1\r\n00:00:01,000 --> 00:00:03,000\r\nXin chào\r\n");
    const hevcSrc = make(path.join(src, "Encoded.mkv"), ["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30,noise=alls=6:allf=t", "-f", "lavfi", "-i", "sine=frequency=700", "-t", "20",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p", "-c:a", "aac"]);

    const vault = await store.Vault.create(path.join(tmp, "vault"));
    await vault.acquire();
    await vault.enableLock("1234", device);
    const jobs = new VaultJobs({
      getVault: () => vault,
      probe: async (file) => probe(file),
      makeThumb: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      trash: async () => {},
      freeSpace: async () => ({ free: 500 * 1024 ** 3, total: 1000 * 1024 ** 3 }),
      reserveBytes: 0,
      encoder: {
        pick: async (format) => detected[format],
        fallback: async (name) => enc.fallbackEncoder(detected, name),
        analyze: (o) => enc.analyze({ ...o, ffmpegPath }),
        encode: (o) => enc.encode({ ...o, ffmpegPath }),
        extractSubtitles: (o) => enc.extractTextSubtitles({ ...o, ffmpegPath })
      }
    });
    jobs.enqueueImport([{ path: mp4 }, { path: mkv, subtitles: [path.join(src, "Transcode.srt")] }], { format: "keep" });
    jobs.enqueueImport([{ path: hevcSrc }], { format: "hevc" });
    await idle(jobs);
    const failed = jobs.list().filter((j) => j.status !== "done");
    check("three items imported (locked vault)", !failed.length, JSON.stringify(failed.map((j) => j.error)));
    const all = await vault.listItems();
    const byTitle = (t) => all.find((i) => i.title === t);

    let generation = "g1";
    remote = new VaultRemote({
      provider: {
        available: () => !vault.isLocked,
        generation: () => generation,
        list: () => vault.listItems(),
        openVideo: (id) => vault.openVideo(id),
        readThumb: (id) => vault.readThumb(id),
        readSubtitle: (id, index) => vault.readSubtitle(id, index),
        touch: () => {}
      },
      ffmpegPath,
      pickH264: async () => (detected.h264 ? detected.h264.name : "libx264"),
      tmpRoot,
      log: (level, message) => results.push(`log  - ${level}: ${message}`)
    });
    remote.sync();
    server = http.createServer((req, res) => {
      const match = /^\/api\/vault\/([^/]+)\/(.+)$/.exec(req.url.split("?")[0]);
      if (!match) return res.writeHead(404).end();
      remote.handle(req, res, match[1], match[2]);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${server.address().port}`;

    const list = await remote.listForClient();
    const A = list.items.find((i) => i.title === "Direct");
    const B = list.items.find((i) => i.title === "Encoded");
    const C = list.items.find((i) => i.title === "Transcode");
    check("list: available, three items", list.available && list.items.length === 3);
    check("direct item gets a direct URL only", A && A.direct && A.directUrl && !A.hlsUrl && A.codecs.startsWith("avc1"));
    check("encoded HEVC item gets HLS byte-range", B && B.direct && B.fragmented && B.hlsUrl && B.codecs.startsWith("hvc1"));
    check("MKV + FLAC needs the transcode", C && !C.direct && !C.directUrl && C.txUrl && C.subtitles.length === 1);

    // thumbnails + direct Range
    let r = await get(origin + A.thumbUrl);
    check("thumbnail served", r.status === 200 && r.headers["content-type"] === "image/jpeg" && r.body.length === 4);
    r = await get(origin + A.directUrl, { Range: "bytes=100-299" });
    const { reader } = await vault.openVideo(A.id);
    const expect = await vc.readRange(reader, 100, 200);
    await reader.close();
    check("direct: Range 206 with decrypted bytes", r.status === 206 && r.body.equals(expect) && r.headers["content-range"] === `bytes 100-299/${byTitle("Direct").size}`);
    let play = await playAll(origin + A.directUrl);
    check("direct: plays all frames", play.codec === "h264" && play.frames >= 295, JSON.stringify(play));

    // HLS byte-range
    r = await get(origin + B.hlsUrl);
    const playlist = r.body.toString("utf8");
    check("HLS playlist: map + byte ranges", r.status === 200 && playlist.includes("#EXT-X-MAP:") && playlist.includes("#EXT-X-BYTERANGE:") && playlist.includes("#EXT-X-ENDLIST"));
    play = await playAll(origin + B.hlsUrl);
    check("HLS byte-range: plays all frames", play.codec === "hevc" && play.frames >= 595, JSON.stringify(play));

    // live transcode
    const t0 = Date.now();
    r = await get(origin + C.txUrl);
    const first = r.body.toString("utf8");
    check("transcode playlist answers with segments", r.status === 200 && first.includes('#EXT-X-MAP:URI="init.mp4"') && /seg-0\.m4s/.test(first), first.slice(0, 300));
    results.push(`info - first transcode playlist after ${Date.now() - t0} ms (${(first.match(/#EXTINF/g) || []).length} segments, ${first.includes("ENDLIST") ? "done" : "growing"})`);
    play = await playAll(origin + C.txUrl);
    check("transcode: plays all frames as H.264", play.codec === "h264" && play.frames >= 895, JSON.stringify(play));
    const files = fs.existsSync(tmpRoot) ? fs.readdirSync(tmpRoot).flatMap((d) => fs.readdirSync(path.join(tmpRoot, d)).map((f) => path.join(tmpRoot, d, f))) : [];
    const plain = files.filter((f) => {
      const head = fs.readFileSync(f).subarray(0, 8).toString("latin1");
      return head.includes("moof") || head.includes("ftyp") || head.includes("styp");
    });
    check("transcode segments on disk are encrypted", files.length >= 4 && plain.length === 0, `${files.length} files, ${plain.length} plain`);
    r = await get(origin + C.subtitles[0].url);
    check("subtitle as WebVTT", r.status === 200 && r.body.toString("utf8").startsWith("WEBVTT") && r.body.toString("utf8").includes("00:00:01.000 --> 00:00:03.000"));

    // lock: everything stops working at once
    vault.lock();
    remote.sync();
    r = await get(origin + A.directUrl, { Range: "bytes=0-99" });
    check("after lock: links refused", r.status === 403);
    check("after lock: not listed", (await remote.listForClient()).available === false);
    await sleep(500);
    const leftover = fs.existsSync(tmpRoot) ? fs.readdirSync(tmpRoot).length : 0;
    check("after lock: transcode stopped, temp files gone", remote.sessions.size === 0 && leftover === 0, `sessions=${remote.sessions.size} dirs=${leftover}`);

    // unlock: new key, old links still refused
    await vault.unlockWithPin("1234", device);
    generation = "g2";
    remote.sync();
    const again = await remote.listForClient();
    const A2 = again.items.find((i) => i.title === "Direct");
    r = await get(origin + A.directUrl, { Range: "bytes=0-99" });
    const r2 = await get(origin + A2.directUrl, { Range: "bytes=0-99" });
    check("after unlock: old links stay dead, new ones work", r.status === 403 && r2.status === 206 && A2.directUrl !== A.directUrl);
    r = await get(`${origin}/api/vault/${"0".repeat(32)}/media/${A.id}.mp4`);
    check("wrong key refused", r.status === 403);
    await vault.release();
  } finally {
    if (server) server.close();
    if (remote) remote.stop();
    await sleep(300);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// PIN typed on the phone (1.6.1): the provider decides (shared PC limiter); the remote only passes wrong / wait on.
async function unlockTests() {
  let locked = true;
  let allow = true;
  const calls = [];
  const wait = Object.assign(new Error("Nhập sai nhiều lần."), { code: "wait", waitMs: 30000 });
  const remote = new VaultRemote({
    provider: {
      available: () => !locked,
      generation: () => "g",
      list: async () => [],
      canUnlock: () => locked && allow,
      unlock: async (pin, info) => {
        calls.push([pin, info && info.device]);
        if (pin === "0000") throw wait;
        if (pin !== "1234") throw Object.assign(new Error("Sai mã PIN"), { code: "wrong-pin", waitMs: 0, failures: 1 });
        locked = false;
      }
    },
    tmpRoot: path.join(os.tmpdir(), "visubly-vault-remote-unlock-test")
  });
  try {
    let list = await remote.listForClient();
    check("locked list says the phone may unlock", list.available === false && list.canUnlock === true);
    // 1.11: a PIN may be 4/6/8 digits or a password, so only empty or over-long text stops here.
    check("bad PIN format never reaches the vault", (await remote.unlock("")).code === "bad-pin" && (await remote.unlock("x".repeat(129))).code === "bad-pin" && calls.length === 0);
    const wrong = await remote.unlock("9999", { device: "iPhone 15" });
    check("wrong PIN → wrong-pin, nothing more", wrong.ok === false && wrong.code === "wrong-pin" && Object.keys(wrong).sort().join(",") === "code,ok,waitMs");
    const w = await remote.unlock("0000");
    check("too many tries → wait with the time left", w.code === "wait" && w.waitMs === 30000);
    const ok = await remote.unlock("1234", { device: "iPhone 15" });
    check("right PIN opens, device name passed for the PC notice", ok.ok === true && calls[calls.length - 1][1] === "iPhone 15");
    check("open vault: nothing to unlock", (await remote.unlock("1234")).code === "no-unlock");
    locked = true;
    allow = false;
    list = await remote.listForClient();
    check("PC setting off: no PIN on the phone", list.canUnlock === false && (await remote.unlock("1234")).code === "no-unlock");
    const old = new VaultRemote({ provider: { available: () => false, generation: () => "g", list: async () => [] }, tmpRoot: path.join(os.tmpdir(), "visubly-vault-remote-unlock-test2") });
    check("provider without unlock (older wiring): canUnlock false", (await old.listForClient()).canUnlock === false && (await old.unlock("1234")).code === "no-unlock");
    old.stop();
  } finally {
    remote.stop();
  }
}

(async () => {
  pureTests();
  await unlockTests();
  if (fs.existsSync(ffmpegPath) && fs.existsSync(ffprobePath)) await serverTests();
  else results.push("skip - vendor/ffmpeg missing: run npm run build:vendor for the streaming tests");
  console.log(results.join("\n"));
  const failed = results.filter((line) => line.startsWith("FAIL")).length;
  const passed = results.filter((line) => line.startsWith("ok")).length;
  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.log(results.join("\n"));
  console.error(error);
  process.exit(1);
});
