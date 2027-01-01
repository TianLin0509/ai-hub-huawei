'use strict';
// 用 renderer.js 里真实的 session-updated / channel-session-swapped 监听体跑，不另写一份逻辑。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const gate = require('../renderer/surface-change-gate.js');
const { mergeChannelMeta, staleClaudeSnapshot } = require('../renderer/channel-session-merge');
const { acceptNativeSnapshot } = require('../core/codex-native-runtime');

const rendererSource = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8').replace(/\r\n/g, '\n');
const rendererRequire = id => require(id.startsWith('./') ? path.join(__dirname, '../renderer', id) : id.startsWith('../') ? path.join(__dirname, '../renderer', id) : id);

function realListener(event, globals) {
  const start = rendererSource.indexOf(`ipcRenderer.on('${event}',`);
  const end = rendererSource.indexOf('\n});', start);
  assert.ok(start >= 0 && end > start, `找到真实 ${event} 监听体`);
  let handler;
  vm.runInNewContext(rendererSource.slice(start, end + 4), { ipcRenderer: { on: (_n, fn) => { handler = fn; } }, ...globals });
  return handler;
}
function globals(sessions, calls) {
  const noop = () => {};
  return {
    sessions, require: rendererRequire, queueMicrotask, console,
    pruneQuestionDrafts: require('../renderer/codex-native-controls').pruneQuestionDrafts,
    turnCardRenderer: { refreshCardActions: noop }, nativeSessionBootstrap: { record: noop },
    sessionUpdateGate: gate.createSessionUpdateGate({ render: noop, persist: noop, telemetryPersist: noop }),
    sameSurface: gate.sameSurface, surfaceSignature: gate.surfaceSignature, persistSignature: gate.persistSignature, telemetrySignature: gate.telemetrySignature,
    sessionSurfaceSignature: s => gate.surfaceSignature(s), sessionListRenderer: { isDetailsEnabled: () => false },
    schedulePersist: noop, scheduleTelemetryPersist: noop, scheduleSessionListRender: noop,
    window: { dispatchEvent: noop, MeetingRoom: null }, CustomEvent: class { constructor(n, o) { this.type = n; this.detail = o?.detail; } },
    document: { querySelectorAll: () => [] }, floatingInputDrafts: new Map(),
    isNativeSession: s => require('../core/codex-native-runtime').isNativeSession(s), acceptNativeSnapshot,
    clearRuntimeTruthExpiryTimer: noop, clearPtyRunningAnimationCandidate: noop,
    refreshStructuredLiveCard: (local) => calls.push(['live', local.id]), _updateStreamingIndicator: noop,
    scheduleFloatingBarState: () => calls.push(['bar']), activeSessionId: null,
    codexAccountUi: require('../renderer/composer-codex-account'),
    claudeSessionAccountMeta: require('../core/session-capabilities').claudeSessionAccountMeta,
    syncChannelTerminalStdin: id => calls.push(['stdin', id]), syncBackstageButton: () => calls.push(['backstage']),
    requestCardIncrementalRefresh: (id, o) => calls.push(['refresh', id, o?.reason]), updateFloatingBarState: () => calls.push(['bar-now']),
    channelUi: { refreshState: id => calls.push(['channel-state', id]) },
    _cardHistoryHydratedSid: null, currentView: 'card', cardHistoryViews: { invalidate: id => calls.push(['invalidate', id]) }, scheduleChannelSwapReload: id => calls.push(['swap-reload', id]),
    loadSessionHistoryToOverlay: (id, opts) => { calls.push(['history', id, opts || null]); return Promise.resolve({ mounted: 0 }); },
  };
}
const claudeRuntime = (epoch, revision, extra = {}) => ({ state: 'running', connection: 'connected', epoch, revision, turnId: 'u1', requests: [], ...extra });
const structuredView = (fence, runtime) => ({ id: 's1', kind: 'claude', channelPrimary: 'structured', channel: 'structured', channelFence: fence,
  agentRuntime: 'native', runtimeBackend: 'claude-stream-json', nativeRuntime: runtime });
// 主进程对「写入方在终端」的结构化会话的对外视图（core/session-channel-wiring.channelMetaView）
const ptyView = (fence, runtime) => ({ id: 's1', kind: 'claude', channelPrimary: 'structured', channel: 'pty', channelFence: fence,
  agentRuntime: 'pty', runtimeBackend: null, nativeRuntime: { ...runtime, connection: 'disconnected' } });

