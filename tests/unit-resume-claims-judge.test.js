'use strict';
// HUB-H 只取只提醒的部分；P0 自动发、额度续跑、助理卡不移植。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { summarize, parseLines, readTailEntries } = require('../core/auto-resume/transcript-state');
const { judgeStall, THRESHOLD } = require('../core/auto-resume/patrol-judge');
const { claimResume, peekClaim, pruneClaims } = require('../core/auto-resume/claims');
const { looksLikeAskingUser } = require('../core/auto-resume/decide');
const T0 = Date.parse('2026-11-25T10:00:00Z');
const MIN = 60_000;
const iso = ms => new Date(ms).toISOString();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-patrol-'));
// 记录构造器
const user = (text, at, extra = {}) => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content: text }, ...extra });
const asst = (content, at, extra = {}) => ({ type: 'assistant', timestamp: iso(at), message: { role: 'assistant', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content }, ...extra });
const turnEnd = at => ({ type: 'system', subtype: 'turn_duration', timestamp: iso(at) });
const bgLaunch = (id, at) => asst([{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 600', run_in_background: true } }], at);
const bgResult = (id, task, at) => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `Command running in background with ID: ${task}. Output is being written to: x` }] } });
const notice = (task, status, at, extra = '') => user(`<task-notification>\n<task-id>${task}</task-id>\n<status>${status}</status>\n<summary>${extra}</summary>\n</task-notification>`, at);
const late = (state, ms = 2 * 3600_000) => ({ now: state.lastAt + ms });

const NOW = 1_800_000_000_000;
const wait = ms => new Promise(r => setTimeout(r, ms));
test('记录状态：回合正常结束、报错后停（网络 / 额度 / 登录）、回复半截、工具没返回、结果没下文、送达没开工、Esc 打断、调设置', () => {
  const s = es => summarize(es);
  assert.equal(s([user('做 A', T0), asst('做完了', T0 + 1000), turnEnd(T0 + 1100)]).lastKind, 'turn-end');
  const net = s([user('做 A', T0), asst('API Error: Connection lost mid-response.', T0 + 1000, { isApiErrorMessage: true }), turnEnd(T0 + 1100)]);
  assert.equal(net.lastKind, 'api-error'); assert.equal(net.errorClass, 'network');
  assert.equal(s([user('x', T0), asst("You've hit your session limit · resets 6:40pm", T0 + 1)]).errorClass, 'quota');
  assert.equal(s([user('x', T0), asst('OAuth token revoked · Please run /login', T0 + 1)]).errorClass, 'auth');
  assert.equal(s([user('x', T0), asst('写到一半', T0 + 1)]).lastKind, 'partial-reply');
  assert.equal(s([user('x', T0), asst([{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }], T0 + 1)]).lastKind, 'tool-pending');
  assert.equal(s([user('x', T0), { type: 'user', timestamp: iso(T0 + 2), message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }]).lastKind, 'tool-result-unanswered');
  assert.equal(s([asst('好', T0), turnEnd(T0 + 1), user('急需', T0 + 5)]).lastKind, 'message-unanswered');
  assert.equal(s([user('x', T0), asst('a', T0 + 1), user('[Request interrupted by user]', T0 + 2)]).lastKind, 'interrupted');
  assert.equal(s([asst('a', T0), turnEnd(T0 + 1), user('<local-command-stdout>Set model to Opus</local-command-stdout>', T0 + 2)]).lastKind, 'local-command');
  assert.equal(s([user('hook 注入', T0, { isMeta: true })]).lastKind, 'none');
});

