import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { callGatewayChat, gatewayCredential, GATEWAY_MODELS_URL } from '@/lib/ai-gateway-server';

const ENV_KEYS = ['AI_GATEWAY_API_KEY', 'VERCEL_OIDC_TOKEN'] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

// ─── gatewayCredential ────────────────────────────────────────────────────────

describe('gatewayCredential', () => {
  const headers = (token?: string) => new Headers(token ? { 'x-vercel-oidc-token': token } : {});

  it('is null when there is nothing to call the gateway with', () => {
    expect(gatewayCredential()).toBeNull();
    expect(gatewayCredential(headers())).toBeNull();
  });

  it('uses the token Vercel adds to each request of a deployed function', () => {
    expect(gatewayCredential(headers('request-token'))).toBe('request-token');
  });

  it('uses the pulled local token when there is no request token', () => {
    process.env.VERCEL_OIDC_TOKEN = 'local-token';
    expect(gatewayCredential(headers())).toBe('local-token');
    expect(gatewayCredential(headers('request-token'))).toBe('request-token');
  });

  it('prefers an API key over either token', () => {
    process.env.AI_GATEWAY_API_KEY = 'api-key';
    process.env.VERCEL_OIDC_TOKEN = 'local-token';
    expect(gatewayCredential(headers('request-token'))).toBe('api-key');
  });

  it('ignores empty values', () => {
    process.env.AI_GATEWAY_API_KEY = '';
    process.env.VERCEL_OIDC_TOKEN = 'local-token';
    expect(gatewayCredential(headers(''))).toBe('local-token');
  });
});

// ─── callGatewayChat ──────────────────────────────────────────────────────────

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const fail = (status: number, body = '') => ({ ok: false, status, json: async () => JSON.parse(body), text: async () => body });

function fakeFetch(reply: unknown) {
  const fn = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => {
    if (reply instanceof Error) throw reply;
    return reply as Response;
  });
  return { fetchFn: fn as unknown as typeof fetch, fn };
}

const request = (fetchFn: typeof fetch) => ({
  model: 'google/gemini-4-neon',
  maxTokens: 7200,
  messages: [{ role: 'user' as const, content: 'Analyse this.' }],
  credential: 'secret-token',
  timeoutMs: 30_000,
  logLabel: 'entry 7',
  fetchFn,
});

describe('callGatewayChat — the request', () => {
  it('posts an OpenAI-style chat request to the gateway with the credential', async () => {
    const { fetchFn, fn } = fakeFetch(ok({ choices: [{ message: { content: 'Hi' }, finish_reason: 'stop' }] }));
    await callGatewayChat(request(fetchFn));

    const [url, init] = fn.mock.calls[0];
    expect(url).toBe('https://ai-gateway.vercel.sh/v1/chat/completions');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer secret-token' });
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'google/gemini-4-neon',
      max_tokens: 7200,
      messages: [{ role: 'user', content: 'Analyse this.' }],
      providerOptions: { gateway: { sort: 'tps' } }, // the host that writes fastest
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('asks for a reasoning effort when given one', async () => {
    const { fetchFn, fn } = fakeFetch(ok({ choices: [{ message: { content: 'Hi' } }] }));
    await callGatewayChat({ ...request(fetchFn), effort: 'low' });
    expect(JSON.parse(String(fn.mock.calls[0][1]?.body)).reasoning).toEqual({ effort: 'low' });
  });

  it('leaves the effort to the model when given none', async () => {
    const { fetchFn, fn } = fakeFetch(ok({ choices: [{ message: { content: 'Hi' } }] }));
    await callGatewayChat({ ...request(fetchFn), effort: null });
    expect(JSON.parse(String(fn.mock.calls[0][1]?.body))).not.toHaveProperty('reasoning');
  });

  it('reads the model list from the same gateway', () => {
    expect(GATEWAY_MODELS_URL).toBe('https://ai-gateway.vercel.sh/v1/models');
  });
});

describe('callGatewayChat — the speed log', () => {
  const usage = { completion_tokens: 4_100, completion_tokens_details: { reasoning_tokens: 3_500 } };
  const routing = { gateway: { routing: { resolvedProvider: 'novita', finalProvider: 'azure' } } };
  const logged = () => vi.mocked(console.log).mock.calls.map(([line]) => String(line)).filter(line => line.includes('speed:'));
  /** A clock that moves on 20 s during the call */
  const twentySeconds = () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => { const at = now; now += 20_000; return at; });
  };

  it.each([
    ['on the reply', { provider_metadata: routing }, {}],
    ['on the message', {}, { provider_metadata: routing }],
    ['in the AI SDK’s spelling', { providerMetadata: routing }, {}],
  ])('says who answered, how much was thinking, and how fast, with the host %s', async (_where, onReply, onMessage) => {
    twentySeconds();
    const { fetchFn } = fakeFetch(ok({ ...onReply, usage, choices: [{ message: { content: 'Hi', ...onMessage } }] }));
    await callGatewayChat(request(fetchFn));
    expect(logged()).toEqual([
      '[AI-ANALYSIS] entry 7 speed: google/gemini-4-neon on azure, 20.0s, 4100 tokens (3500 thinking), 205 tokens/s',
    ]);
  });

  it('copes with a reply that says none of it', async () => {
    const { fetchFn } = fakeFetch(ok({ choices: [{ message: { content: 'Hi' } }] }));
    expect(await callGatewayChat(request(fetchFn))).toEqual({ text: 'Hi', truncated: false });
    expect(logged()[0]).toMatch(/on unknown host, .*tokens not reported/);
  });
});

