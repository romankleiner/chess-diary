import { describe, it, expect } from 'vitest';
import {
  DEFAULT_AI_MODEL,
  EFFORT_LEVELS,
  FALLBACK_MODELS,
  GATEWAY_VENDORS,
  MODELS_PER_VENDOR,
  buildModelGroups,
  claudeSupportsEffort,
  compareNewestFirst,
  effortToSend,
  familyOf,
  formatPrice,
  isEffortLevel,
  isGatewayModel,
  nearestEffort,
  newerModelHint,
  normalizeModelId,
  parseGatewayModelList,
  parseModelList,
  shortModelName,
  type ModelInfo,
} from '@/lib/model-catalog';

// ─── helpers ──────────────────────────────────────────────────────────────────

const model = (id: string, displayName = id, createdAt: string | null = null): ModelInfo => ({
  id,
  displayName,
  createdAt,
  family: familyOf(id),
});

/** A model list like the one the API returns today. */
const CURRENT = [
  model('claude-fable-5', 'Claude Fable 5'),
  model('claude-opus-4-8', 'Claude Opus 4.8'),
  model('claude-opus-4-7', 'Claude Opus 4.7'),
  model('claude-opus-4-6', 'Claude Opus 4.6'),
  model('claude-opus-4-5-20251101', 'Claude Opus 4.5'),
  model('claude-sonnet-5', 'Claude Sonnet 5'),
  model('claude-sonnet-4-6', 'Claude Sonnet 4.6'),
  model('claude-sonnet-4-5-20250929', 'Claude Sonnet 4.5'),
  model('claude-haiku-4-5-20251001', 'Claude Haiku 4.5'),
  model('claude-3-haiku-20240307', 'Claude Haiku 3'),
];

const ids = (options: { id: string }[]) => options.map(o => o.id);
const group = (groups: { label: string }[], label: string) => groups.find(g => g.label === label) as any;

// ─── identifying models ───────────────────────────────────────────────────────

describe('familyOf', () => {
  it.each([
    ['claude-fable-5', 'fable'],
    ['claude-mythos-5', 'mythos'],
    ['claude-opus-4-8', 'opus'],
    ['claude-3-opus-20240229', 'opus'],
    ['claude-sonnet-5', 'sonnet'],
    ['claude-3-5-sonnet-20241022', 'sonnet'],
    ['claude-haiku-4-5-20251001', 'haiku'],
    ['claude-2.1', 'other'],
    ['claude-nova-1', 'other'],
  ])('%s → %s', (id, family) => {
    expect(familyOf(id)).toBe(family);
  });
});

