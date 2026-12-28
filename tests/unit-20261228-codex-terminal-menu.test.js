'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createModelUiController } = require('../renderer/model-ui');
const vm = require('node:vm');
const { createTerminalActivityMonitor } = require('../renderer/terminal-activity-monitor');
const { applySessionRuntimeObservation, sessionRuntimeIsActive } = require('../core/session-runtime-truth');
const renderer = require('node:fs').readFileSync(require.resolve('../renderer/renderer.js'), 'utf8').replace(/\r/g, '');

// #3205：后台 /model 的两层选择。终端会保留上一层面板，不能把上一层的光标当成当前选择。
const old = 'deepseek-v4.1-flash-1017', target = 'GLM-5.2-WX';
const menu = '  Select Model and Effort\n  1. ' + old + ' (current)  Company model via local proxy\n› 2. ' + target + '  Company model via local proxy';
const levels = '  Select Reasoning Level for ' + target + '\n  1. Low (current)\n  2. Medium (default)\n› 3. High';
const done = '• Model changed to ' + target + ' high\n\n› Ask Codex to do anything\n\n  ' + target + ' high · work';
function setup({ accept = true, onConfirm } = {}) {
  const s = { kind: 'codex', status: 'idle', companyRoute: 'proxy', runtimeBackend: 'pty',
    currentModel: { id: old }, fixedModel: old, effort: 'low' };
  const sessions = new Map([['a', s]]), calls = [], screen = { value: '', id: 'a' };
  let clock = 10, render = 0, saved = 0;
  const persist = () => { saved++; };
  const writes = new Set();
  const term = { onWriteParsed(fn) { writes.add(fn); return { dispose: () => writes.delete(fn) }; } };
  const ui = createModelUiController({
    document: {}, terminalPanelEl: {}, sessions, escapeHtml: String,
    getActiveSessionId: () => screen.id, getTerminalScreenText: () => screen.value,
    now: () => clock, repaintActiveComposer: () => render++,
    isSessionBusy: sessionRuntimeIsActive, schedulePersist: persist,
    ipcRenderer: { async invoke(channel, args) {
      assert.equal(channel, 'confirm-session-model-switch');
      calls.push(args);
      onConfirm?.();
      return accept ? { ok: true, model: { id: args.modelId }, effort: args.effort } : { ok: false };
    } },
  });
  function key(text, data = '\r') {
    screen.value = text;
    ui.trackManualCodexPick?.('a', term, data);
  }
  function select() { key(menu); key(menu + '\n' + levels); }
  async function paint(text) {
    screen.value = text;
    for (const cb of [...writes]) cb();
    await new Promise(resolve => setImmediate(resolve));
  }
  return { s, sessions, key, select, paint, calls, screen, writes, ui, term, persist, saves: () => saved,
    render: () => render, expire: () => { clock += 180000; } };
}

test('后台菜单收到新的终端确认后，同步输入框与会话，退出监听，不重复保存', async () => {
  const t = setup();
  t.select();
  await t.paint('• Model changed to ' + target);
  assert.equal(t.calls.length, 0);
  await t.paint(menu + '\n' + levels + '\n' + done);
  await t.paint(done);
  assert.deepEqual(t.calls.map(x => [x.sessionId, x.modelId, x.effort]), [['a', target, 'high']]);
  assert.deepEqual([t.s.currentModel.id, t.s.effort, t.render(), t.writes.size], [target, 'high', 1, 0]);
});

test('后台按数字选择，以原生菜单的行号和终端确认共同为准', async () => {
  const t = setup();
  t.key(menu.replace('› 2.', '  2.').replace('  1.', '› 1.'), '2');
  t.key(levels.replace('› 3.', '  3.').replace('  1.', '› 1.'), '3');
  await t.paint(done);
  assert.deepEqual([t.s.currentModel.id, t.s.effort], [target, 'high']);
});

