'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { createHubCliService } = require('../core/hub-cli/service');
const { SkillPlazaService } = require('../core/skill-plaza/service');
const { CodexNativeSession } = require('../core/codex-native-session');
const sentence = '帮我装员工助手的会议纪要技能';
const query = { query: '会议纪要', source: 'weclaw' };

// 用隔离的 App Server 记录下行消息，回放模型会返回的工具调用。
// session.send、轮次归属、准入、检索、安装和文件复查均使用产品代码。
class CardClient extends EventEmitter {
  constructor(failure) {
    super();
    this.failure = failure;
    this.serverRequests = new Map();
    this.calls = [];
    this.next = 0;
  }
  async start() {}
  async request(method, params, timeout, options) {
    options?.beforeWrite?.();
    this.calls.push([method, structuredClone(params)]);
    if (method === 'thread/start' || method === 'thread/resume') {
      if (this.failure && params.dynamicTools) throw this.failure;
      return { thread: { id: 'conversation', turns: [], cwd: params.cwd, status: { type: 'idle' } },
        approvalPolicy: params.approvalPolicy, sandbox: { type: params.sandbox === 'read-only' ? 'readOnly' : 'dangerFullAccess' } };
    }
    if (method === 'turn/start') return { turn: { id: 'active', status: 'inProgress', items: [] } };
    if (method === 'turn/interrupt') this.emit('notification', {
      method: 'turn/completed', params: { threadId: params.threadId,
        turn: { id: params.turnId, status: 'interrupted', items: [] } },
    });
    return {};
  }
  async respond(id, result) {
    this.serverRequests.delete(id);
    this.emit('out', result);
  }
  async rejectRequest(id, message) { await this.respond(id, { rejected: message }); }
  async call(tool, args, extra = {}) {
    const id = ++this.next;
    const msg = { id, method: 'item/tool/call', params: { threadId: 'conversation', turnId: 'active',
      callId: String(id), namespace: null, tool, arguments: args, ...extra } };
    this.serverRequests.set(id, msg);
    const answer = once(this, 'out', { signal: AbortSignal.timeout(8000) });
    this.emit('server-request', msg);
    assert.equal(msg.claimed, true);
    return (await answer)[0];
  }
  rejectOrphans() {}
  async notify() {}
  async waitForExit() {}
  close() { this.closed = true; }
}

function setup(t, { extra = {}, failure, resume = false, distribution = { target: 'company' } } = {}) {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'hub-skill-card-'));
  const homeDir = path.join(root, 'home'), dataDir = path.join(root, 'data');
  const name = 'weclaw-meeting-wenote';
  const source = path.join(homeDir, '.config/weclaw/opencode/skills', name);
  for (const p of [dataDir, source, ...['.agents', '.codex', '.cac', '.claude'].map(d => path.join(homeDir, d))]) {
    fs.mkdirSync(p, { recursive: true });
  }
  fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: '+name+'\ndescription: 会议纪要整理\n---\n隔离测试样例。\n');
  const info = { id: 'card', kind: 'codex', status: 'working', runtimeBackend: 'codex-app-server',
    codexSandbox: 'danger-full-access', codexApprovalPolicy: 'never', ...extra };
  const getSession = id => id === 'card' ? info : undefined;
  const market = new SkillPlazaService({ homeDir, dataDir, cloud: null, inline: true, compatEnv: {},
    locateInstall: async () => ({}), findInstall: () => false, expertsReader: { listCodeAgentExperts: () => ({ items: [] }) }, log() {} });
  const hub = createHubCliService({ dataDir, deps: { getSession, skillPlaza: () => market } });
  const client = new CardClient(failure);
  const session = new CodexNativeSession({
    id: info.id, cwd: root, env: { CODEX_HOME: homeDir, CLAUDE_HUB_DATA_DIR: dataDir }, exclusiveSession: true,
    ownershipHome: homeDir, clientFactory: () => client, ...(resume ? { resumeId: 'conversation' } : {}),
    threadParams: { cwd: root, sandbox: info.codexSandbox, approvalPolicy: info.codexApprovalPolicy }, turnParams: {},
    skillContext: { distribution, current: () => info, service: () => hub },
  });
  session.on('diagnostic', () => {});
  session.on('action-error', () => {});
  const exited = once(session, 'exit');
  t.after(async () => {
    session.kill();
    // kill 会先异步停止当前轮次，等客户端退出、后台记录关完再清理临时目录。
    await exited;
    await hub.stop();
    assert.equal(path.dirname(root), tmp);
    assert(path.basename(root).startsWith('hub-skill-card-'));
    fs.rmSync(root, { recursive: true, maxRetries: 5 });
  });
  return { session, client, info, market, hub, file: (target = '.agents') => path.join(homeDir, target, 'skills', name, 'SKILL.md') };
}
function receipt(r) {
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.contentItems.length, 1);
  assert.equal(r.contentItems[0].type, 'inputText');
  return JSON.parse(r.contentItems[0].text);
}
const offered = client => client.calls.find(([m]) => m === 'thread/start')?.[1]?.dynamicTools;

