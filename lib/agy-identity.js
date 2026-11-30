// Stable preset ID retained for reading sessions created by the original prototype.
export const AGY_NATIVE_PRESET = 'subscriptions-enhanced-gemini';

export const isAgyClaudeModel = id => typeof id === 'string' && /^claude-(?:opus|sonnet)-[a-z0-9][a-z0-9.-]*$/u.test(id);
export const isLocalAgyModel = id => isAgyClaudeModel(id) || (typeof id === 'string'
  && /^gemini-[a-z0-9][a-z0-9.-]*$/u.test(id) && !id.startsWith('gemini-pro-orchestrator'));
