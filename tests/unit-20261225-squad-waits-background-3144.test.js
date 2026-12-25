'use strict';
// #3144：小队成员把活交给后台子任务，先说一句「等结果」就结束这一轮，Hub 当成已交回；后台回来后的正式结果没人看到。
// Claude 成员用真实 ClaudeNativeSession + 假 Claude 进程；CodeAgent 成员用真实 CodeAgentServeSession + 假服务端。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { EventEmitter } = require('node:events');
const delay = require('node:timers/promises').setTimeout;
const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
const { createSquadEngine } = require('../main/groupchat/squad-engine');
const gc = require('../core/group-chat-orchestrator');

const LONG = '华东模块的缺陷集中在边界输入，空订单号和跨月导出都没有处理，建议先补这两类用例再合入。'.repeat(6);
const until = async (check, label, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return; await delay(15); } assert.fail(label + '：没等到'); };
const within = (promise, ms) => Promise.race([promise, delay(ms).then(() => 'waiting')]);
const quiet = { warn() {}, log() {}, error() {} };

function room(t, session, managerExtra, deps = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-3144-')), dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const sid = session.id, meeting = { id: 'room', groupChat: true, subSessions: [sid], participants: [0], slotSpecs: [{ memberId: 'm1', kind: session.kind }] };
  const tap = Object.assign(new EventEmitter(), { clearStreamingBuf() {}, clearLastTokens() {}, getLastTokens() {} });
  const orch = new gc._private.GroupChatOrchestrator(dataDir, meeting.id);
  const manager = Object.assign(new EventEmitter(), { getSession: () => session, getNativeClaude: () => null, getNativeSession: () => null, getNativeCodex: () => null, getGroupChatReady: () => true }, managerExtra);
  const dispatcher = createGroupChatDispatcher({ groupchat: { ...gc, getOrchestrator: () => orch }, getHubDataDir: () => dataDir,
    meetingManager: { getMeeting: () => meeting, getAllMeetings: () => [meeting] }, logger: quiet, sendToRenderer() {}, transcriptTap: tap, sessionManager: manager,
    isCodexBaseKind: () => false, maybeAutoTitleMeetingFromPrompt() {}, squadBackgroundTiming: { graceMs: 500, checkMs: 20 }, ...deps });
  t.after(async () => { await delay(60); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 子进程还占着 */ } });
  const waits = [];
  const send = (extra = {}) => dispatcher.dispatchGroupChatTurn(meeting.id, { userInput: '查三个模块', turnTimeoutMs: 6000, squadMember: true, onBackgroundWait: info => waits.push(info), ...extra });
  return { dir, dataDir, dispatcher, meeting, orch, tap, waits, send, sid, card: () => orch.state.messages.filter(m => m.role === 'assistant').at(-1) };
}
function claude(t, script, deps) {
  const { ClaudeNativeSession } = require('../core/claude-native-session');
  const session = { id: 'c1', kind: 'claude', runtimeBackend: 'claude-stream-json', channel: 'structured', channelPrimary: 'structured', meetingId: 'room', groupChatMember: true, status: 'idle' };
  let native;
  const f = room(t, session, { getNativeClaude: () => native }, deps);
  const gates = path.join(f.dir, 'gates'), config = path.join(f.dir, 'config');
  for (const d of [gates, config]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(gates, 'script.json'), JSON.stringify(script));
  native = new ClaudeNativeSession({ id: 'c1', cwd: f.dataDir, meetingId: 'room', executable: process.execPath, commandArgs: [path.join(__dirname, 'fixtures', 'claude-stream.js'), '--fixture=squad-background'],
    env: { ...process.env, CLAUDE_CONFIG_DIR: config, CLAUDE_HUB_DATA_DIR: f.dataDir, CLAUDE_HUB_FIXTURE_GATE_DIR: gates } });
  native.on('action-error', () => {});
  session.ccSessionId = native.sessionId;
  t.after(() => native.close().catch(() => {}));
  return { ...f, native, back: (id, text, extra = {}) => fs.writeFileSync(path.join(gates, `done-${id}.json`), JSON.stringify({ text, ...extra })) };
}
const agent = (id, description) => ({ id, type: 'local_agent', description });
const shell = (id, description, command) => ({ id, type: 'local_bash', description, command });
const item = result => result.results[0];

