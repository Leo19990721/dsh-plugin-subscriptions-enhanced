import assert from 'node:assert/strict';
import test from 'node:test';
import { createSubscriptionQuota, normalizeGoogleQuota, peekGoogleQuota, summarizePoolQuota } from '../src/subscription-quota.js';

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
  assert.deepEqual(google, { provider: 'antigravity', status: 'ok', publicRoutes: ['gemini-4-argon'],
    windows: [{ group: 'gemini-4-argon', period: 'weekly', remainingPercent: 75, resetAt },
      { group: 'other', period: 'other', remainingPercent: 15, resetAt: null }], updatedAt: new Date(NOW).toISOString() });
  assert.deepEqual(codex.publicRoutes, ['gpt-6.2-sol']);
  assert.deepEqual(codex.windows[0], { group: 'opus', period: 'weekly', remainingPercent: 64.54, resetAt });
  assert.equal(claude.status, 'ok');
  assert.equal(grok.status, 'ok');
  assert.deepEqual(copilot, { provider: 'copilot', status: 'unsupported', publicRoutes: [], windows: [], updatedAt: null });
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
