import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include';
import * as compatibility from '../src/retired-preset.js';
import { createTurnHost, ORDINARY_SELECTION } from './fixtures/agy-turn-host.mjs';

const options = { releasedReader: true, desktopRequests: true };
const retired = 'writing';
const gemini = { provider: 'antigravity', model: 'gemini-3-flash' };

test('retired preset resumes by header or latest selection without changing history, model or roster', async t => {
  const seed = await createTurnHost(t, options);
  const remove = await seed.ctx.agentPresets.register({ id: retired, plugins: [] });
  const rows = [];
  for (const [start, selected] of [[retired], ['fixture', retired], [retired, 'fixture']]) {
    const id = await seed.create({ agentPreset: start });
    if (selected) await seed.ctx.agentPresets.select(seed.agent(id), selected);
    assert.equal((await seed.prompt(id, 'Synthetic earlier turn')).ok, true);
    await seed.idle(id);
    assert.deepEqual(seed.events(id).findLast(e => e.type === 'turn/end').data.reason, { kind: 'completed' });
    // Save the route even though this isolated Host has no Google adapter.
    seed.agent(id).model.select(gemini);
    rows.push({ id, start, selected });
  }
  await remove();
  await seed.dispose();

  const h = await createTurnHost(t, { ...options, root: seed.root });
  const presets = h.ctx.agentPresets;
  const off = await presets.register({ id: 'minimal', plugins: [] });
  const fiber = h.ctx.plugin(compatibility);
  await fiber.await();
  assert.equal(fiber.state, 2);
  assert.deepEqual((await presets.list()).map(row => row.id), ['fixture', 'minimal']);
  const rejected = await h.post('session', 'create', { request: { workspaceId: h.workspace.id, agentPreset: retired } });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'agent-preset/not-found');
  assert.equal(presets.defaultId, 'fixture');
  for (const { id, start, selected } of rows) {
    const expected = selected === 'fixture' ? 'fixture' : 'minimal';
    const reader = await h.ctx.sessionPersistence.open(id, 'read');
    let events;
    try { ({ events } = await reader.read()); } finally { await reader.close(); }
    const { agent, error } = await h.ctx.sessionController.resolveAgent(id);
    assert.ok(agent, error?.message);
    assert.equal(presets.composedPreset(agent.ctx), expected);
    assert.equal(h.ctx.sessionProjections.getProjections(agent.session).values.agentPreset, expected);
    assert.equal(agent.session.header.agentPreset, start);
    assert.equal(presets.presetForSession(agent.session), selected ?? start);
    assert.deepEqual(h.events(id).slice(0, events.length), events);
    assert.ok(h.events(id).slice(events.length).every(row => row.type === 'session/end-seed'));
    assert.deepEqual(agent.model.current(), gemini);
    assert.equal((await h.select(id, ORDINARY_SELECTION)).ok, true);
    assert.equal((await h.prompt(id, 'Synthetic continuation')).ok, true);
    await h.idle(id);
    assert.deepEqual(h.events(id).findLast(e => e.type === 'turn/end').data.reason, { kind: 'completed' });
    assert.equal(h.events(id).filter(e => e.type === 'agent-preset/selected').length, selected ? 1 : 0);
  }
  await fiber.dispose();
  assert.equal(h.ctx.sessionProjections.getProjections(h.agent(rows[0].id).session).values.agentPreset, retired);
  await off();
});

