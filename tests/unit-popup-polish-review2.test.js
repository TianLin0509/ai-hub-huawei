'use strict';
// 2026-12-07 第 2 轮复审修正（公司版，卡片 / 浮层 / 准备页一侧）：
// 收起不作答且保留已填内容、英文界面下 ESC 仍能收起、选线程卡 ESC、结果不明收起后能展开并核对、
// 右下角避让按分屏右侧输入栏且 top<=0 夹到上限、准备页焦点在 body 时 ESC 能关、跳过项不算完成、
// 计划模式退出后再进重新出现、MCP 三种画不了的 schema 退回 JSON、会话互发摘要原话不翻。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

// ---- 带 closest / querySelector（按 class）的最小假 DOM
class El {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.tag = tag; this.children = []; this.handlers = {}; this.dataset = {}; this.attrs = {}; this._text = ''; this.className = ''; this.hidden = false; this.disabled = false; this.style = {};
    this.classList = { toggle: () => {}, contains: c => this.classes().includes(c), add: c => { if (!this.classes().includes(c)) this.className += ' ' + c; } }; }
  classes() { return String(this.className || '').split(/\s+/).filter(Boolean); }
  setAttribute(k, v) { this.attrs[k] = v; }
  append(...cs) { for (let c of cs) { if (typeof c === 'string') { const t = new El('#text'); t._text = c; c = t; } if (c.parent) c.parent.children.splice(c.parent.children.indexOf(c), 1); c.parent = this; this.children.push(c); } }
  prepend(c) { c.parent = this; this.children.unshift(c); }
  insertBefore(child, next) { if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1); child.parent = this; const i = this.children.indexOf(next); this.children.splice(i < 0 ? this.children.length : i, 0, child); }
  addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); }
  fire(type, ev = {}) { for (const fn of this.handlers[type] || []) fn({ target: this, preventDefault() {}, stopPropagation() {}, ...ev }); }
  click() { this.fire('click'); }
  matches(sel) { const attr = /^\[data-fr="([^"]+)"\]$/.exec(sel.trim()); if (attr) return this.dataset.fr === attr[1]; return sel.split(',').map(s => s.trim()).some(s => s.startsWith('.') ? s.slice(1).split('.').every(c => this.classes().includes(c)) : this.tag === s || (s === 'button.is-quiet' && this.tag === 'button' && this.classes().includes('is-quiet'))); }
  closest(sel) { let n = this; while (n) { if (n.matches && n.matches(sel)) return n; n = n.parent; } return null; }
  get all() { return this.children.flatMap(c => [c, ...c.all]); }
  querySelectorAll(sel) { return this.all.filter(e => e.matches(sel)); }
  querySelector(sel) {
    const scoped = sel.startsWith(':scope > ');
    if (scoped) { const s = sel.slice(9); return this.children.find(c => c.matches(s)) || null; }
    if (sel.includes(' ')) { const [a, ...rest] = sel.split(' '); for (const p of this.querySelectorAll(a)) { const hit = p.querySelector(rest.join(' ')); if (hit) return hit; } return null; }
    return this.all.find(e => e.matches(sel)) || null;
  }
  get childElementCount() { return this.children.length; }
  get lastElementChild() { return this.children.at(-1); }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  get isConnected() { return true; }
}
const doc = { createElement: tag => new El(tag), activeElement: null };
const esc = (el) => el.closest('.codex-native-controls').fire('keydown', { key: 'Escape', target: el });
const { createCodexNativeControls } = require('../renderer/codex-native-controls');
const question = { id: 'q', method: 'item/tool/requestUserInput', params: { questions: [{ id: 'a', question: '报告用中文还是英文？' }] } };

