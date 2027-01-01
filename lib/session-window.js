import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// One atomic record per profile, session and underlying Codex model. Never
// persist a route label, account or conversation identifier in the payload.
export function windowFile(profile, id, model) {
  if (!profile || !id || !model) throw new Error('Missing session context');
  const key = createHash('sha256').update(JSON.stringify([id, 'codex', model])).digest('hex');
  return join(profile, 'plugin-data', 'subscriptions-enhanced', 'windows', key + '.json');
}

const valid = value => value === 'max' || (Number.isSafeInteger(value) && value >= 65536);

export async function loadWindow(file) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'));
    if (!valid(value)) throw new Error('Invalid session window');
    return value;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function saveWindow(file, value) {
  if (value === 'reset') return rm(file, { force: true });
  if (!valid(value)) throw new Error('Invalid session window');
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

export function sessionWindows(ctx, baseModel, pool) {
  const profile = ctx.get('profileContext')?.dir ?? process.env.DSH_PROFILE_DIR;
  const steps = new WeakMap();
  function supported(id, model) {
    if (id !== model || !pool?.enabled) return true; // Explicit account route bypasses pools.
    for (const group of [pool.tiers, pool.families]) {
      const members = group && Object.hasOwn(group, id) && group[id];
      if (members?.[0]?.provider === 'codex') return members.every(m => m.provider === 'codex' && m.model === model);
    }
    return true;
  }
  // Snapshot before pressure measurement. A change made while streaming takes
  // effect on the next step, never between pool members or retries of one step.
  ctx.on('agent/pre-step', async ({ agent, modelSelection, signal }, next) => {
    steps.delete(agent);
    if (profile && modelSelection?.provider === 'codex' && !signal.aborted) {
      try {
        const model = baseModel(modelSelection.model);
        const value = supported(modelSelection.model, model) ? await loadWindow(windowFile(profile, agent.id, model)) : undefined;
        if (value !== undefined && !signal.aborted) steps.set(agent, { model, value, signal });
      } catch {
        ctx.logger?.warn('Codex session window unavailable; using model preferences.');
      }
    }
    return next();
  }, { prepend: true, global: true });

  function resolve(model, max) {
    const agents = ctx.get('agents');
    const agent = agents?.currentInitiator?.();
    const step = agent && steps.get(agent);
    if (!step || step.model !== model || step.signal.aborted || agent.status !== 'running' || agents.get(agent.id) !== agent) return;
    return step.value === 'max' ? max : step.value;
  }

  async function run(agent, raw, signal) {
    const selected = agent?.model?.current();
    const agents = ctx.get('agents');
    if (!profile || !agents?.currentInitiator || !agent || agents.get(agent.id) !== agent) {
      return { kind: 'error', text: '当前会话暂不支持独立窗口。' };
    }
    if (selected?.provider !== 'codex') return { kind: 'error', text: '请在 Codex 会话中使用 /window。' };
    const input = raw.trim().toLowerCase();
    const match = /^(\d+)(k?)$/u.exec(input);
    const value = match ? Number(match[1]) * (match[2] ? 1000 : 1) : input;
    if (input && value !== 'reset' && !valid(value)) {
      return { kind: 'error', text: '用法：/window max、/window 500k 或 /window reset。自定义窗口至少 65536 tokens，需为自动压缩留出空间。' };
    }
    try {
      const model = baseModel(selected.model);
      if (value !== 'reset' && !supported(selected.model, model)) {
        return { kind: 'error', text: '当前自定义池包含异名模型。请直接选择 Codex 模型后设置。' };
      }
      const file = windowFile(profile, agent.id, model);
      signal?.throwIfAborted();
      if (input) await saveWindow(file, value);
      const saved = await loadWindow(file);
      const last = agent.session.requestContext?.();
      const used = last?.provider === 'codex' && last.model === selected.model ? last.contextWindow : undefined;
      const label = saved === 'max' ? '账号可用上限' : saved ?? '跟随模型设置';
      return { kind: 'success', text: `本会话 ${model} 上下文：${label}。${used ? `最近请求：${used} tokens。` : ''}${input ? '下个模型步骤生效，受账号上限约束。' : '用法：/window max | 500k | reset。'}` };
    } catch {
      return { kind: 'error', text: '无法确认本会话窗口设置。可用 /window reset 清除本模型的会话设置，恢复跟随模型。' };
    }
  }
  return {
    resolve,
    command: { name: 'window', description: '本会话 Codex 上下文：查看、拉满、自定义或跟随模型设置',
      input: { hint: 'max | 500k | reset' }, handler: ({ agent, rawInput, signal }) => run(agent, rawInput, signal) },
    tool: {
      name: 'codex_session_window', deferLoading: true,
      description: 'Read this session’s Codex context preference. Change only on direct user request, for the current model only.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        value: { type: 'string', description: 'Omit to inspect; max, reset, or a token count such as 500k.' },
      } },
      output: { schema: { type: 'object', required: ['kind', 'text'], properties: { kind: { type: 'string' }, text: { type: 'string' } } },
        render: (_args, result) => [{ type: 'text', text: result.text }] },
      execute: ({ value = '' }, exec) => run(exec.agent, value, exec.signal),
    },
  };
}
