// E2E for "Tải bằng ViSUBLY" on pages that hide their video (page-recorder.js), against a local mock of such a page:
// an encrypted playlist ("ENC1:" + base64), video pieces hidden in an encrypted chunk of PNG images, decoded only by
// the page's own hls.js loader, a player inside a cross-origin iframe that starts on a click. Runs a throwaway ViSUBLY
// (own runtime folder, own bridge port, downloads into a temp folder), asks it over the bridge to record the page and
// checks the MP4 it writes. Local only (needs Electron, vendor/ffmpeg and an hls.js build):
//   HLSJS=<path to hls.js dist/hls.js> node scripts/e2e-record-page.js [global|private|both]
//   global  = hls.js exposed as window.Hls  -> tier A (hidden players inside the page)
//   private = hls.js bundled privately      -> tier B (hidden copies of the page driving their own player)
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const FFMPEG = path.join(ROOT, "vendor", "ffmpeg", "ffmpeg.exe");
const FFPROBE = path.join(ROOT, "vendor", "ffmpeg", "ffprobe.exe");
const ELECTRON = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const HLSJS = process.env.HLSJS || "";
const MODE = process.argv[2] || "both";
const DURATION = 300; // 5 min: long enough to be split into parts
const KEY = [0x5a, 0x13, 0xc7, 0x2e, 0x91, 0x44, 0x08, 0xbd];

let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed += 1; console.log(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail !== undefined ? `  -> ${JSON.stringify(detail)}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const xor = (buf) => { const out = Buffer.from(buf); for (let i = 0; i < out.length; i += 1) out[i] ^= KEY[i % KEY.length]; return out; };

if (!fs.existsSync(FFMPEG) || !fs.existsSync(ELECTRON) || !HLSJS || !fs.existsSync(HLSJS)) {
  console.log("skip - needs vendor/ffmpeg, node_modules/electron and HLSJS=<hls.js path>");
  process.exit(0);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-e2e-rec-"));

// ---- media: two qualities, 6 s TS pieces ----
function makeMedia() {
  const levels = [{ name: "v0", size: "426x240", rate: "300k" }, { name: "v1", size: "640x360", rate: "600k" }];
  for (const l of levels) {
    const dir = path.join(work, "media", l.name);
    fs.mkdirSync(dir, { recursive: true });
    const r = spawnSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", `testsrc2=size=${l.size}:rate=24:duration=${DURATION}`, "-f", "lavfi", "-i", `sine=frequency=440:duration=${DURATION}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-b:v", l.rate, "-g", "48", "-keyint_min", "48", "-sc_threshold", "0", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "64k", "-f", "hls", "-hls_time", "6", "-hls_playlist_type", "vod",
      "-hls_segment_filename", path.join(dir, "seg%03d.ts"), path.join(dir, "index.m3u8")], { windowsHide: true });
    if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
  }
  return levels;
}

// ---- PNG with the TS piece encrypted in a private "tsXd" chunk ----
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}
const IHDR = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
const wrapPng = (ts) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", IHDR), chunk("tsXd", xor(ts)), chunk("IEND", Buffer.alloc(0))]);
const enc = (text) => "ENC1:" + xor(Buffer.from(text, "utf8")).toString("base64");

