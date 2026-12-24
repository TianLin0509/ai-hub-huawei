'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { createHandbackViewReturn } = require('../renderer/channel-handback-view');

function extractFn(src, name) {
  const idx = src.indexOf(name);
  assert.ok(idx >= 0, `missing ${name}`);
  const openParen = src.indexOf('(', idx);
  let pDepth = 0, closeParen = -1;
  for (let i = openParen; i < src.length; i += 1) {
    if (src[i] === '(') pDepth += 1;
    else if (src[i] === ')') {
      pDepth -= 1;
      if (pDepth === 0) { closeParen = i; break; }
    }
  }
  const start = src.indexOf('{', closeParen);
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(idx, i + 1);
    }
  }
  throw new Error(`unbalanced ${name}`);
}

test('channel-handback-view：支持普通分屏副窗格的立即收起与延后收起回卡片，旧调用方完全兼容', () => {
  let state = { channel: 'pty', phase: 'active' };
  let primaryId = 's-left', primaryView = 'card';
  let secId = 's-right', secMode = 'pty';
  const returned = [];

  const hb = createHandbackViewReturn({
    getActiveSessionId: () => primaryId,
    getCurrentView: () => primaryView,
    isBackstageOf: id => (primaryId === id && primaryView === 'pty') || (secId === id && secMode === 'pty'),
    applyCardView: id => {
      returned.push(id);
      if (secId === id && secMode === 'pty') secMode = 'card';
    },
    stateOf: () => state,
  });

  // 立即收起
  hb.arm('s-right');
  assert.equal(hb.settle('s-right', { ok: true }), true);
  assert.equal(secMode, 'card');
  assert.deepEqual(returned, ['s-right']);

  // 延后收起：交接中不切，回到 structured+active 后切回卡片
  secMode = 'pty';
  hb.arm('s-right');
  assert.equal(hb.settle('s-right', { ok: true, deferred: true }), false);
  assert.equal(secMode, 'pty');
  state = { channel: 'structured', phase: 'handing-off' };
  assert.equal(hb.onChannel('s-right'), false);
  assert.equal(secMode, 'pty');
  state = { channel: 'structured', phase: 'active' };
  assert.equal(hb.onChannel('s-right'), true);
  assert.equal(secMode, 'card');

  // 旧接口（不传 isBackstageOf）兼容
  let legacyReturned = 0;
  const legacy = createHandbackViewReturn({
    getActiveSessionId: () => 's-left',
    getCurrentView: () => 'pty',
    applyCardView: () => { legacyReturned += 1; },
    stateOf: () => ({ channel: 'structured', phase: 'active' }),
  });
  legacy.arm('s-left');
  assert.equal(legacy.settle('s-left', { ok: true }), true);
  assert.equal(legacyReturned, 1);
});

