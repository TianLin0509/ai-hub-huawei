'use strict';
// 新用户三条引导提示（2026-12-05）：新老用户判定、每条提示的显示次数与永久关闭、三条的触发条件与收起。
// 真实界面路径见 tests/e2e-newbie-hints-cdp.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const h = require('../core/newbie-hints');

const DAY = 86400000, NOW = Date.parse('2026-12-05T10:00:00+08:00');

test('新老用户判定：没成功问答过、或不满 3 天且少于 3 轮为新用户；一旦判老用户就记下不再回退', () => {
  // 以下是本功能已经按新用户记下起点（state.firstAt）之后的情况
  const known = at => ({ firstAt: at });
  assert.equal(h.decide({ state: known(NOW - 30 * DAY), rounds: 0, firstAt: NOW - 30 * DAY, now: NOW }).newbie, true, '一轮都没成功过');
  assert.equal(h.decide({ state: known(NOW - DAY), rounds: 2, firstAt: NOW - 1 * DAY, now: NOW }).newbie, true, '装上 1 天、2 轮');
  const vet = h.decide({ state: known(NOW - DAY), rounds: 3, firstAt: NOW - 1 * DAY, now: NOW });
  assert.equal(vet.newbie, false); assert.equal(vet.write.veteranAt, NOW, '3 轮就是老用户并记下');
  assert.equal(h.decide({ state: known(NOW - 4 * DAY), rounds: 1, firstAt: NOW - 4 * DAY, now: NOW }).newbie, false, '满 3 天且问答过');
  assert.equal(h.decide({ state: { veteranAt: 1 }, rounds: 0, now: NOW }).newbie, false, '记过老用户永不回退');
  const fresh = h.decide({ rounds: 0, now: NOW });
  assert.equal(fresh.newbie, true); assert.equal(fresh.write.firstAt, NOW, '第一次见到记下起点');
});

test('升级后首次启动不误判：本功能第一次见到这台电脑时，有历史会话或最早痕迹早于 3 天就判老用户', () => {
  // 升级后已有会话的老用户（轮数还没开始计）
  const up = h.decide({ state: {}, rounds: 0, firstAt: NOW - 1 * DAY, historySessions: 4, now: NOW });
  assert.equal(up.newbie, false); assert.equal(up.write.veteranAt, NOW);
  // 没有 first-steps.json、会话也删光了，但数据目录是 10 天前建的
  assert.equal(h.decide({ state: {}, rounds: 0, firstAt: NOW - 10 * DAY, historySessions: 0, now: NOW }).newbie, false);
  // 全新安装：没有会话、痕迹都是刚刚
  assert.equal(h.decide({ state: {}, rounds: 0, firstAt: NOW - 60000, historySessions: 0, now: NOW }).newbie, true);
  // 已按新用户记下起点后，自己建了会话、还没成功问答：仍是新用户（历史会话规则只在第一次见到时用）
  assert.equal(h.decide({ state: { firstAt: NOW - DAY }, rounds: 0, firstAt: NOW - DAY, historySessions: 2, now: NOW }).newbie, true);
});

test('每条最多显示两次，「知道了」永久关闭；老用户一律不显示', () => {
  let s = {};
  assert.equal(h.canShow(s, 'auth', true), true);
  s = h.noteShown(s, 'auth'); assert.equal(h.canShow(s, 'auth', true), true);
  s = h.noteShown(s, 'auth'); assert.equal(h.canShow(s, 'auth', true), false, '满两次');
  s = h.noteDismissed(s, 'stall'); assert.equal(h.canShow(s, 'stall', true), false, '知道了');
  assert.equal(h.canShow({}, 'outdated', false), false, '老用户');
  assert.equal(h.canShow({}, 'nope', true), false);
  assert.equal(h.noteRound({ veteranAt: 1 }), null, '老用户不再记轮数');
  assert.equal(h.noteRound({ rounds: 2 }).rounds, 3);
});

