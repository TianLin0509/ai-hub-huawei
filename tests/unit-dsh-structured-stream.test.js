'use strict';
// 黄区实测 DSH ACP 每条消息只在写完后推 1 个整段 agent_message_chunk（10 段流 → 1 个，3 次里 3 次），
// 所以结构化宿主加只读插件把增量帧写到文件，宿主按会话分发，卡片先显示临时文本、整段到达后以整段为准。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const acp = require('../core/acp-profiles');
const proxy = require('../core/company-model-proxy');
const { DshCardHost, HostedAcpClient, structuredHostScope } = require('../core/dsh-card-host');
const { DshCardSession } = require('../core/dsh-card-session');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

class FakeAcp extends EventEmitter {
  constructor(handlers = {}) { super(); this.calls = []; this.incoming = new Set(); this.proc = { pid: 4321 }; this.closed = false; this.handlers = handlers; this.n = 0; }
  async start() { return { protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } } }; }
  request(method, params) {
    this.calls.push([method, params]);
    if (this.handlers[method]) return Promise.resolve().then(() => this.handlers[method](params, this));
    if (method === 'session/new') return Promise.resolve({ sessionId: 'sid-' + (++this.n) });
    return Promise.resolve({});
  }
  notify() { return Promise.resolve(); }
  respond() { return Promise.resolve(); }
  close() { if (!this.closed) { this.closed = true; this.emit('disconnect', new Error('closed')); } }
  update(sessionId, update) { this.emit('notification', { method: 'session/update', params: { sessionId, update } }); }
}

function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

function setup({ managed = true, streamLog } = {}) {
  const prompt = deferred();
  const fake = new FakeAcp({ 'session/prompt': () => prompt.promise });
  const host = new DshCardHost({ scope: 's', index: 0, tag: 't', createClient: () => fake, idleCloseMs: 10 });
  host.setLaunch({ command: 'x', env: streamLog ? { AI_HUB_DSH_STREAM_LOG: streamLog } : {} });
  host.retain();
  const session = new DshCardSession({ id: 'hub-1', kind: 'deepseek-acp', cwd: os.tmpdir(), host, permissionPolicy: 'bypass', defaultMode: null, managedByChannel: managed });
  return { fake, host, session, prompt };
}

const frame = (sessionId, f, at = Date.now()) => ({ type: 'stream', sessionId, at, frame: f });
const delta = (attemptId, text, type = 'text-delta') => ({ type: 'chunk', attemptId, chunk: { type, text } });
const liveItems = session => [...session.items.values()].filter(i => i.live);

test('重新生成时保留半句，空白和思考不替换，正文开始才换',async t=>{
  const {host,session,prompt}=setup();
  t.after(()=>{prompt.resolve({stopReason:'end_turn'});session.kill();host.stop();});
  await session.start();
  session._send('请继续').catch(()=>{});
  await wait(10);
  const send=f=>session.client.emit('stream',frame(session.threadId,f));
  const texts=()=>liveItems(session).filter(i=>i.type==='agentMessage').map(i=>i.text);
  send({type:'start',attemptId:'old'});send(delta('old','半句'));
  send(delta('old','上一轮推理','reasoning-delta'));
  send({type:'regenerating',attemptId:'old'});
  assert.equal(liveItems(session).some(item=>item.type==='reasoning'),false);
  assert.equal(session.live.retrying,true);
  send({type:'start',attemptId:'new'});send(delta('new','思考','reasoning-delta'));send(delta('new',' '));
  assert.deepEqual(texts(),['半句']);
  const cards=require('../renderer/simple-chat-display').displayChatTurns(session.readTranscript());
  assert.ok(cards.some(c=>c.role==='assistant'&&c.dshRetrying&&c.text==='半句'));
  send(delta('new','完整'));
  assert.deepEqual(texts(),[' 完整']);
  assert.equal(session.live.retrying,false);
});

for (const end of ['cancelled','tool_call']) test('重试期间处理 '+end, async t=>{
  const {host,session,prompt,fake}=setup();
  t.after(()=>{session.kill();host.stop();});
  await session.start();
  const done=session._send('请继续').catch(()=>{});
  await wait(10);
  const id=session.active.turnId;
  const send=f=>session.client.emit('stream',frame(session.threadId,f));
  send({type:'start',attemptId:'x'});send(delta('x','第一句'));
  send({type:'regenerating',attemptId:'x'});
  if(end==='tool_call'){
    fake.update(session.threadId,{sessionUpdate:'tool_call',toolCallId:'t',title:'read',status:'pending'});
    assert.equal(session.live.retrying,false);
    assert.equal(liveItems(session).length,0);
  }
  prompt.resolve({stopReason:'cancelled'});await done;
  const turn=session.history.get(id);
  assert.equal(turn.status,'interrupted');
  assert.equal(turn.items.some(i=>i.text?.includes('第一句')),end==='cancelled');
});

test('断流失败时保留最后一次有正文的尝试，不保留临时思考或重复回复',async t=>{
  const {host,session,prompt}=setup();
  t.after(()=>{session.kill();host.stop();});
  await session.start();
  const result=session._send('请给出步骤').catch(()=>{});
  await wait(10);
  const turnId=session.active.turnId;
  const send=f=>session.client.emit('stream',frame(session.threadId,f));
  for (const key of ['first','retry']) {
    send({type:'start',attemptId:key});
    send(delta(key,'想想','reasoning-delta'));
    send(delta(key,'保留这一段 PART71 insufficient_quota'));
  }
  const saved=[];
  const persist=session.persist.bind(session);
  session.persist=options=>{ if(options?.appendedItem)saved.push(options.appendedItem);return persist(options); };
  prompt.resolve({stopReason:'error'});
  await result;
  const turn=session.history.get(turnId);
  assert.equal(turn.status,'failed');
  assert.equal(turn.items.filter(i=>i.text?.includes('PART71')).length,1);
  assert.equal(turn.items.some(i=>i.live||i.text?.includes('想想')),false);
  assert.match(saved[0].text,/未完成/);
  assert.doesNotMatch(session.completed.get(turnId).text,/insufficient_quota/);
  assert.doesNotMatch(session.completed.get(turnId).answerText,/insufficient_quota/);
});

