// Tải xuống (20/12): the parts of pause / auto-retry / grouped notices that need no Electron, so they can be tested
// on their own (scripts/test-download-control.js). main.js keeps the queue and calls these.

// Tự thử lại: a download that failed on the network, a 5xx or HTTP 429 waits and tries again by itself, at most
// RETRY_DELAYS.length times; "busy" (429) starts at 2 minutes and the next run uses half the connections.
const RETRY_DELAYS = [30, 120, 300, 600, 1800, 1800];
const BUSY_DELAYS = [120, 300, 600, 1800, 1800, 1800];

function httpStatusFrom(text) {
  const patterns = [
    /HTTP Error (\d{3})/i,
    /returned error:?\s*(\d{3})/i,
    /status(?: code)?[:= ]+(\d{3})/i,
    /\b(\d{3})\s+(?:Forbidden|Unauthorized|Not Found|Gone|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)/i,
    /server returned (\d{3})/i
  ];
  for (const pattern of patterns) {
    const match = String(text || "").match(pattern);
    if (match) return Number(match[1]);
  }
  if (/\bForbidden\b/i.test(text)) return 403;
  if (/\bUnauthorized\b/i.test(text)) return 401;
  return 0;
}

/**
 * Why a failed download may try again by itself: "network", "server" (5xx) or "busy" (429); "" when trying again would
 * not help (link expired, video gone, disk, DRM, a file ffmpeg refuses ...). Same order of checks as the window's
 * describeFailure, so the row and the decision agree.
 */
function retryReason(text) {
  const t = String(text || "");
  if (/source incomplete|missing parts/i.test(t)) return "";
  const status = httpStatusFrom(t);
  if ([401, 403, 404, 410].includes(status)) return "";
  if (/download folder is not available|cannot use download folder|EPERM|EACCES|EROFS|operation not permitted|permission denied|no space left|ENOSPC|disk (is )?full|not enough space/i.test(t)) return "";
  if (/\bDRM\b|widevine|playready|fairplay|SAMPLE-AES/i.test(t)) return "";
  if (/bitstream filter|could not write header|incorrect codec parameters|codec not currently supported/i.test(t)) return "";
  if (/timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|getaddrinfo|network|connection (reset|refused|aborted)|URLError|RemoteDisconnected|Could not resolve host|Failed to connect|SSL|Connection to tcp:\/\/\S+ failed|Failed to resolve hostname|Error in the pull function|fetch failed/i.test(t)) return "network";
  if (status === 429 || /too many requests|server may limit connections/i.test(t)) return "busy";
  if (status >= 500 && status < 600) return "server";
  return "";
}

/** Seconds to wait before try number `tries` (1 = the first automatic one), or null once they are used up. */
function retryDelay(tries, reason) {
  const list = reason === "busy" ? BUSY_DELAYS : RETRY_DELAYS;
  return tries >= 1 && tries <= list.length ? list[tries - 1] : null;
}

/**
 * Finished downloads close together become one Windows notice ("Đã tải xong 5 video · 1 lỗi"). A finished download
 * waits while others still run, for at most windowMs from the first one; the last one of a batch, or one with
 * nothing else running, is shown at once.
 * o.isBusy() -> other downloads still running or waiting; o.show(list of { item, ok, urgent }).
 */
function createNotifyGrouper({ windowMs = 30000, isBusy, show, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let list = [];
  let timer = null;
  const flush = () => {
    if (timer) clearTimer(timer);
    timer = null;
    if (!list.length) return;
    const batch = list;
    list = [];
    show(batch);
  };
  return {
    add(entry) {
      list.push(entry);
      if (entry.urgent || !isBusy()) return flush();
      if (!timer) {
        timer = setTimer(flush, windowMs);
        if (timer && timer.unref) timer.unref();
      }
    },
    /** Called when the queue changes: a batch waiting for others is shown once nothing runs any more. */
    poke() {
      if (list.length && !isBusy()) flush();
    },
    flush,
    pending: () => list.length
  };
}

/** Title and body of a grouped notice; names only for downloads that are not for the Kho (privacy). */
function groupedNotice(batch) {
  const ok = batch.filter((entry) => entry.ok);
  const failed = batch.length - ok.length;
  const title = ok.length
    ? `Đã tải xong ${ok.length} video${failed ? ` · ${failed} lỗi` : ""}`
    : `${failed} video tải không thành công`;
  const names = batch.filter((entry) => !(entry.item && entry.item.toVault)).map((entry) => String((entry.item && entry.item.name) || "").trim()).filter(Boolean);
  const vault = batch.length - names.length;
  const shown = names.slice(0, 3);
  const more = names.length - shown.length + vault;
  const lines = [];
  if (shown.length) lines.push(`${shown.join(", ")}${more > 0 ? ` và ${more} video khác` : ""}`);
  else if (vault) lines.push(`${vault} video cho Kho riêng`);
  if (batch.some((entry) => entry.urgent)) lines.push("Có video thiếu đoạn cần bạn chọn Vẫn lưu hoặc Xoá video.");
  return { title, body: lines.join("\n").slice(0, 240) };
}

module.exports = { RETRY_DELAYS, BUSY_DELAYS, httpStatusFrom, retryReason, retryDelay, createNotifyGrouper, groupedNotice };
