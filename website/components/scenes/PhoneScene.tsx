'use client';
import { gsap } from 'gsap';
import { click, useScene, type SceneApi } from './useScene';

// iPhone Remote pairing, rebuilt from docs/media/phone-connect.png, pair-dialog-crop.png and phone-library.png:
// Kết nối on the phone -> "Cho phép kết nối?" on the PC -> library -> the video plays on the phone over Wi-Fi.
const ANIMATED = '.xcursor, .xpair, .xflow, .xarc-label, .xdev';

// Decorative QR-like pattern (not scannable): three finder squares and pseudo-random modules.
function qrRects() {
  const finder = (c: number, r: number) => {
    for (const [ox, oy] of [[0, 0], [18, 0], [0, 18]]) {
      const dx = c - ox, dy = r - oy;
      if (dx >= 0 && dx < 7 && dy >= 0 && dy < 7) return Math.max(Math.abs(dx - 3), Math.abs(dy - 3)) === 2 ? 0 : 1;
      if (dx >= -1 && dx <= 7 && dy >= -1 && dy <= 7) return 0;
    }
    return -1;
  };
  const cells: [number, number][] = [];
  for (let r = 0; r < 25; r++) for (let c = 0; c < 25; c++) {
    const f = finder(c, r);
    let h = Math.sin(c * 127.1 + r * 311.7) * 43758.5453; h -= Math.floor(h);
    if (f === 1 || (f === -1 && ((r === 6 || c === 6) ? (r + c) % 2 === 0 : h > 0.52))) cells.push([c, r]);
  }
  return cells;
}
const QR = qrRects();

function setup(s: SceneApi) {
  const a = s.pt('.xpc'), b = s.pt('.xphone');
  const x1 = a.r - 30, y1 = a.t + 4, x2 = b.l + 30, y2 = b.t + 40;
  s.setFlow(`M${x1} ${y1} C ${x1 + 10} ${y1 - 70} ${x2 - 30} ${y2 - 90} ${x2} ${y2}`, '.xarc-label', x1 - 190, y1 - 70);
}

function reset(s: SceneApi) {
  gsap.set(s.qa(ANIMATED), { clearProps: 'all' });
  s.q('.xph').setAttribute('data-screen', '4');
}

function build(s: SceneApi) {
  const cur = s.q('.xcursor'), dlg = s.q('.xpair'), flow = s.q('.xflow'), label = s.q('.xarc-label'), dev = s.q('.xdev'), ph = s.q('.xph');
  const pConnect = s.pt('[data-p="connect"]'), pAllow = s.pt('[data-p="allow"]'), pItem = s.pt('[data-p="item"]');
  const show = (n: number) => ph.setAttribute('data-screen', String(n));
  const tl = gsap.timeline({ repeat: -1, repeatDelay: 0.5 });
  tl.call(() => show(1), undefined, 0)
    .set(dlg, { autoAlpha: 0, scale: 0.96 }, 0).set([flow, label], { autoAlpha: 0 }, 0).set(dev, { autoAlpha: 0 }, 0)
    .set(cur, { autoAlpha: 1, x: pConnect.x - 70, y: pConnect.y + 80, scale: 1 }, 0)
    .to(cur, { x: pConnect.x, y: pConnect.y, duration: 0.75, ease: 'power2.inOut' }, 0.4);
  click(tl, cur, 1.2);
  tl.call(() => show(2), undefined, 1.3)
    .to(dlg, { autoAlpha: 1, scale: 1, duration: 0.35, ease: 'power2.out' }, 1.65)
    .to(cur, { x: pAllow.x, y: pAllow.y, duration: 0.95, ease: 'power2.inOut' }, 1.95);
  click(tl, cur, 3.0);
  tl.to(dlg, { autoAlpha: 0, duration: 0.3 }, 3.15)
    .call(() => show(3), undefined, 3.2)
    .to(dev, { autoAlpha: 1, duration: 0.3 }, 3.3)
    .to(cur, { x: pItem.x, y: pItem.y, duration: 0.85, ease: 'power2.inOut' }, 3.6);
  click(tl, cur, 4.5);
  tl.call(() => show(4), undefined, 4.6)
    .to([flow, label], { autoAlpha: 1, duration: 0.4 }, 4.65)
    .to(cur, { autoAlpha: 0, duration: 0.3 }, 5.0)
    .to({}, { duration: 3 }, 5.3);
  return tl;
}