test('每轮首段正文立即通知，思考、空帧和同轮后续工具步骤不抢刷新', async t => {
  const { session, host, prompt } = setup();
  t.after(() => { prompt.resolve({ stopReason: 'end_turn' }); session.kill(); host.stop(); });
  await session.start();
  session._send('写三行').catch(() => {});
  await wait(5);
  const events = [];
  session.on('items', info => events.push(info?.dshFirstText === true));
  const send = f => session.client.emit('stream', frame(session.threadId, f));
  for (const key of ['a', 'b']) {
    send({ type: 'start', attemptId: key });
    send(delta(key, '想想', 'reasoning-delta'));
    send(delta(key, ''));
    send(delta(key, ' \t\n'));
    send(delta(key, '首'));
    send(delta(key, '段'));
  }
  assert.deepEqual(events, [false, false, false, true, false, false, false, false, false, false]);
});

test('回合中按增量帧逐字显示；整段 chunk 到达后临时文本删掉、以整段为准', async () => {
  const { fake, host, session, prompt } = setup();
  await session.start();
  session._send('写三行').catch(() => {});
  await wait(5);
  const sid = session.threadId, client = session.client;
  let refreshes = 0;
  session.on('items', () => refreshes++);
  client.emit('stream', frame(sid, { type: 'start', attemptId: 'a1' }));
  client.emit('stream', frame(sid, delta('a1', '想想', 'reasoning-delta')));
  client.emit('stream', frame(sid, delta('a1', '第一行')));
  client.emit('stream', frame(sid, delta('a1', '\n第二行')));
  assert.deepEqual(liveItems(session).map(i => [i.type, i.text]), [['reasoning', '想想'], ['agentMessage', '第一行\n第二行']]);
  assert.equal(refreshes, 3, '每个增量都刷新卡片');
  client.emit('stream', frame(sid, { type: 'end', attemptId: 'a1' }));
  fake.update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想想' } });
  fake.update(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '第一行\n第二行\n第三行' } });
  assert.deepEqual(liveItems(session), []);
  const messages = [...session.items.values()].filter(i => i.type === 'agentMessage');
  assert.deepEqual(messages.map(i => i.text), ['第一行\n第二行\n第三行'], '没有重复文本');
  prompt.resolve({ stopReason: 'end_turn' });
  await wait(5);
  session.kill(); host.stop();
});

test('帧文件读取延迟：整段落定之后才读到的旧帧不再显示；下一次请求的新帧照常显示', async () => {
  const { fake, host, session, prompt } = setup();
  await session.start();
  session._send('hi').catch(() => {});
  await wait(5);
  const sid = session.threadId, client = session.client;
  const before = Date.now() - 50;
  fake.update(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '整段' } });
  client.emit('stream', frame(sid, { type: 'start', attemptId: 'old' }, before));
  client.emit('stream', frame(sid, delta('old', '整段'), before));
  assert.deepEqual(liveItems(session), []);
  await wait(5);
  client.emit('stream', frame(sid, { type: 'start', attemptId: 'next' }, Date.now() + 1));
  client.emit('stream', frame(sid, delta('next', '工具之后')));
  assert.deepEqual(liveItems(session).map(i => i.text), ['工具之后']);
  prompt.resolve({ stopReason: 'end_turn' });
  await wait(5);
  assert.deepEqual(liveItems(session), [], '回合结束不留临时项');
  const turn = [...session.history.values()].at(-1);
  assert.equal(turn.items.some(i => i.live), false, '临时项不进存档');
  session.kill(); host.stop();
});

test('别的会话的帧、没有回合在跑时的帧都不显示', async () => {
  const { host, session } = setup();
  await session.start();
  session.client.emit('stream', frame(session.threadId, { type: 'start', attemptId: 'a' }));
  session.client.emit('stream', frame(session.threadId, delta('a', 'x')));
  assert.deepEqual(liveItems(session), []);
  session.kill(); host.stop();
});

test('managedByChannel=false：旧卡片会话不接实况帧', async () => {
  const { host, session } = setup({ managed: false });
  await session.start();
  assert.equal(session.client.listenerCount('stream'), 0);
  session.kill(); host.stop();
});

test('宿主读增量帧文件并按会话 id 分发；旧启动参数不带旁路时不读文件', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'stream.jsonl');
  const fake = new FakeAcp();
  const host = new DshCardHost({ scope: 's', index: 0, tag: 't', createClient: () => fake, idleCloseMs: 10 });
  host.setLaunch({ command: 'x', env: { AI_HUB_DSH_STREAM_LOG: log } });
  host.retain();
  const a = new HostedAcpClient(host, { strict: true }), b = new HostedAcpClient(host, { strict: true });
  await a.start(); await b.start();
  await a.request('session/new', {}); await b.request('session/new', {});
  const seenA = [], seenB = [];
  a.on('stream', row => seenA.push(row)); b.on('stream', row => seenB.push(row));
  await wait(50);
  fs.appendFileSync(log, JSON.stringify(frame(a.sessionId, delta('x', 'A'))) + '\n' + JSON.stringify(frame(b.sessionId, delta('y', 'B'))) + '\n');
  for (let i = 0; i < 60 && !(seenA.length && seenB.length); i++) await wait(50);
  assert.equal(seenA.length, 1); assert.equal(seenB.length, 1);
  assert.equal(seenA[0].frame.chunk.text, 'A');
  host.stop();
  const legacy = new DshCardHost({ scope: 's', index: 0, tag: 't', createClient: () => new FakeAcp(), idleCloseMs: 10 });
  legacy.setLaunch({ command: 'x', env: {} });
  await legacy.ensure();
  assert.equal(legacy.streamLog, null);
  assert.ok(!legacy.streamTail);
  legacy.stop();
  assert.equal(structuredHostScope('abc'), 'structured:abc');
});

