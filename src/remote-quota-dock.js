const remoteQuotaCopy = {
  zh: {
    remoteQuotaHost: '归属主机：{host}', remoteQuotaUnknownHost: '远端主机', remoteQuotaRefresh: '刷新',
    remoteQuotaLoading: '正在读取远端额度…', remoteQuotaRefreshing: '远端正在刷新额度…', remoteQuotaUnavailableShort: '额度不可用',
    remoteQuotaOffline: '远端主机离线。', remoteQuotaPort: '请在远端主机的 Remote 设置中，将端口 {port} 加入 loopback.ports。',
    remoteQuotaService: '远端主机的订阅插件尚未升级，或本地额度服务未启动。',
    remoteQuotaTimeout: '读取远端额度超时，可再次刷新。', remoteQuotaUnavailable: '无法读取远端额度。',
    remoteQuotaNeedsEnhanced: '启用 Remote Enhanced 后可查看此主机的额度。',
    remoteQuotaCached: '显示上次读取的额度。', remoteQuotaAccount: '账号 {number}',
  },
  en: {
    remoteQuotaHost: 'Session host: {host}', remoteQuotaUnknownHost: 'Remote host', remoteQuotaRefresh: 'Refresh',
    remoteQuotaLoading: 'Reading remote quota…', remoteQuotaRefreshing: 'The remote host is refreshing quota…', remoteQuotaUnavailableShort: 'Quota unavailable',
    remoteQuotaOffline: 'The remote host is offline.', remoteQuotaPort: 'On the remote host, add port {port} to loopback.ports in Remote settings.',
    remoteQuotaService: 'The remote host has not upgraded its subscription plugin, or its local quota service is not running.',
    remoteQuotaTimeout: 'The remote quota request timed out. Try refreshing again.', remoteQuotaUnavailable: 'Could not read remote quota.',
    remoteQuotaNeedsEnhanced: 'Enable Remote Enhanced to show quota for this host.',
    remoteQuotaCached: 'Showing the last quota snapshot.', remoteQuotaAccount: 'Account {number}',
  },
};

function RemoteQuotaHost({ owner, t }) {
  return react.createElement('p', { style: { ...styles.providerMeta, textAlign: 'left', margin: '4px 0', overflowWrap: 'anywhere' } },
    t('remoteQuotaHost', { host: owner.hostName || owner.hostId || t('remoteQuotaUnknownHost') }));
}

function RemoteQuotaStatus({ reason, port, cached, t }) {
  const key = {
    'host-offline': 'remoteQuotaOffline', 'port-not-allowed': 'remoteQuotaPort', 'service-unavailable': 'remoteQuotaService',
    timeout: 'remoteQuotaTimeout', unavailable: 'remoteQuotaUnavailable', 'needs-enhanced': 'remoteQuotaNeedsEnhanced',
  }[reason];
  return react.createElement('p', { role: 'status', style: { ...styles$5.errorLine, margin: '4px 0 8px' } },
    t(key, { port: port ?? REMOTE_QUOTA_CLIENT_PORT }), cached && ` ${t('remoteQuotaCached')}`);
}

