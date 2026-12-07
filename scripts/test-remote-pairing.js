// Tests the iPhone Remote pairing: trusted devices that survive restarts, approve-on-PC,
// one-time QR link, legacy PIN, cookie/localStorage session restore, WebSocket auth, revoke,
// 3-day idle expiry, the website's QR claim + CORS preflight, HTTPS on the second port.
// Usage: node scripts/test-remote-pairing.js   (uses ports 3599 + 3600 and a temp data dir)
process.env.VISUBLY_REMOTE_PORT = process.env.VISUBLY_REMOTE_PORT || "3599";
process.env.VISUBLY_REMOTE_HTTPS_PORT = String(Number(process.env.VISUBLY_REMOTE_PORT) + 1);
// The HTTPS checks use a self-signed certificate made below; only this test process skips verification.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const fs = require("fs");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");
const server = require("../src/main/airplay-server");

const base = `http://127.0.0.1:${process.env.VISUBLY_REMOTE_PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-remote-test-"));
const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"} - ${name}${detail ? "  (" + detail + ")" : ""}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const req = (p, opts = {}) => fetch(base + p, { redirect: "manual", ...opts });
const cookieOf = (res) => (res.headers.get("set-cookie") || "").split(";")[0];
const json = (body) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const wsOpen = (query, headers = {}) => new Promise((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${process.env.VISUBLY_REMOTE_PORT}/ws${query}`, { headers });
  let first = null;
  ws.on("message", (m) => { first = first || String(m); });
  ws.on("close", (code) => resolve({ closed: true, code, first }));
  setTimeout(() => { ws.terminate(); resolve({ closed: false, first }); }, 800);
});

