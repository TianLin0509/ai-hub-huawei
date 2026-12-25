'use strict';
// #3079：小队闲置久了（成员被自动休眠）以后，负责人派工「成功」，成员却都没收到，有时要重开 Hub 才恢复（用户在 395）。
// 真实语义：SessionManager.suspendSession 把休眠会话从内存里删掉（getSession → undefined），只留磁盘会话记录。
// 旧代码两处断：
//   1) 小队成员名单只按内存列（groupMembersForMeeting），休眠成员整个不在名单里：负责人提示词里看不到它们，
//      负责人凭上下文写的「@m2：…」被当成「没对上群成员」跳过，这一轮静默结束；负责人也休眠时小队整个被绕过。
//   2) 派工前的唤醒（loop-engine ensureMemberReady）只对三类工作流群按会话记录恢复，小队群干等 30 秒后抛英文错误，
//      整批不发，群里只有一句「任务派发出错」。
// 这里用真实的派发器名单（groupRosterWithDormant）、真实的 ensureMemberReady 和真实的小队引擎，接线与 main.js 相同；
// 只把「这一棒的回答」换成固定文字（成员必须醒着才算收到）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const quiet = { log() {}, warn() {}, error() {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function fixture(t, { dormant = ['s2', 's3'], resumeFails = [], lowMemoryFor = [], leaderTimeoutFirst = false } = {}) {
  const gc = require('../core/group-chat-orchestrator');
  const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
  const { createLoopEngine } = require('../main/groupchat/loop-engine');
  const { createSquadEngine } = require('../main/groupchat/squad-engine');
  // 与 #885 用例同样隔开：派发器建起来时不初始化真实的终端发送、不读回答文件。
  const watcher = require('../core/group-chat-watcher');
  const answers = require('../core/group-answer-files');
  const origEnabled = answers.enabled, origInit = watcher.init;
  answers.enabled = () => false; watcher.init = () => {};
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-3079-'));
  t.after(() => { answers.enabled = origEnabled; watcher.init = origInit; fs.rmSync(dataDir, { recursive: true, force: true }); });
  const meeting = { id: 'meet-' + path.basename(dataDir), title: '小队', groupChat: true, subSessions: ['s1', 's2', 's3'],
    participants: [0, 1, 2], slotSpecs: [{ memberId: 'm1' }, { memberId: 'm2' }, { memberId: 'm3' }] };
  // 磁盘会话记录（session-store 落盘的字段：hubId、meetingId、kind、title、休眠原因）。
  const metas = Object.fromEntries([1, 2, 3].map(i => [`s${i}`, { hubId: `s${i}`, meetingId: meeting.id, kind: 'claude',
    title: `成员 ${i}`, status: 'dormant', suspendReason: 'tier-idle' }]));
  const sessions = new Map();
  const awake = sid => sessions.set(sid, { id: sid, kind: 'claude', title: metas[sid].title, status: 'idle', meetingId: meeting.id });
  for (const sid of meeting.subSessions) awake(sid);
  const sessionManager = { getSession: sid => sessions.get(sid), getGroupChatReady: () => true, writeToSession() {},
    getNativeClaude: () => null, getNativeCodex: () => null };
  const loadSessionMeta = sid => metas[sid] || null;
  const resumed = [];
  let onResume = () => {};
  const resumeSession = async meta => {
    resumed.push(meta.hubId);
    onResume(meta.hubId);
    if (resumeFails.includes(meta.hubId)) return false;
    awake(meta.hubId);
    return true;
  };
  const tap = new EventEmitter(); tap.clearStreamingBuf = () => {}; tap.clearLastTokens = () => {};
  const dispatcher = createGroupChatDispatcher({ meetingManager: { getMeeting: id => (id === meeting.id ? meeting : null) },
    groupchat: { ...gc, buildSystemPromptText: () => '' }, getHubDataDir: () => dataDir, loadSessionMeta, sessionManager,
    logger: quiet, sendToRenderer() {}, transcriptTap: tap, isCodexBaseKind: () => false, maybeAutoTitleMeetingFromPrompt() {} });
  const loop = createLoopEngine({ getDispatcher: () => dispatcher, getOrchestrator: () => null, meetingManager: { getMeeting: () => meeting },
    sessionManager, resumeSession, loadSessionMeta, logger: quiet });
  // 这一棒的回答：负责人第一棒派工、第二棒收口；成员醒着（在内存里）才算收到，休眠的按「没送到」。
  const calls = [];
  let leaderTurn = 0, leaderTimedOut = false;
  const restarts = [];
  const leaderReplies = ['分两路做。\n【派工·同时】\n@m2：查一下登录报错\n@m3：整理复现步骤', '都交回了，结论如下。'];
  const turnRunner = {
    async dispatchGroupChatTurn(_id, args) {
      const ids = args.targetMemberIds || [];
      calls.push({ ids, input: args.userInput, perMember: args.perMemberInput || null });
      const results = ids.map(mid => {
        const sid = meeting.subSessions[Number(mid.slice(1)) - 1];
        const s = sessions.get(sid);
        if (!s || s.status === 'dormant') return { sid, status: 'errored', reason: 'member_suspended' };
        if (mid === 'm1' && leaderTimeoutFirst && !leaderTimedOut) { leaderTimedOut = true; return { sid, status: 'errored', reason: 'response_timeout' }; }
        if (mid === 'm1') return { sid, status: 'completed', text: leaderReplies[Math.min(leaderTurn++, leaderReplies.length - 1)] };
        return { sid, status: 'completed', text: `${mid} 已完成` };
      });
      return { status: 'completed', turnNum: calls.length, results };
    },
  };
  const notes = [];
  // 与 main.js 的小队接线相同：名单 = 醒着 + 按会话记录补进来的休眠成员；派工前按会话记录唤醒。
  const squad = createSquadEngine({
    getHubDataDir: () => dataDir,
    meetingManager: { getMeeting: id => (id === meeting.id ? meeting : null) },
    getDispatcher: () => turnRunner,
    // 旧版派发器没有这份名单时退回旧接线（只按内存列成员），旧代码上跑出来的就是用户看到的行为，而不是一个缺函数的报错。
    getMembers: m => (dispatcher.groupRosterWithDormant ? dispatcher.groupRosterWithDormant(m) : dispatcher.groupMembersForMeeting(m, { includeDormant: true })),
    ensureMemberReady: (m, memberId) => loop.ensureMemberReady(m, memberId, { restoreSaved: true,
      beforeRestore: meta => (lowMemoryFor.includes(meta.hubId) ? 'member_wake_low_memory' : null) }),
    getOrchestrator: () => ({ appendSystemNote: (_turn, text) => notes.push(text) }),
    logger: quiet,
    // 与 main.js 同口径：重启只对在内存里的会话有效（休眠的会话重启会被拒）。
    restartSession: async sid => { restarts.push(sid); return sessions.has(sid) ? { ok: true } : { ok: false, message: '会话不存在或已经休眠' }; },
    leaderNeedsRestart: async sid => sessions.has(sid),
    isSessionLive: sid => sessions.has(sid),
  });
  squad.configure(meeting.id, { enabled: true, leaderMemberId: 'm1', maxRounds: 3 });
  // 闲置被休眠：从内存里删掉，只剩磁盘记录（和 suspendSession 一样）。
  for (const sid of dormant) sessions.delete(sid);
  const waitIdle = async () => {
    for (let i = 0; i < 400; i += 1) {
      const run = squad.view(meeting.id).run;
      if (run && ['done', 'limit', 'stopped', 'error'].includes(run.status)) return run;
      await sleep(10);
    }
    throw new Error('小队这一轮没有结束：' + JSON.stringify(squad.view(meeting.id).run));
  };
  const say = text => squad.userTurn(meeting.id, { userInput: text }, (id, args) => turnRunner.dispatchGroupChatTurn(id, args));
  return { dataDir, meeting, squad, calls, notes, resumed, sessions, restarts, say, waitIdle, onResume: fn => { onResume = fn; } };
}

