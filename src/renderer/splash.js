// Launch screen (approved 2026-12-05): the duytheegg golden egg cracks, its lid pops and the ViSUBLY tile hatches
// (logo A), then the egg-dot wordmark (logo C). About 2.4 s once per launch; a click or any key skips it; with
// "reduce motion" the finished logo shows briefly. Giáng sinh / Tết Dương lịch / Tết Âm lịch looks by date (season.js).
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
  let greet = "";
  if (season === "xmas") {
    decor = bits(16, "sp-snow", (i) => `left:${Math.round(rnd(i, 1) * 100)}%;animation-delay:${(-rnd(i, 2) * 3).toFixed(2)}s;width:${3 + Math.round(rnd(i, 3) * 4)}px;height:${3 + Math.round(rnd(i, 3) * 4)}px`);
    lidDecor = `<svg viewBox="0 0 200 260" aria-hidden="true"><polyline points="${CRACK}" fill="none" stroke="#FFFFFF" stroke-width="16" stroke-linejoin="round" stroke-linecap="round" transform="translate(0 -6)"></polyline><circle cx="150" cy="22" r="17" fill="#FFFFFF"></circle></svg>`;
  } else if (season === "lunar") {
    decor = bits(12, "sp-petal", (i) => `left:${Math.round(rnd(i, 4) * 100)}%;animation-delay:${(-rnd(i, 5) * 3).toFixed(2)}s`)
      + `<i class="sp-lantern" style="left:12%"></i><i class="sp-lantern" style="right:14%;animation-delay:-1.2s"></i>`;
    lidDecor = `<svg viewBox="0 0 200 260" aria-hidden="true"><polyline points="${CRACK}" fill="none" stroke="#F3D58E" stroke-width="6" stroke-linejoin="round" transform="translate(0 -4)"></polyline><path d="M70 70 C90 50 112 46 132 30" fill="none" stroke="#6B3A1A" stroke-width="4" stroke-linecap="round"></path><circle cx="96" cy="52" r="9" fill="#F9C623"></circle><circle cx="118" cy="40" r="8" fill="#F9C623"></circle><circle cx="80" cy="64" r="7" fill="#F9C623"></circle></svg>`;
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
          <span class="sp-shell sp-bottom"></span>
          <span class="sp-lid"><span class="sp-shell sp-top"></span>${lidDecor}</span>
          <svg class="sp-crack" viewBox="0 0 200 260"><polyline points="${CRACK}" fill="none" stroke="#4A3210" stroke-width="5" stroke-linejoin="round" stroke-dasharray="320"></polyline></svg>
        </div>
      </div>
      <div class="sp-words">
        <span class="sp-word wm">V<span class="wm-i">ı<span class="wm-dot sp-dot"></span></span>SUBLY</span>
        <span class="sp-tag">GRAB · SUB · WATCH</span>
        ${greet ? `<span class="sp-greet">${greet}</span>` : ""}
      </div>
    </div>`;
  document.body.appendChild(el);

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
