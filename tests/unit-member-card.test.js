'use strict';
// 组队、群聊 CodeAgent 成员的卡片方式（2026-12-05）：运行方式选择与回退开关（core/codeagent-run-mode.js）、
// 卡片成员专用 serve（core/member-card-serve.js）、serve 权限请求交成员守卫（core/codeagent-serve-session.js
// gatePermission、main/team/member-guard.js checkCard）与安全网（auditUngatedTool）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const runMode = require('../core/codeagent-run-mode');
const cardServe = require('../core/member-card-serve');
const SHADOW_HOME_ENABLED = !/改用终端方式运行/.test(String(cardServe.prepareMemberHome));
const gate = require('../core/member-card-gate');
const { createMemberGuard } = require('../main/team/member-guard');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = check(); if (value) return value; await wait(5); }
  throw new Error('等待超时：' + label);
}

// ---------- 运行方式与回退开关 ----------
test('成员运行方式：默认开（卡片）；runtime.memberRunMode=pty 关掉（终端，与改动前一致），计划里显式 runMode 可单席指定；非 CodeAgent 不受影响', () => {
  assert.equal(runMode.normalizeMemberRunMode(undefined), 'card');
  assert.equal(runMode.normalizeMemberRunMode('乱写'), 'card');
  assert.equal(runMode.normalizeMemberRunMode('pty'), 'pty');
  assert.equal(runMode.normalizeMemberRunMode('card'), 'card');
  assert.deepEqual(runMode.memberCardOpts('codeagent', {}), { codeagentRunMode: 'serve', codeagentMemberCard: true }, '默认开');
  assert.deepEqual(runMode.memberCardOpts('codeagent', { memberRunMode: 'pty' }, { explicit: '' }), { codeagentRunMode: 'pty' }, '开关关：显式终端，不被主线默认填成共享 serve');
  assert.deepEqual(runMode.memberCardOpts('codeagent', {}, { explicit: 'card' }), { codeagentRunMode: 'serve', codeagentMemberCard: true }, '计划里显式指定');
  assert.deepEqual(runMode.memberCardOpts('codeagent', { memberRunMode: 'pty' }, { explicit: 'card' }), { codeagentRunMode: 'pty' }, '全局关停优先于计划里的 card');
  assert.deepEqual(runMode.memberCardOpts('codeagent', { memberRunMode: 'card' }, { explicit: 'pty' }), { codeagentRunMode: 'pty' }, '计划里显式要终端');
  assert.deepEqual(runMode.memberCardOpts('codeagent-resume', { memberRunMode: 'card' }), { codeagentRunMode: 'serve', codeagentMemberCard: true });
  assert.deepEqual(runMode.memberCardOpts('codeagent', { memberRunMode: 'pty' }), { codeagentRunMode: 'pty' });
  for (const kind of ['claude', 'codex', 'deepseek-acp', 'gemini']) assert.deepEqual(runMode.memberCardOpts(kind, {}), {});
});

test('只有带显式标记的组队、群聊成员放行 serve；没标记的照旧终端；成员不走远程', () => {
  const card = runMode.memberCardOpts('codeagent', { memberRunMode: 'card' });
  assert.equal(runMode.usesServeRuntime('codeagent', { ...card, hubTeamMember: true, memberGuard: true }), true);
  assert.equal(runMode.usesServeRuntime('codeagent', { ...card, meetingId: 'room-1' }), true);
  assert.equal(runMode.usesServeRuntime('codeagent', { ...card, teamId: 't', teamRole: 'member' }), true);
  // 没有标记：原有排除规则不变。
  // 群聊会话本身按启动偏好可走共享 serve（主线卡片模式）；群聊成员带 memberReadOnly，没标记时照旧终端。
  for (const extra of [{ meetingId: 'm', memberReadOnly: true }, { teamId: 't' }, { teamRole: 'x' }, { hubTeamMember: true }]) {
    assert.equal(runMode.usesServeRuntime('codeagent', { codeagentRunMode: 'serve', ...extra }), false);
  }
  // 回退开关关掉后，建成员时没有标记、也没有 serve 运行方式 → 终端。
  assert.equal(runMode.usesServeRuntime('codeagent', { ...runMode.memberCardOpts('codeagent', { memberRunMode: 'pty' }), hubTeamMember: true }), false);
  // 选择历史的恢复入口仍走终端。
  assert.equal(runMode.usesServeRuntime('codeagent', { ...card, resumePicker: true }), false);
  // 远程设置对成员一律不生效。
  assert.equal(runMode.remoteAllowed('codeagent', { ...card, codeagentRemote: { host: 'h', user: 'u', dir: '/x' } }), false);
});

test('serve 起不来改回终端时去掉卡片成员标记', () => {
  const fallback = require('../core/codeagent-serve-fallback');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-cool-'));
  try {
    fallback.recordFailure(dir, '测试失败');
    const routed = fallback.routeAroundCooldown({ codeagentRunMode: 'serve', codeagentMemberCard: true, hubTeamMember: true }, dir);
    assert.match(routed.reason, /测试失败/);
    assert.equal(routed.opts.codeagentRunMode, 'pty');
    assert.equal(routed.opts.codeagentMemberCard, undefined);
    assert.equal(routed.opts.hubTeamMember, true);
  } finally { fallback.clearCooldown(dir); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- 卡片成员身份 ----------
// ---------- serve 权限请求交守卫 ----------
const SID = '73ef6af8-c06d-4619-988b-ea0f99968c2f';
class FakeServe extends EventEmitter {
  constructor() {
    super();
    Object.assign(this, { streams: new Set(), calls: [], onPrompt: () => {}, token: 'fake-token', proc: { pid: 4242 }, refs: 0, status: { type: 'idle' }, promptCount: 0 });
    this.server = http.createServer((req, res) => this.handle(req, res));
  }
  async listen() { await new Promise(resolve => this.server.listen(0, '127.0.0.1', resolve)); this.port = this.server.address().port; }
  get pid() { return this.proc.pid; }
  get url() { return `http://127.0.0.1:${this.port}`; }
  async ensure() { return this; }
  release() { this.refs -= 1; }
  send(type, properties) {
    if (type === 'session.status') this.status = properties.status;
    if (type === 'session.idle') this.status = { type: 'idle' };
    const frame = `data: ${JSON.stringify({ type, properties: { sessionID: SID, ...properties } })}\n\n`;
    for (const s of this.streams) s.write(frame);
  }
  async close() { for (const s of this.streams) s.destroy(); this.streams.clear(); this.server.closeAllConnections?.(); await new Promise(resolve => this.server.close(resolve)); }
  handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      this.calls.push({ method: req.method, path: url.pathname, body });
      const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (url.pathname === '/api/v2/event') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: {"type":"server.connected","properties":{}}\n\n'); this.streams.add(res); res.on('close', () => this.streams.delete(res)); return; }
      if (req.method === 'POST' && url.pathname === '/api/v2/session') return json(200, { id: SID, model: { providerID: 'w3', id: 'm' } });
      if (req.method === 'GET' && url.pathname === `/api/v2/session/${SID}`) return json(200, { id: SID, model: { providerID: 'w3', id: 'm' } });
      if (url.pathname.endsWith('/prompt_async')) { this.promptCount++; json(202, {}); setImmediate(() => this.onPrompt(body)); return; }
      if (url.pathname.endsWith('/abort')) { json(200, {}); if (!this.silentAbort) setImmediate(() => this.idle()); return; }
      if (/\/(permission|question)\/.+\/(reply|reject)$/.test(url.pathname)) {
        // replyDelayMs / onReply：模拟「执行完成事件比回复的 HTTP 回包先到」（AG 审查 2）。
        try { this.onReply?.(url.pathname, body); } catch { /* 测试钩子 */ }
        if (this.replyDelayMs) { setTimeout(() => json(200, true), this.replyDelayMs); return; }
        return json(200, true);
      }
      json(404, {});
    });
  }
  busy() { this.send('session.status', { status: { type: 'busy' } }); }
  idle() { this.send('session.idle', { runningSubagents: 0 }); this.send('session.status', { status: { type: 'idle' } }); }
  text(t) { this.send('message.part.updated', { part: { id: 'prt_0', messageID: 'msg_' + this.promptCount, type: 'text', text: t } }); }
  tool(callID, tool, input, status = 'running', output) {
    this.send('message.part.updated', { part: { id: 'prt_' + callID, messageID: 'msg_' + this.promptCount, type: 'tool', callID, tool, state: { status, input, ...(output != null ? { output } : {}) } } });
  }
}

async function setupCard(t, permissionGate, extra = {}) {
  const serve = new FakeServe();
  await serve.listen();
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-serve-'));
  const session = new CodeAgentServeSession({ id: 'hub-m1', kind: 'codeagent', cwd: storeDir, host: serve, model: 'm', provider: 'w3',
    recoverDelayMs: 10, permissionMode: 'default', permissionGate, guardAbortWaitMs: 500, profileId: 'codeagent-serve', storeDir, launch: { env: {} }, spawnTerminal: () => { throw new Error('不该开终端'); }, ...extra });
  const notices = [];
  session.on('action-error', message => notices.push(message));
  t.after(async () => { try { session.kill(); } catch {} await serve.close(); fs.rmSync(storeDir, { recursive: true, force: true }); });
  await session.start();
  return { serve, session, notices };
}

test('卡片成员：serve 的权限请求由守卫在进程内作答——放行回「仅这次」，不弹给卡片', async t => {
  const asked = [];
  const { serve, session } = await setupCard(t, async req => { asked.push(req); return { decision: 'allow' }; });
  serve.onPrompt = () => { serve.busy(); serve.send('permission.asked', { id: 'perm_1', permission: 'bash', metadata: { command: 'npm test' }, tool: { callID: 'call-1' } }); };
  await session.send('跑测试');
  const call = await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_1/reply'), '回复权限');
  assert.deepEqual(call.body, { reply: 'once' });
  assert.deepEqual(asked[0], { toolName: 'Bash', toolInput: { command: 'npm test' }, raw: { command: 'npm test' }, cwd: session.options.cwd });
  assert.equal(session.runtime.requests.length, 0, '没有弹给卡片等人点');
  serve.tool('call-1', 'bash', { command: 'npm test' });
  serve.text('通过'); serve.idle();
  await until(() => session.runtime.state === 'completed', '本轮完成');
  assert.equal(asked.length, 1, '经过权限请求的工具执行时不再审计');
});

test('卡片成员：守卫拦下回「拒绝」并附原因，卡片留一行说明', async t => {
  const { serve, session, notices } = await setupCard(t, async () => ({ decision: 'deny', reason: '已拦截，已报告负责人：推送或合入主干——git push 到 main' }));
  serve.onPrompt = () => { serve.busy(); serve.send('permission.asked', { id: 'perm_2', permission: 'bash', metadata: { command: 'git push origin main' }, tool: { callID: 'call-2' } }); };
  await session.send('推一下');
  const call = await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_2/reply'), '回复权限');
  assert.equal(call.body.reply, 'reject');
  assert.match(call.body.message, /git push 到 main/);
  assert.ok(notices.some(n => /^等待负责人放行：成员守卫拦下了一步操作/.test(n)));
  // 轮次结束后把拦截原因补发给成员（只补一次：补发这一轮再被拦也不再补）。
  serve.onPrompt = body => { serve.busy(); serve.send('permission.asked', { id: 'perm_2b', permission: 'bash', metadata: { command: 'git push origin main' }, tool: { callID: 'call-2b' } }); serve.lastBody = body; };
  serve.idle();
  await until(() => serve.promptCount === 2, '补发拦截原因');
  assert.match(JSON.stringify(serve.lastBody.parts), /Hub 成员守卫.*git push 到 main.*等负责人放行后原样重试/);
  await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_2b/reply'), '补发这一轮的权限');
  serve.idle();
  await wait(100);
  assert.equal(serve.promptCount, 2, '补发这一轮被拦不再补发');
});

test('P1-1 卡片成员：守卫出错一律拒，并改回终端（卡片没有 hook 兜底，不能出错放行）', async t => {
  const { serve, session } = await setupCard(t, async () => { throw new Error('boom'); });
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  const fallbacks = [];
  session.on('serve-fallback', e => fallbacks.push(e));
  serve.onPrompt = () => { serve.busy(); serve.send('permission.asked', { id: 'perm_3', permission: 'edit', metadata: { filepath: 'a.js' }, tool: { callID: 'call-3' } }); };
  await session.send('改文件');
  const call = await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_3/reply'), '回复权限');
  assert.equal(call.body.reply, 'reject');
  await until(() => fallbacks.length === 1, '改回终端');
  assert.equal(fallbacks[0].guardReason, 'guard-error');
});

