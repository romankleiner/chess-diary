import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

// Only fetch is stubbed — the real route drives the real cache and parser.
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import { GET } from '@/app/api/models/route';
import { resetModelCatalogCache } from '@/lib/model-catalog-server';
import { FALLBACK_MODELS } from '@/lib/model-catalog';

const makeReq = (query = '') => new NextRequest(`http://localhost/api/models${query}`);

const listOf = (...ids: string[]) => ({
  ok: true,
  status: 200,
  json: async () => ({
    data: ids.map(id => ({ type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z' })),
    has_more: false,
  }),
});

const ENV_KEYS = ['ANTHROPIC_API_KEY', 'AI_GATEWAY_API_KEY', 'VERCEL_OIDC_TOKEN'] as const;
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  resetModelCatalogCache();
  fetchMock.mockReset();
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.ANTHROPIC_API_KEY = 'test-key';
  // No gateway credential unless a test sets one.
  delete process.env.AI_GATEWAY_API_KEY;
  delete process.env.VERCEL_OIDC_TOKEN;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('GET /api/models', () => {
  it('returns the list from Anthropic with its source and fetch time', async () => {
    fetchMock.mockResolvedValueOnce(listOf('claude-opus-4-8', 'claude-sonnet-5'));
    const res = await GET(makeReq());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.source).toBe('api');
    expect(body.models.map((m: any) => m.id)).toEqual(['claude-opus-4-8', 'claude-sonnet-5']);
    expect(body.models[0]).toMatchObject({ displayName: 'claude-opus-4-8', family: 'opus' });
    expect(typeof body.fetchedAt).toBe('string');
  });

  it('serves repeat requests from the cache', async () => {
    fetchMock.mockResolvedValueOnce(listOf('claude-opus-4-8'));
    await GET(makeReq());
    await GET(makeReq());
    await GET(makeReq());

    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('bypasses the cache with ?refresh=1', async () => {
    fetchMock.mockResolvedValueOnce(listOf('claude-opus-4-8')).mockResolvedValueOnce(listOf('claude-opus-4-8', 'claude-sonnet-6'));
    await GET(makeReq());
    const body = await (await GET(makeReq('?refresh=1'))).json();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(body.models.map((m: any) => m.id)).toContain('claude-sonnet-6');
  });

  it('ignores other values of the refresh parameter', async () => {
    fetchMock.mockResolvedValueOnce(listOf('claude-opus-4-8'));
    await GET(makeReq());
    await GET(makeReq('?refresh=0'));
    await GET(makeReq('?refresh=true'));

    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('still answers 200 with the built-in list when Anthropic cannot be reached', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const res = await GET(makeReq());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.source).toBe('fallback');
    expect(body.models.map((m: any) => m.id)).toEqual(FALLBACK_MODELS.map(m => m.id));
    expect(body.fetchedAt).toBeNull();
  });

  it('offers no gateway models, and does not fetch their list, without a gateway credential', async () => {
    fetchMock.mockResolvedValueOnce(listOf('claude-opus-4-8'));
    const body = await (await GET(makeReq())).json();

    expect(body.gateway).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0][0])).toContain('api.anthropic.com');
  });
});

describe('GET /api/models — other vendors through AI Gateway', () => {
  const gatewayList = {
    ok: true,
    status: 200,
    json: async () => ({
      object: 'list',
      data: [
        { id: 'google/gemini-4-neon', owned_by: 'google', name: 'Gemini 4 Neon', type: 'language', released: 1_795_478_400, modalities: { output: ['text'] }, pricing: { input: '0.000003', output: '0.000015' } },
        { id: 'google/gemini-4-neon-fast', owned_by: 'google', name: 'Gemini 4 Neon (Fast)', type: 'language', released: 1_795_478_400, modalities: { output: ['text'] } },
        { id: 'anthropic/claude-fable-5.2', owned_by: 'anthropic', name: 'Claude Fable 5.2', type: 'language', released: 1_795_000_000 },
      ],
    }),
  };

  /** Answers by host, so the two lists can be fetched in either order. */
  function serveBoth({ gatewayFails = false } = {}) {
    fetchMock.mockImplementation(async (url: unknown) => {
      if (String(url).startsWith('https://api.anthropic.com/')) return listOf('claude-opus-4-8');
      if (String(url) === 'https://ai-gateway.vercel.sh/v1/models') {
        if (gatewayFails) throw new TypeError('fetch failed');
        return gatewayList;
      }
      throw new Error(`unexpected fetch ${url}`);
    });
  }

  it('adds the gateway list when an AI Gateway key is set', async () => {
    process.env.AI_GATEWAY_API_KEY = 'gw-key';
    serveBoth();
    const body = await (await GET(makeReq())).json();

    expect(body.models.map((m: { id: string }) => m.id)).toEqual(['claude-opus-4-8']); // the Claude list is unchanged
    expect(body.gateway.source).toBe('api');
    expect(body.gateway.models).toEqual([
      expect.objectContaining({ id: 'google/gemini-4-neon', vendor: 'google', price: { input: 3, output: 15 } }),
    ]);
  });

  it('adds it for a deployed function, which gets a token on each request', async () => {
    serveBoth();
    const req = new NextRequest('http://localhost/api/models', { headers: { 'x-vercel-oidc-token': 'oidc' } });
    const body = await (await GET(req)).json();

    expect(body.gateway.models.map((m: { id: string }) => m.id)).toEqual(['google/gemini-4-neon']);
  });

  it('adds it locally with a pulled token', async () => {
    process.env.VERCEL_OIDC_TOKEN = 'local';
    serveBoth();
    const body = await (await GET(makeReq())).json();

    expect(body.gateway.source).toBe('api');
  });

  it('keeps the Claude list working when the gateway cannot be reached', async () => {
    process.env.AI_GATEWAY_API_KEY = 'gw-key';
    serveBoth({ gatewayFails: true });
    const res = await GET(makeReq());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.source).toBe('api');
    expect(body.gateway).toEqual({ models: [], source: 'fallback', fetchedAt: null });
  });

  it('refreshes both lists with ?refresh=1', async () => {
    process.env.AI_GATEWAY_API_KEY = 'gw-key';
    serveBoth();
    await GET(makeReq());
    await GET(makeReq());
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await GET(makeReq('?refresh=1'));
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
