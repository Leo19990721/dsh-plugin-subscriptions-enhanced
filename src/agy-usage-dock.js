function agyDockRoute(model) {
  if (model?.current?.provider === 'antigravity') return model.routable === true ? 'antigravity' : 'hidden';
  if (!model || (!model.current && ['idle', 'loading', 'error'].includes(model.status))) return 'hidden';
  return 'legacy';
}

// The original badge remembers its last subscription for unrecognized providers.
// Do not mount it at all on Antigravity: no fallback Codex pill or legacy polling.
function ComposerSubscriptionUsage({ rpc, remote, composer, t, agyT, quotaState, sessionId, remoteQuotaClient, useAgyDockModel }) {
  const model = useAgyDockModel(readAgyDockModel);
  const [recent, remember] = react.useState();
  const view = react.useSyncExternalStore(composer.subscribe, composer.getSnapshot);
  const ownership = react.useSyncExternalStore(remoteQuotaClient.subscribe, remoteQuotaClient.getSnapshot);
  const owner = remoteQuotaOwner(ownership, sessionId);
  if (!owner) return null;
  if (owner.isRemote) {
    // Account options and model display names from the local RPC are not a fallback.
    // Remount on Session or Host switch; the previous request is aborted while
    // only the new owner's cached snapshot is eligible for this render.
    return react.createElement(RemoteQuotaDock, { key: JSON.stringify([owner.hostId, sessionId]), sessionId, owner,
      model: model?.current, service: ownership.service, cache: remoteQuotaClient.cache, t, agyT });
  }
  const route = agyDockRoute(model);
  if (route === 'hidden') return null;
  if (route === 'antigravity') return react.createElement(AgyUsageBadge, { key: sessionId, rpc, remote, t, agyT, quotaState });
  if (!view.active) return null;
  const key = JSON.stringify([sessionId, owner.hostId, view.epoch]);
  const legacySelection = [recent?.key === key ? recent.model : undefined, change => remember(previous => {
    const old = previous?.key === key ? previous.model : undefined;
    const next = typeof change === 'function' ? change(old) : change;
    return next === old ? previous : { key, model: next };
  })];
  return react.createElement(SubscriptionUsageBadge, { key, rpc, selection: model?.current ?? undefined, t, legacySelection });
}

const readAgyDockModel = model => model;

function agyDockSummary(quota, t, now = Date.now()) {
  if (!quota) return `${t('title')} · ${t('dockOpen')}`;
  const parts = [t('title')];
  const gemini = quota.windows.filter(row => agyQuotaGroup(row.group) === 'quotaGemini');
  for (const [kind, key, cycle] of [['fiveHour', 'dockFiveHour', 'quotaFiveHour'], ['weekly', 'dockWeekly', 'dockQuotaWeekly']]) {
    const row = gemini.find(row => agyQuotaCycle(row.label) === kind);
    if (row) parts.push(Date.parse(row.resetAt) <= now ? t('dockExpired', { cycle: t(cycle) })
      : t(key, { percent: row.remainingPercent }));
  }
  parts.push(t('dockCredits', { count: quota.credits.remaining }));
  return parts.join(' · ');
}

