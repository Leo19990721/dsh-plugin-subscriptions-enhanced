import { readSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

const DEFAULT_DENY_REASON = 'In DeepSeek Harness, Antigravity built-in subagent tools are disabled except for image-generator.';
const MAX_STDIN_BYTES = 4 * 1024 * 1024;
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const isNonEmptyString = value => typeof value === 'string' && value.trim().length > 0;

function canonicalPath(value) {
  try { return realpathSync.native(value); }
  catch { return resolve(value); }
}

function isDirectExecution() {
  const entry = process.argv[1];
  if (!isNonEmptyString(entry) || !isNonEmptyString(import.meta.filename)) return false;
  const left = canonicalPath(entry);
  const right = canonicalPath(import.meta.filename);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function readBoundedStdin(maxBytes = MAX_STDIN_BYTES) {
  const chunks = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    let bytesRead;
    try {
      bytesRead = readSync(0, buf, 0, buf.length, null);
    } catch (error) {
      if (error?.code === 'EAGAIN') continue;
      if (error?.code === 'EOF') break;
      throw error;
    }
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) throw new RangeError('Hook stdin exceeds byte limit');
    chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/** Fail-closed PreToolUse filter allowing only root-invoked image-generator and its reply to root. */
export function decideAgySubagentHook(payload, denyReason) {
  const reason = isNonEmptyString(denyReason) ? denyReason : DEFAULT_DENY_REASON;
  if (!isPlainObject(payload)) return { decision: 'deny', reason };
  const { conversationId, rootConversationId, toolCall } = payload;
  if (!isNonEmptyString(conversationId) || !isNonEmptyString(rootConversationId) || !isPlainObject(toolCall)) {
    return { decision: 'deny', reason };
  }
  const { name, args } = toolCall;
  if (!isPlainObject(args)) return { decision: 'deny', reason };
  const keys = Object.keys(args);

  if (name === 'invoke_subagent') {
    for (const key of keys) {
      const lower = key.toLowerCase();
      if (((lower === 'typename' || lower === 'type_name') && key !== 'TypeName')
        || (lower === 'workspace' && key !== 'Workspace')) {
        return { decision: 'deny', reason };
      }
    }
    if (conversationId === rootConversationId
      && args.TypeName === 'image-generator'
      && (args.Workspace === undefined || args.Workspace === 'inherit')) {
      return { decision: 'allow' };
    }
    return { decision: 'deny', reason };
  }

  if (name === 'send_message') {
    for (const key of keys) {
      if (key.toLowerCase() === 'recipient' && key !== 'Recipient') {
        return { decision: 'deny', reason };
      }
    }
    if (conversationId !== rootConversationId && args.Recipient === rootConversationId) {
      return { decision: 'allow' };
    }
    return { decision: 'deny', reason };
  }

  return { decision: 'deny', reason };
}

export function agySubagentHookConfig(denyReason) {
  const winCmd = process.versions.electron
    ? 'set "ELECTRON_RUN_AS_NODE=1" && "%DSH_AGY_SUBAGENT_HOOK_NODE%" "%DSH_AGY_SUBAGENT_HOOK_SCRIPT%"'
    : '"%DSH_AGY_SUBAGENT_HOOK_NODE%" "%DSH_AGY_SUBAGENT_HOOK_SCRIPT%"';
  const posixCmd = process.versions.electron
    ? 'ELECTRON_RUN_AS_NODE=1 "$DSH_AGY_SUBAGENT_HOOK_NODE" "$DSH_AGY_SUBAGENT_HOOK_SCRIPT"'
    : '"$DSH_AGY_SUBAGENT_HOOK_NODE" "$DSH_AGY_SUBAGENT_HOOK_SCRIPT"';
  return {
    // Let the shell expand trusted child-only values, not paths interpolated into
    // cmd syntax. Scope ELECTRON_RUN_AS_NODE strictly to the hook command itself.
    command: process.platform === 'win32' ? winCmd : posixCmd,
    timeout: 5,
    env: {
      DSH_AGY_SUBAGENT_HOOK_NODE: process.execPath,
      DSH_AGY_SUBAGENT_HOOK_SCRIPT: import.meta.filename,
      DSH_AGY_SUBAGENT_DENY_REASON: denyReason,
    },
  };
}

if (isDirectExecution()) {
  const reason = process.env.DSH_AGY_SUBAGENT_DENY_REASON;
  let result = { decision: 'deny', reason: isNonEmptyString(reason) ? reason : DEFAULT_DENY_REASON };
  try {
    result = decideAgySubagentHook(JSON.parse(readBoundedStdin()), reason);
  } catch {
    // Malformed, oversized, or unreadable hook stdin must fail closed.
  }
  console.log(JSON.stringify(result));
}
