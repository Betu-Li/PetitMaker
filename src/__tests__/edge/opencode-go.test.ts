import { afterEach, describe, expect, it, vi } from 'vitest';
import cloudflareWorker from '../../../edge/cloudflare-worker.js';
import signInEdge from '../../../edge/sign-in.js';
import {
  handleOpenCodeGo,
  isOpenCodeGoPath,
  OPENCODE_GO_PROXY_BASE_PATH,
  OPENCODE_GO_PROXY_PREFIX,
} from '../../../edge/opencode-go.js';

const SITE = 'https://site.test';
const KEY = 'go-api-key-value';
const SESSION = 'ses_0123456789abcdef0123456789abcdef';
const CHAT_PATH = `${OPENCODE_GO_PROXY_BASE_PATH}/chat/completions`;
const MODELS_PATH = `${OPENCODE_GO_PROXY_BASE_PATH}/models`;

afterEach(() => { vi.unstubAllGlobals(); });

function request(
  method: string,
  path: string,
  opts: { origin?: string | null; headers?: HeadersInit; body?: string } = {},
): Request {
  const headers = new Headers(opts.headers);
  if (opts.origin !== null) headers.set('Origin', opts.origin ?? SITE);
  return new Request(new URL(path, SITE), {
    method,
    headers,
    ...(opts.body === undefined ? {} : { body: opts.body }),
  });
}

function upstreamReply(status = 200, body = 'data: {"choices":[]}\n\n') {
  const seen: { url: string; init?: RequestInit }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    seen.push({ url: String(input), init });
    return new Response(body, {
      status,
      headers: { 'Content-Type': status === 200 ? 'text/event-stream' : 'application/json', 'Set-Cookie': 'not-forwarded=1' },
    });
  };
  return { seen, fetcher };
}

const requestBody = JSON.stringify({
  model: 'kimi-k3',
  messages: [{ role: 'user', content: 'hello' }],
  stream: true,
});