function profileSandbox(t, prepare = () => {}, runtime = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tap-prof-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  prepare(data);
  fs.mkdirSync(proxy.proxyDir(data), { recursive: true });
  fs.writeFileSync(proxy.endpointFile(data), JSON.stringify({ port: 18080, key: 'a'.repeat(40) }));
  fs.mkdirSync(path.join(data, 'api-gateway'), { recursive: true });
  fs.writeFileSync(path.join(data, 'api-gateway', 'gateway.json'), JSON.stringify({ encryptedKey: 'x', models: ['m1'], model: 'm1' }));
  const entry = runtime.entryPath || path.join(root, 'dsh.js'); fs.writeFileSync(entry, '');
  const node = path.join(root, 'node.exe'); fs.writeFileSync(node, '');
  const bridge = path.join(root, 'bridge'); fs.mkdirSync(bridge); fs.writeFileSync(path.join(bridge, 'package.json'), '{}');
  const config = { companyCli: true, dshBackend: 'proxy', dshUpstream: 'gateway',
    acp: { nodePath: node, providers: { 'deepseek-acp': { entryPath: entry, bridgePath: bridge } } } };
  return opts => {
    const built = acp.buildAcpOptions('deepseek-acp', { id: 's1', cwd: root, model: 'm1', dshCardAcp: true, dshCardScope: 'a'.repeat(24), ...opts }, { ...config, ...runtime.config }, data, { ...process.env, HOME:root, USERPROFILE:root, DSH_HOME:'', DSH_AGENTS_HOME:'', ...runtime.env });
    const patch = built.launch.args[built.launch.args.indexOf('--patch') + 1];
    return { env: built.launch.env, patch: JSON.parse(fs.readFileSync(patch, 'utf8')), built };
  };
}

test('DSH 原生 MCP 只交给对应卡片，未配置、助手、计划模式和关闭入口保持原样', t => {
  const runtime={env:{},config:{}};
  const build=profileSandbox(t,data=>{runtime.env.DSH_HOME=path.join(data,'personal');},runtime);
  const run=(opts={})=>build({dshCliRuntime:{},...opts}).built;
  assert.equal(run().createSessionTools,undefined);
  const dir=path.join(runtime.env.DSH_HOME,'profiles','web');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'cordis.patch.yml'),JSON.stringify([{insert:[{
    id:'mcp-server-example',name:'@deepseek-ai/dsh-mcp-manager/server',
    config:{serverName:'example',transport:'stdio',command:'node',args:['private-fixture-value']}
  }]}]));
  const enabled=run();
  assert.equal(typeof enabled.createSessionTools,'function');
  assert.doesNotMatch(JSON.stringify(enabled),/private-fixture-value/);
  assert.equal(run({permissionMode:'plan'}).createSessionTools,undefined);
  assert.equal(run({sandbox:'read-only'}).probeSessionTools,undefined);
  assert.equal(run({purpose:'hub-assistant',assistantMcpServers:[{name:'hub_assistant',command:'node',args:[],
    env:[{name:'HUB_ASSISTANT_SESSION_ID',value:'s1'}]}]}).createSessionTools,undefined);
  assert.equal(run({extraAcpMcpServers:[{name:'example',command:'node',args:[],env:[]}]}).createSessionTools,undefined);
  runtime.config.unifiedTools=false;
  assert.equal(run().createSessionTools,undefined);
});

test('首次打开卡片时技能目录不存在，用户稍后新建的技能仍在同一挂载路径', t => {
  const runtime={env:{}};
  const build=profileSandbox(t, data=>{
    runtime.env.DSH_HOME=path.join(data,'personal');
    runtime.env.DSH_AGENTS_HOME=path.join(data,'shared');
  },runtime);
  const launch=build({dshCliRuntime:{inner:{version:'0.4.0-rc.2',nodeArgs:[],env:{}}}});
  const roots=launch.patch.find(p=>p.id==='skill-filesystem')?.config;
  assert.deepEqual(roots,{dshHome:runtime.env.DSH_HOME,agentsHome:runtime.env.DSH_AGENTS_HOME});
  for(const home of Object.values(roots)){
    assert.equal(fs.existsSync(home),false);
    const dir=path.join(home,'skills','late');
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'SKILL.md'),'---\nname: late\ndescription: late\n---\nbody');
  }
  assert.deepEqual(launch.built.dshSkillRoots,roots);
});

test('DSH 原生技能与市场共存，只改变技能发现，不改变凭据和历史目录', t => {
  const runtime = { env:{}, config:{} };
  let market;
  const build = profileSandbox(t, data => {
    market = path.join(data, 'skill-plaza', 'dsh', 'skills');
    runtime.env.DSH_HOME = path.join(data, 'personal');
    runtime.env.DSH_AGENTS_HOME = path.join(data, 'shared');
    for (const dir of [market, ...Object.values(runtime.env).map(p => path.join(p, 'skills'))])
      fs.mkdirSync(dir, {recursive:true});
  }, runtime);
  const dshCliRuntime = {inner:{version:'0.4.0-rc.1',nodeArgs:[],env:{}}};
  const run = () => build({dshCliRuntime});
  const skill = x => x.patch.find(row => row.id === 'skill-filesystem').config;
  const enabled = run();
  assert.notEqual(enabled.env.DSH_HOME, runtime.env.DSH_HOME);
  assert.deepEqual(enabled.built.dshSkillRoots, {dshHome:runtime.env.DSH_HOME,agentsHome:runtime.env.DSH_AGENTS_HOME});
  assert.equal(build({dshCliRuntime:{inner:{version:'0.2.1-rc.2',nodeArgs:[],env:{}}}}).built.dshSkillRoots,undefined);
  assert.deepEqual(skill(enabled), {customSkillDirs:[market], dshHome:runtime.env.DSH_HOME,
    agentsHome:runtime.env.DSH_AGENTS_HOME});
  runtime.config.unifiedTools = false;
  assert.equal(run().built.dshSkillRoots,undefined);
  assert.deepEqual(skill(run()), {customSkillDirs:[market]});
});

