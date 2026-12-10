// Tests for src/main/cover-fetch.js (a picture dragged from a web page onto "Đổi ảnh bìa"), against a local HTTP
// server: image answers checked by their bytes, a page's og:image, Google / Bing result links, hotlink referer,
// size and time limits, refusals. No Electron, no network. Run: node scripts/test-cover-fetch.js
"use strict";

const http = require("node:http");
const zlib = require("node:zlib");
const cf = require("../src/main/cover-fetch");

const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${!ok && detail ? "  -> " + detail : ""}`);
async function errorCode(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error.code || error.message;
  }
}

function png() {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 255]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const PNG = png();
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);

(async () => {
  const seen = { referer: "", ua: "", cookie: "" };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const send = (status, type, body) => {
      res.writeHead(status, { "Content-Type": type, "Content-Length": Buffer.byteLength(body) });
      res.end(body);
    };
    if (u.pathname === "/a.png") {
      seen.referer = req.headers.referer || "";
      seen.ua = req.headers["user-agent"] || "";
      seen.cookie = req.headers.cookie || "";
      return send(200, "image/png", PNG);
    }
    if (u.pathname === "/wrong-type.jpg") return send(200, "application/octet-stream", JPEG);
    if (u.pathname === "/redirect") {
      res.writeHead(302, { Location: "/a.png" });
      return res.end();
    }
    if (u.pathname === "/page") return send(200, "text/html; charset=utf-8", `<html><head><meta content="/wrong-type.jpg?x=1&amp;y=2" property="og:image"><meta name="twitter:image" content="/a.png"></head><body>bài viết</body></html>`);
    if (u.pathname === "/page-twitter") return send(200, "text/html", `<html><head><meta name='twitter:image' content='http://${req.headers.host}/a.png'></head></html>`);
    if (u.pathname === "/page-none") return send(200, "text/html", "<html><body>không có ảnh</body></html>");
    if (u.pathname === "/loop") return send(200, "text/html", `<meta property="og:image" content="/page">`);
    if (u.pathname === "/logo.svg") return send(200, "image/svg+xml", "<svg xmlns='http://www.w3.org/2000/svg'/>");
    if (u.pathname === "/hotlink") return req.headers.referer === `http://${req.headers.host}/` ? send(200, "image/png", PNG) : send(403, "text/plain", "no");
    if (u.pathname === "/forbidden") return send(403, "text/plain", "no");
    if (u.pathname === "/gone") return send(404, "text/plain", "no");
    if (u.pathname === "/big") {
      res.writeHead(200, { "Content-Type": "image/jpeg" }); // no length: the limit must stop the stream
      res.write(JPEG);
      const timer = setInterval(() => { if (!res.write(Buffer.alloc(64 * 1024, 1))) {} }, 1);
      res.on("close", () => clearInterval(timer));
      return undefined;
    }
    if (u.pathname === "/big-declared") {
      res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": String(40 * 1024 * 1024) });
      return res.end();
    }
    if (u.pathname === "/slow") return setTimeout(() => send(200, "image/png", PNG), 3000);
    return send(404, "text/plain", "?");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    check("looksLikeImage: PNG / JPEG / GIF / WebP / AVIF", cf.looksLikeImage(PNG) && cf.looksLikeImage(JPEG) && cf.looksLikeImage(Buffer.from("GIF89a\0\0\0\0\0\0\0\0"))
      && cf.looksLikeImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1")) && cf.looksLikeImage(Buffer.from("\0\0\0\x1cftypavif\0\0\0\0", "latin1")));
    check("looksLikeImage: HTML / SVG / text are not", !cf.looksLikeImage(Buffer.from("<!doctype html><html>")) && !cf.looksLikeImage(Buffer.from("<svg xmlns='x'></svg>")) && !cf.looksLikeImage(Buffer.alloc(4)));
    check("directImageUrl: Google image result", cf.directImageUrl("https://www.google.com/imgres?imgurl=https%3A%2F%2Fexample.org%2Fa.jpg&imgrefurl=https%3A%2F%2Fexample.org%2F") === "https://example.org/a.jpg");
    check("directImageUrl: Google country domain", cf.directImageUrl("https://www.google.com.vn/imgres?imgurl=https://x.vn/b.png") === "https://x.vn/b.png");
    check("directImageUrl: Bing mediaurl", cf.directImageUrl("https://www.bing.com/images/search?view=detailV2&mediaurl=https%3A%2F%2Fcdn.x%2Fc.webp") === "https://cdn.x/c.webp");
    check("directImageUrl: other sites untouched", cf.directImageUrl("https://example.org/imgres?imgurl=https://evil/x.png") === "" && cf.directImageUrl("not a url") === "");
    check("pagePicture: og:image beats twitter:image, entities decoded, relative resolved", cf.pagePicture(`<meta property="og:image" content="/i.jpg?a=1&amp;b=2"><meta name="twitter:image" content="/t.jpg">`, "https://site.vn/post/1") === "https://site.vn/i.jpg?a=1&b=2");
    check("pagePicture: link rel=image_src", cf.pagePicture(`<link rel="image_src" href="https://site.vn/l.png">`, "https://site.vn/") === "https://site.vn/l.png");
    check("pagePicture: javascript: refused", cf.pagePicture(`<meta property="og:image" content="javascript:alert(1)">`, "https://site.vn/") === "");

    let r = await cf.fetchCoverPicture(`${base}/a.png`);
    check("fetch: a PNG", r.bytes.equals(PNG) && r.host === "127.0.0.1");
    check("fetch: Chrome user agent, no app name, no cookie", /Chrome\/\d/.test(seen.ua) && !/electron|visubly/i.test(seen.ua) && !seen.cookie, seen.ua);
    check("fetch: referer from the picture's own site", seen.referer === `${base}/`, seen.referer);
    r = await cf.fetchCoverPicture(`${base}/wrong-type.jpg`);
    check("fetch: judged by its bytes, not its Content-Type", r.bytes.equals(JPEG));
    r = await cf.fetchCoverPicture(`${base}/redirect`);
    check("fetch: follows a redirect", r.bytes.equals(PNG));
    r = await cf.fetchCoverPicture(`${base}/page`);
    check("fetch: a page -> its og:image", r.bytes.equals(JPEG) && /wrong-type\.jpg\?x=1&y=2$/.test(r.url), r.url);
    r = await cf.fetchCoverPicture(`${base}/page-twitter`);
    check("fetch: a page -> its twitter:image", r.bytes.equals(PNG));
    r = await cf.fetchCoverPicture(`${base}/hotlink`);
    check("fetch: hotlink check passed by the referer", r.bytes.equals(PNG));
    check("fetch: page without a picture", (await errorCode(() => cf.fetchCoverPicture(`${base}/page-none`))) === "not-image");
    check("fetch: a page is followed once only", (await errorCode(() => cf.fetchCoverPicture(`${base}/loop`))) === "not-image");
    check("fetch: SVG refused", (await errorCode(() => cf.fetchCoverPicture(`${base}/logo.svg`))) === "not-image");
    check("fetch: 403 -> blocked", (await errorCode(() => cf.fetchCoverPicture(`${base}/forbidden`))) === "blocked");
    check("fetch: 404 -> http", (await errorCode(() => cf.fetchCoverPicture(`${base}/gone`))) === "http");
    check("fetch: stream over the limit stops", (await errorCode(() => cf.fetchCoverPicture(`${base}/big`, { maxBytes: 2 * 1024 * 1024 }))) === "too-large");
    check("fetch: declared over 30 MB refused at once", (await errorCode(() => cf.fetchCoverPicture(`${base}/big-declared`))) === "too-large");
    check("fetch: too slow -> timeout", (await errorCode(() => cf.fetchCoverPicture(`${base}/slow`, { timeoutMs: 400 }))) === "timeout");
    check("fetch: file:// refused", (await errorCode(() => cf.fetchCoverPicture("file:///C:/Windows/win.ini"))) === "bad-url");
    check("fetch: javascript: refused", (await errorCode(() => cf.fetchCoverPicture("javascript:alert(1)"))) === "bad-url");
    check("fetch: garbage refused", (await errorCode(() => cf.fetchCoverPicture("không phải địa chỉ"))) === "bad-url");
    check("fetch: nobody listening -> network", (await errorCode(() => cf.fetchCoverPicture("http://127.0.0.1:9/a.png"))) === "network");
    // A Google result link goes straight to the picture: the fake fetch sees only the picture's address.
    const asked = [];
    r = await cf.fetchCoverPicture(`https://www.google.com/imgres?imgurl=${encodeURIComponent(`${base}/a.png`)}`, { fetchImpl: (u, o) => { asked.push(u); return fetch(u, o); } });
    check("fetch: Google result link -> the picture itself", r.bytes.equals(PNG) && asked.length === 1 && asked[0] === `${base}/a.png`, asked.join(","));
  } catch (error) {
    check("unexpected error", false, error.stack);
  } finally {
    server.closeAllConnections();
    server.close();
  }
  console.log(results.join("\n"));
  const failed = results.filter((line) => line.startsWith("FAIL")).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
