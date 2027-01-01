import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context, Service } from '@deepseek-ai/cordis';
import { AgentRegistry } from '@deepseek-ai/dsh-agent';
import { AgentLoop } from '@deepseek-ai/dsh-agent-loop';
import { createUserMessage, LlmRuntime } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { SessionStore } from '@deepseek-ai/dsh-session-store';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection';
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import { ToolsService } from '@deepseek-ai/dsh-tools';
import * as NativeTools from '@deepseek-ai/dsh-tool-registry-native';
import Commands from '@deepseek-ai/dsh-commands';
import Basic from '@deepseek-ai/dsh-compaction-basic';
import * as subscriptions from '../lib/index.js';
import { windowFile, loadWindow, saveWindow } from '../lib/session-window.js';

const model = 'gpt-6.3-astra';
const selection = { provider: 'codex', model };
test('real Codex driver: per-session request, automatic pressure, command/tool, pool ceiling and resume', {timeout:30000}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-context-fixture-')));
  const old = { DSH_HOME: process.env.DSH_HOME, DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR };
  const ctx = new Context(), handles = new Set(), sent = [], unexpected = [], errors = [];
  t.after(async () => {
    try {
      for (const h of handles) await h.dispose();
      await ctx.fiber.dispose();
    } finally {
      for (const [k,v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      await rm(root, { recursive:true, force:true });
    }
  });
  process.env.DSH_HOME = process.env.DSH_PROFILE_DIR = root;
  const dir = join(root,'plugins','subscriptions');
  await mkdir(dir, {recursive:true});
  const accounts = Object.fromEntries(['one','two'].map(id => [id, {accountId:id,accessToken:'fake-'+id,refreshToken:'fake',expiresAt:Date.now()+3600000}]));
  await writeFile(join(dir,'auth.json'), JSON.stringify({codex:{default:'one',accounts}}));
  const prefs = join(dir,'provider-settings.json');
  const original = JSON.stringify({providers:{codex:{}},toolHistory:[]});
  await writeFile(prefs, original);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const {hostname, pathname} = new URL(url);
    if (hostname==='registry.npmjs.org') return Response.json({version:'9.0.0'});
    if (pathname.endsWith('/models')) return Response.json({models:[
      {slug:model, context_window:272000, max_context_window:872000},
      {slug:'other', context_window:200000, max_context_window:init.headers['chatgpt-account-id']==='two'?350000:500000},
    ]});
    if (pathname.endsWith('/usage')) return Response.json({credits:{balance:0},rate_limit:{primary_window:{used_percent:1,reset_at:Date.now()/1000+600}}});
    if (pathname.endsWith('/rate-limit-reset-credits')) return Response.json({credits:[]});
    if (pathname.endsWith('/codex/responses')) {
      sent.push(ctx.agents.currentInitiator()?.id);
      return new Response('data: {"type":"response.output_text.delta","item_id":"m1","delta":"fixture"}\n\ndata: {"type":"response.completed"}\n\n',{headers:{'content-type':'text/event-stream'}});
    }
    unexpected.push(pathname); throw new Error('unexpected synthetic endpoint');
  });
  ctx.provide('profileContext',{dir:root});
  const mount = async (plugin, config) => {
    const f = ctx.plugin(plugin,config); await f.await(); assert.equal(f.state,2, f.name); return f;
  };
  for (const plugin of [SessionData,SessionStore,SessionProjectionRegistry]) await mount(plugin);
  await mount(Jsonl,{root:join(root,'jsonl'),compression:'none'});
  for (const plugin of [AgentRegistry,LlmRuntime,SystemPrompt,ToolsService,NativeTools,Commands,AgentLoop]) await mount(plugin,{});
  // Observe the real engine crossing its threshold, with no costly summary request.
  const pressure = [], totals = new Map();
  await mount({apply(scope) {
    scope.on('agent/error', ({error})=>errors.push(error.message),{global:true});
    Object.assign(new Service(scope,'connection',true),{fetch:{register(){return ()=>{};}}});
    scope.provide('tokenMeter',{measure(session){return {totalTokens:totals.get(session.id)??0,get nodes(){pressure.push(session.id);return [];}};}});
  }});
  await mount(Basic,{});
  const start = () => mount(subscriptions,{providers:['codex'],remoteQuotaPort:0,google:{executable:join(root,'absent.exe')},
    pool:{tiers:{alias:[selection]}, families:{mixed:[selection,{provider:'codex',model:'other'}]}}});
  let bundle = await start();
  const create = async (id,parent) => {
    const h = await ctx.agents.create({sessionId:SessionId(id),agentOptions:selection,...parent && {meta:{origin:'subagent',parentSession:parent.id,delegationDepth:1}}});
    handles.add(h); return h.agent;
  };
  let research = await create('research');
  const advisor = await create('advisor'), child = await create('child',research);
  const command = async (a,args='') => (await ctx.commands.execute(a,('/window '+args).trim(),[],new AbortController().signal)).result;
  const turn = async (agent,expected) => {
    agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'synthetic'}]}));
    await agent.whenIdle();
    assert.deepEqual(unexpected,[]); assert.deepEqual(errors,[]);
    const end = agent.session.snapshotEvents().at(-1);
    assert.equal(end.data.reason?.kind,'completed',JSON.stringify(end.data.reason));
    assert.equal(agent.session.requestContext().contextWindow,expected,agent.id);
  };
  assert.equal((await command(research,'max')).kind,'success');
  assert.equal((await command(advisor,'0')).kind,'error');
  const file = windowFile(root,research.id,model);
  assert.equal(await loadWindow(file),'max');
  const parallel = () => Promise.all([turn(research,872000),turn(advisor,272000),turn(child,272000)]);
  await parallel();
  assert.deepEqual(new Set(sent),new Set(['research','advisor','child']));
  assert.equal((await ctx.llm.resolveModelInfo('codex',model)).context.contextWindow,272000);
  totals.set(research.id,784799); totals.set(advisor.id,239231); totals.set(child.id,239232);
  await parallel(); assert.deepEqual([...new Set(pressure)],['child']);
  pressure.length=0; totals.set(research.id,784800);totals.set(advisor.id,239232);totals.delete(child.id);
  await parallel(); assert.deepEqual(new Set(pressure),new Set(['research','advisor'])); totals.clear();
  const oldHandle = [...handles].find(h=>h.agent===research);
  await oldHandle.dispose(); handles.delete(oldHandle); await bundle.dispose(); bundle=await start();
  const h = await ctx.agents.resume({resumeSessionId:research.id,agentOptions:selection});handles.add(h);research=h.agent;
  await parallel();
  assert.match((await command(research)).text,/872000/);
  research.model.select({...selection,model:'other'});await turn(research,200000);
  await command(research,'max');await turn(research,350000);
  research.model.select(selection);await turn(research,872000);
  const tool = ctx.tools.get('codex_session_window');
  const exec = {agent:research,signal:new AbortController().signal};
  assert.deepEqual(await tool.execute({},exec),await command(research));
  assert.equal((await tool.execute({value:'500k'},exec)).kind,'success');await turn(research,500000);
  await command(research,'reset');await turn(research,272000);
  assert.equal(await loadWindow(file),undefined);assert.equal(await readFile(prefs,'utf8'),original);
  await assert.rejects(saveWindow(file,1));
  await writeFile(file,'{');await turn(research,272000);assert.match((await command(research)).text,/window reset/);
  assert.equal((await command(research,'reset')).kind,'success');assert.equal(await loadWindow(file),undefined);
  for (const alias of ['alias','mixed']) {
    research.model.select({...selection,model:alias});
    assert.equal((await command(research,'max')).kind,'error');
    assert.equal(await loadWindow(windowFile(root,research.id,alias)),undefined);
  }
});