test('记录状态：后台任务数按「启动 − 完成通知」算；「上个进程退出」通知清空并标 orphanExit；压缩前停在哪一步', () => {
  const base = [user('跑', T0), bgLaunch('u1', T0 + 1), bgResult('u1', 'b1', T0 + 2), bgLaunch('u2', T0 + 3), bgResult('u2', 'b2', T0 + 4), asst('挂上了', T0 + 5), turnEnd(T0 + 6)];
  assert.equal(summarize(base).bgPending, 2);
  assert.equal(summarize([...base, notice('b1', 'completed', T0 + 10)]).bgPending, 1);
  const orphan = summarize([...base, notice('__orphan_summary', 'stopped', T0 + 20, 'The previous Claude Code process exited. They have been marked stopped.')]);
  assert.equal(orphan.lastKind, 'notification-unanswered'); assert.equal(orphan.orphanExit, true); assert.equal(orphan.bgPending, 0);
  const afterEnd = summarize([user('x', T0), asst('做完了', T0 + 1), turnEnd(T0 + 2), user('This session is being continued from a previous conversation that ran out of context.', T0 + 3)]);
  assert.equal(afterEnd.lastKind, 'compact'); assert.equal(afterEnd.preCompactKind, 'turn-end');
  const mid = summarize([user('x', T0), asst([{ type: 'tool_use', id: 't', name: 'Read', input: {} }], T0 + 1), { type: 'system', subtype: 'compact_boundary', timestamp: iso(T0 + 2) }]);
  assert.equal(mid.lastKind, 'compact'); assert.equal(mid.preCompactKind, 'tool-pending');
  // until：只看这个时刻之前（离线回放用）
  assert.equal(summarize(base, { until: T0 + 4 }).lastKind, 'tool-pending');
});

test('判停：每种原因都有提醒、标签和证据；登录失效只提醒重新登录、额度用尽只显示等额度（都不给续跑）', () => {
  const st = es => summarize(es);
  const cases = [
    [st([user('x', T0), asst('API Error: 529 overloaded', T0 + 1, { isApiErrorMessage: true }), turnEnd(T0 + 2)]), 'api-error', '网络或服务端错误', 'remind'],
    [st([user('x', T0), asst('写到一半', T0 + 1)]), 'partial-reply', '回复半截', 'remind'],
    [st([asst('好', T0), turnEnd(T0 + 1), user('急需', T0 + 5)]), 'not-started', '送达未开工', 'remind'],
    [st([user('x', T0), asst([{ type: 'tool_use', id: 't', name: 'Read', input: {} }], T0 + 1), { type: 'system', subtype: 'compact_boundary', timestamp: iso(T0 + 2) }]), 'compact', '压缩后没接上', 'remind'],
    [st([user('x', T0), asst('统计数据正在瘦身后取回，要等结果出来才有结论。', T0 + 1), turnEnd(T0 + 2)]), 'wait-lost', '等结果没叫醒', 'remind'],
    [st([user('x', T0), asst('第一步改完了，接下来我会接着改第二步。', T0 + 1), turnEnd(T0 + 2)]), 'stage-stop', '阶段汇报后停', 'remind'],
    [st([user('x', T0), asst('OAuth token revoked · Please run /login', T0 + 1)]), 'login', '需重新登录', 'login'],
    [st([user('x', T0), asst("You've hit your 5-hour limit · resets 2:40pm", T0 + 1)]), 'quota', '等额度', 'quota'],
  ];
  for (const [state, cause, label, action] of cases) {
    const j = judgeStall(state, late(state));
    assert.equal(j.stalled, true, cause); assert.equal(j.cause, cause); assert.equal(j.label, label); assert.equal(j.action, action); assert.ok(j.evidence);
  }
  // Hub 重启 / CLI 重开：后台任务随上个进程退出（Claude 自己写的通知），或进程已退出时挂着后台任务。
  const orphan = st([user('跑', T0), asst('挂上了', T0 + 1), turnEnd(T0 + 2), notice('__orphan', 'stopped', T0 + 3, 'The previous Claude Code process exited.')]);
  assert.equal(judgeStall(orphan, { ...late(orphan), interruption: 'hub-restart' }).cause, 'hub-restart');
  assert.equal(judgeStall(orphan, late(orphan)).cause, 'cli-reopen');
  const bg = st([user('跑', T0), bgLaunch('u1', T0 + 1), bgResult('u1', 'b1', T0 + 2), asst('挂上了，跑完叫我', T0 + 3), turnEnd(T0 + 4)]);
  assert.equal(judgeStall(bg, { ...late(bg), processAlive: false }).cause, 'cli-reopen');
});