describe('callGatewayChat — the answer', () => {
  it('returns the text of the first choice', async () => {
    const { fetchFn } = fakeFetch(ok({ choices: [{ message: { content: 'Nice move.' }, finish_reason: 'stop' }] }));
    expect(await callGatewayChat(request(fetchFn))).toEqual({ text: 'Nice move.', truncated: false });
  });

  it('joins an answer sent as a list of parts', async () => {
    const { fetchFn } = fakeFetch(
      ok({ choices: [{ message: { content: [{ type: 'text', text: 'One ' }, { type: 'x' }, { type: 'text', text: 'two' }] } }] })
    );
    expect(await callGatewayChat(request(fetchFn))).toEqual({ text: 'One two', truncated: false });
  });

  it('does not mix the reasoning into the answer', async () => {
    const { fetchFn } = fakeFetch(
      ok({ choices: [{ message: { content: 'Answer', reasoning: 'Long thoughts' }, finish_reason: 'stop' }] })
    );
    expect(await callGatewayChat(request(fetchFn))).toEqual({ text: 'Answer', truncated: false });
  });

  it('says when the answer was cut off at the token limit', async () => {
    const { fetchFn } = fakeFetch(ok({ choices: [{ message: { content: 'Half an ans' }, finish_reason: 'length' }] }));
    expect(await callGatewayChat(request(fetchFn))).toEqual({ text: 'Half an ans', truncated: true });
  });

  it('treats a missing answer text as empty', async () => {
    const { fetchFn } = fakeFetch(ok({ choices: [{ message: { content: null }, finish_reason: 'stop' }] }));
    expect(await callGatewayChat(request(fetchFn))).toEqual({ text: '', truncated: false });
  });

  it('reports a reply with no choices as an error worth retrying', async () => {
    const { fetchFn } = fakeFetch(ok({ choices: [] }));
    expect(await callGatewayChat(request(fetchFn))).toEqual({ error: 'AI Gateway returned no answer', retryable: true });
  });
});

describe('callGatewayChat — failures', () => {
  const errorBody = (message: string) => JSON.stringify({ error: { message, type: 'x' } });

  it('explains running out of credit, and does not retry', async () => {
    const { fetchFn } = fakeFetch(fail(402, errorBody('No positive credit balance')));
    expect(await callGatewayChat(request(fetchFn))).toEqual({
      error: 'AI Gateway returned 402: No positive credit balance (add credit under AI Gateway in the Vercel dashboard)',
      retryable: false,
    });
  });

  it('explains a rejected credential, and does not retry', async () => {
    const { fetchFn } = fakeFetch(fail(401, errorBody('Invalid token')));
    const result = await callGatewayChat(request(fetchFn));
    expect(result).toMatchObject({ retryable: false });
    expect('error' in result && result.error).toMatch(/Invalid token.*AI_GATEWAY_API_KEY.*vercel env pull/);
  });

  it('passes on the gateway’s own reason for a 403, without blaming the credential', async () => {
    // What the gateway says when a model isn't on the free tier
    const { fetchFn } = fakeFetch(fail(403, errorBody('Free tier users do not have access to this model.')));
    expect(await callGatewayChat(request(fetchFn))).toEqual({
      error: 'AI Gateway returned 403: Free tier users do not have access to this model.',
      retryable: false,
    });
  });

  it('suggests checking the credential for a 403 that comes with no reason', async () => {
    const { fetchFn } = fakeFetch(fail(403, 'Forbidden'));
    const result = await callGatewayChat(request(fetchFn));
    expect('error' in result && result.error).toBe(
      'AI Gateway returned 403 (check AI_GATEWAY_API_KEY; locally, `vercel env pull` renews an expired token)'
    );
  });

  it.each([408, 429, 500, 503])('marks %i as worth retrying', async status => {
    const { fetchFn } = fakeFetch(fail(status, 'busy'));
    expect(await callGatewayChat(request(fetchFn))).toEqual({ error: `AI Gateway returned ${status}`, retryable: true });
  });

  it('does not retry a bad request such as an unknown model', async () => {
    const { fetchFn } = fakeFetch(fail(404, errorBody('Model not found')));
    expect(await callGatewayChat(request(fetchFn))).toEqual({
      error: 'AI Gateway returned 404: Model not found',
      retryable: false,
    });
  });

  it('reports a timeout as not worth retrying, and says what to do', async () => {
    const timeout = new Error('timed out');
    timeout.name = 'TimeoutError';
    const { fetchFn } = fakeFetch(timeout);
    expect(await callGatewayChat(request(fetchFn))).toEqual({
      error: 'The AI request timed out after 30s; try a lower reasoning effort or a faster model in Settings',
      retryable: false,
    });
  });

  it('reports a network failure, worth retrying', async () => {
    const { fetchFn } = fakeFetch(new TypeError('fetch failed'));
    expect(await callGatewayChat(request(fetchFn))).toEqual({
      error: 'Could not reach AI Gateway: fetch failed',
      retryable: true,
    });
  });

  it('never puts the credential in an error message', async () => {
    const { fetchFn } = fakeFetch(fail(401, errorBody('Invalid token')));
    const result = await callGatewayChat(request(fetchFn));
    expect(JSON.stringify(result)).not.toContain('secret-token');
  });
});