test('技能市场仅为已配置的 DSH 会话追加专属根，保留默认目录和原有卡片补丁', t => {
  let dir;
  const build = profileSandbox(t, data => {
    dir = path.join(data, 'skill-plaza', 'dsh', 'skills');
    fs.mkdirSync(dir, { recursive: true });
  });
  const modules = path.join(path.dirname(dir), 'node_modules');
  const pkg = path.join(modules, '@deepseek-ai', 'dsh', 'package.json');
  fs.mkdirSync(path.dirname(pkg), { recursive: true });
  const check = version => {
    fs.writeFileSync(pkg, JSON.stringify({ version }));
    return build({ dshCliRuntime: { modules } }).patch.filter(p => p.id === 'skill-filesystem');
  };
  assert.deepEqual(check('0.2.1-rc.2'), []);
  assert.deepEqual(check('unknown'), []);
  assert.deepEqual(build({}).patch.filter(p => p.id === 'skill-filesystem'), []);
  const market = check('0.3.0-rc.3');
  const home = path.resolve(dir, '../../../..');
  assert.deepEqual(market, [{ id: 'skill-filesystem', config: {
    customSkillDirs: [dir], dshHome:path.join(home,'.dsh'), agentsHome:path.join(home,'.agents')
  } }]);
  assert.equal(profileSandbox(t)({}).patch.some(p => p.id === 'skill-filesystem'), false);
});

test('个人技能链接故障仅跳过故障目录，另一处仍可挂载', t => {
  const { personalSkillRoots } = require('../core/skill-plaza/dsh-target');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-link-'));
  t.after(() => fs.rmdirSync(home));
  const stat = fs.statSync;
  let code;
  t.mock.method(fs, 'statSync', (file, ...args) => {
    if (file === path.join(home, '.agents', 'skills'))
      throw Object.assign(new Error('stat failed'), { code, syscall: 'stat' });
    return stat(file, ...args);
  });
  for (code of ['ELOOP', 'UNKNOWN', 'EIO']) {
    assert.deepEqual(personalSkillRoots({ USERPROFILE: home }), { dshHome: path.join(home, '.dsh') });
  }
});