test('判停：排除清单——关闭、会话关了自动续跑、Esc / 停止意图、最近亲手操作、输入框有草稿、等授权、在等拍板、正在干活、挂着后台任务进程还活着、已交卷', () => {
  const half = summarize([user('x', T0), asst('写到一半', T0 + 1)]);
  const at = late(half);
  const code = facts => judgeStall(half, { ...at, ...facts }).code;
  assert.equal(code({ closed: true }), 'closed');
  assert.equal(code({ autoResumeDisabled: true }), 'session-disabled');
  assert.equal(code({ intent: { reason: 'esc' } }), 'user-stop');
  assert.equal(code({ userInputAt: at.now - 5 * MIN }), 'user-active');
  assert.equal(code({ userInputAt: half.lastAt + 1 }), 'user-active', '停住之后用户动过，就不是没人管');
  assert.equal(code({ draftPending: true }), 'draft');
  assert.equal(code({ needsInput: true }), 'needs-input');
  assert.equal(code({ turnActive: true }), 'working');
  assert.equal(judgeStall(summarize([user('x', T0), asst('a', T0 + 1), user('[Request interrupted by user]', T0 + 2)]), late({ lastAt: T0 })).code, 'user-stop');
  const ask = summarize([user('x', T0), asst('两个方向：\n1. 继续原方案（推荐）\n2. 暂停观察\n你回 1 或 2', T0 + 1), turnEnd(T0 + 2)]);
  assert.equal(judgeStall(ask, late(ask)).code, 'asking-user');
  const bg = summarize([user('跑', T0), bgLaunch('u1', T0 + 1), bgResult('u1', 'b1', T0 + 2), asst('挂上了，跑完会自动叫醒我', T0 + 3), turnEnd(T0 + 4)]);
  assert.equal(judgeStall(bg, { ...late(bg), processAlive: true }).code, 'waiting-background');
  const done = summarize([user('x', T0), asst('改好了，测试全过，已提交。', T0 + 1), turnEnd(T0 + 2)]);
  assert.equal(judgeStall(done, late(done)).code, 'delivered');
  const compactDone = summarize([user('x', T0), asst('改好了，已提交。', T0 + 1), turnEnd(T0 + 2), user('This session is being continued from a previous conversation that ran out of context.', T0 + 3)]);
  assert.equal(judgeStall(compactDone, late(compactDone)).code, 'delivered', '压缩前已交卷：压缩后安静是正常的');
  assert.equal(judgeStall(summarize([asst('a', T0), turnEnd(T0 + 1), user('<local-command-stdout>Set model</local-command-stdout>', T0 + 2)]), late({ lastAt: T0 })).code, 'user-active');
});