test('公司版完全放行卡片从原话查、装、复查，保持命令环境空白，同一编号不能重装', async t => {
  const { session, client, file } = setup(t);
  await session.start();
  assert.deepEqual(offered(client)?.map(t => t.name), ['hub_skill_find', 'hub_skill_install']);
  assert.deepEqual(offered(client)[1].inputSchema.required, ['ticket']);
  assert(!JSON.stringify(client.calls).includes('CLAUDE_HUB_TOKEN'));
  assert(!Object.keys(session.options.env).some(k => /TOKEN|SESSION_ID/.test(k)));
  await session.send(sentence);
  assert.equal(client.calls.find(([m]) => m === 'turn/start')[1].input[0].text, sentence);
  const hit = receipt(await client.call('hub_skill_find', query));
  assert.equal(hit.target, 'codex');
  assert.equal(hit.results[0].source, 'weclaw');
  const ticket = hit.results[0].ticket;
  assert(ticket && !fs.existsSync(file()));
  const saved = receipt(await client.call('hub_skill_install', { ticket }));
  assert.equal(saved.status, 'written');
  assert.equal(saved.target, 'codex');
  assert(fs.readFileSync(file(), 'utf8').includes('隔离测试样例'));
  for (const target of ['.cac', '.claude', '.codex']) assert(!fs.existsSync(file(target)));
  const check = receipt(await client.call('hub_skill_find', query)).results[0];
  assert(check.installed && !check.ticket);
  assert.equal((await client.call('hub_skill_install', { ticket })).success, false);
});

test('非公司版、专用、受限、团队和权限不匹配的卡片均没有安装工具，恢复旧会话不强行增挂', async t => {
  for (const opts of [{ distribution: { target: 'community' } }, { resume: true }, ...[
    { purpose: 'hub-assistant' }, { readOnly: true }, { permissionMode: 'plan' }, { visitorAccess: true },
    { autonomous: true }, { hubTeamMember: true }, { workspaceGuard: true }, { codexApprovalPolicy: 'on-request' },
    { codexSandbox: 'workspace-write' }, { codexSandbox: 'read-only' }, { codexSandbox: undefined },
    { codexSandbox: 'read-only', codexApprovalPolicy: 'on-request' },
    { ...freshPermission(), readOnly: true }, { ...freshPermission(), memberReadOnly: true },
    { ...freshPermission(), hubTeamMember: true }, { ...freshPermission(), workspaceGuard: true }
  ].map(extra => ({ extra }))]) {
    const { session, client } = setup(t, opts);
    await session.start();
    assert(client.calls.some(([m]) => /^thread\/(start|resume)$/.test(m)));
    assert(!client.calls.some(([,p]) => p.dynamicTools), JSON.stringify(opts));
    session.kill();
  }
});

test('卡片工具只接受当前轮次和本次结果，不转发其他命令，不允许换目标和伪造身份', async t => {
  const { session, client, info, file } = setup(t);
  await session.start();
  await session.send(sentence);
  const bad = await client.call('hub_skill_find', query, { turnId: 'previous' });
  assert(bad.rejected);
  const hit = receipt(await client.call('hub_skill_find', query));
  const ticket = hit.results[0].ticket;
  assert(ticket);
  assert.equal((await client.call('hub_skill_install', { ticket, target: 'claude' })).success, false);
  assert.equal((await client.call('hub_skill_install', { ticket, sid: 'somebody' })).success, false);
  assert.equal((await client.call('hub_skill_find', { ...query, action: 'session-send' })).success, false);
  assert((await client.call('session-send', { message: 'test' })).rejected);
  assert((await client.call('hub_skill_install', { ticket }, { namespace: 'other' })).rejected);
  const install = () => client.call('hub_skill_install', { ticket });
  info.readOnly = true;
  assert.equal((await install()).success, false);
  info.readOnly = false;
  session.runtime.collaborationMode = 'plan';
  assert.equal((await install()).success, false);
  session.runtime.collaborationMode = 'default';
  session.options.skillContext.current = () => null;
  assert.equal((await install()).success, false);
  assert(!fs.existsSync(file()) && !fs.existsSync(file('.claude')));
});

