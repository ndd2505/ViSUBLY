import type { Metadata, Viewport } from 'next';
import { DICT, type Lang } from '@/content/dict';

export const SITE = 'https://visubly.duytheegg.xyz';

const PATHS = {
  home: ['/', '/en/'],
  privacy: ['/privacy/', '/en/privacy/'],
  terms: ['/terms/', '/en/terms/'],
} as const;
export type PageKind = keyof typeof PATHS;

export function pathFor(page: PageKind, lang: Lang) {
  return PATHS[page][lang === 'en' ? 1 : 0];
}

export function pageMeta(lang: Lang, page: PageKind): Metadata {
  const m = DICT[lang].meta;
  const title = page === 'home' ? m.title : page === 'privacy' ? m.privacyTitle : m.termsTitle;
  const description = page === 'home' ? m.description : page === 'privacy' ? m.privacyDesc : m.termsDesc;
  const url = pathFor(page, lang);
  return {
    metadataBase: new URL(SITE),
    title,
    description,
    alternates: { canonical: url, languages: { vi: PATHS[page][0], en: PATHS[page][1], 'x-default': PATHS[page][0] } },
    openGraph: {
      type: 'website', url, title, description, siteName: 'ViSUBLY', locale: m.locale,
      images: [{ url: '/og.png', width: 1200, height: 630, alt: 'ViSUBLY' }],
    },
    twitter: { card: 'summary_large_image', title, description, images: ['/og.png'] },
    icons: { icon: '/favicon.svg', apple: '/apple-touch-icon.png' },
  };
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#0E0C12',
};

// Applies a saved light/dark choice before first paint (no flash). Mirrors components/ThemeToggle.
export const THEME_BOOT = "try{var t=localStorage.getItem('vs-theme');if(t==='light'||t==='dark')document.documentElement.setAttribute('data-theme',t)}catch(e){}";
