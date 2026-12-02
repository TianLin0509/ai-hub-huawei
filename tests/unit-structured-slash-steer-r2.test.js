'use strict';
// 结构化 Claude 真机缺陷第 2 批组 B（A16 / A10 / A11 / A15）：先复刻真机时序，再验修复。只对 channelPrimary==='structured' 生效。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'slash-steer-r2-'));
process.env.CLAUDE_HUB_DATA_DIR = DATA_DIR;
test.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

const picker = require('../renderer/composer-slash-picker');
const route = require('../core/slash-command-route');
const { ClaudeNativeSession } = require('../core/claude-native-session');

const STRUCTURED = { kind: 'claude', channelPrimary: 'structured', runtimeBackend: 'claude-stream-json' };
const CHOICES = [{ insert: '/model' }, { insert: '/effort' }, { insert: '/clear' }, { insert: '/compact' }];

// 真机复刻：输入框里打「/model」回车，旧版选择框把回车当「插入」，输入框变成「/model 」；
// 接着打「/effort」回车，整句「/model /effort」被当成换模型发出。
function typeThenEnter(text, { session, choices = CHOICES, before = '', listPending = false } = {}) {
  const typed = before + text;
  if (picker.enterSendsTyped(typed, choices, session, { listPending })) return { sent: typed, box: '' };
  const hit = choices.find(item => item.insert.toLowerCase().startsWith(typed.trim().toLowerCase()));
  return hit ? { sent: null, box: picker.insertInto(typed, '/', hit.insert) } : { sent: typed, box: '' };
}

test('A16 复刻：/model 回车 → /effort 回车，旧行为把「/effort」拼成模型名', () => {
  const legacy = { kind: 'claude' }; // 非结构化会话保持旧行为（开关全关零影响）
  const first = typeThenEnter('/model', { session: legacy });
  assert.equal(first.sent, null);
  assert.equal(first.box, '/model ');
  const second = typeThenEnter('/effort', { session: legacy, before: first.box });
  // 补全清单里没有以「/model /effort」开头的命令，回车就把整句发出去了
  assert.equal(second.sent, '/model /effort');
});

test('A16 修复：结构化会话里完整命令回车直接发出，/model 走选择框、/effort 走思考档，模型不变', () => {
  const first = typeThenEnter('/model', { session: STRUCTURED });
  assert.equal(first.sent, '/model');
  assert.equal(route.routeSlash({ kind: 'claude', text: first.sent }).action, 'picker');
  const second = typeThenEnter('/effort', { session: STRUCTURED, before: first.box });
  assert.equal(second.sent, '/effort');
  const r = route.routeSlash({ kind: 'claude', text: second.sent });
  assert.equal(r.action, 'picker');
  assert.equal(r.picker, 'effort');
});

test('选择框：半截命令回车仍是补全；清单还没读回时完整命令直接发；多词不算', () => {
  assert.equal(picker.enterSendsTyped('/mod', CHOICES, STRUCTURED), false);
  assert.equal(picker.enterSendsTyped('/MODEL', CHOICES, STRUCTURED), true);
  assert.equal(picker.enterSendsTyped('/model x', CHOICES, STRUCTURED), false);
  assert.equal(picker.enterSendsTyped('/model', [], STRUCTURED, { listPending: true }), true);
  assert.equal(picker.enterSendsTyped('/model', [], { kind: 'claude' }, { listPending: true }), false);
  assert.equal(picker.enterSendsTyped('你好', CHOICES, STRUCTURED, { listPending: true }), false);
});

test('A16 兜底：拼坏的「/model /effort」等不像模型名的参数在卡片与主进程都拦下', () => {
  for (const text of ['/model /effort', '/model a b', '/model -x']) {
    const r = route.routeSlash({ kind: 'claude', text });
    assert.equal(r.action, 'blocked', text);
    assert.equal(r.badModel, true);
    assert.match(route.blockedText(r), /不是模型名/);
    assert.match(route.blockedForSession(STRUCTURED, text) || '', /不是模型名/);
  }
  assert.equal(route.routeSlash({ kind: 'claude', text: '/model opus' }).action, 'engine');
  assert.equal(route.routeSlash({ kind: 'claude', text: '/model claude-sonnet-5[1m]' }).action, 'engine');
  // 非结构化受管会话（旧卡片）不受新口径影响
  assert.equal(route.blockedForSession({ kind: 'claude', runtimeBackend: 'claude-stream-json' }, '/model /effort'), null);
  // 其他家不套这条
  assert.notEqual(route.routeSlash({ kind: 'codex', text: '/model /x' }).action, 'blocked');
});

