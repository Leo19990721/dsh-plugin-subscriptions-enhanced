// Opt-in real Windows ACP + npm acceptance. Uses the installed CLI's existing
// sign-in without copying credentials; all writable test inputs live in Temp.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { AgyAcpClient } from '../src/agy-acp-client.js';
import { verifiedAgyExecutable } from '../src/agy-launch.js';
import { createLocalAgy } from '../src/agy-local-runtime.js';

const [agy, npm, ...rest] = process.argv.slice(2);
assert.ok(process.platform === 'win32' && agy && npm && !rest.length, 'Pass paths to official agy.exe and npm/bin/npm-cli.js on Windows');
const executable = await verifiedAgyExecutable(resolve(agy)), npmCli = await realpath(resolve(npm));
const npxCli = await realpath(join(dirname(npmCli), 'npx-cli.js'));
const parent = await realpath(tmpdir()), temp = await mkdtemp(join(parent, 'dsh-agy-storage-smoke-'));
const dataDir = join(temp, 'agy'), dshHome = join(temp, 'dsh-home');
const cache = join(dataDir, '_shared', 'npm-cache');
const skillName = 'dsh-storage-fixture';
const missing = path => assert.rejects(lstat(path), { code: 'ENOENT' });
const run = promisify(execFile);
const fakeLegacyCache = env => join(env.LOCALAPPDATA, 'npm-cache');
const state = env => dirname(env.HOME);
const skills = env => join(env.HOME, '.gemini', 'config', 'skills');
const launched = [], clients = [];
const runtime = createLocalAgy({ dataDir, executable }, {
  parentEnv: { ...process.env, DSH_HOME: dshHome, DSH_AGENTS_HOME: dshHome },
  logger: { warn: text => console.error(text) },
  makeTransport(options) {
    launched.push(options.env);
    const client = new AgyAcpClient(options);
    clients.push(client);
    return client;
  },
});
const signal = AbortSignal.timeout(300_000);

async function fixtureSkill(base, token) {
  const dir = join(base, skillName);
  await mkdir(join(dir, 'references'), { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), `---\nname: ${skillName}\ndescription: Read an isolated smoke-test token when requested.\n---\nRead references/token.txt relative to this skill. Return the token verbatim; do not guess. Do not change any files.`);
  await writeFile(join(dir, 'references', 'token.txt'), token);
}
async function prompt(session, text, expected) {
  await session.prepare({ model: session.options.model.currentValue }, signal);
  let output = '';
  const turn = await session.runTurn([{ type: 'text', text }], { signal, onDelta: value => { output += value; } });
  assert.equal(turn.status, 'completed');
  for (const value of expected) assert.ok(output.includes(value), 'The official model did not return the requested fixture value');
}
async function runCli(cli, env, cwd, ...args) {
  const { stdout } = await run(process.execPath, [cli, ...args], { cwd, env, windowsHide: true, signal,
    timeout: 30_000, maxBuffer: 1024 * 1024 });
  return stdout.trim();
}

