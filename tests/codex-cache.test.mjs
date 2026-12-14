import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const hostSource = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');

function extractFn(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing function ${name}`);
  let depth = 0;
  let i = source.indexOf('{', start);
  for (; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unclosed function ${name}`);
}

const helpers = new Function('createHash', `
  const CODEX_FAST_SERVICE_TIER = "priority";
  const CODEX_ULTRAFAST_SERVICE_TIER = "ultrafast";
  const CODEX_CALL_ID_MAX_LENGTH = 64;
  const CODEX_CALL_ID_PREFIX = "call_";
  const CODEX_UNKNOWN_TOOL_OUTCOME = "The tool call has no recorded result.";
  const DEFAULT_CODEX_INSTRUCTIONS = "DEFAULT_CODEX_PROMPT";
  class LlmError extends Error {}
  const codexWireEffort = x => x;
  ${extractFn(hostSource.replace('toResponsesTools(tools, options = {})', 'toResponsesTools(tools, options)'), 'toResponsesTools')}
  ${extractFn(hostSource, 'withToolResultImages')}
  ${extractFn(hostSource, 'toolResultText$1')}
  ${extractFn(hostSource, 'toResponsesInput')}
  ${extractFn(hostSource, 'normalizeCodexCallIds')}
  ${extractFn(hostSource, 'reconcileResponsesToolCalls')}
  ${extractFn(hostSource, 'codexDeveloperMessage')}
  ${extractFn(hostSource, 'projectCodexSystemMessages')}
  ${extractFn(hostSource, 'codexToolProjection')}
  ${extractFn(hostSource, 'codexProjectedBody')}
  ${extractFn(hostSource, 'codexRequestBody')}
  return { toResponsesInput, projectCodexSystemMessages, codexRequestBody, codexProjectedBody };
`)(createHash);

const text = value => ({ type: 'text', text: value });

test('Codex places leading and mid-conversation system messages in place as developer items without top-level instructions', () => {
  const messages = [
    { role: 'system', content: [text('Base instruction A'), text('Base instruction B')] },
    { role: 'user', content: [text('Turn 1 question')] },
    { role: 'assistant', content: [text('Turn 1 answer')] },
    { role: 'system', content: [] },
    { role: 'system', content: [text('The earlier instructions from windows no longer apply.'), text('New windows instructions')] },
    { role: 'user', content: [text('Turn 2 question')] },
  ];
  const projected = helpers.projectCodexSystemMessages(messages, undefined);
  const resolved = helpers.toResponsesInput(projected, undefined);
  const body = helpers.codexRequestBody({ model: 'gpt-6.3-astra', sessionId: 'session-123' }, resolved, 'standard');

  assert.equal('instructions' in body, false);
  assert.equal(body.prompt_cache_key, 'session-123');
  assert.deepEqual(body.input, [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Base instruction A\n\nBase instruction B' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 1 question' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Turn 1 answer' }] },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'The earlier instructions from windows no longer apply.\n\nNew windows instructions' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 2 question' }] },
  ]);

  // Turn 1 prefix stays byte-for-byte identical after mid-conversation system update.
  const turn1Projected = helpers.projectCodexSystemMessages(messages.slice(0, 3), undefined);
  const turn1Body = helpers.codexRequestBody({ model: 'gpt-6.3-astra', sessionId: 'session-123' }, helpers.toResponsesInput(turn1Projected, undefined), 'standard');
  assert.deepEqual(body.input.slice(0, 3), turn1Body.input);
});

test('Codex explicit system overrides message system, empty system omits developer item, absent system uses default', () => {
  const withSys = [
    { role: 'system', content: [text('Ignored message system')] },
    { role: 'user', content: [text('Hello')] },
  ];
  const explicit = helpers.codexRequestBody(
    { model: 'gpt-6.3-astra' },
    helpers.toResponsesInput(helpers.projectCodexSystemMessages(withSys, 'Explicit override'), undefined),
    'standard'
  );
  assert.equal('instructions' in explicit, false);
  assert.deepEqual(explicit.input, [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Explicit override' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
  ]);

  const empty = helpers.codexRequestBody(
    { model: 'gpt-6.3-astra' },
    helpers.toResponsesInput(helpers.projectCodexSystemMessages(withSys, ''), undefined),
    'standard'
  );
  assert.equal('instructions' in empty, false);
  assert.deepEqual(empty.input, [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
  ]);

  const absent = helpers.codexRequestBody(
    { model: 'gpt-6.3-astra' },
    helpers.toResponsesInput(helpers.projectCodexSystemMessages([{ role: 'system', content: [] }, { role: 'user', content: [text('Hi')] }], undefined), undefined),
    'standard'
  );
  assert.equal('instructions' in absent, false);
  assert.deepEqual(absent.input, [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'DEFAULT_CODEX_PROMPT' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
  ]);
});