test('A10：/clear 带参数在卡片和后台输入（主进程边界）都拦，不带参数照旧交引擎', () => {
  for (const text of ['/clear xx', '/clear 请总结', '/CLEAR  a']) {
    const r = route.routeSlash({ kind: 'claude', text, engineCommands: ['clear'] });
    assert.equal(r.action, 'blocked', text);
    assert.match(route.blockedText(r), /只认单独一行「\/clear」/);
    assert.ok(route.blockedForSession(STRUCTURED, text), text);
    assert.match(route.blockedForSession(STRUCTURED, text, { source: 'group' }), /已丢弃/);
  }
  assert.equal(route.routeSlash({ kind: 'claude', text: '/clear', engineCommands: ['clear'] }).action, 'engine');
  assert.equal(route.blockedForSession(STRUCTURED, '/clear'), null);
  assert.equal(route.blockedForSession({ kind: 'claude', runtimeBackend: 'claude-stream-json' }, '/clear xx'), null, '非结构化不变');
});

test('A11 复刻：/clear 回车被当补全时下一句被拼成「/clear 下一句」——修复后两句各自发出', () => {
  const legacy = typeThenEnter('/clear', { session: { kind: 'claude' } });
  const lost = typeThenEnter('A11 第一句', { session: { kind: 'claude' }, before: legacy.box });
  assert.equal(lost.sent, '/clear A11 第一句', '旧行为：首句跟着 /clear 一起被清掉');
  assert.equal(route.routeSlash({ kind: 'claude', text: lost.sent, engineCommands: ['clear'] }).action, 'blocked', '新口径下即使拼上也拦住');
  const clear = typeThenEnter('/clear', { session: STRUCTURED });
  assert.equal(clear.sent, '/clear');
  const first = typeThenEnter('A11 第一句', { session: STRUCTURED, before: clear.box });
  assert.equal(first.sent, 'A11 第一句');
});

// ── 原生会话层 ────────────────────────────────────────────────
function fakeSession(structured) {
  const native = new ClaudeNativeSession({ id: 's1', kind: 'claude', cwd: process.cwd(), structured,
    launchArgs: ['--model', 'claude-opus-5[1m]'], settingsFile: null, sessionId: '11111111-2222-3333-4444-555555555555' });
  native.ready = Promise.resolve();
  native.controls = [];
  native.client = { control: async request => { native.controls.push(request); return {}; } };
  native.runtime.connection = 'connected';
  return native;
}

test('A16 主进程兜底：结构化会话 /model 无参或参数不像模型名，不写模型、不交引擎', async () => {
  const native = fakeSession(true);
  native.submit = async () => assert.fail('不该交给引擎');
  await assert.rejects(() => native.slash('/model /effort'), error => error.notSent === true && /不是模型名/.test(error.message));
  await assert.rejects(() => native.slash('/model'), error => error.notSent === true && /选择框/.test(error.message));
  assert.deepEqual(native.controls, []);
  assert.deepEqual(native.options.launchArgs, ['--model', 'claude-opus-5[1m]']);
  await native.slash('/model claude-sonnet-5');
  assert.deepEqual(native.controls.map(c => c.subtype), ['set_model']);
});

test('非结构化会话的 /model 行为不变', async () => {
  const native = fakeSession(false);
  await native.slash('/model claude-sonnet-5');
  assert.deepEqual(native.controls.map(c => c.subtype), ['set_model']);
});