test('决策卡「收起」/ESC：只收成一行「等你处理」，不替用户作答，展开后已填内容还在；英文界面（按钮文字被翻译）ESC 仍有效', () => {
  const calls = [];
  const controls = createCodexNativeControls({ sessionId: 's', document: doc, invoke: async (c, p) => { calls.push(p); return { ok: true }; } });
  const session = { runtimeBackend: 'codex-app-server', nativeRuntime: { connection: 'connected', state: 'waiting', epoch: 1, requests: [question] } };
  controls.update(session);
  const form = controls.element.children.find(c => c.tag === 'form');
  const input = form.querySelector('textarea'); input.value = '先写一半';
  const fold = form.querySelector(':scope > .native-card-fold');
  assert.ok(fold, '没有「取消」的提问卡也有「收起」');
  fold.textContent = 'Fold'; // 英文界面：按钮文字被翻译，ESC 按 class 找
  esc(input);
  assert.deepEqual(calls, [], '没有替用户作答 / 取消');
  assert.match(controls.element.textContent, /等你处理.*Codex 需要你的回答/);
  assert.ok(!controls.element.children.includes(form), '卡片收起');
  controls.element.querySelector('.native-strip-expand').click();
  assert.ok(controls.element.children.includes(form), '展开回来');
  assert.equal(form.querySelector('textarea').value, '先写一半', '已填内容保留');
  // 授权卡（只有允许 / 拒绝）同样能收起
  const approval = createCodexNativeControls({ sessionId: 's2', document: doc, invoke: async (c, p) => { calls.push(p); return { ok: true }; } });
  approval.update({ runtimeBackend: 'codex-app-server', nativeRuntime: { connection: 'connected', state: 'waiting', epoch: 1, requests: [{ id: 'r', method: 'item/commandExecution/requestApproval', params: { command: ['npm', 'test'] } }] } });
  esc(approval.element.children.find(c => c.tag === 'form').querySelector('button'));
  assert.deepEqual(calls, []);
  assert.match(approval.element.textContent, /等你处理/);
});

test('提交中「收起」不被置灰', async () => {
  let resolve;
  const controls = createCodexNativeControls({ sessionId: 's', document: doc, invoke: () => new Promise(r => { resolve = r; }) });
  controls.update({ runtimeBackend: 'codex-app-server', nativeRuntime: { connection: 'connected', state: 'waiting', epoch: 1, requests: [{ id: 'r', method: 'item/commandExecution/requestApproval', params: {} }] } });
  const form = controls.element.children.find(c => c.tag === 'form');
  form.querySelectorAll('button').find(b => b.textContent === '允许本次').click();
  assert.equal(form.querySelector(':scope > .native-card-fold').disabled, false);
  resolve({ ok: true });
});

test('选线程卡：ESC 收起成一行，点「展开」回来', () => {
  const controls = createCodexNativeControls({ sessionId: 's', document: doc, invoke: async () => ({ ok: true }) });
  controls.update({ runtimeBackend: 'codex-app-server', nativeThreadChoices: [{ id: 't1', name: '旧线程' }], nativeRuntime: { connection: 'connected', state: 'idle', epoch: 1, requests: [] } });
  const thread = controls.element.querySelector('.codex-native-thread');
  esc(thread);
  assert.match(controls.element.textContent, /等你处理.*选择要恢复的 Codex 会话（1 个）/);
  controls.element.querySelector('.native-strip-expand').click();
  assert.ok(controls.element.querySelector('.codex-native-thread'));
});

test('待核对：× 与 ESC 只收起警告，打开核对记录后能点「已核对，继续」', async () => {
  const calls = [];
  const reviewToggle = doc.createElement('button');
  const controls = createCodexNativeControls({ sessionId: 's', document: doc, reviewToggle, openBackstage: async () => {}, invoke: async (c, p) => { calls.push([p.action, p.submissionId]); return { ok: true }; } });
  controls.update({ runtimeBackend: 'acp', codeagentRunMode: 'serve', nativeRuntime: { connection: 'connected', state: 'completed', epoch: 1, requests: [],
    submission: { id: 'u1', status: 'unknown', error: '结果不明' }, queued: [{ id: 'q1', status: 'held', preview: '下一句' }] } });
  const strip = controls.element.querySelector('.native-strip');
  assert.ok(strip.querySelector('.native-strip-x'));
  esc(strip.querySelector('.native-strip-x'));
  assert.equal(controls.element.querySelector('.lite-unknown'), null);
  assert.equal(reviewToggle.hidden, false);
  assert.equal(reviewToggle.textContent, '核对记录（1 条）');
  assert.deepEqual(calls, [], '收起不确认、不重发，也不放行暂停的消息');
  reviewToggle.click();
  assert.equal(reviewToggle.attrs['aria-expanded'], 'true');
  const review = controls.element.querySelectorAll('button').find(b => /^已核对，继续/.test(b.textContent));
  assert.ok(review, '展开后「已核对，继续」还在');
  await review.click();
  assert.deepEqual(calls, [['review-submission', 'u1']]);
});

