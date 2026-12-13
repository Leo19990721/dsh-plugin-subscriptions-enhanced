import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLocalAgy } from '../src/agy-local-runtime.js';

const signal = new AbortController().signal;
const missing = path => assert.rejects(lstat(path), { code: 'ENOENT' });
const age = path => { const old = new Date(Date.now() - 48 * 3600_000); return utimes(path, old, old); };

async function fixture(t, { beforeStart, beforeClose, gc } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-gc-')));
  const dataDir = join(root, 'agy'), dshHome = join(root, 'dsh-home');
  const state = id => join(dataDir, createHash('sha256').update(id).digest('hex'));
  const mirror = id => join(state(id), 'home', '.gemini', 'antigravity-cli', 'skills');
  const cache = id => join(state(id), 'local', 'npm-cache');
  const launches = [];
  const options = { parentEnv: { DSH_HOME: dshHome, SystemRoot: process.env.SystemRoot ?? root,
    npm_config_cache: join(root, 'outside-npm-cache'), NPM_CONFIG_CACHE: join(root, 'second-cache') },
  gc,
  verify: () => join(root, 'agy.exe'), resolveProxy: () => ({}), makeTransport(opts) {
    launches.push(opts);
    return {
      async start() { await beforeStart?.(opts); return {}; }, async close() { await beforeClose?.(opts); },
      async request() { return { sessionId: randomUUID(), configOptions: [{ id: 'model', type: 'select', name: 'Model',
        category: 'model', currentValue: 'gemini-fixture', options: [{ value: 'gemini-fixture', name: 'Fixture' }] }] }; },
    };
  } };
  const runtimes = [];
  const nextRuntime = () => {
    const runtime = createLocalAgy({ dataDir }, options);
    runtimes.push(runtime);
    return runtime;
  };
  const runtime = nextRuntime();
  t.after(async () => { await Promise.all(runtimes.map(runtime => runtime.dispose())); await rm(root, { recursive: true, force: true }); });
  const source = join(dshHome, 'skills', 'demo');
  await mkdir(source, { recursive: true });
  await writeFile(join(source, 'SKILL.md'), 'fixture skill');
  return { root, dataDir, runtime, nextRuntime, state, mirror, cache, launches,
    open: id => runtime.open(signal, { id, cwd: root }) };
}

test('isolated ACP sessions share only the npm cache; skills retire only after confirmed close', async t => {
  const reaping = Promise.withResolvers(), finish = Promise.withResolvers();
  t.after(() => finish.resolve());
  let firstHome;
  const f = await fixture(t, { async beforeClose({ env }) {
    if (env.HOME === firstHome) { reaping.resolve(); await finish.promise; }
  } });
  const a = await f.open('first');
  firstHome = f.launches[0].env.HOME;
  const b = await f.open('second');
  const [envA, envB] = f.launches.map(row => row.env);
  const shared = join(f.dataDir, '_shared', 'npm-cache');
  for (const env of [envA, envB]) {
    assert.deepEqual(Object.keys(env).filter(key => key.toLowerCase() === 'npm_config_cache'), ['npm_config_cache']);
    assert.equal(env.npm_config_cache, shared);
  }
  for (const key of ['HOME', 'APPDATA', 'LOCALAPPDATA', 'TEMP']) assert.notEqual(envA[key], envB[key]);
  const sibling = f.nextRuntime();
  await assert.rejects(sibling.open(signal, { id: 'first', cwd: f.root }), { code: 'session-in-use' });
  try {
    await mkdir(f.cache('first'));
    await age(f.state('first'));
    void a.close().catch(() => {});
    await reaping.promise;
    await sibling.collectGarbage();
    assert.ok((await lstat(f.mirror('first'))).isDirectory());
    assert.ok((await lstat(f.cache('first'))).isDirectory());
  } finally { finish.resolve(); }
  await a.close();
  await missing(f.mirror('first'));
  await missing(f.cache('first'));
  assert.equal(await readFile(join(f.mirror('second'), 'demo', 'SKILL.md'), 'utf8'), 'fixture skill');
  await b.close();
});

