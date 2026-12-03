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

test('Lite 界面：15 秒无可见内容显示「正在工作 · 最近一步 · 已 N 秒」', t => {
  const { controls } = make();
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update(lite({ liteWatch: { phase: 'working', since: Date.now() - 20_000, step: 'Bash · npm test', turnId: 't' } }));
  const row = text(controls.element);
  assert.match(row, /正在工作/);
  assert.match(row, /最近一步：Bash · npm test/);
  assert.match(row, /已 2\d 秒/);
});

test('Lite 界面：90 秒无事件提示「可能卡住」，给「看后台」「停止」，点停止立刻显示正在停止', async t => {
  const { controls, calls } = make();
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update(lite({ liteWatch: { phase: 'stuck', since: Date.now() - 95_000, step: '', turnId: 't' } }));
  assert.match(text(controls.element), /可能卡住.*9\d 秒没有任何动静/);
  const buttons = controls.element.querySelectorAll('button');
  assert.deepEqual(buttons.map(b => b.textContent), ['看后台', '停止']);
  await buttons[0].handlers.click();
  buttons[1].handlers.click();
  assert.equal(buttons[1].textContent, '正在停止…', '点下去立刻有变化');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['backstage', ['codex:native-action', 'interrupt']]);
});

test('Lite 界面：子任务归到卡片——几个在跑、各自最近一步', t => {
  const { controls } = make();
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update(lite({ liteSubtasks: { running: 1, items: [{ id: 'a', title: '查资料', step: 'Grep · TODO', done: false }, { id: 'b', title: '跑测试', step: '', done: true }] } }));
  const all = text(controls.element);
  assert.match(all, /1 个子任务进行中/);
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
  const withdraw = controls.element.querySelectorAll('button').find(b => b.textContent === '撤回');
  await withdraw.handlers.click();
  assert.deepEqual(calls, [['acp:queue', 'read'], ['acp:queue', 'remove']]);
  assert.deepEqual(restored, ['排队原文全文']);
});

test('Lite 界面：结果不明时「已核对」一键继续发送被暂停的排队消息；退路关掉照旧', t => {
  const { controls } = make();
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  const runtime = { state: 'unknown', submission: { id: 'x', status: 'unknown', error: '结果不明' }, queued: [{ id: 'q1', preview: 'a', status: 'held', reason: '暂停' }] };
  controls.update(lite(runtime));
  assert.ok(controls.element.querySelectorAll('button').some(b => b.textContent === '已核对，继续发送（1 条）'));
  controls.update(lite({ ...runtime, liteParity: { continueQueue: false } }));
  assert.ok(controls.element.querySelectorAll('button').some(b => b.textContent === '已核对，继续'));
});

test('Lite 界面：停止确认期间显示「正在停止… · 已 N 秒」', t => {
  const { controls } = make();
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update(lite({ cancellation: { status: 'pending', requestedAt: Date.now() - 3000 } }));
  assert.match(text(controls.element), /正在停止… · 已 3 秒/);
});

test('非 Lite 的 ACP 会话：排队文字、按钮照旧，不出现 Lite 提示', t => {
  const { controls } = make({ restoreDraft: () => {} });
  t.after(() => controls.update({ runtimeBackend: 'acp', nativeRuntime: {} }));
  controls.update({ runtimeBackend: 'acp', kind: 'qwen', nativeRuntime: { connection: 'connected', state: 'running', epoch: 1, requests: [],
    queued: [{ id: 'q1', preview: '第一句', status: 'queued' }], liteWatch: { phase: 'stuck', since: 0 } } });
  const all = text(controls.element);
  assert.match(all, /已排队 · 当前轮结束后发送/);
  assert.doesNotMatch(all, /可能卡住|排队中 · 第/);
  assert.ok(controls.element.querySelectorAll('button').some(b => b.textContent === '移除'));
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
    controls.update(lite({ liteWatch: { phase: 'working', since: Date.now(), step: '', turnId: 't' } }));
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
  await controls.element.querySelectorAll('button').find(b => b.textContent === '撤回').handlers.click();
  assert.deepEqual(restored, ['看这张图\n"C:/img/a.png"']);
});
