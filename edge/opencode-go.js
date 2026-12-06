// @ts-check
/**
 * Same-origin relay for OpenCode Go. The browser cannot preflight the Go inference routes, so this
 * forwards only the assistant's Chat Completions and model-list requests to fixed official routes.
 * It stores and logs neither the user's key nor the request body.
 */

export const OPENCODE_GO_PROXY_PREFIX = '/api/opencode-go';
export const OPENCODE_GO_PROXY_BASE_PATH = '/api/opencode-go/openai/v1';
export const OPENCODE_GO_MAX_BODY_BYTES = 12 * 1024 * 1024;

const CHAT_PATH = '/api/opencode-go/openai/v1/chat/completions';
const MODELS_PATH = '/api/opencode-go/openai/v1/models';
const APP_USER_AGENT = 'PetitMaker';
const BEARER = /^Bearer ([\x21-\x7e]{1,4096})$/;
const SESSION_ID = /^ses_[A-Za-z0-9_-]{16,128}$/;
const ALLOWED_HEADERS = new Set(['authorization', 'content-type', 'x-opencode-session']);

/** @type {Record<string, { method: 'GET' | 'POST', url: string }>} */
const ROUTES = {
  [MODELS_PATH]: { method: 'GET', url: 'https://opencode.ai/inference/go/v1/models' },
  [CHAT_PATH]: { method: 'POST', url: 'https://opencode.ai/inference/go/openai/v1/chat/completions' },
};

/** @param {number} status @param {string} code @param {Record<string, string>} [extra] */
function answer(status, code, extra = {}) {
  return new Response(JSON.stringify({ error: code }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    },
  });
}

/** @param {Request} request @param {boolean} required */
function originHeaders(request, required) {
  const origin = request.headers.get('Origin');
  if (origin === null) return required ? null : {};
  try {
    const parsed = new URL(origin);
    if (parsed.origin !== origin || origin !== new URL(request.url).origin) return null;
  } catch {
    return null;
  }
  return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
}

/** @param {Request} request */
async function readBoundedBody(request) {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > OPENCODE_GO_MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * The route table is fixed above. This second check ensures no future route can accidentally turn
 * this handler into an arbitrary URL fetcher; IP literals, private hosts, alternate ports and HTTP
 * are rejected before the request is sent.
 * @param {string} raw
 */
function safeUpstream(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'opencode.ai'
      || url.username || url.password || url.port || url.search || url.hash
      || !url.pathname.startsWith('/inference/go/')) return null;
    return url;
  } catch {
    return null;
  }
}

/** @param {Response} upstream @param {Record<string, string>} cors */
function relay(upstream, cors) {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...cors,
  });
  for (const name of ['Content-Type', 'Retry-After', 'X-Request-Id']) {
    const value = upstream.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const body = upstream.status === 204 || upstream.status === 304 ? null : upstream.body;
  return new Response(body, { status: upstream.status, headers });
}

/** @param {Request} request @param {unknown} _env @param {typeof fetch} fetchFn */
export async function handleOpenCodeGo(request, _env, fetchFn) {
  const path = new URL(request.url).pathname;
  const route = ROUTES[path];
  if (!route) return answer(404, 'not_found');

  if (request.method === 'OPTIONS') {
    const cors = originHeaders(request, true);
    if (!cors) return answer(403, 'forbidden_origin');
    const requestedMethod = request.headers.get('Access-Control-Request-Method')?.toUpperCase();
    if (requestedMethod !== route.method) {
      const allow = route.method === 'GET' ? 'GET, OPTIONS' : 'POST, OPTIONS';
      return answer(405, 'method_not_allowed', { Allow: allow, ...cors });
    }
    const requestedHeaders = (request.headers.get('Access-Control-Request-Headers') ?? '')
      .split(',').map((header) => header.trim().toLowerCase()).filter(Boolean);
    if (requestedHeaders.some((header) => !ALLOWED_HEADERS.has(header))) return answer(403, 'forbidden_headers', cors);
    const allow = route.method === 'GET' ? 'GET, OPTIONS' : 'POST, OPTIONS';
    return new Response(null, {
      status: 204,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...cors,
        'Access-Control-Allow-Methods': allow,
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-OpenCode-Session',
        'Access-Control-Max-Age': '600',
      },
    });
  }

  if (request.method !== route.method) {
    const allow = route.method === 'GET' ? 'GET, OPTIONS' : 'POST, OPTIONS';
    return answer(405, 'method_not_allowed', { Allow: allow });
  }
  const cors = originHeaders(request, route.method === 'POST');
  if (!cors) return answer(403, 'forbidden_origin');

  const authorization = request.headers.get('Authorization') ?? '';
  if (!BEARER.test(authorization)) return answer(401, 'missing_api_key', cors);

  /** @type {Uint8Array | null | undefined} */
  let body;
  const sessionId = route.method === 'POST' ? request.headers.get('x-opencode-session') ?? '' : '';
  if (route.method === 'POST') {
    if (!SESSION_ID.test(sessionId)) return answer(400, 'invalid_session', cors);
    if (!(request.headers.get('Content-Type') ?? '').toLowerCase().startsWith('application/json')) {
      return answer(415, 'unsupported_media_type', cors);
    }
    const length = request.headers.get('Content-Length');
    if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))) {
      return answer(400, 'invalid_content_length', cors);
    }
    if (length !== null && Number(length) > OPENCODE_GO_MAX_BODY_BYTES) return answer(413, 'too_large', cors);
    try {
      body = await readBoundedBody(request);
    } catch {
      return answer(400, 'invalid_body', cors);
    }
    if (body === null) return answer(413, 'too_large', cors);
    try {
      const payload = JSON.parse(new TextDecoder().decode(body));
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)
        || typeof payload.model !== 'string' || !Array.isArray(payload.messages)) {
        return answer(400, 'invalid_request', cors);
      }
    } catch {
      return answer(400, 'invalid_request', cors);
    }
  }

  const url = safeUpstream(route.url);
  if (!url) return answer(500, 'invalid_upstream', cors);
  const headers = new Headers({
    Accept: 'application/json, text/event-stream',
    'User-Agent': APP_USER_AGENT,
  });
  headers.set('Authorization', authorization);
  if (route.method === 'POST') {
    headers.set('Content-Type', 'application/json');
    headers.set('x-opencode-session', sessionId);
  }

  try {
    const upstream = await fetchFn(url, {
      method: route.method,
      headers,
      ...(body === undefined ? {} : { body }),
      redirect: 'error',
      signal: request.signal,
    });
    return relay(upstream, cors);
  } catch {
    return answer(request.signal.aborted ? 499 : 502, 'upstream_unavailable', cors);
  }
}

/** @param {string} pathname */
export function isOpenCodeGoPath(pathname) {
  return pathname === OPENCODE_GO_PROXY_PREFIX || pathname.startsWith(`${OPENCODE_GO_PROXY_PREFIX}/`);
}

export default {
  /** @param {Request} request @param {unknown} _context @param {unknown} env */
  fetch(request, _context, env) {
    return handleOpenCodeGo(request, env, fetch);
  },
};