function agyDockTimestamp(value) {
  const date = new Date(value);
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const agyDockCss = `
.dsh-agy-dock-refresh {
  border: 0.5px solid var(--dsw-alias-border-l2);
  padding: 1px 7px;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-family: inherit;
  font-size: 11px;
  line-height: 16px;
  font-weight: 400;
  cursor: pointer;
}
.dsh-agy-dock-refresh:hover:not([aria-disabled="true"]) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-agy-dock-refresh[aria-disabled="true"] { opacity: 0.45; cursor: default; }
.dsh-agy-dock-refresh:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dsh-agy-dock-meta {
  display: grid;
  gap: 2px;
  margin-bottom: 10px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
`;

const AGY_QUOTA_DOCK_MAX_AGE_MS = 10 * 60_000;

function watchAgyDockQuota(rpc, quotaState, remote) {
  let timer, unsubscribe, offModels, statusRequest;
  const options = { maxAgeMs: AGY_QUOTA_DOCK_MAX_AGE_MS };
  const stopRefresh = () => {
    clearTimeout(timer);
    unsubscribe?.();
    unsubscribe = undefined;
  };
  const schedule = () => {
    clearTimeout(timer);
    const dueAt = quotaState.nextRefreshAt(options.maxAgeMs);
    if (dueAt !== Infinity) timer = setTimeout(check, Math.max(AGY_QUOTA_MIN_RETRY_MS, dueAt - Date.now()));
  };
  function check() {
    if (document.visibilityState === 'hidden') return;
    void quotaState.query(rpc, options);
    schedule();
  }
  async function readStatus() {
    stopRefresh();
    statusRequest?.abort();
    const request = new AbortController();
    statusRequest = request;
    const { signal } = request;
    // During recovery the native model directory retains the last routable IDs for sending.
    let result;
    try { result = await rpc.call('/api', agySection, { action: 'status' }, signal); }
    catch { return; }
    if (signal.aborted || document.visibilityState === 'hidden' || normalizeAgyResult(result).status !== 'ready') return;
    unsubscribe = quotaState.subscribe(schedule);
    check();
  }
  const stopWatching = () => {
    offModels?.();
    offModels = undefined;
    statusRequest?.abort();
    stopRefresh();
  };
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') stopWatching();
    else {
      offModels ??= remote?.$on?.('llm/models-updated', provider => {
        if (provider === 'antigravity') void readStatus();
      });
      void readStatus();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  onVisibility();
  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    stopWatching();
  };
}

function AgyUsageBadge({ rpc, remote, t = fallbackTranslate, agyT = fallbackAgyTranslate, quotaState }) {
  const mode = useUsageBadgeMode();
  const { quota, busy, failed } = react.useSyncExternalStore(quotaState.subscribe, quotaState.getSnapshot);
  const visible = mode !== 'hidden' && !!rpc;
  react.useEffect(() => {
    if (visible) return watchAgyDockQuota(rpc, quotaState, remote);
  }, [visible, rpc, quotaState, remote]);
  return AgyUsageBadgeView({ visible, t, agyT, quota, busy, failed, stale: failed,
    refresh: () => quotaState.query(rpc, { force: true }), read: () => quotaState.query(rpc, { maxAgeMs: AGY_QUOTA_VIEW_MAX_AGE_MS }) });
}

function AgyUsageBadgeView({ visible, t, agyT, quota, busy, failed, stale, refresh, read, remote }) {
  const h = react.createElement;
  const [open, setOpen] = react.useState(false);
  const [hover, setHover] = react.useState(false);
  const anchorRef = react.useRef(null);
  const triggerRef = react.useRef(null);
  const panelRef = react.useRef(null);
  const refreshRef = react.useRef(null);
  const panelId = react.useId();
  const showPanel = visible && open;
  const pos = enhancedAnchoredPosition({ open: showPanel, anchorRef, panelRef, gap: PANEL_GAP, margin: PANEL_MARGIN });
  enhancedDismissOutside(anchorRef, showPanel, setOpen, panelRef);
  const panelPlaced = showPanel && pos !== null;
  react.useLayoutEffect(() => {
    if (panelPlaced) refreshRef.current?.focus({ preventScroll: true });
  }, [panelPlaced]);
  react.useEffect(() => { if (!visible) setOpen(false); }, [visible]);
  react.useEffect(() => {
    if (!showPanel) return;
    const onKeyDown = event => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      if (panelRef.current?.contains(document.activeElement)) triggerRef.current?.focus({ preventScroll: true });
    };
    const onFocusIn = event => {
      if (!anchorRef.current?.contains(event.target) && !panelRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [showPanel]);
  if (!visible) return null;

  const title = t('usageBadgeTitle');
  // A local reset time is enough; this badge does not need a presentation timer either.
  const now = new Date();
  const label = !quota && busy ? `${agyT('title')} · ${agyT('openingQuota')}`
    : !quota && remote?.reason ? `${agyT('title')} · ${t('remoteQuotaUnavailableShort')}`
      : `${agyDockSummary(quota, agyT, now.getTime())}${quota && stale ? ` · ${agyT('dockStale')}` : ''}`;
  return h('span', { ref: anchorRef, style: styles.anchor },
    h('style', null, subscriptionChromeCss + agyQuotaCss + agyDockCss),
    h('button', {
      ref: triggerRef, type: 'button', className: 'dsh-subscription-usage-pill',
      style: { ...styles.pill, ...(hover || showPanel ? styles.pillActive : {}) },
      'aria-haspopup': 'dialog', 'aria-expanded': showPanel,
      ...(showPanel ? { 'aria-controls': panelId } : {}),
      'aria-label': `${title} · ${label}`, title: `${title} · ${label}`,
      onMouseEnter: () => setHover(true), onMouseLeave: () => setHover(false),
      onClick: () => {
        setOpen(!showPanel);
        if (!showPanel) read?.();
      },
    }, h(UsageBadgeIcon), h('span', { style: styles.label }, label)),
    showPanel && react_dom.createPortal(h('div', {
      id: panelId, role: 'dialog', 'aria-labelledby': `${panelId}-title`, ref: panelRef,
      className: 'dsh-subscription-usage-panel', style: { ...styles.panel, ...(pos ?? MEASURE_STYLE) },
    },
    h('div', { style: { ...styles.title, alignItems: 'center' } },
      h('span', { id: `${panelId}-title`, style: styles.titleLabel }, h(UsageBadgeIcon), title),
      h('button', {
        ref: refreshRef, type: 'button', className: 'dsh-agy-dock-refresh', 'aria-disabled': busy || !refresh,
        onClick: () => { if (!busy) refresh?.(); },
      }, agyT('dockRefresh'))),
    remote && h(RemoteQuotaHost, { owner: remote.owner, t }),
    h('div', { style: styles.titleRule, 'aria-hidden': true }),
    h('div', { style: styles.providerRow }, h('span', { style: styles.providerName },
      agyT('title'), h('span', { style: styles.currentTag }, t('usageBadgeCurrent')))),
    remote?.reason && h(RemoteQuotaStatus, { reason: remote.reason, port: remote.port, cached: !!quota, t }),
    (!remote?.reason || busy) && (busy || failed || stale) && h('div', {
      role: 'status', 'aria-atomic': true,
      style: { ...(failed && !busy ? styles$5.errorLine : styles$5.statusLine), marginBottom: quota ? 6 : 0 },
    }, busy ? agyT('openingQuota') : agyT(quota ? 'quotaStale' : 'quotaFailed')),
    quota && h(react.Fragment, null,
      h('div', { className: 'dsh-agy-dock-meta' },
        h('div', null, agyT('dockFetched', { time: agyDockTimestamp(quota.fetchedAt) })),
        h('div', null, agyT('dockCredits', { count: quota.credits.remaining }))),
      h(AgyQuotaWindows, { quota, t: agyT, today: now, dock: true }))), document.body));
}
