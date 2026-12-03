'use client';
import { useEffect, useMemo, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { clamp, sstep, story } from '@/lib/story';
import { screenFragment, screenVertex } from './shaders';

// The WebGL stage behind the page: one "video screen" that moves between chapters (or fills the video
// areas of the browser and iPhone replicas), and ~900 small tiles standing for video segments.
// Ported from the approved prototype; all per-frame state lives in refs/closures, never React state.

type Layout = { x: number; y: number; z: number; w: number; a: number; ry: number; dim: number; split: number; rad: number; sub: number; op: number; al: number; suby: number; pui: number; bz: number; hole?: string };
type Rect = { x: number; y: number; w: number; h: number };
type Pose = { x: number; y: number; z: number; sx: number; sy: number; r: number; c: number };

const BASE: Layout = { x: 0, y: 0, z: 0, w: 8, a: 16 / 9, ry: 0, dim: 0, split: 0, rad: 0.03, sub: 0, op: 1, al: 0, suby: 0.045, pui: 0, bz: 1 };
const D: Layout[] = [
  { ...BASE, x: 4.7, y: 0.3, w: 9.6, ry: -0.22, sub: 1 },
  { ...BASE, hole: 'grab', bz: 0 },
  { ...BASE, hole: 'dl', op: 0, bz: 0 },
  { ...BASE, x: 4.2, y: 0.2, z: 1, w: 10.8, ry: -0.05, sub: 1, suby: 0.17, pui: 1 },
  { ...BASE, x: 4.1, y: 0, z: 1.5, w: 11.2, split: 1 },
  { ...BASE, hole: 'phone', bz: 0 },
  { ...BASE, hole: 'vault', op: 0, bz: 0 },
  { ...BASE, x: 0, y: 4.4, z: -9, w: 7, dim: 0.55 },
  { ...BASE, x: 5, y: 1.6, z: -1, w: 7.4, ry: -0.18, dim: 0.35, sub: 1 },
  { ...BASE, hole: 'dlcard', op: 0, bz: 0 },
];
const KEYS = ['x', 'y', 'z', 'w', 'a', 'ry', 'dim', 'split', 'rad', 'sub', 'op', 'al', 'suby', 'pui', 'bz'] as const;
const ANC_NAME: Record<number, string> = { 1: 'browser', 2: 'dlwin', 5: 'phone', 6: 'vault', 9: 'dlcard' };
const PK = ['dim', 'ink', 'lime', 'mint', 'yellow', 'coral'];
const TW = 0.32, TH = 0.18;
const TANH = Math.tan(THREE.MathUtils.degToRad(17.5));
const ease = (f: number) => (f < 0.5 ? 4 * f * f * f : 1 - Math.pow(-2 * f + 2, 3) / 2);
const hash2 = (x: number, y: number) => { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); };

