import './globals.css';
import './legal.css';
import type { Metadata } from 'next';
import { DICT } from '@/content/dict';
import { fontVars } from '@/lib/fonts';
import { THEME_BOOT } from '@/lib/meta';

export const metadata: Metadata = {
  title: '404 · ViSUBLY',
  description: DICT.vi.notFound.p,
  robots: { index: false, follow: true },
};

// One bilingual 404 for every unknown URL (the site has two root layouts, one per language).
export default function GlobalNotFound() {
  const vi = DICT.vi.notFound, en = DICT.en.notFound;
  return (
    <html lang="vi" className={fontVars} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT }} />
      </head>
      <body>
        <main className="wrap notfound">
          <span className="code">404</span>
          <h1>{vi.title}</h1>
          <p>{vi.p}</p>
          <p lang="en">{en.title}. {en.p}</p>
          <div className="row">
            <a className="btn primary" href="/">{vi.home}</a>
            <a className="btn" href="/en/" lang="en">{en.home}</a>
          </div>
        </main>
      </body>
    </html>
  );
}
