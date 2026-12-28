import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createSubscriptionQuota, formatQuotaRow, normalizeGoogleQuota, peekGoogleQuota, shouldRefreshGoogleQuota, summarizePoolQuota } from '../src/subscription-quota.js';
import { patchOutboundImages } from '../scripts/outbound-images-patch.mjs';

const NOW = Date.parse('2026-01-01T00:00:00Z');
const resetAt = '2026-01-01T07:00:00.000Z';
const forbidden = /fixture-mail|example\.invalid|~account:|private-token|bearer |cookie|balance|raw upstream|999999/iu;

test('quota v1 rebuilds public fields and normalizes dates, group names and percentages', () => {
  const rich = {
    fetchedAt: new Date(NOW).toISOString(), windows: [
      { group: 'Gemini 4 Argon', label: 'Gemini 4 Argon Weekly Limit', remainingPercent: 75, resetAt: '2026-01-01T15:00:00+08:00' },
      { group: 'fixture-mail@example.invalid', label: 'private-token', remainingPercent: 15, resetAt: 'raw upstream text' },
    ], credits: { remaining: 999999 }, cookie: 'private-token',
  };
  const quota = createSubscriptionQuota({
    googlePeek: now => peekGoogleQuota({ sample: normalizeGoogleQuota(rich), failed: false }, now),
    googleRoutes: () => ['gemini-4-argon', 'gemini-4-fixture-mail@example.invalid', 'gemini-4-private-token', '~account:private:gpt-6.2-sol'],
    poolPeek: (_provider, now) => summarizePoolQuota([{ snapshot: { plan: 'fixture-mail@example.invalid', credits: rich.credits,
      windows: [{ kind: 'weekly', scope: 'Claude Opus', usedPercent: 35.456, resetsAt: Date.parse(resetAt), token: 'private-token' }] }, at: NOW }], now),
  });
  quota.setPublicRoutes('codex', ['gpt-6.2-sol', 'gpt-6.2-sol', '~account:key:gpt-6.2-astra', 'gpt-6:private', 'private-token']);
  const snapshot = quota.peek(undefined, NOW);
  assert.deepEqual(Object.keys(snapshot), ['schemaVersion', 'hostScope', 'generatedAt', 'providers']);
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.hostScope, 'local');
  const [google, codex, claude, grok, copilot] = snapshot.providers;
  assert.deepEqual(google, { provider: 'antigravity', status: 'ok', health: 'healthy', publicRoutes: ['gemini-4-argon'],
    windows: [{ group: 'gemini-4-argon', period: 'weekly', remainingPercent: 75, resetAt },
      { group: 'other', period: 'other', remainingPercent: 15, resetAt: null }], updatedAt: new Date(NOW).toISOString() });
  assert.deepEqual(codex.publicRoutes, ['gpt-6.2-sol']);
  assert.equal(codex.health, 'healthy');
  assert.deepEqual(codex.windows[0], { group: 'opus', period: 'weekly', remainingPercent: 64.54, resetAt });
  assert.equal(claude.status, 'ok');
  assert.equal(claude.health, 'healthy', 'unknown routes before listModels must not misclassify healthy subscriptions as no_routes');
  assert.equal(grok.status, 'ok');
  assert.equal(grok.health, 'healthy');
  assert.deepEqual(copilot, { provider: 'copilot', status: 'unsupported', health: 'unsupported',
    unavailableReason: 'quota_unsupported', publicRoutes: [], windows: [], updatedAt: null });
  assert.doesNotMatch(JSON.stringify(snapshot), forbidden);
  assert.deepEqual(quota.peek('grok', NOW).providers, [grok]);
  assert.throws(() => quota.peek('not-a-provider', NOW), /Unknown subscription provider/u);
  google.publicRoutes.push('mutated'); codex.windows[0].group = 'mutated';
  assert.deepEqual(quota.peek('antigravity', NOW).providers[0].publicRoutes, ['gemini-4-argon']);
  assert.equal(quota.peek('codex', NOW).providers[0].windows[0].group, 'opus');
});

