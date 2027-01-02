'use strict';
// CodeAgent-Lite 体验补齐（2026-12-04）界面侧：沉默提示、子任务、排队序号与撤回、正在停止、一键继续发送；非 Lite 会话照旧。
const assert = require('node:assert/strict');
const test = require('node:test');
const { createCodexNativeControls } = require('../renderer/codex-native-controls');

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.handlers = {}; this.dataset = {}; this.attrs = {}; this._text = ''; this.classList = { toggle() {}, contains: () => false }; }
  setAttribute(k, v) { this.attrs[k] = v; }
  append(...children) { for (const c of children) { if (typeof c === 'string') { const t = new Element('#text'); t._text = c; c = t; } c.parent = this; this.children.push(c); } }
  prepend(c) { c.parent = this; this.children.unshift(c); }
  insertBefore(child, next) { if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1); child.parent = this; const i = this.children.indexOf(next); this.children.splice(i < 0 ? this.children.length : i, 0, child); }
  addEventListener(type, fn) { this.handlers[type] = fn; }
  querySelectorAll(selector) {
    const out = [];
    const walk = el => { for (const c of el.children) { if (selector === 'button' ? c.tag === 'button' : selector === 'button,select' ? ['button', 'select'].includes(c.tag) : selector === '[data-lite-since]' ? 'liteSince' in c.dataset : false) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  get childElementCount() { return this.children.length; }
  get lastElementChild() { return this.children.at(-1); }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
}
const doc = { createElement: tag => new Element(tag), activeElement: null };
const text = el => el.textContent;
function make(extra = {}) {
  const calls = [];
  const controls = createCodexNativeControls({ sessionId: 's1', document: doc, openBackstage: async () => { calls.push('backstage'); },
    invoke: async (channel, payload) => { calls.push([channel, payload.action]); if (payload.action === 'read') return { text: '排队原文全文' }; return { ok: true }; }, ...extra });
  return { controls, calls };
}
const lite = runtime => ({ runtimeBackend: 'acp', codeagentRunMode: 'serve', nativeRuntime: { connection: 'connected', state: 'running', epoch: 1, requests: [], ...runtime } });

test('会话警告：历史两条、当前异常、重复报错和静默只出一条，关闭不核对、不重发，后续新异常可见', async t => {
  const { controls, calls } = make();
  t.after(() => controls.update(lite({})));
  const stale = '进程中断前轮次无终态，请核对原生会话';
  const timeout = 'ACP 未在期限内返回执行证据；消息结果待核对';
  const priorUnknown = [{ id: 'a', error: stale }, { id: 'b', error: timeout }];
  const runtime = { turnId: 't', submission: { id: 'c', status: 'unknown', error: timeout, priorUnknown },
    liteWatch: { phase: 'stuck', since: Date.now() - 910000, turnId: 't' } };
  const warnings = () => controls.element.children.filter(row => /is-warn|is-error/.test(row.className));
  const before = structuredClone(runtime);
  const session = { ...lite(runtime), nativeActionError: timeout };
  controls.update(session);
  assert.equal(warnings().length, 1);
  assert.equal(warnings()[0].dataset.strip, 'unknown-result');
  assert.doesNotMatch(text(controls.element), /ACP|轮次无终态|执行证据|原生会话|submission|priorUnknown|可能卡住/);
  const x = warnings()[0].querySelectorAll('button').find(b => b.textContent === '×');
  assert.ok(x?.attrs['aria-label']);
  await x.handlers.click();
  const recreated = make().controls;
  recreated.update(session);
  assert.ok(recreated.element.children.every(row => !/is-warn|is-error/.test(row.className)));
  controls.update(structuredClone(session));
  assert.equal(warnings().length, 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(runtime, before);
  controls.update(lite({ ...runtime, submission: { ...runtime.submission, id: 'd' } }));
  assert.equal(warnings().length, 1);
  controls.update(lite({ turnId: 'next', submission: { id: 'e', status: 'accepted', priorUnknown }, liteWatch: runtime.liteWatch }));
  assert.equal(warnings().length, 0);
  controls.update({ ...lite({ turnId: 'next', submission: { id: 'e', status: 'accepted', priorUnknown } }),
    nativeActionError: '当前连接断开，请重新连接' });
  assert.equal(warnings()[0].dataset.strip, 'action-error');
  controls.update(lite({ ...runtime, submission: { id: 'c', status: 'accepted' }, state: 'completed' }));
  assert.equal(warnings().length, 0);
});

test('会话警告：当前操作失败优先于静默，重绘与关闭不会露出底下一条', t => {
  const { controls } = make();
  t.after(() => controls.update(lite({})));
  const session = { ...lite({ turnId: 'x', liteWatch: { phase: 'stuck', turnId: 'x', since: Date.now() - 190000 } }),
    nativeActionError: '后台文件保存失败' };
  controls.update(session);
  assert.equal(controls.element.children.length, 1);
  assert.match(text(controls.element), /后台文件保存失败/);
  controls.element.querySelectorAll('button').find(b => b.textContent === '×').handlers.click();
  assert.equal(controls.element.hidden, true);
});

test('会话警告：普通卡片也可关闭，重连后保留核对入口', () => {
  for (const runtimeBackend of ['acp', 'codex-app-server']) {
    const { controls, calls } = make();
    const session = { runtimeBackend, nativeRuntime: { connection: 'connected', state: 'idle', epoch: 2,
      submission: { id: 'c', status: 'unknown', error: 'ACP 返回异常' } } };
    controls.update(session);
    assert.equal(controls.element.children[0]?.dataset.strip, 'unknown-result');
    assert.doesNotMatch(text(controls.element), /ACP/);
    controls.element.querySelectorAll('button').find(b => b.textContent === '×').handlers.click();
    assert.ok(controls.element.children.every(row => !/is-warn/.test(row.className)));
    assert.deepEqual(calls, []);
    assert.ok(controls.element.querySelectorAll('button').some(b => b.dataset.e2eReviewUnknown));
  }
});

// 2026-12-07：「正在工作 · 最近一步」不再在输入框上方另起一行（和状态行、卡片实况条重复），改进输入框状态行。
test('Lite 界面：15 秒无可见内容时，「最近一步」进状态行，输入框上方不再另起一行', t => {
  const { controls } = make();
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  const session = lite({ liteWatch: { phase: 'working', since: Date.now() - 20_000, step: 'Bash · npm test', turnId: 't' } });
  controls.update(session);
  assert.equal(controls.element.hidden, true, '浮层不出现');
  assert.doesNotMatch(text(controls.element), /正在工作/);
  assert.match(require('../renderer/channel-status').liteStepNotice(session), /^最近一步：Bash · npm test（2\d 秒前）$/);
  assert.equal(require('../renderer/channel-status').liteStepNotice({ ...session, nativeRuntime: { ...session.nativeRuntime, liteWatch: { phase: 'stuck', since: 0 } } }), '', '可能卡住时不在状态行重复');
});

// 12-07（卡片断线修复）：工具在跑时不报「可能卡住」，状态行写「正在等 X · 已 N 分 N 秒」；断线后自动接上 / 按会话记录同步也补在状态行。
test('Lite 界面（12-07）：工具在跑写「正在等 X · 已 N 分 N 秒」进状态行、不报「可能卡住」；断线自动接上 / 按会话记录同步也写在状态行', t => {
  const { controls } = make();
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  const notice = require('../renderer/channel-status').liteStepNotice;
  const session = lite({ liteWatch: { phase: 'tool', since: Date.now() - 190_000, tool: 'TaskOutput', step: 'TaskOutput', turnId: 't' }, liteLink: { state: 'transcript', since: Date.now() - 5000 } });
  controls.update(session);
  assert.doesNotMatch(text(controls.element), /可能卡住/, '工具在自己时限内跑着：浮层不出「可能卡住」');
  assert.match(notice(session), /^正在等后台任务（TaskOutput） · 已 3 分 1\d 秒 · 按会话记录同步进度$/);
  assert.match(notice(lite({ liteWatch: { phase: 'tool', since: Date.now() - 20_000, tool: 'Bash', step: '', turnId: 't' } })), /^正在等命令（Bash） · 已 2\d 秒$/);
  const relinked = lite({ liteLink: { state: 'reconnected', since: Date.now() } });
  assert.match(notice(relinked), /^连接断过一次，已自动接上$/, '没有 liteWatch 时只写接上');
  assert.doesNotMatch(notice(relinked), /服务端结果未知/);
  assert.equal(notice(lite({ liteWatch: { phase: 'tool', since: 0, tool: 'Bash' }, cancellation: { status: 'pending', requestedAt: Date.now() } })), '', '正在停止时让给「正在停止」');
});

test('Lite 界面：3 分钟无事件提示「可能卡住」，给「看后台」「停止」，点停止立刻显示正在停止', async t => {
  const { controls, calls } = make();
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update(lite({ liteWatch: { phase: 'stuck', since: Date.now() - 185_000, step: '', turnId: 't' } }));
  assert.match(text(controls.element), /可能卡住.*3 分 [0-9] 秒没有新动静/, '时长写成「3 分 5 秒」');
  const buttons = controls.element.querySelectorAll('button');
  assert.deepEqual(buttons.map(b => b.textContent), ['看后台', '停止', '×'], '一行细条：看后台、停止、×');
  await buttons[0].handlers.click();
  buttons[1].handlers.click();
  assert.equal(buttons[1].textContent, '正在停止…', '点下去立刻有变化');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['backstage', ['codex:native-action', 'interrupt']]);
});

test('Lite 界面 r1 审查：没有后台入口的卡片（会议成员卡）不给点不动的「看后台」；停止照常给', t => {
  const controls = createCodexNativeControls({ sessionId: 's1', document: doc, invoke: async () => ({ ok: true }) });
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update(lite({ liteWatch: { phase: 'tool', since: Date.now() - 5000, tool: 'Bash', step: 'Bash', turnId: 't' } }));
  assert.ok(!controls.element.querySelectorAll('button').some(b => b.textContent === '看后台'));
  controls.update(lite({ liteWatch: { phase: 'stuck', since: Date.now() - 100_000, step: 'Read', turnId: 't' } }));
  const labels = controls.element.querySelectorAll('button').map(b => b.textContent);
  assert.ok(!labels.includes('看后台'));
  assert.ok(labels.includes('停止'));
});

test('Lite 界面 r1 审查：英文界面下「可能卡住」的计时、状态行的工具名和连接状态句都按当前语言取词', t => {
  const i18n = require('../core/i18n');
  const before = i18n.getLanguage();
  i18n.setLanguage('en');
  t.after(() => i18n.setLanguage(before));
  const { controls } = make();
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update(lite({ liteWatch: { phase: 'stuck', since: Date.now() - 100_000, step: 'Read · C:\\w\\a.ps1', turnId: 't' } }));
  const row = text(controls.element.children[0]);
  assert.match(row, /no activity for 1 min 4\d s/, '计时按当前语言取词（细条其余文字由界面翻译层翻）');
  assert.match(row, /Read · C:\\w\\a\.ps1/, '最近一步原样，路径不翻');
  const notice = require('../renderer/channel-status').liteStepNotice;
  assert.match(notice(lite({ liteWatch: { phase: 'tool', since: Date.now() - 5000, tool: 'TaskOutput', step: 'TaskOutput', turnId: 't' } })), /^Waiting for .+ \(TaskOutput\) · \d+ s so far$/);
  assert.equal(notice(lite({ liteLink: { state: 'reconnected', since: Date.now() } })), 'connection dropped once, reconnected automatically');
  const whole = notice(lite({ liteWatch: { phase: 'tool', since: Date.now() - 200_000, tool: 'Bash', turnId: 't' }, liteLink: { state: 'transcript', since: Date.now() } }));
  assert.ok(!/[\u4e00-\u9fff]/.test(whole), '状态行整句没有中文：' + whole);
  const step = notice(lite({ liteWatch: { phase: 'working', since: Date.now() - 20_000, step: 'Bash · npm test', turnId: 't' }, liteLink: { state: 'reconnected', since: Date.now() } }));
  assert.match(step, /^Last step: Bash · npm test \(2\d s ago\) · connection dropped once, reconnected automatically$/, '「最近一步」也按当前语言取词：' + step);
});

test('Lite 界面：子任务归到卡片——几个在跑、各自最近一步', t => {
  const { controls } = make();
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update(lite({ liteSubtasks: { running: 1, items: [{ id: 'a', title: '查资料', step: 'Grep · TODO', done: false }, { id: 'b', title: '跑测试', step: '', done: true }] } }));
  const all = text(controls.element);
  assert.match(all, /子任务.*1 个进行中 · 查资料：Grep · TODO/, '一行：几个在跑 + 最近一步');
  assert.match(all, /▶ 查资料 · Grep · TODO/);
  assert.match(all, /✓ 跑测试/);
});

test('Lite 界面：排队消息写明第几条，「撤回」把全文放回输入框', async t => {
  const restored = [];
  const { controls, calls } = make({ restoreDraft: value => restored.push(value) });
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update(lite({ queued: [{ id: 'q1', preview: '第一句', status: 'queued' }, { id: 'q2', preview: '第二句', status: 'queued' }] }));
  const all = text(controls.element);
  assert.match(all, /排队中 · 第 1 条.*第一句/);
  assert.match(all, /排队中 · 第 2 条.*第二句/);
  const withdraw = controls.element.querySelectorAll('button').find(b => b.dataset.queueAction === 'remove');
  assert.equal(withdraw.title, '撤回到输入框（不发送）');
  await withdraw.handlers.click();
  assert.deepEqual(calls, [['acp:queue', 'read'], ['acp:queue', 'remove']]);
  assert.deepEqual(restored, ['排队原文全文']);
});

test('首问待核对仍有活跃轮次时只给停止，重连后才允许继续', async t => {
  const calls = [];
  const { controls } = make({ invoke: async (channel, payload) => { calls.push([channel, payload.action, payload]); return { ok: true }; } });
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update(lite({ turnId: 't', receiptQueued: true, receiptProgress: '排队中 · 前面 7 个在答' }));
  assert.match(text(controls.element), /排队中 · 前面 7 个在答/);
  await controls.element.querySelectorAll('button').find(b => b.textContent === '取消').handlers.click({});
  assert.deepEqual(calls.pop()[2], { sessionId: 's1', action: 'interrupt', epoch: 1, turnId: 't', queuedOnly: true });
  const runtime = { state: 'unknown', turnId: 't', receiptTurn: { id: 't', epoch: 1 },
    submission: { id: 'x', status: 'unknown', error: '结果不明' } };
  controls.update(lite(runtime));
  assert.doesNotMatch(text(controls.element), /已核对，继续/);
  await controls.element.querySelectorAll('button').find(b => b.textContent === '停止本轮').handlers.click({});
  assert.equal(calls.at(-1)[1], 'interrupt');
  controls.update(lite({ ...runtime, epoch: 2 }));
  assert.match(text(controls.element), /已核对，继续/);
});

test('Lite 界面：结果不明时「已核对」一键继续发送被暂停的排队消息；退路关掉照旧', t => {
  const { controls } = make();
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  const runtime = { state: 'unknown', submission: { id: 'x', status: 'unknown', error: '结果不明' }, queued: [{ id: 'q1', preview: 'a', status: 'held', reason: '暂停' }] };
  controls.update(lite(runtime));
  assert.ok(controls.element.querySelectorAll('button').some(b => b.textContent === '已核对，继续（1 条）'));
  controls.update(lite({ ...runtime, liteParity: { continueQueue: false } }));
  assert.ok(controls.element.querySelectorAll('button').some(b => b.textContent === '已核对，继续'));
});

// 2026-12-07：「正在停止」不需要用户决定，进输入框状态行（renderer/channel-status.js nativeStatusNotice），浮层不再重复。
test('Lite 界面：停止确认期间状态行显示「正在停止… · 已 N 秒」，浮层不出现', t => {
  const { controls } = make();
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  const session = lite({ cancellation: { status: 'pending', requestedAt: Date.now() - 3000 } });
  controls.update(session);
  assert.equal(controls.element.hidden, true);
  assert.equal(require('../renderer/channel-status').nativeStatusNotice(session).text, '正在停止… · 已 3 秒');
});

test('非 Lite 的 ACP 会话：待发送细条只移除不撤回，不出现 Lite 提示', t => {
  const { controls } = make({ restoreDraft: () => {} });
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update({ runtimeBackend: 'acp', kind: 'qwen', nativeRuntime: { connection: 'connected', state: 'running', epoch: 1, requests: [],
    queued: [{ id: 'q1', preview: '第一句', status: 'queued' }], liteWatch: { phase: 'stuck', since: 0 } } });
  const all = text(controls.element);
  assert.match(all, /待发送/);
  assert.doesNotMatch(all, /可能卡住|排队中 · 第/);
  assert.ok(controls.element.querySelectorAll('button').some(b => b.dataset.queueAction === 'remove' && b.title === '移除，这条不再发送'));
});

test('Lite 卡片：主进程报了开关的 Lite 会话，卡片实况给出改动文件 +x −y 与待办进度；退路关掉或旧状态没有开关时不给', () => {
  const { liveCardModel } = require('../renderer/turn-live-status');
  const { editDiff } = require('../core/claude-edit-diff');
  const turn = { role: 'assistant', stopReason: 'completed', ts: 1, tsEnd: 2, toolCalls: [
    { id: 'e1', name: 'Edit', status: 'completed', input: { file_path: 'D:/w/app.js' }, editDiff: editDiff('Edit', { file_path: 'D:/w/app.js', old_string: 'a', new_string: 'b' }) },
    { id: 't1', name: 'TodoWrite', status: 'completed', input: { todos: [{ content: '读', status: 'completed' }, { content: '改', status: 'in_progress' }] } }] };
  const session = flags => ({ kind: 'codeagent', codeagentRunMode: 'serve', nativeRuntime: { state: 'completed', ...(flags ? { liteParity: flags } : {}) } });
  const model = liveCardModel(turn, session({ toolDisplay: true }));
  assert.deepEqual(model.files.map(f => [f.name, f.added, f.removed]), [['app.js', 1, 1]]);
  assert.equal(liveCardModel(turn, session({ toolDisplay: false })), null);
  assert.equal(liveCardModel(turn, session(null)), null);
  const live = liveCardModel({ ...turn, stopReason: undefined }, { ...session({ toolDisplay: true }), nativeRuntime: { state: 'running', liteParity: { toolDisplay: true }, requests: [] } });
  if (live?.live) assert.match(live.todo?.text || '', /待办 1\/2/);
});

test('Lite 返工 r1：关会话 dispose 停掉计时，节点离开文档也自停', async () => {
  const { controls } = make();
  let cleared = 0;
  const realClear = global.clearInterval;
  global.clearInterval = id => { if (id) cleared++; return realClear(id); };
  try {
    controls.update(lite({ liteWatch: { phase: 'stuck', since: Date.now(), step: '', turnId: 't' } }));
    controls.dispose();
    assert.equal(cleared, 1, 'dispose 清掉计时器');
  } finally { global.clearInterval = realClear; }
});

test('Lite 返工 P2：撤回时图片附件路径随原文回到输入框', async t => {
  const restored = [];
  const controls = createCodexNativeControls({ sessionId: 's1', document: doc, restoreDraft: v => restored.push(v),
    invoke: async (channel, payload) => payload.action === 'read' ? { text: '看这张图', attachmentPaths: ['C:/img/a.png'] } : { ok: true } });
  t.after(() => controls.dispose());
  controls.update(lite({ queued: [{ id: 'q1', preview: '看这张图', status: 'queued' }] }));
  await controls.element.querySelectorAll('button').find(b => b.dataset.queueAction === 'remove').handlers.click();
  assert.deepEqual(restored, ['看这张图\n"C:/img/a.png"']);
});

// ── 2026-12-07 待发送细条：一行一条、不露写给 AI 的说明、点开看全文、×/确认发送即时反馈 ──
const PEER_QUEUED = '【来自会话 前端修复（ab12cd34）】这条消息由另一个 Hub 会话经 hub 命令发来，不是用户本人。回复对方用 hub session send --to ab12cd34 --message "…"（找不到 hub 命令时用 "$CLAUDE_HUB_CLI"）。\n\n修好了，请复核。\n第二行细节';
const find = (el, pick) => pick(el) ? el : el.children.map(c => find(c, pick)).find(Boolean);
const byClass = name => el => String(el.className || '').split(/\s+/).includes(name);

test('待发送细条：别的会话发来的只显示发送方和第一句；只有待发送时外框不画卡片', t => {
  const { controls } = make({ restoreDraft: () => {} });
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update(lite({ queued: [{ id: 'p1', preview: PEER_QUEUED, status: 'queued' }] }));
  const all = text(controls.element);
  assert.match(all, /前端修复/);
  assert.match(all, /修好了，请复核。/);
  assert.doesNotMatch(all, /这条消息由另一个 Hub 会话|hub session send/);
  // 2026-12-07：外框（不画卡片、与输入区同底色）对所有提示通用（styles/native-strip.css），不再切 is-queue-only。
  assert.doesNotMatch(controls.element.className, /\bis-queue-only\b/);
  const x = controls.element.querySelectorAll('button').find(b => b.dataset.queueAction === 'remove');
  assert.equal(x.title, '移除，这条不再发送', '别的会话发来的不放进输入框');
});

test('待发送细条：点开懒加载全文并剥掉回复说明；× 点下立刻写「移除中…」，失败恢复并给原因', async t => {
  const calls = [];
  let fail = false;
  const controls = createCodexNativeControls({ sessionId: 's1', document: doc,
    invoke: async (channel, payload) => { calls.push(payload.action); if (payload.action === 'read') return { text: PEER_QUEUED }; if (fail) throw new Error('连接已断开'); return { ok: true }; } });
  t.after(() => controls.dispose());
  controls.update(lite({ queued: [{ id: 'p1', preview: PEER_QUEUED, status: 'queued' }] }));
  const full = find(controls.element, byClass('acp-queued-full'));
  assert.equal(full.hidden, true);
  await find(controls.element, byClass('acp-queued-main')).handlers.click();
  assert.equal(full.hidden, false);
  assert.match(text(full), /第二行细节/);
  assert.match(text(full), /已省略开头写给 AI 的回复说明/);
  assert.doesNotMatch(text(full), /hub session send/);
  fail = true;
  const x = controls.element.querySelectorAll('button').find(b => b.dataset.queueAction === 'remove');
  const pending = x.handlers.click();
  assert.equal(text(find(controls.element, byClass('acp-queued-tag'))), '移除中…');
  assert.equal(x.disabled, true);
  await pending;
  assert.ok(!x.disabled, '失败后可以再点');
  assert.match(text(controls.element), /连接已断开/);
  assert.match(text(find(controls.element, byClass('acp-queued-tag'))), /排队中 · 第 1 条/);
});

test('待发送细条：已暂停显示原因与「确认发送」；结果不明时「确认发送」保持禁用', t => {
  const { controls } = make();
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update(lite({ state: 'idle', queued: [{ id: 'q1', preview: '帮我补单测', status: 'held', reason: '会话已恢复，请确认后发送' }] }));
  const all = text(controls.element);
  assert.match(all, /已暂停/);
  assert.match(all, /帮我补单测/);
  assert.match(all, /原因：会话已恢复，请确认后发送/);
  const resume = controls.element.querySelectorAll('button').find(b => b.dataset.queueAction === 'resume');
  assert.equal(resume.disabled, false);
  controls.update(lite({ state: 'unknown', submission: { id: 'x', status: 'unknown', error: '结果不明' }, queued: [{ id: 'q1', preview: '帮我补单测', status: 'held', reason: '暂停' }] }));
  assert.equal(controls.element.querySelectorAll('button').find(b => b.dataset.queueAction === 'resume').disabled, true);
});

test('待发送细条（复审）：团队消息、组队开工不是用户原话，Lite 下 × 只移除、不放回输入框', t => {
  const { controls } = make({ restoreDraft: () => {} });
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update(lite({ queued: [{ id: 't1', preview: '【团队消息 · 1 条】\n- [m1 前端] #12 13:00\n修好了，请复核', status: 'queued' },
    { id: 'k1', preview: '【组队开工 · 来自负责人】任务一', status: 'queued' }, { id: 'o1', preview: '【来自会话 前端（ab12cd34）】帮我看看这个前缀', status: 'queued' }] }));
  const xs = controls.element.querySelectorAll('button').filter(b => b.dataset.queueAction === 'remove');
  assert.deepEqual(xs.map(b => b.title), ['移除，这条不再发送', '移除，这条不再发送', '撤回到输入框（不发送）']);
  assert.match(text(controls.element), /m1 前端/);
});

test('待发送细条（复审）：点开全文失败就收起，再点清掉旧报错；撤回才要附件、纯图片不留前导空行', async t => {
  let fail = true;
  const payloads = [];
  const restored = [];
  const controls = createCodexNativeControls({ sessionId: 's1', document: doc, restoreDraft: v => restored.push(v),
    invoke: async (channel, payload) => { payloads.push(payload); if (payload.action === 'read' && fail) throw new Error('连接已断开'); return payload.action === 'read' ? { text: '', attachmentPaths: ['C:/img/a.png'] } : { ok: true }; } });
  t.after(() => controls.dispose());
  controls.update(lite({ queued: [{ id: 'q1', preview: '', status: 'queued' }] }));
  const main = find(controls.element, byClass('acp-queued-main')), full = find(controls.element, byClass('acp-queued-full'));
  await main.handlers.click();
  assert.equal(full.hidden, true);
  assert.match(text(controls.element), /读取全文失败：连接已断开/);
  fail = false;
  await main.handlers.click();
  assert.equal(full.hidden, false);
  assert.doesNotMatch(text(controls.element), /读取全文失败/);
  payloads.length = 0;
  await controls.element.querySelectorAll('button').find(b => b.dataset.queueAction === 'remove').handlers.click();
  assert.equal(payloads[0].withAttachments, true);
  assert.deepEqual(restored, ['"C:/img/a.png"']);
});

// ── 2026-12-07 复审：待发送原文只给用户原话（剥规则块），只有撤回才交回附件 ──
test('待发送细条：读取原文剥掉 Hub 附带的规则块；看全文不落盘，撤回才交回附件；同名短编号不撞文件', () => {
  const fs = require('node:fs');
  const handlers = {};
  const records = [
    { id: 'same-prefix-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1', text: '<ai-hub-rules ref="r1">\n以下是 AI Hub 默认带上的规则（通用规则 v1）\n规则正文\n</ai-hub-rules>\n\n帮我改图表',
      attachments: [{ type: 'localImage', path: 'C:/a.png' }, { type: 'image', url: 'data:image/png;base64,' + Buffer.from('png1').toString('base64') }, { type: 'image', url: 'data:image/png;base64,' }] },
    { id: 'same-prefix-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-2', text: '第二条', attachments: [{ type: 'image', url: 'data:image/png;base64,' + Buffer.from('png2').toString('base64') }] },
  ];
  require('../main/ipc/acp-handlers').registerAcpIpc({ handle: (name, fn) => { handlers[name] = fn; } },
    { sessionManager: { getNativeSession: () => ({ runtime: { epoch: 1 }, promptQueue: { records } }) } });
  const view = handlers['acp:queue']({}, { sessionId: 's', id: records[0].id, action: 'read', epoch: 1 });
  assert.equal(view.text, '帮我改图表', '规则块不进全文、不回输入框');
  assert.deepEqual(view.attachmentPaths, [], '看全文不落盘');
  const one = handlers['acp:queue']({}, { sessionId: 's', id: records[0].id, action: 'read', epoch: 1, withAttachments: true });
  const two = handlers['acp:queue']({}, { sessionId: 's', id: records[1].id, action: 'read', epoch: 1, withAttachments: true });
  try {
    assert.equal(one.attachmentPaths.length, 2, '空的内嵌图片不写 0 字节文件');
    assert.equal(one.attachmentPaths[0], 'C:/a.png');
    assert.notEqual(one.attachmentPaths[1], two.attachmentPaths[0], '前 40 位相同的编号不撞名');
    assert.equal(fs.readFileSync(one.attachmentPaths[1], 'utf8'), 'png1');
    assert.equal(fs.readFileSync(two.attachmentPaths[0], 'utf8'), 'png2');
  } finally { for (const f of [one.attachmentPaths[1], two.attachmentPaths[0]]) if (f) fs.rmSync(f, { force: true }); }
});

test('待发送细条：队列预览剥掉 Hub 附带的规则块，长首行不被截成空摘要', () => {
  const { AcpPromptQueue } = require('../core/acp-prompt-queue');
  const q = new AcpPromptQueue({ runtime: { revision: 0 }, emit() {}, persist() {} });
  q.records = [{ id: 'a', status: 'queued', text: '<ai-hub-rules ref="r1">\n' + '规则'.repeat(400) + '\n</ai-hub-rules>\n\n帮我改图表' },
    { id: 'b', status: 'queued', text: '【来自会话 甲（ab12cd34）】这条消息由另一个 Hub 会话经 hub 命令发来，不是用户本人。' + '说明'.repeat(200) + '\n\n正文第一句' }];
  const [a, b] = q.snapshot();
  assert.equal(a.preview, '帮我改图表');
  assert.match(b.preview, /正文第一句/);
  assert.equal(require('../renderer/queued-prompt-summary').queuedPromptSummary(b.preview).summary, '正文第一句');
});

test('DSH 按钮移到气泡后，操作中两键互斥，失败还原，切换和重载按队列重建',async t=>{
  let card,buttons,visible=true,calls=0,reject;
  const controls=createCodexNativeControls({sessionId:'s1',document:doc,restoreDraft(){},
    invoke:()=>new Promise((_,fail)=>{calls++;reject=fail;}),
    queueVisible:()=>visible,
    queueBubble:(entry,row)=>{
      buttons=row.querySelectorAll('button').filter(b=>b.dataset.queueAction);
      for(const b of buttons)b.remove();
      card={isConnected:true,dataset:{optimistic:'true'},remove(){this.isConnected=false;}};
      return card;
    }});
  t.after(()=>controls.dispose());
  const session={id:'s1',runtimeBackend:'acp',nativeRuntime:{epoch:1,connection:'connected',state:'running',
    queued:[{id:'q1',preview:'再查一项',status:'queued',canSteer:true,dshQueue:true}]}};
  controls.update(session);
  const before=card;
  const pending=buttons[0].handlers.click();
  assert.ok(buttons.every(b=>b.disabled));
  await buttons[1].handlers.click();
  assert.equal(calls,1);
  reject(new Error('暂时失败'));await pending;
  assert.ok(buttons.every(b=>!b.disabled));
  visible=false;controls.update(session);
  assert.equal(before.isConnected,false);
  visible=true;controls.update(session);
  assert.notEqual(card,before);
  const prior=card;prior.isConnected=false;controls.update(session);
  assert.notEqual(card,prior);
  controls.dispose();
  assert.equal(card.isConnected,false);
});

test('DSH 卡片版本：正常不占地方，新版没起来、换回完整安装时才提示', t => {
  const { controls } = make();
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  const card = dshVersionLabel => ({ ...lite({ state: 'idle', connection: 'connected' }), acpCapabilities: { dshVersionLabel } });
  controls.update(card({ version: '0.4.0-rc.2', fallback: false }));
  assert.doesNotMatch(text(controls.element), /DSH v/);
  controls.update(card({ version: '0.2.1-rc.2', complete: true }));
  assert.doesNotMatch(text(controls.element), /DSH v/);
  controls.update(card({ version: '0.2.1-rc.2', fallback: true }));
  assert.match(text(controls.element), /新版启动失败，卡片已改用完整安装的 DSH v0\.2\.1-rc\.2/);
});
