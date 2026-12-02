'use client';
import { Icon } from './Icons';

// Switches between the dark (default) and light themes; the choice is remembered in this browser.
export default function ThemeToggle({ label }: { label: string }) {
  function toggle() {
    const root = document.documentElement;
    const current = root.getAttribute('data-theme') || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    const next = current === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    try { localStorage.setItem('vs-theme', next); } catch { /* storage blocked: the choice lasts for this page only */ }
  }
  return (
    <button className="icon-btn" type="button" onClick={toggle} aria-label={label} title={label}>
      <Icon id="i-theme" />
    </button>
  );
}
