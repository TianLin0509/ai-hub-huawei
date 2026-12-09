'use strict';
// 真机 S5（负责人 #720/#730）：用户停止的那一轮，用户原话在没收到它的成员的「新增发言」里带「已停止」标注。
// 拼 prompt（buildDelta）卡片成员和终端成员共用；这里按终端成员、旁观成员各验一遍，说法一致、落盘后仍在。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gc = require('../core/group-chat-orchestrator');

const NOTE = '（用户已停止这一轮，不用回应这一条）';
function orchestrator(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-stopnote-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { GroupChatOrchestrator } = gc._private;
  return { dir, make: () => new GroupChatOrchestrator(dir, 'room') };
}
const userPart = prompt => { const tail = prompt.slice(prompt.indexOf('## 用户\n') + 6); const end = tail.indexOf('\n\n请发言。'); return end >= 0 ? tail.slice(0, end) : tail; };

test('终端成员冷启动时被停（没收到第 1 轮）：第 2 轮新增发言里第 1 轮原话带标注，「## 用户」只有新问题；重新读盘后仍在', t => {
  const { make } = orchestrator(t);
  const orch = make();
  const turn1 = orch.beginTurn('从 1 数到 200');
  assert.equal(orch.markTurnUserStopped(turn1.turnNum ?? turn1), true);
  const reloaded = make();
  const prompt = reloaded.buildDelta('pty-member', '新问题 探针-5b2c');
  assert.match(prompt, /你：从 1 数到 200\n（用户已停止这一轮，不用回应这一条）/, prompt);
  assert.equal(userPart(prompt), '新问题 探针-5b2c');
});

test('旁观成员（不在第 1 轮收件人里）看到被停那一轮的用户原话：同样带标注；没被停的轮次不带', t => {
  const { make } = orchestrator(t);
  const orch = make();
  const turn1 = orch.beginTurn('第一个问题，被停了');
  orch.markTurnUserStopped(turn1.turnNum ?? turn1);
  orch.beginTurn('第二个问题，正常答完');
  const prompt = orch.buildDelta('observer', '第三个问题');
  assert.match(prompt, /第一个问题，被停了\n（用户已停止这一轮，不用回应这一条）/);
  assert.ok(!/第二个问题，正常答完\n（用户已停止/.test(prompt), '没被停的轮次不带标注');
  assert.equal(prompt.split(NOTE).length - 1, 1);
});

test('复核 55b P2-2 群聊记录文件（超出内联预算时改读它）里同样写明「已停止」', t => {
  const { make } = orchestrator(t);
  const orch = make();
  const turn1 = orch.beginTurn('从 1 数到 200');
  orch.markTurnUserStopped(turn1.turnNum ?? turn1);
  const md = require('../core/group-chat-transcript').renderTranscriptMarkdown(orch.state);
  assert.match(md, /从 1 数到 200\s+（用户已停止这一轮，不用回应这一条）/, md);
});