test('codexRequestBody folds direct resolved.instructions into leading developer item and clamps prompt_cache_key', () => {
  const direct = helpers.codexRequestBody(
    { model: 'gpt-6.2-sol', sessionId: '' },
    { instructions: 'Legacy direct instructions', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Ping' }] }] },
    'ultrafast'
  );
  assert.equal('instructions' in direct, false);
  assert.equal('prompt_cache_key' in direct, false);
  assert.equal(direct.service_tier, 'ultrafast');
  assert.deepEqual(direct.input[0], {
    type: 'message',
    role: 'developer',
    content: [{ type: 'input_text', text: 'Legacy direct instructions' }],
  });

  const exact64 = '你'.repeat(64);
  const over64 = '你'.repeat(65);
  const kept = helpers.codexRequestBody({ model: 'gpt-6.3-astra', sessionId: exact64 }, { input: [] }, 'standard');
  const hashed = helpers.codexRequestBody({ model: 'gpt-6.3-astra', sessionId: over64 }, { input: [] }, 'standard');
  assert.equal(kept.prompt_cache_key, exact64);
  assert.equal(hashed.prompt_cache_key, createHash('sha256').update(over64).digest('hex'));
  assert.equal(hashed.prompt_cache_key.length, 64);

  // Real normalizeCodexCallIds + reconcileResponsesToolCalls preserve developer items while repairing tool calls.
  const longId = 'call_' + 'z'.repeat(80);
  const repaired = helpers.codexRequestBody({ model: 'gpt-6.3-astra' }, {
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'System rules' }] },
      { type: 'function_call', call_id: longId, name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'orphan_call', output: 'dropped' },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Mid update' }] },
    ],
  }, 'standard');
  assert.equal(repaired.input[0].role, 'developer');
  assert.equal(repaired.input[1].type, 'function_call');
  assert.ok(repaired.input[1].call_id.length <= 64);
  assert.equal(repaired.input[2].type, 'function_call_output');
  assert.equal(repaired.input[2].call_id, repaired.input[1].call_id);
  assert.equal(repaired.input[3].role, 'developer');
  assert.equal(repaired.input.length, 4);
});

test('non-Codex toResponsesInput remains unchanged and Codex/Pool advertise in-history system updates', () => {
  const grokResolved = helpers.toResponsesInput([
    { role: 'system', content: [text('Grok system')] },
    { role: 'user', content: [text('Hi')] },
  ], undefined);
  assert.equal(grokResolved.instructions, 'Grok system');
  assert.equal(grokResolved.input.length, 1);

  assert.match(hostSource, /defaultMaxTokens:\s*configured\?\.maxTokens\s*\?\?\s*CODEX_DEFAULT_MAX_TOKENS,\s*systemPromptUpdate:\s*"in-history",/);
  assert.match(hostSource, /resolved\.every\(\(info\)\s*=>\s*info\.systemPromptUpdate\s*===\s*"in-history"\)\s*\?\s*\{\s*systemPromptUpdate:\s*"in-history"\s*\}\s*:\s*\{\}/);
  assert.match(hostSource, /const body = codexProjectedBody\(options, messages, speedTier\)/);
});

test('Codex additions use only active projected schemas, preserve replay order and leave the top-level tools stable', () => {
  const tool = name => ({name, description: name, parameters: {type:'object',properties:{}}});
  const [first, a, b, c] = ['first','a','b','c'].map(tool);
  const baseline = [{role:'system',content:[text('rules')]}, {role:'user',content:[text('question')]}];
  const activate = (id, ...tools) => ({role:'developer', id, content:tools.map(t=>({type:'tool-addition',toolName:t.name}))});
  const history = {tools:[first],updates:[{messageId:'one',additions:[a,b]}, {messageId:'two',additions:[c]}]};
  const opts = {model:'gpt-6.3-astra',sessionId:'same',tools:[first,...[a,b,c].map(t=>({...t,deferLoading:true}))],toolHistory:history};
  const messages = Object.freeze([...baseline,activate('one',a,b),{role:'user',content:[text('next')]},activate('two',c)]);
  const before = helpers.codexProjectedBody({...opts, tools:[first]}, baseline, 'fast');
  const after = helpers.codexProjectedBody(opts, messages, 'fast');
  assert.deepEqual(after.tools,before.tools);
  assert.deepEqual(after.input.slice(0,2),before.input);
  assert.deepEqual(after.input.map(i=>i.type),['message','message','additional_tools','message','additional_tools']);
  assert.deepEqual(after.input[2],{type:'additional_tools',role:'developer',tools:[a,b].map(t=>({type:'function',...t,strict:false}))});
  assert.deepEqual(after.input[4].tools.map(t=>t.name),['c']);
  assert.equal(JSON.stringify(after).includes('deferLoading'),false);
  assert.deepEqual(helpers.codexProjectedBody({...opts,purpose:'compaction'},messages,'fast'), after);
  for (const body of [helpers.codexProjectedBody(opts,messages,'fast',true), helpers.codexProjectedBody(opts,baseline,'fast'),
    helpers.codexProjectedBody(opts,[...baseline,activate('forged',a)],'fast'),
    helpers.codexProjectedBody(opts,[...baseline,{...activate('one',a),role:'user'}],'fast')]) {
    assert.deepEqual(body.tools.map(t=>t.name),['first','a','b','c']);
    assert.equal(body.input.some(i=>i.type==='additional_tools'),false);
  }
});
