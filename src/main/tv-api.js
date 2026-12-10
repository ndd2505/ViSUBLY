// The TV app's API (ViSUBLY TV, TV1). Routes on the Remote server's express app; every one needs a paired device
// token (header "Authorization: Bearer <token>", or ?token= for players that cannot send headers).
//
//   GET    /api/tv/hello                       who this PC is, the API version, whether positions are kept
//   GET    /api/library                        the open folder: videos with stable ids, duration, codecs, position
//   GET    /api/library/:id                    one video: full probe (tracks), subtitle files, position
//   POST   /api/resume {id, position, duration, watched}   shared position (PC, iPhone, TV)
//   DELETE /api/resume/:id                     "Xoá khỏi Xem tiếp"
//   GET    /api/lsub/:id/:n.vtt                subtitle file n next to the video, as WebVTT
//   GET    /api/lsub/:id/e:index.vtt           text subtitle track inside the file, as WebVTT
//   GET    /api/tv/start/:id?t=&v=copy|enc     where a converted stream asked for at t really starts
//   GET    /api/tv/play/:id?t=&v=&a=copy|ac3&ai=&q=auto|saver   MPEG-TS from t (tv-stream.js)
//   GET    /api/tv/preview/:id/index.json?around=   seek pictures (tv-preview.js)
//   GET    /api/tv/preview/:id/sheet-N.jpg
// Direct play uses the existing GET /api/video/:id (Range) with the stable id.
// Nothing here gives out a path on the PC, and nothing here touches the Kho.
"use strict";

const os = require("os");

const TV_API = 1;