describe('normalizeModelId', () => {
  it('strips snapshot dates and -latest', () => {
    expect(normalizeModelId('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5');
    expect(normalizeModelId('claude-3-7-sonnet-latest')).toBe('claude-3-7-sonnet');
  });

  it('leaves ids without a suffix alone', () => {
    expect(normalizeModelId('claude-opus-4-8')).toBe('claude-opus-4-8');
    expect(normalizeModelId('claude-sonnet-5')).toBe('claude-sonnet-5');
  });
});

describe('compareNewestFirst', () => {
  const sorted = (list: ModelInfo[]) => [...list].sort(compareNewestFirst).map(m => m.id);

  it('orders by version, newest first', () => {
    expect(
      sorted([model('claude-opus-4-6'), model('claude-opus-4-8'), model('claude-opus-4-7')])
    ).toEqual(['claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6']);
  });

  it('puts a major version above every minor of the previous one', () => {
    expect(sorted([model('claude-sonnet-4-6'), model('claude-sonnet-5')])).toEqual([
      'claude-sonnet-5',
      'claude-sonnet-4-6',
    ]);
  });

  it('handles the older "claude-3-5-…" naming and dated snapshots', () => {
    expect(
      sorted([
        model('claude-3-5-sonnet-20240620'),
        model('claude-sonnet-4-20250514'),
        model('claude-3-7-sonnet-20250219'),
        model('claude-sonnet-4-5-20250929'),
      ])
    ).toEqual([
      'claude-sonnet-4-5-20250929',
      'claude-sonnet-4-20250514',
      'claude-3-7-sonnet-20250219',
      'claude-3-5-sonnet-20240620',
    ]);
  });

  it('ranks "4" below "4.1"', () => {
    expect(sorted([model('claude-opus-4-20250514'), model('claude-opus-4-1-20250805')])).toEqual([
      'claude-opus-4-1-20250805',
      'claude-opus-4-20250514',
    ]);
  });

  it('breaks a version tie by release date, then by id', () => {
    expect(
      sorted([
        model('claude-opus-4-8', 'a', '2026-01-01T00:00:00Z'),
        model('claude-opus-4-8-20260301', 'b', '2026-03-01T00:00:00Z'),
      ])
    ).toEqual(['claude-opus-4-8-20260301', 'claude-opus-4-8']);
  });
});

// ─── reading the API response ─────────────────────────────────────────────────

describe('parseModelList', () => {
  it('reads id, display name and release date from a Models API page', () => {
    const parsed = parseModelList({
      data: [
        { type: 'model', id: 'claude-opus-4-8', display_name: 'Claude Opus 4.8', created_at: '2026-05-01T00:00:00Z' },
      ],
      has_more: false,
    });

    expect(parsed).toEqual([
      { id: 'claude-opus-4-8', displayName: 'Claude Opus 4.8', createdAt: '2026-05-01T00:00:00Z', family: 'opus' },
    ]);
  });

  it('builds a readable name when the API gives none', () => {
    expect(parseModelList({ data: [{ id: 'claude-opus-4-8' }] })[0].displayName).toBe('Claude Opus 4.8');
    expect(parseModelList({ data: [{ id: 'claude-sonnet-5', display_name: '  ' }] })[0].displayName).toBe(
      'Claude Sonnet 5'
    );
  });

  it('ignores anything that is not a Claude model, and malformed items', () => {
    const parsed = parseModelList({
      data: [
        { id: 'gpt-4o' },
        { id: 42 },
        null,
        'claude-opus-4-8',
        {},
        { id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5' },
      ],
    });
    expect(parsed.map(m => m.id)).toEqual(['claude-haiku-4-5']);
  });

  it('drops duplicate ids', () => {
    const parsed = parseModelList({ data: [{ id: 'claude-opus-4-8' }, { id: 'claude-opus-4-8' }] });
    expect(parsed).toHaveLength(1);
  });

  it('copes with a missing or malformed payload', () => {
    expect(parseModelList(null)).toEqual([]);
    expect(parseModelList(undefined)).toEqual([]);
    expect(parseModelList({})).toEqual([]);
    expect(parseModelList({ data: 'nope' })).toEqual([]);
  });

  it('keeps models from families it has not heard of', () => {
    expect(parseModelList({ data: [{ id: 'claude-nova-1' }] })[0].family).toBe('other');
  });
});

describe('FALLBACK_MODELS', () => {
  it('has unique ids and a consistent family for each', () => {
    expect(new Set(FALLBACK_MODELS.map(m => m.id)).size).toBe(FALLBACK_MODELS.length);
    for (const m of FALLBACK_MODELS) expect(m.family).toBe(familyOf(m.id));
  });

  it('includes the default model, so the dropdown can always show it', () => {
    expect(FALLBACK_MODELS.map(m => m.id)).toContain(DEFAULT_AI_MODEL);
  });
});

// ─── the dropdown ─────────────────────────────────────────────────────────────

describe('buildModelGroups', () => {
  it('lists the newest model of each family first, most capable family first', () => {
    const { groups } = buildModelGroups(CURRENT, null);

    expect(ids(group(groups, 'Claude').options)).toEqual([
      'claude-fable-5',
      'claude-opus-4-8',
      'claude-sonnet-5',
      'claude-haiku-4-5-20251001',
    ]);
  });

  it('keeps only the two next-newest models per family as previous generations', () => {
    const { groups } = buildModelGroups(CURRENT, null);

    expect(ids(group(groups, 'Claude — previous generations').options)).toEqual([
      'claude-opus-4-7',
      'claude-opus-4-6', // Opus 4.5 is the third-newest, so it is left out
      'claude-sonnet-4-6',
      'claude-sonnet-4-5-20250929',
      'claude-3-haiku-20240307',
    ]);
  });

  it('describes each current model and marks the recommended one', () => {
    const { groups } = buildModelGroups(CURRENT, null);
    const labels = Object.fromEntries(group(groups, 'Claude').options.map((o: any) => [o.id, o.label]));

    expect(labels['claude-fable-5']).toBe('Claude Fable 5 — most capable');
    expect(labels['claude-sonnet-5']).toBe('Claude Sonnet 5 — balanced · recommended');
    expect(labels['claude-haiku-4-5-20251001']).toBe('Claude Haiku 4.5 — fast & cheap');
  });

  it('shows a brand-new model at the top of its family without moving the recommendation', () => {
    const { groups } = buildModelGroups([model('claude-sonnet-6', 'Claude Sonnet 6'), ...CURRENT], null);
    const current = group(groups, 'Claude').options;
    const previous = group(groups, 'Claude — previous generations').options;

    expect(ids(current)).toContain('claude-sonnet-6');
    expect(ids(current)).not.toContain('claude-sonnet-5');
    expect(ids(previous)).toContain('claude-sonnet-5');
    // The recommendation follows DEFAULT_AI_MODEL, not "whatever is newest".
    expect(previous.find((o: any) => o.id === 'claude-sonnet-5').label).toContain('recommended');
    expect(current.find((o: any) => o.id === 'claude-sonnet-6').label).not.toContain('recommended');
  });

  it('puts models from an unknown family under "Claude — other models", capped', () => {
    const many = Array.from({ length: 6 }, (_, i) => model(`claude-nova-${i + 1}`, `Claude Nova ${i + 1}`));
    const { groups } = buildModelGroups([...CURRENT, ...many], null);

    const other = group(groups, 'Claude — other models').options;
    expect(other).toHaveLength(4);
    expect(other[0].id).toBe('claude-nova-6');
  });

  it('leaves out groups that would be empty', () => {
    const { groups } = buildModelGroups([model('claude-opus-4-8', 'Claude Opus 4.8')], null);
    expect(groups.map(g => g.label)).toEqual(['Claude']);
  });

  it('copes with an empty list', () => {
    expect(buildModelGroups([], null)).toEqual({ groups: [], selectedValue: null });
  });

  describe('the saved choice', () => {
    it('is selected when it is listed', () => {
      expect(buildModelGroups(CURRENT, 'claude-opus-4-8').selectedValue).toBe('claude-opus-4-8');
    });

    it('is null when nothing is saved', () => {
      expect(buildModelGroups(CURRENT, null).selectedValue).toBeNull();
      expect(buildModelGroups(CURRENT, undefined).selectedValue).toBeNull();
    });

    it('matches a saved alias to the dated id the API lists', () => {
      const { selectedValue, groups } = buildModelGroups(CURRENT, 'claude-haiku-4-5');
      expect(selectedValue).toBe('claude-haiku-4-5-20251001');
      expect(groups.some(g => g.label === 'Your saved setting')).toBe(false);
    });

    it('is added under its own heading when it is listed but older than what is shown', () => {
      const { selectedValue, groups } = buildModelGroups(CURRENT, 'claude-opus-4-5-20251101');
      expect(selectedValue).toBe('claude-opus-4-5-20251101');
      expect(group(groups, 'Your saved setting').options).toEqual([
        { id: 'claude-opus-4-5-20251101', label: 'Claude Opus 4.5' },
      ]);
    });

    it('says so when it is no longer on Anthropic’s list, but is still selectable', () => {
      const { selectedValue, groups } = buildModelGroups(CURRENT, 'claude-3-5-sonnet-20240620');
      expect(selectedValue).toBe('claude-3-5-sonnet-20240620');
      expect(group(groups, 'Your saved setting').options[0].label).toBe(
        'claude-3-5-sonnet-20240620 (no longer available)'
      );
    });

    it('does not claim a model is gone when the list is only the built-in fallback', () => {
      const { groups } = buildModelGroups(FALLBACK_MODELS, 'claude-opus-4-5', { authoritative: false });
      expect(group(groups, 'Your saved setting').options[0].label).toBe('claude-opus-4-5 (saved setting)');
    });
  });
});

// ─── suggesting a newer model ─────────────────────────────────────────────────

describe('newerModelHint', () => {
  it('suggests the newest model in the same family when the saved one is older', () => {
    expect(newerModelHint('claude-sonnet-4-6', CURRENT)?.id).toBe('claude-sonnet-5');
    expect(newerModelHint('claude-opus-4-6', CURRENT)?.id).toBe('claude-opus-4-8');
  });

  it('suggests nothing when the saved model is already the newest', () => {
    expect(newerModelHint('claude-sonnet-5', CURRENT)).toBeNull();
    expect(newerModelHint('claude-opus-4-8', CURRENT)).toBeNull();
  });

  it('treats a saved alias of the newest model as the newest', () => {
    expect(newerModelHint('claude-haiku-4-5', CURRENT)).toBeNull();
  });

  it('suggests a newer model from a retired one', () => {
    expect(newerModelHint('claude-3-5-sonnet-20240620', CURRENT)?.id).toBe('claude-sonnet-5');
  });

  it('never crosses families', () => {
    // Fable 5 is the newest model overall, but a Sonnet user is only told about Sonnets.
    expect(newerModelHint('claude-sonnet-5', CURRENT)).toBeNull();
  });

  it('suggests nothing when there is no saved model, no family, or no list', () => {
    expect(newerModelHint(null, CURRENT)).toBeNull();
    expect(newerModelHint('claude-nova-1', CURRENT)).toBeNull();
    expect(newerModelHint('claude-sonnet-4-6', [])).toBeNull();
  });

  it('does not suggest an older model to someone already ahead of the list', () => {
    expect(newerModelHint('claude-sonnet-7', CURRENT)).toBeNull();
  });

  it('suggests nothing for a gateway model, even one whose name sounds like a Claude family', () => {
    expect(newerModelHint('google/gemini-4-neon', CURRENT)).toBeNull();
    expect(newerModelHint('someone/sonnet-mix-1', CURRENT)).toBeNull();
  });
});

// ─── models through Vercel AI Gateway ─────────────────────────────────────────

/** One entry of the gateway's model list, shaped like the real thing. */
const gw = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  object: 'model',
  owned_by: id.split('/')[0],
  name: id.split('/')[1],
  type: 'language',
  released: 1_790_000_000,
  created: 1_700_000_000,
  modalities: { input: ['text'], output: ['text'] },
  pricing: { input: '0.000003', output: '0.000015' },
  ...extra,
});

