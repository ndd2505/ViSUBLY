// One inline SVG sprite per page; icons are used with <svg><use href="#id" /></svg>.
export default function Icons() {
  return (
    <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true">
      <defs>
        <radialGradient id="egg-cup" cx="34%" cy="20%" r="90%"><stop offset="0" stopColor="#F3D58E" /><stop offset="0.42" stopColor="#E2B04A" /><stop offset="1" stopColor="#8F6B25" /></radialGradient>
        <radialGradient id="egg-cup-red" cx="34%" cy="20%" r="90%"><stop offset="0" stopColor="#FF8A70" /><stop offset="0.42" stopColor="#D0201A" /><stop offset="1" stopColor="#7E0D0B" /></radialGradient>
        {/* Logo (approved 2026-12-05): the Vi tile in the duytheegg golden half shell; red shell for Tết Âm lịch. */}
        <symbol id="logo" viewBox="0 0 64 64"><g transform="translate(9.6 0) scale(0.175)"><rect x="16" y="16" width="224" height="224" rx="52" fill="#1A1620" /><g transform="translate(0 -4)"><polygon fill="#FFFFFF" stroke="#FFFFFF" strokeWidth="8" strokeLinejoin="round" points="54,54 84,54 102,108 120,54 150,54 118,150 86,150" /><rect x="170" y="94" width="30" height="60" rx="9" fill="#FFFFFF" /><polygon fill="#F5C842" stroke="#F5C842" strokeWidth="4" strokeLinejoin="round" points="185,44 190.58,56.31 204.02,57.82 194.04,66.94 196.76,80.18 185,73.5 173.24,80.18 175.96,66.94 165.98,57.82 179.42,56.31" /><rect x="56" y="176" width="144" height="20" rx="10" fill="#D7FF61" /><rect x="88" y="204" width="80" height="16" rx="8" fill="#FFFDFA" /></g></g><path fill="url(#egg-cup)" d="M3.8 39.4 L15.1 34 L20.7 40.6 L26.9 34.6 L33.1 41.2 L39.3 34.6 L45.5 40.6 L51.1 35.2 L60.2 38.8 L60.2 40 C60.2 54 47.6 64 32 64 C16.4 64 3.8 54 3.8 40 Z" /></symbol>
        <symbol id="logo-red" viewBox="0 0 64 64"><g transform="translate(9.6 0) scale(0.175)"><rect x="16" y="16" width="224" height="224" rx="52" fill="#1A1620" /><g transform="translate(0 -4)"><polygon fill="#FFFFFF" stroke="#FFFFFF" strokeWidth="8" strokeLinejoin="round" points="54,54 84,54 102,108 120,54 150,54 118,150 86,150" /><rect x="170" y="94" width="30" height="60" rx="9" fill="#FFFFFF" /><polygon fill="#F5C842" stroke="#F5C842" strokeWidth="4" strokeLinejoin="round" points="185,44 190.58,56.31 204.02,57.82 194.04,66.94 196.76,80.18 185,73.5 173.24,80.18 175.96,66.94 165.98,57.82 179.42,56.31" /><rect x="56" y="176" width="144" height="20" rx="10" fill="#D7FF61" /><rect x="88" y="204" width="80" height="16" rx="8" fill="#FFFDFA" /></g></g><path fill="url(#egg-cup-red)" d="M3.8 39.4 L15.1 34 L20.7 40.6 L26.9 34.6 L33.1 41.2 L39.3 34.6 L45.5 40.6 L51.1 35.2 L60.2 38.8 L60.2 40 C60.2 54 47.6 64 32 64 C16.4 64 3.8 54 3.8 40 Z" /></symbol>
        <symbol id="i-win" viewBox="0 0 24 24"><path fill="currentColor" d="M3 5.6l7.2-1v7H3zM11.2 4.4L21 3v8.6h-9.8zM3 12.4h7.2v7.1L3 18.4zM11.2 12.4H21V21l-9.8-1.4z" /></symbol>
        <symbol id="i-dl" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" d="M12 4v11m0 0l-4.5-4.5M12 15l4.5-4.5M5 20h14" /></symbol>
        <symbol id="i-gh" viewBox="0 0 24 24"><path fill="currentColor" d="M12 .6A11.5 11.5 0 0 0 8.36 23c.58.1.79-.25.79-.56v-2c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.03 1.76 2.69 1.25 3.35.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.68 0-1.25.45-2.28 1.18-3.08-.12-.29-.51-1.46.11-3.04 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.62 1.58.23 2.75.11 3.04.74.8 1.18 1.83 1.18 3.08 0 4.41-2.69 5.38-5.25 5.67.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .6z" /></symbol>
        <symbol id="i-pause" viewBox="0 0 24 24"><path fill="currentColor" d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" /></symbol>
        <symbol id="i-play" viewBox="0 0 24 24"><path fill="currentColor" d="M7 4.5v15l12-7.5z" /></symbol>
        <symbol id="i-swap" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" d="M9 7l-5 5 5 5M15 7l5 5-5 5" /></symbol>
        <symbol id="i-drop" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" d="M3.5 7.5h6l2 2h9v9.5h-17zM12 11v5m0 0l-2.2-2.2M12 16l2.2-2.2" /></symbol>
        <symbol id="i-open" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" d="M4 5h16v11H4zM9 20h6M10.2 8.2v4.6l4-2.3z" /></symbol>
        <symbol id="i-theme" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" strokeWidth="1.6" /><path fill="currentColor" d="M12 4a8 8 0 0 1 0 16z" /></symbol>
        <symbol id="i-shield" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" d="M12 3l7.5 3v5.5c0 4.6-3.2 8.2-7.5 9.5-4.3-1.3-7.5-4.9-7.5-9.5V6zM8.8 12l2.3 2.3 4.3-4.6" /></symbol>
        <symbol id="i-phone" viewBox="0 0 24 24"><rect x="7" y="3" width="10" height="18" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.7" /><path stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" d="M11 17.5h2" /></symbol>
        <symbol id="i-lock" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></g></symbol>
        <symbol id="i-unlock" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 7.5-2" /></g></symbol>
        <symbol id="i-vault" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="12" cy="12" r="3.2" /><path d="M12 8.8V7M12 17v-1.8M15.2 12H17M7 12h1.8M7 20v1M17 20v1" /></g></symbol>
        <symbol id="cursor" viewBox="0 0 24 24"><path d="M5 2.5l14.5 9.2-6.4 1.3 3.6 6.6-2.6 1.4-3.6-6.6L5.6 19z" fill="#FFFFFF" stroke="#0E0C12" strokeWidth="1.4" strokeLinejoin="round" /></symbol>
      </defs>
    </svg>
  );
}

export function Icon({ id, className = 'i', style }: { id: string; className?: string; style?: React.CSSProperties }) {
  return <svg className={className} style={style} aria-hidden="true"><use href={`#${id}`} /></svg>;
}
