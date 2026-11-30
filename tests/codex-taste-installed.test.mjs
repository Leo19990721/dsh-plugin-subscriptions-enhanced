import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { Loader } from '@deepseek-ai/cordis-plugin-loader';
import { AgentRegistry, assembleContextFor } from '@deepseek-ai/dsh-agent';
import { AgentLoop } from '@deepseek-ai/dsh-agent-loop';
import { createUserMessage, LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm';
import { SessionId, SessionStore } from '@deepseek-ai/dsh-session';
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection';
import { assertV4RowAdmission } from '@deepseek-ai/dsh-session-format-v3-to-v4';
import { SystemPrompt, renderPrompt } from '@deepseek-ai/dsh-system-prompt';
import { ToolsService } from '@deepseek-ai/dsh-tools';
import * as NativeTools from '@deepseek-ai/dsh-tool-executor-native';
import { Config, name } from '../lib/index.js';
import { name as producerName } from '../lib/codex-taste-host.js';
import texts from '../lib/codex-taste-texts.json' with { type: 'json' };

const rowId = 'llm-subscriptions-enhanced';
const sectionName = 'subscriptions-enhanced:codex-taste';
const sourceKind = 'plugin:dsh-subscriptions-enhanced';
const sol = { provider: 'codex', model: 'gpt-6.2-sol' };
const astra = { provider: 'codex', model: 'gpt-6.2-astra' };
const publicGpt = { provider: 'openai', model: 'gpt-5.4' };
const skipped = [
  { provider: 'antigravity', model: 'gemini-3-flash' },
  { provider: 'antigravity', model: 'claude-opus-5-5' },
  { provider: 'claude', model: 'claude-sonnet-5' },
  { provider: 'deepseek', model: 'deepseek-v4' },
  { provider: 'grok', model: 'grok-4' },
  { provider: 'gemini', model: 'gemini-3-flash' },
  { provider: 'openai', model: 'text-embedding-3-small' },
];
const text = value => ({ type: 'text', text: value });
const textOf = message => message.content.filter(b => b.type === 'text').map(b => b.text).join('');
const systemOf = request => request.messages.filter(m => m.role === 'system').map(textOf).join('\n');
const tastings = events => events.filter(e => e.type === 'user/message' && e.data.source.kind === sourceKind);

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-codex-taste-')));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ctx = new Context();
  const requests = [], errors = [], handles = [], fibers = [];
  t.after(async () => {
    try {
      for (const handle of handles.reverse()) await handle.dispose();
      const bundle = ctx.loader?.store[rowId]?.fiber;
      if (bundle?.uid) await bundle.dispose();
      for (const fiber of fibers.reverse()) await fiber.dispose();
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      await rm(home, { recursive: true, force: true });
    }
  });
  async function mount(plugin, config) {
    const fiber = ctx.plugin(plugin, config);
    fibers.push(fiber);
    await fiber.await();
    assert.equal(fiber.state, 2, `${fiber.name} did not activate`);
  }
  class SyntheticAdapter extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model }; }
    async *stream(request) {
      requests.push(request);
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'block-end', index: 0, block: text('synthetic reply') };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  // The fixture runs the released native loop and V4 disk codec, with no real
  // account, web server, provider calls or plugin-manager operation.
  await mount(Loader, { baseUrl: new URL('../package.json', import.meta.url).href });
  await mount(SessionStore);
  await mount(SessionProjectionRegistry);
  await mount(JsonlSessionPersistence, { root: join(home, 'jsonl'), compression: 'none' });
  await mount(AgentRegistry);
  await mount(LlmRuntime);
  await mount(SystemPrompt, { personaPrefix: 'Fixture host persona.' });
  await mount(ToolsService);
  await mount(NativeTools);
  await mount(AgentLoop, { agents: [] });
  await mount({ inject: ['llm'], apply(scope) {
    const adapter = new SyntheticAdapter();
    scope.llm.registerAdapter([...new Set([sol, publicGpt, ...skipped].map(selection => selection.provider))], adapter);
    scope.on('agent/error', ({ error }) => errors.push(error), { global: true });
  } });

  let config = { providers: [], remoteQuotaPort: 0 };
  const mountTaste = async () => {
    await ctx.loader.create({ id: rowId, name, config });
    await ctx.loader.await();
    const bundle = ctx.loader.resolve(rowId).fiber;
    assert.equal(bundle?.state, 2, 'generated bundle activates under the actual package name');
    assert.equal(bundle.runtime.name, producerName);
    return bundle;
  };
  const updateTaste = async codexTaste => {
    config = { ...config, codexTaste };
    await ctx.loader.resolve(rowId).update({ config });
    await ctx.loader.await();
  };
  const newAgent = async (id, selection, parent) => {
    const handle = await ctx.agents.create({ sessionId: SessionId(id), agentOptions: selection,
      ...(parent && { meta: { origin: 'subagent', parentSession: parent.id, delegationDepth: 1 } }) });
    handles.push(handle);
    return handle.agent;
  };
  const assemble = agent => ctx.systemPrompt.assemble(assembleContextFor(agent));
  const checkPrompt = async (agent, expected) => {
    const assembly = await assemble(agent);
    const sections = assembly.sections.filter(section => section.name === sectionName);
    assert.equal(sections.length, 1);
    assert.equal(sections[0].text, expected);
    assert.equal(renderPrompt(assembly), ['You are an AI agent powered by DeepSeek Harness.', 'Fixture host persona.', expected].filter(Boolean).join('\n\n'));
  };
  const turn = async (agent, body, source = { kind: 'user' }) => {
    const count = requests.length;
    const before = agent.session.seq;
    const original = createUserMessage({ source, content: [text(body)] });
    agent.followup(original);
    await agent.whenIdle();
    assert.deepEqual(errors, []);
    const events = agent.session.snapshotEvents().slice(before);
    assert.equal(events.at(-1)?.data.reason.kind, 'completed');
    assert.equal(requests.length, count + 1);
    const request = requests.at(-1);
    assert.equal(request.sessionId, agent.id);
    assert.equal(request.messages.filter(message => message.id === original.id).length, 1);
    return { events, request, original };
  };
  const persisted = async agent => {
    await ctx.sessionPersistence.flush();
    const handle = await ctx.sessionPersistence.open(agent.id, 'read');
    try {
      assert.equal(handle.header.version, 4);
      return (await handle.read()).events;
    } finally { await handle.close(); }
  };
  return { ctx, mountTaste, updateTaste, newAgent, checkPrompt, assemble, turn, persisted };
}