function hexVec(str: string, out: THREE.Vector3) {
  const m = /#([0-9a-f]{6})/i.exec(str || '');
  const n = m ? parseInt(m[1], 16) : 0x888888;
  out.set(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

function World({ mobileAtStart }: { mobileAtStart: boolean }) {
  const size = useThree((s) => s.size);
  const N = mobileAtStart ? 560 : 900;

  const objects = useMemo(() => {
    let seed = 20261129;
    const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const R = new Float32Array(N * 6);
    for (let i = 0; i < R.length; i++) R[i] = rnd();

    const c = document.createElement('canvas'); c.width = 64; c.height = 36;
    const cx = c.getContext('2d')!;
    cx.fillStyle = '#000'; cx.fillRect(0, 0, 64, 36); cx.fillStyle = '#fff';
    cx.beginPath(); if (cx.roundRect) cx.roundRect(1, 1, 62, 34, 7); else cx.rect(1, 1, 62, 34); cx.fill();
    const alphaTex = new THREE.CanvasTexture(c);
    const tiles = new THREE.InstancedMesh(new THREE.PlaneGeometry(TW, TH), new THREE.MeshBasicMaterial({ alphaMap: alphaTex, alphaTest: 0.5, toneMapped: false }), N);
    tiles.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const white = new THREE.Color(1, 1, 1);
    for (let i = 0; i < N; i++) tiles.setColorAt(i, white);
    tiles.instanceColor!.setUsage(THREE.DynamicDrawUsage);
    tiles.frustumCulled = false;

    const uniforms = {
      uTime: { value: 0 }, uSize: { value: new THREE.Vector2(16, 9) }, uRadius: { value: 0.03 }, uDim: { value: 0 },
      uSplitOn: { value: 0 }, uSplit: { value: 0.5 }, uOpacity: { value: 1 }, uBezel: { value: 1 },
      uSurface: { value: new THREE.Vector3() }, uLime: { value: new THREE.Vector3() }, uInk: { value: new THREE.Vector3() },
    };
    const screenMat = new THREE.ShaderMaterial({ uniforms, vertexShader: screenVertex, fragmentShader: screenFragment, transparent: true, depthWrite: false });
    const screenMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), screenMat);
    const group = new THREE.Group();
    group.add(screenMesh);

    const subCanvas = document.createElement('canvas'); subCanvas.width = 1024; subCanvas.height = 160;
    const subTex = new THREE.CanvasTexture(subCanvas); subTex.colorSpace = THREE.SRGBColorSpace;
    const subMat = new THREE.MeshBasicMaterial({ map: subTex, transparent: true, depthWrite: false, toneMapped: false });
    const subMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), subMat);
    subMesh.renderOrder = 2;
    group.add(subMesh);

    return { R, alphaTex, tiles, uniforms, screenMat, screenMesh, group, subCanvas, subTex, subMat, subMesh, pal: PK.map(() => new THREE.Color()) };
  }, [N]);

  useEffect(() => () => {
    objects.tiles.geometry.dispose(); (objects.tiles.material as THREE.Material).dispose(); objects.alphaTex.dispose();
    objects.screenMesh.geometry.dispose(); objects.screenMat.dispose();
    objects.subMesh.geometry.dispose(); objects.subMat.dispose(); objects.subTex.dispose();
  }, [objects]);

  // Everything the frame loop needs, kept in one closure.
  const loop = useMemo(() => {
    const { R, tiles, uniforms: U, group, screenMesh, subCanvas, subTex, subMat, subMesh, pal } = objects;
    const root = document.documentElement;
    const mq = window.matchMedia('(max-width: 820px)');
    const st = {
      mobile: mq.matches, VW: 24.66, VH: 13.87, cw: 1, ch: 1, w: 0, h: 0,
      stage: story.stageTarget, time: 0, subText: null as string | null, subFont: "'Be Vietnam Pro', sans-serif",
      ptr: { x: 0, y: 0 }, cmpRect: { x: 0, y: 0, w: 1, h: 1 },
    };
    const LAY: Layout[] = [], ANC: (Rect | null)[] = [];
    const L = { ...BASE } as Layout;
    const A: Pose = { x: 0, y: 0, z: 0, sx: 1, sy: 1, r: 0, c: 0 }, B: Pose = { ...A };
    const els: Record<string, Element | null> = {};
    const find = (sel: string) => { let el = els[sel]; if (!el || !el.isConnected) el = els[sel] = document.querySelector(sel); return el; };

    const readTheme = () => {
      const s = getComputedStyle(root);
      PK.forEach((k, i) => pal[i].set(s.getPropertyValue(`--t-${k}`).trim() || '#888888'));
      hexVec(s.getPropertyValue('--surface'), U.uSurface.value);
      hexVec('#D7FF61', U.uLime.value);
      hexVec(s.getPropertyValue('--t-ink'), U.uInk.value);
      const f = s.getPropertyValue('--font-bvp').trim();
      if (f) st.subFont = f;
      st.subText = null;
    };

    const toWorld = (r: DOMRect): Rect => ({
      x: ((r.left + r.width / 2) / st.cw * 2 - 1) * st.VW / 2,
      y: -((r.top + r.height / 2) / st.ch * 2 - 1) * st.VH / 2,
      w: r.width / st.cw * st.VW,
      h: r.height / st.ch * st.VH,
    });
    const ancRect = (name: string) => {
      const el = find(`[data-anc="${name}"]`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return r.width ? toWorld(r) : null;
    };
    const freeLayout = (k: number): Layout => {
      const d = D[k];
      if (!st.mobile) return d;
      const top = st.VH * 0.24, w = Math.min(st.VW * 0.88, 7.2);
      const m = { ...d, x: 0, y: top, z: 0, ry: 0, w };
      if (k === 3 || k === 4) m.w = Math.min(st.VW * 0.94, 7.6);
      if (k === 7) { m.y = top + 1.4; m.z = -8; }
      if (k === 8) m.w = w * 0.8;
      return m;
    };
    const layoutFor = (k: number): Layout => {
      const d = D[k];
      if (!d.hole) return freeLayout(k);
      const el = find(`[data-hole="${d.hole}"]`) as HTMLElement | null;
      const r = el?.getBoundingClientRect();
      if (!el || !r || !r.width) return { ...D[0], op: 0 };
      const w = toWorld(r);
      const radPx = Number(el.dataset.r || 0) * (r.width / (el.offsetWidth || r.width));
      return { ...d, x: w.x, y: w.y, z: 0, w: w.w, a: r.width / r.height, ry: 0, al: 1, rad: radPx / Math.min(r.width, r.height) };
    };

    const backdrop = (i: number, o: Pose) => {
      o.x = (R[i * 6] - 0.5) * st.VW * 1.7; o.y = (R[i * 6 + 1] - 0.5) * st.VH * 1.5; o.z = -26 + R[i * 6 + 2] * 8;
      o.sx = o.sy = 0.55; o.r = 0; o.c = 0;
    };
    const form = (k: number, i: number, t: number, o: Pose) => {
      const r1 = R[i * 6], r2 = R[i * 6 + 1], r3 = R[i * 6 + 2], r4 = R[i * 6 + 3], r5 = R[i * 6 + 5];
      const Lk = LAY[k], h = Lk.w / Lk.a, VW = st.VW, VH = st.VH;
      switch (k) {
        case 0: {
          o.x = -VW * 0.5 + r1 * VW * 1.1; o.y = (r2 - 0.5) * VH * 1.05; o.z = -16 + r3 * 19;
          if (!st.mobile && o.x < 0 && o.z > -5) o.z = -5 - r4 * 8;
          o.x += Math.sin(t * 0.15 + r4 * 6.28) * 0.45; o.y += Math.cos(t * 0.12 + r1 * 6.28) * 0.35;
          o.sx = o.sy = 0.55 + r4; o.r = (r2 - 0.5) * 0.7 + Math.sin(t * 0.1 + r3 * 6) * 0.1;
          o.c = r5 < 0.12 ? 2 : r5 < 0.19 ? 3 : r5 < 0.22 ? 4 : r5 < 0.235 ? 5 : 0;
          return;
        }
        case 1: {
          const An = ANC[1];
          if (r5 > 0.55 || !An) return backdrop(i, o);
          const xEnd = An.x - An.w * 0.5 + 0.3, xStart = -VW * 0.5 - 2, u = (r1 + t * 0.04) % 1;
          o.x = xStart + (xEnd - xStart) * u;
          o.y = Lk.y + Math.sin(u * 5.5 + 1) * 1.4 * (1 - u) + (r2 - 0.5) * 0.8 * (1 - u * 0.8);
          o.z = -1.5 + (r3 - 0.5) * 2 * (1 - u);
          o.sx = o.sy = (0.6 + r4 * 0.5) * (1 - sstep(0.92, 1, u)); o.r = 0;
          o.c = r4 < 0.45 ? 2 : r4 < 0.6 ? 3 : 1;
          return;
        }
        case 2: {
          const An = ANC[2];
          if (r5 > 0.7 || !An) return backdrop(i, o);
          const lane = i % 8, u = (r1 + t * (0.1 + lane * 0.012)) % 1;
          const xStart = -VW * 0.5 - 2, xEnd = An.x - An.w * 0.5 + 0.3;
          o.x = xStart + (xEnd - xStart) * u;
          o.y = Lk.y + (lane - 3.5) * (0.9 - 0.75 * u) * (st.mobile ? 0.6 : 1);
          o.z = -1.2 - (1 - u) * 1.2;
          const s = 0.75 * (1 - sstep(0.9, 1, u)); o.sx = s * 1.1; o.sy = s * 0.8; o.r = 0;
          o.c = lane % 3 === 0 ? 2 : lane % 3 === 1 ? 3 : 1;
          return;
        }
        case 3: {
          if (r5 > 0.5) return backdrop(i, o);
          const m = 0.55 + r2 * 0.6, pw = Lk.w + 2 * m, ph = h + 2 * m;
          let d = ((r1 + t * 0.006) % 1) * 2 * (pw + ph), px: number, py: number;
          if (d < pw) { px = -pw / 2 + d; py = ph / 2; }
          else if ((d -= pw) < ph) { px = pw / 2; py = ph / 2 - d; }
          else if ((d -= ph) < pw) { px = pw / 2 - d; py = -ph / 2; }
          else { d -= pw; px = -pw / 2; py = -ph / 2 + d; }
          o.x = Lk.x + px * Math.cos(Lk.ry); o.y = Lk.y + py; o.z = Lk.z - 0.6 - r3 * 0.8 - px * Math.sin(Lk.ry);
          o.sx = o.sy = 0.65 + r4 * 0.3; o.r = 0;
          o.c = py > 0 ? (r4 < 0.5 ? 5 : 4) : (r4 < 0.6 ? 3 : 0);
          return;
        }
        case 4: {
          if (i >= 510) return backdrop(i, o);
          const col = i % 30, row = Math.floor(i / 30), gw = Lk.w * 1.5, gh = h * 1.5;
          o.x = Lk.x + ((col + 0.5) / 30 - 0.5) * gw; o.y = Lk.y + ((row + 0.5) / 17 - 0.5) * gh;
          o.z = Lk.z - 3 + Math.sin(t * 0.8 + col * 0.3 + row * 0.25) * 0.18;
          o.sx = (gw / 30) / TW * 0.8; o.sy = (gh / 17) / TH * 0.8; o.r = 0;
          const hh = hash2(col, row);
          o.c = row > 8 ? (hh < 0.4 ? 5 : hh < 0.7 ? 4 : 0) : (hh < 0.45 ? 3 : 0);
          return;
        }
        case 5: {
          const An = ANC[5];
          if (r5 > 0.45 || !An) return backdrop(i, o);
          const f = (r1 + t * 0.07) % 1, ang = r2 * 6.2832, rad = An.h * 0.45 + f * An.h * 0.75;
          o.x = An.x + Math.cos(ang) * rad; o.y = An.y + Math.sin(ang) * rad * 0.85; o.z = -2 - r3;
          o.sx = o.sy = 0.38 * (1 - f) + 0.06; o.r = 0;
          o.c = r4 < 0.45 ? 3 : r4 < 0.55 ? 2 : 0;
          return;
        }
        case 6: {
          // Segments stream into the vault window and pass a "gate": smaller (re-encoded) and ink (encrypted).
          const An = ANC[6];
          if (r5 > 0.6 || !An) return backdrop(i, o);
          const u = (r1 + t * 0.05) % 1, xStart = -VW * 0.5 - 2, xEnd = An.x - An.w * 0.5 + 0.4;
          const g = sstep(0.5, 0.75, u);
          o.x = xStart + (xEnd - xStart) * u;
          o.y = An.y + (r2 - 0.5) * (st.mobile ? 2.4 : 4.2) * (1 - 0.75 * g);
          o.z = -1.4 - (r3 - 0.5) * 1.6 * (1 - g);
          o.sx = o.sy = (0.95 + r4 * 0.4) * (1 - 0.55 * g) * (1 - sstep(0.93, 1, u));
          o.r = (r3 - 0.5) * 0.5 * (1 - g);
          o.c = g > 0.5 ? 1 : r4 < 0.4 ? 3 : r4 < 0.7 ? 2 : 4;
          return;
        }
        case 7: {
          const cols = 40, col = i % cols, row = Math.floor(i / cols);
          o.x = (col - (cols - 1) / 2) * (VW * 1.4 / cols); o.z = 2 - row * 1.05;
          o.y = -VH * 0.42 + Math.sin(col * 0.35 + t * 0.8) * 0.22 + Math.cos(row * 0.45 + t * 0.6) * 0.22;
          o.sx = o.sy = 0.85; o.r = 0;
          const hh = hash2(col, row); o.c = hh < 0.05 ? 2 : hh < 0.08 ? 3 : 0;
          return;
        }
        case 8: {
          const cols = st.mobile ? 34 : 56;
          if (i >= cols * 14) return backdrop(i, o);
          const col = i % cols, row = Math.floor(i / cols), level = row >> 1, up = row & 1 ? -1 : 1;
          const span = Lk.w * (st.mobile ? 1.05 : 1.25), cy = Lk.y - h / 2 - (st.mobile ? 1.0 : 1.5);
          const amp = (0.15 + 0.85 * Math.abs(Math.sin(col * 0.37 + t * 2.1) * 0.6 + Math.sin(col * 0.13 - t * 1.3) * 0.4)) * 7;
          const vis = clamp(amp - level, 0, 1);
          o.x = Lk.x + ((col + 0.5) / cols - 0.5) * span; o.y = cy + up * (level + 0.5) * 0.2; o.z = Lk.z;
          o.sx = (span / cols) / TW * 0.7 * vis; o.sy = (0.16 / TH) * vis; o.r = 0;
          o.c = col / cols < 0.5 ? 3 : 2;
          return;
        }
        default: {
          const An = ANC[9];
          if (r5 > 0.7 || !An) return backdrop(i, o);
          const ang = r1 * 6.2832 + t * 0.08, rx = An.w * 0.62 + r2 * 1.4, ry = An.h * 0.75 + r2 * 0.8;
          o.x = An.x + Math.cos(ang) * rx; o.y = An.y + Math.sin(ang) * ry * 0.6 + (r3 - 0.5) * 0.4; o.z = -1.5 + Math.sin(ang) * 1.2;
          o.sx = o.sy = 0.6 + r4 * 0.35; o.r = 0;
          o.c = r4 < 0.3 ? 2 : r4 < 0.45 ? 3 : r4 < 0.5 ? 4 : 0;
        }
      }
    };

    const sctx = subCanvas.getContext('2d')!;
    const drawSub = (text: string) => {
      if (text === st.subText) return;
      st.subText = text;
      sctx.clearRect(0, 0, 1024, 160);
      if (text) {
        let s = 54;
        const font = (px: number) => `600 ${px}px ${st.subFont}`;
        sctx.font = font(s);
        while (sctx.measureText(text).width > 960 && s > 24) { s -= 2; sctx.font = font(s); }
        sctx.textAlign = 'center'; sctx.textBaseline = 'middle'; sctx.lineJoin = 'round';
        sctx.lineWidth = Math.max(6, s * 0.2); sctx.strokeStyle = 'rgba(8,6,10,0.88)';
        sctx.strokeText(text, 512, 84);
        sctx.fillStyle = '#FFFFFF'; sctx.fillText(text, 512, 84);
      }
      subTex.needsUpdate = true;
    };
    const cueFor = (k: number, t: number) => {
      if (k === 0) return 'Grab · Sub · Watch';
      if (k === 3 && story.cues.length) return story.cues[Math.floor(t / 3.2) % story.cues.length];
      if (k === 8 && story.aiCue) {
        if (!story.motion) return story.aiCue;
        const n = Math.floor((t * 12) % (story.aiCue.length + 20));
        return story.aiCue.slice(0, Math.min(n, story.aiCue.length)) || ' ';
      }
      return '';
    };

    const corner = new THREE.Vector3();
    const screenRect = (cam: THREE.Camera) => {
      let minx = 1e9, miny = 1e9, maxx = -1e9, maxy = -1e9;
      for (const [cx, cy] of [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]]) {
        corner.set(cx, cy, 0).applyMatrix4(screenMesh.matrixWorld).project(cam);
        const sx = (corner.x + 1) / 2 * st.cw, sy = (1 - corner.y) / 2 * st.ch;
        minx = Math.min(minx, sx); maxx = Math.max(maxx, sx); miny = Math.min(miny, sy); maxy = Math.max(maxy, sy);
      }
      return { x: minx, y: miny, w: Math.max(1, maxx - minx), h: Math.max(1, maxy - miny) };
    };
    const place = (el: HTMLElement | null, on: number, r: Rect) => {
      if (!el) return false;
      if (on < 0.02) { el.style.opacity = '0'; return false; }
      el.style.transform = `translate(${r.x}px, ${r.y}px)`;
      el.style.width = `${r.w}px`; el.style.height = `${r.h}px`;
      el.style.opacity = String(on);
      return true;
    };

    const tick = (cam: THREE.PerspectiveCamera, width: number, height: number, delta: number) => {
      if (width !== st.w || height !== st.h) {
        st.w = width; st.h = height; st.cw = width; st.ch = height;
        st.mobile = mq.matches;
        cam.position.z = st.mobile ? 22 : Math.max(22, 24.66 / (2 * TANH * cam.aspect));
        cam.updateProjectionMatrix();
        st.VH = 2 * cam.position.z * TANH; st.VW = st.VH * cam.aspect;
      }
      const dt = Math.min(0.05, Math.max(0, delta));
      if (story.motion) { st.stage += (story.stageTarget - st.stage) * (1 - Math.exp(-dt * 3.6)); st.time += dt; }
      else st.stage = Math.round(story.stageTarget);
      const s = clamp(st.stage, 0, 9), a = Math.floor(s), b = Math.min(9, a + 1), f = s - a, fe = ease(f);
      LAY[a] = layoutFor(a); LAY[b] = layoutFor(b);
      ANC[a] = ANC_NAME[a] ? ancRect(ANC_NAME[a]) : null; ANC[b] = ANC_NAME[b] ? ancRect(ANC_NAME[b]) : null;
      for (const k of KEYS) L[k] = LAY[a][k] + (LAY[b][k] - LAY[a][k]) * fe;

      const arr = tiles.instanceMatrix.array as Float32Array, carr = tiles.instanceColor!.array as Float32Array;
      for (let i = 0; i < N; i++) {
        form(a, i, st.time, A); form(b, i, st.time, B);
        let tt = clamp((f - R[i * 6 + 4] * 0.35) / 0.65, 0, 1); tt = tt * tt * (3 - 2 * tt);
        const x = A.x + (B.x - A.x) * tt, y = A.y + (B.y - A.y) * tt;
        const z = A.z + (B.z - A.z) * tt + Math.sin(tt * Math.PI) * 1.4 * (R[i * 6 + 3] - 0.5);
        const sx = A.sx + (B.sx - A.sx) * tt, sy = A.sy + (B.sy - A.sy) * tt, r = A.r + (B.r - A.r) * tt;
        const c = Math.cos(r), sn = Math.sin(r), o = i * 16;
        arr[o] = c * sx; arr[o + 1] = sn * sx; arr[o + 2] = 0; arr[o + 3] = 0;
        arr[o + 4] = -sn * sy; arr[o + 5] = c * sy; arr[o + 6] = 0; arr[o + 7] = 0;
        arr[o + 8] = 0; arr[o + 9] = 0; arr[o + 10] = 1; arr[o + 11] = 0;
        arr[o + 12] = x; arr[o + 13] = y; arr[o + 14] = z; arr[o + 15] = 1;
        const ca = pal[A.c], cb = pal[B.c], ci = i * 3;
        carr[ci] = ca.r + (cb.r - ca.r) * tt; carr[ci + 1] = ca.g + (cb.g - ca.g) * tt; carr[ci + 2] = ca.b + (cb.b - ca.b) * tt;
      }
      tiles.instanceMatrix.needsUpdate = true;
      tiles.instanceColor!.needsUpdate = true;

      const free = 1 - L.al, h = L.w / L.a;
      group.position.set(L.x, L.y, L.z);
      group.rotation.set(-st.ptr.y * 0.03 * free, L.ry + st.ptr.x * 0.05 * free, 0);
      screenMesh.scale.set(L.w, h, 1);
      U.uSize.value.set(L.w, h);
      U.uRadius.value = L.rad; U.uDim.value = L.dim; U.uSplitOn.value = L.split; U.uOpacity.value = L.op; U.uBezel.value = L.bz;
      U.uTime.value = st.time;
      let split = story.splitAnim ?? 0.5;
      if (story.splitOverride != null) { if (Math.abs(s - 4) > 0.6) story.splitOverride = null; else split = story.splitOverride; }
      U.uSplit.value = split;

      drawSub(cueFor(Math.round(s), st.time));
      subMat.opacity = L.sub * L.op; subMesh.visible = L.sub > 0.01;
      const sw = L.w * 0.86, shh = (sw * 160) / 1024;
      subMesh.scale.set(sw, shh, 1);
      subMesh.position.set(0, -h / 2 + shh * 0.5 + h * L.suby, 0.01);

      const kk = 1 - Math.exp(-dt * 3);
      const tx = st.mobile ? 0 : st.ptr.x * 0.5 * free, ty = st.mobile ? 0 : -st.ptr.y * 0.3 * free;
      cam.position.x += (tx - cam.position.x) * kk;
      cam.position.y += (ty - cam.position.y) * kk;
      if (L.al > 0.98) { cam.position.x = tx; cam.position.y = ty; }
      cam.lookAt(cam.position.x * (1 - free), cam.position.y * (1 - free), 0);
      cam.updateMatrixWorld();
      group.updateMatrixWorld();

      const sr = L.split > 0.02 || L.pui > 0.02 ? screenRect(cam) : null;
      const cmp = find('#cmp') as HTMLElement | null, handle = find('#cmpHandle') as HTMLElement | null;
      if (place(cmp, L.split, sr || st.cmpRect) && cmp && handle) {
        if (sr) st.cmpRect = sr;
        handle.style.left = `${split * 100}%`;
        const live = L.split > 0.6;
        cmp.classList.toggle('live', live);
        handle.tabIndex = live ? 0 : -1;
      } else if (cmp && handle) { cmp.classList.remove('live'); handle.tabIndex = -1; }
      place(find('#pui') as HTMLElement | null, L.pui, sr || st.cmpRect);
    };

    return { st, tick, readTheme };
  }, [objects, N]);

  useEffect(() => {
    const { st, readTheme } = loop;
    readTheme();
    const mo = new MutationObserver(readTheme);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const mql = matchMedia('(prefers-color-scheme: light)');
    mql.addEventListener('change', readTheme);
    document.fonts?.ready.then(readTheme);
    const onPtr = (e: PointerEvent) => { st.ptr.x = (e.clientX / window.innerWidth) * 2 - 1; st.ptr.y = (e.clientY / window.innerHeight) * 2 - 1; };
    window.addEventListener('pointermove', onPtr, { passive: true });

    // Before/after handle on the sharpen chapter: drag or arrow keys.
    const handle = document.getElementById('cmpHandle');
    const onDown = (e: PointerEvent) => {
      if (!handle) return;
      handle.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent) => { story.splitOverride = clamp((ev.clientX - st.cmpRect.x) / st.cmpRect.w, 0.04, 0.96); };
      const up = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up); };
      handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', up); handle.addEventListener('pointercancel', up);
    };
    const onKey = (e: KeyboardEvent) => {
      const cur = story.splitOverride ?? story.splitAnim ?? 0.5;
      if (e.key === 'ArrowLeft') { story.splitOverride = clamp(cur - 0.05, 0.04, 0.96); e.preventDefault(); }
      if (e.key === 'ArrowRight') { story.splitOverride = clamp(cur + 0.05, 0.04, 0.96); e.preventDefault(); }
    };
    handle?.addEventListener('pointerdown', onDown);
    handle?.addEventListener('keydown', onKey);
    return () => {
      mo.disconnect();
      mql.removeEventListener('change', readTheme);
      window.removeEventListener('pointermove', onPtr);
      handle?.removeEventListener('pointerdown', onDown);
      handle?.removeEventListener('keydown', onKey);
    };
  }, [loop]);

  useFrame((state, delta) => {
    loop.tick(state.camera as THREE.PerspectiveCamera, size.width, size.height, delta);
  });

  return (
    <>
      <primitive object={objects.tiles} />
      <primitive object={objects.group} />
    </>
  );
}

function hasWebGL() {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch {
    return false;
  }
}

export default function Stage() {
  const [mode, setMode] = useState<'wait' | 'on' | 'off'>('wait');
  const [mobile, setMobile] = useState(false);
  useEffect(() => {
    const ok = hasWebGL();
    if (!ok) document.documentElement.classList.add('no-webgl');
    setMobile(matchMedia('(max-width: 820px)').matches);
    setMode(ok ? 'on' : 'off');
  }, []);
  if (mode !== 'on') return null;
  return (
    <div id="stage" aria-hidden="true">
      <Canvas
        flat
        dpr={[1, mobile ? 1.5 : 1.75]}
        gl={{ antialias: true, alpha: true, powerPreference: 'high-performance' }}
        camera={{ fov: 35, near: 0.1, far: 300, position: [0, 0, 22] }}
        style={{ pointerEvents: 'none' }}
        onCreated={({ gl }) => gl.setClearColor(0x000000, 0)}
      >
        <World mobileAtStart={mobile} />
      </Canvas>
    </div>
  );
}
