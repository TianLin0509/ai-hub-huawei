'use strict';
// 2026-12-24：「后台」只有一个意思——立即打开真实终端。这里守住「没有第二个选择」：按钮旁不放下拉，低频项只在右键菜单里。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

function menuDom() {
  const mk = (extra = {}) => ({ hidden: false, dataset: {}, style: {}, attrs: {}, listeners: {}, disabled: false,
    setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; }, removeAttribute(k) { delete this.attrs[k]; },
    addEventListener(n, f) { this.listeners[n] = f; }, contains: () => false, focus() {},
    getBoundingClientRect: () => ({ top: 700, bottom: 720, left: 300, right: 360, width: 60 }), ...extra });
  const split = mk({ dataset: { backstageLayout: 'split' } });
  const menu = mk({ hidden: true, offsetWidth: 288, querySelector: () => null, querySelectorAll: () => [split] });
  const trigger = mk({ getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0 }) });
  const button = mk(), root = mk({ closest: () => ({}) });
  const els = { 'backstage-control': root, 'btn-backstage': button, 'btn-backstage-menu': trigger, 'backstage-menu': menu };
  const doc = { getElementById: id => els[id], addEventListener() {}, activeElement: null, defaultView: { innerWidth: 1440, innerHeight: 900 } };
  return { doc, menu, button };
}

test('右键「后台」弹出低频项，贴着按钮而不是跑到左上角；左键不弹', () => {
  const { createBackstageMenu } = require('../renderer/backstage-menu.js');
  const { doc, menu, button } = menuDom();
  createBackstageMenu({ document: doc, isSplit: () => false, onSingle() {}, onSplit() {}, onError() {}, terminalItems: () => [], onTerminal() {} }).sync(true);
  assert.equal(button.listeners.click, undefined, '左键不归菜单管');
  let prevented = false;
  button.listeners.contextmenu({ preventDefault() { prevented = true; }, stopPropagation() {} });
  assert.equal(prevented, true);
  assert.equal(menu.hidden, false);
  assert.equal(menu.style.bottom, '206px', '下拉按钮不显示时按「后台」按钮定位');
});

