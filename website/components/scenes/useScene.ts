'use client';
import { useEffect, useRef } from 'react';
import type { gsap } from 'gsap';
import { onChapter, onMotion, story } from '@/lib/story';

export type Pt = { x: number; y: number; l: number; t: number; r: number; b: number };
export type SceneApi = {
  inner: HTMLElement;
  W: number;
  H: number;
  q: <T extends Element = HTMLElement>(sel: string) => T;
  qa: <T extends Element = HTMLElement>(sel: string) => T[];
  /** Position of an element inside the scene, in unscaled design pixels. */
  pt: (sel: string) => Pt;
  setFlow: (d: string, labelSel: string, lx: number, ly: number) => void;
};
export type SceneDef = {
  /** Chapter index this scene belongs to. */
  stage: number;
  /** Design size of the scene; it is scaled to fit its column. */
  W: number;
  H: number;
  /** Measure-dependent setup (flow paths, generated cells). Runs at rest, after fonts load and on resize. */
  setup: (s: SceneApi) => void;
  /** The looping GSAP timeline played while the chapter is active. */
  build: (s: SceneApi) => { kill: () => void };
  /** Puts the scene back in its complete resting state (what reduced-motion viewers see). */
  reset: (s: SceneApi) => void;
};

// Fits a fixed-size replica into its column, and plays its timeline only while its chapter is on screen.
export function useScene(def: SceneDef) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const inner = el.querySelector('.scene-inner') as HTMLElement;
    const mq = window.matchMedia('(max-width: 820px)');
    const api: SceneApi = {
      inner, W: def.W, H: def.H,
      q: <T extends Element = HTMLElement>(sel: string) => inner.querySelector(sel) as unknown as T,
      qa: <T extends Element = HTMLElement>(sel: string) => Array.from(inner.querySelectorAll(sel)) as unknown as T[],
      pt(sel) {
        const r = inner.getBoundingClientRect();
        const k = r.width / def.W || 1;
        const e = (inner.querySelector(sel) as HTMLElement).getBoundingClientRect();
        return { x: (e.left + e.width / 2 - r.left) / k, y: (e.top + e.height / 2 - r.top) / k, l: (e.left - r.left) / k, t: (e.top - r.top) / k, r: (e.right - r.left) / k, b: (e.bottom - r.top) / k };
      },
      setFlow(d, labelSel, lx, ly) {
        inner.querySelectorAll('.xflow path').forEach((p) => p.setAttribute('d', d));
        const lab = inner.querySelector(labelSel) as HTMLElement | null;
        if (lab) { lab.style.left = `${lx}px`; lab.style.top = `${ly}px`; }
      },
    };
    let tl: { kill: () => void } | null = null;
    const fit = () => {
      const mobile = mq.matches;
      const cw = el.clientWidth || 1;
      const ch = mobile ? Infinity : el.clientHeight || 1;
      const k = Math.min(1.1, cw / def.W, ch / def.H);
      el.style.height = mobile ? `${def.H * k}px` : '';
      const ox = (cw - def.W * k) / 2;
      const oy = mobile ? 0 : ((el.clientHeight || 0) - def.H * k) / 2;
      inner.style.width = `${def.W}px`;
      inner.style.height = `${def.H}px`;
      inner.style.transform = `translate(${ox}px, ${oy}px) scale(${k})`;
    };
    const stop = () => { if (tl) { tl.kill(); tl = null; } def.reset(api); };
    const sync = () => {
      stop();
      def.setup(api);
      if (story.active === def.stage && story.motion) tl = def.build(api);
    };
    fit();
    def.setup(api);
    const ro = new ResizeObserver(() => { fit(); if (!tl) def.setup(api); });
    ro.observe(el);
    const offChapter = onChapter(sync);
    const offMotion = onMotion(sync);
    document.fonts?.ready.then(() => { fit(); sync(); });
    return () => { ro.disconnect(); offChapter(); offMotion(); if (tl) tl.kill(); };
    // The scene definition is static for the life of the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return ref;
}

/** Cursor press used by the scene timelines. */
export function click(tl: gsap.core.Timeline, cur: Element, at: number) {
  tl.to(cur, { scale: 0.8, duration: 0.09, ease: 'power1.in' }, at).to(cur, { scale: 1, duration: 0.18, ease: 'power1.out' }, at + 0.09);
}
