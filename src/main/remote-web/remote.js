/* ViSUBLY Remote (iPhone web): Trang chủ / Thư mục / Kho riêng, folder screens, one persistent player. */
(function () {
  'use strict';
  var BOOT = window.__VISUBLY__ || {};
  var TOKEN = String(BOOT.token || '');
  var PC = String(BOOT.pc || 'máy tính');
  // PC setting "Lưu vị trí xem tiếp" (ordinary videos only; Kho riêng always keeps its position on the PC).
  var SAVE_RESUME = BOOT.saveResume !== false;
  // Site mode (1.6.1): visubly.duytheegg.xyz/remote runs this page itself, in a sandboxed frame of its own (Safari on
  // iOS 27 will not frame the PC's address). Every PC address is then absolute (BASE = https://<id>.lan.visubly.
  // duytheegg.xyz:<port>). The sandbox has no storage: the website hands this PC's saved settings in
  // (__VISUBLY_STORE__) and keeps every change this page reports.
  var BASE = String(BOOT.base || '').replace(/\/+$/, '');
  var MEM = null;
  if (BASE) {
    var given = window.__VISUBLY_STORE__;
    MEM = {};
    if (given && typeof given === 'object') Object.keys(given).forEach(function (k) { if (typeof given[k] === 'string') MEM[k] = given[k]; });
  }
  function U(p) { return BASE && typeof p === 'string' && p.charAt(0) === '/' && p.charAt(1) !== '/' ? BASE + p : p; }
  if (!BASE) { try { localStorage.setItem('visubly_device_token', TOKEN); } catch (e) {} }
  // Shown inside visubly.duytheegg.xyz/remote (https, a frame): that page keeps the token and handles "scan again".
  var SITE = 'https://visubly.duytheegg.xyz';
  var EMBED = (function () { try { return window.parent !== window; } catch (e) { return true; } })();
  function toSite(type, data) {
    if (!EMBED) return;
    try { window.parent.postMessage({ source: 'visubly-remote', type: type, data: data || null }, SITE); } catch (e) {}
  }
  // Opened with ?token= (the website's fallback to plain http): the cookie is set, keep the address clean.
  if (!EMBED && /[?&]token=/.test(location.search)) {
    try { history.replaceState(null, '', location.pathname + location.hash); } catch (e) {}
  }
  // This iPhone was removed on the PC, or was not used for 3 days.
  function unpaired() {
    if (EMBED) toSite('unauthorized');
    else location.replace('/');
  }

  function $(sel, root) { return (root || document).querySelector(sel); }
  var screenEl = $('#screen');
  var tabsEl = $('#tabs');
  var miniEl = $('#mini');
  var video = $('#player');
  var stageNote = $('#stage-note');
  var stageTv = $('#stage-tv');
  var stageSeek = $('#stage-seek');

  function ls(key, value) {
    if (MEM) {
      if (value === undefined) return Object.prototype.hasOwnProperty.call(MEM, key) ? MEM[key] : null;
      if (value === null) delete MEM[key]; else MEM[key] = String(value);
      toSite('store', MEM);
      return null;
    }
    try {
      if (value === undefined) return localStorage.getItem(key);
      if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, String(value));
    } catch (e) {}
    return null;
  }

  var S = {
    videos: [], videosLoaded: false, videosError: false,
    vault: { available: false, items: [], folders: {}, canLock: false, canUnlock: false }, vaultLoaded: false,
    pin: '', pinErr: '', pinWait: 0, pinBusy: false,   // PIN typed here to open Kho riêng (1.6.1, HTTPS only)
    codeStep: false, code: '',                         // 1.11: the 6-digit code after a right PIN
    online: false,
    view: ls('vs_view') === 'grid' ? 'grid' : 'list',
    query: '',
    auto: ls('vs_auto') !== '0',
    subSize: ['s', 'm', 'l'].indexOf(ls('vs_sub')) >= 0 ? ls('vs_sub') : 'm',
    speed: 1,
    now: null,          // { kind: 'lib' | 'vault', id }
    note: '',           // message shown in the player when playback had to stop
    onTv: false,
    airplay: false,
    vaultAnim: '',      // 'unlocking' | 'locking' | 'opened' | 'closed'
    countdown: null,    // { left, kind, id }
    lastTab: 'home',
    routeKey: ''
  };
  window.VS = S; // for the test harness

  // ---- helpers ---------------------------------------------------------------------------------------
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function clock(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(s).padStart(2, '0');
  }
  function left(sec) {
    var m = Math.max(1, Math.round(sec / 60));
    if (m < 60) return 'Còn ' + m + ' phút';
    return 'Còn ' + Math.floor(m / 60) + ' giờ ' + String(m % 60).padStart(2, '0') + ' phút';
  }
  function size(bytes) {
    var b = Number(bytes) || 0;
    if (b >= 1024 * 1024 * 1024) return (b / 1024 / 1024 / 1024).toFixed(1).replace('.', ',') + ' GB';
    return Math.max(1, Math.round(b / 1024 / 1024)) + ' MB';
  }
  function fold(s) {
    return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
  }
  function natural(a, b) { return String(a).localeCompare(String(b), 'vi', { numeric: true, sensitivity: 'base' }); }
  function enc(s) { return encodeURIComponent(s); }

  var ICON = {
    home: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/></svg>',
    folder: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l2 2.2h8.8A1.5 1.5 0 0 1 21 8.7v9.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/></svg>',
    lock: function (open, sz) { return '<svg width="' + (sz || 22) + '" height="' + (sz || 22) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="' + (open ? 'M8 11V7.5a4 4 0 0 1 7.6-1.7' : 'M8 11V7.5a4 4 0 0 1 8 0V11') + '"/></svg>'; },
    search: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
    chev: '<svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>',
    back: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg>',
    down: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
    play: function (sz) { return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>'; },
    pause: function (sz) { return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="5" width="4" height="14" rx="1" fill="currentColor"/><rect x="13.5" y="5" width="4" height="14" rx="1" fill="currentColor"/></svg>'; },
    tv: function (sz) { return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 17H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-1"/><path d="m12 15 5 6H7z"/></svg>'; },
    grid: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></svg>',
    list: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1" fill="currentColor"/><circle cx="4.5" cy="12" r="1" fill="currentColor"/><circle cx="4.5" cy="18" r="1" fill="currentColor"/></svg>',
    rew: '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><text x="12" y="15.5" font-size="7" text-anchor="middle" fill="currentColor" stroke="none">10</text></svg>',
    fwd: '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/><text x="12" y="15.5" font-size="7" text-anchor="middle" fill="currentColor" stroke="none">10</text></svg>',
    sub: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 15h4M13 15h4M7 11h10"/></svg>',
    pip: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><rect x="12" y="11" width="7" height="6" rx="1" fill="currentColor" stroke="none"/></svg>',
    full: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
    close: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>'
  };

  // ---- data: one shape for library videos and vault items ---------------------------------------------
  function libThumb(v) { return '/api/thumb/' + enc(TOKEN) + '/' + enc(v.id); }
  // 1.8.0: positions of library videos are kept on the PC (shared with the PC player and ViSUBLY TV):
  // v.resume = { position, duration, watched, updatedAt, device } from /api/videos.
  function libResume(v) {
    if (!SAVE_RESUME) return null;
    return v.resume || null;
  }
  // Positions this phone kept before 1.8.0 (Safari storage): sent to the PC once, then forgotten here.
  var migrated = false;
  function migrateLocalResume(list) {
    if (migrated || !SAVE_RESUME) return;
    migrated = true;
    list.forEach(function (v) {
      if (!v.relativePath || !v.sid) return;
      var r = null;
      try { r = JSON.parse(ls('vs_r:' + v.relativePath) || 'null'); } catch (e) { r = null; }
      var w = ls('vs_w:' + v.relativePath) === '1';
      if (!r && !w) return;
      if (!v.resume) {
        if (r && r.p > 0) postJson('/api/resume', { id: v.sid, position: r.p, duration: r.d || 0 });
        else if (w) postJson('/api/resume', { id: v.sid, position: 0, duration: 0, watched: true });
      }
      ls('vs_r:' + v.relativePath, null);
      ls('vs_w:' + v.relativePath, null);
    });
  }
  function libEntry(v) {
    var r = libResume(v);
    var title = String(v.name || '').replace(/\.[^.]+$/, '');
    return {
      kind: 'lib', id: v.id, title: title, folder: v.folder || '', thumb: libThumb(v),
      duration: (r && r.duration) || v.duration || 0, size: v.size, sub: Boolean(v.hasSubtitle),
      meta: size(v.size) + (v.extension ? ' · ' + v.extension : ''),
      resume: r && r.position > 0 ? r.position : 0, resumeAt: (r && Date.parse(r.updatedAt || '')) || 0, watched: Boolean(r && r.watched),
      added: Date.parse(v.modifiedAt || '') || 0, raw: v
    };
  }
  function vaultCodec(v) {
    var c = v.format === 'av1' || v.videoCodec === 'av1' ? 'AV1' : v.format === 'hevc' || v.videoCodec === 'hevc' ? 'HEVC' : String(v.videoCodec || '').toUpperCase();
    return c === 'H264' ? 'H.264' : c;
  }
  function vaultRes(v) {
    var h = v.height || 0;
    return h >= 2160 ? '4K' : h >= 1440 ? '1440p' : h >= 1080 ? '1080p' : h >= 720 ? '720p' : h ? h + 'p' : '';
  }
  function vaultEntry(v) {
    var pos = v.resume && v.resume.position > 0 ? v.resume.position : 0;
    return {
      kind: 'vault', id: v.id, title: v.title, folder: v.group || '', thumb: v.thumbUrl || '',
      duration: v.duration || 0, size: v.size, sub: Boolean(v.subtitles && v.subtitles.length),
      meta: [size(v.size), vaultCodec(v), vaultRes(v)].filter(Boolean).join(' · '),
      resume: pos && (!v.duration || pos < v.duration) ? pos : 0, resumeAt: 0, watched: Boolean(v.watched),
      added: Date.parse(v.addedAt || '') || 0, raw: v
    };
  }
  function entries(kind) {
    return kind === 'vault'
      ? (S.vault.available ? S.vault.items.map(vaultEntry) : [])
      : S.videos.map(libEntry);
  }
  function findEntry(kind, id) {
    var list = entries(kind);
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }
  /** [{ key, name, items[] }] sorted; key '' = "Video lẻ" (kept out of the folder list). */
  function groups(kind) {
    var map = {};
    entries(kind).forEach(function (e) { (map[e.folder] = map[e.folder] || []).push(e); });
    return Object.keys(map).map(function (key) {
      return { key: key, name: key ? key.split(/[\\/]/).join(' / ') : 'Video lẻ', items: map[key].sort(function (a, b) { return natural(a.title, b.title); }) };
    }).sort(function (a, b) { return natural(a.name, b.name); });
  }
  function folderOf(kind, key) {
    var all = groups(kind);
    for (var i = 0; i < all.length; i++) if (all[i].key === key) return all[i];
    return null;
  }
  function folderInfo(kind, key) { return kind === 'vault' ? (S.vault.folders || {})[key] || {} : {}; }
  function folderMeta(g) {
    var watched = g.items.filter(function (e) { return e.watched; }).length;
    var bytes = g.items.reduce(function (n, e) { return n + (Number(e.size) || 0); }, 0);
    return { text: g.items.length + ' video' + (watched ? ' · ' + watched + ' đã xem' : ''), size: size(bytes), watched: watched };
  }
  function newCount(g) {
    var weekAgo = Date.now() - 3 * 24 * 3600 * 1000;
    return g.items.filter(function (e) { return e.added > weekAgo && !e.watched && !e.resume; }).length;
  }
  function nextOf(kind, id) {
    var cur = findEntry(kind, id);
    if (!cur) return null;
    var g = folderOf(kind, cur.folder);
    if (!g) return null;
    for (var i = 0; i < g.items.length - 1; i++) if (g.items[i].id === id) return g.items[i + 1];
    return null;
  }

  // ---- markup pieces ------------------------------------------------------------------------------------
  function img(src) { return src ? '<img src="' + esc(U(src)) + '" alt="" loading="lazy" onerror="this.remove()">' : ''; }
  function mosaic(kind, g, cls) {
    var info = folderInfo(kind, g.key);
    if (info.coverUrl) return '<span class="mosaic one ' + (cls || '') + '"><span>' + img(info.coverUrl) + '</span></span>';
    var four = g.items.slice(0, 4);
    if (four.length < 4) return '<span class="mosaic one ' + (cls || '') + '"><span>' + img(four[0] && four[0].thumb) + '</span></span>';
    return '<span class="mosaic ' + (cls || '') + '">' + four.map(function (e) { return '<span>' + img(e.thumb) + '</span>'; }).join('') + '</span>';
  }
  function progressBar(e) {
    var pct = e.watched ? 100 : e.resume && e.duration ? Math.min(100, Math.round(e.resume / e.duration * 100)) : 0;
    return pct ? '<span class="bar"><span style="width:' + pct + '%"></span></span>' : '';
  }
  function playAttr(e) { return 'data-play="' + e.kind + '|' + esc(e.id) + '"'; }
  function folderHash(kind, key) { return (kind === 'vault' ? '#/vf/' : '#/f/') + enc(key); }

  function folderCard(kind, g, wide) {
    var m = folderMeta(g);
    var n = newCount(g);
    return '<button type="button" class="card" data-go="' + folderHash(kind, g.key) + '"' + (wide ? '' : ' style="flex:0 0 150px"') + '>'
      + '<span class="stack"><i></i><i></i>' + mosaic(kind, g) + '</span>'
      + '<span style="display:flex;flex-direction:column;gap:2px;min-width:0"><strong>' + esc(g.name) + '</strong><span class="meta">' + esc(m.text) + (n ? ' · mới ' + n : '') + '</span></span>'
      + '</button>';
  }
  function folderRow(kind, g) {
    var m = folderMeta(g);
    var info = folderInfo(kind, g.key);
    var n = newCount(g);
    return '<button type="button" class="lrow" data-go="' + folderHash(kind, g.key) + '">' + mosaic(kind, g)
      + '<span class="txt"><strong>' + esc(g.name) + '</strong>' + (info.desc ? '<span class="desc">' + esc(info.desc) + '</span>' : '')
      + '<span class="meta">' + esc(m.text + ' · ' + m.size) + '</span></span>'
      + (n ? '<span class="new" style="position:static">Mới ' + n + '</span>' : '') + ICON.chev + '</button>';
  }
  function videoRow(e, now, w, h) {
    var status = e.watched ? '<span class="st" style="color:var(--mint)">Đã xem</span>'
      : e.resume ? '<span class="st" style="color:var(--accent)">Đang xem' + (e.duration ? ' · ' + left(e.duration - e.resume).toLowerCase() : '') + '</span>'
      : '';
    return '<button type="button" class="lrow' + (now ? ' now' : '') + '" ' + playAttr(e) + '>'
      + '<span class="thumb" style="flex:0 0 ' + (w || 120) + 'px;height:' + (h || 68) + 'px;border-radius:8px">' + img(e.thumb)
      + (e.duration ? '<span class="dur">' + clock(e.duration) + '</span>' : '') + progressBar(e) + '</span>'
      + '<span class="txt"><strong style="font-size:14px">' + esc(e.title) + '</strong><span class="meta">' + esc(e.meta) + '</span>' + status + '</span></button>';
  }
  function searchBox(placeholder) {
    return '<div class="search"><label for="q" class="sr">' + esc(placeholder) + '</label>' + ICON.search
      + '<input id="q" type="search" autocomplete="off" placeholder="' + esc(placeholder) + '" value="' + esc(S.query) + '"></div>';
  }
  function statusLine() {
    return '<div class="status" data-status><span class="dot' + (S.online ? '' : ' off') + '"></span><span>'
      + (S.online ? 'Đã nối với ' + esc(PC) : 'Mất kết nối với ' + esc(PC) + ' · đang thử lại') + '</span></div>';
  }
  function searchResults(kind) {
    var q = fold(S.query.trim());
    var gs = groups(kind).filter(function (g) { return g.key && fold(g.name).indexOf(q) >= 0; });
    var vs = entries(kind).filter(function (e) { return fold(e.title).indexOf(q) >= 0; }).sort(function (a, b) { return natural(a.title, b.title); }).slice(0, 60);
    if (!gs.length && !vs.length) return '<div class="empty"><strong>Không thấy video nào</strong>Thử tên khác hoặc bỏ dấu.</div>';
    return (gs.length ? '<section style="display:flex;flex-direction:column;gap:6px"><h2 class="h3">Thư mục</h2><div class="list">' + gs.map(function (g) { return folderRow(kind, g); }).join('') + '</div></section>' : '')
      + (vs.length ? '<section style="display:flex;flex-direction:column;gap:6px"><h2 class="h3">Video</h2><div class="list">' + vs.map(function (e) { return videoRow(e, false, 104, 58); }).join('') + '</div></section>' : '');
  }

  // ---- screens --------------------------------------------------------------------------------------------
  function homeBody() {
    if (S.query.trim()) return searchResults('lib');
    if (!S.videosLoaded) return '<div class="empty">Đang tải danh sách…</div>';
    if (!S.videos.length) return '<div class="empty"><strong>Chưa có video</strong>Mở ViSUBLY trên máy tính và chọn thư mục video, danh sách sẽ hiện ở đây.</div>';
    var all = entries('lib');
    var cont = all.filter(function (e) { return e.resume; }).sort(function (a, b) { return b.resumeAt - a.resumeAt; }).slice(0, 3);
    var gs = groups('lib').filter(function (g) { return g.key; });
    var fresh = all.slice().sort(function (a, b) { return b.added - a.added; }).slice(0, 6);
    var html = '';
    if (cont.length) {
      html += '<section style="display:flex;flex-direction:column;gap:12px"><div class="between"><h2 class="h2">Xem tiếp</h2><span class="small muted">lưu trên điện thoại này</span></div><div class="hscroll">'
        + cont.map(function (e) {
          return '<button type="button" class="card" style="flex:0 0 236px" ' + playAttr(e) + '><span class="thumb" style="height:133px;border-radius:12px">' + img(e.thumb)
            + '<span class="play">' + ICON.play(18) + '</span>' + progressBar(e) + '</span>'
            + '<span style="display:flex;flex-direction:column;gap:2px;min-width:0"><strong>' + esc(e.title) + '</strong><span class="meta">' + esc(e.duration ? left(e.duration - e.resume) : e.meta) + '</span></span></button>';
        }).join('') + '</div></section>';
    }
    if (gs.length) {
      html += '<section style="display:flex;flex-direction:column;gap:12px"><div class="between"><h2 class="h2">Thư mục</h2><button type="button" class="link-btn" data-go="#/folders">Xem tất cả (' + gs.length + ')</button></div><div class="hscroll">'
        + gs.slice(0, 12).map(function (g) { return folderCard('lib', g, false); }).join('') + '</div></section>';
    }
    html += '<section style="display:flex;flex-direction:column;gap:12px"><h2 class="h2">Mới thêm</h2><div class="cards-2">'
      + fresh.map(function (e) {
        return '<button type="button" class="card" ' + playAttr(e) + '><span class="thumb" style="aspect-ratio:16/9">' + img(e.thumb)
          + (e.sub ? '<span class="badge">VI</span>' : '') + progressBar(e) + '</span>'
          + '<span style="display:flex;flex-direction:column;gap:2px;min-width:0"><strong class="two">' + esc(e.title) + '</strong><span class="meta">' + esc(e.meta) + '</span></span></button>';
      }).join('') + '</div></section>';
    return html;
  }
  function renderHome() {
    // In the website's frame: back to its list of PCs (the frame has no address bar or back button of its own).
    var other = EMBED ? '<button type="button" class="pcbtn" aria-label="Đổi máy tính" data-act="switch-pc"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg></button>' : '';
    return '<div class="wrap"><header class="head"><div style="display:flex;flex-direction:column;gap:4px"><h1 class="h1">ViSUBLY</h1>' + statusLine() + '</div>' + other + '</header>'
      + searchBox('Tìm video, thư mục') + '<div id="body" class="wrap" style="gap:24px">' + homeBody() + '</div></div>';
  }

  function foldersBody() {
    if (S.query.trim()) return searchResults('lib');
    if (!S.videosLoaded) return '<div class="empty">Đang tải danh sách…</div>';
    var gs = groups('lib');
    var folders = gs.filter(function (g) { return g.key; });
    var loose = gs.filter(function (g) { return !g.key; })[0];
    if (!folders.length && !loose) return '<div class="empty"><strong>Chưa có thư mục</strong>Chọn thư mục video trong ViSUBLY trên máy tính.</div>';
    var html = '';
    if (folders.length) {
      html += S.view === 'grid'
        ? '<div class="cards-2" style="gap:18px 14px">' + folders.map(function (g) { return folderCard('lib', g, true); }).join('') + '</div>'
        : '<div class="list">' + folders.map(function (g) { return folderRow('lib', g); }).join('') + '</div>';
    }
    if (loose) {
      html += '<section style="display:flex;flex-direction:column;gap:8px"><h2 class="h3">Video lẻ <span class="small muted" style="font-weight:400">không nằm trong thư mục nào</span></h2><div class="list">'
        + loose.items.map(function (e) { return videoRow(e, isNow(e), 104, 58); }).join('') + '</div></section>';
    }
    return html;
  }
  function renderFolders() {
    var gs = groups('lib');
    var nf = gs.filter(function (g) { return g.key; }).length;
    var loose = gs.filter(function (g) { return !g.key; })[0];
    return '<div class="wrap"><header class="head"><div style="display:flex;flex-direction:column;gap:3px"><h1 class="h1">Thư mục</h1><span class="small muted">'
      + nf + ' thư mục' + (loose ? ' · ' + loose.items.length + ' video lẻ' : '') + ' · bấm để mở</span></div>'
      + '<div class="seg" role="group" aria-label="Kiểu hiển thị"><button type="button" class="' + (S.view === 'grid' ? 'on' : '') + '" aria-label="Dạng lưới" aria-pressed="' + (S.view === 'grid') + '" data-act="view-grid">' + ICON.grid + '</button>'
      + '<button type="button" class="' + (S.view === 'list' ? 'on' : '') + '" aria-label="Dạng danh sách" aria-pressed="' + (S.view === 'list') + '" data-act="view-list">' + ICON.list + '</button></div></header>'
      + searchBox('Tìm trong mọi thư mục') + '<div id="body" class="wrap" style="gap:18px">' + foldersBody() + '</div></div>';
  }

  function isNow(e) { return Boolean(S.now && S.now.kind === e.kind && S.now.id === e.id); }
  function renderFolder(kind, key) {
    var g = folderOf(kind, key);
    var rootName = kind === 'vault' ? 'Kho riêng' : 'Thư mục';
    var rootHash = kind === 'vault' ? '#/vault' : '#/folders';
    if (!g) {
      return '<div class="wrap"><div class="back"><button type="button" aria-label="Quay lại" data-act="back">' + ICON.back + '</button></div>'
        + '<div class="empty"><strong>Thư mục này không còn</strong>' + (kind === 'vault' ? 'Kho riêng đã khoá hoặc thư mục đã đổi trên máy tính.' : 'Danh sách trên máy tính đã thay đổi.') + '</div></div>';
    }
    var info = folderInfo(kind, key);
    var m = folderMeta(g);
    var resumeE = g.items.filter(function (e) { return e.resume; })[0];
    var firstNew = g.items.filter(function (e) { return !e.watched; })[0];
    var pick = resumeE || (m.watched ? firstNew : null) || g.items[0];
    var heroImg = info.coverUrl || (pick && pick.thumb) || (g.items[0] && g.items[0].thumb);
    var subs = g.items.some(function (e) { return e.sub; });
    return '<div class="wrap" style="gap:16px">'
      + '<div class="back"><button type="button" aria-label="Quay lại" data-act="back">' + ICON.back + '</button>'
      + '<nav class="crumbs" aria-label="Đường dẫn"><button type="button" data-go="' + rootHash + '">' + rootName + '</button><span style="color:var(--faint)" aria-hidden="true">/</span><span>' + esc(g.name) + '</span></nav></div>'
      + '<div class="hero">' + img(heroImg) + (m.watched ? '<span class="pill">' + m.watched + ' / ' + g.items.length + ' đã xem</span>' : '') + '</div>'
      + '<div style="display:flex;flex-direction:column;gap:6px"><h1 class="h1">' + esc(g.name) + '</h1>'
      + (info.desc ? '<p style="margin:0;font-size:14px;line-height:1.45;color:var(--ink-2)">' + esc(info.desc) + '</p>' : '')
      + '<span style="font-size:13px;color:var(--muted)">' + g.items.length + ' video · ' + m.size + (subs ? ' · có phụ đề' : '') + '</span></div>'
      + '<div style="display:flex;gap:10px"><button type="button" class="btn primary" ' + playAttr(pick) + '>' + ICON.play(18) + '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'
      + (resumeE ? 'Phát tiếp · ' : 'Phát · ') + esc(pick.title) + '</span></button>'
      + '<button type="button" class="btn" data-play="' + kind + '|' + esc(g.items[0].id) + '|start">Từ đầu</button></div>'
      + '<div class="head" style="padding:4px 0"><div style="display:flex;flex-direction:column;gap:2px"><span id="autoLabel" style="font-size:14px;font-weight:600">Tự sang video sau</span><span class="small muted">Đếm ngược 5 giây, bấm Huỷ để dừng</span></div>'
      + '<button type="button" class="sw' + (S.auto ? ' on' : '') + '" role="switch" aria-checked="' + S.auto + '" aria-labelledby="autoLabel" data-act="auto"><span></span></button></div>'
      + '<div class="list" style="gap:4px">' + g.items.map(function (e) { return videoRow(e, isNow(e)); }).join('') + '</div></div>';
  }

  // ---- PIN on the phone (1.6.1): only over HTTPS (site mode or the PC's https name), when the PC allows it ----------
  var SECURE = Boolean(BASE) || location.protocol === 'https:';
  var PIN_DEL = '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 5H9l-6 7 6 7h12a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1z"/><path d="M17 9.5l-5 5M12 9.5l5 5"/></svg>';
  function pinWaitLeft() { return S.pinWait > Date.now() ? Math.ceil((S.pinWait - Date.now()) / 1000) : 0; }
  function pinMessage() {
    var w = pinWaitLeft();
    if (w) return { text: 'Nhập sai nhiều lần. Thử lại sau ' + w + ' giây.', err: true };
    if (S.pinBusy) return { text: 'Đang mở khoá…', err: false };
    if (S.pinErr) return { text: S.pinErr, err: true };
    if (S.codeStep) return { text: 'Nhập mã 6 số trong ứng dụng xác thực', err: false };
    var spec = pinSpec();
    return { text: spec.kind === 'text' ? 'Nhập mật khẩu của Kho riêng' : 'Nhập mã PIN ' + spec.length + ' số của Kho riêng', err: false };
  }
  /** The PIN's kind the PC set (4 digits for a Kho locked before 1.11). */
  function pinSpec() {
    var p = S.vault.unlock && S.vault.unlock.pin;
    if (p && p.kind === 'text') return { kind: 'text' };
    if (p && p.kind === 'digits' && (p.length === 4 || p.length === 6 || p.length === 8)) return { kind: 'digits', length: p.length };
    return { kind: 'digits', length: 4 };
  }
  function typedLen() { return S.codeStep ? 6 : pinSpec().length || 0; }
  function typed() { return S.codeStep ? S.code : S.pin; }
  function pinPad() {
    var m = pinMessage();
    var off = S.pinBusy || pinWaitLeft() ? ' disabled' : '';
    var steps = S.vault.unlock && S.vault.unlock.code
      ? '<div class="pinsteps" aria-hidden="true"><span class="' + (S.codeStep ? 'done' : 'now') + '">' + (S.codeStep ? '✓ ' : '') + (pinSpec().kind === 'text' ? 'Mật khẩu' : 'Mã PIN') + '</span><span class="' + (S.codeStep ? 'now' : '') + '">Mã 6 số</span></div>'
      : '';
    var head = steps + '<p class="pinmsg' + (m.err ? ' err' : '') + '" data-pinmsg role="status">' + esc(m.text) + '</p>';
    if (!S.codeStep && pinSpec().kind === 'text') {
      return head + '<form class="pinpass" data-pinpass autocomplete="off"><input type="password" data-pinpassin maxlength="128" autocomplete="off" aria-label="Mật khẩu của Kho"' + off + '>'
        + '<button type="submit" class="btn primary"' + off + '>Mở</button></form>';
    }
    var n = typedLen();
    var t = typed();
    var dots = '';
    for (var i = 0; i < n; i++) {
      if (S.codeStep && i === 3) dots += '<i></i>';
      dots += S.codeStep ? '<span' + (i < t.length ? ' class="on"' : '') + '>' + (i < t.length ? esc(t[i]) : '') + '</span>' : '<span' + (i < t.length ? ' class="on"' : '') + '></span>';
    }
    return head
      + '<div class="pindots' + (S.codeStep ? ' code' : n > 6 ? ' long' : '') + '" data-pindots aria-hidden="true">' + dots + '</div>'
      + '<div class="pinpad" role="group" aria-label="Bàn phím số">' + ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'del'].map(function (k) {
        if (!k) return '<span></span>';
        if (k === 'del') return '<button type="button" data-pin="del" aria-label="Xoá một số"' + off + '>' + PIN_DEL + '</button>';
        return '<button type="button" data-pin="' + k + '"' + off + '>' + k + '</button>';
      }).join('') + '</div>'
      + (S.codeStep ? '<button type="button" class="pinback" data-codeback>Quay lại nhập ' + (pinSpec().kind === 'text' ? 'mật khẩu' : 'mã PIN') + '</button>' : '');
  }
  function patchPin() {
    var dots = $('[data-pindots]');
    var t = typed();
    if (dots) {
      var cells = dots.querySelectorAll('span');
      for (var i = 0; i < cells.length; i++) {
        cells[i].classList.toggle('on', i < t.length);
        if (S.codeStep) cells[i].textContent = i < t.length ? t[i] : '';
      }
    }
    var m = pinMessage();
    var msg = $('[data-pinmsg]');
    if (msg) { msg.textContent = m.text; msg.classList.toggle('err', m.err); }
    var off = Boolean(S.pinBusy || pinWaitLeft());
    var keys = document.querySelectorAll('[data-pin], [data-pinpass] input, [data-pinpass] button');
    for (var j = 0; j < keys.length; j++) keys[j].disabled = off;
  }
  /** The panel changes shape (PIN -> code, back): draw it again. */
  function redrawLock() {
    var p = $('[data-lockpanel]');
    if (!p) return render({ quiet: true });
    var div = document.createElement('div');
    div.innerHTML = lockPanel();
    var fresh = div.firstChild;
    fresh.classList.remove('in', 'out');
    p.parentNode.replaceChild(fresh, p);
    var pass = $('[data-pinpassin]');
    if (pass) pass.focus();
  }
  function pinShake() {
    var d = $('[data-pindots]');
    if (!d) return;
    d.classList.remove('shake');
    void d.offsetWidth;
    d.classList.add('shake');
  }
  var pinTimer = null;
  function pinWaitTick() {
    clearInterval(pinTimer);
    pinTimer = setInterval(function () {
      if (!pinWaitLeft()) { clearInterval(pinTimer); pinTimer = null; S.pinErr = ''; }
      patchPin();
    }, 1000);
  }
  function pinKey(k) {
    if (S.pinBusy || pinWaitLeft()) return;
    var n = typedLen();
    var t = typed();
    if (k === 'del') t = t.slice(0, -1);
    else if (t.length < n) t += k;
    if (S.codeStep) S.code = t; else S.pin = t;
    S.pinErr = '';
    patchPin();
    if (t.length === n) { if (S.codeStep) submitCode(); else submitPin(); }
  }
  function submitPin() {
    S.pinBusy = true;
    patchPin();
    postJson('/api/vault/unlock', { pin: S.pin }).then(function (r) {
      S.pinBusy = false;
      if (r && r.ok && r.needCode) { S.pin = ''; S.code = ''; S.codeStep = true; S.pinErr = ''; redrawLock(); return; }
      if (r && r.ok) { fetchVault(); return; } // the unlock motion follows the new state (also pushed by the PC)
      S.pin = '';
      var pass = $('[data-pinpassin]');
      if (pass) pass.value = '';
      if (r && r.waitMs) { S.pinWait = Date.now() + r.waitMs; pinWaitTick(); }
      if (r && (r.code === 'wrong-pin' || r.code === 'bad-pin')) { S.pinErr = pinSpec().kind === 'text' ? 'Sai mật khẩu.' : 'Sai mã PIN.'; pinShake(); }
      else if (r && r.code === 'https-only') S.pinErr = 'Cần kết nối an toàn (HTTPS) để nhập mã.';
      else if (r && r.code === 'no-unlock') { S.pinErr = 'Máy tính không cho mở khoá từ iPhone.'; fetchVault(); }
      else if (!(r && r.code)) S.pinErr = 'Không gửi được mã tới máy tính.';
      patchPin();
      if (pass && !pinWaitLeft()) pass.focus();
    });
  }
  function submitCode() {
    S.pinBusy = true;
    patchPin();
    postJson('/api/vault/unlock-code', { code: S.code }).then(function (r) {
      S.pinBusy = false;
      if (r && r.ok) { fetchVault(); return; }
      S.code = '';
      if (r && r.code === 'code-expired') {
        S.codeStep = false;
        S.pinErr = 'Đã quá lâu sau khi nhập ' + (pinSpec().kind === 'text' ? 'mật khẩu' : 'mã PIN') + '. Nhập lại.';
        redrawLock();
        return;
      }
      if (r && r.waitMs) { S.pinWait = Date.now() + r.waitMs; pinWaitTick(); }
      if (r && (r.code === 'wrong-code' || r.code === 'bad-code')) { S.pinErr = 'Mã không đúng hoặc đã hết hạn.'; pinShake(); }
      else if (r && r.code === 'code-used') S.pinErr = 'Mã này vừa dùng rồi. Chờ mã mới (đổi mỗi 30 giây).';
      else if (r && r.code === 'clock') S.pinErr = 'Giờ trên máy tính lệch khoảng ' + (r.driftMin || 1) + ' phút. Chỉnh giờ máy tính rồi thử lại.';
      else if (r && r.code === 'https-only') S.pinErr = 'Cần kết nối an toàn (HTTPS) để nhập mã.';
      else if (r && r.code === 'no-unlock') { S.pinErr = 'Máy tính không cho mở khoá từ iPhone.'; fetchVault(); }
      else if (!(r && r.code) || r.code === 'failed') S.pinErr = 'Không gửi được mã tới máy tính.';
      patchPin();
    });
  }
  // A password: the phone's own keyboard, "Mở" or Return sends it.
  document.addEventListener('submit', function (ev) {
    var f = ev.target && ev.target.closest ? ev.target.closest('[data-pinpass]') : null;
    if (!f) return;
    ev.preventDefault();
    var inp = f.querySelector('input');
    if (!inp || !inp.value || S.pinBusy || pinWaitLeft()) return;
    S.pin = inp.value;
    S.pinErr = '';
    submitPin();
  });

  function lockPanel() {
    var a = S.vaultAnim;
    var canPin = S.vault.canUnlock && a !== 'unlocking';
    var pad = canPin && SECURE;
    var hint = canPin
      ? 'Muốn nhập mã PIN ngay trên điện thoại: mở Remote từ visubly.duytheegg.xyz/remote (kết nối an toàn). Hoặc mở khoá trên máy tính.'
      : 'Mở khoá Kho riêng trên máy tính, video sẽ hiện ở đây ngay. Khoá trên máy tính thì ở đây cũng khoá theo.';
    return '<div class="lockpanel' + (pad ? ' pin' : '') + ' ' + (a === 'unlocking' ? 'out' : a === 'closed' ? 'in' : '') + '" data-lockpanel>'
      + '<div class="lockwrap ' + (a === 'closed' ? 'drop' : '') + '"><span class="ring ' + (a === 'unlocking' ? 'go' : '') + '"></span>'
      + '<svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<path class="shackle ' + (a === 'unlocking' ? 'open' : a === 'closed' ? 'close' : '') + '" d="M8 11V7.5a4 4 0 0 1 8 0V11"/><rect x="5" y="11" width="14" height="10" rx="2"/><circle cx="12" cy="16" r="1.2" fill="currentColor"/></svg></div>'
      + '<div style="display:flex;flex-direction:column;gap:6px"><h1 class="h1" style="font-size:24px">' + (a === 'unlocking' ? 'Đã mở khoá' : 'Kho riêng đang khoá') + '</h1>'
      + (pad ? '' : '<p>' + hint + '</p>') + '</div>' + (pad ? pinPad() : '') + '</div>';
  }
  function renderVault() {
    if (!S.vaultLoaded) return '<div class="wrap"><div class="empty">Đang kiểm tra Kho riêng…</div></div>';
    if (!S.vault.available || S.vaultAnim === 'unlocking') return '<div class="wrap">' + lockPanel() + '</div>';
    var all = entries('vault');
    var gs = groups('vault');
    var folders = gs.filter(function (g) { return g.key; });
    var loose = gs.filter(function (g) { return !g.key; })[0];
    var cont = all.filter(function (e) { return e.resume; })[0];
    var d = 60;
    // The rows rise in once, right after the unlock animation; later refreshes draw them still.
    var animate = S.vaultAnim === 'opened';
    var rise = function () { d += 50; return animate ? ' rise" style="animation-delay:' + d + 'ms' : '" style="'; };
    var html = '<div class="wrap vault-open' + (S.vaultAnim === 'locking' ? ' sink' : '') + '" data-vault-open>'
      + '<header class="head"><div style="display:flex;flex-direction:column;gap:4px"><h1 class="h1">Kho riêng</h1><span class="status"><span class="dot"></span>Đang mở trên ' + esc(PC) + '</span></div>'
      + (S.vault.canLock ? '<button type="button" class="lockbtn" data-act="vault-lock">' + ICON.lock(false, 16) + 'Khoá</button>' : '') + '</header>';
    if (!all.length) html += '<div class="empty"><strong>Kho riêng trống</strong>Chuyển video vào Kho trên máy tính.</div>';
    if (cont) {
      html += '<button type="button" class="lrow' + rise() + ';background:var(--card);border-color:var(--line);padding:10px;margin:0" ' + playAttr(cont) + '>'
        + '<span class="thumb" style="flex:0 0 112px;height:63px;border-radius:8px">' + img(cont.thumb) + progressBar(cont) + '</span>'
        + '<span class="txt"><span class="small muted">Xem tiếp</span><strong style="font-size:14px">' + esc(cont.title) + '</strong><span class="meta">' + esc(cont.duration ? left(cont.duration - cont.resume) : cont.meta) + '</span></span></button>';
    }
    if (folders.length) {
      html += '<section style="display:flex;flex-direction:column;gap:4px"><h2 class="h3" style="margin-bottom:6px">Thư mục</h2><div class="list">'
        + folders.map(function (g) { return folderRow('vault', g).replace('class="lrow"', 'class="lrow' + rise() + '"'); }).join('') + '</div></section>';
    }
    if (loose) {
      html += '<section class="' + rise().replace('" style="', '" style="display:flex;flex-direction:column;gap:4px;') + '"><h2 class="h3" style="margin-bottom:6px">Video lẻ</h2><div class="list">'
        + loose.items.map(function (e) { return videoRow(e, isNow(e), 104, 58); }).join('') + '</div></section>';
    }
    return html + '</div>';
  }

  // ---- player screen ------------------------------------------------------------------------------------------
  function hasPip() {
    return Boolean((video.webkitSupportsPresentationMode && video.webkitSupportsPresentationMode('picture-in-picture')) || document.pictureInPictureEnabled);
  }
  function trackList() { return Array.prototype.slice.call(video.textTracks || []).filter(function (t) { return t.kind === 'subtitles' || t.kind === 'captions'; }); }
  function subLabel() {
    var on = trackList().filter(function (t) { return t.mode === 'showing'; })[0];
    return on ? (on.label || 'Phụ đề') : 'Tắt phụ đề';
  }
  function renderPlayer() {
    var e = S.now ? findEntry(S.now.kind, S.now.id) : null;
    if (!e) return '<div class="wrap"><div class="empty"><strong>' + (S.note ? 'Đã dừng phát' : 'Không còn video này') + '</strong>' + esc(S.note || 'Danh sách trên máy tính đã thay đổi.') + '</div></div>';
    var next = nextOf(e.kind, e.id);
    var tracks = trackList();
    var html = '<div class="ptop"><button type="button" aria-label="Thu nhỏ trình phát" data-act="minimize">' + ICON.down + '</button>'
      + '<span data-where>' + (S.onTv ? 'Đang phát trên TV' : 'Đang phát trên iPhone') + '</span>'
      + (S.airplay ? '<button type="button" aria-label="Phát lên TV (AirPlay)" data-act="airplay">' + ICON.tv(22) + '</button>' : '<span style="width:44px"></span>') + '</div>'
      + '<div class="wrap" style="gap:18px">'
      + '<div class="seek"><label class="sr" for="seek">Vị trí phát</label><input id="seek" type="range" min="0" max="1000" step="1" value="0">'
      + '<div class="times"><span data-cur>0:00</span><span data-rem>-0:00</span></div></div>'
      + '<div class="ctls"><button type="button" class="ctl" aria-label="Lùi 10 giây" data-act="rew">' + ICON.rew + '</button>'
      + '<button type="button" class="big" data-act="toggle" data-playbtn aria-label="' + (video.paused ? 'Phát' : 'Tạm dừng') + '">' + (video.paused ? ICON.play(26) : ICON.pause(26)) + '</button>'
      + '<button type="button" class="ctl" aria-label="Tới 10 giây" data-act="fwd">' + ICON.fwd + '</button></div>'
      + '<div class="pills">'
      + (tracks.length ? '<button type="button" class="pill-btn" data-act="sub" data-sublabel aria-label="Phụ đề">' + ICON.sub + '<span>' + esc(subLabel()) + '</span></button>' : '')
      + '<button type="button" class="pill-btn" data-act="speed" aria-label="Tốc độ phát" data-speed>' + String(S.speed).replace('.', ',') + '×</button>'
      + (hasPip() ? '<button type="button" class="pill-btn" data-act="pip" aria-label="Hình trong hình">' + ICON.pip + 'PiP</button>' : '')
      + (S.airplay ? '<button type="button" class="pill-btn" data-act="airplay">' + ICON.tv(16) + 'Lên TV</button>' : '')
      + '<button type="button" class="pill-btn" data-act="full" aria-label="Toàn màn hình">' + ICON.full + 'Toàn màn hình</button></div>'
      + '<div style="display:flex;flex-direction:column;gap:4px"><h1 class="h2" style="font-size:21px">' + esc(e.title) + '</h1><span style="font-size:13px;color:var(--muted)">'
      + esc([e.folder ? e.folder.split(/[\\/]/).join(' / ') : '', e.meta].filter(Boolean).join(' · ')) + '</span></div>'
      + (tracks.length ? '<div style="display:flex;flex-direction:column;gap:8px"><span id="subSizeLabel" style="font-size:13px;font-weight:600">Cỡ chữ phụ đề</span><div class="seg wide" role="group" aria-labelledby="subSizeLabel">'
        + [['s', 'Nhỏ'], ['m', 'Vừa'], ['l', 'Lớn']].map(function (p) { return '<button type="button" class="' + (S.subSize === p[0] ? 'on' : '') + '" aria-pressed="' + (S.subSize === p[0]) + '" data-act="subsize" data-v="' + p[0] + '">' + p[1] + '</button>'; }).join('') + '</div></div>' : '')
      + '<div data-nextbox>' + nextBox(next) + '</div>'
      + '<p style="margin:0;font-size:12px;color:var(--muted);text-align:center">Chạm vào khung hình để hiện nút phát, tua, PiP, AirPlay và toàn màn hình. '
      + (e.kind === 'vault' ? 'Vị trí đang xem tự lưu về máy tính.' : 'Vị trí đang xem được nhớ trên điện thoại này.') + '</p></div>';
    return html;
  }
  function nextBox(next) {
    if (S.countdown && next) {
      return '<div class="countdown" role="status"><span>Phát <b>' + esc(next.title) + '</b> sau ' + S.countdown.left + ' giây</span><button type="button" data-act="cancel-next">Huỷ</button></div>';
    }
    if (!next) return '';
    return '<button type="button" class="next" ' + playAttr(next) + '><span class="thumb">' + img(next.thumb) + '</span>'
      + '<span style="flex:1;min-width:0;display:flex;flex-direction:column;gap:2px"><span class="small muted">Tiếp theo' + (S.auto ? ' · tự phát khi hết video' : '') + '</span>'
      + '<strong style="font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(next.title) + '</strong></span>' + ICON.chev + '</button>';
  }
  function updatePlayerUi() {
    var dur = isFinite(video.duration) ? video.duration : 0;
    var cur = video.currentTime || 0;
    var seek = $('#seek');
    if (seek && !seek.dataset.drag) {
      seek.value = dur ? Math.round(cur / dur * 1000) : 0;
      seek.style.setProperty('--p', (dur ? cur / dur * 100 : 0) + '%');
    }
    var c = $('[data-cur]'); if (c) c.textContent = clock(cur);
    var r = $('[data-rem]'); if (r) r.textContent = '-' + clock(Math.max(0, dur - cur));
    var b = $('[data-playbtn]');
    if (b) { b.innerHTML = video.paused ? ICON.play(26) : ICON.pause(26); b.setAttribute('aria-label', video.paused ? 'Phát' : 'Tạm dừng'); }
    renderMini();
  }

  // ---- mini player + tabs ------------------------------------------------------------------------------------
  function renderMini() {
    var route = parseRoute();
    var e = S.now ? findEntry(S.now.kind, S.now.id) : null;
    var show = Boolean(e) && route.name !== 'play';
    document.body.classList.toggle('has-mini', show);
    miniEl.hidden = !show;
    if (!show) return;
    var where = S.countdown ? 'Sang video sau trong ' + S.countdown.left + ' giây' : S.onTv ? 'Đang phát trên TV' : video.paused ? 'Tạm dừng' : 'Đang phát trên iPhone';
    miniEl.innerHTML = '<span class="ph"></span><span class="txt"><span>' + (S.onTv ? ICON.tv(12) : '') + esc(where) + '</span><strong>' + esc(e.title) + '</strong></span>'
      + '<button type="button" data-act="toggle" aria-label="' + (video.paused ? 'Phát' : 'Tạm dừng') + '">' + (video.paused ? ICON.play(16) : ICON.pause(16)) + '</button>'
      + '<button type="button" data-act="stop" aria-label="Đóng trình phát" style="background:transparent;color:var(--muted)">' + ICON.close + '</button>';
  }
  function renderTabs(tab) {
    var item = function (id, label, icon, hash) {
      return '<button type="button" class="tab' + (tab === id ? ' on' : '') + '"' + (tab === id ? ' aria-current="page"' : '') + ' data-go="' + hash + '">' + icon + label + '</button>';
    };
    tabsEl.innerHTML = item('home', 'Trang chủ', ICON.home, '#/') + item('folders', 'Thư mục', ICON.folder, '#/folders')
      + '<span class="tab-sep" aria-hidden="true"></span>' + item('vault', 'Kho riêng', ICON.lock(S.vault.available), '#/vault');
  }

  // ---- routing ---------------------------------------------------------------------------------------------------
  function parseRoute() {
    var h = (location.hash || '').replace(/^#/, '');
    var p = h.split('/').filter(Boolean);
    if (p[0] === 'folders') return { name: 'folders', tab: 'folders' };
    if (p[0] === 'f') return { name: 'folder', kind: 'lib', key: decodeURIComponent(p.slice(1).join('/')), tab: 'folders' };
    if (p[0] === 'vault') return { name: 'vault', tab: 'vault' };
    if (p[0] === 'vf') return { name: 'folder', kind: 'vault', key: decodeURIComponent(p.slice(1).join('/')), tab: 'vault' };
    if (p[0] === 'play') return { name: 'play', kind: p[1], id: decodeURIComponent(p[2] || ''), tab: S.lastTab };
    return { name: 'home', tab: 'home' };
  }
  var depth = 0;
  function go(hash, replace) {
    if (location.hash === hash) return render();
    if (replace) location.replace(hash); else { depth += 1; location.hash = hash; }
  }
  function back() {
    if (depth > 0) { depth -= 1; history.back(); return; }
    var r = parseRoute();
    go(r.tab === 'vault' ? '#/vault' : r.tab === 'folders' ? '#/folders' : '#/', true);
  }

  function render(opts) {
    opts = opts || {};
    var r = parseRoute();
    var key = r.name + '|' + (r.kind || '') + '|' + (r.key || r.id || '');
    var same = key === S.routeKey;
    var scroll = same ? screenEl.scrollTop : 0;
    if (!same && r.name !== 'play') S.query = '';
    if (r.name !== 'play') S.lastTab = r.tab;
    S.routeKey = key;
    document.body.classList.toggle('is-player', r.name === 'play');
    // The browser's own controls on the picture while the player is open (not on the small mini-player picture).
    video.controls = r.name === 'play';
    var html;
    if (r.name === 'play') {
      if (!S.now || S.now.kind !== r.kind || S.now.id !== r.id) {
        if (findEntry(r.kind, r.id)) startPlayback(r.kind, r.id, {});
      }
      html = renderPlayer();
    } else if (r.name === 'folders') html = renderFolders();
    else if (r.name === 'folder') html = renderFolder(r.kind, r.key);
    else if (r.name === 'vault') html = renderVault();
    else html = renderHome();
    screenEl.innerHTML = html;
    screenEl.classList.toggle('enter', !same && !opts.quiet);
    screenEl.scrollTop = scroll;
    renderTabs(r.tab);
    renderMini();
    if (r.name === 'play') updatePlayerUi();
  }
  function renderBody() {
    var body = $('#body');
    if (!body) return;
    var r = parseRoute();
    body.innerHTML = r.name === 'folders' ? foldersBody() : homeBody();
  }

  // ---- playback ----------------------------------------------------------------------------------------------
  function clearTracks() { Array.prototype.slice.call(video.querySelectorAll('track')).forEach(function (t) { t.remove(); }); }
  function sourceFor(e) { return U(sourceOf(e)); }
  function sourceOf(e) {
    if (e.kind === 'lib') {
      var ext = String(e.raw.name || '').split('.').pop().toLowerCase();
      return ['mp4', 'mov', 'm4v'].indexOf(ext) >= 0
        ? '/api/video/' + enc(e.id) + '?token=' + enc(TOKEN)
        : '/api/hls/' + enc(TOKEN) + '/' + enc(e.id) + '/playlist.m3u8';
    }
    var v = e.raw;
    var hlsNative = video.canPlayType('application/vnd.apple.mpegurl') !== '';
    var codecOk = v.codecs ? video.canPlayType('video/mp4; codecs="' + v.codecs + '"') !== '' : false;
    if (v.direct && codecOk) return v.hlsUrl && hlsNative ? v.hlsUrl : v.directUrl;
    if (hlsNative) return v.txUrl;
    return v.directUrl || v.txUrl;
  }
  function startPlayback(kind, id, opts) {
    var e = findEntry(kind, id);
    if (!e) return;
    saveProgress(true);
    clearCountdown();
    S.note = '';
    stageNote.hidden = true;
    S.now = { kind: kind, id: id };
    lastSave = 0;
    video.pause();
    clearTracks();
    if (kind === 'vault') {
      (e.raw.subtitles || []).forEach(function (sub, i) {
        var t = document.createElement('track');
        t.kind = 'subtitles';
        t.label = sub.name || ('Phụ đề ' + (i + 1));
        t.srclang = 'vi';
        t.src = U(sub.url);
        if (i === 0) t.default = true;
        video.appendChild(t);
      });
    }
    var at = opts.fromStart ? 0 : e.resume;
    video.className = 'sub-' + S.subSize;
    video.addEventListener('loadedmetadata', function once() {
      video.removeEventListener('loadedmetadata', once);
      video.playbackRate = S.speed;
      if (at > 0 && (!video.duration || at < video.duration - 5)) { try { video.currentTime = at; } catch (err) {} }
      if (kind === 'lib' && isFinite(video.duration)) rememberDuration(e, video.duration);
      if (parseRoute().name === 'play') render({ quiet: true });
    });
    video.src = sourceFor(e);
    video.play().catch(function () {});
  }
  function stopPlayback(note) {
    saveProgress(true);
    clearCountdown();
    video.pause();
    video.removeAttribute('src');
    clearTracks();
    try { video.load(); } catch (err) {}
    S.note = note || '';
    if (note) { stageNote.textContent = note; stageNote.hidden = false; }
    S.now = null;
  }

  // Positions: library videos on this phone (localStorage), vault items on the PC. Not in the first 10 s or the
  // last 15 s / 10 % (those mean "from the start" / "finished").
  function endGuard(dur) { return Math.min(15, dur * 0.1); }
  var lastSave = 0;
  function rememberDuration(e, d) {
    e.raw.duration = Math.round(d); // shown in the lists until the PC knows it
  }
  function libSave(e, pos, dur, watched) {
    var at = new Date().toISOString();
    postJson('/api/resume', { id: e.raw.sid || e.id, position: pos, duration: Math.round(dur || 0), watched: Boolean(watched) });
    var before = e.raw.resume;
    // "Xem tiếp" without waiting for the PC (it applies the same rules: start and end are not kept).
    e.raw.resume = watched ? { position: 0, duration: Math.round(dur || 0), watched: true, updatedAt: at }
      : { position: pos, duration: Math.round(dur || 0), watched: Boolean(before && before.watched), updatedAt: at };
  }
  function saveProgress(force) {
    if (!S.now || !video.currentSrc) return;
    var now = Date.now();
    var e = findEntry(S.now.kind, S.now.id);
    if (!e) return;
    var every = e.kind === 'vault' ? 15000 : 5000;
    if (!force && now - lastSave < every) return;
    lastSave = now;
    var cur = video.currentTime || 0;
    var dur = isFinite(video.duration) ? video.duration : 0;
    var nearEnd = Boolean(dur) && cur >= dur - endGuard(dur);
    var pos = cur >= 10 && !nearEnd ? Math.round(cur) : null;
    if (e.kind === 'lib') {
      if (!SAVE_RESUME) return;
      if (pos) libSave(e, pos, dur, false);
      else if (nearEnd) libSave(e, 0, dur, true);
    } else if (pos || nearEnd) {
      postJson('/api/vault/resume', { id: e.id, position: pos });
      e.raw.resume = pos ? { position: pos } : null; // "Xem tiếp" without waiting for the PC
    }
  }
  function markWatched(e) {
    if (e.kind === 'lib') {
      if (!SAVE_RESUME) return;
      libSave(e, 0, isFinite(video.duration) ? video.duration : 0, true);
    } else {
      postJson('/api/vault/resume', { id: e.id, position: null, watched: true });
      e.raw.watched = true;
      e.raw.resume = null;
    }
  }
  function postJson(url, body) {
    return fetch(U(url) + '?token=' + enc(TOKEN), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true })
      .then(function (r) { return r.json().catch(function () { return {}; }); }).catch(function () { return {}; });
  }

  function clearCountdown() {
    if (S.countdown) { clearInterval(S.countdown.timer); S.countdown = null; }
  }
  function refreshNextBox() {
    var box = $('[data-nextbox]');
    if (box && S.now) box.innerHTML = nextBox(nextOf(S.now.kind, S.now.id));
    renderMini();
  }
  function startCountdown(next) {
    clearCountdown();
    S.countdown = { left: 5, kind: next.kind, id: next.id };
    S.countdown.timer = setInterval(function () {
      if (!S.countdown) return;
      S.countdown.left -= 1;
      if (S.countdown.left <= 0) {
        var c = S.countdown;
        clearCountdown();
        startPlayback(c.kind, c.id, {});
        if (parseRoute().name === 'play') go('#/play/' + c.kind + '/' + enc(c.id), true); else render({ quiet: true });
        return;
      }
      refreshNextBox();
    }, 1000);
    refreshNextBox();
  }

  video.addEventListener('timeupdate', function () { if (parseRoute().name === 'play') updatePlayerUi(); saveProgress(false); });
  video.addEventListener('play', updatePlayerUi);
  video.addEventListener('pause', function () { updatePlayerUi(); saveProgress(true); });
  video.addEventListener('ended', function () {
    if (!S.now) return;
    var e = findEntry(S.now.kind, S.now.id);
    if (e) markWatched(e);
    var next = e && nextOf(e.kind, e.id);
    if (S.auto && next) startCountdown(next); else updatePlayerUi();
  });
  video.addEventListener('error', function () {
    if (!S.now || !video.getAttribute('src')) return;
    var kind = S.now.kind;
    if (kind !== 'vault') { stopPlayback('Không phát được video này trên điện thoại.'); render({ quiet: true }); return; }
    fetchJson('/api/vault').then(function (state) {
      var still = state && state.available && state.items.some(function (v) { return S.now && v.id === S.now.id; });
      stopPlayback(still ? 'Không phát được video này trên điện thoại.' : 'Kho riêng đã khoá trên máy tính.');
      if (state) applyVault(state);
      render({ quiet: true });
    });
  });
  if (window.WebKitPlaybackTargetAvailabilityEvent) {
    video.addEventListener('webkitplaybacktargetavailabilitychanged', function (ev) {
      var on = ev.availability === 'available';
      if (on !== S.airplay) { S.airplay = on; if (parseRoute().name === 'play') render({ quiet: true }); }
    });
    video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', function () {
      S.onTv = Boolean(video.webkitCurrentPlaybackTargetIsWireless);
      stageTv.hidden = !S.onTv;
      var w = $('[data-where]'); if (w) w.textContent = S.onTv ? 'Đang phát trên TV' : 'Đang phát trên iPhone';
      renderMini();
    });
  }
  document.addEventListener('visibilitychange', function () { if (document.hidden) saveProgress(true); });
  window.addEventListener('pagehide', function () { saveProgress(true); });

  // Tap = play/pause; double tap on the left / right part = -10 s / +10 s.
  var tapTimer = null;
  var lastTap = { t: 0, x: 0 };
  $('#stage-tap').addEventListener('click', function (ev) {
    var rect = ev.currentTarget.getBoundingClientRect();
    var x = (ev.clientX - rect.left) / rect.width;
    var now = Date.now();
    if (now - lastTap.t < 300 && (x < 0.38 || x > 0.62)) {
      clearTimeout(tapTimer);
      lastTap.t = 0;
      nudge(x < 0.5 ? -10 : 10);
      return;
    }
    lastTap = { t: now, x: x };
    clearTimeout(tapTimer);
    tapTimer = setTimeout(function () { togglePlay(); }, 300);
  });
  var seekHide = null;
  function nudge(sec) {
    if (!video.getAttribute('src')) return;
    var dur = isFinite(video.duration) ? video.duration : Infinity;
    video.currentTime = Math.max(0, Math.min(dur - 0.5, (video.currentTime || 0) + sec));
    stageSeek.className = 'stage-seek show ' + (sec < 0 ? 'l' : 'r');
    stageSeek.innerHTML = '<span>' + (sec < 0 ? '« 10 giây' : '10 giây »') + '</span>';
    clearTimeout(seekHide);
    seekHide = setTimeout(function () { stageSeek.className = 'stage-seek'; }, 650);
    updatePlayerUi();
  }
  function togglePlay() {
    if (!video.getAttribute('src')) return;
    if (video.paused) video.play().catch(function () {}); else video.pause();
  }

  // ---- events ------------------------------------------------------------------------------------------------------
  function onClick(ev) {
    var pk = ev.target.closest('[data-pin]');
    if (pk) { if (!pk.disabled) pinKey(pk.getAttribute('data-pin')); return; }
    if (ev.target.closest('[data-codeback]')) { S.codeStep = false; S.code = ''; S.pin = ''; S.pinErr = ''; redrawLock(); return; }
    var t = ev.target.closest('[data-go],[data-play],[data-act]');
    if (!t) return;
    if (t.hasAttribute('data-go')) { go(t.getAttribute('data-go')); return; }
    if (t.hasAttribute('data-play')) {
      var p = t.getAttribute('data-play').split('|');
      var kind = p[0], id = p[1];
      if (p[2] === 'start' || !S.now || S.now.kind !== kind || S.now.id !== id) startPlayback(kind, id, { fromStart: p[2] === 'start' });
      go('#/play/' + kind + '/' + enc(id), parseRoute().name === 'play');
      return;
    }
    var act = t.getAttribute('data-act');
    if (act === 'back') back();
    else if (act === 'view-grid' || act === 'view-list') { S.view = act === 'view-grid' ? 'grid' : 'list'; ls('vs_view', S.view); render({ quiet: true }); }
    else if (act === 'auto') { S.auto = !S.auto; ls('vs_auto', S.auto ? '1' : '0'); if (!S.auto) clearCountdown(); render({ quiet: true }); }
    else if (act === 'minimize') back();
    else if (act === 'toggle') togglePlay();
    else if (act === 'stop') { stopPlayback(''); stageNote.hidden = true; render({ quiet: true }); }
    else if (act === 'rew') nudge(-10);
    else if (act === 'fwd') nudge(10);
    else if (act === 'speed') {
      var speeds = [0.75, 1, 1.25, 1.5, 2];
      S.speed = speeds[(speeds.indexOf(S.speed) + 1) % speeds.length];
      video.playbackRate = S.speed;
      t.textContent = String(S.speed).replace('.', ',') + '×';
    } else if (act === 'sub') {
      var tracks = trackList();
      var cur = tracks.findIndex(function (x) { return x.mode === 'showing'; });
      tracks.forEach(function (x, i) { x.mode = i === cur + 1 ? 'showing' : 'disabled'; });
      var lab = $('[data-sublabel] span'); if (lab) lab.textContent = subLabel();
    } else if (act === 'subsize') {
      S.subSize = t.getAttribute('data-v');
      ls('vs_sub', S.subSize);
      video.className = 'sub-' + S.subSize;
      render({ quiet: true });
    } else if (act === 'pip') {
      if (video.webkitSetPresentationMode && video.webkitSupportsPresentationMode && video.webkitSupportsPresentationMode('picture-in-picture')) {
        video.webkitSetPresentationMode(video.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
      } else if (document.pictureInPictureEnabled) {
        (document.pictureInPictureElement ? document.exitPictureInPicture() : video.requestPictureInPicture()).catch(function () {});
      }
    } else if (act === 'airplay') { if (video.webkitShowPlaybackTargetPicker) video.webkitShowPlaybackTargetPicker(); }
    else if (act === 'full') {
      if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
      else if (video.requestFullscreen) video.requestFullscreen().catch(function () {});
    } else if (act === 'cancel-next') { clearCountdown(); refreshNextBox(); }
    else if (act === 'switch-pc') { try { video.pause(); } catch (e) {} toSite('switch'); }
    else if (act === 'vault-lock') {
      t.disabled = true;
      postJson('/api/vault/lock', {}).then(function () { fetchVault(); });
    }
  }
  screenEl.addEventListener('click', onClick);
  tabsEl.addEventListener('click', onClick);
  miniEl.addEventListener('click', function (ev) {
    if (ev.target.closest('[data-act]')) { onClick(ev); return; }
    if (S.now) go('#/play/' + S.now.kind + '/' + enc(S.now.id));
  });
  screenEl.addEventListener('input', function (ev) {
    if (ev.target.id === 'q') { S.query = ev.target.value; renderBody(); return; }
    if (ev.target.id === 'seek') {
      ev.target.dataset.drag = '1';
      var dur = isFinite(video.duration) ? video.duration : 0;
      ev.target.style.setProperty('--p', ev.target.value / 10 + '%');
      var c = $('[data-cur]'); if (c && dur) c.textContent = clock(ev.target.value / 1000 * dur);
    }
  });
  screenEl.addEventListener('change', function (ev) {
    if (ev.target.id !== 'seek') return;
    seekCommit(ev.target);
  });
  // Seek bar by touch: put the finger anywhere on the bar (not only on the knob) and slide; the video jumps there on
  // release. touch-action: none (remote.css) keeps the page from scrolling under the finger.
  function seekValueAt(el, x) {
    var r = el.getBoundingClientRect();
    return r.width ? Math.round(Math.max(0, Math.min(1, (x - r.left) / r.width)) * 1000) : Number(el.value) || 0;
  }
  function seekPreview(el, value) {
    el.dataset.drag = '1';
    el.value = value;
    el.style.setProperty('--p', value / 10 + '%');
    var dur = isFinite(video.duration) ? video.duration : 0;
    var c = $('[data-cur]'); if (c && dur) c.textContent = clock(value / 1000 * dur);
  }
  function seekCommit(el) {
    if (!el.dataset.drag) return;
    var dur = isFinite(video.duration) ? video.duration : 0;
    if (dur) video.currentTime = Number(el.value) / 1000 * dur;
    delete el.dataset.drag;
    updatePlayerUi();
  }
  screenEl.addEventListener('pointerdown', function (ev) {
    var el = ev.target;
    if (!el || el.id !== 'seek' || (ev.pointerType === 'mouse' && ev.button !== 0)) return;
    ev.preventDefault();
    try { el.setPointerCapture(ev.pointerId); } catch (e) {}
    el.dataset.pointer = String(ev.pointerId);
    seekPreview(el, seekValueAt(el, ev.clientX));
  });
  screenEl.addEventListener('pointermove', function (ev) {
    var el = ev.target;
    if (!el || el.id !== 'seek' || el.dataset.pointer !== String(ev.pointerId)) return;
    seekPreview(el, seekValueAt(el, ev.clientX));
  });
  function seekRelease(ev) {
    var el = ev.target;
    if (!el || el.id !== 'seek' || el.dataset.pointer !== String(ev.pointerId)) return;
    delete el.dataset.pointer;
    seekCommit(el);
  }
  screenEl.addEventListener('pointerup', seekRelease);
  screenEl.addEventListener('pointercancel', seekRelease);
  window.addEventListener('hashchange', function () { render(); });

  // ---- data loading ------------------------------------------------------------------------------------------------
  function fetchJson(url) {
    return fetch(U(url) + (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + enc(TOKEN), { cache: 'no-store' }).then(function (r) {
      if (r.status === 401) { unpaired(); return null; } // this iPhone was removed on the PC (or unused for 3 days)
      return r.ok ? r.json() : null;
    }).catch(function () { return null; });
  }
  var resumeTimer = 0;
  function fetchVideos() {
    return fetchJson('/api/videos').then(function (list) {
      if (list) { S.videos = Array.isArray(list) ? list : []; S.videosLoaded = true; migrateLocalResume(S.videos); }
      else S.videosError = true;
      var r = parseRoute();
      if (r.name === 'home' || r.name === 'folders') {
        if (document.activeElement && document.activeElement.id === 'q') renderBody(); else render({ quiet: true });
      } else if ((r.name === 'folder' && r.kind === 'lib') || (r.name === 'play' && !S.now)) render({ quiet: true });
      else renderMini();
    });
  }
  function applyVault(state) {
    var wasOpen = S.vault.available;
    var first = !S.vaultLoaded;
    S.vault = state && typeof state === 'object' ? { available: Boolean(state.available), items: state.items || [], folders: state.folders || {}, canLock: Boolean(state.canLock), canUnlock: Boolean(state.canUnlock), unlock: state.unlock && typeof state.unlock === 'object' ? state.unlock : null } : { available: false, items: [], folders: {}, canLock: false, canUnlock: false, unlock: null };
    if (S.vault.available) { S.pin = ''; S.pinErr = ''; S.pinBusy = false; S.codeStep = false; S.code = ''; }
    S.vaultLoaded = true;
    var r = parseRoute();
    if (!first && wasOpen !== S.vault.available && r.name === 'vault') {
      if (S.vault.available) {
        S.vaultAnim = 'unlocking';
        render({ quiet: true });
        setTimeout(function () { S.vaultAnim = 'opened'; render({ quiet: true }); settle(); }, 760);
      } else {
        S.vaultAnim = 'locking';
        var openWrap = $('[data-vault-open]');
        if (openWrap) openWrap.classList.add('sink');
        setTimeout(function () { S.vaultAnim = 'closed'; render({ quiet: true }); settle(); }, 360);
      }
      return;
    }
    // A refresh during the lock / unlock motion only updates the data; the motion's timer draws the result.
    if (S.vaultAnim === 'unlocking' || S.vaultAnim === 'locking') return;
    S.vaultAnim = '';
    render({ quiet: true });
  }
  // After the lock / unlock motion has played, later redraws must not play it again.
  function settle() { setTimeout(function () { if (S.vaultAnim === 'opened' || S.vaultAnim === 'closed') S.vaultAnim = ''; }, 1400); }
  function fetchVault() {
    return fetchJson('/api/vault').then(function (state) {
      var wasOpen = S.vault.available;
      // Locked on the PC: stop vault playback and leave the vault folder screens at once.
      if (S.now && S.now.kind === 'vault') {
        var still = state && state.available && state.items.some(function (v) { return v.id === S.now.id; });
        if (!still) stopPlayback('Kho riêng đã khoá trên máy tính.');
      }
      var r = parseRoute();
      if (wasOpen && !(state && state.available) && (r.name === 'folder' && r.kind === 'vault')) {
        S.vault = { available: false, items: [], folders: {}, canLock: false };
        go('#/vault', true);
      }
      applyVault(state);
    });
  }

  var ws = null;
  var wsDelay = 1000;
  var wsOpened = false;
  var wsFails = 0;
  function connect() {
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    var wsBase = BASE ? BASE.replace(/^http/, 'ws') : proto + '//' + location.host;
    try { ws = new WebSocket(wsBase + '/ws?token=' + enc(TOKEN)); } catch (e) { return retry(); }
    ws.onopen = function () {
      wsOpened = true;
      wsDelay = 1000;
      S.online = true;
      updateStatus();
      fetchVideos();
      fetchVault();
    };
    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === 'folder_changed') fetchVideos();
      else if (msg.type === 'vault_changed') fetchVault();
      else if (msg.type === 'resume_changed') {
        // Watched on the PC or the TV: refresh the positions (not for this phone's own saves while playing).
        var playing = S.now && S.now.kind === 'lib' ? findEntry('lib', S.now.id) : null;
        if (playing && msg.data && playing.raw.sid === msg.data.id) return;
        clearTimeout(resumeTimer);
        resumeTimer = setTimeout(fetchVideos, 1500);
      }
      else if (msg.type === 'prefs_changed') { SAVE_RESUME = !(msg.data && msg.data.saveResume === false); fetchVideos(); }
    };
    ws.onclose = function (ev) {
      S.online = false;
      updateStatus();
      if (ev && ev.code === 4401) return unpaired();
      // Site mode: the page reached the PC (it fetched this page from it) but the browser never lets the WebSocket
      // through: tell the website, which opens the PC's own HTTPS address instead.
      if (BASE && !wsOpened && ++wsFails === 2) toSite('trouble', { what: 'ws' });
      retry();
    };
  }
  function retry() { setTimeout(connect, wsDelay); wsDelay = Math.min(10000, wsDelay * 2); }
  function updateStatus() {
    Array.prototype.slice.call(document.querySelectorAll('[data-status]')).forEach(function (el) { el.outerHTML = statusLine(); });
  }

  render();
  fetchVideos();
  fetchVault();
  connect();
  toSite('ready', { pc: PC });
})();