try {
  const workspaceA = join(temp, 'work-a'), workspaceB = join(temp, 'work-b');
  await mkdir(workspaceA);
  const globalToken = `GLOBAL-${randomUUID()}`, localToken = `WORKSPACE-${randomUUID()}`, prior = `RECALL-${randomUUID()}`;
  await fixtureSkill(join(dshHome, 'skills'), globalToken);
  await fixtureSkill(join(workspaceB, '.dsh', 'skills'), localToken);
  const first = await runtime.open(signal, { id: 'smoke-first', cwd: workspaceA, mode: 'full' });
  const second = await runtime.open(signal, { id: 'smoke-second', cwd: workspaceB, mode: 'full' });
  const [a, b] = launched;
  assert.notEqual(first.id, second.id);
  const request = `Use the ${skillName} skill to read its relative references/token.txt. Return the exact token.`;
  await prompt(first, `${request} Also remember this literal for the next turn: ${prior}.`, [globalToken]);
  await prompt(second, request, [localToken]);
  console.log('ACP: two official sessions created; global and workspace-overridden relative skill resources read.');

  const pkg = join(temp, 'npm-fixture'), bin = 'dsh-storage-smoke-fixture';
  await mkdir(pkg);
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: bin, version: '1.0.0', private: true, bin: './cli.cjs' }));
  await writeFile(join(pkg, 'cli.cjs'), '#!/usr/bin/env node\nconsole.log("offline cache fixture");\n');
  const tar = join(pkg, await runCli(npmCli, a, pkg, 'pack', '--offline', '--ignore-scripts', '--quiet'));
  const keys = (env, cwd) => runCli(npmCli, env, cwd, 'cache', 'ls').then(output => output.split(/\r?\n/u).sort());
  const install = (env, cwd) => runCli(npxCli, env, cwd, '--offline', '--yes', `--package=${tar}`, '--', bin);
  for (const [env, cwd] of [[a, workspaceA], [b, workspaceB]]) {
    assert.deepEqual(Object.keys(env).filter(key => key.toLowerCase() === 'npm_config_cache'), ['npm_config_cache']);
    assert.equal(env.npm_config_cache, cache);
    assert.equal(await runCli(npmCli, env, cwd, 'config', 'get', 'cache'), cache);
  }
  await runCli(npmCli, a, workspaceA, 'cache', 'add', '--offline', tar);
  const cached = await keys(a, workspaceA);
  assert.ok(cached.some(value => value.includes(basename(tar))));
  assert.deepEqual(await keys(b, workspaceB), cached, 'the second npm sees the first npm cache before writing');
  assert.equal(await install(a, workspaceA), 'offline cache fixture');
  const installed = join(cache, '_npx');
  const installDirs = await readdir(installed);
  assert.equal(installDirs.length, 1);
  assert.equal(await install(b, workspaceB), 'offline cache fixture');
  assert.deepEqual(await readdir(installed), installDirs);
  assert.ok((await lstat(join(cache, '_cacache', 'content-v2'))).isDirectory());
  for (const env of [a, b]) await missing(fakeLegacyCache(env));
  console.log('npm/npx: two launch environments reused one tarball cache and one npx install, with no per-session cache.');

  const binding = { officialId: first.id, createdAt: Date.now(), cwd: workspaceA, throughTurn: 1 };
  const archive = runtime.historyArchivePath('smoke-first');
  await runtime.writeBinding('smoke-first', binding);
  await writeFile(archive, 'isolated handoff');
  // This simulates only old reconstructible storage; the conversations below
  // are the actual output of the official CLI, not staged fixtures.
  for (const env of [a, b]) await mkdir(fakeLegacyCache(env));
  const old = new Date(Date.now() - 48 * 3600_000);
  for (const env of [a, b]) await utimes(join(state(env), '.dsh-session-owner'), old, old);
  await runtime.collectGarbage();
  for (const env of [a, b]) {
    assert.ok((await lstat(fakeLegacyCache(env))).isDirectory());
    assert.ok((await lstat(skills(env))).isDirectory());
  }
  const gemini = join(a.HOME, '.gemini');
  const official = [];
  for (const dir of [gemini, join(gemini, 'antigravity-cli'), join(gemini, 'config')]) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && ['conversations', 'brain'].includes(entry.name)) {
        const path = join(dir, entry.name);
        // SQLite checkpoints its WAL and drops the transient shared-memory file on close.
        const entries = (await readdir(path)).filter(name => !/\.db-(?:shm|wal)$/u.test(name));
        if (entries.length) official.push({ path, entries });
      }
    }
  }
  assert.ok(official.length, 'The official CLI wrote session data');
  await first.close();
  await missing(fakeLegacyCache(a));
  await missing(skills(a));
  assert.deepEqual(await runtime.readBinding('smoke-first'), binding);
  assert.equal(await readFile(archive, 'utf8'), 'isolated handoff');
  for (const { path, entries } of official) for (const name of entries) assert.ok(await lstat(join(path, name)));
  assert.ok((await lstat(skills(b))).isDirectory());
  console.log('GC: a sweep skipped two active leases; close removed only the first mirror and old cache, preserving official state and continuation files.');

  // Recreate a pre-upgrade cache in the now-cold root to exercise periodic cleanup separately from close.
  await mkdir(fakeLegacyCache(a));
  await utimes(join(state(a), '.dsh-session-owner'), old, old);
  await runtime.collectGarbage();
  await missing(fakeLegacyCache(a));
  assert.ok((await lstat(fakeLegacyCache(b))).isDirectory());
  const reopened = await runtime.open(signal, { id: 'smoke-first', cwd: workspaceA, mode: 'full', officialId: binding.officialId });
  assert.equal(reopened.id, binding.officialId);
  await prompt(reopened, `${request} On a separate line also repeat the literal recall identifier I asked you to remember in the preceding user message.`, [globalToken, prior]);
  await reopened.close();
  await second.close();
  await missing(skills(b));
  await missing(fakeLegacyCache(b));
  assert.ok((await lstat(cache)).isDirectory());
  console.log('Resume: the same official ID recalled the first turn and read the rebuilt skill.');
} finally {
  await runtime.dispose();
  // Leave only this isolated Temp directory if the direct child did not exit.
  await Promise.all(clients.map(client => client.close()));
  assert.equal(dirname(temp), parent);
  assert.match(basename(temp), /^dsh-agy-storage-smoke-[A-Za-z0-9]+$/u);
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  console.log('Temp data removed.');
}