test('Claude 卡片 → 终端 → 卡片 往返 3 次：每次回到卡片后，新一代引擎的更新照常进来', () => {
  const local = { id: 's1', kind: 'claude', title: 'S', ...structuredView(1, claudeRuntime(1, 0)) };
  const sessions = new Map([['s1', local]]);
  const calls = [];
  const update = realListener('session-updated', globals(sessions, calls));
  let fence = 1;
  // 第一代跑到 revision 40
  update(null, { session: structuredView(fence, claudeRuntime(1, 40)) });
  assert.equal(local.nativeRuntime.revision, 40);
  for (let round = 1; round <= 3; round++) {
    fence += 1;
    update(null, { session: ptyView(fence, local.nativeRuntime) });
    assert.equal(local.agentRuntime, 'pty', `第 ${round} 次：切到终端`);
    assert.equal(local.runtimeBackend, undefined, `第 ${round} 次：终端里不留结构化后端`);
    assert.equal(local.nativeRuntime, undefined, `第 ${round} 次：上一代原生运行态丢掉`);
    fence += 1;
    // 交回：新句柄从 epoch=1 / revision=0 数起
    update(null, { session: structuredView(fence, claudeRuntime(1, 0, { turnId: 'u' + round })) });
    assert.equal(local.runtimeBackend, 'claude-stream-json');
    update(null, { session: structuredView(fence, claudeRuntime(1, 3, { turnId: 'u' + round, state: 'waiting' })) });
    assert.equal(local.nativeRuntime.revision, 3, `第 ${round} 次回到卡片后仍实时更新`);
    assert.equal(local.nativeRuntime.state, 'waiting');
    // 同一代里旧快照照旧不覆盖新快照
    update(null, { session: structuredView(fence, claudeRuntime(1, 2, { turnId: 'u' + round })) });
    assert.equal(local.nativeRuntime.revision, 3);
  }
});

test('CodeAgent / DSH（ACP）切到终端：不把后端错写成 codex-app-server；交回后新一代照常进来', () => {
  const acp = (fence, runtime, extra = {}) => ({ id: 'a1', kind: 'codeagent', channelPrimary: 'structured', channel: 'structured', channelFence: fence,
    agentRuntime: 'native', runtimeBackend: 'acp', nativeRuntime: runtime, ...extra });
  const local = { id: 'a1', title: 'A', ...acp(1, claudeRuntime(4, 90)) };
  const sessions = new Map([['a1', local]]);
  const update = realListener('session-updated', globals(sessions, []));
  update(null, { session: { ...acp(2, null), channel: 'pty', agentRuntime: 'pty', runtimeBackend: null, nativeRuntime: { ...claudeRuntime(4, 90), connection: 'disconnected' } } });
  assert.notEqual(local.runtimeBackend, 'codex-app-server');
  assert.equal(local.runtimeBackend, undefined);
  update(null, { session: acp(3, claudeRuntime(1, 1)) });
  update(null, { session: acp(3, claudeRuntime(1, 2, { state: 'waiting' })) });
  assert.equal(local.runtimeBackend, 'acp');
  assert.equal(local.nativeRuntime.revision, 2);
  // acceptNativeSnapshot 本身：终端视图不回填后端
  const l2 = { id: 'x', runtimeBackend: 'acp', nativeRuntime: claudeRuntime(1, 1) };
  acceptNativeSnapshot(l2, { id: 'x', agentRuntime: 'pty', runtimeBackend: null, nativeRuntime: claudeRuntime(1, 2) });
  assert.notEqual(l2.runtimeBackend, 'codex-app-server');
});

test('channel-session-swapped：同一代号也强制换代，并刷新终端写权、后台按钮、卡片与通道情况', () => {
  const local = { id: 's1', kind: 'claude', title: 'S', ...structuredView(5, claudeRuntime(3, 70)) };
  const sessions = new Map([['s1', local]]);
  const calls = [];
  const swapped = realListener('channel-session-swapped', globals(sessions, calls));
  swapped(null, { session: structuredView(5, claudeRuntime(1, 0)) });
  assert.equal(local.nativeRuntime.epoch, 1);
  for (const want of ['stdin', 'backstage', 'channel-state']) assert.ok(calls.some(c => c[0] === want), want);
});

test('channelManual 只在为真时写；非结构化会话不受影响', () => {
  const local = { id: 'p', channelPrimary: 'structured', channelManual: true };
  mergeChannelMeta(local, { channelPrimary: 'structured', channelManual: false });
  assert.equal(Object.hasOwn(local, 'channelManual'), false);
  mergeChannelMeta(local, { channelPrimary: 'structured', channelManual: true });
  assert.equal(local.channelManual, true);
  const plain = { id: 'q', runtimeBackend: 'claude-stream-json', nativeRuntime: claudeRuntime(3, 3) };
  assert.deepEqual(mergeChannelMeta(plain, { agentRuntime: 'pty', runtimeBackend: null }), { swapped: false });
  assert.equal(plain.runtimeBackend, 'claude-stream-json');
  assert.equal(staleClaudeSnapshot(claudeRuntime(2, 5), claudeRuntime(2, 4)), true);
  assert.equal(staleClaudeSnapshot(claudeRuntime(2, 5), claudeRuntime(3, 0)), false);
});

