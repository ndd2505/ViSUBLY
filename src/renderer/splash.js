// Launch screen (approved 2026-12-05): the duytheegg golden egg cracks, its lid pops and the ViSUBLY tile hatches
// (logo A), then the egg-dot wordmark (logo C). About 2.4 s once per launch; a click or any key skips it; with
// "reduce motion" the finished logo shows briefly. Giáng sinh / Tết Dương lịch / Tết Âm lịch looks by date (season.js).
// Tết Âm lịch = design B (approved 2026-12-06): the egg wrapped in lá dong and lạt tre like a bánh chưng, a gold lid with
// a red "Tết" diamond, a slowly turning Đông Sơn drum face, câu đối, bánh chưng + bánh tét, falling mai and đào petals.
(function () {
  "use strict";
  const desktop = window.visublyDesktop || {};
  const boot = desktop.boot || {};
  if (boot.splash === false || !document.body) return;
  const season = boot.season || (boot.seasonal !== false && window.visublySeason ? window.visublySeason.seasonFor(new Date()) : "normal");
  const still = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const CRACK = "0,136 40,118 60,140 82,116 104,142 126,116 148,140 168,120 200,134";
  const rnd = (i, k) => { const x = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453; return x - Math.floor(x); };
  const bits = (n, cls, style) => Array.from({ length: n }, (_, i) => `<i class="${cls}" style="${style(i)}"></i>`).join("");

  let decor = "";
  let lidDecor = "";
  let bottom = "";
  let eggExtra = "";
  let greet = "";
  if (season === "xmas") {
    decor = bits(16, "sp-snow", (i) => `left:${Math.round(rnd(i, 1) * 100)}%;animation-delay:${(-rnd(i, 2) * 3).toFixed(2)}s;width:${3 + Math.round(rnd(i, 3) * 4)}px;height:${3 + Math.round(rnd(i, 3) * 4)}px`);
    lidDecor = `<svg viewBox="0 0 200 260" aria-hidden="true"><polyline points="${CRACK}" fill="none" stroke="#FFFFFF" stroke-width="16" stroke-linejoin="round" stroke-linecap="round" transform="translate(0 -6)"></polyline><circle cx="150" cy="22" r="17" fill="#FFFFFF"></circle></svg>`;
  } else if (season === "lunar") {
    const tet = tetArt();
    decor = tet.decor;
    lidDecor = tet.lid;
    bottom = tet.bottom;
    eggExtra = tet.pops;
    if (document.fonts && document.fonts.load) document.fonts.load("31px 'Water Brush'", "Vạn Sự Như Ý Tết").catch(() => {});
  } else if (season === "newyear") {
    decor = [[18, 22], [80, 18], [70, 46]].map(([x, y], b) => `<span class="sp-burst" style="left:${x}%;top:${y}%;animation-delay:${0.9 + b * 0.25}s">${bits(8, "sp-ray", (i) => `transform:rotate(${i * 45}deg)`)}</span>`).join("")
      + bits(14, "sp-confetti", (i) => `left:${Math.round(rnd(i, 6) * 100)}%;animation-delay:${(-rnd(i, 7) * 3).toFixed(2)}s;background:${["#F3D58E", "#D7FF61", "#7FE0C0", "#FF7A6B", "#9DB8FF"][i % 5]}`);
  }

  // The year in the greeting: “Chúc mừng năm mới · Tết Đinh Mùi 2027”, “Chúc mừng năm mới 2027”, “Giáng sinh an lành 2026”.
  greet = window.visublySeason && window.visublySeason.greetingFor ? window.visublySeason.greetingFor(season, new Date()) : "";
  const el = document.createElement("div");
  el.className = `splash season-${season}${still ? " is-still" : ""}`;
  el.setAttribute("aria-hidden", "true");
  el.innerHTML = `
    <div class="sp-decor">${decor}</div>
    <div class="sp-glow"></div>
    <div class="sp-stage">
      <div class="sp-egg">
        <div class="sp-wobble">
          <img class="sp-tile" src="./assets/brand/visubly-logo.svg" alt="">
          <span class="sp-rim"></span>
          ${bottom || '<span class="sp-shell sp-bottom"></span>'}
          <span class="sp-lid"><span class="sp-shell sp-top"></span>${lidDecor}</span>
          <svg class="sp-crack" viewBox="0 0 200 260"><polyline points="${CRACK}" fill="none" stroke="#4A3210" stroke-width="5" stroke-linejoin="round" stroke-dasharray="320"></polyline></svg>
        </div>
        ${eggExtra}
      </div>
      <div class="sp-words">
        <span class="sp-word wm">V<span class="wm-i">ı<span class="wm-dot sp-dot"></span></span>SUBLY</span>
        <span class="sp-tag">GRAB · SUB · WATCH</span>
        ${greet ? `<span class="sp-greet">${greet}</span>` : ""}
      </div>
    </div>`;
  document.body.appendChild(el);

  // ---- Tết Âm lịch art (from the approved board "Màn mở app · Tết Âm lịch · bản Việt", direction B) ----
  function tetArt() {
    const f = (n) => +(+n).toFixed(2);
    const EGG = "M0,156 A100,156 0 0 1 200,156 A100,104 0 0 1 0,156 Z";
    const BRUSH = "'Water Brush', 'Dancing Script', cursive";
    const maiFlower = (x, y, r) => {
      let s = `<g transform="translate(${x} ${y}) rotate(${Math.round(rnd(x, y) * 72)})">`;
      for (let i = 0; i < 5; i++) s += `<ellipse cx="0" cy="${f(-r * 0.5)}" rx="${f(r * 0.43)}" ry="${f(r * 0.55)}" fill="url(#spt-mai)" stroke="#D98E00" stroke-width="${f(Math.max(0.35, r * 0.035))}" transform="rotate(${i * 72})"></ellipse>`;
      s += `<circle r="${f(r * 0.24)}" fill="#F59E0B"></circle>`;
      for (let i = 0; i < 9; i++) { const a = (i / 9) * Math.PI * 2 + 0.3; const ex = f(Math.cos(a) * r * 0.47), ey = f(Math.sin(a) * r * 0.47); s += `<line x1="0" y1="0" x2="${ex}" y2="${ey}" stroke="#C2410C" stroke-width="${f(r * 0.045)}" stroke-linecap="round"></line><circle cx="${ex}" cy="${ey}" r="${f(r * 0.075)}" fill="#9F1D12"></circle>`; }
      return s + "</g>";
    };
    // Lower shell: lá dong with veins, four lạt tre ties, a hoa mai sprig at its foot.
    let wrap = `<svg class="sp-wrap" viewBox="0 0 200 260" aria-hidden="true"><defs>
      <radialGradient id="spt-leaf" cx="34%" cy="30%" r="80%"><stop offset="0" stop-color="#7BC062"></stop><stop offset="0.5" stop-color="#2F7A32"></stop><stop offset="1" stop-color="#143F1B"></stop></radialGradient>
      <radialGradient id="spt-mai" cx="50%" cy="85%" r="90%"><stop offset="0" stop-color="#FFF6BF"></stop><stop offset="0.5" stop-color="#FFD43A"></stop><stop offset="1" stop-color="#F0A500"></stop></radialGradient>
      <clipPath id="spt-egg"><path d="${EGG}"></path></clipPath><clipPath id="spt-cb"><polygon points="${CRACK} 200,270 0,270"></polygon></clipPath></defs>
      <g clip-path="url(#spt-egg)"><g clip-path="url(#spt-cb)"><path d="${EGG}" fill="url(#spt-leaf)"></path>`;
    for (let k = -4; k <= 4; k++) wrap += `<path d="M${100 + k * 27},132 Q${100 + k * 21},200 ${100 + k * 6},266" fill="none" stroke="${k % 2 ? "#0F3516" : "#A9DE90"}" stroke-width="${k % 2 ? 2.2 : 1.1}" opacity="${k % 2 ? 0.55 : 0.4}"></path>`;
    const ties = ["M-6,166 Q100,194 206,166", "M-6,212 Q100,240 206,212", "M72,118 Q63,196 84,270", "M128,118 Q137,196 116,270"];
    for (const [color, width, op] of [["#8E6E38", 10, 1], ["#EAD7A2", 6.4, 1], ["#FFF6D8", 1.4, 0.8]]) wrap += ties.map((d) => `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" opacity="${op}"></path>`).join("");
    wrap += `</g></g><path d="M58,262 C42,270 22,266 4,252" fill="none" stroke="#5A3217" stroke-width="2.4" stroke-linecap="round"></path>${maiFlower(4, 250, 13)}${maiFlower(32, 268, 11)}</svg>`;

    const lid = `<svg viewBox="0 0 200 260" aria-hidden="true" style="overflow:visible"><g transform="translate(100 70) rotate(45)"><rect x="-23" y="-23" width="46" height="46" rx="3" fill="#C62828" stroke="#F3D58E" stroke-width="2.4"></rect><rect x="-18" y="-18" width="36" height="36" rx="2" fill="none" stroke="#F3D58E" stroke-width="0.8" opacity="0.7"></rect></g><text x="100" y="79" text-anchor="middle" style="font: 400 27px ${BRUSH}" fill="#FFD978">Tết</text></svg>`;

    // Đông Sơn drum face: star, rings, rows of circles, ticks and ten flying cranes.
    const R = 300;
    let drum = `<svg class="sp-drum" viewBox="-300 -300 600 600" aria-hidden="true"><g fill="none" stroke="#F3D58E" stroke-width="1.4">`;
    const star = [];
    for (let i = 0; i < 28; i++) { const a = (i * Math.PI) / 14 - Math.PI / 2; const rr = i % 2 ? R * 0.05 : R * 0.15; star.push(`${f(Math.cos(a) * rr)},${f(Math.sin(a) * rr)}`); }
    drum += `<polygon points="${star.join(" ")}" fill="#F3D58E" stroke="none"></polygon>`;
    for (const k of [0.18, 0.2, 0.31, 0.33, 0.46, 0.48, 0.63, 0.65, 0.8, 0.82, 0.97, 1]) drum += `<circle r="${f(R * k)}"></circle>`;
    const ring = (n, k, r) => { let s = ""; for (let i = 0; i < n; i++) { const a = (i / n) * Math.PI * 2; const x = f(Math.cos(a) * R * k), y = f(Math.sin(a) * R * k); s += `<circle cx="${x}" cy="${y}" r="${f(R * r)}"></circle><circle cx="${x}" cy="${y}" r="${f(R * 0.008)}" fill="#F3D58E"></circle>`; } return s; };
    const ticks = (n, k1, k2, w) => { let s = ""; for (let i = 0; i < n; i++) { const a = (i / n) * Math.PI * 2; s += `<line x1="${f(Math.cos(a) * R * k1)}" y1="${f(Math.sin(a) * R * k1)}" x2="${f(Math.cos(a) * R * k2)}" y2="${f(Math.sin(a) * R * k2)}"${w ? ` stroke-width="${w}"` : ""}></line>`; } return s; };
    drum += ring(20, 0.255, 0.032) + ticks(64, 0.34, 0.45);
    for (let i = 0; i < 10; i++) drum += `<g transform="rotate(${i * 36}) translate(${f(R * 0.555)} 0) rotate(90) scale(${f(R / 260)})"><path d="M-30,0 C-20,-6 -6,-8 6,-5 L30,-3 L8,1 C2,6 -10,6 -18,12 L-20,4 L-36,8 Z" fill="#F3D58E" stroke="none"></path><path d="M2,-6 L-4,-16 L8,-7"></path></g>`;
    drum += ring(36, 0.725, 0.03) + ticks(120, 0.83, 0.96, 1) + "</g></svg>";

    const cau = (side, words) => `<div class="sp-cau is-${side}"><i class="sp-cau-cord"></i><i class="sp-cau-rod"></i><div class="sp-cau-paper">${words.map((w) => `<span>${w}</span>`).join("")}</div><i class="sp-cau-rod"></i></div>`;

    let chung = `<svg class="sp-chung" viewBox="-8 0 160 170" aria-hidden="true"><path d="M0,44 L112,44 L112,156 L0,156 Z" fill="#2F7A32"></path><path d="M0,44 L30,14 L142,14 L112,44 Z" fill="#4E9A42"></path><path d="M112,44 L142,14 L142,126 L112,156 Z" fill="#1F5A26"></path>`;
    for (let i = 1; i < 6; i++) chung += `<path d="M${i * 19},44 L${i * 19},156" stroke="#A9DE90" stroke-width="0.9" opacity="0.35"></path>`;
    chung += '<path d="M0,44 L56,100 L112,44" fill="none" stroke="#173F1B" stroke-width="1.6" opacity="0.5"></path>';
    const lat = ["M37,44 L37,156", "M75,44 L75,156", "M37,44 L67,14", "M75,44 L105,14", "M10,34 L122,34", "M20,24 L132,24", "M122,34 L122,146", "M132,24 L132,136"];
    for (const [color, width] of [["#8E6E38", 7], ["#EAD7A2", 4.4]]) chung += lat.map((d) => `<path d="${d}" stroke="${color}" stroke-width="${width}" stroke-linecap="round"></path>`).join("");
    chung += "</svg>";

    let teT = '<svg class="sp-tet" viewBox="0 0 210 110" aria-hidden="true"><rect x="6" y="22" width="160" height="70" rx="35" fill="#2F7A32"></rect><rect x="6" y="22" width="160" height="22" rx="11" fill="#4E9A42" opacity="0.7"></rect>';
    for (let i = 0; i < 6; i++) teT += `<path d="M${30 + i * 24},22 L${18 + i * 24},92" stroke="#8E6E38" stroke-width="6"></path><path d="M${30 + i * 24},22 L${18 + i * 24},92" stroke="#EAD7A2" stroke-width="3.6"></path>`;
    teT += '<ellipse cx="170" cy="57" rx="30" ry="36" fill="#1F5A26"></ellipse><ellipse cx="170" cy="57" rx="26" ry="32" fill="#F5F0E3"></ellipse><ellipse cx="170" cy="57" rx="15" ry="19" fill="#E9B949"></ellipse><ellipse cx="170" cy="57" rx="7" ry="9" fill="#B8664A"></ellipse><ellipse cx="168" cy="54" rx="2.6" ry="3.2" fill="#F2D6C9"></ellipse></svg>';

    // Falling petals: hoa mai and hoa đào, every other one.
    const petals = Array.from({ length: 22 }, (_, i) => {
      const size = 9 + Math.round(rnd(i, 7) * 6);
      return `<i class="sp-petal${i % 2 ? " is-dao" : " is-mai"}" style="left:${Math.round(rnd(i, 6) * 96 + 2)}%;width:${size}px;height:${Math.round(size * 1.25)}px;animation-duration:${(4 + rnd(i, 8) * 3).toFixed(2)}s;animation-delay:${(-rnd(i, 9) * 6).toFixed(2)}s"></i>`;
    }).join("");
    // At the hatch: a ring of gold / pink rays and petals thrown out from the lid.
    const rays = Array.from({ length: 14 }, (_, i) => `<i class="sp-lray" style="transform:rotate(${f(i * (360 / 14))}deg);background:${i % 2 ? "#FFB3C9" : "#F3D58E"}"></i>`).join("");
    const pops = Array.from({ length: 14 }, (_, i) => {
      const a = (i / 14) * Math.PI * 2 + rnd(i, 1) * 0.4;
      const d = 150 + rnd(i, 2) * 120;
      return `<i class="sp-pop${i % 2 ? " is-dao" : ""}" style="--dx:${Math.round(Math.cos(a) * d)}px;--dy:${Math.round(Math.sin(a) * d * 0.8)}px;--r:${Math.round(rnd(i, 3) * 600 - 300)}deg"></i>`;
    }).join("");
    return {
      decor: drum + cau("left", ["Vạn", "Sự", "Như", "Ý"]) + cau("right", ["An", "Khang", "Thịnh", "Vượng"]) + chung + teT + petals,
      lid,
      bottom: wrap,
      pops: `<span class="sp-hatchburst">${rays}</span><span class="sp-pops">${pops}</span>`
    };
  }

  let done = false;
  function finish(fast) {
    if (done) return;
    done = true;
    window.removeEventListener("pointerdown", skip, true);
    window.removeEventListener("keydown", skip, true);
    el.classList.add("is-leaving");
    setTimeout(() => el.remove(), fast ? 200 : 380);
  }
  function skip() { finish(true); }
  window.addEventListener("pointerdown", skip, true);
  window.addEventListener("keydown", skip, true);
  if (!boot.splashHold) setTimeout(() => finish(false), still ? 700 : 2500);
})();
