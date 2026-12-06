// Kho riêng: full-screen lock / unlock animation and the egg of the PIN screen (design: VaultLockFx board).
// Lock: the egg closes, two steel chains wind round it, the padlock drops in and clicks shut.
// Unlock: the keyhole lights up, the padlock falls away, the egg bursts and breaks the chains.
// The overlay lives outside #app-root, so the app's frequent re-renders never restart it.
// Nothing here uses backdrop-filter or mix-blend-mode: they switch RTX Video Super Resolution off.
"use strict";

const VFX_LOCK_MS = 1900;
const VFX_UNLOCK_MS = 1700;
const VFX_REDUCED_MS = 500;
const VFX_HERO_SCALE = 0.8; // the egg of the PIN screen

// ---- chain geometry: two belts on the egg (piecewise ellipsoid), only the front half is drawn -----------
// Egg: centre (100,156); rx 100; ry 156 above the centre, 104 below; rz 100. Both belt planes go through F.
const vfxGeo = (() => {
  const inside = (p) => {
    const dx = (p[0] - 100) / 100;
    const dy = (p[1] - 156) / (p[1] < 156 ? 156 : 104);
    const dz = p[2] / 100;
    return dx * dx + dy * dy + dz * dz;
  };
  const add = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
  const norm = (a) => { const l = Math.hypot(...a); return a.map((v) => v / l); };
  const r2 = (n) => +n.toFixed(2);
  const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const lerp = (a, b, t) => { const A = hex(a); const B = hex(b); return `#${A.map((v, i) => Math.round(v + (B[i] - v) * t).toString(16).padStart(2, "0")).join("")}`; };
  const F = [100, 148, 100 * Math.sqrt(1 - ((148 - 156) / 156) ** 2)];
  const PITCH = 15;

  function beltArc(alphaDeg, betaDeg) {
    const a = (alphaDeg * Math.PI) / 180;
    const b = (betaDeg * Math.PI) / 180;
    const t1 = [Math.cos(a), Math.sin(a), 0];
    const pd = [-Math.sin(a), Math.cos(a), 0];
    const g = norm([-Math.sin(b) * pd[0], -Math.sin(b) * pd[1], -Math.cos(b)]);
    const O = add(F, g, 90);
    const N = 720;
    const loop = [];
    for (let i = 0; i < N; i++) {
      const th = (i / N) * Math.PI * 2;
      const d = add(t1.map((v) => v * Math.cos(th)), g, Math.sin(th));
      let lo = 0;
      let hi = 400;
      for (let k = 0; k < 36; k++) { const m = (lo + hi) / 2; if (inside(add(O, d, m)) < 1) lo = m; else hi = m; }
      loop.push(add(O, d, lo));
    }
    const s = loop.findIndex((p) => p[2] < 0);
    const rot = loop.slice(s).concat(loop.slice(0, s));
    const st = rot.findIndex((p) => p[2] >= 0);
    let en = st;
    while (en < rot.length && rot[en][2] >= 0) en++;
    const arc = rot.slice(st, en);
    if (arc[0][0] > arc[arc.length - 1][0]) arc.reverse();
    return arc;
  }

  function resample(arc) {
    const cum = [0];
    for (let i = 1; i < arc.length; i++) cum.push(cum[i - 1] + Math.hypot(arc[i][0] - arc[i - 1][0], arc[i][1] - arc[i - 1][1], arc[i][2] - arc[i - 1][2]));
    const total = cum[cum.length - 1];
    const at = (s) => {
      const i = cum.findIndex((c) => c >= s);
      if (i <= 0) return arc[Math.max(i, 0)];
      const t = (s - cum[i - 1]) / (cum[i] - cum[i - 1]);
      return add(arc[i - 1], [arc[i][0] - arc[i - 1][0], arc[i][1] - arc[i - 1][1], arc[i][2] - arc[i - 1][2]], t);
    };
    // One link sits on the crossing point F.
    let fi = 0;
    let best = 1e9;
    arc.forEach((p, i) => { const d = Math.hypot(p[0] - F[0], p[1] - F[1]); if (d < best) { best = d; fi = i; } });
    const s0 = cum[fi] % PITCH;
    const out = [];
    for (let s = s0 + PITCH * 0.5; s < total - PITCH * 0.35; s += PITCH) {
      const p = at(s);
      const q0 = at(Math.max(0, s - PITCH * 0.5));
      const q1 = at(Math.min(total, s + PITCH * 0.5));
      const proj = Math.hypot(q1[0] - q0[0], q1[1] - q0[1]);
      out.push({ x: p[0], y: p[1], z: p[2], ang: (Math.atan2(q1[1] - q0[1], q1[0] - q0[0]) * 180) / Math.PI, fs: Math.min(1, proj / PITCH) });
    }
    return out;
  }

  // Links facing us are lighter; links at the sides are foreshortened and darker.
  function linkSvg(L, i, d) {
    const zf = Math.max(0, Math.min(1, L.z / 100));
    const dark = lerp("#16191d", "#2e343b", zf);
    const mid = lerp("#59616b", "#c3cad2", Math.pow(zf, 0.7));
    const hi = lerp("#7d858f", "#f4f6f8", zf);
    const len = PITCH * L.fs;
    let s = `<g transform="translate(${r2(L.x)} ${r2(L.y)}) rotate(${r2(L.ang)})"><g class="vfx-lnk" style="--d:${r2(d)}s">`;
    if (i % 2 === 0) {
      const rx = Math.max(1.6, len * 0.64);
      const ry = 6;
      s += `<ellipse rx="${r2(rx)}" ry="${ry}" fill="none" stroke="${dark}" stroke-width="5"/><ellipse rx="${r2(rx)}" ry="${ry}" fill="none" stroke="${mid}" stroke-width="2.9"/><path d="M${r2(-rx * 0.55)},${r2(-ry * 0.8)} Q0,${r2(-ry * 1.12)} ${r2(rx * 0.55)},${r2(-ry * 0.8)}" fill="none" stroke="${hi}" stroke-width="1" stroke-linecap="round"/>`;
    } else {
      const w = Math.max(2, len);
      s += `<rect x="${r2(-w / 2)}" y="-2.8" width="${r2(w)}" height="5.6" rx="2.8" fill="${dark}"/><rect x="${r2(-w / 2 + 0.9)}" y="-1.5" width="${r2(Math.max(0.5, w - 1.8))}" height="2.6" rx="1.3" fill="${mid}"/><rect x="${r2(-w / 2 + 1.6)}" y="-1.3" width="${r2(Math.max(0.3, w - 3.2))}" height="0.8" rx="0.4" fill="${hi}"/>`;
    }
    return `${s}</g></g>`;
  }

  let belts = null;
  // Lock timing (fraction of 1.9 s): chain A winds 0.33 → 0.50, chain B 0.40 → 0.57.
  function chainSvg(p) {
    if (!belts) belts = [beltArc(27, 24), beltArc(-27, 24)].map((arc) => ({ arc, links: resample(arc) }));
    let shadow = "";
    let groups = "";
    belts.forEach(({ arc, links }, ci) => {
      const pts = arc.filter((_, i) => i % 3 === 0).map((q) => `${r2(q[0] + 2.5)},${r2(q[1] + 3.5)}`).join(" ");
      shadow += `<polyline points="${pts}" fill="none" stroke="#3b2608" stroke-opacity="0.38" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>`;
      const n = links.length;
      const t0 = ci === 0 ? 0.33 : 0.4;
      let left = "";
      let right = "";
      links.forEach((lk, i) => {
        const order = ci === 0 ? i : n - 1 - i;
        const svg = linkSvg(lk, i, 1.9 * (t0 + (0.17 * order) / Math.max(1, n - 1)));
        if (lk.x < 100) left += svg;
        else right += svg;
      });
      groups += `<g class="vfx-hl">${left}</g><g class="vfx-hr">${right}</g>`;
    });
    return `<svg class="vfx-chains" width="200" height="260" viewBox="0 0 200 260" aria-hidden="true"><defs><clipPath id="${p}-ec"><path d="M0,156 A100,156 0 0 1 200,156 A100,104 0 0 1 0,156 Z"/></clipPath></defs><g class="vfx-csh" clip-path="url(#${p}-ec)">${shadow}</g>${groups}</svg>`;
  }

  function shackleSvg() {
    return `<svg width="58" height="66" viewBox="0 0 58 66" aria-hidden="true"><path class="vfx-shk" d="M16 32V21a13 13 0 0 1 26 0v11" fill="none" stroke="#1d2126" stroke-width="9.5" stroke-linecap="round"/><path class="vfx-shk" d="M16 32V21a13 13 0 0 1 26 0v11" fill="none" stroke="#aab2bb" stroke-width="5.6" stroke-linecap="round"/><path class="vfx-shk" d="M18.5 24 a10.5 10.5 0 0 1 9 -12" fill="none" stroke="#eef1f4" stroke-width="1.4" stroke-linecap="round"/></svg>`;
  }

  function bodySvg(p) {
    return `<svg width="58" height="66" viewBox="0 0 58 66" aria-hidden="true"><defs><linearGradient id="${p}-pb" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#a7afb8"/><stop offset="0.45" stop-color="#5d656e"/><stop offset="1" stop-color="#2a2f35"/></linearGradient></defs><rect x="4.5" y="28.5" width="49" height="36" rx="10" fill="#15181c"/><rect x="5.5" y="29.5" width="47" height="34" rx="9" fill="url(#${p}-pb)"/><rect x="10" y="32" width="38" height="5" rx="2.5" fill="#ffffff" opacity="0.32"/><circle class="vfx-kh" cx="29" cy="45" r="4.8" fill="#121417"/><rect class="vfx-kh" x="27" y="47" width="4" height="9" rx="2" fill="#121417"/></svg>`;
  }

  return { chainSvg, shackleSvg, bodySvg };
})();

