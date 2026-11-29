import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as plugin from '../lib/agy-local-plugin.js';
import { AGY_TOOL_RECORD } from '../lib/agy-local-tool-data.js';
import { createTurnHost } from './fixtures/agy-turn-host.mjs';

const executable = process.env.AGY_LOCAL_SMOKE_EXE;
const model = process.env.AGY_LOCAL_SMOKE_MODEL ?? 'gemini-4-neon';
const selection = { provider: 'antigravity', model };
const marker = label => `${label}-${randomBytes(4).toString('hex').toUpperCase()}`;
const opts = {
  releasedReader: true, withSchedule: true, desktopRequests: true, withWorkingDirectory: true,
  localPermissions: { mode: 'danger-full-access', approval: 'never' },
  async mountSubscription({ scope, root }) {
    const fiber = scope.plugin(plugin, { executable, proxy: process.env.AGY_LOCAL_SMOKE_PROXY,
      dataDir: join(root, 'agy-data'), agentsFile: '' });
    await fiber.await();
    assert.equal(fiber.state, 2);
  },
};
const plain = message => message.content.filter(block => block.type === 'text').map(block => block.text).join('');

async function run(h, id, start) {
  const feed = await h.follow(id);
  assert.equal((await feed.next()).value.header.id, id);
  let deltas = 0, reply, card = false;
  const observed = (async () => {
    for (;;) {
      const { value } = await feed.next();
      if (value?.type === 'assistant-stream' && value.frame.chunk?.type === 'text-delta') deltas++;
      if (value?.type !== 'event') continue;
      if (value.event.type === AGY_TOOL_RECORD) card ||= value.event.data.status === 'completed';
      if (value.event.type === 'assistant/message') reply = value.event.data.message;
      if (value.event.type !== 'turn/end') continue;
      assert.deepEqual(value.event.data.reason, { kind: 'completed' });
      assert.ok(deltas > 0);
      assert.equal(reply?.source.provider, 'antigravity');
      await h.idle(id);
      return { text: plain(reply), card };
    }
  })();
  observed.catch(() => {});
  try { await start(); return await observed; }
  finally { await feed.return(); }
}

test('official signed agy and installed ASAR: cold timer, native card, text and both handoffs', {
  skip: !executable && 'Set AGY_LOCAL_SMOKE_EXE to the verified official agy.exe', timeout: 240_000,
}, async t => {
  const handoff = marker('OWNER'), file = marker('FILE');
  const warm = await createTurnHost(t, opts);
  await writeFile(join(warm.cwd, 'scheduler-probe.txt'), file);
  const id = await warm.create();
  assert.equal((await warm.select(id, selection)).ok, true);
  const seeded = await run(warm, id, async () => assert.equal((await warm.prompt(id,
    `Synthetic fixture. Remember that the owner marker is ${handoff}. Return just that marker.`)).ok, true));
  assert.ok(seeded.text.includes(handoff));
  const task = await warm.ctx.schedule.create({ title: 'Synthetic cold timer', target: { kind: 'session', sessionId: id },
    timing: { kind: 'after', after_seconds: 4 },
    prompt: 'Synthetic fixture. Use your file-read tool to read relative scheduler-probe.txt in this workspace. Return its exact contents and the owner marker from the previous DSH conversation. Do not write or use external resources.' });
  await warm.dispose();
  // The restarted Host restores the existing target and arms its native timer.
  // No AGY chat process or scheduled ACP state exists before this delivery.
  const cold = await createTurnHost(t, { ...opts, root: warm.root });
  assert.equal(cold.agent(id), undefined);
  const delivered = await run(cold, id, () => {});
  assert.equal(delivered.card, true, 'native agy-tool card reached DSH follow stream');
  assert.ok(delivered.text.includes(file));
  assert.ok(delivered.text.includes(handoff));
  const saved = await cold.ctx.schedule.view({ id: task.id });
  assert.equal(saved.status, 'ended');
  assert.equal(saved.lastDelivery.targetSessionId, id);
  await cold.ctx.sessions.flush(cold.agent(id).session);
  const reader = await cold.ctx.sessionPersistence.open(id, 'read');
  try {
    const { events } = await reader.read();
    assert.ok(events.some(event => event.type === 'user/message' && event.data.id === saved.lastDelivery.messageId && event.data.source.kind === 'schedule'));
    assert.match(plain(events.findLast(event => event.type === 'assistant/message').data.message), new RegExp(file));
  } finally { await reader.close(); }
  const followup = await run(cold, id, async () => assert.equal((await cold.prompt(id,
    'Without reading files or using tools, return only the file marker reported by the just-completed DSH scheduled task.')).ok, true));
  assert.ok(followup.text.includes(file), 'interactive lane received the scheduled result in DSH history');
});
