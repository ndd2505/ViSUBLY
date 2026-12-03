import { DICT, type Lang } from '@/content/dict';
import { LINKS, RELEASE } from '@/content/release';
import { SITE } from '@/lib/meta';
import Footer from './Footer';
import Header from './Header';
import Icons, { Icon } from './Icons';
import { HeroDlMeta, InstallCard, OsNote } from './Release';
import StageLoader from './StageLoader';
import Story from './Story';
import DownloadScene from './scenes/DownloadScene';
import GrabScene from './scenes/GrabScene';
import PhoneScene from './scenes/PhoneScene';
import VaultScene from './scenes/VaultScene';

// Trusted site copy that contains <b>, <code> or <a>.
const Html = ({ s, as: Tag = 'span' }: { s: string; as?: 'span' | 'p' }) => <Tag dangerouslySetInnerHTML={{ __html: s }} />;

function Kicker({ label }: { label: string }) {
  return <p className="kicker"><span className="tc">00:00</span><span>{label}</span></p>;
}

export default function Home({ lang }: { lang: Lang }) {
  const t = DICT[lang];
  const c = t.chapters;
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'ViSUBLY',
    alternateName: 'Visubly Studio',
    applicationCategory: 'MultimediaApplication',
    operatingSystem: 'Windows 10, Windows 11',
    softwareVersion: RELEASE.version,
    description: t.meta.description,
    url: lang === 'en' ? `${SITE}/en/` : `${SITE}/`,
    downloadUrl: `${SITE}${LINKS.downloadWindows}`,
    image: `${SITE}/og.png`,
    inLanguage: lang,
    featureList: t.meta.features,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    sameAs: [LINKS.repo],
  };

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
      <Icons />
      <StageLoader />
      <div className="scrim" aria-hidden="true" />
      <div className="ovl cmp" id="cmp" aria-hidden="true">
        <span className="lbl l">{t.sharpen.cmpL}</span>
        <span className="lbl r">{t.sharpen.cmpR}</span>
        <button className="handle" id="cmpHandle" type="button" aria-label={t.sharpen.cmpAria} tabIndex={-1}><Icon id="i-swap" /></button>
        <span className="hint">{t.sharpen.cmpHint}</span>
      </div>
      <div className="ovl pui" id="pui" aria-hidden="true">
        <div className="pt">Wild Coast · Tập 3<em>Nâng nét RTX · 480p→1080p</em></div>
        <div className="pb"><div className="pbar"><i /></div><div className="prow"><span>▶ 01:05 / 24:18</span><span className="sp" /><b>CC Tiếng Việt</b><span>⛶</span></div></div>
      </div>

      <div className="page">
        <Header lang={lang} page="home" />
        <main>
          <section className="sec hero snap" id="hero" data-stage="0" data-chapter={c.hero}>
            <div className="wrap">
              <div className="hero-copy">
                <p className="cue">Grab · Sub · Watch<span className="bars" aria-hidden="true" /></p>
                <h1>{t.hero.h1a} <span className="hl">{t.hero.h1b}</span></h1>
                <p className="lead">{t.hero.lead}</p>
                <div className="cta-row">
                  <a className="btn primary" href={LINKS.downloadWindows}>
                    <Icon id="i-win" style={{ width: 22, height: 22 }} />
                    <span>{t.hero.dlWin}<HeroDlMeta lang={lang} /></span>
                  </a>
                  <a className="btn" href={LINKS.downloadPortable}>{t.hero.portable}</a>
                  <a className="btn" href={LINKS.repo} target="_blank" rel="noopener"><Icon id="i-gh" />GitHub</a>
                </div>
                <OsNote lang={lang} />
                <p className="fine">{t.hero.fine}</p>
                <ul className="proof">
                  {t.hero.proof.map((p, i) => <li key={p}><i style={{ '--c': `var(--t-${['lime', 'mint', 'yellow', 'ink', 'coral'][i % 5]})` } as React.CSSProperties} />{p}</li>)}
                </ul>
              </div>
              <div className="scene free" aria-hidden="true" />
            </div>
          </section>

          <section className="sec chapter snap" id="grab" data-stage="1" data-chapter={c.grab}>
            <div className="wrap">
              <div className="card">
                <Kicker label={c.grab} />
                <h2>{t.grab.h2}</h2>
                <p>{t.grab.p}</p>
                <ul className="ticks">{t.grab.ticks.map((x) => <li key={x}>{x}</li>)}</ul>
                <p className="footnote">{t.grab.replica}</p>
              </div>
              <GrabScene beam={t.grab.beam} />
            </div>
          </section>

          <section className="sec chapter snap" id="download" data-stage="2" data-chapter={c.download}>
            <div className="wrap">
              <div className="card">
                <Kicker label={c.download} />
                <h2>{t.download.h2}</h2>
                <p>{t.download.p}</p>
                <div className="stats">
                  {t.download.stats.map(([v, l]) => {
                    const n = parseInt(v, 10);
                    return <div className="stat" key={l}><b {...(v.endsWith('×') ? { 'data-count': n, 'data-suffix': '×' } : {})}>{v}</b><span>{l}</span></div>;
                  })}
                </div>
                <p className="footnote">{t.download.statNote}</p>
                <ul className="ticks">{t.download.ticks.map((x) => <li key={x}>{x}</li>)}</ul>
              </div>
              <DownloadScene lanesH={t.download.lanesH} lanesS={t.download.lanesS} />
            </div>
          </section>

          <section className="sec chapter snap" id="watch" data-stage="3" data-chapter={c.watch}>
            <div className="wrap">
              <div className="card">
                <Kicker label={c.watch} />
                <h2>{t.watch.h2}</h2>
                <p>{t.watch.p}</p>
                <pre className="srt"><span className="n">12</span>{'\n'}<span className="t">00:01:05,200 --&gt; 00:01:08,900</span>{'\n'}<span>{t.watch.srt}</span></pre>
                <div className="enc">{['UTF-8', 'UTF-16', 'Windows-1258', '.srt', '.vtt'].map((e) => <span key={e}>{e}</span>)}</div>
                <div className="keys">{t.watch.keys.map(([k, v]) => <div className="key" key={k}><kbd>{k}</kbd><span>{v}</span></div>)}</div>
              </div>
              <div className="scene free" aria-hidden="true" />
            </div>
          </section>

          <section className="sec chapter snap" id="sharpen" data-stage="4" data-chapter={c.sharpen}>
            <div className="wrap">
              <div className="card">
                <Kicker label={c.sharpen} />
                <h2>{t.sharpen.h2}</h2>
                <p>{t.sharpen.p}</p>
                <div className="mock" role="img" aria-label={t.sharpen.levelsLabel}>
                  <div className="level sel"><span className="dot" /><b>Tự động</b><span className="pill ok">Phù hợp với máy</span></div>
                  <div className="level"><span className="dot" /><b>Nhanh</b><span className="pill ok">Phù hợp với máy</span></div>
                  <div className="level"><span className="dot" /><b>Cân bằng</b><span className="pill ok">Phù hợp với máy</span></div>
                  <div className="level"><span className="dot" /><b>Đẹp nhất</b><span className="pill warn">Nặng</span></div>
                </div>
                <p className="footnote">{t.sharpen.thermal}</p>
              </div>
              <div className="scene free" aria-hidden="true" />
            </div>
          </section>

          <section className="sec chapter snap" id="iphone" data-stage="5" data-chapter={c.iphone}>
            <div className="wrap">
              <div className="card">
                <Kicker label={c.iphone} />
                <h2>{t.iphone.h2}</h2>
                <ol className="steps">{t.iphone.steps.map((s) => <li key={s}><Html s={s} /></li>)}</ol>
                <p>{t.iphone.p}</p>
                <p className="footnote">{t.iphone.replica}</p>
              </div>
              <PhoneScene arc={t.iphone.arc} />
            </div>
          </section>

          <section className="sec chapter snap" id="vault" data-stage="6" data-chapter={c.vault}>
            <div className="wrap">
              <div className="card">
                <Kicker label={c.vault} />
                <h2>{t.vault.h2}</h2>
                <p>{t.vault.p}</p>
                <div className="stats vstats">{t.vault.stats.map(([v, l]) => <div className="stat" key={l}><b>{v}</b><span>{l}</span></div>)}</div>
                <p className="footnote">{t.vault.statNote}</p>
                <ul className="ticks">{t.vault.ticks.map((x) => <li key={x}>{x}</li>)}</ul>
                <p className="footnote">{t.vault.replica}</p>
              </div>
              <VaultScene note={t.vault.note} />
            </div>
          </section>

          <section className="sec more snap" id="more" data-stage="7" data-chapter={c.more}>
            <div className="wrap">
              <div>
                <h2>{t.more.h2}</h2>
                <div className="more-grid">
                  {t.more.items.map(([icon, h, p]) => (
                    <article className="more-card" key={h}><Icon id={`i-${icon}`} className="" /><h3>{h}</h3><p>{p}</p></article>
                  ))}
                </div>
              </div>
            </div>
          </section>

          <section className="sec chapter snap" id="soon" data-stage="8" data-chapter={c.soon}>
            <div className="wrap">
              <div className="card">
                <Kicker label={c.soon} />
                <h2>{t.soon.h2}</h2>
                <p>{t.soon.p}</p>
                <ul className="soon-list">{t.soon.items.map((x) => <li key={x}>{x}</li>)}</ul>
              </div>
              <div className="scene free" aria-hidden="true" />
            </div>
          </section>

          <section className="sec chapter snap" id="install" data-stage="9" data-chapter={c.install}>
            <div className="wrap">
              <div className="card">
                <Kicker label={c.install} />
                <h2>{t.install.h2}</h2>
                <ol className="steps">{t.install.steps.map((s) => <li key={s}><Html s={s} /></li>)}</ol>
                <p className="req">{t.install.req}</p>
                <div className="gh">
                  <a className="btn sm" href={LINKS.repo} target="_blank" rel="noopener"><Icon id="i-gh" />{t.install.repo}</a>
                  <a className="btn sm" href={LINKS.releases} target="_blank" rel="noopener">{t.install.releases}</a>
                  <a className="btn sm" href={LINKS.issues} target="_blank" rel="noopener">{t.install.issues}</a>
                </div>
              </div>
              <div className="scene scene-plain"><InstallCard lang={lang} /></div>
            </div>
          </section>
        </main>

        <div className="solid snap">
          <section className="wrap faq" id="faq" data-chapter={c.faq}>
            <h2>{t.faq.h2}</h2>
            <div className="faq-list">
              {t.faq.items.map(([q, a]) => (
                <details key={q}><summary>{q}</summary><Html as="p" s={a} /></details>
              ))}
            </div>
          </section>
          <Footer lang={lang} />
        </div>
      </div>

      <Story cues={t.watch.cues} aiCue={t.soon.cue} ui={t.player} />
    </>
  );
}