test('a failed reap keeps the lease and its files; a later confirmed exit releases them', async t => {
  const f = await fixture(t, { beforeClose() { throw Object.assign(new Error('still running'), { code: 'CLOSE_TIMEOUT' }); } });
  const active = await f.open('unreaped');
  await age(f.state('unreaped'));
  await assert.rejects(active.close(), { code: 'CLOSE_TIMEOUT' });
  const other = f.nextRuntime();
  await other.collectGarbage();
  assert.ok((await lstat(f.mirror('unreaped'))).isDirectory());
  await f.launches[0].onExit();
  await missing(f.mirror('unreaped'));
});

test('cold GC removes only owned mirrors and local cache entries without following Windows junctions', async t => {
  const f = await fixture(t);
  const outside = join(f.root, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, '.dsh-skill-mirror'), '');
  await writeFile(join(outside, 'keep'), 'outside');
  for (const id of ['legacy', 'unowned', 'aliased', 'fresh']) {
    const skills = f.mirror(id), config = join(skills, '..', '..', 'config'), modern = join(config, 'skills');
    await Promise.all([join(skills, '..'), config, join(f.cache(id), '..')].map(path => mkdir(path, { recursive: true })));
    if (id === 'legacy') {
      await mkdir(modern);
      await writeFile(join(modern, '.dsh-skill-mirror'), '');
      await symlink(modern, skills, 'junction');
      await mkdir(f.cache(id));
      await symlink(outside, join(f.cache(id), 'nested-link'), 'junction');
    } else if (id === 'aliased') {
      await symlink(outside, skills, 'junction');
      await symlink(outside, f.cache(id), 'junction');
    } else {
      await mkdir(skills);
      await writeFile(join(skills, id === 'fresh' ? '.dsh-skill-mirror' : 'manual.md'), '');
    }
    for (const name of ['binding.json', 'dsh-history-archive.md', 'home/.gemini/config/conversations', 'home/.gemini/config/brain']) {
      await writeFile(join(f.state(id), name), name);
    }
    if (id !== 'fresh') {
      await age(join(f.state(id), 'binding.json'));
      await age(join(f.state(id), 'dsh-history-archive.md'));
      await age(f.state(id));
    }
  }
  await f.runtime.collectGarbage();
  const legacy = f.state('legacy');
  await missing(f.mirror('legacy'));
  await missing(join(legacy, 'home', '.gemini', 'config', 'skills'));
  await missing(f.cache('legacy'));
  await missing(f.cache('aliased'));
  assert.ok((await lstat(f.mirror('aliased'))).isSymbolicLink());
  assert.equal(await readFile(join(outside, 'keep'), 'utf8'), 'outside');
  assert.ok((await lstat(join(f.mirror('unowned'), 'manual.md'))).isFile());
  assert.ok((await lstat(join(f.mirror('fresh'), '.dsh-skill-mirror'))).isFile());
  for (const name of ['binding.json', 'dsh-history-archive.md', 'home/.gemini/config/conversations', 'home/.gemini/config/brain']) {
    assert.equal(await readFile(join(legacy, name), 'utf8'), name);
  }
});

