const agySection = 'subscriptions-enhanced-gemini';
const agyCopy = {
  zh: {
    title: 'Google Antigravity',
    loading: '正在检查本机 Google 订阅…',
    loadingShort: '检查中…',
    ready: '已连接。在聊天模型菜单中选择 Google Antigravity 下的模型。',
    readyWithCount: '已连接（{count} 个模型）。在聊天模型菜单中选择 Google Antigravity 下的模型。',
    readyShort: '已连接',
    'signed-out': '未登录。点「登录」会由 Google 官方 Antigravity CLI 拉起浏览器授权（DSH 不接触凭据）。',
    'signed-outShort': '未登录',
    'missing-cli': '未找到可用的 agy.exe，请安装官方 CLI 或检查安装路径。',
    'missing-cliShort': '未安装 CLI',
    unavailable: '无法连接 Google Antigravity，请检查本机代理后重试。',
    unavailableShort: '连接失败',
    retry: '重新检查',
    quotaSectionTitle: '订阅额度',
    refreshQuota: '刷新额度',
    openingQuota: '正在查询额度…',
    quotaUpdated: '额度已更新',
    quotaFailed: '暂时查不到 Google 额度，请检查官方 CLI 登录和网络代理后重试。',
    quotaStale: '刷新失败，下面是上次查到的额度。',
    quotaGemini: 'Gemini 模型',
    quotaClaudeGpt: 'Claude / GPT 模型',
    quotaWeekly: '周额度',
    quotaFiveHour: '5 小时额度',
    quotaRemaining: '剩余 {percent}%',
    quotaToday: '今天 {time}',
    quotaReset: '{time} 重置',
    quotaResetUnknown: '重置时间未知',
    quotaCredits: 'G1 积分余额',
    quotaFetched: '{time} 更新',
    quotaResetPassed: '重置时间已过，请刷新',
    quotaUpgrade: '查看升级选项',
    dockOpen: '点击查看用量',
    dockRefresh: '刷新',
    dockFiveHour: '5h 剩 {percent}%',
    dockWeekly: '每周剩 {percent}%',
    dockCredits: '剩余 credits: {count}',
    dockFetched: '获取时间：{time}',
    dockExpired: '{cycle}待刷新',
    dockStale: '上次结果',
    dockQuotaWeekly: '每周额度',
    login: '登录',
    loggingInShort: '登录中…',
    loggingInDetail: '正在通过 Google 官方 Antigravity CLI 发起登录，请在浏览器完成授权；完成后会自动连接。',
    logout: '退出登录',
    loggingOutShort: '退出中…',
    logoutConfirm: '确定退出 Google Antigravity 登录吗？这会同时退出本机官方 agy / Antigravity 的登录态。',
    cancel: '取消',
    authFailed: '操作未完成，请重试。',
    scheduleLabel: '允许定时任务触发 Antigravity 会话',
    scheduleHint: '仅放行本机 DSH 定时任务。',
    scheduleSaveFailed: '无法保存定时执行设置。',
    goalLabel: '允许目标模式（/goal）自动续跑',
    goalHint: '放行本机 DSH /goal 续跑，仍拦截 webhook。',
    goalSaveFailed: '无法保存目标续跑设置。',
  },
  en: {
    title: 'Google Antigravity',
    loading: 'Checking your local Google subscription…',
    loadingShort: 'Checking…',
    ready: 'Connected. Choose a model under Google Antigravity in the chat model menu.',
    readyWithCount: 'Connected ({count} available models). Choose a model under Google Antigravity in the chat model menu.',
    readyShort: 'Connected',
    'signed-out': 'Not signed in. Click Log in to launch Google’s official Antigravity CLI browser sign-in (DSH never reads credentials).',
    'signed-outShort': 'Not signed in',
    'missing-cli': 'No usable agy.exe was found. Install the official CLI or check its path.',
    'missing-cliShort': 'CLI not found',
    unavailable: 'Could not connect to Google Antigravity. Check your local proxy and try again.',
    unavailableShort: 'Unavailable',
    retry: 'Check again',
    quotaSectionTitle: 'Subscription quota',
    refreshQuota: 'Refresh quota',
    openingQuota: 'Checking quota…',
    quotaUpdated: 'Quota updated',
    quotaFailed: 'Could not check Google quota. Check CLI sign-in and proxy settings, then retry.',
    quotaStale: 'Refresh failed. Showing the last successful check.',
    quotaGemini: 'Gemini models',
    quotaClaudeGpt: 'Claude / GPT models',
    quotaWeekly: 'Weekly quota',
    quotaFiveHour: '5-hour quota',
    quotaRemaining: '{percent}% remaining',
    quotaToday: 'today at {time}',
    quotaReset: 'Resets {time}',
    quotaResetUnknown: 'Reset time unknown',
    quotaCredits: 'G1 Credits balance',
    quotaFetched: 'Updated {time}',
    quotaResetPassed: 'Reset time passed; refresh to check',
    quotaUpgrade: 'See upgrade options',
    dockOpen: 'Check usage',
    dockRefresh: 'Refresh',
    dockFiveHour: '5h: {percent}% left',
    dockWeekly: 'Weekly: {percent}% left',
    dockCredits: 'Remaining credits: {count}',
    dockFetched: 'Fetched at: {time}',
    dockExpired: '{cycle}: refresh to check',
    dockStale: 'Last result',
    dockQuotaWeekly: 'Weekly quota',
    login: 'Log in',
    loggingInShort: 'Signing in…',
    loggingInDetail: 'Signing in via Google’s official Antigravity CLI. Complete authorization in your browser to connect.',
    logout: 'Log out',
    loggingOutShort: 'Signing out…',
    logoutConfirm: 'Log out of Google Antigravity? This also signs out the official local agy / Antigravity CLI session.',
    cancel: 'Cancel',
    authFailed: 'Operation did not complete. Please try again.',
    scheduleLabel: 'Allow scheduled tasks to trigger Antigravity sessions',
    scheduleHint: 'Only local DSH scheduled tasks.',
    scheduleSaveFailed: 'Could not save the schedule setting.',
    goalLabel: 'Allow automatic goal continuation (/goal)',
    goalHint: 'Allow local DSH /goal rounds; webhooks stay blocked.',
    goalSaveFailed: 'Could not save the goal continuation setting.',
  },
};