test('判停：阈值按类型——故障 2 分钟、进程退出 1 分钟、普通 5 分钟、负责人 / 成员 10 分钟、说了等结果 30 分钟；Codex / Antigravity 等一期只判进程退出', () => {
  const half = summarize([user('x', T0), asst('写到一半', T0 + 1)]);
  assert.equal(judgeStall(half, { now: half.lastAt + 1 * MIN }).code, 'below-threshold');
  assert.equal(judgeStall(half, { now: half.lastAt + THRESHOLD.fault }).stalled, true);
  const unanswered = summarize([asst('好', T0), turnEnd(T0 + 1), user('急需', T0 + 5)]);
  assert.equal(judgeStall(unanswered, { now: unanswered.lastAt + 6 * MIN }).stalled, true);
  assert.equal(judgeStall(unanswered, { now: unanswered.lastAt + 6 * MIN, role: 'lead' }).stalled, false, '负责人常合法地等成员');
  assert.equal(judgeStall(unanswered, { now: unanswered.lastAt + 11 * MIN, role: 'lead' }).stalled, true);
  const wait = summarize([user('x', T0), asst('要等这一轮实验结果才能确认。', T0 + 1), turnEnd(T0 + 2)]);
  assert.equal(judgeStall(wait, { now: wait.lastAt + 20 * MIN }).stalled, false);
  assert.equal(judgeStall(wait, { now: wait.lastAt + 31 * MIN }).stalled, true);
  assert.equal(judgeStall(half, { ...late(half), kind: 'gemini' }).code, 'backend-limited');
  const tool = summarize([user('x', T0), asst([{ type: 'tool_use', id: 't', name: 'Bash', input: {} }], T0 + 1)]);
  assert.equal(judgeStall(tool, { ...late(tool), kind: 'gemini', processAlive: false }).stalled, true, '进程退出照判');
  assert.equal(judgeStall(tool, { ...late(tool), processAlive: true }).code, 'tool-running');
  assert.equal(judgeStall(half, { ...late(half), kind: 'codex' }).code, 'backend-limited', 'Codex 一期只判进程退出（会话记录读法只接了 Claude）');
  assert.equal(judgeStall(half, { ...late(half), kind: 'codeagent' }).stalled, true, 'HUB-H：CodeAgent 记录与 Claude 同格式，同一套判停');
  assert.equal(judgeStall(half, { ...late(half), kind: 'codeagent-resume' }).stalled, true);
});

test('读记录末尾：截掉被切断的首行，按大小和修改时间缓存', () => {
  const dir = tmp(), file = path.join(dir, 't.jsonl');
  const lines = [user('早', T0), asst('好', T0 + 1), turnEnd(T0 + 2)].map(e => JSON.stringify(e));
  fs.writeFileSync(file, 'x'.repeat(5000) + '\n' + lines.join('\n') + '\n');
  const entries = readTailEntries(file, { bytes: lines.join('\n').length + 20 });
  assert.equal(entries.length, 3);
  assert.equal(readTailEntries(file, { bytes: lines.join('\n').length + 20 }), entries, '没变就用缓存');
  assert.deepEqual(parseLines('{"type":"api-request"}\nnot json\n{"type":"user"}'), [{ type: 'user' }]);
});

test('判停：组队成员 / 负责人等队友结果放宽判停线但不永久沉默；自己定时回来的照旧', () => {
  const said = '接下来等两件事：R5 跑完三项远端回归我按生效条件核对；X4a 六个种子的结果出齐，我做机理复核。';
  const state = summarize([user('x', T0), asst(said, T0 + 1), turnEnd(T0 + 2)]);
  for (const role of ['member', 'lead']) {
    const quiet = judgeStall(state, { now: state.lastAt + 60 * MIN, role });
    assert.equal(quiet.stalled, false, role); assert.equal(quiet.code, 'below-threshold', role);
    const lost = judgeStall(state, { now: state.lastAt + THRESHOLD.teamWait + MIN, role });
    assert.equal(lost.stalled, true, role); assert.equal(lost.cause, 'wait-lost'); assert.equal(lost.thresholdMs, THRESHOLD.teamWait);
  }
  const solo = judgeStall(state, { now: state.lastAt + 60 * MIN });
  assert.equal(solo.stalled, true); assert.equal(solo.cause, 'wait-lost'); assert.equal(solo.thresholdMs, THRESHOLD.wait);
  const selfTimed = summarize([user('x', T0), asst('远端任务已提交，过10分钟后我回来查远端任务的结果。', T0 + 1), turnEnd(T0 + 2)]);
  const st = judgeStall(selfTimed, { now: selfTimed.lastAt + 60 * MIN, role: 'member' });
  assert.equal(st.stalled, true, '自己定时回来却没挂轮询：成员也照常提醒'); assert.equal(st.thresholdMs, THRESHOLD.wait);
  // 故障类不受影响：成员报错后停住照样提醒。
  const err = summarize([user('x', T0), asst('API Error: 529 overloaded', T0 + 1, { isApiErrorMessage: true }), turnEnd(T0 + 2)]);
  assert.equal(judgeStall(err, { ...late(err), role: 'member' }).cause, 'api-error');
});