describe('isGatewayModel / familyOf / shortModelName', () => {
  it('tells gateway models from Claude models by the vendor in the id', () => {
    expect(isGatewayModel('google/gemini-4-neon')).toBe(true);
    expect(isGatewayModel('claude-sonnet-5')).toBe(false);
    expect(familyOf('google/gemini-4-neon')).toBe('other');
    expect(familyOf('someone/opus-like-1')).toBe('other');
  });

  it.each([
    ['claude-sonnet-4-20250514', 'sonnet-4'],
    ['claude-sonnet-5', 'sonnet-5'],
    ['google/gemini-4-neon', 'gemini-4-neon'],
    ['openai/gpt-6.2-sol', 'gpt-6.2-sol'],
  ])('shortModelName(%s) → %s', (id, short) => {
    expect(shortModelName(id)).toBe(short);
  });
});

describe('parseGatewayModelList', () => {
  it('reads name, vendor, release date and price per million tokens', () => {
    const parsed = parseGatewayModelList({
      object: 'list',
      data: [gw('google/gemini-4-neon', { name: 'Gemini 4 Neon', released: 1_795_478_400 })],
    });

    expect(parsed).toEqual([
      {
        id: 'google/gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        createdAt: new Date(1_795_478_400 * 1000).toISOString(),
        family: 'other',
        vendor: 'google',
        price: { input: 3, output: 15 },
      },
    ]);
  });

  it('converts small per-token prices without floating-point noise', () => {
    // Multiplied out plainly these come to 0.21559999999999999 and 3.9600000000000004
    const [m] = parseGatewayModelList({
      data: [gw('deepseek/deepseek-v4-pro', { pricing: { input: '0.0000002156', output: '0.00000396' } })],
    });
    expect(m.price).toEqual({ input: 0.2156, output: 3.96 });
  });

  it('keeps a model without a usable price, just without one', () => {
    const parsed = parseGatewayModelList({
      data: [
        gw('openai/a', { pricing: {} }),
        gw('openai/b', { pricing: undefined }),
        gw('openai/c', { pricing: { input: '', output: '0.00001' } }),
        gw('openai/d', { pricing: { input: 'n/a', output: '0.00001' } }),
      ],
    });
    expect(parsed.map(m => m.id)).toEqual(['openai/a', 'openai/b', 'openai/c', 'openai/d']);
    expect(parsed.every(m => m.price === undefined)).toBe(true);
  });

  it('only keeps the chosen vendors, and never Anthropic (Claude is called directly)', () => {
    const parsed = parseGatewayModelList({
      data: [gw('anthropic/claude-fable-5.2'), gw('someco/model-1'), gw('deepseek/deepseek-v4-pro')],
    });
    expect(parsed.map(m => m.id)).toEqual(['deepseek/deepseek-v4-pro']);
  });

  it('only keeps chat models that answer in text', () => {
    const parsed = parseGatewayModelList({
      data: [
        gw('google/gemini-embedding-3', { type: 'embedding' }),
        gw('google/gemini-nano-banana-3', { modalities: { input: ['text', 'image'], output: ['text', 'image'] } }),
        gw('google/gemini-omni-1.2-flash', { modalities: { input: ['text'], output: ['text', 'video'] } }),
        gw('google/gemini-4-hydrogen'),
        gw('google/no-modalities-listed', { modalities: undefined }),
      ],
    });
    expect(parsed.map(m => m.id)).toEqual(['google/gemini-4-hydrogen', 'google/no-modalities-listed']);
  });

  it('leaves out speed, batch and snapshot copies, and special-purpose editions', () => {
    const parsed = parseGatewayModelList({
      data: [
        gw('openai/gpt-6.2-sol'),
        gw('openai/gpt-6.2-sol-fast'),
        gw('openai/gpt-6.1-sol-batch'),
        gw('deepseek/deepseek-v4.1-flash'),
        gw('deepseek/deepseek-v4.1-flash-1017'),
        gw('deepseek/deepseek-v4.1-flash-1017-ultrafast'),
        gw('moonshotai/kimi-k3.1-pro-highspeed'),
        gw('moonshotai/kimi-k2.7-code'),
        gw('zai/glm-5.3-flashx-legal'),
        gw('meta/muse-spark-1.3-contributor'),
        gw('spacexai/grok-4.20-non-reasoning'),
        gw('spacexai/grok-4.20-reasoning-beta'),
        gw('alibaba/qwen3.8-2.4t-a95b'), // numbers in a name are not a snapshot
        gw('mistral/ministral-14b'),
      ],
    });
    expect(parsed.map(m => m.id)).toEqual([
      'openai/gpt-6.2-sol',
      'deepseek/deepseek-v4.1-flash',
      'alibaba/qwen3.8-2.4t-a95b',
      'mistral/ministral-14b',
    ]);
  });

  it('falls back sensibly when fields are missing', () => {
    const [m] = parseGatewayModelList({
      data: [{ id: 'mistral/mistral-large-4', type: 'language', created: 1_700_000_000, name: '  ' }],
    });
    expect(m).toMatchObject({
      vendor: 'mistral', // from the id when owned_by is missing
      displayName: 'mistral-large-4',
      createdAt: new Date(1_700_000_000 * 1000).toISOString(),
    });
  });

  it('drops duplicates and anything malformed, and copes with a bad payload', () => {
    const parsed = parseGatewayModelList({
      data: [gw('google/gemini-4-neon'), gw('google/gemini-4-neon'), null, 'x', { id: 42 }, { id: 'no-vendor' }],
    });
    expect(parsed.map(m => m.id)).toEqual(['google/gemini-4-neon']);
    expect(parseGatewayModelList(null)).toEqual([]);
    expect(parseGatewayModelList({ data: 'nope' })).toEqual([]);
  });

  it('offers Google first', () => {
    expect(GATEWAY_VENDORS[0].vendor).toBe('google');
    expect(GATEWAY_VENDORS.map(v => v.vendor)).not.toContain('anthropic');
  });
});

