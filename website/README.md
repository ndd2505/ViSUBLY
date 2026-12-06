# visubly.duytheegg.xyz

The ViSUBLY website: a Next.js static export (Vietnamese at `/`, English at `/en/`) served by a Cloudflare
Worker that also answers the download links. It is a satellite of the duytheegg.xyz web estate
(ndd2505/DuyTheEgg, `docs/SATELLITES.md`). Nothing here is app code: changing it never needs `npm run package:win`.

## What runs where

| Path | Served by | Notes |
|---|---|---|
| `/`, `/en/` | static (`out/`) | Home: one chapter per screen (scroll-snap), WebGL stage, app replicas |
| `/privacy/`, `/terms/`, `/en/privacy/`, `/en/terms/` | static | Policy text lives in `content/legal.ts` |
| `/download/windows`, `/download/portable` | Worker | 302 to the newest `ViSUBLY-Setup/Portable-<ver>.exe` on GitHub |
| `/api/latest.json` | Worker | Version, file names, sizes, SHA-256 (cached 10 min); the page reads it to stay current |
| `/github` | Worker | 302 to the repository |
| `/api/lan/register`, `/ip`, `/acme`, `/acme-clear` | Worker (`lan.js`) | HTTPS names for the iPhone Remote: `<id>.lan.visubly.duytheegg.xyz` → the PC's LAN IP, DNS-01 records for its Let's Encrypt certificate. POST only, private IPv4 only, rate limited |
| `/remote/`, `/en/remote/` | static | iPhone entry: saved PCs, QR scanner; HTTPS PCs open in a full-page frame (`components/RemoteClient.tsx`) |
| anything else | static `404.html` | from `app/global-not-found.tsx` |

The Worker finds the newest tag through the redirect of `github.com/ndd2505/ViSUBLY/releases/latest`
(no GitHub API, so no rate limit). If GitHub fails, downloads go to the Releases page and the page keeps
the values baked into `content/release.ts`.

## Layout

```
app/              routes: (vi)/ and (en)/en/ each have their own root layout (<html lang>), global-not-found.tsx
components/       Home, Header, Footer, Story (scroll controller + timeline bar), Release (version/size/SHA),
                  stage/ (React Three Fiber scene + shader), scenes/ (replicas of the real app, GSAP timelines)
content/          dict.ts (all copy, VI + EN), legal.ts (policies), release.ts (fallback release info, links)
lib/              story.ts (shared scroll/stage state), fonts.ts, meta.ts (SEO metadata, hreflang)
public/           favicon, og.png, apple-touch-icon.png, robots.txt, sitemap.xml, _headers
worker/           index.js (entry, default export only: fetch + scheduled) + release.js (routes and GitHub lookup)
                  + lan.js (HTTPS names for the Remote; daily cleanup cron)
scripts/          smoke-test.mjs (live checks), social/ (sources of og.png and the touch icon)
tests/            worker.test.mjs (routes with a fake GitHub), lan.test.mjs (lan API with a fake Cloudflare DNS),
                  remote.test.mjs (QR parsing, saved PCs, 3-day expiry), site.test.mjs (checks out/ after a build)
```

## Commands

```bash
npm install
npm run dev        # next dev on http://localhost:3000 (downloads and /api 404 here: they need the Worker)
npm run build      # static export to out/
npm test           # Worker + built-site tests (build first)
npm run preview    # wrangler dev: Worker + out/ on http://localhost:8787, talks to the real GitHub
npm run deploy     # wrangler deploy (needs CLOUDFLARE_API_TOKEN)
npm run smoke      # live checks on https://visubly.duytheegg.xyz (SITE_URL to override)
node scripts/social/render.mjs   # re-render public/og.png and apple-touch-icon.png with local Chrome
```

## Deploy

Push to `main` touching `website/` runs `.github/workflows/website.yml`: `npm ci` → build → tests →
`wrangler deploy` → smoke test. Pull requests only build and test.

- Secret on the ViSUBLY repo: `CLOUDFLARE_API_TOKEN`, the same token as ndd2505/DuyTheEgg
  (Account › Workers Scripts › Edit, Zone › Zone › Read, no IP filter). `account_id` is in `wrangler.jsonc`.
- `visubly.duytheegg.xyz` is attached as a Custom Domain on the first deploy (Cloudflare creates the DNS
  record and certificate). Never add zone routes on `duytheegg.xyz/*` or `www`.
- Rollback: `npx wrangler@4.84.1 rollback`, or revert the commit and push.
- Worker secrets for `/api/lan` (set once in the Cloudflare dashboard › Workers & Pages › visubly-site › Settings ›
  Variables and Secrets, type Secret; deploys keep them): `LAN_SECRET` (64 random hex characters; changing it makes
  every PC request a new name) and `LAN_DNS_TOKEN` (API token: Zone › DNS › Edit + Zone › Zone › Read, zone
  duytheegg.xyz). Optional plain variable `LAN_ZONE_ID` skips the zone lookup. Without the secrets the API answers
  503 `not-configured` and the app keeps using plain http. The `LAN_LIMIT` rate limit and the daily cron
  (`23 3 * * *`: names unused for 45 days, challenge records older than a day) are in `wrangler.jsonc`.

## Changing things

- Copy: `content/dict.ts` (both languages side by side). The app replicas stay Vietnamese, like the app.
- Policies: `content/legal.ts`. Update "Last updated" in both languages and `lastmod` in `public/sitemap.xml`.
  When Google sign-in ships, move section 7.2 to "In effect" and list the exact scopes.
- New release: nothing to do (the Worker picks it up). Updating `content/release.ts` keeps the static HTML exact.
- Design tokens and layout: `app/globals.css` (ported 1:1 from the approved prototype), `app/legal.css`.
- Accessibility: `prefers-reduced-motion` and the pause button stop all motion; scenes then show their
  complete resting state. Without WebGL the page still shows every word and every replica.