// Deterministic "random" numbers, so the fragments fly the same way every time.
function vfxRnd(i, k) {
  const x = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

/** The egg: shell halves, seam, chains and padlock. p = prefix for the SVG ids; overlay = the burst parts too. */
function vaultEggHtml(p, overlay = false) {
  const rays = overlay
    ? Array.from({ length: 12 }, (_, i) => `<span style="background:${i % 2 ? "#F3D58E" : "#D7FF61"};transform:rotate(${i * 30}deg)"></span>`).join("")
    : "";
  const frags = overlay
    ? Array.from({ length: 12 }, (_, i) => {
      const a = (i / 12) * Math.PI * 2 + vfxRnd(i, 1) * 0.5;
      const d = 170 + vfxRnd(i, 2) * 150;
      return `<span class="vfx-frag" style="--dx:${Math.round(Math.cos(a) * d)}px;--dy:${Math.round(Math.sin(a) * d)}px;--r:${Math.round(vfxRnd(i, 3) * 540 - 270)}deg"></span>`;
    }).join("")
    : "";
  return `
    <div class="vegg">
      <div class="vfx-ebody">
        ${overlay ? `<div class="vfx-eglow"></div><div class="vfx-erays">${rays}</div>` : ""}
        <div class="vfx-rim"></div>
        <div class="vfx-shell vfx-bottom"></div>
        <div class="vfx-lid"><div class="vfx-shell vfx-top"></div></div>
        <svg class="vfx-seamsvg" width="200" height="260" viewBox="0 0 200 260" aria-hidden="true"><polyline class="vfx-seam" points="0,136 40,118 60,140 82,116 104,142 126,116 148,140 168,120 200,134" fill="none" stroke="#4A3210" stroke-width="5" stroke-linejoin="round"/></svg>
        <div class="vfx-plock">${vfxGeo.shackleSvg()}</div>
        ${vfxGeo.chainSvg(p)}
        <div class="vfx-plock">${vfxGeo.bodySvg(p)}${overlay ? '<span class="vfx-ring"></span>' : ""}</div>
        ${frags}
      </div>
    </div>`;
}

// ---- the overlay ----------------------------------------------------------------------------------------

let vfxRun = null; // { kind, el, timers, onEnd }

function vaultFxActive() {
  return Boolean(vfxRun);
}

function vfxReducedMotion() {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/** Where the egg lands (lock) or starts from (unlock): the PIN screen egg, else the "Kho riêng" sidebar item. */
function vfxTarget(mover, baseScale) {
  const m = mover.getBoundingClientRect();
  const hero = document.querySelector("[data-vault-hero]");
  let r = hero && hero.getClientRects().length ? hero.getBoundingClientRect() : null;
  let scale = r && r.height ? r.height / 260 : VFX_HERO_SCALE; // 0.8, or 0.6 on a short window
  if (!r || !r.width) {
    const nav = document.querySelector('.nav-item[data-screen="vault"] svg');
    r = nav ? nav.getBoundingClientRect() : null;
    scale = 0.09;
  }
  if (!r || !r.width) return null;
  return { dx: r.left + r.width / 2 - m.left, dy: r.top + r.height / 2 - m.top, s: scale / baseScale };
}

/**
 * Plays the animation. kind: "lock" | "unlock". onEnd(skipped) runs once when it is over (or skipped by a
 * click / key). Returns false when it did not start.
 */
function vaultFxPlay(kind, { onEnd } = {}) {
  vaultFxStop(false);
  const reduced = vfxReducedMotion();
  const total = reduced ? VFX_REDUCED_MS : kind === "lock" ? VFX_LOCK_MS : VFX_UNLOCK_MS;
  // Egg scale: 1.25 on a normal window, smaller on a short one so the text still fits under it.
  const baseScale = Math.max(0.7, Math.min(1.25, (window.innerHeight * 0.48) / 260));
  const el = document.createElement("div");
  el.className = `vfx ${kind === "lock" ? "is-lock" : "is-unlock"}${reduced ? " is-reduced" : ""}`;
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  el.style.setProperty("--vfx-s", String(baseScale));
  el.style.setProperty("--vfx-text-top", `calc(44% + ${Math.round(130 * baseScale + 26)}px)`);
  el.innerHTML = `
    <div class="vfx-bg"></div>
    <div class="vfx-mover">${vaultEggHtml(`vfx${Date.now() % 100000}`, true)}</div>
    <div class="vfx-text">${kind === "lock"
      ? "<strong>Đã khoá Kho riêng</strong><span>Video trong Kho cần mã PIN để xem</span>"
      : "<strong>Đã mở khoá</strong><span>Chào mừng trở lại Kho riêng</span>"}</div>`;
  document.body.appendChild(el);
  const run = { kind, el, timers: [], onEnd, anims: [] };
  vfxRun = run;
  const mover = el.querySelector(".vfx-mover");
  if (!reduced) {
    if (kind === "unlock") {
      // From the PIN screen egg to the middle of the window.
      const t = vfxTarget(mover, baseScale);
      if (t) run.anims.push(mover.animate([
        { transform: `translate(${t.dx}px, ${t.dy}px) scale(${t.s})` },
        { transform: "none" }
      ], { duration: total * 0.14, easing: "cubic-bezier(.3,.7,.3,1)", fill: "both" }));
    } else {
      // The PIN screen appears behind the overlay meanwhile: measure it just before the egg flies there.
      run.timers.push(setTimeout(() => {
        if (vfxRun !== run) return;
        const t = vfxTarget(mover, baseScale);
        if (t) run.anims.push(mover.animate([
          { transform: "none" },
          { transform: `translate(${t.dx}px, ${t.dy}px) scale(${t.s})` }
        ], { delay: total * 0.04, duration: total * 0.16, easing: "cubic-bezier(.3,.7,.3,1)", fill: "forwards" }));
      }, total * 0.8));
    }
  }
  run.timers.push(setTimeout(() => { if (vfxRun === run) vaultFxStop(false); }, total + 30));
  return true;
}

/** Ends the animation now. skipped = the user cut it short. */
function vaultFxStop(skipped = true) {
  const run = vfxRun;
  if (!run) return;
  vfxRun = null;
  run.timers.forEach(clearTimeout);
  run.anims.forEach((a) => { try { a.cancel(); } catch { /* already gone */ } });
  run.el.remove();
  if (typeof run.onEnd === "function") run.onEnd(skipped);
}

// Any click or key cuts it short (the key still reaches the PIN field, so typing can start right away).
document.addEventListener("pointerdown", (event) => {
  if (vfxRun && event.target && event.target.closest && event.target.closest(".vfx")) {
    event.preventDefault();
    vaultFxStop(true);
  }
}, true);
document.addEventListener("keydown", (event) => {
  if (!vfxRun || ["Control", "Shift", "Alt", "Meta"].includes(event.key)) return;
  if (event.key === "Escape") event.preventDefault();
  vaultFxStop(true);
}, true);