function checkSteer({ events, request, original }, expected) {
  const rows = tastings(events);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.deepEqual(row.data.source, { kind: sourceKind, form: 'instructions' });
  assert.equal(textOf(row.data), expected);
  assert.doesNotThrow(() => assertV4RowAdmission(row));
  const index = request.messages.findIndex(message => message.id === row.data.id);
  assert.ok(index >= 0, 'steer reaches the actual LLM request');
  assert.equal(request.messages[index + 1].id, original.id);
  assert.throws(() => assertV4RowAdmission({ ...row,
    data: { ...row.data, source: { kind: 'plugin', plugin: producerName, form: 'instructions' } },
  }), /producer-owned source kind/);
  return row;
}

test('installed Desktop: the real Host config defaults to enabled and accepts only supported root roles', () => {
  const validate = config => Config['~standard'].validate(config);
  assert.equal(name, producerName);
  assert.equal(validate({}).value.codexTaste.enabled.get(), true);
  assert.equal(validate({}).value.codexTaste.rootRole.get(), 'main');
  assert.equal(validate({ codexTaste: { enabled: false } }).value.codexTaste.enabled.get(), false);
  assert.equal(validate({ codexTaste: { rootRole: 'independent' } }).value.codexTaste.rootRole.get(), 'independent');
  assert.ok(validate({ codexTaste: { enabled: 'true' } }).issues?.length);
  assert.ok(validate({ codexTaste: { rootRole: 'sub' } }).issues?.length);
});