describe('OpenCode Go edge relay', () => {
  it('relays only the fixed Chat route, keeps the SSE stream, and forwards the validated session and key', async () => {
    const { seen, fetcher } = upstreamReply();
    const response = await handleOpenCodeGo(request('POST', CHAT_PATH, {
      headers: {
        Authorization: `Bearer ${KEY}`,
        'Content-Type': 'application/json',
        'x-opencode-session': SESSION,
        Cookie: 'private=not-forwarded',
      },
      body: requestBody,
    }), {}, fetcher);

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(await response.text()).toContain('data:');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions');
    const sent = new Headers(seen[0]?.init?.headers);
    expect(sent.get('Authorization')).toBe(`Bearer ${KEY}`);
    expect(sent.get('x-opencode-session')).toBe(SESSION);
    expect(sent.get('User-Agent')).toBe('PetitMaker');
    expect(sent.get('Cookie')).toBeNull();
    expect(sent.get('Origin')).toBeNull();
    expect(seen[0]?.init?.redirect).toBe('error');
    expect(new TextDecoder().decode(seen[0]?.init?.body as Uint8Array)).toBe(requestBody);
  });

  it('maps model discovery to Go’s model catalog without requiring a session header', async () => {
    const catalog = JSON.stringify({ object: 'list', data: [{ id: 'kimi-k3', type: 'chat' }] });
    const { seen, fetcher } = upstreamReply(200, catalog);
    const response = await handleOpenCodeGo(request('GET', MODELS_PATH, {
      origin: null,
      headers: { Authorization: `Bearer ${KEY}` },
    }), {}, fetcher);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(JSON.parse(catalog));
    expect(seen[0]?.url).toBe('https://opencode.ai/inference/go/v1/models');
    expect(new Headers(seen[0]?.init?.headers).get('Authorization')).toBe(`Bearer ${KEY}`);
    expect(new Headers(seen[0]?.init?.headers).get('x-opencode-session')).toBeNull();
  });

  it('answers same-origin preflight for the supported request headers without contacting Go', async () => {
    const { seen, fetcher } = upstreamReply();
    const response = await handleOpenCodeGo(request('OPTIONS', CHAT_PATH, {
      headers: {
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type,x-opencode-session',
      },
    }), {}, fetcher);

    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(SITE);
    expect(response.headers.get('Access-Control-Allow-Headers')).toContain('X-OpenCode-Session');
    expect(seen).toEqual([]);
  });

  it('rejects non-same-origin requests and unknown routes before any upstream call', async () => {
    const { seen, fetcher } = upstreamReply();
    const crossOrigin = await handleOpenCodeGo(request('POST', CHAT_PATH, {
      origin: 'https://attacker.test',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'x-opencode-session': SESSION },
      body: requestBody,
    }), {}, fetcher);
    const unknown = await handleOpenCodeGo(request('GET', `${OPENCODE_GO_PROXY_PREFIX}/unlisted`, {
      headers: { Authorization: `Bearer ${KEY}` },
    }), {}, fetcher);

    expect(crossOrigin.status).toBe(403);
    expect(unknown.status).toBe(404);
    expect(seen).toEqual([]);
  });

  it('requires a bearer key, session id, JSON body, and valid chat payload', async () => {
    const { seen, fetcher } = upstreamReply();
    const noKey = await handleOpenCodeGo(request('GET', MODELS_PATH, { origin: null }), {}, fetcher);
    const noSession = await handleOpenCodeGo(request('POST', CHAT_PATH, {
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }, body: requestBody,
    }), {}, fetcher);
    const badBody = await handleOpenCodeGo(request('POST', CHAT_PATH, {
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'x-opencode-session': SESSION }, body: '{bad',
    }), {}, fetcher);
    const wrongType = await handleOpenCodeGo(request('POST', CHAT_PATH, {
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'text/plain', 'x-opencode-session': SESSION }, body: requestBody,
    }), {}, fetcher);

    expect(noKey.status).toBe(401);
    expect(noSession.status).toBe(400);
    expect(badBody.status).toBe(400);
    expect(wrongType.status).toBe(415);
    expect(seen).toEqual([]);
  });

  it('bounds request bodies and does not expose upstream failure details or key material', async () => {
    const { seen, fetcher } = upstreamReply();
    const tooLarge = await handleOpenCodeGo(request('POST', CHAT_PATH, {
      headers: {
        Authorization: `Bearer ${KEY}`,
        'Content-Type': 'application/json',
        'Content-Length': String(12 * 1024 * 1024 + 1),
        'x-opencode-session': SESSION,
      },
      body: '{}',
    }), {}, fetcher);
    const down: typeof fetch = async () => { throw new Error(`upstream refused ${KEY}`); };
    const unavailable = await handleOpenCodeGo(request('GET', MODELS_PATH, {
      origin: null, headers: { Authorization: `Bearer ${KEY}` },
    }), {}, down);

    expect(tooLarge.status).toBe(413);
    expect(unavailable.status).toBe(502);
    expect(await unavailable.text()).not.toContain(KEY);
    expect(seen).toEqual([]);
  });

  it('routes Cloudflare API requests through the Worker and leaves assets on the binding', async () => {
    const { seen, fetcher } = upstreamReply(200, JSON.stringify({ object: 'list', data: [] }));
    vi.stubGlobal('fetch', fetcher);
    const assets = { fetch: vi.fn(async () => new Response('static asset')) };
    const go = await cloudflareWorker.fetch(request('GET', MODELS_PATH, {
      headers: { Authorization: `Bearer ${KEY}` },
    }), { ASSETS: assets });
    const asset = await cloudflareWorker.fetch(request('GET', '/index.html'), { ASSETS: assets });

    expect(go.status).toBe(200);
    expect(seen[0]?.url).toBe('https://opencode.ai/inference/go/v1/models');
    expect(assets.fetch).toHaveBeenCalledTimes(1);
    expect(await asset.text()).toBe('static asset');
  });

  it('dispatches the Go route from the ESA entrypoint before falling through to static assets', async () => {
    const { seen, fetcher } = upstreamReply(200, JSON.stringify({ object: 'list', data: [] }));
    vi.stubGlobal('fetch', fetcher);
    const assets = { fetch: vi.fn(async () => new Response('static asset')) };
    const response = await signInEdge.fetch(request('GET', MODELS_PATH, {
      headers: { Authorization: `Bearer ${KEY}` },
    }), {}, { Assets: assets });

    expect(response.status).toBe(200);
    expect(seen[0]?.url).toBe('https://opencode.ai/inference/go/v1/models');
    expect(assets.fetch).not.toHaveBeenCalled();
  });

  it('matches only the Go API prefix', () => {
    expect(isOpenCodeGoPath(OPENCODE_GO_PROXY_PREFIX)).toBe(true);
    expect(isOpenCodeGoPath(CHAT_PATH)).toBe(true);
    expect(isOpenCodeGoPath('/api/sign-in/modelscope')).toBe(false);
  });
});
