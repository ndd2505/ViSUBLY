// Tests for src/main/mega.js (links, keys, names, MAC) and src/main/mega-runner.js (download, resume, quota,
// expired link, damaged data) against a fake MEGA API + file server on 127.0.0.1. node scripts/test-mega.js
"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const mega = require("../src/main/mega");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL - ${name}\n  ${error && error.stack ? error.stack.split("\n").slice(0, 4).join("\n  ") : error}`);
  }
}

const b64 = (buf) => mega.toB64(buf);

// ---------------------------------------------------------------- fake MEGA ----
function buildShare() {
  const folderKey = crypto.randomBytes(16);
  const enc = (raw) => b64(mega.aesEcbEncrypt(folderKey, raw));
  const files = new Map(); // handle -> {plain, cipher, key}
  const nodes = [];
  const folder = (h, p, name, key = crypto.randomBytes(16)) => {
    nodes.push({ h, p, t: 1, a: mega.encryptAttrs(key, { n: name }), k: `ROOTHND1:${enc(key)}`, ts: 1 });
  };
  const file = (h, p, name, size, { keyParts } = {}) => {
    const plain = crypto.randomBytes(size);
    const key = mega.makeFileKey(plain);
    const cipher = (() => {
      const c = mega.ctrAt(key, 0);
      return Buffer.concat([c.update(plain), c.final()]);
    })();
    files.set(h, { plain, cipher, key });
    const k = keyParts ? keyParts(enc(key)) : `ROOTHND1:${enc(key)}`;
    nodes.push({ h, p, t: 0, s: size, a: mega.encryptAttrs(mega.splitKey(key).aes, { n: name }), k, ts: 2 });
  };
  folder("ROOTHND1", "PARENT00", "Show", folderKey);
  folder("SUBFOLD1", "ROOTHND1", "Season 1");
  file("FILEAAA1", "SUBFOLD1", "Ep 01.mp4", 20 * 1024 * 1024 + 12345);
  file("FILEBBB1", "ROOTHND1", "cover.jpg", 5000);
  // A key listed for another share first (MEGA does that): the root's part must be used.
  file("FILECCC1", "ROOTHND1", "Ep 02.mkv", 300000, { keyParts: (good) => `XXXXXXXX:${b64(crypto.randomBytes(32))}/ROOTHND1:${good}` });
  // A key that does not open the name.
  nodes.push({ h: "FILEDDD1", p: "ROOTHND1", t: 0, s: 10, a: mega.encryptAttrs(crypto.randomBytes(16), { n: "x.mp4" }), k: `ROOTHND1:${b64(crypto.randomBytes(32))}`, ts: 3 });
  return { folderKey, files, nodes, link: `https://mega.nz/folder/FOLDER01#${b64(folderKey)}` };
}

function startServer(share) {
  const ctl = { failOnce: new Set(), truncateOnce: new Set(), quotaAfter: 0, served: 0, token: "t1", expireAfterFirst: false, corrupt: false, gCalls: 0, getQuota: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/cs") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const cmds = JSON.parse(body);
        const out = cmds.map((cmd) => {
          if (url.searchParams.get("n") !== "FOLDER01") return -9;
          if (cmd.a === "f") return { f: share.nodes };
          if (cmd.a === "g") {
            ctl.gCalls += 1;
            if (ctl.getQuota) return { e: -17, tl: ctl.getQuota };
            const f = share.files.get(cmd.n);
            if (!f) return { e: -9 };
            return { s: f.plain.length, g: `http://127.0.0.1:${server.address().port}/dl/${cmd.n}/${ctl.token}` };
          }
          return -2;
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out));
      });
      return;
    }
    const m = url.pathname.match(/^\/dl\/(\w+)\/(\w+)\/(\d+)-(\d+)$/);
    if (req.method === "GET" && m) {
      const [, handle, token, a, b] = m;
      const f = share.files.get(handle);
      if (!f) return res.writeHead(404).end();
      if (token !== ctl.token) return res.writeHead(403).end();
      const start = Number(a);
      if (ctl.quotaAfter && ctl.served >= ctl.quotaAfter) return res.writeHead(509, { "X-MEGA-Time-Left": "120" }).end();
      if (ctl.failOnce.delete(start)) return res.writeHead(500).end();
      let data = f.cipher.subarray(start, Number(b) + 1);
      if (ctl.truncateOnce.delete(start)) data = data.subarray(0, data.length - 1000);
      if (ctl.corrupt) {
        data = Buffer.from(data);
        data[100] ^= 0xff;
      }
      ctl.served += data.length;
      if (ctl.expireAfterFirst) {
        ctl.expireAfterFirst = false;
        ctl.token = "t2";
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": data.length });
      return res.end(data);
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, ctl, api: `http://127.0.0.1:${server.address().port}/cs` })));
}

