'use strict';
// #1447 绿区 S92A：普通群聊成员的回答文件先交付、正文已补上，等待随后按「文件交接」结算成 handed_off，
// 消息状态要等最后收尾（近一分钟）才变 completed。修后：正文已从文件补上就记终态 completed；
// 真正交接了但没取到正文的，卡片落「阶段文件已交付」并给「打开回答文件」。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const A = require('../core/group-answer-files'), { getOrchestrator } = require('../core/group-chat-orchestrator');
const CardState = require('../renderer/groupchat-answer-card-state');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm13-1447-handoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const orch = getOrchestrator(dir, 'room-1447'); orch.beginTurn('问题');
  const add = (sid, member) => {
    const e = A.entryFor({ dataDir: dir, meetingId: 'room-1447', turnNum: 1, memberId: member, answerId: 'run-1447' });
    fs.mkdirSync(e.dir, { recursive: true }); orch.registerAnswerFile(1, sid, e); return e;
  };
  const msg = sid => orch.state.messages.find(m => m.sid === sid && m.role === 'assistant');
  return { orch, add, msg };
}
const card = (orch, message) => CardState.plan({ message, state: orch.state });
const MEMBERS = { s1: { sid: 's1', memberId: 'm1', displayLabel: '成员 1' } };

test('回答文件先交付、等待随后按文件交接结算：消息与卡片都是已完成', t => {
  const { orch, add, msg } = setup(t), e = add('s1', 'm1');
  fs.writeFileSync(e.ready, '第 1 步：1 2 3\n\n收到 P-S92-4-5d02');
  A.reconcile(orch);
  orch.patchTurnResult(1, 's1', { text: '', status: 'handed_off', memberId: 'm1', speaker: '成员 1' });
  const m = msg('s1');
  assert.equal(m.content, '第 1 步：1 2 3\n\n收到 P-S92-4-5d02');
  assert.equal(m.status, 'completed');
  const p = card(orch, m);
  assert.equal(p.body, 'text');
  assert.equal(p.statusText, '');
  assert.ok(!p.exposed.includes('openAnswerFile'));
});

test('先按文件交接结算（正文空），回答文件随后补上：状态改成已完成', t => {
  const { orch, add, msg } = setup(t), e = add('s1', 'm1');
  orch.patchTurnResult(1, 's1', { text: '', status: 'handed_off', memberId: 'm1', speaker: '成员 1' });
  assert.equal(msg('s1').status, 'handed_off');
  fs.writeFileSync(e.ready, '本轮答案 P-S92-4-5d02');
  A.reconcile(orch);
  assert.equal(msg('s1').content, '本轮答案 P-S92-4-5d02');
  assert.equal(msg('s1').status, 'completed');
});

test('交接了但回答文件没有正文：卡片落「阶段文件已交付」并给「打开回答文件」', t => {
  const { orch, add, msg } = setup(t), e = add('s1', 'm1');
  fs.writeFileSync(e.ready, '写过又清空'); A.reconcile(orch); fs.writeFileSync(e.ready, ''); A.reconcile(orch); // 回答文件落过盘
  orch.completeTurn(1, '问题', [{ sid: 's1', status: 'handed_off', text: '' }], MEMBERS);
  const m = msg('s1');
  assert.equal(m.status, 'handed_off');
  const p = card(orch, m);
  assert.equal(p.statusText, '阶段文件已交付');
  assert.equal(p.body, 'handedOff');
  assert.ok(p.exposed.includes('openAnswerFile'));
  assert.equal(p.answerFilePath, e.ready);
});

test('需返工的交付不算答完：文件交接后仍保持 handed_off', t => {
  const { orch, add, msg } = setup(t), e = add('s1', 'm1');
  fs.writeFileSync(e.ready, '答案');
  A.reconcile(orch);
  const entry = orch.answerFileFor(1, 's1'); entry.outcome = 'rework';
  orch.patchTurnResult(1, 's1', { text: '', status: 'handed_off', memberId: 'm1', speaker: '成员 1' });
  assert.equal(msg('s1').status, 'handed_off');
});

test('整轮结算时按文件交接收尾、回答文件已交付：记已完成', t => {
  const { orch, add, msg } = setup(t), e = add('s1', 'm1');
  fs.writeFileSync(e.ready, '整轮答案 P-S92-4-5d02');
  A.reconcile(orch);
  orch.completeTurn(1, '问题', [{ sid: 's1', status: 'handed_off', text: '' }], MEMBERS);
  assert.equal(msg('s1').content, '整轮答案 P-S92-4-5d02');
  assert.equal(msg('s1').status, 'completed');
  assert.equal(orch.state.turns.find(x => x.n === 1).byStatus.s1, 'completed');
});
