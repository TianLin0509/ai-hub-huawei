'use strict';
// #927（2026-12-10）：「N 个子任务进行中」提示条（z-index 66）与卡片里的权限确认 / 选项条都贴在输入框上沿左侧，
// 后者层级只有输入栏的 60，且让位高度 --fi-bar-h 没算这些浮条，两者叠在一起时提示条盖住按钮。
// 修法：要用户做决定的界面在屏上时，提示条先让开。撤掉 renderer/subagent-progress-view.js 的 decisionVisible 判断，本测试失败。
// 审查返工：选择器要按真实 DOM 结构匹配——这里用一个小型选择器匹配器（类、:not([hidden])、后代组合）在仿真 DOM 树上跑
// 源码里的选择器；三种授权界面的类名直接从各自的渲染源码里取，渲染端改了类名这里会跟着失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'renderer', 'subagent-progress-view.js'), 'utf8');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
// 三种授权界面的真实类名（从渲染源码取）
const PTY_CLASS = /element\.className = '([^']*pty-attention-controls[^']*)'/.exec(read('renderer/pty-attention-controls.js'))[1];
const NATIVE_HOST_CLASS = /element\.className = '(codex-native-controls)'/.exec(read('renderer/codex-native-controls.js'))[1];
const NATIVE_REQ_CLASS = /box\.className = '(codex-native-request)'/.exec(read('renderer/claude-native-controls.js'))[1];
const QUIET_CLASS = /node\('form', null, '([^']*native-quiet-request[^']*)'\)/.exec(read('renderer/codex-native-controls.js'))[1];
// Claude 结构化会话卡内批准框：turn-live-status.js 的 renderPermBoxes 只为待批请求输出 class="turn-perm…" 并带 data-request-id
const TURN_PERM_SRC = read('renderer/turn-live-status.js');
const TURN_PERM_CLASS = /class="(turn-perm(?: [\w-]+)*)"[^>]*\$\{attrs\}/.exec(TURN_PERM_SRC)[1];
// 终端会话快捷答复浮条
const QUICK_CLASS = /quickReplyRow\.className = '([^']+)'/.exec(read('renderer/renderer.js'))[1];

// ---- 仿真 DOM 与选择器匹配 ----
function el(className = '', { hidden = false, rects = 1, attrs = {} } = {}) {
  const node = {
    className, hidden, rects, parent: null, children: [], attrs: { ...attrs }, id: '', isConnected: true,
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute(k, v) { this.attrs[k] = v; },
    appendChild(c) { c.parent = this; this.children.push(c); return c; },
    querySelector() { return { textContent: '' }; },
    getClientRects() { return { length: this.rects }; },
    set innerHTML(v) { this._html = v; },
    querySelectorAll(selector) { return all(this).filter(n => n !== this && matchesList(n, selector, this)); },
  };
  return node;
}
const all = n => [n, ...n.children.flatMap(all)];
const classes = n => String(n.className || '').split(/\s+/).filter(Boolean);
function compound(n, part) {
  const m = /^((?:\.[\w-]+)+)((?:\[[\w-]+\])*)(:not\(\[hidden\]\))?$/.exec(part);
  assert.ok(m, '匹配器不认识的选择器片段：' + part);
  const need = m[1].split('.').filter(Boolean);
  if (!need.every(c => classes(n).includes(c))) return false;
  const attrs = [...m[2].matchAll(/\[([\w-]+)\]/g)].map(x => x[1]);
  if (!attrs.every(a => Object.prototype.hasOwnProperty.call(n.attrs, a))) return false;
  return !(m[3] && n.hidden);
}
function matches(n, parts, scope) {
  if (!compound(n, parts[parts.length - 1])) return false;
  if (parts.length === 1) return true;
  for (let p = n.parent; p && p !== scope.parent; p = p.parent) if (matches(p, parts.slice(0, -1), scope)) return true;
  return false;
}
const matchesList = (n, list, scope) => list.split(',').map(s => s.trim().split(/\s+/)).some(parts => matches(n, parts, scope));

function boot() {
  const panel = el('terminal-panel');
  const stack = panel.appendChild(el('fi-content-stack'));
  let onChanged = null;
  const timers = [];
  const document = {
    readyState: 'complete', hidden: false,
    getElementById: id => (id === 'terminal-panel' ? panel : null),
    createElement: () => el(),
    addEventListener() {},
  };
  const ctx = {
    document, activeSessionId: 's1', currentView: 'card', console,
    setInterval: fn => { timers.push(fn); return 1; },
    require: name => {
      // 包5#1：0.5 秒定时器经 visible-interval 挂，窗口看得见时立即挂上，照样进 timers。
      if (name === './visible-interval.js') {
        const { visibleInterval } = require('../renderer/visible-interval.js');
        return { visibleInterval: (fn, ms, opts = {}) => visibleInterval(fn, ms, { ...opts, doc: document, setTimer: f => { timers.push(f); return 1; }, clearTimer() {} }) };
      }
      assert.equal(name, 'electron');
      return { ipcRenderer: { send() {}, on: (ch, fn) => { if (ch === 'subagent-progress:changed') onChanged = fn; } } };
    },
  };
  vm.runInNewContext(SRC, ctx);
  const line = panel.children.find(c => c.id === 'subagent-progress-line');
  return {
    line, stack,
    push: text => onChanged({}, { sessionId: 's1', progress: { text, running: 1 } }),
    tick: () => timers.forEach(fn => fn()),
  };
}

