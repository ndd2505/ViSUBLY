// Shared, mutable state between the scroll controller (Story), the WebGL stage and the app-replica scenes.
// Plain module state on purpose: it changes every frame and must not cause React re-renders.
export const story = {
  /** Smoothed chapter index target (0..9) derived from scroll; fractional while moving between chapters. */
  stageTarget: 0,
  /** Linear chapter position (chapter index + progress through it). */
  stageLin: 0,
  /** Chapter whose scene is playing, set once scrolling settles. -1 before the first measurement. */
  active: -1,
  /** False when the viewer prefers reduced motion or pressed the pause button. */
  motion: true,
  /** Subtitles drawn on the 3D screen, in the page language. */
  cues: [] as string[],
  aiCue: '',
  /** Before/after split on the sharpen chapter: animated value and the viewer's dragged value. */
  splitAnim: null as number | null,
  splitOverride: null as number | null,
};

type Fn = () => void;
const chapterFns = new Set<Fn>();
const motionFns = new Set<Fn>();

export function onChapter(fn: Fn) {
  chapterFns.add(fn);
  return () => { chapterFns.delete(fn); };
}
export function setChapter(k: number) {
  story.active = k;
  chapterFns.forEach((f) => f());
}
export function onMotion(fn: Fn) {
  motionFns.add(fn);
  return () => { motionFns.delete(fn); };
}
export function setMotion(on: boolean) {
  story.motion = on;
  motionFns.forEach((f) => f());
}

export const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
export const sstep = (a: number, b: number, x: number) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