test('计划模式：× 后退出计划模式再进入，细条和「切回默认模式」照常出现（Codex 与 Claude）', () => {
  const controls = createCodexNativeControls({ sessionId: 's', document: doc, invoke: async () => ({ ok: true }) });
  const plan = mode => ({ runtimeBackend: 'codex-app-server', nativeRuntime: { connection: 'connected', state: 'idle', epoch: 1, requests: [], collaborationMode: mode } });
  controls.update(plan('plan'));
  controls.element.querySelector('.native-strip-x').click();
  assert.equal(controls.element.hidden, true);
  controls.update(plan('default'));
  controls.update(plan('plan'));
  assert.match(controls.element.textContent, /计划模式.*切回默认模式/);
  const src = read('renderer/claude-native-controls.js');
  assert.match(src, /if \(runtime\.permissionMode !== 'plan'\) modeClosed = false;/);
});

test('MCP 填表：spec.anyOf、多选配 items.oneOf、选项为空或不带 const 都退回 JSON 文本框', () => {
  const { isFormSchema } = require('../core/acp-elicitation');
  const one = spec => ({ type: 'object', properties: { x: spec } });
  for (const spec of [{ anyOf: [{ type: 'object' }, { type: 'null' }] }, { anyOf: [{ const: 1 }] }, { type: 'array', items: { oneOf: [{ const: 'a' }] } },
    { oneOf: [] }, { oneOf: [{ type: 'string' }, { type: 'number' }] }, { type: 'array', items: { anyOf: [] } }, { type: ['string', 'null'] }])
    assert.equal(isFormSchema(one(spec)), false, JSON.stringify(spec));
  for (const spec of [{ oneOf: [{ const: 'a', title: 'A' }] }, { type: 'array', items: { anyOf: [{ const: 'a' }] } }, { type: 'string', enum: ['a'] }, { type: 'integer' }])
    assert.equal(isFormSchema(one(spec)), true, JSON.stringify(spec));
  const controls = createCodexNativeControls({ sessionId: 's', document: doc, invoke: async () => ({ ok: true }) });
  controls.update({ runtimeBackend: 'codex-app-server', nativeRuntime: { connection: 'connected', state: 'waiting', epoch: 1, requests: [{ id: 'm', method: 'mcpServer/elicitation/request',
    params: { requestedSchema: one({ anyOf: [{ type: 'object' }, { type: 'null' }] }) } }] } });
  assert.ok(controls.element.querySelectorAll('textarea').some(t => t.attrs['aria-label'] === 'MCP 回答 JSON'));
});