(async () => {
  server.configure({ dataDir });
  const requested = [];
  const resolved = [];
  server.on("pairing_requested", (r) => requested.push(r));
  server.on("pairing_resolved", (r) => resolved.push(r));
  let info = await server.start();

  // Not paired: connect page, API closed.
  let res = await req("/");
  let html = await res.text();
  check("unpaired browser gets the connect page", res.status === 200 && html.includes("Xem video từ máy tính"));
  check("API refuses without a token", (await req("/api/videos")).status === 401);
  check("random token refused", (await req("/api/videos?token=" + "a".repeat(64))).status === 401);

  // QR link: trusted once, token removed from the URL.
  res = await req("/?token=" + info.pairingToken);
  const qrCookie = cookieOf(res);
  check("QR link redirects to a clean URL and sets a device cookie", res.status === 302 && res.headers.get("location") === "/" && qrCookie.startsWith("visubly_device="));
  res = await req("/", { headers: { cookie: qrCookie } });
  html = await res.text();
  const qrToken = qrCookie.split("=")[1];
  check("cookie opens the Remote page", res.status === 200 && html.includes("ViSUBLY Remote") && html.includes(qrToken));
  check("cookie authorizes the API", (await req("/api/videos", { headers: { cookie: qrCookie } })).status === 200);
  check("device token authorizes the API in the query", (await req("/api/videos?token=" + qrToken)).status === 200);
  check("wrong QR token falls back to connect page", (await (await req("/?token=deadbeef")).text()).includes("Xem video từ máy tính"));

  // Approve on PC.
  res = await req("/api/request-pairing", json({ deviceName: "iPhone của Test" }));
  const { requestId } = await res.json();
  check("pairing request returns an id but no PIN", Boolean(requestId) && requested.length === 1 && requested[0].deviceName === "iPhone của Test" && !("pin" in (await (await req("/api/pairing-status?requestId=" + requestId)).json())));
  check("status is pending before the PC answers", (await (await req("/api/pairing-status?requestId=" + requestId)).json()).status === "pending");
  check("PC approves", server.respondPairing(requestId, true) && resolved.some((r) => r.requestId === requestId && r.allow));
  res = await req("/api/pairing-status?requestId=" + requestId);
  const approved = await res.json();
  check("approved status returns a device token + cookie", approved.status === "approved" && approved.token.length === 64 && cookieOf(res).startsWith("visubly_device="));
  check("approved token works", (await req("/api/videos?token=" + approved.token)).status === 200);
  check("approval can be claimed only once", (await (await req("/api/pairing-status?requestId=" + requestId)).json()).status === "expired");

  // Deny.
  const denyId = (await (await req("/api/request-pairing", json({ deviceName: "Lạ" }))).json()).requestId;
  server.respondPairing(denyId, false);
  check("denied request reports denied", (await (await req("/api/pairing-status?requestId=" + denyId)).json()).status === "denied");

  // Legacy PIN path (older phone apps).
  const legacyId = (await (await req("/api/request-pairing", json({ deviceName: "App cũ" }))).json()).requestId;
  const pin = requested.find((r) => r.requestId === legacyId).pin;
  check("wrong PIN refused", (await req("/api/verify-pairing", json({ pin: "0000" === pin ? "1111" : "0000" }))).status === 401);
  const legacy = await (await req("/api/verify-pairing", json({ pin }))).json();
  check("legacy PIN returns a persistent device token", legacy.success && legacy.token.length === 64);

  // localStorage restore.
  res = await req("/api/session", json({ token: approved.token }));
  check("session restore sets the cookie for a valid token", res.status === 200 && cookieOf(res).includes(approved.token));
  check("session restore refuses an unknown token", (await req("/api/session", json({ token: "b".repeat(64) }))).status === 401);

  // WebSocket auth.
  let ws = await wsOpen("");
  check("WebSocket without token is closed 4401", ws.closed && ws.code === 4401);
  ws = await wsOpen("?token=" + approved.token);
  check("WebSocket with device token connects", !ws.closed && ws.first && ws.first.includes("connected"));

  // Kho riêng (vault) routes: device token for the list, keyed media routes handed to vault-remote.js.
  check("vault list refuses without a token", (await req("/api/vault")).status === 401);
  check("vault list without a vault: unavailable", (await (await req("/api/vault?token=" + approved.token)).json()).available === false);
  const EventEmitter = require("events");
  const fake = new EventEmitter();
  const handled = [];
  fake.revoked = 0;
  fake.listForClient = async () => ({ available: true, items: [{ id: "a1", title: "Clip" }] });
  fake.handle = async (rq, rs, key, rest) => { handled.push(`${key}|${rest}`); rs.status(200).type("text/plain").send("vault-ok"); };
  fake.revoke = () => { fake.revoked += 1; };
  server.setVaultRemote(fake);
  const list = await (await req("/api/vault?token=" + approved.token)).json();
  check("vault list comes from vault-remote", list.available && list.items.length === 1 && list.items[0].title === "Clip");
  res = await req("/api/vault/k123/tx/a1/seg-3.m4s");
  check("vault media route passes key + nested path", res.status === 200 && (await res.text()) === "vault-ok" && handled.includes("k123|tx/a1/seg-3.m4s"), handled.join(","));
  res = await req("/api/vault/k123/thumb/a1.jpg");
  check("vault thumbnail route", res.status === 200 && handled.includes("k123|thumb/a1.jpg"));
  const vaultEvent = await new Promise((resolve) => {
    const sock = new WebSocket(`ws://127.0.0.1:${process.env.VISUBLY_REMOTE_PORT}/ws?token=${approved.token}`);
    const timer = setTimeout(() => { sock.terminate(); resolve(null); }, 1500);
    sock.on("message", (m) => {
      const text = String(m);
      if (text.includes("connected")) fake.emit("changed", { reason: "test" });
      if (text.includes("vault_changed")) { clearTimeout(timer); sock.close(); resolve(text); }
    });
  });
  check("vault change reaches the phone over WebSocket", Boolean(vaultEvent));
  html = await (await req("/", { headers: { cookie: qrCookie } })).text();
  const script = await (await req("/remote.js")).text();
  check("phone page loads remote.js with the Kho riêng tab", html.includes('src="/remote.js"') && script.includes("fetchVault") && script.includes("Kho riêng") && script.includes("/api/vault"));
  check("device token and PC name are put into the page, < escaped", /window.__VISUBLY__ = {"token":"[0-9a-f]+","pc":/.test(html) && !html.includes("__VISUBLY_BOOT__"));

  // Restart: devices persist, QR link rotates.
  server.stop();
  check("stopping the server revokes the vault links", fake.revoked >= 1);
  await sleep(300);
  server.devices = [];
  server.loadDevices();
  info = await server.start();
  check("device token still valid after restart (persisted)", (await req("/api/videos?token=" + approved.token)).status === 200);
  check("QR cookie still valid after restart", (await req("/api/videos", { headers: { cookie: qrCookie } })).status === 200);
  check("devices listed", server.listDevices().length === 3, String(server.listDevices().length));
  check("stored file has no plain tokens", !fs.readFileSync(path.join(dataDir, "remote-devices.json"), "utf8").includes(approved.token));

  // Revoke.
  const target = server.devices.find((d) => d.name === "iPhone của Test");
  check("revoke one device", server.revokeDevice(target.id) && (await req("/api/videos?token=" + approved.token)).status === 401);
  check("other devices unaffected", (await req("/api/videos", { headers: { cookie: qrCookie } })).status === 200);
  server.revokeAllDevices();
  check("revoke all", (await req("/api/videos", { headers: { cookie: qrCookie } })).status === 401);

  // Rate limit.
  let limited = false;
  for (let i = 0; i < 8; i += 1) if ((await req("/api/request-pairing", json({ deviceName: "spam" }))).status === 429) limited = true;
  check("pairing requests are rate limited", limited);

  // ---- 3-day idle expiry ----
  {
    const fresh = server.issueDevice("iPhone mới", "test");
    res = await req("/?token=" + fresh.token);
    check("cookie lives 3 days and slides on each visit", /Max-Age=259200/.test(res.headers.get("set-cookie") || ""), res.headers.get("set-cookie") || "");
    const dev = server.devices.find((d) => d.id === fresh.device.id);
    dev.lastSeen = Date.now() - 3 * 86400000 + 60000; // 1 minute left
    check("used within 3 days: still trusted", (await req("/api/videos?token=" + fresh.token)).status === 200);
    check("…and the visit restarts the 3 days", Date.now() - dev.lastSeen < 5000);
    dev.lastSeen = Date.now() - 3 * 86400000 - 1000;
    const changed = [];
    server.once("devices_changed", (list) => changed.push(list));
    check("unused for 3 days: token refused", (await req("/api/videos?token=" + fresh.token)).status === 401);
    check("…and the phone is removed from the list", !server.devices.some((d) => d.id === fresh.device.id) && changed.length === 1);
    const old = server.issueDevice("iPhone cũ", "test");
    server.devices.find((d) => d.id === old.device.id).lastSeen = Date.now() - 4 * 86400000;
    check("hasDevices / listDevices ignore idle phones", !server.hasDevices() && server.listDevices().length === 0);
    server.saveDevices();
    server.loadDevices();
    check("idle phones are pruned when the list is loaded", server.devices.length === 0);
    check("listed devices carry their expiry", (() => { const d = server.issueDevice("x", "t"); const p = server.listDevices()[0]; server.revokeAllDevices(); return Math.abs(p.expiresAt - (Date.now() + 3 * 86400000)) < 5000 && d.token; })());
  }

  // ---- website QR claim, device check, CORS preflight, framing ----
  {
    res = await req("/api/qr-claim", { method: "OPTIONS", headers: { Origin: "https://visubly.duytheegg.xyz", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type", "Access-Control-Request-Private-Network": "true" } });
    check("preflight answers 204 with methods and Private Network Access", res.status === 204 && /POST/.test(res.headers.get("access-control-allow-methods") || "") && res.headers.get("access-control-allow-private-network") === "true");
    // The rate limiter counts per IP: start clean (the spam check above filled it).
    server.pairingAttempts.clear();
    res = await req("/api/qr-claim", json({ token: "b".repeat(32) }));
    check("qr-claim refuses a wrong QR token", res.status === 401);
    res = await req("/api/qr-claim", json({ token: server.qrToken, deviceName: "iPhone 15" }));
    const claim = await res.json();
    check("qr-claim trades the QR token for a device token", res.status === 200 && /^[0-9a-f]{64}$/.test(claim.token) && claim.idleDays === 3 && res.headers.get("access-control-allow-origin") === "*");
    check("…which opens the API", (await req("/api/videos?token=" + claim.token)).status === 200);
    res = await req("/api/device-check", json({ token: claim.token }));
    check("device-check: trusted", res.status === 200 && (await res.json()).expiresAt > Date.now());
    check("device-check: unknown token 401", (await req("/api/device-check", json({ token: "c".repeat(64) }))).status === 401);
    res = await req("/?token=" + claim.token);
    check("Remote page may only be framed by the website", (res.headers.get("content-security-policy") || "") === "frame-ancestors 'self' https://visubly.duytheegg.xyz");
    res = await req("/");
    check("…the connect page too", /frame-ancestors/.test(res.headers.get("content-security-policy") || ""));
    const gone = server.issueDevice("removed", "t");
    server.revokeDevice(gone.device.id);
    res = await req("/?token=" + claim.token, { headers: { cookie: "visubly_device=" + gone.token } });
    html = await res.text();
    check("the token in the address wins over a leftover cookie of a removed phone", res.status === 200 && html.includes(claim.token));
  }

  // ---- HTTPS on the second port ----
  {
    const forge = require("node-forge");
    const makeCert = (cn) => {
      const keys = forge.pki.rsa.generateKeyPair(2048);
      const cert = forge.pki.createCertificate();
      cert.publicKey = keys.publicKey;
      cert.serialNumber = "0" + Date.now().toString(16);
      cert.validity.notBefore = new Date(Date.now() - 60000);
      cert.validity.notAfter = new Date(Date.now() + 86400000);
      const attrs = [{ name: "commonName", value: cn }];
      cert.setSubject(attrs);
      cert.setIssuer(attrs);
      cert.sign(keys.privateKey, forge.md.sha256.create());
      return { cert: forge.pki.certificateToPem(cert), key: forge.pki.privateKeyToPem(keys.privateKey) };
    };
    const host = "abcdefgh23.lan.visubly.duytheegg.xyz";
    const httpsBase = `https://127.0.0.1:${process.env.VISUBLY_REMOTE_HTTPS_PORT}`;
    const waitHttps = async (want) => { for (let i = 0; i < 40 && server.httpsInfo().ready !== want; i += 1) await sleep(50); };
    check("no HTTPS before a certificate", server.httpsInfo().ready === false);
    info = await server.getServerInfo();
    check("QR stays the http link without HTTPS", info.pairingUrl.startsWith("http://") && info.pairingUrl.includes("token=" + server.qrToken));
    const a = makeCert(host);
    server.setTls({ host, ...a });
    await waitHttps(true);
    check("setTls opens HTTPS on port + 1", server.httpsInfo().ready && server.httpsInfo().host === host);
    const dev = server.issueDevice("iPhone https", "t");
    res = await fetch(httpsBase + "/api/health");
    check("HTTPS serves the same API", res.status === 200);
    res = await fetch(httpsBase + "/?token=" + dev.token);
    check("HTTPS serves the Remote page", res.status === 200 && (await res.text()).includes("remote.js"));
    const wss = await new Promise((resolve) => {
      const ws = new WebSocket(`wss://127.0.0.1:${process.env.VISUBLY_REMOTE_HTTPS_PORT}/ws?token=${dev.token}`, { rejectUnauthorized: false });
      ws.on("message", (m) => { resolve(String(m)); ws.close(); });
      ws.on("error", (e) => resolve("error " + e.message));
      setTimeout(() => resolve("timeout"), 1500);
    });
    check("WebSocket works over wss", wss.includes("connected"), wss);
    // Site mode (1.6.1): the website asks for the Remote page as one document and runs it itself.
    const sport = Number(process.env.VISUBLY_REMOTE_HTTPS_PORT);
    const httpsJson = (p, body, hostHeader) => new Promise((resolve) => {
      const data = JSON.stringify(body);
      const r = require("https").request({ host: "127.0.0.1", port: sport, path: p, method: "POST", rejectUnauthorized: false, servername: host,
        headers: { host: hostHeader, "content-type": "application/json", "content-length": Buffer.byteLength(data), origin: "https://visubly.duytheegg.xyz" } }, (rs) => {
        let b = "";
        rs.on("data", (d) => (b += d));
        rs.on("end", () => { let j = null; try { j = JSON.parse(b); } catch {} resolve({ status: rs.statusCode, json: j, headers: rs.headers }); });
      });
      r.on("error", (e) => resolve({ status: 0, error: e.message }));
      r.end(data);
    });
    let bundle = await httpsJson("/api/remote-bundle", { token: "c".repeat(64) }, host + ":" + sport);
    check("remote-bundle: unknown token 401", bundle.status === 401);
    bundle = await httpsJson("/api/remote-bundle", { token: dev.token }, "127.0.0.1:" + sport);
    check("remote-bundle: only under the PC's HTTPS name", bundle.status === 400);
    bundle = await httpsJson("/api/remote-bundle", { token: dev.token }, host + ":" + sport);
    const bhtml = (bundle.json && bundle.json.html) || "";
    const bootMatch = bhtml.match(/window\.__VISUBLY__ = (\{.*?\});<\/script>/);
    const bboot = bootMatch ? JSON.parse(bootMatch[1]) : {};
    check("remote-bundle: one document, styles and script inlined, CORS open",
      bundle.status === 200 && bundle.json.v === 1 && bhtml.includes("<style>") && !bhtml.includes('href="/remote.css"') && !bhtml.includes('src="/remote.js"') && bhtml.includes("function sourceFor") && bundle.headers["access-control-allow-origin"] === "*");
    check("remote-bundle: boot has the token, the PC's https base and id", bboot.token === dev.token && bboot.base === "https://" + host + ":" + sport && bboot.pcId === "abcdefgh23", JSON.stringify({ base: bboot.base, pcId: bboot.pcId }));
    check("remote-bundle: the inlined script cannot end early", (bhtml.match(/<\/script>/g) || []).length === 2);
    res = await req("/api/device-check", json({ token: dev.token }));
    check("device-check tells the site it may run the Remote itself (site: 1)", (await res.json()).site === 1);
    // PIN for Kho riêng typed on the phone (1.6.1): HTTPS only, paired device only, 10 tries a minute per address.
    const unlockCalls = [];
    server.setVaultRemote(Object.assign(new (require("events").EventEmitter)(), {
      listForClient: async () => ({ available: false, items: [], canUnlock: true }),
      unlock: async (pin, info) => { unlockCalls.push([pin, info && info.device]); return pin === "1234" ? { ok: true } : { ok: false, code: "wrong-pin", waitMs: 0 }; },
      lock: () => ({ ok: false, code: "no-lock" }), handle: async (_q, s) => s.status(404).end(), revoke: () => {}, saveResume: async () => ({ ok: true })
    }));
    res = await req("/api/vault?token=" + dev.token);
    check("locked vault list tells the phone it may type the PIN", (await res.json()).canUnlock === true);
    res = await req("/api/vault/unlock?token=" + dev.token, json({ pin: "1234" }));
    check("PIN over plain http is refused (https-only), never checked", res.status === 403 && (await res.json()).code === "https-only" && unlockCalls.length === 0);
    let un = await httpsJson("/api/vault/unlock?token=" + "c".repeat(64), { pin: "1234" }, host + ":" + sport);
    check("PIN without a paired phone: 401", un.status === 401 && unlockCalls.length === 0);
    un = await httpsJson("/api/vault/unlock?token=" + dev.token, { pin: "9999" }, host + ":" + sport);
    check("PIN over HTTPS, wrong → 403 wrong-pin", un.status === 403 && un.json && un.json.code === "wrong-pin");
    un = await httpsJson("/api/vault/unlock?token=" + dev.token, { pin: "1234" }, host + ":" + sport);
    check("PIN over HTTPS, right → 200, the phone's name goes to the PC notice", un.status === 200 && un.json.ok === true && unlockCalls[1][1] === "iPhone https", JSON.stringify(unlockCalls));
    for (let i = 0; i < 8; i++) await httpsJson("/api/vault/unlock?token=" + dev.token, { pin: "9999" }, host + ":" + sport);
    un = await httpsJson("/api/vault/unlock?token=" + dev.token, { pin: "1234" }, host + ":" + sport);
    check("more than 10 tries a minute from one address → 429 wait", un.status === 429 && un.json.code === "wait" && unlockCalls.length === 10, String(unlockCalls.length));
    server.unlockTries = new Map();
    server.setVaultRemote(null);
    info = await server.getServerInfo();
    const u = new URL(info.pairingUrl);
    const h = new URLSearchParams(u.hash.slice(1));
    check("QR opens visubly.duytheegg.xyz/remote with the PC id, ports and QR token after #",
      u.origin === "https://visubly.duytheegg.xyz" && u.pathname === "/remote/" && u.search === "" && h.get("h") === "abcdefgh23" &&
      h.get("t") === server.qrToken && h.get("sp") === process.env.VISUBLY_REMOTE_HTTPS_PORT && h.get("p") === process.env.VISUBLY_REMOTE_PORT && !!h.get("a"),
      info.pairingUrl.replace(server.qrToken, "<t>"));
    check("the http link is still given for the fallback", info.httpPairingUrl.startsWith("http://"));
    const tls = require("tls");
    const peerCn = () => new Promise((resolve) => {
      const s = tls.connect({ host: "127.0.0.1", port: Number(process.env.VISUBLY_REMOTE_HTTPS_PORT), rejectUnauthorized: false, servername: host }, () => {
        const cert = s.getPeerCertificate();
        resolve(cert && cert.fingerprint256);
        s.end();
      });
      s.on("error", () => resolve(""));
    });
    const before = await peerCn();
    const b = makeCert(host);
    server.setTls({ host, ...b });
    const after = await peerCn();
    check("a renewed certificate is served without restarting", before && after && before !== after && server.httpsInfo().ready, `${before} -> ${after}`);
    server.setTls(null);
    await waitHttps(false);
    check("setTls(null) closes HTTPS", !server.httpsInfo().ready);
    server.setTls({ host, ...b });
    await waitHttps(true);
    server.stop();
    await waitHttps(false);
    check("stopping the Remote closes HTTPS too", !server.httpsInfo().ready);
    info = await server.start();
    await waitHttps(true);
    check("starting again reopens HTTPS with the kept certificate", server.httpsInfo().ready);
  }

  server.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
  console.log(results.join("\n"));
  const failed = results.filter((r) => r.startsWith("FAIL")).length;
  console.log(failed ? `${failed} FAILED` : `ALL PASSED (${results.length})`);
  setTimeout(() => process.exit(failed ? 1 : 0), 200);
})().catch((error) => {
  console.error("FAILED", error);
  process.exit(1);
});
