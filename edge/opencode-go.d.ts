export const OPENCODE_GO_PROXY_PREFIX: string;
export const OPENCODE_GO_PROXY_BASE_PATH: string;
export const OPENCODE_GO_MAX_BODY_BYTES: number;
export function isOpenCodeGoPath(pathname: string): boolean;
export function handleOpenCodeGo(request: Request, env: unknown, fetchFn: typeof fetch): Promise<Response>;
declare const routine: {
  fetch(request: Request, context: unknown, env: unknown): Promise<Response>;
};
export default routine;