test('Claude 成员：子任务没回来不算交回，看得见在等什么；回来后交的是最后的结果', async t => {
  const f = claude(t, { first: '已派出，等结果。', tasks: [agent('a', '查华东模块'), agent('b', '查华南模块')] });
  const turn = f.send();
  await until(() => f.waits.some(w => w.wait?.tasks.length === 2), '显示在等两件');
  assert.deepEqual(f.waits.at(-1).wait.tasks, ['查华东模块', '查华南模块']);
  assert.equal(f.waits.at(-1).memberId, 'm1');
  f.back('a', '华东查完，还差华南。');
  await until(() => f.waits.some(w => w.wait?.tasks.length === 1), '还剩一件');
  assert.equal(await within(turn, 700), 'waiting', '还差一件就继续等');
  f.back('b', LONG);
  const got = item(await turn);
  assert.equal(got.status, 'completed'); assert.equal(got.text, LONG);
  assert.equal(f.waits.at(-1).wait, null, '等完收起提示');
  assert.ok(String(f.card().content).includes(LONG), '群聊卡片也是最后的结果');
});
test('Claude 成员：到时限仍没回来，按部分结果交，写明哪件；后台命令到时限就交，不再顺延', async t => {
  const f = claude(t, { first: '测试在跑。', tasks: [shell('s', '跑全量测试', 'npm test')] });
  const got = item(await f.send({ turnTimeoutMs: 700 }));
  assert.equal(got.stillRunning, 'background'); assert.deepEqual(got.backgroundPending, ['跑全量测试']);
  assert.equal(got.text, '测试在跑。');
  await delay(100); assert.notEqual(f.card().status, 'completed', '不会被补记成已完成');
});
test('Claude 成员：只开着常驻服务就不等，说明写得含糊也按命令行认出来，并告诉负责人', async t => {
  const f = claude(t, { first: '页面改好了。', tasks: [shell('d', '启动页面', 'npm run dev'), shell('l', '看日志', 'tail -f app.log')] });
  const got = item(await within(f.send(), 4000));
  assert.equal(got.status, 'completed'); assert.deepEqual(got.residents, ['启动页面', '看日志']);
  assert.equal(f.waits.filter(w => w.wait).length, 0);
});
test('Claude 成员：等后台时点停止，马上收尾', async t => {
  const f = claude(t, { first: '已派出。', tasks: [agent('a', '查华东模块')] });
  const turn = f.send();
  await until(() => f.waits.length, '开始等');
  const at = Date.now(); f.dispatcher.interruptMeetingTurn('room');
  assert.notEqual(await within(turn, 2000), 'waiting'); assert.ok(Date.now() - at < 2000);
});
test('Claude 成员：后台回来了但它没接着说，过了空档就交；接着答时出错，按部分结果交', async t => {
  const f = claude(t, { first: LONG, tasks: [agent('a', '复查')] });
  f.back('a', '');
  assert.equal(item(await f.send()).text, LONG);
  const g = claude(t, { first: '已派出。', tasks: [agent('a', '复查')] });
  g.back('a', 'API Error', { failed: true });
  const got = item(await g.send());
  assert.equal(got.stillRunning, 'background'); assert.deepEqual(got.backgroundPending, []);
});
test('Claude 成员：先写完整结果、末尾补一句短话，两段都交；没有后台时单条回答一字不差、马上交', async t => {
  const f = claude(t, { first: [LONG, '待办已更新。'] });
  assert.equal(item(await f.send()).text, `${LONG}\n\n待办已更新。`);
  const g = claude(t, { first: LONG });
  const got = item(await g.send());
  assert.equal(got.text, LONG); assert.equal(got.stillRunning, undefined); assert.equal(g.waits.length, 0);
});
const started = f => until(() => f.waits.some(w => w.wait), '开始等');
test('Claude 成员：续答先出正文、快结束才报来源，答得再久也等它答完', async t => {
  const f = claude(t, { first: '已派出，等结果。', tasks: [agent('a', '查华东模块')] }), turn = f.send();
  await started(f); f.back('a', LONG, { late: 1300 });
  assert.equal(item(await turn).text, LONG);
});
test('Claude 成员：第二件在第一件的续答中途结束，等它自己的续答；最后一句话说到一半就回来的也等', async t => {
  const f = claude(t, { first: '已派出，等结果。', tasks: [agent('a', '查华东模块'), agent('b', '查华南模块')] }), turn = f.send();
  await started(f); f.back('a', '华东查完，还差华南。', { endsMid: 'b', midText: LONG });
  assert.equal(item(await turn).text, LONG);
  const g = claude(t, { first: '已派出，等结果。', tasks: [agent('a', '查华东模块')], endsFirst: 'a' }), second = g.send();
  await started(g); g.back('a', LONG);
  assert.equal(item(await second).text, LONG);
});
test('Claude 成员：等待时断线重连、会话关了，都按部分结果交，写明哪件没回来', async t => {
  const f = claude(t, { first: '已派出，等结果。', tasks: [agent('a', '查华东模块')] }), turn = f.send();
  await started(f);
  f.native.disconnect(Object.assign(new Error('pipe broke'), { code: 'X' })); await delay(60); await f.native.reconnect().catch(() => {});
  const got = item(await turn);
  assert.equal(got.stillRunning, 'background'); assert.deepEqual(got.backgroundPending, ['查华东模块']); assert.equal(got.text, '已派出，等结果。');
  const g = claude(t, { first: '已派出，等结果。', tasks: [agent('a', '查华东模块')] }), second = g.send();
  await started(g);
  g.native.on('exit', () => g.dispatcher.markProcessExitForSession('c1', { exitCode: 0 })); await g.native.close();
  assert.deepEqual(item(await second).backgroundPending, ['查华东模块']);
});
test('Claude 成员：到时限交回后它才回来，说一声；负责人让它接着等，下一棒继续认原来那件', async t => {
  const late = [], script = { first: '已派出，等结果。', tasks: [shell('a', '跑全量测试', 'npm test')] }, opts = { squadRunKey: 'g:1', onBackgroundLate: info => late.push(info) };
  const f = claude(t, script);
  assert.equal(item(await f.send({ ...opts, turnTimeoutMs: 600 })).stillRunning, 'background');
  f.back('a', LONG);
  await until(() => late.length === 1, '说一声'); assert.deepEqual(late[0].tasks, ['跑全量测试']); assert.equal(late[0].memberId, 'm1');
  const g = claude(t, script);
  assert.equal(item(await g.send({ ...opts, turnTimeoutMs: 600 })).stillRunning, 'background');
  fs.writeFileSync(path.join(g.dir, 'gates', 'script.json'), JSON.stringify({ first: '继续等。', tasks: [] }));
  const next = g.send(opts);
  await until(() => g.waits.at(-1)?.wait?.tasks[0] === '跑全量测试', '下一棒接着等');
  assert.equal(await within(next, 400), 'waiting'); assert.equal(late.length, 1, '下一棒在等，不另外提醒');
});
test('常驻服务只按命令本身认：构建、跑一次的测试、路径里带 server 的都要等', () => {
  const { isResident } = require('../core/squad-background-wait');
  const yes = ['npm run dev', 'cd web && npm run dev:web', 'pnpm start', 'npx vite', 'vite --port 3000', 'tail -f app.log', 'tail -n 50 -f app.log', 'python -m http.server 8000', 'python manage.py runserver', 'PORT=1 npx nodemon app.js', 'docker compose up', 'npx tsc --watch', 'npx webpack serve'];
  const no = ['npx vite build', 'npx webpack --mode production', 'cd server && npm test', 'pytest tests/server -q', 'npm test -- --watch=false', 'ssh build-server make all', 'npm run build', 'docker compose up -d', 'npm run start-report-check', 'tail -n 5 app.log', 'npx vitest run'];
  for (const command of yes) assert.equal(isResident(shell('x', '跑一下', command)), true, command);
  for (const command of no) assert.equal(isResident(shell('x', '启动 server 监听', command)), false, command);
  assert.equal(isResident(shell('x', '启动开发服务器')), true, '没有命令行才看说明');
});
test('不是小队派的（普通群聊、负责人）：和以前一样，说完就交', async t => {
  const f = claude(t, { first: '已派出，等结果。', tasks: [agent('a', '查华东模块')] });
  const got = item(await within(f.send({ squadMember: undefined }), 4000));
  assert.equal(got.status, 'completed'); assert.equal(got.text, '已派出，等结果。'); assert.equal(f.waits.length, 0);
});

