'use client';
import { gsap } from 'gsap';
import { click, useScene, type SceneApi } from './useScene';

// Chrome + ViSUBLY Grabber popup -> 127.0.0.1 -> the app's "Tải video này?" dialog.
// Rebuilt from docs/media/extension-popup.png and renderCaptureDialog() in src/renderer/app.js.
const ANIMATED = '.xcursor, .xpop, .xgrab-app, .xflow, .xbeam-label, .xb-badge';

function setup(s: SceneApi) {
  const a = s.pt('[data-p="chip"]');
  const b = s.pt('.xd-head h4');
  const cx = Math.max(a.x, b.x) + 120;
  const cy = (a.y + b.y) / 2;
  s.setFlow(`M${a.x} ${a.y + 12} Q ${cx} ${cy} ${b.r + 10} ${b.y}`, '.xbeam-label', cx - 70, cy - 4);
}

function reset(s: SceneApi) {
  gsap.set(s.qa(ANIMATED), { clearProps: 'all' });
  s.qa('.pressed').forEach((e) => e.classList.remove('pressed'));
}

function build(s: SceneApi) {
  const cur = s.q('.xcursor'), pop = s.q('.xpop'), app = s.q('.xgrab-app'), flow = s.q('.xflow'), label = s.q('.xbeam-label'), badge = s.q('.xb-badge');
  const chip = s.q('[data-p="chip"]'), now = s.q('[data-p="now"]');
  const p0 = s.pt('.xb-video'), pExt = s.pt('[data-p="ext"]'), pChip = s.pt('[data-p="chip"]'), pNow = s.pt('[data-p="now"]');
  const tl = gsap.timeline({ repeat: -1, repeatDelay: 0.6 });
  tl.call(() => { chip.classList.remove('pressed'); now.classList.remove('pressed'); }, undefined, 0)
    .set(pop, { autoAlpha: 0, scale: 0.94, transformOrigin: '88% 0%' }, 0)
    .set(app, { autoAlpha: 0, y: 22 }, 0)
    .set([flow, label], { autoAlpha: 0 }, 0)
    .set(badge, { scale: 0 }, 0)
    .set(cur, { autoAlpha: 1, x: p0.x - 40, y: p0.y + 40, scale: 1 }, 0)
    .to(badge, { scale: 1, duration: 0.35, ease: 'back.out(2.5)' }, 0.5)
    .to(cur, { x: pExt.x, y: pExt.y, duration: 0.85, ease: 'power2.inOut' }, 0.7);
  click(tl, cur, 1.6);
  tl.to(pop, { autoAlpha: 1, scale: 1, duration: 0.35, ease: 'power2.out' }, 1.7)
    .to(cur, { x: pChip.x, y: pChip.y, duration: 0.75, ease: 'power2.inOut' }, 2.3);
  click(tl, cur, 3.1);
  tl.call(() => { chip.classList.add('pressed'); }, undefined, 3.15)
    .to([flow, label], { autoAlpha: 1, duration: 0.3 }, 3.2)
    .to(app, { autoAlpha: 1, y: 0, duration: 0.5, ease: 'power3.out' }, 3.8)
    .to(cur, { x: pNow.x, y: pNow.y, duration: 0.9, ease: 'power2.inOut' }, 4.4);
  click(tl, cur, 5.4);
  tl.call(() => { now.classList.add('pressed'); }, undefined, 5.45)
    .to([flow, label], { autoAlpha: 0, duration: 0.4 }, 5.9)
    .to(cur, { autoAlpha: 0, duration: 0.3 }, 6.2)
    .to({}, { duration: 0.6 }, 6.5);
  return tl;
}

export default function GrabScene({ beam }: { beam: string }) {
  const ref = useScene({ stage: 1, W: 720, H: 610, setup, build, reset });
  return (
    <div className="scene" ref={ref} aria-hidden="true">
      <div className="scene-inner">
        <div className="xwin xbrowser" data-anc="browser">
          <div className="xb-tabs"><span className="xb-tab"><i />Wild Coast · Tập 3</span><span className="xctl">– ▢ ✕</span></div>
          <div className="xb-bar"><span className="xb-nav">‹ › ⟳</span><span className="xb-url">video.example.com/wild-coast/tap-3</span><span className="xb-ext" data-p="ext"><svg><use href="#logo" /></svg><b className="xb-badge">1</b></span></div>
          <div className="xb-page">
            <div className="xb-video" data-hole="grab" data-r="0"><span className="xb-float">⤓ Tải bằng ViSUBLY</span></div>
            <div className="xb-side">{[0, 1, 2, 3].map((i) => <div className="xb-rec" key={i}><i /><span /></div>)}</div>
            <div className="xb-info"><b>Wild Coast · Tập 3</b><span>Kênh Biển Hoang · 24:18</span></div>
          </div>
        </div>
        <div className="xpop">
          <div className="xp-head"><svg><use href="#logo" /></svg>ViSUBLY Grabber<span className="xp-ok">Đã kết nối</span></div>
          <div className="xp-body">
            <div className="xp-card">
              <div className="xp-row"><span className="xp-hls">HLS</span><div className="xp-t"><b>Video 1 <em>wild-coast-tap-3.m3u8</em></b><small>video.example.com · 24:18</small></div></div>
              <div className="xp-q"><span>2160p<small>~3.5 GB</small></span><span data-p="chip">1080p<small>~1.1 GB</small></span><span>720p<small>~648 MB</small></span><span>480p<small>~324 MB</small></span></div>
            </div>
            <div className="xp-short">▸ Video ngắn / xem trước (3)</div>
          </div>
        </div>
        <div className="xwin xgrab-app">
          <div className="xtitle"><svg><use href="#logo" /></svg>Visubly Studio<span className="xctl">– ▢ ✕</span></div>
          <div className="xd">
            <div className="xd-head"><span className="xd-tag">TỪ CHROME</span><h4>Tải video này?</h4></div>
            <div className="xd-src"><span className="xd-thumb" /><div><b>Wild Coast · Tập 3</b><small>video.example.com · HLS · 24:18 · 4 chất lượng</small></div></div>
            <div className="xd-q"><span>2160p</span><span className="on">1080p</span><span>720p</span><span>480p</span></div>
            <div className="xd-foot"><span className="xd-save">Lưu vào <b>D:\Videos</b></span><span className="xbtn ghost">Bỏ qua</span><span className="xbtn">Thêm vào hàng đợi</span><span className="xbtn pri" data-p="now">⤓ Tải ngay</span></div>
          </div>
        </div>
        <svg className="xflow" width="720" height="610"><path className="glow" /><path className="dash" /></svg>
        <span className="xnote xbeam-label">{beam}</span>
        <svg className="xcursor"><use href="#cursor" /></svg>
      </div>
    </div>
  );
}
