'use strict';
// Issue #124 第 2 轮：已结束成员的占位与落盘消息按发生时刻排，推送、整面渲染、局部 patch、轮末结算口径一致。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const S = require('../renderer/groupchat-settle-order');
const { getOrchestrator } = require('../core/group-chat-orchestrator');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('结束态：出错/缺席/中断与先答完、手动提取都算已结束；进行态不算', () => {
  for (const s of ['completed', 'manual_extracted', 'errored', 'absent', 'superseded', 'interrupted', 'handed_off']) assert.ok(S.isEndedStatus(s), s);
  for (const s of ['thinking', 'streaming', 'queued', 'waiting', 'accepted', 'recovering', '', undefined]) assert.ok(!S.isEndedStatus(s), String(s));
});

test('服务端 attempt 未到终态时，它的 updatedAt（发送/确认时刻）不当结束时刻', () => {
  assert.equal(S.attemptEndedAt({ status: 'accepted', updatedAt: 1000 }), 0);
  assert.equal(S.attemptEndedAt({ status: 'running', updatedAt: 1000 }), 0);
  assert.equal(S.attemptEndedAt({ status: 'failed', updatedAt: 2000 }), 2000);
  assert.equal(S.attemptEndedAt({ status: 'failed', completedAt: 1500, updatedAt: 2000 }), 1500);
});

test('推送：进入结束态那一刻记一次，之后心跳与服务端时刻漂移都不改；回到进行态清掉', () => {
  const now = 5000;
  // 非终态事件（attempt-changed 的 accepted 带 updatedAt）不记
  assert.equal(S.settledAtOnUpdate(undefined, 'streaming', 1000, now), undefined);
  // 进入出错：事件自带服务端时刻优先
  const t1 = S.settledAtOnUpdate({ status: 'streaming' }, 'errored', 3000, now);
  assert.equal(t1, 3000);
  // 没带时刻用本地 now
  assert.equal(S.settledAtOnUpdate({ status: 'streaming' }, 'errored', undefined, now), now);
  // 已结束后又来一次（服务端 updatedAt 晚到）：保持第一次的值，不跳
  assert.equal(S.settledAtOnUpdate({ status: 'errored', settledAt: t1 }, 'errored', 4200, now), t1);
  assert.equal(S.settledAtOnUpdate({ status: 'errored', settledAt: t1 }, 'completed', 4200, now), t1);
  // 被重试回到进行态：清掉
  assert.equal(S.settledAtOnUpdate({ status: 'errored', settledAt: t1 }, 'streaming', 4200, now), undefined);
  // 旧的进行态残留 settledAt 不沿用
  assert.equal(S.settledAtOnUpdate({ status: 'streaming', settledAt: 10 }, 'errored', undefined, now), now);
});

test('整面渲染：先答完没被拉回的成员也按结束时刻归位；还在说的留最下方；轮号 0 不画残缺轮次', () => {
  const done = { status: 'completed', text: '答完了', settledAt: 2100 };
  assert.deepEqual(S.placePendingCard({ partial: done, currentTurn: 3, now: 9999 }), { ended: true, settledAt: 2100, turnNum: 3 });
  const live = { status: 'streaming', text: '还在说', settledAt: 50 };
  assert.deepEqual(S.placePendingCard({ partial: live, currentTurn: 3 }), { ended: false, settledAt: 0, turnNum: 3 });
  assert.ok(!('settledAt' in live), '进行态的残留时刻被清掉');
  // 快照恢复、缓存里还没记时刻：先用 attempt 终态时刻，并写回，之后重画都用同一值
  const restored = { status: 'errored', attemptId: 'a' };
  const p1 = S.placePendingCard({ partial: restored, attempt: { status: 'failed', completedAt: 1800, updatedAt: 1900 }, currentTurn: 2, now: 9000 });
  assert.equal(p1.settledAt, 1800);
  const p2 = S.placePendingCard({ partial: restored, attempt: { status: 'failed', completedAt: 1800, updatedAt: 2500 }, currentTurn: 2, now: 9500 });
  assert.equal(p2.settledAt, 1800, '服务端 updatedAt 晚到不让卡片上跳');
  // attempt 未终态时不读它的 updatedAt
  const early = { status: 'errored', attemptId: 'b' };
  assert.equal(S.placePendingCard({ partial: early, attempt: { status: 'accepted', updatedAt: 100 }, currentTurn: 2, now: 7000 }).settledAt, 7000);
  for (const turn of [0, '', null, undefined, NaN]) assert.equal(S.placePendingCard({ partial: done, currentTurn: turn }).turnNum, null, String(turn));
});