test('Antigravity public routes include official Claude IDs but never aliases, sensitive labels or other families', () => {
  const quota = createSubscriptionQuota({ googleRoutes: () => [
    'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'gemini-4-argon',
    'claude-opus-preview', 'claude-opus-5-5@example.invalid', 'claude-sonnet-5-5-private-token',
    'claude-opus-5-5-account', 'claude-opus-5-5-cookie', 'claude-sonnet-5-5-secret',
    'claude-opus-5-5-sk-fixture', '~account:fixture:claude-sonnet-5-5', 'Claude Opus 5.5',
    'claude-haiku-5', 'gpt-oss-120b-medium', 'gemini-pro-orchestrator-preview',
  ] });
  assert.deepEqual(quota.peek('antigravity', NOW).providers[0].publicRoutes,
    ['claude-opus-5-5', 'claude-sonnet-5-5', 'gemini-4-argon']);
});

test('pool peek prefers fresh samples, uses the lowest remaining window, and distinguishes stale and unavailable', () => {
  const sample = (usedPercent, expired = false, plan = 'plus') => ({
    at: NOW - usedPercent, expired,
    snapshot: { plan, windows: [{ kind: 'weekly', usedPercent, resetsAt: Date.parse(resetAt) }] },
  });
  const fresh = summarizePoolQuota([sample(100, true), sample(20), sample(65, false, 'pro')], NOW);
  assert.equal(fresh.status, 'ok');
  assert.equal(fresh.planTier, undefined);
  assert.equal(fresh.windows[0].remainingPercent, 35);
  assert.equal(fresh.updatedAt, new Date(NOW - 65).toISOString());
  const stale = summarizePoolQuota([sample(100, true)], NOW);
  assert.equal(stale.status, 'stale');
  assert.equal(stale.planTier, 'plus');
  assert.equal(stale.windows[0].remainingPercent, 0);
  assert.equal(summarizePoolQuota([sample(65)], Date.parse(resetAt)).status, 'stale');
  assert.deepEqual(summarizePoolQuota([{ at: NOW, snapshot: { windows: [] } }], NOW), { status: 'unavailable', windows: [] });
  assert.equal(peekGoogleQuota(undefined, NOW).status, 'unavailable');
});

test('historical empty pool windows do not establish current exhaustion after reset or refresh failure', () => {
  const entry = { at: NOW, snapshot: { windows: [{ kind: 'weekly', usedPercent: 100, resetsAt: Date.parse(resetAt) }] } };
  const quota = createSubscriptionQuota({ poolPeek: (_provider, now) => summarizePoolQuota([entry], now) });
  const row = now => quota.peek('codex', now).providers[0];
  assert.equal(row(NOW).health, 'exhausted');
  for (const now of [Date.parse(resetAt), NOW + 1]) {
    if (now === NOW + 1) entry.expired = true;
    const previous = row(now);
    assert.equal(previous.status, 'stale');
    assert.equal(previous.health, 'degraded');
    assert.equal(previous.unavailableReason, 'quota_stale');
    assert.equal(previous.exhaustedGroups, undefined);
    assert.equal(previous.windows[0].remainingPercent, 0);
  }
  entry.expired = false;
  entry.snapshot.windows[0].usedPercent = 20;
  assert.equal(row(NOW + 2).health, 'healthy');
});

test('Google quota is due when missing, aged, or a known reset boundary passes', () => {
  assert.equal(shouldRefreshGoogleQuota({ status: 'unavailable', windows: [] }, NOW), true);
  const fresh = { status: 'ok', updatedAt: new Date(NOW).toISOString(), windows: [] };
  assert.equal(shouldRefreshGoogleQuota(fresh, NOW), false);
  const oldReset = { ...fresh, status: 'stale', windows: [{ resetAt: new Date(NOW - 1).toISOString() }] };
  assert.equal(shouldRefreshGoogleQuota(oldReset, NOW), false, 'an already passed reset in a newly fetched sample should not cause another request');
  assert.equal(shouldRefreshGoogleQuota(oldReset, NOW + 300_000), true);
  assert.equal(shouldRefreshGoogleQuota({ ...oldReset, updatedAt: new Date(NOW - 2).toISOString() }, NOW), true);
});