test('#3079 成员闲置被休眠后，负责人派工：两位成员都被唤醒并收到任务，负责人提示词里列着它们，没有「没对上群成员」', { timeout: 20000 }, async t => {
  const f = fixture(t);
  const at = Date.now();
  await f.say('帮我查一下登录为什么报错');
  const run = await f.waitIdle();
  assert.ok(Date.now() - at < 5000, `不干等 30 秒唤醒宽限：用了 ${Date.now() - at} ms`);
  assert.match(f.calls[0].input, /@m2/, '负责人提示词里列着休眠的成员 m2');
  assert.match(f.calls[0].input, /@m3/, '负责人提示词里列着休眠的成员 m3');
  assert.deepEqual(f.resumed.sort(), ['s2', 's3'], '派工前按会话记录唤醒两位休眠成员');
  const memberCall = f.calls.find(c => c.ids.includes('m2') || c.ids.includes('m3'));
  assert.ok(memberCall, `成员这一棒要派出去：${JSON.stringify(f.calls.map(c => c.ids))}，群里提示：${f.notes.join(' | ')}`);
  assert.deepEqual(memberCall.ids.sort(), ['m2', 'm3']);
  assert.ok(!f.notes.some(n => /没对上群成员|任务派发出错|没能交回/.test(n)), '群里不出现跳过或派发出错：' + f.notes.join(' | '));
  const back = f.calls.find(c => /【Hub 交回/.test(c.input || ''));
  assert.ok(back, '成员交回负责人');
  assert.match(back.input, /m2[^\n]*已交回/);
  assert.match(back.input, /m3[^\n]*已交回/);
  assert.equal(run.status, 'done');
});

