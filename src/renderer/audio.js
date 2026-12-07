// Âm thanh (approved design page "8 · Âm thanh", boards A–C, 2026-12-06).
// - Output: the speaker or headphones used by ViSUBLY only (AudioContext.setSinkId), remembered by device label,
//   follows devices that connect, falls back to the Windows default when one goes, pauses when headphones go.
// - Sound chain (Web Audio, sound only, the picture is untouched so RTX VSR keeps running):
//   video -> up-mix to 5.1 -> 5.1 to 2 channels keeping LFE and lifting the centre (or HRTF virtual surround for
//   headphones) -> stereo width -> low cut -> 10-band EQ -> presence -> compressor -> gain (boost, loudness) -> limiter.
// - Device profiles (suggested from the device name, editable in Cài đặt) + listening modes (per device).
// - Dolby / DTS: the player decodes none of them; the fix is an added AAC 5.1 track (main: audio-tools.js).
// Classic script: shares the global scope with app.js (state, render, icon, escapeHtml, showToast, desktop...).

const AU_ICON = {
  head: '<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><path d="M3 14h4v7H3zM17 14h4v7h-4z"/>',
  box: '<path d="M4 7h16v12H4z"/><circle cx="12" cy="13" r="3.5"/><path d="M12 4v3"/>',
  desk: '<path d="M7 3h10v18H7z"/><circle cx="12" cy="15" r="2.5"/><path d="M12 7h.01"/>',
  screen: '<path d="M3 4h18v12H3z"/><path d="M8 20h8M12 16v4"/>',
  amp: '<path d="M3 8h18v8H3z"/><path d="M7 12h.01M11 12h6"/>'
};
const auSvg = (name, size = 18) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${AU_ICON[name] || AU_ICON.box}</svg>`;

// id: name, short line, description, auto-detection rule, tone { eq 31 Hz…16 kHz, lowCut Hz, voice dB, surround, comp 0-2 }
const AU_PROFILES = {
  flat: { name: "Gốc", short: "Không chỉnh gì", desc: "Âm thanh đúng như video, không thêm bớt.", rule: "không tự nhận, chọn tay", eq: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], lowCut: 0, voice: 0, surround: false, comp: 0 },
  sony: { name: "Sony WH-1000XM4 / XM5", short: "Bớt bass dày, rõ thoại, vòm ảo", desc: "Bass của XM4 vốn dày: hạ nhẹ vùng 80–200 Hz, đẩy 2–4 kHz cho rõ lời, bật vòm ảo cho phim 5.1.", rule: "tên có “WH-1000XM” hoặc “WF-1000XM”", eq: [-1, -2, -3, -2, 0, 0, 2, 3, 1, 0], lowCut: 0, voice: 3, surround: true, comp: 1 },
  phones: { name: "Tai nghe thông thường", short: "Vòm ảo, giảm mỏi tai", desc: "Cho tai nghe có dây hoặc Bluetooth khác: vòm ảo cho phim 5.1, trộn nhẹ hai bên tai để nghe lâu không mỏi.", rule: "tên có Headphones, Headset, AirPods, Buds… hoặc Windows báo là tai nghe", eq: [0, 0, 0, 0, 0, 0, 1, 1, 0, 0], lowCut: 0, voice: 2, surround: true, comp: 1 },
  onyx: { name: "Harman Kardon Onyx Studio", short: "Gọn bass sâu, thoại ra giữa", desc: "Loa một khối, bass to: cắt dưới 50 Hz cho đỡ ù phòng, đưa thoại ra giữa, nén nhẹ khi to.", rule: "tên có “Onyx”", eq: [-6, -3, -1, 0, 0, 1, 2, 2, 1, 0], lowCut: 50, voice: 3, surround: false, comp: 1 },
  jbl: { name: "Loa JBL", short: "Hạ bass, thoại rõ", desc: "Loa JBL chỉnh sẵn nhiều bass: hạ vùng trầm, tăng vùng giọng để phim không bị lấn lời.", rule: "tên có “JBL” (Flip, Charge, Go, Xtreme, Pulse…)", eq: [-4, -4, -2, 0, 0, 1, 2, 2, 1, 1], lowCut: 50, voice: 3, surround: false, comp: 1 },
  desk: { name: "Loa máy tính", short: "Bù tiếng trầm, rõ thoại", desc: "Loa nhỏ để bàn: cắt dưới 80 Hz cho khỏi rè, tăng thoại và độ to cảm nhận.", rule: "loa cắm dây (Realtek, High Definition Audio…)", eq: [-12, -6, 0, 1, 1, 2, 3, 2, 1, 0], lowCut: 80, voice: 4, surround: false, comp: 2 },
  screen: { name: "Loa màn hình / TV", short: "Tăng thoại, tăng độ to", desc: "Loa liền màn hình rất nhỏ: cắt dưới 150 Hz, đẩy mạnh thoại, chặn đỉnh để không vỡ tiếng.", rule: "cổng HDMI hoặc DisplayPort (NVIDIA, AMD, Intel)", eq: [-12, -12, -4, 0, 1, 3, 4, 3, 1, 0], lowCut: 150, voice: 4, surround: false, comp: 2 },
  amp: { name: "Ampli / dàn âm thanh", short: "Không chỉnh, giữ dải động", desc: "Để ampli tự xử lý: không chỉnh âm sắc, không nén.", rule: "cổng quang S/PDIF", eq: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], lowCut: 0, voice: 0, surround: false, comp: 0 }
};
const AU_ORDER = ["flat", "sony", "phones", "onyx", "jbl", "desk", "screen", "amp"];
const AU_MODES = [
  ["flat", "Gốc", "Không chỉnh thêm ngoài hồ sơ thiết bị.", "#a9a1b3"],
  ["movie", "Phim", "Thoại rõ hơn một chút, bass và tiếng hiệu ứng đầy đặn. Hợp phim hành động, phim bộ.", "#d7ff61"],
  ["voice", "Thoại rõ", "Đẩy giọng nói, hạ nhạc nền. Hợp phim nói nhiều, phim tài liệu, video học.", "#7fe0c0"],
  ["night", "Ban đêm", "Tiếng nổ nhỏ lại, lời thoại to lên: xem khuya không phải vặn âm lượng liên tục.", "#9db8ff"],
  ["music", "Nhạc", "Giữ nguyên dải động, mở rộng stereo. Hợp MV, concert.", "#f5c842"]
];
const AU_KINDS = [["phones", "Tai nghe", "phones", "head"], ["spk", "Loa", "desk", "desk"], ["tv", "Loa màn hình / TV", "screen", "screen"], ["amp", "Ampli / dàn", "amp", "amp"]];
const AU_HZ = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const AU_HZ_TEXT = ["31", "62", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"];
const AU_LOWCUTS = [[0, "Tắt"], [50, "50 Hz"], [80, "80 Hz"], [150, "150 Hz"]];
const AU_COMPS = [[0, "Không"], [1, "Nhẹ"], [2, "Vừa"]];
const AU_TARGET_LUFS = -18;
const AU_DEFAULTS = {
  device: "", profiles: {}, kinds: {}, modes: {}, defaultMode: "movie", edits: {}, custom: [], known: [],
  follow: true, fallback: true, pause: true, virtual: false, autoSuggest: false, boost: false, surround: true,
  level: true, autoAdd: true, checkOpen: true, skipCheck: []
};

const au = {
  devices: [], // outputs: { id, label, name, short, icon, kindText, suggested, head, hidden, hideReason, isDefault, unknown }
  enumerated: false,
  sinkLabel: "", // device in use ("" = Windows default)
  pop: false,
  popView: "main",
  returnTo: "", // device we left because it disconnected; back to it when it returns
  pausedByDisconnect: false,
  ctx: null,
  n: null,
  el: null,
  srcMap: new WeakMap(),
  srcNode: null,
  sourceKey: "",
  channels: 2,
  level: { db: 0, fixed: null, avg: null },
  probe: null, // { key, info } of the local file on screen
  editLabel: "", // Cài đặt: device whose profile is being edited
  saveAs: false,
  capture: {}, // captureId -> "Thêm bản tiếng" box value
  fix: {}, // path (lower case) -> { state, percent, etaSec }
  saveTimer: null,
  tick: null,
  undo: null
};

// ---------- settings ----------
function auPrefs() {
  const s = state.settings && state.settings.audio && typeof state.settings.audio === "object" ? state.settings.audio : {};
  return { ...AU_DEFAULTS, ...s };
}

function auSave(patch, { now = false } = {}) {
  const next = { ...auPrefs(), ...patch };
  state.settings = { ...(state.settings || {}), audio: next };
  if (au.saveTimer) clearTimeout(au.saveTimer);
  const send = () => { au.saveTimer = null; updateSettings({ audio: auPrefs() }, { quiet: true }); };
  if (now) send();
  else au.saveTimer = setTimeout(send, 400);
}

// ---------- devices ----------
function auClassify(label, kind) {
  const l = String(label || "").toLowerCase();
  if (kind) {
    const k = AU_KINDS.find((x) => x[0] === kind);
    if (k) return { profile: k[2], icon: k[3], head: k[0] === "phones", brand: "" };
  }
  if (/w[hf]-1000xm/.test(l)) return { profile: "sony", icon: "head", head: true, brand: "Sony", bt: true };
  if (/onyx/.test(l)) return { profile: "onyx", icon: "box", head: false, brand: "Harman Kardon", bt: true };
  if (/\bjbl\b/.test(l)) return { profile: "jbl", icon: "box", head: false, brand: "JBL", bt: true };
  if (/headphone|headset|airpods|\bbuds\b|earphone|earbud|tai nghe|hands-?free/.test(l)) return { profile: "phones", icon: "head", head: true, brand: "", bt: /airpods|buds/.test(l) };
  if (/nvidia high definition|amd high definition|intel\(r\) display|display audio|hdmi|displayport/.test(l)) return { profile: "screen", icon: "screen", head: false, brand: "" };
  if (/digital output|s\/pdif|spdif|optical|digital audio/.test(l)) return { profile: "amp", icon: "amp", head: false, brand: "" };
  if (/realtek|high definition audio device/.test(l)) return { profile: "desk", icon: "desk", head: false, brand: "" };
  return { profile: null, icon: "box", head: false, brand: "" };
}

function auDisplayName(label) {
  const s = String(label || "").trim();
  const generic = /^(speakers?|headphones?|headset( earphone)?|loa|digital output|realtek.*|.*high definition audio( device)?|intel\(r\) display audio|usb audio( device)?|stereo|audio)$/i;
  const clean = (x) => x.replace(/^\d+-\s*/, "").replace(/\b(stereo|hands-?free( ag audio)?)\b/gi, "").replace(/\s+/g, " ").trim();
  const m = /^(.*?)\s*\((.*)\)\s*$/.exec(s);
  if (m) {
    const a = clean(m[1]);
    const b = clean(m[2]);
    if (a && !generic.test(a)) return a;
    if (b && !generic.test(b)) return b;
    if (/speaker/i.test(a) && /realtek|high definition audio device/i.test(b)) return "Loa máy tính";
    if (/digital output/i.test(a)) return "Digital Output";
    return s;
  }
  return clean(s) || s;
}

function auShortName(name, profile) {
  if (profile === "sony") return name.replace(/^W[HF]-1000/i, "") || name;
  if (profile === "onyx") return "Onyx";
  if (name === "Loa máy tính") return "Loa PC";
  if (name === "Digital Output") return "Quang";
  return name.length > 12 ? `${name.slice(0, 11)}…` : name;
}

function auKindText(c, name) {
  const brand = c.brand ? ` · ${c.brand}` : "";
  if (c.icon === "head") return `Tai nghe${c.bt ? " Bluetooth" : ""}${brand}`;
  if (c.profile === "onyx" || c.profile === "jbl") return `Loa Bluetooth${brand}`;
  if (c.icon === "desk") return "Loa cắm dây";
  if (c.icon === "screen") return "Loa màn hình qua HDMI";
  if (c.icon === "amp") return "Cổng quang S/PDIF";
  return name ? "Thiết bị âm thanh" : "";
}

function auHideReason(label) {
  if (/hands-?free/i.test(label)) return "Hands-Free";
  if (/steam streaming/i.test(label)) return "Steam Streaming";
  if (/communications/i.test(label)) return "Communications";
  if (/vb-audio|voicemeeter|virtual|cable (input|output)|nvidia broadcast/i.test(label)) return "Thiết bị ảo";
  return "";
}

async function auEnumerate() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
  const raw = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audiooutput");
  const def = raw.find((d) => d.deviceId === "default");
  const prefs = auPrefs();
  const list = [];
  for (const d of raw) {
    if (d.deviceId === "default" || d.deviceId === "communications" || !d.label) continue;
    const c = auClassify(d.label, prefs.kinds[d.label]);
    const name = auDisplayName(d.label);
    const hideReason = auHideReason(d.label);
    list.push({
      id: d.deviceId, label: d.label, name, short: auShortName(name, c.profile), icon: c.icon, head: c.head,
      kindText: auKindText(c, name), suggested: c.profile || "", unknown: !c.profile,
      hideReason, hidden: Boolean(hideReason) && !prefs.virtual,
      isDefault: Boolean(def && def.groupId && d.groupId === def.groupId)
    });
  }
  return list;
}

const auVisible = () => au.devices.filter((d) => !d.hidden);
const auByLabel = (label) => au.devices.find((d) => d.label === label) || null;
const auDefaultDevice = () => au.devices.find((d) => d.isDefault && !d.hidden) || auVisible()[0] || null;
function auCurrentDevice() {
  return (au.sinkLabel && auByLabel(au.sinkLabel)) || auDefaultDevice();
}

function auProfileIdFor(dev) {
  if (!dev) return "flat";
  const prefs = auPrefs();
  const chosen = prefs.profiles[dev.label];
  if (chosen && (AU_PROFILES[chosen] || prefs.custom.some((c) => c.id === chosen))) return chosen;
  return dev.suggested || "flat";
}

function auProfile(id) {
  const prefs = auPrefs();
  const custom = prefs.custom.find((c) => c.id === id);
  const base = custom || AU_PROFILES[id] || AU_PROFILES.flat;
  const edit = prefs.edits[id];
  const tone = edit || base;
  return {
    id, custom: Boolean(custom), edited: Boolean(edit),
    name: base.name, short: custom ? "Hồ sơ của bạn" : base.short, desc: custom ? "Hồ sơ bạn tự lưu trong Cài đặt." : base.desc, rule: custom ? "chọn tay" : base.rule,
    eq: tone.eq.slice(0, 10), lowCut: tone.lowCut, voice: tone.voice, surround: Boolean(tone.surround), comp: tone.comp
  };
}

function auModeFor(dev) {
  const prefs = auPrefs();
  const m = dev ? prefs.modes[dev.label] : "";
  return AU_MODES.some((x) => x[0] === m) ? m : prefs.defaultMode;
}

/** Everything the sound chain needs for the device in use. */
function auEffective() {
  const prefs = auPrefs();
  const dev = auCurrentDevice();
  const pid = auProfileIdFor(dev);
  const p = auProfile(pid);
  const mode = auModeFor(dev);
  const eq = p.eq.slice();
  let voice = p.voice;
  let comp = p.comp;
  let width = 1;
  if (mode === "movie") { voice += 1; eq[0] += 1.5; eq[1] += 1.5; eq[2] += 1; comp = Math.max(comp, 1); }
  else if (mode === "voice") { voice += 4; eq[2] -= 2; eq[3] -= 2; eq[6] += 2; eq[7] += 1.5; comp = Math.max(comp, 1); }
  else if (mode === "night") { voice += 3; eq[0] -= 4; eq[1] -= 3; comp = 3; }
  else if (mode === "music") { voice = 0; comp = 0; width = 1.3; }
  const head = Boolean(dev && dev.head);
  return {
    dev, pid, profile: p, mode, eq: eq.map((g) => Math.max(-15, Math.min(15, g))), voice, comp, width, lowCut: p.lowCut,
    surround: head && p.surround && prefs.surround,
    boost: prefs.boost ? Math.max(1, Math.min(2, Number(state.player.volume) || 1)) : 1,
    levelDb: prefs.level ? au.level.db : 0
  };
}

// Volume slider goes to 200 % while "Tăng âm lượng tới 200%" is on (the extra part is a gain before the limiter).
function playerVolumeMax() {
  return auPrefs().boost ? 2 : 1;
}

// ---------- the sound chain ----------
function auBuildChain() {
  const c = au.ctx;
  const n = {};
  const gain = (v = 1) => { const g = c.createGain(); g.gain.value = v; return g; };
  const mono = () => { const g = gain(); g.channelCount = 1; g.channelCountMode = "explicit"; g.channelInterpretation = "discrete"; return g; };
  n.up = gain();
  n.up.channelCount = 6;
  n.up.channelCountMode = "explicit";
  n.up.channelInterpretation = "speakers"; // mono -> centre, stereo -> L/R, 5.1 as is
  n.split = c.createChannelSplitter(6);
  n.up.connect(n.split);
  n.ch = [0, 1, 2, 3, 4, 5].map((i) => { const g = mono(); n.split.connect(g, i); return g; });
  // 5.1 -> 2: FL/FR as is, centre to both (lifted by "Tăng thoại"), LFE kept, surrounds folded in.
  n.sumL = mono();
  n.sumR = mono();
  n.mxC = gain(0.7071); n.mxLfe = gain(0.5); n.mxSL = gain(0.7071); n.mxSR = gain(0.7071);
  n.ch[0].connect(n.sumL); n.ch[1].connect(n.sumR);
  n.ch[2].connect(n.mxC); n.mxC.connect(n.sumL); n.mxC.connect(n.sumR);
  n.ch[3].connect(n.mxLfe); n.mxLfe.connect(n.sumL); n.mxLfe.connect(n.sumR);
  n.ch[4].connect(n.mxSL); n.mxSL.connect(n.sumL);
  n.ch[5].connect(n.mxSR); n.mxSR.connect(n.sumR);
  n.mergeM = c.createChannelMerger(2);
  n.sumL.connect(n.mergeM, 0, 0);
  n.sumR.connect(n.mergeM, 0, 1);
  n.mxOut = gain(1);
  n.mergeM.connect(n.mxOut);
  // Virtual surround for headphones: each speaker of a 5.1 room through an HRTF panner.
  n.srOut = gain(0);
  n.srSum = gain(1);
  n.srC = gain(1);
  const pos = [[0, -30], [1, 30], [2, 0], [4, -110], [5, 110]];
  n.pan = pos.map(([i, deg]) => {
    const p = c.createPanner();
    p.panningModel = "HRTF";
    p.distanceModel = "linear";
    p.refDistance = 1;
    p.maxDistance = 10;
    p.rolloffFactor = 0;
    const r = (deg * Math.PI) / 180;
    if (p.positionX) { p.positionX.value = Math.sin(r); p.positionY.value = 0; p.positionZ.value = -Math.cos(r); }
    else p.setPosition(Math.sin(r), 0, -Math.cos(r));
    if (i === 2) { n.ch[2].connect(n.srC); n.srC.connect(p); } else n.ch[i].connect(p);
    p.connect(n.srSum);
    return p;
  });
  n.srLfe = gain(0.5);
  n.ch[3].connect(n.srLfe);
  n.srLfe.connect(n.srSum);
  n.srSum.connect(n.srOut);
  n.pre = gain(1);
  n.pre.channelCount = 2;
  n.pre.channelCountMode = "explicit";
  n.mxOut.connect(n.pre);
  n.srOut.connect(n.pre);
  // Stereo width (mode Nhạc): L' = aL + bR, R' = aR + bL.
  n.wSplit = c.createChannelSplitter(2);
  n.wMerge = c.createChannelMerger(2);
  n.wLL = gain(1); n.wLR = gain(0); n.wRR = gain(1); n.wRL = gain(0);
  n.pre.connect(n.wSplit);
  n.wSplit.connect(n.wLL, 0); n.wSplit.connect(n.wRL, 0);
  n.wSplit.connect(n.wRR, 1); n.wSplit.connect(n.wLR, 1);
  n.wLL.connect(n.wMerge, 0, 0); n.wLR.connect(n.wMerge, 0, 0);
  n.wRR.connect(n.wMerge, 0, 1); n.wRL.connect(n.wMerge, 0, 1);
  n.hp = c.createBiquadFilter();
  n.hp.type = "highpass";
  n.hp.Q.value = 0.707;
  n.hp.frequency.value = 10;
  n.wMerge.connect(n.hp);
  let last = n.hp;
  n.eq = AU_HZ.map((hz, i) => {
    const f = c.createBiquadFilter();
    f.type = i === 0 ? "lowshelf" : i === AU_HZ.length - 1 ? "highshelf" : "peaking";
    f.frequency.value = hz;
    f.Q.value = 1.41;
    f.gain.value = 0;
    last.connect(f);
    last = f;
    return f;
  });
  n.pres = c.createBiquadFilter();
  n.pres.type = "peaking";
  n.pres.frequency.value = 2500;
  n.pres.Q.value = 0.9;
  last.connect(n.pres);
  n.comp = c.createDynamicsCompressor();
  n.pres.connect(n.comp);
  n.out = gain(1);
  n.comp.connect(n.out);
  n.lim = c.createDynamicsCompressor();
  n.lim.threshold.value = -1.5;
  n.lim.knee.value = 0;
  n.lim.ratio.value = 20;
  n.lim.attack.value = 0.002;
  n.lim.release.value = 0.08;
  n.out.connect(n.lim);
  n.lim.connect(c.destination);
  // Meters: loudness before the tone controls; centre / surround activity tells a 5.1 source.
  n.an = c.createAnalyser();
  n.an.fftSize = 2048;
  n.pre.connect(n.an);
  n.anC = c.createAnalyser();
  n.anC.fftSize = 256;
  n.ch[2].connect(n.anC);
  n.anS = c.createAnalyser();
  n.anS.fftSize = 256;
  n.ch[4].connect(n.anS);
  au.n = n;
}

function auApply() {
  const n = au.n;
  if (!n) return;
  const e = auEffective();
  const t = au.ctx.currentTime;
  const set = (param, v) => { try { param.setTargetAtTime(v, t, 0.04); } catch { param.value = v; } };
  const lin = (db) => Math.pow(10, db / 20);
  set(n.mxC.gain, 0.7071 * lin(e.voice));
  set(n.srC.gain, lin(e.voice));
  set(n.mxOut.gain, e.surround ? 0 : 1);
  set(n.srOut.gain, e.surround ? 1.3 : 0);
  const k = e.width;
  set(n.wLL.gain, (1 + k) / 2); set(n.wRR.gain, (1 + k) / 2);
  set(n.wLR.gain, (1 - k) / 2); set(n.wRL.gain, (1 - k) / 2);
  set(n.hp.frequency, e.lowCut || 10);
  n.eq.forEach((f, i) => set(f.gain, e.eq[i] || 0));
  set(n.pres.gain, e.voice * (au.channels >= 6 ? 0.2 : 0.6));
  const C = [
    { th: 0, ratio: 1, knee: 0, at: 0.01, rel: 0.25, mk: 0 },
    { th: -24, ratio: 2, knee: 12, at: 0.01, rel: 0.25, mk: 1.5 },
    { th: -28, ratio: 3.5, knee: 10, at: 0.008, rel: 0.25, mk: 3 },
    { th: -38, ratio: 8, knee: 6, at: 0.005, rel: 0.3, mk: 6 }
  ][e.comp] || { th: 0, ratio: 1, knee: 0, at: 0.01, rel: 0.25, mk: 0 };
  set(n.comp.threshold, C.th);
  set(n.comp.ratio, C.ratio);
  set(n.comp.knee, C.knee);
  n.comp.attack.value = C.at;
  n.comp.release.value = C.rel;
  set(n.out.gain, lin(C.mk + e.levelDb) * e.boost);
}

async function auApplySink() {
  const prefs = auPrefs();
  const want = prefs.device ? auByLabel(prefs.device) : null;
  const dev = want && !want.hidden ? want : want && prefs.virtual ? want : null;
  const id = dev ? dev.id : "";
  const target = au.ctx && au.ctx.setSinkId ? au.ctx : document.getElementById("mainPlayerVideo");
  au.sinkLabel = dev ? dev.label : "";
  if (target && target.setSinkId) {
    try {
      if ((target.sinkId || "") !== id) await target.setSinkId(id);
    } catch {
      au.sinkLabel = "";
      try { await target.setSinkId(""); } catch {}
    }
  }
  auApply();
  auSyncVolumeKeys();
}

/** Called by app.js attachMainPlayer: route the player's <video> through the chain. */
function audioAttach(video) {
  if (!video || !window.AudioContext) return;
  const url = String(video.currentSrc || video.src || state.player.videoUrl || "");
  // Only sources whose samples the page may read (file: pages, the vault protocol with CORS headers).
  if (!/^(file|visubly-vault):/i.test(url)) return;
  try {
    if (!au.ctx) {
      au.ctx = new AudioContext();
      auBuildChain();
      auApplySink();
    }
    if (au.el !== video) {
      if (au.srcNode) { try { au.srcNode.disconnect(); } catch {} }
      let src = au.srcMap.get(video);
      if (!src) { src = au.ctx.createMediaElementSource(video); au.srcMap.set(video, src); }
      src.connect(au.n.up);
      au.srcNode = src;
      au.el = video;
      video.addEventListener("play", () => { if (au.ctx && au.ctx.state !== "running") au.ctx.resume().catch(() => {}); auStartTick(); });
    }
  } catch (error) {
    console.warn("audio chain", error);
    return;
  }
  const key = `${state.player.sourceToken}|${url}`;
  if (key !== au.sourceKey) auNewSource(key);
  if (au.ctx.state !== "running" && !video.paused) au.ctx.resume().catch(() => {});
  auApply();
  auStartTick();
}

function auNewSource(key) {
  au.sourceKey = key;
  au.channels = 2;
  au.level = { db: 0, fixed: null, avg: null };
  au.probe = null;
  const p = state.player;
  const file = !p.vault && p.videoPath ? p.videoPath : "";
  const api = desktop.audio;
  if (!file || !api) return;
  const prefs = auPrefs();
  api.probe(file).then((r) => {
    if (au.sourceKey !== key || !r || !r.ok) return;
    au.probe = { key, info: r };
    if (r.main && r.main.channels >= 6) au.channels = 6;
    auApply();
    auPatchPop();
    if (r.needsFix && prefs.checkOpen && !prefs.skipCheck.includes(file)) auNoticeDolby(file, r);
  }).catch(() => {});
  if (prefs.level) {
    api.loudness(file).then((r) => {
      if (au.sourceKey !== key || !r || !r.ok || r.lufs == null) return;
      au.level.fixed = Math.max(-10, Math.min(10, AU_TARGET_LUFS - r.lufs));
      au.level.db = au.level.fixed;
      auApply();
    }).catch(() => {});
  }
}

// Twice a second while something plays: loudness follower (when the file was not measured) and 5.1 detection.
function auStartTick() {
  if (au.tick) return;
  const buf = new Float32Array(2048);
  const small = new Float32Array(256);
  au.tick = setInterval(() => {
    const v = au.el;
    if (!au.n || !v || !v.isConnected || v.paused) { clearInterval(au.tick); au.tick = null; return; }
    if (au.channels < 6) {
      au.n.anC.getFloatTimeDomainData(small);
      let peak = 0;
      for (let i = 0; i < small.length; i++) peak = Math.max(peak, Math.abs(small[i]));
      au.n.anS.getFloatTimeDomainData(small);
      for (let i = 0; i < small.length; i++) peak = Math.max(peak, Math.abs(small[i]));
      if (peak > 1e-4) { au.channels = 6; auApply(); auPatchPop(); }
    }
    if (!auPrefs().level || au.level.fixed != null) return;
    au.n.an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const db = 10 * Math.log10(sum / buf.length + 1e-12);
    if (db < -55) return; // silence does not count
    const L = au.level;
    L.avg = L.avg == null ? db : L.avg + (db - L.avg) * 0.02;
    const want = Math.max(-8, Math.min(8, -20 - L.avg));
    const step = Math.max(-0.25, Math.min(0.25, want - L.db));
    if (Math.abs(step) > 0.01) { L.db += step; auApply(); }
  }, 500);
}

function audioVolumeChanged() {
  auApply();
}

// ---------- device changes ----------
async function auRefresh(fromChange) {
  let list;
  try { list = await auEnumerate(); } catch { return; }
  const before = new Set(au.devices.map((d) => d.label));
  const first = !au.enumerated;
  au.devices = list;
  au.enumerated = true;
  const prefs = auPrefs();
  const visible = auVisible();
  if (first) {
    // Devices around at the first look are not "new".
    const known = new Set(prefs.known);
    const add = visible.map((d) => d.label).filter((l) => !known.has(l));
    if (add.length) auSave({ known: [...prefs.known, ...add] });
    if (prefs.device && !auByLabel(prefs.device) && prefs.fallback) au.returnTo = prefs.device;
    await auApplySink();
    auAfterDeviceChange();
    return;
  }
  if (!fromChange) { await auApplySink(); auAfterDeviceChange(); return; }
  const added = visible.filter((d) => !before.has(d.label));
  const chosen = prefs.device;
  const chosenGone = chosen && before.has(chosen) && !auByLabel(chosen);
  if (au.returnTo && auByLabel(au.returnTo)) {
    const back = auByLabel(au.returnTo);
    au.returnTo = "";
    await auApplySink();
    const resumed = auResumeAfterReturn();
    auNotice({ kind: "info", title: `Đã quay về ${back.name}`, text: resumed ? "Phim phát tiếp." : "" , auto: 6000 });
  } else if (chosenGone) {
    await auHandleGone(chosen);
  } else if (added.length && prefs.follow) {
    await auSwitchTo(added[0], { connected: true });
  } else {
    await auApplySink();
  }
  auAfterDeviceChange();
}

function auAfterDeviceChange() {
  auSyncVolumeKeys();
  auPatchPop();
  auPatchChip();
  if (state.screen === "settings") render({ preserveScroll: true });
}

function auResumeAfterReturn() {
  if (!au.pausedByDisconnect) return false;
  au.pausedByDisconnect = false;
  const v = document.getElementById("mainPlayerVideo");
  if (v && v.paused && state.screen === "player") { v.play().catch(() => {}); return true; }
  return false;
}

async function auHandleGone(label) {
  const prefs = auPrefs();
  const c = auClassify(label, prefs.kinds[label]);
  const name = auDisplayName(label);
  const v = document.getElementById("mainPlayerVideo");
  const playing = Boolean(v && !v.paused && state.screen === "player");
  if (prefs.fallback) au.returnTo = label;
  else auSave({ device: "" });
  await auApplySink();
  const fallbackName = (auCurrentDevice() && auCurrentDevice().name) || "loa mặc định";
  if (playing && c.head && prefs.pause) {
    v.pause();
    au.pausedByDisconnect = true;
    auNotice({
      kind: "warn", title: `${name} đã ngắt · phim tạm dừng`,
      text: prefs.fallback ? "Bật lại tai nghe là tự phát tiếp qua tai nghe." : "",
      actions: [[`Phát qua ${fallbackName}`, "play-fallback", "secondary"]]
    });
  } else if (playing) {
    auNotice({ kind: "info", title: `${name} đã ngắt`, text: `Đang phát qua ${fallbackName}.`, auto: 6000 });
  }
}

async function auSwitchTo(dev, { connected = false } = {}) {
  const prefs = auPrefs();
  const prevDevice = prefs.device;
  const isNew = !prefs.known.includes(dev.label) && !(dev.label in prefs.profiles);
  const patch = { device: dev.label };
  if (isNew) patch.known = [...prefs.known, dev.label];
  auSave(patch);
  au.returnTo = "";
  await auApplySink();
  if (!connected || state.screen !== "player") return;
  au.undo = prevDevice;
  if (isNew && dev.unknown) {
    auNotice({ kind: "ask", device: dev.label, title: `Thiết bị mới: ${dev.name}`, text: "Chưa nhận ra đây là loại gì. Bạn chọn giúp, app sẽ nhớ:", kinds: true });
  } else if (isNew && !prefs.autoSuggest) {
    const p = AU_PROFILES[dev.suggested] || AU_PROFILES.flat;
    auNotice({
      kind: "ask", device: dev.label, title: `Thiết bị mới: ${dev.name}`,
      html: `App đề xuất hồ sơ <strong>${escapeHtml(p.name)}</strong>: ${escapeHtml(p.short.toLowerCase())}.`,
      actions: [["Dùng đề xuất", "use-suggested", "primary"], ["Chọn hồ sơ khác", "pick-profile", "secondary"]],
      autoSuggestBox: true
    });
  } else {
    const p = auProfile(auProfileIdFor(dev));
    const mode = AU_MODES.find((m) => m[0] === auModeFor(dev));
    const suggested = auProfileIdFor(dev) === dev.suggested;
    auNotice({
      kind: "ok", title: `Đã chuyển sang ${dev.name}`,
      text: `Hồ sơ ${p.name}${suggested ? " (đề xuất)" : ""} · chế độ ${mode ? mode[1] : "Gốc"}`,
      actions: [["Hoàn tác", "undo-switch", "secondary"], ["Đổi hồ sơ", "pick-profile", "ghost"]],
      auto: 9000
    });
  }
}

// ---------- notices over the player (solid colours: nothing over the video blurs or blends) ----------
let auNoticeTimer = null;
let auNoticeData = null;
function auNotice(data) {
  auNoticeData = data;
  let el = document.getElementById("auNotice");
  if (!el) {
    el = document.createElement("div");
    el.id = "auNotice";
    el.className = "au-notice";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.addEventListener("click", (event) => {
      const b = event.target.closest("[data-au-notice]");
      if (b) auNoticeAction(b.dataset.auNotice, b);
    });
  }
  const host = (typeof getFullscreenElement === "function" && getFullscreenElement()) || document.body;
  if (el.parentElement !== host) host.appendChild(el);
  const icon_ = data.kind === "warn" ? icon("warn", { size: 18 }) : data.kind === "ok" ? icon("check", { size: 18 }) : auSvg("box", 18);
  const kinds = data.kinds ? `<div class="au-seg" role="group" aria-label="Loại thiết bị">${AU_KINDS.map(([id, name]) => `<button type="button" class="au-seg-btn" data-au-notice="kind" data-kind="${id}">${escapeHtml(name)}</button>`).join("")}</div>` : "";
  el.className = `au-notice is-${data.kind || "info"}`;
  el.innerHTML = `
    <span class="au-notice-icon">${icon_}</span>
    <div class="au-notice-body">
      <strong>${escapeHtml(data.title || "")}</strong>
      ${data.html ? `<span>${data.html}</span>` : data.text ? `<span>${escapeHtml(data.text)}</span>` : ""}
      ${kinds}
      ${data.progress != null ? `<span class="au-notice-bar"><span style="width:${Math.min(100, data.progress)}%"></span></span>` : ""}
      ${data.actions && data.actions.length ? `<div class="au-notice-actions">${data.actions.map(([label, act, cls]) => `<button type="button" class="btn small ${cls || "secondary"}" data-au-notice="${act}">${escapeHtml(label)}</button>`).join("")}</div>` : ""}
      ${data.autoSuggestBox ? `<label class="au-notice-check"><input type="checkbox" data-au-notice="auto-suggest" ${auPrefs().autoSuggest ? "checked" : ""}> Lần sau tự dùng đề xuất, không hỏi</label>` : ""}
      ${data.skipBox ? `<label class="au-notice-check"><input type="checkbox" data-au-notice="skip-file"> Không hỏi lại với video này</label>` : ""}
    </div>
    <button type="button" class="icon-btn au-notice-x" data-au-notice="close" aria-label="Đóng">${icon("x", { size: 14 })}</button>`;
  el.classList.add("is-visible");
  if (auNoticeTimer) clearTimeout(auNoticeTimer);
  auNoticeTimer = data.auto ? setTimeout(auCloseNotice, data.auto) : null;
}

function auCloseNotice() {
  const el = document.getElementById("auNotice");
  if (el) el.classList.remove("is-visible");
  auNoticeData = null;
  if (auNoticeTimer) clearTimeout(auNoticeTimer);
  auNoticeTimer = null;
}

async function auNoticeAction(act, el) {
  const d = auNoticeData || {};
  const prefs = auPrefs();
  if (act === "close") return auCloseNotice();
  if (act === "auto-suggest") return auSave({ autoSuggest: el.checked });
  if (act === "skip-file") { if (d.file) auSave({ skipCheck: el.checked ? [...prefs.skipCheck, d.file] : prefs.skipCheck.filter((f) => f !== d.file) }); return undefined; }
  if (act === "play-fallback") {
    au.pausedByDisconnect = false;
    document.getElementById("mainPlayerVideo")?.play().catch(() => {});
    return auCloseNotice();
  }
  if (act === "undo-switch") {
    auSave({ device: au.undo || "" });
    await auApplySink();
    auPatchChip();
    return auCloseNotice();
  }
  if (act === "use-suggested") {
    if (d.device) auSave({ profiles: { ...prefs.profiles, [d.device]: (auByLabel(d.device) || {}).suggested || "flat" } });
    auApply();
    return auCloseNotice();
  }
  if (act === "pick-profile") {
    auCloseNotice();
    au.pop = true;
    au.popView = "profiles";
    showPlayerControls();
    auPatchPop();
    auPatchChip();
    return undefined;
  }
  if (act === "kind" && d.device) {
    const kind = el.dataset.kind;
    const k = AU_KINDS.find((x) => x[0] === kind);
    auSave({ kinds: { ...prefs.kinds, [d.device]: kind } }, { now: true });
    au.devices = await auEnumerate().catch(() => au.devices);
    auApply();
    auPatchChip();
    auNotice({ kind: "ok", title: `Đã nhớ: ${auDisplayName(d.device)} là ${k ? k[1].toLowerCase() : "thiết bị"}`, text: `Dùng hồ sơ ${AU_PROFILES[k ? k[2] : "flat"].name}.`, auto: 5000 });
    return undefined;
  }
  if (act === "add-track" && d.file) return auAddTrack(d.file);
  if (act === "open-system" && d.file) { desktop.openInSystemPlayer?.(d.file); return auCloseNotice(); }
  if (act === "cancel-track" && d.file) { desktop.audio?.cancelTrack({ path: d.file }); return undefined; }
  return undefined;
}

// ---------- Dolby / DTS on a local file ----------
function auDurationText(sec) {
  const s = Math.max(1, Math.round(Number(sec) || 0));
  return s < 90 ? `${s} giây` : `${Math.round(s / 60)} phút`;
}

function auNoticeDolby(file, info) {
  if (state.screen !== "player") return;
  const m = info.main;
  const mins = info.duration ? info.duration / 60 : 0;
  const cost = mins ? ` · ≈ ${auDurationText(Math.max(5, Math.round(info.duration / 40)))} · thêm ≈ ${Math.round((info.duration * (m.channels >= 6 ? 450 : 192)) / 8 / 1000)} MB` : "";
  auNotice({
    kind: "warn", file,
    title: `Video này có tiếng ${m.label}`,
    text: `Trình phát chưa phát được loại tiếng này nên hình chạy mà không có tiếng. Thêm một bản tiếng AAC${m.channels >= 6 ? " 5.1" : ""}, giữ nguyên hình và tiếng gốc${cost}.`,
    actions: [["Thêm bản tiếng", "add-track", "primary"], ["Mở bằng trình phát hệ thống", "open-system", "secondary"]],
    skipBox: true
  });
}

async function auAddTrack(file) {
  const api = desktop.audio;
  if (!api) return;
  const p = state.player;
  const onScreen = !p.vault && p.videoPath === file;
  const video = document.getElementById("mainPlayerVideo");
  const at = onScreen && video ? Number(video.currentTime) || 0 : 0;
  if (onScreen && video) {
    // The player holds the file open: let it go while ffmpeg replaces it (new token: its events are stale now).
    state.player.sourceToken += 1;
    try { video.pause(); } catch {}
    video.removeAttribute("src");
    try { video.load(); } catch {}
  }
  auNotice({ kind: "info", file, title: "Đang thêm bản tiếng AAC", text: "Giữ nguyên hình và tiếng gốc.", progress: 0, actions: [["Huỷ, giữ file như cũ", "cancel-track", "secondary"]] });
  const r = await api.addTrack({ path: file }).catch((error) => ({ ok: false, error: { message: error.message } }));
  if (r && r.ok) {
    auNotice({ kind: "ok", title: "Đã thêm bản tiếng AAC", text: "Video giờ có tiếng trong ViSUBLY; tiếng gốc vẫn giữ cho ampli, TV.", auto: 7000 });
  } else if (r && r.cancelled) {
    auNotice({ kind: "info", title: "Đã huỷ, file giữ như cũ", auto: 5000 });
  } else {
    auNotice({ kind: "warn", title: "Chưa thêm được bản tiếng", text: (r && r.error && r.error.message) || "Lỗi không rõ." });
  }
  if (onScreen && state.player.videoPath === file) {
    const newPath = (r && r.path) || file;
    state.player.videoPath = newPath;
    // Same path, new content: a fresh URL so the media cache does not serve the old bytes (file: ignores the query).
    state.player.videoUrl = `${localPathToFileUrl(newPath)}?v=${Date.now()}`;
    state.player.resumeAt = at;
    state.player.currentTime = at;
    state.player.mediaError = null;
    state.player.sourceToken += 1;
    render();
    requestAnimationFrame(() => document.getElementById("mainPlayerVideo")?.play().catch(() => {}));
  }
}

function auOnFixProgress(ev) {
  if (!ev || !ev.path) return;
  au.fix[String(ev.path).toLowerCase()] = ev;
  const d = auNoticeData;
  if (d && d.file && d.file.toLowerCase() === String(ev.path).toLowerCase() && ev.state === "running") {
    const bar = document.querySelector("#auNotice .au-notice-bar > span");
    if (bar) bar.style.width = `${Math.min(100, ev.percent || 0)}%`;
    const text = document.querySelector("#auNotice .au-notice-body > span");
    if (text) text.textContent = `${Math.floor(ev.percent || 0)} %${ev.etaSec != null ? ` · còn ≈ ${ev.etaSec} giây` : ""} · giữ nguyên hình và tiếng gốc.`;
  }
}

// ---------- player chip + popover ----------
function audioPopOpen() {
  return au.pop;
}

function renderAudioChip(m) {
  if (!m || !m.hasVideo) return "";
  return `<span class="au-chip-host">${auChipHtml()}</span>`;
}

function auChipHtml() {
  const dev = auCurrentDevice();
  const mode = AU_MODES.find((x) => x[0] === auModeFor(dev)) || AU_MODES[0];
  return `<button type="button" class="au-chip ${au.pop ? "is-open" : ""}" data-audio="toggle" aria-expanded="${au.pop}" aria-haspopup="dialog" title="Âm thanh: loa, hồ sơ, chế độ nghe">
    ${auSvg(dev ? dev.icon : "box", 16)}<span class="au-chip-dev">${escapeHtml(dev ? dev.short : "Loa")}</span><span class="au-chip-dot" style="background:${mode[3]}"></span><span class="au-chip-mode">${escapeHtml(mode[1])}</span>
  </button>`;
}

function renderAudioPop() {
  return `<div class="au-pop-host">${au.pop ? auPopHtml() : ""}</div>`;
}

function auPopHtml() {
  const prefs = auPrefs();
  const dev = auCurrentDevice();
  const pid = auProfileIdFor(dev);
  const p = auProfile(pid);
  const suggested = dev ? dev.suggested : "";
  const mode = auModeFor(dev);
  const modeRow = AU_MODES.find((x) => x[0] === mode) || AU_MODES[0];
  const head = Boolean(dev && dev.head);
  const hidden = au.devices.filter((d) => d.hidden);
  const sw = (key, label, hint) => `
    <div class="au-sw"><span><strong>${label}</strong><small>${hint}</small></span>
      <button type="button" class="switch ${prefs[key] ? "is-on" : ""}" role="switch" aria-checked="${prefs[key]}" aria-label="${escapeAttr(label)}" data-audio="flip" data-key="${key}"><span class="switch-knob"></span></button></div>`;
  if (au.popView === "profiles") {
    const all = [...AU_ORDER, ...prefs.custom.map((c) => c.id)];
    return `<section class="au-pop is-narrow" role="dialog" aria-label="Hồ sơ cho ${escapeAttr(dev ? dev.name : "thiết bị")}">
      <div class="au-pop-head"><button type="button" class="icon-btn" data-audio="back" aria-label="Quay lại">${icon("arrowL", { size: 16 })}</button><strong>Hồ sơ cho ${escapeHtml(dev ? dev.name : "thiết bị")}</strong></div>
      <div class="au-list">${all.map((id) => {
        const q = auProfile(id);
        return `<button type="button" class="au-row ${id === pid ? "is-on" : ""}" data-audio="profile" data-id="${escapeAttr(id)}" aria-pressed="${id === pid}">
          <span class="au-row-text"><strong>${escapeHtml(q.name)}${id === suggested ? '<span class="au-badge">Đề xuất</span>' : ""}</strong><small>${escapeHtml(q.short)}</small></span>${id === pid ? icon("check", { size: 16 }) : ""}</button>`;
      }).join("")}</div>
      <button type="button" class="text-link au-pop-link" data-audio="open-settings">Tự tạo hoặc chỉnh hồ sơ trong Cài đặt</button>
    </section>`;
  }
  const info = au.probe && au.probe.info && au.probe.info.main;
  let source = "";
  if (info && !info.playable) source = `Tiếng của video: <strong>${escapeHtml(info.label)}</strong> → trình phát chưa phát được. <button type="button" class="text-link" data-audio="add-track">Thêm bản tiếng</button>`;
  else if (au.channels >= 6) source = `Tiếng của video: <strong>${escapeHtml(info ? info.label : "")} 5.1</strong> → ${auEffective().surround ? "vòm ảo cho tai nghe, giữ kênh trầm." : "gộp 2 kênh, giữ kênh trầm, đẩy kênh thoại."}`;
  else source = `Tiếng của video: <strong>${escapeHtml(info ? `${info.label} ${info.layout || ""}` : "2 kênh")}</strong>.`;
  return `<section class="au-pop" role="dialog" aria-label="Âm thanh">
    <div class="au-pop-head"><strong>Âm thanh</strong><button type="button" class="text-link" data-audio="open-settings">Cài đặt âm thanh</button></div>
    <div class="au-pop-cols">
      <div class="au-col">
        <span class="au-sub">Phát ra</span>
        <div class="au-list">${auVisible().map((d) => {
          const on = dev && d.label === dev.label;
          return `<button type="button" class="au-row ${on ? "is-on" : ""}" role="menuitemradio" aria-checked="${Boolean(on)}" data-audio="device" data-label="${escapeAttr(d.label)}">
            <span class="au-row-icon">${auSvg(d.icon, 18)}</span><span class="au-row-text"><strong>${escapeHtml(d.name)}${d.isDefault ? '<span class="au-badge is-muted">Mặc định</span>' : ""}</strong><small>${escapeHtml(d.kindText)}</small></span>${on ? icon("check", { size: 16 }) : ""}</button>`;
        }).join("") || `<span class="muted up-small">Không thấy thiết bị phát nào.</span>`}</div>
        ${hidden.length ? `<p class="au-hidden">Đã ẩn ${hidden.length} mục: ${escapeHtml(hidden.map((d) => d.name + (d.hideReason === "Hands-Free" ? " Hands-Free (chế độ gọi điện, tiếng mono rè)" : "")).join(", "))}.</p>` : ""}
      </div>
      <div class="au-col">
        <span class="au-sub">Hồ sơ thiết bị</span>
        <button type="button" class="au-prof" data-audio="profiles">
          <span class="au-row-text"><strong>${escapeHtml(p.name)}${pid === suggested ? '<span class="au-badge">Đề xuất</span>' : ""}</strong><small>${pid === suggested ? "Tự nhận theo tên thiết bị" : `Bạn đã chọn tay${suggested ? ` · đề xuất là ${escapeHtml((AU_PROFILES[suggested] || AU_PROFILES.flat).name)}` : ""}`}</small><small class="au-prof-desc">${escapeHtml(p.desc)}</small></span>
          ${icon("chevronRight", { size: 16 })}
        </button>
        <span class="au-sub">Chế độ nghe</span>
        <div class="au-seg" role="radiogroup" aria-label="Chế độ nghe">${AU_MODES.map(([id, name]) => `<button type="button" class="au-seg-btn ${id === mode ? "is-on" : ""}" role="radio" aria-checked="${id === mode}" data-audio="mode" data-id="${id}">${name}</button>`).join("")}</div>
        <p class="au-mode-desc">${escapeHtml(modeRow[2])}</p>
        ${sw("boost", "Tăng âm lượng tới 200%", "Cho video thu nhỏ tiếng. Có chặn đỉnh nên không rè.")}
        ${head ? sw("surround", "Vòm ảo cho tai nghe", "Phim 5.1 nghe như có loa xung quanh.") : ""}
        ${sw("level", "Cân bằng âm lượng giữa các video", "Video nào cũng to như nhau. App đo một lần, chạy nền.")}
        <p class="au-source">${source}</p>
      </div>
    </div>
  </section>`;
}

function auPatchPop() {
  const host = document.querySelector(".au-pop-host");
  if (host) host.innerHTML = au.pop ? auPopHtml() : "";
}

function auPatchChip() {
  const host = document.querySelector(".au-chip-host");
  if (host) host.innerHTML = auChipHtml();
}

async function handleAudioAction(act, el) {
  const prefs = auPrefs();
  const dev = auCurrentDevice();
  switch (act) {
    case "toggle":
      au.pop = !au.pop;
      au.popView = "main";
      if (au.pop) auRefresh(false);
      break;
    case "back":
      au.popView = "main";
      break;
    case "profiles":
      au.popView = "profiles";
      break;
    case "device": {
      const d = auByLabel(el.dataset.label);
      if (d) {
        const patch = { device: d.isDefault ? "" : d.label };
        if (!prefs.known.includes(d.label)) patch.known = [...prefs.known, d.label];
        auSave(patch);
        au.returnTo = "";
        await auApplySink();
      }
      break;
    }
    case "profile":
      if (dev) auSave({ profiles: { ...prefs.profiles, [dev.label]: el.dataset.id } });
      au.popView = "main";
      auApply();
      break;
    case "mode":
      if (dev) auSave({ modes: { ...prefs.modes, [dev.label]: el.dataset.id } });
      else auSave({ defaultMode: el.dataset.id });
      auApply();
      break;
    case "flip": {
      const key = el.dataset.key;
      auSave({ [key]: !prefs[key] });
      if (key === "boost") {
        if (prefs.boost && state.player.volume > 1) setMainPlayerVolume(1);
        updatePlayerUi();
      }
      if (key === "level" && !prefs.level) { au.level = { db: 0, fixed: null, avg: null }; au.sourceKey = ""; const v = document.getElementById("mainPlayerVideo"); if (v) audioAttach(v); }
      auApply();
      break;
    }
    case "open-settings":
      au.pop = false;
      au.editLabel = dev ? dev.label : "";
      openSettingsGroup("audio");
      return;
    case "add-track":
      au.pop = false;
      if (state.player.videoPath) auAddTrack(state.player.videoPath);
      break;
    default:
      break;
  }
  auPatchPop();
  auPatchChip();
  if (au.pop) showPlayerControls();
}

// ---------- Cài đặt › Âm thanh ----------
function audioSettingsGroup() {
  const prefs = auPrefs();
  const dev = auCurrentDevice();
  const mode = AU_MODES.find((m) => m[0] === prefs.defaultMode) || AU_MODES[1];
  return {
    title: "Âm thanh",
    summary: [dev ? `Phát ra ${dev.name}` : "Loa mặc định của Windows", `hồ sơ ${auProfile(auProfileIdFor(dev)).name}`, `chế độ ${mode[1]}`].join(" · "),
    body: renderAudioSettingsBody
  };
}

function renderAudioSettingsBody() {
  const prefs = auPrefs();
  if (!au.enumerated) auRefresh(false);
  const current = auCurrentDevice();
  const visible = auVisible();
  // Devices used before that are not connected now still show, so their profile can be set.
  const offline = prefs.known.filter((l) => !auByLabel(l) && !auHideReason(l)).slice(-6).map((label) => {
    const c = auClassify(label, prefs.kinds[label]);
    const name = auDisplayName(label);
    return { id: "", label, name, icon: c.icon, head: c.head, suggested: c.profile || "", offline: true, kindText: auKindText(c, name) };
  });
  const cards = [...visible, ...offline];
  if (!au.editLabel || !cards.some((d) => d.label === au.editLabel)) au.editLabel = current ? current.label : cards[0] ? cards[0].label : "";
  const edit = cards.find((d) => d.label === au.editLabel) || null;
  const hidden = au.devices.filter((d) => d.hidden);
  const sw = (key, label, hint) => `
    <div class="setting-row"><div class="setting-text"><span class="setting-label">${label}</span><span class="setting-hint">${hint}</span></div>
      <button type="button" class="switch ${prefs[key] ? "is-on" : ""}" role="switch" aria-checked="${prefs[key]}" aria-label="${escapeAttr(label)}" data-audio-set="flip" data-key="${key}"><span class="switch-knob"></span></button></div>`;
  const cardHtml = (d) => {
    const pid = auProfileIdFor(d);
    const on = edit && d.label === edit.label;
    const playing = current && d.label === current.label;
    const state_ = d.offline ? "chưa kết nối" : playing ? "đang phát" : d.isDefault ? "loa mặc định của Windows" : "sẵn sàng";
    return `<button type="button" class="au-card ${on ? "is-on" : ""}" data-audio-set="edit" data-label="${escapeAttr(d.label)}" aria-pressed="${Boolean(on)}">
      <span class="au-card-top">${auSvg(d.icon, 20)}<span class="au-card-name"><strong>${escapeHtml(d.name)}</strong><small><span class="au-card-dot ${playing ? "is-play" : d.offline ? "is-off" : ""}"></span>${escapeHtml(d.kindText ? `${d.kindText} · ${state_}` : state_)}</small></span></span>
      <span class="au-card-prof">Hồ sơ <strong>${escapeHtml(auProfile(pid).name)}</strong><span class="au-badge ${pid === d.suggested ? "" : "is-muted"}">${pid === d.suggested ? "Đề xuất" : "Chọn tay"}</span></span>
    </button>`;
  };
  let right = `<p class="setting-hint">Chưa thấy thiết bị phát nào.</p>`;
  if (edit) {
    const pid = auProfileIdFor(edit);
    const p = auProfile(pid);
    const chips = [...AU_ORDER, ...prefs.custom.map((c) => c.id)].map((id) => `<button type="button" class="au-pchip ${id === pid ? "is-on" : ""}" data-audio-set="profile" data-id="${escapeAttr(id)}" aria-pressed="${id === pid}">${id === edit.suggested ? '<span class="au-pchip-dot" aria-label="đề xuất"></span>' : ""}${escapeHtml(auProfile(id).name)}</button>`).join("");
    const bands = p.eq.map((g, i) => `<label class="au-band"><span class="au-band-val ${g > 0 ? "is-up" : g < 0 ? "is-down" : ""}">${g > 0 ? "+" : ""}${g}</span><input type="range" min="-12" max="12" step="1" value="${g}" data-audio-eq="${i}" aria-label="${AU_HZ_TEXT[i]} Hz"><span class="au-band-hz mono">${AU_HZ_TEXT[i]}</span></label>`).join("");
    const sel = (field, options, value) => `<select class="input au-select" data-audio-tone="${field}">${options.map(([v, t]) => `<option value="${v}" ${String(v) === String(value) ? "selected" : ""}>${t}</option>`).join("")}</select>`;
    right = `
      <div class="sg-sub">Hồ sơ cho ${escapeHtml(edit.name)}</div>
      <div class="au-pchips">${chips}</div>
      <p class="setting-hint">${pid === edit.suggested ? "Đề xuất · " : ""}Tự nhận: ${escapeHtml(p.rule)}. Chấm xanh = hồ sơ app đề xuất cho thiết bị này.</p>
      <div class="setting-stack"><span class="setting-label">Âm sắc <span class="muted">dB · ±12</span></span><div class="au-eq">${bands}</div></div>
      <div class="setting-row"><div class="setting-text"><span class="setting-label">Cắt tiếng trầm dưới</span><span class="setting-hint">Bỏ vùng trầm loa không phát nổi để khỏi rè, ù.</span></div>${sel("lowCut", AU_LOWCUTS, p.lowCut)}</div>
      <div class="setting-row"><div class="setting-text"><span class="setting-label">Tăng thoại</span><span class="setting-hint">Đẩy vùng giọng nói (kênh giữa của phim 5.1).</span></div>${sel("voice", [0, 1, 2, 3, 4, 5, 6].map((v) => [v, v ? `+${v} dB` : "0 dB"]), p.voice)}</div>
      <div class="setting-row"><div class="setting-text"><span class="setting-label">Vòm ảo</span><span class="setting-hint">Chỉ cho tai nghe: phim 5.1 nghe như có loa xung quanh.</span></div>${sel("surround", [[1, "Bật"], [0, "Tắt"]], p.surround ? 1 : 0)}</div>
      <div class="setting-row"><div class="setting-text"><span class="setting-label">Nén dải động</span><span class="setting-hint">Thu hẹp chênh lệch tiếng to, tiếng nhỏ.</span></div>${sel("comp", AU_COMPS, p.comp)}</div>
      <div class="setting-row au-tone-actions">
        ${au.saveAs ? `<span class="au-saveas"><input id="auSaveAsName" class="input" type="text" maxlength="60" placeholder="Tên hồ sơ mới" value="${escapeAttr(`${edit.name} của tôi`)}"><button type="button" class="btn primary small" data-audio-set="save-as-ok">Lưu</button><button type="button" class="btn ghost small" data-audio-set="save-as-cancel">Huỷ</button></span>`
          : `<button type="button" class="btn secondary small" data-audio-set="save-as">Lưu thành hồ sơ mới…</button>`}
        ${p.edited ? `<button type="button" class="btn ghost small" data-audio-set="reset">Khôi phục mặc định</button>` : ""}
        ${p.custom ? `<button type="button" class="btn ghost small" data-audio-set="delete-custom">Xoá hồ sơ này</button>` : ""}
      </div>`;
  }
  return `
    <p class="setting-hint au-intro">Chọn loa cho riêng ViSUBLY, không đổi loa của cả máy. Mỗi thiết bị có một hồ sơ chỉnh tiếng; app tự đề xuất theo tên thiết bị, bạn đổi được bất cứ lúc nào.</p>
    <div class="vault-settings-grid au-settings-grid">
      <div class="vault-settings-col">
        <div class="sg-sub">Thiết bị phát <span class="muted au-sub-hint">Bấm để chỉnh hồ sơ bên phải</span></div>
        <div class="au-cards">${cards.map(cardHtml).join("") || `<span class="setting-hint">Không thấy thiết bị phát nào.</span>`}</div>
        ${hidden.length ? `<p class="setting-hint">Đang ẩn: ${escapeHtml(hidden.map((d) => (d.hideReason === "Hands-Free" ? `${d.name} Hands-Free (chế độ gọi điện của tai nghe: tiếng mono, rất rè)` : d.name)).join(", "))}.</p>` : ""}
        <div class="sg-sub">Khi cắm, rút thiết bị</div>
        ${sw("follow", "Tự chuyển sang thiết bị vừa kết nối", "Bật tai nghe là tiếng sang tai nghe, kèm thông báo nhỏ và nút Hoàn tác.")}
        ${sw("fallback", "Thiết bị ngắt thì về loa mặc định", "Kết nối lại là tự quay về thiết bị cũ.")}
        ${sw("pause", "Tạm dừng khi tai nghe ngắt", "Như điện thoại: tháo tai nghe thì phim dừng, không phát ra loa ngoài.")}
        ${sw("virtual", "Hiện thiết bị ảo và chế độ Hands-Free", "Steam Streaming, Communications, chế độ gọi điện của tai nghe.")}
        <div class="setting-row"><div class="setting-text"><span class="setting-label">Âm lượng từng ứng dụng</span><span class="setting-hint">Chỉnh hoặc đổi loa cho app khác ở Windows.</span></div><button type="button" class="btn secondary small" data-audio-set="mixer">Mở Volume mixer của Windows</button></div>
        <div class="sg-sub">Chế độ nghe mặc định</div>
        <div class="setting-stack"><div class="segmented is-fit au-modes" role="radiogroup" aria-label="Chế độ nghe mặc định">${AU_MODES.map(([id, name]) => `<button type="button" class="seg-btn ${id === prefs.defaultMode ? "is-on" : ""}" role="radio" aria-checked="${id === prefs.defaultMode}" data-audio-set="default-mode" data-id="${id}">${name}</button>`).join("")}</div>
          <span class="setting-hint">Đổi nhanh khi đang xem bằng nút Âm thanh trên thanh phát. App nhớ chế độ riêng cho từng thiết bị.</span></div>
        <div class="sg-sub">Tiếng Dolby, DTS</div>
        <p class="setting-hint">Trình phát chưa phát được các loại tiếng này. Cách sửa: thêm một bản tiếng AAC 5.1, giữ nguyên hình và tiếng gốc.</p>
        ${sw("autoAdd", "Tự bật “Thêm bản tiếng” khi video cần", "Hộp tải bật sẵn ô này kèm nhãn Đề xuất và lý do; bạn tắt được từng lần. Tắt công tắc này thì ô vẫn hiện nhưng để trống.")}
        ${sw("checkOpen", "Kiểm loại tiếng khi mở video có sẵn", "Video có tiếng Dolby, DTS sẽ hiện thông báo kèm nút Thêm bản tiếng. App không tự sửa file có sẵn của bạn.")}
      </div>
      <div class="vault-settings-col">${right}</div>
    </div>`;
}

function auToneOf(label) {
  const d = auByLabel(label) || { label, suggested: auClassify(label, auPrefs().kinds[label]).profile || "" };
  const pid = auProfileIdFor(d);
  const p = auProfile(pid);
  return { pid, tone: { eq: p.eq.slice(), lowCut: p.lowCut, voice: p.voice, surround: p.surround, comp: p.comp }, p };
}

function auSaveTone(pid, tone, { now = false } = {}) {
  const prefs = auPrefs();
  if (prefs.custom.some((c) => c.id === pid)) auSave({ custom: prefs.custom.map((c) => (c.id === pid ? { ...c, ...tone } : c)) }, { now });
  else auSave({ edits: { ...prefs.edits, [pid]: tone } }, { now });
  auApply();
}

async function handleAudioSetting(act, el) {
  const prefs = auPrefs();
  switch (act) {
    case "flip": {
      const key = el.dataset.key;
      auSave({ [key]: !prefs[key] }, { now: true });
      if (key === "virtual") au.devices = await auEnumerate().catch(() => au.devices);
      if (key === "boost") updatePlayerUi();
      await auApplySink();
      break;
    }
    case "edit":
      au.editLabel = el.dataset.label;
      au.saveAs = false;
      break;
    case "profile":
      if (au.editLabel) auSave({ profiles: { ...prefs.profiles, [au.editLabel]: el.dataset.id } }, { now: true });
      auApply();
      break;
    case "default-mode":
      auSave({ defaultMode: el.dataset.id }, { now: true });
      auApply();
      break;
    case "mixer":
      desktop.audio?.openMixer();
      return;
    case "save-as":
      au.saveAs = true;
      render({ preserveScroll: true });
      requestAnimationFrame(() => { const i = document.getElementById("auSaveAsName"); if (i) { i.focus(); i.select(); } });
      return;
    case "save-as-cancel":
      au.saveAs = false;
      break;
    case "save-as-ok": {
      const name = (document.getElementById("auSaveAsName")?.value || "").trim() || "Hồ sơ của tôi";
      const { tone } = auToneOf(au.editLabel);
      const id = `c-${Math.random().toString(36).slice(2, 10)}`;
      auSave({ custom: [...prefs.custom, { id, name, ...tone }], profiles: au.editLabel ? { ...prefs.profiles, [au.editLabel]: id } : prefs.profiles }, { now: true });
      au.saveAs = false;
      auApply();
      showToast(`Đã lưu hồ sơ “${name}”`);
      break;
    }
    case "reset": {
      const { pid } = auToneOf(au.editLabel);
      const edits = { ...prefs.edits };
      delete edits[pid];
      auSave({ edits }, { now: true });
      auApply();
      break;
    }
    case "delete-custom": {
      const { pid } = auToneOf(au.editLabel);
      const profiles = { ...prefs.profiles };
      for (const k of Object.keys(profiles)) if (profiles[k] === pid) delete profiles[k];
      const edits = { ...prefs.edits };
      delete edits[pid];
      auSave({ custom: prefs.custom.filter((c) => c.id !== pid), profiles, edits }, { now: true });
      auApply();
      break;
    }
    default:
      return;
  }
  render({ preserveScroll: true });
}

// ---------- "Tải video này?": the "Thêm bản tiếng" row ----------
function audioCaptureCase(capture) {
  if (!capture) return null;
  const variants = Array.isArray(capture.variants) ? capture.variants : [];
  const picked = variants.find((v) => variantKey(v) === state.capture.quality) || variants[0];
  if (picked && picked.audio) return { id: "only", label: picked.audio.label };
  if (!variants.length && /^(mp4|mkv|webm|direct|file)$/i.test(String(capture.type || ""))) return { id: "link" };
  return null;
}

function audioCaptureValue(capture) {
  const v = au.capture[capture.captureId];
  return typeof v === "boolean" ? v : auPrefs().autoAdd !== false;
}

function renderAudioCaptureRow(capture, toVault) {
  const c = audioCaptureCase(capture);
  if (!c) return "";
  if (toVault) return `<p class="au-cap-vault">${icon("check", { size: 14 })}Kho riêng tự đổi tiếng sang AAC khi chuyển vào, không cần chọn.</p>`;
  const on = audioCaptureValue(capture);
  const dur = captureDuration(capture);
  const cost = dur ? `≈ ${auDurationText(Math.max(5, Math.round(dur / 40)))} sau khi tải · +≈ ${Math.round((dur * 450) / 8 / 1000)} MB` : "≈ 3 phút sau khi tải · +≈ 400 MB với phim 2 giờ";
  const text = c.id === "only"
    ? { label: "Thêm bản tiếng app phát được (AAC 5.1)", why: `video chỉ có tiếng ${c.label}, trình phát của ViSUBLY chưa phát được. Tiếng gốc vẫn giữ cho ampli, TV.`, cost, off: "Đã tắt: xem trong ViSUBLY sẽ không có tiếng (VLC, TV vẫn nghe được)." }
    : { label: "Tự thêm bản tiếng nếu video cần", why: "link tải thẳng chỉ biết loại tiếng sau khi tải xong. Nếu là Dolby/DTS, app thêm bản AAC 5.1; tiếng thường thì không làm gì.", cost: "Chỉ chạy khi cần · ≈ 3 phút và +≈ 400 MB với phim 2 giờ", off: "Đã tắt: nếu video có tiếng Dolby/DTS, dòng Tải xuống sẽ có nút Thêm bản tiếng." };
  return `
    <label class="au-cap ${on ? "is-on" : ""}">
      <input type="checkbox" data-audio-capture="${escapeAttr(capture.captureId)}" ${on ? "checked" : ""} ${state.capture.busy ? "disabled" : ""}>
      <span class="au-cap-text">
        <strong>${escapeHtml(text.label)} <span class="au-badge">Đề xuất</span></strong>
        ${on ? `<small><b>Vì sao:</b> ${escapeHtml(text.why)}</small><small class="muted">${escapeHtml(text.cost)}</small>` : `<small class="muted">${escapeHtml(text.off)}</small>`}
      </span>
    </label>`;
}

/** Value sent with capture:confirm (null = no row shown: main decides from Cài đặt). */
function audioCapturePayload(capture) {
  return audioCaptureCase(capture) ? audioCaptureValue(capture) : null;
}

// ---------- "Tải xuống" rows ----------
function audioDownloadStatus(item) {
  const f = item && item.audioFix;
  if (!f || item.status !== "done") return null;
  if (f.state === "running") return { text: `Tiếng ${f.label} → đang thêm bản tiếng AAC${f.auto ? " (bật sẵn theo đề xuất)" : ""} · ${Math.floor(f.percent || 0)} %${f.etaSec != null ? ` · còn ≈ ${f.etaSec} giây` : ""}`, cls: "is-warn", running: true };
  if (f.state === "needed") return { text: `Tiếng ${f.label}: app chưa phát được${item.addAudio === false ? " (bạn đã tắt ô khi tải)" : ""}`, cls: "is-warn", needed: true };
  if (f.state === "failed") return { text: `Chưa thêm được bản tiếng AAC: ${f.error || "lỗi không rõ"}`, cls: "is-danger", needed: true };
  if (f.state === "done") return { text: `Đã thêm bản tiếng AAC (giữ tiếng ${f.label} gốc)`, cls: "is-ok" };
  return null;
}

function renderAudioDownloadLine(item) {
  const s = audioDownloadStatus(item);
  if (!s) return "";
  const btn_ = s.running
    ? `<button type="button" class="btn ghost small" data-audio-dl="cancel" data-id="${escapeAttr(item.id)}">Huỷ, giữ file như cũ</button>`
    : s.needed ? `<button type="button" class="btn secondary small" data-audio-dl="add" data-id="${escapeAttr(item.id)}">Thêm bản tiếng</button>` : "";
  return `<div class="au-dl ${s.cls}">${s.running ? `<span class="au-dl-bar"><span style="width:${Math.min(100, item.audioFix.percent || 0)}%"></span></span>` : ""}<span>${escapeHtml(s.text)}</span>${btn_}</div>`;
}

// ---------- wiring ----------
document.addEventListener("click", (event) => {
  const a = event.target.closest("[data-audio]");
  if (a) { event.preventDefault(); event.stopPropagation(); handleAudioAction(a.dataset.audio, a); return; }
  const s = event.target.closest("[data-audio-set]");
  if (s) { event.preventDefault(); handleAudioSetting(s.dataset.audioSet, s); return; }
  const d = event.target.closest("[data-audio-dl]");
  if (d) {
    event.preventDefault();
    const id = d.dataset.id;
    if (d.dataset.audioDl === "add") desktop.audio?.addTrack({ downloadId: id });
    else desktop.audio?.cancelTrack({ downloadId: id });
  }
}, true);

document.addEventListener("change", (event) => {
  const t = event.target;
  if (t.matches && t.matches("[data-audio-capture]")) {
    au.capture[t.dataset.audioCapture] = t.checked;
    render();
    return;
  }
  if (t.matches && t.matches("[data-audio-tone]")) {
    const { pid, tone } = auToneOf(au.editLabel);
    const f = t.dataset.audioTone;
    tone[f] = f === "surround" ? t.value === "1" : Number(t.value);
    auSaveTone(pid, tone, { now: true });
    render({ preserveScroll: true });
  }
  if (t.matches && t.matches("[data-audio-eq]")) {
    render({ preserveScroll: true });
  }
}, true);

document.addEventListener("input", (event) => {
  const t = event.target;
  if (t.matches && t.matches("[data-audio-eq]")) {
    const { pid, tone } = auToneOf(au.editLabel);
    tone.eq[Number(t.dataset.audioEq)] = Number(t.value);
    auSaveTone(pid, tone);
    const val = t.parentElement.querySelector(".au-band-val");
    const g = Number(t.value);
    if (val) { val.textContent = `${g > 0 ? "+" : ""}${g}`; val.className = `au-band-val ${g > 0 ? "is-up" : g < 0 ? "is-down" : ""}`; }
  }
}, true);

// Click outside / Escape closes the popover.
document.addEventListener("pointerdown", (event) => {
  if (!au.pop) return;
  if (event.target.closest(".au-pop, .au-chip, #auNotice")) return;
  au.pop = false;
  auPatchPop();
  auPatchChip();
}, true);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && au.pop) {
    event.preventDefault();
    event.stopPropagation();
    au.pop = false;
    auPatchPop();
    auPatchChip();
  }
}, true);

if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener("devicechange", () => {
    // Windows sends several events per plug; look once things settle.
    clearTimeout(au.changeTimer);
    au.changeTimer = setTimeout(() => auRefresh(true), 700);
  });
}
if (desktop.audio && desktop.audio.onFixProgress) desktop.audio.onFixProgress(auOnFixProgress);

// ---------- keyboard volume keys / knob ----------
// The volume keys turn the Windows default device up or down. While ViSUBLY plays to another one (say the
// WH-1000XM4 while Windows still points at the desk speakers), they would change a speaker nobody hears, so main
// takes them for that time and they move the player's volume instead (2 % a step, like Windows). Paused, ended,
// or playing to the default device: the keys go back to Windows.
function auVolumeKeysWanted() {
  const v = document.getElementById("mainPlayerVideo");
  if (!v || !v.isConnected || v.paused || v.ended) return false;
  if (!au.sinkLabel) return false; // Windows default: its own keys already reach what plays
  const dev = auByLabel(au.sinkLabel);
  return Boolean(dev && !dev.isDefault);
}

function auSyncVolumeKeys() {
  const want = auVolumeKeysWanted();
  if (want === Boolean(au.volumeKeys)) return;
  au.volumeKeys = want;
  if (desktop.audio && desktop.audio.volumeKeys) desktop.audio.volumeKeys(want).catch(() => {});
}

function auOnVolumeKey(key) {
  if (!document.getElementById("mainPlayerVideo")) return;
  if (key === "mute") toggleMainMute();
  else adjustMainPlayerVolume(key === "up" ? 0.02 : -0.02);
  if (typeof showPlayerControls === "function") showPlayerControls();
}

// Media events do not bubble: listen in the capture phase for the main player's play / pause / end.
for (const type of ["play", "playing", "pause", "ended", "emptied"]) {
  document.addEventListener(type, (event) => {
    if (event.target && event.target.id === "mainPlayerVideo") auSyncVolumeKeys();
  }, true);
}
if (desktop.audio && desktop.audio.onVolumeKey) desktop.audio.onVolumeKey(auOnVolumeKey);
setTimeout(() => auRefresh(false), 1200);
