'use strict';
// 2026-12-07 复审修正（公司版）：报错 × 只隐藏一次、MCP 填表回车不刷新且字段不支持时退回 JSON、折叠时提示仍可见、
// 右下角避让有上限并在没有输入栏时归位、唤醒走秒文字不变不重画、重启恢复的「打开」与不可恢复会话、「没确认收到」卡的 ×。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.handlers = {}; this.dataset = {}; this.attrs = {}; this._text = ''; this.className = ''; this.classList = { toggle() {}, contains: () => false }; }
  setAttribute(k, v) { this.attrs[k] = v; }
  append(...children) { for (let c of children) { if (typeof c === 'string') { const t = new Element('#text'); t._text = c; c = t; } c.parent = this; this.children.push(c); } }
  prepend(c) { c.parent = this; this.children.unshift(c); }
  insertBefore(child, next) { if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1); child.parent = this; const i = this.children.indexOf(next); this.children.splice(i < 0 ? this.children.length : i, 0, child); }
  addEventListener(type, fn) { this.handlers[type] = fn; }
  querySelectorAll(selector) { const out = []; const want = selector.split(',').map(s => s.trim()); const walk = el => { for (const c of el.children) { if (want.includes(c.tag)) out.push(c); walk(c); } }; walk(this); return out; }
  get childElementCount() { return this.children.length; }
  get lastElementChild() { return this.children.at(-1); }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
}
const doc = { createElement: tag => new Element(tag), activeElement: null };
const deep = el => [el, ...(el.children || []).flatMap(deep)];
const { createCodexNativeControls } = require('../renderer/codex-native-controls');

test('报错细条的 × 只隐藏这一次：同一面板里换一次提交（epoch++ / 新回合）同一句报错重新出现；「不再提示」才永久', () => {
  const controls = createCodexNativeControls({ sessionId: 's1', document: doc, invoke: async () => ({ ok: true }) });
  const session = { runtimeBackend: 'acp', nativeActionError: 'session busy', nativeRuntime: { connection: 'connected', state: 'failed', epoch: 1, turnId: 't1', requests: [] } };
  controls.update(session);
  assert.match(controls.element.textContent, /出错了.*session busy/);
  const x = deep(controls.element).find(e => e.tag === 'button' && e.textContent === '×');
  x.handlers.click();
  assert.equal(controls.element.hidden, true, '× 之后这一次不再显示');
  controls.update(session);
  assert.equal(controls.element.hidden, true, '同一次提交重画仍然隐藏');
  session.nativeRuntime = { ...session.nativeRuntime, epoch: 2, turnId: 't2' };
  controls.update(session);
  assert.match(controls.element.textContent, /session busy/, '下一次同文案出错照样显示（不按文案在面板里永久屏蔽）');
});

