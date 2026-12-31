import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { Loader } from '@deepseek-ai/cordis-plugin-loader';
import { AgentRegistry, assembleContextFor } from '@deepseek-ai/dsh-agent';
import { AgentLoop } from '@deepseek-ai/dsh-agent-loop';
import { createUserMessage, LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm';
import * as session from '@deepseek-ai/dsh-session';
const { SessionId } = session;
const modern = !session.SessionStore;
const { SessionStore } = modern ? await import('@deepseek-ai/dsh-session-store') : session;
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection';
import { assertV4RowAdmission } from '@deepseek-ai/dsh-session-format-v3-to-v4';
import { SystemPrompt, renderPrompt } from '@deepseek-ai/dsh-system-prompt';
import { ToolsService } from '@deepseek-ai/dsh-tools';
const NativeTools = modern ? await import('@deepseek-ai/dsh-tool-registry-native') : await import('@deepseek-ai/dsh-tool-executor-native');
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
const systemOf = request => request.messages.filter(m => m.role === 'system')
  .flatMap(m => m.content.filter(block => block.type === 'text').map(block => block.text)).join('\n\n');
const tastings = events => events.filter(e => e.type === 'user/message' && e.data.source.kind === sourceKind);

async function fixture(t, office = false) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-codex-taste-')));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ctx = new Context();
  if (office) await writeFile(join(home, 'office-profile.json'), '{"office":true}');
  ctx.provide('profileContext', { dir: home });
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
  if (modern) await mount((await import('@deepseek-ai/dsh-session-data-persisted')).default);
  await mount(SessionStore);
  await mount(SessionProjectionRegistry);
  await mount(JsonlSessionPersistence, { root: join(home, 'jsonl'), compression: 'none' });
  await mount(AgentRegistry);
  await mount(LlmRuntime);
  await mount(SystemPrompt, { personaPrefix: 'Fixture host persona.' });
  await mount(ToolsService);
  await mount(NativeTools);
  await mount(AgentLoop, modern ? {} : { agents: [] });
  await mount({ inject: ['llm'], apply(scope) {
    const adapter = new SyntheticAdapter();
    scope.llm.registerAdapter([...new Set([sol, publicGpt, ...skipped].map(selection => selection.provider))], adapter);
    scope.on('agent/error', ({ error }) => errors.push(error), { global: true });
  } });

  let config = { providers: [], remoteQuotaPort: 0 };
  const mountTaste = async (codexTaste = { enabled: true }) => {
    config = { providers: [], remoteQuotaPort: 0, ...(codexTaste ? { codexTaste } : {}) };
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
  const resume = async agent => {
    const selection = agent.model.current();
    const index = handles.findIndex(handle => handle.agent === agent);
    await handles.splice(index, 1)[0].dispose();
    const handle = await ctx.agents.resume({ resumeSessionId: agent.id, agentOptions: selection });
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
  const turn = async (agent, body, source = { kind: 'user' }, batch = []) => {
    const count = requests.length;
    const before = agent.session.seq;
    const original = createUserMessage({ source, content: [text(body)] });
    for (const input of batch) agent.inject(input);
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
  return { ctx, mountTaste, updateTaste, newAgent, resume, checkPrompt, assemble, turn, persisted };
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

test('installed Desktop: the real Host config defaults to disabled and accepts only supported root roles', () => {
  const validate = config => Config['~standard'].validate(config);
  assert.equal(name, producerName);
  assert.equal(validate({}).value.codexTaste.enabled.get(), false);
  assert.equal(validate({}).value.codexTaste.rootRole.get(), 'main');
  assert.equal(validate({ codexTaste: { enabled: true } }).value.codexTaste.enabled.get(), true);
  assert.equal(validate({ codexTaste: { enabled: false } }).value.codexTaste.enabled.get(), false);
  assert.equal(validate({ codexTaste: { rootRole: 'independent' } }).value.codexTaste.rootRole.get(), 'independent');
  assert.ok(validate({ codexTaste: { enabled: 'true' } }).issues?.length);
  assert.ok(validate({ codexTaste: { rootRole: 'sub' } }).issues?.length);
});

for (const office of [true, false]) test(`installed Desktop: omitted taste stays off until explicitly enabled (office=${office})`, async t => {
  const h = await fixture(t, office);
  await h.mountTaste(null);
  const root = await h.newAgent('codex-taste-default', sol);
  await h.checkPrompt(root, '');
  await h.updateTaste({ enabled: true });
  await h.checkPrompt(root, texts.main);
});

test('installed Desktop: the mixed batch keeps V4 attribution, child diagnostics and cached history after resume', { timeout: 15_000 }, async t => {
  const h = await fixture(t);
  await h.mountTaste();
  const root = await h.newAgent('codex-taste-root', sol);
  const child = await h.newAgent('codex-taste-child', astra, root);
  assert.equal(child.session.header.origin, 'subagent');
  assert.equal(child.session.header.parentSession, root.id);
  await h.checkPrompt(root, texts.main);
  await h.checkPrompt(child, texts.sub);
  checkSteer(await h.turn(child, 'Review the original', { kind: 'coordinator', form: 'relay', senderSessionId: root.id }), texts.collaborationSteer);
  const openai = await h.newAgent('codex-taste-openai', publicGpt);
  await h.checkPrompt(openai, texts.main);
  assert.equal(tastings((await h.turn(openai, 'Ordinary GPT input')).events).length, 0);

  const local = rpcId => createUserMessage({ source: { kind: 'user', rpcId }, content: [text('Keep examining the result.')] });
  const localFirst = local('local-op:first');
  const localSecond = local('local-op:second');
  const report = createUserMessage({ source: { kind: 'subagent-report', form: 'relay', senderSessionId: child.id }, content: [text('Partial result.')] });
  const settled = createUserMessage({
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: child.id, summary: 'Child failed', stopReason: 'error' },
    content: [text('Child failed'), text('Provider returned QUOTA; the result is partial.')],
  });
  const mixed = await h.turn(root, 'Keep examining the result.', { kind: 'user', rpcId: 'desktop-turn' }, [localFirst, report, localSecond, settled]);
  const cues = tastings(mixed.events).map(row => row.data);
  assert.deepEqual(cues.map(textOf), [texts.localCollaborationSteer, texts.resultSteer]);
  const expected = [cues[0], localFirst, cues[1], report, localSecond, settled, mixed.original];
  const ids = new Set(expected.map(message => message.id));
  assert.deepEqual(mixed.request.messages.filter(message => ids.has(message.id)), expected);
  const stored = await h.persisted(root);
  assert.deepEqual(stored.filter(event => event.type === 'user/message' && ids.has(event.data.id)).map(event => event.data), expected);

  const resumed = await h.resume(root);
  const next = await h.turn(resumed, 'What changed?');
  assert.equal(tastings(next.events).length, 0);
  assert.deepEqual(next.request.messages.slice(0, mixed.request.messages.length), mixed.request.messages, 'the earlier request remains an intact prefix');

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
  const source = { kind: 'user', rpcId: 'local-op:live-test' };
  const active = await h.turn(root, 'before model switch', source);
  const admitted = checkSteer(active, texts.localCollaborationSteer);
  assert.ok(tastings(await h.persisted(root)).some(row => row.data.id === admitted.data.id));
  root.model.select(skipped[3]);
  await h.checkPrompt(root, '');
  const skippedTurn = await h.turn(root, 'after switch to DeepSeek', source);
  assert.equal(tastings(skippedTurn.events).length, 0, 'no new steering enters while off-route');
  if (modern) {
    const update = skippedTurn.events.findLast(e => e.type === 'system/message')?.data.message;
    const section = update?.source.sections.find(s => s.name === sectionName);
    assert.equal(section?.state, 'active');
    assert.equal(update.content[section.contentIndex].text, '');
    assert.match(update.content[section.noticeIndex[0]].text, /no longer apply/);
    assert.ok(skippedTurn.request.messages.some(m => m.id === update.id), 'revocation reaches the model');
  } else assert.equal(systemOf(skippedTurn.request).includes(texts.main.trim()), false);
  assert.ok(skippedTurn.request.messages.some(message => message.id === admitted.data.id), 'historical cues stay in the request');
  root.model.select(astra);
  await h.checkPrompt(root, texts.main);
  checkSteer(await h.turn(root, 'back on Codex', source), texts.localCollaborationSteer);

  await h.updateTaste({ enabled: false });
  assert.equal(h.ctx.loader.resolve(rowId).fiber.effectiveConfig, activeConfig, 'volatile update does not reload the owning bundle');
  await h.checkPrompt(root, '');
  const disabled = await h.newAgent('codex-taste-disabled', sol, root);
  const disabledTurn = await h.turn(disabled, 'disabled child', source);
  assert.equal(tastings(disabledTurn.events).length, 0);
  assert.ok(!systemOf(disabledTurn.request).includes(texts.sub.trim()));
  await h.updateTaste({ enabled: true, rootRole: 'independent' });
  assert.equal(h.ctx.loader.resolve(rowId).fiber.effectiveConfig, activeConfig);
  await h.checkPrompt(root, texts.independent);
  assert.equal(tastings((await h.turn(root, 'independent root', source)).events).length, 0);
  await h.checkPrompt(disabled, texts.sub);
  checkSteer(await h.turn(disabled, 'independent root child still steers', source), texts.localCollaborationSteer);

  h.ctx.loader.remove(rowId);
  await bundle.await();
  const retired = (await h.assemble(root)).sections.find(section => section.name === sectionName);
  if (modern) assert.match(retired?.text, /earlier instructions.*no longer apply/);
  else assert.equal(retired, undefined);
  const off = await h.turn(root, 'unmounted', source);
  assert.equal(tastings(off.events).length, 0);
  if (modern) {
    const updates = events => events.filter(e => e.type === 'system/message').flatMap(e => e.data.message.source.sections)
      .filter(s => s.name === sectionName && s.state === 'retired');
    assert.equal(updates(off.events).length, 1);
    assert.equal(updates((await h.turn(root, 'still off', source)).events).length, 0);
  }
  await h.mountTaste();
  await h.updateTaste({});
  await h.checkPrompt(root, '');
  await h.updateTaste({ enabled: true });
  await h.checkPrompt(root, texts.main);
  checkSteer(await h.turn(root, 'remounted once', source), texts.localCollaborationSteer);
});