test('普通文本、历史残影、取消、已换会话、重建和错误确认均不能改变模型', async () => {
  const cases = {
    idle() {},
    question(t) { t.key(menu + '\n› how do I use this?'); t.key(levels); },
    withoutMenu(t) { t.key(levels); },
    cancelled(t) { t.select(); t.key(levels, '\x1b'); },
    escaped(t) { t.key(menu); t.key(menu, '\x1b'); t.key(levels); },
    wrongModel(t) { t.key(menu); t.key(levels.replace(target, old)); },
    oldChoice(t) { t.key(menu); t.key(done + '\n' + levels); },
    otherCli(t) { t.s.kind = 'claude'; t.select(); },
    native(t) { t.s.runtimeBackend = 'codex-app-server'; t.select(); },
    changedSession(t) { t.select(); t.screen.id = 'b'; },
    rebuilt(t) { t.select(); t.sessions.set('a', { ...t.s }); },
    changedRoute(t) { t.select(); t.s.companyRoute = 'api'; },
    newChoice(t) { t.select(); t.s._modelSwitchPending = { id: old }; },
    expired(t) { t.select(); t.expire(); },
    generation(t) { t.s.status = 'running'; t.select(); },
  };
  for (const [label, run] of Object.entries(cases)) {
    const t = setup();
    run(t);
    await t.paint(done);
    assert.equal(t.calls.length, 0, label);
    assert.equal(t.s.currentModel.id, old, label);
  }
  for (const text of [done.replaceAll('high', 'low'), done.replaceAll(target, old), done.replaceAll('high', 'highly'), 'Example: ' + done]) {
    const t = setup();
    t.select();
    await t.paint(text);
    assert.equal(t.calls.length, 0, text);
  }
});

test('主进程不接受的选择不会让前台先显示成功', async () => {
  const t = setup({ accept: false });
  t.select();
  await t.paint(done);
  assert.equal(t.calls.length, 1);
  assert.deepEqual([t.s.currentModel.id, t.s.effort, t.render(), t.writes.size], [old, 'low', 0, 0]);
});

function terminalInput(t) {
  const sent = [], env = {
    sessionId: 'a', sessions: t.sessions, modelUi: t.ui, terminal: t.term, terminalCache: new Map(),
    terminalKeysAllowed: () => true, isTerminalProtocolReply: () => false, clearSessionWaitingState() {},
    hasPtyTakeoverInput: () => false, ipcRenderer: { send: (_, msg) => sent.push(msg.data) },
    isNativeSession: () => false, isAiRuntimeSession: () => true, isCodeAgentKind: () => false,
    clearPtyInputReadyCandidate() {}, clearPtyRunningAnimationCandidate() {},
    AI_PTY_FALLBACK_ARM_MS: 60000, PTY_RUNTIME_SUBMIT_PENDING_MS: 50, setTimeout() {},
  };
  const functions = ['trackPtyPromptInput', 'armPtyBurstFallback', 'canUsePtyBurstFallback'].map(name => {
    const start = renderer.indexOf('function ' + name + '(');
    return renderer.slice(start, renderer.indexOf('\n}', start) + 2);
  });
  const handler = /terminal\.onData\(\(data\) => \{([\s\S]*?)\n  \}\);/.exec(renderer)[1];
  const input = vm.runInNewContext(functions.join('\n') + '\n(data) => {' + handler + '}', env);
  return { input, sent, armed: () => env.canUsePtyBurstFallback(t.s) };
}

test('逐键或整串输入 /model，数字和回车只选菜单；普通提问仍启用输出检测并原样透传', async () => {
  for (const typed of [['/model'], [...'/model']]) {
    const t = setup(), p = terminalInput(t);
    for (const ch of [...typed, '\r']) p.input(ch);
    assert.equal(p.armed(), false);
    t.screen.value = menu;
    p.input('2');
    t.screen.value = levels;
    p.input('\r');
    assert.equal(p.armed(), false);
    await t.paint(done);
    assert.equal(t.calls.length, 1);
    t.screen.value = done;
    p.input('/model 如何使用');
    p.input('\r');
    assert.equal(p.armed(), true);
    assert.deepEqual(p.sent, [...typed, '\r', '2', '\r', '/model 如何使用', '\r']);
  }
  const t = setup(), p = terminalInput(t);
  t.s.kind = 'claude';
  p.input('/model');
  p.input('\r');
  assert.equal(p.armed(), true);
});