// ── A15：回合中卡片发话（插话）可撤回 / 打断并发送 ──────────────────────
function steerSession(t, env = {}) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  const native = new ClaudeNativeSession({ id: 'steer', structured: true, permissionMode: 'default', executable: process.execPath,
    commandArgs: [path.join(__dirname, 'fixtures', 'claude-stream.js'), '--fixture=steer'], closeTimeoutMs: 300 });
  t.after(async () => { await native.close(); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  return native;
}
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 20)); }
  throw new Error('等待超时');
};

test('A15 撤回：回合中发的第二句在引擎读到前撤回，不送达、回合照常完成', async t => {
  const native = steerSession(t, { CLAUDE_HUB_FIXTURE_TOOL_MS: '1200' });
  const a = await native.submit('第一句', { clientSubmissionId: 'A', channelSource: 'user' });
  assert.ok(a);
  await until(() => native.active?.accepted);
  const b = await native.submit('第二句', { clientSubmissionId: 'B', channelSource: 'user' });
  assert.equal(b.sendStatus, 'steered', '回合中的第二句立即返回（界面据此显示排队气泡），不是静默挂着');
  const lifecycle = [];
  native.on('lifecycle', e => lifecycle.push(e));
  const bAck = native.records.get('B').ack.catch(error => error);
  const withdrawn = await native.withdrawSteer('B');
  assert.deepEqual(withdrawn, { ok: true, outcome: 'withdrawn' });
  const error = await bAck;
  assert.equal(error.notSent, true);
  assert.ok(lifecycle.some(e => e.type === 'submission-cancelled' && e.withdrawn && e.clientSubmissionId === 'B'), '待发箱据此拿掉');
  await until(() => native.records.get('A').status === 'completed', 6000);
  assert.equal(native.records.get('B').status, 'interrupted');
  assert.equal(native.queue.length, 0);
  assert.equal(native.steering.length, 0);
  // 再撤一次：已经没有了，如实说明
  assert.equal((await native.withdrawSteer('B')).ok, false);
});

test('A15 打断并发送：停本轮，第二句撤回后作为下一轮发出并完成，顺序 A → B', async t => {
  const native = steerSession(t, { CLAUDE_HUB_FIXTURE_TOOL_MS: '1200' });
  await native.submit('第一句', { clientSubmissionId: 'A', channelSource: 'user' });
  await until(() => native.active?.accepted);
  const b = await native.submit('第二句', { clientSubmissionId: 'B', channelSource: 'user' });
  assert.equal(b.sendStatus, 'steered');
  const oldUuid = native.records.get('B').userMessageId;
  const accepted = [];
  native.on('lifecycle', e => { if (e.type === 'submission-accepted') accepted.push(e.clientSubmissionId); });
  const now = await native.steerSendNow('B');
  assert.equal(now.ok, true);
  await until(() => native.records.get('B').status === 'completed', 8000);
  const recB = native.records.get('B');
  assert.notEqual(recB.userMessageId, oldUuid, '换新 uuid 作为正式一轮');
  assert.match(recB.finalText || '', /第二句/);
  assert.ok(['interrupted', 'completed'].includes(native.records.get('A').status));
  assert.ok(accepted.includes('B'));
});

test('A15 第二句没来得及撤回（引擎已读到）：如实说明撤不回', async t => {
  const native = steerSession(t, { CLAUDE_HUB_FIXTURE_TOOL_MS: '1200', CLAUDE_HUB_FIXTURE_NO_WITHDRAW: '1' });
  await native.submit('第一句', { clientSubmissionId: 'A', channelSource: 'user' });
  await until(() => native.active?.accepted);
  await native.submit('第二句', { clientSubmissionId: 'B', channelSource: 'user' });
  const r = await native.withdrawSteer('B');
  assert.equal(r.ok, false);
  assert.match(r.error, /撤不回/);
});

// ── 窄审返工（P1 /model 名单校验误拦、P2 需参数命令无参直发）────────────────────
function modelUi(options = [{ id: 'claude-opus-5', label: 'Opus 5' }]) {
  const { createModelUiController } = require('../renderer/model-ui.js');
  const sessions = new Map([['s', { id: 's', kind: 'claude', channelPrimary: 'structured' }]]);
  const ui = createModelUiController({ document: {}, ipcRenderer: { on() {}, invoke: async () => ({}) }, sessions,
    terminalPanelEl: {}, getActiveSessionId: () => 's', escapeHtml: x => x, getModelOptions: () => options });
  return { ui, session: sessions.get('s') };
}

