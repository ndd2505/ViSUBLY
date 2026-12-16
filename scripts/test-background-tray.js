// Tests for src/main/background-tray.js ("Chạy ẩn dưới khay") with a fake Electron Tray / Menu.
"use strict";
const { createBackgroundTray, statusLines, tooltipOf, etaText } = require("../src/main/background-tray");

let passed = 0;
let failed = 0;
const ok = (name, cond, detail) => {
  if (cond) { passed += 1; console.log(`ok   - ${name}`); } else { failed += 1; console.log(`FAIL - ${name}${detail !== undefined ? `  -> ${JSON.stringify(detail)}` : ""}`); }
};

class FakeTray {
  constructor(icon) {
    this.icon = icon;
    this.handlers = {};
    this.tips = [];
    this.menus = [];
    this.destroyed = false;
    FakeTray.made.push(this);
  }
  on(name, fn) { this.handlers[name] = fn; }
  emit(name) { if (this.handlers[name]) this.handlers[name](); }
  setToolTip(t) { this.tips.push(t); }
  popUpContextMenu(menu) { this.menus.push(menu); }
  destroy() { this.destroyed = true; }
}
FakeTray.made = [];
const FakeMenu = { buildFromTemplate: (t) => ({ template: t }) };

function fakeTimers() {
  const t = { live: new Set(), setInterval(fn) { const h = { fn }; t.live.add(h); return h; }, clearInterval(h) { t.live.delete(h); }, tick() { for (const h of t.live) h.fn(); } };
  return t;
}

const find = (items, label) => items.find((i) => i.label === label);
const findStart = (items, start) => items.find((i) => typeof i.label === "string" && i.label.startsWith(start));

// ---- text -------------------------------------------------------------------------------------------------
ok("eta: minutes / hours / under a minute / none", etaText(30) === "còn dưới 1 phút" && etaText(25 * 60) === "còn ~25 phút" && etaText(3 * 3600 + 15 * 60) === "còn ~3 giờ 15 phút" && etaText(2 * 3600) === "còn ~2 giờ" && etaText(0) === "" && etaText(undefined) === "", [etaText(30), etaText(1500), etaText(11700), etaText(7200)]);
{
  const lines = statusLines({
    vault: { count: 2, percent: 81.7, etaSec: 1500, paused: false },
    downloads: { active: 1, queued: 3, percent: 42.2 },
    upscale: { percent: 9.9, etaSec: 7200 }
  });
  ok("status lines: one per kind of work, floored percent", lines.join("|") === "Kho riêng: 2 việc 81 % còn ~25 phút|Tải xuống: 1 video · 42 % · 3 chờ|Nâng cấp video: 9 % còn ~2 giờ", lines);
  ok("status lines: paused Kho, downloads only waiting", statusLines({ vault: { count: 1, percent: 50, etaSec: 99, paused: true }, downloads: { active: 0, queued: 2 } }).join("|") === "Kho riêng: 1 việc đang tạm dừng|Tải xuống: 2 chờ", statusLines({ vault: { count: 1, percent: 50, etaSec: 99, paused: true }, downloads: { active: 0, queued: 2 } }));
  ok("status lines: Kho locked by a sleep -> waits for the PIN, no percent", statusLines({ vault: { count: 3, percent: 40, etaSec: 99, paused: false, locked: true } }).join("|") === "Kho riêng: 3 việc chờ nhập PIN", statusLines({ vault: { count: 3, percent: 40, locked: true } }));
  ok("status lines: nothing running -> none", statusLines({}).length === 0 && statusLines({ vault: { count: 0 }, downloads: { active: 0, queued: 0 } }).length === 0);
  ok("tooltip: idle text", tooltipOf([]) === "ViSUBLY · chạy ẩn, không có việc nào");
  const long = tooltipOf(["x".repeat(200)]);
  ok("tooltip: cut to 127 characters (Windows limit)", long.length === 127 && long.endsWith("…"), long.length);
}