test('局部 patch：刚进入结束态、或从结束态回到进行态的卡片不原地替换（要挪位置）', () => {
  assert.equal(S.canPatchInPlace({ status: 'streaming' }, undefined), true, '正常流式片段照旧原地替换');
  assert.equal(S.canPatchInPlace({ status: 'errored', settledAt: 3000 }, undefined), false, '刚出错：还在最下方，要重排');
  assert.equal(S.canPatchInPlace({ status: 'errored', settledAt: 3000 }, 3000), true, '已摆好位置');
  assert.equal(S.canPatchInPlace({ status: 'completed', settledAt: 3000 }, 2000), false, '时刻变了要重排');
  assert.equal(S.canPatchInPlace({ status: 'streaming' }, 3000), false, '重试回到进行态：要回到最下方');
});

test('渲染层接线：推送、整面渲染、局部 patch 都走同一套判定（回滚接线会失败）', () => {
  const src = read('renderer/meeting-room.js');
  assert.match(src, /require\('\.\/groupchat-settle-order\.js'\)/);
  const pending = src.slice(src.indexOf('function _renderGroupChatPending('), src.indexOf('function _renderGroupChatView('));
  assert.match(pending, /GcSettleOrder\.placePendingCard\(/);
  assert.match(pending, /turnNum: placement\.turnNum/);
  assert.doesNotMatch(pending, /completedAt \|\| settledAttempt\.updatedAt/, '不再无条件读非终态 attempt 的 updatedAt');
  const patch = src.slice(src.indexOf('function _patchGroupChatPendingMessage('), src.indexOf('async function refreshGroupChatPanel('));
  assert.match(patch, /GcSettleOrder\.canPatchInPlace\(/);
  assert.doesNotMatch(patch, /turnNum: state\.currentTurn \|\| ''/);
  const attemptChanged = src.slice(src.indexOf("ipcRenderer.on('groupchat-attempt-changed'"), src.indexOf("ipcRenderer.on('groupchat-attempt-changed'") + 3000);
  assert.match(attemptChanged, /GcSettleOrder\.settledAtOnUpdate\(previous, uiStatus/);
  const partialUpdate = src.slice(src.indexOf("ipcRenderer.on('groupchat-partial-update'"), src.indexOf("ipcRenderer.on('groupchat-partial-update'") + 4000);
  assert.match(partialUpdate, /GcSettleOrder\.settledAtOnUpdate\(prev, next\.status/);
  assert.match(src, /tn != null && tn !== '' && tn !== _lastTurnSep/, '空轮号不画「第  轮」');
});

test('派发接线：发送失败（两处）与缺席在发生时落盘，不等轮末', () => {
  const src = read('main/groupchat/dispatcher.js');
  assert.equal((src.match(/persistImmediateOutcome\(failed\)/g) || []).length, 2);
  assert.match(src, /for \(const absent of absentMembers\) persistImmediateOutcome\(absent\)/);
});

function room(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-settle-order-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const orch = getOrchestrator(dir, `room${Math.random().toString(36).slice(2, 8)}`);
  return orch;
}

test('轮中成员出错先落盘 → 其他成员随后回答 → 轮末结算：出错说明留在原位，不跳到最底、不重复', t => {
  const orch = room(t);
  const { turnNum } = orch.beginTurn('问题');
  // 成员二发送失败：发生时落盘（dispatcher.persistImmediateOutcome 的做法）
  orch.patchTurnResult(turnNum, 's2', { text: '', status: 'errored', memberId: 'm2', speaker: '成员二', statusReason: 'cli_not_ready', failure: { code: 'cli_not_ready' } });
  // 缺席成员同样在开轮时落盘
  orch.patchTurnResult(turnNum, 's4', { text: '', status: 'absent', memberId: 'm4', speaker: '成员四', statusReason: 'session_not_ready' });
  // 成员一随后答完
  orch.patchTurnResult(turnNum, 's1', { text: '成员一回答', status: 'completed', memberId: 'm1', speaker: '成员一' });
  const before = orch.state.messages.filter(m => m.role === 'assistant').map(m => m.sid);
  assert.deepEqual(before, ['s2', 's4', 's1']);
  // 轮末一次结算（结果列表里出错/缺席排在最后，旧做法下它们就被追加到最底）
  orch.completeTurn(turnNum, '问题', [
    { sid: 's1', status: 'completed', text: '成员一回答' },
    { sid: 's4', status: 'absent', text: '', reason: 'session_not_ready' },
    { sid: 's2', status: 'errored', text: '', reason: 'cli_not_ready', failure: { code: 'cli_not_ready' } },
  ], { s1: { memberId: 'm1' }, s2: { memberId: 'm2' }, s4: { memberId: 'm4' } });
  const after = orch.state.messages.filter(m => m.role === 'assistant' && Number(m.turnNum) === turnNum);
  assert.deepEqual(after.map(m => m.sid), ['s2', 's4', 's1'], '轮末不跳位');
  assert.equal(after.length, 3, '不重复');
  assert.equal(after[0].status, 'errored');
  assert.equal(after[1].status, 'absent');
});
