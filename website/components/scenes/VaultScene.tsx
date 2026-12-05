'use client';
import { gsap } from 'gsap';
import { click, useScene, type SceneApi } from './useScene';

// The app's "Kho riêng" screen (src/renderer/vault.js, 1.3.2): a video dragged from Explorer is dropped on the vault,
// "Chuyển vào Kho riêng" picks HEVC and the folder, the sidebar's "Tiến trình" runs Phân tích chất lượng -> Nén ->
// Kiểm tra (with the NVENC / GPU / CPU meters), the new card lands in its folder encrypted and 38 % smaller, then
// "Khoá ngay" locks the vault (Tiến trình leaves the sidebar) and the PIN opens it again.
const ANIMATED = '.xcursor, .xfile, .xv-drop, .xv-dlg, .xv-lockscr, .xv-new, .xv-note';
const STAGES = ['analyze', 'encode', 'verify'];

type Card = { t: string; meta: string; codec: string; dur: string; g: number; resume?: number };
const NEW: Card = { t: 'Wild Coast · Tập 4', meta: '1,1 GB · 1080p · nhỏ hơn 38%', codec: 'HEVC', dur: '24:18', g: 0 };
const CARDS: Card[] = [
  { t: 'Wild Coast · Tập 3', meta: '1,0 GB · 1080p · nhỏ hơn 41%', codec: 'HEVC', dur: '24:18', g: 1, resume: 46 },
  { t: 'Wild Coast · Tập 2', meta: '860 MB · 1080p · nhỏ hơn 52%', codec: 'AV1', dur: '24:05', g: 2 },
];
// Folders that stay closed (one row each), as in the app's collapsible sections.
const FOLDERS = [
  { name: 'Gia đình', meta: '6 video · 9,8 GB', g: 3 },
  { name: 'Video lẻ', meta: '3 video · 2,4 GB', g: 5 },
];

function VaultCard({ c, isNew = false }: { c: Card; isNew?: boolean }) {
  return (
    <div className={`xv-card${isNew ? ' xv-new' : ''}`}>
      <div className={`xv-thumb g${c.g}`} {...(isNew ? { 'data-hole': 'vault', 'data-r': '6' } : {})}>
        <span className="xv-badges"><b className={c.codec === 'H.264' ? '' : 'acc'}>{c.codec}</b><b><svg><use href="#i-lock" /></svg></b></span>
        <span className="xv-dur">{c.dur}</span>
        {c.resume ? <span className="xv-res"><i style={{ width: `${c.resume}%` }} /></span> : null}
      </div>
      <div className="xv-cb"><b>{c.t}</b><small>{c.meta}</small></div>
    </div>
  );
}

function setFormat(s: SceneApi, f: string) {
  s.qa('.xv-fmt').forEach((el) => el.classList.toggle('on', el.dataset.f === f));
  s.q('.xv-need').textContent = f === 'keep' ? 'Cần 1,8 GB' : 'Cần khoảng 1,1 GB';
}

// The running import job, as Tiến trình draws it (vaultJobProgressText / vaultEncodeLine / vaultJobResult).
function job(s: SceneApi, stage: string, p: number) {
  const pct = Math.floor(p * 100), now = STAGES.indexOf(stage), done = stage === 'done';
  const el = s.q('.xv-jnow');
  s.qa('.xv-jnow [data-s]').forEach((x, i) => { x.className = done || i < now ? 'is-done' : i === now ? 'is-now' : ''; });
  el.classList.toggle('is-done', done);
  el.classList.toggle('has-enc', done || now >= 1);
  s.q('.xv-jnow .xv-js').textContent = done ? 'Xong' : 'Đang chạy';
  s.q('.xv-jnow .xv-bar i').style.width = `${pct}%`;
  s.q('.xv-pct').textContent = `${pct}%`;
  let meta = '';
  if (stage === 'analyze') meta = `${pct}% · đang thử vài đoạn ngắn để chọn mức nén`;
  else if (stage === 'encode') meta = `${pct}% · ${Math.round(61 + Math.sin(p * 40) * 3)} khung/giây · 2× thời lượng · còn khoảng ${Math.max(1, Math.round((1 - p) * 12))} phút`;
  else if (stage === 'verify') meta = `${pct}% · 486 MB/s`;
  s.q('.xv-jnow .xv-jmeta').textContent = meta;
}