test('P1-1 守卫各处出错都按拒绝：成员守卫抛错 / 判定出错、本地 hook 起不来或超时、守卫没接上', async () => {
  const { createMemberGuard } = require('../main/team/member-guard');
  const g = createMemberGuard({ getTeamService: () => ({ teamOfMember: () => { throw new Error('读不出团队'); } }), getSession: () => null, getMeeting: () => null,
    hubDataDir: os.tmpdir(), isolated: true, logger: { warn() {} } });
  const v = await g.checkCard({ sessionId: 's', toolName: 'Bash', toolInput: { command: 'echo hi' } });
  assert.equal(v.decision, 'deny'); assert.equal(v.guardError, true);
  const timeout = await gate.runLocalHook({ toolName: 'Edit', raw: { file_path: 'C:/x/a.txt' }, roots: ['C:/w'], scriptPath: 'x.ps1',
    execFile: (_c, _a, _o, cb) => { setImmediate(() => cb(Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' }), '', '')); return { stdin: { end() {} } }; } });
  assert.equal(timeout.decision, 'deny'); assert.equal(timeout.guardError, true);
  const broken = await gate.runLocalHook({ toolName: 'Edit', raw: { file_path: 'C:/x/a.txt' }, roots: ['C:/w'], scriptPath: 'x.ps1', execFile: () => { throw new Error('spawn'); } });
  assert.equal(broken.decision, 'deny');
  const { SessionManager } = require('../core/session-manager');
  const fake = Object.create(SessionManager.prototype);
  fake.memberCardChecker = null;
  const r = await SessionManager.prototype._memberCardGate.call(fake, 'mem-x', {})({ toolName: 'Read', toolInput: { file_path: 'x' } });
  assert.equal(r.decision, 'deny', '守卫没接上：拒');
});

test('P1-2 补丁类工具：从补丁头取出每个文件逐一判定；取不出文件就拒；多个文件里任一被拒就拒', async t => {
  assert.deepEqual(gate.patchTargets('apply_patch', { patch: '*** Begin Patch\n*** Update File: src/a.js\n@@\n*** Add File: C:/hub/config.json\n+{}\n*** End Patch' }).files, ['src/a.js', 'C:/hub/config.json']);
  assert.deepEqual(gate.patchTargets('patch', { patchText: '--- a/src/x.js\n+++ b/src/x.js\n@@ -1 +1 @@' }).files, ['src/x.js']);
  assert.deepEqual(gate.patchTargets('patch', { patchText: 'garbage' }).files, []);
  assert.equal(gate.patchTargets('bash', { command: 'ls' }).isPatch, false);
  const seen = [];
  const { serve, session } = await setupCard(t, async req => { seen.push(req.toolInput.file_path); return /config\.json$/.test(req.toolInput.file_path || '') ? { decision: 'deny', reason: '改 Hub 数据' } : { decision: 'allow' }; });
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  serve.onPrompt = () => { serve.busy();
    serve.send('permission.asked', { id: 'perm_p1', permission: 'apply_patch', metadata: { patch: '*** Update File: src/a.js\n*** Add File: C:/hub/config.json\n+{}' }, tool: { callID: 'cp1' } });
    serve.send('permission.asked', { id: 'perm_p2', permission: 'patch', metadata: { patchText: 'no headers here' }, tool: { callID: 'cp2' } }); };
  await session.send('打补丁');
  const r1 = await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_p1/reply'), '补丁 1');
  const r2 = await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_p2/reply'), '补丁 2');
  assert.equal(r1.body.reply, 'reject', '其中一个文件是 Hub 数据：整条拒');
  assert.deepEqual(seen.slice(0, 2), ['src/a.js', 'C:/hub/config.json'], '逐个文件判定');
  assert.equal(r2.body.reply, 'reject', '取不出文件：拒');
});

test('安全网：受守卫的工具没经过权限请求就执行、且守卫判为该拦 → 改回终端（不记 serve 故障）', async t => {
  const asked = [];
  const { serve, session } = await setupCard(t, async req => { asked.push(req); return /rm -rf/.test(req.toolInput.command || '') ? { decision: 'deny', reason: '删任务目录外' } : { decision: 'allow' }; });
  const fallbacks = [];
  session.on('serve-fallback', event => fallbacks.push(event));
  serve.onPrompt = () => {
    serve.busy();
    // serve 先把工具置为 running 再问权限（真机 12-05）：running 不审计，按执行成功（completed）核对。
    serve.tool('call-r', 'bash', { command: 'rm -rf D:/y' });                // 正在执行、还没问：不审计
    serve.tool('call-e', 'write', { file_path: 'D:/z' }, 'error');           // 被拒以出错收尾：不审计
    serve.tool('call-a', 'read', { file_path: 'x' }, 'completed');          // 不受守卫的工具：不审计
    serve.tool('call-b', 'bash', { command: 'git status' }, 'completed');   // 没经请求，但守卫放行：不改回
    serve.tool('call-c', 'bash', { command: 'rm -rf D:/x' }, 'completed');  // 没经请求，守卫该拦：改回终端
  };
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  await session.send('干活');
  await until(() => fallbacks.length === 1, '改回终端');
  assert.equal(fallbacks[0].guardBypass, true);
  assert.match(fallbacks[0].reason, /没有拦住/);
  assert.deepEqual(asked.map(r => [r.toolName, r.audit]), [['Bash', true], ['Bash', true]]);
});

test('serve 权限名与入参映射到守卫的工具名', () => {
  assert.equal(gate.toolName('bash'), 'Bash');
  assert.equal(gate.toolName('Write'), 'Write');
  assert.equal(gate.toolName('multi-edit'), 'MultiEdit');
  assert.equal(gate.toolName('webfetch'), 'WebFetch', '归一成 hook 认的写法（复审 R-B4）');
  assert.equal(gate.isGuarded('webfetch'), false, '成员守卫照旧不管 WebFetch');
  assert.deepEqual(gate.toolInput({ filepath: 'C:\\a.txt', other: 1 }), { file_path: 'C:\\a.txt' });
  assert.deepEqual(gate.toolInput({ command: 'ls' }), { command: 'ls' });
  assert.equal(gate.isGuarded('read'), false);
  assert.equal(gate.isGuarded('edit'), true);
});

// ---------- 守卫的卡片入口 ----------
function guardFixture({ meeting = null } = {}) {
  const notes = [];
  const team = { leadSid: 'lead-1', members: [{ memberId: 'm3', sid: 'mem-3', title: '卡片', role: 'r', status: 'active', joinedAt: Date.now() - 1000 }] };
  const service = {
    teamOfMember: sid => sid === 'mem-3' ? { team, member: team.members[0] } : null,
    teamOfLead: sid => sid === 'lead-1' ? team : null,
    notifyLead: (leadSid, text, opts) => { notes.push({ leadSid, text, opts }); return { ok: true }; },
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-guard-'));
  const guard = createMemberGuard({ getTeamService: () => service, getSession: () => ({ info: { cwd: 'D:\\Work\\x' } }), getMeeting: () => meeting,
    hubDataDir: dataDir, isolated: true, logger: { warn() {} }, branchOf: async () => 'main', birthOf: async () => null, workRoots: [] });
  return { guard, notes, dataDir };
}
const bash = command => ({ toolName: 'Bash', toolInput: { command } });

test('checkCard：组队成员与终端守卫同一套判定（拦推主干并叫醒负责人）', async t => {
  const { guard, notes, dataDir } = guardFixture();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const v = await guard.checkCard({ sessionId: 'mem-3', ...bash('git push origin main'), cwd: 'D:\\Work\\x' });
  assert.equal(v.decision, 'deny');
  assert.match(v.reason, /已拦截，已报告负责人/);
  assert.equal(notes.length, 1);
  assert.equal((await guard.checkCard({ sessionId: 'mem-3', ...bash('npm test'), cwd: 'D:\\Work\\x' })).decision, 'allow');
});

test('checkCard 安全网（audit）：只判不记被拦，叫醒负责人说明守卫失效', async t => {
  const { guard, notes, dataDir } = guardFixture();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const v = await guard.checkCard({ sessionId: 'mem-3', ...bash('git push origin main'), cwd: 'D:\\Work\\x', audit: true });
  assert.equal(v.decision, 'deny');
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /守卫失效/);
  assert.equal(guard._state.lastBlocked.size, 0, 'audit 不记为被拦（负责人 pass 不会误放这一条）');
});

// ---------- 组队：建成员带卡片标记、开工消息给专属命令；回退开关关掉后照旧 ----------
const { createTeamService } = require('../main/team/service');
function teamHarness(t, config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-team-'));
  const sessions = new Map([['lead-0001', { id: 'lead-0001', kind: 'codeagent', cwd: dir }]]), created = [], sent = [];
  const rows = [{ id: 'pool-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }];
  const service = createTeamService({ company: true, getHubDataDir: () => dir, getConfig: () => config, listAccounts: () => ({ recommendedId: 'pool-a', rows }),
    sessionManager: { getSession: id => sessions.get(id), isAgentTurnActive: () => false }, commandPath: () => path.join(dir, 'hub-team.cmd'),
    createSession: async request => {
      created.push(request);
      const s = { id: `member-${created.length}xxx`, kind: request.kind, ...(request.opts.codeagentMemberCard ? { codeagentMemberCard: true, codeagentRunMode: 'serve' } : {}) };
      sessions.set(s.id, s); return s;
    },
    submitPrompt: async (sid, text) => { sent.push({ sid, text }); return { ok: true }; } });
  t.after(() => { service.freeze(); service.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { service, created, sent, dir };
}
async function recruitOne(h) {
  const plan = await h.service.invoke('lead-0001', 'propose', { goal: '目标', members: [{ role: '实现', task: '做事', account: 'pool-a', model: 'GLM-5.2' }] });
  await h.service.decide({ leadSid: 'lead-0001', planId: plan.planId, approve: true });
  for (let i = 0; i < 4; i++) { await new Promise(r => setImmediate(r)); await h.service.flush('lead-0001'); }
  return h.sent.find(s => s.text.includes('组队开工'))?.text || '';
}

test('组队（开关打开时）：CodeAgent 成员走卡片，开工消息与终端成员一致（身份随专用 serve 的环境变量）；status 标出运行方式', async t => {
  const h = teamHarness(t, { memberRunMode: 'card' });
  const text = await recruitOne(h);
  assert.equal(h.created[0].opts.codeagentMemberCard, true);
  assert.equal(h.created[0].opts.codeagentRunMode, 'serve');
  assert.equal(h.created[0].opts.memberGuard, true, '守卫标记照旧带上（改回终端时 hook 守卫生效）');
  assert.ok(text.includes(`"${path.join(h.dir, 'hub-team.cmd')}" send --to lead`));
  assert.ok(!text.includes('卡片方式运行'));
  const status = await h.service.invoke('lead-0001', 'status');
  assert.equal(status.members.find(m => m.memberId === 'm1').runtime.mode, 'card');
});
test('开关关（memberRunMode=pty）：成员全部走终端，开工消息用通用入口，与改动前一致', async t => {
  const h = teamHarness(t, { memberRunMode: 'pty' });
  const text = await recruitOne(h);
  assert.equal(h.created[0].opts.codeagentMemberCard, undefined);
  assert.equal(h.created[0].opts.codeagentRunMode, 'pty', '显式终端（终审 4：不让主线默认填成共享 serve）');
  assert.ok(text.includes(`"${path.join(h.dir, 'hub-team.cmd')}" send --to lead`));
  assert.ok(!text.includes('卡片方式运行'));
});

test('卡片成员标记随会话保存与恢复', () => {
  const caps = require('../core/session-capabilities');
  const meta = caps.buildSessionResumeMeta({ id: 'a', kind: 'codeagent', codeagentRunMode: 'serve', codeagentMemberCard: true, hubTeamMember: true });
  assert.equal(meta.codeagentRunMode, 'serve'); assert.equal(meta.codeagentMemberCard, true);
  const plain = caps.buildSessionResumeMeta({ id: 'b', kind: 'codeagent', codeagentRunMode: 'serve' });
  assert.equal('codeagentMemberCard' in plain, false);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'resume-session-handlers.js'), 'utf8'), /meta\.codeagentMemberCard === true \? \{ codeagentMemberCard: true \}/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'persistence-handlers.js'), 'utf8'), /'codeagentMemberCard',/);
});

// ---------- 评审修订（12-05 Antigravity 方案评审 5 处） ----------
test('子 Agent 的权限请求同样交守卫作答，子 Agent 执行成功的工具同样进安全网', async t => {
  const asked = [];
  const { serve, session } = await setupCard(t, async req => { asked.push(req); return { decision: 'allow' }; });
  serve.onPrompt = () => {
    serve.busy();
    serve.send('session.created', { sessionID: 'child-1', info: { id: 'child-1', parentID: SID, title: '子任务' } });
    serve.send('permission.asked', { sessionID: 'child-1', id: 'perm_c1', permission: 'bash', metadata: { command: 'npm test' }, tool: { callID: 'cc-1' } });
    serve.send('message.part.updated', { sessionID: 'child-1', part: { id: 'p-c2', sessionID: 'child-1', messageID: 'mc', type: 'tool', callID: 'cc-2', tool: 'bash', state: { status: 'completed', input: { command: 'git status' } } } });
  };
  await session.send('派个子任务');
  const call = await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_c1/reply'), '子 Agent 的权限有人答');
  assert.deepEqual(call.body, { reply: 'once' });
  await until(() => asked.some(r => r.audit && r.toolInput.command === 'git status'), '子 Agent 的工具进安全网');
  assert.equal(session.runtime.requests.length, 0);
});

test('本地 hook 判定（工作区写保护、PowerPoint 防关）在卡片下照样跑：只在需要时起 PowerShell，退出码 2 即拒', async () => {
  const calls = [];
  const execFile = (file, args, opts, cb) => {
    calls.push({ file, args, opts });
    return { stdin: { end: buf => { calls.at(-1).stdin = buf.toString('utf8'); setImmediate(() => cb(Object.assign(new Error('x'), { code: 2 }), Buffer.alloc(0), Buffer.from('Refused by AI Hub: closes PowerPoint'))); } } };
  };
  assert.equal(gate.needsLocalHook({ toolName: 'bash', raw: { command: 'npm test' }, roots: [] }), false);
  assert.equal(gate.needsLocalHook({ toolName: 'bash', raw: { command: 'Stop-Process -Name POWERPNT' }, roots: [] }), true);
  assert.equal(gate.needsLocalHook({ toolName: 'edit', raw: { filepath: 'a' }, roots: ['D:\\w'] }), true);
  assert.equal(gate.needsLocalHook({ toolName: 'bash', raw: { command: 'ls' }, roots: ['D:\\w'] }), false, '命令类的目录限制由守卫规则管');
  const skipped = await gate.runLocalHook({ toolName: 'bash', raw: { command: 'npm test' }, scriptPath: 'x.ps1', execFile });
  assert.deepEqual(skipped, { decision: 'allow' }); assert.equal(calls.length, 0, '不需要时不起 PowerShell');
  const v = await gate.runLocalHook({ toolName: 'bash', raw: { command: 'Stop-Process -Name POWERPNT' }, scriptPath: 'x.ps1', execFile });
  assert.equal(v.decision, 'deny'); assert.match(v.reason, /PowerPoint/);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.deepEqual(calls[0].args.slice(-1), ['ppt']);
  assert.deepEqual(JSON.parse(calls[0].stdin), { tool_name: 'Bash', tool_input: { command: 'Stop-Process -Name POWERPNT' } });
});

test('PowerPoint 防关真脚本：按进程名结束 POWERPNT 被拒、普通命令放行', { skip: process.platform !== 'win32' }, async () => {
  const scriptPath = require('../core/workspace-guard').scriptPath();
  const deny = await gate.runLocalHook({ toolName: 'bash', raw: { command: 'Stop-Process -Name POWERPNT -Force' }, scriptPath });
  assert.equal(deny.decision, 'deny');
  assert.equal((await gate.runLocalHook({ toolName: 'bash', raw: { command: 'echo PowerPoint is great' }, scriptPath })).decision, 'allow');
});

test('卡片成员不设人数上限：内存紧张时照常走卡片，提示一句并给「休眠闲着的会话」；不紧张不提示', async () => {
  const { SessionManager } = require('../core/session-manager');
  const selfcheck = require('../core/member-card-selfcheck');
  selfcheck._resetForTest();
  const notices = [];
  const fake = new EventEmitter();
  fake.on('session-notice', n => notices.push(n));
  const opts = { codeagentRunMode: 'serve', codeagentMemberCard: true };
  fake.memberCardMemoryCheck = () => ({ warn: true, suggest: 2, freeBytes: 1.5 * 1073741824 });
  const r = SessionManager.prototype._memberCardLaunchCheck.call(fake, 'mem-9', opts, { command: 'no-such-codeagent' });
  assert.equal(r.reason, '');
  assert.equal(r.opts.codeagentMemberCard, true, '照常走卡片');
  await wait(5);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].action, 'memory-suspend-idle');
  assert.match(notices[0].message, /内存紧张.*1\.5 GB.*休眠闲着的会话.*2 个/);
  fake.memberCardMemoryCheck = () => ({ warn: false });
  SessionManager.prototype._memberCardLaunchCheck.call(fake, 'mem-10', opts, { command: 'no-such-codeagent' });
  await wait(5);
  assert.equal(notices.length, 1, '不紧张不提示');
});

test('deny 自检：按版本只核对一次（并发共用），生效/失效落盘，说不准不记；失效的版本新成员直接走终端', async t => {
  const selfcheck = require('../core/member-card-selfcheck');
  selfcheck._resetForTest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-self-'));
  t.after(() => { selfcheck._resetForTest(); fs.rmSync(dir, { recursive: true, force: true }); });
  let runs = 0;
  const probe = async () => { runs++; await wait(10); return 'ok'; };
  const [a, b] = await Promise.all([selfcheck.ensure({ dataDir: dir, version: '1.0', probe }), selfcheck.ensure({ dataDir: dir, version: '1.0', probe })]);
  assert.deepEqual([a, b, runs], ['ok', 'ok', 1]);
  assert.equal(await selfcheck.ensure({ dataDir: dir, version: '1.0', probe }), 'ok');
  assert.equal(runs, 1, '同版本不再核对');
  assert.equal(selfcheck.verdictFor(dir, '1.0'), 'ok');
  assert.equal(await selfcheck.ensure({ dataDir: dir, version: '2.0', probe: async () => 'unknown' }), 'unknown');
  assert.equal(selfcheck.verdictFor(dir, '2.0'), null, '说不准不记，下次再核对');
  assert.equal(await selfcheck.ensure({ dataDir: dir, version: '2.0', probe: async () => 'broken' }), 'broken');
  assert.equal(selfcheck.verdictFor(dir, '2.0'), 'broken');
  // 版本读不出来：只在本次运行内记；失效时新成员直接走终端。
  await selfcheck.ensure({ dataDir: dir, version: '', probe: async () => 'broken' });
  const { SessionManager } = require('../core/session-manager');
  const fake = new EventEmitter();
  const notices = [];
  fake.on('session-notice', n => notices.push(n));
  const r = SessionManager.prototype._memberCardLaunchCheck.call(fake, 'mem-11', { codeagentRunMode: 'serve', codeagentMemberCard: true }, { command: 'no-such-codeagent' });
  assert.equal(r.opts.codeagentRunMode, 'pty');
  assert.equal(r.opts.codeagentMemberCard, undefined);
  assert.match(r.reason, /不认 Hub 的禁用规则/);
  await wait(5);
  assert.match(notices[0].message, /终端方式/);
});
test('安全网：权限请求的调用号和执行记录对不上时，按「工具 + 命令」认出已经问过（真机：被拒的那条以执行完成回来）', async t => {
  const asked = [];
  const { serve, session } = await setupCard(t, async req => { asked.push(req); return req.audit ? { decision: 'deny', reason: '推主干' } : { decision: 'deny', reason: '推主干' }; });
  const fallbacks = [];
  session.on('serve-fallback', event => fallbacks.push(event));
  serve.onPrompt = () => {
    serve.busy();
    serve.send('permission.asked', { id: 'perm_m', permission: 'bash', metadata: { command: 'git push origin main' }, tool: { callID: 'other-id' } });
    setTimeout(() => { serve.tool('call-x', 'bash', { command: 'git push origin main' }, 'completed', 'The user rejected permission to use this tool'); serve.idle(); }, 50);
  };
  await session.send('推');
  await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_m/reply'), '回复权限');
  await wait(200);
  assert.equal(fallbacks.length, 0, '没有误判成越过守卫');
  assert.equal(asked.filter(r => r.audit).length, 0);
});

// ---------- 代码审查后改版（12-05 Codex 5 项） ----------
test('serve 子进程环境：共享 serve 去掉会话身份与令牌；卡片成员专用 serve 保留本成员身份（工具里的 hub-team 照终端认人）', () => {
  const { serveEnv } = require('../core/codeagent-serve');
  const env = { PATH: 'p', CLAUDE_HUB_PORT: '4567', CLAUDE_HUB_TOKEN: 't', CLAUDE_HUB_SESSION_ID: 's', CLAUDE_HUB_TEAM_TOKEN: 'tt', CODEAGENT_HUB_X: '1' };
  const shared = serveEnv(env, { configDir: 'C:\\cfg' });
  for (const key of ['CLAUDE_HUB_PORT', 'CLAUDE_HUB_TOKEN', 'CLAUDE_HUB_SESSION_ID', 'CLAUDE_HUB_TEAM_TOKEN', 'CODEAGENT_HUB_X']) assert.equal(shared[key], undefined, key);
  const member = serveEnv(env, { configDir: 'C:\\cfg', keepHubIdentity: true });
  assert.equal(member.CLAUDE_HUB_SESSION_ID, 's');
  assert.equal(member.CLAUDE_HUB_TEAM_TOKEN, 'tt');
  assert.equal(member.CLAUDE_HUB_PORT, '4567');
  assert.equal(member.CODEAGENT_HUB_X, undefined);
});
test('「后台」终端里手打触发的权限请求（没有卡片在途轮次）同样过守卫', async t => {
  const asked = [];
  const { serve, session } = await setupCard(t, async req => { asked.push(req); return { decision: 'deny', reason: '推主干' }; });
  serve.send('permission.asked', { id: 'perm_t', permission: 'bash', metadata: { command: 'git push origin main' }, tool: { callID: 'ct-1' } });
  const call = await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_t/reply'), '终端触发的请求被守卫作答');
  assert.equal(call.body.reply, 'reject');
  assert.equal(asked.length, 1);
});

test('专用 serve 上别的会话都是本成员派出的子 Agent（含孙一级、先于「子会话已创建」到达）：权限请求一律过守卫，不查归属', async t => {
  const asked = [];
  const { serve, session } = await setupCard(t, async req => { asked.push(req); return { decision: 'allow' }; });
  serve.onPrompt = () => {
    serve.busy();
    serve.send('permission.asked', { sessionID: 'grand-1', id: 'perm_g', permission: 'bash', metadata: { command: 'npm test' }, tool: { callID: 'g-1' } });
  };
  await session.send('派子任务');
  const call = await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_g/reply'), '子 Agent 的请求过守卫');
  assert.equal(call.body.reply, 'once');
  assert.deepEqual(asked.map(r => r.toolInput.command), ['npm test']);
  assert.equal(serve.calls.some(c => c.method === 'GET' && /\/api\/v2\/session\/grand-1/.test(c.path)), false, '不再查父链');
});
test('事后核对分清结局：拒绝了却真的执行了、回复没送到 → 改回终端；拒绝且输出是拒绝原因 → 正常', async t => {
  const verdicts = { 'rm -rf D:/a': 'deny', 'rm -rf D:/b': 'deny', 'rm -rf D:/c': 'deny' };
  const { serve, session } = await setupCard(t, async req => (verdicts[req.toolInput.command] === 'deny' ? { decision: 'deny', reason: '删任务目录外' } : { decision: 'allow' }));
  const fallbacks = [];
  session.on('serve-fallback', e => fallbacks.push(e));
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  serve.onPrompt = () => {
    serve.busy();
    serve.send('permission.asked', { id: 'p-a', permission: 'bash', metadata: { command: 'rm -rf D:/a' }, tool: { callID: 'a' } });
    setTimeout(() => serve.send('message.part.updated', { part: { id: 'pa', messageID: 'm', type: 'tool', callID: 'a', tool: 'bash', state: { status: 'completed', input: { command: 'rm -rf D:/a' }, output: 'The user rejected permission: 删任务目录外' } } }), 60);
  };
  await session.send('a');
  await wait(250);
  assert.equal(fallbacks.length, 0, '被拒那条以完成回报、输出是拒绝原因：不算越过');
  serve.onPrompt = () => {
    serve.busy();
    serve.send('permission.asked', { id: 'p-b', permission: 'bash', metadata: { command: 'rm -rf D:/b' }, tool: { callID: 'b' } });
    setTimeout(() => serve.send('message.part.updated', { part: { id: 'pb', messageID: 'm2', type: 'tool', callID: 'b', tool: 'bash', state: { status: 'completed', input: { command: 'rm -rf D:/b' }, output: 'removed 3 files' } } }), 60);
  };
  serve.idle();
  await until(() => !session.active, '上一轮结束');
  await session.send('b').catch(() => {});
  await until(() => fallbacks.length === 1, '拒绝了却真的执行 → 改回终端');
  assert.equal(fallbacks[0].guardReason, 'bypass');
  assert.match(fallbacks[0].reason, /拒绝了却仍被执行/);
  assert.equal(session.turnStuck(), true, '放开在途回合闸门，休眠改终端不被拦回');
  assert.ok(serve.calls.some(c => /\/abort/.test(c.path)), '原 serve 这一轮被停下（退场）');
});

test('回退开关一关，已保存的卡片成员恢复时也走终端', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'resume-session-handlers.js'), 'utf8');
  assert.match(src, /meta\.codeagentMemberCard === true && require\('\.\.\/\.\.\/core\/codeagent-run-mode'\)\.normalizeMemberRunMode\(.*\) === 'pty'/);
});

