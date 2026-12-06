// Entry of the visubly.duytheegg.xyz Worker. Only the default export lives here: the Workers runtime treats
// every named export of the main module as an entrypoint. The logic is in ./release.js and ./lan.js.
import { route } from './release.js';
import { lanCleanup, lanRoute } from './lan.js';

export default {
  async fetch(request, env, ctx) {
    const answer = (await lanRoute(request, env)) || (await route(request, ctx));
    return answer || env.ASSETS.fetch(request);
  },
  // Daily cron (wrangler.jsonc): drops HTTPS names of PCs that stopped using them.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(lanCleanup(env).catch((error) => console.error('lan cleanup failed', error)));
  },
};
