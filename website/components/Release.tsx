'use client';
import { useEffect, useRef, useState } from 'react';
import { DICT, fill, type Lang } from '@/content/dict';
import { RELEASE, formatSize, type Release } from '@/content/release';
import { Icon } from './Icons';

// The HTML ships with RELEASE (content/release.ts). In the browser, /api/latest.json (served by the
// Worker from the newest GitHub release) replaces it, so a new tag appears without a redeploy.
let pending: Promise<Release | null> | null = null;
function loadLatest() {
  if (!pending) {
    pending = fetch('/api/latest.json', { headers: { accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => (d && typeof d.version === 'string' && d.setup && d.portable ? normalize(d) : null))
      .catch(() => null);
  }
  return pending;
}
function normalize(d: Release): Release {
  const same = d.version === RELEASE.version;
  return {
    version: d.version,
    date: d.date || (same ? RELEASE.date : undefined),
    setup: { ...d.setup, url: RELEASE.setup.url },
    portable: { ...d.portable, url: RELEASE.portable.url },
  };
}
export function useRelease() {
  const [rel, setRel] = useState<Release>(RELEASE);
  useEffect(() => {
    let live = true;
    loadLatest().then((d) => { if (live && d) setRel(d); });
    return () => { live = false; };
  }, []);
  return rel;
}

export function HeroDlMeta({ lang }: { lang: Lang }) {
  const r = useRelease();
  return <small>{fill(DICT[lang].hero.dlMeta, { v: r.version, size: formatSize(r.setup.size) })}</small>;
}

function formatDate(iso: string, lang: Lang) {
  const [y, m, d] = iso.split('-').map(Number);
  if (lang === 'vi') return `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`;
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

export function CopyButton({ text, lang, targetId }: { text: string; lang: Lang; targetId?: string }) {
  const t = DICT[lang].install;
  const [label, setLabel] = useState(t.copy);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  function reset(ms: number) { if (timer.current) clearTimeout(timer.current); timer.current = setTimeout(() => setLabel(t.copy), ms); }
  function select() {
    const el = targetId ? document.getElementById(targetId) : null;
    if (!el) return;
    const range = document.createRange(); range.selectNodeContents(el);
    const sel = window.getSelection(); sel?.removeAllRanges(); sel?.addRange(range);
  }
  function copy() {
    const fail = () => { select(); setLabel(t.copyFail); reset(2400); };
    try { navigator.clipboard.writeText(text).then(() => { setLabel(t.copied); reset(1600); }, fail); } catch { fail(); }
  }
  return <button type="button" onClick={copy}>{label}</button>;
}

export function InstallCard({ lang }: { lang: Lang }) {
  const t = DICT[lang].install;
  const r = useRelease();
  return (
    <div className="dlcard" data-anc="dlcard" data-hole="dlcard" data-r="18">
      <header>
        <b>ViSUBLY {r.version}</b>
        <span>{r.date ? fill(t.released, { date: formatDate(r.date, lang) }) : t.latest}</span>
      </header>
      <a className="file" href={r.setup.url}>
        <span className="fi"><Icon id="i-dl" /></span>
        <div><b>{t.setup}</b><span>{r.setup.name}</span></div><em>{formatSize(r.setup.size)}</em>
      </a>
      <a className="file" href={r.portable.url}>
        <span className="fi"><Icon id="i-dl" /></span>
        <div><b>{t.portable}</b><span>{r.portable.name}</span></div><em>{formatSize(r.portable.size)}</em>
      </a>
      <div className="sha">
        <label htmlFor="shaSetup">{t.sha}</label>
        <div className="sha-row"><code id="shaSetup" tabIndex={0}>{r.setup.sha256}</code><CopyButton text={r.setup.sha256} lang={lang} targetId="shaSetup" /></div>
      </div>
    </div>
  );
}

// Shown to visitors who are not on Windows: ViSUBLY is a Windows app, so offer the link to copy instead.
export function OsNote({ lang }: { lang: Lang }) {
  const t = DICT[lang].hero;
  const [show, setShow] = useState(false);
  const [label, setLabel] = useState(t.copyLink);
  useEffect(() => { if (!/Windows/i.test(navigator.userAgent)) setShow(true); }, []);
  if (!show) return null;
  function copy() {
    const done = () => { setLabel(DICT[lang].install.copied); setTimeout(() => setLabel(t.copyLink), 1600); };
    try { navigator.clipboard.writeText(`${location.origin}/download/windows`).then(done, () => setLabel(location.origin + '/download/windows')); } catch { setLabel(location.origin + '/download/windows'); }
  }
  return (
    <div className="os-note">
      <span>{t.osNote}</span>
      <button type="button" onClick={copy}>{label}</button>
    </div>
  );
}