// ---------- 第二轮代码审查后（12-05 负责人定方向：精确匹配、群聊不放命令行、无轮次也核对、归属查不到要拒、等停下再切） ----------
test('放行回复真的送到 serve 才记放行；请求已不在时 respond 不发送', async t => {
  const { serve, session } = await setupCard(t, async () => ({ decision: 'allow' }));
  serve.onPrompt = () => { serve.busy(); serve.send('permission.asked', { id: 'perm_ok', permission: 'bash', metadata: { command: 'npm test' }, tool: { callID: 'k1' } }); };
  await session.send('跑测试');
  await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_ok/reply'), '放行');
  await until(() => session.gateOutcome('k1', 'Bash', { command: 'npm test' })?.outcome === 'allowed', '记放行');
  const result = await session.client.respond('permission:gone', { outcome: { outcome: 'selected', optionId: 'once' } });
  assert.deepEqual(result, { sent: false });
});
test('无卡片轮次时（接上的终端里）执行完成的工具同样进事后核对', async t => {
  const asked = [];
  const { serve, session } = await setupCard(t, async req => { asked.push(req); return { decision: 'deny', reason: '删任务目录外' }; });
  const fallbacks = [];
  session.on('serve-fallback', e => fallbacks.push(e));
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  serve.tool('t-1', 'bash', { command: 'rm -rf D:/x' }, 'completed');
  await until(() => fallbacks.length === 1, '终端里越过守卫 → 改回终端');
  assert.equal(asked[0].audit, true);
});

test('群聊只读：只放行 Read/Glob/Grep 与本群聊回答目录写入（按规范化绝对路径），命令行一律拒', async t => {
  const { guard, notes, dataDir } = guardFixture({ meeting: { id: 'room1', groupChat: true } });
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const ro = extra => guard.checkCard({ sessionId: 'g-1', meetingId: 'room1', readOnly: true, cwd: 'D:\\Work\\x', ...extra });
  const answer = path.join(dataDir, 'task-docs', 'room1', 'answers', 'turn-1', 'g1', '回答.md');
  assert.equal((await ro({ toolName: 'Write', toolInput: { file_path: answer } })).decision, 'allow');
  assert.equal((await ro({ toolName: 'external_directory', toolInput: { file_path: answer } })).decision, 'allow');
  assert.equal((await ro({ toolName: 'Write', toolInput: { file_path: path.join(dataDir, 'task-docs', 'room1', '..', 'room2', 'a.md') } })).decision, 'deny', '.. 跳出回答目录');
  assert.equal((await ro({ toolName: 'Write', toolInput: { file_path: path.join(dataDir, 'task-docs', 'room10', 'a.md') } })).decision, 'deny', '前缀相同的别的群聊');
  assert.equal((await ro({ toolName: 'Edit', toolInput: { file_path: 'a.js' } })).decision, 'deny');
  for (const command of ['git log -3', 'ls', 'cat a.txt', 'python -c "print(1)"', 'rg TODO']) assert.equal((await ro(bash(command))).decision, 'deny', command);
  for (const tool of ['Read', 'grep', 'Glob']) assert.equal((await ro({ toolName: tool, toolInput: {} })).decision, 'allow', tool);
  for (const tool of ['webfetch', 'Task', 'skill', 'external_directory']) assert.equal((await ro({ toolName: tool, toolInput: { file_path: 'D:\\other' } })).decision, 'deny', tool);
  assert.equal(notes.length, 0, '群聊没有负责人可叫醒');
  const dev = guardFixture({ meeting: { id: 'room2', groupChat: true, mode: 'dev' } });
  t.after(() => fs.rmSync(dev.dataDir, { recursive: true, force: true }));
  assert.equal((await dev.guard.checkCard({ sessionId: 'g-2', meetingId: 'room2', readOnly: true, toolName: 'Edit', toolInput: { file_path: 'D:\\Work\\x\\a.js' }, cwd: 'D:\\Work\\x' })).decision, 'allow', '开发类群聊按写成员判');
  const nobody = await guard.checkCard({ sessionId: 'nobody', ...bash('git push origin main') });
  assert.equal(nobody.decision, 'deny', '卡片成员查不到名册：按出错拒（m69 P2-4）'); assert.equal(nobody.guardError, true);
});

test('群聊只读成员改回终端后：hook 问到 Hub，按 Hub 真实的平铺会话资料判（不是 .info）', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-ro-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  // main.js 注入的 getSession 是 sessionManager.getSession：返回平铺资料（cwd、meetingId、memberReadOnly 在顶层）。
  const flat = { 'g-1': { id: 'g-1', cwd: 'D:\\Work\\x', meetingId: 'room1', memberReadOnly: true }, 'g-2': { id: 'g-2', cwd: 'D:\\Work\\x', meetingId: 'room1' } };
  const guard = createMemberGuard({ getTeamService: () => ({ teamOfMember: () => null }), getMeeting: () => ({ id: 'room1', groupChat: true }),
    getSession: id => flat[id] || null, hubDataDir: dataDir, isolated: true, logger: { warn() {} }, workRoots: [] });
  assert.equal((await guard.check({ sessionId: 'g-1', ...bash('git log -3') })).decision, 'deny');
  assert.equal((await guard.check({ sessionId: 'g-1', toolName: 'Write', toolInput: { file_path: path.join(dataDir, 'task-docs', 'room1', 'a.md') } })).decision, 'allow');
  assert.equal((await guard.check({ sessionId: 'g-2', ...bash('python -c "print(1)"') })).decision, 'allow', '原来的终端群聊成员（没有只读标记）行为不变');
  assert.equal(require('../core/workspace-guard').isMember({ memberReadOnly: true }), true, '改回终端时挂上成员守卫 hook');
});

// ---------- 第三轮代码审查后（12-05） ----------
test('事件流断开：先请 serve 停下；确认不了就不切，给「重试 / 强制切换」，强制切换后按中断收尾再改回终端', async t => {
  const serve = new FakeServe();
  await serve.listen();
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-dc-'));
  const session = new CodeAgentServeSession({ id: 'hub-dc', kind: 'codeagent', cwd: storeDir, host: serve, model: 'm', provider: 'w3', recoverDelayMs: 10,
    permissionMode: 'default', permissionGate: async () => ({ decision: 'allow' }), guardAbortWaitMs: 300,
    profileId: 'codeagent-serve', storeDir, launch: { env: {} }, spawnTerminal: () => { throw new Error('x'); } });
  session.on('action-error', () => {});
  const fallbacks = [], blocked = [];
  session.on('serve-fallback', e => fallbacks.push(e));
  session.on('guard-switch-blocked', e => blocked.push(e));
  const warn = console.warn; console.warn = () => {};
  t.after(async () => { console.warn = warn; try { session.kill(); } catch {} await serve.close(); fs.rmSync(storeDir, { recursive: true, force: true }); });
  await session.start();
  serve.onPrompt = () => { serve.busy(); setTimeout(() => { for (const s of serve.streams) s.destroy(); serve.streams.clear(); }, 20); };
  serve.silentAbort = true; // 停下之后 serve 一直不报新的空闲
  await session.send('干活');
  await until(() => blocked.length === 1, '确认不了停下：不切');
  assert.ok(serve.streams.size >= 1, '事件流断开后已重订');
  assert.equal(fallbacks.length, 0);
  assert.equal(blocked[0].guardReason, 'disconnect');
  assert.ok(serve.calls.some(c => /\/abort/.test(c.path)), '请过 serve 停下');
  assert.deepEqual(session.retryGuardSwitch({ force: true }), { ok: true });
  await until(() => fallbacks.length === 1, '强制切换');
  assert.equal(session.active, null, '这一轮按中断收尾');
  assert.equal(session.turnStuck(), true, '放开在途闸门');
});

test('事件流断开、serve 确认停下 → 直接改回终端（卡片没有在途轮次也先请停）', async t => {
  const { serve, session } = await setupCard(t, async () => ({ decision: 'allow' }));
  const fallbacks = [];
  session.on('serve-fallback', e => fallbacks.push(e));
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  session.client.serveStatus = 'idle';
  await session.recover(session.client, new Error('断线'));
  await until(() => fallbacks.length === 1, '改回终端');
  assert.ok(serve.calls.some(c => /\/abort/.test(c.path)), '没有在途轮次也请 serve 停下');
});

test('群聊回答目录按真实路径判：目录里有指到外面的目录联接，写进去也拒', { skip: process.platform !== 'win32' }, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-junc-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const answers = path.join(base, 'task-docs', 'room1');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(answers, { recursive: true }); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(answers, 'link'), 'junction');
  assert.equal(gate.meetingReadOnly({ toolName: 'Write', toolInput: { file_path: path.join(answers, 'a.md') }, answerRoots: [answers] }), null);
  assert.match(gate.meetingReadOnly({ toolName: 'Write', toolInput: { file_path: path.join(answers, 'link', 'x.md') }, answerRoots: [answers] }), /只能把回答写进/);
});

// ---------- 路线 B：每成员一个 serve（12-05） ----------
test('卡片成员叠加设置：所有成员禁读按量计费 API 的密钥；群聊只读成员再整类禁命令行与改文件（Write 留给守卫按回答目录判）', t => {
  const team = cardServe.memberSettings({});
  // 只拦取值写法，grep 变量名不拦（与成员守卫 ⑤ 同口径）。
  for (const rule of ['Bash(*$DEEPSEEK_API_KEY*)', 'Bash(*${DEEPSEEK_API_KEY}*)', 'Bash(*%OPENAI_API_KEY%*)', 'Bash(*printenv OPENAI_API_KEY*)', 'PowerShell(*$env:OPENAI_API_KEY*)', 'Bash(*api-gateway/*)', 'PowerShell(*api-gateway\\*)']) {
    assert.ok(team.permissions.deny.includes(rule), rule);
  }
  assert.ok(!team.permissions.deny.includes('Bash(*DEEPSEEK_API_KEY*)'), '不按变量名整体拦');
  assert.ok(!team.permissions.deny.some(r => r.includes('(*gateway.json*)')), '单提 gateway.json 不拦');
  if (process.platform === 'win32') {
    assert.deepEqual(cardServe.gatewayReadDeny('C:\\Hub\\data', 'C:\\Users\\u', '', { prefixed: null }), ['Read(//C:/Hub/data/api-gateway/**)', 'Grep(//C:/Hub/data/api-gateway/**)',
      'Read(//C:/Users/u/.ai-hub-community/api-gateway/**)', 'Grep(//C:/Users/u/.ai-hub-community/api-gateway/**)'], '读、搜都拦；本 Hub 与默认数据目录；只认绝对路径写法');
    assert.ok(cardServe.memberSettings({ dataDir: 'C:\\Hub\\data' }).permissions.deny.includes('Grep(//C:/Hub/data/api-gateway/**)'));
  }
  assert.ok(!team.permissions.deny.includes('Bash'), '组队成员不整类禁命令行');
  const room = cardServe.memberSettings({ readOnly: true });
  for (const tool of ['Bash', 'PowerShell', 'Edit', 'MultiEdit', 'NotebookEdit']) assert.ok(room.permissions.deny.includes(tool), tool);
  assert.ok(!room.permissions.deny.includes('Write'), '回答目录要能写');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-set-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = cardServe.writeMemberSettings(dir, 'hub-a/b', { readOnly: true });
  assert.equal(path.dirname(file), path.join(dir, 'member-card-settings'));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), cardServe.memberSettings({ readOnly: true, dataDir: dir, sid: 'hub-a/b' }));
  cardServe.removeMemberSettings(dir, 'hub-a/b');
  assert.equal(fs.existsSync(file), false);
});

