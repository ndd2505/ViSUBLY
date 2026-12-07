// HTTPS for the iPhone Remote: a name of its own for this PC, <id>.lan.visubly.duytheegg.xyz, pointing at its
// Wi-Fi address, and a Let's Encrypt certificate for that name. The website's Worker (website/worker/lan.js) holds
// the DNS: it gives out the name and its key, keeps the A record on the PC's current address and sets the DNS-01
// record Let's Encrypt asks for. The certificate's private key is made here and never leaves this PC.
// With it, visubly.duytheegg.xyz/remote (https) can show the PC's Remote in a frame: an https page may not load
// http content, which is why the old QR has to leave the site for http://192.168....
//
// State: <userData>/remote-https.json. Keys (name key, ACME account key, certificate key) are protected with
// DPAPI (Electron safeStorage) when available. Nothing here is required: on any failure the Remote keeps working
// over plain http and ensure() retries later with a growing delay.
"use strict";

const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");

const WORKER = "https://visubly.duytheegg.xyz";
const LAN_SUFFIX = "lan.visubly.duytheegg.xyz";
const DIRECTORY = {
  production: "https://acme-v02.api.letsencrypt.org/directory",
  staging: "https://acme-staging-v02.api.letsencrypt.org/directory"
};
const HOUR = 3600 * 1000;
const IP_REFRESH_MS = 6 * HOUR; // keeps the record's "seen" date fresh (the Worker drops names unused for 45 days)
const RENEW_LEFT = 1 / 3; // renew when a third of the certificate's lifetime is left (30 of 90 days)
const RETRY_MS = [5 * 60 * 1000, 30 * 60 * 1000, 2 * HOUR, 6 * HOUR, 24 * HOUR];
const NOT_CONFIGURED_RETRY_MS = HOUR;
// After these, the stored wait also holds across app restarts (Let's Encrypt limits failed attempts per hour).
const WAIT_ACROSS_RESTARTS = new Set(["acme", "rate-limited", "full"]);
const TXT_WAIT_MS = 90 * 1000;
const ID_RE = /^[a-z2-7]{10}$/;

function isPrivateIpv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || ""));
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return false;
  return o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168);
}

class LanError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

