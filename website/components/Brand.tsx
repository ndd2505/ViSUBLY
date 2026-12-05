'use client';
import { useEffect, useState } from 'react';
import { seasonFor, type Season } from '@/lib/season.mjs';
import { Icon } from './Icons';

// Logo A (egg icon) + logo C (ViSUBLY whose i-dot is the golden egg). The season (Giáng sinh, Tết Dương lịch,
// Tết Âm lịch) is read from the visitor's own date after load, so the static HTML always ships the normal logo.
export default function Brand({ href, label = 'ViSUBLY' }: { href: string; label?: string }) {
  const [season, setSeason] = useState<Season>('normal');
  useEffect(() => { setSeason(seasonFor(new Date())); }, []);
  return (
    <a className={`brand season-${season}`} href={href} aria-label={label}>
      <Icon id={season === 'normal' ? 'logo' : `logo-${season}`} className="" />
      <span className="wm" aria-hidden="true">V<span className="wm-i">ı<span className="wm-dot" /></span>SUBLY</span>
    </a>
  );
}
