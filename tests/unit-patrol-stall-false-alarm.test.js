'use strict';
// 疑似停住误报（内源 #163、#52）：会话已经答完，侧栏却亮「疑似停住」、提示续跑。
// 根因：新版命令行多数回合只写 Stop 回执（stop_hook_summary）、回复带 end_turn，不再写 turn_duration；
// 判停器以前只认 turn_duration，答完的回合全落进「回复写到一半」，2 分钟后就报。
// 这里用和真实记录同形态的样本证明：答完的不报；真停住（回复半截、进程没了、工具卡住）照报；结束信号到了但挂着后台任务的按后台任务判。
const test = require('node:test'), assert = require('node:assert/strict');
const path = require('node:path'), os = require('node:os');
const BG_STARTED = task => ['Command running in background', `with ID: ${task}.`].join(' ');
const { summarize } = require('../core/auto-resume/transcript-state');
const { judgeStall, THRESHOLD } = require('../core/auto-resume/patrol-judge');
const { createResumeCandidatesService } = require('../main/resume-candidates-service');
const { interruptedByHubExit } = require('../core/resume-candidates');

const T0 = Date.parse('2026-12-04T13:17:00Z');
const MIN = 60_000;
const iso = ms => new Date(ms).toISOString();
const user = (text, at) => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content: [{ type: 'text', text }] } });
const toolUse = (id, at, input = {}) => ({ type: 'assistant', timestamp: iso(at), message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: 'Bash', input }] } });
const toolResult = (id, at, text = 'ok') => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
const thinking = (at, stop = 'end_turn') => ({ type: 'assistant', timestamp: iso(at), message: { role: 'assistant', stop_reason: stop, content: [{ type: 'thinking', thinking: '…' }] } });
const reply = (text, at, stop) => ({ type: 'assistant', timestamp: iso(at), message: { role: 'assistant', ...(stop !== undefined ? { stop_reason: stop } : {}), content: [{ type: 'text', text }] } });
const stopHook = at => ({ type: 'system', subtype: 'stop_hook_summary', timestamp: iso(at) });
const noise = at => [{ type: 'queue-operation', timestamp: iso(at) }, { type: 'last-prompt' }, { type: 'cost-state' }, { type: 'tools-used' }];
const after = (state, ms = 2 * 3600_000) => ({ now: state.lastAt + ms, processAlive: true });

// 真实记录同形态：工具 → 思考（end_turn）→ 正文（end_turn）→ Stop 回执 → 杂项。
const claudeDone = text => summarize([user('改一下', T0), toolUse('t1', T0 + 1000), toolResult('t1', T0 + 2000), thinking(T0 + 3000),
  reply(text, T0 + 3010, 'end_turn'), stopHook(T0 + 3300), ...noise(T0 + 3400)]);

test('误报样本：Claude 新版记录（只有 Stop 回执、没有 turn_duration）答完后不判停', () => {
  for (const text of ['📌 **改好了，测试全过，已提交。**', '[[hub:no-update]]', '方案见上，三处都改好了。']) {
    const state = claudeDone(text);
    assert.equal(state.lastKind, 'turn-end', text);
    assert.equal(state.turnEndSignal, 'marker');
    const v = judgeStall(state, after(state));
    assert.equal(v.stalled, false, text); assert.equal(v.code, 'delivered', text);
  }
});