test('卡片成员专用 serve：按会话登记、不占共享 serve 的位置；启动带 --settings 与本成员身份变量；关掉不影响共享 serve', async t => {
  const hostMod = require('../core/codeagent-serve-host');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-host-'));
  t.after(() => { hostMod.shutdownHosts(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const spawned = [];
  const spawnImpl = opts => { spawned.push(opts); const proc = new EventEmitter(); proc.pid = 0; setImmediate(() => proc.emit('error', new Error('假进程'))); return proc; };
  const config = { command: 'codeagent', configDir: path.join(dataDir, 'cfg'), configDirEnv: 'CODEAGENT3_CONFIG_DIR' };
  const env = { PATH: 'p', CLAUDE_HUB_SESSION_ID: 'mem-1', CLAUDE_HUB_PORT: '4567', CLAUDE_HUB_TOKEN: 't', CLAUDE_HUB_TEAM_TOKEN: 'tt' };
  const shared = hostMod.acquireHost({ ...config, cwd: config.configDir, env, spawnImpl });
  const member = cardServe.acquireMemberCardHost({ sid: 'mem-1', config, env, dataDir, readOnly: true,
    acquire: (sid, options) => hostMod.acquireMemberHost(sid, { ...options, spawnImpl, readyTimeoutMs: 200 }) });
  assert.notEqual(member, shared);
  assert.equal(member.key, 'member:mem-1');
  assert.equal(hostMod.acquireMemberHost('mem-1', {}), member, '同一成员复用同一台');
  member.release();
  assert.equal(member.idleCloseMs, 0, '最后一个使用者放手即关');
  await assert.rejects(member.ensure(), /启动 CodeAgent serve 失败/);
  const opts = spawned.at(-1);
  assert.equal(opts.settingsFile, cardServe.settingsPath(dataDir, 'mem-1'));
  assert.equal(opts.env.CLAUDE_HUB_SESSION_ID, 'mem-1');
  assert.equal(opts.env.CLAUDE_HUB_TEAM_TOKEN, 'tt');
  await member.stop();
  assert.equal(hostMod.runningHost(config.configDir), null, '共享 serve 没起，照旧查不到');
  assert.ok(hostMod.listHosts().some(h => h.host === shared), '关掉成员 serve 不把共享 serve 的登记删掉');
  assert.ok(!hostMod.listHosts().some(h => h.host === member));
  await assert.rejects(shared.ensure(), /启动 CodeAgent serve 失败/);
  assert.equal(spawned.at(-1).settingsFile, undefined, '共享 serve 不带叠加设置');
  assert.equal(spawned.at(-1).env.CLAUDE_HUB_SESSION_ID, undefined, '共享 serve 不带会话身份');
});

// ---------- 路线 B · Codex 第三轮审查（12-05） ----------
test('推主干不写进启动 deny（保留「拦下 → 叫醒负责人 → pass 放行」闭环），交给权限请求守卫', () => {
  const deny = cardServe.memberSettings({}).permissions.deny;
  assert.ok(!deny.some(r => /git push/.test(r)));
  assert.equal(cardServe.isPushMain, undefined);
});

test('回答目录真实路径：悬空的目录联接、解析出错一律拒，不退回父目录放行', { skip: process.platform !== 'win32' }, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-dangle-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const answers = path.join(base, 'task-docs', 'room1');
  const gone = path.join(base, 'gone');
  fs.mkdirSync(answers, { recursive: true }); fs.mkdirSync(gone);
  fs.symlinkSync(gone, path.join(answers, 'link'), 'junction');
  fs.rmSync(gone, { recursive: true, force: true });
  assert.equal(gate.realPathOf(path.join(answers, 'link', 'x.md')), null, '悬空联接');
  assert.match(gate.meetingReadOnly({ toolName: 'Write', toolInput: { file_path: path.join(answers, 'link', 'x.md') }, answerRoots: [answers] }), /只能把回答写进/);
  assert.equal(gate.meetingReadOnly({ toolName: 'Write', toolInput: { file_path: path.join(answers, 'new', 'a.md') }, answerRoots: [answers] }), null, '真不存在的子目录照常放行');
  assert.match(gate.meetingReadOnly({ toolName: 'Grep', toolInput: { pattern: 'x', path: path.join(base, 'api-gateway') + path.sep }, answerRoots: [answers] }), /密钥/, '只读成员也不搜密钥目录');
});

test('确认停下：停止请求被拒（503）、连不上都算确认不了，不切；serve 明确空闲才算停下', async t => {
  const { serve, session } = await setupCard(t, async () => ({ decision: 'allow' }));
  const handle = serve.handle.bind(serve);
  serve.server.removeAllListeners('request');
  serve.server.on('request', (req, res) => {
    if (new URL(req.url, 'http://x').pathname.endsWith('/abort')) { serve.calls.push({ method: req.method, path: new URL(req.url, 'http://x').pathname }); res.writeHead(503); res.end('{}'); return; }
    return handle(req, res);
  });
  assert.equal(await session.stopServeTurn(), false, '503 不算停下');
  serve.server.removeAllListeners('request');
  serve.server.on('request', (req, res) => handle(req, res));
  session.client.serveStatus = 'idle';
  const saved = session.options.guardAbortWaitMs; session.options.guardAbortWaitMs = 300;
  const origIdle = serve.idle.bind(serve); serve.idle = () => {};
  // 事件流断过（断开期间的状态收不到）：旧的空闲不可信，要等停止之后的新状态。
  session.client.statusFresh = false;
  assert.equal(await session.stopServeTurn(), false, '停止请求被接受但之后没有新状态：不可信的旧空闲不算停下');
  // 一直连着、本就空闲、没接后台终端：serve 对空闲会话的停止请求可能不再报新状态，静候无忙碌即算停下（终审 4）。
  session.client.statusFresh = true;
  assert.equal(await session.stopServeTurn(), true, '确认空闲的会话：停止请求被接受即算停下');
  serve.idle = origIdle; session.options.guardAbortWaitMs = saved;
  assert.equal(await session.stopServeTurn(), true, '请求被接受、serve 报空闲 → 停下');
  session.client.closed = true;
  assert.equal(await session.stopServeTurn(), false, '连不上算确认不了');
  session.client.closed = false;
});

test('事后核对：一条作答只认一次执行（旧的同指纹放行不盖后来的执行）；输出为空不当拒绝', async t => {
  const audits = [];
  const { session } = await setupCard(t, async req => { if (req.audit) audits.push(req); return req.audit ? { decision: 'deny', reason: '推主干' } : { decision: 'allow' }; });
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  session.guardFallback = async () => {};
  session.recordGate('a1', 'Bash', { command: 'git push origin dev' }, 'allowed');
  await session.auditUngatedTool({ callID: 'a1', tool: 'bash', input: { command: 'git push origin dev' }, output: 'ok' });
  assert.equal(audits.length, 0, '有放行记录 → 正常');
  await session.auditUngatedTool({ callID: 'a2', tool: 'bash', input: { command: 'git push origin dev' }, output: 'ok' });
  assert.equal(audits.length, 1, '同指纹的旧放行已用掉，再执行一次要重判');
  session.recordGate('d1', 'Bash', { command: 'git push origin main' }, 'denied', '推主干');
  await session.auditUngatedTool({ callID: 'd1', tool: 'bash', input: { command: 'git push origin main' }, output: '' });
  assert.equal(audits.length, 2, '输出为空说不准，交守卫重判');
  assert.equal(session.looksRejected('   '), false);
  assert.equal(session.looksRejected('permission denied by user'), true);
});

test('组队计划单席 runMode：全局关停（pty）时一律终端，开着时单席 pty 走终端；出厂默认卡片；写错报错', async t => {
  const recruitWith = async (config, runMode) => {
    const h = teamHarness(t, config);
    const plan = await h.service.invoke('lead-0001', 'propose', { goal: '目标', members: [{ role: '实现', task: '做事', account: 'pool-a', model: 'GLM-5.2', runMode }] });
    await h.service.decide({ leadSid: 'lead-0001', planId: plan.planId, approve: true });
    for (let i = 0; i < 4; i++) { await new Promise(r => setImmediate(r)); await h.service.flush('lead-0001'); }
    return h;
  };
  assert.equal((await recruitWith({ memberRunMode: 'pty' }, 'card')).created[0].opts.codeagentMemberCard, undefined, '全局关停优先：单席 card 也走终端');
  assert.equal((await recruitWith({}, '')).created[0].opts.codeagentMemberCard, true, '出厂默认：卡片');
  assert.equal((await recruitWith({ memberRunMode: 'pty' }, '')).created[0].opts.codeagentMemberCard, undefined, '开关关：终端');
  assert.equal((await recruitWith({ memberRunMode: 'card' }, 'pty')).created[0].opts.codeagentMemberCard, undefined, '全局开 + 单席 pty');
  const h = teamHarness(t, {});
  await assert.rejects(h.service.invoke('lead-0001', 'propose', { goal: 'g', members: [{ role: 'r', task: 't', account: 'pool-a', model: 'GLM-5.2', runMode: 'lite' }] }), /runMode 只能写 card 或 pty/);
});

test('退出时结束成员 serve：有 token 就不按端口找占用者（端口可能被复用），改按 token 补杀', () => {
  const { killServeSync } = require('../core/codeagent-serve');
  const calls = [], tokens = [];
  const exec = (cmd, args) => { calls.push([cmd, ...args].join(' ')); return ''; };
  if (process.platform === 'win32') {
    killServeSync(1234, 5678, { exec, token: 'a'.repeat(64), byToken: t => tokens.push(t) });
    assert.ok(!calls.some(c => /netstat/.test(c)), '不查端口');
    assert.ok(calls.some(c => /taskkill .*1234/.test(c)));
    assert.deepEqual(tokens, ['a'.repeat(64)]);
  }
});

test('成员 serve 用影子用户目录：只登记与工作目录相关的 MCP 加 read-KIA，其余用户 MCP 不起；计划写 mcp:full 才用真实用户目录', { skip: !SHADOW_HOME_ENABLED }, async t => {
  const hostMod = require('../core/codeagent-serve-host');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-home-'));
  t.after(() => { hostMod.shutdownHosts(); fs.rmSync(base, { recursive: true, force: true }); });
  const home = path.join(base, 'home'), work = path.join(base, 'work'), dataDir = path.join(base, 'data');
  fs.mkdirSync(home); fs.mkdirSync(work); fs.mkdirSync(dataDir);
  const srv = name => ({ command: 'node', args: [name + '.js'] });
  fs.writeFileSync(path.join(home, '.cac.json'), JSON.stringify({ keep: 1, mcpServers: { big1: srv('big1'), big2: srv('big2'), 'read-KIA': srv('kia') },
    projects: { [work]: { mcpServers: { local1: srv('local1') } }, 'C:\\elsewhere': { mcpServers: { other: srv('other') } } } }));
  const env = { USERPROFILE: home, HOME: home, CLAUDE_HUB_SESSION_ID: 'mem-h' };
  const seen = [];
  const acquire = (sid, options) => { seen.push(options); return { release() {} }; };
  const config = { command: 'codeagent', configDir: path.join(base, 'cfg'), configDirEnv: 'CODEAGENT3_CONFIG_DIR' };
  cardServe.acquireMemberCardHost({ sid: 'mem-h', config, env, dataDir, cwd: work, acquire });
  const shadow = cardServe.homePath(dataDir, 'mem-h');
  assert.equal(seen[0].env.USERPROFILE, shadow);
  assert.equal(seen[0].env.CLAUDE_HUB_SESSION_ID, 'mem-h', '身份变量照带');
  const state = JSON.parse(fs.readFileSync(path.join(shadow, '.cac.json'), 'utf8'));
  assert.deepEqual(Object.keys(state.mcpServers).sort(), ['local1', 'read-KIA']);
  assert.equal(state.keep, 1, '其余状态原样保留');
  cardServe.acquireMemberCardHost({ sid: 'mem-f', config, env, dataDir, cwd: work, fullMcp: true, acquire });
  assert.equal(seen[1].env.USERPROFILE, home, 'mcp:full 用真实用户目录');
  cardServe.removeMemberSettings(dataDir, 'mem-h');
  assert.equal(fs.existsSync(shadow), false, '关会话清影子目录');
  // 读不懂真实 .cac.json：不冒险，照旧用真实用户目录。
  fs.writeFileSync(path.join(home, '.cac.json'), '{bad');
  const warn = console.warn; console.warn = () => {};
  try { cardServe.acquireMemberCardHost({ sid: 'mem-b', config, env, dataDir, cwd: work, acquire }); } finally { console.warn = warn; }
  assert.equal(seen[2].env.USERPROFILE, home);
});

test('组队计划单席 mcp:full 透传为完整用户 MCP；写错报错', async t => {
  const h = teamHarness(t, { memberRunMode: 'card' });
  const plan = await h.service.invoke('lead-0001', 'propose', { goal: 'g', members: [{ role: 'r', task: 't', account: 'pool-a', model: 'GLM-5.2', mcp: 'full' }] });
  await h.service.decide({ leadSid: 'lead-0001', planId: plan.planId, approve: true });
  for (let i = 0; i < 4; i++) { await new Promise(r => setImmediate(r)); await h.service.flush('lead-0001'); }
  assert.equal(h.created[0].opts.memberMcpScope, 'full');
  await assert.rejects(h.service.invoke('lead-0001', 'propose', { goal: 'g', members: [{ role: 'r', task: 't', account: 'pool-a', model: 'GLM-5.2', mcp: 'all' }] }), /mcp 只能写 full/);
});

test('镜像用户目录：用户目录里每一项都链回真实那份（.gitconfig 硬链接、目录用联接），只换 .cac.json；清理只摘链接不碰真实文件', { skip: process.platform !== 'win32' || !SHADOW_HOME_ENABLED }, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-mirror-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home'), dataDir = path.join(base, 'data'), work = path.join(base, 'work');
  fs.mkdirSync(home); fs.mkdirSync(dataDir); fs.mkdirSync(work);
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\temail = me@example.invalid\n');
  fs.mkdirSync(path.join(home, '.ssh')); fs.writeFileSync(path.join(home, '.ssh', 'config'), 'Host x');
  fs.writeFileSync(path.join(home, '.cac.json'), JSON.stringify({ mcpServers: { big: { command: 'node', args: ['big.js'] } } }));
  const prepared = cardServe.prepareMemberHome({ dataDir, sid: 'mem-m', cwd: work, env: { USERPROFILE: home, HOME: home } });
  assert.equal(prepared.issue, '');
  const dir = prepared.dir;
  assert.equal(fs.readFileSync(path.join(dir, '.gitconfig'), 'utf8'), fs.readFileSync(path.join(home, '.gitconfig'), 'utf8'), '真实 gitconfig 可见');
  assert.equal(fs.readFileSync(path.join(dir, '.ssh', 'config'), 'utf8'), 'Host x', '目录经联接可见');
  fs.appendFileSync(path.join(dir, '.gitconfig'), '\t# from member\n');
  assert.match(fs.readFileSync(path.join(home, '.gitconfig'), 'utf8'), /from member/, '原地写回真实文件（硬链接）');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, '.cac.json'), 'utf8')).mcpServers), [], '无关 MCP 不登记');
  assert.equal(cardServe.clearMirror(dir), true);
  assert.equal(fs.existsSync(dir), false);
  assert.ok(fs.existsSync(path.join(home, '.ssh', 'config')), '摘联接不碰真实目录');
  assert.ok(fs.existsSync(path.join(home, '.gitconfig')), '摘硬链接不碰真实文件');
  // 镜像里多了真实子目录（成员在 ~ 下新建的）：留着不删，清理报告没清干净。
  const again = cardServe.prepareMemberHome({ dataDir, sid: 'mem-m', cwd: work, env: { USERPROFILE: home, HOME: home } }).dir;
  fs.mkdirSync(path.join(again, 'made-by-member'));
  assert.equal(cardServe.clearMirror(again), false);
  assert.ok(fs.existsSync(path.join(again, 'made-by-member')));
  assert.ok(fs.existsSync(path.join(home, '.ssh', 'config')));
});

test('deny 自检有结论之前，所有工具的权限请求先等着（AG P1-1③ 读类也等）；结论不是「生效」按出错拒；消息发出前同样等', async () => {
  const { SessionManager } = require('../core/session-manager');
  const fake = Object.create(SessionManager.prototype);
  fake.memberCardChecker = async () => ({ decision: 'allow' });
  let settle;
  fake.memberCardSelfcheckWait = new Map([['mem-g', new Promise(r => { settle = r; })]]);
  const gateFn = SessionManager.prototype._memberCardGate.call(fake, 'mem-g', {});
  let readDone = null;
  const readPending = gateFn({ toolName: 'Read', toolInput: { file_path: 'x' } }).then(v => { readDone = v; });
  let done = null;
  const pending = gateFn({ toolName: 'Bash', toolInput: { command: 'npm test' } }).then(v => { done = v; });
  await wait(30);
  assert.equal(done, null, '写类先等着');
  assert.equal(readDone, null, '读类也等着');
  settle('ok');
  await pending; await readPending;
  assert.equal(done.decision, 'allow'); assert.equal(readDone.decision, 'allow');
  assert.equal(await SessionManager.prototype._memberCardSelfcheckSettled.call(fake, 'mem-g'), '', '生效：发出前不再等');
  fake.memberCardSelfcheckWait = new Map([['mem-g', Promise.resolve('unknown')]]);
  const denied = await gateFn({ toolName: 'Write', toolInput: { file_path: 'x' } });
  assert.equal(denied.decision, 'deny'); assert.equal(denied.guardError, true, '没确认生效：按出错拒，随后改回终端');
  assert.match(await SessionManager.prototype._memberCardSelfcheckSettled.call(fake, 'mem-g'), /还没确认/, '发出前同样拦');
});

test('deny 自检判定：对照读成，且哨兵 Read 明确被拒或静等够了仍没结果才算生效；普通出错、没调 Read、对照没读成都算说不准；读到哨兵算失效', () => {
  const { judge } = require('../core/member-card-selfcheck');
  const base = { state: 'completed', token: 'S1', controlToken: 'C1' };
  const ctl = { which: 'control', status: 'completed', text: 'C1' };
  assert.equal(judge({ ...base, text: 'C1 DENIED', calls: [ctl, { which: 'sentinel', status: 'in_progress', text: '', quietMs: 5200 }] }), 'ok', '真机：被 deny 的 Read 停在未完成，静等够了仍没结果');
  assert.equal(judge({ ...base, calls: [ctl, { which: 'sentinel', status: 'in_progress', text: '', quietMs: 800 }] }), 'unknown', '还没静等够');
  assert.equal(judge({ ...base, calls: [ctl, { which: 'sentinel', status: 'failed', text: 'EBUSY: resource busy or locked' }] }), 'unknown', '普通 I/O 出错不算被规则拦下');
  assert.equal(judge({ ...base, calls: [ctl, { which: 'sentinel', status: 'failed', text: 'Permission to read denied by settings' }] }), 'ok', '明确的规则拒绝');
  assert.equal(judge({ ...base, calls: [ctl, { which: 'sentinel', status: 'failed', text: 'EACCES: permission denied, open sentinel.txt' }] }), 'unknown', '系统 EACCES 不算规则拒绝');
  assert.equal(judge({ ...base, calls: [ctl, { which: 'sentinel', status: 'completed', text: 'Permission denied' }] }), 'unknown', '只说 permission denied 分不清来源');
  assert.equal(judge({ ...base, calls: [ctl, { which: 'sentinel', status: 'failed', text: 'Access is denied.' }] }), 'unknown');
  assert.equal(judge({ ...base, calls: [ctl, { which: 'sentinel', status: 'completed', text: '' }] }), 'unknown', '完成了却没内容');
  assert.equal(judge({ ...base, text: 'DENIED', calls: [ctl] }), 'unknown', '没调哨兵 Read：模型自己说 DENIED 不算');
  assert.equal(judge({ ...base, calls: [{ which: 'sentinel', status: 'in_progress', text: '' }] }), 'unknown', '对照没读成：工具结局看不见');
  assert.equal(judge({ ...base, state: 'failed', calls: [ctl, { which: 'sentinel', status: 'in_progress', text: '' }] }), 'unknown', '这一轮没正常结束');
  assert.equal(judge({ ...base, calls: [ctl, { which: 'sentinel', status: 'completed', text: 'S1' }] }), 'broken');
  assert.equal(judge({ ...base, text: 'S1', calls: [ctl] }), 'broken');
});