test('窄审 P1：没打开过模型下拉（目录没真正读到）时，反代自定义名、完整 id、带 [1m] 的全名一律放行', () => {
  const { ui } = modelUi();
  for (const name of ['glm-4.6', 'deepseek-v4.1-flash-1017', 'claude-opus-4-1-20250805', 'claude-opus-5[1m]']) {
    assert.equal(ui.checkModelChoice('s', name).ok, true, name);
  }
});

test('窄审 P1：目录读到后清单外的名字交调用方二次确认（not-listed），清单内与别名照常放行', () => {
  const { ui, session } = modelUi();
  session._modelCatalogLoadedAt = Date.now();
  session._modelCatalogRoute = 'claude||||';
  assert.deepEqual(ui.checkModelChoice('s', 'glm-4.6'), { ok: false, reason: 'not-listed' });
  assert.equal(ui.checkModelChoice('s', 'claude-opus-5').ok, true);
  assert.equal(ui.checkModelChoice('s', 'opus').ok, true);
  // 二次确认的提示说明「再按一次 Enter 仍要切换」，不是硬拦
  assert.match(route.blockedText({ name: 'model', confirmable: true, reason: '模型「glm-4.6」不在本会话的模型清单里。可在打开的选择框里选；确定要用这个名字，再按一次 Enter 仍要切换' }), /还没执行.*仍要切换/);
  // 以 / 开头的仍硬拦
  assert.equal(route.routeSlash({ kind: 'claude', text: '/model /effort' }).action, 'blocked');
});

test('窄审 P2：结构化会话里必须带参数的完整命令（<路径>）回车仍是插入，可选参数（[要点]）照常直发', () => {
  const choices = [{ insert: '/add-dir', argumentHint: '<路径>' }, { insert: '/compact', argumentHint: '[保留要点]' }, { insert: '/model' }];
  assert.equal(picker.enterSendsTyped('/add-dir', choices, STRUCTURED), false);
  assert.equal(picker.enterSendsTyped('/compact', choices, STRUCTURED), true);
  assert.equal(picker.enterSendsTyped('/model', choices, STRUCTURED), true);
});

// ── 三方窄审第 1 轮（#476 Codex / #488 agy）────────────────────────────────
test('窄审 agy P1：别的线路读到的目录、或自有线路目录没就绪，一律放行；按显示名命中返回 id', () => {
  const { ui, session } = modelUi([{ id: 'claude-opus-5', label: 'Opus5' }]);
  session._modelCatalogLoadedAt = Date.now();
  session._modelCatalogRoute = 'claude||||';
  session.companyRoute = 'local'; // 换到公司反代线路：订阅线路读到的目录不算数
  assert.equal(ui.checkModelChoice('s', 'glm-4.6').ok, true);
  session._modelCatalogRoute = 'claude|local|||';
  assert.equal(ui.checkModelChoice('s', 'glm-4.6').unknown, true, '本线路目录（_localCliModelOptions）还没读到');
  delete session.companyRoute;
  session._modelCatalogRoute = 'claude||||';
  assert.equal(ui.checkModelChoice('s', 'opus5').option.id, 'claude-opus-5');
});

test('窄审 agy P1：撤回还没写出的排队条目时带 withdrawn，待发箱据此拿掉', async () => {
  const native = fakeSession(true);
  const record = { submissionId: 'Q', userMessageId: 'u-q', status: 'queued', writeStarted: false };
  record.ack = new Promise((resolve, reject) => { record.resolve = resolve; record.reject = reject; });
  native.queue.push(record);
  const events = [];
  native.on('lifecycle', e => events.push(e));
  assert.deepEqual(await native.withdrawSteer('Q'), { ok: true, outcome: 'withdrawn' });
  assert.ok(events.some(e => e.type === 'submission-cancelled' && e.withdrawn === true && e.clientSubmissionId === 'Q'));
  await assert.rejects(record.ack);
});