test('subscription_quota_status surfaces health, cooldowns, exhausted groups, and codex free no_routes without leaks', () => {
  const cooldownMs = NOW + 120_000;
  const quota = createSubscriptionQuota({
    googlePeek: () => ({ status: 'ok', updatedAt: new Date(NOW).toISOString(), windows: [
      { group: 'gemini', period: 'weekly', remainingPercent: 100, resetAt },
      { group: 'claude-gpt', period: 'weekly', remainingPercent: 0, resetAt },
    ] }),
    googleHealth: () => ({ status: 'ready' }),
    googleRoutes: () => ['gemini-4-neon', 'claude-opus-5-5'],
    poolPeek: (provider) => {
      if (provider === 'codex') return { status: 'ok', planTier: 'free', updatedAt: new Date(NOW).toISOString(), windows: [
        { group: 'all', period: 'other', remainingPercent: 100, resetAt: null },
      ] };
      if (provider === 'claude') return { status: 'ok', planTier: 'pro', updatedAt: new Date(NOW).toISOString(), windows: [
        { group: 'all', period: 'five-hour', remainingPercent: 60, resetAt },
      ] };
      if (provider === 'grok') return { status: 'ok', planTier: 'supergrok', updatedAt: new Date(NOW).toISOString(), windows: [
        { group: 'all', period: 'five-hour', remainingPercent: 0, resetAt },
      ] };
      return { status: 'unavailable', windows: [] };
    },
    poolHealthPeek: (provider) => {
      if (provider === 'claude') return { accountCooling: true, memberCooling: false, cooldownUntil: cooldownMs, reason: 'RATE_LIMIT' };
      return undefined;
    },
  });
  quota.setPublicRoutes('codex', []);
  quota.setPublicRoutes('claude', ['claude-opus-5']);
  quota.setPublicRoutes('grok', ['grok-4']);

  const [google, codex, claude, grok] = quota.peek(undefined, NOW).providers;
  assert.equal(google.health, 'degraded');
  assert.equal(google.unavailableReason, 'partial_windows_exhausted');
  assert.deepEqual(google.exhaustedGroups, ['claude-gpt']);
  assert.match(formatQuotaRow(google), /degraded; exhausted: claude-gpt/u);

  assert.equal(codex.health, 'no_routes');
  assert.equal(codex.unavailableReason, 'no_public_routes');
  assert.match(formatQuotaRow(codex), /no_routes \(free\) — no available public models/u);
  assert.doesNotMatch(formatQuotaRow(codex), /^- codex: ok \(free\)/u);

  assert.equal(claude.health, 'cooldown');
  assert.equal(claude.unavailableReason, 'RATE_LIMIT');
  assert.equal(claude.cooldownUntil, new Date(cooldownMs).toISOString());
  assert.match(formatQuotaRow(claude), /cooldown; cooldown until 2026-01-01T00:02:00\.000Z; RATE_LIMIT/u);

  assert.equal(grok.health, 'exhausted');
  assert.equal(grok.unavailableReason, 'all_windows_exhausted');
  assert.deepEqual(grok.exhaustedGroups, ['all']);

  // Antigravity signed-out state overrides cached status and sanitizes unsafe error codes.
  const signedOut = createSubscriptionQuota({
    googleHealth: () => ({ status: 'signed-out', errorCode: 'AGY_LOGIN_REQUIRED' }),
    googleRoutes: () => [],
  }).peek('antigravity', NOW).providers[0];
  assert.equal(signedOut.health, 'unavailable');
  assert.equal(signedOut.unavailableReason, 'AGY_LOGIN_REQUIRED');

  const leaked = createSubscriptionQuota({
    googleHealth: () => ({ status: 'unavailable', errorCode: 'private-token@example.invalid' }),
  }).peek('antigravity', NOW).providers[0];
  assert.equal(leaked.health, 'unavailable');
  assert.equal(leaked.unavailableReason, 'unavailable');
  assert.doesNotMatch(JSON.stringify(leaked), forbidden);

  // High #1: clearPublicRoutes resets routesKnown so healthy paid accounts are not misreported as no_routes.
  quota.clearPublicRoutes('codex');
  const clearedCodex = quota.peek('codex', NOW).providers[0];
  assert.equal(clearedCodex.health, 'healthy');

  // High #2: Multi-account pool with 1 of 2 accounts cooling or exhausted is degraded, NOT cooldown/exhausted.
  const multi = createSubscriptionQuota({
    poolAccountCount: () => 2,
    poolPeek: (provider, now) => {
      if (provider === 'codex') {
        return summarizePoolQuota([
          { at: now, snapshot: { plan: 'plus', windows: [{ kind: 'weekly', usedPercent: 100, resetsAt: Date.parse(resetAt) }] } },
          { at: now, snapshot: { plan: 'plus', windows: [{ kind: 'weekly', usedPercent: 20, resetsAt: Date.parse(resetAt) }] } },
        ], now);
      }
      if (provider === 'claude') {
        return summarizePoolQuota([
          { at: now, snapshot: { plan: 'pro', windows: [{ kind: 'weekly', usedPercent: 100, resetsAt: Date.parse(resetAt) }] } },
          { at: now, snapshot: { plan: 'pro', windows: [{ kind: 'weekly', usedPercent: 100, resetsAt: Date.parse(resetAt) }] } },
        ], now);
      }
      if (provider === 'grok') {
        // Only 1 of 2 known accounts observed at 0%: cannot assume unobserved account is exhausted.
        return summarizePoolQuota([
          { at: now, snapshot: { plan: 'supergrok', windows: [{ kind: 'weekly', usedPercent: 100, resetsAt: Date.parse(resetAt) }] } },
        ], now);
      }
      return { status: 'unavailable', windows: [] };
    },
    poolHealthPeek: (provider, _now, totalAccounts) => {
      assert.equal(totalAccounts, 2);
      if (provider === 'codex') return { accountCooling: true, allAccountsCooling: false, coolingAccounts: 1, totalAccounts: 2, memberCooling: false, cooldownUntil: cooldownMs, reason: 'RATE_LIMIT' };
      if (provider === 'claude') return { accountCooling: true, allAccountsCooling: true, coolingAccounts: 2, totalAccounts: 2, memberCooling: false, cooldownUntil: cooldownMs, reason: 'QUOTA_EXCEEDED' };
      return undefined;
    },
  });
  multi.setPublicRoutes('codex', ['gpt-6.2-sol']);
  multi.setPublicRoutes('claude', ['claude-opus-5']);
  multi.setPublicRoutes('grok', ['grok-4']);
  const multiCodex = multi.peek('codex', NOW).providers[0];
  assert.equal(multiCodex.health, 'degraded');
  assert.equal(multiCodex.unavailableReason, 'partial_account_exhausted');
  const multiClaude = multi.peek('claude', NOW).providers[0];
  assert.equal(multiClaude.health, 'cooldown');
  assert.equal(multiClaude.unavailableReason, 'QUOTA_EXCEEDED');
  const multiGrok = multi.peek('grok', NOW).providers[0];
  assert.equal(multiGrok.health, 'degraded');
  assert.equal(multiGrok.unavailableReason, 'partial_account_exhausted');

  // Verify both accounts cooling=false + both accounts 0% -> exhausted.
  const allZero = createSubscriptionQuota({
    poolAccountCount: () => 2,
    poolPeek: (_provider, now) => summarizePoolQuota([
      { at: now, snapshot: { plan: 'pro', windows: [{ kind: 'weekly', usedPercent: 100, resetsAt: Date.parse(resetAt) }] } },
      { at: now, snapshot: { plan: 'pro', windows: [{ kind: 'weekly', usedPercent: 100, resetsAt: Date.parse(resetAt) }] } },
    ], now),
  });
  allZero.setPublicRoutes('claude', ['claude-opus-5']);
  assert.equal(allZero.peek('claude', NOW).providers[0].health, 'exhausted');
});

