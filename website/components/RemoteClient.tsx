'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Dict } from '@/content/dict';
import {
  AUTO_KEY, DEFAULT_KEY, DOC_ALLOW, DOC_SANDBOX, DOC_STORE_KEY, LEGACY_STORE_KEY, NODOC_KEY, NOFRAME_KEY, STORE_KEY, docWithStore, fallbackUrl, frameBlockMark, frameBlocked,
  frameUrl, parseLink, parseManual, parseScan, pruneExpired, readDocStore, siteMode, writeDocStore,
  relativeTime, sanitizePcs, secureOrigin, shouldAutoOpen, touchPc, untilText, upsertPc, upsertSecure,
  type SavedPc, type SecureLink,
} from '@/lib/remote-core.mjs';
import { Icon } from './Icons';

type T = Dict['remote'];
type Lang = 'vi' | 'en';
type Scan = 'off' | 'starting' | 'on';
// Chromium's install prompt (Android); iOS Safari has none, so the page shows the Share › Add to Home Screen steps.
type InstallPrompt = Event & { prompt: () => Promise<void>; userChoice?: Promise<unknown> };
// What covers the page while a PC opens: the framed Remote, or one of the states drawn in the design (5b).
// Why the page left for another address (small line under the card, for diagnosing a phone from a screenshot).
type Why = { code: 'timeout' | 'network' | 'status' | 'frame'; n?: number };
type View =
  | { kind: 'connecting'; name: string }
  // doc: site mode, the PC's Remote page run here in a sandboxed srcdoc frame (src is then unused).
  | { kind: 'frame'; pc: SavedPc; src: string; origin: string; ready: boolean; doc?: string }
  // secure: the PC's own HTTPS address (the frame stayed empty); otherwise its plain http address.
  | { kind: 'fallback'; name: string; url: string; addr: string; left: number; secure?: boolean; why?: Why }
  | { kind: 'expired'; name: string }
  | { kind: 'qrUsed' }
  | { kind: 'unreachable'; name: string; retry: SavedPc | null };
type Answer = { status: number; data: Record<string, unknown> | null };

const AUTO_SECONDS = 2;
const FALLBACK_SECONDS = 2;
const CHECK_MS = 3000; // saved PC: no HTTPS answer in 3 s → plain http
const CLAIM_MS = 6000; // first scan: a new name and connection may take a little longer
const READY_MS = 6000; // the framed Remote says "ready" once its script runs (well under a second on Wi-Fi)
const LOADED_GRACE_MS = 2000; // the frame finished loading without "ready": an empty frame (Safari, iOS 27)

const fmt = (s: string, v: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k]) : m));
const fill = (s: string, name: string) => fmt(s, { name });
const DEVICE_TOKEN = /^[0-9a-f]{64}$/i;
const errWhy = (e: unknown, ms: number): Why =>
  e && typeof e === 'object' && (e as { name?: string }).name === 'AbortError' ? { code: 'timeout', n: Math.round(ms / 1000) } : { code: 'network' };

function load(): SavedPc[] {
  try {
    let raw = localStorage.getItem(STORE_KEY);
    if (raw === null) raw = localStorage.getItem(LEGACY_STORE_KEY);
    return pruneExpired(sanitizePcs(JSON.parse(raw || '[]')));
  } catch { return []; }
}
function store(list: SavedPc[]) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(list)); } catch { /* storage blocked: the list lasts for this visit only */ }
}

/** POST to a PC's HTTPS address. Throws when it does not answer in time (or at all). */
async function postJson(url: string, body: unknown, ms: number): Promise<Answer> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      signal: ctl.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
    });
    let data: Record<string, unknown> | null = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