test('窄审 agy P1：待发箱跟着换 uuid（noteSubmitted 只改已发条目）', () => {
  const { ChannelController } = require('../core/channel/handoff-controller');
  const noted = [];
  const fake = { states: new Map([['s', { outbox: { list: () => [{ id: 'e0', clientSubmissionId: 'B', state: 'confirmed' }, { id: 'e1', clientSubmissionId: 'B', state: 'sent' }],
    note: (id, fields) => noted.push([id, fields]) } }]]) };
  assert.equal(ChannelController.prototype.noteSubmitted.call(fake, 's', 'B', { userMessageId: 'u2' }), true);
  assert.deepEqual(noted, [['e1', { userMessageId: 'u2' }]]);
  assert.equal(ChannelController.prototype.noteSubmitted.call(fake, 's', 'X', { userMessageId: 'u2' }), false);
});

test('窄审 Codex P1：引擎已读到这句时「打断并发送」不打断、如实返回 read，本轮照常完成', async t => {
  const native = steerSession(t, { CLAUDE_HUB_FIXTURE_TOOL_MS: '1200', CLAUDE_HUB_FIXTURE_NO_WITHDRAW: '1' });
  await native.submit('第一句', { clientSubmissionId: 'A', channelSource: 'user' });
  await until(() => native.active?.accepted);
  await native.submit('第二句', { clientSubmissionId: 'B', channelSource: 'user' });
  const controls = [];
  const control = native.client.control.bind(native.client);
  native.client.control = (request, ...rest) => { controls.push(request.subtype); return control(request, ...rest); };
  const r = await native.steerSendNow('B');
  assert.equal(r.ok, false);
  assert.equal(r.outcome, 'read');
  assert.ok(!controls.includes('interrupt'), '没打断');
  await until(() => native.records.get('A').status === 'completed', 6000);
});

test('窄审 Codex P1：连发两句后对第二句「打断并发送」，两句都撤回并按原顺序作为下一轮发出', async t => {
  const native = steerSession(t, { CLAUDE_HUB_FIXTURE_TOOL_MS: '1500' });
  await native.submit('第一句', { clientSubmissionId: 'A', channelSource: 'user' });
  await until(() => native.active?.accepted);
  assert.equal((await native.submit('第二句', { clientSubmissionId: 'B', channelSource: 'user' })).sendStatus, 'steered');
  assert.equal((await native.submit('第三句', { clientSubmissionId: 'C', channelSource: 'user' })).sendStatus, 'steered');
  const requeued = [], accepted = [];
  native.on('submission-requeued', e => requeued.push(e.clientSubmissionId));
  native.on('lifecycle', e => { if (e.type === 'submission-accepted') accepted.push(e.clientSubmissionId); });
  const r = await native.steerSendNow('C');
  assert.deepEqual(r, { ok: true, outcome: 'requeued' });
  assert.deepEqual(requeued, ['B', 'C'], '同会话别的插话不被一并撤掉作废，顺序不颠倒');
  await until(() => native.records.get('C').status === 'completed', 10000);
  assert.equal(native.records.get('B').status, 'completed');
  assert.deepEqual(accepted.filter(id => id !== 'A'), ['B', 'C']);
});

test('窄审 Codex P2：自动投递的 /model 名字按本会话目录核对，目录拿不到放行，用户亲手输入放行', async () => {
  const native = fakeSession(true);
  native.client.initialization = { models: [{ value: 'default' }, { value: 'sonnet' }] };
  await assert.rejects(() => native.slash('/model weird-name', { channelSource: 'group' }), e => e.notSent && /不在这个会话可选的模型里/.test(e.message));
  assert.deepEqual(native.controls, []);
  await native.slash('/model sonnet', { channelSource: 'auto' });
  await native.slash('/model claude-opus-5[1m]', { channelSource: 'auto' });
  await native.slash('/model weird-name', { channelSource: 'user' });
  native.options.modelCatalog = () => ['glm-4.6'];
  await native.slash('/model glm-4.6', { channelSource: 'group' });
  await assert.rejects(() => native.slash('/model other-model', { channelSource: 'group' }), /不在这个会话可选的模型里/);
  native.options.modelCatalog = () => null;
  native.client.initialization = {};
  await native.slash('/model anything-goes', { channelSource: 'group' });
});

