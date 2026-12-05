// Tests for "Ghi từ trình phát" (app side): src/main/fmp4.js and src/main/recorder.js.
// Pure tests use hand-built MP4 boxes; with vendor/ffmpeg present (local runs) a real recording is rebuilt from
// shuffled, duplicated and missing fragments and checked end to end. node scripts/test-recorder.js
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { boxes, segmentKind, parseInit, parseMedia, initSignature, mediaHash, shiftTfdt } = require("../src/main/fmp4");
const { createRecorder } = require("../src/main/recorder");

let passed = 0;
let failed = 0;
const ok = (name, cond, detail) => {
  if (cond) { passed += 1; console.log(`ok   - ${name}`); } else { failed += 1; console.log(`FAIL - ${name}${detail !== undefined ? `  -> ${JSON.stringify(detail)}` : ""}`); }
};

// ---- box builders -------------------------------------------------------------------------------------------
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length + 8), Buffer.from(type, "latin1"), body]); };
const full = (version, flags) => Buffer.from([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]);
const init = ({ timescale = 90000, handler = "vide", defaultDuration = 3000, encrypted = false, codec = "avc1" } = {}) => Buffer.concat([
  box("ftyp", Buffer.from("isom"), u32(0), Buffer.from("isomiso6")),
  box("moov",
    box("trak", box("mdia",
      box("mdhd", full(0, 0), u32(0), u32(0), u32(timescale), u32(0), Buffer.alloc(4)),
      box("hdlr", full(0, 0), u32(0), Buffer.from(handler, "latin1"), Buffer.alloc(12)),
      box("minf", box("stbl", box("stsd", full(0, 0), u32(1), box(encrypted ? "encv" : codec, Buffer.alloc(16))))))),
    box("mvex", box("trex", full(0, 0), u32(1), u32(1), u32(defaultDuration), u32(0), u32(0)))),
]);
// One fragment: tfdt = start, `count` samples of `dur` (explicit in trun, or the default from tfhd).
const frag = (start, { count = 60, dur = 3000, explicit = true, payload = 1000, fill = start % 251 } = {}) => {
  const trunFlags = 0x001 | (explicit ? 0x100 : 0);
  const samples = explicit ? Buffer.concat(Array.from({ length: count }, () => u32(dur))) : Buffer.alloc(0);
  const tfhd = explicit ? box("tfhd", full(0, 0x020000), u32(1)) : box("tfhd", full(0, 0x020008), u32(1), u32(dur));
  return Buffer.concat([
    box("moof", box("mfhd", full(0, 0), u32(1)), box("traf", tfhd, box("tfdt", full(1, 0), u64(start)), box("trun", full(0, trunFlags), u32(count), u32(0), samples))),
    box("mdat", Buffer.alloc(payload, fill)),
  ]);
};

// ---- fmp4.js ------------------------------------------------------------------------------------------------
ok("segmentKind: init / media / webm / unknown",
  segmentKind(init()) === "init" && segmentKind(frag(0)) === "media" && segmentKind(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0])) === "webm-init" && segmentKind(Buffer.from("hello world")) === "unknown");
const ii = parseInit(init({ timescale: 48000, handler: "soun", defaultDuration: 1024 }));
ok("parseInit: timescale, handler, trex default duration", ii.timescale === 48000 && ii.handler === "soun" && ii.defaultDuration === 1024 && !ii.encrypted, ii);
ok("parseInit: protected sample entry (encv) = DRM", parseInit(init({ encrypted: true })).encrypted === true);
const m1 = parseMedia(frag(900000, { count: 60, dur: 3000 }));
ok("parseMedia: tfdt (64-bit) + trun sample durations", m1 && m1.start === 900000 && m1.duration === 180000, m1);
const m2 = parseMedia(frag(450, { count: 10, dur: 1024, explicit: false }));
ok("parseMedia: default duration from tfhd", m2 && m2.start === 450 && m2.duration === 10240, m2);
ok("parseMedia: two moof+mdat pairs in one append add up", (() => { const r = parseMedia(Buffer.concat([frag(0), frag(180000)])); return r && r.start === 0 && r.duration === 360000; })());
ok("initSignature: same codec + config = same, other codec = different (trex / ids ignored)",
  initSignature(init({ defaultDuration: 3000 })) === initSignature(init({ defaultDuration: 3001 })) && initSignature(init()) !== initSignature(init({ codec: "avc3" })));
