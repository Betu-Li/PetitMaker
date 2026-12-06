// @ts-check
import { handleOpenCodeGo, isOpenCodeGoPath } from './opencode-go.js';

/** @typedef {{ ASSETS: { fetch(request: Request): Promise<Response> } }} WorkerEnv */

export default {
  /** @param {Request} request @param {WorkerEnv} env */
  fetch(request, env) {
    if (isOpenCodeGoPath(new URL(request.url).pathname)) return handleOpenCodeGo(request, env, fetch);
    return env.ASSETS.fetch(request);
  },
};
