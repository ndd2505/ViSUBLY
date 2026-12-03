// Unit tests for src/main/video-enhance.js: GPU capability detection, driver parsing, crash guard.
// Usage: node scripts/test-video-enhance.js
const fs = require("fs");
const os = require("os");
const path = require("path");
const ve = require("../src/main/video-enhance");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${detail ? "  (" + detail + ")" : ""}`);
const hw = { gpu_compositing: "enabled", video_decode: "enabled" };
const gpu = (vendorId, renderer, driverVersion = "32.0.16.1088", active = true) => ({
  gpuDevice: [{ active, vendorId, deviceId: 1, driverVersion }],
  auxAttributes: { glRenderer: renderer }
});
const detect = (gpuInfo, featureStatus = hw, platform = "win32") => ve.detectEnhanceSupport({ platform, gpuInfo, featureStatus });

// Driver versions
check("driver 32.0.16.1088 -> 610.88", ve.nvidiaDriverVersion("32.0.16.1088") === 610.88);
check("driver 31.0.15.3118 -> 531.18", ve.nvidiaDriverVersion("31.0.15.3118") === 531.18);
check("driver 30.0.14.7212 -> 472.12", ve.nvidiaDriverVersion("30.0.14.7212") === 472.12);
check("bad driver string -> null", ve.nvidiaDriverVersion("abc") === null && ve.nvidiaDriverVersion("") === null);
check("gpu name from ANGLE string", ve.gpuNameFromRenderer("ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x000024C7) Direct3D11 vs_5_0 ps_5_0, D3D11-32.0.16.1088)") === "NVIDIA GeForce RTX 3060");

// Detection
const rtx = detect(gpu(0x10de, "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x000024C7) Direct3D11 vs_5_0 ps_5_0, D3D11-32.0.16.1088)"));
check("RTX 3060 + new driver -> NVIDIA VSR", rtx.supported && rtx.tech === "nvidia-vsr" && rtx.driver === 610.88 && rtx.gpu === "NVIDIA GeForce RTX 3060");
const rtx40 = detect(gpu(0x10de, "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Laptop GPU (0x00002860) Direct3D11 vs_5_0 ps_5_0, D3D11-31.0.15.5222)", "31.0.15.5222"));
check("RTX 4070 Laptop -> supported", rtx40.supported);
const quadro = detect(gpu(0x10de, "ANGLE (NVIDIA, NVIDIA RTX A2000 (0x00002531) Direct3D11 vs_5_0 ps_5_0, D3D11-32.0.15.6094)", "32.0.15.6094"));
check("RTX A2000 workstation -> supported", quadro.supported);
const oldDriver = detect(gpu(0x10de, "ANGLE (NVIDIA, NVIDIA GeForce RTX 2060 (0x00001F08) Direct3D11 vs_5_0 ps_5_0, D3D11-30.0.15.1179)", "30.0.15.1179"));
check("RTX 2060 + driver 511.79 -> unsupported (driver)", !oldDriver.supported && /Driver NVIDIA 511\.79/.test(oldDriver.reason), oldDriver.reason);
const gtx = detect(gpu(0x10de, "ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER (0x000021C4) Direct3D11 vs_5_0 ps_5_0, D3D11-32.0.16.1088)"));
check("GTX 1660 -> unsupported (needs RTX)", !gtx.supported && /RTX/.test(gtx.reason));
const arc = detect(gpu(0x8086, "ANGLE (Intel, Intel(R) Arc(TM) A770 Graphics (0x000056A0) Direct3D11 vs_5_0 ps_5_0, D3D11-31.0.101.5186)", "31.0.101.5186"));
check("Intel Arc -> Intel VSR (experimental)", arc.supported && arc.tech === "intel-vsr");
const xe = detect(gpu(0x8086, "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x00009A49) Direct3D11 vs_5_0 ps_5_0, D3D11-31.0.101.4502)", "31.0.101.4502"));
check("Intel Iris Xe -> supported", xe.supported);
const uhd = detect(gpu(0x8086, "ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E92) Direct3D11 vs_5_0 ps_5_0, D3D11-31.0.101.2111)", "31.0.101.2111"));
check("Intel UHD 630 -> unsupported", !uhd.supported);
const amd = detect(gpu(0x1002, "ANGLE (AMD, AMD Radeon RX 6700 XT (0x000073DF) Direct3D11 vs_5_0 ps_5_0, D3D11-31.0.24027.1012)", "31.0.24027.1012"));
check("AMD -> unsupported with hint", !amd.supported && /AMD/.test(amd.reason));
check("software rendering -> unsupported", !detect(gpu(0x10de, "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11)"), { gpu_compositing: "disabled_software", video_decode: "disabled_software" }).supported);
check("video decode off -> unsupported", !detect(gpu(0x10de, "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11)"), { gpu_compositing: "enabled", video_decode: "disabled_software" }).supported);
check("no GPU device -> unsupported", !detect({ gpuDevice: [{ active: false, vendorId: 0 }] }).supported);
check("macOS -> unsupported", !detect(gpu(0x10de, "RTX"), hw, "darwin").supported);
check("hybrid laptop uses the active GPU", detect({ gpuDevice: [{ active: false, vendorId: 0x8086, driverVersion: "31.0.101.2111" }, { active: true, vendorId: 0x10de, driverVersion: "32.0.16.1088" }], auxAttributes: { glRenderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3050 Laptop GPU (0x000025A2) Direct3D11 vs_5_0 ps_5_0)" } }).supported);

// Crash guard / launch plan
const fresh = ve.planLaunch({ settingOn: true, guard: { startupPending: false, disabledReason: "" } });
check("normal launch with setting on -> enhance on, pending set", fresh.enhanceOnLaunch && fresh.guard.startupPending && !fresh.disabledNow);
const crashed = ve.planLaunch({ settingOn: true, guard: { startupPending: true, disabledReason: "" } });
check("previous launch never became stable -> start without enhancement", !crashed.enhanceOnLaunch && crashed.disabledNow && crashed.guard.disabledReason === "startup-crash" && !crashed.guard.startupPending);
const off = ve.planLaunch({ settingOn: false, guard: { startupPending: true, disabledReason: "gpu-crash" } });
check("setting off -> no enhancement, reason kept", !off.enhanceOnLaunch && !off.disabledNow && off.guard.disabledReason === "gpu-crash" && !off.guard.startupPending);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-guard-"));
const file = path.join(dir, "gpu-guard.json");
check("missing guard file reads as clean", JSON.stringify(ve.readGuard(file)) === JSON.stringify({ startupPending: false, disabledReason: "" }));
ve.writeGuard(file, { startupPending: true, disabledReason: "stutter" });
check("guard round-trips", ve.readGuard(file).startupPending === true && ve.readGuard(file).disabledReason === "stutter");
fs.writeFileSync(file, "{broken");
check("corrupt guard file reads as clean", ve.readGuard(file).startupPending === false);
fs.rmSync(dir, { recursive: true, force: true });
check("feature switches", ve.FEATURES_ON.includes("NvidiaVpSuperResolution") && ve.FEATURES_OFF.includes("NvidiaVpTrueHDR"));

// Player CSS must keep the video overlay-eligible: a backdrop-filter / blend mode on anything drawn
// over the picture makes Chromium composite the video itself, which switches RTX VSR off (measured).
const css = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const blockers = [];
for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
  const selector = match[1].trim();
  if (/player|subtitle|enhance/.test(selector) && /(^|;|\s)(-webkit-)?(backdrop-filter|mix-blend-mode)\s*:/.test(match[2])) blockers.push(selector.replace(/\s+/g, " "));
}
check("no backdrop-filter / mix-blend-mode over the player (keeps RTX VSR on)", blockers.length === 0, blockers.join(" | "));

// nvidia-smi load lines (main.js "video:watchGpu")
check("nvidia-smi line parsed", JSON.stringify(ve.parseGpuLoad("92, 168.73, 170.00")) === JSON.stringify({ util: 92, power: 168.73, limit: 170 }));
check("laptop without power reading", JSON.stringify(ve.parseGpuLoad("13, [N/A], [N/A]")) === JSON.stringify({ util: 13, power: null, limit: null }));
check("junk line ignored", ve.parseGpuLoad("") === null && ve.parseGpuLoad("No devices were found") === null);

// Live status in the player (src/renderer/enhance-live.js): thresholds measured on an RTX 3060 (HANDOFF §6)
const live = require("../src/renderer/enhance-live.js");
const base = { effective: true, tech: "nvidia-vsr", shortLabel: "RTX", techLabel: "NVIDIA RTX Video Super Resolution", playing: true, dpr: 1 };
const at = (srcW, srcH, boxW, boxH, extra = {}) => live.enhanceLiveState({ ...base, srcW, srcH, boxW, boxH, ...extra });
check("feature off -> no chip", !live.enhanceLiveState({ ...base, effective: false }).show);
let st = at(1280, 720, 1920, 1080);
check("720p fullscreen on 1080p -> upscale, active", st.mode === "upscale" && st.active && st.label === "Nâng nét RTX · 720p→1080p" && st.scale === 1.5, JSON.stringify(st));
st = at(1280, 720, 1614, 428);
check("720p in a small window (761x428) -> idle, says why", st.mode === "idle" && !st.active && st.label === "RTX nghỉ" && /nhỏ hơn độ phân giải gốc/.test(st.detail) && /761×428/.test(st.detail), JSON.stringify(st));
st = at(1920, 1080, 1920, 1080);
check("1080p at 1:1 -> native cleanup, active", st.mode === "native" && st.active && st.label === "Khử nhiễu RTX");
check("1918 px for a 1920 px source still counts as 1:1", at(1920, 1080, 1918, 1079).mode === "native");
check("90 % of the source -> idle (measured: idle clocks)", at(1920, 1080, 1728, 972).mode === "idle");
check("240p upscaled -> idle (driver ignores < 360p, measured)", at(426, 240, 1920, 1080).mode === "idle" && /360p/.test(at(426, 240, 1920, 1080).detail));
check("360p upscaled -> upscale", at(640, 360, 1920, 1080).mode === "upscale");
check("4K source on a 4K screen -> idle (> 1440p)", at(3840, 2160, 3840, 2160).mode === "idle" && /1440p/.test(at(3840, 2160, 3840, 2160).detail));
check("devicePixelRatio counts: 720p in 1280 css px at 150 % -> upscale", at(1280, 720, 1280, 720, { dpr: 1.5 }).mode === "upscale");
check("paused -> same mode, not active", at(1280, 720, 1920, 1080, { playing: false }).mode === "upscale" && !at(1280, 720, 1920, 1080, { playing: false }).active);
check("on battery -> idle", at(1280, 720, 1920, 1080, { onBattery: true }).mode === "idle" && /pin/.test(at(1280, 720, 1920, 1080, { onBattery: true }).detail));
check("guard paused -> idle 'tạm nghỉ'", at(1920, 1080, 1920, 1080, { guardPaused: true }).label === "RTX tạm nghỉ");
check("Intel at 1:1 -> idle (super resolution only)", at(1920, 1080, 1920, 1080, { tech: "intel-vsr", shortLabel: "Intel" }).mode === "idle");
check("no picture yet -> idle", at(0, 0, 1920, 1080).mode === "idle");
check("line labels", live.enhLinesLabel(1918, 1079) === "1080p" && live.enhLinesLabel(761, 428) === "428p" && live.enhLinesLabel(720, 1280) === "720p");

// Stutter guard: 5 s windows
const win = (extra = {}) => ({ active: true, frames: 290, missed: 0, util: 40, powerRatio: 0.3, ...extra });
const run = (samples, g = live.enhanceGuardFresh()) => {
  const actions = [];
  for (const sample of samples) {
    const r = live.enhanceGuardStep(g, sample);
    g = r.g;
    actions.push(r.action);
  }
  return { g, actions };
};
let r = run([win(), win(), win(), win()]);
check("720p upscale load (37 %, 26 % power) -> never pauses", r.actions.every((a) => a === null) && r.g.phase === "watch");
r = run([win({ util: 92, powerRatio: 0.99 }), win({ util: 89, powerRatio: 0.99 })]);
check("1080p60 1:1 at the power limit -> pause after two windows", JSON.stringify(r.actions) === JSON.stringify([null, "pause"]) && r.g.reason === "gpu");
r = run([win({ util: 92, powerRatio: 0.99 }), win(), win({ util: 92, powerRatio: 0.99 })]);
check("one hot window alone does not pause", r.actions.every((a) => a === null));
r = run([win({ util: 95, powerRatio: 0.99 }), win({ util: 95, powerRatio: 0.99 }), win({ active: false, util: null, powerRatio: null }), win({ active: false, util: null, powerRatio: null })]);
check("paused for GPU load -> held after the check windows", JSON.stringify(r.actions) === JSON.stringify([null, "pause", null, "hold"]) && r.g.phase === "held");
r = run([win({ util: null, powerRatio: null, missed: 15 }), win({ util: null, powerRatio: null, missed: 12 })]);
check("missed frames >= 2 % without GPU readings -> pause", r.actions[1] === "pause" && r.g.reason === "miss");
let missPaused = r.g;
r = run([win({ active: false, util: null, powerRatio: null, missed: 1 }), win({ active: false, util: null, powerRatio: null, missed: 0 })], missPaused);
check("missed frames gone without it -> hold", r.actions[1] === "hold");
r = run([win({ active: false, util: null, powerRatio: null, missed: 12 }), win({ active: false, util: null, powerRatio: null, missed: 14 })], missPaused);
check("still missing frames without it -> not its fault: resume, stop judging by missed frames", r.actions[1] === "resume" && r.g.phase === "watch" && r.g.noMissTrigger);
const afterResume = run([win({ util: null, powerRatio: null, missed: 20 }), win({ util: null, powerRatio: null, missed: 20 })], r.g);
check("after that, missed frames alone no longer pause", afterResume.actions.every((a) => a === null));
r = run([win({ frames: 30, util: 99, powerRatio: 1 }), win({ frames: 30, util: 99, powerRatio: 1 })]);
check("too few frames (paused / seeking) -> no verdict", r.actions.every((a) => a === null));

console.log(results.join("\n"));
const failed = results.filter((r) => r.startsWith("FAIL")).length;
console.log(failed ? `${failed} FAILED` : `ALL PASSED (${results.length})`);
process.exit(failed ? 1 : 0);
