// A picture dragged from a web page onto "Đổi ảnh bìa" (vault-ipc.js vault:fetchCoverImage): downloaded in memory
// only, never written to disk (the cover is then stored in the Kho, encrypted when the Kho has a lock).
//
//   fetchCoverPicture(url)   http(s) only, at most 30 MB and 20 s, no cookies, a plain Chrome user agent (no app
//                            name). An image answer is checked by its first bytes, not only its Content-Type.
//                            A page instead of a picture (a dragged link): its og:image / twitter:image, once.
//   directImageUrl(url)      Google / Bing image results link to a page that names the picture (imgurl=, mediaurl=)
//   looksLikeImage(bytes)    JPEG, PNG, GIF, WebP, BMP, AVIF / HEIF
//   pagePicture(html, base)  the picture a page offers for sharing
//
// Test: node scripts/test-cover-fetch.js
"use strict";

const MAX_BYTES = 30 * 1024 * 1024;
const TIMEOUT_MS = 20000;
const USER_AGENT = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${(process.versions.chrome || "126.0.0.0")} Safari/537.36`;

function coverError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function looksLikeImage(b) {
  if (!b || b.length < 12) return false;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true; // JPEG
  if (b[0] === 0x89 && b.toString("latin1", 1, 4) === "PNG") return true;
  if (b.toString("latin1", 0, 4) === "GIF8") return true;
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return true;
  if (b[0] === 0x42 && b[1] === 0x4d && b.length > 26) return true; // BMP
  if (b.toString("latin1", 4, 8) === "ftyp" && /^(avif|avis|heic|heix|mif1|msf1)$/.test(b.toString("latin1", 8, 12))) return true;
  return false;
}

/** Google / Bing image results: the address of the picture itself, or "". */
function directImageUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return "";
  }
  if (!/(^|\.)google\.[a-z.]+$|(^|\.)bing\.com$/i.test(url.hostname)) return "";
  const direct = url.searchParams.get("imgurl") || url.searchParams.get("mediaurl") || "";
  return /^https?:\/\//i.test(direct) ? direct : "";
}

const decodeEntities = (s) => String(s).replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

/** og:image / twitter:image / <link rel="image_src"> of a page, as an absolute http(s) address, or "". */
function pagePicture(html, base) {
  const text = String(html || "").slice(0, 2 * 1024 * 1024);
  const tags = text.match(/<(meta|link)\b[^>]*>/gi) || [];
  const attr = (tag, name) => {
    const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
    return m ? decodeEntities(m[2] ?? m[3] ?? m[4] ?? "") : "";
  };
  const wanted = ["og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src"];
  let best = "";
  let rank = Infinity;
  for (const tag of tags) {
    let value = "";
    let r = Infinity;
    if (/^<meta/i.test(tag)) {
      const key = (attr(tag, "property") || attr(tag, "name")).toLowerCase();
      r = wanted.indexOf(key);
      if (r < 0) continue;
      value = attr(tag, "content");
    } else if (/\brel\s*=\s*["']?image_src/i.test(tag)) {
      r = wanted.length;
      value = attr(tag, "href");
    } else {
      continue;
    }
    if (value && r < rank) {
      best = value;
      rank = r;
    }
  }
  if (!best) return "";
  try {
    const url = new URL(best, base);
    return /^https?:$/.test(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

async function readLimited(res, limit) {
  const declared = Number(res.headers.get("content-length")) || 0;
  if (declared > limit) throw coverError("too-large", "Ảnh quá lớn (tối đa 30 MB).");
  if (!res.body || typeof res.body.getReader !== "function") {
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > limit) throw coverError("too-large", "Ảnh quá lớn (tối đa 30 MB).");
    return buffer;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      reader.cancel().catch(() => {});
      throw coverError("too-large", "Ảnh quá lớn (tối đa 30 MB).");
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, total);
}

/**
 * Resolves to { bytes: Buffer, host, url } of the picture. Errors carry a code and a message for the dialog:
 * bad-url, blocked, http, too-large, not-image, timeout, network.
 */
async function fetchCoverPicture(raw, { timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES, fetchImpl = fetch, depth = 0 } = {}) {
  let url;
  try {
    url = new URL(String(raw || ""));
  } catch {
    throw coverError("bad-url", "Địa chỉ ảnh không hợp lệ.");
  }
  if (!/^https?:$/.test(url.protocol)) throw coverError("bad-url", "Chỉ tải được ảnh từ trang web (http, https).");
  const direct = depth === 0 ? directImageUrl(url.href) : "";
  if (direct) return fetchCoverPicture(direct, { timeoutMs, maxBytes, fetchImpl, depth: depth + 1 });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url.href, {
      redirect: "follow",
      signal: ctl.signal,
      // A referer from the picture's own site gets past most hotlink checks; no cookies are ever sent.
      headers: { "User-Agent": USER_AGENT, Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8", Referer: `${url.origin}/` }
    });
    if (!res.ok) {
      throw res.status === 401 || res.status === 403
        ? coverError("blocked", "Trang web không cho tải ảnh này trực tiếp.")
        : coverError("http", `Trang web trả lỗi ${res.status} khi tải ảnh.`);
    }
    const type = String(res.headers.get("content-type") || "").toLowerCase();
    const bytes = await readLimited(res, maxBytes);
    let finalUrl = url;
    try { finalUrl = new URL(res.url || url.href); } catch {}
    if (looksLikeImage(bytes)) return { bytes, host: finalUrl.hostname.replace(/^www\./, ""), url: finalUrl.href };
    if (depth === 0 && (type.includes("text/html") || /^\s*</.test(bytes.toString("utf8", 0, 64)))) {
      const picture = pagePicture(bytes.toString("utf8"), finalUrl.href);
      if (picture) return fetchCoverPicture(picture, { timeoutMs, maxBytes, fetchImpl, depth: depth + 1 });
    }
    throw coverError("not-image", type.includes("svg") ? "Ảnh SVG chưa dùng làm ảnh bìa được." : "Địa chỉ này không phải là ảnh.");
  } catch (error) {
    if (error && error.code && typeof error.code === "string" && /^(bad-url|blocked|http|too-large|not-image|timeout|network)$/.test(error.code)) throw error;
    if (ctl.signal.aborted) throw coverError("timeout", "Tải ảnh quá lâu (hơn 20 giây).");
    throw coverError("network", "Không tải được ảnh. Hãy kiểm tra mạng.");
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { fetchCoverPicture, directImageUrl, looksLikeImage, pagePicture, MAX_BYTES };