// ---- the page's own (private) player code ----
const PLAYER = `
  (function (Hls) {
    var KEY = ${JSON.stringify(KEY)};
    function unxor(u8) { var out = new Uint8Array(u8.length); for (var i = 0; i < u8.length; i++) out[i] = u8[i] ^ KEY[i % KEY.length]; return out; }
    function decText(t) { var b = atob(t.slice(5)); var u = new Uint8Array(b.length); for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return new TextDecoder().decode(unxor(u)); }
    function unwrapPng(ab) {
      var dv = new DataView(ab), o = 8;
      while (o + 8 <= ab.byteLength) {
        var len = dv.getUint32(o), type = String.fromCharCode(dv.getUint8(o + 4), dv.getUint8(o + 5), dv.getUint8(o + 6), dv.getUint8(o + 7));
        if (type === "tsXd") return unxor(new Uint8Array(ab, o + 8, len)).buffer;
        o += 12 + len;
      }
      throw new Error("no piece");
    }
    function makeLoader(H) {
      var Base = H.DefaultConfig.loader;
      return class extends Base {
        load(context, config, callbacks) {
          var ok = callbacks.onSuccess;
          var cb = Object.assign({}, callbacks, { onSuccess: function (response, stats, ctx, net) {
            if (typeof response.data === "string" && response.data.indexOf("ENC1:") === 0) response.data = decText(response.data);
            else if (response.data instanceof ArrayBuffer) response.data = unwrapPng(response.data);
            ok(response, stats, ctx, net);
          } });
          super.load(context, config, cb);
        }
      };
    }
    var v = document.getElementById("v");
    document.querySelector(".btn-play").addEventListener("click", function () {
      this.remove();
      // maxMaxBufferLength: a real film (1-2 h, a few Mbit/s) never fits hls.js's forward buffer; this 5-minute
      // low-bit-rate clip would, so cap it the way a long film is capped in practice (about a minute ahead).
      var hls = new Hls({ loader: makeLoader(Hls), startPosition: -1, maxMaxBufferLength: 60 });
      hls.loadSource("/stream/master");
      hls.attachMedia(v);
      v.muted = true;
      v.play().catch(function () {});
    });
  })(Hls);`;

function embedHtml(kind) {
  const head = kind === "private"
    ? `<script src="/static/private.js" defer></script>`
    : `<script src="/static/hls.js"></script><script src="/static/player.js" defer></script>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>player</title>
<style>body{margin:0;background:#000}#wrap{position:relative;width:100vw;height:100vh}video{width:100%;height:100%}
.btn-play{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#fff;font:700 48px sans-serif;cursor:pointer}</style>
${head}</head><body><div id="wrap"><video id="v" playsinline></video><div class="btn-play">&#9654;</div></div></body></html>`;
}

function startServer(levels) {
  const hlsSrc = fs.readFileSync(HLSJS, "utf8");
  const privateJs = `(function(){var module={exports:{}};var exports=module.exports;\n${hlsSrc}\n;var Hls=module.exports;${PLAYER}})();`;
  const master = ["#EXTM3U", "#EXT-X-VERSION:3",
    ...levels.flatMap((l) => [`#EXT-X-STREAM-INF:BANDWIDTH=${parseInt(l.rate, 10) * 1000 + 64000},RESOLUTION=${l.size},CODECS="avc1.42c01e,mp4a.40.2"`, `/stream/${l.name}`])].join("\n");
  const pngs = new Map();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const send = (code, type, body) => { res.writeHead(code, { "Content-Type": type, "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" }); res.end(body); };
    if (u.pathname === "/xem/phim") {
      const kind = u.searchParams.get("kind") || "global";
      return send(200, "text/html; charset=utf-8", `<!doctype html><html><head><meta charset="utf-8"><title>Phim thử ${kind}</title></head>
<body style="margin:0;font-family:sans-serif"><h1 style="margin:12px">Phim thử ${kind}</h1>
<iframe src="http://localhost:${server.address().port}/embed?kind=${kind}" width="960" height="540" allow="autoplay; fullscreen" style="border:0;display:block;margin:0 auto"></iframe></body></html>`);
    }
    if (u.pathname === "/embed") return send(200, "text/html; charset=utf-8", embedHtml(u.searchParams.get("kind")));
    if (u.pathname === "/static/hls.js") return send(200, "text/javascript", hlsSrc);
    if (u.pathname === "/static/player.js") return send(200, "text/javascript", PLAYER);
    if (u.pathname === "/static/private.js") return send(200, "text/javascript", privateJs);
    if (u.pathname === "/stream/master") return send(200, "text/plain", enc(master));
    const lv = u.pathname.match(/^\/stream\/(v\d)$/);
    if (lv) {
      const text = fs.readFileSync(path.join(work, "media", lv[1], "index.m3u8"), "utf8").replace(/^(seg\d+)\.ts$/gm, `/img/${lv[1]}/$1.png`);
      return send(200, "text/plain", enc(text));
    }
    const img = u.pathname.match(/^\/img\/(v\d)\/(seg\d+)\.png$/);
    if (img) {
      const key = `${img[1]}/${img[2]}`;
      if (!pngs.has(key)) pngs.set(key, wrapPng(fs.readFileSync(path.join(work, "media", img[1], `${img[2]}.ts`))));
      server.stats.pieces += 1;
      return send(200, "image/png", pngs.get(key));
    }
    send(404, "text/plain", "not found");
  });
  server.stats = { pieces: 0 };
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// ---- a throwaway ViSUBLY ----
async function startApp() {
  const runtime = path.join(work, "runtime");
  const userData = path.join(runtime, "user-data");
  const out = path.join(work, "out");
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(out, { recursive: true });
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(path.join(userData, "capture-tokens.json"), JSON.stringify({ tokens: [{ hash: crypto.createHash("sha256").update(token).digest("hex"), clientName: "e2e", createdAt: Date.now() }] }));
  fs.writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ downloadDir: out, captureBridgeEnabled: true, captureBridgePort: 47690, seasonalTheme: false }));
  const log = fs.openSync(path.join(work, "app.log"), "w");
  // VISUBLY_APP_EXE=<dist/win-unpacked/Visubly Studio.exe> checks the packaged build (asar paths, preload) instead of the source.
  const exe = process.env.VISUBLY_APP_EXE;
  const child = spawn(exe || ELECTRON, exe ? [] : [ROOT], { env: { ...process.env, VISUBLY_RUNTIME_DIR: runtime, VISUBLY_NO_SPLASH: "1" }, stdio: ["ignore", log, log], windowsHide: true });
  let port = 0;
  for (let i = 0; i < 80 && !port; i += 1) {
    await sleep(500);
    for (const p of [47690, 47691, 47692, 47693]) {
      try {
        const r = await fetch(`http://127.0.0.1:${p}/v1/ping`, { headers: { "X-Visubly-Token": token } });
        const j = await r.json();
        if (j.paired) { port = p; break; }
      } catch { /* not yet */ }
    }
  }
  if (!port) throw new Error("the throwaway ViSUBLY did not start its bridge");
  return { child, port, token, userData, out };
}

