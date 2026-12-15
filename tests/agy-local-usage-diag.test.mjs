import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agyUsage, agyUsageEnvelope } from '../src/agy-local-progress.js';
import { AGY_DIAGNOSTICS_VERSION, createCorrelationId, emitAgyDiagnostic, sanitizeAgyDiagnostic } from '../src/agy-local-diagnostics.js';
import { openAgyFileHook } from '../src/agy-local-file-hook.js';
import { computeAgyWorkspaceContentFingerprint, inventoryAgyWorkspace, readAgyRulesWithContent, syncAgySkills } from '../src/agy-local-storage.js';
import http from 'node:http';

test('agyUsageEnvelope separates exact cumulative usage from window-scaled native usage without double-subtracting cache reads', () => {
  // Real-world multi-loop case (<50% hit rate where old code double-subtracted cachedReadTokens).
  const env = agyUsageEnvelope(
    { inputTokens: 1_000_000, cachedReadTokens: 650_000, cachedWriteTokens: 0, outputTokens: 10_000, totalTokens: 1_660_000 },
    { used: 345_000, size: 1_000_000 },
  );
  assert.ok(env.usage);
  assert.equal(env.usage.inputTokens + env.usage.cacheReadTokens + env.usage.cacheWriteTokens, 345_000);
  assert.equal(env.usage.outputTokens, 10_000);
  assert.equal(env.usage.totalTokens, 355_000);
  // Scaled ratio preserves ~39.39% cache hit rate rather than inflating to 64.6%.
  const scaledHit = env.usage.cacheReadTokens / (env.usage.inputTokens + env.usage.cacheReadTokens + env.usage.cacheWriteTokens);
  assert.ok(Math.abs(scaledHit - (650_000 / 1_650_000)) < 0.001, `unexpected scaled hit rate: ${scaledHit}`);

  // Exact cumulative record in adapter-private replayState.response (no blocks).
  assert.equal('blocks' in env.replayState, false);
  assert.deepEqual(env.replayState.response.agyUsage, {
    v: 1,
    kind: 'reported',
    inputTokens: 1_000_000,
    outputTokens: 10_000,
    cacheReadTokens: 650_000,
    cacheWriteTokens: 0,
    totalTokens: 1_660_000,
    totalConsistency: 'exact',
    contextUsed: 345_000,
    contextSize: 1_000_000,
  });
  assert.equal(env.diagnostic.coldCache, false);
  assert.equal(env.diagnostic.totalConsistency, 'exact');
  assert.ok(Math.abs(env.diagnostic.cacheHitPct - 39.39) < 0.02);
});

test('agyUsageEnvelope handles >50% hit rate, explicit 0 cacheRead, missing cacheRead, and no extrapolation when liveUsed > promptSum', () => {
  const highHit = agyUsageEnvelope(
    { inputTokens: 100_000, cachedReadTokens: 900_000, outputTokens: 5_000, totalTokens: 1_005_000 },
    { used: 200_000, size: 1_000_000 },
  );
  assert.deepEqual(highHit.usage, {
    inputTokens: 20_000,
    outputTokens: 5_000,
    cacheReadTokens: 180_000,
    totalTokens: 205_000,
  });
  assert.equal(highHit.replayState.response.agyUsage.inputTokens, 100_000);
  assert.equal(highHit.replayState.response.agyUsage.cacheReadTokens, 900_000);

  // Explicit zero cache read must stay explicit 0 and mark coldCache = true.
  const cold = agyUsageEnvelope(
    { inputTokens: 330_000, cachedReadTokens: 0, outputTokens: 2_000 },
    { used: 330_000, size: 1_000_000 },
  );
  assert.equal(cold.usage.cacheReadTokens, 0);
  assert.equal(cold.usage.totalTokens, 332_000);
  assert.equal(cold.replayState.response.agyUsage.cacheReadTokens, 0);
  assert.equal('cacheReadKnown' in cold.replayState.response.agyUsage, false);
  assert.equal(cold.diagnostic.coldCache, true);
  assert.equal(cold.diagnostic.cacheHitPct, 0);

  // Missing cachedReadTokens must not fabricate coldCache = true or native cacheReadTokens.
  const missingRead = agyUsageEnvelope(
    { inputTokens: 120_000, outputTokens: 1_000 },
    { used: 120_000, size: 1_000_000 },
  );
  assert.equal('cacheReadTokens' in missingRead.usage, false);
  assert.equal(missingRead.replayState.response.agyUsage.cacheReadKnown, false);
  assert.equal(missingRead.diagnostic.coldCache, 'unknown');
  assert.equal(missingRead.diagnostic.cacheHitPct, null);

  // liveUsed > promptSum must NOT extrapolate cacheReadTokens above reported cumulative.
  const largerLive = agyUsageEnvelope(
    { inputTokens: 10_000, cachedReadTokens: 20_000, outputTokens: 500 },
    { used: 150_000, size: 1_000_000 },
  );
  assert.equal(largerLive.usage.inputTokens, 10_000);
  assert.equal(largerLive.usage.cacheReadTokens, 20_000);
  assert.equal(largerLive.usage.totalTokens, 30_500);
});

