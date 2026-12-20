// "Chạy ẩn" (14/12): the window closed while ViSUBLY still has work (Kho riêng, downloads, upscale) -> it keeps
// running with an icon in the Windows notification area. Click = open the window again; right-click = a menu with
// what is running, pause / go on for the Kho queue, "Khi xong hết việc" (after-all.js, incl. "Thoát ViSUBLY") and
// quit. Electron's Tray / Menu are passed in: scripts/test-background-tray.js runs it with fakes.
"use strict";

const TOOLTIP_MAX = 127; // Windows cuts the notification-area tooltip there

function etaText(sec) {
  const s = Number(sec);
  if (!(s > 0)) return "";
  if (s < 60) return "còn dưới 1 phút";
  const min = Math.round(s / 60);
  if (min < 60) return `còn ~${min} phút`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `còn ~${h} giờ${m ? ` ${m} phút` : ""}`;
}

/**
 * status: { vault: { count, percent, etaSec, paused, locked } | null, downloads: { active, queued, percent, paused } | null,
 *           upscale: { percent, etaSec } | null }
 * -> the lines the menu shows (one per kind of work), never a video name (the screen may be shared).
 */
function statusLines(status = {}) {
  const lines = [];
  const v = status.vault;
  if (v && v.count > 0 && v.locked) {
    // Windows slept: the Kho locked and waits for the PIN (nothing moves, no percent to show).
    lines.push(`Kho riêng: ${v.count} việc chờ nhập PIN`);
  } else if (v && v.count > 0) {
    lines.push(["Kho riêng:", `${v.count} việc`, v.paused ? "đang tạm dừng" : `${Math.floor(v.percent || 0)} %`, v.paused ? "" : etaText(v.etaSec)].filter(Boolean).join(" "));
  }
  const d = status.downloads;
  if (d && (d.active > 0 || d.queued > 0 || d.paused > 0)) {
    const parts = [d.active > 0 ? `${d.active} video` : "", d.active > 0 ? `${Math.floor(d.percent || 0)} %` : "", d.queued > 0 ? `${d.queued} chờ` : "", d.paused > 0 ? `${d.paused} tạm dừng` : ""].filter(Boolean);
    lines.push(`Tải xuống: ${parts.join(" · ")}`);
  }
  const u = status.upscale;
  if (u) lines.push(["Nâng cấp video:", `${Math.floor(u.percent || 0)} %`, etaText(u.etaSec)].filter(Boolean).join(" "));
  return lines;
}

function tooltipOf(lines) {
  const text = lines.length ? `ViSUBLY · ${lines.join(" · ")}` : "ViSUBLY · chạy ẩn, không có việc nào";
  return text.length > TOOLTIP_MAX ? `${text.slice(0, TOOLTIP_MAX - 1)}…` : text;
}

const AFTER_ALL_ITEMS = [
  ["none", "Không làm gì"],
  ["quit", "Thoát ViSUBLY"],
  ["sleep", "Cho máy ngủ"],
  ["shutdown", "Tắt máy"]
];

/**
 * @param {object} o
 * @param {Function} o.Tray  Electron Tray (or a fake)
 * @param {object} o.Menu    Electron Menu (buildFromTemplate)
 * @param {() => (string|object)} o.iconPath  a path or a nativeImage
 * @param {() => object} o.getStatus     see statusLines
 * @param {() => string} o.getAfterAll   the "Khi xong hết việc" action
 * @param {() => void} o.onOpen
 * @param {(pause: boolean) => void} o.onPauseVault
 * @param {(action: string) => void} o.onAfterAll
 * @param {() => void} o.onQuit
 */
function createBackgroundTray({ Tray, Menu, iconPath, getStatus, getAfterAll = () => "none", onOpen, onPauseVault = () => {}, onAfterAll = () => {}, onQuit, everyMs = 3000, timers = { setInterval, clearInterval } }) {
  let tray = null;
  let timer = null;
  let lastTip = "";

  const safeStatus = () => {
    try { return getStatus() || {}; } catch { return {}; }
  };

  /** The right-click menu, built fresh each time (the numbers change all the time). */
  function template() {
    const status = safeStatus();
    const lines = statusLines(status);
    const busy = lines.length > 0;
    const after = getAfterAll();
    const items = [
      { label: "Mở ViSUBLY", click: () => onOpen() },
      { type: "separator" },
      ...(busy ? lines : ["Không có việc nào đang chạy"]).map((label) => ({ label, enabled: false }))
    ];
    if (status.vault && status.vault.count > 0) {
      items.push(status.vault.paused
        ? { label: "Tiếp tục hàng đợi Kho", click: () => onPauseVault(false) }
        : { label: "Tạm dừng hàng đợi Kho", click: () => onPauseVault(true) });
    }
    items.push(
      { type: "separator" },
      {
        label: "Khi xong hết việc",
        submenu: AFTER_ALL_ITEMS.map(([value, label]) => ({ label, type: "radio", checked: after === value, click: () => onAfterAll(value) }))
      },
      { type: "separator" },
      { label: busy ? "Thoát ViSUBLY (dừng việc đang chạy)" : "Thoát ViSUBLY", click: () => onQuit() }
    );
    return items;
  }

  function refresh() {
    if (!tray) return;
    const tip = tooltipOf(statusLines(safeStatus()));
    if (tip !== lastTip) {
      lastTip = tip;
      try { tray.setToolTip(tip); } catch {}
    }
  }

  return {
    get visible() {
      return Boolean(tray);
    },
    show() {
      if (tray) return refresh();
      tray = new Tray(iconPath());
      lastTip = "";
      tray.on("click", () => onOpen());
      tray.on("double-click", () => onOpen());
      tray.on("right-click", () => {
        try { tray.popUpContextMenu(Menu.buildFromTemplate(template())); } catch {}
      });
      refresh();
      timer = timers.setInterval(refresh, everyMs);
      if (timer && timer.unref) timer.unref();
      return undefined;
    },
    hide() {
      if (timer) timers.clearInterval(timer);
      timer = null;
      if (tray) {
        try { tray.destroy(); } catch {}
      }
      tray = null;
    },
    refresh,
    template
  };
}

module.exports = { createBackgroundTray, statusLines, tooltipOf, etaText };