test('菜单或确认回执刷屏时，只有低置信字节活动允许继续等待两层选择的真实确认', async () => {
  for (const when of ['menu', 'receipt']) {
    const t = setup();
    const monitor = createTerminalActivityMonitor({
      sessions: t.sessions, terminalCache: new Map(), renderSessionList() {}, updateStreamingIndicator() {},
      onPtyBurstStarted: s => applySessionRuntimeObservation(s, {
        state: 'running', source: 'pty-byte-burst', confidence: 'fallback',
      }),
    });
    try {
      if (when === 'receipt') t.select();
      monitor.onTerminalOutput('a', Buffer.byteLength(menu + '\n' + levels + '\n' + done));
      assert.equal(sessionRuntimeIsActive(t.s), true);
      if (when === 'menu') t.select();
      await t.paint(done);
      assert.deepEqual([t.s.currentModel.id, t.s.effort, t.calls.length], [target, 'high', 1], when);
      assert.equal(sessionRuntimeIsActive(t.s), true);
    } finally { monitor.clearSession('a'); }
  }
  for (const [source, confidence] of [['codex-pty-output-after-submit', 'semantic'], ['hook', 'authoritative'],
    ['pty-byte-burst', 'strong'], ['other', 'fallback']]) {
    for (const before of [true, false]) {
      const t = setup();
      if (!before) t.select();
      applySessionRuntimeObservation(t.s, { state: 'running', source, confidence });
      if (before) t.select();
      await t.paint(done);
      assert.deepEqual([t.calls.length, t.writes.size], [0, 0], source);
    }
  }
});

// 重放真实的 session-updated 回调，覆盖先广播后应答，以及先应答后广播两种顺序。
function sessionUpdate(t) {
  const start = renderer.indexOf("ipcRenderer.on('session-updated',");
  let handler;
  const noop = () => {};
  vm.runInNewContext(renderer.slice(start, renderer.indexOf('\n});', start) + 4), {
    require: require('node:module').createRequire(require.resolve('../renderer/renderer.js')),
    ipcRenderer: { on: (_, fn) => { handler = fn; } }, sessions: t.sessions, activeSessionId: 'a',
    sessionUpdateGate: { begin: () => ({ finish: noop }) }, queueMicrotask: noop,
    nativeSessionBootstrap: { record: noop }, isNativeSession: () => false,
    codexAccountUi: { applyCodexAccountMeta: () => false }, claudeSessionAccountMeta: () => ({}),
    toolbarCrumbEl: null, updateActiveCrumbWorkspace: noop, updateActiveMetricsRow: noop,
    completionNotificationToggle: { refreshTarget: noop }, scheduleFloatingBarState: noop,
    updateActiveModelChip: () => t.ui.updateActiveModelChip(), schedulePersist: t.persist,
  });
  return effort => handler(null, { session: { id: 'a', kind: 'codex', currentModel: { id: old }, effort } });
}

test('原模型只改档位，真实会话广播早于或晚于应答都只重画、保存一次', async () => {
  for (const early of [true, false]) {
    let push;
    const t = setup({ onConfirm: () => { if (early) push('high'); } });
    push = sessionUpdate(t);
    t.key(menu.replace('› 2.', '  2.').replace('  1.', '› 1.'));
    t.key(levels.replace(target, old));
    await t.paint(done.replaceAll(target, old));
    if (!early) push('high');
    push('high');
    assert.deepEqual([t.s.currentModel.id, t.s.effort, t.calls.length, t.render(), t.saves()], [old, 'high', 1, 1, 1]);
  }
});

test('主进程确认稍后到达，不覆盖其间已改变的用户选择', async () => {
  const t = setup({ onConfirm: () => { t.s.effort = 'medium'; } });
  t.select();
  await t.paint(done);
  assert.deepEqual([t.s.currentModel.id, t.s.effort, t.render(), t.saves()], [old, 'medium', 0, 0]);
});