test('统一认领：先认领者发，其余跳过；跨实例（文件独占）生效；过期清理', () => {
  const dir = tmp();
  assert.deepEqual(claimResume(dir, 's1', 'hub-111', 'hub-restart'), { ok: true });
  const second = claimResume(dir, 's1', 'hub-111', 'auto-resume');
  assert.equal(second.ok, false);
  assert.equal(second.by, 'hub-restart');
  assert.equal(claimResume(dir, 's1', 'hub-222', 'auto-resume').ok, true, '另一次中断是新键');
  assert.equal(claimResume(dir, 's2', 'hub-111', 'auto-resume').ok, true, '另一个会话是新键');
  assert.equal(peekClaim(dir, 's1', 'hub-111').owner, 'hub-restart');
  assert.equal(pruneClaims(dir, { now: Date.now() + 15 * 24 * 3600_000 }), 3);
});

test('[返工2-3] 探针：编号选项 / 你回 X / 回 1 或 2 / 选哪个 / 要不要 → 在等拍板，不自动发、给按钮；普通收尾照发', () => {
  const asking = [
    '1. 继续原方案（推荐）／2. 暂停观察／你回 1 或 2 即可。',
    '两个方向：\n1. 继续原方案（推荐）\n2. 暂停观察',
    '① 先合入\n② 再观察一天\n建议选 ①',
    '方案一：保留\n方案二：删除\n推荐方案一',
    '我建议先修 P1。你回「好」我就开工',
    '回个数字就行',
    '你回 A 就行',
    '选哪个都可以，看你',
    '要不要顺手把日志也清了',
    '先跑仿真还是先写报告？',
    '用方案一还是方案二，等你一句话',
  ];
  for (const text of asking) {
    assert.equal(looksLikeAskingUser(text), true, '应判为在等拍板：' + text);
  }
  for (const text of ['已挂上', '测试全过，已提交 1e53b85d。', '改了 3 个文件：\n1. a.js\n2. b.js\n全部通过。', '还是失败了，我再查一下日志后继续。']) {
    assert.equal(looksLikeAskingUser(text), false, '不是在问：' + text);
  }
});

test('[P2 返工 1] 会话短租约带 token：同一时刻只有一个持有者（同通道两张卡也互斥）；同 token 续占；到期作废；归还认 token', () => {
  const { claimSession, releaseSession, renewSession, holdsSession, readLease } = require('../core/auto-resume/claims');
  const dir = tmp();
  const a = claimSession(dir, 's1', 'account-switch', { now: NOW });
  assert.equal(a.ok, true); assert.ok(a.token);
  const other = claimSession(dir, 's1', 'quota-resume', { now: NOW + 1000 });
  assert.equal(other.ok, false); assert.equal(other.by, 'account-switch', '换号优先：额度续跑不重复发'); assert.equal(other.until, NOW + 3 * 60_000);
  assert.equal(claimSession(dir, 's1', 'account-switch', { now: NOW + 2000 }).ok, false, '同一通道换了 token（另一张卡 / 另一次中断）也不放行');
  assert.equal(claimSession(dir, 's1', 'account-switch', { now: NOW + 2000, token: a.token }).ok, true, '同 token 续占可以');
  assert.equal(renewSession(dir, 's1', a.token, { now: NOW + 3000 }), true);
  assert.equal(holdsSession(dir, 's1', a.token, { now: NOW + 3000 }), true);
  assert.equal(claimSession(dir, 's2', 'quota-resume', { now: NOW }).ok, true, '别的会话不受影响');
  const late = claimSession(dir, 's1', 'soft-compact', { now: NOW + 3000 + 3 * 60_000 + 1 });
  assert.equal(late.ok, true, '3 分钟到期作废');
  assert.equal(renewSession(dir, 's1', a.token, { now: NOW + 3000 + 3 * 60_000 + 2 }), false, '过期的旧 token 续不上');
  assert.equal(releaseSession(dir, 's1', a.token), false, '旧 token 删不掉新租约');
  assert.equal(releaseSession(dir, 's1', 'soft-compact'), false, '只认 token，不认通道名');
  assert.equal(releaseSession(dir, 's1', late.token), true);
  assert.equal(readLease(dir, 's1'), null);
});

