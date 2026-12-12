import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { apply, isCodexTasteModel, name } from '../src/codex-taste-host.js';
import texts from '../src/codex-taste-texts.json' with { type: 'json' };

const openai = model => ({ provider: 'openai', model });
const codex = model => ({ provider: 'codex', model });
const sol = codex('gpt-6.2-sol');
const excluded = [undefined, null, {}, { provider: 'codex' }, codex(''), openai('gemini-3.1-pro'),
  openai('claude-opus-4-8'), openai('grok-4'), openai('deepseek-v4'), openai('text-embedding-3-small'), openai('o-series'),
  ...['antigravity', 'gemini', 'google', 'claude', 'grok', 'deepseek', 'copilot', 'pool', 'custom'].map(
    provider => ({ provider, model: 'gpt-6.2-sol' })),
  { provider: 'antigravity', model: 'gemini-3.1-pro-high' }, { provider: 'antigravity', model: 'claude-opus-4-8' }];
const message = kind => Object.freeze({ role: kind === 'tool' ? 'tool' : 'user', source: Object.freeze({ kind }) });
const fixtureMessage = input => ({ ...input, role: 'user', id: 'synthetic-message' });
const user = message('user');
const relay = message('agent-message');
const enter = messages => Object.freeze({ kind: 'enter', messages: Object.freeze(messages), startsRequestSeries: true });
const agent = (current = () => sol, origin) => ({ session: { header: { origin } }, model: { current } });

async function fixture(config, createUserMessage = fixtureMessage, applyHost = apply) {
  let section, listener, dispose;
  await applyHost({
    effect(setup) { dispose = setup(); },
    systemPrompt: { section(value) { assert.equal(section, undefined); section = value; } },
    on(event, fn) { assert.equal(event, 'agent/pre-step'); assert.equal(listener, undefined); listener = fn; },
  }, config, createUserMessage);
  return { section, listener, dispose, async step(payload, decision = enter([user])) {
    let calls = 0;
    const result = await listener(payload, () => { calls++; return Promise.resolve(decision); });
    assert.equal(calls, 1);
    return result;
  } };
}

test('Codex Taste allows only exact Codex routes and public GPT/o-series model ids', () => {
  for (const selection of [sol, codex('gpt-6.2-astra'), codex('future-codex-id'), openai('gpt-5.4'), openai('GPT-5.4'), openai('o3'), openai('o4-mini')]) {
    assert.equal(isCodexTasteModel(selection), true, JSON.stringify(selection));
  }
  for (const selection of excluded) assert.equal(isCodexTasteModel(selection), false, JSON.stringify(selection));
});

test('the default prompt is an ordered literal section and follows live model selection', async () => {
  const f = await fixture();
  assert.equal(f.section.name, 'subscriptions-enhanced:codex-taste');
  assert.equal(f.section.order, 10);
  assert.equal(f.section.interpolate, false);
  assert.equal(f.section.text({}), '');
  let selected;
  const root = agent(() => selected);
  for (const selection of excluded) {
    selected = selection;
    assert.equal(f.section.text({ agent: root }), '', JSON.stringify(selection));
  }
  selected = sol;
  assert.equal(f.section.text({ agent: root }), texts.main);
  const child = agent(() => codex('gpt-6.2-astra'), 'subagent');
  assert.equal(f.section.text({ agent: child }), texts.sub);
  selected = { provider: 'deepseek', model: 'deepseek-v4' };
  assert.equal(f.section.text({ agent: root }), '');
  assert.equal(f.section.text({ agent: root, modelSelection: sol }), texts.main, 'prompt uses the route already captured for this step');
  assert.equal(f.section.text({ agent: child, modelSelection: selected }), '');
});

test('mixed input keeps its order and provenance, with one short cue per collaboration class', async () => {
  const f = await fixture();
  const content = Object.freeze([{ type: 'text', text: 'Agent sender sent a message: please review.' }]);
  const human = Object.freeze({ ...user, content, source: Object.freeze({ kind: 'user', rpcId: 'web-request' }) });
  const localAi = Object.freeze({ ...human, source: Object.freeze({ kind: 'user', rpcId: 'local-op:receipt-123' }) });
  const settled = Object.freeze({ ...message('subagent-settled'),
    source: Object.freeze({ kind: 'subagent-settled', form: 'notice', stopReason: 'error', summary: 'Child failed', senderSessionId: 'child' }),
    content: Object.freeze([{ type: 'text', text: 'Provider returned QUOTA; no result was produced.' }]),
  });
  const inputs = [human, localAi, message('agent-message'), user, message('subagent-report'), settled,
    Object.freeze({ ...localAi, id: 'second-local' }), message('agent-message'),
    ...['schedule', 'goal', 'webhook', 'tool', 'runtime-context', 'model-selection', 'extension-defined', `plugin:${name}`].map(message)];
  const decision = enter(inputs);
  for (const origin of [undefined, 'subagent']) {
    const root = agent(() => sol, origin);
    const humanInput = enter([human, user]);
    assert.equal(await f.step({ agent: root }, humanInput), humanInput, 'normal users get no repeated prompt');
    const result = await f.step({ agent: root }, decision);
    assert.equal(result.startsRequestSeries, true);
    const cue = key => ({ role: 'user', id: 'synthetic-message', source: { kind: `plugin:${name}`, form: 'instructions' },
      content: [{ type: 'text', text: texts[key] }] });
    assert.deepEqual(result.messages[1], cue('localCollaborationSteer'));
    assert.deepEqual(result.messages[3], cue('collaborationSteer'));
    assert.deepEqual(result.messages[6], cue('resultSteer'));
    const originals = result.messages.filter((_, i) => i !== 1 && i !== 3 && i !== 6);
    assert.equal(originals.length, inputs.length);
    originals.forEach((original, index) => assert.equal(original, inputs[index]));
    assert.equal(decision.messages, inputs);
  }
});