test('agyUsageEnvelope omits native usage when liveUsed is absent and cumulative exceeds window, and marks context-only separately', () => {
  const overflow = agyUsageEnvelope(
    { inputTokens: 400_000, cachedReadTokens: 2_600_000, outputTokens: 8_000 },
    undefined,
    { maxDirectPromptTokens: 1_000_000 },
  );
  assert.equal(overflow.usage, undefined);
  assert.equal(agyUsage({ inputTokens: 400_000, cachedReadTokens: 2_600_000, outputTokens: 8_000 }, undefined), undefined);
  assert.equal(overflow.replayState.response.agyUsage.kind, 'reported');
  assert.equal(overflow.replayState.response.agyUsage.inputTokens, 400_000);
  assert.equal(overflow.replayState.response.agyUsage.cacheReadTokens, 2_600_000);

  const ctxOnly = agyUsageEnvelope(undefined, { used: 185_000, size: 1_000_000 });
  assert.deepEqual(ctxOnly.usage, { inputTokens: 185_000, outputTokens: 0, totalTokens: 185_000 });
  assert.deepEqual(ctxOnly.replayState.response.agyUsage, {
    v: 1,
    kind: 'context-only',
    contextUsed: 185_000,
    contextSize: 1_000_000,
  });
  assert.equal(ctxOnly.diagnostic.coldCache, 'unknown');

  const plusThought = agyUsageEnvelope(
    { inputTokens: 100, cachedReadTokens: 200, outputTokens: 50, thoughtTokens: 70, totalTokens: 420 },
    { used: 300 },
  );
  assert.equal(plusThought.diagnostic.totalConsistency, 'plus-thought');
  assert.equal(plusThought.diagnostic.thoughtPresent, true);
  assert.equal(plusThought.replayState.response.agyUsage.outputTokens, 50);

  const mismatch = agyUsageEnvelope(
    { inputTokens: 100, cachedReadTokens: 200, outputTokens: 50, totalTokens: 999 },
    { used: 300 },
  );
  assert.equal(mismatch.diagnostic.totalConsistency, 'mismatch');

  // Explicit zero promptSum MUST NOT extrapolate liveUsed into inputTokens.
  const zeroPrompt = agyUsageEnvelope(
    { inputTokens: 0, cachedReadTokens: 0, outputTokens: 1 },
    { used: 1_000, size: 1_000_000 },
  );
  assert.deepEqual(zeroPrompt.usage, { inputTokens: 0, outputTokens: 1, cacheReadTokens: 0, totalTokens: 1 });

  // Abnormal window (used > size) must not push over-window counts into native usage.
  const overWindowCtx = agyUsageEnvelope(undefined, { used: 1_500_000, size: 1_000_000 });
  assert.equal(overWindowCtx.usage, undefined);
  assert.equal(overWindowCtx.replayState.response.agyUsage.kind, 'context-only');

  const overWindowBig = agyUsageEnvelope(
    { inputTokens: 500_000, cachedReadTokens: 1_500_000, outputTokens: 100 },
    { used: 1_200_000, size: 1_000_000 },
  );
  assert.equal(overWindowBig.usage, undefined);
  assert.equal(overWindowBig.replayState.response.agyUsage.cacheReadTokens, 1_500_000);

  // Safe integer overflow in native total omits native usage cleanly.
  const maxSafeCtx = agyUsageEnvelope(undefined, { used: Number.MAX_SAFE_INTEGER, size: Number.MAX_SAFE_INTEGER });
  assert.equal(maxSafeCtx.usage, undefined);
});