function installAgyClient(ctx) {
  const quotaState = createAgyQuotaState(agySection);
  ctx.effect(() => ctx.locale.register(agySection, agyCopy), 'Antigravity status texts');
  ctx.on('connection/reset', quotaState.clear);
  ctx.effect(() => quotaState.clear, 'Antigravity quota cleanup');
  return quotaState;
}

function fallbackAgyTranslate(key, params) {
  return (agyCopy.en[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ''));
}

function normalizeAgyResult(result) {
  const status = result?.value?.status;
  const modelCount = typeof result?.value?.modelCount === 'number' ? result.value.modelCount : 0;
  const valid = result?.ok === true && ['ready', 'signed-out', 'missing-cli', 'unavailable'].includes(status);
  return valid ? { status, modelCount } : { status: 'unavailable', modelCount: 0 };
}

function useEnhancedGoogleStatus(rpc, quotaState, remote) {
  const [state, setState] = react.useState();
  const [busy, setBusy] = react.useState();
  const [error, setError] = react.useState();
  const quota = react.useSyncExternalStore(quotaState.subscribe, quotaState.getSnapshot);
  const actionAbort = react.useRef(null);
  const statusAbort = react.useRef(null);
  const readStatus = react.useCallback((action = 'status') => {
    if (!rpc || actionAbort.current) return;
    statusAbort.current?.abort();
    const controller = new AbortController();
    statusAbort.current = controller;
    const { signal } = controller;
    Promise.resolve().then(() => {
      if (!signal.aborted) return rpc.call('/api', agySection, { action }, signal);
    }).then(result => {
      if (signal.aborted) return;
      const next = normalizeAgyResult(result);
      if (next.status === 'signed-out' || next.status === 'missing-cli') quotaState.clear();
      setState(next);
    }, () => {
      if (!signal.aborted) setState({ status: 'unavailable', modelCount: 0 });
    });
  }, [rpc, quotaState]);

  react.useEffect(() => {
    if (!rpc) return;
    const off = remote?.$on?.('llm/models-updated', provider => {
      if (provider === 'antigravity') readStatus();
    });
    readStatus();
    return () => { off?.(); statusAbort.current?.abort(); };
  }, [rpc, remote, readStatus]);

  react.useEffect(() => () => {
    actionAbort.current?.abort();
    actionAbort.current = null;
  }, []);

  const recheck = react.useCallback(() => {
    setError(undefined);
    setState(undefined);
    readStatus('inspect');
  }, [readStatus]);

  const runAction = react.useCallback(async (action) => {
    if (!rpc || actionAbort.current) return;
    const controller = new AbortController();
    statusAbort.current?.abort();
    actionAbort.current = controller;
    setBusy(action);
    setError(undefined);
    try {
      const result = await rpc.call('/api', agySection, { action }, controller.signal);
      if (controller.signal.aborted) return;
      if (result?.ok === true) {
        quotaState.clear();
        setState(normalizeAgyResult(result));
      } else {
        setError(result?.error?.message || true);
      }
    } catch (err) {
      if (!controller.signal.aborted) setError((err instanceof Error && err.message) || true);
    } finally {
      if (actionAbort.current === controller) {
        actionAbort.current = null;
        setBusy(undefined);
      }
    }
  }, [rpc, quotaState]);

  const cancelAuth = react.useCallback(() => {
    actionAbort.current?.abort();
    actionAbort.current = null;
    setBusy(undefined);
  }, []);

  const checkQuota = react.useCallback(force => {
    if (!actionAbort.current) void quotaState.query(rpc, { force, maxAgeMs: AGY_QUOTA_VIEW_MAX_AGE_MS });
  }, [rpc, quotaState]);

  return {
    status: state?.status,
    modelCount: state?.modelCount ?? 0,
    checking: state === undefined,
    connected: state?.status === 'ready',
    busy: busy ?? (quota.busy ? 'quota' : undefined),
    error,
    quota: quota.quota,
    quotaFailed: quota.failed,
    recheck,
    login: () => runAction('login'),
    logout: () => runAction('logout'),
    checkQuota,
    cancelAuth,
  };
}

