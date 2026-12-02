import { DICT, prefix, type Lang } from '@/content/dict';
import { LEGAL } from '@/content/legal';
import Footer from './Footer';
import Header from './Header';
import Icons from './Icons';

// Privacy Policy / Terms of Service. The table of contents is built from the article's <h2 id> headings.
function toc(html: string) {
  const out: { id: string; text: string }[] = [];
  const re = /<h2 id="([^"]+)">([\s\S]*?)<\/h2>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) out.push({ id: m[1], text: m[2].replace(/<span[\s\S]*?<\/span>/g, '').replace(/<[^>]+>/g, '').trim() });
  return out;
}

export default function LegalPage({ lang, doc }: { lang: Lang; doc: 'privacy' | 'terms' }) {
  const t = DICT[lang].legal;
  const html = LEGAL[doc][lang];
  const p = prefix(lang);
  return (
    <>
      <Icons />
      <div className="page legal">
        <Header lang={lang} page={doc} solid />
        <main className="wrap">
          <div className="layout">
            <nav className="toc" aria-label={t.toc}>
              <p>{t.toc}</p>
              <ol>{toc(html).map((h) => <li key={h.id}><a href={`#${h.id}`}>{h.text}</a></li>)}</ol>
            </nav>
            <div>
              <nav className="doc-tabs" aria-label={t.docs}>
                <a href={`${p}/privacy/`} aria-current={doc === 'privacy' ? 'page' : undefined}>{t.privacy}</a>
                <a href={`${p}/terms/`} aria-current={doc === 'terms' ? 'page' : undefined}>{t.terms}</a>
              </nav>
              <article lang={lang} dangerouslySetInnerHTML={{ __html: html }} />
            </div>
          </div>
        </main>
        <div className="solid"><Footer lang={lang} /></div>
      </div>
    </>
  );
}