export default function PhoneScene({ arc }: { arc: string }) {
  const ref = useScene({ stage: 5, W: 720, H: 560, setup, build, reset });
  return (
    <div className="scene" ref={ref} aria-hidden="true">
      <div className="scene-inner">
        <div className="xwin xpc" data-anc="pc">
          <div className="xtitle"><svg><use href="#logo" /></svg>Visubly Studio · Cài đặt<span className="xctl">– ▢ ✕</span></div>
          <div className="xset">
            <div className="xset-nav"><span>Giao diện</span><span>Tải xuống</span><span>Kết nối Chrome</span><span className="on">Remote iPhone</span></div>
            <div className="xset-main">
              <h4>Remote iPhone</h4>
              <div className="xtog">Tự bật khi mở ViSUBLY<i /></div>
              <div className="xqr">
                <svg viewBox="0 0 25 25" shapeRendering="crispEdges">{QR.map(([c, r]) => <rect key={`${c}-${r}`} x={c} y={r} width="1" height="1" fill="#1A1620" />)}</svg>
                <span>Quét bằng camera iPhone, hoặc mở trang Remote rồi bấm Kết nối.</span>
              </div>
              <span className="xdev-h">Thiết bị đã ghép nối</span>
              <div className="xdev"><svg className="i"><use href="#i-phone" /></svg><span>iPhone <small>· vừa xong</small></span><em>Gỡ</em></div>
            </div>
          </div>
          <div className="xpair"><div>
            <span className="ico"><svg className="i"><use href="#i-phone" /></svg></span>
            <h5>Cho phép kết nối?</h5>
            <p><b>iPhone</b> muốn xem video trên máy tính này qua Wi‑Fi. Chỉ cần cho phép một lần, lần sau thiết bị tự kết nối.</p>
            <div className="acts"><span className="xbtn">Từ chối</span><span className="xbtn pri" data-p="allow">Cho phép</span></div>
          </div></div>
        </div>
        <div className="xphone" data-anc="phone">
          <div className="xph" data-screen="4">
            <div className="ps ps4">
              <div className="top4">‹ Wild Coast - Ep 03.mp4</div>
              <div className="vid4" data-hole="phone" data-r="0" />
              <div className="info4"><div className="bar4"><i /></div><div className="row4"><span>03:12</span><span>24:18</span></div><span className="next4">TIẾP THEO</span><div className="it">Wild Coast - Ep 04.mp4</div></div>
            </div>
            <div className="ps ps3">
              <div className="hd"><svg><use href="#logo" /></svg>ViSUBLY<em>Ping: 14 ms</em></div>
              <h6>Thư mục gốc</h6>
              <span className="grp">WILD COAST - EP</span>
              <div className="it"><b>Wild Coast - Ep 01.mp4</b><small>6.2 MB</small></div>
              <div className="it"><b>Wild Coast - Ep 02.mp4</b><small>6.0 MB</small></div>
              <div className="it" data-p="item"><b>Wild Coast - Ep 03.mp4</b><small>6.0 MB</small></div>
            </div>
            <div className="ps ps2"><span className="spin" /><span>Đang chờ máy tính cho phép…</span></div>
            <div className="ps ps1"><div className="c">
              <svg><use href="#logo" /></svg>
              <h5>Kết nối với ViSUBLY</h5>
              <p>Xem video trên máy tính ngay trên điện thoại. Chỉ cần kết nối một lần.</p>
              <label>Tên thiết bị</label><span className="in">iPhone</span>
              <span className="go" data-p="connect">Kết nối</span>
              <small>Hoặc quét mã QR trong ViSUBLY › Cài đặt › Remote iPhone.</small>
            </div></div>
          </div>
        </div>
        <svg className="xflow" width="720" height="560"><path className="glow" /><path className="dash" /></svg>
        <span className="xnote xarc-label">{arc}</span>
        <svg className="xcursor"><use href="#cursor" /></svg>
      </div>
    </div>
  );
}
