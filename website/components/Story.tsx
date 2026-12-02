'use client';
import { useEffect, useRef, useState } from 'react';
import { gsap } from 'gsap';
import { clamp, setChapter, setMotion, sstep, story } from '@/lib/story';
import { Icon } from './Icons';

// Scroll controller for the home page: maps scroll position to chapters for the WebGL stage and the
// scenes, and draws the bottom timeline (styled like a video seek bar) that doubles as chapter navigation.
const TOTAL = 144; // the page's pretend runtime in seconds, shown as 02:24

type Mark = { left: number; label: string; target: number };
type Props = { cues: string[]; aiCue: string; ui: { label: string; pause: string; resume: string } };

const fmt = (s: number) => { const v = Math.max(0, Math.round(s)); return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`; };
const pageTop = (el: Element) => el.getBoundingClientRect().top + window.scrollY;

export default function Story({ cues, aiCue, ui }: Props) {
  const [marks, setMarks] = useState<Mark[]>([]);
  const [motion, setMotionState] = useState(true);
  const played = useRef<HTMLSpanElement>(null), buffer = useRef<HTMLSpanElement>(null), thumb = useRef<HTMLSpanElement>(null);
  const now = useRef<HTMLElement>(null), chap = useRef<HTMLSpanElement>(null), track = useRef<HTMLDivElement>(null);
  const maxScroll = useRef(1);

  useEffect(() => {
    story.cues = cues;
    story.aiCue = aiCue;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    setMotion(!reduce);
    setMotionState(!reduce);

    const stageSecs = Array.from(document.querySelectorAll<HTMLElement>('[data-stage]'));
    const chapSecs = Array.from(document.querySelectorAll<HTMLElement>('[data-chapter]'));
    const top = document.getElementById('top');
    let anchors: number[] = [], markPos: number[] = [];
    let lastStage = -1;
    let settle: ReturnType<typeof setTimeout> | undefined;
    let counted = false;

    const onChapter = (k: number) => {
      setChapter(k);
      if (k === 2 && !counted && story.motion) {
        counted = true;
        document.querySelectorAll<HTMLElement>('[data-count]').forEach((el) => {
          const end = Number(el.dataset.count), suffix = el.dataset.suffix || '', o = { v: 1 };
          gsap.to(o, { v: end, duration: 1.2, ease: 'power2.out', onUpdate: () => { el.textContent = Math.round(o.v) + suffix; } });
        });
      }
      if (k === 4) {
        story.splitOverride = null;
        if (story.motion) {
          const o = { v: 0.88 };
          story.splitAnim = 0.88;
          gsap.to(o, { v: 0.42, duration: 1.6, delay: 0.5, ease: 'power2.inOut', onUpdate: () => { story.splitAnim = o.v; } });
        } else story.splitAnim = 0.5;
      }
    };

    const onScroll = () => {
      const y = window.scrollY;
      const p = clamp(y / maxScroll.current, 0, 1);
      if (played.current) played.current.style.width = `${p * 100}%`;
      if (buffer.current) buffer.current.style.width = `${Math.min(100, p * 100 + 9)}%`;
      if (thumb.current) thumb.current.style.left = `${p * 100}%`;
      if (now.current) now.current.textContent = fmt(p * TOTAL);
      let ci = 0;
      for (let i = 0; i < markPos.length; i++) if (p + 0.002 >= markPos[i]) ci = i;
      if (chap.current && chapSecs[ci]) chap.current.textContent = chapSecs[ci].dataset.chapter || '';
      let k = 0;
      while (k < anchors.length - 1 && y >= anchors[k + 1]) k++;
      const raw = k < anchors.length - 1 ? clamp((y - anchors[k]) / Math.max(1, anchors[k + 1] - anchors[k]), 0, 1) : 0;
      story.stageLin = k + raw;
      story.stageTarget = k + sstep(0.5, 0.95, raw);
      top?.classList.toggle('scrolled', y > 8);
      clearTimeout(settle);
      settle = setTimeout(() => {
        const s = Math.round(story.stageTarget);
        if (s !== lastStage) { lastStage = s; onChapter(s); }
      }, 140);
    };

    const measure = () => {
      maxScroll.current = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      const vh = window.innerHeight;
      anchors = stageSecs.map((el, i) => (i === 0 ? 0 : pageTop(el) - vh * 0.3));
      markPos = chapSecs.map((el) => clamp(pageTop(el.closest('.snap') || el) / maxScroll.current, 0, 1));
      setMarks(chapSecs.map((el, i) => ({ left: markPos[i] * 100, label: `${fmt(markPos[i] * TOTAL)} · ${el.dataset.chapter}`, target: pageTop(el.closest('.snap') || el) })));
      chapSecs.forEach((el, i) => { const tc = el.querySelector('.tc'); if (tc) tc.textContent = fmt(markPos[i] * TOTAL); });
      onScroll();
    };

    let ticking = false;
    const scrollHandler = () => { if (!ticking) { ticking = true; requestAnimationFrame(() => { ticking = false; onScroll(); }); } };
    const resizeHandler = () => requestAnimationFrame(measure);
    window.addEventListener('scroll', scrollHandler, { passive: true });
    window.addEventListener('resize', resizeHandler);
    window.addEventListener('load', measure);
    document.fonts?.ready.then(measure);
    measure();
    if (!reduce) gsap.from('.hero-copy > *', { y: 18, opacity: 0, duration: 0.7, stagger: 0.07, ease: 'power3.out', clearProps: 'opacity,transform' });
    return () => {
      window.removeEventListener('scroll', scrollHandler);
      window.removeEventListener('resize', resizeHandler);
      window.removeEventListener('load', measure);
      clearTimeout(settle);
    };
  }, [cues, aiCue]);

  function seek(clientX: number) {
    const r = track.current!.getBoundingClientRect();
    window.scrollTo({ top: clamp((clientX - r.left) / r.width, 0, 1) * maxScroll.current });
  }
  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).classList.contains('mark')) return;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    seek(e.clientX);
    const move = (ev: PointerEvent) => seek(ev.clientX);
    const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  }
  function toggleMotion() {
    const next = !story.motion;
    setMotion(next);
    setMotionState(next);
  }

  return (
    <div className="player" role="group" aria-label={ui.label}>
      <button className="pbtn" type="button" onClick={toggleMotion} aria-pressed={!motion} aria-label={motion ? ui.pause : ui.resume} title={motion ? ui.pause : ui.resume}>
        <Icon id={motion ? 'i-pause' : 'i-play'} />
      </button>
      <span className="time"><b ref={now}>00:00</b><span className="all"> / {fmt(TOTAL)}</span></span>
      <div className="track" ref={track} onPointerDown={onPointerDown}>
        <span className="buffer" ref={buffer} />
        <span className="played" ref={played} />
        <div>
          {marks.map((m) => (
            <button key={m.label} type="button" className="mark" style={{ left: `${m.left}%` }} data-label={m.label} aria-label={m.label}
              onClick={(e) => { e.stopPropagation(); window.scrollTo({ top: m.target, behavior: story.motion ? 'smooth' : 'auto' }); }} />
          ))}
        </div>
        <span className="thumb" ref={thumb} />
      </div>
      <span className="chap" ref={chap} />
    </div>
  );
}