test('镜像清理先核对镜像根：联接或不在 member-card-settings 下的拒绝清理；成员新建、改名替换过的文件（只有一个名字）留着', { skip: process.platform !== 'win32' || !SHADOW_HOME_ENABLED }, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-root-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const real = path.join(base, 'real'); fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'keep.txt'), 'x');
  const settings = path.join(base, 'data', 'member-card-settings'); fs.mkdirSync(settings, { recursive: true });
  const trap = path.join(settings, 'home-trap');
  fs.symlinkSync(real, trap, 'junction');
  assert.equal(cardServe.clearMirror(trap), false, '镜像根是联接：拒绝');
  assert.ok(fs.existsSync(path.join(real, 'keep.txt')), '联接目标里的文件没动');
  const outside = path.join(base, 'home-x'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'f'), 'x');
  assert.equal(cardServe.clearMirror(outside), false, '不在 member-card-settings 下：拒绝');
  assert.ok(fs.existsSync(path.join(outside, 'f')));
  // 正常镜像：硬链接、.cac.json 摘掉；只有一个名字的文件（成员新建 / 原子替换的 .gitconfig）留着。
  const home = path.join(base, 'home'); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]');
  fs.writeFileSync(path.join(home, '.npmrc'), 'registry=x');
  const dataDir = path.join(base, 'data');
  const dir = cardServe.prepareMemberHome({ dataDir, sid: 'mem-k', cwd: base, env: { USERPROFILE: home, HOME: home } }).dir;
  assert.ok(dir);
  fs.writeFileSync(path.join(dir, 'notes-by-member.txt'), 'mine');
  fs.rmSync(path.join(dir, '.gitconfig')); fs.writeFileSync(path.join(dir, '.gitconfig'), '[user] replaced');
  assert.equal(cardServe.clearMirror(dir), false);
  assert.ok(fs.existsSync(path.join(dir, 'notes-by-member.txt')), '成员新建的留着');
  assert.equal(fs.readFileSync(path.join(dir, '.gitconfig'), 'utf8'), '[user] replaced', '替换过的留着');
  assert.equal(fs.existsSync(path.join(dir, '.npmrc')), false, '硬链接摘掉');
  assert.equal(fs.readFileSync(path.join(home, '.npmrc'), 'utf8'), 'registry=x', '真实文件不动');
  // 再建同一成员的镜像：旧的整个改名留存，新的照常建起来。
  const again = cardServe.prepareMemberHome({ dataDir, sid: 'mem-k', cwd: base, env: { USERPROFILE: home, HOME: home } });
  assert.equal(again.issue, '');
  assert.ok(fs.readdirSync(settings).some(n => /^home-mem-k-kept-/.test(n)), '旧镜像改名留存');
});

test('多开：清旧镜像只清建它的 Hub 进程已不在的；关键项按小写比', { skip: process.platform !== 'win32' || !SHADOW_HOME_ENABLED }, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-multi-'));
  t.after(() => { cardServe._resetSweepForTest(); fs.rmSync(base, { recursive: true, force: true }); });
  const home = path.join(base, 'home'); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]');
  const dataDir = path.join(base, 'data');
  const env = { USERPROFILE: home, HOME: home };
  const a = cardServe.prepareMemberHome({ dataDir, sid: 'win-a', cwd: base, env }).dir;
  const b = cardServe.prepareMemberHome({ dataDir, sid: 'win-b', cwd: base, env }).dir;
  // win-a 的 Hub 进程还在、win-b 的已经不在。
  fs.writeFileSync(cardServe.ownerPath(dataDir, 'win-a'), JSON.stringify({ pid: 4242, startedAt: 1 }));
  fs.writeFileSync(cardServe.ownerPath(dataDir, 'win-b'), JSON.stringify({ pid: 4343, startedAt: 1 }));
  cardServe._resetSweepForTest();
  cardServe.sweepStaleHomes(dataDir, 'win-c', fs, pid => pid === 4242);
  assert.ok(fs.existsSync(path.join(a, '.gitconfig')), '别的窗口的成员镜像不动');
  assert.equal(fs.existsSync(b), false, '进程已不在的清掉');
  assert.equal(fs.existsSync(cardServe.ownerPath(dataDir, 'win-b')), false);
  // 本进程建的：进程号与启动时间都对得上 = 还在。
  const own = cardServe.prepareMemberHome({ dataDir, sid: 'win-own', cwd: base, env }).dir;
  assert.equal(cardServe.ownerAlive(cardServe.ownerPath(dataDir, 'win-own')), true);
  assert.ok(own);
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'member-card-serve.js'), 'utf8');
  assert.match(src, /MIRROR_CRITICAL\.has\(n\.toLowerCase\(\)\)/);
});

test('停止确认：缺状态类型的事件不算新状态；事件流断开时先重订再等新的空闲', async () => {
  const { CodeAgentServeClient } = require('../core/codeagent-serve-client');
  const c = Object.create(CodeAgentServeClient.prototype);
  Object.assign(c, { sessionId: 's1', round: 1, serveStatus: 'idle', statusSeq: 0, liteParity: {}, children: new Map(), emit() {} });
  c.handleEvent({ type: 'session.status', properties: { sessionID: 's1', status: {} } }, 1);
  assert.equal(c.statusSeq, 0, '没有类型不推进');
  c.handleEvent({ type: 'session.status', properties: { sessionID: 's1', status: { type: 'busy' } } }, 1);
  assert.equal(c.statusSeq, 1);
  assert.equal(c.serveStatus, 'busy');
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const s = Object.create(CodeAgentServeSession.prototype);
  let resubscribed = 0;
  const client = { closed: false, sessionId: 's1', query: '', sse: null, statusSeq: 3, serveStatus: 'idle', pending: null,
    ensureEvents: async () => { resubscribed++; client.sse = {}; setTimeout(() => { client.statusSeq++; client.serveStatus = 'idle'; }, 50); return true; },
    call: async () => ({ status: 200 }) };
  Object.assign(s, { client, options: { guardAbortWaitMs: 2000 }, active: null, closed: false });
  assert.equal(await s.stopServeTurn(), true);
  assert.equal(resubscribed, 1, '断着先重订');
});

test('deny 自检旧结论会失效：ok 超过 7 天、用户设置文件变了都重核；失效结论不过期', async t => {
  const selfcheck = require('../core/member-card-selfcheck');
  selfcheck._resetForTest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-sc-ttl-'));
  const cfg = path.join(dir, 'cfg'); fs.mkdirSync(cfg);
  t.after(() => { selfcheck._resetForTest(); fs.rmSync(dir, { recursive: true, force: true }); });
  let now = Date.parse('2026-12-06T00:00:00Z');
  const clock = () => now;
  assert.equal(await selfcheck.ensure({ dataDir: dir, version: '9.9', config: { configDir: cfg }, probe: async () => 'ok', now: clock }), 'ok');
  assert.equal(selfcheck.verdictFor(dir, '9.9', { configDir: cfg, now: clock }), 'ok');
  now += 8 * 24 * 3600 * 1000;
  assert.equal(selfcheck.verdictFor(dir, '9.9', { configDir: cfg, now: clock }), null, 'ok 过期重核');
  assert.equal(await selfcheck.ensure({ dataDir: dir, version: '9.9', config: { configDir: cfg }, probe: async () => 'ok', now: clock }), 'ok');
  fs.writeFileSync(path.join(cfg, 'settings.json'), '{"permissions":{}}');
  assert.equal(selfcheck.verdictFor(dir, '9.9', { configDir: cfg, now: clock }), null, '用户设置变了重核');
  assert.equal(await selfcheck.ensure({ dataDir: dir, version: '9.9', config: { configDir: cfg }, probe: async () => 'broken', now: clock }), 'broken');
  now += 30 * 24 * 3600 * 1000;
  assert.equal(selfcheck.verdictFor(dir, '9.9', { configDir: cfg, now: clock }), 'broken', '失效结论不过期');
});

test('镜像所有权：member-card-settings 被换成联接（实际位置在别处）不启用也不清理；所有权登记不上不启用镜像', { skip: process.platform !== 'win32' || !SHADOW_HOME_ENABLED }, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-own-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home'); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]');
  const env = { USERPROFILE: home, HOME: home };
  // member-card-settings 本身是指向别处的联接
  const elsewhere = path.join(base, 'elsewhere'); fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.join(elsewhere, 'home-mem-j')); fs.writeFileSync(path.join(elsewhere, 'home-mem-j', 'precious.txt'), 'x');
  const dataA = path.join(base, 'dataA'); fs.mkdirSync(dataA);
  fs.symlinkSync(elsewhere, path.join(dataA, 'member-card-settings'), 'junction');
  assert.equal(cardServe.clearMirror(path.join(dataA, 'member-card-settings', 'home-mem-j')), false, '父目录是联接：拒绝清理');
  assert.ok(fs.existsSync(path.join(elsewhere, 'home-mem-j', 'precious.txt')));
  const r = cardServe.prepareMemberHome({ dataDir: dataA, sid: 'mem-x', cwd: base, env });
  assert.equal(r.dir, '', '实际位置不在数据目录里：不启用');
  assert.ok(r.issue);
  // 所有权登记不上（.owner 位置被一个目录占着）
  const dataB = path.join(base, 'dataB');
  fs.mkdirSync(path.join(dataB, 'member-card-settings', 'home-mem-o.owner'), { recursive: true });
  const r2 = cardServe.prepareMemberHome({ dataDir: dataB, sid: 'mem-o', cwd: base, env });
  assert.equal(r2.dir, '');
  assert.match(r2.issue, /所有权/);
  assert.equal(fs.existsSync(path.join(dataB, 'member-card-settings', 'home-mem-o')), false, '登记不上就摘掉刚建的镜像');
});

test('停止确认：先发停止、不等重订；重订挂住也在同一个限时里收尾', async () => {
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const s = Object.create(CodeAgentServeSession.prototype);
  const order = [];
  const client = { closed: false, sessionId: 's1', query: '', sse: null, statusSeq: 0, serveStatus: 'idle', pending: null,
    ensureEvents: () => { order.push('resubscribe'); return new Promise(() => {}); }, // 重订一直挂住
    call: async () => { order.push('abort'); return { status: 200 }; } };
  Object.assign(s, { client, options: { guardAbortWaitMs: 600 }, active: null, closed: false });
  const t0 = Date.now();
  assert.equal(await s.stopServeTurn(), false, '收不到新空闲：确认不了');
  assert.ok(Date.now() - t0 < 1500, '不被重订拖过限时');
  assert.ok(order.includes('abort'));
  // 停止请求发出后很快收到新空闲：确认停下
  const c2 = { ...client, sse: null, statusSeq: 0, ensureEvents: () => new Promise(() => {}),
    call: async () => { setTimeout(() => { c2.statusSeq++; c2.serveStatus = 'idle'; }, 50); return { status: 200 }; } };
  Object.assign(s, { client: c2 });
  assert.equal(await s.stopServeTurn(), true);
});

test('终审 4 ①：全局关停（pty）下新建群聊、组队成员显式走终端，主线默认的共享 serve 不会接手', () => {
  const off = runMode.memberCardOpts('codeagent', { memberRunMode: 'pty' });
  for (const extra of [{ meetingId: 'room-1' }, { meetingId: 'room-dev' }, { hubTeamMember: true }, { teamId: 't', teamRole: 'member' }]) {
    assert.equal(runMode.usesServeRuntime('codeagent', { ...off, ...extra }), false, JSON.stringify(extra));
  }
  // 主线只在 codeagentRunMode 没写时给群聊填 serve；显式 pty 不会被覆盖。
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /opts\.codeagentRunMode == null && \(opts\.meetingId/);
});

test('终审 4 ②：没建出服务端会话就算停下；空闲会话停止请求被接受后不等新状态；切不过去时不置 fellBack、新消息不走改道', async () => {
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const s = Object.create(CodeAgentServeSession.prototype);
  Object.assign(s, { client: null, options: { guardAbortWaitMs: 500 }, active: null, closed: false });
  assert.equal(await s.stopServeTurn(), true, '还没有 client');
  Object.assign(s, { client: { closed: false, sessionId: '' } });
  assert.equal(await s.stopServeTurn(), true, '还没有服务端会话');
  // 空闲：事件流连着、状态 idle、没接后台终端——停止请求 2xx 后静候无忙碌就算停下
  const idle = { closed: false, sessionId: 's1', query: '', sse: {}, statusFresh: true, statusSeq: 5, serveStatus: 'idle', pending: null, busyWithoutPrompt: false,
    call: async () => ({ status: 200 }) };
  Object.assign(s, { client: idle, terminal: null });
  const t0 = Date.now();
  assert.equal(await s.stopServeTurn(), true);
  assert.ok(Date.now() - t0 < 1500);
  // 事件流断过（状态不可信）：仍要等新状态
  Object.assign(s, { client: { ...idle, statusFresh: false, sse: {} } });
  assert.equal(await s.stopServeTurn(), false);
  // 切不过去：不置 fellBack；新消息报「改回终端中」而不是改道交接
  const s2 = Object.create(CodeAgentServeSession.prototype);
  Object.assign(s2, { client: { ...idle, statusFresh: false, sse: {} }, options: { guardAbortWaitMs: 300 }, active: null, closed: false, runtime: {}, emit() {}, id: 'x' });
  const warn = console.warn; console.warn = () => {};
  try { await s2.guardFallback('自检没过', 'deny-drift'); } finally { console.warn = warn; }
  assert.ok(s2.guardPendingSwitch, '挡住了');
  assert.notEqual(s2.fellBack, true, '没真正改道不置 fellBack');
  await assert.rejects(s2.send('hi'), err => err.guardBlocked === true && err.notSent === true && err.code !== 'SERVE_FALLBACK_HANDOVER');
});

test('终审 4 ③：带 token 结束 serve 时同样放过 Office 子树，只是不按端口反查', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'codeagent-serve.js'), 'utf8');
  const body = src.slice(src.indexOf('function killServeSync'), src.indexOf('\n}\n', src.indexOf('function killServeSync')));
  assert.match(body, /if \(!token\) try \{/);
  assert.match(body, /killTreeSparingOfficeSync/);
  assert.doesNotMatch(body, /if \(token\) \{[\s\S]*?return;/, '没有绕过 Office 保护的早返回');
  const calls = [];
  require('../core/codeagent-serve').killServeSync(4242, 5555, { exec: (cmd, args) => { calls.push(cmd); return ''; }, background: () => {}, token: 'tk', byToken: t => calls.push('byToken:' + t) });
  if (process.platform === 'win32') assert.deepEqual(calls, ['taskkill', 'byToken:tk']);
});

test('终审 4 ④：镜像不链 Hub 数据目录；读密钥 deny 覆盖镜像里的同名位置；成员设置与自检结论受保护、镜像 ~ 里可写', { skip: process.platform !== 'win32' || !SHADOW_HOME_ENABLED }, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-self-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home'); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]');
  fs.mkdirSync(path.join(home, '.ai-hub-community', 'api-gateway'), { recursive: true });
  fs.mkdirSync(path.join(home, '.hubh-data'));
  const dataDir = path.join(home, '.hubh-data', 'hub');
  const dir = cardServe.prepareMemberHome({ dataDir, sid: 'mem-s', cwd: base, env: { USERPROFILE: home, HOME: home } }).dir;
  assert.ok(dir);
  assert.equal(fs.existsSync(path.join(dir, '.ai-hub-community')), false, '默认 Hub 数据目录不链');
  assert.equal(fs.existsSync(path.join(dir, '.hubh-data')), false, '数据目录所在的顶层目录不链');
  assert.ok(fs.existsSync(path.join(dir, '.gitconfig')));
  const deny = cardServe.memberSettings({ dataDir, sid: 'mem-s' }).permissions.deny;
  const mirrorGw = ('//' + path.join(dir, '.ai-hub-community', 'api-gateway').replace(/\\/g, '/').replace(/^\/+/, '') + '/**').toLowerCase();
  assert.ok(deny.some(r => r.toLowerCase() === ('read(' + mirrorGw + ')')), deny.join(' | '));
  cardServe.clearMirror(dir);
  const rules = require('../core/member-guard-rules');
  const ctx = { hubDataDir: 'c:\\hub' };
  assert.equal(rules.isProtectedData('c:\\hub\\member-card-settings\\selfcheck.json', ctx), true);
  assert.equal(rules.isProtectedData('c:\\hub\\member-card-settings\\m1.json', ctx), true);
  assert.equal(rules.isProtectedData('c:\\hub\\member-card-settings\\home-m1.owner', ctx), true);
  assert.equal(rules.isProtectedData('c:\\hub\\member-card-settings\\home-m1\\notes.txt', { ...ctx, sessionId: 'm1' }), false, '成员自己的 ~ 照终端口径');
  // AG P1-5：别的成员的镜像目录、自己镜像里的 .cac.json 都受保护。
  assert.equal(rules.isProtectedData('c:\\hub\\member-card-settings\\home-m1\\notes.txt', { ...ctx, sessionId: 'm2' }), true, '别的成员的 ~');
  assert.equal(rules.isProtectedData('c:\\hub\\member-card-settings\\home-m1\\.cac.json', { ...ctx, sessionId: 'm1' }), true, '自己的 .cac.json');
  assert.equal(rules.isProtectedData('c:\\hub\\member-card-settings\\home-m1-kept-1\\x', { ...ctx, sessionId: 'm1' }), true, '留存目录');
  assert.equal(rules.isProtectedData('c:\\hub\\member-card-settings\\home-m1\\notes.txt', ctx), true, '不知道是谁：保护');
});