test('提示①触发：鉴权失败、无权限类报错', () => {
  for (const t of ['API Error: 401 Unauthorized', 'HTTP 403 Forbidden', 'CodeAgent 鉴权失败', '没有权限使用该模型', 'token expired', '登录已过期，请重新登录', 'AUTH_FAILURE'])
    assert.equal(h.isAuthError(t), true, t);
  for (const t of ['请求超时', 'model not found', '502 Bad Gateway', ''])
    assert.equal(h.isAuthError(t), false, t);
});

test('提示③触发：主次版本落后或同一主次版本落后 20 个以上小版本；格式异常不提醒', () => {
  assert.equal(h.isOutdated('5.6.180', '5.6.216'), true);
  assert.equal(h.isOutdated('5.6.200', '5.6.216'), false, '落后 16 个不提醒');
  assert.equal(h.isOutdated('5.6.216', '5.7.0'), true, '次版本');
  assert.equal(h.isOutdated('5.6.216', '6.0.0'), true, '主版本');
  assert.equal(h.isOutdated('5.7.0', '5.6.300'), false, '本机更新');
  assert.equal(h.isOutdated('abc', '5.6.216'), false);
  assert.equal(h.isOutdated('5.6.216', undefined), false);
});

// ---------- 渲染层：用最小假 DOM 跑 renderer/newbie-hints.js ----------
function el(tag) {
  const e = { tag, children: [], classList: new Set(), dataset: {}, attrs: {}, listeners: {}, parent: null, id: '', textContent: '', hidden: false,
    setAttribute(k, v) { this.attrs[k] = v; }, append(...c) { for (const x of c) { x.parent = this; this.children.push(x); } },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; },
    addEventListener(t, f) { this.listeners[t] = f; }, querySelector: () => null, querySelectorAll: () => [],
    prepend(x) { x.parent = this; this.children.unshift(x); } };
  e.classList.contains = c => e.classList.has(c);
  Object.defineProperty(e, 'innerHTML', { set(v) { e._html = v; }, get() { return e._html || ''; } });
  return e;
}
function load(stateReply) {
  const listeners = {}, invokes = [], timers = [];
  const panel = el('div'); panel.classList.add('card-view-active');
  const bar = el('div'); bar.dataset.sessionId = 's1'; bar.classList.add('floating-input-bar');
  const overlay = el('div');
  const all = () => { const out = []; const walk = n => { out.push(n); n.children.forEach(walk); }; walk(panel); walk(body); walk(bar); return out; };
  const body = el('body'), head = el('head');
  const document = {
    readyState: 'complete', head, body,
    getElementById: id => (id === 'terminal-panel' ? panel : id === 'msg-overlay' ? overlay : all().find(n => n.id === id) || null),
    querySelector: () => null, querySelectorAll: sel => (sel.startsWith('.nbh') ? all().filter(n => n.classList.has('nbh')) : sel === '.floating-input-bar' ? [bar] : []),
    createElement: el, addEventListener() {},
  };
  const ipcRenderer = { invoke: async (ch, a) => { invokes.push([ch, a]); return ch === 'newbie-hints:state' ? stateReply : { ok: true }; }, on: (ch, f) => { listeners[ch] = f; } };
  const window = { __hubActiveSessionId: () => 's1' };
  const req = id => (id === 'electron' ? { ipcRenderer } : id === '../core/newbie-hints' ? h : require(id));
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'newbie-hints.js'), 'utf8'), {
    window, document, require: req, setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearTimeout: () => {}, setInterval: () => 0, clearInterval() {}, Promise,
  });
  return { window, listeners, invokes, timers, panel, overlay, body, bar };
}
const tick = () => new Promise(r => setImmediate(r));

test('老用户：模块不挂任何监听、也不提供钩子', async () => {
  const r = load({ newbie: false, reason: 'veteran' });
  await tick();
  assert.equal(r.window.__newbieHints, undefined);
  assert.deepEqual(Object.keys(r.listeners), []);
});