test('#3079 负责人自己也休眠了：小队照常走（先唤醒负责人），而不是绕过小队当普通群聊发', { timeout: 20000 }, async t => {
  const f = fixture(t, { dormant: ['s1', 's2', 's3'] });
  await f.say('帮我查一下登录为什么报错');
  await f.waitIdle();
  assert.deepEqual(f.calls[0].ids, ['m1'], '第一棒只发给负责人');
  assert.match(f.calls[0].input, /【派工·/, '负责人收到的是小队提示词（含派工格式），不是用户原话');
  assert.deepEqual(f.resumed.sort(), ['s1', 's2', 's3']);
  assert.ok(f.calls.some(c => c.ids.includes('m2') && c.ids.includes('m3')), '成员收到任务');
});

test('#3079 某位成员唤醒失败：其余成员照常派出；失败的写成人话交回负责人和群里，不再整批「任务派发出错」', { timeout: 20000 }, async t => {
  const f = fixture(t, { resumeFails: ['s3'] });
  const at = Date.now();
  await f.say('帮我查一下登录为什么报错');
  await f.waitIdle();
  assert.ok(Date.now() - at < 5000, `唤醒失败当场报，不干等：用了 ${Date.now() - at} ms`);
  const memberCall = f.calls.find(c => c.ids.includes('m2'));
  assert.ok(memberCall, 'm2 照常收到任务');
  assert.deepEqual(memberCall.ids, ['m2'], '唤醒失败的 m3 不在这次发送里');
  const note = f.notes.find(n => /@成员 3/.test(n));
  assert.ok(note, '群里点名 m3 没完成：' + f.notes.join(' | '));
  assert.match(note, /在休眠，没能唤醒，任务没送到/);
  assert.doesNotMatch(note, /任务派发出错|workflow|restore/i);
  const back = f.calls.find(c => /【Hub 交回/.test(c.input || ''));
  assert.match(back.input, /m2[^\n]*已交回/);
  assert.match(back.input, /m3[^\n]*没有完成（它在休眠，没能唤醒，任务没送到；可在侧栏点开它唤醒后，让负责人重新派工）/);
});

test('#3079 唤醒前守内存下限：到下限的成员不唤醒，人话原因退回负责人，其余照常派出', { timeout: 20000 }, async t => {
  const f = fixture(t, { lowMemoryFor: ['s3'] });
  await f.say('帮我查一下登录为什么报错');
  await f.waitIdle();
  assert.ok(!f.resumed.includes('s3'), '内存不够时不去唤醒 s3');
  assert.deepEqual(f.calls.find(c => c.ids.includes('m2')).ids, ['m2']);
  const back = f.calls.find(c => /【Hub 交回/.test(c.input || ''));
  assert.match(back.input, /m3[^\n]*没有完成（它在休眠，电脑可用内存不够，没有唤醒它/);
});