test('Google quota health separates known route coverage from cache failures and expired samples', () => {
  const expired = new Date(NOW - 1).toISOString();
  const window = (group, remainingPercent, reset = resetAt) => ({ group, period: 'weekly', remainingPercent, resetAt: reset });
  const view = (windows, publicRoutes, health = { status: 'ready' }, status = 'ok') => createSubscriptionQuota({
    googlePeek: () => ({ status, updatedAt: new Date(NOW).toISOString(), windows }),
    googleRoutes: () => publicRoutes, googleHealth: () => health,
  }).peek('antigravity', NOW).providers[0];
  const both = ['gemini-4-neon', 'claude-opus-5-5'];
  const geminiUsed = [window('gemini', 0)];
  assert.equal(view(geminiUsed, both).health, 'degraded', 'a Gemini-only sample does not exhaust an unobserved Claude model');
  assert.deepEqual(view(geminiUsed, both).exhaustedGroups, ['gemini']);
  assert.equal(view(geminiUsed, [both[0]]).health, 'exhausted');
  assert.equal(view([...geminiUsed, window('claude-gpt', 0)], both).health, 'exhausted');
  assert.equal(view([window('gemini-4-neon', 0)], [both[0], 'gemini-4-hydrogen']).health, 'degraded');
  assert.equal(view([window('other', 0)], [both[0]]).health, 'degraded');
  const stale = view([window('gemini', 0, expired)], both, { status: 'ready' }, 'stale');
  assert.equal(stale.health, 'degraded');
  assert.equal(stale.exhaustedGroups, undefined);
  assert.equal(stale.unavailableReason, 'quota_stale');
  assert.equal(view([], both, { status: 'ready' }, 'unavailable').health, 'degraded');
  const failed = view([], both, { status: 'ready', quotaFailed: true }, 'unavailable');
  assert.equal(failed.health, 'degraded');
  assert.equal(failed.unavailableReason, 'quota_refresh_failed');
  const network = view(geminiUsed, both, { status: 'unavailable', errorCode: 'AGY_CONNECTION_FAILED' });
  assert.equal(network.status, 'stale');
  assert.equal(network.health, 'unavailable');
  assert.match(formatQuotaRow(network), /AGY_CONNECTION_FAILED/u);
});

