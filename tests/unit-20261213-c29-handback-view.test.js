'use strict';
// 同一原生会话，但 95 秒内界面一直停在后台工作记录页 view=pty）。
// 交回登记延后（回合在跑 / 终端刚回车还没被 hook 认领）时，renderer 以前只在「立即交回」才切卡片，延后那次交回完成后不切。
// r2（agy 审查 P1-1~P1-4）：只在交回真正完成（phase=active 且 channel=structured）时切；交接中、写权存盘失败、
// 失败回滚都不切并撤登记；在途重复点击（busy）不清登记；会话关闭 / 休眠撤登记。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHandbackViewReturn } = require('../renderer/channel-handback-view');

// 渲染端 channel-state（channelUi.store.get）：交接中 / 写权存盘失败时 channel 已是 structured（主进程先改写权再推送），
// 所以 channelOf（只看 channel）会在交接途中就报 structured——这正是审查 P1-1 的根因。
function harness({ active = 's1', view = 'pty', state = { channel: 'pty', phase: 'active', deferredTo: null } } = {}) {
  const st = { active, view, state: { s1: { ...state }, s2: { channel: 'pty', phase: 'active', deferredTo: null } }, applied: [], t: 1000 };
  const hv = createHandbackViewReturn({
    getActiveSessionId: () => st.active,
    getCurrentView: () => st.view,
    applyCardView: id => { st.applied.push(id); st.view = 'card'; },
    channelOf: id => st.state[id]?.channel,
    stateOf: id => st.state[id],
    now: () => st.t,
  });
  const push = (id, patch) => { st.state[id] = { ...st.state[id], ...patch }; return hv.onChannel(id); };
  return { st, hv, push };
}

test('立即交回：交接中推送不切；完成（active + structured）才切，只切一次', () => {
  const { st, hv, push } = harness();
  hv.arm('s1');
  assert.equal(push('s1', { channel: 'structured', phase: 'handing-off' }), false);
  assert.deepEqual(st.applied, []);
  assert.equal(push('s1', { channel: 'structured', phase: 'active' }), true);
  assert.deepEqual(st.applied, ['s1']);
  assert.equal(hv.settle('s1', { ok: true, channel: 'structured' }), false);
  assert.deepEqual(st.applied, ['s1']);
});

test('立即交回：takeover 先返回 ok、推送晚到，也只切一次', () => {
  const { st, hv, push } = harness();
  hv.arm('s1');
  st.state.s1 = { channel: 'structured', phase: 'active', deferredTo: null };
  assert.equal(hv.settle('s1', { ok: true, channel: 'structured' }), true);
  assert.equal(push('s1', {}), false);
  assert.deepEqual(st.applied, ['s1']);
});

test('登记延后：返回 deferred 时不切；这一轮结束、交回真正完成时切回卡片（真机复现的场景）', () => {
  const { st, hv, push } = harness();
  hv.arm('s1');
  st.state.s1.deferredTo = 'structured';
  assert.equal(hv.settle('s1', { ok: true, deferred: true, deferredTo: 'structured', deferReason: 'turn' }), false);
  assert.equal(push('s1', {}), false);
  // 本轮结束：主进程先撤延后标记（仍在 pty），再进交接
  assert.equal(push('s1', { deferredTo: null }), false);
  assert.equal(push('s1', { channel: 'structured', phase: 'handing-off' }), false);
  assert.deepEqual(st.applied, []);
  assert.equal(push('s1', { phase: 'active' }), true);
  assert.deepEqual(st.applied, ['s1']);
  assert.equal(st.view, 'card');
  assert.equal(push('s1', {}), false);
  assert.deepEqual(st.applied, ['s1']);
});

test('审查 P1-1：写权存盘失败（fencePersistFailed）不切，并撤登记', () => {
  const { st, hv, push } = harness();
  hv.arm('s1');
  assert.equal(push('s1', { channel: 'structured', phase: 'fencePersistFailed' }), false);
  assert.equal(hv.settle('s1', { ok: false, fencePersistFailed: true }), false);
  assert.equal(hv.isPending('s1'), false);
  assert.deepEqual(st.applied, []);
});

test('审查 P1-1：交接失败（failed）不切，并撤登记', () => {
  const { st, hv, push } = harness();
  hv.arm('s1');
  push('s1', { channel: 'structured', phase: 'handing-off' });
  assert.equal(push('s1', { channel: 'structured', phase: 'failed' }), false);
  assert.equal(hv.isPending('s1'), false);
  assert.deepEqual(st.applied, []);
});

test('审查 P1-2：延后交回执行时失败回滚到 pty——撤登记；之后主进程自己发起的收起不动视图', () => {
  const { st, hv, push } = harness();
  hv.arm('s1');
  hv.settle('s1', { ok: true, deferred: true });
  push('s1', { channel: 'structured', phase: 'handing-off' });
  assert.equal(push('s1', { channel: 'pty', phase: 'active' }), false);
  assert.equal(hv.isPending('s1'), false);
  st.t += 5 * 60 * 1000;
  assert.equal(push('s1', { channel: 'structured', phase: 'active' }), false);
  assert.deepEqual(st.applied, []);
});

test('审查 P1-2：挂接摘除在交接中改为「本轮结束后」（deferredTo=structured）——不误撤，完成后切', () => {
  const { st, hv, push } = harness({ state: { channel: 'pty-attached', phase: 'active', deferredTo: null } });
  hv.arm('s1');
  push('s1', { channel: 'structured', phase: 'handing-off' });
  assert.equal(push('s1', { channel: 'pty-attached', phase: 'active', deferredTo: 'structured' }), false);
  assert.equal(hv.isPending('s1'), true);
  push('s1', { channel: 'structured', phase: 'handing-off', deferredTo: null });
  assert.equal(push('s1', { phase: 'active' }), true);
  assert.deepEqual(st.applied, ['s1']);
});