test('#3079 内存闸门口径：高配档（没有内存下限）放行；轻载档可用内存减去预估占用低于下限才拦', () => {
  const { wakeBlocked } = require('../core/squad-wake-gate');
  const tier = require('../core/hardware-tier');
  const GB = 1024 ** 3;
  assert.equal(wakeBlocked({ policy: tier.HIGH_POLICY, memory: { freeBytes: 0.5 * GB }, kind: 'claude' }), null);
  assert.equal(wakeBlocked({ policy: tier.TABLE.light, memory: { freeBytes: 8 * GB }, kind: 'claude' }), null);
  assert.equal(wakeBlocked({ policy: tier.TABLE.light, memory: { freeBytes: 2.6 * GB }, kind: 'claude' }), 'member_wake_low_memory');
  assert.equal(wakeBlocked({ policy: tier.TABLE.light, memory: { freeBytes: null }, kind: 'claude' }), null, '读不到内存不拦');
  // CodeAgent 卡片成员按卡片估算：3.5 GB 可用时 3.5−0.5=3.0 ≥ 2.5 放行；按终端估算（1.8）会被错拦（审查 P1-5）。
  assert.equal(wakeBlocked({ policy: tier.TABLE.light, memory: { freeBytes: 3.5 * GB }, kind: 'codeagent', runMode: 'serve' }), null);
  assert.equal(wakeBlocked({ policy: tier.TABLE.light, memory: { freeBytes: 3.5 * GB }, kind: 'codeagent' }), 'member_wake_low_memory');
});

test('#3079 负责人也休眠且内存不够：小队就地停下说明原因，不再交给派发器（派发器那条唤醒不经内存闸门）', { timeout: 20000 }, async t => {
  const f = fixture(t, { dormant: ['s1', 's2', 's3'], lowMemoryFor: ['s1'] });
  const res = await f.say('帮我查一下登录为什么报错');
  assert.equal(f.calls.length, 0, '一棒都没发出');
  assert.ok(!f.resumed.includes('s1'));
  assert.match(String(res && res.reason), /电脑可用内存不够/);
  const run = f.squad.view(f.meeting.id).run;
  assert.equal(run.status, 'error');
  assert.match(run.note, /电脑可用内存不够/);
});

test('#3079 唤醒成员途中群被关掉（小队被停下）：唤醒完不再派工', { timeout: 20000 }, async t => {
  const f = fixture(t, { dormant: ['s2', 's3'] });
  f.onResume(sid => { if (sid === 's2') f.squad.stop(f.meeting.id, { quiet: true }); });
  await f.say('帮我查一下登录为什么报错');
  await sleep(200);
  assert.ok(!f.calls.some(c => c.ids.includes('m2') || c.ids.includes('m3')), '成员这一棒没有发出：' + JSON.stringify(f.calls.map(c => c.ids)));
});

test('#3079 负责人这一棒超时停下后闲置被休眠，再点「重启负责人」：按会话记录唤醒，不去重启一个已休眠的会话（原来必然报「会话不存在或已经休眠」）', { timeout: 20000 }, async t => {
  const f = fixture(t, { dormant: [], leaderTimeoutFirst: true });
  await f.say('帮我查一下登录为什么报错');
  let run = await f.waitIdle();
  assert.equal(run.status, 'error');
  assert.equal(run.recoverMode, 'restart-only', '超时按「只重启、不重发」停下');
  f.sessions.delete('s1');                        // 停下后闲置，负责人被休眠
  f.squad.resume(f.meeting.id);
  for (let i = 0; i < 200 && f.squad.view(f.meeting.id).run.status === 'leader'; i += 1) await sleep(10);
  run = f.squad.view(f.meeting.id).run;
  assert.deepEqual(f.restarts, [], '不调用重启');
  assert.ok(f.resumed.includes('s1'), '按会话记录唤醒负责人');
  assert.equal(run.status, 'stopped', '只重启、不重发：唤醒后停下等用户回话：' + run.note);
  assert.doesNotMatch(run.note, /没有成功|不存在|已经休眠/);
});