test('built usage tracker shares a refresh flight, respects cooldown, and ignores an invalidated result', async () => {
  const built = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');
  const start = built.indexOf('var PoolUsageTracker = class {');
  const end = built.indexOf('\n};', start);
  assert.ok(start >= 0 && end > start);
  const Tracker = new Function('summarizePoolQuota', 'isMissingOrInvalidCredential', 'cooldownFor',
    `${built.slice(start, end + 3)}\nreturn PoolUsageTracker;`)(summarizePoolQuota, () => false, (_error, ttl) => ttl);
  const ttl = 300_000;
  const tracker = new Tracker(() => { throw new Error('unexpected fetcher resolution'); }, ttl);
  const key = 'codex/local';
  const row = (usedPercent, resetsAt) => ({ windows: [{ kind: 'weekly', usedPercent, resetsAt }] });
  const first = Promise.withResolvers();
  const flight = tracker.refreshIfDue('codex', 'local', () => first.promise, NOW);
  const unexpected = () => { throw new Error('unexpected second usage request'); };
  assert.equal(tracker.refreshIfDue('codex', 'local', unexpected, NOW), undefined);
  assert.equal(tracker.refresh(key, unexpected), flight);
  assert.equal(tracker.peek('codex', NOW).status, 'unavailable');
  tracker.invalidate('codex', 'local');
  const replacement = Promise.withResolvers();
  const current = tracker.refreshIfDue('codex', 'local', () => replacement.promise, NOW);
  first.resolve(row(99));
  await flight;
  assert.equal(tracker.peek('codex', NOW).status, 'unavailable');
  assert.equal(tracker.refresh(key, unexpected), current);
  const reset = Date.now() + 10_000;
  replacement.resolve(row(20, reset));
  await current;
  assert.equal(tracker.peek('codex', reset - 1).status, 'ok');
  assert.equal(tracker.refreshIfDue('codex', 'local', unexpected, reset - 1), undefined);
  await assert.rejects(tracker.refreshIfDue('codex', 'local', () => Promise.reject(new Error('usage timeout')), reset));
  assert.equal(tracker.peek('codex', reset).status, 'stale');
  assert.equal(tracker.peek('codex', reset).windows[0].remainingPercent, 80);
  assert.equal(tracker.refreshIfDue('codex', 'local', unexpected, reset), undefined);
});

test('only Claude uses its aggregate preflight; Codex uses host image bytes', async () => {
  const built = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(built, /resolveImages\(projectCodexMessages\(options\.messages\), this\.options\.resolveAttachments\?\.\(\), signal\)/u);
  assert.equal(built.split('requiredImageOffloadCount(messages, CLAUDE_REQUEST_IMAGE_BUDGET)').length - 1, 1);
  assert.match(built, /claude request images exceed the /u);
  for (const id of ['codex', 'grok', 'copilot']) assert.ok(built.includes(`handleImageResponse(response, "${id}", options, messages, signal)`));
  assert.match(built, /const hasImageBlock = \(block, depth = 0\) => block !== null && typeof block === "object" && \(\(block\.type === "image" && "dataBase64" in block\) \|\| \(block\.type === "tool-result" && depth < 8 && Array\.isArray\(block\.content\)/u);
  assert.match(built, /let accountCooldownUntil, memberCooldownUntil, accountReason, memberReason;/u);
  assert.throws(() => patchOutboundImages('unrelated', (src, old, next) => {
    if (src.split(old).length !== 2) throw new Error('missing seam');
    return src.replace(old, () => next);
  }), /missing seam/u);
});
