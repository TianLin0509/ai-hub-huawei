'use strict';
// 开关全关 / 非结构化会话时这些模块的行为与原来一样（设计 v2 §2.3、§5）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ---- 「⋯」菜单 ----
class El {
  constructor(tag, attrs = {}) {
    this.tagName = tag; this.attrs = { ...attrs }; this.children = []; this.parent = null; this.listeners = {};
    this.dataset = {}; this.hidden = !!attrs.hidden; this._text = ''; this.title = ''; this.disabled = false; this.className = attrs.class || '';
    if (attrs['data-backstage-action']) this.dataset.backstageAction = attrs['data-backstage-action'];
    if (attrs['data-backstage-layout']) this.dataset.backstageLayout = attrs['data-backstage-layout'];
  }
  get firstChild() { return this._text ? { nodeType: 3, nodeValue: this._text } : (this.children[0] || null); }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  append(...items) { for (const i of items) { i.parent = this; this.children.push(i); } }
  appendChild(i) { this.append(i); return i; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { if (k === 'title') this.title = ''; delete this.attrs[k]; }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  contains(node) { for (let n = node; n; n = n.parent) if (n === this) return true; return false; }
  focus() {}
  _all(out = []) { for (const c of this.children) { out.push(c); c._all(out); } return out; }
  querySelectorAll(sel) {
    const all = this._all();
    let m;
    if ((m = /^\[data-backstage-action="([\w-]+)"\]$/.exec(sel))) return all.filter(n => n.dataset.backstageAction === m[1]);
    if (sel === '[data-backstage-layout]') return all.filter(n => n.dataset.backstageLayout);
    if ((m = /^\.([\w-]+)$/.exec(sel))) return all.filter(n => n.className.split(' ').includes(m[1]));
    if (/^[a-z]+$/.test(sel)) return all.filter(n => n.tagName === sel);
    throw new Error('unsupported selector ' + sel);
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function menuDom() {
  const root = new El('div', { id: 'backstage-control' });
  const button = new El('button', { id: 'btn-backstage' });
  const trigger = new El('button', { id: 'btn-backstage-menu' });
  const menu = new El('div', { id: 'backstage-menu', hidden: true });
  const item = (attrs, label, desc) => { const b = new El('button', attrs); const span = new El('span'); const s = new El('strong'); s.textContent = label; const sm = new El('small'); sm.textContent = desc; span.append(s, sm); b.append(span); return b; };
  menu.append(item({ 'data-backstage-layout': 'single' }, '卡片 / 后台切换', ''), item({ 'data-backstage-layout': 'split' }, '左右并排', ''),
    item({ 'data-backstage-action': 'force-pty', hidden: true }, '打开真实终端', ''), item({ 'data-backstage-action': 'terminal-alt', hidden: true }, '立即打开真实终端', ''));
  root.append(button, trigger, menu);
  const byId = { 'backstage-control': root, 'btn-backstage': button, 'btn-backstage-menu': trigger, 'backstage-menu': menu };
  const doc = { getElementById: id => byId[id], createElement: tag => new El(tag), addEventListener() {}, activeElement: null };
  return { doc, root, menu };
}

test('「⋯」菜单：非结构化会话（terminalItems 返回空）只有显示方式，和原来一样', () => {
  const { createBackstageMenu } = require('../renderer/backstage-menu.js');
  const { doc, root, menu } = menuDom();
  const api = createBackstageMenu({ document: doc, isSplit: () => false, onSingle() {}, onSplit() {}, onError() {}, terminalItems: () => [], onTerminal() {} });
  api.sync(true);
  assert.equal(root.dataset.realTerminal, '');
  assert.equal(menu.querySelector('[data-backstage-action="force-pty"]').hidden, true);
  assert.equal(menu.querySelector('[data-backstage-action="terminal-alt"]').hidden, true);
});

test('「⋯」菜单：结构化会话显示「打开真实终端」与说明；CodeAgent 条目旁有 ⓘ，点了交给 onTerminal', async () => {
  const { createBackstageMenu } = require('../renderer/backstage-menu.js');
  const { realTerminalMenuItems, CODEAGENT_PERMISSION_INFO } = require('../renderer/channel-status.js');
  const { doc, root, menu } = menuDom();
  const asked = [];
  let items = realTerminalMenuItems({ channel: 'structured', family: 'codeagent' });
  const api = createBackstageMenu({ document: doc, isSplit: () => false, onSingle() {}, onSplit() {}, onError() {}, terminalItems: () => items, onTerminal: to => asked.push(to) });
  api.sync(true);
  const first = menu.querySelector('[data-backstage-action="force-pty"]');
  assert.equal(root.dataset.realTerminal, '1');
  assert.equal(first.hidden, false);
  assert.equal(first.dataset.to, 'pty');
  assert.equal(first.querySelector('strong').firstChild.nodeValue, '打开真实终端');
  assert.match(first.querySelector('small').textContent, /约 10 秒/);
  const info = first.querySelector('.backstage-menu-info');
  assert.ok(info, 'CodeAgent 条目带 ⓘ');
  assert.equal(info.title, CODEAGENT_PERMISSION_INFO);
  assert.match(first.title, /终端自身的权限档/);
  api.sync(true);
  assert.equal(first.querySelectorAll('.backstage-menu-info').length, 1, '重复 sync 不重复加 ⓘ');
  for (const fn of first.listeners.click) await fn({});
  assert.deepEqual(asked, ['pty']);
  items = realTerminalMenuItems({ channel: 'structured', family: 'claude' });
  api.sync(true);
  assert.equal(first.querySelector('.backstage-menu-info').hidden, true, 'Claude 没有权限档说明，ⓘ 收起');
  assert.equal(first.title, '');
});

test('「⋯」菜单：老接口 canForcePty / onForcePty 仍兼容（没给 terminalItems）', async () => {
  const { createBackstageMenu } = require('../renderer/backstage-menu.js');
  const { doc, menu } = menuDom();
  let forced = 0;
  const api = createBackstageMenu({ document: doc, isSplit: () => false, onSingle() {}, onSplit() {}, onError() {}, canForcePty: () => true, onForcePty: () => { forced += 1; } });
  api.sync(true);
  const first = menu.querySelector('[data-backstage-action="force-pty"]');
  assert.equal(first.hidden, false);
  for (const fn of first.listeners.click) await fn({});
  assert.equal(forced, 1);
});

function settingsDom() {
  const boxes = {};
  for (const kind of ['claude', 'codeagent', 'dsh']) {
    const label = new El('label'); const box = new El('input'); const note = new El('span', { class: 'config-structured-note' });
    box.checked = false; box.closest = () => label; label.classList = { on: new Set(), toggle(c, v) { if (v) this.on.add(c); else this.on.delete(c); } };
    label.append(box, note); boxes[kind] = box;
  }
  return { boxes, doc: { getElementById: id => boxes[id.replace('cfg-structured-primary-', '')] || null } };
}

test('设置开关：没放开的那家置灰标「验收中」、保存时不提交；放开的那家按配置勾选', () => {
  const { paintStructuredPrimaryForm, readStructuredPrimaryForm } = require('../renderer/config-structured-primary.js');
  const { boxes, doc } = settingsDom();
  paintStructuredPrimaryForm(doc, { structuredPrimaryByKind: { claude: true, codeagent: false, dsh: true },
    structuredPrimaryAvailable: { claude: true, codeagent: true, dsh: false } });
  assert.equal(boxes.claude.checked, true);
  assert.equal(boxes.claude.disabled, false);
  assert.equal(boxes.dsh.disabled, true);
  assert.equal(boxes.dsh.closest().querySelector('.config-structured-note').textContent, '验收中');
  boxes.codeagent.checked = true;
  assert.deepEqual(readStructuredPrimaryForm(doc), { claude: true, codeagent: true });
  paintStructuredPrimaryForm(doc, {});
  assert.deepEqual([boxes.claude.checked, boxes.codeagent.checked, boxes.dsh.checked], [false, false, false], '缺省全关');
  assert.equal(readStructuredPrimaryForm(doc), null, '一家都不可勾时不提交，配置里已有的值不动');
});

test('设置开关保存：只写这次真正改动的几家并记默认值版本，非 true 一律 false，runtime 其他键保留；不提交时不动', () => {
  const { buildConfigJsonUpdate } = require('../main/ipc/config-handlers.js');
  const existing = { runtime: { other: 1, structuredPrimaryByKind: { claude: true, dsh: 'yes' } } };
  const merged = buildConfigJsonUpdate(existing, { structuredPrimaryByKind: { codeagent: true, dsh: 'true' } });
  assert.deepEqual(merged.runtime, { other: 1, structuredPrimaryByKind: { claude: true, codeagent: true, dsh: false, defaultsRev: 2 } });
  const untouched = buildConfigJsonUpdate(existing, { teamAutoApproveLeads: true });
  assert.deepEqual(untouched.runtime, existing.runtime);
});

test('设置开关读取：get-hub-config / -raw 都带四家开关（归一化，没存过按默认值）与可勾名单（来自 registry）', () => {
  const { toEditableConfig, toMaskedConfig } = require('../main/ipc/config-handlers.js');
  const registry = require('../core/channel/registry.js');
  for (const fn of [toEditableConfig, toMaskedConfig]) {
    const out = fn({ structuredPrimaryByKind: { claude: true, codeagent: 'true' } });
    assert.deepEqual(out.structuredPrimaryByKind, { claude: true, codeagent: false, dsh: true, codex: true, opencode: true, kimi: true, pi: true, qwen: true, glm: true });
    assert.deepEqual(out.structuredPrimaryAvailable, { ...registry.STRUCTURED_AVAILABLE });
  }
});

test('页面骨架：设置字段在「高级」页签、说明进 ⓘ；「⋯」两个条目与样式表都已挂上', () => {
  const html = read('renderer/index.html');
  assert.match(html, /id="cfg-structured-primary-field"/);
  for (const kind of ['claude', 'codeagent', 'dsh', 'codex', 'opencode', 'kimi', 'pi', 'qwen']) assert.match(html, new RegExp(`id="cfg-structured-primary-${kind}"`));
  assert.match(html, /Claude Code、DSH、Codex、opencode、Kimi Code、pi、Qwen Code 默认开（卡片里逐字流式，点「后台」可开真实终端）；只影响之后新建的会话；出问题自动回终端；CodeAgent 在真实终端里发的话按终端自身的权限档（完全放行）；DSH 结构化会话降版到旧版 HUB-H 后可能无法续接/);
  assert.match(html, /data-backstage-action="force-pty" hidden/);
  assert.match(html, /data-backstage-action="terminal-alt" hidden/);
  assert.match(html, /href="styles\/channel-status\.css"/);
  const tabs = read('renderer/config-settings-tabs.js');
  assert.match(tabs, /\['accounts', '[^']*#cfg-structured-primary-field/);
  assert.match(tabs, /config-structured-hint/);
  // JS 模板串里的 CSS 注释不写中文（约定）：新加的样式只在 .css 文件里
  const css = read('renderer/styles/channel-status.css');
  assert.match(css, /\.channel-decision\b/);
});

// ---- 冷启动动画「已等待 N 秒」 ----
function fakeTimers() {
  let now = 0, seq = 0; const q = new Map();
  return {
    setTimeout(fn, ms) { const id = ++seq; q.set(id, { at: now + ms, fn }); return id; },
    clearTimeout(id) { q.delete(id); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...q.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        q.delete(next[0]); now = next[1].at; next[1].fn();
      }
      now = end;
    },
  };
}

test('冷启动动画：结构化打开真实终端显示「已等待 N 秒（通常约 X 秒）」，超过 8 秒提示可先回卡片；旧试点调用不传参数文案不变', () => {
  const { createTerminalWarmup, elapsedText } = require('../renderer/terminal-warmup.js');
  const timers = fakeTimers();
  const views = [];
  const mount = ({ elapsed }) => { const v = { elapsed, ticks: [], slowCalls: 0, slow() { this.slowCalls += 1; }, tick(s) { this.ticks.push(s); }, leave() {}, remove() {} }; views.push(v); return v; };
  const warm = createTerminalWarmup({ document: {}, window: {}, mount, timers });
  warm.begin('s1', { elapsed: { expectSec: 10 } });
  timers.advance(3200);
  assert.deepEqual(views[0].elapsed, { expectSec: 10 });
  assert.deepEqual(views[0].ticks, [1, 2, 3]);
  timers.advance(6000);
  assert.equal(views[0].slowCalls, 1);
  warm.cancel('s1');
  timers.advance(5000);
  assert.equal(views[0].ticks.length, 9, '撤掉后不再走秒');
  assert.equal(elapsedText(3, 10, false), '已等待 3 秒（通常约 10 秒）');
  assert.equal(elapsedText(12, 6, true), '已等待 12 秒（通常约 6 秒） · 可以先回卡片继续对话');
  warm.begin('s2');
  timers.advance(3000);
  assert.equal(views[1].elapsed, null, '旧试点（Lite / 卡片接力）不传参数：不走秒');
  assert.deepEqual(views[1].ticks, []);
});

test('冷启动动画 done()：调用方确认终端就绪时淡出；还没显示出来就直接撤掉；别的会话的 done 不影响', () => {
  const { createTerminalWarmup, SHOW_DELAY_MS } = require('../renderer/terminal-warmup.js');
  const timers = fakeTimers();
  const views = [];
  const mount = () => { const v = { left: 0, removed: 0, slow() {}, tick() {}, leave() { this.left += 1; }, remove() { this.removed += 1; } }; views.push(v); return v; };
  const warm = createTerminalWarmup({ document: {}, window: {}, mount, timers });
  warm.begin('s1', { elapsed: { expectSec: 6 } });
  warm.done('s1');
  assert.equal(warm.activeSession(), null, '没显示出来就撤掉');
  assert.equal(views.length, 0);
  warm.begin('s2', { elapsed: { expectSec: 6 } });
  timers.advance(SHOW_DELAY_MS + 10);
  warm.done('other');
  assert.equal(warm.activeSession(), 's2');
  warm.done('s2');
  assert.equal(views[0].left, 1, '淡出');
  assert.equal(warm.activeSession(), null);
});

test('打开真实终端的动画收尾：发起时的「结构化 · 空闲」不算交接结束（真机 G07：动画从未显示）', () => {
  const { createTerminalWarmup, createChannelWarmupGate } = require('../renderer/terminal-warmup.js');
  const timers = fakeTimers();
  const views = [];
  const mount = ({ elapsed }) => { const v = { elapsed, ticks: [], left: 0, removed: 0, slow() {}, tick(s) { this.ticks.push(s); }, leave() { this.left += 1; }, remove() { this.removed += 1; } }; views.push(v); return v; };
  const warm = createTerminalWarmup({ document: {}, window: {}, mount, timers });
  const states = new Map();
  const gate = createChannelWarmupGate({ warmup: warm, getState: id => states.get(id) });
  const set = (id, channel, phase) => { states.set(id, { channel, phase }); gate.sync(id); };

  // 正常打开：发起后立刻收到一次「结构化 · 空闲」（takeover 自己触发的界面刷新），动画必须留着并走秒。
  gate.begin('s1', { elapsed: { expectSec: 6 } });
  set('s1', 'structured', 'active');
  assert.equal(warm.activeSession(), 's1', '交接还没开始，不能撤掉动画');
  set('s1', 'structured', 'handing-off');
  timers.advance(3200);
  assert.deepEqual(views[0].ticks, [1, 2, 3], '「已等待 N 秒」实时走');
  set('s1', 'pty', 'active');
  assert.equal(views[0].left, 1, '到了终端淡出');
  assert.equal(gate.has('s1'), false);
  gate.settle('s1', { ok: true });
  assert.equal(views[0].removed, 0);

  // 交接中回滚到结构化：撤掉。
  gate.begin('s2', { elapsed: { expectSec: 6 } });
  timers.advance(500);
  set('s2', 'structured', 'handing-off');
  set('s2', 'structured', 'active');
  assert.equal(views[1].removed, 1);
  assert.equal(warm.activeSession(), null);

  // 失败：撤掉。
  gate.begin('s3', { elapsed: { expectSec: 6 } });
  timers.advance(500);
  set('s3', 'structured', 'failed');
  assert.equal(views[2].removed, 1);

  // 请求已返回但从没进交接、仍在结构化：撤掉；延后打开 / 失败返回：立即撤掉。
  gate.begin('s4', { elapsed: { expectSec: 6 } });
  set('s4', 'structured', 'active');
  timers.advance(500);
  gate.settle('s4', { ok: true });
  assert.equal(views[3].removed, 1);
  gate.begin('s5', { elapsed: { expectSec: 6 } });
  timers.advance(500);
  gate.settle('s5', { ok: true, deferred: true });
  assert.equal(views[4].removed, 1);
  assert.equal(gate.has('s5'), false);

  // 请求返回时还在交接中：继续等状态事件。
  gate.begin('s6', { elapsed: { expectSec: 6 } });
  set('s6', 'structured', 'handing-off');
  timers.advance(500);
  gate.settle('s6', { ok: true });
  assert.equal(warm.activeSession(), 's6');
  set('s6', 'pty-attached', 'active');
  assert.equal(views[5].left, 1);
});

test('打开真实终端动画：交接中重复点击（第二次 busy）不撤第一次的动画；会话关闭清登记', () => {
  const { createTerminalWarmup, createChannelWarmupGate } = require('../renderer/terminal-warmup.js');
  const timers = fakeTimers();
  const views = [];
  const mount = () => { const v = { left: 0, removed: 0, slow() {}, tick() {}, leave() { this.left += 1; }, remove() { this.removed += 1; } }; views.push(v); return v; };
  const warm = createTerminalWarmup({ document: {}, window: {}, mount, timers });
  const states = new Map();
  const gate = createChannelWarmupGate({ warmup: warm, getState: id => states.get(id) });
  gate.begin('s1', { elapsed: { expectSec: 6 } });
  states.set('s1', { channel: 'structured', phase: 'handing-off' }); gate.sync('s1');
  timers.advance(500);
  gate.begin('s1', { elapsed: { expectSec: 6 } });
  gate.settle('s1', { ok: false, error: 'busy' });
  assert.equal(warm.activeSession(), 's1', '重复点击不撤动画');
  assert.equal(views[0].removed, 0);
  states.set('s1', { channel: 'pty', phase: 'active' }); gate.sync('s1');
  assert.equal(views[0].left, 1, '第一次交接完成照常淡出');
  gate.begin('s2', { elapsed: { expectSec: 6 } });
  timers.advance(500);
  gate.drop('s2');
  assert.equal(gate.has('s2'), false);
  assert.equal(views[1].removed, 1);
});
