#!/usr/bin/env node
// ViSUBLY TV build helper: finds the JDK and the Android SDK, then runs the Gradle wrapper in tv/ or talks to the TV over ADB.
//
//   node scripts/tv.js build            debug APK -> tv/app/build/outputs/apk/debug/app-debug.apk
//   node scripts/tv.js install          build, adb connect, install -r, start the app on the TV (--no-build: skip the build)
//   node scripts/tv.js test             JVM unit tests (no TV needed)
//   node scripts/tv.js gradle <args>    any Gradle task
//   node scripts/tv.js adb <args>       adb with the SDK's platform-tools
//
// Environment (all optional):
//   VISUBLY_JDK        JDK 21 home. Default: JAVA_HOME if it is a JDK 21, else the copy kept by ViTVOS.
//   ANDROID_HOME       Android SDK. Default: C:\Android\sdk (D: is nearly full, so the SDK lives on C:).
//   VISUBLY_TV_ADDR    TV address for ADB. Default: 192.168.1.93:5555.
"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const TV = path.join(ROOT, "tv");
const PKG = "xyz.duytheegg.visubly.tv";
const DEFAULT_SDK = "C:\\Android\\sdk";
const VITVOS_JDK = "D:\\Projects\\TV launcher\\xiaomi-custom-home\\.tools\\jdk\\jdk-21.0.12.1+1";
const TV_ADDR = process.env.VISUBLY_TV_ADDR || "192.168.1.93:5555";

function isJdk21(home) {
  if (!home) return false;
  const release = path.join(home, "release");
  if (!fs.existsSync(path.join(home, "bin", "java.exe")) || !fs.existsSync(release)) return false;
  return /JAVA_VERSION="21[".]/.test(fs.readFileSync(release, "utf8"));
}

function findJdk() {
  for (const home of [process.env.VISUBLY_JDK, process.env.JAVA_HOME, VITVOS_JDK]) {
    if (isJdk21(home)) return home;
  }
  throw new Error("JDK 21 not found: set VISUBLY_JDK to a JDK 21 folder.");
}

function findSdk() {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || DEFAULT_SDK;
  if (!fs.existsSync(path.join(sdk, "cmdline-tools"))) throw new Error(`Android SDK not found at ${sdk}: set ANDROID_HOME.`);
  return sdk;
}

function env() {
  const jdk = findJdk();
  const sdk = findSdk();
  // Gradle reads the SDK from local.properties (not committed).
  const local = path.join(TV, "local.properties");
  const line = `sdk.dir=${sdk.replace(/\\/g, "\\\\").replace(/:/g, "\\:")}\n`;
  if (!fs.existsSync(local) || fs.readFileSync(local, "utf8") !== line) fs.writeFileSync(local, line, "utf8");
  return { ...process.env, JAVA_HOME: jdk, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk, PATH: `${path.join(jdk, "bin")}${path.delimiter}${process.env.PATH}` };
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: "inherit", shell: false, ...opts });
  if (r.error) throw r.error;
  return r.status ?? 1;
}

function gradle(args) {
  // gradlew.bat is a batch file: run it through cmd.exe with the working folder set to tv/. Full path, because
  // cmd may be told not to look in the current folder (NoDefaultCurrentDirectoryInExePath).
  return run("cmd.exe", ["/d", "/c", path.join(TV, "gradlew.bat"), ...args], { cwd: TV, env: env() });
}

function adb(args, opts = {}) {
  const exe = path.join(findSdk(), "platform-tools", "adb.exe");
  if (!fs.existsSync(exe)) throw new Error("adb not found: install platform-tools (sdkmanager \"platform-tools\").");
  return run(exe, args, opts);
}

function install(rest = []) {
  // --bench: release code (R8, not debuggable) signed with the debug key, to measure real speed on the TV.
  const kind = rest.includes("--bench") ? "bench" : "debug";
  const apk = path.join(TV, "app", "build", "outputs", "apk", kind, `app-${kind}.apk`);
  // Builds first (quick when nothing changed), so the TV never gets an APK older than the sources.
  if (!rest.includes("--no-build")) {
    const built = gradle([kind === "bench" ? "assembleBench" : "assembleDebug"]);
    if (built !== 0) return built;
  }
  if (!fs.existsSync(apk)) throw new Error("Build first: node scripts/tv.js build");
  adb(["connect", TV_ADDR]);
  let code = adb(["-s", TV_ADDR, "install", "-r", apk]);
  if (code !== 0) return code;
  return adb(["-s", TV_ADDR, "shell", "am", "start", "-n", `${PKG}/.MainActivity`]);
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "build": return gradle(["assembleDebug", ...rest]);
    case "test": return gradle(["testDebugUnitTest", ...rest]);
    case "install": return install(rest);
    case "gradle": return gradle(rest);
    case "adb": return adb(rest);
    default:
      console.log("usage: node scripts/tv.js build | install [--bench] | test | gradle <args> | adb <args>");
      return cmd ? 1 : 0;
  }
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