test('开始安装后会话被替换，重新扫描后不能继续向主目录写入', async t => {
  const { session, client, market, file } = setup(t);
  await session.start();
  await session.send(sentence);
  const ticket = receipt(await client.call('hub_skill_find', query)).results[0].ticket;
  assert(ticket);
  const list = market.list.bind(market);
  market.list = async function(...args) {
    const result = await list(...args);
    session.options.skillContext.current = () => null;
    return result;
  };
  const answer = await client.call('hub_skill_install', { ticket });
  assert.equal(answer.success, false);
  assert(!fs.existsSync(file()));
});

test('仅明确拒绝扩展字段时保留原启动参数，无法判断是否启动时禁止再开一份', async t => {
  for (const [code, uncertain, expected, reason = 'unknown field dynamicTools'] of [
    [-32602, false, 2], [-32602, true, 1], [-32603, false, 1],
    [-32600, false, 2, 'dynamicTools is not supported'], [-32602, false, 2, 'unknown field "type"'],
    [-32602, false, 1, 'invalid cwd'], [-32600, false, 1, 'internal error with dynamicTools'],
  ]) {
    const failure = Object.assign(new Error(reason), { code, uncertain });
    const { session, client } = setup(t, { failure });
    if (expected === 2) {
      await session.start();
      await session.send('能继续普通聊天吗');
      assert.equal(client.calls.filter(([m]) => m === 'turn/start').length, 1);
    } else await assert.rejects(session.start(), error => error.message.includes(reason));
    const calls = client.calls.filter(([m]) => m === 'thread/start');
    assert.equal(calls.length, expected);
    assert(calls[0][1].dynamicTools);
    if (expected === 2) {
      const { dynamicTools, ...original } = calls[0][1];
      assert.deepEqual(calls[1][1], original);
    }
  }
});

test('挂接终端自己发起的技能请求即时返回说明，不把它挂成等待审批', async t => {
  const { session, client, file } = setup(t);
  await session.start();
  session.setTerminalAttached(true);
  client.emit('notification', { method: 'turn/started', params: { threadId: 'conversation',
    turn: { id: 'active', status: 'inProgress', items: [] } } });
  assert.equal(session.cardOwnsTurn('active'), false);
  for (const tool of ['hub_skill_find', 'hub_skill_install']) {
    const reply = await client.call(tool, tool === 'hub_skill_find' ? query : { ticket: 'invalid' });
    assert.equal(reply.success, false);
    assert.match(reply.contentItems[0].text, /回到卡片/);
    assert(!session.runtime.terminalApprovalPending);
    assert.equal(client.serverRequests.size, 0);
  }
  session.setTerminalAttached(false);
  assert(!fs.existsSync(file()));
});

test('终端曾接管后，原本免确认的卡片也要重新核对本次安装', async t => {
  const { session, client, file } = setup(t);
  await session.start();
  session.setTerminalAttached(true);
  session.setTerminalAttached(false);
  await session.send(sentence);
  const ticket = receipt(await client.call('hub_skill_find', query)).results[0].ticket;
  const pending = await promptFor(session, client, ticket);
  assert(!fs.existsSync(file()));
  await pending.reply('decline');
  assert.equal((await pending.answer).success, false);
  assert(!fs.existsSync(file()));
});

function freshPermission() {
  const values = new Map();
  const storage = { getItem: k => values.get(k) ?? null, setItem: (k,v) => values.set(k,v) };
  const permissionMode = require('../renderer/launch-last-permission').recall(storage, 'codex');
  const p = require('../core/permission-modes').codexPermissionArgs(permissionMode);
  assert.equal(permissionMode, 'default');
  assert.equal(p.sandbox, 'read-only');
  assert.equal(p.approval, 'on-request');
  return { permissionMode, codexSandbox: p.sandbox, codexApprovalPolicy: p.approval };
}

async function promptFor(session, client, ticket) {
  const answer = client.call('hub_skill_install', { ticket });
  // 服务会先核对编号，不能直接使用模型提供的名称、来源或目标。
  const request = session.runtime.requests.find(r => r.method === 'hub/skill/installApproval');
  if (!request) assert.fail('没有出现卡片确认。回执：' + JSON.stringify(await answer));
  const epoch = session.runtime.epoch;
  return { request, answer, reply: decision => session.reply(request.id, { decision }, epoch) };
}

