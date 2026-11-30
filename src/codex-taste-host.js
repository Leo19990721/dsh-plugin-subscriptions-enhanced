import texts from './codex-taste-texts.json' with { type: 'json' };

// Producer identity of the owning bundle. V4 does not accept the old `plugin` wrapper.
export const name = 'dsh-subscriptions-enhanced';
export const inject = ['systemPrompt'];
const sectionName = 'subscriptions-enhanced:codex-taste';
const sourceKind = `plugin:${name}`;

export function isCodexTasteModel(selection) {
  const { provider, model } = selection ?? {};
  return typeof model === 'string' && model.length > 0
    && (provider === 'codex' || (provider === 'openai' && /^(?:gpt-|o\d)/i.test(model)));
}

function steerFor(role, source) {
  switch (source) {
    case 'user': return role === 'sub' ? 'subSteer' : 'userSteer';
    case 'coordinator': return role === 'sub' ? 'subSteer' : undefined;
    case 'agent-message':
    case 'subagent-report':
    case 'subagent-settled': return role === 'sub' ? 'subSteer' : 'agentSteer';
    default: return undefined;
  }
}

async function loadMessageFactory() {
  try {
    return (await import('@deepseek-ai/dsh-llm')).createUserMessage;
  } catch (error) {
    // Portable checks may import this module without the optional host peer.
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.startsWith("Cannot find package '@deepseek-ai/dsh-llm'")) throw error;
  }
}

/** Adapt the six upstream recipes without changing any provider transport. */
export async function apply(ctx, { enabled = true, rootRole = 'main' } = {}, createUserMessage) {
  createUserMessage ??= await loadMessageFactory();
  const read = value => typeof value?.get === 'function' ? value.get() : value;
  const roleOf = agent => agent.session?.header?.origin === 'subagent' ? 'sub' : read(rootRole);
  const active = (agent, modelSelection) => read(enabled) === true && agent != null
    && isCodexTasteModel(modelSelection ?? agent.model?.current?.());
  let disposed = false;
  ctx.effect(() => () => { disposed = true; }, sectionName);

  ctx.systemPrompt.section({
    name: sectionName,
    order: 10,
    interpolate: false,
    // rc.5 captures the effective route once per step and supplies it to both hooks.
    text: ({ agent, modelSelection }) => active(agent, modelSelection) ? texts[roleOf(agent)] : '',
  });

  ctx.on('agent/pre-step', async ({ agent, modelSelection, signal }, next) => {
    const decision = await next();
    if (disposed || signal?.aborted || decision.kind !== 'enter' || typeof createUserMessage !== 'function' || !active(agent, modelSelection)) {
      return decision;
    }
    const role = roleOf(agent);
    if (role === 'independent') return decision;

    let messages;
    for (const [index, message] of decision.messages.entries()) {
      const key = steerFor(role, message.source?.kind);
      if (key !== undefined) {
        messages ??= decision.messages.slice(0, index);
        messages.push(createUserMessage({
          source: { kind: sourceKind, form: 'instructions' },
          content: [{ type: 'text', text: texts[key] }],
        }));
      }
      messages?.push(message);
    }
    return messages ? { ...decision, messages } : decision;
  });
}
