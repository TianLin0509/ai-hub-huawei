'use strict';
// #1686：负责人先把结论写进回答文件（以「下面派工。」结尾），派工块只出现在 CLI 的最终回复里。
// 以前回答文件不空就只读回答文件，派工块被漏掉，群里提示「这次没有派工」、成员收不到任务。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSquadEngine } = require('../main/groupchat/squad-engine');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function setup({ leaderTurns }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-1686-'));
  const meeting = { id: 'g1', groupChat: true, subSessions: ['s1', 's2', 's3', 's4'], participants: [0, 1, 2, 3] };
  const members = [1, 2, 3, 4].map(i => ({ sid: `s${i}`, index: i - 1, memberId: `m${i}`, displayName: `成员 ${i}`, kind: 'codeagent', aliases: [`m${i}`, `成员 ${i}`] }));
  const calls = [];
  const notes = [];
  const messages = [];
  let leaderTurn = 0;
  const dispatcher = {
    async dispatchGroupChatTurn(_id, args) {
      const ids = args.targetMemberIds || [];
      calls.push({ ids, args });
      const turnNum = calls.length;
      const results = ids.map(id => {
        const sid = members.find(m => m.memberId === id).sid;
        if (id === 'm1') {
          const turn = leaderTurns[Math.min(leaderTurn, leaderTurns.length - 1)];
          leaderTurn += 1;
          // 群聊卡片正文 = 回答文件；CLI 最终回复 = item.text
          if (turn.card) messages.push({ role: 'assistant', sid, turnNum, content: turn.card });
          return { sid, status: 'completed', text: turn.reply };
        }
        return { sid, status: 'completed', text: `${id} 完成` };
      });
      return { status: 'completed', turnNum, results };
    },
  };
  const engine = createSquadEngine({
    getHubDataDir: () => dir,
    meetingManager: { getMeeting: id => (id === 'g1' ? meeting : null) },
    getDispatcher: () => dispatcher,
    getMembers: () => members,
    ensureMemberReady: async () => {},
    interruptMeetingTurn: () => {},
    getOrchestrator: () => ({ state: { messages }, appendSystemNote: (_turn, text) => notes.push(text) }),
    sendToRenderer: () => {},
    logger: { warn: () => {}, log: () => {} },
  });
  const base = (id, args) => dispatcher.dispatchGroupChatTurn(id, args);
  const waitIdle = async () => {
    for (let i = 0; i < 400; i += 1) {
      const run = engine.view('g1').run;
      if (run && ['done', 'limit', 'stopped', 'error'].includes(run.status)) return run;
      await sleep(5);
    }
    throw new Error('squad run did not settle');
  };
  return { engine, calls, notes, base, waitIdle };
}

// 按提单里的真实样子：回答文件写结论、以「下面派工。」结尾；派工块（同时、三位成员）只在 CLI 回复里。
const CARD = '## 检查结论\n\n仓库结构已摸清，共三块要改：渲染层、协议层、测试。\n\n下面派工。';
const REPLY = '回答已写入回答文件。\n\n【派工·同时】\n@m2：改渲染层，交付改动说明和截图\n@m3：改协议层，补单测\n@m4：补端到端测试，交付命令和结果';

test('#1686 派工块只在 CLI 回复里、回答文件以「下面派工」结尾：照样派出，不提示「没有派工」', async () => {
  const t = setup({ leaderTurns: [{ card: CARD, reply: REPLY }, { card: '验收通过，结论如下。', reply: '验收通过' }] });
  t.engine.configure('g1', { enabled: true });
  await t.engine.userTurn('g1', { userInput: '先检查再派工' }, t.base);
  const run = await t.waitIdle();
  assert.equal(run.status, 'done');
  assert.deepEqual(t.calls.map(c => c.ids.join('+')), ['m1', 'm2+m3+m4', 'm1']);
  assert.match(t.calls[1].args.perMemberInput.m2, /改渲染层/);
  assert.match(t.calls[1].args.perMemberInput.m4, /端到端/);
  assert.ok(!t.notes.some(n => /没有派工/.test(n)), '不再误报没有派工：' + t.notes.join(' | '));
});

test('#1686 回答文件里有派工块时仍以回答文件为准（老行为不变）', async () => {
  const t = setup({ leaderTurns: [
    { card: '结论。\n【派工·依次】\n@m2：文件里的任务', reply: '【派工·依次】\n@m3：回复里的任务' },
    { card: '收口', reply: '收口' },
  ] });
  t.engine.configure('g1', { enabled: true });
  await t.engine.userTurn('g1', { userInput: '做事' }, t.base);
  await t.waitIdle();
  assert.deepEqual(t.calls.map(c => c.ids.join('+')), ['m1', 'm2', 'm1']);
  assert.match(t.calls[1].args.perMemberInput.m2, /文件里的任务/);
});

test('#1686 两处都没有派工块：照旧直接答复，嘴上说派工时仍提示', async () => {
  const t = setup({ leaderTurns: [{ card: '下面派工。', reply: '已派给大家' }] });
  t.engine.configure('g1', { enabled: true });
  await t.engine.userTurn('g1', { userInput: '做事' }, t.base);
  const run = await t.waitIdle();
  assert.equal(run.status, 'done');
  assert.deepEqual(t.calls.map(c => c.ids.join('+')), ['m1']);
  assert.ok(t.notes.some(n => /没有派工/.test(n)));
});

// #2263 叠加：回答文件里的裸「## 分工」不能压过 CLI 回复里的正式【派工·同时】。
test('#1686+#2263 回答文件只有裸「## 分工」+ 非成员行、CLI 回复有【派工·同时】：取 CLI 回复且为同时', async () => {
  const t = setup({ leaderTurns: [
    { card: '## 检查结论\n已摸清。\n\n## 分工\n@前端团队：待联调', reply: REPLY },
    { card: '验收通过', reply: '验收通过' },
  ] });
  t.engine.configure('g1', { enabled: true });
  await t.engine.userTurn('g1', { userInput: '先检查再派工' }, t.base);
  await t.waitIdle();
  assert.deepEqual(t.calls.map(c => c.ids.join('+')), ['m1', 'm2+m3+m4', 'm1']);
  assert.ok(!t.notes.some(n => /前端团队/.test(n)), '不误报跳过：' + t.notes.join(' | '));
});

test('#1686+#2263 回答文件裸「## 分工」是摘要、CLI 回复有正式【派工·同时】：正式块优先，不降级为依次', async () => {
  const t = setup({ leaderTurns: [
    { card: '## 分工\n- @m2：前端渲染层\n- @m3：后端协议层', reply: REPLY },
    { card: '验收通过', reply: '验收通过' },
  ] });
  t.engine.configure('g1', { enabled: true });
  await t.engine.userTurn('g1', { userInput: '先检查再派工' }, t.base);
  await t.waitIdle();
  assert.deepEqual(t.calls.map(c => c.ids.join('+')), ['m1', 'm2+m3+m4', 'm1']);
  assert.match(t.calls[1].args.perMemberInput.m2, /交付改动说明和截图/);
});

test('#1686+#2263 两处都没有正式块：回落到回答文件里的裸标题', async () => {
  const t = setup({ leaderTurns: [
    { card: '派工（同时开工）\n@m2：甲\n@m3：乙', reply: '已写入回答文件' },
    { card: '收口', reply: '收口' },
  ] });
  t.engine.configure('g1', { enabled: true });
  await t.engine.userTurn('g1', { userInput: '做事' }, t.base);
  await t.waitIdle();
  assert.deepEqual(t.calls.map(c => c.ids.join('+')), ['m1', 'm2+m3', 'm1']);
});
