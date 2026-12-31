export const name = 'subscriptions-enhanced-retired-preset';
export const inject = ['agentPresets', 'sessionProjections'];

const retired = 'writing';
const fallback = 'minimal';
const original = Symbol.for('cordis.original');
const leaseKey = Symbol.for('dsh-subscriptions-enhanced.retired-preset-lease');

// The retired preset used Minimal's tools. Don't silently move old sessions to
// Standard or to an administrator's more capable replacement for Minimal.
function compatible(rows, parent) {
  return Array.isArray(rows) && rows.every(row => {
    switch (row?.name) {
      case 'cordis:group': return !parent && row.group === true && compatible(row.config, row);
      // Harness Enhanced swaps only the stock engine in this isolated group.
      case '@local/dsh-harness-compaction/backend':
        return parent?.id === 'compaction' && parent.isolate?.compaction === true && row.id === 'compaction-basic';
      case '@deepseek-ai/dsh-persona':
      case '@deepseek-ai/dsh-compaction-basic':
      case '@deepseek-ai/dsh-command-compact':
      case '@deepseek-ai/dsh-terminal': return true;
      case '@deepseek-ai/dsh-terminal-bash':
        return Object.keys(row.config ?? {}).every(key => key === 'timeoutMs' || key === 'shellDialect');
      case '@deepseek-ai/dsh-tool-fs': {
        const { read, write, edit, applyPatch = false } = row.config ?? {};
        return read === false && write === false && edit === false && applyPatch === false;
      }
      case '@deepseek-ai/dsh-tool-bash-persistent':
      case '@deepseek-ai/dsh-tool-pwsh-persistent': {
        const pwsh = row.name === '@deepseek-ai/dsh-tool-pwsh-persistent';
        const disabled = pwsh ? "process.platform !== 'win32'" : "process.platform === 'win32'";
        return (pwsh === (process.platform === 'win32') || row.disabled?.__jsExpr === disabled)
          && Object.keys(row.config ?? {}).every(key => key === 'timeoutMs' || key === 'description');
      }
      default: return false;
    }
  });
}

function install(presets, projections) {
  const definitions = presets.definitions;
  const effective = id => id === retired && !definitions.has(retired)
    && compatible(definitions.get(fallback)?.config?.plugins) ? fallback : id;
  const restore = [];

  // DSH resolves both resume and fork from the projected ID, not the header.
  // Adapt only this instance's wire view, never the stored state, events, or
  // resolution of explicit new selections. No public alias API exists yet.
  const cell = projections.viewCells?.get?.('agentPreset');
  const def = cell?.def;
  if (typeof def?.wire?.view === 'function' && Object.getOwnPropertyDescriptor(cell, 'def')?.writable) {
    const projected = { ...def, wire: { ...def.wire, view: state => effective(def.wire.view(state)) } };
    cell.def = projected;
    restore.push(() => { if (cell.def === projected) cell.def = def; });
  }

  // A previously saved default can outlive its declaration. Leave the setting
  // untouched so another selection or a separately installed preset wins.
  const getter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(presets), 'defaultId')?.get;
  if (getter && !Object.hasOwn(presets, 'defaultId')) {
    const get = function () { return effective(getter.call(this)); };
    Object.defineProperty(presets, 'defaultId', { configurable: true, get });
    restore.push(() => {
      if (Object.getOwnPropertyDescriptor(presets, 'defaultId')?.get === get) delete presets.defaultId;
    });
  }
  return { users: 0, restore };
}

export function apply(ctx) {
  const presets = ctx.agentPresets[original] ?? ctx.agentPresets;
  const projections = ctx.sessionProjections[original] ?? ctx.sessionProjections;
  if (!(presets.definitions instanceof Map) || !Object.isExtensible(presets)) return;
  // Two plugin revisions may overlap during reload. Share a single installation
  // per registry, including across module copies, and release it in either order.
  ctx.effect(() => {
    if (!Object.hasOwn(presets, leaseKey)) {
      Object.defineProperty(presets, leaseKey, { configurable: true, value: install(presets, projections) });
    }
    const lease = presets[leaseKey];
    lease.users++;
    return () => {
      if (--lease.users !== 0) return;
      for (const restore of lease.restore) restore();
      if (presets[leaseKey] === lease) delete presets[leaseKey];
    };
  });
}