const Lock = ({ size = 14 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7.5a4 4 0 0 1 8 0V11" /></svg>
);
const Monitor = ({ size = 32 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></svg>
);
const ScanIcon = ({ size = 30 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3" /><rect x="8" y="8" width="8" height="8" rx="1" /></svg>
);
const Wifi = ({ size = 30 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12.5a10 10 0 0 1 14 0" /><path d="M8.5 16a5 5 0 0 1 7 0" /><circle cx="12" cy="19.5" r="1" /></svg>
);

// The lists of PCs, the camera scanner and the typed address. A PC with an HTTPS name
// (<id>.lan.visubly.duytheegg.xyz, see website/worker/lan.js) opens inside this page in a frame; every other PC is
// reached by top-level navigation to its plain http address (an https page may not load http content).
export default function RemoteClient({ t, lang }: { t: T; lang: Lang }) {
  const [pcs, setPcs] = useState<SavedPc[]>([]);
  const [now, setNow] = useState<Date | null>(null);
  const [scan, setScan] = useState<Scan>('off');
  const [scanMsg, setScanMsg] = useState('');
  const [address, setAddress] = useState('');
  const [addressErr, setAddressErr] = useState('');
  const [iosHint, setIosHint] = useState(false);
  const [standalone, setStandalone] = useState(true);
  const [installEvt, setInstallEvt] = useState<InstallPrompt | null>(null);
  const [sheet, setSheet] = useState(false);
  const [defaultId, setDefaultId] = useState<string | null>(null);
  const [auto, setAuto] = useState<{ pc: SavedPc; left: number } | null>(null);
  const [view, setView] = useState<View | null>(null);
  const autoTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const run = useRef(0);
  const viewRun = useRef(0);
  const viewRef = useRef<View | null>(null);
  const fbTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const readyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const frameOpen = useRef(false);
  const pushed = useRef(false);
  const frameReady = useRef(false);
  const iframe = useRef<HTMLIFrameElement>(null);
  viewRef.current = view;

  useEffect(() => {
    const list = load();
    store(list); // moves a v1 list over and drops PCs that forgot this phone
    setPcs(list);
    setNow(new Date());
    const ios = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const alone = (navigator as Navigator & { standalone?: boolean }).standalone === true || matchMedia('(display-mode: standalone)').matches;
    setIosHint(ios && !alone);
    setStandalone(alone);
    let def: string | null = null;
    try { def = localStorage.getItem(DEFAULT_KEY); } catch { /* storage blocked */ }
    setDefaultId(def);
    const onPrompt = (e: Event) => { e.preventDefault(); setInstallEvt(e as InstallPrompt); };
    window.addEventListener('beforeinstallprompt', onPrompt);

    // Opened by the HTTPS QR (Camera app or the scanner below): #h=… holds the PC and a one-time QR token.
    // Drop it from the address bar and history at once, then trade it for this phone's own token. Also when the
    // page is already open and only the part after # changes (the QR opened in this same tab).
    const takeHash = () => {
      const hash = location.hash;
      if (!hash) return false;
      try { history.replaceState(history.state, '', location.pathname + location.search); } catch { /* ignore */ }
      if (!/(^#|&)h=/.test(hash)) return false;
      const r = parseLink(hash);
      if (r.ok) { closeFrame(); claim(r.link); } else setScanMsg(t.badCode);
      return true;
    };
    const onHash = () => { takeHash(); };
    window.addEventListener('hashchange', onHash);
    if (!takeHash()) {
      // Opened from the Home Screen icon: count down, then open the default PC (unless it just failed).
      let lastAutoAt = 0;
      try { lastAutoAt = Number(localStorage.getItem(AUTO_KEY)) || 0; } catch { /* storage blocked */ }
      const pc = shouldAutoOpen({ standalone: alone, defaultId: def, pcs: list, lastAutoAt, stay: new URLSearchParams(location.search).has('stay') });
      if (pc) {
        setAuto({ pc, left: AUTO_SECONDS });
        let left = AUTO_SECONDS;
        autoTimer.current = setInterval(() => {
          left -= 1;
          if (left > 0) { setAuto({ pc, left }); return; }
          if (autoTimer.current) clearInterval(autoTimer.current);
          setAuto(null);
          try { localStorage.setItem(AUTO_KEY, String(Date.now())); } catch { /* storage blocked */ }
          openSaved(pc);
        }, 1000);
      }
    }

    // Messages from the framed Remote (remote-web/remote.js, embed mode), only from the PC being shown: by its origin,
    // or in site mode (sandboxed srcdoc, origin "null") by being this page's own frame.
    const onMsg = (e: MessageEvent) => {
      const v = viewRef.current;
      const d = e.data as { source?: string; type?: string; data?: unknown } | null;
      if (!v || v.kind !== 'frame' || !d || d.source !== 'visubly-remote') return;
      const mine = v.doc ? Boolean(e.source) && e.source === (iframe.current && iframe.current.contentWindow) : e.origin === v.origin;
      if (!mine) return;
      if (d.type === 'store' && v.doc) {
        try { localStorage.setItem(DOC_STORE_KEY, writeDocStore(localStorage.getItem(DOC_STORE_KEY), v.pc.id, d.data)); } catch { /* storage blocked or full */ }
      } else if (d.type === 'trouble' && v.doc) {
        docFailed(v.pc);
      } else if (d.type === 'ready') {
        if (readyTimer.current) clearTimeout(readyTimer.current);
        readyTimer.current = null;
        frameReady.current = true;
        setView((x) => (x && x.kind === 'frame' ? { ...x, ready: true } : x));
      } else if (d.type === 'switch') {
        closeFrame();
      } else if (d.type === 'unauthorized') {
        forget(v.pc.id);
        closeFrame();
        setView({ kind: 'expired', name: v.pc.name });
      }
    };
    // Back gesture / button while the Remote is shown: back to the list.
    const onPop = () => {
      if (!frameOpen.current) return;
      frameOpen.current = false;
      pushed.current = false;
      clearTimers();
      setView(null);
    };
    window.addEventListener('message', onMsg);
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('message', onMsg);
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('hashchange', onHash);
      if (autoTimer.current) clearInterval(autoTimer.current);
      clearTimers();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Nothing scrolls under the framed Remote or a state screen.
  useEffect(() => {
    document.documentElement.classList.toggle('rm-locked', Boolean(view));
    return () => document.documentElement.classList.remove('rm-locked');
  }, [view]);

  function clearTimers() {
    if (fbTimer.current) clearInterval(fbTimer.current);
    fbTimer.current = null;
    if (readyTimer.current) clearTimeout(readyTimer.current);
    readyTimer.current = null;
  }

  function cancelAuto() {
    if (autoTimer.current) clearInterval(autoTimer.current);
    setAuto(null);
  }

  function closeView() {
    viewRun.current++;
    clearTimers();
    setView(null);
  }

  function forget(id: string) {
    const next = load().filter((x) => x.id !== id);
    store(next);
    setPcs(next);
  }

  /** Leaves for the PC's plain http address after a short countdown (D in the design). */
  function startFallback(name: string, url: string, why?: Why, secure = false) {
    let addr = url;
    try { addr = new URL(url).host; } catch { /* keep the text */ }
    let left = FALLBACK_SECONDS;
    setView({ kind: 'fallback', name, url, addr, left, secure, why });
    fbTimer.current = setInterval(() => {
      left -= 1;
      if (left > 0) { setView((v) => (v && v.kind === 'fallback' ? { ...v, left } : v)); return; }
      clearTimers();
      location.href = url;
    }, 1000);
  }

  /**
   * PC app 1.6.1+ (site >= 1): run its Remote here, in a sandboxed srcdoc frame, so the address bar stays on this site.
   * Older PCs, a missing page or a browser that already failed this way: frame the PC's address (showFrame).
   */
  async function openPc(pc: SavedPc, site: number) {
    if (!pc.lan || !pc.token) return;
    let noDoc = false;
    try { noDoc = frameBlocked(localStorage.getItem(NODOC_KEY), navigator.userAgent); } catch { /* storage blocked */ }
    if (!site || noDoc) { showFrame(pc); return; }
    const id = viewRun.current;
    let html = '';
    try {
      const r = await postJson(`${secureOrigin(pc.lan.h, pc.lan.sp)}/api/remote-bundle`, { token: pc.token }, CLAIM_MS);
      if (r.status === 200 && r.data && typeof r.data.html === 'string') html = r.data.html;
    } catch { /* falls back below */ }
    if (id !== viewRun.current) return;
    if (!html) { showFrame(pc); return; }
    let saved: Record<string, string> = {};
    try { saved = readDocStore(localStorage.getItem(DOC_STORE_KEY), pc.id); } catch { /* storage blocked */ }
    frameReady.current = false;
    setView({ kind: 'frame', pc, src: '', origin: secureOrigin(pc.lan.h, pc.lan.sp), ready: false, doc: docWithStore(html, saved) });
    openLayer();
    readyTimer.current = setTimeout(() => { if (id === viewRun.current && !frameReady.current) docFailed(pc); }, READY_MS);
  }

  /** The Remote ran here but this browser keeps it from reaching the PC: frame the PC's address instead (same layer). */
  function docFailed(pc: SavedPc) {
    try { localStorage.setItem(NODOC_KEY, frameBlockMark(navigator.userAgent)); } catch { /* storage blocked */ }
    clearTimers();
    showFrame(pc);
  }

  /** The layer over the list gets its own history entry, so the back gesture returns to the list. Once per layer. */
  function openLayer() {
    if (frameOpen.current) return;
    frameOpen.current = true;
    try { history.pushState({ rmFrame: 1 }, ''); pushed.current = true; } catch { pushed.current = false; }
  }

  function showFrame(pc: SavedPc) {
    if (!pc.lan || !pc.token) return;
    const src = frameUrl(pc);
    // This browser already showed an empty frame this week: open the Remote's own HTTPS address straight away.
    let blocked = false;
    try { blocked = frameBlocked(localStorage.getItem(NOFRAME_KEY), navigator.userAgent); } catch { /* storage blocked */ }
    if (blocked) {
      clearTimers();
      location.href = src;
      return;
    }
    frameReady.current = false;
    setView({ kind: 'frame', pc, src, origin: secureOrigin(pc.lan.h, pc.lan.sp), ready: false });
    openLayer();
    const id = viewRun.current;
    readyTimer.current = setTimeout(() => { if (id === viewRun.current && !frameReady.current) frameFailed(pc); }, READY_MS);
  }

  /** The frame finished loading: its Remote says "ready" right away, or the frame is empty. */
  function onFrameLoad() {
    const v = viewRef.current;
    if (!v || v.kind !== 'frame' || frameReady.current) return;
    const id = viewRun.current;
    const pc = v.pc;
    const doc = Boolean(v.doc);
    if (readyTimer.current) clearTimeout(readyTimer.current);
    readyTimer.current = setTimeout(() => { if (id === viewRun.current && !frameReady.current) (doc ? docFailed : frameFailed)(pc); }, LOADED_GRACE_MS);
  }

  /**
   * The PC answered over HTTPS (it was just checked) but its Remote never showed in the frame: Safari on iOS 27 keeps
   * a public page from framing an address on the home network. Open that HTTPS address directly instead (no pairing
   * again: the device token goes along), and remember it for this browser.
   */
  function frameFailed(pc: SavedPc) {
    try { localStorage.setItem(NOFRAME_KEY, frameBlockMark(navigator.userAgent)); } catch { /* storage blocked */ }
    closeFrame();
    startFallback(pc.name, frameUrl(pc), { code: 'frame' }, true);
  }

  function closeFrame() {
    clearTimers();
    frameOpen.current = false;
    if (pushed.current) {
      pushed.current = false;
      try { history.back(); } catch { /* ignore */ }
    }
    setView(null);
  }

  /** Saved HTTPS PC: is this phone still trusted? Then show its Remote in the frame. */
  async function connect(p: SavedPc) {
    if (!p.lan || !p.token) return;
    cancelAuto();
    clearTimers();
    const id = ++viewRun.current;
    setView({ kind: 'connecting', name: p.name });
    let r: Answer | null = null;
    let why: Why = { code: 'network' };
    try { r = await postJson(`${secureOrigin(p.lan.h, p.lan.sp)}/api/device-check`, { token: p.token }, CHECK_MS); } catch (e) { r = null; why = errWhy(e, CHECK_MS); }
    if (id !== viewRun.current) return;
    if (r && r.status === 200 && r.data && r.data.ok) {
      const next = touchPc(load(), p.id, { expiresAt: Number(r.data.expiresAt) || undefined });
      store(next);
      setPcs(next);
      await openPc(next.find((x) => x.id === p.id) || p, siteMode(r.data));
      return;
    }
    if (r && r.status === 401) {
      forget(p.id);
      setView({ kind: 'expired', name: p.name });
      return;
    }
    if (r) why = { code: 'status', n: r.status };
    if (p.base) startFallback(p.name, fallbackUrl(p), why);
    else setView({ kind: 'unreachable', name: p.name, retry: p });
  }

  /** HTTPS QR: trade the one-time QR token for this phone's token, keep the PC, show its Remote. */
  async function claim(link: SecureLink) {
    cancelAuto();
    clearTimers();
    const id = ++viewRun.current;
    setView({ kind: 'connecting', name: link.name });
    let r: Answer | null = null;
    let why: Why = { code: 'network' };
    try { r = await postJson(`${secureOrigin(link.h, link.sp)}/api/qr-claim`, { token: link.t }, CLAIM_MS); } catch (e) { r = null; why = errWhy(e, CLAIM_MS); }
    if (id !== viewRun.current) return;
    const token = r && r.status === 200 && r.data && typeof r.data.token === 'string' ? r.data.token : '';
    if (DEVICE_TOKEN.test(token)) {
      const pcName = r && r.data && typeof r.data.pc === 'string' ? r.data.pc : '';
      const name = link.name === link.h && pcName ? pcName.slice(0, 80) : link.name;
      const next = upsertSecure(load(), { link: { ...link, name }, token: token.toLowerCase() });
      store(next);
      setPcs(next);
      await openPc(next[0], siteMode(r && r.data));
      return;
    }
    if (r && r.status === 401) { setView({ kind: 'qrUsed' }); return; }
    // No HTTPS answer: the PC's plain address with the same QR token (the PC trades it there itself).
    if (link.a && link.p) {
      const m = parseManual(`${link.a}:${link.p}`);
      if (m.ok) remember({ ...m.pc, name: link.name });
      if (r) why = { code: 'status', n: r.status };
      startFallback(link.name, `http://${link.a}:${link.p}/?token=${link.t}&n=${encodeURIComponent(link.name)}`, why);
      return;
    }
    setView({ kind: 'unreachable', name: link.name, retry: null });
  }

  function toggleDefault(p: SavedPc) {
    const next = defaultId === p.id ? null : p.id;
    try { if (next) localStorage.setItem(DEFAULT_KEY, next); else localStorage.removeItem(DEFAULT_KEY); } catch { /* storage blocked */ }
    setDefaultId(next);
  }

  async function addToHomeScreen() {
    if (installEvt) {
      try { await installEvt.prompt(); } catch { /* dismissed */ }
      setInstallEvt(null);
      return;
    }
    setSheet(true);
  }

  const stop = useCallback(() => {
    run.current++;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    stream.current?.getTracks().forEach((tr) => tr.stop());
    stream.current = null;
    if (video.current) video.current.srcObject = null;
  }, []);

  useEffect(() => stop, [stop]);

  function remember(entry: Parameters<typeof upsertPc>[1]) {
    const next = upsertPc(load(), entry);
    store(next);
    setPcs(next);
  }

  function openSaved(p: SavedPc) {
    if (p.lan && p.token) { connect(p); return; }
    const r = parseManual(p.base);
    if (!r.ok) return;
    store(upsertPc(load(), { ...r.pc, name: p.name }));
    location.href = r.pc.base;
  }

  function removeSaved(p: SavedPc) {
    if (!confirm(fill(t.confirmRemove, p.name))) return;
    forget(p.id);
  }

  function submitManual(e: React.FormEvent) {
    e.preventDefault();
    const r = parseManual(address);
    if (!r.ok) { setAddressErr(t.badAddress); return; }
    setAddressErr('');
    remember(r.pc);
    location.href = r.pc.base;
  }

  function close() {
    stop();
    setScan('off');
  }

  async function start() {
    close();
    setScanMsg('');
    const id = ++run.current;
    if (!navigator.mediaDevices?.getUserMedia) { setScanMsg(t.camNone); return; }
    setScan('starting');
    let media: MediaStream;
    try {
      media = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    } catch (err) {
      const name = (err as DOMException)?.name;
      setScan('off');
      setScanMsg(name === 'NotAllowedError' || name === 'SecurityError' ? t.camDenied : name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError' ? t.camNone : t.camError);
      return;
    }
    if (id !== run.current) { media.getTracks().forEach((tr) => tr.stop()); return; }
    stream.current = media;
    const el = video.current;
    if (!el) { stop(); setScan('off'); return; }
    el.srcObject = media;
    try { await el.play(); } catch { /* autoplay is allowed for a muted inline video */ }
    setScan('on');
    setScanMsg(t.scanning);

    type Detector = { detect(src: CanvasImageSource): Promise<{ rawValue: string }[]> };
    const BD = (window as unknown as { BarcodeDetector?: new (o: { formats: string[] }) => Detector }).BarcodeDetector;
    let detector: Detector | null = null;
    try { if (BD) detector = new BD({ formats: ['qr_code'] }); } catch { detector = null; }
    let jsQR: ((d: Uint8ClampedArray, w: number, h: number) => { data: string } | null) | null = null;
    if (!detector) {
      try { jsQR = (await import('jsqr')).default; } catch { if (id === run.current) { close(); setScanMsg(t.camError); } return; }
      if (id !== run.current) return;
    }
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const tick = async () => {
      if (id !== run.current) return;
      let text = '';
      try {
        if (el.readyState >= 2 && el.videoWidth) {
          if (detector) {
            text = (await detector.detect(el))[0]?.rawValue || '';
          } else if (jsQR && ctx) {
            const w = Math.min(640, el.videoWidth);
            const h = Math.round((el.videoHeight * w) / el.videoWidth);
            canvas.width = w; canvas.height = h;
            ctx.drawImage(el, 0, 0, w, h);
            text = jsQR(ctx.getImageData(0, 0, w, h).data, w, h)?.data || '';
          }
        }
      } catch { /* a failed frame is skipped */ }
      if (id !== run.current) return;
      if (text) {
        const r = parseScan(text);
        if (r.ok) {
          close();
          if (r.link) { claim(r.link); return; } // HTTPS: stays on this page
          remember(r.pc);
          location.href = r.url; // first pairing over plain http: the full URL with the token
          return;
        }
        setScanMsg(t.badCode);
      }
      timer.current = setTimeout(tick, 100); // about 10 frames per second
    };
    tick();
  }

  function scanAgain() {
    closeView();
    start();
  }

  function whyText(w: Why) {
    if (w.code === 'timeout') return fmt(t.whyTimeout, { s: w.n ?? 0 });
    if (w.code === 'status') return fmt(t.whyStatus, { n: w.n ?? 0 });
    if (w.code === 'frame') return t.whyFrame;
    return t.whyNetwork;
  }

  function renderState(v: Exclude<View, { kind: 'frame' }>) {
    if (v.kind === 'connecting') {
      return (
        <>
          <span className="rm-ring">
            <svg className="rm-spin" width="96" height="96" viewBox="0 0 96 96" aria-hidden="true"><circle cx="48" cy="48" r="44" fill="none" stroke="currentColor" strokeOpacity="0.18" strokeWidth="4" /><path d="M48 4a44 44 0 0 1 44 44" fill="none" stroke="var(--lime)" strokeWidth="4" strokeLinecap="round" /></svg>
            <Monitor size={36} />
          </span>
          <div className="rm-state-text" role="status">
            <h2 id="rm-state-title">{fill(t.opening, v.name)}</h2>
            <p className="rm-secure"><Lock />{t.openingSecure}</p>
          </div>
          <button type="button" className="rm-linkbtn" onClick={() => (viewRef.current && viewRef.current.kind === 'frame' ? closeFrame() : closeView())}>{t.cancel}</button>
        </>
      );
    }
    if (v.kind === 'fallback') {
      return (
        <>
          <span className={v.secure ? 'rm-badge' : 'rm-badge warn'}>{v.secure ? <Lock size={28} /> : <Wifi />}</span>
          <div className="rm-state-text" role="status">
            <h2 id="rm-state-title">{v.secure ? t.directTitle : t.fallbackTitle}</h2>
            <p>{v.secure ? fill(t.directText, v.name) : fmt(t.fallbackText, { name: v.name, addr: v.addr })}</p>
            <p className="rm-state-sub">{fmt(t.fallbackIn, { n: v.left })}</p>
            {v.why && <p className="rm-why">{fmt(t.why, { why: whyText(v.why) })}</p>}
          </div>
          <button type="button" className="btn primary rm-open" onClick={() => { clearTimers(); location.href = v.url; }}>{t.openNow}</button>
          <button type="button" className="rm-linkbtn" onClick={closeView}>{t.stayHere}</button>
        </>
      );
    }
    if (v.kind === 'expired' || v.kind === 'qrUsed') {
      return (
        <>
          <span className="rm-badge"><ScanIcon /></span>
          <div className="rm-state-text" role="status">
            <h2 id="rm-state-title">{v.kind === 'expired' ? t.expiredTitle : t.qrUsedTitle}</h2>
            <p>{v.kind === 'expired' ? fill(t.expiredText, v.name) : t.qrUsedText}</p>
            {v.kind === 'expired' && <p className="rm-state-sub">{t.expiredHint}</p>}
          </div>
          <button type="button" className="btn primary rm-open" onClick={scanAgain}><Icon id="i-phone" />{t.scan}</button>
          <button type="button" className="rm-linkbtn" onClick={closeView}>{t.backToList}</button>
        </>
      );
    }
    return (
      <>
        <span className="rm-badge warn"><Monitor size={30} /></span>
        <div className="rm-state-text" role="status">
          <h2 id="rm-state-title">{fill(t.unreachableTitle, v.name)}</h2>
          <p>{t.unreachableText}</p>
        </div>
        {v.retry && <button type="button" className="btn primary rm-open" onClick={() => connect(v.retry as SavedPc)}>{t.retry}</button>}
        <button type="button" className="rm-linkbtn" onClick={closeView}>{t.backToList}</button>
      </>
    );
  }

  return (
    <>
      {/* On <body>: <main> is its own stacking layer under the site header, a layer inside it could not cover it. */}
      {view && createPortal(
        <div className="remote rm-layer">
          {view.kind === 'frame' ? (
            <>
              {/* Hidden until its Remote says "ready" (an empty frame is never shown); the opening card covers it.
                  local-network(-access): lets the frame reach the PC on the home network where a browser asks for it. */}
              <div className={view.ready ? 'rm-framewrap' : 'rm-framewrap rm-wait'}>
                {view.doc ? (
                  // Site mode: the PC's page runs here without this site's origin (no allow-same-origin), so it can
                  // read nothing of this page; its settings come in and go out by message (DOC_STORE_KEY).
                  <iframe key="doc" ref={iframe} className="rm-iframe" srcDoc={view.doc} sandbox={DOC_SANDBOX} title={fill(t.frameTitle, view.pc.name)} allow={DOC_ALLOW} referrerPolicy="no-referrer" onLoad={onFrameLoad} />
                ) : (
                  <iframe key="url" ref={iframe} className="rm-iframe" src={view.src} title={fill(t.frameTitle, view.pc.name)} allow="fullscreen; picture-in-picture; autoplay; encrypted-media; local-network-access; local-network" referrerPolicy="no-referrer" onLoad={onFrameLoad} />
                )}
              </div>
              {!view.ready && (
                <div className="rm-state rm-over" role="dialog" aria-modal="true" aria-labelledby="rm-state-title">
                  <div className="rm-state-card">{renderState({ kind: 'connecting', name: view.pc.name })}</div>
                </div>
              )}
            </>
          ) : (
            <div className="rm-state" role="dialog" aria-modal="true" aria-labelledby="rm-state-title">
              <div className="rm-state-card">{renderState(view)}</div>
            </div>
          )}
        </div>,
        document.body,
      )}

      {auto && (
        <div className="rm-auto" role="status">
          <span>{fill(t.autoOpening, auto.pc.name)} <b>{auto.left}</b></span>
          <button type="button" className="btn rm-del" onClick={cancelAuto}>{t.stay}</button>
        </div>
      )}

      {!standalone && (
        <section className="rm-install" aria-label={t.install}>
          <p><Icon id="i-phone" />{iosHint ? t.pinHint : t.installHint}</p>
          <button type="button" className="btn primary rm-install-btn" onClick={addToHomeScreen}>{t.install}</button>
        </section>
      )}

      <section className="rm-card" aria-labelledby="rm-saved">
        <h2 id="rm-saved">{t.savedTitle}</h2>
        {pcs.length === 0 ? <p className="rm-empty">{t.empty}</p> : (
          <ul className="rm-list">
            {pcs.map((p) => (
              <li key={p.id}>
                <div className="rm-pc">
                  <strong>{p.name}</strong>
                  {p.token
                    ? <span className="rm-secure"><Lock />{t.secure}</span>
                    : <span>{t.address}: <code>{p.id}</code></span>}
                  <span>
                    {t.lastUsed}: {now ? relativeTime(p.lastUsed, lang, now) : ''}
                    {now && p.token && p.expiresAt ? ` · ${fmt(t.forgetsIn, { time: untilText(p.expiresAt - now.getTime(), lang) })}` : ''}
                  </span>
                </div>
                <div className="rm-act">
                  <button type="button" className={`btn rm-def${defaultId === p.id ? ' is-on' : ''}`} aria-pressed={defaultId === p.id} aria-label={fill(t.makeDefaultLabel, p.name)} onClick={() => toggleDefault(p)}>{defaultId === p.id ? t.isDefault : t.makeDefault}</button>
                  <button type="button" className="btn rm-open" aria-label={fill(t.openLabel, p.name)} onClick={() => openSaved(p)}>{t.open}</button>
                  <button type="button" className="btn rm-del" aria-label={fill(t.removeLabel, p.name)} onClick={() => removeSaved(p)}>{t.remove}</button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="rm-note">{t.note}</p>
        {pcs.length > 0 && <p className="rm-note">{t.defaultNote}</p>}
      </section>

      <section className="rm-card" aria-labelledby="rm-new">
        <h2 id="rm-new">{t.scanTitle}</h2>
        <p>{t.scanStep}</p>
        <div className="rm-cam" hidden={scan === 'off'}>
          <video ref={video} muted playsInline autoPlay aria-label={t.camPreview} />
          <i className="rm-frame" aria-hidden="true" />
        </div>
        <div className="rm-row">
          {scan === 'off'
            ? <button type="button" className="btn primary rm-scan" onClick={start}><Icon id="i-phone" />{t.scan}</button>
            : <button type="button" className="btn rm-scan" onClick={close}>{t.scanClose}</button>}
        </div>
        <p className="rm-msg" role="status" aria-live="polite">{scanMsg}</p>
        <p className="rm-help">{t.cameraTip}</p>
      </section>

      {sheet && (
        <div className="rm-sheet" role="dialog" aria-modal="true" aria-labelledby="rm-sheet-title" onClick={(e) => { if (e.target === e.currentTarget) setSheet(false); }}>
          <div className="rm-sheet-card">
            <h2 id="rm-sheet-title">{t.installTitle}</h2>
            <ol>{t.installSteps.map((step) => <li key={step} dangerouslySetInnerHTML={{ __html: step }} />)}</ol>
            <p className="rm-help">{t.installOther}</p>
            <button type="button" className="btn primary" autoFocus onClick={() => setSheet(false)}>{t.installClose}</button>
          </div>
        </div>
      )}

      <section className="rm-card" aria-labelledby="rm-manual">
        <h2 id="rm-manual">{t.manualTitle}</h2>
        <form onSubmit={submitManual} noValidate>
          <label htmlFor="rm-addr">{t.manualLabel}</label>
          <input id="rm-addr" name="address" type="text" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off"
            placeholder="192.168.1.20:3588" value={address} aria-describedby="rm-addr-help rm-addr-err" aria-invalid={addressErr ? true : undefined}
            onChange={(e) => { setAddress(e.target.value); setAddressErr(''); }} />
          <p id="rm-addr-help" className="rm-help">{t.manualHelp}</p>
          <p id="rm-addr-err" className="rm-msg err" role="alert">{addressErr}</p>
          <button type="submit" className="btn rm-go">{t.manualGo}</button>
        </form>
      </section>
    </>
  );
}