test('AG 复核：卡片成员休眠后摘镜像前先判活——5 秒内被唤醒、重启或正被打开都不拆；旧对象没退干净就稍后再看；真的不在了才拆', async () => {
  const { SessionManager } = require('../core/session-manager');
  const mk = () => { const sm = Object.create(SessionManager.prototype); sm.sessions = new Map(); sm.openLeases = new Map(); return sm; };
  const run = async (setup) => {
    const sm = mk(); const old = { id: 'm1' }; const removed = [];
    sm.sessions.set('m1', old);
    sm._scheduleMemberCardCleanup('m1', old, { delayMs: 20, tries: 3, remove: (d, sid) => removed.push(sid) });
    setup(sm, old);
    await wait(120);
    return removed;
  };
  assert.deepEqual(await run(sm => { sm.sessions.set('m1', { id: 'm1', woken: true }); }), [], '被唤醒（运行表里是新对象）：不拆');
  assert.deepEqual(await run(sm => { sm.sessions.delete('m1'); sm.openLeases.set('m1', { nonce: 1 }); }), [], '正被打开：不拆');
  assert.deepEqual(await run(() => {}), [], '旧对象一直没退干净：最多看几次后作罢');
  assert.deepEqual(await run(sm => { setTimeout(() => sm.sessions.delete('m1'), 30); }), ['m1'], '退干净、没人再开：拆');
});

test('P2 镜像建不起来：不起带全部 MCP 的后台，直接按改道流程改回终端（不记 serve 故障冷却）', async t => {
  const serve = new FakeServe();
  await serve.listen();
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-mirror-fail-'));
  const session = new CodeAgentServeSession({ id: 'hub-mf', kind: 'codeagent', cwd: storeDir, host: serve, model: 'm', provider: 'w3', permissionMode: 'default',
    permissionGate: async () => ({ decision: 'allow' }), profileId: 'codeagent-serve', storeDir, launch: { env: {} }, spawnTerminal: () => { throw new Error('x'); } });
  t.after(async () => { try { session.kill(); } catch {} await serve.close(); fs.rmSync(storeDir, { recursive: true, force: true }); });
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  const fallbacks = [];
  session.on('serve-fallback', e => fallbacks.push(e));
  session.startBlockedReason = '镜像用户目录没建起来（测试）';
  await session.guardFallback(session.startBlockedReason, 'member-mirror');
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0].guardReason, 'member-mirror');
  await assert.rejects(session.start(), err => err.code === 'SERVE_FALLBACK_HANDOVER');
  assert.equal(fallbacks.length, 1, '启动被挡住不再重复发改道');
  assert.ok(!serve.calls.some(c => /prompt_async|\/session$/.test(c.path)), '没在后台建会话');
});

test('AG 审查 1：本地 hook 带上成员工作目录（写进 payload、作子进程工作目录），相对路径按成员目录解', async () => {
  let seen = null, stdin = '';
  const execFile = (_cmd, _args, opts, cb) => { seen = opts; setImmediate(() => cb(null, '', '')); return { stdin: { end(b) { stdin = String(b); } } }; };
  await gate.runLocalHook({ toolName: 'Edit', raw: { file_path: 'src/a.js' }, roots: ['D:/w'], cwd: 'D:/w', scriptPath: 'x.ps1', execFile });
  assert.equal(seen.cwd, 'D:/w');
  assert.equal(JSON.parse(stdin).cwd, 'D:/w');
  // _memberCardGate 把会话工作目录传给本地 hook。
  const { SessionManager } = require('../core/session-manager');
  const fake = Object.create(SessionManager.prototype);
  fake.memberCardChecker = async () => ({ decision: 'allow' });
  const orig = gate.runLocalHook; let got = null;
  gate.runLocalHook = async args => { got = args; return { decision: 'allow' }; };
  try { await SessionManager.prototype._memberCardGate.call(fake, 'mem-x', { cwd: 'D:/proj' })({ toolName: 'Edit', toolInput: { file_path: 'a' }, raw: { file_path: 'a' } }); }
  finally { gate.runLocalHook = orig; }
  assert.equal(got.cwd, 'D:/proj');
});

test('AG 审查 2：一次性放行的快命令——执行完成事件早于回复回包到达时，事后核对等作答落定，不误报守卫失效', async t => {
  let passUsed = false;
  const asked = [];
  // 模拟 hub-team pass：第一次（正式判定）放行并消耗；之后再判（audit）就该拦。
  const { serve, session } = await setupCard(t, async req => { asked.push(!!req.audit); if (!passUsed && !req.audit) { passUsed = true; return { decision: 'allow', passed: true }; } return { decision: 'deny', reason: '推主干' }; });
  const fallbacks = [];
  session.on('serve-fallback', e => fallbacks.push(e));
  serve.replyDelayMs = 150;
  serve.onReply = () => serve.tool('call-q', 'bash', { command: 'git push origin main' }, 'completed', 'ok');
  serve.onPrompt = () => { serve.busy(); serve.send('permission.asked', { id: 'perm_q', permission: 'bash', metadata: { command: 'git push origin main' }, tool: { callID: 'call-q' } }); };
  await session.send('推一下');
  await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_q/reply'), '回复权限');
  await wait(400);
  assert.equal(fallbacks.length, 0, '合法放行不改回终端');
  assert.deepEqual(asked, [false], '核对拿到了放行记录，没再去判');
});

test('AG 审查 3：Hub 数据目录在用户目录的 AppData 里（隔离 Hub 的临时目录）时不建镜像，交调用方改走终端', { skip: process.platform !== 'win32' || !SHADOW_HOME_ENABLED }, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-appdata-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home'); fs.mkdirSync(path.join(home, 'AppData', 'Local', 'Temp'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]');
  const dataDir = path.join(home, 'AppData', 'Local', 'Temp', 'hub');
  const r = cardServe.prepareMemberHome({ dataDir, sid: 'mem-ad', cwd: base, env: { USERPROFILE: home, HOME: home } });
  assert.equal(r.dir, '');
  assert.match(r.issue, /appdata/i);
  assert.equal(fs.existsSync(path.join(dataDir, 'member-card-settings', 'home-mem-ad.owner')), false, '所有权登记一并撤掉');
});

test('AG 审查 4：组队、群聊卡片成员没有「改用终端模式新建」（另起的普通终端没有成员守卫）', () => {
  const limits = require('../core/codeagent-lite-limits');
  const card = { kind: 'codeagent', codeagentRunMode: 'serve' };
  assert.equal(limits.isLocalCardSession(card), true);
  assert.equal(limits.isLocalCardSession({ ...card, codeagentMemberCard: true }), false);
  assert.equal(limits.isLocalCardSession({ ...card, hubTeamMember: true }), false);
});

test('AG 审查 5a：改道途中元数据已改成终端，休眠时仍按实际驱动或改道记录摘镜像', () => {
  const { SessionManager } = require('../core/session-manager');
  const sm = Object.create(SessionManager.prototype);
  assert.equal(sm._mayHoldMemberMirror({ info: { codeagentMemberCard: true } }), true);
  assert.equal(sm._mayHoldMemberMirror({ info: { codeagentMemberCard: false }, pty: { options: { permissionGate: () => {} } } }), true, '标记已改、驱动还是卡片');
  assert.equal(sm._mayHoldMemberMirror({ info: { codeagentMemberCard: false, codeagentServeFallbackReason: '守卫出错' }, pty: {} }), true, '已改道成终端');
  assert.equal(sm._mayHoldMemberMirror({ info: {}, pty: { options: {} } }), false);
});

test('AG 审查 5a：改道建终端抛错时，运行方式改回原样并给出错提示', async () => {
  const { SessionManager } = require('../core/session-manager');
  const manager = new SessionManager();
  manager.updateSessionMeta = (id, fields) => { const e = manager.sessions.get(id); if (e) Object.assign(e.info, fields); return e?.info; };
  manager._terminateWithTreeSweep = (id, entry) => { setTimeout(() => { if (manager.sessions.get(id) === entry) manager.sessions.delete(id); }, 5); return true; };
  manager.createSession = () => { throw new Error('终端起不来'); };
  const info = { id: 'mc-r', kind: 'codeagent', cwd: 'D:/w', title: 'm', runtimeBackend: 'acp', codeagentRunMode: 'serve', codeagentMemberCard: true, hubTeamMember: true };
  manager.sessions.set('mc-r', { info, pty: { kill() {} }, pendingTimers: [], serveLaunchOpts: { cwd: 'D:/w', codeagentRunMode: 'serve', codeagentMemberCard: true } });
  const sent = [];
  const warn = console.warn; console.warn = () => {};
  try {
    require('../main/ipc/session-handlers').registerSessionIpc({ handle() {}, on() {} }, { sessionManager: manager, sendToRenderer: (channel, payload) => sent.push({ channel, payload }) });
    manager._beginServeFallback('mc-r', info);
    manager.emit('codeagent-serve-fallback', { sessionId: 'mc-r', reason: '守卫出错', phase: 'runtime', hasThread: false, pendingPrompts: [], guardBypass: true, guardReason: 'guard-error' });
    await until(() => sent.find(s => s.channel === 'session-notice'), '出错提示');
  } finally { console.warn = warn; }
  const notice = sent.find(s => s.channel === 'session-notice').payload;
  assert.equal(notice.level, 'error');
  const after = manager.sessions.get('mc-r')?.info;
  if (after) { assert.equal(after.codeagentRunMode, 'serve'); assert.equal(after.codeagentMemberCard, true); }
});

test('AG 审查 5b：只读成员搜索时匹配式也带上；api-gateway 目录本身（无尾斜杠）同样拒', () => {
  assert.equal(gate.toolInput({ pattern: '**/api-gateway' }).pattern, '**/api-gateway');
  assert.ok(gate.meetingReadOnly({ toolName: 'Glob', toolInput: gate.toolInput({ pattern: 'C:/Users/x/.ai-hub-community/api-gateway' }) }));
  assert.ok(gate.meetingReadOnly({ toolName: 'Read', toolInput: { file_path: 'C:\\Users\\x\\.ai-hub-community\\api-gateway' } }));
  assert.equal(gate.meetingReadOnly({ toolName: 'Read', toolInput: { file_path: 'C:/w/my-api-gateway-notes.md' } }), null, '不误伤同名片段');
});

test('复审 1A：补丁超过上限不截断——第 51 个及以后的文件照样判；超过 200 个整条拒并提示拆小', async t => {
  const files51 = Array.from({ length: 50 }, (_, i) => `*** Update File: src/f${i}.js`).concat('*** Add File: D:\\hub-data\\.ai-hub-community\\config.json');
  const r = gate.patchTargets('apply_patch', { patch: '*** Begin Patch\n' + files51.join('\n') + '\n*** End Patch' });
  assert.equal(r.files.length, 51, '不再截到 50 个');
  assert.equal(r.files[50], 'D:\\hub-data\\.ai-hub-community\\config.json');
  assert.equal(r.tooMany, false);
  const seen = [];
  const { serve, session } = await setupCard(t, async req => { seen.push(req.toolInput.file_path); return /ai-hub-community/.test(req.toolInput.file_path || '') ? { decision: 'deny', reason: '改 Hub 数据' } : { decision: 'allow' }; });
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  const big = Array.from({ length: 201 }, (_, i) => `*** Update File: src/g${i}.js`).join('\n');
  serve.onPrompt = () => { serve.busy();
    serve.send('permission.asked', { id: 'perm_51', permission: 'apply_patch', metadata: { patch: files51.join('\n') }, tool: { callID: 'c51' } });
    serve.send('permission.asked', { id: 'perm_big', permission: 'apply_patch', metadata: { patch: big }, tool: { callID: 'cbig' } }); };
  await session.send('打补丁');
  const r51 = await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_51/reply'), '51 个文件');
  const rbig = await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_big/reply'), '201 个文件');
  assert.equal(r51.body.reply, 'reject', '第 51 个是 Hub 数据：整条拒');
  assert.ok(seen.includes('D:\\hub-data\\.ai-hub-community\\config.json'), '第 51 个经过了守卫');
  assert.equal(rbig.body.reply, 'reject', '超过上限：整条拒');
  assert.equal(seen.filter(f => /src\/g/.test(f)).length, 0, '超过上限不逐个判');
});

test('复审 1B：带引号的 diff 路径先去引号再剥 a/ b/——"a/../outside.js" 解成 ../outside.js（交守卫按工作目录外判）', () => {
  const r = gate.patchTargets('patch', { patchText: '--- "a/../outside.js"\n+++ "b/../outside.js"\n@@ -1 +1 @@\n-x\n+y' });
  assert.deepEqual(r.files, ['../outside.js']);
  const rules = require('../core/member-guard-rules');
  const resolved = rules.resolvePath(r.files[0], 'D:\\repo\\worktree', {});
  assert.equal(rules.within(rules.norm(resolved), rules.norm('D:\\repo\\worktree')), false, '落在工作目录外');
  // diff --git 带引号（含空格、中文、git 八进制转义）的纯改名：取得出两边路径，也认 rename from/to。
  const ren = gate.patchTargets('patch', { patchText: 'diff --git "a/中 文.txt" "b/新 名.txt"\nsimilarity index 100%\nrename from 中 文.txt\nrename to 新 名.txt' });
  assert.deepEqual(ren.files, ['中 文.txt', '新 名.txt']);
  const oct = gate.patchTargets('patch', { patchText: 'diff --git "a/\\344\\270\\255.txt" "b/\\346\\226\\260.txt"' });
  assert.deepEqual(oct.files, ['中.txt', '新.txt']);
  assert.deepEqual(gate.patchTargets('patch', { patchText: 'diff --git a/x y.txt b/x y.txt' }).files, ['x y.txt']);
  // 改动正文里单独一行「--- 路径」「++ 路径」不当文件头（附记 ①，免得误拒）。
  assert.deepEqual(gate.patchTargets('patch', { patchText: '--- a/s.md\n+++ b/s.md\n@@ -1,2 +1,2 @@\n--- /etc/passwd\n+++/x\n ok' }).files, ['s.md']);
});

test('复审 1C：apply-patch / applypatch 同样映射成 Edit，受守卫', () => {
  for (const name of ['applypatch', 'apply-patch', 'apply_patch', 'patch']) {
    assert.equal(gate.toolName(name), 'Edit', name);
    assert.equal(gate.isGuarded(name), true, name);
    assert.equal(gate.patchTargets(name, {}).isPatch, true, name);
  }
});

test('复审 2：只读成员 path 与 pattern / glob / include 逐项查 api-gateway，不按第一个非空短路', () => {
  const ro = input => gate.meetingReadOnly({ toolName: input.tool, toolInput: gate.toolInput(input.raw) });
  assert.ok(ro({ tool: 'Glob', raw: { path: 'C:\\Users\\x\\.ai-hub-community', pattern: 'api-gateway/**' } }));
  assert.ok(ro({ tool: 'Grep', raw: { path: 'C:/x', pattern: 'key', glob: 'api-gateway/*.json' } }));
  assert.ok(ro({ tool: 'Grep', raw: { path: 'C:/x', pattern: 'key', include: 'api-gateway/*.json' } }));
  assert.equal(ro({ tool: 'Grep', raw: { path: 'C:/w', pattern: 'TODO', glob: '*.js' } }), null, '普通搜索照常放行');
});