test('installed Desktop: root, native child and OpenAI GPT send V4-admitted steering; excluded routes add zero context', { timeout: 15_000 }, async t => {
  const h = await fixture(t);
  await h.mountTaste();
  const root = await h.newAgent('codex-taste-root', sol);
  const child = await h.newAgent('codex-taste-child', astra, root);
  assert.equal(child.session.header.origin, 'subagent');
  assert.equal(child.session.header.parentSession, root.id);
  for (const [agent, role, steer, source] of [[root, 'main', 'userSteer', { kind: 'user' }],
    [child, 'sub', 'subSteer', { kind: 'coordinator', form: 'relay', senderSessionId: root.id }],
    [await h.newAgent('codex-taste-openai', publicGpt), 'main', 'userSteer', { kind: 'user' }]]) {
    await h.checkPrompt(agent, texts[role]);
    const turn = await h.turn(agent, `${role} synthetic prompt`, source);
    assert.ok(systemOf(turn.request).includes(texts[role].trim()));
    const admitted = checkSteer(turn, texts[steer]);
    assert.ok(tastings(await h.persisted(agent)).some(row => row.data.id === admitted.data.id), 'native V4 encoder and reader round-trip the injected row');
  }
  const relay = await h.turn(root, 'synthetic native child report', { kind: 'subagent-report', form: 'relay', senderSessionId: child.id });
  checkSteer(relay, texts.agentSteer);
  for (const [i, selection] of skipped.entries()) {
    const agent = await h.newAgent(`codex-taste-excluded-${i}`, selection);
    await h.checkPrompt(agent, '');
    const turn = await h.turn(agent, 'ordinary input');
    assert.equal(systemOf(turn.request), 'You are an AI agent powered by DeepSeek Harness.\n\nFixture host persona.');
    assert.equal(tastings(turn.events).length, 0);
    assert.equal(turn.request.messages.some(message => message.source.kind === sourceKind), false);
  }
});

test('installed Desktop: changing model or hot config enables the next step and unloading removes both hooks', { timeout: 15_000 }, async t => {
  const h = await fixture(t);
  const bundle = await h.mountTaste();
  const activeConfig = bundle.effectiveConfig;
  const root = await h.newAgent('codex-taste-switch', sol);
  checkSteer(await h.turn(root, 'before model switch'), texts.userSteer);
  root.model.select(skipped[3]);
  await h.checkPrompt(root, '');
  const skippedTurn = await h.turn(root, 'after switch to DeepSeek');
  assert.equal(tastings(skippedTurn.events).length, 0, 'no new steering enters while off-route');
  assert.equal(systemOf(skippedTurn.request).includes(texts.main.trim()), false);
  root.model.select(astra);
  await h.checkPrompt(root, texts.main);
  checkSteer(await h.turn(root, 'back on Codex'), texts.userSteer);

  await h.updateTaste({ enabled: false });
  assert.equal(h.ctx.loader.resolve(rowId).fiber.effectiveConfig, activeConfig, 'volatile update does not reload the owning bundle');
  await h.checkPrompt(root, '');
  const disabled = await h.newAgent('codex-taste-disabled', sol, root);
  const disabledTurn = await h.turn(disabled, 'disabled child');
  assert.equal(tastings(disabledTurn.events).length, 0);
  assert.ok(!systemOf(disabledTurn.request).includes(texts.sub.trim()));
  await h.updateTaste({ enabled: true, rootRole: 'independent' });
  assert.equal(h.ctx.loader.resolve(rowId).fiber.effectiveConfig, activeConfig);
  await h.checkPrompt(root, texts.independent);
  assert.equal(tastings((await h.turn(root, 'independent root')).events).length, 0);
  await h.checkPrompt(disabled, texts.sub);
  checkSteer(await h.turn(disabled, 'independent root child still steers'), texts.subSteer);

  h.ctx.loader.remove(rowId);
  await bundle.await();
  assert.equal((await h.assemble(root)).sections.some(section => section.name === sectionName), false);
  assert.equal(tastings((await h.turn(root, 'unmounted')).events).length, 0);
  await h.mountTaste();
  await h.updateTaste({});
  await h.checkPrompt(root, texts.main);
  checkSteer(await h.turn(root, 'remounted once'), texts.userSteer);
});