test('Stop 回执只说明这一轮说完了：压缩后继续、等结果没叫醒、阶段汇报后停照旧能抓（审查 P0）', () => {
  const cases = [
    ['不需要重跑，接着等负责人验收。\n\n[[hub:compact-continue]]', 'compact'],
    ['我这边暂时没有在途的取数，等他的结果或新问题。', 'wait-lost'],
    ['收到后我再更新一轮。', 'wait-lost'],
    ['接下来我会接着改第二步。', 'stage-stop'],
  ];
  for (const [text, cause] of cases) {
    const state = claudeDone(text);
    const v = judgeStall(state, after(state));
    assert.equal(v.stalled, true, text); assert.equal(v.cause, cause, text);
  }
  // 自己定时回来的：组队成员也按 30 分钟判，不放宽到 teamWait
  const selfTimed = claudeDone('远端任务已提交，过10分钟后我回来查结果。');
  const v = judgeStall(selfTimed, { ...after(selfTimed, 60 * MIN), role: 'member' });
  assert.equal(v.stalled, true); assert.equal(v.thresholdMs, THRESHOLD.wait);
  // 压缩前回合已结束：压缩分支也认引擎报的后台任务数（审查 P1：以前只看记录里的后台任务）
  const compacted = summarize([user('x', T0), reply('等远端结果出来再看。', T0 + 1000, 'end_turn'), stopHook(T0 + 1100),
    { type: 'system', subtype: 'compact_boundary', timestamp: iso(T0 + 2000) }]);
  assert.equal(compacted.lastKind, 'compact'); assert.equal(compacted.preCompactKind, 'turn-end');
  assert.equal(judgeStall(compacted, after(compacted)).cause, 'wait-lost');
  assert.equal(judgeStall(compacted, { ...after(compacted), backgroundTasks: 1 }).code, 'delivered');
});