test('托管 DSH 旧版仅放行已验组合，卡片和终端独立加载市场目录，助手不挂载', t => {
  const plaza = require('../core/skill-plaza/dsh-target');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-market-'));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const tools = path.join(data, 'tools'), root = path.join(tools, 'runtime');
  const modules = path.join(root, 'node_modules'), version = '0.2.1-rc.2';
  const tuiPackage = '@deepseek-harness-tui/dsh-tui';
  function write(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
    return file;
  }
  const manifest = (name, v) => write(path.join(modules, name, 'package.json'), { name, version: v });
  const entryPath = write(path.join(modules, '@deepseek-ai/dsh/lib/bin.js'), {});
  const packages = ['dsh', 'dsh-base', 'dsh-skill-filesystem', 'dsh-tool-skill'].map(n => '@deepseek-ai/' + n);
  for (const name of packages) manifest(name, version);
  for (const name of packages.slice(2)) write(path.join(modules, name, 'lib/index.js'), {});
  for (const name of [tuiPackage, packages[1]]) write(path.join(modules, name, 'cordis.patch.yml'), []);
  manifest(tuiPackage, '0.16.1');
  const env = { AI_HUB_CLI_TOOLS_DIR: tools, AI_HUB_DSH_CLI_ROOT: root };
  const runtime = { modules, entryPath, tuiPackage };
  const present = () => plaza.dshTarget(data, path.join(data, 'other'))[0].present;
  assert.equal(present(), false);
  write(path.join(tools, 'installed.json'), { schema: 1, tools: {
    dsh: { dir: 'runtime', version: '0.2.1-rc.2+tui.0.16.1' },
  } });
  assert.equal(present(), true);
  // 当前用户 PATH 有残缺旧版时，一键修复后的托管包应与启动页选用的运行时一致。
  const profile = require('../core/dsh-cli-profile');
  const locator = require('../core/harness-locator');
  const broken = path.join(data, 'broken/node_modules/@deepseek-ai/dsh/lib/bin.js');
  const original = { AI_HUB_CLI_TOOLS_DIR: process.env.AI_HUB_CLI_TOOLS_DIR, AI_HUB_DSH_CLI_ROOT: process.env.AI_HUB_DSH_CLI_ROOT };
  t.after(() => {
    for (const key of ['AI_HUB_CLI_TOOLS_DIR', 'AI_HUB_DSH_CLI_ROOT']) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
    }
  });
  delete process.env.AI_HUB_CLI_TOOLS_DIR;
  delete process.env.AI_HUB_DSH_CLI_ROOT;
  t.mock.method(locator, 'quick', () => ({ form: { script: broken } }));
  t.mock.method(require('../core/cli-tools/registry'), 'managedDshRoot', () => root);
  let picked = runtime;
  t.mock.method(profile, 'resolveDshCliRuntime', () => picked);
  const current = () => plaza.dshTarget(data, os.homedir())[0].present;
  assert.equal(current(), true, '全局残缺时选用修复后的托管包');
  picked = { ...runtime, modules: path.join(data, 'broken/node_modules'), entryPath: broken };
  assert.equal(current(), false, '用户实际选中了未验证的另一套');
  picked = runtime;
  let dir;
  const config = {};
  const build = profileSandbox(t, d => {
    dir = plaza.dshSkillRoot(d);
  }, { env, entryPath, config });
  const personal = path.join(data, '中文用户');
  env.USERPROFILE = personal;
  const roots = { dshHome: path.join(personal, '.dsh'), agentsHome: path.join(personal, '.agents') };
  const launch = opts => build({ dshCliRuntime: runtime, ...opts });
  for (const hasMarket of [false, true]) {
    if (hasMarket) fs.mkdirSync(dir, { recursive: true });
    for (const dshCardAcp of [true, false]) {
      const enabled = launch({ dshCardAcp });
      assert.deepEqual(enabled.built.dshSkillRoots, roots);
      assert.notEqual(enabled.env.DSH_HOME, roots.dshHome);
      const provider = dshCardAcp ? enabled.patch.find(p => p.id === 'skill-filesystem')
        : enabled.patch.flatMap(p => p.insert || []).find(p => p.id === 'hub-market-skills');
      assert.equal(provider.config.dshHome, roots.dshHome);
      assert.equal(provider.config.agentsHome, roots.agentsHome);
      assert.notEqual(provider.config.includeDefaultRoots, false);
      config.unifiedTools = false;
      const disabled = launch({ dshCardAcp });
      config.unifiedTools = true;
      const market = disabled.patch.flatMap(p => p.insert || []).find(p => p.id === 'hub-market-skills');
      assert.equal(market?.config.includeDefaultRoots, hasMarket ? false : undefined);
      assert.equal(disabled.patch.some(p => p.id === 'skill-filesystem'), false);
      assert.equal(disabled.built.dshSkillRoots, undefined);
    }
  }
  assert.equal(fs.existsSync(personal), false);
  const patch = opts => build({ dshCliRuntime: runtime, ...opts }).patch
    .flatMap(p => p.insert || []).filter(row => row.name === '@deepseek-ai/dsh-skill-filesystem');
  for (const dshCardAcp of [true, false]) {
    const rows = patch({ dshCardAcp });
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].id, 'skill-filesystem');
    assert.notEqual(rows[0].config.providerName, 'filesystem');
    assert.deepEqual(rows[0].config.customSkillDirs, [dir]);
    assert.equal(rows[0].config.includeDefaultRoots, !dshCardAcp);
  }
  assert.deepEqual(patch({ purpose: 'hub-assistant', assistantMcpServers: [
    { name: 'hub_assistant', env: [{ name: 'HUB_ASSISTANT_SESSION_ID', value: 's1' }] },
  ] }), []);
  assert.deepEqual(patch({ dshCliRuntime: { ...runtime, split: {} } }), []);
  for (const name of [...packages, tuiPackage]) {
    manifest(name, name === tuiPackage ? '0.16.2' : '0.2.1');
    assert.equal(present(), false, name);
    assert.deepEqual(patch({}), []);
    manifest(name, name === tuiPackage ? '0.16.1' : version);
  }
  const other = manifest('@deepseek-ai/dsh-tui', '0.16.1');
  assert.equal(present(), false);
  fs.unlinkSync(other);
  fs.unlinkSync(path.join(modules, packages[2], 'lib/index.js'));
  assert.equal(present(), false);
  assert.deepEqual(patch({}), []);
});

test('启动参数：只有显式传 dshStreamTap 的结构化宿主才加载旁路插件', t => {
  const build = profileSandbox(t);
  const tapped = build({ dshStreamTap: path.join(os.tmpdir(), 'tap.jsonl') });
  assert.equal(tapped.env.AI_HUB_DSH_STREAM_LOG, path.join(os.tmpdir(), 'tap.jsonl'));
  const insert = tapped.patch.flatMap(p => p.insert || []).find(p => p.id === 'hub-acp-stream-tap');
  assert.ok(insert && /dsh-acp-stream-tap\.mjs$/.test(insert.name));
  const plain = build({});
  const hasPlan = profile => profile.patch.flatMap(p => p.insert || []).some(p => p.id === 'hub-dsh-plan');
  assert.ok(hasPlan(tapped));
  assert.ok(hasPlan(plain), '旧卡片没有增量日志也需要计划确认');
  assert.equal(hasPlan(build({dshCardScope: undefined})), false, '一次性任务不挂计划确认');
  assert.equal(plain.env.AI_HUB_DSH_STREAM_LOG, undefined);
  assert.equal(plain.patch.flatMap(p => p.insert || []).some(p => p.id === 'hub-acp-stream-tap'), false, '旧卡片宿主的补丁不变');
});

test('旁路插件只转发根智能体的文本与思考增量，不转发用量帧和子智能体', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tap-plugin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 's.jsonl');
  const previous = process.env.AI_HUB_DSH_STREAM_LOG;
  process.env.AI_HUB_DSH_STREAM_LOG = log;
  t.after(() => { if (previous === undefined) delete process.env.AI_HUB_DSH_STREAM_LOG; else process.env.AI_HUB_DSH_STREAM_LOG = previous; });
  const plugin = await import(require('node:url').pathToFileURL(path.join(__dirname, '..', 'core', 'dsh-acp-stream-tap.mjs')).href);
  const handlers = {};
  plugin.apply({ on: (name, fn) => { handlers[name] = fn; } });
  const root = { id: 'sid-1', session: { header: {} } }, sub = { id: 'sub-1', session: { header: { origin: 'subagent' } } };
  const emit = handlers['agent/assistant-stream'];
  emit({ agent: root, frame: { type: 'start', attemptId: 'a' } });
  emit({ agent: root, frame: delta('a', '字') });
  emit({ agent: root, frame: { type: 'chunk', attemptId: 'a', chunk: { type: 'usage', usage: {} } } });
  emit({ agent: sub, frame: delta('b', '子') });
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r => [r.sessionId, r.frame.type]), [['sid-1', 'start'], ['sid-1', 'chunk']]);
});