describe('parseGatewayModelList — effort levels', () => {
  it('keeps the effort levels a model accepts', () => {
    const [m] = parseGatewayModelList({
      data: [
        gw('minimax/minimax-m4', {
          reasoning_options: [{ type: 'toggle' }, { type: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }],
        }),
      ],
    });
    expect(m.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('keeps the longest reply a model gives, when the list says', () => {
    const parsed = parseGatewayModelList({
      data: [gw('mistral/a', { max_tokens: 8000 }), gw('mistral/b', { max_tokens: 0 }), gw('mistral/c', { max_tokens: 'lots' })],
    });
    expect(parsed.map(m => m.maxOutputTokens)).toEqual([8000, undefined, undefined]);
  });

  it('leaves them out for a model without an effort control, or with malformed options', () => {
    const parsed = parseGatewayModelList({
      data: [
        gw('mistral/a'),
        gw('mistral/b', { reasoning_options: [{ type: 'budget_tokens' }] }),
        gw('mistral/c', { reasoning_options: 'nope' }),
        gw('mistral/d', { reasoning_options: [null, { type: 'effort', values: 'low' }] }),
        gw('mistral/e', { reasoning_options: [{ type: 'effort', values: [] }] }),
      ],
    });
    expect(parsed.map(m => m.efforts)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it('ignores anything in the list of levels that is not a string', () => {
    const [m] = parseGatewayModelList({
      data: [gw('zai/glm-5.4', { reasoning_options: [{ type: 'effort', values: ['low', 3, null, 'high'] }] })],
    });
    expect(m.efforts).toEqual(['low', 'high']);
  });
});

describe('reasoning effort', () => {
  it('knows the levels Settings offers', () => {
    expect(EFFORT_LEVELS).toEqual(['low', 'medium', 'high']);
    expect(isEffortLevel('medium')).toBe(true);
    expect(isEffortLevel('')).toBe(false);
    expect(isEffortLevel('max')).toBe(false);
    expect(isEffortLevel(null)).toBe(false);
  });

  it.each([
    ['claude-fable-5', true],
    ['claude-fable-5-2', true],
    ['claude-mythos-5-2', true],
    ['claude-opus-5-5', true],
    ['claude-opus-4-8', true],
    ['claude-opus-4-5-20251101', true],
    ['claude-sonnet-5', true],
    ['claude-sonnet-4-6', true],
    ['claude-haiku-5-5', true],
    ['claude-sonnet-7', true], // a future model
    ['claude-sonnet-4-5-20250929', false],
    ['claude-haiku-4-5-20251001', false],
    ['claude-opus-4-1-20250805', false],
    ['claude-sonnet-4-20250514', false], // the date must not read as a minor version
    ['claude-3-5-sonnet-20241022', false],
    ['google/gemini-4-neon', false],
  ])('claudeSupportsEffort(%s) → %s', (id, supported) => {
    expect(claudeSupportsEffort(id)).toBe(supported);
  });

  describe('nearestEffort', () => {
    it('uses the requested level when the model has it', () => {
      expect(nearestEffort('medium', ['low', 'medium', 'high'])).toBe('medium');
    });

    it('otherwise picks the closest, the lower one on a tie', () => {
      expect(nearestEffort('medium', ['low', 'high', 'max'])).toBe('low'); // Kimi, GLM
      expect(nearestEffort('high', ['low', 'medium'])).toBe('medium');
      expect(nearestEffort('low', ['minimal', 'high'])).toBe('minimal');
      expect(nearestEffort('medium', ['high', 'xhigh', 'max'])).toBe('high');
    });

    it('never switches reasoning off to honour a low effort', () => {
      expect(nearestEffort('low', ['none', 'high'])).toBe('high'); // Mistral Large 4
      expect(nearestEffort('low', ['none'])).toBeNull();
      expect(nearestEffort('low', ['instant'])).toBeNull();
      expect(nearestEffort('low', [])).toBeNull();
    });
  });

  describe('effortToSend', () => {
    const gatewayModels: ModelInfo[] = [
      { id: 'minimax/minimax-m4', displayName: 'MiniMax M4', createdAt: null, family: 'other', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'moonshotai/kimi-k3.1-pro', displayName: 'Kimi', createdAt: null, family: 'other', efforts: ['low', 'high', 'max'] },
      { id: 'mistral/ministral-14b', displayName: 'Ministral', createdAt: null, family: 'other' },
    ];

    it('sends nothing when no effort is chosen', () => {
      expect(effortToSend('minimax/minimax-m4', null, gatewayModels)).toBeNull();
      expect(effortToSend('claude-sonnet-5', undefined)).toBeNull();
    });

    it('sends the chosen level to a Claude model that accepts one, and nothing to one that does not', () => {
      expect(effortToSend('claude-sonnet-5', 'low')).toBe('low');
      expect(effortToSend('claude-haiku-4-5', 'low')).toBeNull();
    });

    it('sends a gateway model the nearest level it accepts', () => {
      expect(effortToSend('minimax/minimax-m4', 'low', gatewayModels)).toBe('low');
      expect(effortToSend('moonshotai/kimi-k3.1-pro', 'medium', gatewayModels)).toBe('low');
    });

    it('sends nothing to a gateway model without levels, or one it knows nothing about', () => {
      expect(effortToSend('mistral/ministral-14b', 'low', gatewayModels)).toBeNull();
      expect(effortToSend('google/gemini-4-neon', 'low', gatewayModels)).toBeNull();
      expect(effortToSend('google/gemini-4-neon', 'low')).toBeNull();
    });
  });
});

describe('formatPrice', () => {
  it.each([
    [{ input: 3, output: 15 }, '$3 / $15 per M tokens'],
    [{ input: 1.5, output: 7.5 }, '$1.50 / $7.50 per M tokens'],
    [{ input: 0.06, output: 0.36 }, '$0.06 / $0.36 per M tokens'],
    [{ input: 16, output: 80 }, '$16 / $80 per M tokens'],
    [{ input: 0, output: 0 }, 'free'],
  ])('%j → %s', (price, text) => {
    expect(formatPrice(price)).toBe(text);
  });
});

describe('buildModelGroups — with gateway models', () => {
  const day = (d: number) => new Date(Date.UTC(2026, 10, d)).toISOString();
  const gateway = (id: string, displayName: string, released: number, price?: { input: number; output: number }): ModelInfo => ({
    id,
    displayName,
    createdAt: day(released),
    family: 'other',
    vendor: id.split('/')[0],
    ...(price ? { price } : {}),
  });

  const GEMINI = [
    gateway('google/gemini-4-carbon', 'Gemini 4 Carbon', 10, { input: 4, output: 20 }),
    gateway('google/gemini-4-neon', 'Gemini 4 Neon', 18, { input: 3, output: 15 }),
    gateway('google/gemini-3.8-flash', 'Gemini 3.8 Flash', 2, { input: 0.75, output: 3.75 }),
    gateway('google/gemini-4-hydrogen', 'Gemini 4 Hydrogen', 12, { input: 1.5, output: 7.5 }),
  ];
  const OTHERS = [
    gateway('deepseek/deepseek-v4-pro', 'DeepSeek V4 Pro', 1),
    gateway('openai/gpt-6.2-sol', 'GPT-6.2 Sol', 17, { input: 2, output: 10 }),
  ];
  const ALL = [...CURRENT, ...GEMINI, ...OTHERS];

  it('lists Claude first, then each vendor in the chosen order', () => {
    const { groups } = buildModelGroups(ALL, null);
    expect(groups.map(g => g.label)).toEqual([
      'Claude',
      'Claude — previous generations',
      'Google Gemini',
      'OpenAI',
      'DeepSeek',
    ]);
  });

  it('shows the newest few of each vendor by release date, with their price', () => {
    const { groups } = buildModelGroups(ALL, null);
    expect(group(groups, 'Google Gemini').options).toEqual([
      { id: 'google/gemini-4-neon', label: 'Gemini 4 Neon — $3 / $15 per M tokens' },
      { id: 'google/gemini-4-hydrogen', label: 'Gemini 4 Hydrogen — $1.50 / $7.50 per M tokens' },
      { id: 'google/gemini-4-carbon', label: 'Gemini 4 Carbon — $4 / $20 per M tokens' },
    ]);
    expect(MODELS_PER_VENDOR).toBe(3);
    expect(group(groups, 'DeepSeek').options).toEqual([{ id: 'deepseek/deepseek-v4-pro', label: 'DeepSeek V4 Pro' }]);
  });

  it('keeps gateway models out of the Claude groups', () => {
    const { groups } = buildModelGroups(ALL, null);
    const claudeIds = groups.filter(g => g.label.startsWith('Claude')).flatMap(g => ids(g.options));
    expect(claudeIds.every(id => id.startsWith('claude-'))).toBe(true);
  });

  it('selects a saved gateway model that is listed', () => {
    expect(buildModelGroups(ALL, 'openai/gpt-6.2-sol').selectedValue).toBe('openai/gpt-6.2-sol');
  });

  it('adds a saved gateway model that is older than what is shown, by name', () => {
    const { selectedValue, groups } = buildModelGroups(ALL, 'google/gemini-3.8-flash');
    expect(selectedValue).toBe('google/gemini-3.8-flash');
    expect(group(groups, 'Your saved setting').options).toEqual([{ id: 'google/gemini-3.8-flash', label: 'Gemini 3.8 Flash' }]);
  });

  it('only calls a missing gateway model gone when the gateway list was actually fetched', () => {
    const label = (options: { gatewayAuthoritative?: boolean }) =>
      group(buildModelGroups(CURRENT, 'google/gemini-2-old', options).groups, 'Your saved setting').options[0].label;

    expect(label({})).toBe('google/gemini-2-old (saved setting)');
    expect(label({ gatewayAuthoritative: true })).toBe('google/gemini-2-old (no longer available)');
    // …and the Anthropic list being fetched says nothing about the gateway's models
    expect(label({ gatewayAuthoritative: false })).toBe('google/gemini-2-old (saved setting)');
  });
});