function register(server, { libraryIndex, watchState, streamer, previews, appVersion = "" }) {
  const app = server.app;
  const auth = server.requireToken;
  const deviceOf = (req) => (req.remoteAuth && req.remoteAuth.device) || null;
  const itemOr404 = (req, res) => {
    const item = libraryIndex.find(req.params.id);
    if (!item) res.status(404).json({ ok: false, code: "not-found" });
    return item;
  };
  const resumeOf = (id) => (watchState ? watchState.get(id) : null);
  const keepPositions = () => server.prefs().saveResume !== false;

  app.get("/api/tv/hello", auth, (req, res) => {
    const device = deviceOf(req);
    const https = server.httpsInfo();
    res.json({
      ok: true,
      api: TV_API,
      pc: os.hostname().slice(0, 40),
      version: appVersion,
      https: https.ready ? { host: https.host, port: https.port } : null,
      saveResume: keepPositions(),
      folder: server.currentFolder ? { name: String(server.currentFolder.name || ""), count: libraryIndex.list().length } : null,
      device: device ? { id: device.id, name: device.name, kind: device.kind === "tv" ? "tv" : "phone" } : null
    });
  });

  app.get("/api/library", auth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    // Languages of the subtitle files next to each video (one folder listing per folder, cached): "VI" / "EN" on cards.
    const items = libraryIndex.list();
    const subs = await Promise.all(items.map((item) => libraryIndex.sidecars(item).then((list) => [...new Set(list.map((s) => s.lang).filter(Boolean))]).catch(() => [])));
    const videos = items.map((item, i) => ({ ...libraryIndex.publicItem(item, { resume: resumeOf(item.id) }), subs: subs[i] }));
    res.json({
      ok: true,
      api: TV_API,
      folder: server.currentFolder ? { name: String(server.currentFolder.name || ""), scannedAt: server.currentFolder.scannedAt || "" } : null,
      videos
    });
  });

  app.get("/api/library/:id", auth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const item = itemOr404(req, res);
    if (!item) return;
    const info = await libraryIndex.info(item).catch(() => null);
    const sidecars = (await libraryIndex.sidecars(item).catch(() => [])).map(({ n, name, lang, label, ext }) => ({ n, name, lang, label, ext: String(ext || "").replace(/^\./, ""), url: `/api/lsub/${item.id}/${n}.vtt` }));
    res.json({
      ok: true,
      item: libraryIndex.publicItem(item, { resume: resumeOf(item.id), info }),
      info: info ? { duration: info.duration, container: info.container, bitrate: info.bitrate, video: info.video, audio: info.audio, subtitles: info.subtitles.map((s) => ({ ...s, url: s.text ? `/api/lsub/${item.id}/e${s.index}.vtt` : "" })) } : null,
      cloud: !info && (await libraryIndex.isCloud(item.video.path).catch(() => false)),
      sidecars,
      directUrl: `/api/video/${item.id}`
    });
  });

  app.post("/api/resume", auth, (req, res) => {
    const body = req.body || {};
    const item = libraryIndex.find(String(body.id || ""));
    if (!item) return res.status(404).json({ ok: false, code: "not-found" });
    // Off on the PC, or the video is waiting for / in the Kho (watch-state hide): nothing is kept.
    if (!keepPositions() || (watchState.isHidden && watchState.isHidden(item.id))) return res.json({ ok: true, kept: false });
    const device = deviceOf(req);
    const saved = watchState.save({
      id: item.id,
      path: item.video.path,
      name: item.video.name,
      position: Number(body.position),
      duration: Number(body.duration),
      watched: body.watched === true,
      device: device ? device.name : "Remote"
    });
    res.json({ ok: true, kept: true, resume: saved ? { position: saved.position, duration: saved.duration, watched: saved.watched, updatedAt: saved.updatedAt, device: saved.device } : null });
  });

  app.delete("/api/resume/:id", auth, (req, res) => {
    const item = itemOr404(req, res);
    if (!item) return;
    res.json({ ok: true, removed: watchState.remove(item.id) });
  });

  app.get("/api/lsub/:id/:file", auth, async (req, res) => {
    const item = itemOr404(req, res);
    if (!item) return;
    const m = /^(e?)(\d{1,3})\.vtt$/.exec(String(req.params.file || ""));
    if (!m) return res.status(404).end();
    try {
      const text = m[1] ? await libraryIndex.embeddedVtt(item, Number(m[2])) : await libraryIndex.sidecarVtt(item, Number(m[2]));
      if (text == null) return res.status(404).end();
      res.setHeader("Content-Type", "text/vtt; charset=utf-8");
      res.setHeader("Cache-Control", "private, max-age=300");
      res.send(text);
    } catch {
      res.status(500).end();
    }
  });

  app.get("/api/tv/start/:id", auth, async (req, res) => {
    const item = itemOr404(req, res);
    if (!item) return;
    const copyVideo = req.query.v !== "enc";
    const start = await streamer.startFor(item.video.path, Number(req.query.t) || 0, { copyVideo });
    res.json({ ok: true, start });
  });

  app.get("/api/tv/play/:id", auth, async (req, res) => {
    const item = itemOr404(req, res);
    if (!item) return;
    const device = deviceOf(req);
    const info = await libraryIndex.info(item).catch(() => null);
    if (!info || !info.video) return res.status(409).json({ ok: false, code: info ? "no-video" : "unreadable" });
    const copyVideo = req.query.v !== "enc";
    const audioIndex = Math.max(0, Math.min(info.audio.length - 1, Number(req.query.ai) || 0));
    server.trackStreamResponse(res, "TV stream active");
    await streamer.stream(req, res, {
      deviceId: device ? device.id : "media",
      filePath: item.video.path,
      info,
      start: Math.max(0, Number(req.query.t) || 0),
      copyVideo,
      copyAudio: req.query.a === "copy",
      audioIndex,
      quality: req.query.q === "saver" || req.query.q === "720" ? req.query.q : "auto"
    });
  });

  app.get("/api/tv/preview/:id/:file", auth, async (req, res) => {
    const item = itemOr404(req, res);
    if (!item) return;
    const file = String(req.params.file || "");
    if (file === "index.json") {
      res.setHeader("Cache-Control", "no-store");
      const info = libraryIndex.cachedInfo(item) || (await libraryIndex.info(item).catch(() => null));
      const index = await previews.index(item.video.path, { duration: info ? info.duration : 0, around: Number(req.query.around) || 0 });
      return res.json({ ok: true, ...index });
    }
    const m = /^sheet-(\d{1,4})\.jpg$/.exec(file);
    if (!m) return res.status(404).end();
    const sheet = await previews.sheetPath(item.video.path, Number(m[1]));
    if (!sheet) return res.status(404).end();
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.sendFile(sheet);
  });
}

module.exports = { register, TV_API };
