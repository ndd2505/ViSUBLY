import { fileURLToPath } from 'node:url';

/** @type {import('next').NextConfig} */
const nextConfig = {
  // website/ has its own lockfile inside the ViSUBLY repo (which has another one at the root).
  turbopack: { root: fileURLToPath(new URL('.', import.meta.url)) },
  // Static HTML in out/, served by the Cloudflare Worker's static assets (wrangler.jsonc).
  output: 'export',
  // /en/ -> out/en/index.html, /privacy/ -> out/privacy/index.html (matches assets.html_handling).
  trailingSlash: true,
  images: { unoptimized: true },
  poweredByHeader: false,
  reactStrictMode: true,
  // Two root layouts (Vietnamese at /, English at /en/) share one 404: app/global-not-found.tsx.
  experimental: { globalNotFound: true },
};

export default nextConfig;