test('[P2 返工 1] 锁忙短重试再判定；租约读写出错兜住返回失败，不抛给通道', () => {
  const claims = require('../core/auto-resume/claims');
  const dir = tmp();
  claims.claimSession(dir, 's0', 'x', { now: NOW }); // 建目录
  const file = fs.readdirSync(path.join(dir, 'auto-resume', 'claims')).find(n => n.startsWith('lease-'));
  const lock = path.join(dir, 'auto-resume', 'claims', file + '.lock');
  fs.writeFileSync(lock, '');
  const t0 = Date.now();
  const busy = claims.claimSession(dir, 's0', 'y', { now: Date.now() });
  assert.equal(busy.ok, false); assert.equal(busy.by, 'busy'); assert.ok(Date.now() - t0 >= 400, '等过 5 × 100 ms 才判忙');
  fs.rmSync(lock);
  // 目录位置被一个文件占住：mkdir 抛 ENOTDIR / EEXIST 一类错误 → 返回失败。
  const bad = tmp(); fs.mkdirSync(path.join(bad, 'auto-resume'), { recursive: true }); fs.writeFileSync(path.join(bad, 'auto-resume', 'claims'), 'x');
  const r = claims.claimSession(bad, 's1', 'auto-resume', { now: NOW });
  assert.equal(r.ok, false); assert.equal(r.by, 'error'); assert.ok(r.error);
  assert.equal(claims.releaseSession(bad, 's1', 'tok'), false);
  assert.equal(claims.renewSession(bad, 's1', 'tok'), false);
});

test('[P2 认领] 两个 Hub 实例同时交接 / 取租约：靠锁文件只有一个成；崩溃遗留的旧锁 10 秒后清掉', () => {
  const claims = require('../core/auto-resume/claims');
  const dir = tmp();
  claimResume(dir, 's1', 'cli-1', 'auto-resume', { now: NOW });
  const file = fs.readdirSync(path.join(dir, 'auto-resume', 'claims')).find(n => n.endsWith('.json'));
  const lock = path.join(dir, 'auto-resume', 'claims', file + '.lock');
  fs.writeFileSync(lock, '');  // 另一个实例正持有锁
  assert.deepEqual(claims.handoffClaim(dir, 's1', 'cli-1', 'auto-resume', 'user-button-ready', { now: Date.now() }), { ok: false, by: 'busy' });
  assert.equal(peekClaim(dir, 's1', 'cli-1').owner, 'auto-resume', '没改');
  const old = new Date(Date.now() - 60_000); fs.utimesSync(lock, old, old);
  assert.equal(claims.handoffClaim(dir, 's1', 'cli-1', 'auto-resume', 'user-button-ready', { now: Date.now() }).ok, true, '旧锁清掉后照常交接');
  assert.equal(fs.existsSync(lock), false, '用完删锁');
});

test('[P2 返工 1] release-race：旧任务拿着旧 token 删不掉别人新取的租约', () => {
  const { claimSession, releaseSession, readLease } = require('../core/auto-resume/claims');
  const dir = tmp();
  const old = claimSession(dir, 's1', 'auto-resume', { now: NOW });
  const fresh = claimSession(dir, 's1', 'auto-resume', { now: NOW + 3 * 60_000 + 1 });
  assert.equal(fresh.ok, true); assert.notEqual(fresh.token, old.token);
  assert.equal(releaseSession(dir, 's1', old.token), false);
  assert.equal(readLease(dir, 's1').token, fresh.token, '新租约还在');
});

