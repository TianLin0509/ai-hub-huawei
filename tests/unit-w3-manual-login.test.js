'use strict';
// 「手动登录」共用流程 renderer/w3-manual-login.js（复审 Codex P0-1 / P1-2 / P1-4）：
// 终态以推送 / 最新 status 为准、IPC 旧回复不覆盖；起不来立即结束；真正打开前不说已打开；6 分钟兜底；只回调一次、摘掉监听。
const test = require('node:test');
const assert = require('node:assert/strict');
const { manualLogin, resultText, stageOf, TEXT, TIMEOUT_MS } = require('../renderer/w3-manual-login');

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r)); };
function fakeIpc(handlers = {}) {
  const listeners = {}, calls = [];
  return {
    listeners, calls,
    async invoke(ch) { calls.push(ch); const h = handlers[ch]; if (!h) throw new Error('no handler ' + ch); return typeof h === 'function' ? h() : h; },
    on(ch, fn) { (listeners[ch] ||= []).push(fn); },
    removeListener(ch, fn) { listeners[ch] = (listeners[ch] || []).filter(f => f !== fn); },
    emit(ch, p) { for (const fn of [...(listeners[ch] || [])]) fn({}, p); },
    count(ch) { return (listeners[ch] || []).length; },
  };
}
function run(ipc, extra = {}) {
  const stages = [], dones = [];
  const timers = [];
  const h = manualLogin({ ipcRenderer: ipc, onStage: t => stages.push(t), onDone: (s, info) => dones.push({ s, info }),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: id => { if (timers[id - 1]) timers[id - 1].cleared = true; }, ...extra });
  return { h, stages, dones, timers };
}

test('点下去先说「正在打开登录页…」，推送浏览器等待后才说去浏览器里登，Edge 窗口另给提示', async () => {
  const ipc = fakeIpc({ 'w3-login:manual': { state: 'logging-in', reason: 'manual-switching', enabled: true }, 'w3-login:status': { state: 'logging-in', reason: 'manual-switching', enabled: true } });
  const r = run(ipc);
  assert.deepEqual(r.stages, [TEXT.opening]);
  await settle();
  assert.deepEqual(r.stages, [TEXT.opening], '正在停旧的那次时不提前说已打开');
  assert.ok(!r.stages.some(t => /已在默认浏览器打开/.test(t)));
  ipc.emit('w3-login:state', { state: 'logging-in', reason: 'browser-waiting' });
  ipc.emit('w3-login:state', { state: 'logging-in', reason: 'browser-still-waiting' });
  assert.deepEqual(r.stages, [TEXT.opening, TEXT.browser], '同一阶段只提示一次');
  ipc.emit('w3-login:state', { state: 'logging-in', reason: 'opening-edge' });
  assert.equal(r.stages.at(-1), TEXT.edge);
  assert.equal(r.dones.length, 0);
  ipc.emit('w3-login:state', { state: 'ok', reason: '' });
  assert.equal(r.dones.length, 1);
  assert.equal(r.dones[0].info.ok, true);
  assert.equal(ipc.count('w3-login:state'), 0, '摘掉监听');
  assert.ok(r.timers[0].cleared, '清掉兜底计时');
  ipc.emit('w3-login:state', { state: 'error', reason: 'network' });
  assert.equal(r.dones.length, 1, '只回调一次');
});

test('失败推送先于 IPC 旧回复：以推送为准，旧回复不把结论改回登录中', async () => {
  let ipc;
  ipc = fakeIpc({
    'w3-login:manual': () => {
      ipc.emit('w3-login:state', { state: 'logging-in', reason: 'browser-waiting', edgeBlock: 'no-edge' });
      ipc.emit('w3-login:state', { state: 'error', reason: 'no-edge', parked: true });
      return { state: 'logging-in', reason: 'browser-waiting' };
    },
    'w3-login:status': { state: 'error', reason: 'no-edge', parked: true },
  });
  const r = run(ipc);
  await settle();
  assert.equal(r.dones.length, 1);
  assert.equal(r.dones[0].s.state, 'error');
  assert.equal(r.dones[0].info.ok, false);
  assert.match(r.dones[0].info.text, /本机没有找到 Edge/);
  assert.match(r.dones[0].info.text, /重新确认/, '暂存了浏览器登录：告诉用户修好后点重新确认');
  assert.equal(ipc.count('w3-login:state'), 0);
});

test('回复是 logging-in 但推送漏了：事后查一次 status，已是终态就结束', async () => {
  const ipc = fakeIpc({ 'w3-login:manual': { state: 'logging-in', reason: 'browser-waiting' }, 'w3-login:status': { state: 'need-login', reason: 'timeout' } });
  const r = run(ipc);
  await settle();
  assert.deepEqual(r.stages, [TEXT.opening, TEXT.browser], '还没收到推送时用回复定阶段');
  assert.equal(r.dones.length, 1);
  assert.match(r.dones[0].info.text, /5 分钟没完成登录/);
});

test('IPC 抛异常：立即结束并给白话原因', async () => {
  const ipc = fakeIpc({ 'w3-login:manual': () => { throw new Error('boom'); } });
  const r = run(ipc);
  await settle();
  assert.equal(r.dones.length, 1);
  assert.equal(r.dones[0].info.synthetic, 'ipc-error');
  assert.equal(r.dones[0].info.text, TEXT.ipcError);
  assert.equal(ipc.count('w3-login:state'), 0);
});