// The callout sits in the open folder's row, right of its name and just above the new card.
function setup(s: SceneApi) {
  const head = s.pt('.xv-sec.is-open .xv-shead small'), note = s.q('.xv-note');
  note.style.left = `${head.r + 14}px`;
  note.style.top = `${head.y - note.offsetHeight / 2}px`;
}

// "Kho riêng" or "Tiến trình" is the current sidebar item, like the app's two items between the dividers.
function setView(s: SceneApi, v: string) {
  s.q('.xv-main').dataset.view = v;
  s.q('.xv-navk').classList.toggle('on', v !== 'jobs');
  s.q('.xv-navj').classList.toggle('on', v === 'jobs');
}

function reset(s: SceneApi) {
  gsap.set(s.qa(ANIMATED), { clearProps: 'all' });
  setView(s, 'items');
  s.q('.xv-nav').classList.remove('is-run', 'is-locked');
  s.qa('.xv-pin i').forEach((p) => p.classList.remove('on'));
  setFormat(s, 'hevc');
  job(s, 'done', 1);
}

function build(s: SceneApi) {
  const cur = s.q('.xcursor'), file = s.q('.xfile'), drop = s.q('.xv-drop'), dlg = s.q('.xv-dlg'), lock = s.q('.xv-lockscr');
  const card = s.q('.xv-new'), note = s.q('.xv-note'), nav = s.q('.xv-nav'), pins = s.qa('.xv-pin i');
  const pDrop = s.pt('.xv-grid'), pHevc = s.pt('[data-p="hevc"]'), pSubmit = s.pt('[data-p="submit"]'), pLock = s.pt('[data-p="lock"]');
  const view = (v: string) => setView(s, v);
  const P = { p: 0 };
  const fx = 46, fy = 532;
  const tl = gsap.timeline({ repeat: -1, repeatDelay: 0.6 });
  tl.call(() => {
    view('items'); nav.classList.remove('is-run', 'is-locked'); setFormat(s, 'keep'); job(s, 'analyze', 0);
    pins.forEach((p) => p.classList.remove('on'));
  }, undefined, 0)
    .set(card, { autoAlpha: 0, scale: 0.9 }, 0).set(note, { autoAlpha: 0 }, 0).set([drop, dlg, lock], { autoAlpha: 0 }, 0)
    .set(file, { autoAlpha: 1, x: fx - 16, y: fy - 14 }, 0)
    .set(cur, { autoAlpha: 1, x: fx, y: fy, scale: 1 }, 0)
    .to(cur, { x: pDrop.x, y: pDrop.y, duration: 1.1, ease: 'power2.inOut' }, 0.35)
    .to(file, { x: pDrop.x - 16, y: pDrop.y - 14, duration: 1.1, ease: 'power2.inOut' }, 0.35)
    .to(drop, { autoAlpha: 1, duration: 0.25 }, 0.9);
  click(tl, cur, 1.5);
  tl.to([file, drop], { autoAlpha: 0, duration: 0.2 }, 1.55)
    .fromTo(dlg, { autoAlpha: 0, scale: 0.96 }, { autoAlpha: 1, scale: 1, duration: 0.3, ease: 'power2.out' }, 1.7)
    .to(cur, { x: pHevc.x, y: pHevc.y, duration: 0.7, ease: 'power2.inOut' }, 1.95);
  click(tl, cur, 2.7);
  tl.call(() => setFormat(s, 'hevc'), undefined, 2.75)
    .to(cur, { x: pSubmit.x, y: pSubmit.y, duration: 0.65, ease: 'power2.inOut' }, 2.95);
  click(tl, cur, 3.65);
  tl.to(dlg, { autoAlpha: 0, duration: 0.25 }, 3.75)
    .to(cur, { autoAlpha: 0, duration: 0.25 }, 3.9)
    .call(() => { view('jobs'); nav.classList.add('is-run'); job(s, 'analyze', 0); }, undefined, 3.85)
    .fromTo(P, { p: 0 }, { p: 0.18, duration: 1, ease: 'none', onUpdate: () => job(s, 'analyze', P.p) }, 3.9)
    .fromTo(P, { p: 0.18 }, { p: 0.96, duration: 2.3, ease: 'none', immediateRender: false, onUpdate: () => job(s, 'encode', P.p) }, 4.9)
    .fromTo(P, { p: 0.96 }, { p: 1, duration: 0.45, ease: 'none', immediateRender: false, onUpdate: () => job(s, 'verify', P.p) }, 7.2)
    .call(() => { job(s, 'done', 1); nav.classList.remove('is-run'); }, undefined, 7.7)
    .call(() => view('items'), undefined, 8.4)
    .to(card, { autoAlpha: 1, scale: 1, duration: 0.4, ease: 'back.out(1.6)' }, 8.45)
    .to(note, { autoAlpha: 1, duration: 0.3 }, 8.75)
    .set(cur, { x: pLock.x - 150, y: pLock.y + 210 }, 8.6)
    .to(cur, { autoAlpha: 1, duration: 0.2 }, 8.6)
    .to(cur, { x: pLock.x, y: pLock.y, duration: 0.8, ease: 'power2.inOut' }, 8.9);
  click(tl, cur, 9.8);
  tl.call(() => nav.classList.add('is-locked'), undefined, 9.85)
    .to(note, { autoAlpha: 0, duration: 0.2 }, 9.85)
    .to(lock, { autoAlpha: 1, duration: 0.3 }, 9.9)
    .to(cur, { autoAlpha: 0, duration: 0.3 }, 10.1);
  pins.forEach((p, i) => tl.call(() => p.classList.add('on'), undefined, 10.7 + i * 0.28));
  tl.to(lock, { autoAlpha: 0, duration: 0.3 }, 12)
    .to(note, { autoAlpha: 1, duration: 0.3 }, 12.15)
    .call(() => { nav.classList.remove('is-locked'); pins.forEach((p) => p.classList.remove('on')); }, undefined, 12.3)
    .to({}, { duration: 1.4 }, 12.3);
  return tl;
}