const agyQuotaCss = `
.dsh-agy-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.dsh-agy-hero {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
  padding: 0 2px;
}
.dsh-agy-hero-text {
  margin: 0;
  flex: 1 1 240px;
  font-size: 12px;
  line-height: 1.55;
  color: var(--dsw-alias-label-secondary);
}
.dsh-agy-hero-text[role="alert"] {
  color: var(--dsw-alias-state-error-primary, #b42318);
}
.dsh-agy-hero-actions {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}
.dsh-subscriptions-settings button.dsh-agy-btn-danger:hover:not(:disabled) {
  border-color: var(--dsw-alias-state-error-primary, #b42318);
  color: var(--dsw-alias-state-error-primary, #b42318);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #b42318) 8%, transparent);
}
.dsh-agy-card {
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2));
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.dsh-agy-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}
.dsh-agy-card-head:not(:last-child) {
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  padding-bottom: 10px;
}
.dsh-agy-card-head-main {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  min-width: 0;
}
.dsh-agy-card-title {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh-subscriptions-settings .dsh-agy-quota-feedback {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
}
.dsh-subscriptions-settings .dsh-agy-quota-feedback:empty {
  display: none;
}
.dsh-subscriptions-settings button.dsh-agy-refresh-btn {
  min-height: 26px;
  padding: 0 10px;
  font-size: 12px;
  line-height: 18px;
  border-radius: var(--dsw-radius-sm, 6px);
}
.dsh-subscriptions-settings button.dsh-agy-refresh-btn[aria-disabled="true"] {
  opacity: 0.42;
  cursor: default;
}
.dsh-agy-switches {
  padding: 2px 14px;
  gap: 0;
}
.dsh-agy-switch-item {
  padding: 10px 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dsh-agy-switch-item + .dsh-agy-switch-item {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh-subscriptions-settings label.dsh-agy-switch-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  width: 100%;
  font-size: 13px;
  line-height: 20px;
  cursor: pointer;
}
.dsh-agy-switch-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dsh-agy-switch-title {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh-subscriptions-settings .dsh-agy-switch-hint {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-subscriptions-settings input[type="checkbox"].dsh-agy-switch {
  appearance: none;
  -webkit-appearance: none;
  position: relative;
  flex: 0 0 auto;
  width: 34px;
  height: 20px;
  margin: 0;
  border: 0;
  border-radius: 999px;
  background: var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.35));
  transition: background-color 180ms ease;
  cursor: inherit;
}
.dsh-subscriptions-settings input[type="checkbox"].dsh-agy-switch::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
  transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
.dsh-subscriptions-settings input[type="checkbox"].dsh-agy-switch:checked {
  background: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, #2563eb));
}
.dsh-subscriptions-settings input[type="checkbox"].dsh-agy-switch:checked::after {
  transform: translateX(14px);
}
.dsh-agy-quota, .dsh-agy-quota-group { display: grid; gap: 8px; min-width: 0; }
.dsh-agy-quota { gap: 12px; }
.dsh-agy-quota-group + .dsh-agy-quota-group {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  padding-top: 12px;
}
.dsh-agy-quota-heading {
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh-agy-quota-window { display: grid; gap: 5px; }
.dsh-agy-quota-line, .dsh-agy-quota-footer {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  gap: 4px 12px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-agy-quota-summary {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0;
  margin-inline-start: auto;
  text-align: right;
}
.dsh-agy-quota-percent {
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.dsh-agy-quota-sep {
  margin: 0 5px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-agy-quota-summary small, .dsh-agy-quota-footer small {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
.dsh-agy-quota-track {
  height: 6px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--dsw-alias-border-l2);
}
.dsh-agy-quota-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 240ms ease;
}
.dsh-agy-quota-footer {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  padding-top: 10px;
  align-items: center;
}
.dsh-agy-quota-credits {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  color: var(--dsw-alias-label-secondary);
  font-weight: 500;
}
.dsh-agy-quota-upgrade {
  margin-inline-start: 8px;
  color: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, inherit));
  text-decoration: none;
  font-weight: 500;
}
.dsh-agy-quota-upgrade:hover {
  text-decoration: underline;
}
`;

