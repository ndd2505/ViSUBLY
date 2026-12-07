// Tests src/main/lan-https.js against the website's real Worker code (website/worker/lan.js) with a fake Cloudflare
// DNS API and a fake ACME client: name registration, A record on the PC's address, the DNS-01 record during the
// challenge, certificate storage (keys protected), renewal, IP changes, retries and the not-configured case.
// Usage: node scripts/test-lan-https.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { LanHttps, isPrivateIpv4 } = require("../src/main/lan-https");

const results = [];
let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    results.push(`ok   ${name}`);
  } catch (error) {
    results.push(`FAIL ${name}\n     ${error.stack || error.message}`);
    process.exitCode = 1;
  }
}

const DAY = 86400000;

// ---- fake Cloudflare DNS (same shape as website/tests/lan.test.mjs) ----
function fakeCloudflare() {
  const db = [];
  let next = 0;
  const ok = (result, extra = {}) => new Response(JSON.stringify({ success: true, result, ...extra }), { headers: { "content-type": "application/json" } });
  const impl = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method || "GET";
    if (u.pathname === "/client/v4/zones") return ok([{ id: "z1" }]);
    const m = /^\/client\/v4\/zones\/z1\/dns_records(?:\/([^/]+))?$/.exec(u.pathname);
    if (method === "GET") {
      const type = u.searchParams.get("type");
      const name = u.searchParams.get("name");
      const ends = u.searchParams.get("name.endswith");
      const hits = db.filter((r) => (!type || r.type === type) && (!name || r.name === name) && (!ends || r.name.endsWith(ends)));
      return ok(hits, { result_info: { total_count: hits.length, total_pages: 1 } });
    }
    const body = init.body ? JSON.parse(init.body) : {};
    if (method === "POST") { const r = { id: `r${next++}`, ...body }; db.push(r); return ok(r); }
    const rec = db.find((r) => r.id === m[1]);
    if (method === "PATCH") { Object.assign(rec, body); return ok(rec); }
    if (method === "DELETE") { db.splice(db.indexOf(rec), 1); return ok({}); }
    throw new Error("unexpected");
  };
  return { impl, db };
}

// ---- fake ACME: checks the TXT record exists while the challenge runs, returns a "certificate" with dates ----
function fakeAcme(clock, cf, { lifeDays = 90, fail = null } = {}) {
  let n = 0;
  const stats = { issued: 0, accounts: new Set(), txtSeen: [] };
  const acme = {
    crypto: {
      createPrivateEcdsaKey: async () => Buffer.from(`-----BEGIN PRIVATE KEY-----\nKEY${++n}\n-----END PRIVATE KEY-----\n`),
      createCsr: async ({ commonName }, key) => [key, Buffer.from(`CSR:${commonName}`)],
      readCertificateInfo: (pem) => {
        const data = JSON.parse(Buffer.from(pem.split("\n")[1], "base64").toString("utf8"));
        return { notBefore: new Date(data.nb), notAfter: new Date(data.na), domains: { commonName: data.cn } };
      }
    },
    Client: class {
      constructor(o) { this.o = o; stats.accounts.add(String(o.accountKey)); }
      async auto(opts) {
        assert.strictEqual(opts.termsOfServiceAgreed, true);
        assert.deepStrictEqual(opts.challengePriority, ["dns-01"]);
        if (fail) throw new Error(fail);
        const cn = String(opts.csr).slice(4);
        const value = "v".repeat(43);
        await opts.challengeCreateFn({}, { type: "dns-01" }, value);
        stats.txtSeen.push(cf.db.filter((r) => r.type === "TXT" && r.name === `_acme-challenge.${cn}` && r.content === `"${value}"`).length);
        await opts.challengeRemoveFn({}, { type: "dns-01" }, value);
        stats.issued += 1;
        const now = clock.now;
        const body = Buffer.from(JSON.stringify({ cn, nb: now, na: now + lifeDays * DAY, n: stats.issued })).toString("base64");
        return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
      }
    }
  };
  return { acme, stats };
}

// Fake DPAPI: reversible but not plain text, so the test can check nothing secret is stored readable. Each
// "Windows profile" only opens what it encrypted itself.
const fakeSafeStorage = (profile = "A") => ({
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(profile + Buffer.from(s, "utf8").toString("hex").split("").reverse().join(""), "utf8"),
  decryptString: (b) => {
    const text = b.toString("utf8");
    if (text[0] !== profile) throw new Error("DPAPI: key unavailable");
    return Buffer.from(text.slice(1).split("").reverse().join(""), "hex").toString("utf8");
  }
});