test('DSH 首帧放开提交链，排队消息可撤回，未读插话停止后不重发', async t => {
  const {host,session,prompt,fake}=setup();
  t.after(()=>{prompt.resolve({stopReason:'cancelled'});session.kill();host.stop();});
  await session.start();
  const send=(text)=>session.send(text,{clientSubmissionId:text});
  const ack=send('A'); ack.catch(()=>{});
  await wait(15);
  const start=frame(session.threadId,{type:'start',attemptId:'new'});
  session.client.emit('stream',{...start,at:session.active.at-1});
  assert.ok(!session.active.accepted);
  session.client.emit('stream',start);
  assert.equal(session.active.accepted,true);
  await ack;
  const q=session.promptQueue, epoch=session.runtime.epoch;
  for(const id of ['B','C','D']) assert.equal((await send(id)).sendStatus,'queued');
  assert.deepEqual(session.runtime.queued.map(r=>r.id),['B','C','D']);
  assert.ok(!q.snapshot()[0].canSteer);
  await q.action('C','remove',epoch);
  const submitted=[];
  host.plan={send:async m=>submitted.push(m),cancel(){},close(){}};
  session.client.emit('dsh-steer',{type:'running',token:'turn-one'});
  assert.equal(q.snapshot()[0].canSteer,true);
  await q.action('B','steer',epoch);
  assert.equal(submitted.length,1);
  assert.equal(submitted[0].text,'B');
  assert.equal(q.snapshot()[0].status,'steering');
  assert.throws(()=>q.action('B','resume',epoch));
  session.client.emit('dsh-steer',{type:'read',id:submitted[0].id,token:'other'});
  assert.equal(q.records.length,2);
  session.client.emit('dsh-steer',{type:'read',id:submitted[0].id,token:'turn-one'});
  assert.deepEqual(q.records.map(r=>r.id),['D']);
  assert.ok([...session.items.values()].some(i=>i.clientId==='B' && i.steer));
  await q.action('D','steer',epoch);
  prompt.resolve({stopReason:'cancelled'});
  await wait(20);
  assert.deepEqual(q.records.map(r=>[r.text,r.status]),[['D','held']]);
  assert.equal(fake.calls.filter(([m])=>m==='session/prompt').length,1);
});

test('断线和恢复保留插话送达不确定提示，普通排队不误报',()=>{
  const {AcpPromptQueue}=require('../core/acp-prompt-queue');
  const session=Object.assign(new (require('node:events').EventEmitter)(),{runtime:{revision:0},persist(){}});
  const q=new AcpPromptQueue(session);
  const saved=[{id:'a',text:'补充',status:'steering'},{id:'b',text:'下一条',status:'queued'}];
  const warning='插话可能已送达，请先核对对话';
  q.restore(saved);
  assert.deepEqual(q.snapshot().map(r=>r.reason),[warning,'会话已恢复，请确认后发送']);
  q.records=saved;
  q.hold('连接已断开，消息未发送');
  assert.deepEqual(q.snapshot().map(r=>r.reason),[warning,'连接已断开，消息未发送']);
  q.restore(q.records);
  assert.equal(q.snapshot()[0].reason,warning);
});

test('DSH 原生插话只进入当前会话当前轮，写入前停止会收回，不唤醒空闲会话',async()=>{
  const {install}=await import('../core/dsh-plan-plugin.mjs');
  const ctx=new EventEmitter(), channel=new EventEmitter(), sent=[],got=[];
  const inbox={nextTurn:[],nextStep:[],remove(id){this.nextStep=this.nextStep.filter(x=>x.id!==id);}};
  const session={id:'one',header:{}};
  const agent={session,status:'running',inbox,steer(m){got.push(m);inbox.nextStep.push(m);}};
  ctx.agents=new Map([['one',agent]]);
  ctx.effect=()=>{};
  channel.connected=true;
  channel.send=m=>sent.push(m);
  install(ctx,channel);
  const event=(type,data={})=>ctx.emit('session/event',session,{type,data});
  event('turn/start');
  const token=sent[0].token;
  const steer=(id,opts={})=>channel.emit('message',{hub:'dsh-plan',type:'steer',sessionId:'one',token,id,text:id,...opts});
  steer('foreign',{sessionId:'two'});
  steer('old',{token:'other'});
  steer('B');
  assert.deepEqual(got.map(x=>x.content[0].text),['B']);
  assert.ok(!sent.some(m=>m.type==='read'));
  event('step/start',{turn:1,step:2});
  event('user/message',inbox.nextStep.shift());
  assert.deepEqual([sent.at(-1).type,sent.at(-1).id],['recorded','B']);
  assert.ok(!sent.some(m=>m.type==='read'),'写入时模型尚未看到');
  event('assistant/message',{turn:1,step:1});
  event('assistant/message',{turn:1,step:2,interrupted:true});
  assert.ok(!sent.some(m=>m.type==='read'),'旧步骤和中断不能确认');
  event('assistant/message',{turn:1,step:2});
  assert.equal(sent.at(-1).type,'read');
  steer('C');
  event('turn/end');
  await Promise.resolve();
  assert.equal(inbox.nextStep.length,0);
  steer('D');
  assert.equal(got.length,2);
  assert.equal(sent.at(-1).type,'rejected');
});