test('only positively classified cold orphans are deleted; incomplete Host results skip whole roots', async t => {
  const f = await fixture(t);
  const namespace = await f.runtime.mcpNamespace('durable', 1);
  const shared = join(f.dataDir, '_shared');
  await age(join(shared, 'mcp-namespace-key'));
  await age(shared);
  const ids = ['durable', 'live', 'scheduled', 'legacy-owner', 'unclassified', 'gone', 'young'];
  for (const id of ids) {
    await (await f.open(id)).close();
    await writeFile(join(f.state(id), 'dsh-history-archive.md'), 'continue here');
    if (id !== 'young') await age(join(f.state(id), '.dsh-session-owner'));
  }
  for (const id of ['legacy-owner', 'unclassified']) {
    await rm(join(f.state(id), '.dsh-session-owner'));
    if (id === 'legacy-owner') {
      await f.runtime.writeBinding(id, { officialId: randomUUID(), cwd: f.root, createdAt: 1, throughTurn: 1 });
      await age(join(f.state(id), 'binding.json'));
    }
    await age(join(f.state(id), 'dsh-history-archive.md'));
    await age(f.state(id));
  }
  const session = (id, live, persisted) => ({ header: { id }, live, persisted });
  const schedule = { catalog: async () => [{ target: { kind: 'new_once', sessionId: 'scheduled' }, involvedSessionIds: [] }] };
  const host = { schedule, sessions: { list: () => [] }, sessionPersistence: { list: async () => [] } };
  await f.runtime.collectGarbage(() => host);
  await f.runtime.collectGarbage(() => ({ ...host, sessionQuery: { async listSessions() { throw new Error('backend unavailable'); } } }));
  await f.runtime.collectGarbage(() => ({ ...host, sessionQuery: { listSessions: async () => [{ id: 'unknown-contract' }] } }));
  for (const id of ids) assert.ok((await lstat(f.state(id))).isDirectory());
  await f.runtime.collectGarbage(() => ({ ...host, sessionQuery: { listSessions: async () => [session('durable', false, true), session('live', true, false)] } }));
  for (const id of ['gone', 'legacy-owner']) await missing(f.state(id));
  assert.equal(await f.nextRuntime().mcpNamespace('durable', 1), namespace, 'session close and orphan GC preserve the persisted namespace key');
  for (const id of ['durable', 'live', 'scheduled', 'unclassified', 'young']) {
    assert.equal(await readFile(join(f.state(id), 'dsh-history-archive.md'), 'utf8'), 'continue here');
  }
});