function RemoteQuotaDock({ service, cache, sessionId, owner, model, t = fallbackRemoteQuotaTranslate, agyT = fallbackAgyTranslate }) {
  const mode = useUsageBadgeMode();
  const [recent, setRecent] = react.useState();
  const provider = model?.provider;
  const google = provider === 'antigravity';
  const selection = retainSubscriptionSelection(recent, model ?? undefined);
  react.useEffect(() => {
    if (model && remoteQuotaProviders.includes(model.provider)) setRecent(model);
  }, [model]);
  const visible = mode !== 'hidden' && (google || !!selection);
  const scope = google ? 'antigravity' : 'subscriptions';
  const targetProvider = google ? undefined : selection?.provider;
  const entry = cache.host(owner.hostId);
  const view = react.useSyncExternalStore(entry.subscribe, entry.getSnapshot);
  const watch = react.useRef();
  react.useEffect(() => {
    if (!visible || !service || !owner.hostId) return;
    const active = cache.watch(service, sessionId, owner.hostId, { scope, ...(targetProvider ? { provider: targetProvider } : {}) });
    watch.current = active;
    return () => { watch.current = undefined; active.dispose(); };
  }, [cache, service, visible, scope, targetProvider, sessionId, owner.hostId]);
  if (!visible) return null;
  const reason = service ? (!owner.hostId ? 'unavailable' : view.reason) : 'needs-enhanced';
  const remote = { owner: { ...owner, hostName: view.hostName || owner.hostName }, reason, port: view.port };
  const read = service ? () => { if (!view.busy && (!view.snapshot || view.reason)) watch.current?.read(); } : undefined;
  const refresh = service && owner.hostId ? () => watch.current?.refresh() : undefined;
  const busy = Boolean(refresh && (view.busy || view.refreshing || !view.snapshot && !reason));
  if (google) {
    const data = view.snapshot?.antigravity;
    const quota = data?.quota;
    return react.createElement(AgyUsageBadgeView, { visible, t, agyT, quota, busy,
      failed: data?.failed === true || !!reason && !!quota, stale: data?.status === 'stale' || !!reason,
      refresh, read, remote });
  }
  return react.createElement(RemoteSubscriptionUsageBadge, { key: targetProvider, t, selection, current: provider,
    remote, providers: view.snapshot?.subscriptions.providers ?? [], busy, refreshing: view.refreshing, refresh, read });
}

function fallbackRemoteQuotaTranslate(key, params) {
  const message = remoteQuotaCopy.en[key];
  return message === undefined ? fallbackTranslate(key, params) : message.replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ''));
}

function remoteUsageDisplays(providers, failed, t) {
  return providers.filter(row => remoteQuotaProviders.includes(row.provider) && row.accounts.length).map(({ provider, accounts }) => ({
    provider, name: PROVIDER_NAMES[provider], accounts: accounts.map((account, index) => {
      const windows = account.windows.map(({ kind, scope, usedPercent, resetsAt, durationMs }) => ({
        kind, scope, usedPercent, resetsAt: resetsAt ?? undefined, durationMs: durationMs ?? undefined,
      }));
      const supported = account.status !== 'unsupported';
      const loadFailed = account.loadFailed || failed && supported;
      const accountNumber = /^account-([1-9]\d*)$/u.exec(account.id)?.[1] ?? index + 1;
      return { key: account.id, account: t('remoteQuotaAccount', { number: accountNumber }), isDefault: account.isDefault,
        plan: account.plan ?? undefined, loadFailed, windows, usage: { supported, windows, fetchedAt: account.fetchedAt,
          retryAt: account.retryAt, stale: account.stale || account.status === 'stale' || failed,
          refreshFailed: account.refreshFailed || failed && supported } };
    }),
  }));
}

