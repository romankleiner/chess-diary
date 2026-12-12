/**
 * The list of models offered for AI analysis — pure logic, no I/O, safe to
 * import from both the server and the browser. (Fetching and caching the lists
 * lives in lib/model-catalog-server.ts.)
 *
 * Two sources:
 * - Claude models, called directly with the Anthropic key. Their IDs look like
 *   "claude-sonnet-5".
 * - Other vendors' models (Google, OpenAI, DeepSeek, Qwen, …), called through
 *   Vercel AI Gateway with one Vercel credential. Their IDs carry the vendor,
 *   like "google/gemini-4-neon", which is how the two are told apart.
 *
 * The Settings dropdown used to be a hand-edited list that went stale whenever a
 * model shipped. Now both lists are fetched; this module turns them into
 * something sensible to show: newest first, grouped, with a bounded number of
 * models per group, and graceful handling of a saved choice that is no longer
 * on the list.
 *
 * The list is refreshed automatically; the SELECTED model never is. A newer
 * model can change cost and behaviour (Sonnet 5 uses a different tokenizer, for
 * example), so we only suggest it.
 */

export type ModelFamily = 'fable' | 'mythos' | 'opus' | 'sonnet' | 'haiku' | 'other';

export interface ModelInfo {
  id: string;
  displayName: string;
  /** Release timestamp from the API (ISO 8601); null for the built-in fallback list. */
  createdAt: string | null;
  family: ModelFamily;
  /** Gateway models only: who makes it ("google", "openai", …). */
  vendor?: string;
  /** Gateway models only: list price in US dollars per million tokens. */
  price?: { input: number; output: number };
  /** Gateway models only: the reasoning effort levels it accepts ("low", "high", …), if any. */
  efforts?: string[];
  /** Gateway models only: the most tokens it will write in one reply, thinking included. */
  maxOutputTokens?: number;
}

/**
 * Model used when the user has never chosen one. Deliberately fixed rather than
 * "latest Sonnet": a default that moved on its own would change cost and
 * behaviour for people who never touched the setting.
 */
export const DEFAULT_AI_MODEL = 'claude-sonnet-5';