ok("mediaHash: same media under other time stamps = same", mediaHash(frag(0, { fill: 7 })) === mediaHash(frag(90000, { fill: 7 })) && mediaHash(frag(0, { fill: 7 })) !== mediaHash(frag(0, { fill: 8 })));
ok("shiftTfdt moves the fragment's start back", parseMedia(shiftTfdt(frag(900000), 54000)).start === 846000 && parseMedia(frag(900000)).start === 900000);
ok("broken data never throws", parseMedia(Buffer.from("garbage")) === null && parseInit(Buffer.alloc(3)).timescale === 0 && boxes(Buffer.from([0, 0, 0, 99, 1, 2])).length === 0);

// ---- recorder.js (assembly) ---------------------------------------------------------------------------------
(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-rec-test-"));
  try {
    const rec = createRecorder({ baseDir: path.join(tmp, "sessions"), logger: { warn() {}, error() {} } });
    const { id } = rec.start({ pageTitle: "Phim" });
    const T = 180000; // 2 s at 90 kHz
    let seq = 0;
    const add = (buf, track = 0, mime = 'video/mp4; codecs="avc1.64001f"') => rec.addChunk(id, { track, mime, seq: seq++ }, buf);
    await add(init());
    // Out of order, one duplicate (re-fetch after a seek), one missing (fragment 5): 0 2 1 3 2 4 6 7
    for (const k of [0, 2, 1, 3, 2, 4, 6, 7]) await add(frag(k * T));
    await add(init({ handler: "soun", timescale: 48000, defaultDuration: 1024 }), 1, 'audio/mp4; codecs="mp4a.40.2"');
    for (const k of [0, 1, 2, 3]) await add(frag(k * 96000, { count: 94, dur: 1024 }), 1, "audio/mp4");
    const tracks = await rec._assemble(id);
    const v = tracks[0];
    const order = boxes(fs.readFileSync(v.file)).filter((b) => b.type === "moof").map((b) => {
      const buf = fs.readFileSync(v.file).subarray(b.start, b.start + b.size);
      return parseMedia(Buffer.concat([buf, box("mdat")])).start / T;
    });
    ok("video track: fragments in time order, duplicate dropped", JSON.stringify(order) === JSON.stringify([0, 1, 2, 3, 4, 6, 7]), order);
    ok("the missing fragment is reported as a gap (10 s → 12 s)", v.gaps.length === 1 && Math.abs(v.gaps[0].from - 10) < 0.01 && Math.abs(v.gaps[0].to - 12) < 0.01, v.gaps);
    ok("video first, then audio; start / end in seconds", v.handler === "vide" && tracks[1].handler === "soun" && v.start === 0 && Math.abs(v.end - 16) < 0.01, tracks.map((t) => [t.handler, t.start, t.end]));
    ok("file starts with the init segment", segmentKind(fs.readFileSync(v.file)) === "init");

    // A quality switch (new init) mid-way: the init with the most media wins, the rest counts as gaps.
    const r2 = rec.start({});
    let s2 = 0;
    const add2 = (buf) => rec.addChunk(r2.id, { track: 0, mime: "video/mp4", seq: s2++ }, buf);
    await add2(init({ defaultDuration: 3000 }));
    for (const k of [0, 1, 2, 3, 4]) await add2(frag(k * T));
    await add2(init({ codec: "avc3" })); // another quality (other codec config)
    for (const k of [5, 6]) await add2(frag(k * T));
    await add2(init({ defaultDuration: 3000 })); // back to the first one: same epoch again
    for (const k of [7, 8]) await add2(frag(k * T));
    const t2 = (await rec._assemble(r2.id))[0];
    ok("quality switch: main quality kept (7 fragments), the other one noted", t2.fragments === 7 && t2.otherQualities === 1 && t2.gaps.length === 1, { fragments: t2.fragments, other: t2.otherQualities, gaps: t2.gaps });

    // Two players, each anchoring its own time line: B covers 6..16 s but stamps it 0.6 s late (audio too), and it
    // re-fetched fragments 6 and 7 that A also has. The rebuild puts B on A's time line: no hole, no duplicate.
    const r6 = rec.start({});
    let s6 = 0;
    const put = (player, track, buf) => rec.addChunk(r6.id, { track, player, seq: s6++ }, buf);
    const lateV = 54000; // 0.6 s at 90 kHz
    const lateA = 28800; // 0.6 s at 48 kHz
    await put("A", "video", init({ defaultDuration: 3000 }));
    await put("B", "video", init({ defaultDuration: 3001 })); // byte-different init, same codec
    await put("A", "audio", init({ handler: "soun", timescale: 48000, defaultDuration: 1024 }));
    await put("B", "audio", init({ handler: "soun", timescale: 48000, defaultDuration: 1024 }));
    for (const k of [0, 1, 2, 3]) { await put("A", "video", frag(k * T, { fill: k })); await put("A", "audio", frag(k * 96000, { count: 94, dur: 1024, fill: 100 + k })); }
    for (const k of [3, 4, 5, 6, 7]) { await put("B", "video", frag(k * T + lateV, { fill: k })); await put("B", "audio", frag(k * 96000 + lateA, { count: 94, dur: 1024, fill: 100 + k })); }
    const t6 = await rec._assemble(r6.id);
    const starts6 = (file) => { const b = fs.readFileSync(file); return boxes(b).filter((x) => x.type === "moof").map((x) => parseMedia(Buffer.concat([b.subarray(x.start, x.start + x.size), box("mdat")])).start); };
    ok("two players: B moved onto A's time line, the shared fragment kept once, no hole",
      JSON.stringify(starts6(t6[0].file)) === JSON.stringify([0, 1, 2, 3, 4, 5, 6, 7].map((k) => k * T)) && t6[0].gaps.length === 0 && t6[0].otherQualities === 0,
      { video: starts6(t6[0].file).map((v) => v / T), gaps: t6[0].gaps });
    ok("two players: audio aligned the same way", JSON.stringify(starts6(t6[1].file)) === JSON.stringify([0, 1, 2, 3, 4, 5, 6, 7].map((k) => k * 96000)), starts6(t6[1].file));
    ok("covered(): seconds recorded across players", Math.abs(rec.covered(r6.id) - 16.6) < 0.01, rec.covered(r6.id));

    // The player keeps the media's own time stamps (here 1.4 s in) and shifts them with timestampOffset = -1.4:
    // the rebuild writes the time line the player showed (from 0), not the raw one.
    const r7 = rec.start({});
    const raw = 126000; // 1.4 s at 90 kHz
    await rec.addChunk(r7.id, { track: "video", player: "A" }, init());
    for (const k of [0, 1, 2]) await rec.addChunk(r7.id, { track: "video", player: "A", tso: -1.4 }, frag(k * T + raw, { fill: k }));
    const t7 = await rec._assemble(r7.id);
    ok("timestampOffset applied: pieces start at 0, 2, 4 s on the player's time line", JSON.stringify(starts6(t7[0].file)) === JSON.stringify([0, 1, 2].map((k) => k * T)) && t7[0].start === 0, starts6(t7[0].file));
    ok("holes() / covered() use the player's time line", rec.holes(r7.id, 6, 0.5).length === 0 && Math.abs(rec.covered(r7.id) - 6) < 0.01, { holes: rec.holes(r7.id, 6, 0.5), covered: rec.covered(r7.id) });

    // Cancel / stale / closed sessions.
    const r3 = rec.start({});
    rec.cancel(r3.id);
    let gone = null;
    try { await rec.addChunk(r3.id, { track: 0 }, frag(0)); } catch (e) { gone = e.status; }
    ok("a cancelled recording refuses more chunks with 410 (the extension then stops)", gone === 410, gone);
    const r4 = rec.start({});
    ok("stale(): nothing stale right after start", !rec.stale(60000).includes(r4.id) && rec.stale(-1).includes(r4.id));
    let drm = null;
    const r5 = rec.start({});
    await rec.addChunk(r5.id, { track: 0 }, init({ encrypted: true }));
    await rec.addChunk(r5.id, { track: 0 }, frag(0));
    try { await rec.finish(r5.id, { output: path.join(tmp, "x.mp4") }); } catch (e) { drm = e.status; }
    ok("DRM-protected track: finish refuses with a clear error", drm === 422, drm);

    // ---- real FFmpeg run (local only) ---------------------------------------------------------------------
    const ffmpeg = path.join(__dirname, "..", "vendor", "ffmpeg", "ffmpeg.exe");
    if (!fs.existsSync(ffmpeg)) {
      console.log("skip - real recording (vendor/ffmpeg not built here)");
    } else {
      const src = path.join(tmp, "src");
      fs.mkdirSync(src);
      const mk = (args, out) => spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...args, "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-frag_duration", "2000000", out], { windowsHide: true });
      mk(["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=12", "-c:v", "libx264", "-g", "60", "-pix_fmt", "yuv420p"], path.join(src, "v.mp4"));
      mk(["-f", "lavfi", "-i", "sine=frequency=440:duration=12", "-c:a", "aac"], path.join(src, "a.mp4"));
      const split = (file) => {
        const b = fs.readFileSync(file);
        const list = boxes(b);
        const initEnd = list.find((x) => x.type === "moof").start;
        const pieces = [];
        for (let i = 0; i < list.length; i += 1) if (list[i].type === "moof") pieces.push(b.subarray(list[i].start, list[i + 1].start + list[i + 1].size));
        return { init: b.subarray(0, initEnd), pieces };
      };
      const V = split(path.join(src, "v.mp4"));
      const A = split(path.join(src, "a.mp4"));
      const live = createRecorder({ baseDir: path.join(tmp, "live"), ffmpegPath: ffmpeg, logger: { warn() {}, error() {} } });
      const { id: lid } = live.start({});
      let q = 0;
      await live.addChunk(lid, { track: 0, mime: "video/mp4", seq: q++ }, V.init);
      await live.addChunk(lid, { track: 1, mime: "audio/mp4", seq: q++ }, A.init);
      // Interleaved like a player appends, video shuffled with one duplicate.
      const vOrder = V.pieces.map((_, i) => i);
      [vOrder[1], vOrder[2]] = [vOrder[2], vOrder[1]];
      vOrder.splice(3, 0, 3);
      const n = Math.max(vOrder.length, A.pieces.length);
      for (let i = 0; i < n; i += 1) {
        if (i < vOrder.length) await live.addChunk(lid, { track: 0, seq: q++ }, V.pieces[vOrder[i]]);
        if (i < A.pieces.length) await live.addChunk(lid, { track: 1, seq: q++ }, A.pieces[i]);
      }
      const out = path.join(tmp, "out", "Phim thử.mp4");
      const res = await live.finish(lid, { output: out });
      const probe = spawnSync(path.join(path.dirname(ffmpeg), "ffprobe.exe"), ["-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", out], { encoding: "utf8", windowsHide: true });
      const j = JSON.parse(probe.stdout || "{}");
      const types = (j.streams || []).map((s) => s.codec_type).sort().join(",");
      const dur = Number(j.format && j.format.duration);
      ok("real recording: one MP4 with video + audio, ~12 s, no gaps reported", types === "audio,video" && Math.abs(dur - 12) < 0.6 && res.gaps.length === 0 && Math.abs(res.durationSec - 12) < 0.6, { types, dur, res: { durationSec: res.durationSec, gaps: res.gaps } });
      const decode = spawnSync(ffmpeg, ["-v", "error", "-i", out, "-f", "null", "-"], { encoding: "utf8", windowsHide: true });
      ok("real recording decodes without errors", decode.status === 0 && !String(decode.stderr || "").trim(), String(decode.stderr || "").slice(0, 300));
      ok("session folder removed after finishing", !fs.existsSync(path.join(tmp, "live", lid)));

      // Two players on the real stream: A has pieces 0..3, B has 2..end stamped 0.5 s late (both tracks).
      const { id: mid } = live.start({});
      const late = (buf, ts) => shiftTfdt(buf, -Math.round(0.5 * ts));
      await live.addChunk(mid, { track: "video", player: "A" }, V.init);
      await live.addChunk(mid, { track: "audio", player: "A" }, A.init);
      await live.addChunk(mid, { track: "video", player: "B" }, V.init);
      await live.addChunk(mid, { track: "audio", player: "B" }, A.init);
      const vts = parseInit(V.init).timescale;
      const ats = parseInit(A.init).timescale;
      for (let i = 0; i < V.pieces.length; i += 1) {
        if (i <= 3) await live.addChunk(mid, { track: "video", player: "A" }, V.pieces[i]);
        if (i >= 2) await live.addChunk(mid, { track: "video", player: "B" }, late(V.pieces[i], vts));
      }
      for (let i = 0; i < A.pieces.length; i += 1) {
        if (i <= 3) await live.addChunk(mid, { track: "audio", player: "A" }, A.pieces[i]);
        if (i >= 2) await live.addChunk(mid, { track: "audio", player: "B" }, late(A.pieces[i], ats));
      }
      const out2 = path.join(tmp, "out", "Hai trình phát.mp4");
      const res2 = await live.finish(mid, { output: out2 });
      const probe2 = JSON.parse(spawnSync(path.join(path.dirname(ffmpeg), "ffprobe.exe"), ["-v", "error", "-show_entries", "format=duration", "-of", "json", out2], { encoding: "utf8", windowsHide: true }).stdout || "{}");
      const decode2 = spawnSync(ffmpeg, ["-v", "error", "-i", out2, "-f", "null", "-"], { encoding: "utf8", windowsHide: true });
      ok("real recording from two players: ~12 s, no gaps, decodes cleanly",
        Math.abs(Number(probe2.format && probe2.format.duration) - 12) < 0.6 && res2.gaps.length === 0 && decode2.status === 0 && !String(decode2.stderr || "").trim(),
        { dur: probe2.format && probe2.format.duration, gaps: res2.gaps, err: String(decode2.stderr || "").slice(0, 300) });
    }
  } catch (e) {
    ok("unexpected error", false, e.stack || String(e));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(failed ? `\n${failed} FAILED, ${passed} passed` : `\nALL PASSED (${passed})`);
  process.exit(failed ? 1 : 0);
})();