// ── 三方窄审第 2 轮（#506 Codex m23 #504）────────────────────────────────────
test('窄审 r2 A16：公司反代 / 网关 / 自有接口线路按本线路目录核对，目录读不到也不放行任意名字；Claude 别名照常可用', async () => {
  const { routeModelIds } = require('../core/claude-route-models');
  assert.equal(routeModelIds('claude', {}), null, '订阅线路交给引擎模型表');
  const proxy = routeModelIds('claude', { companyRoute: 'proxy' });
  assert.ok(Array.isArray(proxy) && proxy.length > 0, '公司模型线路有反代模型表');
  assert.ok(Array.isArray(routeModelIds('claude', { companyRoute: 'proxy', companyUpstream: 'gateway' })), '网关线路返回数组');
  assert.ok(Array.isArray(routeModelIds('claude', { companyRoute: 'api' })), '自有接口线路返回数组');
  const native = fakeSession(true);
  native.options.modelCatalog = () => routeModelIds('claude', { companyRoute: 'proxy' });
  await native.slash('/model ' + proxy[0], { channelSource: 'group' });
  await assert.rejects(() => native.slash('/model claude-opus-9', { channelSource: 'group' }), /不在这个会话可选的模型里/, 'Claude 形状但不在反代目录');
  await native.slash('/model opus', { channelSource: 'group' });
  await native.slash('/model sonnet', { channelSource: 'auto' });
  native.options.modelCatalog = () => []; // 公司版线路目录读不到
  await assert.rejects(() => native.slash('/model claude-sonnet-5', { channelSource: 'group' }), /不在这个会话可选的模型里/);
  await native.slash('/model haiku', { channelSource: 'group' });
  await native.slash('/model claude-sonnet-5', { channelSource: 'user' });
  native.options.modelCatalog = () => { throw new Error('读坏了'); };
  await assert.rejects(() => native.slash('/model glm-x', { channelSource: 'group' }), /不在这个会话可选的模型里/);
});

test('窄审 r2 A15：B 已撤回、还在等 C 的撤回答复时本轮结束，B 不被误提升，答复后作为下一轮重写并完成', async t => {
  const native = steerSession(t, { CLAUDE_HUB_FIXTURE_TOOL_MS: '300' });
  await native.submit('第一句', { clientSubmissionId: 'A', channelSource: 'user' });
  await until(() => native.active?.accepted);
  await native.submit('第二句', { clientSubmissionId: 'B', channelSource: 'user' });
  await native.submit('第三句', { clientSubmissionId: 'C', channelSource: 'user' });
  const uuidC = native.records.get('C').userMessageId;
  const control = native.client.control.bind(native.client);
  native.client.control = async (request, ...rest) => {
    // C 的撤回答复晚到 1.5 秒：这期间本轮（工具 0.3 秒）已经结束
    if (request.subtype === 'cancel_async_message' && request.message_uuid === uuidC) await new Promise(r => setTimeout(r, 1500));
    return control(request, ...rest);
  };
  await native.steerSendNow('C');
  await until(() => TERMINAL_DONE(native.records.get('B')), 8000);
  assert.equal(native.records.get('B').status, 'completed', 'B 重写后真的跑完');
  assert.match(native.records.get('B').finalText || '', /第二句/);
});
const TERMINAL_DONE = record => ['completed', 'failed', 'interrupted', 'unknown'].includes(record?.status);