async function recordOnce(app, server, kind) {
  const pageUrl = `http://127.0.0.1:${server.address().port}/xem/phim?kind=${kind}`;
  const t0 = Date.now();
  server.stats.pieces = 0;
  const r = await fetch(`http://127.0.0.1:${app.port}/v1/record/page`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Visubly-Token": app.token },
    body: JSON.stringify({ pageUrl, pageTitle: `Phim thử ${kind}`, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" }),
  });
  const j = await r.json();
  check(`${kind}: bridge accepts the page (202)`, r.status === 202 && j.id, { status: r.status, j });
  if (!j.id) return;
  let item = null;
  let last = "";
  for (let i = 0; i < 480; i += 1) {
    await sleep(1000);
    try { item = JSON.parse(fs.readFileSync(path.join(app.userData, "download-queue.json"), "utf8")).items.find((x) => x.id === j.id); } catch { continue; }
    if (!item) continue;
    const rec = item.recording || {};
    const line = `${item.status} tier=${rec.tier || "-"} ${Math.round(rec.covered || 0)}/${Math.round(rec.d || 0)}s parts=${rec.parts || 0}`;
    if (line !== last) { console.log(`  · ${((Date.now() - t0) / 1000).toFixed(0)}s ${line}`); last = line; }
    if (["done", "failed", "canceled"].includes(item.status)) break;
  }
  const secs = (Date.now() - t0) / 1000;
  console.log(`  · log:\n    ${(item && item.logs || []).slice(-14).join("\n    ")}`);
  check(`${kind}: recording finished`, item && item.status === "done", item && { status: item.status, error: item.error });
  if (!item || item.status !== "done") return;
  const wantTier = kind === "private" ? /^(B|C)$/ : /^A$/;
  check(`${kind}: tier ${kind === "private" ? "B/C" : "A"} used`, wantTier.test((item.recording || {}).tier || ""), item.recording);
  check(`${kind}: written into the chosen download folder`, item.output && path.dirname(item.output) === app.out && fs.existsSync(item.output), item.output);
  const probe = JSON.parse(spawnSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration:stream=codec_type,height", "-of", "json", item.output], { encoding: "utf8", windowsHide: true }).stdout || "{}");
  const dur = Number(probe.format && probe.format.duration);
  const types = (probe.streams || []).map((s) => s.codec_type).sort().join(",");
  const height = Math.max(0, ...(probe.streams || []).map((s) => s.height || 0));
  check(`${kind}: MP4 with video + audio, full length (${DURATION}s)`, types === "audio,video" && Math.abs(dur - DURATION) < 2, { types, dur });
  check(`${kind}: best quality (360p) recorded`, height === 360, { height });
  const decode = spawnSync(FFMPEG, ["-v", "error", "-i", item.output, "-f", "null", "-"], { encoding: "utf8", windowsHide: true });
  const errs = String(decode.stderr || "").trim().split(/\r?\n/).filter(Boolean);
  check(`${kind}: decodes cleanly`, decode.status === 0 && errs.length === 0, errs.slice(0, 5));
  check(`${kind}: no gaps reported`, !((item.recording || {}).gaps), item.recording);
  // Parts come from different players: time stamps must run on without jumps, and sound must stay with the picture.
  const packets = (sel) => spawnSync(FFPROBE, ["-v", "error", "-select_streams", sel, "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0", item.output], { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
    .stdout.trim().split(/\r?\n/).map((l) => l.split(",").map(Number)).filter((x) => Number.isFinite(x[0])).sort((a, b) => a[0] - b[0]);
  const jumps = (list) => { let worst = 0; let at = 0; for (let i = 1; i < list.length; i += 1) { const gap = list[i][0] - (list[i - 1][0] + (list[i - 1][1] || 0)); if (Math.abs(gap) > Math.abs(worst)) { worst = gap; at = list[i][0]; } } return { worst: Math.round(worst * 1000) / 1000, at: Math.round(at * 10) / 10 }; };
  const vp = packets("v:0");
  const ap = packets("a:0");
  const vj = jumps(vp);
  const aj = jumps(ap);
  check(`${kind}: video time stamps continuous (no jump > 0.1 s)`, Math.abs(vj.worst) <= 0.1, vj);
  check(`${kind}: audio time stamps continuous (no jump > 0.1 s)`, Math.abs(aj.worst) <= 0.1, aj);
  const vEnd = vp.length ? vp[vp.length - 1][0] : 0;
  const aEnd = ap.length ? ap[ap.length - 1][0] : 0;
  check(`${kind}: sound stays with the picture (start and end within 0.15 s)`, vp.length && ap.length && Math.abs(vp[0][0] - ap[0][0]) < 0.15 && Math.abs(vEnd - aEnd) < 0.15, { vStart: vp[0] && vp[0][0], aStart: ap[0] && ap[0][0], vEnd, aEnd });
  console.log(`  · ${kind}: ${secs.toFixed(0)} s for a ${DURATION} s video (${(DURATION / secs).toFixed(1)}x real time), ${server.stats.pieces} pieces fetched`);
}

(async () => {
  let app = null;
  let server = null;
  try {
    const levels = makeMedia();
    server = await startServer(levels);
    app = await startApp();
    if (MODE === "global" || MODE === "both") await recordOnce(app, server, "global");
    if (MODE === "private" || MODE === "both") await recordOnce(app, server, "private");
    const leftovers = fs.existsSync(path.join(app.userData, "recordings")) ? fs.readdirSync(path.join(app.userData, "recordings")) : [];
    check("no recording leftovers in the runtime folder", leftovers.length === 0, leftovers);
  } catch (e) {
    check("unexpected error", false, e.stack || String(e));
  } finally {
    if (app) { try { app.child.kill(); } catch { /* ignore */ } }
    if (server) server.close();
    await sleep(1500);
    if (!failed) fs.rmSync(work, { recursive: true, force: true });
    else console.log(`(kept ${work} for a look)`);
  }
  console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
  process.exit(failed ? 1 : 0);
})();
