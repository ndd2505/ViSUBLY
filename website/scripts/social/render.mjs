// Renders public/og.png (1200x630) and public/apple-touch-icon.png (180x180) from the HTML next to this
// file with the locally installed Chrome. Run from website/: node scripts/social/render.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const chrome = process.env.CHROME || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
].find((p) => existsSync(p));
if (!chrome) throw new Error('Chrome not found; set CHROME to its path');

const jobs = [
  ['og.html', 'og.png', 1200, 630],
  ['icon.html', 'apple-touch-icon.png', 180, 180],
];
for (const [src, out, w, h] of jobs) {
  const profile = mkdtempSync(join(tmpdir(), 'visubly-social-'));
  try {
    execFileSync(chrome, [
      '--headless=new', '--hide-scrollbars', '--no-first-run', `--user-data-dir=${profile}`,
      `--window-size=${w},${h}`, '--virtual-time-budget=6000', `--screenshot=${resolve('public', out)}`,
      pathToFileURL(join(here, src)).href,
    ], { stdio: 'ignore', timeout: 60000 });
    console.log('wrote public/' + out);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}