test('a stale default uses safe Minimal only until the user picks another preset or the old ID is owned again', async t => {
  const h = await createTurnHost(t, options);
  const presets = h.ctx.agentPresets;
  const config = presets.config;
  config.default = retired;
  const fiber = h.ctx.plugin(compatibility);
  await fiber.await();
  assert.equal(fiber.state, 2);
  assert.equal(presets.defaultId, retired, 'missing Minimal must not grant Standard access');
  const unregister = await presets.register({ id: 'minimal', plugins: [] });
  assert.equal(presets.defaultId, 'minimal');
  assert.equal(config.default, retired);
  const id = await h.create();
  assert.equal(presets.composedPreset(h.agent(id).ctx), 'minimal');
  const restore = await presets.register({ id: retired, plugins: [] });
  assert.equal(presets.defaultId, retired);
  assert.equal(h.ctx.sessionProjections.viewCells.get('agentPreset').def.wire.view(retired), retired);
  await restore();
  config.default = 'fixture';
  assert.equal(presets.defaultId, 'fixture');
  config.default = retired;
  await unregister();
  for (const config of [{ read: true }, { read: false, write: false, edit: false, applyPatch: true }]) {
    const widened = await presets.register({ id: 'minimal', plugins: [{ id: 'extra', name: '@deepseek-ai/dsh-tool-fs', config }] });
    assert.equal(presets.defaultId, retired);
    assert.equal(h.ctx.sessionProjections.viewCells.get('agentPreset').def.wire.view(retired), retired);
    await widened();
  }
  const extra = await presets.register({ id: 'minimal', plugins: [{ id: 'shell', name: '@deepseek-ai/dsh-tool-bash' }] });
  assert.equal(presets.defaultId, retired);
  await extra();
  const yaml = await readFile(join(process.env.DSH_INSTALL_DIR, '../dsh-web-app/presets/minimal.patch.yml'), 'utf8');
  const minimal = parseEntryYaml(yaml)[0].insert[0].config;
  const remove = await presets.register(minimal);
  assert.equal(presets.defaultId, 'minimal', 'stock Minimal retains the old capabilities');
  await remove();
  const group = minimal.plugins.find(row => row.id === 'compaction');
  const engine = group.config.find(row => row.id === 'compaction-basic');
  const backend = '@local/dsh-harness-compaction/backend';
  assert.equal(engine.name, '@deepseek-ai/dsh-compaction-basic');
  engine.name = backend;
  const view = h.ctx.sessionProjections.viewCells.get('agentPreset').def.wire.view;
  for (const [plugins, expected] of [
    [minimal.plugins, 'minimal'],
    [[engine], retired],
    [[{ ...group, isolate: {} }], retired],
    [[{ ...group, id: 'other' }], retired],
    [[{ ...group, config: [{ ...engine, id: 'other' }] }], retired],
    [[{ ...group, config: [{ ...engine, name: '@unknown/compaction/backend' }] }], retired],
  ]) {
    const off = await presets.register({ id: 'minimal', plugins });
    assert.equal(presets.defaultId, expected);
    assert.equal(view(retired), expected);
    await off();
  }
  await fiber.dispose();
  assert.equal(presets.defaultId, retired);
});

test('overlapping plugin revisions share only this Host’s view and restore both hooks on final disposal', async t => {
  const h = await createTurnHost(t, options);
  const other = await createTurnHost(t, options);
  const foreign = other.ctx.sessionProjections.viewCells.get('agentPreset');
  const cell = h.ctx.sessionProjections.viewCells.get('agentPreset');
  const original = cell.def;
  const otherOriginal = foreign.def;
  const presets = h.ctx.agentPresets;
  presets.config.default = retired;
  const unregister = await presets.register({ id: 'minimal', plugins: [] });
  const savedKeys = Reflect.ownKeys(presets);
  for (const reverse of [false, true]) {
    const first = h.ctx.plugin(compatibility);
    await first.await();
    const second = h.ctx.plugin({ ...compatibility, name: 'another-revision' });
    await second.await();
    assert.equal(first.state, 2);
    assert.equal(second.state, 2);
    const [release, last] = reverse ? [second, first] : [first, second];
    await release.dispose();
    assert.equal(cell.def.wire.view(retired), 'minimal');
    assert.equal(presets.defaultId, 'minimal');
    assert.equal(original.wire.view(retired), retired);
    assert.equal(foreign.def, otherOriginal);
    assert.equal(foreign.def.wire.view(retired), retired);
    await last.dispose();
    assert.equal(cell.def, original);
    assert.equal(presets.defaultId, retired);
    assert.deepEqual(Reflect.ownKeys(presets), savedKeys);
  }
  await unregister();
});