function agyQuotaTime(value, today, t, reset = false) {
  const date = new Date(value);
  const pad = n => String(n).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.toDateString() !== today.toDateString()) return `${date.getMonth() + 1}/${date.getDate()} ${time}`;
  return reset ? t('quotaToday', { time }) : time;
}

function agyQuotaCycle(label) {
  return /\bweekly limit(?: remaining)?$/iu.test(label) ? 'weekly'
    : /\b(?:five hour|5-hour) limit(?: remaining)?$/iu.test(label) ? 'fiveHour' : undefined;
}

function agyQuotaGroup(group) {
  return /^gemini(?: models)?$/i.test(group) ? 'quotaGemini'
    : /^claude and gpt models$/i.test(group) ? 'quotaClaudeGpt' : group;
}

function AgyQuotaWindows({ quota, t, today, dock = false }) {
  const h = react.createElement;
  const groups = new Map();
  for (const row of quota.windows) {
    const key = agyQuotaGroup(row.group);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const ordered = [...groups].sort(([a], [b]) => Number(b === 'quotaGemini') - Number(a === 'quotaGemini'));
  return h('div', { className: 'dsh-agy-quota' },
    ...ordered.map(([group, rows]) => {
      const heading = group === 'quotaGemini' || group === 'quotaClaudeGpt' ? t(group) : group;
      const priority = row => agyQuotaCycle(row.label) === 'fiveHour' ? 0 : agyQuotaCycle(row.label) === 'weekly' ? 1 : 2;
      const visibleRows = dock ? [...rows].sort((a, b) => priority(a) - priority(b)) : rows;
      return h('div', { key: group, className: 'dsh-agy-quota-group', role: 'group', 'aria-label': heading },
        h('div', { className: 'dsh-agy-quota-heading' }, heading),
        ...visibleRows.map(({ label, remainingPercent, resetAt }) => {
          const kind = agyQuotaCycle(label);
          const cycle = kind === 'weekly' ? t(dock ? 'dockQuotaWeekly' : 'quotaWeekly') : kind === 'fiveHour' ? t('quotaFiveHour') : label;
          const color = remainingPercent <= 10 ? 'var(--dsw-alias-state-error-primary)'
            : remainingPercent <= 30 ? 'var(--dsw-alias-state-warn-label)' : 'var(--dsw-alias-state-success-primary)';
          const resetTime = Date.parse(resetAt);
          const resetLabel = !Number.isFinite(resetTime) ? t('quotaResetUnknown')
            : resetTime <= today.getTime() ? t('quotaResetPassed')
              : t('quotaReset', { time: agyQuotaTime(resetAt, today, t, true) });
          return h('div', { key: label + resetAt, className: 'dsh-agy-quota-window' },
            h('div', { className: 'dsh-agy-quota-line' },
              h('span', null, cycle),
              h('span', { className: 'dsh-agy-quota-summary' },
                h('span', { className: 'dsh-agy-quota-percent', style: { color } }, dock ? t('quotaRemaining', { percent: remainingPercent }) : `${remainingPercent}%`),
                h('span', { className: 'dsh-agy-quota-sep', 'aria-hidden': true }, '·'),
                h('small', null, resetLabel))),
            h('div', { role: 'progressbar', 'aria-label': `${heading} · ${cycle}`, 'aria-valuenow': remainingPercent,
              'aria-valuetext': t('quotaRemaining', { percent: remainingPercent }),
              className: 'dsh-agy-quota-track' },
              h('div', { className: 'dsh-agy-quota-fill', style: { width: `${remainingPercent}%`, background: color } })));
        }));
    }));
}

function AgyQuotaCard({ quota, t }) {
  const h = react.createElement;
  const today = new Date();
  return h('div', { className: 'dsh-agy-quota' },
    h(AgyQuotaWindows, { quota, t, today }),
    h('div', { className: 'dsh-agy-quota-footer' },
      h('small', null, t('quotaFetched', { time: agyQuotaTime(quota.fetchedAt, today, t) })),
      h('small', { className: 'dsh-agy-quota-credits' }, t('quotaCredits'), ' ', quota.credits.remaining,
        quota.credits.upgradeUrl === 'https://antigravity.google/g1-upgrade' && h('a', {
          className: 'dsh-agy-quota-upgrade',
          href: quota.credits.upgradeUrl, target: '_blank', rel: 'noreferrer noopener',
        }, t('quotaUpgrade')))));
}

function AgyAutomationSetting({ rpc, t, id, kind }) {
  const h = react.createElement;
  const [enabled, setEnabled] = react.useState();
  const [pending, setPending] = react.useState(true);
  const [error, setError] = react.useState(false);
  const operation = react.useRef();
  const save = react.useCallback(async value => {
    if (!rpc || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setPending(true);
    setError(false);
    try {
      const result = await rpc.call('/api', agySection, value === undefined ? { action: `${kind}-status` }
        : { action: `set-${kind}`, enabled: value }, controller.signal);
      if (controller.signal.aborted) return;
      if (!result?.ok || typeof result.value?.enabled !== 'boolean') throw new Error('Automation configuration unavailable');
      setEnabled(result.value.enabled);
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (operation.current === controller) { operation.current = undefined; setPending(false); }
    }
  }, [rpc, kind]);
  react.useEffect(() => {
    void save();
    return () => { operation.current?.abort(); operation.current = undefined; };
  }, [save]);
  return h('div', { className: 'dsh-agy-switch-item' },
    h('label', { className: 'dsh-agy-switch-label' },
      h('span', { className: 'dsh-agy-switch-copy' },
        h('span', { className: 'dsh-agy-switch-title' }, t(`${kind}Label`)),
        h('span', { id, className: 'dsh-agy-switch-hint' }, t(`${kind}Hint`))),
      h('input', { className: 'dsh-agy-switch', type: 'checkbox', role: 'switch', 'aria-describedby': id, checked: enabled === true,
        disabled: !rpc || pending || enabled === undefined, onChange: event => { void save(event.currentTarget.checked); } })),
    error && h('p', { role: 'alert', style: styles$5.errorLine }, t(`${kind}SaveFailed`)));
}

function EnhancedGoogleRow({ sectionId, state, open, toggle, t, agyT, rpc }) {
  const h = react.createElement;
  const titleId = `${sectionId}-antigravity`;
  const title = agyT('title');
  const status = state.status;
  const connected = status === 'ready';
  const checking = state.checking;
  const busy = state.busy;
  const accountBusy = busy && busy !== 'quota';
  const rowState = checking || accountBusy ? 'busy' : connected ? 'connected' : 'idle';
  const dotBg = checking || accountBusy
    ? 'var(--dsw-alias-state-warn-label)'
    : connected
      ? 'var(--dsw-alias-state-success-primary)'
      : 'var(--dsw-alias-label-dimmed)';
  const shortStatus = busy === 'login'
    ? agyT('loggingInShort')
    : busy === 'logout'
      ? agyT('loggingOutShort')
      : checking
        ? agyT('loadingShort')
        : agyT(`${status}Short`);
  const detailText = busy === 'login'
    ? agyT('loggingInDetail')
    : checking
      ? agyT('loading')
      : connected && state.modelCount > 0
        ? agyT('readyWithCount', { count: state.modelCount })
        : agyT(status);
  const expanded = open || busy === 'login';
  const checkQuota = state.checkQuota;
  react.useEffect(() => {
    if (expanded && connected) checkQuota(false);
  }, [expanded, connected, checkQuota]);
  const quotaEnabled = connected && !checking && !busy;
  const errorText = state.error === true ? agyT('authFailed') : state.error;

  const onLogout = () => {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(agyT('logoutConfirm'))) return;
    void state.logout();
  };

  return h('li', {
    id: `${titleId}-row`,
    tabIndex: -1,
    className: 'dsh-enhanced-subscription-row',
    'data-subscription-provider': 'antigravity',
    'aria-labelledby': titleId,
  },
  h('div', { className: 'dsh-enhanced-subscription-head' },
    h('div', { className: 'dsh-enhanced-subscription-identity' },
      h('span', { id: titleId, className: 'dsh-enhanced-subscription-name' }, title),
      h('span', { role: 'status', className: 'dsh-enhanced-subscription-state', 'data-state': rowState },
        h('span', { 'aria-hidden': true, style: { ...styles$5.dot, background: dotBg } }),
        shortStatus)),
    h('div', { className: 'dsh-enhanced-subscription-actions' },
      busy === 'login' && h('button', {
        type: 'button',
        onClick: state.cancelAuth,
      }, agyT('cancel')),
      !busy && !checking && status === 'signed-out' && h('button', {
        type: 'button',
        onClick: state.login,
      }, agyT('login')),
      !busy && !connected && status !== 'signed-out' && h('button', {
        type: 'button',
        disabled: checking,
        onClick: state.recheck,
      }, agyT('retry')),
      !accountBusy && h('button', {
        id: `${titleId}-manage`,
        type: 'button',
        onClick: toggle,
        'aria-expanded': expanded,
        ...(expanded ? { 'aria-controls': `${titleId}-body` } : {}),
        'aria-label': t(expanded ? 'enhancedCollapseLabel' : 'enhancedManageLabel', { name: title }),
      }, t(expanded ? 'enhancedCollapse' : 'enhancedManage')))),
  errorText && h('p', { role: 'alert', style: { ...styles$5.errorLine, overflowWrap: 'anywhere' } }, errorText),
  expanded && h('div', { id: `${titleId}-body`, className: 'dsh-enhanced-subscription-body' },
    h('div', { className: 'dsh-agy-panel' },
      h('div', { className: 'dsh-agy-hero' },
        h('p', { role: status === 'unavailable' ? 'alert' : 'status', className: 'dsh-agy-hero-text' }, detailText),
        h('div', { className: 'dsh-agy-hero-actions' },
          status === 'signed-out' && !busy && h('button', {
            type: 'button',
            className: 'dsh-subscription-primary',
            onClick: state.login,
          }, agyT('login')),
          h('button', {
            type: 'button',
            disabled: checking || Boolean(busy),
            onClick: state.recheck,
          }, agyT('retry')),
          connected && h('button', {
            type: 'button',
            className: 'dsh-agy-btn-danger',
            disabled: checking || Boolean(busy),
            onClick: onLogout,
          }, agyT('logout')))),
      connected && h('div', { className: 'dsh-agy-card' },
        h('div', { className: 'dsh-agy-card-head' },
          h('div', { className: 'dsh-agy-card-head-main' },
            h('span', { className: 'dsh-agy-card-title' }, agyT('quotaSectionTitle')),
            h('p', {
              role: 'status', 'aria-atomic': true,
              className: 'dsh-agy-quota-feedback',
              style: busy !== 'quota' && state.quotaFailed ? styles$5.errorLine : styles$5.statusLine,
            }, busy === 'quota' ? agyT('openingQuota') : state.quotaFailed ? agyT(state.quota ? 'quotaStale' : 'quotaFailed')
              : state.quota ? agyT('quotaUpdated') : null)),
          h('button', {
            type: 'button',
            className: 'dsh-agy-refresh-btn',
            'aria-disabled': !quotaEnabled,
            onClick: () => { if (quotaEnabled) checkQuota(true); },
          }, agyT('refreshQuota'))),
        state.quota && h(AgyQuotaCard, { quota: state.quota, t: agyT })),
      h('div', { className: 'dsh-agy-card dsh-agy-switches' },
        h(AgyAutomationSetting, { rpc, t: agyT, kind: 'schedule', id: `${titleId}-schedule-hint` }),
        h(AgyAutomationSetting, { rpc, t: agyT, kind: 'goal', id: `${titleId}-goal-hint` })))));
}