test('MCP 填表：外层表单拦下回车提交（不整页刷新），「确认」是提交按钮；字段不支持时退回 JSON 文本框', async () => {
  const calls = [];
  const controls = createCodexNativeControls({ sessionId: 's1', document: doc, invoke: async (channel, payload) => { calls.push(payload); return { ok: true }; } });
  const request = (schema, id) => ({ id, method: 'mcpServer/elicitation/request', params: { serverName: 'demo', message: '填端口', requestedSchema: schema } });
  controls.update({ runtimeBackend: 'codex-app-server', nativeRuntime: { connection: 'connected', state: 'waiting', epoch: 1, requests: [request({ type: 'object', properties: { port: { type: 'integer' } } }, 'r1')] } });
  const form = controls.element.children.find(c => c.tag === 'form');
  assert.equal(typeof form.handlers.submit, 'function', '注册了 submit');
  let prevented = false;
  const input = deep(form).find(e => e.tag === 'input');
  input.value = '8080';
  await form.handlers.submit({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true, '回车隐式提交被拦下，不会整页刷新');
  assert.deepEqual(calls[0].result, { action: 'accept', content: { port: 8080 } });
  const confirm = deep(form).find(e => e.tag === 'button' && e.textContent === '确认');
  assert.equal(confirm.type, 'submit');
  // 嵌套对象：逐项表单画不出也校验不了 → JSON 文本框
  const nested = createCodexNativeControls({ sessionId: 's2', document: doc, invoke: async () => ({ ok: true }) });
  nested.update({ runtimeBackend: 'codex-app-server', nativeRuntime: { connection: 'connected', state: 'waiting', epoch: 1, requests: [request({ type: 'object', properties: { opts: { type: 'object', properties: {} } } }, 'r2')] } });
  const nestedForm = nested.element.children.find(c => c.tag === 'form');
  assert.ok(deep(nestedForm).some(e => e.tag === 'textarea' && e.attrs['aria-label'] === 'MCP 回答 JSON'), '退回 JSON 文本框');
  const { isFormSchema } = require('../core/acp-elicitation');
  assert.equal(isFormSchema({ type: 'object', properties: { tags: { type: 'array', items: { type: 'string' } } } }), false, '没有候选的数组不走逐项表单');
  assert.equal(isFormSchema({ type: 'object', properties: { repo: { type: 'string', enum: ['a'] }, n: { type: 'number' }, ok: { type: 'boolean' } } }), true);
});

test('选线程卡用「收起」不用 ×：收起后留一行「展开」，点了回到卡片', () => {
  const controls = createCodexNativeControls({ sessionId: 's1', document: doc, invoke: async () => ({ ok: true }) });
  const session = { runtimeBackend: 'codex-app-server', nativeThreadChoices: [{ id: 't1', name: '旧线程', cwd: 'D:/w' }], nativeRuntime: { connection: 'connected', state: 'idle', epoch: 1, requests: [] } };
  controls.update(session);
  assert.ok(!deep(controls.element).some(e => e.tag === 'button' && e.textContent === '×'), '没有 ×');
  deep(controls.element).find(e => e.tag === 'button' && e.textContent === '收起').handlers.click();
  assert.match(controls.element.textContent, /等你处理.*选择要恢复的 Codex 会话（1 个）/);
  deep(controls.element).find(e => e.tag === 'button' && e.textContent === '展开').handlers.click();
  assert.ok(deep(controls.element).some(e => e.dataset.threadId === 't1'), '展开后能选');
});

test('折叠输入栏时：Lite 一行授权、选线程卡（含收起后的那一行）仍然看得见', () => {
  const css = read('renderer/styles/session-immersive.css');
  const rule = css.split('\n').find(line => line.includes('.composer-is-collapsed > :not(.composer-expand)'));
  for (const sel of ['form.codex-native-request[data-request-id]', 'form.native-quiet-request[data-request-id]', '[data-strip="threads-folded"]', '.codex-native-threads']) assert.ok(rule.includes(sel), sel);
});

test('右下角提示避让：没有看得见的输入栏时归位、折叠时按看得见的部分算、抬高有上限', () => {
  const src = read('renderer/renderer.js');
  const start = src.indexOf("const HUB_LIFT_DEFAULT"), end = src.indexOf('window.__syncHubInputLift');
  assert.ok(start > 0 && end > start);
  const props = {};
  const rect = (top, h, w = 800) => ({ top, height: h, width: w, right: 1400 });
  const make = (r, display = 'block') => ({ r, display, getClientRects: () => (display === 'none' ? [] : [1]), getBoundingClientRect: () => r });
  const ctx = { document: { documentElement: { style: { setProperty: (k, v) => { props[k] = v; } } }, querySelectorAll: () => ctx.bars },
    window: { innerHeight: 800, innerWidth: 1440 }, getComputedStyle: el => ({ display: el.display, visibility: 'visible' }), floatingBarChromeParts: bar => bar.parts || [], bars: [] };
  vm.runInNewContext(src.slice(start, end) + ';this.sync=syncHubInputLift;', ctx);
  ctx.bars = [];
  ctx.sync();
  assert.match(props['--hub-input-lift'], /calc\(var\(--hub-footer-height/, '没有输入栏（关会话、只读）就归位');
  const bar = make(rect(600, 200)); bar.parts = [make(rect(560, 40))];
  ctx.bars = [bar]; ctx.sync();
  assert.equal(props['--hub-input-lift'], '250px', '按提示带顶边：800 - 560 + 10');
  const tall = make(rect(600, 200)); tall.parts = [make(rect(40, 560))];
  ctx.bars = [tall]; ctx.sync();
  assert.equal(props['--hub-input-lift'], '600px', '上限：800 - 200');
  const collapsed = make(rect(780, 0)); collapsed.parts = [make(rect(700, 46))];
  ctx.bars = [collapsed]; ctx.sync();
  assert.equal(props['--hub-input-lift'], '110px', '折叠（高 0）按看得见的提示带算');
  assert.match(src, /preserved\.forEach\(el => terminalPanelEl\.appendChild\(el\)\);\r?\n  scheduleDetachedInputLift\(\);/, '清空面板后安排重算');
  assert.match(src, /bar\.parentNode\.removeChild\(bar\);\r?\n      scheduleDetachedInputLift\(\);/, '拆掉输入栏后安排重算');
  assert.match(read('renderer/styles/ui-polish.css'), /max-height:calc\(100vh - var\(--hub-input-lift, 46px\) - 64px\)/, '提示本身不越过窗口上沿');
});

test('同次切换不写入临时默认值，真正移除时在下一帧前按剩余输入栏归位', async () => {
  const src = read('renderer/renderer.js');
  const start = src.indexOf('const HUB_LIFT_DEFAULT'), end = src.indexOf('window.__syncHubInputLift');
  const writes = [];
  let reads = 0, bars = [];
  const make = (top, right = 1400) => ({ getClientRects: () => [1],
    getBoundingClientRect: () => ({ top, height: 800 - top, width: 620, right }) });
  const ctx = { document: { documentElement: { style: { setProperty: (_, value) => writes.push(value) } },
      querySelectorAll: () => { reads++; return bars; } },
    window: { innerHeight: 800, innerWidth: 1440 }, getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    queueMicrotask, floatingBarChromeParts: () => [] };
  vm.runInNewContext(src.slice(start, end) + ';this.sync=syncHubInputLift;this.clear=scheduleDetachedInputLift;', ctx);
  ctx.clear(); ctx.clear();
  assert.equal(reads, 0);
  bars = [make(610)];
  ctx.sync();
  assert.deepEqual(writes, ['200px'], '新输入栏的实测值立即生效');
  await Promise.resolve();
  assert.equal(reads, 1, '没有迟到的拆除回调覆盖新栏');
  ctx.clear(); ctx.clear();
  bars = [make(410, 700), make(550)];
  await Promise.resolve();
  assert.deepEqual(writes, ['200px', '260px'], '只量保留的右侧输入栏');
  bars = [];
  ctx.clear(); ctx.clear();
  await Promise.resolve();
  assert.equal(reads, 3, '每次实际拆除合并为一次测量');
  assert.match(writes.at(-1), /^calc\(var\(--hub-footer-height/, '没有输入栏时恢复默认');
});

test('唤醒失败后：计时停下；走秒时文字不变就不通知重画', () => {
  const { createWakeSurface } = require('../renderer/wake-surface');
  let t = 1000, ticks = 0, tickFn = null, changes = 0;
  const sessions = new Map([['s', { kind: 'claude', status: 'dormant' }]]);
  const document = { createElement: () => ({}), querySelectorAll: () => [], hidden: false };
  global.document = document;
  try {
    const ws = createWakeSurface({ document, getSession: id => sessions.get(id), getActiveSessionId: () => 's', onChange: () => { changes++; },
      now: () => t, setTimer: () => ({}), clearTimer: () => {}, setTick: fn => { ticks++; tickFn = fn; return 1; }, clearTick: () => { tickFn = null; }, fallbackMs: 5000 });
    ws.begin('s');
    assert.equal(ticks, 1, '进行中的唤醒走秒');
    const before = changes;
    t += 100; tickFn(); tickFn();
    assert.equal(changes, before, '同一秒内文字没变：不通知重画');
    t += 1500; tickFn();
    assert.equal(changes, before + 1, '整秒文字变了才通知');
    ws.fail('s', new Error('起不来'));
    assert.equal(tickFn, null, '失败后计时停下');
  } finally { delete global.document; }
});

test('重启恢复：「打开」对没加载进内存的会话也能用；不可恢复的会话不算要你看一眼', () => {
  const src = read('renderer/hub-restart-controller.js');
  assert.match(src, /const NEEDS_LOOK = \['error', 'uncertain', 'waiting', 'failed'\];/);
  assert.match(src, /await openSession\(item\.id\)/);
  assert.match(read('renderer/renderer.js'), /openSession:id => openSessionById\(id\),/);
});

test('「没确认收到」卡有 ×：只在本窗口收起待处理记录，不改判定、不重发', () => {
  const src = read('renderer/channel-ui.js');
  const dismiss = src.slice(src.indexOf('const hiddenCards'), src.indexOf('const title = doc.createElement'));
  assert.match(dismiss, /if \(!card\.done\)[\s\S]*close\.textContent = '×'[\s\S]*card\.kind === 'uncertain-send'/);
  assert.match(dismiss, /close\.addEventListener\('click'[\s\S]*foldDecisions\(sessionId\);/);
  assert.match(dismiss, /for \(const card of cards\) hiddenCards\.add\(hiddenKey\(sessionId, card\)\);[\s\S]*paintDecisions\(sessionId\);/);
  assert.doesNotMatch(dismiss, /onDecision|resolveOutbox|ipcRenderer\.invoke/, '× 不走决策（不重发、不算不发）');
});

test('性能回归：顶栏层级与角落避让高度通过根/body 自定义变量继承，避免全页后代 :has() 失效', () => {
  const toolbar = read('renderer/styles/toolbar.css');
  const polish = read('renderer/styles/ui-polish.css');
  const running = read('renderer/running-overview.css');
  assert.match(toolbar, /:root:not\(:has\(\.modal-overlay[^{]*\)\)\s*\{\s*--toolbar-popover-z:\s*990;\s*\}/);
  assert.doesNotMatch(toolbar, /:root:not\(:has\(\.modal-overlay[^{]*\)\)\s+\.app-toolbar/);
  assert.match(toolbar, /\.app-toolbar:has\([^{]*\)\s*\{\s*z-index:\s*var\(--toolbar-popover-z,\s*var\(--toolbar-base-z\)\);\s*\}/);
  assert.match(polish, /body:has\(\.floating-input-bar\.visible,\s*#mr-input-row\.mr-group-composer\)\s*\{\s*--hub-corner-lift:\s*var\(--hub-input-lift,\s*176px\);\s*\}/);
  assert.doesNotMatch(polish, /body:has\([^{]+\)\s+(?:\.hub-notice-stack|#hub-restart-panel|:is\()/);
  assert.match(polish, /\.hub-notice-stack\s*\{[^}]*z-index:\s*var\(--hub-notice-z,\s*100001\)/);
  assert.match(polish, /#hub-restart-panel\.hub-restart-strip\s*\{[^}]*z-index:\s*var\(--hub-notice-z,\s*10000\)/);
  assert.match(polish, /\.hub-notice-stack\s*\{[^}]*bottom:var\(--hub-corner-lift,/);
  assert.match(polish, /#hub-restart-panel\.hub-restart-strip\s*\{[^}]*bottom:var\(--hub-corner-lift,/);
  assert.match(running, /\.auto-resume-bar\s*\{[^}]*bottom:\s*var\(--hub-corner-lift,/);
  assert.doesNotMatch(running, /body:has\(\.floating-input-bar\.visible\)\s+\.auto-resume-bar/);
});
