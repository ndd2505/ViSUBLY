// Tests the PC side of ViSUBLY TV (TV1.1): TV pairing with a code (never the legacy PIN), TVs never expire, the Kho
// hidden from TVs (404 like an unknown address, no vault events), /api/library without PC paths, the shared
// "Xem tiếp", sidecar and embedded subtitles as WebVTT (Windows-1258 too), streams from a seek point (audio converted
// to AC-3, picture copied from a keyframe), seek pictures, Bonjour TXT.
// Usage: node scripts/test-tv-api.js   (ports 3611 + 3612, temp folders; needs vendor/ffmpeg from build:vendor)
// NVENC picture conversion is checked only with --gpu, outside the Claude Code sandbox.
process.env.VISUBLY_REMOTE_PORT = process.env.VISUBLY_REMOTE_PORT || "3611";
process.env.VISUBLY_REMOTE_HTTPS_PORT = String(Number(process.env.VISUBLY_REMOTE_PORT) + 1);
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");
const WebSocket = require("ws");
const server = require("../src/main/airplay-server");
const { createWatchState } = require("../src/main/watch-state");
const { LibraryIndex, libraryId } = require("../src/main/library-index");
const { TvStreamer } = require("../src/main/tv-stream");
const { TvPreviewStore } = require("../src/main/tv-preview");
const { createSeekPreviewStore } = require("../src/main/seek-preview");
const { detectEncoders } = require("../src/main/vault-encode");

const root = path.join(__dirname, "..");
const ffmpeg = path.join(root, "vendor", "ffmpeg", "ffmpeg.exe");
const ffprobe = path.join(root, "vendor", "ffmpeg", "ffprobe.exe");
// CI runs this before vendor/ffmpeg exists: then the videos are stand-in files and the checks that read them
// (tracks, streams, seek pictures, the text track inside) are skipped.
const haveFf = fs.existsSync(ffmpeg) && fs.existsSync(ffprobe) && process.env.VISUBLY_TEST_NO_FFMPEG !== "1";
const gpu = process.argv.includes("--gpu");
const base = `http://127.0.0.1:${process.env.VISUBLY_REMOTE_PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-tv-test-"));
const dataDir = path.join(tmp, "data");
const media = path.join(tmp, "Phim thử");
fs.mkdirSync(media, { recursive: true });
const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${detail ? "  (" + detail + ")" : ""}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const req = (p, opts = {}) => fetch(base + p, { redirect: "manual", ...opts });
const json = (body, headers = {}) => ({ method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const bearer = (token) => ({ headers: { Authorization: `Bearer ${token}` } });
/** Width and height from a JPEG's SOF marker. */
function jpegSize(b) {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m >= 0xc0 && m <= 0xc3) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}
const probeJson = (file) =>JSON.parse(execFileSync(ffprobe, ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file], { encoding: "utf8" }));

function makeMedia() {
  const film = path.join(media, "Phim dài.mkv");
  const clip = path.join(media, "clip ngắn.mp4");
  writeSidecars();
  if (!haveFf) {
    fs.writeFileSync(film, Buffer.alloc(4096, 7));
    fs.writeFileSync(clip, Buffer.alloc(2048, 9));
    return { film, clip };
  }
  const srt = path.join(tmp, "inside.srt");
  fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:03,000\nInside track\n\n2\n00:00:20,000 --> 00:00:22,000\nSecond line\n", "utf8");
  // 40 s, a keyframe every 2 s, FLAC audio (converted to AC-3 for the TV), one text track inside.
  execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=40",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=40:sample_rate=48000",
    "-i", srt,
    "-map", "0:v", "-map", "1:a", "-map", "2:s",
    "-c:v", "libx264", "-preset", "ultrafast", "-g", "48", "-keyint_min", "48", "-sc_threshold", "0", "-pix_fmt", "yuv420p",
    "-c:a", "flac", "-ac", "2", "-c:s", "srt", "-metadata:s:s:0", "language=eng", film]);
  execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=6",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", clip]);
  return { film, clip };
}

function writeSidecars() {
  // Vietnamese subtitles saved by an old Windows tool (Windows-1258): "Xin chào các bạn" (ạ = a + combining dot).
  const vi = Buffer.concat([Buffer.from("1\r\n00:00:02,000 --> 00:00:04,500\r\nXin ch", "latin1"), Buffer.from([0xe0]), Buffer.from("o c", "latin1"),
    Buffer.from([0xe1]), Buffer.from("c ba", "latin1"), Buffer.from([0xf2]), Buffer.from("n\r\n", "latin1")]);
  fs.writeFileSync(path.join(media, "Phim dài.vi.srt"), vi);
  fs.writeFileSync(path.join(media, "Phim dài.en.ass"), "[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:05.00,0:00:07.00,Default,,0,0,0,,{\\i1}Hello{\\i0}\\Nthere\n", "utf8");
}

const folderData = (files) => ({
  path: media,
  name: "Phim thử",
  scannedAt: new Date().toISOString(),
  videos: files.map((file, i) => {
    const stat = fs.statSync(file);
    return { id: `folder-video-${i}`, path: file, url: "file:///" + file.replace(/\\/g, "/"), name: path.basename(file), relativePath: path.basename(file), folder: "Phim thử", extension: path.extname(file).slice(1).toUpperCase(), size: stat.size, modifiedAt: stat.mtime.toISOString(), hasSubtitle: file.endsWith(".mkv") };
  })
});

const wsCollect = (token, useHeader) => new Promise((resolve) => {
  const url = `ws://127.0.0.1:${process.env.VISUBLY_REMOTE_PORT}/ws${useHeader ? "" : "?token=" + token}`;
  const ws = new WebSocket(url, useHeader ? { headers: { Authorization: `Bearer ${token}` } } : {});
  const st = { ws, types: [], closed: 0 };
  ws.on("message", (m) => { try { st.types.push(JSON.parse(String(m)).type); } catch {} });
  ws.on("open", () => resolve(st));
  ws.on("close", (code) => { st.closed = code || 1; resolve(st); });
});