test('普通分屏副窗格后台逻辑：结构化点后台直开真实终端、失败回滚、延后保持与失败回滚、隐藏/竞态不覆盖保活与释放旧试点', async () => {
  const src = read('renderer/renderer.js');
  const onChangeIdx = src.indexOf('  onChange: sessionId => {');
  assert.ok(onChangeIdx > 0, 'missing channelUi.onChange');
  const onChangeStart = src.indexOf('{', onChangeIdx);
  let d = 0, onChangeEnd = -1;
  for (let i = onChangeStart; i < src.length; i += 1) {
    if (src[i] === '{') d += 1;
    else if (src[i] === '}') { d -= 1; if (d === 0) { onChangeEnd = i + 1; break; } }
  }
  const onChangeFn = 'function onChannelChange(sessionId) ' + src.slice(onChangeStart, onChangeEnd);

  const code = [
    'const _secondaryDeferredOpen = new Map();',
    extractFn(src, 'function isSecondaryPaneVisible('),
    extractFn(src, 'function syncSecondaryChannelView('),
    extractFn(src, 'function shouldHoldSecondaryLegacyTerminal('),
    extractFn(src, 'function focusedBackstageSessionId('),
    extractFn(src, 'function openStructuredWorklog('),
    extractFn(src, 'function closeSecondaryBackstage('),
    extractFn(src, 'async function openSecondaryBackstage('),
    onChangeFn,
    'module.exports = { _secondaryDeferredOpen, isSecondaryPaneVisible, syncSecondaryChannelView, shouldHoldSecondaryLegacyTerminal, focusedBackstageSessionId, openStructuredWorklog, closeSecondaryBackstage, openSecondaryBackstage, onChannelChange };',
  ].join('\n\n');

  function makeHarness(overrides = {}) {
    let secMode = 'card';
    let paneVisible = true;
    const sec = {
      sessionId: 's-right',
      mode: () => secMode,
      toggleMode: () => { secMode = secMode === 'card' ? 'pty' : 'card'; },
      updateStatus: () => {},
    };
    const log = {
      takeover: [],
      showTerminal: 0,
      showWorklog: 0,
      loadGpu: 0,
      views: [],
      released: [],
      ensureLegacy: [],
      toasts: [],
      syncs: 0,
      noted: [],
    };
    let currentSec = sec;
    let secondaryFocused = true;
    let currentChannel = 'structured';
    let currentPhase = 'active';
    let currentTerminalDeferred = false;
    let currentBusy = false;
    let currentEpoch = 1;
    let currentReason = '';
    let takeoverImpl = async () => { currentChannel = 'pty'; return { ok: true }; };
    let ensureLegacyImpl = async id => { log.ensureLegacy.push(id); return { ok: true }; };
    const sessionObj = { id: 's-right', kind: 'claude', channelPrimary: 'structured', ...(overrides.session || {}) };
    const cached = {
      _codexBackstage: {
        showTerminal: () => { log.showTerminal += 1; },
        showWorklog: () => { log.showWorklog += 1; },
        setChannel: () => {},
      },
    };
    const viewedSet = new Set();
    const { createChannelStateStore } = require('../renderer/channel-status');
    const realStore = createChannelStateStore();
    const applyState = (channel, opts = {}) => {
      currentChannel = channel;
      if ('phase' in opts) currentPhase = opts.phase;
      if ('terminalDeferred' in opts) currentTerminalDeferred = opts.terminalDeferred;
      if ('busy' in opts) currentBusy = opts.busy;
      if ('epoch' in opts) currentEpoch = opts.epoch;
      if ('reason' in opts) currentReason = opts.reason;
      realStore.apply({
        sessionId: 's-right',
        channel: currentChannel,
        phase: currentPhase,
        epoch: currentEpoch,
        reason: currentReason,
        deferredTo: currentTerminalDeferred ? 'pty' : null,
      });
    };
    applyState('structured', { phase: 'active', terminalDeferred: false, busy: false, epoch: 1, reason: '' });
    const ctx = {
      module: { exports: {} },
      activeSessionId: 's-left',
      currentView: 'card',
      _splitChannelViewed: viewedSet,
      isWebSplitTarget: id => typeof id === 'string' && (id.startsWith('web:') || id.startsWith('wrt:')),
      sessions: new Map([['s-right', sessionObj]]),
      terminalCache: new Map([['s-right', cached]]),
      sessionSplit: {
        isSecondaryFocused: () => secondaryFocused,
        secondary: () => currentSec,
        isVisible: id => !!currentSec && currentSec.sessionId === id && paneVisible,
      },
      backstageMatrix: require('../renderer/backstage-session-matrix'),
      handbackView: { onChannel: () => {} },
      channelUi: {
        store: realStore,
        statusFor: () => ({ channel: currentChannel, family: 'claude', busy: currentBusy, terminalDeferred: currentTerminalDeferred }),
      },
      openRealTerminalFromMenu: async (sid, to) => {
        log.takeover.push([sid, to]);
        return takeoverImpl(sid, to);
      },
      syncChannelTerminalStdin: () => {},
      syncChannelWarmup: () => {},
      sendChannelView: () => {},
      scheduleFloatingBarState: () => {},
      scheduleSessionListRender: () => {},
      loadGpuRenderer: () => { log.loadGpu += 1; },
      noteBackstageOpen: sid => { log.noted.push(sid); },
      syncBackstageButton: () => { log.syncs += 1; },
      showToast: (msg, level) => { log.toasts.push([msg, level]); },
      applyViewMode: () => {},
      rememberBackstageLayoutForSession: () => {},
      window: {
        __hubReportMemberChannelView: (sid, viewing) => {
          if (viewing) viewedSet.add(sid); else viewedSet.delete(sid);
          log.views.push([sid, viewing]);
        },
        __hubEnsureMemberRealTerminal: async sid => ensureLegacyImpl(sid),
        __hubReleaseMemberRealTerminal: sid => { log.released.push(sid); },
      },
      require: p => (p === './ipc-error-text' ? require('../renderer/ipc-error-text') : require(p)),
    };
    vm.runInNewContext(code, ctx);
    return {
      api: ctx.module.exports,
      sec,
      log,
      getMode: () => secMode,
      isViewing: (sid = 's-right') => viewedSet.has(sid),
      setVisible: v => { paneVisible = v; },
      setChannel: (c, opts = {}) => applyState(c, opts),
      setTakeover: fn => { takeoverImpl = fn; },
      setEnsureLegacy: fn => { ensureLegacyImpl = fn; },
      detachSecondary: () => { currentSec = null; secondaryFocused = false; },
      setFocused: v => { secondaryFocused = v; },
    };
  }

  // 1) 结构化会话：点后台 → 调 openRealTerminalFromMenu('s-right', 'pty-now') → 进真实终端 + 上报 channel:view(true)
  {
    const h = makeHarness();
    assert.equal(h.api.focusedBackstageSessionId(), 's-right');
    const r = await h.api.openSecondaryBackstage(h.sec);
    assert.equal(r.ok, true);
    assert.deepEqual(h.log.takeover, [['s-right', 'pty-now']]);
    assert.equal(h.getMode(), 'pty');
    assert.equal(h.log.showTerminal, 1);
    assert.equal(h.log.loadGpu, 1);
    assert.deepEqual(h.log.views, [['s-right', true]]);

    // 再次点后台收起回卡片：释放 channel:view(false) 与遗留终端
    h.api.closeSecondaryBackstage(h.sec);
    assert.equal(h.getMode(), 'card');
    assert.deepEqual(h.log.views[h.log.views.length - 1], ['s-right', false]);
    assert.deepEqual(h.log.released, ['s-right']);
  }

  // 2) 接管失败：自动退回卡片，不留假 pty、不保活
  {
    const h = makeHarness();
    h.setTakeover(async () => ({ ok: false, error: '端口忙' }));
    const r = await h.api.openSecondaryBackstage(h.sec);
    assert.equal(r.ok, false);
    assert.equal(h.getMode(), 'card');
    assert.deepEqual(h.log.views, [['s-right', false]]);
  }

  // 3) 交接途中关闭副窗格：返回 ok:false 且立刻上报 channel:view(false) 防泄漏
  {
    const h = makeHarness();
    let resolveTakeover;
    h.setTakeover(() => new Promise(res => { resolveTakeover = res; }));
    const p = h.api.openSecondaryBackstage(h.sec);
    assert.equal(h.getMode(), 'pty');
    h.detachSecondary();
    resolveTakeover({ ok: true });
    const r = await p;
    assert.equal(r.ok, false);
    assert.deepEqual(h.log.views, [['s-right', false]]);
  }

  // 4) R1 P1-1a：打开后台等待期间切到其他页面（隐藏副窗格），不得上报 viewing=true
  {
    const h = makeHarness();
    let resolveTakeover;
    h.setTakeover(() => new Promise(res => { resolveTakeover = res; }));
    const p = h.api.openSecondaryBackstage(h.sec);
    h.setVisible(false);
    h.setChannel('pty');
    resolveTakeover({ ok: true });
    await p;
    assert.equal(h.isViewing(), false, '隐藏副窗格不得保持 viewing=true');
    assert.equal(h.log.loadGpu, 0, '隐藏时不加载 GPU 渲染器');
  }

  // 5) R1 P1-1b：交接中回卡片再打开，新请求成功后旧请求迟到返回，不得把保活状态改回 false
  {
    const h = makeHarness();
    const pending = [];
    h.setTakeover(() => new Promise(res => { pending.push(res); }));
    const p1 = h.api.openSecondaryBackstage(h.sec);
    h.api.closeSecondaryBackstage(h.sec);
    const p2 = h.api.openSecondaryBackstage(h.sec);
    h.setChannel('pty');
    pending[1]({ ok: true });
    await p2;
    assert.equal(h.isViewing(), true, '新请求成功后应处于 viewing=true');
    pending[0]({ ok: true });
    await p1;
    assert.equal(h.isViewing(), true, '迟到旧请求不得把正在看的终端保活覆盖为 false');
  }

  // 6) R1 P1-2：旧试点（legacy-pilot）异步挂接完成前隐藏副窗格，必须立即释放
  {
    const h = makeHarness({ session: { kind: 'codeagent', channelPrimary: null, codeagentRunMode: 'serve' } });
    let resolveLegacy;
    h.setEnsureLegacy(() => new Promise(res => { resolveLegacy = res; }));
    const p = h.api.openSecondaryBackstage(h.sec);
    h.setVisible(false);
    resolveLegacy({ ok: true });
    const r = await p;
    assert.equal(r.ok, false);
    assert.deepEqual(h.log.released, ['s-right']);
  }

  // 7) R1/R2 P1-3：完整真实事件顺序回归（_clearDeferred 先广播 structured+active+deferredTo=null，再进 handing-off）
  // 7a) 正常延后打开成功：中间广播 structured+active+deferredTo=null 不得提前切回卡片，进入 pty 后保活为 true
  {
    const h = makeHarness();
    h.setChannel('structured', { phase: 'active', terminalDeferred: true, busy: false });
    h.setTakeover(async () => ({ ok: true, deferred: true }));
    const r = await h.api.openSecondaryBackstage(h.sec);
    assert.equal(r.ok, true);
    assert.equal(r.deferred, true);
    assert.equal(h.getMode(), 'pty');
    assert.equal(h.api._secondaryDeferredOpen.has('s-right'), true);

    // 真实顺序第 1 步：handoff-controller._clearDeferred(st, 'turn-ended') 先广播 structured + active + deferredTo=null
    h.setChannel('structured', { phase: 'active', terminalDeferred: false, busy: false });
    h.api.onChannelChange('s-right');
    assert.equal(h.getMode(), 'pty', '回合结束清空 deferredTo 的中间态不得提前切回卡片');
    assert.equal(h.api._secondaryDeferredOpen.has('s-right'), true);

    // 真实顺序第 2 步：_takeover 进入 handing-off
    h.setChannel('structured', { phase: 'handing-off', terminalDeferred: false, busy: true });
    h.api.onChannelChange('s-right');
    assert.equal(h.getMode(), 'pty');

    // 真实顺序第 3 步：接管成功进入 pty → 保持 pty、清登记、showTerminal、loadGpu、viewing=true
    h.setChannel('pty', { phase: 'active', terminalDeferred: false, busy: false });
    h.api.onChannelChange('s-right');
    assert.equal(h.getMode(), 'pty');
    assert.equal(h.isViewing(), true, '正常延后打开成功后必须保活 viewing=true');
    assert.equal(h.api._secondaryDeferredOpen.has('s-right'), false);
    assert.equal(h.log.showTerminal, 1);
    assert.equal(h.log.loadGpu, 1);
  }

  // 7b) 延后打开失败回滚（含 step6 pty+handing-off 中间态 → 终端启动失败回滚 structured+active）
  {
    const h = makeHarness();
    h.setChannel('structured', { phase: 'active', terminalDeferred: true, busy: false, epoch: 1, reason: '' });
    h.setTakeover(async () => ({ ok: true, deferred: true }));
    await h.api.openSecondaryBackstage(h.sec);

    // 第 1 步中间态保持 pty
    h.setChannel('structured', { phase: 'active', terminalDeferred: false, busy: false, epoch: 1, reason: '' });
    h.api.onChannelChange('s-right');
    assert.equal(h.getMode(), 'pty');

    // 第 2 步进入 handing-off
    h.setChannel('structured', { phase: 'handing-off', terminalDeferred: false, busy: true, epoch: 2, reason: '' });
    h.api.onChannelChange('s-right');
    assert.equal(h.getMode(), 'pty');

    // 第 3 步 step6 广播 pty + handing-off（终端尚未启动成功）：绝不可提前清登记或标 viewing=true
    h.setChannel('pty', { phase: 'handing-off', terminalDeferred: false, busy: true, epoch: 2, reason: '' });
    h.api.onChannelChange('s-right');
    assert.equal(h.getMode(), 'pty');
    assert.equal(h.api._secondaryDeferredOpen.has('s-right'), true, 'step6 pty+handing-off 不得提前清登记');
    assert.equal(h.isViewing(), false, '交接中不得提前保活 viewing=true');

    // 第 4 步终端启动失败回滚到 structured+active → 副窗格切回卡片并清登记
    h.setChannel('structured', { phase: 'active', terminalDeferred: false, busy: false, epoch: 2, reason: '交接失败：目标通道启动超时' });
    h.api.onChannelChange('s-right');
    assert.equal(h.getMode(), 'card');
    assert.equal(h.isViewing(), false);
    assert.equal(h.api._secondaryDeferredOpen.has('s-right'), false);
  }

  // 7c) 预检查失败（未广播 handing-off 直接经 _rollbackInner 回到 structured+active，epoch 递增且 reason 含「交接失败」）：自动退回卡片
  {
    const h = makeHarness();
    h.setChannel('structured', { phase: 'active', terminalDeferred: true, busy: false, epoch: 1, reason: '交接失败：上一次旧原因' });
    h.setTakeover(async () => ({ ok: true, deferred: true }));
    await h.api.openSecondaryBackstage(h.sec);

    // _clearDeferred 中间态（同 epoch、同旧 reason）不得误触发回滚
    h.setChannel('structured', { phase: 'active', terminalDeferred: false, busy: false, epoch: 1, reason: '交接失败：上一次旧原因' });
    h.api.onChannelChange('s-right');
    assert.equal(h.getMode(), 'pty', '旧 reason + 同 epoch 的 _clearDeferred 中间态不得误回滚');

    // 预检查失败（无 handing-off 广播，连续两次完全相同的失败原因、仅 epoch 从 1→2 递增，走真实 createChannelStateStore）→ 必须切回卡片
    h.setChannel('structured', { phase: 'active', terminalDeferred: false, busy: false, epoch: 2, reason: '交接失败：上一次旧原因' });
    h.api.onChannelChange('s-right');
    assert.equal(h.getMode(), 'card', '连续两次预检查报相同错误仅 epoch 递增时，真实状态存储保留 epoch 并切回卡片');
    assert.equal(h.api._secondaryDeferredOpen.has('s-right'), false);

    // 对比：延后中用户主动点「查看工作记录」，登记被清除，后续回滚不再抢切回卡片
    h.setChannel('structured', { phase: 'active', terminalDeferred: true, busy: false, epoch: 2, reason: '' });
    await h.api.openSecondaryBackstage(h.sec);
    h.api.openStructuredWorklog('s-right');
    assert.equal(h.api._secondaryDeferredOpen.has('s-right'), false);
    h.setChannel('structured', { phase: 'active', terminalDeferred: false, busy: false, epoch: 3, reason: '交接失败：预检查未通过' });
    h.api.onChannelChange('s-right');
    assert.equal(h.getMode(), 'pty');
  }

  // 8) 群聊轮次阻断：提示并保持卡片态，不调 takeover
  {
    const h = makeHarness({ session: { meetingId: 'm-1', kind: 'claude', runtimeBackend: 'claude-stream-json', nativeRuntime: { state: 'running', startedAt: Date.now() }, channelPrimary: 'structured' } });
    const r = await h.api.openSecondaryBackstage(h.sec);
    assert.equal(r.ok, false);
    assert.equal(r.blocked, true);
    assert.equal(h.getMode(), 'card');
    assert.equal(h.log.takeover.length, 0);
    assert.equal(h.log.toasts.length, 1);
  }
});