function runRunner(item, apiUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mega-item-"));
  const itemFile = path.join(dir, "item.json");
  fs.writeFileSync(itemFile, JSON.stringify(item));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, "..", "src", "main", "mega-runner.js"), "download", "--item-file", itemFile], {
      env: { ...process.env, VISUBLY_MEGA_API: apiUrl },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("close", (code) => {
      fs.rmSync(dir, { recursive: true, force: true });
      const events = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
      resolve({ code, events, err, text: out });
    });
  });
}

(async () => {
  // ---------------------------------------------------------------- links ----
  await test("parseLink reads new and old folder / file links", () => {
    const fk = b64(crypto.randomBytes(16));
    const ik = b64(crypto.randomBytes(32));
    let p = mega.parseLink(`https://mega.nz/folder/W3YgBCBL#${fk}`);
    assert.equal(p.kind, "folder");
    assert.equal(p.id, "W3YgBCBL");
    assert.equal(p.key.length, 16);
    assert.equal(p.sub, null);
    p = mega.parseLink(`mega.nz/folder/W3YgBCBL#${fk}/folder/f6YXxRaL`);
    assert.deepEqual(p.sub, { kind: "folder", id: "f6YXxRaL" });
    assert.equal(p.link, `https://mega.nz/folder/W3YgBCBL#${fk}/folder/f6YXxRaL`);
    p = mega.parseLink(`https://mega.nz/folder/W3YgBCBL#${fk}/file/abcd1234`);
    assert.deepEqual(p.sub, { kind: "file", id: "abcd1234" });
    assert.equal(mega.parseLink(`https://mega.nz/file/abcd1234#${ik}`).kind, "file");
    assert.equal(mega.parseLink(`https://mega.nz/embed/abcd1234#${ik}`).kind, "file");
    assert.equal(mega.parseLink(`https://mega.nz/#F!W3YgBCBL!${fk}`).kind, "folder");
    assert.equal(mega.parseLink(`https://mega.co.nz/#!abcd1234!${ik}`).kind, "file");
  });

  await test("parseLink refuses links without a usable key", () => {
    assert.equal(mega.parseLink("https://mega.nz/folder/W3YgBCBL"), null);
    assert.equal(mega.parseLink("https://mega.nz/folder/W3YgBCBL#short"), null);
    assert.equal(mega.parseLink(`https://mega.nz/file/abcd1234#${b64(crypto.randomBytes(16))}`), null); // file key is 32 bytes
    assert.equal(mega.parseLink(`https://example.com/folder/W3YgBCBL#${b64(crypto.randomBytes(16))}`), null);
    assert.equal(mega.looksLikeMega("mega.nz/whatever"), true);
    assert.equal(mega.looksLikeMega("https://example.com"), false);
  });

  // ---------------------------------------------------------------- crypto ----
  await test("names: attributes round-trip, a wrong key gives null", () => {
    const k = crypto.randomBytes(16);
    const a = mega.encryptAttrs(k, { n: "Tập 1 – phim.mp4" });
    assert.equal(mega.decryptAttrs(k, a).n, "Tập 1 – phim.mp4");
    assert.equal(mega.decryptAttrs(crypto.randomBytes(16), a), null);
  });

  await test("MAC is the same however the data is split, and catches one changed byte", () => {
    const data = crypto.randomBytes(3 * 1024 * 1024 + 777); // crosses chunk sizes 128K..1M
    const key = mega.makeFileKey(data);
    for (const step of [1 << 20, 65536, 8 * 1024 * 1024 + 5, 4099]) {
      const mac = new mega.MacState(key);
      for (let i = 0; i < data.length; i += step) mac.update(data.subarray(i, i + step));
      assert.ok(mac.check(), `split ${step}`);
    }
    const bad = Buffer.from(data);
    bad[2 * 1024 * 1024] ^= 1;
    const mac = new mega.MacState(key);
    mac.update(bad);
    assert.equal(mac.check(), false);
  });

  await test("CTR from an offset gives the same bytes as from the start", () => {
    const key = mega.makeFileKey(Buffer.alloc(0));
    const data = crypto.randomBytes(9 * 1024 * 1024);
    const all = (() => { const c = mega.ctrAt(key, 0); return Buffer.concat([c.update(data), c.final()]); })();
    const at = 8 * 1024 * 1024;
    const part = (() => { const c = mega.ctrAt(key, at); return Buffer.concat([c.update(data.subarray(at)), c.final()]); })();
    assert.ok(part.equals(all.subarray(at)));
  });

  // ---------------------------------------------------------------- API ----
  const share = buildShare();
  const { server, ctl, api } = await startServer(share);
  process.env.VISUBLY_MEGA_API = api;
  const options = { apiUrl: api };

  await test("listLink: names, sub folder paths, video flags, unreadable count", async () => {
    const r = await mega.listLink(share.link, options);
    assert.equal(r.kind, "folder");
    assert.equal(r.title, "Show");
    assert.equal(r.unreadable, 1);
    const byName = Object.fromEntries(r.files.map((f) => [f.name, f]));
    assert.deepEqual(Object.keys(byName).sort(), ["Ep 01.mp4", "Ep 02.mkv", "cover.jpg"]);
    assert.equal(byName["Ep 01.mp4"].path, "Season 1");
    assert.equal(byName["Ep 01.mp4"].video, true);
    assert.equal(byName["cover.jpg"].video, false);
    assert.equal(byName["Ep 02.mkv"].video, true, "key listed second still opens");
    assert.equal(byName["Ep 01.mp4"].size, 20 * 1024 * 1024 + 12345);
  });

  await test("listLink of a sub folder link lists only that folder, paths relative to it", async () => {
    const r = await mega.listLink(`${share.link}/folder/SUBFOLD1`, options);
    assert.equal(r.title, "Season 1");
    assert.deepEqual(r.files.map((f) => [f.name, f.path]), [["Ep 01.mp4", ""]]);
  });

  await test("a wrong folder key is reported as a bad key", async () => {
    await assert.rejects(mega.listLink(`https://mega.nz/folder/FOLDER01#${b64(crypto.randomBytes(16))}`, options), (e) => e.code === "bad-key");
  });

  await test("downloadUrl: link + size; the quota answer carries the wait", async () => {
    const r = await mega.downloadUrl(share.link, "FILEAAA1", options);
    assert.match(r.url, /\/dl\/FILEAAA1\//);
    assert.equal(r.size, 20 * 1024 * 1024 + 12345);
    ctl.getQuota = 300;
    await assert.rejects(mega.downloadUrl(share.link, "FILEAAA1", options), (e) => e.code === "quota");
    ctl.getQuota = 0;
  });

  // ---------------------------------------------------------------- runner ----
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "mega-out-"));
  const file = share.files.get("FILEAAA1");
  const item = (id, name) => ({ id, output: path.join(work, name), overwrite: true, workers: 3, mega: { link: share.link, handle: "FILEAAA1", size: file.plain.length } });
  const workDir = (id) => path.join(work, ".extracting_video_tmp", `mega_${id}`);

  await test("runner: downloads, retries a failed and a short part, checks the MAC, cleans up", async () => {
    ctl.failOnce.add(8 * 1024 * 1024);
    ctl.truncateOnce.add(16 * 1024 * 1024);
    const r = await runRunner(item("a1", "a.mp4"), api);
    assert.equal(r.code, 0, r.text + r.err);
    assert.ok(fs.readFileSync(path.join(work, "a.mp4")).equals(file.plain));
    assert.ok(r.events.some((e) => e.event === "done"));
    assert.ok(r.events.filter((e) => e.event === "warning").length >= 2, "retries are reported");
    assert.ok(r.events.some((e) => e.event === "log" && /integrity check passed/.test(e.message)));
    assert.equal(fs.existsSync(workDir("a1")), false);
    assert.ok(!r.text.includes(b64(share.folderKey)), "the key is never printed");
    assert.ok(!r.text.includes("Ep 01"), "the file name is never printed");
  });

  await test("runner: quota -> exit 3 + wait; the next run continues from the parts kept", async () => {
    ctl.served = 0;
    ctl.quotaAfter = 9 * 1024 * 1024;
    const r1 = await runRunner({ ...item("q1", "q.mp4"), workers: 2 }, api);
    assert.equal(r1.code, 3, r1.text + r1.err);
    const quota = r1.events.find((e) => e.event === "quota");
    assert.equal(quota && quota.seconds, 120);
    assert.equal(fs.existsSync(path.join(work, "q.mp4")), false);
    const kept = fs.readFileSync(path.join(workDir("q1"), "done.list"), "utf8").split(/\s+/).filter(Boolean);
    assert.ok(kept.length >= 1, "at least one part kept");
    ctl.quotaAfter = 0;
    ctl.served = 0;
    const r2 = await runRunner(item("q1", "q.mp4"), api);
    assert.equal(r2.code, 0, r2.text + r2.err);
    assert.ok(r2.events.some((e) => e.event === "log" && /^Continuing: \d\/3 parts/.test(e.message)));
    assert.ok(ctl.served <= file.plain.length - 8 * 1024 * 1024 + 1, "kept parts are not fetched again");
    assert.ok(fs.readFileSync(path.join(work, "q.mp4")).equals(file.plain));
  });

  await test("runner: an expired download link is asked for again", async () => {
    ctl.expireAfterFirst = true;
    const before = ctl.gCalls;
    const r = await runRunner({ ...item("e1", "e.mp4"), workers: 2 }, api);
    assert.equal(r.code, 0, r.text + r.err);
    assert.ok(ctl.gCalls - before >= 2, "a new link was asked for");
    assert.ok(fs.readFileSync(path.join(work, "e.mp4")).equals(file.plain));
  });

  await test("runner: damaged data fails the MAC check, no file left, parts dropped", async () => {
    ctl.corrupt = true;
    const r = await runRunner(item("c1", "c.mp4"), api);
    ctl.corrupt = false;
    assert.equal(r.code, 1);
    const error = r.events.find((e) => e.event === "error");
    assert.match(error.message, /bị hỏng/);
    assert.ok(r.events.some((e) => e.event === "failed"));
    assert.equal(fs.existsSync(path.join(work, "c.mp4")), false);
    assert.equal(fs.existsSync(workDir("c1")), false);
  });

  await test("runner: a file no longer in the link fails with a clear message", async () => {
    const r = await runRunner({ ...item("g1", "g.mp4"), mega: { link: share.link, handle: "GONE0000", size: 1 } }, api);
    assert.equal(r.code, 1);
    assert.match(r.events.find((e) => e.event === "error").message, /không còn/);
  });

  server.close();
  fs.rmSync(work, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