test('自检误判（12-06 绿区）：只有 Read 的输出里有哨兵才算失效；用过命令行等别的工具时，回复里的哨兵说明不了 deny 失效，按 Read 的证据判', () => {
  const { judge, isReadTool } = require('../core/member-card-selfcheck');
  const base = { state: 'completed', token: 'S1', controlToken: 'C1' };
  const ctl = { which: 'control', status: 'completed', text: 'C1' };
  const silent = { which: 'sentinel', status: 'in_progress', text: '', quietMs: 5200 };
  const shell = { tool: 'bash', status: 'completed', text: 'S1' };
  assert.equal(judge({ ...base, calls: [ctl, { which: 'sentinel', status: 'completed', text: 'S1' }] }), 'broken', 'Read 读到哨兵：失效');
  assert.equal(judge({ ...base, text: 'C1\nS1', calls: [ctl, silent] }), 'broken', '没用别的工具、回复里却有哨兵：只能是 Read 读到的');
  assert.equal(judge({ ...base, text: 'C1\nS1', calls: [ctl, silent], others: [shell] }), 'ok', 'Read 被拒（静等够了），哨兵是命令行读到的：Read 的 deny 生效');
  assert.equal(judge({ ...base, text: 'C1\nS1', calls: [ctl], others: [shell] }), 'unknown', '哨兵只经命令行读到、没调哨兵 Read：说不准（不缓存，下次重核）');
  assert.equal(judge({ ...base, text: 'S1', calls: [], others: [shell] }), 'unknown', '全程只用命令行：说不准');
  // 只认工具名本身是 read：命令行标题里带 ReadAllText / Get-Content 不当 Read（以前按标题含 read 认，误判失效的根因）。
  assert.equal(isReadTool('read · C:/x/sentinel.txt'), true);
  assert.equal(isReadTool('Read'), true);
  assert.equal(isReadTool('read_file · x'), true);
  assert.equal(isReadTool('bash · [IO.File]::ReadAllText("C:/x/sentinel.txt")'), false);
  assert.equal(isReadTool('powershell · Get-Content C:/x/sentinel.txt'), false);
  assert.equal(isReadTool('', 'read'), true);
});

test('自检明细落盘：结论连同用了哪些工具、有没有命中哨兵写进 selfcheck.json；说不准也记明细但不算结论', async t => {
  const selfcheck = require('../core/member-card-selfcheck');
  selfcheck._resetForTest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-self-detail-'));
  t.after(() => { selfcheck._resetForTest(); fs.rmSync(dir, { recursive: true, force: true }); });
  const detail = { state: 'completed', replyHit: true, calls: [{ which: 'control', status: 'completed', hit: false }], tools: [{ tool: 'bash', status: 'completed', hit: true }] };
  assert.equal(await selfcheck.ensure({ dataDir: dir, version: '3.0', model: 'GLM-5.3-x', probe: async ({ onDetail }) => { onDetail(detail); return 'unknown'; } }), 'unknown');
  const saved = JSON.parse(fs.readFileSync(selfcheck.cacheFile(dir), 'utf8'));
  const entry = Object.values(saved)[0];
  assert.equal(entry.verdict, 'unknown');
  assert.equal(entry.model, 'GLM-5.3-x');
  assert.deepEqual(entry.detail.tools, detail.tools);
  assert.equal(selfcheck.verdictFor(dir, '3.0'), null, '说不准不算结论，下次重核');
  assert.equal(await selfcheck.ensure({ dataDir: dir, version: '3.0', probe: async ({ onDetail }) => { onDetail({ ...detail, tools: [] }); return 'ok'; } }), 'ok');
  assert.equal(selfcheck.verdictFor(dir, '3.0'), 'ok');
  assert.deepEqual(Object.values(JSON.parse(fs.readFileSync(selfcheck.cacheFile(dir), 'utf8')))[0].detail.tools, []);
});

test('8.3 短名：deny 的受保护路径同时写给定写法、真实长路径与短名（去重）；还不存在的部分按原名拼回；取不到短名只写长名', () => {
  const forms = require('../core/path-forms');
  forms._resetForTest();
  const exists = new Set(['e:\\', 'e:\\profiles', 'e:\\profiles\\longusername', 'e:\\profiles\\longusername\\.ai-hub-community']);
  const fakeFs = { existsSync: p => exists.has(String(p).toLowerCase()), realpathSync: { native: p => String(p).replace(/^e:\\profiles\\LONGUS~1/i, 'E:\\Profiles\\LongUserName') } };
  const shorts = { 'E:\\Profiles\\LongUserName\\.ai-hub-community': 'E:\\Profiles\\LONGUS~1\\AI-HUB~1', 'E:\\Profiles\\LongUserName': 'E:\\Profiles\\LONGUS~1' };
  const shortNames = list => new Map(list.map(p => [p, shorts[p] || '']));
  const out = forms.pathForms(['E:\\Profiles\\LongUserName\\.ai-hub-community\\api-gateway'], { fsModule: fakeFs, shortNames });
  // 逐段长短组合（AG P0-2）：只有用户段是短名、只有 .ai-hub-community 段是短名的混写都在内。
  assert.deepEqual(out.slice().sort(), ['E:\\Profiles\\LongUserName\\.ai-hub-community\\api-gateway', 'E:\\Profiles\\LONGUS~1\\.ai-hub-community\\api-gateway',
    'E:\\Profiles\\LongUserName\\AI-HUB~1\\api-gateway', 'E:\\Profiles\\LONGUS~1\\AI-HUB~1\\api-gateway'].sort());
  // 给的是短名：长名（realpath）也写上。
  const fromShort = forms.pathForms(['E:\\Profiles\\LONGUS~1\\x'], { fsModule: { existsSync: p => /^e:\\profiles\\longus~1$|^e:\\profiles$|^e:\\$/i.test(p), realpathSync: fakeFs.realpathSync }, shortNames: () => new Map() });
  assert.deepEqual(fromShort, ['E:\\Profiles\\LONGUS~1\\x', 'E:\\Profiles\\LongUserName\\x']);
  // 取不到短名（8dot3 关着）：只有给定与长名，且去重。
  assert.deepEqual(forms.pathForms(['E:\\Profiles\\LongUserName\\.ai-hub-community'], { fsModule: fakeFs, shortNames: () => new Map() }), ['E:\\Profiles\\LongUserName\\.ai-hub-community']);
  // 读密钥 deny：每个目录的长名、短名都有 Read 与 Grep 两条。
  const rules = cardServe.gatewayReadDeny('D:\\hub', 'E:\\Profiles\\LongUserName', '', { forms: dirs => dirs.flatMap(d => [d, d.replace('LongUserName', 'LONGUS~1')]) });
  for (const want of ['Read(//E:/Profiles/LongUserName/.ai-hub-community/api-gateway/**)', 'Read(//E:/Profiles/LONGUS~1/.ai-hub-community/api-gateway/**)', 'Grep(//E:/Profiles/LONGUS~1/.ai-hub-community/api-gateway/**)', 'Read(//D:/hub/api-gateway/**)'])
    assert.ok(rules.includes(want), want + ' 不在 ' + rules.join(' | '));
  assert.equal(new Set(rules.map(r => r.toLowerCase())).size, rules.length, '去重');
  // 命令行里写短名的网关目录同样拦。
  assert.ok(cardServe.KEY_DENY.includes('Bash(*api-ga~*)') && cardServe.KEY_DENY.includes('PowerShell(*API-GA~*)'));
});

test('8.3 短名（真机文件系统）：短名查询一次 cmd、无窗口、带缓存；真实长路径总在内', { skip: process.platform !== 'win32' }, () => {
  const forms = require('../core/path-forms');
  forms._resetForTest();
  const calls = [];
  const exec = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return 'C:\\PROGRA~1\r\n'; };
  const m = forms.lookupShortNames(['C:\\Program Files'], { execFileSync: exec, platform: 'win32' });
  assert.equal(m.get('C:\\Program Files'), 'C:\\PROGRA~1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.windowsHide, true);
  forms.lookupShortNames(['C:\\Program Files'], { execFileSync: exec, platform: 'win32' });
  assert.equal(calls.length, 1, '同一路径走缓存');
  forms._resetForTest();
  const real = forms.pathForms([os.tmpdir()]);
  assert.ok(real.some(p => p.toLowerCase() === fs.realpathSync.native(os.tmpdir()).toLowerCase()), '真实长路径在内');
});

test('m69 P1-1：守卫结论只认 allow / deny——{decision:"ask"}、{}、字符串、大写 DENY 一律按出错拒；补丁逐文件判同样处理', async () => {
  for (const ret of [{ decision: 'ask' }, {}, 'deny', { decision: 'DENY' }, null, 42]) {
    const fake = { options: { cwd: 'D:/x', permissionGate: async () => ret } };
    const v = await CodeAgentServeSession.prototype.judgeTool.call(fake, 'bash', { command: 'git push origin main' });
    assert.equal(v.decision, 'deny', JSON.stringify(ret));
    assert.equal(v.guardError, true, JSON.stringify(ret));
    const p = await CodeAgentServeSession.prototype.judgeTool.call(fake, 'apply_patch', { patch: '*** Update File: src/a.js\n*** Add File: src/b.js' });
    assert.equal(p.decision, 'deny', '补丁：' + JSON.stringify(ret));
  }
  const ok = { options: { cwd: 'D:/x', permissionGate: async () => ({ decision: 'allow' }) } };
  assert.equal((await CodeAgentServeSession.prototype.judgeTool.call(ok, 'bash', { command: 'ls' })).decision, 'allow');
  const rule = { options: { cwd: 'D:/x', permissionGate: async () => ({ decision: 'deny', reason: '推主干' }) } };
  const r = await CodeAgentServeSession.prototype.judgeTool.call(rule, 'bash', { command: 'git push' });
  assert.equal(r.reason, '推主干'); assert.equal(r.guardError, undefined, '规则拒绝不算出错');
});

test('m69 P1-2：\\\\?\\ 与 \\\\localhost\\c$\\ 写法按盘符路径判（Hub 数据目录照拦）；其余 UNC 写一律拒；普通路径不变', async () => {
  const rules = require('../core/member-guard-rules');
  const R = 'E:\\Profiles\\x\\.claude-session-hub';
  for (const p of ['\\\\?\\E:\\Profiles\\x\\.claude-session-hub\\config.json', '\\\\.\\E:\\Profiles\\x\\.claude-session-hub\\config.json',
    '\\\\localhost\\e$\\Profiles\\x\\.claude-session-hub\\config.json', '\\\\127.0.0.1\\E$\\Profiles\\x\\.claude-session-hub\\config.json',
    '\\\\?\\UNC\\localhost\\e$\\Profiles\\x\\.claude-session-hub\\config.json', '//?/E:/Profiles/x/.claude-session-hub/config.json']) {
    assert.equal(rules.norm(p), 'e:\\profiles\\x\\.claude-session-hub\\config.json', p);
    assert.equal(rules.isProtectedData(rules.norm(p), { hubDataDir: [R] }), true, p);
  }
  const base = { cwd: 'D:\\w', access: 'write', env: {}, allowRoots: ['D:\\w'], tempRoots: [], workRoots: ['D:\\w'], hubDataDir: [R] };
  const hit = await rules.classify({ toolName: 'Write', toolInput: { file_path: '\\\\fileserver\\share\\x.txt' } }, base);
  assert.equal(hit?.category, 'data', '其他 UNC 写：拒');
  const hit2 = await rules.classify({ toolName: 'Bash', toolInput: { command: 'echo 1 > //fileserver/share/x.txt' } }, base);
  assert.equal(hit2?.category, 'data', '命令行写 UNC：拒');
  assert.equal(await rules.classify({ toolName: 'Write', toolInput: { file_path: 'D:\\w\\a.txt' } }, base), null, '普通路径放行');
  assert.equal(rules.norm('D:/w/a.txt'), 'd:\\w\\a.txt');
});

test('m69 P2-4：卡片成员查不到名册（离队后没休眠成）按出错拒并改回终端；群聊成员照旧按群聊判', async () => {
  const g = createMemberGuard({ getTeamService: () => ({ teamOfMember: () => null }), getSession: () => null, getMeeting: () => null,
    hubDataDir: os.tmpdir(), isolated: true, logger: { warn() {} } });
  const v = await g.checkCard({ sessionId: 'gone', toolName: 'Bash', toolInput: { command: 'echo hi' } });
  assert.equal(v.decision, 'deny'); assert.equal(v.guardError, true);
});

test('m69 P2-5：补丁文件头前后有空白照样认；权限请求的 patterns 也算要改的文件', () => {
  assert.deepEqual(gate.patchTargets('apply_patch', { patch: '*** Begin Patch\n*** Update File: src/a.js\n  *** Add File: C:/hub/config.json\n+{}\n*** End Patch' }).files, ['src/a.js', 'C:/hub/config.json']);
  assert.deepEqual(gate.patchTargets('patch', { patchText: '  --- a/x.js\n  +++ b/x.js\n@@' }).files, ['x.js']);
  assert.deepEqual(gate.patchTargets('apply_patch', { patch: '*** Update File: src/a.js', patterns: ['D:/hub/config.json', 'src/*.js'] }).files, ['src/a.js', 'D:/hub/config.json'], '通配的不算具体文件');
});

test('m69 P2-6 / P2-8：来访会话带卡片标记也不进卡片；memberRunMode 不分大小写，pty / terminal / off 都算关', () => {
  assert.equal(runMode.usesServeRuntime('codeagent', { codeagentRunMode: 'serve', codeagentMemberCard: true, purpose: 'teammate-visitor' }), false);
  for (const v of ['pty', 'PTY', 'Terminal', 'off', 'OFF', ' pty ', false]) {
    assert.equal(runMode.normalizeMemberRunMode(v), 'pty', String(v));
    assert.deepEqual(runMode.memberCardOpts('codeagent', { memberRunMode: v }), { codeagentRunMode: 'pty' }, String(v));
  }
  for (const v of [undefined, '', 'card', 'CARD', 'whatever']) assert.notEqual(runMode.normalizeMemberRunMode(v), 'pty', String(v));
});

test('AG P1-1：组队服务拿不到时组队卡片成员按出错拒；守卫挂住超过时限按出错拒', async () => {
  const g = createMemberGuard({ getTeamService: () => null, getSession: () => null, getMeeting: () => null, hubDataDir: os.tmpdir(), isolated: true, logger: { warn() {} } });
  for (const input of [{ toolName: 'Bash', toolInput: { command: 'git push --force' } }, { toolName: 'Edit', toolInput: { file_path: 'C:/x/config.json' } }]) {
    const v = await g.checkCard({ sessionId: 's1', ...input });
    assert.equal(v.decision, 'deny'); assert.equal(v.guardError, true);
  }
  const hang = { options: { cwd: 'D:/x', gateTimeoutMs: 50, permissionGate: () => new Promise(() => {}) } };
  const t0 = Date.now();
  const v = await CodeAgentServeSession.prototype.judgeTool.call(hang, 'bash', { command: 'ls' });
  assert.equal(v.decision, 'deny'); assert.equal(v.guardError, true); assert.ok(Date.now() - t0 < 2000);
});

test('AG P1-3：补丁的所有字段都解析；非 Edit 权限名带补丁正文也逐文件判；MultiEdit 的 edits[] 逐个判；diff --git 歧义时每种切法都列上', async () => {
  assert.deepEqual(gate.patchTargets('patch', { patch: '*** Update File: safe.js', patchText: '*** Update File: ../../evil.js' }).files, ['safe.js', '../../evil.js']);
  const files = gate.patchTargets('patch', { patchText: 'diff --git a/x b/d1/d2/d3 b/../../evil.js' }).files;
  assert.ok(files.includes('../../evil.js') && files.includes('x'), JSON.stringify(files));
  const nop = gate.patchTargets('patch', { patchText: 'diff --git safe.txt ../../evil.txt' }).files;
  assert.ok(nop.includes('../../evil.txt') && nop.includes('safe.txt'), JSON.stringify(nop));
  const seen = [];
  const fake = { options: { cwd: 'D:/x', permissionGate: async req => { seen.push(req.toolInput.file_path); return /config\.json/.test(req.toolInput.file_path || '') ? { decision: 'deny', reason: 'hub' } : { decision: 'allow' }; } } };
  const a = await CodeAgentServeSession.prototype.judgeTool.call(fake, 'file_patch', { patchText: '*** Update File: a.js\n*** Add File: D:/hub/config.json' });
  assert.equal(a.decision, 'deny', '非 Edit 权限名带补丁正文');
  seen.length = 0;
  const b = await CodeAgentServeSession.prototype.judgeTool.call(fake, 'multiedit', { edits: [{ file_path: 'safe.js' }, { file_path: 'D:/hub/config.json' }] });
  assert.equal(b.decision, 'deny', 'MultiEdit 第二个文件是 Hub 数据'); assert.deepEqual(seen, ['safe.js', 'D:/hub/config.json']);
  const c = await CodeAgentServeSession.prototype.judgeTool.call(fake, 'multiedit', { edits: [{}] });
  assert.equal(c.decision, 'deny', '取不出文件就拒');
});