/** Shown only if Anthropic's list cannot be fetched and nothing is cached. */
export const FALLBACK_MODELS: ModelInfo[] = [
  { id: 'claude-fable-5', displayName: 'Claude Fable 5', createdAt: null, family: 'fable' },
  { id: 'claude-opus-4-8', displayName: 'Claude Opus 4.8', createdAt: null, family: 'opus' },
  { id: 'claude-opus-4-7', displayName: 'Claude Opus 4.7', createdAt: null, family: 'opus' },
  { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', createdAt: null, family: 'opus' },
  { id: 'claude-sonnet-5', displayName: 'Claude Sonnet 5', createdAt: null, family: 'sonnet' },
  { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', createdAt: null, family: 'sonnet' },
  { id: 'claude-haiku-4-5', displayName: 'Claude Haiku 4.5', createdAt: null, family: 'haiku' },
];

// ─── identifying models ──────────────────────────────────────────────────────

/** Models whose ID names a vendor ("google/gemini-4-neon") go through Vercel AI Gateway. */
export function isGatewayModel(id: string): boolean {
  return id.includes('/');
}

export function familyOf(id: string): ModelFamily {
  if (isGatewayModel(id)) return 'other';
  const lower = id.toLowerCase();
  if (lower.includes('fable')) return 'fable';
  if (lower.includes('mythos')) return 'mythos';
  if (lower.includes('opus')) return 'opus';
  if (lower.includes('sonnet')) return 'sonnet';
  if (lower.includes('haiku')) return 'haiku';
  return 'other';
}

/**
 * The same model can be spelled with or without a snapshot date
 * ("claude-haiku-4-5" vs "claude-haiku-4-5-20251001") or as "-latest".
 * Strip those so a saved alias still matches the dated ID the API lists.
 */
export function normalizeModelId(id: string): string {
  return id.replace(/-(\d{8}|latest)$/, '');
}

/**
 * A short name for showing which model wrote a review:
 * "claude-sonnet-4-20250514" → "sonnet-4", "google/gemini-4-neon" → "gemini-4-neon".
 */
export function shortModelName(id: string): string {
  return normalizeModelId(id.replace(/^[^/]*\//, '')).replace(/^claude-/, '');
}

/** Numeric version parts: claude-opus-4-8 → [4, 8]; claude-3-5-sonnet-… → [3, 5]; claude-sonnet-5 → [5]. */
function versionOf(id: string): number[] {
  return normalizeModelId(id)
    .split(/[-.]/)
    .filter(part => /^\d+$/.test(part))
    .map(Number);
}

/** Sort comparator: newest model first. Version beats release date beats id. */
export function compareNewestFirst(a: ModelInfo, b: ModelInfo): number {
  const av = versionOf(a.id);
  const bv = versionOf(b.id);
  for (let i = 0; i < Math.max(av.length, bv.length); i++) {
    const diff = (bv[i] ?? -1) - (av[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || b.id.localeCompare(a.id);
}

// ─── reading the API response ────────────────────────────────────────────────

/** "claude-opus-4-8" → "Claude Opus 4.8" — only used if the API gives no display_name. */
function prettifyId(id: string): string {
  const words = normalizeModelId(id).split('-');
  const name: string[] = [];
  const version: string[] = [];
  for (const word of words) (/^\d+$/.test(word) ? version : name).push(word);
  const title = name.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  return version.length ? `${title} ${version.join('.')}` : title;
}

/**
 * Pull the usable models out of a Models API page ({ data: [{ id, display_name,
 * created_at, … }] }). Ignores anything malformed rather than failing, and
 * removes duplicate IDs.
 */
export function parseModelList(payload: unknown): ModelInfo[] {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];

  const seen = new Set<string>();
  const models: ModelInfo[] = [];
  for (const item of data) {
    const record = item as { id?: unknown; display_name?: unknown; created_at?: unknown } | null;
    const id = record?.id;
    if (typeof id !== 'string' || !id.startsWith('claude-') || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      displayName:
        typeof record?.display_name === 'string' && record.display_name.trim()
          ? record.display_name.trim()
          : prettifyId(id),
      createdAt: typeof record?.created_at === 'string' ? record.created_at : null,
      family: familyOf(id),
    });
  }
  return models;
}

// ─── models from Vercel AI Gateway ───────────────────────────────────────────

/**
 * The vendors offered through the gateway, in dropdown order, with their group
 * labels. The gateway lists about forty vendors and hundreds of models; these
 * make the leading frontier and open-weight models. Add a line here to offer
 * another. Anthropic is left out on purpose: Claude is called directly.
 */
export const GATEWAY_VENDORS: { vendor: string; label: string }[] = [
  { vendor: 'google', label: 'Google Gemini' },
  { vendor: 'openai', label: 'OpenAI' },
  { vendor: 'spacexai', label: 'Grok (SpaceX AI)' },
  { vendor: 'deepseek', label: 'DeepSeek' },
  { vendor: 'alibaba', label: 'Qwen (Alibaba)' },
  { vendor: 'moonshotai', label: 'Kimi (Moonshot AI)' },
  { vendor: 'zai', label: 'GLM (Z.ai)' },
  { vendor: 'mistral', label: 'Mistral' },
  { vendor: 'meta', label: 'Meta' },
  { vendor: 'minimax', label: 'MiniMax' },
];

/**
 * Copies of a model that differ only in speed, billing or snapshot ("-fast",
 * "-batch", "-highspeed", "-1017"), and special-purpose editions ("-code",
 * "-legal"). The plain model is listed instead.
 */
const VARIANT_ID =
  /-(fast|ultrafast|highspeed|batch|beta|exp|legal|code|contributor|non-reasoning|multi-agent)(?=-|$)|-\d{4}(?=-|$)/;

/** The gateway quotes US dollars per token as a string; we show dollars per million tokens. */
function perMillionTokens(raw: unknown): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  if (typeof raw === 'string' && !raw.trim()) return null;
  const perToken = Number(raw);
  return Number.isFinite(perToken) && perToken >= 0 ? Math.round(perToken * 1e10) / 1e4 : null;
}

/**
 * Pull the usable models out of the gateway's model list ({ data: [{ id,
 * owned_by, name, type, released, modalities, pricing, … }] }): chat models from
 * the vendors above that answer in text, without their speed/batch/snapshot
 * copies. Ignores anything malformed rather than failing.
 */
export function parseGatewayModelList(payload: unknown): ModelInfo[] {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];

  const vendors = new Set(GATEWAY_VENDORS.map(v => v.vendor));
  const seen = new Set<string>();
  const models: ModelInfo[] = [];
  for (const item of data) {
    const record = item as {
      id?: unknown; owned_by?: unknown; name?: unknown; type?: unknown;
      released?: unknown; created?: unknown;
      modalities?: { output?: unknown };
      pricing?: { input?: unknown; output?: unknown };
      reasoning_options?: unknown;
      max_tokens?: unknown;
    } | null;
    const id = record?.id;
    if (typeof id !== 'string' || !isGatewayModel(id) || seen.has(id)) continue;

    const [prefix, ...rest] = id.split('/');
    const vendor = typeof record?.owned_by === 'string' ? record.owned_by : prefix;
    if (!vendors.has(vendor) || record?.type !== 'language') continue;
    // Image and video generators also take text, but can't write a review.
    const output = record?.modalities?.output;
    if (Array.isArray(output) && output.some(kind => kind !== 'text')) continue;
    if (VARIANT_ID.test(rest.join('/'))) continue;
    seen.add(id);

    const released = [record?.released, record?.created].find(
      (t): t is number => typeof t === 'number' && Number.isFinite(t)
    );
    const input = perMillionTokens(record?.pricing?.input);
    const outputPrice = perMillionTokens(record?.pricing?.output);
    const efforts = effortValues(record?.reasoning_options);
    const maxOutput = record?.max_tokens;
    models.push({
      id,
      displayName: typeof record?.name === 'string' && record.name.trim() ? record.name.trim() : rest.join('/'),
      createdAt: released !== undefined ? new Date(released * 1000).toISOString() : null,
      family: 'other',
      vendor,
      ...(input !== null && outputPrice !== null ? { price: { input, output: outputPrice } } : {}),
      ...(efforts.length ? { efforts } : {}),
      ...(typeof maxOutput === 'number' && maxOutput > 0 ? { maxOutputTokens: maxOutput } : {}),
    });
  }
  return models;
}

/** The effort levels in a gateway model's reasoning_options ([{ type: 'effort', values: [...] }, …]). */
function effortValues(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  const effort = options.find(o => (o as { type?: unknown } | null)?.type === 'effort') as { values?: unknown } | undefined;
  return Array.isArray(effort?.values) ? effort.values.filter((v): v is string => typeof v === 'string') : [];
}

// ─── reasoning effort ────────────────────────────────────────────────────────
//
// How hard a model thinks before answering. Lower is faster and cheaper; a
// slow reasoning model at its default can take over a minute per entry, which
// runs into the analysis route's time limit. Settings offers three levels (or
// the model's own default); each model is sent the nearest level it accepts.

export const EFFORT_LEVELS = ['low', 'medium', 'high'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value);
}

/**
 * Claude models that accept `output_config.effort`: Opus 4.5 and later, Sonnet
 * 4.6 and later, Haiku 5 and later, Fable and Mythos. Older ones (Sonnet 4.5,
 * Haiku 4.5, …) reject the parameter, so it must not be sent to them.
 */
export function claudeSupportsEffort(id: string): boolean {
  const match = normalizeModelId(id).match(/^claude-(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/);
  if (!match) return false;
  const [, family, major, minor = '0'] = match;
  if (Number(major) >= 5) return true;
  if (Number(major) !== 4) return false;
  return (family === 'opus' && Number(minor) >= 5) || (family === 'sonnet' && Number(minor) >= 6);
}

// Levels that keep the model reasoning, weakest first. "none" is left out on
// purpose: choosing a lower effort should never switch reasoning off entirely.
const EFFORT_SCALE = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * The level among `supported` closest to `requested`; on a tie the lower one,
 * since effort is usually lowered to save time. Null if none of them is a
 * reasoning level.
 */
export function nearestEffort(requested: EffortLevel, supported: readonly string[]): string | null {
  const target = EFFORT_SCALE.indexOf(requested);
  let best: string | null = null;
  for (const level of EFFORT_SCALE) {
    if (!supported.includes(level)) continue;
    const distance = Math.abs(EFFORT_SCALE.indexOf(level) - target);
    if (best === null || distance < Math.abs(EFFORT_SCALE.indexOf(best) - target)) best = level;
  }
  return best;
}

/**
 * The effort level to send with a request for `model`, or null to leave the
 * model at its default: nothing was chosen, the model has no effort control,
 * or (for a gateway model) we don't know which levels it accepts.
 */
export function effortToSend(
  model: string,
  requested: EffortLevel | null | undefined,
  gatewayModels: readonly ModelInfo[] = [],
): string | null {
  if (!requested) return null;
  if (!isGatewayModel(model)) return claudeSupportsEffort(model) ? requested : null;
  const efforts = gatewayModels.find(m => m.id === model)?.efforts;
  return efforts?.length ? nearestEffort(requested, efforts) : null;
}

/** "$3 / $15 per M tokens", or "free". */
export function formatPrice(price: { input: number; output: number }): string {
  if (price.input === 0 && price.output === 0) return 'free';
  const usd = (n: number) => `$${n >= 10 ? Math.round(n) : n.toFixed(2).replace(/\.00$/, '')}`;
  return `${usd(price.input)} / ${usd(price.output)} per M tokens`;
}

// ─── building the dropdown ───────────────────────────────────────────────────

export interface ModelOption {
  id: string;
  label: string;
}

export interface ModelGroup {
  label: string;
  options: ModelOption[];
}

export interface ModelGroups {
  groups: ModelGroup[];
  /** The option value to show as selected, or null if nothing is saved. */
  selectedValue: string | null;
}

// Most capable first.
const FAMILY_ORDER: ModelFamily[] = ['fable', 'mythos', 'opus', 'sonnet', 'haiku'];
const FAMILY_NOTE: Partial<Record<ModelFamily, string>> = {
  fable: 'most capable',
  mythos: 'Project Glasswing',
  opus: 'highly capable',
  sonnet: 'balanced',
  haiku: 'fast & cheap',
};
/** How many older models to keep per family, so the list stays short. */
const PREVIOUS_PER_FAMILY = 2;
const OTHER_LIMIT = 4;
/** How many models to show per gateway vendor (newest first). */
export const MODELS_PER_VENDOR = 3;

/** Newest release first. Gateway IDs don't carry comparable version numbers ("qwen4-max"). */
function compareReleasedFirst(a: ModelInfo, b: ModelInfo): number {
  return (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || b.id.localeCompare(a.id);
}

/**
 * Group the models for the dropdown: Claude first (the newest of each family,
 * then a few older ones, then anything unrecognised), then the newest few of
 * each gateway vendor. A saved choice that would not otherwise appear is added
 * so the dropdown never misrepresents it.
 *
 * `authoritative` / `gatewayAuthoritative` are false when that list wasn't
 * fetched (the built-in fallback, or no gateway list at all); a saved model
 * missing from it then isn't claimed to be "no longer available".
 */
export function buildModelGroups(
  models: ModelInfo[],
  selectedId: string | null | undefined,
  { authoritative = true, gatewayAuthoritative = false }: { authoritative?: boolean; gatewayAuthoritative?: boolean } = {},
): ModelGroups {
  const byFamily = new Map<ModelFamily, ModelInfo[]>();
  for (const model of models.filter(m => !isGatewayModel(m.id)).sort(compareNewestFirst)) {
    byFamily.set(model.family, [...(byFamily.get(model.family) ?? []), model]);
  }

  const label = (model: ModelInfo, note?: string) => {
    const tags = [note, normalizeModelId(model.id) === DEFAULT_AI_MODEL ? 'recommended' : null].filter(Boolean);
    return tags.length ? `${model.displayName} — ${tags.join(' · ')}` : model.displayName;
  };

  const current: ModelOption[] = [];
  const previous: ModelOption[] = [];
  for (const family of FAMILY_ORDER) {
    const [newest, ...older] = byFamily.get(family) ?? [];
    if (!newest) continue;
    current.push({ id: newest.id, label: label(newest, FAMILY_NOTE[family]) });
    for (const model of older.slice(0, PREVIOUS_PER_FAMILY)) previous.push({ id: model.id, label: label(model) });
  }
  const other = (byFamily.get('other') ?? []).slice(0, OTHER_LIMIT).map(m => ({ id: m.id, label: label(m) }));

  const gateway = models.filter(m => isGatewayModel(m.id)).sort(compareReleasedFirst);
  const vendorGroups: ModelGroup[] = GATEWAY_VENDORS.map(({ vendor, label: groupLabel }) => ({
    label: groupLabel,
    options: gateway
      .filter(m => m.vendor === vendor)
      .slice(0, MODELS_PER_VENDOR)
      .map(m => ({ id: m.id, label: m.price ? `${m.displayName} — ${formatPrice(m.price)}` : m.displayName })),
  }));

  const groups: ModelGroup[] = [
    { label: 'Claude', options: current },
    { label: 'Claude — previous generations', options: previous },
    { label: 'Claude — other models', options: other },
    ...vendorGroups,
  ].filter(group => group.options.length > 0);

  // Make sure the saved choice is selectable and described honestly.
  let selectedValue: string | null = null;
  if (selectedId) {
    const shown = groups.flatMap(g => g.options);
    const match =
      shown.find(o => o.id === selectedId) ??
      shown.find(o => normalizeModelId(o.id) === normalizeModelId(selectedId));

    if (match) {
      selectedValue = match.id;
    } else {
      const known = models.find(m => normalizeModelId(m.id) === normalizeModelId(selectedId));
      const listIsComplete = isGatewayModel(selectedId) ? gatewayAuthoritative : authoritative;
      groups.push({
        label: 'Your saved setting',
        options: [
          {
            id: selectedId,
            label: known
              ? known.displayName
              : listIsComplete
                ? `${selectedId} (no longer available)`
                : `${selectedId} (saved setting)`,
          },
        ],
      });
      selectedValue = selectedId;
    }
  }

  return { groups, selectedValue };
}

/**
 * The newest model in the same family as the selected one, if it is newer —
 * for a suggestion only. The selection is never changed automatically.
 */
export function newerModelHint(selectedId: string | null | undefined, models: ModelInfo[]): ModelInfo | null {
  if (!selectedId) return null;
  const family = familyOf(selectedId);
  if (family === 'other') return null;

  const newest = models.filter(m => m.family === family).sort(compareNewestFirst)[0];
  if (!newest || normalizeModelId(newest.id) === normalizeModelId(selectedId)) return null;

  const selected: ModelInfo = { id: selectedId, displayName: selectedId, createdAt: null, family };
  return compareNewestFirst(newest, selected) < 0 ? newest : null;
}