test('右下角避让：分屏时按落在右下角那一侧的输入栏算；提示带顶到上沿（top<=0）夹到上限，不归零', () => {
  const src = read('renderer/renderer.js');
  const start = src.indexOf('const HUB_LIFT_DEFAULT'), end = src.indexOf('window.__syncHubInputLift');
  const props = {};
  const make = (r, parts = []) => ({ parts, getClientRects: () => [1], getBoundingClientRect: () => ({ width: r.right - r.left, right: r.right, left: r.left, top: r.top, height: r.h }) });
  const ctx = { document: { documentElement: { style: { setProperty: (k, v) => { props[k] = v; } } }, querySelectorAll: () => ctx.bars },
    window: { innerHeight: 800, innerWidth: 1440 }, getComputedStyle: () => ({ display: 'block', visibility: 'visible' }), floatingBarChromeParts: b => b.parts, bars: [] };
  vm.runInNewContext(src.slice(start, end) + ';this.sync=syncHubInputLift;', ctx);
  const left = make({ left: 300, right: 860, top: 700, h: 100 }), right = make({ left: 870, right: 1430, top: 700, h: 100 }, [make({ left: 870, right: 1430, top: 500, h: 200 })]);
  ctx.bars = [left, right]; ctx.sync();
  assert.equal(props['--hub-input-lift'], '310px', '取右栏（800 - 500 + 10），左栏不算');
  ctx.bars = [make({ left: 870, right: 1430, top: 700, h: 100 }, [make({ left: 870, right: 1430, top: -20, h: 720 })])]; ctx.sync();
  assert.equal(props['--hub-input-lift'], '600px', 'top<=0 夹到上限 800 - 200');
  ctx.bars = [left]; ctx.sync();
  assert.match(props['--hub-input-lift'], /calc\(/, '右下角没有输入栏：回默认');
  const group = make({ left: 388, right: 1416, top: 676, h: 158 });
  group.classList = { contains: k => k === 'mr-group-composer' };
  ctx.window.innerHeight = 900;
  ctx.document.getElementById = id => id === 'mr-input-row' ? group : null;
  ctx.sync();
  assert.equal(props['--hub-input-lift'], '234px', '开群后避开群聊输入区及按钮');
  const expand = make({ left: 1324, right: 1416, top: 811, h: 30 });
  group.getBoundingClientRect = () => ({ right: 1416, top: 850, width: 1028, height: 0 });
  group.querySelector = selector => selector.includes('.composer-expand') ? expand : null;
  ctx.sync();
  assert.equal(props['--hub-input-lift'], '99px', '输入框收起后按可见展开键计算，900 - 811 + 10');
  expand.getClientRects = () => [];
  ctx.sync();
  assert.match(props['--hub-input-lift'], /calc\(/, '无可见展开键不多留空白');
  group.getClientRects = () => [];
  ctx.sync();
  assert.match(props['--hub-input-lift'], /calc\(/, '关掉群聊立即归位');
});

test('首启准备页：焦点在 body（没点过页内任何东西）按 ESC 也能进入主界面；全跳过时不写「全部就绪」', async () => {
  const src = read('renderer/first-run-prep.js');
  const docListeners = [];
  const all = [];
  const mk = tag => { const e = new El(tag); all.push(e); Object.defineProperty(e, 'innerHTML', { set() {
    for (const cls of ['fr-card', 'fr-bar', 'fr-list', 'fr-foot', 'fr-sum', 'fr-go', 'fr-hint']) { const c = new El('div'); c.className = cls; e.append(c); }
    const h3 = new El('h3'); e.append(h3); const i = new El('i'); e.querySelector('.fr-bar').append(i); } }); return e; };
  const body = new El('body');
  const document = { readyState: 'complete', body, head: new El('head'), createElement: mk, getElementById: () => null,
    addEventListener: (type, fn, cap) => docListeners.push({ type, fn, cap }), removeEventListener: (type, fn) => { const i = docListeners.findIndex(l => l.fn === fn); if (i >= 0) docListeners.splice(i, 1); } };
  const handlers = {};
  const ipcRenderer = { on: (ch, fn) => { handlers[ch] = fn; }, invoke: async ch => ch === 'first-run:state' ? { mode: 'full', layout: [{ name: '工具', rows: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }] } : {} };
  const win = { addEventListener() {} };
  const sandbox = { require: m => (m === 'electron' ? { ipcRenderer } : require(path.join(ROOT, 'renderer', m))), document, window: win, setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {}, localStorage: { getItem() {}, setItem() {} }, Date, console };
  sandbox.window = win;
  vm.runInNewContext(src, sandbox);
  await new Promise(r => setImmediate(r));
  const root = body.children.find(c => c.dataset && c.id === undefined ? c.className === 'fr-mask' : c.className === 'fr-mask');
  assert.ok(root, '准备页挂上了');
  // 两项都红，然后都点「跳过」
  for (const id of ['a', 'b']) handlers['first-run:event'](null, { type: 'row', row: { id, status: 'bad', detail: '没找到', fixes: [] } });
  handlers['first-run:event'](null, { type: 'done', problems: ['a', 'b'], held: [] });
  for (const skip of root.querySelectorAll('.fr-skip')) skip.onclick();
  const sum = root.querySelector('.fr-sum').textContent;
  assert.doesNotMatch(sum, /全部就绪/);
  assert.match(sum, /跳过了 2 项/);
  const key = docListeners.find(l => l.type === 'keydown');
  assert.ok(key, '挂了 document 级 ESC');
  key.fn({ key: 'Escape', stopPropagation() {} });
  assert.ok(!body.children.includes(root), 'ESC 关掉准备页');
  assert.equal(docListeners.filter(l => l.type === 'keydown').length, 0, '关掉后移除监听');
});

test('会话互发摘要：发送方和首句原话包进 data-i18n-skip（英文模式不翻）', () => {
  const src = read('renderer/turn-card-renderer.js');
  assert.match(src, /<span data-i18n-skip>\$\{escapeHtml\(peerFold\.from\)\}<\/span>/);
  assert.match(src, /<span data-i18n-skip>\$\{escapeHtml\(peerFold\.summary\)\}<\/span>/);
});
