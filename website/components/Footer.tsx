import { DICT, prefix, type Lang } from '@/content/dict';
import { LINKS } from '@/content/release';
import Brand from './Brand';

export default function Footer({ lang }: { lang: Lang }) {
  const t = DICT[lang].footer;
  const p = prefix(lang);
  return (
    <footer className="wrap footer">
      <div>
        <Brand href={`${p}/`} />
        <p>{t.resp}</p>
        <p>{t.aff}</p>
        <p>{t.contact} <a className="contact" href={`mailto:${LINKS.contact}`}>{LINKS.contact}</a></p>
        <p>{t.copy}</p>
      </div>
      <nav aria-label={t.links}>
        <a href={`${p}/privacy/`}>{t.privacy}</a>
        <a href={`${p}/terms/`}>{t.terms}</a>
        <a href={`${p}/remote/`}>{t.remote}</a>
        <a href={LINKS.repo} target="_blank" rel="noopener">GitHub</a>
        <a href={LINKS.main} target="_blank" rel="noopener">duytheegg.xyz</a>
      </nav>
    </footer>
  );
}
