'use client';
import { gsap } from 'gsap';
import { useScene, type SceneApi } from './useScene';

// The app's "Tải xuống" screen (docs/media/downloads.png): one row downloads 0 -> 100 %, the thumbnail
// fills segment by segment, then the row turns "Xong" and a Windows notification slides in.
const REST = { bar: '62%', meta: '62% · 149/240 đoạn · còn 0:26', sub: 'video.example.com · 1080p · 18,4 MB/s', fill: 0.62 };

function setup(s: SceneApi) {
  const grid = s.q('.xr-grid');
  if (grid.childElementCount === 144) return;
  grid.innerHTML = '';
  let seed = 7;
  for (let i = 0; i < 144; i++) {
    seed = (seed * 9301 + 49297) % 233280;
    const col = i % 16, row = Math.floor(i / 16);
    const o = (seed / 233280) * 0.55 + ((col + (8 - row) * 16) / 144) * 0.45;
    const c = document.createElement('i');
    c.dataset.o = o.toFixed(3);
    if (o < REST.fill) c.className = 'on';
    grid.appendChild(c);
  }
}

function reset(s: SceneApi) {
  gsap.set(s.q('.xtoast'), { clearProps: 'all' });
  s.q('.xr-active').classList.remove('done');
  s.q('.xr-bar i').style.width = REST.bar;
  s.q('.xr-active .xr-meta').textContent = REST.meta;
  s.q('.xr-active small').textContent = REST.sub;
  s.qa('.xr-grid i').forEach((c) => c.classList.toggle('on', Number(c.dataset.o) < REST.fill));
}

function build(s: SceneApi) {
  const toast = s.q('.xtoast'), row = s.q('.xr-active'), bar = s.q('.xr-bar i'), meta = s.q('.xr-active .xr-meta'), sub = s.q('.xr-active small');
  const cells = s.qa('.xr-grid i');
  const P = { p: 0 };
  const render = () => {
    const p = P.p, pct = Math.round(p * 100);
    bar.style.width = `${pct}%`;
    meta.textContent = `${pct}% · ${Math.round(p * 240)}/240 đoạn · còn 0:${String(Math.round((1 - p) * 68)).padStart(2, '0')}`;
    const speed = (17.4 + Math.sin(p * 31) * 1.6 + Math.sin(p * 13) * 0.8).toFixed(1).replace('.', ',');
    sub.textContent = `video.example.com · 1080p · ${speed} MB/s`;
    for (const c of cells) c.classList.toggle('on', Number(c.dataset.o) < p);
  };
  const tl = gsap.timeline({ repeat: -1, repeatDelay: 0.4 });
  tl.call(() => { row.classList.remove('done'); }, undefined, 0)
    .set(toast, { autoAlpha: 0, y: 24 }, 0)
    .fromTo(P, { p: 0 }, { p: 1, duration: 4.4, ease: 'none', onUpdate: render }, 0.2)
    .call(() => { row.classList.add('done'); meta.textContent = 'Xong · 24:18'; sub.textContent = 'Wild Coast · Tập 3.mp4 · 1080p · 1,1 GB'; }, undefined, 4.65)
    .to(toast, { autoAlpha: 1, y: 0, duration: 0.45, ease: 'power3.out' }, 4.75)
    .to({}, { duration: 1.8 }, 5.2);
  return tl;
}

export default function DownloadScene({ lanesH, lanesS }: { lanesH: string; lanesS: string }) {
  const ref = useScene({ stage: 2, W: 720, H: 560, setup, build, reset });
  return (
    <div className="scene" ref={ref} aria-hidden="true">
      <div className="scene-inner">
        <div className="xwin xdl" data-anc="dlwin">
          <div className="xtitle">ViSUBLY · Tải xuống<span className="xctl">– ▢ ✕</span></div>
          <div className="xdl-body">
            <div className="xs">
              <div className="xs-brand"><svg><use href="#logo" /></svg>ViSUBLY</div>
              <span className="xs-i">⌂ Trang chủ</span><span className="xs-i on">⤓ Tải xuống <b>1</b></span><span className="xs-i">▭ Thư viện</span><span className="xs-i">▷ Trình phát</span><span className="xs-i">≡ Phụ đề AI <em>Sắp có</em></span><span className="xs-i">⚙ Cài đặt</span>
              <div className="xs-chrome"><b>Chrome đã kết nối</b><span>Bấm “Tải bằng ViSUBLY” ngay trên video đang xem.</span></div>
            </div>
            <div className="xm">
              <h4>Tải xuống</h4><small>Lưu vào D:\Videos · tải tối đa 2 video cùng lúc</small>
              <div className="xm-paste"><span>Dán link video hoặc lệnh cURL rồi nhấn Enter</span><b>Thêm</b></div>
              <div className="xm-pills"><span className="on">Tất cả · 2</span><span>Đang tải · 1</span><span>Hàng đợi · 0</span><span>Xong · 1</span></div>
              <div className="xm-list">
                <div className="xr xr-active">
                  <div className="xr-thumb" data-hole="dl" data-r="7"><div className="xr-grid" /><span className="xr-hls">HLS</span></div>
                  <div className="xr-main"><div className="xr-top"><b>Wild Coast · Tập 3</b><span className="xr-meta">{REST.meta}</span></div><div className="xr-bar"><i style={{ width: REST.bar }} /></div><small>{REST.sub}</small></div>
                  <span className="xr-x">✕</span>
                </div>
                <div className="xr done"><div className="xr-thumb">▶</div><div className="xr-main"><div className="xr-top"><b>Wild Coast · Tập 2</b><span className="xr-meta">Xong · 24:18</span></div><small>Wild Coast · Tập 2.mp4 · 1080p · 1,1 GB</small></div><span className="xr-watch">▶ Xem</span></div>
              </div>
              <div className="xm-status"><i />Chrome đã kết nối · Trình tải sẵn sàng · Còn trống 412 GB trên D:\</div>
            </div>
          </div>
        </div>
        <div className="xnote xlanes">
          <b>{lanesH}</b>
          {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => <div className="ln" key={n}><span>#{n}</span><i /></div>)}
          <small>{lanesS}</small>
        </div>
        <div className="xtoast"><svg><use href="#logo" /></svg><div><b>Visubly Studio · Tải xong</b><span>Wild Coast · Tập 3.mp4</span></div></div>
      </div>
    </div>
  );
}