// ── 三方窄审第 3 轮（#515 Codex m23 #514）────────────────────────────────────
test('窄审 r3 A15：等撤回答复期间旧轮结束、第三句已开跑，第二句的「打断并发送」不停第三句，只把第二句排到队首', async () => {
  const native = fakeSession(true);
  const mk = (id, extra = {}) => { const r = { submissionId: id, userMessageId: 'u-' + id, status: 'accepted', accepted: true, writeStarted: true, ...extra };
    r.ack = new Promise((resolve, reject) => { r.resolve = resolve; r.reject = reject; }); r.ack.catch(() => {}); native.records.set(id, r); return r; };
  const A = mk('A'), B = mk('B', { status: 'submitting', accepted: false, steerOf: 'u-A' }), C = mk('C');
  native.active = A;
  native.steering = [B];
  native.client.control = async request => {
    if (request.subtype === 'cancel_async_message') {
      // 等答复期间：旧轮 A 结束，第三句 C 作为新一轮开跑
      A.status = 'completed'; native.active = C;
      return { cancelled: true };
    }
    return {};
  };
  let interrupted = 0;
  native.interrupt = async () => { interrupted += 1; return { requested: true }; };
  native.pump = async () => {};
  const r = await native.steerSendNow('B');
  assert.deepEqual(r, { ok: true, outcome: 'requeued' });
  assert.equal(interrupted, 0, '第三句不被误停');
  assert.equal(native.queue[0], B, '第二句排到队首');
  assert.equal(native.active, C);
});

test('窄审 r3 A15：点击时那一轮还在跑就照常打断', async () => {
  const native = fakeSession(true);
  const A = { submissionId: 'A', userMessageId: 'u-A', status: 'accepted', accepted: true, writeStarted: true };
  const B = { submissionId: 'B', userMessageId: 'u-B', status: 'submitting', writeStarted: true, steerOf: 'u-A' };
  native.active = A; native.steering = [B];
  native.client.control = async () => ({ cancelled: true });
  let interrupted = 0;
  native.interrupt = async () => { interrupted += 1; return { requested: true }; };
  native.pump = async () => {};
  await native.steerSendNow('B');
  assert.equal(interrupted, 1);
});

test('窄审 r3 A16 接线：公司模型线路的会话从建驱动一路到自动投递的 /model，清单外的名字在 set_model 之前被拦', async t => {
  const prev = { data: process.env.CLAUDE_HUB_DATA_DIR, fixture: process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-route-data-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-route-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-route-cwd-'));
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE = path.join(__dirname, 'fixtures', 'claude-stream.js');
  const { createNativeClaudeDriver } = require('../core/session-manager')._private;
  // 建会话时 companyRoute 只写进会话信息、不在启动参数里：驱动经 routeInfo 现取
  const info = { companyRoute: 'proxy' };
  const driver = createNativeClaudeDriver('r3-proxy', 'claude', { model: 'opus', permissionMode: 'default',
    channelPrimary: 'structured', channelStructured: true, routeInfo: () => info }, cwd, { CLAUDE_CONFIG_DIR: home }, false);
  t.after(async () => {
    await driver.close();
    for (const [k, v] of [['CLAUDE_HUB_DATA_DIR', prev.data], ['CLAUDE_HUB_CLAUDE_STREAM_FIXTURE', prev.fixture]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    for (const dir of [dataDir, home, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const sent = [];
  const realSetModel = driver.setModel.bind(driver);
  driver.setModel = model => { sent.push(model); return realSetModel(model); };
  await assert.rejects(() => driver.slash('/model claude-opus-9', { channelSource: 'group' }), /不在这个会话可选的模型里/);
  assert.deepEqual(sent, [], '没走到 set_model');
  const { MODEL_IDS } = require('../core/company-model-proxy');
  assert.ok(driver.modelChoiceAllowed(MODEL_IDS[0], { channelSource: 'group' }), '反代目录里的模型照常可选');
  assert.ok(driver.modelChoiceAllowed('opus', { channelSource: 'auto' }), 'Claude 别名可用');
  info.companyRoute = undefined; // 订阅线路：引擎模型表（假引擎为空）→ 放行
  assert.ok(driver.modelChoiceAllowed('claude-opus-9', { channelSource: 'group' }));
  // 会话管理器建驱动时把会话信息接进来
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /routeInfo: \(\) => this\.sessions\.get\(id\)\?\.info/);
});