test('cold GC reclaims finished subagents and archived roots while preserving live, young, scheduled, incomplete, and unarchived sessions', async t => {
  const f = await fixture(t);
  const ids = [
    'sub-cold', 'sub-legacy-cold', 'sub-live', 'sub-young', 'sub-scheduled',
    'sub-missing-live', 'sub-unpersisted',
    'root-archived', 'root-unarchived-mid-gc', 'root-active',
  ];
  for (const id of ids) {
    await (await f.open(id)).close();
    await writeFile(join(f.state(id), 'scratch', 'stale.tmp'), 'temp');
    await writeFile(join(f.state(id), 'dsh-history-archive.md'), id);
    if (id !== 'sub-young') await age(join(f.state(id), '.dsh-session-owner'));
  }
  // Legacy subagent without .dsh-session-owner but with valid binding.json and scratch files
  await rm(join(f.state('sub-legacy-cold'), '.dsh-session-owner'));
  await f.runtime.writeBinding('sub-legacy-cold', { officialId: randomUUID(), cwd: f.root, createdAt: 1, throughTurn: 1 });
  await age(join(f.state('sub-legacy-cold'), 'binding.json'));
  await age(join(f.state('sub-legacy-cold'), 'dsh-history-archive.md'));
  await age(f.state('sub-legacy-cold'));

  // Unclassified 64-hex dir (no owner, no valid binding) & owner-mismatched dir must keep their scratch and pnpm-cache untouched
  const unclassified = f.state('unclassified-cold');
  const mismatched = f.state('owner-mismatch');
  await mkdir(join(unclassified, 'scratch'), { recursive: true });
  await mkdir(join(unclassified, 'local', 'pnpm-cache'), { recursive: true });
  await writeFile(join(unclassified, 'scratch', 'keep.tmp'), 'unclassified-data');
  await writeFile(join(unclassified, 'local', 'pnpm-cache', 'keep.tgz'), 'unclassified-pnpm');
  await age(unclassified);
  await mkdir(join(mismatched, 'scratch'), { recursive: true });
  await writeFile(join(mismatched, '.dsh-session-owner'), JSON.stringify('someone-else') + '\n');
  await writeFile(join(mismatched, 'scratch', 'keep.tmp'), 'mismatched-data');
  await age(join(mismatched, '.dsh-session-owner'));

  const archived = ['root-archived', 'root-unarchived-mid-gc'];
  const workspaceRegistry = { get archivedSessionIds() { return archived; } };
  let unarchivedTriggered = false;
  const host = {
    schedule: { catalog: async () => [{ target: { kind: 'session', sessionId: 'sub-scheduled' }, involvedSessionIds: [] }] },
    sessions: { list: () => {
      // Simulate user unarchiving root-unarchived-mid-gc after snapshot before delete
      if (!unarchivedTriggered) {
        unarchivedTriggered = true;
        archived.splice(archived.indexOf('root-unarchived-mid-gc'), 1);
      }
      return [];
    } },
    sessionPersistence: { list: async () => [] },
    workspaceRegistry,
    sessionQuery: {
      listSessions: async () => [
        { header: { id: 'sub-cold', origin: 'subagent' }, live: false, persisted: true },
        { header: { id: 'sub-legacy-cold', origin: 'subagent' }, live: false, persisted: true },
        { header: { id: 'sub-live', origin: 'subagent' }, live: true, persisted: true },
        { header: { id: 'sub-young', origin: 'subagent' }, live: false, persisted: true },
        { header: { id: 'sub-scheduled', origin: 'subagent' }, live: false, persisted: true },
        { header: { id: 'sub-missing-live', origin: 'subagent' }, persisted: true },
        { header: { id: 'sub-unpersisted', origin: 'subagent' }, live: false, persisted: false },
        { header: { id: 'root-archived' }, live: false, persisted: true },
        { header: { id: 'root-unarchived-mid-gc' }, live: false, persisted: true },
        { header: { id: 'root-active' }, live: false, persisted: true },
      ],
    },
  };
  await f.runtime.collectGarbage(() => host);
  for (const id of ['sub-cold', 'sub-legacy-cold', 'root-archived']) await missing(f.state(id));
  for (const id of ['sub-live', 'sub-young', 'sub-scheduled', 'sub-missing-live', 'sub-unpersisted', 'root-unarchived-mid-gc', 'root-active']) {
    assert.equal(await readFile(join(f.state(id), 'dsh-history-archive.md'), 'utf8'), id);
  }
  assert.equal(await readFile(join(unclassified, 'scratch', 'keep.tmp'), 'utf8'), 'unclassified-data');
  assert.equal(await readFile(join(unclassified, 'local', 'pnpm-cache', 'keep.tgz'), 'utf8'), 'unclassified-pnpm');
  assert.equal(await readFile(join(mismatched, 'scratch', 'keep.tmp'), 'utf8'), 'mismatched-data');
});

