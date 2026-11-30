export const QUOTA_TOOL = 'subscription_quota_status';
export const QUOTA_PROVIDERS = Object.freeze(['antigravity', 'codex', 'claude', 'grok', 'copilot']);
const GOOGLE_TTL_MS = 5 * 60_000;
const PLAN_TIERS = new Set(['free', 'go', 'plus', 'pro', 'team', 'business', 'enterprise', 'edu', 'max', 'max_5x', 'max_20x', 'supergrok', 'supergrok lite', 'supergrok heavy', 'premium', 'premium+']);
const utc = value => Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? new Date(value).toISOString() : undefined;
const percent = value => Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;
const enumValue = (value, values, fallback) => values.includes(value) ? value : fallback;
const lower = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
export function publicQuotaPlan(value) {
  const plan = lower(value);
  return PLAN_TIERS.has(plan) ? plan : undefined;
}
const periods = ['session', 'five-hour', 'weekly', 'other'];
const googleGroups = new Map([
  ['gemini', 'gemini'], ['gemini models', 'gemini'], ['claude and gpt models', 'claude-gpt'], ['claude / gpt models', 'claude-gpt'],
  ['gemini 4 neon', 'gemini-4-neon'], ['gemini 4 hydrogen', 'gemini-4-hydrogen'], ['gemini 4 argon', 'gemini-4-argon'],
]);
const groups = [...new Set(['all', ...googleGroups.values(), 'opus', 'sonnet', 'haiku', 'fable', 'other'])];
const windowRow = (group, period, remainingPercent, reset) => ({ group, period, remainingPercent: percent(remainingPercent), resetAt: utc(reset) ?? null });

export function normalizeGoogleQuota(quota) {
  const at = Date.parse(quota?.fetchedAt);
  if (!utc(at) || !Array.isArray(quota.windows)) return;
  const windows = quota.windows.filter(row => Number.isFinite(row?.remainingPercent)).map(row => {
    const group = lower(row.group);
    const label = lower(row.label);
    return windowRow(googleGroups.get(group) ?? 'other',
      /(?:^| )weekly(?: limit(?: remaining)?)?$/u.test(label) ? 'weekly'
        : /(?:^| )(?:5-hour|five hour limit(?: remaining)?)$/u.test(label) ? 'five-hour' : 'other',
      row.remainingPercent, Date.parse(row.resetAt));
  });
  if (windows.length) return { at, windows };
}

export function peekGoogleQuota(cache, now) {
  if (!cache) return { status: 'unavailable', windows: [] };
  const { sample, failed } = cache;
  const expired = sample.windows.some(row => row.resetAt !== null && Date.parse(row.resetAt) <= now);
  return { status: failed || expired || now - sample.at >= GOOGLE_TTL_MS ? 'stale' : 'ok',
    windows: sample.windows, updatedAt: utc(sample.at) };
}

/** Redact before combining account observations. Prefer fresh data; for each
 * comparable group/period, report the lowest remaining value among samples. */
export function summarizePoolQuota(samples, now) {
  const fresh = [], stale = [];
  for (const { snapshot, at, expired } of samples) {
    if (!utc(at) || !Array.isArray(snapshot?.windows)) continue;
    const windows = snapshot.windows.filter(row => Number.isFinite(row?.usedPercent)).map(row => {
      const scope = lower(row.scope);
      const group = scope === '' ? 'all' : enumValue(scope.replace(/^claude /u, ''), ['opus', 'sonnet', 'haiku', 'fable'], 'other');
      const period = row.kind === 'session' && (row.durationMs === undefined || row.durationMs === 18_000_000)
        ? 'five-hour' : enumValue(row.kind, periods, 'other');
      return windowRow(group, period, 100 - row.usedPercent, row.resetsAt);
    });
    if (!windows.length) continue;
    const isStale = expired || windows.some(row => row.resetAt !== null && Date.parse(row.resetAt) <= now);
    (isStale ? stale : fresh).push({ at, windows, plan: publicQuotaPlan(snapshot.plan) });
  }
  const chosen = fresh.length ? fresh : stale;
  if (!chosen.length) return { status: 'unavailable', windows: [] };
  const combined = new Map();
  let updatedAt = Infinity;
  for (const sample of chosen) {
    updatedAt = Math.min(updatedAt, sample.at);
    for (const row of sample.windows) {
      const key = `${row.group}/${row.period}`;
      const prior = combined.get(key);
      if (!prior || row.remainingPercent < prior.remainingPercent
        || row.remainingPercent === prior.remainingPercent && (row.resetAt ?? '~') < (prior.resetAt ?? '~')) combined.set(key, row);
    }
  }
  const planTier = chosen[0].plan;
  return { status: fresh.length ? 'ok' : 'stale', updatedAt: utc(updatedAt),
    windows: [...combined.values()].sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group) || periods.indexOf(a.period) - periods.indexOf(b.period)),
    ...(planTier && chosen.every(row => row.plan === planTier) ? { planTier } : {}) };
}

