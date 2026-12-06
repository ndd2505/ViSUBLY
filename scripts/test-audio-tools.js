// Tests src/main/audio-tools.js: settings sanitizer, HLS codec check and, when the bundled ffmpeg/ffprobe exist,
// probing a Dolby Digital 5.1 file, adding the AAC 5.1 track (MP4 and MKV) and measuring loudness.
// Usage: node scripts/test-audio-tools.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const tools = require("../src/main/audio-tools");
const { resolveFfmpegPath, resolveFfprobePath } = require("../src/main/ffmpeg-path");

let passed = 0;
const results = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    results.push(`ok   ${name}`);
  } catch (error) {
    results.push(`FAIL ${name}\n     ${error.stack || error.message}`);
    process.exitCode = 1;
  }
}

(async () => {
  await test("defaults and sanitizer", () => {
    const d = tools.sanitizeAudioSettings({});
    assert.strictEqual(d.follow, true);
    assert.strictEqual(d.pause, true);
    assert.strictEqual(d.autoAdd, true);
    assert.strictEqual(d.defaultMode, "movie");
    const s = tools.sanitizeAudioSettings({
      device: "Headphones (WH-1000XM4 Stereo)",
      profiles: { "Headphones (WH-1000XM4 Stereo)": "sony", bad: "nope", "x": "c-abcd12" },
      modes: { a: "night", b: "loud" },
      kinds: { k: "tv", j: "car" },
      defaultMode: "voice",
      edits: { sony: { eq: [20, -20, 1.4, "x"], lowCut: 80, voice: 99, surround: 1, comp: 5 }, evil: { eq: [] } },
      custom: [{ id: "c-abc123", name: "  Của tôi ", eq: [1, 2], lowCut: 33 }, { id: "../x", name: "bad" }],
      boost: true, level: false, virtual: "yes"
    });
    assert.strictEqual(s.device, "Headphones (WH-1000XM4 Stereo)");
    assert.deepStrictEqual(s.profiles, { "Headphones (WH-1000XM4 Stereo)": "sony", x: "c-abcd12" });
    assert.deepStrictEqual(s.modes, { a: "night" });
    assert.deepStrictEqual(s.kinds, { k: "tv" });
    assert.strictEqual(s.defaultMode, "voice");
    assert.deepStrictEqual(s.edits.sony, { eq: [12, -12, 1, 0, 0, 0, 0, 0, 0, 0], lowCut: 80, voice: 8, surround: true, comp: 2 });
    assert.ok(!("evil" in s.edits));
    assert.strictEqual(s.custom.length, 1);
    assert.strictEqual(s.custom[0].name, "Của tôi");
    assert.strictEqual(s.custom[0].lowCut, 0);
    assert.strictEqual(s.boost, true);
    assert.strictEqual(s.level, false);
    assert.strictEqual(s.virtual, false, "non-boolean ignored");
    // Partial updates keep the rest.
    const t = tools.sanitizeAudioSettings({ pause: false }, s);
    assert.strictEqual(t.pause, false);
    assert.strictEqual(t.device, s.device);
    assert.deepStrictEqual(t.profiles, s.profiles);
  });

  await test("HLS CODECS: Dolby / DTS detected, AAC not", () => {
    assert.strictEqual(tools.hlsUnplayableAudio("avc1.640028,mp4a.40.2"), null);
    assert.strictEqual(tools.hlsUnplayableAudio("avc1.640028,ec-3").codec, "eac3");
    assert.strictEqual(tools.hlsUnplayableAudio("hvc1.2.4.L123.B0,ac-3").codec, "ac3");
    assert.strictEqual(tools.hlsUnplayableAudio("avc1.64001f,dtsc").codec, "dts");
    assert.strictEqual(tools.hlsUnplayableAudio("unknown"), null);
    assert.strictEqual(tools.hlsUnplayableAudio(""), null);
  });

  await test("labels and cost", () => {
    assert.strictEqual(tools.codecLabel("eac3", ""), "Dolby Digital Plus (E-AC-3)");
    assert.strictEqual(tools.codecLabel("dts", "DTS-HD MA"), "DTS-HD Master Audio");
    assert.strictEqual(tools.channelText(6), "5.1");
    const c = tools.addTrackCost(7200, 6);
    assert.ok(c.extraMb > 350 && c.extraMb < 450, `≈ 400 MB for 2 h, got ${c.extraMb}`);
    assert.strictEqual(c.seconds, 180);
  });

  const ffmpeg = resolveFfmpegPath();
  const ffprobe = resolveFfprobePath();
  if (!ffmpeg || !ffprobe) {
    results.push("skip ffmpeg tests (no bundled ffmpeg; run npm run build:vendor)");
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-audio-"));
    const make = (file, extra) => {
      const r = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=duration=4:size=320x180:rate=25",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=4:sample_rate=48000",
        ...extra, "-shortest", file], { encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
    };
    try {
      const mp4 = path.join(dir, "dolby sample.mp4");
      make(mp4, ["-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "ac3", "-ac", "6", "-b:a", "384k"]);
      const mkv = path.join(dir, "dts sample.mkv");
      const srt = path.join(dir, "s.srt");
      fs.writeFileSync(srt, "1\n00:00:00,000 --> 00:00:02,000\nXin chào\n");
      const r2 = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=duration=4:size=320x180:rate=25",
        "-f", "lavfi", "-i", "sine=frequency=330:duration=4:sample_rate=48000", "-i", srt,
        "-map", "0:v", "-map", "1:a", "-map", "2:s", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "dca", "-strict", "-2", "-ac", "6", "-c:s", "srt", "-shortest", mkv], { encoding: "utf8" });
      if (r2.status !== 0) throw new Error(r2.stderr);
      const aac = path.join(dir, "normal.mp4");
      make(aac, ["-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2"]);

      await test("probe: AC-3 5.1 needs the fix, AAC does not", async () => {
        const a = await tools.probeAudio(ffprobe, mp4);
        assert.strictEqual(a.needsFix, true);
        assert.strictEqual(a.main.codec, "ac3");
        assert.strictEqual(a.main.channels, 6);
        assert.strictEqual(a.main.label, "Dolby Digital (AC-3)");
        assert.ok(a.duration > 3.5);
        const b = await tools.probeAudio(ffprobe, aac);
        assert.strictEqual(b.needsFix, false);
      });

      await test("add AAC 5.1 track to MP4: AAC first + default, AC-3 kept, picture copied", async () => {
        const before = await tools.probeAudio(ffprobe, mp4);
        let last = null;
        const r = await tools.addAacTrack({ ffmpeg, ffprobe, input: mp4, onProgress: (p) => { last = p; } });
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.path, mp4);
        assert.ok(last && last.percent > 50, `progress reported (${last && last.percent})`);
        const after = await tools.probeAudio(ffprobe, mp4);
        assert.strictEqual(after.needsFix, false);
        assert.strictEqual(after.streams.length, 2);
        assert.strictEqual(after.streams[0].codec, "aac");
        assert.strictEqual(after.streams[0].channels, 6);
        assert.strictEqual(after.streams[0].isDefault, true);
        assert.strictEqual(after.streams[1].codec, "ac3");
        assert.ok(Math.abs(after.duration - before.duration) < 0.3);
        const v = spawnSync(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0", mp4], { encoding: "utf8" });
        assert.strictEqual(v.stdout.trim(), "h264");
        assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => /visubly-(aac|old)/.test(f)), [], "no temp files left");
      });

      await test("add track to MKV keeps DTS and the subtitle", async () => {
        const r = await tools.addAacTrack({ ffmpeg, ffprobe, input: mkv });
        assert.strictEqual(r.ok, true);
        const after = await tools.probeAudio(ffprobe, mkv);
        assert.strictEqual(after.streams[0].codec, "aac");
        assert.strictEqual(after.streams[1].codec, "dts");
        const s = spawnSync(ffprobe, ["-v", "error", "-select_streams", "s", "-show_entries", "stream=codec_name", "-of", "csv=p=0", mkv], { encoding: "utf8" });
        assert.strictEqual(s.stdout.trim(), "subrip");
      });

      await test("a file that does not need it is left alone", async () => {
        const st = fs.statSync(aac);
        const r = await tools.addAacTrack({ ffmpeg, ffprobe, input: aac });
        assert.strictEqual(r.skipped, true);
        assert.strictEqual(fs.statSync(aac).mtimeMs, st.mtimeMs);
      });

      await test("loudness: a sine measures, the cache reuses it", async () => {
        const lufs = await tools.measureLoudness(ffmpeg, aac);
        assert.ok(typeof lufs === "number" && lufs < -5 && lufs > -40, `LUFS ${lufs}`);
        const cache = new tools.LoudnessCache(path.join(dir, "cache.json"));
        const a = await cache.get(ffmpeg, aac);
        assert.ok(Math.abs(a - lufs) < 0.01);
        const again = new tools.LoudnessCache(path.join(dir, "cache.json"));
        assert.ok(Object.keys(again.map).length === 1, "saved to disk");
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log(results.join("\n"));
  console.log(process.exitCode ? `\nFAILED (${passed} passed)` : `\nALL PASSED (${passed})`);
})();