test('cold GC prunes per-session scratch, pnpm-cache, stale mcp dirs, old logs, and obsolete conversations safely', async t => {
  const f = await fixture(t);
  const id = 'active-root';
  await (await f.open(id)).close();
  const dir = f.state(id);
  const settings = join(dir, 'home', '.gemini', 'antigravity-cli');
  const outside = join(f.root, 'outside-target');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'sentinel.txt'), 'safe');

  // Binding points to keepUuid; also test fresh-media preservation and fresh-reset protection
  const keepUuid = randomUUID();
  const oldUuid = randomUUID();
  const freshMediaUuid = randomUUID();
  const freshUuid = randomUUID();
  await f.runtime.writeBinding(id, { officialId: keepUuid, cwd: f.root, createdAt: 1, throughTurn: 1 });

  // Populate scratch (regular file, subdir, and junction to outside), local/pnpm-cache
  await mkdir(join(dir, 'scratch', 'nested'), { recursive: true });
  await writeFile(join(dir, 'scratch', 'nested', 'blob.tmp'), 'junk');
  await writeFile(join(dir, 'scratch', 'top.tmp'), 'junk');
  await symlink(outside, join(dir, 'scratch', 'link-out'), 'junction');
  await mkdir(join(dir, 'local', 'pnpm-cache'), { recursive: true });
  await writeFile(join(dir, 'local', 'pnpm-cache', 'pkg.tgz'), 'cache');

  // Populate mcp/dsh* dirs: newest kept, old removed, non-dsh kept
  const mcpDir = join(settings, 'mcp');
  const oldMcp = join(mcpDir, 'dsh' + 'a'.repeat(24));
  const newMcp = join(mcpDir, 'dsh' + 'b'.repeat(24));
  const customMcp = join(mcpDir, 'custom-server');
  await Promise.all([oldMcp, newMcp, customMcp].map(p => mkdir(p, { recursive: true })));
  await writeFile(join(oldMcp, 'tool.json'), '{}');
  await writeFile(join(newMcp, 'tool.json'), '{}');
  await writeFile(join(customMcp, 'tool.json'), '{}');
  await age(oldMcp);

  // Populate conversations and brain
  const convDir = join(settings, 'conversations');
  const brainDir = join(settings, 'brain');
  await Promise.all([
    convDir, join(brainDir, keepUuid), join(brainDir, oldUuid),
    join(brainDir, freshMediaUuid, '.user_uploaded'), join(brainDir, freshUuid),
  ].map(p => mkdir(p, { recursive: true })));
  for (const uuid of [keepUuid, oldUuid, freshMediaUuid, freshUuid]) {
    await writeFile(join(convDir, `${uuid}.pb`), uuid);
    await writeFile(join(brainDir, uuid, 'note.md'), uuid);
  }
  await writeFile(join(brainDir, freshMediaUuid, '.user_uploaded', 'recent.png'), 'png');
  // Age oldUuid and freshMediaUuid directories (including .user_uploaded) + pb, keeping ONLY recent.png fresh!
  await age(join(convDir, `${oldUuid}.pb`));
  await age(join(brainDir, oldUuid, 'note.md'));
  await age(join(brainDir, oldUuid));
  await age(join(convDir, `${freshMediaUuid}.pb`));
  await age(join(brainDir, freshMediaUuid, 'note.md'));
  await age(join(brainDir, freshMediaUuid, '.user_uploaded'));
  await age(join(brainDir, freshMediaUuid));

  // Phase 1: keepUuid was just created (fresh binding switch) -> oldUuid MUST NOT be pruned yet!
  await age(join(dir, '.dsh-session-owner'));
  await f.runtime.collectGarbage();
  assert.ok((await lstat(join(convDir, `${oldUuid}.pb`))).isFile(), 'fresh binding switch protects prior pb');
  assert.ok((await lstat(join(brainDir, oldUuid))).isDirectory(), 'fresh binding switch protects prior brain');

  // Phase 2: once keepUuid itself is >24h old, oldUuid is pruned while freshMediaUuid (both pb and brain) & freshUuid survive
  await age(join(convDir, `${keepUuid}.pb`));
  await age(join(brainDir, keepUuid));

  // Populate 12 log files: 10 newest kept, 2 aged > 8d removed
  const logDir = join(settings, 'log');
  await mkdir(logDir, { recursive: true });
  const ancient = new Date(Date.now() - 8 * 24 * 3600_000);
  for (let i = 0; i < 12; i++) {
    const file = join(logDir, `cli-${String(i).padStart(2, '0')}.log`);
    await writeFile(file, `log-${i}`);
    if (i < 2) await utimes(file, ancient, ancient);
  }

  await age(join(dir, '.dsh-session-owner'));
  await f.runtime.collectGarbage();

  // Verify scratch cleaned without harming junction target, pnpm-cache removed
  assert.ok((await lstat(join(dir, 'scratch'))).isDirectory());
  await missing(join(dir, 'scratch', 'top.tmp'));
  await missing(join(dir, 'scratch', 'nested'));
  await missing(join(dir, 'scratch', 'link-out'));
  assert.equal(await readFile(join(outside, 'sentinel.txt'), 'utf8'), 'safe');
  await missing(join(dir, 'local', 'pnpm-cache'));

  // Verify mcp dirs
  await missing(oldMcp);
  assert.ok((await lstat(newMcp)).isDirectory());
  assert.ok((await lstat(customMcp)).isDirectory());

  // Verify conversations and brain
  await missing(join(convDir, `${oldUuid}.pb`));
  await missing(join(brainDir, oldUuid));
  assert.ok((await lstat(join(convDir, `${keepUuid}.pb`))).isFile());
  assert.ok((await lstat(join(brainDir, keepUuid))).isDirectory());
  assert.ok((await lstat(join(convDir, `${freshMediaUuid}.pb`))).isFile(), 'recent nested media preserves paired pb');
  assert.ok((await lstat(join(brainDir, freshMediaUuid, '.user_uploaded', 'recent.png'))).isFile());
  assert.ok((await lstat(join(convDir, `${freshUuid}.pb`))).isFile());
  assert.ok((await lstat(join(brainDir, freshUuid))).isDirectory());

  // Verify logs
  await missing(join(logDir, 'cli-00.log'));
  await missing(join(logDir, 'cli-01.log'));
  assert.ok((await lstat(join(logDir, 'cli-11.log'))).isFile());
});