test('DSH 首帧前只放开排队入口，首条提交仍需引擎回执',async t=>{
  const {host,session,prompt}=setup();
  await session.start();
  const ipc=require('../main/ipc/prompt-submit-handlers');
  const manager={getNativeSession:()=>session,getSession:()=>({id:'hub-1',kind:'deepseek-acp',runtimeBackend:'acp'}),on(){}};
  const p=ipc.registerPromptSubmitIpc({handle(){}},{sessionManager:manager});
  t.mock.method(require('../core/group-chat-watcher'),'sendToPty',(_,text,kind,opts)=>session.send(text,opts));
  t.after(async()=>{prompt.resolve({stopReason:'cancelled'});await wait(10);session.kill();host.stop();p.dispose();});
  const send=text=>p.submitPrompt(null,{sessionId:'hub-1',text,clientSubmissionId:text});
  let settled=false;
  const first=send('first').then(r=>{settled=true;return r;});
  await wait(15);
  assert.equal(session.active?.id,'first');
  const second=send('second'),third=send('third');
  await wait(30);
  assert.equal(settled,false);
  assert.deepEqual(session.promptQueue.records.map(r=>r.id),['second','third']);
  assert.equal((await second).sendStatus,'queued');
  assert.equal((await third).sendStatus,'queued');
  session.client.emit('stream',frame(session.threadId,{type:'start',attemptId:'first'}));
  assert.equal((await first).ok,true);
});

test('原生会话写日志时禁止重入，失败后不残留，崩溃恢复也只移除 Hub 插话',async()=>{
  const {install}=await import('../core/dsh-plan-plugin.mjs');
  const ctx=new EventEmitter(),channel=new EventEmitter(),sent=[];
  let writing=false;
  const inbox={nextTurn:[],nextStep:[],remove(id){
    if(writing) throw Error('session append cannot reenter');
    for(const name of ['nextTurn','nextStep']) this[name]=this[name].filter(m=>m.id!==id);
  }};
  const session={id:'a',header:{}};
  const agent={session,status:'running',inbox,steer(m){inbox.nextStep.push(m);}};
  ctx.agents=new Map([['a',agent]]);ctx.effect=()=>{};
  channel.connected=true;channel.send=m=>sent.push(m);
  install(ctx,channel);
  ctx.emit('session/event',session,{type:'turn/start'});
  const steer=id=>channel.emit('message',{hub:'dsh-plan',type:'steer',id,sessionId:'a',token:sent.at(-1).token,text:'B'});
  steer('hub-steer:one');
  const saved=inbox.nextStep[0];
  assert.equal(saved.content[0].text,'B');
  writing=true;
  try {ctx.emit('session/event',session,{type:'turn/end',data:{reason:{kind:'error'}}});}
  finally {writing=false;}
  await Promise.resolve();
  assert.equal(sent.at(-1).type,'ended');
  assert.deepEqual([...inbox.nextStep,{text:'B'}].map(m=>m.text||m.content[0].text),['B']);
  inbox.nextStep.push(saved,{id:'unrelated'});
  inbox.nextTurn.push({...saved,id:'hub-steer:two'},{id:'native'});
  ctx.emit('agent/created',{agent});
  assert.deepEqual([...inbox.nextStep,...inbox.nextTurn].map(m=>m.id),['unrelated','native']);
  // A cancellation may divert the message to nextTurn. Failure to journal
  // its removal must not escape the shared host's IPC listener.
  ctx.emit('session/event',session,{type:'turn/start'});
  agent.steer=m=>inbox.nextTurn.push(m);
  inbox.remove=()=>{throw Error('store unavailable');};
  inbox.nextStep.push(saved);
  assert.doesNotThrow(()=>ctx.emit('agent/created',{agent}));
  assert.doesNotThrow(()=>steer('hub-steer:late'));
  assert.equal(sent.at(-1).type,'cleanupFailed');
  assert.equal(sent.at(-1).sessionId,'a');
});

test('插话已写入原生历史但回复前停止时不能再提示重发，未写入的仍待确认', async t=>{
  const {session,prompt,host}=setup();
  t.after(()=>{session.kill();host.stop();});
  await session.start();
  const first=session.send('A',{clientSubmissionId:'a'});
  await wait(10);
  const sent=[];
  host.plan={send:async m=>sent.push(m),cancel(){},close(){}};
  session.client.emit('dsh-steer',{type:'running',token:'turn',at:Date.now()});
  await first;
  for (const id of ['b','c']) {
    await session.send(id,{clientSubmissionId:id});
    await session.promptQueue.action(id,'steer',session.runtime.epoch);
  }
  const recorded={type:'recorded',id:sent[0].id,token:'turn'};
  session.client.emit('dsh-steer',{...recorded,token:'other'});
  assert.equal(session.promptQueue.records.length,2);
  session.client.emit('dsh-steer',recorded);
  session.client.emit('dsh-steer',recorded);
  prompt.resolve({stopReason:'cancelled'});
  await wait(20);
  assert.deepEqual(session.promptQueue.records.map(r=>[r.id,r.status]),[['c','held']]);
  assert.equal([...session.items.values()].filter(i=>i.clientId==='b'&&i.steer).length,1);
});

test('已读插话和队列出队一起落盘，关闭数据库后重新读取仍有且仅有一条',async t=>{
  const {session,prompt,host}=setup();
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-steer-db-'));
  session.storePath=path.join(dir,'session.json');
  async function closeSession(){
    if (session.closed) return;
    const exit=new Promise(resolve=>session.once('exit',resolve));
    session.kill();
    await exit;
  }
  t.after(async()=>{await closeSession();host.stop();fs.rmSync(dir,{recursive:true,force:true});});
  await session.start();
  const first=session.send('A',{clientSubmissionId:'a'});
  await wait(10);
  const turn=session.active.turnId;
  let request;
  host.plan={send:async m=>{request=m;},cancel(){},close(){}};
  session.client.emit('dsh-steer',{type:'running',token:'turn',at:Date.now()});
  await first;
  await session.send('B',{clientSubmissionId:'b'});
  await session.promptQueue.action('b','steer',session.runtime.epoch);
  session.client.emit('dsh-steer',{type:'read',id:request.id,token:'turn'});
  prompt.resolve({stopReason:'end_turn'});
  await wait(15);
  await closeSession();
  const {AcpHistoryStore}=require('../core/acp-history-store');
  const db=new AcpHistoryStore(session.storePath);
  try {
    assert.equal(db.read().pendingPrompts.length,0);
    const messages=db.readTurn(turn).items.filter(i=>i.type==='userMessage');
    assert.deepEqual(messages.map(i=>i.clientId),['a','b']);
    assert.equal(messages[1].steer,true);
    assert.equal(messages[1].content[0].text,'B');
  } finally {db.close();}
});

