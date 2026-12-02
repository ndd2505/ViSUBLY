import '../globals.css';
import '../legal.css';
import { fontVars } from '@/lib/fonts';
import { THEME_BOOT, viewport as siteViewport } from '@/lib/meta';

export const viewport = siteViewport;

// Root layout for the English pages (/en/, /en/privacy/, /en/terms/).
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={fontVars} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