test('non-enter, nonmatching, aborted and unsteered decisions pass through by reference', async () => {
  const f = await fixture(undefined, () => assert.fail('must not create a message'));
  const decision = enter([relay]);
  const rejected = Object.freeze({ kind: 'reject' });
  const unknown = Object.freeze({ kind: 'other' });
  for (const selection of excluded) assert.equal(await f.step({ agent: agent(() => selection) }, decision), decision);
  for (const nonenter of [rejected, unknown]) assert.equal(await f.step({ agent: agent() }, nonenter), nonenter);
  assert.equal(await f.step({ agent: agent(), modelSelection: { provider: 'claude', model: 'claude-opus' } }, decision), decision);
  assert.equal(await f.step({ agent: agent(), signal: AbortSignal.abort() }, decision), decision);
  for (const keep of [enter([]), enter([message('tool'), message('coordinator')])]) {
    assert.equal(await f.step({ agent: agent() }, keep), keep);
  }
  const error = new Error('later hook failed');
  await assert.rejects(f.listener({ agent: agent() }, () => Promise.reject(error)), actual => actual === error);
});

test('independent roots still contribute a system section; their native children steer', async () => {
  const f = await fixture({ rootRole: { get: () => 'independent' } });
  const root = agent(), child = agent(() => sol, 'subagent');
  const input = enter([user, message('agent-message')]);
  assert.equal(f.section.text({ agent: root }), texts.independent);
  assert.equal(await f.step({ agent: root }, input), input);
  assert.equal(f.section.text({ agent: child }), texts.sub);
  const outcome = await f.step({ agent: child }, input);
  assert.equal(outcome.messages[0], user);
  assert.equal(outcome.messages[1].content[0].text, texts.collaborationSteer);
  assert.equal(outcome.messages[2], input.messages[1]);
  const coordinator = message('coordinator');
  const assignment = await f.step({ agent: child }, enter([coordinator, relay]));
  assert.equal(assignment.messages[0].content[0].text, texts.collaborationSteer);
  assert.deepEqual(assignment.messages.slice(1), [coordinator, relay]);
});

test('the switch disables both hooks, including a disable while next is pending', async () => {
  const f = await fixture({ enabled: false }, () => assert.fail('disabled plugin must not create a message'));
  const root = agent();
  const decision = enter([relay]);
  assert.equal(f.section.text({ agent: root }), '');
  assert.equal(await f.step({ agent: root }, decision), decision);
  let enabled = true;
  const live = await fixture({ enabled: { get: () => enabled } });
  assert.equal(live.section.text({ agent: root }), texts.main);
  assert.notEqual(await live.step({ agent: root }, decision), decision);
  const pending = live.listener({ agent: root }, async () => { enabled = false; return decision; });
  assert.equal(await pending, decision);
  assert.equal(live.section.text({ agent: root }), '');
  enabled = true;
  assert.equal(live.section.text({ agent: root }), texts.main);
});

test('an in-flight pre-step cannot inject after the Host is disposed', async () => {
  const f = await fixture(undefined, () => assert.fail('unloaded plugin must not create a message'));
  const decision = enter([relay]);
  const downstream = Promise.withResolvers();
  const pending = f.listener({ agent: agent() }, () => downstream.promise);
  f.dispose();
  downstream.resolve(decision);
  assert.equal(await pending, decision);
});

test('the captured pre-step route wins if the next selection changes during the same step', async () => {
  let selected = sol;
  const f = await fixture();
  const agentWithLiveModel = agent(() => selected);
  const decision = enter([relay]);
  const capture = { agent: agentWithLiveModel, modelSelection: selected };
  const output = await f.listener(capture, async () => {
    selected = { provider: 'deepseek', model: 'deepseek-v4' };
    return decision;
  });
  assert.equal(output.messages[0].content[0].text, texts.collaborationSteer);
  assert.equal(await f.step({ agent: agentWithLiveModel }, decision), decision);
});

test('a portable Host without the optional LLM peer avoids manufacturing messages', async () => {
  const url = new URL('../src/codex-taste-host.js?portable', import.meta.url).href;
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-llm' && context.parentURL === url) {
      throw Object.assign(new Error('Cannot find package \'@deepseek-ai/dsh-llm\' imported from fixture'), { code: 'ERR_MODULE_NOT_FOUND' });
    }
    return next(specifier, context);
  } });
  try {
    const portable = await import(url);
    const f = await fixture(undefined, undefined, (ctx, config) => portable.apply(ctx, config));
    const root = agent(), decision = enter([relay]);
    assert.equal(f.section.text({ agent: root }), texts.main);
    assert.equal(await f.step({ agent: root }, decision), decision);
  } finally { hooks.deregister(); }
});

test('behavior lives in role recipes; event cues remain brief', () => {
  for (const key of ['main', 'sub', 'independent']) {
    for (const pattern of [/\bprogress\b/i, /\bpause\b/i, /\bquota\b/i, /\bChinese\b/]) assert.match(texts[key], pattern);
  }
  assert.doesNotMatch(Object.values(texts).join('\n'), /\bAgentNotify\b|\bLeo\b/);
  for (const key of ['localCollaborationSteer', 'collaborationSteer', 'resultSteer']) {
    assert.ok(Buffer.byteLength(texts[key]) < 200);
  }
});