test('#3079 休眠负责人点「重启负责人」时唤醒失败：不报已重启，保留重试入口，不重发', { timeout: 20000 }, async t => {
  const f = fixture(t, { dormant: [], leaderTimeoutFirst: true, resumeFails: ['s1'] });
  await f.say('帮我查一下登录为什么报错');
  await f.waitIdle();
  f.sessions.delete('s1');
  const callsBefore = f.calls.length;
  f.squad.resume(f.meeting.id);
  for (let i = 0; i < 200 && f.squad.view(f.meeting.id).run.status === 'leader'; i += 1) await sleep(10);
  const run = f.squad.view(f.meeting.id).run;
  assert.equal(run.status, 'error', run.note);
  assert.equal(run.recoverable, true, '还能再点一次');
  assert.equal(f.calls.length, callsBefore, '没有重发');
  assert.doesNotMatch(run.note, /已重启/);
  assert.deepEqual(f.restarts, []);
});

// #3182：小队里移除一位成员再加回来，编号变了，负责人按原来的 @m3 派工找不到人。
function swapMember(f, index) {
  const { nextMeetingMemberId } = require('../main/ipc/meeting-create-handlers');
  const { meeting } = f;
  meeting.subSessions.splice(index, 1); meeting.slotSpecs.splice(index, 1);       // 与 remove-meeting-sub 相同：两张表一起去掉
  f.sessions.set('s9', { id: 's9', kind: 'claude', title: '新成员', status: 'idle', meetingId: meeting.id });
  const memberId = nextMeetingMemberId(meeting.slotSpecs, { fillGap: true });
  meeting.subSessions.push('s9'); meeting.slotSpecs.push({ memberId });
  return memberId;
}
test('#3182 移除成员再加回来：沿用原来的编号，负责人照旧编号派工能送到新成员', { timeout: 20000 }, async t => {
  for (const index of [2, 1]) {      // 移除最后一位（以前界面写成员 3、派工只认 m4）；移除中间一位（以前变成 m4）
    const f = fixture(t, { dormant: [] });
    await f.say('先做一轮'); await f.waitIdle();
    const old = `m${index + 1}`;
    assert.equal(swapMember(f, index), old);
    assert.equal(f.squad.view(f.meeting.id).members.find(m => m.label === '新成员')?.memberId, old, '派工名单里的编号和界面一致');
  }
});
test('#3182 已经对不上的老群：升级后派工名单按界面上的编号认人', { timeout: 20000 }, async t => {
  const f = fixture(t, { dormant: [] });
  await f.say('先做一轮'); await f.waitIdle();
  const { getOrchestrator } = require('../core/group-chat-orchestrator');
  swapMember(f, 2);
  const orch = getOrchestrator(f.dataDir, f.meeting.id);
  orch.state.memberIdsBySid.s9 = 'm4';
  assert.equal(f.squad.view(f.meeting.id).members.find(m => m.label === '新成员')?.memberId, 'm3');
  assert.equal(orch.state.memberIdsBySid.s1, 'm1');
});
test('#3182 移除的是负责人：新成员不会因为补号悄悄当上负责人', () => {
  const { nextMeetingMemberId } = require('../main/ipc/meeting-create-handlers');
  const left = [{ memberId: 'm2' }, { memberId: 'm3' }];
  assert.equal(nextMeetingMemberId(left, { fillGap: true, reserved: 'm1' }), 'm4');
  assert.equal(nextMeetingMemberId(left), 'm4', '没开小队：照旧往后排');
});
test('#3182 旧成员答过的卡片：新成员沿用编号后，标成历史，不会被新成员的重发盖掉', { timeout: 20000 }, async t => {
  const f = fixture(t, { dormant: [] });
  await f.say('先做一轮'); await f.waitIdle();
  const orch = require('../core/group-chat-orchestrator').getOrchestrator(f.dataDir, f.meeting.id);
  orch.state.messages.push({ id: 'a7-m3', role: 'assistant', sid: 's3', memberId: 'm3', turnNum: 7, content: '旧成员的回答', status: 'completed' });
  swapMember(f, 2);
  f.squad.view(f.meeting.id);
  assert.equal(orch.state.messages.find(m => m.id === 'a7-m3').memberReleased, true);
  assert.ok(orch.state.messages.filter(m => m.sid === 's1').every(m => !m.memberReleased));
});
