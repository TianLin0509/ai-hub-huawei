'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
const fn = source.match(/function pickedDuringTeamRelease\(id, session\) \{[\s\S]*?\n\}/);
assert.ok(fn, '缺少离队通知和侧栏点击的时序判断');
const at = Date.parse('2026-12-28T14:28:45.835Z');
const latest = { id: 'member', intent: 7, at: at + 4150 };
const delivered = { suspendReason: 'team-delivered', suspendedAt: at };
function reopen(overrides = {}, session = delivered) {
  const check = vm.runInNewContext('(' + fn[0] + ')', {
    lastSidebarPick: latest, sessionOpenIntent: latest.intent, activeMeetingId: null,
    userLeftSession: () => false, ...overrides,
  });
  return check('member', session);
}

test('交卷收工到进程退出之间点开该成员，保留点击；同毫秒也能处理', () => {
  assert.equal(reopen(), true);
  assert.equal(reopen({ lastSidebarPick: { ...latest, at } }), true);
});

test('之前看过、没有点过、缺少收工时间时都不替用户唤醒', () => {
  assert.equal(reopen({ lastSidebarPick: { ...latest, at: at - 1 } }), false);
  assert.equal(reopen({ lastSidebarPick: null }), false);
  assert.equal(reopen({}, { ...delivered, suspendedAt: 0 }), false);
  assert.equal(reopen({}, { suspendReason: 'team-delivered' }), false);
});

test('随后切换会话、回主页、打开群聊或重新导航，不抢回焦点', () => {
  assert.equal(reopen({ lastSidebarPick: { ...latest, id: 'other' } }), false);
  assert.equal(reopen({ userLeftSession: () => true }), false);
  assert.equal(reopen({ activeMeetingId: 'meeting' }), false);
  assert.equal(reopen({ sessionOpenIntent: 8 }), false);
});

test('显式移出、本人关闭、切换模式和普通休眠都按原逻辑处理', () => {
  for (const suspendReason of ['team-dismissed', 'user-close', 'serve-fallback', 'manual', 'bulk-idle']) {
    assert.equal(reopen({}, { ...delivered, suspendReason }), false);
  }
});