test('提示②：新用户第一次提问 45 秒无输出出现，在卡片区下方；有回答立即收起；问答过的不再触发', async () => {
  const r = load({ newbie: true, rounds: 0, can: { auth: true, stall: true, outdated: true }, left: { auth: 2, stall: 2, outdated: 2 }, missing: [] });
  await tick();
  r.listeners['prompt-submitted-event']({}, { hubSessionId: 's1', kind: 'codeagent' });
  const timer = r.timers.find(t => t.ms === h.STALL_MS);
  assert.ok(timer, '按 45 秒计时');
  timer.f();
  const hint = r.bar.children.find(c => c.id === 'newbie-stall');
  assert.ok(hint, '出现在这个会话的输入栏上方（挂在输入栏里）');
  assert.match(hint.innerHTML, /打开后台/);
  assert.ok(r.invokes.some(([ch, a]) => ch === 'newbie-hints:note' && a.act === 'shown' && a.id === 'stall'), '计一次显示');
  r.listeners['turn-complete-event']({}, { hubSessionId: 's1', text: '' });
  assert.equal(r.bar.children.find(c => c.id === 'newbie-stall'), undefined, '有输出立即收起');
  assert.ok(!r.invokes.some(([ch, a]) => ch === 'newbie-hints:note' && a.act === 'round'), '没答出内容不算一轮');
  r.listeners['turn-complete-event']({}, { hubSessionId: 's1', text: '你好' });
  assert.ok(r.invokes.some(([ch, a]) => ch === 'newbie-hints:note' && a.act === 'round'), '记一轮问答');
  const before = r.timers.length;
  r.listeners['prompt-submitted-event']({}, { hubSessionId: 's2', kind: 'codeagent' });
  assert.equal(r.timers.length, before, '已经问答过一轮，不再计时');
});

test('提示②：首问只在思考 60 秒（结构化通道陆续有思考、工具条目）不误报；非 CodeAgent 会话不计时', async () => {
  const r = load({ newbie: true, rounds: 0, can: { auth: true, stall: true, outdated: true }, left: { auth: 2, stall: 2, outdated: 2 }, missing: [] });
  await tick();
  r.listeners['prompt-submitted-event']({}, { hubSessionId: 's1', kind: 'codeagent' });
  const timer = r.timers.find(t => t.ms === h.STALL_MS);
  r.listeners['native-agent-item']({}, { sessionId: 's1', type: 'thinking' }); // 字段名是 sessionId
  timer.f(); // 45 秒到点时已经有过输出
  assert.equal(r.bar.children.find(c => c.id === 'newbie-stall'), undefined);
  const r2 = load({ newbie: true, rounds: 0, can: { auth: true, stall: true, outdated: true }, left: { auth: 2, stall: 2, outdated: 2 }, missing: [] });
  await tick();
  r2.listeners['prompt-submitted-event']({}, { hubSessionId: 's1', kind: 'claude' });
  assert.equal(r2.timers.filter(t => t.ms === h.STALL_MS).length, 0);
});

test('提示①：只对鉴权/权限类报错、CodeAgent 会话加一行；其他报错不加', async () => {
  const r = load({ newbie: true, rounds: 0, can: { auth: true, stall: true, outdated: true }, left: { auth: 2, stall: 2, outdated: 2 }, missing: [] });
  await tick();
  const help = el('div');
  r.window.__newbieHints.onAuthError({ help, kind: 'service', text: '502 Bad Gateway', session: { id: 'a', kind: 'codeagent' } });
  assert.equal(help.children.length, 0);
  r.window.__newbieHints.onAuthError({ help, kind: 'auth', text: '401', session: { id: 'a', kind: 'claude' } });
  assert.equal(help.children.length, 0, '非 CodeAgent 会话不加');
  r.window.__newbieHints.onAuthError({ help, kind: 'auth', text: '401 Unauthorized', session: null, sessionId: 'a' });
  assert.equal(help.children.length, 0, '拿不到会话信息不出');
  r.window.__newbieHints.onAuthError({ help, kind: 'auth', text: '401 Unauthorized', session: { kind: 'codeagent' }, sessionId: 'a' });
  assert.equal(help.children.length, 1, '会话基本信息不带 id，按卡片上的会话编号');
  assert.match(help.children[0].innerHTML, /命令行里跑通 CodeAgent/);
});

