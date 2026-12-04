"use strict";
// Duplicate downloads: the "Tải video này?" dialog warns when a capture looks like a video that is already downloaded,
// downloading, waiting to go into the vault, or in the vault.
//
// Keys: the page URL and the media URL, normalised (no tracking / signing parameters, no "www."), then hashed. The
// vault stores the hashes next to the video (meta.srcKeys) so a URL is never kept in readable form there. Names are
// compared after normalising (case, separators, " (1)" suffix, extension).
//
// Strength of a match: "strong" = same media URL, or same page and same name; "medium" = same page only (a site that
// plays several videos on one URL would look the same); "weak" = same name only.

const crypto = require("node:crypto");

// Page URLs: parameters that never pick the video.
const PAGE_DROP = /^(utm_.*|fbclid|gclid|dclid|msclkid|igshid|mc_[a-z]+|si|feature|ref|ref_src|ref_url|referrer|source|src|share|from|spm|t|start|time_continue|ab_channel|pp|_ga|_gl)$/i;
// Media URLs: signing / expiry / session parameters that change on every visit.
const MEDIA_DROP = /^(token|tkn|access_token|expires?|exp|e|signature|sig|s|hdnts|hdnea|policy|key-pair-id|st|ttl|hash|h|md5|auth|auth_key|validfrom|validto|ip|ipbits|sessionid|session|sid|nonce|ts|timestamp|wmsauthsign|cdn_hash|x-amz-.*|x-goog-.*|_)$/i;

function normUrl(raw, drop) {
  let u;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    return "";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "";
  const host = u.hostname.toLowerCase().replace(/^(www|m)\./, "");
  const params = [...u.searchParams.entries()]
    .filter(([k, v]) => v !== "" && !drop.test(k))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`);
  const pathname = u.pathname.replace(/\/+$/, "");
  return `${host}${pathname || "/"}${params.length ? `?${params.join("&")}` : ""}`;
}

function hash(text) {
  return text ? crypto.createHash("sha256").update(`visubly-dup:${text}`).digest("hex").slice(0, 32) : "";
}

/** { page, media }: hashed keys ("" when unusable). A bare home page says nothing about the video. */
function urlKeys({ pageUrl = "", url = "" } = {}) {
  const page = normUrl(pageUrl, PAGE_DROP);
  const media = normUrl(url, MEDIA_DROP);
  const pageUseful = page && !/^[^/]+\/$/.test(page);
  return { page: pageUseful ? hash(page) : "", media: media ? hash(media) : "" };
}

function normName(name) {
  return String(name || "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\.(mp4|m4v|mkv|webm|mov|ts|avi)$/i, "")
    .replace(/\s*\(\d+\)$/, "")
    .replace(/[\s_.\-–—|:·,]+/g, " ")
    .trim();
}

/** Names worth comparing: not too short and not just the site's host (the fallback name of untitled captures). */
function usableName(name, host = "") {
  const n = normName(name);
  if (n.length < 4) return "";
  const h = normName(String(host || "").replace(/^www\./i, ""));
  if (h && (n === h || n === h.split(" ")[0])) return "";
  if (n === "video") return "";
  return n;
}

/** Height in pixels from "1280x720", "720p", "720" or a number; 0 when unknown. */
function heightOf(value) {
  if (typeof value === "number") return value > 0 ? Math.round(value) : 0;
  const text = String(value || "");
  const wh = /(\d{3,5})\s*[x×]\s*(\d{3,5})/i.exec(text);
  if (wh) return Number(wh[2]);
  const p = /(\d{3,4})\s*p?\b/i.exec(text);
  return p ? Number(p[1]) : 0;
}

/**
 * a, b: { page, media, name } (keys from urlKeys, name from usableName). Returns null or
 * { reasons: ["media" | "page" | "name"], strength: "strong" | "medium" | "weak" }.
 */
function compare(a, b) {
  const reasons = [];
  if (a.media && a.media === b.media) reasons.push("media");
  if (a.page && a.page === b.page) reasons.push("page");
  if (a.name && a.name === b.name) reasons.push("name");
  if (!reasons.length) return null;
  const strength = reasons.includes("media") || (reasons.includes("page") && reasons.includes("name"))
    ? "strong"
    : reasons.includes("page") ? "medium" : "weak";
  return { reasons, strength };
}

const RANK = { strong: 0, medium: 1, weak: 2 };
function sortMatches(list) {
  return list.sort((x, y) => RANK[x.strength] - RANK[y.strength] || String(y.at || "").localeCompare(String(x.at || "")));
}

module.exports = { urlKeys, normName, usableName, heightOf, compare, sortMatches, normUrl, PAGE_DROP, MEDIA_DROP };
