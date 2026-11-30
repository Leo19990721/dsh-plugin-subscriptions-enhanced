import assert from 'node:assert/strict';
import test from 'node:test';
import * as context from '../src/agy-local-context.js';

const text = text => ({ type: 'text', text });
const reminder = (source = {}, content = [text('[EVENT INBOX REMINDER]\n合成提醒')]) => ({
  role: 'user', source: { kind: 'plugin:dsh-event-reminder', ...source }, content,
});

test('only producer-owned plugin messages with content, not instructions or guest input, qualify as reminders', () => {
  const { isPluginReminder } = context;
  for (const source of [{}, { form: 'reminder' }, { principal: { kind: 'owner' } }, { kind: 'PLUGIN:Event_1.a' },
    { kind: `plugin:${'x'.repeat(64)}` }]) assert.equal(isPluginReminder(reminder(source)), true);
  for (const source of [{ kind: null }, { kind: 'plugin' }, { kind: 'plugin:' }, { kind: 'plugin:-event' },
    { kind: 'plugin:a/b' }, { kind: `plugin:${'x'.repeat(65)}` }, { kind: 'schedule' }, { kind: 'webhook' },
    { form: 'instructions' }, { principal: { kind: 'guest' } }, { principal: {} }]) assert.equal(isPluginReminder(reminder(source)), false);
  for (const input of [null, {}, reminder({}, []), reminder({}, 'not content blocks')]) assert.equal(isPluginReminder(input), false);
});

test('submissions and handoff keep the complete plugin reminder and only its committed AGY reply', () => {
  const events = [];
  const add = (type, data) => events.push({ seq: events.length, type, data, surfaceOp: 'append' });
  const served = reminder({ form: 'reminder' }, [text('first line\n第二行'), text('last line')]);
  const row = (turn, message, response, { provider = 'antigravity', reason = 'completed', interrupted, laterStep } = {}) => {
    add('turn/start', { turn });
    add('step/start', { turn, step: 1 });
    add('user/message', message);
    if (laterStep) add('step/start', { turn, step: 2 });
    add('assistant/message', { turn, interrupted, message: { source: { provider }, content: [text(response)] } });
    add('turn/end', { turn, reason: { kind: reason } });
  };
  row(1, served, 'completed reply');
  row(2, reminder({}, [text('ordinary model reminder')]), 'ordinary answer', { provider: 'codex' });
  row(3, reminder({}, [text('interrupted reminder')]), 'partial answer', { interrupted: true });
  row(4, reminder({}, [text('failed reminder')]), 'uncommitted turn answer', { reason: 'error' });
  row(5, reminder({}, [text('different step reminder')]), 'unrelated AGY answer', { laterStep: true });
  row(6, reminder({ form: 'instructions' }, [text('old Taste Steer')]), 'unrelated instruction answer');
  const session = { snapshotEvents: (from = 0) => events.slice(from) };
  assert.deepEqual(context.localSubmissions(session, 1).slice(0, 1), [served]);
  const history = context.localHistory(session, events.length, 0);
  assert.deepEqual(JSON.parse(history.split('\n').at(-1)), [
    { role: 'plugin-reminder', text: 'first line\n第二行\nlast line' }, { role: 'assistant', text: 'completed reply' },
  ]);
});