test('DSH 只展示成功写入的文件差异，精简预览和历史一致', () => {
  const { session, host } = setup();
  const input = { file_path: 'content-note.txt', old_string: 'OLD-LINE', new_string: 'NEW-LINE' };
  const op = (id, title, rawInput, status='completed') => ({ id, type:'acpTool', title, rawInput, status, kind:'other' });
  session.history.set('t', { id:'t', status:'completed', items:[
    op('1','write',{file_path:input.file_path,content:'alpha\nOLD-LINE\nomega'}),
    op('2','edit',input,'failed'), op('3','read',input), op('4','edit',input),
    op('5','edit',input,'inProgress')
  ] });
  try {
    for (const toolPreviews of [true,false]) {
      const tools=session.readTranscript({toolPreviews}).flatMap(c=>c.toolCalls||[]);
      const changes=tools.filter(t=>t.editDiff);
      assert.deepEqual(changes.map(t=>t.name),['write','edit']);
      assert.equal(changes[0].editDiff.file_path,path.resolve(os.tmpdir(),input.file_path));
      assert.equal(changes[0].editDiff.added,3);
      assert.deepEqual(changes[1].editDiff.hunks[0].lines,[['-','OLD-LINE'],['+','NEW-LINE']]);
      if(toolPreviews) assert.equal(changes[1].input.rawInput,undefined);
    }
  } finally { host.stop(); }
});

test('DSH 普通提问在完全放行时仍等回答，超时只撤本轮指定表单',async t=>{
  const {host,session,prompt}=setup();
  t.after(()=>{prompt.resolve({stopReason:'cancelled'});session.kill();host.stop();});
  await session.start();
  const sent=session._send('选导出格式').catch(()=>{});
  await wait(15);
  const id='dsh-plan:ask';
  await session.request({id,method:'elicitation/create',params:{
    sessionId:session.threadId,dshQuestions:[{id:'format',question:'格式'}],message:'格式',
    requestedSchema:{type:'object',properties:{t0:{type:'string'}}}
  }});
  assert.equal(session.runtime.requests.length,1);
  session.client.emit('dsh-plan-cancelled','dsh-plan:old');
  assert.equal(session.runtime.requests.length,1);
  session.client.emit('dsh-plan-cancelled',id);
  assert.equal(session.runtime.requests.length,0);
  prompt.resolve({stopReason:'end_turn'});
  await sent;
});

test('DSH 桌面版在主进程不解析提问插件，只把入口路径传到子进程', t=>{
  const moduleApi=require('node:module');
  const build=profileSandbox(t);
  const resolve=moduleApi.createRequire;
  let lookups=0;
  t.mock.method(moduleApi,'createRequire',(...args)=>{
    lookups++;
    return resolve(...args);
  });
  const profile=build({dshCliRuntime:{inner:{desktop:true,version:'0.4.0-rc.1',nodeArgs:[],env:{}}}});
  const plugins=profile.patch.flatMap(p=>p.insert||[]);
  assert.equal(lookups,0);
  assert.ok(plugins.find(p=>p.id==='hub-dsh-plan').config.dshEntry.endsWith('dsh.js'));
  assert.ok(!plugins.some(p=>p.id==='tool-ask-user'));
});

test('限流提示仅在等待期间可见，不写入回答，超过上限在失败卡显示服务端秒数',async t=>{
  const {host,session,prompt}=setup();
  t.after(()=>{prompt.resolve({stopReason:'end_turn'});session.kill();host.stop();});
  await session.start();
  session._send('请继续').catch(()=>{});
  await wait(10);
  const notify=(seconds,waiting)=>session.client.emit('dsh-rate-limit',{seconds,waiting});
  const view=()=>JSON.stringify(session.readTranscript({latestTurn:true}));
  notify(15,true);
  const notice=()=>require('../renderer/channel-status').nativeStatusNotice({runtimeBackend:'acp',nativeRuntime:session.runtime});
  assert.doesNotMatch(view(),/自动重试/);
  assert.equal(notice()?.text,'服务端限流，约 15 秒后自动重试');
  assert.doesNotMatch(session.answerText(),/限流/);
  notify(0,false);
  assert.equal(notice(),null);
  assert.doesNotMatch(view(),/自动重试/);
  notify(75,false);
  session.finish(session.active,'failed','HTTP 429');
  assert.match(view(),/服务端要求等待 75 秒/);
});

test('停止时限流等待提示立即让位，结束后清除',async t=>{
  const {host,session,prompt}=setup();
  t.after(()=>{prompt.resolve({stopReason:'end_turn'});session.kill();host.stop();});
  await session.start();
  session._send('等待').catch(()=>{});
  await wait(10);
  session.client.emit('dsh-rate-limit',{seconds:30,waiting:true});
  assert.equal(session.runtime.dshRateLimit?.seconds,30);
  const notice=()=>require('../renderer/channel-status').nativeStatusNotice({runtimeBackend:'acp',nativeRuntime:session.runtime});
  await session.interrupt();
  assert.doesNotMatch(notice()?.text||'',/自动重试/);
  prompt.resolve({stopReason:'cancelled'});
  await wait(10);
  assert.ok(!session.runtime.dshRateLimit);
});
