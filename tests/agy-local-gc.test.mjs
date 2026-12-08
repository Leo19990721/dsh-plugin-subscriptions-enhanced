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

async function fixture(t, { beforeStart, beforeClose } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-gc-')));
  const dataDir = join(root, 'agy'), dshHome = join(root, 'dsh-home');
  const state = id => join(dataDir, createHash('sha256').update(id).digest('hex'));
  const mirror = id => join(state(id), 'home', '.gemini', 'antigravity-cli', 'skills');
  const cache = id => join(state(id), 'local', 'npm-cache');
  const launches = [];
  const options = { parentEnv: { DSH_HOME: dshHome, SystemRoot: process.env.SystemRoot ?? root,
    npm_config_cache: join(root, 'outside-npm-cache'), NPM_CONFIG_CACHE: join(root, 'second-cache') },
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
