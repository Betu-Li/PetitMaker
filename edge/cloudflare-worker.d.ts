interface CloudflareAssets {
  fetch(request: Request): Promise<Response>;
}

interface CloudflareEnv { ASSETS: CloudflareAssets }

declare const worker: {
  fetch(request: Request, env: CloudflareEnv): Promise<Response>;
};
export default worker;
