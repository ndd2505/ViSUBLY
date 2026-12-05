import { DICT, prefix, type Lang } from '@/content/dict';
import { LINKS } from '@/content/release';
import { pathFor, type PageKind } from '@/lib/meta';
import { Icon } from './Icons';
import ThemeToggle from './ThemeToggle';

// Fixed top bar. On the home page Story adds .scrolled once the page moves; reading pages start solid.
export default function Header({ lang, page, solid = false }: { lang: Lang; page: PageKind; solid?: boolean }) {
  const t = DICT[lang].nav;
  const home = `${prefix(lang)}/`;
  const onHome = page === 'home';
  const anchor = (id: string) => (onHome ? `#${id}` : `${home}#${id}`);
  const remote = pathFor('remote', lang);
  const onRemote = page === 'remote';
  return (
    <header className={solid ? 'top scrolled' : 'top'} id="top">
      <div className="wrap">
        <a className="brand" href={onHome ? '#hero' : home} aria-label="ViSUBLY"><Icon id="logo" className="" />ViSUBLY</a>
        <nav className="nav" aria-label={t.label}>
          <a href={anchor('grab')}>{t.features}</a>
          <a href={anchor('install')}>{t.install}</a>
          <a href={anchor('faq')}>{t.faq}</a>
          <a href={remote} aria-current={onRemote ? 'page' : undefined}>{t.remote}</a>
          <a href={LINKS.repo} target="_blank" rel="noopener">GitHub</a>
        </nav>
        <div className="tools">
          <div className="seg" role="group" aria-label={t.lang}>
            <a href={pathFor(page, 'vi')} hrefLang="vi" lang="vi" aria-current={lang === 'vi' ? 'true' : undefined}>VI</a>
            <a href={pathFor(page, 'en')} hrefLang="en" lang="en" aria-current={lang === 'en' ? 'true' : undefined}>EN</a>
          </div>
          <ThemeToggle label={t.theme} />
          {/* Phones (or any touch screen) get a way into Remote; the Windows download makes little sense there. */}
          {onRemote ? null : <a className="btn sm hdr-remote" href={remote} aria-label={t.remoteLabel}><Icon id="i-phone" />{t.remote}</a>}
          <a className="btn sm primary hdr-dl" href={LINKS.downloadWindows}>{t.download}</a>
        </div>
      </div>
    </header>
  );
}
