// Fallback release info baked into the HTML. The page replaces it at runtime with /api/latest.json
// (the Worker reads the latest GitHub release), so a new tag shows up without redeploying the site.
// Update these values when convenient so the static HTML stays close to the truth.
export type ReleaseFile = { name: string; size: number; sha256: string; url: string };
export type Release = { version: string; date?: string; setup: ReleaseFile; portable: ReleaseFile };

export const REPO = 'https://github.com/ndd2505/ViSUBLY';

export const RELEASE: Release = {
  version: '1.2.2',
  date: '2026-11-25',
  setup: {
    name: 'ViSUBLY-Setup-1.2.2.exe',
    size: 152175398,
    sha256: '6977b191b8950306960c9be1229b07bcef20e602b004d05ee7625e8de6ef6be9',
    url: '/download/windows',
  },
  portable: {
    name: 'ViSUBLY-Portable-1.2.2.exe',
    size: 152012883,
    sha256: '3b35fd64286272c2c4e13215726e0536f8041655edd7253d0ac5ba1e6d92df7e',
    url: '/download/portable',
  },
};

export const LINKS = {
  site: 'https://visubly.duytheegg.xyz',
  main: 'https://duytheegg.xyz',
  repo: REPO,
  releases: `${REPO}/releases`,
  issues: `${REPO}/issues`,
  downloadWindows: '/download/windows',
  downloadPortable: '/download/portable',
  contact: 'duy2551999@gmail.com',
};

/** Binary megabytes, the way Windows Explorer shows file sizes (152175398 bytes -> "145 MB"). */
export function formatSize(bytes: number): string {
  return `${Math.round(bytes / 1048576)} MB`;
}
