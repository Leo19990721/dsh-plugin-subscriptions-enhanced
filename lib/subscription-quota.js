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

/** Background eligibility only; the public tool still just peeks. */
export function shouldRefreshGoogleQuota(quota, now) {
  if (quota.status === 'unavailable') return true;
  if (quota.status === 'ok') return false;
  const at = Date.parse(quota.updatedAt);
  return now - at >= GOOGLE_TTL_MS || quota.windows.some(row => {
    const reset = Date.parse(row.resetAt);
    return reset > at && reset <= now;
  });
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
  const groupAccounts = new Map();
  let updatedAt = Infinity;
  for (const sample of chosen) {
    updatedAt = Math.min(updatedAt, sample.at);
    const seenGroups = new Map();
    for (const row of sample.windows) {
      const key = `${row.group}/${row.period}`;
      const prior = combined.get(key);
      if (!prior || row.remainingPercent < prior.remainingPercent
        || row.remainingPercent === prior.remainingPercent && (row.resetAt ?? '~') < (prior.resetAt ?? '~')) combined.set(key, row);
      seenGroups.set(row.group, (seenGroups.get(row.group) ?? false) || row.remainingPercent <= 0);
    }
    for (const [group, exhausted] of seenGroups) {
      const stat = groupAccounts.get(group) ?? { total: 0, exhausted: 0 };
      stat.total++;
      if (exhausted) stat.exhausted++;
      groupAccounts.set(group, stat);
    }
  }
  const partialExhaustedGroups = [...groupAccounts.entries()]
    .filter(([, stat]) => stat.exhausted > 0 && stat.exhausted < stat.total)
    .map(([group]) => group);
  const planTier = chosen[0].plan;
  return { status: fresh.length ? 'ok' : 'stale', updatedAt: utc(updatedAt),
    windows: [...combined.values()].sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group) || periods.indexOf(a.period) - periods.indexOf(b.period)),
    ...(partialExhaustedGroups.length ? { partialExhaustedGroups } : {}),
    ...(chosen.length > 1 ? { sampleCount: chosen.length } : {}),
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

const HEALTH_STATES = ['healthy', 'degraded', 'cooldown', 'exhausted', 'no_routes', 'unavailable', 'unsupported'];
const SAFE_REASON = /^[A-Za-z][A-Za-z0-9_-]{1,63}$/u;
const safeReason = value => typeof value === 'string' && SAFE_REASON.test(value)
  && !/(?:account|cookie|token|secret|(?:^|-)sk-)/iu.test(value) ? value : undefined;

