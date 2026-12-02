// Entry of the visubly.duytheegg.xyz Worker. Only the default export lives here: the Workers runtime treats
// every named export of the main module as an entrypoint. The logic is in ./release.js.
import { route } from './release.js';

export default {
  async fetch(request, env, ctx) {
    const answer = await route(request, ctx);
    return answer || env.ASSETS.fetch(request);
  },
};