(async () => {
  const { lanRoute } = await import("../website/worker/lan.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "visubly-lan-"));
  const SECRET = "lan-test-secret";

  // A PC world: clock, IP, fake Cloudflare, Worker env, and a fetch that routes /api/lan/* into the real Worker.
  function world({ workerEnv = { LAN_SECRET: SECRET, LAN_DNS_TOKEN: "t" }, offline = false } = {}) {
    const clock = { now: Date.parse("2026-12-07T08:00:00Z") };
    const cf = fakeCloudflare();
    const calls = [];
    const w = {
      clock, cf, calls, ip: "192.168.1.2", offline, workerEnv,
      fetchImpl: async (url, init = {}) => {
        const u = new URL(String(url));
        if (w.offline) throw new TypeError("fetch failed");
        if (u.hostname === "visubly.test") {
          calls.push(u.pathname.replace("/api/lan/", ""));
          if (w.oldSite) return new Response("<!doctype html><title>404</title>", { status: 404, headers: { "content-type": "text/html" } });
          const res = await lanRoute(new Request(`https://visubly.duytheegg.xyz${u.pathname}`, { method: init.method, body: init.body, headers: init.headers }), w.workerEnv, { fetchImpl: cf.impl, now: clock.now });
          return res || new Response("not found", { status: 404 });
        }
        throw new Error(`unexpected fetch ${url}`);
      }
    };
    return w;
  }
  const make = (w, file, extra = {}) => {
    const { acme, stats } = extra.acme ? { acme: extra.acme, stats: extra.stats } : fakeAcme(w.clock, w.cf, extra.acmeOpts);
    const lan = new LanHttps({
      file,
      safeStorage: extra.safeStorage || fakeSafeStorage(),
      getIp: async () => w.ip,
      fetchImpl: w.fetchImpl,
      acme,
      now: () => w.clock.now,
      workerBase: "https://visubly.test",
      directoryUrl: "https://acme.test/directory",
      waitTxt: async () => {}
    });
    return { lan, stats, acme };
  };

  await test("private IPv4 check matches the Worker's", () => {
    assert.ok(isPrivateIpv4("192.168.1.2") && isPrivateIpv4("10.1.2.3") && isPrivateIpv4("172.20.0.1"));
    assert.ok(!isPrivateIpv4("8.8.8.8") && !isPrivateIpv4("127.0.0.1") && !isPrivateIpv4("172.32.0.1") && !isPrivateIpv4(""));
  });

  await test("first run: name, A record, DNS-01 record during the challenge, certificate stored with keys protected", async () => {
    const w = world();
    const file = path.join(dir, "a.json");
    const { lan, stats } = make(w, file);
    const events = { tls: [], status: [] };
    lan.on("tls", (t) => events.tls.push(t));
    lan.on("status", (s) => events.status.push(s.state));
    const tls = await lan.ensure();
    assert.ok(tls && /^[a-z2-7]{10}\.lan\.visubly\.duytheegg\.xyz$/.test(tls.host), JSON.stringify(tls && tls.host));
    assert.deepStrictEqual(w.calls, ["register", "ip", "acme", "acme-clear"]);
    const a = w.cf.db.filter((r) => r.type === "A");
    assert.strictEqual(a.length, 1);
    assert.strictEqual(a[0].name, tls.host);
    assert.strictEqual(a[0].content, "192.168.1.2");
    assert.deepStrictEqual(stats.txtSeen, [1], "TXT present while Let's Encrypt looks");
    assert.strictEqual(w.cf.db.filter((r) => r.type === "TXT").length, 0, "TXT removed afterwards");
    assert.strictEqual(events.tls.length, 1);
    assert.ok(events.status.includes("working") && events.status[events.status.length - 1] === "ready");
    assert.strictEqual(lan.status().state, "ready");
    assert.strictEqual(lan.status().notAfter, w.clock.now + 90 * DAY);
    const saved = fs.readFileSync(file, "utf8");
    assert.ok(saved.includes("BEGIN CERTIFICATE"), "public certificate stored");
    assert.ok(!saved.includes("PRIVATE KEY") && !/"key":\s*"[0-9a-f]{64}"/.test(saved), "no readable private key or name key");
    assert.ok(/"key":\s*"dpapi:/.test(saved) && /"certKey":\s*"dpapi:/.test(saved) && /"account":\s*"dpapi:/.test(saved));
  });

  await test("next runs: nothing to do; an IP change only moves the A record; a restart reuses the stored certificate", async () => {
    const w = world();
    const file = path.join(dir, "b.json");
    const { lan, stats } = make(w, file);
    const first = await lan.ensure();
    w.calls.length = 0;
    w.clock.now += 2 * 3600 * 1000;
    await lan.ensure();
    assert.deepStrictEqual(w.calls, [], "same IP, fresh certificate: no network");
    w.ip = "192.168.1.77";
    await lan.ensure();
    assert.deepStrictEqual(w.calls, ["ip"]);
    assert.strictEqual(w.cf.db.find((r) => r.type === "A").content, "192.168.1.77");
    w.calls.length = 0;
    w.clock.now += 7 * 3600 * 1000;
    await lan.ensure();
    assert.deepStrictEqual(w.calls, ["ip"], "after 6 h the record's seen date is refreshed");
    assert.strictEqual(stats.issued, 1);
    // A new start of the app (new instance, same file): the certificate is there before any network.
    w.offline = true;
    const again = make(w, file).lan;
    const cached = again.cachedTls();
    assert.ok(cached && cached.cert === first.cert && cached.key === first.key && cached.host === first.host);
    assert.strictEqual(again.status().state, "ready");
  });

  await test("renewal when a third of the lifetime is left, same name and account", async () => {
    const w = world();
    const file = path.join(dir, "c.json");
    const { lan, stats } = make(w, file);
    const first = await lan.ensure();
    w.clock.now += 59 * DAY;
    await lan.ensure();
    assert.strictEqual(stats.issued, 1, "31 days left of 90: not yet");
    w.clock.now += 2 * DAY;
    const tlsEvents = [];
    lan.on("tls", (t) => tlsEvents.push(t));
    const second = await lan.ensure();
    assert.strictEqual(stats.issued, 2);
    assert.strictEqual(second.host, first.host);
    assert.notStrictEqual(second.cert, first.cert);
    assert.strictEqual(tlsEvents.length, 1);
    assert.strictEqual(stats.accounts.size, 1, "one ACME account per PC, reused");
  });

  await test("Worker not configured yet: unavailable, retried after 1 h, plain http stays", async () => {
    const w = world({ workerEnv: {} });
    const { lan } = make(w, path.join(dir, "d.json"));
    const tls = await lan.ensure();
    assert.strictEqual(tls, null);
    assert.strictEqual(lan.status().state, "unavailable");
    assert.strictEqual(lan.status().error, "not-configured");
    assert.strictEqual(lan.status().retryAt, w.clock.now + 3600 * 1000);
    w.calls.length = 0;
    await lan.ensure();
    assert.deepStrictEqual(w.calls, [], "waits for the retry time");
    w.workerEnv = { LAN_SECRET: SECRET, LAN_DNS_TOKEN: "t" };
    const forced = await lan.ensure({ force: true });
    assert.ok(forced && lan.status().state === "ready", "force (button) tries at once");
  });

  await test("an app restart tries again at once after 'server not ready', not after a Let's Encrypt failure", async () => {
    const w = world();
    w.oldSite = true;
    const file = path.join(dir, "restart.json");
    const first = make(w, file).lan;
    assert.strictEqual(await first.ensure(), null);
    assert.strictEqual(first.status().error, "not-configured");
    w.oldSite = false;
    w.calls.length = 0;
    await first.ensure();
    assert.deepStrictEqual(w.calls, [], "same run: waits for the retry time");
    const second = make(w, file).lan; // the app started again (website deployed meanwhile)
    assert.ok(await second.ensure(), "new app run: tries at once and gets the certificate");
    assert.strictEqual(second.status().state, "ready");
    // Let's Encrypt failing: that wait holds across restarts (it limits failed attempts per hour).
    const w2 = world();
    const file2 = path.join(dir, "restart-acme.json");
    const failing = make(w2, file2, { acmeOpts: { fail: "boom" } }).lan;
    assert.strictEqual(await failing.ensure(), null);
    const code = failing.status().error;
    assert.ok(code === "acme", "error " + code);
    w2.calls.length = 0;
    const again = make(w2, file2).lan;
    await again.ensure();
    assert.deepStrictEqual(w2.calls, [], "after an ACME failure the next app run still waits");
  });

  await test("site not updated yet (its 404 page): not configured, retried after 1 h", async () => {
    const w = world();
    w.oldSite = true;
    const { lan } = make(w, path.join(dir, "d2.json"));
    assert.strictEqual(await lan.ensure(), null);
    assert.strictEqual(lan.status().state, "unavailable");
    assert.strictEqual(lan.status().error, "not-configured");
    assert.strictEqual(lan.status().retryAt, w.clock.now + 3600 * 1000);
  });

  await test("offline: growing retry delay (5 min, 30 min), then works", async () => {
    const w = world({ offline: true });
    const { lan } = make(w, path.join(dir, "e.json"));
    assert.strictEqual(await lan.ensure(), null);
    assert.strictEqual(lan.status().state, "error");
    assert.strictEqual(lan.status().retryAt - w.clock.now, 5 * 60 * 1000);
    w.clock.now += 5 * 60 * 1000 + 1;
    await lan.ensure();
    assert.strictEqual(lan.status().retryAt - w.clock.now, 30 * 60 * 1000);
    w.offline = false;
    w.clock.now += 30 * 60 * 1000 + 1;
    assert.ok(await lan.ensure());
    assert.strictEqual(lan.status().state, "ready");
  });

  await test("Let's Encrypt failing keeps the old certificate in use and retries later", async () => {
    const w = world();
    const file = path.join(dir, "f.json");
    const { lan } = make(w, file);
    const first = await lan.ensure();
    w.clock.now += 62 * DAY;
    const broken = make(w, file, { acmeOpts: { fail: "urn:ietf:params:acme:error:rateLimited" } }).lan;
    const tls = await broken.ensure();
    assert.ok(tls && tls.cert === first.cert, "still valid for 28 days: keeps serving it");
    assert.strictEqual(broken.status().state, "ready");
    assert.strictEqual(broken.status().error, "acme");
    assert.ok(broken.status().retryAt > w.clock.now);
  });

  await test("the Worker forgot the name (secret changed): a new name next time", async () => {
    const w = world();
    const file = path.join(dir, "g.json");
    const { lan } = make(w, file);
    const first = await lan.ensure();
    w.workerEnv = { LAN_SECRET: "a different secret", LAN_DNS_TOKEN: "t" };
    w.ip = "192.168.1.9"; // forces an /ip call, which now fails with bad-key
    await lan.ensure();
    assert.strictEqual(lan.status().error, "bad-key");
    w.clock.now += 5 * 60 * 1000 + 1;
    const second = await lan.ensure();
    assert.ok(second && second.host !== first.host, "registered again");
  });

  await test("no home network address (only VPN / no Wi-Fi): nothing is sent", async () => {
    const w = world();
    w.ip = "100.64.3.4";
    const { lan } = make(w, path.join(dir, "h.json"));
    assert.strictEqual(await lan.ensure(), null);
    assert.strictEqual(lan.status().state, "unavailable");
    assert.strictEqual(lan.status().error, "no-lan");
    assert.deepStrictEqual(w.calls, []);
  });

  await test("a key DPAPI can no longer open (new Windows profile): a new certificate is made", async () => {
    const w = world();
    const file = path.join(dir, "i.json");
    const { lan, stats } = make(w, file);
    await lan.ensure();
    const first = JSON.parse(fs.readFileSync(file, "utf8")).host;
    const later = make(w, file, { safeStorage: fakeSafeStorage("B") });
    assert.strictEqual(later.lan.cachedTls(), null);
    // The name key cannot be read either: it starts over with a new name and certificate right away.
    const tls = await later.lan.ensure();
    assert.ok(tls && tls.host !== first, "new name");
    assert.strictEqual(later.lan.status().state, "ready");
    assert.strictEqual(later.stats.issued, 1);
    assert.strictEqual(stats.issued, 1);
  });

  await test("one run at a time", async () => {
    const w = world();
    const { lan } = make(w, path.join(dir, "j.json"));
    const [a, b] = await Promise.all([lan.ensure(), lan.ensure()]);
    assert.strictEqual(a, b);
    assert.strictEqual(w.calls.filter((c) => c === "register").length, 1);
  });

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(results.join("\n"));
  console.log(process.exitCode ? `\nFAILED (${passed} passed)` : `\nALL PASSED (${passed})`);
})();