test('sanitizeAgyDiagnostic enforces strict allowlist and emitAgyDiagnostic isolates logger failures', () => {
  const corr = createCorrelationId();
  assert.match(corr, /^[0-9a-f]{8}$/);
  const record = sanitizeAgyDiagnostic({
    event: 'open',
    corr,
    origin: 'subagent',
    purpose: 'chat',
    turn: 3,
    step: 7,
    model: 'gemini-4-neon',
    openMode: 'reuse-parked',
    changedFields: ['workspace', 'cwd', 'C:\\secret\\path', 'notAllowed'],
    idleMs: 12000,
    coldCache: false,
    // Disallowed sensitive fields must be stripped completely.
    sessionId: 'raw-session-id',
    officialId: 'raw-official-id',
    cwd: 'C:\\Users\\secret',
    routeKey: 'secret-route-key',
    proxy: 'http://127.0.0.1:7890',
    token: 'bearer-secret',
    prompt: 'user prompt text',
  });
  assert.deepEqual(record, {
    v: AGY_DIAGNOSTICS_VERSION,
    event: 'open',
    corr,
    origin: 'subagent',
    purpose: 'chat',
    turn: 3,
    step: 7,
    model: 'gemini-4-neon',
    openMode: 'reuse-parked',
    changedFields: ['workspace', 'cwd'],
    idleMs: 12000,
    coldCache: false,
  });

  const emitted = [];
  emitAgyDiagnostic({ debug: line => emitted.push(line) }, { event: 'park', corr, origin: 'subagent', outcome: 'parked' });
  assert.equal(emitted.length, 1);
  assert.match(emitted[0], /^agy-cache-diag /);
  assert.equal(JSON.parse(emitted[0].slice('agy-cache-diag '.length)).outcome, 'parked');

  // Logger failures (sync throws AND rejected promises) must never propagate.
  assert.doesNotThrow(() => emitAgyDiagnostic({ debug() { throw new Error('disk full'); } }, { event: 'close', closeReason: 'idle' }));
  assert.doesNotThrow(() => emitAgyDiagnostic({ debug() { return Promise.reject(new Error('async log fail')); } }, { event: 'close', closeReason: 'idle' }));

  // Value-level sanitization rejects non-hex corr, path-like model, and arbitrary event names.
  assert.equal(sanitizeAgyDiagnostic({ event: 'C:/secret/event' }), undefined);
  const strict = sanitizeAgyDiagnostic({
    event: 'open',
    corr: 'raw-session-id',
    model: 'C:/hidden/path',
    closeReason: '../escape',
    outcome: 'has spaces',
  });
  assert.deepEqual(strict, { v: AGY_DIAGNOSTICS_VERSION, event: 'open' });
});

test('workspace content digest ignores same-content mtime churn, detects real edits/moves, and fails closed over budget', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-content-digest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const globalAgents = join(root, 'AGENTS.md');
  const skillsSrc = join(root, 'skills');
  const skillDir = join(skillsSrc, 'demo-skill');
  const mirrorDir = join(root, 'mirror');
  const overflowMirror = join(root, 'mirror-overflow');
  await mkdir(cwd, { recursive: true });
  await mkdir(skillDir, { recursive: true });
  await mkdir(mirrorDir, { recursive: true });
  await mkdir(overflowMirror, { recursive: true });
  await writeFile(globalAgents, '# Global rule\nStay accurate.\n');
  await writeFile(join(cwd, 'AGENTS.md'), '# Project rule\nUse tests.\n');
  await writeFile(join(skillDir, 'SKILL.md'), '# Demo skill\nHello.\n');

  const signal = new AbortController().signal;
  const inv1 = await inventoryAgyWorkspace({ cwd, agentsFile: globalAgents, globalSkills: skillsSrc, signal });
  assert.equal(inv1.rules.length, 2);
  assert.equal(inv1.skills.length, 1);
  const firstRules = await readAgyRulesWithContent(inv1, { signal });
  const firstSkills = await syncAgySkills(inv1, mirrorDir, signal);
  assert.ok(Array.isArray(firstRules.ruleDigests));
  assert.equal(typeof firstSkills.skillsContentDigest, 'string');
  const digest1 = await computeAgyWorkspaceContentFingerprint(inv1, {
    signal, ruleDigests: firstRules.ruleDigests, skillsContentDigest: firstSkills.skillsContentDigest,
  });
  assert.equal(typeof digest1, 'string');

  // Rewrite identical content + bump mtime -> stat fingerprint changes while content digest stays identical!
  await writeFile(globalAgents, '# Global rule\nStay accurate.\n');
  const future = new Date(Date.now() + 60_000);
  await utimes(globalAgents, future, future);
  await utimes(join(skillDir, 'SKILL.md'), future, future);
  const inv2 = await inventoryAgyWorkspace({ cwd, agentsFile: globalAgents, globalSkills: skillsSrc, signal });
  assert.notEqual(inv2.fingerprint, inv1.fingerprint, 'stat fingerprint reflects mtime change');
  const digest2 = await computeAgyWorkspaceContentFingerprint(inv2, { signal });
  assert.equal(digest2, digest1, 'content digest ignores identical-byte mtime churn');

  // Real byte change -> content digest changes.
  await writeFile(globalAgents, '# Global rule\nStay accurate and concise.\n');
  const inv3 = await inventoryAgyWorkspace({ cwd, agentsFile: globalAgents, globalSkills: skillsSrc, signal });
  const digest3 = await computeAgyWorkspaceContentFingerprint(inv3, { signal });
  assert.notEqual(digest3, digest1, 'real content edit changes content digest');

  // Same content moved to a new path -> content digest changes (path/scope identity preserved).
  await mkdir(join(cwd, 'sub'), { recursive: true });
  await writeFile(join(cwd, 'sub', 'AGENTS.md'), '# Project rule\nUse tests.\n');
  const invMoved = await inventoryAgyWorkspace({ cwd: join(cwd, 'sub'), agentsFile: globalAgents, globalSkills: skillsSrc, signal });
  const digestMoved = await computeAgyWorkspaceContentFingerprint(invMoved, { signal });
  assert.notEqual(digestMoved, digest3);

  // Same-bytes skill moved to a different source scope (global -> workspace override) changes content digest!
  const wsSkillDir = join(cwd, '.dsh', 'skills', 'demo-skill');
  await mkdir(wsSkillDir, { recursive: true });
  await writeFile(join(wsSkillDir, 'SKILL.md'), '# Demo skill\nHello.\n');
  const invOverride = await inventoryAgyWorkspace({ cwd, agentsFile: globalAgents, globalSkills: skillsSrc, signal });
  const digestOverride = await computeAgyWorkspaceContentFingerprint(invOverride, { signal });
  assert.notEqual(digestOverride, digest3, 'identical-byte skill from workspace scope must produce a distinct content digest');

  // Cached .dsh-skill-mirror hit MUST still enforce remaining combined rule+skill budget!
  const cachedMirror = join(root, 'mirror-budget-hit');
  await mkdir(cachedMirror, { recursive: true });
  const syncedFull = await syncAgySkills(inv3, cachedMirror, signal, { maxContentBytes: 1024 });
  assert.equal(typeof syncedFull.skillsContentDigest, 'string');
  // Second sync hits cached marker, but tight remainingBytes (4 B) must fail closed to null!
  const syncedTightHit = await syncAgySkills(inv3, cachedMirror, signal, { maxContentBytes: 4 });
  assert.equal(syncedTightHit.skillsContentDigest, null);

  // Budget overflow fails closed to undefined instead of returning a partial digest.
  const overflowRules = await readAgyRulesWithContent(inv3, { signal, maxBytes: 8 });
  assert.equal(overflowRules.ruleDigests, undefined);
  assert.equal(await computeAgyWorkspaceContentFingerprint(inv3, { signal, maxBytes: 8 }), undefined);
  const overflowSkills = await syncAgySkills(inv3, overflowMirror, signal, { maxContentBytes: 4 });
  assert.equal(overflowSkills.skillsContentDigest, null);
});