export default function VaultScene({ note }: { note: string }) {
  const ref = useScene({ stage: 6, W: 720, H: 560, setup, build, reset });
  return (
    <div className="scene" ref={ref} aria-hidden="true">
      <div className="scene-inner">
        <div className="xwin xvault" data-anc="vault">
          <div className="xtitle">ViSUBLY · Kho riêng<span className="xctl">– ▢ ✕</span></div>
          <div className="xdl-body">
            <div className="xs">
              <div className="xs-brand"><svg><use href="#logo" /></svg>ViSUBLY</div>
              <span className="xs-i">⌂ Trang chủ</span><span className="xs-i">⤓ Tải xuống</span><span className="xs-i">▭ Thư viện</span><span className="xs-i">▷ Trình phát</span><span className="xs-i">✦ Nâng cấp video</span><span className="xs-i">≡ Phụ đề AI <em>Sắp có</em></span>
              <span className="xs-div" />
              <div className="xv-nav">
                <span className="xs-i on xv-navk"><svg className="xi"><use href="#i-vault" /></svg>Kho riêng<span className="xv-navb"><svg className="xv-open-i"><use href="#i-unlock" /></svg><svg className="xv-lock-i"><use href="#i-lock" /></svg></span></span>
                <span className="xs-i xv-navj"><span className="xv-ji">∿</span>Tiến trình<b className="xv-pct">0%</b></span>
              </div>
              <span className="xs-div" />
              <span className="xs-i">⚙ Cài đặt</span>
            </div>
            <div className="xm xv-main" data-view="items">
              <div className="xv-head">
                <div><h4><span className="xv-h-items">Kho riêng</span><span className="xv-h-jobs">Tiến trình</span></h4><small><span className="xv-h-items">Video riêng tư, chỉ xem được trong ViSUBLY · khoá bằng mã PIN, video được mã hoá.</span><span className="xv-h-jobs">Chuyển vào Kho, lấy ra, mã hoá. Vẫn dùng app bình thường trong lúc chạy.</span></small></div>
                <span className="xbtn" data-p="lock"><svg><use href="#i-lock" /></svg>Khoá ngay</span>
              </div>
              <div className="xv-body">
                <div className="xv-strip"><span>D:\Kho riêng</span><span>12 video · 14,2 GB</span><span>D: còn 412 GB trống</span><span className="xv-st-open"><svg><use href="#i-unlock" /></svg>Đang mở khoá · tự khoá sau 15 phút không dùng</span></div>
                <div className="xv-pane xv-items">
                  <div className="xv-sec is-open">
                    <div className="xv-shead"><i className="xv-chev">›</i><span className="xv-mos xv-thumb g1" /><b>Wild Coast</b><small>4 video · 4,6 GB · Đã xem 1/4</small></div>
                    <div className="xv-grid">
                      <VaultCard c={NEW} isNew />
                      {CARDS.map((c) => <VaultCard c={c} key={c.t} />)}
                    </div>
                  </div>
                  {FOLDERS.map((d) => (
                    <div className="xv-sec" key={d.name}>
                      <div className="xv-shead"><i className="xv-chev">›</i><span className={`xv-mos xv-thumb g${d.g}`} /><b>{d.name}</b><small>{d.meta}</small></div>
                    </div>
                  ))}
                </div>
                <div className="xv-pane xv-jobs">
                  <div className="xv-job xv-jnow">
                    <div className="xv-jh"><span className="xv-tag">Chuyển vào Kho</span><b>Wild Coast · Tập 4.mp4</b><span className="xv-js">Đang chạy</span></div>
                    <div className="xv-stages"><span data-s="analyze">Phân tích chất lượng</span><span data-s="encode">Nén</span><span data-s="verify">Kiểm tra</span></div>
                    <div className="xv-bar"><i /></div>
                    <small className="xv-jmeta" />
                    <div className="xv-meters"><span>Bộ nén NVENC<i><b style={{ width: '96%' }} /></i></span><span>GPU 3D / CUDA<i><b style={{ width: '19%' }} /></i></span><span>CPU<i><b style={{ width: '41%' }} /></i></span></div>
                    <small className="xv-jenc">HEVC · NVIDIA NVENC · Như bản gốc · chất lượng đo được 95,3 (mục tiêu 95)<span className="xv-pred"> · dự kiến còn khoảng 1,1 GB (nhỏ hơn 38%)</span></small>
                    <span className="xv-jres">1,8 GB → 1,1 GB · tiết kiệm 684 MB (38%)</span>
                  </div>
                  <div className="xv-job is-done has-enc">
                    <div className="xv-jh"><span className="xv-tag">Chuyển vào Kho</span><b>Wild Coast · Tập 3.mp4</b><span className="xv-js">Xong</span></div>
                    <small className="xv-jenc">HEVC · NVIDIA NVENC · Như bản gốc · chất lượng đo được 95,6 (mục tiêu 95)</small>
                    <span className="xv-jres">1,7 GB → 1,0 GB · tiết kiệm 700 MB (41%)</span>
                  </div>
                </div>
                <div className="xv-lockscr"><div>
                  <span className="ico"><svg><use href="#i-lock" /></svg></span>
                  <h5>Kho riêng đang khoá</h5>
                  <p>Nhập mã PIN 4 số để mở.</p>
                  <div className="xv-pin"><i /><i /><i /><i /></div>
                  <small>Quên mã PIN? Dùng mã khôi phục</small>
                </div></div>
              </div>
              <div className="xv-drop"><span>Thả video hoặc thư mục để chuyển vào Kho riêng</span></div>
            </div>
          </div>
          <div className="xv-dlg"><div>
            <h5>Chuyển vào Kho riêng</h5><small className="sub">1 video · 1,8 GB</small>
            <div className="xv-row"><i className="xv-ck" /><div><b>Wild Coast · Tập 4.mp4</b><small>1,8 GB · 24:18 · 1080p · H.264</small></div></div>
            <span className="xv-lbl">Định dạng trong Kho</span>
            <div className="xv-fmts">
              <span className="xv-fmt" data-f="keep"><b>Giữ nguyên</b><small>Chép nguyên file. Nhanh nhất.</small></span>
              <span className="xv-fmt" data-f="hevc" data-p="hevc"><b>HEVC (H.265)</b><small>Thường nhỏ hơn 30–50&nbsp;%.</small></span>
              <span className="xv-fmt" data-f="av1"><b>AV1</b><small>Nhỏ nhất, nén lâu hơn.</small></span>
            </div>
            <span className="xv-lbl">Vào thư mục</span>
            <div className="xv-sel"><span>Wild Coast</span><i>▾</i></div>
            <div className="xv-foot">
              <small><svg><use href="#i-lock" /></svg>Video sẽ được mã hoá. <span className="xv-need">Cần khoảng 1,1 GB</span> · D: còn 412 GB</small>
              <div className="acts"><span className="xbtn ghost">Huỷ</span><span className="xbtn pri" data-p="submit">Chuyển 1 video vào Kho</span></div>
            </div>
          </div></div>
        </div>
        <div className="xfile"><span className="ic">MP4</span><div><b>Wild Coast · Tập 4.mp4</b><small>1,8 GB</small></div></div>
        <span className="xnote xv-note">{note}</span>
        <svg className="xcursor"><use href="#cursor" /></svg>
      </div>
    </div>
  );
}