test('cold GC rotates _shared/npm-cache over budget only when no session, catalog, or ephemeral lease is active, and recovers stale pending locks', async t => {
  const f = await fixture(t, { gc: { sharedCacheMaxBytes: 64, sharedCacheMaxAgeMs: 7 * 24 * 3600_000 } });
  const shared = join(f.dataDir, '_shared');
  const npmCache = join(shared, 'npm-cache');
  const leftover = join(shared, `.npm-cache-gc-${randomUUID()}`);
  const stalePending = join(shared, 'leases', '.pending-stale123');
  await mkdir(join(npmCache, '_cacache'), { recursive: true });
  await mkdir(leftover, { recursive: true });
  await mkdir(stalePending, { recursive: true });
  await writeFile(join(npmCache, '_cacache', 'blob'), 'x'.repeat(128));
  await writeFile(join(leftover, 'old'), 'leftover');
  await age(stalePending);

  // While a catalog session (no id) is open, npm-cache MUST NOT rotate (leftover still swept)
  const catalog = await f.runtime.open(signal);
  await f.runtime.collectGarbage();
  await missing(leftover);
  assert.ok((await lstat(join(npmCache, '_cacache', 'blob'))).isFile());
  await catalog.close();

  // While an ephemeral session is open, npm-cache MUST NOT rotate
  const ephemeral = await f.runtime.open(signal, { ephemeral: true, cwd: f.root });
  await f.runtime.collectGarbage();
  assert.ok((await lstat(join(npmCache, '_cacache', 'blob'))).isFile());
  await ephemeral.close();

  // While a persistent session is open, npm-cache MUST NOT rotate
  const active = await f.open('busy-session');
  await f.runtime.collectGarbage();
  assert.ok((await lstat(join(npmCache, '_cacache', 'blob'))).isFile());
  await active.close();

  // Once all leases close, stale .pending-* lock is recovered and npm-cache over budget is rotated and deleted
  await f.runtime.collectGarbage();
  await missing(stalePending);
  await missing(npmCache);

  // An active _shared-npm-cache maintenance lock must reject concurrent open rather than silently proceeding
  const sharedLock = join(shared, 'leases', '_shared-npm-cache');
  await mkdir(sharedLock, { recursive: true });
  await writeFile(join(sharedLock, `${randomUUID()}.json`), JSON.stringify({ host: process.pid, child: process.pid }));
  await assert.rejects(f.runtime.open(signal), { code: 'session-in-use' });
  await rm(sharedLock, { recursive: true, force: true });
});