test('下拉按钮不显示；真实终端画面上没有「工作记录 / 真实终端」二选一', () => {
  const css = read('renderer/styles/channel-status.css');
  assert.match(css, /#btn-backstage-menu \{ display: none !important; \}/);
  assert.match(css, /\.codex-backstage-legacy \.codex-backstage\[data-channel='pty'\] \.cb-tabs \{ display: none; \}/);
});

test('点「后台」= 立即打开（pty-now），主窗口和分屏一致；真实终端已收起的会话回来先看卡片，不拿工作记录顶替', () => {
  const src = read('renderer/renderer.js');
  assert.match(src, /openRealTerminalFromMenu\(sessionId, plan\.to \|\| 'pty-now'\)/);
  assert.match(src, /openRealTerminalFromMenu\(sid, to \|\| plan\.to \|\| 'pty-now'\)/);
  const at = src.indexOf('function selectionViewModeForSession(');
  const fn = src.slice(at, src.indexOf('\n}', at) + 2);
  const view = channel => new Function('channelUi', 'rememberedBackstageLayout', 'selectionViewModeFor', 'cardViewSessions', `${fn}; return selectionViewModeForSession('s', { kind: 'claude' });`)(
    { statusFor: () => ({ channel }) }, () => 'pty', () => 'card', null);
  assert.equal(view('structured'), 'card');
  assert.equal(view('pty'), 'pty');
  assert.equal(view('pty-attached'), 'pty');
  assert.equal(view(null), 'pty', '纯终端会话照旧记住后台');
});

test('手动审批档的真实启动画面也认得出就绪（底栏是 manual mode on）：不认就要多等 8 秒甚至等到超时', () => {
  const { ptyScreenReady } = require('../core/channel/adapters/claude.js');
  const raw = read('tests/fixtures/claude-pty-startup/20261203-claude-2.1.322-manual-mode.txt');
  assert.equal(ptyScreenReady(require('../core/group-chat-cli-ready-detector').terminalText(raw)), true);
  assert.equal(ptyScreenReady('● DONE\n✶ Inferring… (running Stop hook · 18s · ↓ 594 tokens · thinking)\n\n❯ \n  ⏸ manual mode on · ← for agents'), false, '还在跑就不算就绪');
});

test('上次没打开成（通道已记成终端、阶段是失败）：左键重新打开，不显示失效的终端', () => {
  const { createChannelStateStore, deriveChannelStatus, backstageClickAction } = require('../renderer/channel-status.js');
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty', phase: 'failed', reason: '终端没有任何输出' });
  const ch = deriveChannelStatus({ kind: 'claude', channelPrimary: 'structured' }, store.get('s'), { now: Date.now() });
  const plan = backstageClickAction(ch, { inBackstage: false });
  assert.deepEqual([plan.action, plan.to], ['open-pty', 'force']);
  assert.equal(backstageClickAction(ch, { inBackstage: true }).action, 'toggle', '终端页里点仍是回卡片');
});

test('分屏右侧：已经挂着的终端，回答进行中再点「后台」只切视图，不再请求接管（否则会打断这一轮）', async () => {
  const src = read('renderer/renderer.js').replace(/\r/g, '');
  const at = src.indexOf('async function openSecondaryBackstage('), fn = src.slice(at, src.indexOf('\n}', at) + 2);
  for (const [channel, expected] of [['pty-attached', []], ['pty', []], ['structured', ['pty-now']]]) {
    const took = []; let mode = 'card';
    const session = { id: 'r', kind: 'codeagent', channelPrimary: 'structured' };
    const status = { channel, working: true, family: 'codeagent' };
    const sec = { sessionId: 'r', mode: () => mode, toggleMode() { mode = mode === 'card' ? 'pty' : 'card'; } };
    const open = new Function('sessions', 'channelUi', 'backstageMatrix', 'sessionSplit', 'terminalCache', 'openRealTerminalFromMenu',
      `const isWebSplitTarget = () => false, _secondaryDeferredOpen = new Map(), isSecondaryPaneVisible = () => true, showToast = () => {}, loadGpuRenderer = () => {}, noteBackstageOpen = () => {}, syncBackstageButton = () => {}, syncSecondaryChannelView = () => {}; ${fn}; return openSecondaryBackstage;`)(
      new Map([['r', session]]), { statusFor: () => status }, require('../renderer/backstage-session-matrix.js'), { secondary: () => sec }, new Map(), async (id, to) => { took.push(to); return { ok: true }; });
    await open(sec);
    assert.deepEqual(took, expected, channel); assert.equal(mode, 'pty', channel);
  }
});

test('群聊成员连续回答超过 10 分钟：左键登记为答完再开，不打断；空闲时立即打开', () => {
  const { backstagePlan } = require('../renderer/backstage-session-matrix.js');
  const plan = state => backstagePlan({ kind: 'claude', channelPrimary: 'structured', runtimeBackend: 'claude-stream-json', meetingId: 'g', nativeRuntime: { state, startedAt: Date.now() - 11 * 60000 } }, { channel: 'structured' }, { inBackstage: false });
  assert.deepEqual([plan('running').action, plan('running').to], ['open-pty', 'pty']);
  assert.equal(plan('idle').to, undefined);
});

test('正在启动真实终端时写的是打开用时，不是交回用时；超过预计就不再写', () => {
  const { createChannelStateStore, deriveChannelStatus } = require('../renderer/channel-status.js');
  const text = sec => { const store = createChannelStateStore();
    store.apply({ sessionId: 's', channel: 'pty', phase: 'handing-off', handoffTo: 'pty', fence: 1, stepDetail: sec === null ? '' : `正在启动真实终端 · 已 ${sec} 秒` });
    return deriveChannelStatus({ kind: 'claude', channelPrimary: 'structured' }, store.get('s'), { now: Date.now() }).text; };
  assert.match(text(0), /约 8 秒/);
  assert.match(text(null), /约 8 秒/, '还没写步骤时方向也不能猜反');
  assert.doesNotMatch(text(58), /约/);
});

test('右屏 / 成员视图切到终端时恢复绘制（会话在主窗口看过卡片后终端是停画的）', () => {
  const src = read('renderer/renderer.js');
  const mode = src.slice(src.indexOf('setMode(mode, visible) {'), src.indexOf('updateStatus({clockOnly=false', src.indexOf('setMode(mode, visible) {')));
  assert.match(mode, /if \(visible && mode === 'pty'\) setBehindCardsPaused\(cached\.terminal, false\);/);
  assert.match(mode, /else if \(BACKSTAGE_KEEPS_TERMINAL\) setBehindCardsPaused\(cached\.terminal, true\);/, '回到卡片要重新停画');
  const { setBehindCardsPaused } = require('../renderer/xterm-card-pause.js');
  const rs = { _isPaused: false, _handleIntersectionChange() { this._isPaused = false; } };
  let painted = 0;
  const terminal = { rows: 10, refresh() { painted++; }, _core: { _renderService: rs } };
  setBehindCardsPaused(terminal, true); rs._handleIntersectionChange({});
  assert.equal(rs._isPaused, true);
  setBehindCardsPaused(terminal, false);
  assert.equal(rs._isPaused, false);
  assert.equal(painted, 1);
});

test('90 秒没输出的链接：会打断的引擎写明「会中断这一轮」，挂接的 CodeAgent 不写', () => {
  const { deriveChannelStatus } = require('../renderer/channel-status.js');
  const now = Date.now();
  const text = session => deriveChannelStatus({ channelPrimary: 'structured', ...session }, { channel: 'structured', phase: 'active', lastOutputAt: now - 100000 },
    { now, runtime: { state: 'running' } }).staleText;
  assert.match(text({ kind: 'claude', runtimeBackend: 'claude-stream-json' }), /点这里打开真实终端（会中断这一轮）$/);
  assert.match(text({ kind: 'codeagent' }), /点这里打开真实终端$/);
  assert.match(text({ kind: 'codex', runtimeBackend: 'codex-app-server' }), /点这里打开真实终端$/);
});