test('源码里取到三种授权界面的真实类名', () => {
  assert.match(PTY_CLASS, /pty-attention-controls/);
  assert.equal(NATIVE_HOST_CLASS, 'codex-native-controls');
  assert.equal(NATIVE_REQ_CLASS, 'codex-native-request');
  assert.match(QUIET_CLASS, /native-quiet-request/);
  assert.doesNotMatch(QUIET_CLASS, /codex-native-request/, '一行小字授权不带 codex-native-request，正是审查指出的漏判');
  assert.match(TURN_PERM_CLASS, /^turn-perm\b/);
  assert.match(TURN_PERM_SRC, /data-request-id="\$\{esc\(request\.id\)\}"/, '批准框带 data-request-id');
  assert.equal(QUICK_CLASS, 'composer-quick-replies');
  assert.match(read('renderer/styles/fixed-session-layout.css'), /\.terminal-panel \.composer-quick-replies \{\s*position: absolute;\s*bottom: calc\(100% \+ 8px\)/,
    '快捷答复浮条绝对定位在输入框上沿，与提示条同一高度带，所以要让位');
});

test('没有权限确认时，子任务提示条照常显示', () => {
  const h = boot();
  h.push('2 个子任务进行中');
  assert.equal(h.line.hidden, false);
});

test('终端会话的选项条（权限确认）出现时，提示条让开；选完收起后再回来', () => {
  const h = boot();
  h.push('2 个子任务进行中');
  const choice = h.stack.appendChild(el(PTY_CLASS));
  h.tick();
  assert.equal(h.line.hidden, true, '权限确认在屏上时提示条不能盖着它');
  h.push('2 个子任务进行中 · 最近一步：读文件');
  assert.equal(h.line.hidden, true, '进度更新也不能把提示条重新顶出来');
  choice.hidden = true;
  h.tick();
  assert.equal(h.line.hidden, false, '选完后提示条回来');
});

test('结构化会话的权限卡（codex-native-request）同样让位；外层容器隐藏或没有布局盒时不算', () => {
  const h = boot();
  h.push('1 个子任务进行中');
  const host = h.stack.appendChild(el(NATIVE_HOST_CLASS, { hidden: true }));
  const card = host.appendChild(el(NATIVE_REQ_CLASS));
  h.tick();
  assert.equal(h.line.hidden, false, '容器隐藏（别的会话）不影响');
  host.hidden = false; card.rects = 0;
  h.tick();
  assert.equal(h.line.hidden, false, '没有布局盒的不算');
  card.rects = 1;
  h.tick();
  assert.equal(h.line.hidden, true);
});

test('CodeAgent serve / 结构化 CodeAgent 的一行小字授权（native-quiet-request）也让位（审查 P1）', () => {
  const h = boot();
  h.push('3 个子任务进行中');
  const host = h.stack.appendChild(el(NATIVE_HOST_CLASS));
  const quiet = host.appendChild(el(QUIET_CLASS));
  h.tick();
  assert.equal(h.line.hidden, true, 'CodeAgent 授权条在屏上时提示条必须让开');
  host.children.splice(host.children.indexOf(quiet), 1);
  h.tick();
  assert.equal(h.line.hidden, false, '答完授权条移除后提示条回来');
});

test('Claude 结构化会话卡内批准框（turn-perm[data-request-id]）在屏上时让位，批完移除后回来（审查补充）', () => {
  const h = boot();
  h.push('2 个子任务进行中');
  const overlay = h.stack.parent.appendChild(el('msg-overlay'));
  const card = overlay.appendChild(el('turn-card'));
  const perm = card.appendChild(el(TURN_PERM_CLASS, { attrs: { 'data-request-id': 'req-1' } }));
  h.tick();
  assert.equal(h.line.hidden, true);
  card.children.splice(card.children.indexOf(perm), 1);
  h.tick();
  assert.equal(h.line.hidden, false);
  card.appendChild(el(TURN_PERM_CLASS)); // 没有 data-request-id 的不是待批框
  h.tick();
  assert.equal(h.line.hidden, false);
});

test('终端会话快捷答复浮条（composer-quick-replies）显示时让位，隐藏后回来（审查补充）', () => {
  const h = boot();
  h.push('2 个子任务进行中');
  const composer = h.stack.appendChild(el('composer'));
  const quick = composer.appendChild(el(QUICK_CLASS, { hidden: true }));
  h.tick();
  assert.equal(h.line.hidden, false, '平时隐藏不影响');
  quick.hidden = false;
  h.tick();
  assert.equal(h.line.hidden, true);
  quick.hidden = true;
  h.tick();
  assert.equal(h.line.hidden, false);
});
