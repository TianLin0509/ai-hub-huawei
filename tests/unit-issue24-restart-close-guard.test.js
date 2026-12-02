'use strict';
// 没有在回答的会话时，两条路径与以前逐字一致（直接替换 / 直接关，不多弹窗）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLocalRestartGate } = require('../main/app-update-local-gate');
const { answeringSessions } = require('../core/session-busy');
const { createTrayController, busyCloseDialogOptions, closeChoiceFromButton } = require('../main/tray-controller');

function rigGate(initial = []) {
  let busy = initial.slice(), tick = null, phase = 'ready';
  const calls = { apply: 0, changes: 0 };
  const controller = { getState: () => ({ phase, latest: { version: '5.6.181' } }), view: () => ({ phase, restartWait: gate.view() }),
    apply() { calls.apply++; return { phase: 'applying' }; } };
  const gate = createLocalRestartGate({ controller, listAnswering: () => busy, onChange: () => { calls.changes++; },
    setIntervalFn: fn => { tick = fn; return { unref() {} }; }, clearIntervalFn: () => { tick = null; } });
  return { gate, calls, setBusy: list => { busy = list; }, tick: () => tick && tick(), hasTimer: () => !!tick, setPhase: p => { phase = p; } };
}
const one = [{ sessionId: 's1', title: '长回答', kind: 'codeagent' }];

test('公开版形态：没有会话在回答 → 直接替换，不多弹窗', () => {
  const r = rigGate([]);
  assert.deepEqual(r.gate.apply({ mode: 'auto' }), { phase: 'applying' });
  assert.equal(r.calls.apply, 1);
});

test('公开版形态：有会话在回答 → needsConfirm，列出会话，不替换', () => {
  const r = rigGate(one);
  const res = r.gate.apply({ mode: 'auto' });
  assert.equal(r.calls.apply, 0);
  assert.equal(res.needsConfirm, true);
  assert.equal(res.confirm.local, true); assert.equal(res.confirm.count, 1);
  assert.deepEqual(res.confirm.items, [{ kind: 'local', title: '长回答', sessionId: 's1' }]);
});

test('等答完再重启：全部空闲才替换，不设截止；取消后不再替换', () => {
  const r = rigGate(one);
  const res = r.gate.apply({ mode: 'wait' });
  assert.equal(r.calls.apply, 0);
  assert.equal(res.restartWait.noDeadline, true); assert.equal(res.restartWait.deadline, null); assert.equal(res.restartWait.count, 1);
  for (let i = 0; i < 1000; i++) r.tick(); // 很久也不强制
  assert.equal(r.calls.apply, 0);
  r.setBusy([]); r.tick();
  assert.equal(r.calls.apply, 1, '答完立刻替换');
  assert.equal(r.gate.view(), null); assert.equal(r.hasTimer(), false);

  const c = rigGate(one);
  c.gate.apply({ mode: 'wait' });
  c.gate.apply({ mode: 'cancel' });
  assert.equal(c.gate.view(), null);
  c.setBusy([]); c.tick();
  assert.equal(c.calls.apply, 0, '取消后不再替换');
});

test('仍然立即重启：不等；等待中更新包没了就不再等也不重启', () => {
  const r = rigGate(one);
  r.gate.apply({ mode: 'now' });
  assert.equal(r.calls.apply, 1);
  const p = rigGate(one);
  p.gate.apply({ mode: 'wait' });
  p.setPhase('idle'); p.tick();
  assert.equal(p.gate.view(), null); assert.equal(p.calls.apply, 0);
});

test('判忙覆盖 CodeAgent、Claude、Codex、DSH；普通终端、休眠、等授权不算', () => {
  const sessions = {
    a: { kind: 'codeagent', status: 'running' }, b: { kind: 'claude', status: 'idle' }, c: { kind: 'codex-resume', status: 'idle' },
    d: { kind: 'deepseek-acp', status: 'idle', runtimeBackend: 'acp', nativeRuntime: { connection: 'connected', state: 'running' } },
    e: { kind: 'powershell', status: 'running' }, f: { kind: 'claude', status: 'dormant' }, g: { kind: 'claude', status: 'waiting' },
  };
  const list = answeringSessions({ listSessionIds: () => Object.keys(sessions), getSession: id => sessions[id],
    isAgentTurnActive: id => id === 'b', hasPendingPrompt: id => id === 'c' });
  assert.deepEqual(list.map(x => x.sessionId), ['a', 'b', 'c', 'd']);
});

// ── 关窗口（没开「最小化到托盘」）──
function rigTray({ busy = [], answer = 'tray' } = {}) {
  const hidden = [], asked = [], trays = [];
  const win = { isDestroyed: () => false, hide: () => hidden.push(1), once() {} };
  class Tray { constructor() { trays.push(this); } setToolTip() {} setContextMenu() {} on() {} destroy() {} }
  const tc = createTrayController({ Tray, Menu: { buildFromTemplate: x => x }, getIcon: () => null, getMainWindow: () => win, focusWindow() {}, quit() {},
    isEnabled: () => false, canNotify: () => false, closeChoice: { pending: () => false },
    busyClose: { list: () => busy, ask: (_w, list) => { asked.push(list.length); return answer; } }, logger: { warn() {} } });
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  return { tc, event, hidden, asked, trays };
}

test('关窗：没有会话在回答 → 照旧直接退出，不弹窗', () => {
  const r = rigTray({ busy: [] });
  assert.equal(r.tc.interceptClose(r.event), false);
  assert.deepEqual(r.asked, []); assert.equal(r.event.prevented, false);
});

test('关窗：有会话在回答 → 选「最小化到托盘」只藏窗口、任务继续', () => {
  const r = rigTray({ busy: one, answer: 'tray' });
  assert.equal(r.tc.interceptClose(r.event), true);
  assert.deepEqual(r.asked, [1]); assert.equal(r.event.prevented, true); assert.equal(r.hidden.length, 1);
});

test('关窗：选「仍然退出」→ 走原退出流程；选「取消」→ 窗口不关', () => {
  const q = rigTray({ busy: one, answer: 'quit' });
  assert.equal(q.tc.interceptClose(q.event), false); assert.equal(q.event.prevented, false);
  const c = rigTray({ busy: one, answer: 'cancel' });
  assert.equal(c.tc.interceptClose(c.event), true); assert.equal(c.event.prevented, true); assert.equal(c.hidden.length, 0);
});

test('关窗确认框：推荐项在前、Esc 等于取消，按钮下标换成同一套选择', () => {
  const o = busyCloseDialogOptions([{ title: '长回答' }, { title: '' }]);
  assert.match(o.message, /2 个会话正在回答/);
  assert.equal(o.defaultId, 0); assert.equal(o.cancelId, 2);
  assert.deepEqual([0, 1, 2].map(closeChoiceFromButton), ['tray', 'quit', 'cancel']);
  assert.match(o.buttons[0], /推荐/);
});