test('返回不是 logging-in（已暂停 / 未启用 / Edge 不支持登录通道）：立即结束，以最新 status 为准', async () => {
  const paused = { state: 'need-login', paused: true, reason: 'signed-out', enabled: true };
  let ipc = fakeIpc({ 'w3-login:manual': paused, 'w3-login:status': paused });
  let r = run(ipc); await settle();
  assert.equal(r.dones.length, 1);
  assert.match(r.dones[0].info.text, /已退出 w3 登录/);
  assert.equal(ipc.count('w3-login:state'), 0);

  const pipe = { state: 'error', reason: 'pipe-unsupported', enabled: false, pipeUnsupported: true };
  ipc = fakeIpc({ 'w3-login:manual': pipe, 'w3-login:status': pipe });
  r = run(ipc); await settle();
  assert.equal(r.dones[0].info.text, TEXT.pipe);
  assert.match(TEXT.pipe, /Edge 不支持.*没法保存 w3 登录/);

  ipc = fakeIpc({ 'w3-login:manual': { state: 'need-login', enabled: false }, 'w3-login:status': { state: 'need-login', enabled: false } });
  r = run(ipc); await settle();
  assert.equal(r.dones[0].info.text, TEXT.disabled);
});

test('点之前别的检查落的终态推送不算：等回复裁决', async () => {
  let ipc;
  ipc = fakeIpc({
    'w3-login:manual': () => { ipc.emit('w3-login:state', { state: 'need-login', reason: 'expired' }); return { state: 'logging-in', reason: 'browser-waiting' }; },
    'w3-login:status': { state: 'logging-in', reason: 'browser-waiting' },
  });
  const r = run(ipc);
  await settle();
  assert.equal(r.dones.length, 0, '还在登录');
  assert.equal(ipc.count('w3-login:state'), 1);
  r.h.dispose();
  assert.equal(ipc.count('w3-login:state'), 0, 'dispose 摘掉监听');
});

test('6 分钟兜底：到点先查状态，主进程仍在正常登录就接着等（最多 3 轮），之后才结束并摘监听（复审 r2 P1-4）', async () => {
  const ipc = fakeIpc({ 'w3-login:manual': { state: 'logging-in', reason: 'browser-waiting' }, 'w3-login:status': { state: 'logging-in', reason: 'browser-importing' } });
  const r = run(ipc);
  await settle();
  assert.equal(r.timers[0].ms, TIMEOUT_MS);
  assert.equal(TIMEOUT_MS, 6 * 60 * 1000);
  for (let k = 0; k < 3; k++) { await r.timers[r.timers.length - 1].fn(); await settle(); assert.equal(r.dones.length, 0, '还在登录：接着等'); }
  await r.timers[r.timers.length - 1].fn(); await settle();
  assert.equal(r.dones.length, 1);
  assert.equal(r.dones[0].info.synthetic, 'timeout');
  assert.equal(ipc.count('w3-login:state'), 0);
});

test('6 分钟兜底：到点时其实已登上（推送丢了），按最新状态报成功', async () => {
  let st = { state: 'logging-in', reason: 'browser-waiting' };
  const ipc = fakeIpc({ 'w3-login:manual': { state: 'logging-in', reason: 'browser-waiting' }, 'w3-login:status': () => st });
  const r = run(ipc);
  await settle();
  ipc.emit('w3-login:state', { state: 'logging-in', reason: 'browser-importing' });
  st = { state: 'ok', reason: '' };
  await r.timers[r.timers.length - 1].fn(); await settle();
  assert.equal(r.dones.length, 1);
  assert.equal(r.dones[0].info.ok, true);
});

test('stageOf / resultText：阶段与原因文案', () => {
  assert.equal(stageOf({ state: 'logging-in', reason: '' }), TEXT.edge);
  assert.equal(stageOf({ state: 'logging-in', reason: 'manual-switching' }), '');
  assert.equal(stageOf({ state: 'error', reason: 'browser-waiting' }), '');
  assert.equal(resultText({ state: 'ok' }), TEXT.ok);
  assert.equal(resultText(null, 'timeout'), TEXT.timeout);
});

test('Edge 管道不可用时手动登录照样起来（enabled=false 但在登录）：接着等，收到暂存终态才结束并说明「重新确认」（复审 r5 P1-2）', async () => {
  const busy = { state: 'logging-in', reason: 'browser-waiting', enabled: false, pipeUnsupported: true };
  const ipc = fakeIpc({ 'w3-login:manual': busy, 'w3-login:status': busy });
  const r = run(ipc);
  await settle();
  assert.equal(r.dones.length, 0, '浏览器还在等用户登录，不提前报失败');
  assert.equal(ipc.count('w3-login:state'), 1, '监听还在');
  assert.equal(r.stages.at(-1), TEXT.browser);
  ipc.emit('w3-login:state', { state: 'error', reason: 'pipe-unsupported', enabled: false, pipeUnsupported: true, parked: true });
  assert.equal(r.dones.length, 1);
  assert.equal(r.dones[0].info.text, TEXT.pipeParked, '已暂存：告诉用户修好后点重新确认');
});

test('管道不可用时这次登录本身超时 / 取消：照实说，不吞成「Edge 不支持」', () => {
  const W = require('../core/w3-login/state');
  for (const reason of ['timeout', 'cancelled', 'browser-cancelled', 'browser-busy', 'browser-failed']) {
    assert.equal(resultText({ state: reason === 'browser-failed' || reason === 'browser-busy' ? 'error' : 'need-login', reason, enabled: false, pipeUnsupported: true }), W.reasonText(reason, {}) || TEXT.failed, reason);
  }
  assert.equal(resultText({ state: 'error', reason: 'pipe-unsupported', enabled: false, pipeUnsupported: true }), TEXT.pipe);
});