test('新用户按启动中心默认权限创建，写入前在对话中核对一次，其余操作保持原来的权限', async t => {
  const { session, client, hub, file, info } = setup(t, { extra: freshPermission() });
  await session.start();
  assert.deepEqual(offered(client)?.map(t => t.name), ['hub_skill_find', 'hub_skill_install']);
  await session.send(sentence);
  const { ticket } = receipt(await client.call('hub_skill_find', query)).results[0];
  assert(ticket);
  const cli = await hub.invoke(info.id, 'skill-find', query);
  assert(!cli.results[0].ticket);
  await assert.rejects(hub.invoke(info.id, 'skill-install', { ticket }), /不能安装/);
  assert.equal((await client.call('hub_skill_install', { ticket, approve: true })).success, false);
  assert.equal(session.runtime.requests.length, 0);
  const { request, answer, reply } = await promptFor(session, client, ticket);
  assert.equal(session.runtime.state, 'waiting');
  assert.match(request.params.reason, /员工助手/);
  assert.match(request.params.reason, /Codex/);
  assert.match(request.params.reason, /weclaw-meeting-wenote/);
  assert(!JSON.stringify(request).includes(ticket));
  assert(!fs.existsSync(file()));
  await assert.rejects(reply('acceptForSession'), /无效/);
  await assert.rejects(session.reply(request.id, { decision: 'accept' }, session.runtime.epoch - 1), /旧连接/);
  assert(!fs.existsSync(file()));
  await reply('accept');
  assert.equal(session.runtime.requests.length, 0, '点击后本地立即关闭，只等安装结果');
  await assert.rejects(reply('accept'), /失效|处理/);
  assert.equal(receipt(await answer).status, 'written');
  assert(fs.existsSync(file()));
  assert(!fs.existsSync(file('.claude')));
  assert.equal(session.runtime.requests.length, 0);
  assert.equal(info.codexSandbox, 'read-only');
  const hit = receipt(await client.call('hub_skill_find', query)).results[0];
  assert(hit.installed && !hit.ticket);
  assert.equal((await client.call('hub_skill_install', { ticket })).success, false);
});

test('默认卡片拒绝不写入、不复用旧编号，批准后若权限收紧也不写', async t => {
  const { session, client, info, file } = setup(t, { extra: freshPermission() });
  await session.start();
  await session.send(sentence);
  const ask = async () => receipt(await client.call('hub_skill_find', query)).results[0].ticket;
  const ticket = await ask();
  const denied = await promptFor(session, client, ticket);
  await denied.reply('decline');
  assert.equal(session.runtime.requests.length, 0);
  const out = await denied.answer;
  assert.equal(out.success, false);
  assert.match(out.contentItems[0].text, /未安装/);
  assert(!fs.existsSync(file()));
  assert.equal((await client.call('hub_skill_install', { ticket })).success, false);
  const pending = await promptFor(session, client, await ask());
  info.workspaceGuard = true;
  await pending.reply('accept');
  assert.equal((await pending.answer).success, false);
  assert(!fs.existsSync(file()));
  assert.equal(session.runtime.requests.length, 0);
});

test('默认卡片中途结束轮次会撤销本次审批，不遗留可写请求', async t => {
  const { session, client, file } = setup(t, { extra: freshPermission() });
  await session.start();
  await session.send(sentence);
  const ticket = receipt(await client.call('hub_skill_find', query)).results[0].ticket;
  const pending = await promptFor(session, client, ticket);
  client.emit('notification', { method: 'turn/completed', params: { threadId: 'conversation',
    turn: { id: 'active', status: 'interrupted', items: [] } } });
  assert.equal((await pending.answer).success, false);
  await assert.rejects(pending.reply('accept'), /失效|处理/);
  assert.equal(session.runtime.requests.length, 0);
  assert(!fs.existsSync(file()));
});

test('卡片保留安装器去敏后的登录、同名和附件提示，原始路径不进回复', async t => {
  const { session, client, market, file } = setup(t);
  await session.start();
  await session.send(sentence);
  for (const [message, expected] of [['401 login', /登录/], ['同名文件', /未覆盖/], ['含脚本', /脚本/],
    ['附件过多', /附件过多/], ['校验失败', /刷新目录/], ['可用空间不足', /磁盘/],
    ['无法写入 Codex，请检查磁盘和权限（ENOSPC）', /磁盘空间.*写入权限/],
    ['无法写入安装文件，请确认目录可写、文件未被占用后重试', /写入权限.*占用/]]) {
    const ticket = receipt(await client.call('hub_skill_find', query)).results[0].ticket;
    market.import = async () => { throw Error(message + ': private-error-text'); };
    const answer = await client.call('hub_skill_install', { ticket });
    assert.equal(answer.success, false);
    const text = answer.contentItems[0].text;
    assert(!text.includes('private-error-text'));
    assert.match(text, expected);
    assert(!fs.existsSync(file()));
  }
});