// Keep the local badge's RPC effects entirely out of remote sessions. Only its
// compact segment/panel styles and presentation helpers are shared here.
function RemoteSubscriptionUsageBadge({ t, selection, current, remote, providers, busy, refreshing, refresh, read }) {
  const h = react.createElement;
  const mode = useQuotaDisplayMode();
  useQuotaClock();
  const [open, setOpen] = react.useState(false);
  const [hover, setHover] = react.useState(false);
  const anchor = react.useRef(null), panel = react.useRef(null), trigger = react.useRef(null), refreshButton = react.useRef(null);
  const id = react.useId();
  const pos = enhancedAnchoredPosition({ open, anchorRef: anchor, panelRef: panel, gap: PANEL_GAP, margin: PANEL_MARGIN });
  enhancedDismissOutside(anchor, open, setOpen, panel);
  const placed = open && pos !== null;
  react.useLayoutEffect(() => { if (placed) refreshButton.current?.focus({ preventScroll: true }); }, [placed]);
  react.useEffect(() => {
    if (!open) return;
    const escape = event => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      if (panel.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
    };
    const focus = event => {
      if (!anchor.current?.contains(event.target) && !panel.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('keydown', escape);
    document.addEventListener('focusin', focus);
    return () => { document.removeEventListener('keydown', escape); document.removeEventListener('focusin', focus); };
  }, [open]);
  const displays = remoteUsageDisplays(providers, !!remote.reason, t);
  const collapsed = collapsedDisplays(displays, selection.provider)[0];
  const title = t('usageBadgeTitle');
  const label = collapsed ? `${compactSegment(collapsed, t, mode)}${remote.reason && collapsed.accounts.length > 1 ? ` · ${t('quotaStale')}` : ''}`
    : `${PROVIDER_NAMES[selection.provider]} · ${t(busy ? 'remoteQuotaLoading' : remote.reason ? 'remoteQuotaUnavailableShort' : 'usageEmpty')}`;
  return h('span', { ref: anchor, style: styles.anchor }, h('style', null, subscriptionChromeCss + agyDockCss),
    h('button', { ref: trigger, type: 'button', className: 'dsh-subscription-usage-pill',
      style: { ...styles.pill, ...(hover || open ? styles.pillActive : {}) }, 'aria-haspopup': 'dialog', 'aria-expanded': open,
      ...(open ? { 'aria-controls': id } : {}), 'aria-label': `${title} · ${label}`, title: `${title} · ${label}`,
      onMouseEnter: () => setHover(true), onMouseLeave: () => setHover(false), onClick: () => { setOpen(!open); if (!open) read?.(); },
    }, h(UsageBadgeIcon), h('span', { style: styles.label }, label)),
    open && react_dom.createPortal(h('div', { ref: panel, id, role: 'dialog', 'aria-labelledby': `${id}-title`,
      className: 'dsh-subscription-usage-panel', style: { ...styles.panel, ...(pos ?? MEASURE_STYLE) } },
    h('div', { style: { ...styles.title, alignItems: 'center' } },
      h('span', { id: `${id}-title`, style: styles.titleLabel }, h(UsageBadgeIcon), title),
      h('button', { ref: refreshButton, type: 'button', className: 'dsh-agy-dock-refresh', 'aria-disabled': busy || !refresh,
        onClick: () => { if (!busy) refresh?.(); } }, t('remoteQuotaRefresh'))),
    h(RemoteQuotaHost, { owner: remote.owner, t }), h('div', { style: styles.titleRule, 'aria-hidden': true }),
    remote.reason && h(RemoteQuotaStatus, { reason: remote.reason, port: remote.port, cached: displays.length > 0, t }),
    busy && h('p', { role: 'status', style: { ...styles$5.statusLine, margin: '4px 0 8px' } }, t(refreshing ? 'remoteQuotaRefreshing' : 'remoteQuotaLoading')),
    !busy && !remote.reason && !collapsed && h('p', { style: styles.providerMeta }, t('usageEmpty')),
    ...expandedDisplays(displays, selection.provider).map((display, index) => h('section', { key: display.provider, style: index ? styles.section : undefined },
      h('div', { style: styles.providerRow }, h('span', { style: styles.providerName }, display.name,
        display.provider === current && h('span', { style: styles.currentTag }, t('usageBadgeCurrent'))),
      display.accounts.length === 1 && h(AccountMeta, { account: { ...display.accounts[0], account: '' }, translate: t })),
      ...display.accounts.map((account, i) => h('div', { key: account.key, style: i ? styles.accountBlock : undefined },
        display.accounts.length > 1 && h('div', { style: styles.accountRow }, h(AccountMeta, { account, translate: t })),
        h(UsageFreshness, { usage: account.usage, failed: account.loadFailed, t }),
        account.windows.length > 0 && h(AccountWindows, { windows: account.windows,
          model: selection.provider === display.provider ? selection.model : undefined, translate: t, mode })))))), document.body));
}