test('审查 P1-3：在途时重复点击返回 busy，不清掉第一次的登记', () => {
  const { st, hv, push } = harness();
  hv.arm('s1');
  hv.arm('s1');
  assert.equal(hv.settle('s1', { ok: false, error: 'busy' }), false);
  assert.equal(hv.isPending('s1'), true);
  hv.settle('s1', { ok: true, deferred: true });
  push('s1', { channel: 'structured', phase: 'handing-off' });
  assert.equal(push('s1', { phase: 'active' }), true);
  assert.deepEqual(st.applied, ['s1']);
});

test('交回失败（takeover 返回 ok:false）不切，并撤登记', () => {
  const { st, hv, push } = harness();
  hv.arm('s1');
  assert.equal(hv.settle('s1', { ok: false, error: 'x' }), false);
  assert.equal(push('s1', { channel: 'structured', phase: 'active' }), false);
  assert.deepEqual(st.applied, []);
});

test('用户取消「本轮结束后收起」或改去打开终端：之后通道变化也不切', () => {
  const { st, hv, push } = harness();
  hv.arm('s1');
  hv.settle('s1', { ok: true, deferred: true });
  hv.cancel('s1');
  assert.equal(push('s1', { channel: 'structured', phase: 'active' }), false);
  assert.deepEqual(st.applied, []);
});

test('交回完成时用户已切到别的会话、或自己回了卡片：不动视图', () => {
  const a = harness();
  a.hv.arm('s1'); a.hv.settle('s1', { ok: true, deferred: true });
  a.st.active = 's2';
  assert.equal(a.push('s1', { channel: 'structured', phase: 'active' }), false);
  assert.deepEqual(a.st.applied, []);
  assert.equal(a.hv.isPending('s1'), false);
  const b = harness();
  b.hv.arm('s1'); b.hv.settle('s1', { ok: true, deferred: true });
  b.st.view = 'card';
  assert.equal(b.push('s1', { channel: 'structured', phase: 'active' }), false);
  assert.deepEqual(b.st.applied, []);
});

test('没登记过（主进程自己收起：离开终端 3 分钟、卡片发话交回）不动视图', () => {
  const { st, hv, push } = harness({ state: { channel: 'structured', phase: 'active', deferredTo: null } });
  assert.equal(push('s1', {}), false);
  assert.equal(hv.settle('s1', { ok: true }), false);
  assert.deepEqual(st.applied, []);
});

test('登记过期（30 分钟）后不再自动切', () => {
  const { st, hv, push } = harness();
  hv.arm('s1'); hv.settle('s1', { ok: true, deferred: true });
  st.t += 31 * 60 * 1000;
  assert.equal(push('s1', { channel: 'structured', phase: 'active' }), false);
  assert.deepEqual(st.applied, []);
});

// 换行统一成 LF：Windows 检出（core.autocrlf）是 CRLF，下面按行尾定位函数结尾。
const SRC = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8').replace(/\r\n/g, '\n');
const between = (a, b) => { const i = SRC.indexOf(a); assert.ok(i >= 0, '找不到 ' + a); const k = SRC.indexOf(b, i); assert.ok(k > i, '找不到 ' + b); return SRC.slice(i, k); };

test('renderer 接线：收起登记、返回后 settle、通道推送 onChannel、取消与打开终端撤登记', () => {
  const fn = between('function channelTakeover(', 'function deferredOpenHintShown(');
  assert.match(fn, /handbackView\.arm\(sessionId\)/, 'channelTakeover 里收起时要登记');
  assert.match(fn, /handbackView\.settle\(sessionId, result\)/, 'takeover 返回后要 settle');
  assert.match(fn, /else if \(opening \|\| to === 'cancel'\) handbackView\.cancel\(sessionId\)/, '打开终端或取消时要撤登记（审查 P2-1）');
  // 定位串分段拼接：整串原样写在测试里会被公开版导出的引用扫描当成 require（审查 P0-1）。
  const ui = between('const channelUi = require(' + "'./channel" + "-ui')", 'const inputDroppedNotes =');
  assert.match(ui, /handbackView\.onChannel\(sessionId\)/, 'channel-state 推送要转给 onChannel');
  assert.match(SRC, /stateOf: id => channelUi\.store\.get\(id\)/, '要按 phase 判断，传 store 里的整份状态（审查 P1-1）');
  const menu = between('async function openRealTerminalFromMenu(', 'function reportChannelView(');
  assert.match(menu, /to === 'cancel'[\s\S]*handbackView\.cancel\(sessionId\)/, '取消延后要撤登记');
  assert.match(menu, /result\?\.deferred && !\/\^structured\/\.test\(to\) && !deferredOpenHintShown\(\)/, '收起延后不弹「打开真实终端」的提示（审查 P2-3）');
  assert.doesNotMatch(fn, /if \(\/\^structured\/\.test\(to\) && result\?\.ok !== false && !result\?\.deferred && activeSessionId === sessionId && currentView === 'pty'\) applyViewMode\('card'\);/);
});

test('审查 P1-4：会话关闭、休眠 / 原地重启时撤登记', () => {
  const closed = between('function releaseClosedSessionView(sessionId) {', '\n}\n');
  assert.match(closed, /handbackView\.cancel\(sessionId\)/, '关闭 / 删除会话要撤登记');
  const suspended = between("ipcRenderer.on('session-suspended', (_e, { sessionId, session }) => {", '\n});\n');
  assert.match(suspended.slice(0, 400), /handbackView\.cancel\(sessionId\)/, '休眠 / 原地重启要在入口撤登记');
});