test('接线：报错卡调用钩子、首页脚本已加载、主进程入口只读已有数据且隔离实例默认关闭', () => {
  const teh = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'turn-error-help.js'), 'utf8');
  assert.match(teh, /__newbieHints\?\.onAuthError\?\.\(/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8'), /<script src="newbie-hints\.js"><\/script>/);
  const main = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'first-run-handlers.js'), 'utf8');
  assert.match(main, /AI_HUB_NEWBIE_HINTS !== '1'/);
  assert.match(main, /completedBy === 'existing-user'/, '完成过首次引导判定的老用户直接判老');
  assert.match(main, /historySessions = Math\.max\(files/, '会话文件数与界面报来的会话数取大');
  const rend = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'newbie-hints.js'), 'utf8');
  assert.ok(rend.indexOf("invoke('newbie-hints:state', { sessionsCount })") < rend.indexOf("ipcRenderer.on('prompt-submitted-event'"), '判定完成后才挂监听');
});

test('主进程入口：升级后已有会话文件、完成过首次引导、全新数据目录三种情况', async () => {
  const os = require('node:os');
  process.env.AI_HUB_NEWBIE_HINTS = '1';
  const { registerFirstRunIpc } = require('../main/ipc/first-run-handlers');
  const ask = async (prepare, sessionsCount = 0) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbh-main-'));
    prepare(dir);
    const handlers = {};
    registerFirstRunIpc({ handle: (ch, f) => { handlers[ch] = f; }, on() {} }, { dataDir: () => dir, isCompany: () => true, send() {}, envCheck: async () => ({ items: [] }) });
    const r = await handlers['newbie-hints:state']({}, { sessionsCount });
    const saved = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, h.STATE_FILE), 'utf8')); } catch { return {}; } })();
    return { r, saved };
  };
  // 升级后已有会话（没有 first-steps.json、本功能状态文件也没有）
  const up = await ask(dir => { fs.mkdirSync(path.join(dir, 'sessions')); fs.writeFileSync(path.join(dir, 'sessions', 'a.json'), '{}'); });
  assert.equal(up.r.newbie, false); assert.ok(up.saved.veteranAt, '写入 veteranAt');
  // 界面报来有休眠会话
  assert.equal((await ask(() => {}, 3)).r.newbie, false);
  // 完成过首次引导判定的老用户
  const fsDone = await ask(dir => fs.writeFileSync(path.join(dir, 'first-steps.json'), JSON.stringify({ completedAt: 1, completedBy: 'existing-user' })));
  assert.equal(fsDone.r.newbie, false); assert.ok(fsDone.saved.veteranAt);
  // 全新数据目录
  const fresh = await ask(() => {});
  assert.equal(fresh.r.newbie, true); assert.ok(fresh.saved.firstAt, '记下新用户起点');
});

test('提示③：首次准备把没装的 welink-cli 记成 off「没装，用到时再装」也算缺；装好的不算', async () => {
  const os = require('node:os');
  process.env.AI_HUB_NEWBIE_HINTS = '1';
  const { registerFirstRunIpc } = require('../main/ipc/first-run-handlers');
  const ask = async row => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbh-wl-'));
    fs.writeFileSync(path.join(dir, 'first-run-prep.json'), JSON.stringify({ schema: 1, at: Date.now(), rows: { welink: row } }));
    const handlers = {};
    registerFirstRunIpc({ handle: (ch, f) => { handlers[ch] = f; }, on() {} }, { dataDir: () => dir, isCompany: () => true, send() {}, envCheck: async () => ({ items: [] }) });
    return handlers['newbie-hints:state']({}, { sessionsCount: 0 });
  };
  assert.deepEqual((await ask({ id: 'welink', status: 'off', detail: '没装，用到时再装', fixes: [] })).missing.map(m => m.id), ['welink']);
  assert.deepEqual((await ask({ id: 'welink', status: 'ok', detail: '已登录' })).missing, []);
  assert.deepEqual((await ask({ id: 'welink', status: 'off', detail: '这个版本不检测' })).missing, []);
});