test('openAgyFileHook catches throwing captureLease and returns 403 without unhandled rejection', async t => {
  const hook = await openAgyFileHook({
    readOnly: true,
    reason: 'denied',
    captureLease: () => { throw new Error('policy exploded'); },
  }, async () => true);
  t.after(() => hook.close());
  const res = await fetch(hook.env.DSH_AGY_HOOK_URL, {
    method: 'POST',
    body: JSON.stringify({ read: true, paths: ['a.txt'] }),
  });
  assert.equal(res.status, 403);
});

test('openAgyFileHook pins captureLease before reading async body and rejects stale slow requests after lease switch', async t => {
  let currentLease = { id: 'turn-1' };
  const seenLeases = [];
  const hook = await openAgyFileHook({
    readOnly: true,
    reason: 'denied',
    captureLease: () => currentLease,
  }, async (_paths, _read, _signal, lease) => {
    seenLeases.push(lease);
    return true;
  });
  t.after(() => hook.close());

  const url = new URL(hook.env.DSH_AGY_HOOK_URL);
  const sendSlow = () => new Promise((resolve, reject) => {
    const req = http.request({ hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST' }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write(' '); // Headers reach server under turn-1 lease.
    setTimeout(() => {
      // Simulate park + Turn 2 reclaim switching to a brand-new lease before body arrives.
      currentLease = { id: 'turn-2' };
      req.end(JSON.stringify({ read: true, paths: ['file.txt'] }));
    }, 30);
  });
  const staleStatus = await sendSlow();
  assert.equal(staleStatus, 403, 'slow request started under turn-1 lease must be rejected after lease changes');
  assert.equal(seenLeases.length, 0, 'check callback must not even run for a superseded lease');

  // Fresh request under turn-2 lease succeeds cleanly.
  const freshRes = await fetch(hook.env.DSH_AGY_HOOK_URL, {
    method: 'POST',
    body: JSON.stringify({ read: true, paths: ['file.txt'] }),
  });
  assert.equal(freshRes.status, 204);
  assert.equal(seenLeases.length, 1);
  assert.equal(seenLeases[0].id, 'turn-2');
});