async function pairTv(requested) {
  const res = await req("/api/request-pairing", json({ kind: "tv", deviceName: "TV phòng khách", model: "Xiaomi TV S Pro 65 Mini LED" }));
  const body = await res.json();
  const event = requested.find((r) => r.requestId === body.requestId);
  return { body, event };
}

(async () => {
  const { film, clip } = makeMedia();
  server.configure({ dataDir, appVersion: "1.8.0-test" });
  const seekPreview = createSeekPreviewStore({ dir: path.join(tmp, "cache", "seek-preview") });
  const watchState = createWatchState({ file: path.join(dataDir, "watch-state.json") });
  const libraryIndex = new LibraryIndex({ probeFile: path.join(dataDir, "library-probe.json"), subsDir: path.join(tmp, "cache", "tv-subs"), ffprobePath: ffprobe, ffmpegPath: ffmpeg, isCloud: (p) => seekPreview.isCloudPlaceholder(p) });
  const streamer = new TvStreamer({ ffmpegPath: ffmpeg, ffprobePath: ffprobe, encoders: () => detectEncoders(ffmpeg) });
  const previews = new TvPreviewStore({ dir: path.join(tmp, "cache", "tv-preview"), ffmpegPath: ffmpeg, seekPreview });
  server.setPrefsSource(() => ({ saveResume: true }));
  server.setTvServices({ libraryIndex, watchState, streamer, previews, appVersion: "1.8.0-test" });
  const requested = [];
  server.on("pairing_requested", (r) => requested.push(r));
  await server.start();
  server.setFolder(folderData([film, clip]));

  // ---- Pairing a TV ---------------------------------------------------------------------------------------
  let { body, event } = await pairTv(requested);
  check("TV pairing returns a 4-digit code and the API version", /^\d{4}$/.test(body.code) && body.api === 1 && Boolean(body.requestId));
  check("PC event carries the same code, kind tv and the model, no legacy PIN", event && event.code === body.code && event.kind === "tv" && event.model.includes("Xiaomi") && !event.pin);
  const verify = await req("/api/verify-pairing", json({ pin: body.code }));
  check("typing the TV code into the legacy PIN route approves nothing", verify.status !== 200 && (await (await req("/api/pairing-status?requestId=" + body.requestId)).json()).status === "pending");
  server.respondPairing(body.requestId, true);
  let res = await req("/api/pairing-status?requestId=" + body.requestId);
  const tvPair = await res.json();
  const tvToken = tvPair.token;
  check("approved TV gets a token and no cookie", tvPair.status === "approved" && tvToken.length === 64 && !res.headers.get("set-cookie"));
  const tvDevice = server.listDevices().find((d) => d.kind === "tv");
  check("device list: kind tv, model, never expires", tvDevice && tvDevice.model.includes("Xiaomi") && tvDevice.expiresAt === null);
  // A phone for comparison (old flow).
  const phoneReq = await (await req("/api/request-pairing", json({ deviceName: "iPhone thử" }))).json();
  server.respondPairing(phoneReq.requestId, true);
  const phoneToken = (await (await req("/api/pairing-status?requestId=" + phoneReq.requestId)).json()).token;

  // ---- Token in a header --------------------------------------------------------------------------------------
  check("Bearer header authorizes the TV", (await req("/api/tv/hello", bearer(tvToken))).status === 200);
  check("no token: 401", (await req("/api/library")).status === 401);
  const hello = await (await req("/api/tv/hello", bearer(tvToken))).json();
  check("hello: api 1, PC name, kind tv, nothing about the Kho", hello.api === 1 && hello.pc && hello.device.kind === "tv" && !/vault|kho/i.test(JSON.stringify(hello)));

  // ---- Kho hidden from TVs ------------------------------------------------------------------------------------
  const call = (method, p) => req(p, { method, headers: { Authorization: `Bearer ${tvToken}`, "Content-Type": "application/json" }, body: method === "POST" ? "{}" : undefined });
  for (const [method, p] of [["GET", "/api/vault"], ["POST", "/api/vault/unlock"], ["POST", "/api/vault/lock"], ["POST", "/api/vault/resume"]]) {
    const unknown = await call(method, "/api/khong-co");
    const unknownBody = (await unknown.text()).replace("/api/khong-co", "");
    const r = await call(method, p);
    const text = (await r.text()).replace(p, "");
    check(`TV gets 404 like an unknown address: ${method} ${p}`, r.status === 404 && unknown.status === 404 && text === unknownBody, `${r.status} ${text.slice(0, 80)}`);
  }
  check("phone still reaches the Kho list", (await req("/api/vault?token=" + phoneToken)).status === 200);
  const tvWs = await wsCollect(tvToken, true);
  const phoneWs = await wsCollect(phoneToken, false);
  await sleep(300);
  check("TV WebSocket connects with the Bearer header", !tvWs.closed && tvWs.types.includes("connected"), `closed ${tvWs.closed} ${tvWs.types.join(",")}`);
  server.broadcastEvent("vault_changed", {});
  server.setFolder(folderData([film, clip]));
  await sleep(300);
  check("TV gets no vault event and no PC path event", !tvWs.types.includes("vault_changed") && !tvWs.types.includes("folder_changed") && tvWs.types.includes("library_changed"), tvWs.types.join(","));
  check("phone still gets them", phoneWs.types.includes("vault_changed") && phoneWs.types.includes("folder_changed"), phoneWs.types.join(","));
  check("device list shows the TV online", server.listDevices().find((d) => d.kind === "tv").online === true);

  // ---- Library ---------------------------------------------------------------------------------------------------
  let lib = await (await req("/api/library", bearer(tvToken))).json();
  const raw = JSON.stringify(lib);
  const filmId = libraryId(film);
  check("library lists both videos with stable ids", lib.videos.length === 2 && lib.videos.some((v) => v.id === filmId));
  check("library gives no PC path", !raw.includes(tmp.replace(/\\/g, "\\\\")) && !raw.includes("file:") && !raw.includes(":\\\\"));
  const filmItem = lib.videos.find((v) => v.id === filmId);
  check("library gives the subtitle languages of each video", filmItem.subs.includes("vi") && filmItem.subs.includes("en") && lib.videos.find((v) => v.id !== filmId).subs.length === 0, JSON.stringify(lib.videos.map((v) => v.subs)));
  if (haveFf) {
    const fluent = require("fluent-ffmpeg");
    fluent.setFfmpegPath(ffmpeg);
    fluent.setFfprobePath(ffprobe);
    const small = await req(`/api/thumb/${tvToken}/${filmId}`);
    const smallJpg = Buffer.from(await small.arrayBuffer());
    const big = await req(`/api/thumb/${tvToken}/${filmId}?size=large`);
    const bigJpg = Buffer.from(await big.arrayBuffer());
    const s1 = jpegSize(smallJpg), s2 = jpegSize(bigJpg);
    check("thumbnail by stable id, token in the path: 320 px, large 960 px", small.status === 200 && big.status === 200 && s1 && s1.w === 320 && s2 && s2.w === 960, `${small.status} ${big.status} ${JSON.stringify(s1)} ${JSON.stringify(s2)}`);
    const hash = require("crypto").createHash("md5").update(film).digest("hex");
    for (const n of [`visubly_thumb_${hash}.jpg`, `visubly_thumb_${hash}_l.jpg`]) fs.rmSync(path.join(os.tmpdir(), n), { force: true });
  }
  check("thumbnail with a wrong token: 401", (await req(`/api/thumb/${"0".repeat(64)}/${filmId}`)).status === 401);
  const detail = await (await req(`/api/library/${filmId}`, bearer(tvToken))).json();
  if (haveFf) check("detail: duration, H.264, FLAC audio, one text track inside", Math.abs(detail.info.duration - 40) < 1 && detail.info.video.codec === "h264" && detail.info.audio[0].codec === "flac" && detail.info.subtitles.length === 1 && detail.info.subtitles[0].text);
  check("detail: two subtitle files next to it, Vietnamese first", detail.sidecars.length === 2 && detail.sidecars[0].lang === "vi" && detail.sidecars[1].ext === "ass", JSON.stringify(detail.sidecars.map((s) => s.lang + s.ext)));
  check("detail gives no PC path", !JSON.stringify(detail).includes(media.replace(/\\/g, "\\\\")));
  check("old id (folder-video-0) and stable id find the same video", (await (await req("/api/library/folder-video-0", bearer(tvToken))).json()).item.id === filmId);
  const videos = await (await req("/api/videos?token=" + phoneToken)).json();
  check("/api/videos: no path or file URL, with stable id", videos.length === 2 && videos.every((v) => !v.path && !v.url && v.sid));

  // ---- Subtitles as WebVTT -----------------------------------------------------------------------------------------
  let vtt = await (await req(`/api/lsub/${filmId}/0.vtt`, bearer(tvToken))).text();
  check("Windows-1258 SRT becomes WebVTT with Vietnamese intact", vtt.startsWith("WEBVTT") && vtt.normalize("NFC").includes("Xin chào các bạn") && vtt.includes("00:00:02.000 --> 00:00:04.500"), vtt.slice(0, 120));
  vtt = await (await req(`/api/lsub/${filmId}/1.vtt`, bearer(tvToken))).text();
  check("ASS becomes WebVTT (italics kept, line break)", vtt.startsWith("WEBVTT") && vtt.includes("<i>Hello</i>\nthere") && vtt.includes("00:00:05.000 --> 00:00:07.000"), vtt.slice(0, 160));
  if (haveFf) {
    vtt = await (await req(`/api/lsub/${filmId}/e0.vtt`, bearer(tvToken))).text();
    check("text track inside the file as WebVTT", vtt.startsWith("WEBVTT") && vtt.includes("Inside track"));
  }
  check("unknown subtitle: 404", (await req(`/api/lsub/${filmId}/9.vtt`, bearer(tvToken))).status === 404);

  // ---- Shared Xem tiếp ---------------------------------------------------------------------------------------------
  res = await req("/api/resume", json({ id: filmId, position: 21.4, duration: 40 }, { Authorization: `Bearer ${tvToken}` }));
  const saved = await res.json();
  check("TV saves a position", saved.kept && Math.abs(saved.resume.position - 21.4) < 0.01 && saved.resume.device === "TV phòng khách");
  check("the PC store has it under the same id", watchState.get(filmId) && watchState.get(filmId).path === film);
  lib = await (await req("/api/library", bearer(tvToken))).json();
  check("library shows the position", lib.videos.find((v) => v.id === filmId).resume.position === 21.4);
  const phoneList = await (await req("/api/videos?token=" + phoneToken)).json();
  check("iPhone list shows the same position", phoneList.find((v) => v.sid === filmId).resume.position === 21.4);
  await req("/api/resume", json({ id: filmId, position: 37, duration: 40 }, { Authorization: `Bearer ${tvToken}` }));
  check("near the end counts as watched, position cleared", watchState.get(filmId).watched === true && watchState.get(filmId).position === 0);
  await req("/api/resume", json({ id: filmId, position: 15, duration: 40 }, { Authorization: `Bearer ${tvToken}` }));
  const del = await (await req(`/api/resume/${filmId}`, { method: "DELETE", headers: { Authorization: `Bearer ${tvToken}` } })).json();
  check("Xoá khỏi Xem tiếp", del.removed === true && !watchState.get(filmId));
  // Put into the Kho (queued, or in with the original kept): out of Xem tiếp on every device, only the id stays.
  const tvAuth = { Authorization: `Bearer ${tvToken}` };
  await req("/api/resume", json({ id: filmId, position: 18, duration: 40 }, tvAuth));
  watchState.hide(filmId);
  check("into the Kho: out of Xem tiếp", !watchState.get(filmId) && !watchState.inProgress().some((e) => e.id === filmId));
  const hiddenSave = await (await req("/api/resume", json({ id: filmId, position: 22, duration: 40 }, tvAuth))).json();
  check("no new position for it from the TV", hiddenSave.kept === false && !watchState.get(filmId));
  check("none from the PC either", watchState.save({ id: filmId, path: film, name: "film", position: 25, duration: 40, device: "PC" }) === null);
  lib = await (await req("/api/library", bearer(tvToken))).json();
  check("TV library shows no position for it", !lib.videos.find((v) => v.id === filmId).resume);
  watchState.flush();
  const watchFile = fs.readFileSync(path.join(dataDir, "watch-state.json"), "utf8");
  check("the file keeps its id, not its name or path", watchFile.includes(filmId) && !watchFile.includes(path.basename(film)));
  watchState.unhide(filmId);
  const back = await (await req("/api/resume", json({ id: filmId, position: 22, duration: 40 }, tvAuth))).json();
  check("import cancelled: Xem tiếp works again", back.kept === true && watchState.get(filmId) && watchState.get(filmId).position === 22);
  await req(`/api/resume/${filmId}`, { method: "DELETE", headers: tvAuth });
  server.setPrefsSource(() => ({ saveResume: false }));
  const off = await (await req("/api/resume", json({ id: filmId, position: 25, duration: 40 }, { Authorization: `Bearer ${tvToken}` }))).json();
  check("saving positions turned off on the PC: nothing kept", off.kept === false && !watchState.get(filmId));
  server.setPrefsSource(() => ({ saveResume: true }));

  // ---- Streams from a seek point (needs vendor/ffmpeg) -------------------------------------------------------------
  if (!haveFf) results.push("skip - streams and seek pictures (no vendor/ffmpeg: run npm run build:vendor)");
  if (haveFf) {
  const start =await (await req(`/api/tv/start/${filmId}?t=13.3`, bearer(tvToken))).json();
  check("copied picture starts at the keyframe before the seek point", Math.abs(start.start - 12) < 0.05, String(start.start));
  const startEnc = await (await req(`/api/tv/start/${filmId}?t=13.3&v=enc`, bearer(tvToken))).json();
  check("converted picture starts exactly where asked", Math.abs(startEnc.start - 13.3) < 0.01);
  res = await req(`/api/tv/play/${filmId}?t=${start.start}&v=copy&a=ac3`, bearer(tvToken));
  const tsFile = path.join(tmp, "out.ts");
  const ts = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(tsFile, ts);
  const out = probeJson(tsFile);
  const v = out.streams.find((s) => s.codec_type === "video");
  const a = out.streams.find((s) => s.codec_type === "audio");
  check("stream: MPEG-TS, start header, H.264 copied, audio AC-3", res.headers.get("content-type") === "video/mp2t" && Number(res.headers.get("x-visubly-start")) === start.start && v && v.codec_name === "h264" && a && a.codec_name === "ac3", `${res.headers.get("content-type")} ${v && v.codec_name} ${a && a.codec_name}`);
  check("stream runs from the seek point to the end", Math.abs(Number(out.format.duration) - (40 - start.start)) < 1.5, out.format.duration);
  // A second stream for the same TV replaces the first one.
  const first = await req(`/api/tv/play/${filmId}?t=0&v=copy&a=ac3`, bearer(tvToken));
  const reader = first.body.getReader();
  await reader.read();
  const second = await req(`/api/tv/play/${filmId}?t=20&v=copy&a=ac3`, bearer(tvToken));
  let firstEnded = false;
  for (let i = 0; i < 200; i++) {
    const chunk = await reader.read().catch(() => ({ done: true }));
    if (chunk.done) { firstEnded = true; break; }
  }
  await second.arrayBuffer();
  check("a new seek stops the previous stream of that TV", firstEnded && streamer.active === 0);
  const args720 = (await streamer.videoArgs({ video: { height: 2160, hdr: "" } }, "720")).join(" ");
  const args1080 = (await streamer.videoArgs({ video: { height: 2160, hdr: "" } }, "saver")).join(" ");
  check("TV setting 720p / 1080p caps the converted picture", args720.includes("min(720,ih)") && args1080.includes("min(1080,ih)"), args720);
  if (gpu) {
    res = await req(`/api/tv/play/${filmId}?t=10&v=enc&a=ac3`, bearer(tvToken));
    fs.writeFileSync(tsFile, Buffer.from(await res.arrayBuffer()));
    const enc = probeJson(tsFile).streams.find((s) => s.codec_type === "video");
    check("GPU: picture converted to HEVC", enc && enc.codec_name === "hevc", enc && enc.codec_name);
  }
  }
  check("direct play of the file by stable id", (await req(`/api/video/${filmId}`, { headers: { Authorization: `Bearer ${tvToken}`, Range: "bytes=0-99" } })).status === 206);
  check("direct play sends the right type for MKV", (await req(`/api/video/${filmId}`, { headers: { Authorization: `Bearer ${tvToken}`, Range: "bytes=0-99" } })).headers.get("content-type") === "video/x-matroska");

  // ---- Seek pictures (needs vendor/ffmpeg) ------------------------------------------------------------------------
  if (haveFf) {
  let index =await (await req(`/api/tv/preview/${filmId}/index.json?around=20`, bearer(tvToken))).json();
  for (let i = 0; i < 40 && index.state !== "ready"; i++) {
    await sleep(500);
    index = await (await req(`/api/tv/preview/${filmId}/index.json`, bearer(tvToken))).json();
  }
  check("seek pictures ready: 10 s step, 4 frames, one sheet", index.state === "ready" && index.step === 10 && index.count === 4 && index.sheets.length === 1 && index.sheets[0] === true, JSON.stringify(index));
  res = await req(`/api/tv/preview/${filmId}/sheet-0.jpg`, bearer(tvToken));
  const sheet = Buffer.from(await res.arrayBuffer());
  check("sheet is a JPEG, frame height known", res.status === 200 && sheet[0] === 0xff && sheet[1] === 0xd8 && index.h === 180, String(index.h));
  check("missing sheet: 404", (await req(`/api/tv/preview/${filmId}/sheet-7.jpg`, bearer(tvToken))).status === 404);
  }

  // ---- TVs never expire, Bonjour TXT ---------------------------------------------------------------------------------
  const stored = server.devices.find((d) => d.kind === "tv");
  stored.lastSeen = Date.now() - 30 * 24 * 3600 * 1000;
  const phone = server.devices.find((d) => d.kind !== "tv" && d.name === "iPhone thử");
  phone.lastSeen = Date.now() - 4 * 24 * 3600 * 1000;
  check("TV unused for 30 days still works, iPhone after 4 days does not", (await req("/api/tv/hello", bearer(tvToken))).status === 200 && (await req("/api/videos?token=" + phoneToken)).status === 401);
  check("TV device keeps vaultAllowed off", stored.vaultAllowed === false);
  const txt = server.bonjourTxt();
  check("Bonjour TXT has the API version and app version", txt.api === "1" && txt.v === "1.8.0-test");
  server.setTls({ host: "abc123.lan.visubly.duytheegg.xyz", cert: "x", key: "y" });
  const txt2 = server.bonjourTxt();
  check("Bonjour TXT gains the HTTPS name and port", txt2.id === "abc123" && txt2.hp === process.env.VISUBLY_REMOTE_HTTPS_PORT);
  server.setTls(null);

  tvWs.ws.close();
  phoneWs.ws.close();
  watchState.flush();
  server.stop();
  await sleep(300);
  console.log(results.join("\n"));
  const failed = results.filter((r) => r.startsWith("FAIL")).length;
  const passed = results.filter((r) => r.startsWith("ok")).length;
  console.log(`\n${passed}/${passed + failed} passed${haveFf ? "" : " (streams and seek pictures skipped)"}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.log(results.join("\n"));
  console.error(error);
  server.stop();
  process.exit(1);
});