test('启动开销：判过的不再拉会话表；只有第一次判定且会话目录为空才请界面报一次会话数', async () => {
  const os = require('node:os');
  process.env.AI_HUB_NEWBIE_HINTS = '1';
  const { registerFirstRunIpc } = require('../main/ipc/first-run-handlers');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbh-cnt-'));
  const handlers = {};
  registerFirstRunIpc({ handle: (ch, f) => { handlers[ch] = f; }, on() {} }, { dataDir: () => dir, isCompany: () => true, send() {}, envCheck: async () => ({ items: [] }) });
  assert.equal((await handlers['newbie-hints:state']({}, {})).needCount, true, '第一次、目录空：要会话数');
  assert.equal((await handlers['newbie-hints:state']({}, { sessionsCount: 5 })).newbie, false, '报来有休眠会话 → 老用户');
  assert.equal((await handlers['newbie-hints:state']({}, {})).needCount, undefined, '判过老用户后不再要');
  // 渲染层：老用户只调一次 newbie-hints:state，不碰 get-sessions / get-dormant-sessions
  const r = load({ newbie: false, reason: 'veteran' });
  await tick();
  assert.deepEqual(r.invokes.map(([ch]) => ch), ['newbie-hints:state']);
});

test('提示②：CodeAgent Lite 的思考、工具流式更新（codex-content-updated）也算有输出', async () => {
  const r = load({ newbie: true, rounds: 0, can: { auth: true, stall: true, outdated: true }, left: { auth: 2, stall: 2, outdated: 2 }, missing: [] });
  await tick();
  r.listeners['newbie-hints:prompt-sent']({}, { hubSessionId: 's1', kind: 'codeagent' });
  const timer = r.timers.find(t => t.ms === h.STALL_MS);
  assert.ok(timer, '默认终端会话的发送信号能启动计时');
  r.listeners['codex-content-updated']({}, { sessionId: 's1', kind: 'reasoning' });
  timer.f();
  assert.equal(r.bar.children.find(c => c.id === 'newbie-stall'), undefined);
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'newbie-hints.js'), 'utf8');
  assert.ok(src.includes(".turn-thinking, [class*=\"turn-activity\"]"), '卡片区出现思考或工具活动也算');
});

test('提示②只认用户本人从输入框发的话：输入框发送带 fromComposer，主进程只对它补发 prompt-sent', () => {
  const rend = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.match(rend, /invoke\('session:send-prompt', \{ sessionId, text, clientSubmissionId, memoryIndex: true, fromComposer: true,/);
  const main = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'prompt-submit-handlers.js'), 'utf8');
  assert.match(main, /if \(request\?\.fromComposer === true\) \{ try \{ event\?\.sender\?\.send\?\.\('newbie-hints:prompt-sent'/);
  // 2 处：输入框直接发送，以及输入框里排队、就绪后补发的那条（仍是用户本人写的话）；续跑、重发、助理等程序化发送不带。
  assert.equal((rend.match(/fromComposer: true/g) || []).length, 2, '续跑、重发、助理等程序化发送不带');
});

test('提示②：默认 CodeAgent 终端会话调工具（hook-event）算有输出，等批准不算；切到后台终端时隐藏', async () => {
  const fresh = () => load({ newbie: true, rounds: 0, can: { auth: true, stall: true, outdated: true }, left: { auth: 2, stall: 2, outdated: 2 }, missing: [] });
  let r = fresh(); await tick();
  r.listeners['newbie-hints:prompt-sent']({}, { hubSessionId: 's1', kind: 'codeagent' });
  let timer = r.timers.find(t => t.ms === h.STALL_MS);
  r.listeners['hook-event']({}, { event: 'tool-start', sessionId: 's1' });
  timer.f();
  assert.equal(r.bar.children.find(c => c.id === 'newbie-stall'), undefined, '调工具算有输出');
  r = fresh(); await tick();
  r.listeners['newbie-hints:prompt-sent']({}, { hubSessionId: 's1', kind: 'codeagent' });
  timer = r.timers.find(t => t.ms === h.STALL_MS);
  r.listeners['hook-event']({}, { event: 'permission-request', sessionId: 's1' });
  timer.f();
  assert.ok(r.bar.children.find(c => c.id === 'newbie-stall'), '等批准不算有输出，照常提示');
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'newbie-hints.js'), 'utf8');
  assert.ok(src.includes('#terminal-panel:not(.card-view-active) #newbie-stall { display: none; }'));
});