// ---- tray lifecycle ---------------------------------------------------------------------------------------
{
  FakeTray.made = [];
  const timers = fakeTimers();
  const calls = [];
  const status = { vault: { count: 1, percent: 30, etaSec: 600, paused: false }, downloads: null, upscale: null };
  let after = "none";
  const tray = createBackgroundTray({
    Tray: FakeTray,
    Menu: FakeMenu,
    iconPath: () => "icon.ico",
    getStatus: () => status,
    getAfterAll: () => after,
    onOpen: () => calls.push("open"),
    onPauseVault: (p) => calls.push(p ? "pause" : "resume"),
    onAfterAll: (a) => { calls.push(`after:${a}`); after = a; },
    onQuit: () => calls.push("quit"),
    timers
  });
  ok("not shown before show()", !tray.visible && FakeTray.made.length === 0);
  tray.show();
  const t = FakeTray.made[0];
  ok("show(): one tray icon with the app icon", tray.visible && FakeTray.made.length === 1 && t.icon === "icon.ico");
  ok("show(): tooltip has the progress", t.tips[0] === "ViSUBLY · Kho riêng: 1 việc 30 % còn ~10 phút", t.tips);
  tray.show();
  ok("show() twice: still one icon", FakeTray.made.length === 1);
  t.emit("click");
  t.emit("double-click");
  ok("click / double-click open the window", calls.join() === "open,open", calls);
  status.vault.percent = 31;
  timers.tick();
  ok("tooltip follows the progress", t.tips[t.tips.length - 1] === "ViSUBLY · Kho riêng: 1 việc 31 % còn ~10 phút", t.tips);
  const before = t.tips.length;
  timers.tick();
  ok("tooltip not set again when nothing changed", t.tips.length === before, t.tips.length);

  t.emit("right-click");
  const menu = t.menus[0].template;
  ok("menu: Mở ViSUBLY first", menu[0].label === "Mở ViSUBLY");
  ok("menu: status line, disabled", menu.some((i) => i.label === "Kho riêng: 1 việc 31 % còn ~10 phút" && i.enabled === false), menu.map((i) => i.label));
  const pause = find(menu, "Tạm dừng hàng đợi Kho");
  ok("menu: Tạm dừng hàng đợi Kho while it runs", Boolean(pause));
  pause.click();
  ok("Tạm dừng -> onPauseVault(true)", calls[calls.length - 1] === "pause", calls);
  status.vault.paused = true;
  t.emit("right-click");
  const menu2 = t.menus[1].template;
  const go = find(menu2, "Tiếp tục hàng đợi Kho");
  ok("paused: menu offers Tiếp tục hàng đợi Kho", Boolean(go) && !find(menu2, "Tạm dừng hàng đợi Kho"));
  go.click();
  ok("Tiếp tục -> onPauseVault(false)", calls[calls.length - 1] === "resume", calls);

  const sub = find(menu2, "Khi xong hết việc").submenu;
  ok("Khi xong hết việc: 4 choices, current one checked", sub.map((i) => i.label).join("|") === "Không làm gì|Thoát ViSUBLY|Cho máy ngủ|Tắt máy" && sub[0].checked && !sub[1].checked, sub);
  sub[1].click();
  ok("Thoát ViSUBLY -> onAfterAll('quit')", calls[calls.length - 1] === "after:quit", calls);
  t.emit("right-click");
  ok("menu shows the new choice checked", find(t.menus[2].template, "Khi xong hết việc").submenu[1].checked === true);

  const quit = findStart(menu2, "Thoát ViSUBLY");
  ok("busy: quit item says the work stops", quit && quit.label === "Thoát ViSUBLY (dừng việc đang chạy)", quit && quit.label);
  quit.click();
  ok("quit item -> onQuit", calls[calls.length - 1] === "quit", calls);

  status.vault = null;
  t.emit("right-click");
  const idle = t.menus[3].template;
  ok("idle: no pause item, says nothing runs, plain quit", !findStart(idle, "Tạm dừng") && Boolean(find(idle, "Không có việc nào đang chạy")) && Boolean(find(idle, "Thoát ViSUBLY")), idle.map((i) => i.label));

  tray.hide();
  ok("hide(): icon destroyed, timer stopped", t.destroyed && !tray.visible && timers.live.size === 0);
  tray.hide();
  ok("hide() twice: fine", !tray.visible);
  tray.show();
  ok("show() again: a new icon", FakeTray.made.length === 2 && !FakeTray.made[1].destroyed && timers.live.size === 1);
  tray.hide();
}
{
  // getStatus throwing must not break the tray (it runs on a timer in the main process).
  FakeTray.made = [];
  const timers = fakeTimers();
  const tray = createBackgroundTray({ Tray: FakeTray, Menu: FakeMenu, iconPath: () => "i", getStatus: () => { throw new Error("boom"); }, onOpen() {}, onQuit() {}, timers });
  tray.show();
  timers.tick();
  FakeTray.made[0].emit("right-click");
  ok("getStatus throwing: idle text, menu still opens", FakeTray.made[0].tips[0] === "ViSUBLY · chạy ẩn, không có việc nào" && FakeTray.made[0].menus.length === 1);
  tray.hide();
}

console.log(`\n${failed ? `FAILED ${failed}` : "ALL PASSED"} (${passed + failed})`);
process.exit(failed ? 1 : 0);