test('交回结构化：主进程保证新句柄 epoch 严格变大、revision 从 0 重计，沿用「旧 epoch 才丢」门槛即可放行；旧 epoch 快照照旧挡住', () => {
  const local = { id: 'e1', kind: 'claude', title: 'E', ...structuredView(4, claudeRuntime(6, 50)) };
  const sessions = new Map([['e1', local]]);
  const update = realListener('session-updated', globals(sessions, []));
  update(null, { session: { ...structuredView(4, claudeRuntime(7, 0)), id: 'e1' } });
  update(null, { session: { ...structuredView(4, claudeRuntime(7, 1, { state: 'waiting' })), id: 'e1' } });
  assert.equal(local.nativeRuntime.epoch, 7);
  assert.equal(local.nativeRuntime.revision, 1);
  update(null, { session: { ...structuredView(4, claudeRuntime(6, 99)), id: 'e1' } });
  assert.equal(local.nativeRuntime.epoch, 7, '上一个句柄迟到的快照不覆盖');
  const src = require('fs').readFileSync(require('path').join(__dirname, '../renderer/channel-session-merge.js'), 'utf8');
  assert.doesNotMatch(src, /session\.channelEpoch \?\?/, '换代判据不读 channelEpoch');
});

test('真机 P5：换回结构化时两条通知（session-updated 换代、channel-session-swapped）都交给同一个合并重载入口', () => {
  const local = { id: 's1', kind: 'claude', title: 'S', ...ptyView(2, claudeRuntime(3, 10)) };
  const sessions = new Map([['s1', local]]);
  const calls = [];
  const g = globals(sessions, calls);
  g.activeSessionId = 's1'; g.currentView = 'card';
  realListener('session-updated', g)(null, { session: structuredView(3, claudeRuntime(4, 0)) });
  realListener('channel-session-swapped', g)(null, { session: structuredView(3, claudeRuntime(4, 0)) });
  assert.deepEqual(calls.filter(c => c[0] === 'swap-reload'), [['swap-reload', 's1'], ['swap-reload', 's1']]);
  assert.ok(!calls.some(c => c[0] === 'history' || c[0] === 'refresh'), '监听体本身不直接发加载');
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  const fn = src.slice(src.indexOf('function scheduleChannelSwapReload'), src.indexOf('async function loadSessionHistoryToOverlay('));
  assert.match(fn, /cardHistoryViews\.invalidate\(sessionId\)/);
  assert.match(fn, /if \(entry\.state !== 'waiting'\) return entry\.run \|\| Promise\.resolve\(null\);/);
  assert.match(src, /for \(let pending = fullLoads\.get\(sessionId\); pending; pending = fullLoads\.get\(sessionId\)\) \{/);
});

test('卡片历史视图缓存 invalidate：身份不变也作废「已加载」，下一次 activate 返回 hydrated:false（整页通道），不清现有卡片', () => {
  const { createCardHistoryViews } = require('../renderer/card-history-views');
  let children = ['old-card'];
  const element = { children, replaceChildren: (...n) => { children = n; }, matches: () => false };
  const views = createCardHistoryViews({ document: { getElementById: () => element, createDocumentFragment: () => ({ append() {} }) },
    getTurns: () => new Map(), setTurns() {}, clearSignatures() {} });
  const session = { id: 's1', kind: 'claude', runtimeBackend: 'claude-stream-json', ccSessionId: 'cc1' };
  views.activate(session); views.markHydrated(session);
  assert.equal(views.activate(session).hydrated, true);
  children = ['old-card'];
  views.invalidate('s1');
  const next = views.activate(session);
  assert.deepEqual(next, { changed: false, hydrated: false });
  assert.deepEqual(children, ['old-card'], '作废不清 DOM，整页加载完成后再替换');
});

test('回到卡片与换代重载共用同一笔：applyViewMode 先取 sharedChannelSwapReload，已完成的那一代不再共用', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /\(sharedChannelSwapReload\(activeSessionId\)\n\s*\|\| loadSessionHistoryToOverlay\(activeSessionId, \{ incremental: _cardHistoryHydratedSid === activeSessionId \}\)\)/);
  const fn = src.slice(src.indexOf('function sharedChannelSwapReload'), src.indexOf('async function loadSessionHistoryToOverlay('));
  assert.match(fn, /if \(!entry \|\| entry\.state === 'done'\) return null;/);
});