test('副窗格 setMode 隐藏时释放旧试点终端、恢复显示时重新挂接（含中途隐藏防重占）、销毁时清登记并释放', async () => {
  const src = read('renderer/renderer.js');
  const startIdx = src.indexOf("let shown = true, viewMode = 'card', disposed = false");
  const endIdx = src.indexOf('const isWebSplitTarget =');
  assert.ok(startIdx > 0 && endIdx > startIdx, 'missing setMode/dispose block');
  const setModeBody = src.slice(startIdx, src.lastIndexOf('};', endIdx) + 2);

  const vmCode = [
    'const _secondaryDeferredOpen = new Map();',
    extractFn(src, 'function isSecondaryPaneVisible('),
    extractFn(src, 'function shouldHoldSecondaryLegacyTerminal('),
    `function mountMockView() {
      ${setModeBody}
    }`,
    'module.exports = { _secondaryDeferredOpen, mountMockView };',
  ].join('\n\n');

  let visibleNow = true;
  let modeNow = 'card';
  const ensureCalls = [];
  const releaseCalls = [];
  const viewReports = [];
  const gpuLoads = [];
  let ensureImpl = async id => { ensureCalls.push(id); return { ok: true }; };
  const secObj = { sessionId: 's-legacy', mode: () => modeNow };
  const ctx = {
    module: { exports: {} },
    sessionId: 's-legacy',
    options: { groupMember: false },
    host: { querySelector: () => null },
    container: {},
    input: { dispose: () => {} },
    memberControls: { element: { remove: () => {} }, update: () => {} },
    memberClaudeControls: { element: { remove: () => {} }, update: () => {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    cached: {
      container: { isConnected: true, remove: () => {} },
      _codexBackstage: { setVisible: () => {}, showTerminal: () => {}, updateStatus: () => {} },
    },
    sessions: new Map([['s-legacy', { id: 's-legacy', kind: 'codeagent', channelPrimary: null, codeagentRunMode: 'serve' }]]),
    sessionSplit: {
      secondary: () => secObj,
      isVisible: id => id === 's-legacy' && visibleNow,
    },
    backstageMatrix: require('../renderer/backstage-session-matrix'),
    channelUi: { statusFor: () => ({ channel: null }) },
    loadGpuRenderer: () => { gpuLoads.push('load'); },
    setBehindCardsPaused: () => {}, BACKSTAGE_KEEPS_TERMINAL: true,
    unloadGpuRenderer: () => { gpuLoads.push('unload'); },
    scheduleFitAndResizeTerminal: () => {},
    window: {
      __hubReportMemberChannelView: (sid, v) => { viewReports.push([sid, v]); },
      __hubEnsureMemberRealTerminal: async sid => ensureImpl(sid),
      __hubReleaseMemberRealTerminal: sid => { releaseCalls.push(sid); },
    },
  };
  vm.runInNewContext(vmCode, ctx);
  const view = ctx.module.exports.mountMockView();

  // 1) 初始进入 pty 且可见（正常由 openSecondaryBackstage 挂接过，setMode 不重复 attach）
  modeNow = 'pty'; visibleNow = true;
  view.setMode('pty', true);
  assert.equal(ensureCalls.length, 0);

  // 2) 隐藏副窗格（切去其他页面）：立刻释放旧试点终端
  visibleNow = false;
  view.setMode('pty', false);
  assert.deepEqual(releaseCalls, ['s-legacy'], '隐藏副窗格时必须释放旧试点挂接');
  assert.deepEqual(viewReports[viewReports.length - 1], ['s-legacy', false]);

  // 3) 恢复显示且仍为 pty：自动重新挂接旧试点终端
  visibleNow = true;
  view.setMode('pty', true);
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(ensureCalls, ['s-legacy'], '恢复显示且为 pty 时应重新挂接');

  // 4) 异步重新挂接完成前再次隐藏：迟到结果立即释放，不再占用终端
  visibleNow = false;
  view.setMode('pty', false);
  let resolveSlow;
  ensureImpl = id => { ensureCalls.push(id); return new Promise(res => { resolveSlow = res; }); };
  visibleNow = true;
  view.setMode('pty', true);
  visibleNow = false;
  view.setMode('pty', false);
  const relBefore = releaseCalls.length;
  resolveSlow({ ok: true });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(releaseCalls.length, relBefore + 1, '异步挂接迟到且窗格已隐藏时必须配对释放');

  // 5) 销毁时清空延后登记并释放
  ctx.module.exports._secondaryDeferredOpen.set('s-legacy', { sec: secObj, seq: 1 });
  view.dispose();
  assert.equal(ctx.module.exports._secondaryDeferredOpen.has('s-legacy'), false);
  assert.ok(releaseCalls.length >= relBefore + 2);
});

test('renderer.js 源码接线：副窗格点击、同步、⋯ 菜单、channel 订阅与销毁均已接齐', () => {
  const src = read('renderer/renderer.js');
  assert.match(src, /if \(btn && !btn\.hidden && sessionSplit\?\.isSecondaryFocused\(\)\) \{\s*const sec = sessionSplit\.secondary\(\);\s*if \(sec\?\.mode\(\) === 'pty'\) closeSecondaryBackstage\(sec\);\s*else void openSecondaryBackstage\(sec\);/);
  assert.match(src, /const focusedBackstageId = focusedBackstageSessionId\(\);/);
  assert.match(src, /terminalItems: \(\) => \{ const s = sessions\.get\(focusedBackstageSessionId\(\)\);/);
  assert.match(src, /canWorklog: \(\) => \{ const sid = focusedBackstageSessionId\(\);/);
  assert.match(src, /onWorklog: \(\) => openStructuredWorklog\(focusedBackstageSessionId\(\)\)/);
  assert.match(src, /isBackstageOf: id =>/);
  assert.match(src, /if \(!options\.groupMember\) \{\s*_secondaryDeferredOpen\.delete\(sessionId\);\s*window\.__hubReportMemberChannelView\(sessionId, false\);\s*window\.__hubReleaseMemberRealTerminal\(sessionId\);/);
  // 真机实测回归：双屏焦点切到副窗格时同步搬移 #backstage-control 并同步按钮，不等下一动画帧（避免按钮仍留在左屏被 pointerdown 抢焦）；网页/圆桌副窗格走原有异步刷新不调 syncBackstageButton
  assert.match(src, /onFocus: id => \{[\s\S]{0,220}if \(id && !isWebSplitTarget\(id\) && !currentAppToolbarView\(\)\) \{\s*dockSessionControls\(id\);\s*syncBackstageButton\(\);\s*\}\s*scheduleAppToolbarRefresh\(\);/);
});

test('R6 行为回归：sessionSplit.onFocus 与 syncBackstageButton 面对 web:/wrt: 网页副窗格（无 .mode() 方法）不抛错，普通副窗格仍同步搬移与同步按钮', () => {
  const src = read('renderer/renderer.js');
  const onFocusIdx = src.indexOf('    onFocus: id => {');
  assert.ok(onFocusIdx > 0, 'missing sessionSplit.onFocus');
  const openBrace = src.indexOf('{', onFocusIdx);
  let d = 0, closeBrace = -1;
  for (let i = openBrace; i < src.length; i += 1) {
    if (src[i] === '{') d += 1;
    else if (src[i] === '}') { d -= 1; if (d === 0) { closeBrace = i + 1; break; } }
  }
  const onFocusFn = 'function onFocus(id) ' + src.slice(openBrace, closeBrace);
  const syncFn = extractFn(src, 'function syncBackstageButton(');
  const focusedFn = extractFn(src, 'function focusedBackstageSessionId(');
  const isWebLine = src.match(/const isWebSplitTarget = [^\r\n]+;/);
  assert.ok(isWebLine, 'missing isWebSplitTarget');

  const events = [];
  let secObj = null;
  let otherView = '';
  const fakeBtn = {
    hidden: false,
    title: '',
    attrs: new Map(),
    classes: new Set(),
    hasAttribute(k) { return this.attrs.has(k); },
    setAttribute(k, v) { this.attrs.set(k, v); },
    querySelector() { return null; },
    classList: { toggle(k, v) { if (v) fakeBtn.classes.add(k); else fakeBtn.classes.delete(k); } },
  };
  const ctx = {
    module: { exports: {} },
    activeSessionId: 's-left',
    currentView: 'card',
    backstageButton: fakeBtn,
    terminalPanelEl: {},
    sessions: new Map([['s-left', { id: 's-left', kind: 'claude' }], ['s-right', { id: 's-right', kind: 'claude', channelPrimary: 'structured' }]]),
    sessionSplit: {
      isSecondaryFocused: () => !!secObj,
      secondary: () => secObj,
    },
    ipcRenderer: { send: (ch, p) => events.push(['ipc', ch, p.sessionId]) },
    applyLowOverheadTerminals: () => events.push(['lowOverhead']),
    completionNotificationToggle: { refreshTarget: () => events.push(['notifyTarget']) },
    currentAppToolbarView: () => otherView,
    dockSessionControls: id => events.push(['dock', id]),
    scheduleAppToolbarRefresh: () => events.push(['scheduleRefresh']),
    getReadingSurface: () => ({ classList: { contains: () => false } }),
    getFocusedSessionId: () => secObj?.sessionId || 's-left',
    sessionImmersive: { sync: () => {} },
    backstageMatrix: require('../renderer/backstage-session-matrix'),
    channelUi: { statusFor: () => ({ channel: 'structured', backstageDot: false }) },
    deriveSessionRuntimeStatus: () => ({}),
    isSessionCardWorking: () => false,
    codeagentCardHint: { sync: () => {} },
    syncFallbackNotice: () => {},
    backstageMenu: { sync: () => {} },
    syncServeTerminal: () => {},
    turnSpeedDisplay: { paint: () => {} },
    reportChannelView: () => {},
  };
  const code = [
    isWebLine[0],
    focusedFn,
    syncFn,
    onFocusFn,
    'module.exports = { onFocus, syncBackstageButton };',
  ].join('\n\n');
  vm.runInNewContext(code, ctx);
  const { onFocus, syncBackstageButton } = ctx.module.exports;

  // 1) 网页会话（web:）副窗格无 .mode()：onFocus 不抛错、跳过 dock/sync、照常调度异步刷新
  secObj = { sessionId: 'web:abc', focus() {}, resize() {}, setVisible() {}, updateStatus() {}, dispose() {} };
  events.length = 0;
  assert.doesNotThrow(() => onFocus('web:abc'));
  assert.equal(events.some(e => e[0] === 'dock'), false);
  assert.equal(events.some(e => e[0] === 'scheduleRefresh'), true);
  assert.doesNotThrow(() => syncBackstageButton(true));

  // 2) 网页圆桌（wrt:）副窗格无 .mode()：onFocus 不抛错、跳过 dock/sync、照常调度异步刷新
  secObj = { sessionId: 'wrt:table-1', focus() {}, resize() {}, setVisible() {}, updateStatus() {}, dispose() {} };
  events.length = 0;
  assert.doesNotThrow(() => onFocus('wrt:table-1'));
  assert.equal(events.some(e => e[0] === 'dock'), false);
  assert.equal(events.some(e => e[0] === 'scheduleRefresh'), true);
  assert.doesNotThrow(() => syncBackstageButton(true));

  // 3) 普通会话副窗格（有 .mode()）：同步 dockSessionControls + syncBackstageButton，随后 scheduleAppToolbarRefresh
  secObj = { sessionId: 's-right', mode: () => 'card', focus() {} };
  events.length = 0;
  assert.doesNotThrow(() => onFocus('s-right'));
  const dockIdx = events.findIndex(e => e[0] === 'dock' && e[1] === 's-right');
  const schedIdx = events.findIndex(e => e[0] === 'scheduleRefresh');
  assert.ok(dockIdx >= 0 && schedIdx > dockIdx, '普通副窗格须在 scheduleAppToolbarRefresh 之前同步搬移按钮');
  assert.equal(fakeBtn.title, '立即打开真实终端');
});
