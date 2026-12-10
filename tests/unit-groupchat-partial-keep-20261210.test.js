'use strict';
// 负责人 #1285 急修：群聊流式时卡片闪回「已发出，等待成员开始」。
// 面板每次取全量快照（_syncGroupChatCacheFromServer → mergeSnapshotPartials），快照里进行中的成员只有状态、没有正文；
// 同一次作答必须保留本地已收到的正文；新 attempt / 新一轮必须以快照为准，不能把上一次的正文留在新卡片上。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { mergeSnapshotPartials } = require('../renderer/groupchat-partial-merge');

const STREAM = '## 一、问题在哪\n\n边缘用户 MCS 偏保守，通常是 OLLA 偏移量被压低后迟迟回不来。';
// 真实形状：快照 attempts 里成员的这次作答在跑（running），_partialBy 没有；本地缓存来自 groupchat-partial-update。
const snapshot = (attemptId, turn = 3, extra = {}) => ({
  currentMode: 'parallel', currentTurn: turn, messages: [],
  attempts: { [attemptId]: { attemptId, sid: 'm1', turnNum: turn, status: 'running', providerTurnId: 'pt-' + attemptId } },
  ...extra,
});
const local = (attemptId, turn = 3, text = STREAM) => ({
  currentMode: 'parallel', currentTurn: turn,
  _partialBy: { m1: { text, status: 'streaming', attemptId }, m2: { text: '另一位的正文', status: 'streaming', attemptId: 'b-1' } },
});

test('同一次作答：快照里进行中的成员没有正文、本地已有正文 → 正文不丢（不再画成「已发出，等待成员开始」）', () => {
  const state = mergeSnapshotPartials(snapshot('a-1'), local('a-1'));
  assert.equal(state._partialBy.m1.text, STREAM);
  assert.equal(state._partialBy.m1.status, 'streaming');
  assert.equal(state._partialBy.m1.providerTurnId, 'pt-a-1', '快照里的新字段照收');
  assert.equal(state._partialBy.m2.text, '另一位的正文', '快照里没有的成员保留本地');
  // 连续 10 次刷新（流式时约 1 秒）正文都在
  let cache = state;
  for (let i = 0; i < 10; i++) cache = mergeSnapshotPartials(snapshot('a-1'), cache);
  assert.equal(cache._partialBy.m1.text, STREAM);
});

test('新 attempt（重发 / 恢复后新开一次作答）：以快照为准，旧正文清掉', () => {
  const state = mergeSnapshotPartials(snapshot('a-2'), local('a-1'));
  assert.equal(state._partialBy.m1.text, undefined, '上一次作答的正文不能出现在新作答的卡片上');
  assert.equal(state._partialBy.m1.attemptId, 'a-2');
});

test('新一轮：快照是第 4 轮的新作答，第 3 轮的正文不串过去；本地条目没有 attemptId 时也按轮次判断', () => {
  const next = mergeSnapshotPartials(snapshot('a-9', 4), local('a-1', 3));
  assert.equal(next._partialBy.m1.text, undefined);
  const noId = local('a-1', 3); delete noId._partialBy.m1.attemptId;
  assert.equal(mergeSnapshotPartials(snapshot('a-9', 4), noId)._partialBy.m1.text, undefined, '轮次变了，旧正文清掉');
});

test('m14 审查 P0-2：必须同一轮才合并；快照带 attemptId 时本地也必须有且相同', () => {
  // 同一个 attemptId 但轮次不同（不该发生，发生了也不能串）：不合并
  assert.equal(mergeSnapshotPartials(snapshot('a-1', 4), local('a-1', 3))._partialBy.m1.text, undefined, '轮次不同不合并');
  // 同一轮，快照有 attemptId、本地没有：不合并（分不清是不是同一次作答）
  const noId = local('a-1', 3); delete noId._partialBy.m1.attemptId;
  assert.equal(mergeSnapshotPartials(snapshot('a-1', 3), noId)._partialBy.m1.text, undefined, '本地缺 attemptId 不合并');
  // 本地缓存不知道是第几轮：不合并
  const noTurn = local('a-1', 3); delete noTurn.currentTurn;
  assert.equal(mergeSnapshotPartials(snapshot('a-1', 3), noTurn)._partialBy.m1.text, undefined, '轮次未知不合并');
  // 快照条目没有 attemptId、同一轮：保留
  const s = { currentMode: 'parallel', currentTurn: 3, attempts: {}, messages: [], _partialBy: { m1: { status: 'streaming' } } };
  assert.equal(mergeSnapshotPartials(s, local('a-1', 3))._partialBy.m1.text, STREAM);
});

