import { join } from 'node:path';
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths';
import { AGY_API, AGY_LOOPBACK, agyConnectionInject, exactKeys, installAgyWitness, readAgyEnvelope } from './agy-ingress.js';
import { GOOGLE, mountLocalGoogle } from './agy-local-host.js';
import { createLocalAgy } from './agy-local-runtime.js';
import { defaultOn, installAgyLineage } from './agy-local-lineage.js';
import { installScheduleAdmission } from './agy-local-schedule.js';

export const name = 'subscriptions-enhanced-google-local';
export const inject = ['llm', 'agents', ...agyConnectionInject, 'tools'];
const headers = { 'cache-control': 'no-store' };


export function apply(ctx, config = {}, makeRuntime = createLocalAgy) {
  const enabled = AGY_LOOPBACK.test(ctx.webServer.host ?? '');
  const witness = installAgyWitness(ctx);
  let google, schedule, cardsUntil = 0;
  const scheduleEnabled = () => defaultOn(config.allowScheduledTasks);
  const goalEnabled = () => defaultOn(config.allowGoalContinuation);
  const pluginRemindersEnabled = () => defaultOn(config.allowPluginReminders);
  // The desktop browser advertises presentation support only. The capability
  // cannot authorize a prompt, change a tool set or read any session data.
  let appendDisplayRecord;
  const loadDisplayRecord = enabled
    ? import('@deepseek-ai/dsh-session').then(session => session.appendPluginRecord ? session : import('@deepseek-ai/dsh-session-store'))
      .then(({ appendPluginRecord }) => {
        if (typeof appendPluginRecord === 'function') appendDisplayRecord = appendPluginRecord;
        return appendDisplayRecord;
      }).catch(() => undefined)
    : Promise.resolve(undefined);
  if (enabled) {
    const home = resolveDshHome();
    const dataDir = config.dataDir || join(process.env.DSH_PROFILE_DIR || home, 'plugin-data', 'subscriptions-enhanced', 'agy');
    schedule = installScheduleAdmission(ctx, dataDir, scheduleEnabled, ctx.get?.('profileContext')?.dir ?? process.env.DSH_PROFILE_DIR, config.scheduleFiles);
    const authorize = installAgyLineage(ctx, (agent, message) => google?.matchesBackground(agent, message), scheduleEnabled,
      (agent, message) => google?.matchesScheduledBackground(agent, message), schedule, goalEnabled,
      (...args) => appendDisplayRecord?.(...args), pluginRemindersEnabled);
    ctx.tools?.guard?.(exec => {
      if (!exec.agent || !authorize.isAgy(exec.agent)) return;
      if (authorize.isScheduled(exec.agent) && !scheduleEnabled()) return 'Antigravity 定时执行已关闭。';
      if (authorize.isGoal(exec.agent) && !goalEnabled()) return 'Antigravity 目标续跑已关闭。';
      if (authorize.isPluginReminder(exec.agent) && !pluginRemindersEnabled()) return 'Antigravity 本机插件事件唤醒已关闭。';
    });
    try {
      google = mountLocalGoogle(ctx, { ...config, dataDir, scheduleEnabled, goalEnabled, pluginRemindersEnabled,
        toolCards: scheduled => scheduled || cardsUntil > Date.now() ? appendDisplayRecord : undefined }, makeRuntime({ ...config,
        dataDir,
        agentsFile: config.agentsFile ?? join(home, 'AGENTS.md'),
      }), authorize);
      authorize.transfer();
    } catch (error) {
      authorize.dispose();
      throw error;
    }
    ctx.provide?.('antigravityQuota', { peek: google.peekQuota, publicRoutes: google.publicRoutes,
      health: google.peekHealth, remotePeek: google.peekRemoteQuota, refresh: google.fetchQuota,
      refreshInBackground: google.refreshQuotaInBackground });
    updateAutomation();
  }
  function updateAutomation() {
    schedule?.toggle();
    if (!scheduleEnabled()) google?.stopAutomation(true);
    if (!goalEnabled()) google?.stopAutomation('goal');
    if (!pluginRemindersEnabled()) google?.stopAutomation('plugin-reminder');
  }
  ctx.on('subscriptions-enhanced/schedule-config', updateAutomation);
  ctx.connection.fetch.register({ path: AGY_API, methods: ['POST'], requestBody: 'streaming', async fetch(request) {
    const privileged = witness.take('bridge');
    if ((!privileged && !witness.take('presentation')) || request.signal.aborted) return new Response(null, { status: 403, headers });
    let input;
    try { input = await readAgyEnvelope(request); }
    catch { return new Response(null, { status: 400, headers }); }
    const { rpcId, payload } = input;
    const { action } = payload ?? {};
    const setting = action === 'set-schedule' || action === 'schedule-status' ? 'allowScheduledTasks'
      : action === 'set-goal' || action === 'goal-status' ? 'allowGoalContinuation' : undefined;
    const changeSetting = setting && action.startsWith('set-');
    if (!exactKeys(payload, changeSetting ? ['action', 'enabled'] : ['action'])
      || (!setting && !['status', 'inspect', 'login', 'logout', 'quota', 'tool-cards-v1'].includes(action))
      || (changeSetting && typeof payload.enabled !== 'boolean')) return new Response(null, { status: 400, headers });
    if (action === 'tool-cards-v1') {
      const writer = appendDisplayRecord ?? await loadDisplayRecord;
      if (writer) cardsUntil = Date.now() + 90_000;
      return Response.json({ type: 'server-response', rpcId, result: { ok: true, value: { enabled: Boolean(writer) } } }, { headers });
    }
    if (!privileged) return new Response(null, { status: 403, headers });
    if (setting) {
      const owner = config.configOwner;
      const entry = owner?.fiber.entry;
      const editor = owner?.get('configEditor');
      const reply = result => Response.json({ type: 'server-response', rpcId, result }, { headers });
      if (!entry || !editor) return reply({ ok: false, error: { code: 'AGY_CONFIG_UNAVAILABLE', message: '当前配置不可保存。' } });
      try {
        if (changeSetting) {
          await editor.edit(entry, current => ({ ...current, google: { ...current.google, [setting]: payload.enabled } }));
          updateAutomation();
        }
        return reply({ ok: true, value: { enabled: defaultOn(config[setting]) } });
      } catch {
        return reply({ ok: false, error: { code: 'AGY_CONFIG_SAVE_FAILED', message: '无法保存 Antigravity 自动续跑设置。' } });
      }
    }
    if (!google) {
      if (action !== 'status' && action !== 'inspect') {
        return Response.json({ type: 'server-response', rpcId, result: { ok: false, error: { code: 'AGY_UNAVAILABLE', message: '本机 Google Antigravity 接入不可用。' } } }, { headers });
      }
      return Response.json({ type: 'server-response', rpcId, result: { ok: true, value: { status: 'unavailable', modelCount: 0 } } }, { headers });
    }
    try {
      let value;
      switch (action) {
        case 'quota': value = await google.fetchQuota(request.signal); break;
        case 'login': value = await google.login(request.signal); break;
        case 'logout': value = await google.logout(request.signal); break;
        default: value = await google.inspect(action === 'inspect');
      }
      return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } }, { headers });
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'AGY_AUTH_FAILED';
      const message = error instanceof Error && error.message ? error.message : 'Google Antigravity 操作未完成。';
      return Response.json({ type: 'server-response', rpcId, result: { ok: false, error: { code, message } } }, { headers });
    }
  } });
}
