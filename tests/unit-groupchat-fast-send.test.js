'use strict';
// 群聊怎么快怎么来（2026-12-09 定）：群聊的 CodeAgent 卡片成员不做 deny 自检、也不为它等——
// 首条消息直接发出（发出前的等待 beforeSend 立即放行），权限请求不等自检；只读 / 可写、目录限制等本地判定照旧即时做。
// 组队成员仍做自检（行为不变）。用真实的 SessionManager 方法，自检本身换成永远不出结论，看谁还在等。
const test = require('node:test');
const assert = require('node:assert/strict');

const { SessionManager } = require('../core/session-manager');
const selfcheck = require('../core/member-card-selfcheck');
const caps = require('../core/codeagent-capabilities');

const within = (promise, ms) => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve('__still_waiting__'), ms))]);

function withHangingSelfcheck(t) {
  const realEnsure = selfcheck.ensure, realPrepare = caps.prepare, realVersion = caps.cachedVersion;
  let started = 0;
  selfcheck.ensure = () => { started += 1; return new Promise(() => {}); };   // 一轮真实对话要 2 分钟，这里干脆永远不出结论
  caps.prepare = async () => {};
  caps.cachedVersion = () => '9.9.9';
  t.after(() => { selfcheck.ensure = realEnsure; caps.prepare = realPrepare; caps.cachedVersion = realVersion; });
  return () => started;
}

function manager() {
  const sm = Object.create(SessionManager.prototype);
  sm.memberCardSelfcheckLimitMs = 600_000;
  sm.memberCardChecker = async () => ({ decision: 'allow' });
  return sm;
}

test('group chat card member: the first message goes out within 2 seconds, without waiting for the deny self-check', async t => {
  const started = withHangingSelfcheck(t);
  const sm = manager();
  const driver = { closed: false, guardFallback: async () => {} };
  sm._memberCardSelfcheck('grp-1', driver, { config: { command: 'codeagent' }, env: {}, model: 'm', provider: '', meetingId: 'room-1' });
  const t0 = Date.now();
  // 发出前的等待（codeagent-serve-session send 里的 beforeSend 就是它）。
  assert.equal(await within(sm._memberCardSelfcheckSettled('grp-1'), 2000), '', 'beforeSend clears at once');
  // 权限请求也不等自检：成员守卫即时作答。
  const gate = sm._memberCardGate('grp-1', { meetingId: 'room-1', cwd: process.cwd() });
  const verdict = await within(gate({ toolName: 'Read', toolInput: { file_path: __filename }, raw: { file_path: __filename }, cwd: process.cwd() }), 2000);
  assert.equal(verdict.decision, 'allow');
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.equal(started(), 0, 'no self-check run for a group chat member');
});

test('team card member (not a group chat): the deny self-check and its wait are unchanged', async t => {
  const started = withHangingSelfcheck(t);
  const sm = manager();
  sm._memberCardSelfcheck('team-1', { closed: false, guardFallback: async () => {} }, { config: { command: 'codeagent' }, env: {}, model: 'm', provider: '' });
  assert.equal(await within(sm._memberCardSelfcheckSettled('team-1'), 300), '__still_waiting__', 'team member still waits for the verdict');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started(), 1);
  sm.memberCardSelfcheckWait.delete('team-1');
});
