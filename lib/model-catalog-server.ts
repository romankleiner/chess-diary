/**
 * Fetches and caches the two model lists:
 * - Claude models, from Anthropic's Models API (needs ANTHROPIC_API_KEY);
 * - other vendors' models, from Vercel AI Gateway's public model list.
 * Server-only; the pure logic that turns the lists into a dropdown lives in
 * lib/model-catalog.ts.
 *
 * Freshness: each list is re-fetched at most every CATALOG_TTL_MS, whenever it
 * is asked for after that. If a source can't be reached, the last good copy is
 * served rather than the built-in fallback, which only appears when there has
 * never been a successful fetch.
 */
import { FALLBACK_MODELS, parseGatewayModelList, parseModelList } from './model-catalog';
import type { ModelInfo } from './model-catalog';
import { GATEWAY_MODELS_URL } from './ai-gateway-server';

const MODELS_URL = 'https://api.anthropic.com/v1/models';
const PAGE_SIZE = 100;
const MAX_PAGES = 5; // a hard stop so a misbehaving cursor can never loop forever
const REQUEST_TIMEOUT_MS = 8_000;

export const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;

export interface ModelCatalog {
  models: ModelInfo[];
  /**
   * api      – fetched from the source (now, or within the last CATALOG_TTL_MS)
   * stale    – the source couldn't be reached; this is the last list we did get
   * fallback – never fetched successfully; this is the built-in list
   */
  source: 'api' | 'stale' | 'fallback';
  fetchedAt: string | null;
}

export interface CatalogOptions {
  /** Skip the cache and fetch now (the "Refresh" button). */
  forceRefresh?: boolean;
  fetchFn?: typeof fetch;
  now?: () => number;
}

/** Fetch every page of Anthropic's Models API. Throws if it can't produce a usable list. */
export async function fetchModelList(fetchFn: typeof fetch = fetch): Promise<ModelInfo[]> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set');

  const models: ModelInfo[] = [];
  let afterId: string | undefined;

  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(MODELS_URL);
    url.searchParams.set('limit', String(PAGE_SIZE));
    if (afterId) url.searchParams.set('after_id', afterId);

    const response = await fetchFn(url.toString(), {
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Models API returned ${response.status}`);

    const body = await response.json();
    models.push(...parseModelList(body));

    if (!body?.has_more || !body?.last_id) break;
    afterId = body.last_id;
  }

  if (models.length === 0) throw new Error('Models API returned no usable models');
  return models;
}

/**
 * Fetch the gateway's model list (one page, public — no credential needed to
 * read it). Throws if it can't produce a usable list.
 */
export async function fetchGatewayModelList(fetchFn: typeof fetch = fetch): Promise<ModelInfo[]> {
  const response = await fetchFn(GATEWAY_MODELS_URL, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`AI Gateway model list returned ${response.status}`);

  const models = parseGatewayModelList(await response.json());
  if (models.length === 0) throw new Error('AI Gateway model list held no usable models');
  return models;
}

/**
 * One cached list: served from memory within the TTL, re-fetched after it,
 * the last good copy if a fetch fails, and the fallback if none ever worked.
 * Simultaneous requests share one fetch.
 */
function cachedCatalog(name: string, fetchList: (fetchFn?: typeof fetch) => Promise<ModelInfo[]>, fallback: ModelInfo[]) {
  let cache: { models: ModelInfo[]; at: number } | null = null;
  let inflight: Promise<ModelCatalog> | null = null;

  async function get(options: CatalogOptions = {}): Promise<ModelCatalog> {
    const now = options.now ?? Date.now;

    if (cache && !options.forceRefresh && now() - cache.at < CATALOG_TTL_MS) {
      return { models: cache.models, source: 'api', fetchedAt: new Date(cache.at).toISOString() };
    }

    if (inflight) return inflight;

    const run = (async (): Promise<ModelCatalog> => {
      try {
        const models = await fetchList(options.fetchFn);
        cache = { models, at: now() };
        return { models, source: 'api', fetchedAt: new Date(cache.at).toISOString() };
      } catch (error) {
        console.error(`[MODELS] Could not refresh the ${name} model list:`, error instanceof Error ? error.message : error);
        if (cache) {
          return { models: cache.models, source: 'stale', fetchedAt: new Date(cache.at).toISOString() };
        }
        return { models: fallback, source: 'fallback', fetchedAt: null };
      }
    })();

    inflight = run;
    try {
      return await run;
    } finally {
      if (inflight === run) inflight = null;
    }
  }

  function reset() {
    cache = null;
    inflight = null;
  }

  return { get, reset };
}

const claudeCatalog = cachedCatalog('Anthropic', fetchModelList, FALLBACK_MODELS);
// No built-in list for the gateway: hundreds of models that change weekly would
// be wrong by the time anyone saw it. Until a fetch works, only Claude is offered.
const gatewayCatalog = cachedCatalog('AI Gateway', fetchGatewayModelList, []);

/** The Claude models, from Anthropic. */
export function getModelCatalog(options: CatalogOptions = {}): Promise<ModelCatalog> {
  return claudeCatalog.get(options);
}

/** Other vendors' models, from Vercel AI Gateway. */
export function getGatewayCatalog(options: CatalogOptions = {}): Promise<ModelCatalog> {
  return gatewayCatalog.get(options);
}

/** Forget everything cached — for tests. */
export function resetModelCatalogCache(): void {
  claudeCatalog.reset();
  gatewayCatalog.reset();
}