class LanHttps extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.file              state file
   * @param {object} [o.safeStorage]     Electron safeStorage (DPAPI)
   * @param {() => Promise<string>} o.getIp  the PC's best LAN IPv4
   * @param {Function} [o.log]           (level, message)
   * @param {Function} [o.fetchImpl]     fetch (tests)
   * @param {object} [o.acme]            acme-client module (tests)
   * @param {Function} [o.now]
   * @param {string} [o.workerBase]      VISUBLY_LAN_WORKER
   * @param {string} [o.directoryUrl]    VISUBLY_ACME_STAGING=1 -> Let's Encrypt staging
   * @param {Function} [o.waitTxt]       (name, value) -> Promise (tests skip the DNS wait)
   */
  constructor(o) {
    super();
    this.o = o;
    this.fetch = o.fetchImpl || ((...args) => fetch(...args));
    this.now = o.now || Date.now;
    this.workerBase = (o.workerBase || process.env.VISUBLY_LAN_WORKER || WORKER).replace(/\/+$/, "");
    this.directoryUrl = o.directoryUrl || (process.env.VISUBLY_ACME_STAGING === "1" ? DIRECTORY.staging : DIRECTORY.production);
    this.state = null;
    this.running = null;
    this.current = { state: "off", host: "", notAfter: 0, error: "", retryAt: 0 };
    this.tlsCache = null;
  }

  log(level, message) {
    if (this.o.log) this.o.log(level, `remote https: ${message}`);
  }

  // ---- state file ------------------------------------------------------------------------------------------
  load() {
    if (this.state) return this.state;
    try {
      const raw = JSON.parse(fs.readFileSync(this.o.file, "utf8"));
      this.state = raw && raw.v === 1 ? raw : { v: 1 };
    } catch {
      this.state = { v: 1 };
    }
    if (this.state.id && !ID_RE.test(this.state.id)) this.state = { v: 1 };
    return this.state;
  }

  save() {
    const file = this.o.file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
    fs.renameSync(tmp, file);
  }

  protect(text) {
    const ss = this.o.safeStorage;
    if (ss && ss.isEncryptionAvailable && ss.isEncryptionAvailable()) return `dpapi:${ss.encryptString(String(text)).toString("base64")}`;
    return `plain:${Buffer.from(String(text)).toString("base64")}`;
  }

  unprotect(value) {
    const s = String(value || "");
    if (s.startsWith("plain:")) return Buffer.from(s.slice(6), "base64").toString("utf8");
    if (s.startsWith("dpapi:")) {
      const ss = this.o.safeStorage;
      if (!ss) throw new LanError("unprotect", "DPAPI unavailable");
      return ss.decryptString(Buffer.from(s.slice(6), "base64"));
    }
    throw new LanError("unprotect", "unknown key format");
  }

  // ---- public ----------------------------------------------------------------------------------------------
  status() {
    return { ...this.current };
  }

  setStatus(patch) {
    this.current = { ...this.current, ...patch };
    this.emit("status", this.status());
  }

  /** The stored certificate if it is still valid (no network): { host, cert, key, notAfter } or null. */
  cachedTls() {
    if (this.tlsCache && this.tlsCache.notAfter > this.now()) return this.tlsCache;
    const s = this.load();
    if (!s.cert || !s.certKey || !s.host || !(s.notAfter > this.now())) return null;
    try {
      this.tlsCache = { host: s.host, cert: s.cert, key: this.unprotect(s.certKey), notAfter: s.notAfter };
      if (this.current.state === "off") this.setStatus({ state: "ready", host: s.host, notAfter: s.notAfter, error: "" });
      return this.tlsCache;
    } catch (error) {
      this.log("warn", `stored certificate key unreadable (${error.message}); a new one will be made`);
      return null;
    }
  }

  /** Makes sure the name, its address and the certificate are current. One run at a time; never throws. */
  ensure({ force = false } = {}) {
    if (!this.running) {
      this.running = this.run(force).finally(() => { this.running = null; });
    }
    return this.running;
  }

  /** Forgets the name and certificate (the Worker drops the unused name later). */
  reset() {
    this.state = { v: 1 };
    this.tlsCache = null;
    try { fs.rmSync(this.o.file, { force: true }); } catch {}
    this.setStatus({ state: "off", host: "", notAfter: 0, error: "", retryAt: 0 });
  }

  // ---- steps -----------------------------------------------------------------------------------------------
  async run(force) {
    const s = this.load();
    // First run since the app started, no certificate yet: a wait stored by an earlier run (server not ready, offline)
    // does not hold the iPhone on plain http for hours; one try per app start is cheap.
    const firstRun = !this.ranOnce;
    this.ranOnce = true;
    const fresh = firstRun && !this.cachedTls() && !WAIT_ACROSS_RESTARTS.has(s.lastError);
    if (!force && !fresh && s.retryAt && s.retryAt > this.now()) {
      if (!this.cachedTls()) this.setStatus({ state: "error", retryAt: s.retryAt });
      return this.cachedTls();
    }
    try {
      const ip = await this.o.getIp();
      if (!isPrivateIpv4(ip)) {
        // Not on a home network (or only a virtual adapter): nothing an iPhone could reach by name.
        this.setStatus({ state: this.cachedTls() ? "ready" : "unavailable", error: "no-lan" });
        return this.cachedTls();
      }
      if (s.id) {
        try {
          this.creds();
        } catch {
          // The name's key cannot be opened any more (DPAPI of another Windows profile): start over.
          this.log("warn", "stored name key unreadable; a new name will be requested");
          this.state = { v: 1 };
          this.tlsCache = null;
        }
      }
      if (!this.state.id) await this.register();
      await this.updateIp(ip);
      let tls = this.cachedTls();
      if (!tls || this.needsRenewal()) {
        this.setStatus({ state: tls ? "ready" : "working", host: this.state.host, error: "" });
        tls = await this.issue();
        this.emit("tls", tls);
      }
      this.state.retryAt = 0;
      this.state.failures = 0;
      delete this.state.lastError;
      this.save();
      this.setStatus({ state: "ready", host: tls.host, notAfter: tls.notAfter, error: "", retryAt: 0 });
      return tls;
    } catch (error) {
      if (error && error.code === "bad-key") {
        // The Worker's secret changed: this name is gone. Start over with a new one next time.
        this.log("warn", "the name was not recognised; a new one will be requested");
        const keepFailures = s.failures || 0;
        this.state = { v: 1, failures: keepFailures };
        this.tlsCache = null;
      }
      const st = this.state;
      st.failures = (st.failures || 0) + 1;
      const wait = error && error.code === "not-configured" ? NOT_CONFIGURED_RETRY_MS : RETRY_MS[Math.min(RETRY_MS.length - 1, st.failures - 1)];
      st.retryAt = this.now() + wait;
      st.lastError = (error && error.code) || "failed";
      try { this.save(); } catch {}
      const tls = this.cachedTls();
      this.log("warn", `${(error && error.code) || "error"}: ${(error && error.message) || error} (retry in ${Math.round(wait / 60000)} min)`);
      this.setStatus({ state: tls ? "ready" : error && error.code === "not-configured" ? "unavailable" : "error", error: (error && error.code) || "failed", retryAt: st.retryAt });
      return tls;
    }
  }

  needsRenewal() {
    const s = this.load();
    if (!s.notAfter) return true;
    const life = Math.max(HOUR, s.notAfter - (s.notBefore || s.notAfter - 90 * 24 * HOUR));
    return s.notAfter - this.now() < life * RENEW_LEFT;
  }

  async worker(action, body) {
    let res;
    try {
      res = await this.fetch(`${this.workerBase}/api/lan/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "ViSUBLY-desktop" },
        body: JSON.stringify(body || {}),
        signal: AbortSignal.timeout(20000)
      });
    } catch (error) {
      throw new LanError("offline", `cannot reach ${this.workerBase}: ${error.message}`);
    }
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok || !data || data.ok === false) {
      // A site without this API yet (older Worker: its static 404 page) counts as not set up, not as an outage.
      const code = (data && data.error) || (!data && (res.status === 404 || res.status === 405) ? "not-configured" : `http-${res.status}`);
      throw new LanError(code, (data && data.message) || `HTTP ${res.status}`, { status: res.status });
    }
    return data;
  }

  async register() {
    const data = await this.worker("register", {});
    if (!ID_RE.test(String(data.id || "")) || !/^[0-9a-f]{64}$/.test(String(data.key || "")) || data.host !== `${data.id}.${LAN_SUFFIX}`) {
      throw new LanError("bad-answer", "unexpected register answer");
    }
    const s = this.load();
    Object.assign(s, { id: data.id, key: this.protect(data.key), host: data.host, ip: "", ipAt: 0 });
    delete s.cert; delete s.certKey; delete s.notAfter; delete s.notBefore;
    this.tlsCache = null;
    this.save();
    this.log("info", `new name ${data.host}`);
  }

  creds() {
    const s = this.load();
    return { id: s.id, key: this.unprotect(s.key) };
  }

  async updateIp(ip) {
    const s = this.load();
    if (s.ip === ip && this.now() - (s.ipAt || 0) < IP_REFRESH_MS) return;
    await this.worker("ip", { ...this.creds(), ip });
    s.ip = ip;
    s.ipAt = this.now();
    this.save();
  }

  async issue() {
    const acme = this.o.acme || require("acme-client");
    const s = this.load();
    const host = s.host;
    let accountKey;
    try {
      accountKey = s.account ? this.unprotect(s.account) : "";
    } catch {
      accountKey = "";
    }
    if (!accountKey) {
      accountKey = String(await acme.crypto.createPrivateEcdsaKey());
      s.account = this.protect(accountKey);
      this.save();
    }
    const certKey = String(await acme.crypto.createPrivateEcdsaKey());
    const [, csr] = await acme.crypto.createCsr({ commonName: host }, certKey);
    const client = new acme.Client({ directoryUrl: this.directoryUrl, accountKey });
    const creds = this.creds();
    let cert;
    try {
      cert = await client.auto({
        csr,
        // The ACME account has no e-mail: Let's Encrypt allows that, and no personal data leaves the PC.
        termsOfServiceAgreed: true,
        challengePriority: ["dns-01"],
        skipChallengeVerification: true,
        challengeCreateFn: async (_authz, challenge, keyAuthorization) => {
          if (challenge.type !== "dns-01") throw new LanError("acme", `unexpected challenge ${challenge.type}`);
          await this.worker("acme", { ...creds, value: keyAuthorization });
          await (this.o.waitTxt || ((n, v) => this.waitTxt(n, v)))(`_acme-challenge.${host}`, keyAuthorization);
        },
        challengeRemoveFn: async () => {
          await this.worker("acme-clear", creds).catch(() => {});
        }
      });
    } catch (error) {
      if (error instanceof LanError) throw error;
      throw new LanError("acme", String((error && error.message) || error).slice(0, 300));
    }
    const pem = String(cert);
    const info = acme.crypto.readCertificateInfo(pem);
    const notAfter = new Date(info.notAfter).getTime();
    const notBefore = new Date(info.notBefore).getTime();
    if (!(notAfter > this.now())) throw new LanError("acme", "certificate already expired");
    Object.assign(s, { cert: pem, certKey: this.protect(certKey), notAfter, notBefore });
    this.save();
    this.tlsCache = { host, cert: pem, key: certKey, notAfter };
    this.log("info", `certificate for ${host} until ${new Date(notAfter).toISOString().slice(0, 10)}`);
    return this.tlsCache;
  }

  /** Waits until public DNS (DoH) serves the challenge value, so Let's Encrypt finds it on its first look. */
  async waitTxt(name, value) {
    const deadline = this.now() + TXT_WAIT_MS;
    const resolvers = [
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`,
      `https://dns.google/resolve?name=${encodeURIComponent(name)}&type=TXT`
    ];
    let seen = 0;
    while (this.now() < deadline) {
      seen = 0;
      for (const url of resolvers) {
        try {
          const res = await this.fetch(url, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(8000) });
          const data = await res.json();
          if ((data.Answer || []).some((a) => String(a.data || "").replace(/"/g, "") === value)) seen += 1;
        } catch {}
      }
      if (seen === resolvers.length) break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    if (!seen) throw new LanError("dns-wait", "the challenge record did not show up in public DNS");
    await new Promise((r) => setTimeout(r, 2000));
  }
}

module.exports = { LanHttps, LanError, isPrivateIpv4, LAN_SUFFIX };