test('异常收尾样本：报错、截断、拒答、Hub 退出时的中断，后面跟着结束标记也照报（审查 P0）', () => {
  const apiErr = { type: 'assistant', isApiErrorMessage: true, timestamp: iso(T0 + 1000), message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 529 overloaded' }] } };
  const e1 = summarize([user('x', T0), apiErr, stopHook(T0 + 1100), stopHook(T0 + 1200)]);
  assert.equal(e1.lastKind, 'api-error', '双 Stop 回执不能把报错顶掉');
  assert.equal(judgeStall(e1, after(e1)).cause, 'api-error');
  for (const stop of ['max_tokens', 'refusal']) {
    const st = summarize([user('x', T0), reply('写到一半', T0 + 1000, stop), stopHook(T0 + 1100)]);
    assert.equal(st.lastKind, 'partial-reply', stop); assert.equal(st.cutOff, true, stop);
    const v = judgeStall(st, { ...after(st), turnCompletedAt: st.lastAt + 50 });
    assert.equal(v.stalled, true, stop); assert.equal(v.cause, 'partial-reply', stop);
  }
  const intr = summarize([user('x', T0), reply('正在改', T0 + 1000, null), user('[Request interrupted by user]', T0 + 2000), stopHook(T0 + 2100)]);
  assert.equal(intr.lastKind, 'interrupted'); assert.equal(intr.lastAt, T0 + 2000);
  assert.equal(interruptedByHubExit(intr, { quitStartedAt: T0 + 1500 }), true, '标记不破坏 Hub 退出核对');
  const v = judgeStall(intr, { ...after(intr), hubExitInterrupt: true, interruption: 'hub-restart' });
  assert.equal(v.stalled, true); assert.equal(v.cause, 'hub-restart');
  assert.equal(judgeStall(intr, after(intr)).code, 'user-stop', '用户自己按的 Esc 仍不报');
  // 缺时间戳的记录继承前一条的时间
  const noTs = summarize([user('x', T0), reply('写到一半', T0 + 1000, null), { type: 'system', subtype: 'stop_hook_summary' }]);
  assert.equal(noTs.lastAt, T0 + 1000);
});

test('误报样本：Stop 回执还没写、只有回复自带 end_turn 也算答完；CodeAgent 记录不写结束原因时认 Hub 收到的完成事件', () => {
  const soft = summarize([user('x', T0), reply('改好了，已提交。', T0 + 1000, 'end_turn')]);
  assert.equal(soft.lastKind, 'turn-end'); assert.equal(soft.turnEndSignal, 'reply');
  assert.equal(judgeStall(soft, after(soft)).code, 'delivered');
  // CodeAgent：回复没有 stop_reason、没有结束标记，仅凭记录像「写到一半」。
  const ca = summarize([user('x', T0), reply('改好了，已提交。', T0 + 1000, null)]);
  assert.equal(ca.lastKind, 'partial-reply');
  assert.equal(judgeStall(ca, { ...after(ca), kind: 'codeagent' }).stalled, true, '没有完成事件：仍按回复半截判（不放过真停住）');
  const done = judgeStall(ca, { ...after(ca), kind: 'codeagent', turnCompletedAt: ca.lastAt + 400 });
  assert.equal(done.stalled, false); assert.equal(done.code, 'delivered');
  // 有完成事件也只说明这一轮说完了：末段「等结果」照样按等结果判（30 分钟线）
  const waitSaid = summarize([user('x', T0), reply('要等这一轮实验结果才能确认。', T0 + 1000, null)]);
  const ws = judgeStall(waitSaid, { ...after(waitSaid), kind: 'codeagent', turnCompletedAt: waitSaid.lastAt + 200 });
  assert.equal(ws.cause, 'wait-lost'); assert.equal(ws.thresholdMs, THRESHOLD.wait);
});

test('真停住样本照报：回复写一半、写到长度上限截断、进程没了、工具卡住、完成事件之后又来了消息', () => {
  const half = summarize([user('x', T0), toolUse('t1', T0 + 1000), toolResult('t1', T0 + 2000), reply('先看第一个文件，接着', T0 + 3000)]);
  const v1 = judgeStall(half, after(half));
  assert.equal(v1.stalled, true); assert.equal(v1.cause, 'partial-reply');
  // 完成事件是上一轮的（早于这条半截回复）：不算
  assert.equal(judgeStall(half, { ...after(half), turnCompletedAt: half.lastAt - 10 * MIN }).cause, 'partial-reply');
  const cut = summarize([user('x', T0), reply('很长的回复……', T0 + 1000, 'max_tokens')]);
  assert.equal(cut.cutOff, true);
  assert.equal(judgeStall(cut, { ...after(cut), turnCompletedAt: cut.lastAt + 100 }).cause, 'partial-reply', '截断的就算 Hub 当成答完也要报');
  const tool = summarize([user('x', T0), toolUse('t1', T0 + 1000)]);
  assert.equal(judgeStall(tool, after(tool)).code, 'tool-running', '工具还在跑：进程活着不报');
  const toolDead = judgeStall(tool, { ...after(tool), processAlive: false });
  assert.equal(toolDead.stalled, true); assert.equal(toolDead.cause, 'cli-reopen');
  const unanswered = summarize([user('x', T0), toolUse('t1', T0 + 1000), toolResult('t1', T0 + 2000)]);
  assert.equal(judgeStall(unanswered, { ...after(unanswered), turnCompletedAt: unanswered.lastAt - 1 }).cause, 'not-started', '工具结果回来没下文：完成事件不改判');
  const msgLate = summarize([user('x', T0), reply('好了', T0 + 1000, 'end_turn'), stopHook(T0 + 1100), user('再改一处', T0 + 5 * MIN)]);
  assert.equal(judgeStall(msgLate, { ...after(msgLate), turnCompletedAt: T0 + 1100 }).cause, 'not-started', '答完后又送来消息却没开工：照报');
  // 判停线不变：回复半截 2 分钟
  assert.equal(judgeStall(half, { now: half.lastAt + THRESHOLD.fault - 1000 }).code, 'below-threshold');
});

test('边界：结束信号到了但挂着后台任务——进程活着正常等待，进程没了要报', () => {
  const bgLaunch = toolUse('u1', T0 + 1000, { command: 'sleep 600', run_in_background: true });
  const bgRes = toolResult('u1', T0 + 1500, BG_STARTED('b1'));
  const state = summarize([user('跑', T0), bgLaunch, bgRes, reply('挂上了，跑完会自动叫醒我。', T0 + 2000, 'end_turn'), stopHook(T0 + 2100)]);
  assert.equal(state.bgPending, 1);
  assert.equal(judgeStall(state, after(state)).code, 'waiting-background');
  const gone = judgeStall(state, { ...after(state), processAlive: false });
  assert.equal(gone.stalled, true); assert.equal(gone.cause, 'cli-reopen');
  // 引擎（原生会话）报的后台任务 / 子 Agent 数也算
  const plain = claudeDone('后台子任务在跑，跑完叫醒我。');
  assert.equal(judgeStall(plain, { ...after(plain), backgroundTasks: 2 }).code, 'waiting-background');
  assert.equal(judgeStall(plain, { ...after(plain), backgroundTasks: 2, processAlive: false }).stalled, true);
});

test('主进程接线：只把本回合的完成事件交给判停（之后又开了新回合的不算），并带上引擎报的后台任务数', () => {
  const sessions = new Map();
  const sessionManager = { sessions, getAllSessions: () => [], isHostShellActive: () => false };
  const svc = createResumeCandidatesService({ ipcMain: { handle: () => {} }, dataDir: path.join(os.tmpdir(), 'hub-m10-facts'),
    sessionManager, setTimer: () => null, setRepeat: () => null });
  const facts = id => svc.service.factsOf(id);
  sessions.set('a', { pty: {}, agentTurnStartedAt: 100, agentTurnCompletedAt: 200, info: { nativeBackgroundTasks: 1 } });
  sessions.set('b', { pty: {}, agentTurnStartedAt: 300, agentTurnCompletedAt: 200, agentTurnActive: true, info: {} });
  assert.equal(facts('a').turnCompletedAt, 200); assert.equal(facts('a').backgroundTasks, 1);
  assert.equal(facts('b').turnCompletedAt, 0);
});

test('主进程记「正常答完」：失败、中止、截断 / 拒答、Stop 后 30 秒兜底不算；漏了开工钩子的完成事件照样记（审查 P1）', () => {
  const { SessionManager } = require('../core/session-manager');
  const note = SessionManager.prototype.noteAgentTurnFinished;
  const mk = (extra = {}) => { const s = { agentTurnActive: true, agentTurnStartedAt: 100, info: {}, ...extra }; return { s, ctx: { sessions: new Map([['a', s]]), emit: () => {}, _toPublic: x => x } }; };
  const run = (event, extra) => { const { s, ctx } = mk(extra); note.call(ctx, 'a', event); return s; };
  assert.equal(run({ completedAt: 200 }).agentTurnCompletedAt, 200);
  assert.equal(run({ completedAt: 200, stopReason: 'end_turn' }).agentTurnCompletedAt, 200);
  for (const ev of [{ failedAt: 200 }, { abortedAt: 200 }, { completedAt: 200, stopReason: 'refusal' }, { completedAt: 200, stopReason: 'max_tokens' },
    { completedAt: 200, message: 'stop-hook-settled' }]) assert.equal(run(ev).agentTurnCompletedAt, undefined, JSON.stringify(ev));
  const noStart = run({ completedAt: 200 }, { agentTurnActive: false, agentTurnStartedAt: 0 });
  assert.equal(noStart.agentTurnCompletedAt, 200, '没收到开工钩子也记答完时刻');
  assert.equal(run({ completedAt: 50 }).agentTurnCompletedAt, undefined, '早于本回合开始的旧事件不记');
});

test('结束标记前不是正常回复时保留原判：工具没返回、工具结果没下文、消息没开工、通知没回应、压缩、pause_turn（审查 r3 P1）', () => {
  const tool = summarize([user('x', T0), toolUse('t1', T0 + 1000), stopHook(T0 + 1100)]);
  assert.equal(tool.lastKind, 'tool-pending');
  assert.equal(judgeStall(tool, after(tool)).code, 'tool-running');
  const toolDead = judgeStall(tool, { ...after(tool), processAlive: false });
  assert.equal(toolDead.stalled, true); assert.equal(toolDead.cause, 'cli-reopen');
  const res = summarize([user('x', T0), toolUse('t1', T0 + 1000), toolResult('t1', T0 + 2000), stopHook(T0 + 2100)]);
  assert.equal(res.lastKind, 'tool-result-unanswered'); assert.equal(judgeStall(res, after(res)).cause, 'not-started');
  const msg = summarize([user('x', T0), reply('好了', T0 + 1000, 'end_turn'), stopHook(T0 + 1100), user('再改一处', T0 + 2000), stopHook(T0 + 2100)]);
  assert.equal(msg.lastKind, 'message-unanswered'); assert.equal(judgeStall(msg, after(msg)).cause, 'not-started');
  const note = summarize([user('x', T0), reply('好了', T0 + 1000, 'end_turn'), user('<task-notification>\n<task-id>b9</task-id>\n<status>completed</status>\n</task-notification>', T0 + 2000), stopHook(T0 + 2100)]);
  assert.equal(note.lastKind, 'notification-unanswered'); assert.equal(judgeStall(note, after(note)).cause, 'wait-lost');
  const midCompact = summarize([user('x', T0), toolUse('t1', T0 + 1000), { type: 'system', subtype: 'compact_boundary', timestamp: iso(T0 + 2000) }, stopHook(T0 + 2100)]);
  assert.equal(midCompact.lastKind, 'compact'); assert.equal(midCompact.preCompactKind, 'tool-pending');
  assert.equal(judgeStall(midCompact, after(midCompact)).cause, 'compact');
  const doneCompact = summarize([user('x', T0), reply('改好了。', T0 + 1000, 'end_turn'), stopHook(T0 + 1100), { type: 'system', subtype: 'compact_boundary', timestamp: iso(T0 + 2000) }, stopHook(T0 + 2100)]);
  assert.equal(doneCompact.preCompactKind, 'turn-end'); assert.equal(judgeStall(doneCompact, after(doneCompact)).code, 'delivered');
  const paused = summarize([user('x', T0), reply('先查到这里', T0 + 1000, 'pause_turn'), stopHook(T0 + 1100)]);
  assert.equal(paused.lastKind, 'partial-reply'); assert.equal(paused.cutOff, true);
  assert.equal(judgeStall(paused, { ...after(paused), turnCompletedAt: paused.lastAt + 50 }).cause, 'partial-reply');
  // 挂着后台任务压缩、进程没了：报 CLI 重开
  const bgc = summarize([user('x', T0), reply('改好了。', T0 + 1000, 'end_turn'), stopHook(T0 + 1100), { type: 'system', subtype: 'compact_boundary', timestamp: iso(T0 + 2000) }]);
  assert.equal(judgeStall(bgc, { ...after(bgc), backgroundTasks: 1, processAlive: false }).cause, 'cli-reopen');
});

test('续跑后只回「No response requested.」：按续跑没接上（送达没开工）判（审查 r3 P2-2）', () => {
  const st = summarize([user('【Hub 续跑】继续', T0), reply('No response requested.', T0 + 1000, 'end_turn'), stopHook(T0 + 1100)]);
  assert.equal(st.lastKind, 'message-unanswered');
  const v = judgeStall(st, after(st)); assert.equal(v.stalled, true); assert.equal(v.cause, 'not-started');
});

test('原生会话的中断 / 失败、结果帧带异常 stop_reason 都不记答完（审查 r3 P1）', () => {
  const { SessionManager } = require('../core/session-manager');
  const note = SessionManager.prototype.noteAgentTurnFinished;
  const run = event => { const s = { agentTurnActive: true, agentTurnStartedAt: 100, info: {} }; note.call({ sessions: new Map([['a', s]]), emit: () => {}, _toPublic: x => x }, 'a', event); return s; };
  assert.equal(run({ status: 'interrupted', completedAt: 200 }).agentTurnCompletedAt, undefined);
  assert.equal(run({ status: 'failed', completedAt: 200 }).agentTurnCompletedAt, undefined);
  assert.equal(run({ status: 'completed', completedAt: 200, result: { stop_reason: 'max_tokens' } }).agentTurnCompletedAt, undefined);
  assert.equal(run({ status: 'completed', completedAt: 200, result: { stop_reason: 'end_turn' } }).agentTurnCompletedAt, 200);
});