// Account aliases and arbitrary configured tier names are not public model IDs.
// Accept only the provider's ordinary model naming families, never free-form labels.
const PUBLIC_MODEL = {
  antigravity: /^(?:gemini-\d|claude-(?:opus|sonnet)-\d)/u,
  codex: /^(?:gpt-\d|o\d)/u,
  claude: /^claude-(?:opus|sonnet|haiku|fable)-\d/u,
  grok: /^grok-(?:\d|code-|imagine-)/u,
  copilot: /^(?:gpt-\d|o\d|claude-(?:opus|sonnet|haiku|fable)-\d|gemini-\d|grok-\d)/u,
};
function publicModelIds(provider, ids) {
  return [...new Set((ids ?? []).filter(id => typeof id === 'string' && /^[a-z][a-z0-9.-]{1,63}$/u.test(id)
    && PUBLIC_MODEL[provider].test(id) && !/(?:account|cookie|token|secret|(?:^|-)sk-)/u.test(id)))].sort();
}

/** Host-local v1 read model. Providers supply only cache peeks, never loaders. */
export function createSubscriptionQuota({ poolPeek, googlePeek, googleRoutes }) {
  const routes = new Map();
  return {
    setPublicRoutes(provider, ids) { if (QUOTA_PROVIDERS.includes(provider)) routes.set(provider, publicModelIds(provider, ids)); },
    clearPublicRoutes(provider) { routes.delete(provider); },
    peek(provider, now = Date.now()) {
      if (provider !== undefined && !QUOTA_PROVIDERS.includes(provider)) throw new TypeError('Unknown subscription provider');
      const providers = (provider === undefined ? QUOTA_PROVIDERS : [provider]).map(provider => {
        const row = provider === 'antigravity' ? googlePeek?.(now) : provider === 'copilot' ? { status: 'unsupported' } : poolPeek?.(provider, now);
        return { provider, status: enumValue(row?.status, ['ok', 'stale', 'unsupported'], 'unavailable'),
          ...(PLAN_TIERS.has(row?.planTier) ? { planTier: row.planTier } : {}),
          publicRoutes: provider === 'antigravity' ? publicModelIds(provider, googleRoutes?.()) : [...(routes.get(provider) ?? [])],
          windows: (row?.windows ?? []).map(({ group, period, remainingPercent, resetAt }) => windowRow(
            enumValue(group, groups, 'other'), enumValue(period, periods, 'other'), remainingPercent, Date.parse(resetAt))),
          updatedAt: utc(Date.parse(row?.updatedAt)) ?? null };
      });
      return { schemaVersion: 1, hostScope: 'local', generatedAt: utc(now), providers };
    },
  };
}

const providerParameter = { type: 'string', enum: QUOTA_PROVIDERS };
const text = { type: 'string' };
const nullableTime = { oneOf: [text, { type: 'null' }] };
const quotaOutput = {
  type: 'object', additionalProperties: false, required: ['schemaVersion', 'hostScope', 'generatedAt', 'providers'], properties: {
    schemaVersion: { type: 'integer', const: 1 }, hostScope: { ...text, const: 'local' }, generatedAt: text,
    providers: { type: 'array', items: { type: 'object', additionalProperties: false,
      required: ['provider', 'status', 'publicRoutes', 'windows', 'updatedAt'], properties: {
        provider: providerParameter, status: { ...text, enum: ['ok', 'stale', 'unavailable', 'unsupported'] },
        planTier: text, publicRoutes: { type: 'array', items: text },
        windows: { type: 'array', items: { type: 'object', additionalProperties: false,
          required: ['group', 'period', 'remainingPercent', 'resetAt'], properties: {
            group: { ...text, enum: groups }, period: { ...text, enum: periods },
            remainingPercent: { type: 'number' }, resetAt: nullableTime,
          } } }, updatedAt: nullableTime,
      } } },
  },
};

export function registerSubscriptionQuota(tools, peek) {
  return tools.register({
    name: QUOTA_TOOL,
    description: 'Read cached local subscription quota and public model IDs. Pair with list_subagent_models to choose a route; never refreshes quota.',
    parameters: { type: 'object', additionalProperties: false, properties: { provider: providerParameter } },
    output: { schema: quotaOutput, render: (_args, value) => [{ type: 'text', text: ['Local subscription quota (cached):',
      ...value.providers.map(row => `- ${row.provider}: ${row.status}${row.planTier ? ` (${row.planTier})` : ''}${row.windows.length
        ? ` — ${row.windows.map(window => `${window.group}/${window.period} ${window.remainingPercent}% left`).join(', ')}` : ''}`),
      // Native models see rendered content; MCP and other consumers also get the same v1 value.
      JSON.stringify(value),
    ].join('\n') }] },
    execute: ({ provider }) => peek(provider),
    isConcurrencySafe: () => true,
  });
}
