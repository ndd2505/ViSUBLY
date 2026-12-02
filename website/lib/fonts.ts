import { Be_Vietnam_Pro, Bricolage_Grotesque, Geist, Geist_Mono } from 'next/font/google';

// Site text: Be Vietnam Pro (made for Vietnamese diacritics, same family as duytheegg.xyz).
export const bvp = Be_Vietnam_Pro({ subsets: ['latin', 'vietnamese'], weight: ['400', '500', '600', '700', '800'], variable: '--font-bvp', display: 'swap' });
// Numbers, timecodes, file names.
export const gmono = Geist_Mono({ subsets: ['latin', 'vietnamese'], weight: ['400', '500'], variable: '--font-gmono', display: 'swap', preload: false });
// The app replicas keep the app's own fonts (Geist + Bricolage Grotesque), like the real UI.
export const geist = Geist({ subsets: ['latin', 'vietnamese'], weight: ['400', '500', '600'], variable: '--font-geist', display: 'swap', preload: false });
export const bricolage = Bricolage_Grotesque({ subsets: ['latin', 'vietnamese'], weight: ['600', '700', '800'], variable: '--font-bricolage', display: 'swap', preload: false });

export const fontVars = [bvp.variable, gmono.variable, geist.variable, bricolage.variable].join(' ');
