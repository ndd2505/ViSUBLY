const fs = require("node:fs");
const path = require("node:path");

const required = [
  "src/main/main.js",
  "src/main/preload.js",
  "src/renderer/index.html",
  "src/renderer/styles.css",
  "src/renderer/app.js"
];

const root = path.resolve(__dirname, "..");
const missing = required.filter((file) => !fs.existsSync(path.join(root, file)));

if (missing.length) {
  console.error("Missing required files:");
  for (const file of missing) console.error(`- ${file}`);
  process.exit(1);
}

const html = fs.readFileSync(path.join(root, "src/renderer/index.html"), "utf8");
const js = fs.readFileSync(path.join(root, "src/renderer/app.js"), "utf8");
const main = fs.readFileSync(path.join(root, "src/main/main.js"), "utf8");
const preload = fs.readFileSync(path.join(root, "src/main/preload.js"), "utf8");
const enhanceJs = fs.existsSync(path.join(root, "src/renderer/enhance-live.js")) ? fs.readFileSync(path.join(root, "src/renderer/enhance-live.js"), "utf8") : "";
const vaultJs = fs.existsSync(path.join(root, "src/renderer/vault.js")) ? fs.readFileSync(path.join(root, "src/renderer/vault.js"), "utf8") : "";
const vaultIpc = fs.existsSync(path.join(root, "src/main/vault-ipc.js")) ? fs.readFileSync(path.join(root, "src/main/vault-ipc.js"), "utf8") : "";
// The renderer scripts share one global scope: a top-level function declared twice silently replaces the first.
const rendererScripts = [...html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)].map((m) => path.join(root, "src/renderer", m[1])).filter((file) => fs.existsSync(file));
const declared = new Map();
for (const file of rendererScripts) {
  for (const m of fs.readFileSync(file, "utf8").matchAll(/^(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/gm)) declared.set(m[1], (declared.get(m[1]) || 0) + 1);
}
const twice = [...declared].filter(([, n]) => n > 1).map(([name]) => name);
if (twice.length) console.error("Declared twice in the renderer: " + twice.join(", "));
// Every vault hook app.js calls (guarded by typeof) must exist in vault.js.
const vaultHooks = [...new Set([...js.matchAll(/typeof (vault[A-Za-z]+|renderVault[A-Za-z]*) === "function"/g)].map((m) => m[1]))];

const checks = [
  ["renderer root", html.includes("app-root")],
  ["desktop bridge", js.includes("visublyDesktop")],
  ["download flow", js.includes("renderDownload")],
  ["download queue bridge", preload.includes("downloadApi")],
  ["download runner integration", main.includes("hls2mp4_runner.py")],
  ["capture confirm dialog", js.includes("renderCaptureDialog") && preload.includes("prepareManual")],
  ["settings screen", js.includes("renderSettings") && preload.includes("openExtensionFolder")],
  ["theme setting", main.includes("nativeTheme") && html.includes("theme-boot.js")],
  ["folder player screen", js.includes("renderFolderPlayer")],
  ["folder scan bridge", preload.includes("selectVideoFolder") && main.includes("scanVideoFolder")],
  ["subtitle decoding", preload.includes("readSubtitleText") && main.includes("decodeSubtitleBuffer")],
  ["system player fallback", preload.includes("openInSystemPlayer")],
  ["AirPlay stay-awake blocker", main.includes("powerSaveBlocker") && preload.includes("onPowerState")],
  ["vault protocol + bridge", main.includes("registerSchemesAsPrivileged") && main.includes("setupVault") && preload.includes("vault:getState")],
  ["vault media allowed by CSP", /media-src[^;]*visubly-vault:/.test(html) && /img-src[^;]*visubly-vault:/.test(html)],
  ["library skips vault folders", main.includes("isVaultFolderSync")],
  ["vault screen loaded", html.includes("vault.js") && vaultJs.includes("desktop.vault")],
  ["vault screen hooks", vaultHooks.length >= 8 && vaultHooks.every((name) => vaultJs.includes(`function ${name}(`))],
  ["live enhance status + stutter guard", html.includes("enhance-live.js") && ["renderEnhanceChip", "enhanceGuardPaused"].every((name) => js.includes(`typeof ${name} === "function"`) && enhanceJs.includes(`function ${name}(`)) && preload.includes("video:watchGpu") && main.includes("video:watchGpu")],
  ["vault + Tiến trình are two sidebar items", js.includes('"vault-jobs": "Tiến trình"') && vaultJs.includes('data-screen="vault-jobs"') && vaultJs.includes("function renderVaultJobsScreen(") && js.includes("renderVaultJobsScreen()") && !vaultJs.includes("vs.tab")],
  ["vault on several drives (1.7.0)", vaultIpc.includes("VaultSet.open(") && vaultIpc.includes("vault:addMember") && preload.includes("vault:addMember") && fs.existsSync(path.join(root, "src/main/vault-set.js"))],
  ["vault folder always hidden", (vaultIpc.includes("hideVaultFolder(opened.dir") || vaultIpc.includes("for (const entry of opened.present()) hideVaultFolder(entry.dir")) && fs.existsSync(path.join(root, "src/main/vault-hide.js"))],
  ["vault hover preview + cover picture", vaultJs.includes("function startVaultPreview(") && vaultJs.includes("function renderVaultCoverDialog(") && preload.includes("vault:setCover") && vaultIpc.includes("corsEnabled: true") && /img-src[^;]*blob:/.test(html)],
  ["vault queue: push to top / run now", preload.includes("vault:prioritizeJob") && vaultIpc.includes("jobs.prioritize(") && vaultJs.includes('data-vault="job-top"') && vaultJs.includes('data-vault="job-now"')],
  ["vault subtitles + cover drops (1.7.1)", preload.includes("vault:setSubtitles") && vaultIpc.includes("vault:fetchCoverImage") && fs.existsSync(path.join(root, "src/main/cover-fetch.js")) && vaultJs.includes("function vaultTakeDrop(") && js.includes("function replaceAroundOverlays(")],
  ["renderer functions declared once", rendererScripts.length >= 3 && twice.length === 0],
  ["no demo leftovers", !/flaggedSegments|sampleCurl|renderApprove|startDownloadSimulation|visubly-app-logo-concept/.test(js)]
];

const failed = checks.filter(([, ok]) => !ok);
if (failed.length) {
  console.error("App checks failed:");
  for (const [name] of failed) console.error(`- ${name}`);
  process.exit(1);
}

console.log("Visubly desktop app checks passed.");