test('m14 审查 P0-1：只保留正文，状态一律以服务端为准（prepared/submitting→thinking，running→streaming）', () => {
  const withStatus = (status, extra = {}) => {
    const snap = snapshot('a-1');
    Object.assign(snap.attempts['a-1'], { status, ...extra });
    return mergeSnapshotPartials(snap, local('a-1'))._partialBy.m1;
  };
  const approval = withStatus('waiting', { approvalPending: true });
  assert.equal(approval.status, 'waiting', '等你批准不能被本地 streaming 盖掉');
  assert.equal(approval.approvalPending, true);
  assert.equal(approval.text, STREAM, '正文照留');
  assert.equal(withStatus('waiting').status, 'waiting', '等待你的回复');
  const rec = withStatus('recovering', { recoveryReason: 'native_record_checking' });
  assert.equal(rec.status, 'recovering');
  assert.equal(rec.reason, 'native_record_checking');
  assert.equal(withStatus('awaiting_final_text').status, 'awaiting_final_text');
  assert.equal(withStatus('prepared').status, 'thinking');
  assert.equal(withStatus('submitting').status, 'thinking');
  assert.equal(withStatus('running').status, 'streaming');
  const merged = withStatus('running');
  assert.deepEqual(Object.keys(merged).sort(), ['approvalPending', 'attemptId', 'failure', 'providerTurnId', 'reason', 'status', 'text', 'waitingReadySince'], '除正文外不带本地字段');
});

test('快照自己带了正文时用快照；服务端已空闲（本轮已落盘）时丢掉本地残留', () => {
  const withText = snapshot('a-1', 3, { _partialBy: { m1: { text: '快照里的新正文' } } });
  assert.equal(mergeSnapshotPartials(withText, local('a-1'))._partialBy.m1.text, '快照里的新正文');
  const idle = { currentMode: 'idle', currentTurn: 3, attempts: {}, messages: [] };
  assert.equal(mergeSnapshotPartials(idle, local('a-1'))._partialBy, undefined);
});

test('接线：_syncGroupChatCacheFromServer 用 mergeSnapshotPartials，不再用「快照整条覆盖本地」的写法', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function _syncGroupChatCacheFromServer'), src.indexOf('_gcPanelState[meeting.id] = state;'));
  assert.match(fn, /require\('\.\/groupchat-partial-merge'\)\.mergeSnapshotPartials\(state, prev\)/);
  assert.doesNotMatch(src, /state\._partialBy = \{ \.\.\.prev\._partialBy, \.\.\.\(state\._partialBy \|\| \{\}\) \}/);
});

test('m14 急修复核 P0：换轮一律不合并——第 7 轮没参会成员的正文不能漏进第 8 轮', () => {
  const prev = local('a-7', 7); // m1、m2 都在第 7 轮有正文
  const snap = snapshot('a-8', 8); // 第 8 轮只发给 m1，m2 没参会
  const state = mergeSnapshotPartials(snap, prev);
  assert.equal(state._partialBy.m2, undefined, '没参会的 m2 不能带着第 7 轮的正文出现在第 8 轮');
  assert.equal(state._partialBy.m1.text, undefined);
  assert.equal(state._partialBy.m1.attemptId, 'a-8');
});

test('m14 急修复核 P0：同一轮里已结算的成员剔除，不复活成进行中；还没出字时 running 映射成 streaming', () => {
  const snap = snapshot('a-1', 3);
  snap.attempts['b-1'] = { attemptId: 'b-1', sid: 'm2', turnNum: 3, status: 'interrupted' };
  const state = mergeSnapshotPartials(snap, local('a-1', 3));
  assert.equal(state._partialBy.m2, undefined, 'm2 本轮已被停止，不能再显示成正在输出');
  assert.equal(state._partialBy.m1.text, STREAM, '还在跑的 m1 正文照留');
  // 同一 sid 还有一次未结算的 attempt（重发后新开）：不剔除
  const snap2 = snapshot('a-1', 3);
  snap2.attempts['b-0'] = { attemptId: 'b-0', sid: 'm2', turnNum: 3, status: 'failed' };
  snap2.attempts['b-1'] = { attemptId: 'b-1', sid: 'm2', turnNum: 3, status: 'running' };
  assert.equal(mergeSnapshotPartials(snap2, local('a-1', 3))._partialBy.m2.status, 'streaming');
  // 还没出字（本地没有缓存）时，快照里 running 的成员显示为正在输出
  const fresh = mergeSnapshotPartials(snapshot('a-1', 3), null);
  assert.equal(fresh._partialBy.m1.status, 'streaming');
  assert.equal(mergeSnapshotPartials(Object.assign(snapshot('a-1', 3), {}), undefined)._partialBy.m1.text, undefined);
});