// ── CodeAgent 卡片成员 ──
async function codeagent(t, deps) {
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const SID = 'sess_3144', streams = new Set(); let prompts = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1'); req.resume();
    req.on('end', () => {
      const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (url.pathname === '/api/v2/event') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: {"type":"server.connected","properties":{}}\n\n'); streams.add(res); res.on('close', () => streams.delete(res)); return; }
      if (url.pathname === '/api/v2/session' || url.pathname === `/api/v2/session/${SID}`) return json(200, { id: SID, model: { providerID: 'w3', id: 'm1' } });
      if (url.pathname.endsWith('/prompt_async')) { prompts += 1; return json(202, { messageID: 'msg-u-1' }); }
      if (url.pathname === '/api/v2/config/providers') return json(200, { providers: [] });
      json(404, {});
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const event = (type, properties = {}) => { for (const s of streams) s.write(`data: ${JSON.stringify({ type, properties: { sessionID: SID, ...properties } })}\n\n`); };
  const session = { id: 'k1', kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', status: 'idle' };
  let native;
  const f = room(t, session, { getNativeSession: () => native }, deps);
  const host = Object.assign(new EventEmitter(), { running: true, configDir: path.join(f.dir, 'cfg'), port: server.address().port, token: 'tok', url: `http://127.0.0.1:${server.address().port}`, ensure: async () => {}, release() {} });
  native = new CodeAgentServeSession({ id: 'k1', kind: 'codeagent', cwd: f.dataDir, host, storeDir: path.join(f.dir, 'store'), recoverDelayMs: 20 });
  native.on('action-error', () => {});
  native.on('lifecycle', e => f.tap.emit(e.type, { hubSessionId: 'k1', ...e }));
  t.after(async () => { try { native.kill(); } catch { /* 已停 */ } for (const s of streams) s.destroy(); await new Promise(resolve => server.close(resolve)); });
  let n = 0;
  return { ...f, native, event, prompts: () => prompts,
    busy: () => event('session.status', { status: { type: 'busy' } }), idle: () => { event('session.status', { status: { type: 'idle' } }); event('session.idle'); },
    say: text => event('message.part.updated', { part: { id: 'p_0', messageID: 'a-' + (++n), type: 'text', text } }),
    tool: (id, tool, input, output) => event('message.part.updated', { part: { id: 'p_1', messageID: 'a-' + (++n), type: 'tool', callID: id, tool, state: { status: 'completed', input, output } } }),
    notify: id => event('message.updated', { info: { id: 'n-' + id, role: 'user', payload: { message: { content: `<task-notification><task-id>${id}</task-id><status>completed</status></task-notification>` } } } }) };
}
test('CodeAgent 成员：子任务没回来不算交回；回来后它自己接着答完，交最后的结果', async t => {
  const f = await codeagent(t);
  const turn = f.send();
  await until(() => f.prompts() === 1, '发给 CodeAgent');
  f.busy(); f.tool('t1', 'Task', { run_in_background: true, description: '查华东模块' }, 'agentId: bg1'); f.say('已派出，等结果。'); f.idle();
  await until(() => f.waits.some(w => w.wait?.tasks[0] === '查华东模块'), '显示在等后台');
  assert.equal(await within(turn, 300), 'waiting');
  f.busy(); f.notify('bg1');
  await until(() => f.native.active?.externalPrompt, '接管成续跑的一轮');
  f.say(LONG); f.idle();
  const got = item(await turn);
  assert.equal(got.status, 'completed'); assert.equal(got.text, LONG);
  assert.equal(f.waits.at(-1).wait, null);
});
test('CodeAgent 成员：到时限没回来按部分结果交；常驻服务不等；先写结果再补短句两段都交', async t => {
  const f = await codeagent(t), turn = f.send({ turnTimeoutMs: 900 });
  await until(() => f.prompts() === 1, '发出');
  f.busy(); f.tool('t1', 'Bash', { run_in_background: true, description: '跑全量测试', command: 'npm test' }, 'started with ID: b1'); f.say('测试在跑。'); f.idle();
  const got = item(await turn);
  assert.equal(got.stillRunning, 'background'); assert.deepEqual(got.backgroundPending, ['跑全量测试']); assert.equal(got.text, '测试在跑。');
  const g = await codeagent(t), second = g.send();
  await until(() => g.prompts() === 1, '发出');
  g.busy(); g.tool('t2', 'Bash', { run_in_background: true, description: '启动页面', command: 'npm run dev' }, 'started with ID: b2');
  g.say(LONG); g.tool('t3', 'TodoWrite', { todos: [] }, 'ok'); g.say('待办已更新。'); g.idle();
  const done = item(await within(second, 4000));
  assert.equal(done.status, 'completed'); assert.equal(done.text, `${LONG}\n\n待办已更新。`); assert.deepEqual(done.residents, ['启动页面']);
});

async function waiting(t) {
  const f = await codeagent(t), turn = f.send();
  await until(() => f.prompts() === 1, '发出');
  f.busy(); f.tool('t1', 'Task', { run_in_background: true, description: '查华东模块' }, 'agentId: bg1'); f.say(LONG); f.idle();
  await started(f);
  return { f, turn };
}
test('CodeAgent 成员：等待时强制结束、普通停止都保留正文；后台连接断开按部分结果交，写明哪件', async t => {
  const a = await waiting(t); a.f.dispatcher.interruptMeetingTurn('room', { reason: 'force_settle' });
  assert.equal(item(await a.turn).text, LONG); assert.equal(a.f.card().content, LONG);
  const b = await waiting(t); b.f.dispatcher.interruptMeetingTurn('room'); assert.equal(item(await b.turn).text, LONG);
  const c = await waiting(t); c.f.native.client.fail(new Error('host exit'));
  const got = item(await within(c.turn, 5000)); assert.deepEqual(got.backgroundPending, ['查华东模块']); assert.equal(got.text, LONG);
});
test('CodeAgent 成员：第二件在第一件的续答中途结束，等它自己的续答', async t => {
  const f = await codeagent(t), turn = f.send();
  await until(() => f.prompts() === 1, '发出');
  f.busy(); f.tool('t1', 'Task', { run_in_background: true, description: '华东' }, 'agentId: bg1'); f.tool('t2', 'Task', { run_in_background: true, description: '华南' }, 'agentId: bg2'); f.say('已派出。'); f.idle();
  await until(() => f.waits.some(w => w.wait?.tasks.length === 2), '等两件');
  f.busy(); f.notify('bg1'); await until(() => f.native.active?.externalPrompt, '续答第一件'); f.say('华东查完，还差华南。');
  f.tool('t3', 'TaskOutput', { task_id: 'bg2' }, 'status: completed'); await delay(40); f.idle();
  await until(() => !f.native.active, '第一件答完');
  f.busy(); f.notify('bg2'); await until(() => f.native.active?.externalPrompt, '另起一轮'); f.say(LONG); f.idle();
  assert.equal(item(await turn).text, LONG);
});

test('CodeAgent 成员：通知先到空正文、后补内容，续答照样接得住；到时限它还在接着答，不算完成', async t => {
  const f = await codeagent(t), turn = f.send();
  await until(() => f.prompts() === 1, '发出');
  f.busy(); f.tool('t1', 'Task', { run_in_background: true, description: '查华东模块' }, 'agentId: bg1'); f.say('已派出。'); f.idle();
  await started(f);
  f.busy(); f.event('message.updated', { info: { id: 'n-bg1', role: 'user', payload: { message: { content: '' } } } }); f.notify('bg1');
  await until(() => f.native.active?.externalPrompt, '接住续答'); f.say(LONG); f.idle();
  assert.equal(item(await turn).text, LONG);
  const g = await codeagent(t, { activeMaxExtraMs: 100, activeGraceMs: 50 }), late = g.send({ turnTimeoutMs: 700 });
  await until(() => g.prompts() === 1, '发出');
  g.busy(); g.tool('t1', 'Task', { run_in_background: true, description: '查华东模块' }, 'agentId: bg1'); g.say('已派出。'); g.idle();
  await started(g); g.busy(); g.notify('bg1'); await until(() => g.native.active?.externalPrompt, '在接着答');
  const got = item(await late); assert.equal(got.stillRunning, 'background-late'); assert.equal(got.status, 'errored');
});
test('CodeAgent 成员：后台回来后引擎忙过一轮、Hub 没收到内容，不当成完成；别的任务的续答不混进来', async t => {
  const f = await waiting(t);
  f.f.tool('t9', 'TaskOutput', { task_id: 'bg1' }, 'status: completed'); await delay(30); f.f.busy(); await delay(20); f.f.idle();
  const got = item(await f.turn); assert.equal(got.stillRunning, 'background'); assert.equal(got.text, LONG);
  const g = await waiting(t);
  g.f.busy(); g.f.notify('older'); await until(() => g.f.native.active?.externalPrompt, '别的任务的续答'); g.f.say('这是上一件的结果'.repeat(40)); g.f.idle(); await until(() => !g.f.native.active, '答完');
  assert.equal(await within(g.turn, 200), 'waiting');
  g.f.busy(); g.f.notify('bg1'); await until(() => g.f.native.active?.externalPrompt, '自己的续答'); g.f.say('华东查完。'); g.f.idle();
  assert.equal(item(await g.turn).text, LONG + '\n\n华东查完。');
});

// 等到一半 Hub 重启：拿当时落盘的群聊记录另起一份，成员会话里这一轮已经是答完的。
async function restarted(t, f, session, managerExtra) {
  const dataDir = path.join(f.dir, 'after-restart');
  fs.cpSync(f.dataDir, dataDir, { recursive: true });
  const orch = new gc._private.GroupChatOrchestrator(dataDir, f.meeting.id);
  const manager = Object.assign(new EventEmitter(), { getSession: () => session, getNativeClaude: () => null, getNativeSession: () => null, getNativeCodex: () => null }, managerExtra);
  const dispatcher = createGroupChatDispatcher({ groupchat: { ...gc, getOrchestrator: () => orch }, getHubDataDir: () => dataDir, meetingManager: { getMeeting: () => f.meeting, getAllMeetings: () => [f.meeting] },
    logger: quiet, sendToRenderer() {}, transcriptTap: f.tap, sessionManager: manager, isCodexBaseKind: () => false, maybeAutoTitleMeetingFromPrompt() {} });
  const summary = await dispatcher.recoverPendingAttempts({ meetingId: f.meeting.id });
  await dispatcher.recoverPendingAttempts({ meetingId: f.meeting.id });
  assert.deepEqual(summary.errors, []);
  return { status: Object.values(orch.state.attempts)[0].status, notes: orch.state.messages.filter(m => m.systemNote && /Hub 关闭了/.test(m.content)).map(m => m.content) };
}
test('等后台时 Hub 重启：群里写明没等到哪件，不悄悄算完成；没在等的不写', async t => {
  const c = claude(t, { first: '已派出，等结果。', tasks: [agent('a', '查华东模块')] });
  const turn = c.send();
  await started(c);
  const claudeSession = { id: 'c1', kind: 'claude', runtimeBackend: 'claude-stream-json', title: 'Claude' };
  const after = await restarted(t, c, claudeSession, { getNativeClaude: () => c.native });
  assert.equal(after.status, 'completed', '会话记录里这一轮就是答完的，所以要另外写明');
  assert.equal(after.notes.length, 1); assert.match(after.notes[0], /没等到这些任务的结果：「查华东模块」.*可能还没做完/);
  c.back('a', LONG); await turn;
  assert.equal(Object.values(c.orch.state.attempts)[0].backgroundWaiting, null, '等完就清掉');
  const { f, turn: second } = await waiting(t);
  const card = await restarted(t, f, { id: 'k1', kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', status: 'idle' }, { getNativeSession: () => f.native });
  assert.equal(card.status, 'completed'); assert.equal(card.notes.length, 1); assert.match(card.notes[0], /查华东模块/);
  f.dispatcher.interruptMeetingTurn('room', { reason: 'force_settle' }); await second;
  const g = claude(t, { first: LONG, tasks: [] });
  await g.send();
  assert.deepEqual((await restarted(t, g, claudeSession, { getNativeClaude: () => g.native })).notes, []);
});

test('终端成员：不等，但说完时后台没回来要写明是哪件；回来过的、常驻服务、这次小队之前的不算', async t => {
  const session = { id: 'p1', kind: 'codeagent', status: 'idle' };
  const f = room(t, session, { getSessionBuffer: () => '' });
  session.transcriptPath = path.join(f.dir, 'p1.jsonl');
  t.mock.method(require('../core/group-chat-watcher'), 'sendToPty', () => Promise.resolve({ ok: true, sendStatus: 'ok', acknowledgementSource: 'fixture' }));
  const at = ms => new Date(Date.now() + ms).toISOString();
  const start = (id, name, input, ms = 0) => [{ type: 'assistant', timestamp: at(ms), message: { content: [{ type: 'tool_use', id, name, input: { run_in_background: true, ...input } }] } },
    { type: 'user', timestamp: at(ms), message: { content: [{ type: 'tool_result', tool_use_id: id, content: `Command running in background with ID: b-${id}` }] } }];
  const done = id => ({ type: 'user', timestamp: at(0), message: { content: `<task-notification><task-id>b-${id}</task-id><status>completed</status></task-notification>` } });
  const run = async rows => {
    const turn = f.send({ squadRunKey: `room:${Date.now() - 1000}` });
    await until(() => f.dispatcher.getActiveWatchers().has('p1'), '开始等终端成员');
    fs.writeFileSync(session.transcriptPath, rows().map(r => JSON.stringify(r)).join('\n') + '\n');
    f.tap.emit('turn-complete', { hubSessionId: 'p1', signalSource: 'stop_hook', text: '已在后台运行，等结果。', completedAt: Date.now() });
    return item(await turn);
  };
  const got = await run(() => [...start('old', 'Bash', { description: '上次的任务', command: 'node old.js' }, -3600_000), ...start('a', 'Bash', { description: '跑全量测试', command: 'npm test' }),
    ...start('b', 'Task', { description: '查华东模块' }), done('b'), ...start('c', 'Bash', { description: '启动页面', command: 'npm run dev' })]);
  assert.equal(got.status, 'completed'); assert.equal(got.text, '已在后台运行，等结果。', '回答照常交回');
  assert.equal(got.stillRunning, 'background-terminal'); assert.deepEqual(got.backgroundPending, ['跑全量测试']); assert.deepEqual(got.residents, ['启动页面']);
  const clean = await run(() => [...start('a', 'Bash', { description: '跑全量测试', command: 'npm test' }), done('a')]);
  assert.equal(clean.stillRunning, undefined); assert.equal(clean.backgroundPending, undefined);
});
test('终端成员后台没回来：群里写一行，交回负责人时说明还没做完', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-3144-term-')); t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const notes = [], calls = [], meeting = { id: 'g', groupChat: true };
  const list = [{ memberId: 'm1', sid: 's1', index: 0, label: '负责人' }, { memberId: 'm2', sid: 's2', index: 1, label: '小查' }];
  const engine = createSquadEngine({ getHubDataDir: () => dataDir, meetingManager: { getMeeting: () => meeting }, getMembers: () => list, ensureMemberReady: async () => {}, logger: quiet, sendToRenderer() {},
    getOrchestrator: () => ({ state: { attempts: {}, messages: [] }, appendSystemNote: (_n, text) => notes.push(text) }),
    getDispatcher: () => ({ async dispatchGroupChatTurn(_id, opts) {
      calls.push(opts);
      if (!opts.targetMemberIds.includes('m2')) return { status: 'completed', turnNum: 3, results: [{ sid: 's1', status: 'completed', text: '验收完成。' }] };
      return { status: 'completed', turnNum: 2, results: [{ sid: 's2', status: 'completed', text: '等结果。', stillRunning: 'background-terminal', backgroundPending: ['跑全量测试'] }] };
    } }) });
  t.after(() => engine.freeze());
  engine.configure('g', { enabled: true, leaderMemberId: 'm1' });
  await engine.userTurn('g', { userInput: '查' }, async () => ({ status: 'completed', turnNum: 1, results: [{ sid: 's1', status: 'completed', text: '【派工·依次】\n@m2 跑测试' }] }));
  await until(() => calls.length === 2, '交回负责人');
  assert.match(calls[1].userInput, /还有后台任务没回来：「跑全量测试」.*还没做完/);
  assert.equal(notes.filter(n => /@m2 .*还有后台任务没回来：「跑全量测试」/.test(n)).length, 1);
});
test('同时派工：一位早到时限没等到、另一位还在跑时用户停止，重开不误写；「重启并继续」留着', async t => {
  for (const reason of ['user_interrupt', 'hub_restart']) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-3144-par-')); t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const marks = { a1: { attemptId: 'a1', sid: 's2', backgroundWaiting: ['查华南模块'] } }; let back = false;
    const list = ['负责人', '小查', '小测'].map((label, i) => ({ memberId: `m${i + 1}`, sid: `s${i + 1}`, index: i, label })), meeting = { id: 'g', groupChat: true };
    const engine = createSquadEngine({ getHubDataDir: () => dataDir, meetingManager: { getMeeting: () => meeting }, getMembers: () => list, ensureMemberReady: async () => {}, logger: quiet, sendToRenderer() {},
      getOrchestrator: () => ({ state: { attempts: marks, messages: [] }, appendSystemNote() {}, updateAttempt: (key, patch) => Object.assign(marks[key], patch) }),
      getDispatcher: () => ({ async dispatchGroupChatTurn() { setTimeout(() => { back = true; }, 30); return { status: 'completed', interrupted: true, turnNum: 2, results: [
        { sid: 's2', status: 'errored', reason: 'response_timeout', stillRunning: 'background', backgroundPending: ['查华南模块'] }, { sid: 's3', status: 'interrupted', reason }] }; } }) });
    t.after(() => engine.freeze());
    engine.configure('g', { enabled: true, leaderMemberId: 'm1' });
    await engine.userTurn('g', { userInput: '查' }, async () => ({ status: 'completed', turnNum: 1, results: [{ sid: 's1', status: 'completed', text: '【派工·同时】\n@m2 查华南\n@m3 跑测试' }] }));
    await until(() => back, '停下');
    assert.deepEqual(marks.a1.backgroundWaiting, reason === 'hub_restart' ? ['查华南模块'] : null, reason);
  }
});
// 正常点「退出」：小队先冻结（不再往群里写），会话再关，这一棒按部分结果落盘；重开后要补写。
test('等后台时正常退出 Hub：这一棒已按部分结果落盘，重开后群里仍写明没等到哪件', async t => {
  const claudeSession = { id: 'c1', kind: 'claude', runtimeBackend: 'claude-stream-json', title: 'Claude' };
  for (const kind of ['claude', 'codeagent']) {
    let f, turn;
    if (kind === 'claude') { f = claude(t, { first: '已派出，等结果。', tasks: [agent('a', '查华东模块')] }); turn = f.send(); await started(f); } else ({ f, turn } = await waiting(t));
    await (kind === 'claude' ? f.native.close() : f.native.kill());
    const got = item(await turn);
    assert.notEqual(got.status, 'completed', kind);
    const after = await restarted(t, f, kind === 'claude' ? claudeSession : { id: 'k1', kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', status: 'idle' }, {});
    assert.equal(after.notes.length, 1, kind); assert.match(after.notes[0], /查华东模块/);
  }
  const s = claude(t, { first: '已派出，等结果。', tasks: [agent('a', '查华东模块')] }), stopped = s.send();
  await started(s);
  s.dispatcher.interruptMeetingTurn('room', { reason: 'user_interrupt' }); await stopped;
  assert.deepEqual((await restarted(t, s, claudeSession, { getNativeClaude: () => s.native })).notes, [], '用户自己停的不补写');
});
test('没等到哪件已写进群里才清名单；Hub 正在退出时没写成就留着', async t => {
  for (const quitting of [false, true]) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-3144-mark-')); t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const marks = { a1: { attemptId: 'a1', sid: 's2', backgroundWaiting: ['查华南模块'] } }, notes = [];
    const orch = { state: { attempts: marks, messages: [] }, appendSystemNote: (_n, text) => notes.push(text), updateAttempt: (key, patch) => Object.assign(marks[key], patch) };
    const list = [{ memberId: 'm1', sid: 's1', index: 0, label: '负责人' }, { memberId: 'm2', sid: 's2', index: 1, label: '小查' }], meeting = { id: 'g', groupChat: true };
    let settled = false;
    const engine = createSquadEngine({ getHubDataDir: () => dataDir, meetingManager: { getMeeting: () => meeting }, getMembers: () => list, ensureMemberReady: async () => {}, logger: quiet, sendToRenderer() {}, getOrchestrator: () => orch,
      getDispatcher: () => ({ async dispatchGroupChatTurn(_id, opts) {
        if (!opts.targetMemberIds.includes('m2')) return { status: 'completed', turnNum: 3, results: [{ sid: 's1', status: 'completed', text: '验收完成。' }] };
        if (quitting) engine.freeze();
        setTimeout(() => { settled = true; }, 30);
        return { status: 'completed', turnNum: 2, results: [{ sid: 's2', status: 'errored', reason: 'response_timeout', stillRunning: 'background', backgroundPending: ['查华南模块'], text: '华东查完。' }] };
      } }) });
    engine.configure('g', { enabled: true, leaderMemberId: 'm1' });
    await engine.userTurn('g', { userInput: '查' }, async () => ({ status: 'completed', turnNum: 1, results: [{ sid: 's1', status: 'completed', text: '【派工·依次】\n@m2 查两个模块' }] }));
    await until(() => settled, '成员交回');
    assert.equal(notes.some(n => /查华南模块/.test(n)), !quitting);
    assert.deepEqual(marks.a1.backgroundWaiting, quitting ? ['查华南模块'] : null);
    engine.freeze();
  }
});
test('小队进度条写明在等什么、等了几分钟；交回负责人时写明哪件没回来、哪个常驻命令还开着', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-3144-ui-')); t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const changed = [], calls = []; let release;
  const list = [{ memberId: 'm1', sid: 's1', index: 0, label: '负责人' }, { memberId: 'm2', sid: 's2', index: 1, label: '小查' }];
  const meeting = { id: 'g', groupChat: true };
  const engine = createSquadEngine({ getHubDataDir: () => dataDir, meetingManager: { getMeeting: () => meeting }, getMembers: () => list, ensureMemberReady: async () => {}, logger: quiet,
    sendToRenderer: (ch, v) => { if (ch === 'squad:changed') changed.push(JSON.parse(JSON.stringify(v))); },
    getDispatcher: () => ({ async dispatchGroupChatTurn(_id, opts) {
      calls.push(opts);
      if (!opts.targetMemberIds.includes('m2')) return { status: 'completed', turnNum: 3, results: [{ sid: 's1', status: 'completed', text: '验收完成。' }] };
      opts.onBackgroundWait({ memberId: 'm2', wait: { since: 1, minutes: 7, tasks: ['查华东模块', '查华南模块'] } });
      await new Promise(resolve => { release = resolve; });
      return { status: 'completed', turnNum: 2, results: [{ sid: 's2', status: 'errored', reason: 'response_timeout', stillRunning: 'background', backgroundPending: ['查华南模块'], residents: ['启动页面'], text: '华东查完。' }] };
    } }) });
  t.after(() => engine.freeze?.());
  engine.configure('g', { enabled: true, leaderMemberId: 'm1' });
  await engine.userTurn('g', { userInput: '查' }, async () => ({ status: 'completed', turnNum: 1, results: [{ sid: 's1', status: 'completed', text: '【派工·依次】\n@m2 查两个模块' }] }));
  await until(() => release, '派给成员');
  const run = changed.at(-1).run;
  assert.equal(run.background.m2.minutes, 7);
  const Module = require('node:module'), load = Module._load;
  Module._load = (name, ...rest) => (name === 'electron' ? { ipcRenderer: { on() {}, invoke: async () => ({}) } } : load(name, ...rest));
  let ui; try { ui = require('../renderer/squad-ui'); } finally { Module._load = load; }
  const html = ui._backgroundRows(run);
  assert.match(html, /在等后台任务：查华东模块 等 2 项（已等 7 分钟）/);
  release();
  await until(() => calls.length === 2, '交回负责人');
  assert.match(calls[1].userInput, /到时限时后台任务还没回来：「查华南模块」/);
  assert.match(calls[1].userInput, /还开着常驻的后台命令「启动页面」/);
  assert.equal(changed.at(-1).run.background, undefined);
  const member = calls.find(c => c.targetMemberIds.includes('m2'));
  assert.ok(member.squadRunKey); assert.equal(typeof member.onBackgroundLate, 'function');
});
