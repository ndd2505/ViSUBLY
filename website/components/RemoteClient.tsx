'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dict } from '@/content/dict';
import { AUTO_KEY, DEFAULT_KEY, STORE_KEY, parseManual, parseScan, relativeTime, sanitizePcs, shouldAutoOpen, upsertPc, type SavedPc } from '@/lib/remote-core.mjs';
import { Icon } from './Icons';

type T = Dict['remote'];
type Lang = 'vi' | 'en';
type Scan = 'off' | 'starting' | 'on';
// Chromium's install prompt (Android); iOS Safari has none, so the page shows the Share › Add to Home Screen steps.
type InstallPrompt = Event & { prompt: () => Promise<void>; userChoice?: Promise<unknown> };
const AUTO_SECONDS = 2;

const fill = (s: string, name: string) => s.replace('{name}', name);

function load(): SavedPc[] {
  try { return sanitizePcs(JSON.parse(localStorage.getItem(STORE_KEY) || '[]')); } catch { return []; }
}
function store(list: SavedPc[]) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(list)); } catch { /* storage blocked: the list lasts for this visit only */ }
}

// The lists of PCs, the camera scanner and the typed address. Only top-level navigation reaches a PC: nothing here
// fetches or probes a LAN address (Safari blocks mixed content and private-network requests from an https page).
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
  const autoTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const run = useRef(0);

  useEffect(() => {
    const list = load();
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
    // Opened from the Home Screen icon: count down, then go straight to the default PC (unless it just failed).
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
        try { localStorage.setItem(AUTO_KEY, String(Date.now())); } catch { /* storage blocked */ }
        location.href = pc.base;
      }, 1000);
    }
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      if (autoTimer.current) clearInterval(autoTimer.current);
    };
  }, []);

  function cancelAuto() {
    if (autoTimer.current) clearInterval(autoTimer.current);
    setAuto(null);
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
    const r = parseManual(p.base);
    if (!r.ok) return;
    store(upsertPc(load(), { ...r.pc, name: p.name }));
    location.href = r.pc.base;
  }

  function removeSaved(p: SavedPc) {
    if (!confirm(fill(t.confirmRemove, p.name))) return;
    const next = load().filter((x) => x.id !== p.id);
    store(next);
    setPcs(next);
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
          remember(r.pc);
          close();
          location.href = r.url; // first pairing: the full URL with the token
          return;
        }
        setScanMsg(t.badCode);
      }
      timer.current = setTimeout(tick, 100); // about 10 frames per second
    };
    tick();
  }

  return (
    <>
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
                  <span>{t.address}: <code>{p.id}</code></span>
                  <span>{t.lastUsed}: {now ? relativeTime(p.lastUsed, lang, now) : ''}</span>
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