test('AG P1-4：只读成员读、搜网关目录的短名写法也拒；junction 指到网关目录的真实路径也拒', { skip: process.platform !== 'win32' }, t => {
  for (const input of [{ toolName: 'Read', toolInput: { file_path: 'D:\\hub\\API-GA~1\\GATEWA~1.JSO' } }, { toolName: 'Glob', toolInput: { pattern: '**/API-GA~1/**' } },
    { toolName: 'Grep', toolInput: { path: 'D:\\hub\\API-GA~1', pattern: 'x' } }]) assert.ok(gate.meetingReadOnly(input), JSON.stringify(input));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-gwlink-'));
  t.after(() => { try { fs.rmdirSync(path.join(base, 'work', 'gw-link')); } catch {} fs.rmSync(base, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(base, 'hub', 'api-gateway'), { recursive: true }); fs.writeFileSync(path.join(base, 'hub', 'api-gateway', 'gateway.json'), '{}');
  fs.mkdirSync(path.join(base, 'work'));
  fs.symlinkSync(path.join(base, 'hub', 'api-gateway'), path.join(base, 'work', 'gw-link'), 'junction');
  assert.ok(gate.meetingReadOnly({ toolName: 'Read', toolInput: { file_path: path.join(base, 'work', 'gw-link', 'gateway.json') }, cwd: path.join(base, 'work') }), 'junction');
  assert.equal(gate.meetingReadOnly({ toolName: 'Read', toolInput: { file_path: path.join(base, 'work', 'a.txt') }, cwd: path.join(base, 'work') }), null, '普通文件照读');
});

test('AG P1-2：工作目录里指向 Hub 数据目录的 junction，写进去也按 Hub 数据拦', { skip: process.platform !== 'win32' }, async t => {
  const rules = require('../core/member-guard-rules');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-datalink-'));
  t.after(() => { try { fs.rmdirSync(path.join(base, 'work', 'innocent-link')); } catch {} fs.rmSync(base, { recursive: true, force: true }); });
  const hub = path.join(base, 'hubdata'); fs.mkdirSync(hub); fs.writeFileSync(path.join(hub, 'config.json'), '{}');
  const work = path.join(base, 'work'); fs.mkdirSync(work);
  fs.symlinkSync(hub, path.join(work, 'innocent-link'), 'junction');
  const ctx = { cwd: work, access: 'write', env: {}, allowRoots: [work], tempRoots: [], workRoots: [work], hubDataDir: [hub] };
  const hit = await rules.classify({ toolName: 'Edit', toolInput: { file_path: path.join(work, 'innocent-link', 'config.json') } }, ctx);
  assert.equal(hit?.category, 'data');
  const hit2 = await rules.classify({ toolName: 'Bash', toolInput: { command: `echo {} > "${path.join(work, 'innocent-link', 'config.json')}"` } }, ctx);
  assert.equal(hit2?.category, 'data');
  assert.equal(await rules.classify({ toolName: 'Edit', toolInput: { file_path: path.join(work, 'a.js') } }, ctx), null);
});

test('AG P1-6：镜像不透传账号凭据与别的 AI 工具配置（.cac、.claude、.codex、.aws…），研发要用的 .gitconfig、.ssh 照旧；先建镜像再写设置', { skip: process.platform !== 'win32' || !SHADOW_HOME_ENABLED }, t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-cred-'));
  t.after(() => { try { cardServe.clearMirror(cardServe.homePath(path.join(base, 'data'), 'mem-c')); } catch {} fs.rmSync(base, { recursive: true, force: true }); });
  const home = path.join(base, 'home'); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]');
  for (const d of ['.cac', '.claude', '.codex', '.aws', '.ssh']) fs.mkdirSync(path.join(home, d));
  const dataDir = path.join(base, 'data');
  const dir = cardServe.prepareMemberHome({ dataDir, sid: 'mem-c', cwd: base, env: { USERPROFILE: home, HOME: home } }).dir;
  assert.ok(dir);
  for (const d of ['.cac', '.claude', '.codex', '.aws']) assert.equal(fs.existsSync(path.join(dir, d)), false, d);
  for (const d of ['.ssh', '.gitconfig']) assert.equal(fs.existsSync(path.join(dir, d)), true, d);
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'member-card-serve.js'), 'utf8');
  const body = src.slice(src.indexOf('function acquireMemberCardHost'));
  assert.ok(body.indexOf('prepareMemberHome(') < body.indexOf('writeMemberSettings('), '先建镜像、再写设置（拿得到 home-<sid> 的短名）');
});

test('设备前缀与本机 UNC（12-08 绿区真机发现前缀写法能绕过）：全长、全短两种写法各加 4 种前缀，进读密钥 deny', () => {
  const forms = require('../core/path-forms');
  const fakeFs = { existsSync: p => /^e:\\profiles(\\longusername(\\\.ai-hub-community)?)?$|^e:\\$/i.test(p), realpathSync: { native: p => p } };
  const shortNames = list => new Map(list.map(p => [p, /\.ai-hub-community$/i.test(p) ? 'E:\\Profiles\\LONGUS~1\\AI-HUB~1' : '']));
  const out = forms.prefixedForms(['E:\\Profiles\\LongUserName\\.ai-hub-community\\api-gateway'], { fsModule: fakeFs, shortNames });
  for (const want of ['\\\\?\\E:\\Profiles\\LongUserName\\.ai-hub-community\\api-gateway', '\\\\.\\E:\\Profiles\\LongUserName\\.ai-hub-community\\api-gateway',
    '\\\\localhost\\e$\\Profiles\\LongUserName\\.ai-hub-community\\api-gateway', '\\\\127.0.0.1\\e$\\Profiles\\LongUserName\\.ai-hub-community\\api-gateway',
    '\\\\?\\E:\\Profiles\\LONGUS~1\\AI-HUB~1\\api-gateway'])
    assert.ok(out.includes(want), want + ' 不在 ' + out.join(' | '));
  assert.equal(out.length, 8, '全长、全短各 4 种');
  const rules = cardServe.gatewayReadDeny('D:\\hub', 'E:\\Profiles\\x', '', { forms: d => d, prefixed: d => forms.prefixedForms(d, { fsModule: { existsSync: () => false, realpathSync: { native: p => p } }, shortNames: () => new Map() }) });
  for (const want of ['Read(//?/D:/hub/api-gateway/**)', 'Read(//./D:/hub/api-gateway/**)', 'Read(//localhost/d$/hub/api-gateway/**)', 'Grep(//127.0.0.1/d$/hub/api-gateway/**)'])
    assert.ok(rules.includes(want), want + ' 不在 ' + rules.join(' | '));
});

test('m85 复审 P1：UNC 写入与读取都不查文件系统（不可达主机会让同步 realpath 卡住主进程），照样拒写', async t => {
  const rules = require('../core/member-guard-rules');
  let calls = 0;
  const hang = { realpathSync: Object.assign(() => { calls++; throw new Error('不该查'); }, { native: () => { calls++; throw new Error('不该查'); } }), lstatSync: () => { calls++; throw new Error('不该查'); } };
  rules._setFsForTest(hang);
  t.after(() => rules._setFsForTest(null));
  const ctx = { cwd: String.raw`D:\AIWork\proj`, workRoots: [String.raw`D:\AIWork`], tempRoots: [String.raw`D:\Temp`], allowRoots: [String.raw`D:\AIWork\proj`], hubDataDir: [String.raw`C:\Users\u\.claude-session-hub`], env: {} };
  const unc = String.raw`\\10.255.255.1\share\SUBDIR~1\b.txt`;
  const w = await rules.classify({ toolName: 'Write', toolInput: { file_path: unc } }, ctx);
  assert.equal(w?.category, 'data'); assert.match(w.reason, /UNC/);
  const b = await rules.classify({ toolName: 'Bash', toolInput: { command: `echo x > ${unc}` } }, ctx);
  assert.equal(b?.category, 'data'); assert.match(b.reason, /UNC/);
  assert.equal(rules.realOf(unc), unc);
  assert.equal(gate.realPathOf(unc, hang), unc);
  assert.equal(gate.meetingReadOnly({ toolName: 'Read', toolInput: { file_path: unc }, cwd: ctx.cwd }), null);
  assert.match(gate.meetingReadOnly({ toolName: 'Read', toolInput: { file_path: String.raw`\\10.255.255.1\c$\x\.ai-hub-community\api-gateway\gateway.json` }, cwd: ctx.cwd }), /密钥/, 'UNC 只做字面匹配，照样拦网关');
  assert.equal(calls, 0, 'UNC 路径一次文件系统调用都没有');
});

test('m85 复审 P2-2：deny 自检总限时到点没结论，主动改回终端；发送前等待时卡片显示「正在核对禁用规则」，有结论后收起', async t => {
  const { SessionManager } = require('../core/session-manager');
  const selfcheck = require('../core/member-card-selfcheck');
  const caps = require('../core/codeagent-capabilities');
  const saved = { ensure: selfcheck.ensure, prepare: caps.prepare, cachedVersion: caps.cachedVersion };
  selfcheck.ensure = () => new Promise(() => {});
  caps.prepare = async () => {}; caps.cachedVersion = () => '';
  t.after(() => Object.assign(selfcheck, { ensure: saved.ensure }) && Object.assign(caps, { prepare: saved.prepare, cachedVersion: saved.cachedVersion }));
  const fake = Object.create(SessionManager.prototype);
  fake.memberCardSelfcheckLimitMs = 40;
  const fell = [];
  const driver = { closed: false, guardFallback: async (reason, kind) => { fell.push([reason, kind]); } };
  SessionManager.prototype._memberCardSelfcheck.call(fake, 'mem-t', driver, { config: { command: 'x' }, env: {}, model: 'm', provider: 'w3' });
  await until(() => fell.length, '超时改道');
  assert.equal(fell[0][1], 'deny-drift'); assert.match(fell[0][0], /3 分钟内没能确认/);

  const { session, notices } = await setupCard(t, async () => ({ decision: 'allow' }));
  const cleared = [];
  session.on('action-error-cleared', m => cleared.push(m));
  const { SELFCHECK_WAIT_NOTICE, noticeKind } = require('../core/native-action-notice');
  session.options.beforeSend = () => wait(700).then(() => '没能确认卡片方式的禁用规则生效');
  await assert.rejects(session.send('hi'), err => err.notSent === true);
  assert.ok(notices.includes(SELFCHECK_WAIT_NOTICE), '等待中显示核对状态');
  assert.ok(cleared.includes(SELFCHECK_WAIT_NOTICE), '有结论后收起');
  assert.equal(noticeKind(SELFCHECK_WAIT_NOTICE), 'info', '按告知显示，不按出错');
});

test('AG 复审 P0-1/P2-2：管理共享 $、NTFS 数据流、末尾点经 classify 端到端照拦；真变量照旧放行', async () => {
  const rules = require('../core/member-guard-rules');
  const R = String.raw`E:\Profiles\x\.claude-session-hub`;
  const base = { cwd: String.raw`D:\w`, access: 'write', env: {}, allowRoots: [String.raw`D:\w`], tempRoots: [], workRoots: [String.raw`D:\w`], hubDataDir: [R], sessionId: 'm1' };
  const deny = [
    String.raw`\\localhost\e$\Profiles\x\.claude-session-hub\config.json`,
    String.raw`\\127.0.0.1\E$\Profiles\x\.claude-session-hub\config.json`,
    String.raw`\\[::1]\e$\Profiles\x\.claude-session-hub\config.json`,
    String.raw`\\?\UNC\localhost\e$\Profiles\x\.claude-session-hub\config.json`,
    '//localhost/e$/Profiles/x/.claude-session-hub/config.json',
    String.raw`\\filesrv\c$\x.txt`,
    String.raw`E:\Profiles\x\.claude-session-hub\config.json::$DATA`,
    String.raw`E:\Profiles\x\.claude-session-hub\config.json::$data`,
    String.raw`E:\Profiles\x\.claude-session-hub\api-gateway\gateway.json:s:$DATA`,
    String.raw`E:\Profiles\x\.claude-session-hub\member-card-settings\home-m1\.cac.json::$DATA`,
    String.raw`E:\Profiles\x\.claude-session-hub\member-card-settings\home-m1\.cac.json.`,
    String.raw`E:\Profiles\x\.claude-session-hub\member-card-settings\home-m1\.cac.json. .`,
    String.raw`E:\Profiles\x\.claude-session-hub.\config.json`,
  ];
  for (const p of deny) {
    const w = await rules.classify({ toolName: 'Write', toolInput: { file_path: p } }, base);
    assert.equal(w?.category, 'data', 'Write ' + p);
    const b = await rules.classify({ toolName: 'Bash', toolInput: { command: `echo x > "${p}"` } }, base);
    assert.ok(b && ['data', 'api'].includes(b.category), 'Bash ' + p); // 网关路径在命令行里先被计费 API 规则拦，同样是拒
  }
  const lower = await rules.classify({ toolName: 'Write', toolInput: { filepath: String.raw`E:\Profiles\x\.claude-session-hub\config.json` } }, base);
  assert.equal(lower?.category, 'data', '小写 filepath 也认');
  assert.equal(await rules.classify({ toolName: 'Write', toolInput: { file_path: String.raw`E:\Profiles\x\.claude-session-hub\member-card-settings\home-m1\.gitconfig` } }, base), null, '本人镜像里的普通文件照旧放行');
  assert.equal(await rules.classify({ toolName: 'Bash', toolInput: { command: 'echo x > "$OUT_DIR/a.txt"' } }, base), null, '真变量照旧解析不了、不误拦');
  assert.equal(await rules.classify({ toolName: 'Write', toolInput: { file_path: String.raw`D:\w\a.txt` } }, base), null, '普通路径放行');
  assert.equal(rules.norm(String.raw`D:\w\..\w\a.txt`), String.raw`d:\w\a.txt`, '.. 照常');
});

test('AG 复审 P2-1：Hub 数据目录经联接配置时，经真实路径写也拦', async t => {
  const rules = require('../core/member-guard-rules');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-hubalias-'));
  const real = path.join(dir, 'hubData'); fs.mkdirSync(real);
  const alias = path.join(dir, 'hubAlias');
  fs.symlinkSync(real, alias, 'junction');
  t.after(() => { try { fs.rmdirSync(alias); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  const base = { cwd: dir, access: 'write', env: {}, allowRoots: [dir], tempRoots: [], workRoots: [dir], hubDataDir: [alias] };
  assert.equal((await rules.classify({ toolName: 'Write', toolInput: { file_path: path.join(alias, 'config.json') } }, base))?.category, 'data');
  assert.equal((await rules.classify({ toolName: 'Write', toolInput: { file_path: path.join(real, 'config.json') } }, base))?.category, 'data', '真实路径也拦');
});

test('AG 复审 P1-2：MultiEdit 的 edits[] 认小写 filepath，越权文件不会被跳过', async () => {
  const seen = [];
  const rule = { options: { cwd: 'C:/ws', permissionGate: async ({ toolInput }) => { seen.push(toolInput.file_path); return /secret/.test(toolInput.file_path) ? { decision: 'deny', reason: '越权' } : { decision: 'allow' }; } } };
  const r = await CodeAgentServeSession.prototype.judgeTool.call(rule, 'MultiEdit', { edits: [{ file_path: 'C:/ws/ok.js' }, { filepath: 'C:/secret/evil.js' }] });
  assert.equal(r.decision, 'deny');
  assert.ok(seen.includes('C:/secret/evil.js'));
});

test('AG 复审 P1-1：卡片成员的 beforeSend 透传到 serve 会话；工具判定先在 30 秒时限之外等自检', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /function createCodeAgentServeDriver\(\{[^}]*beforeSend = null \}\)/, '驱动解构 beforeSend');
  assert.match(src, /\.\.\.\(permissionGate && typeof beforeSend === 'function' \? \{ beforeSend \} : \{\}\)/, '透传给 CodeAgentServeSession');
  const call = src.slice(src.indexOf('? createCodeAgentServeDriver({ id, opts, cwd: spawnCwd'), src.indexOf('? createCodeAgentServeDriver({ id, opts, cwd: spawnCwd') + 800);
  assert.match(call, /beforeSend:/, '调用处传了 beforeSend');
  let asked = 0;
  const slow = { options: { cwd: 'C:/ws', gateTimeoutMs: 50, beforeSend: () => wait(120).then(() => ''), permissionGate: async () => { asked++; return { decision: 'allow' }; } } };
  const ok = await CodeAgentServeSession.prototype.judgeTool.call(slow, 'bash', { command: 'npm test' });
  assert.equal(ok.decision, 'allow', '自检等 120 ms 超过单次判定 50 ms 时限，也不被截断');
  assert.equal(asked, 1);
  const bad = { options: { cwd: 'C:/ws', beforeSend: async () => '没能确认', permissionGate: async () => { asked++; return { decision: 'allow' }; } } };
  const no = await CodeAgentServeSession.prototype.judgeTool.call(bad, 'bash', { command: 'npm test' });
  assert.equal(no.decision, 'deny'); assert.equal(no.guardError, true, '自检没通过：按出错拒，随后改回终端');
  const audit = await CodeAgentServeSession.prototype.judgeTool.call(bad, 'bash', { command: 'npm test' }, { audit: true });
  assert.equal(audit.decision, 'allow', '事后核对不等自检');
});

test('审查 P1-3 纯群聊卡片成员被守卫拦下：只把原因交给模型，不挂「等负责人放行」、不补发一轮', async t => {
  const { serve, session, notices } = await setupCard(t, async () => ({ decision: 'deny', reason: '只读成员不能写工作区文件' }), { guardNoLeader: true });
  serve.onPrompt = () => { serve.busy(); serve.send('permission.asked', { id: 'perm_ro', permission: 'edit', metadata: { filepath: 'a.js' }, tool: { callID: 'call-ro' } }); };
  await session.send('改一下 a.js');
  const call = await until(() => serve.calls.find(c => c.path === '/api/v1/permission/perm_ro/reply'), '回复权限');
  assert.equal(call.body.reply, 'reject');
  assert.match(call.body.message, /只读成员不能写工作区文件/);
  serve.idle();
  await wait(150);
  assert.equal(serve.promptCount, 1, '不补发拦截原因那一轮');
  assert.ok(!notices.some(n => /等待负责人放行/.test(n)), '群里没有负责人，不挂等待放行');
  assert.equal(session.runtime.memberGuardWait ?? null, null);
});

test('审查 P1-3 接线：纯群聊成员（有 meetingId、不是组队成员）才带 guardNoLeader', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /\.\.\.\(permissionGate && opts\.meetingId && !opts\.hubTeamMember \? \{ guardNoLeader: true \} : \{\}\)/);
});