/** Host-local v1 read model. Providers supply only cache peeks, never loaders. */
export function createSubscriptionQuota({ poolPeek, poolHealthPeek, poolAccountCount, googlePeek, googleHealth, googleRoutes }) {
  const routes = new Map();
  return {
    setPublicRoutes(provider, ids) { if (QUOTA_PROVIDERS.includes(provider)) routes.set(provider, publicModelIds(provider, ids)); },
    clearPublicRoutes(provider) { routes.delete(provider); },
    peek(provider, now = Date.now()) {
      if (provider !== undefined && !QUOTA_PROVIDERS.includes(provider)) throw new TypeError('Unknown subscription provider');
      const providers = (provider === undefined ? QUOTA_PROVIDERS : [provider]).map(provider => {
        const row = provider === 'antigravity' ? googlePeek?.(now) : provider === 'copilot' ? { status: 'unsupported' } : poolPeek?.(provider, now);
        const isGoogle = provider === 'antigravity';
        const gHealth = isGoogle ? googleHealth?.() : undefined;
        const googleUnavailable = ['signed-out', 'missing-cli', 'unavailable', 'auth-changing', 'closed', 'inactive'].includes(gHealth?.status);
        const cacheStatus = enumValue(row?.status, ['ok', 'stale', 'unsupported'], 'unavailable');
        const status = googleUnavailable && cacheStatus === 'ok' ? 'stale' : cacheStatus;
        const publicRoutes = isGoogle ? publicModelIds(provider, googleRoutes?.()) : [...(routes.get(provider) ?? [])];
        const windows = (row?.windows ?? []).map(({ group, period, remainingPercent, resetAt }) => windowRow(
          enumValue(group, groups, 'other'), enumValue(period, periods, 'other'), remainingPercent, Date.parse(resetAt)));
        const exhaustedGroups = [...new Set(windows.filter(item => status === 'ok' && item.remainingPercent <= 0
          && (item.resetAt === null || Date.parse(item.resetAt) > now)).map(item => item.group))];
        const partialAccountGroups = new Set((row?.partialExhaustedGroups ?? []).filter(g => groups.includes(g)));
        const sampleCount = Number.isInteger(row?.sampleCount) && row.sampleCount > 0 ? row.sampleCount : (windows.length > 0 ? 1 : 0);
        const totalAccountsRaw = provider === 'antigravity' ? undefined : poolAccountCount?.(provider);
        const totalAccounts = Number.isInteger(totalAccountsRaw) && totalAccountsRaw > 0 ? totalAccountsRaw : undefined;
        const pHealth = provider === 'antigravity' ? undefined : poolHealthPeek?.(provider, now, totalAccounts);
        const knownTotal = Number.isInteger(pHealth?.totalAccounts) && pHealth.totalAccounts > 0 ? pHealth.totalAccounts : totalAccounts;
        const fullyExhaustedGroups = exhaustedGroups.filter(group => !partialAccountGroups.has(group));
        const allObservedAccounts = knownTotal === undefined || sampleCount >= knownTotal;
        // The official quota response can omit lanes entirely; only named groups
        // covering every visible Google route can establish provider exhaustion.
        const allExhausted = isGoogle
          ? publicRoutes.length > 0 && publicRoutes.every(id => fullyExhaustedGroups.includes(id)
            || fullyExhaustedGroups.includes(id.startsWith('gemini-') ? 'gemini' : 'claude-gpt'))
          : windows.length > 0 && allObservedAccounts && partialAccountGroups.size === 0
            && (fullyExhaustedGroups.includes('all') || new Set(windows.map(item => item.group)).size === fullyExhaustedGroups.length);
        const fullCooldown = pHealth?.allAccountsCooling !== undefined ? Boolean(pHealth.allAccountsCooling) : Boolean(pHealth?.accountCooling);
        const partialCooldown = Boolean((pHealth?.accountCooling && !fullCooldown) || pHealth?.memberCooling);
        const cooldownUntil = utc(pHealth?.cooldownUntil);
        const routesKnown = provider === 'antigravity' ? gHealth?.status === 'ready' : routes.has(provider);
        let health = 'healthy';
        let unavailableReason;
        if (googleUnavailable) {
          health = 'unavailable';
          unavailableReason = safeReason(gHealth.errorCode) ?? gHealth.status.replaceAll('-', '_');
        } else if (gHealth?.status === 'unchecked') {
          health = 'unavailable';
          unavailableReason = 'antigravity_unchecked';
        } else if (fullCooldown) {
          health = 'cooldown';
          unavailableReason = safeReason(pHealth.reason) ?? 'pool_cooldown';
        } else if (status === 'unsupported') {
          health = partialCooldown ? 'degraded' : 'unsupported';
          unavailableReason = partialCooldown ? (safeReason(pHealth.reason) ?? 'partial_pool_cooldown') : 'quota_unsupported';
        } else if (publicRoutes.length === 0 && routesKnown) {
          health = 'no_routes';
          unavailableReason = 'no_public_routes';
        } else if (allExhausted) {
          health = 'exhausted';
          unavailableReason = 'all_windows_exhausted';
        } else if (exhaustedGroups.length > 0) {
          health = 'degraded';
          unavailableReason = partialAccountGroups.size > 0 || !allObservedAccounts ? 'partial_account_exhausted' : 'partial_windows_exhausted';
        } else if (partialCooldown) {
          health = 'degraded';
          unavailableReason = safeReason(pHealth.reason) ?? (pHealth?.accountCooling ? 'partial_pool_cooldown' : 'member_cooldown');
        } else if (isGoogle && gHealth?.quotaFailed) {
          health = 'degraded';
          unavailableReason = 'quota_refresh_failed';
        } else if (status === 'unavailable') {
          health = gHealth?.status === 'ready' ? 'degraded' : 'unavailable';
          unavailableReason = 'quota_unavailable';
        } else if (status === 'stale') {
          health = 'degraded';
          unavailableReason = 'quota_stale';
        }
        return {
          provider, status, health,
          ...(unavailableReason !== undefined ? { unavailableReason } : {}),
          ...(exhaustedGroups.length > 0 ? { exhaustedGroups } : {}),
          ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
          ...(PLAN_TIERS.has(row?.planTier) ? { planTier: row.planTier } : {}),
          publicRoutes, windows,
          updatedAt: utc(Date.parse(row?.updatedAt)) ?? null,
        };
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
      required: ['provider', 'status', 'health', 'publicRoutes', 'windows', 'updatedAt'], properties: {
        provider: providerParameter, status: { ...text, enum: ['ok', 'stale', 'unavailable', 'unsupported'] },
        health: { ...text, enum: HEALTH_STATES }, unavailableReason: text,
        exhaustedGroups: { type: 'array', items: { ...text, enum: groups } }, cooldownUntil: nullableTime,
        planTier: text, publicRoutes: { type: 'array', items: text },
        windows: { type: 'array', items: { type: 'object', additionalProperties: false,
          required: ['group', 'period', 'remainingPercent', 'resetAt'], properties: {
            group: { ...text, enum: groups }, period: { ...text, enum: periods },
            remainingPercent: { type: 'number' }, resetAt: nullableTime,
          } } }, updatedAt: nullableTime,
      } } },
  },
};

export function formatQuotaRow(row) {
  const tier = row.planTier ? ` (${row.planTier})` : '';
  const windows = row.windows.map(window => `${window.group}/${window.period} ${window.remainingPercent}% left`).join(', ');
  if (row.health === 'no_routes') {
    return `- ${row.provider}: no_routes${tier} — no available public models${windows ? ` (quota cache ${row.status}: ${windows})` : ''}`;
  }
  const details = [];
  if (row.exhaustedGroups?.length) details.push(`exhausted: ${row.exhaustedGroups.join(', ')}`);
  if (row.cooldownUntil) details.push(`cooldown until ${row.cooldownUntil}`);
  if (row.unavailableReason && row.health !== 'healthy' && !row.exhaustedGroups?.length) details.push(row.unavailableReason);
  const badge = details.length ? `[${row.health}; ${details.join('; ')}]` : `[${row.health}]`;
  return `- ${row.provider}: ${row.status} ${badge}${tier}${windows ? ` — ${windows}` : ''}`;
}

export function registerSubscriptionQuota(tools, peek) {
  return tools.register({
    name: QUOTA_TOOL,
    description: 'Read cached local subscription quota and public model IDs. Pair with list_subagent_models to choose a route. This tool never refreshes quota; quota_unavailable means no cached measurement, not that the provider is blocked.',
    parameters: { type: 'object', additionalProperties: false, properties: { provider: providerParameter } },
    output: { schema: quotaOutput, render: (_args, value) => [{ type: 'text', text: ['Local subscription quota (cached):',
      ...value.providers.map(formatQuotaRow),
      // Native models see rendered content; MCP and other consumers also get the same v1 value.
      JSON.stringify(value),
    ].join('\n') }] },
    execute: ({ provider }) => peek(provider),
    isConcurrencySafe: () => true,
  });
}
