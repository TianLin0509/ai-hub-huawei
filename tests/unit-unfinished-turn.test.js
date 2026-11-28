'use strict';
// 样本结构取自当天生产记录（正文换成短句）：d2 停在 Exit code 137 的工具结果；
// 另有三类长得像"没回复"、其实上一轮已收尾的记录，必须判为已完成。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const ut = require('../core/unfinished-turn');
const { sessionRuntimeIssue } = require('../core/session-runtime-issue');
const { partitionSidebarSessions } = require('../renderer/session-list-renderer');

const T0 = Date.parse('2026-11-05T01:38:00.000Z');
const at = min => new Date(T0 + min * 60 * 1000).toISOString();
const asst = (min, stop, types = ['text']) => ({ type: 'assistant', timestamp: at(min), message: { stop_reason: stop, content: types.map(type => type === 'text' ? { type, text: '好的' } : { type }) } });
const toolResult = (min, text) => ({ type: 'user', timestamp: at(min), message: { content: [{ type: 'tool_result', content: text }] } });
const prompt = (min, text, extra = {}) => ({ type: 'user', timestamp: at(min), message: { content: text }, ...extra });
const sys = (min, subtype, extra = {}) => ({ type: 'system', subtype, timestamp: at(min), ...extra });
const closed = min => [asst(min, 'end_turn'), sys(min, 'stop_hook_summary'), sys(min, 'turn_duration')];
const meta = [{ type: 'last-prompt' }, { type: 'cost-state' }, { type: 'atis-latch' }];

test('d2 sample: killed right after a tool result is unfinished', () => {
  const r = ut.classifyClaudeEntries([prompt(0, '改样式'), asst(1, 'tool_use', ['thinking']), asst(1, 'tool_use', ['tool_use']), ...meta, toolResult(3, 'Exit code 137\nok')]);
  assert.equal(r.state, 'unfinished');
  assert.equal(r.reason, 'tool-result-unanswered');
  assert.match(ut.describeUnfinished(r), /工具已返回结果/);
});

test('tool call without a result and an unanswered prompt are unfinished', () => {
  assert.equal(ut.classifyClaudeEntries([prompt(0, 'a'), asst(1, 'tool_use', ['tool_use']), ...meta]).reason, 'tool-pending');
  const r = ut.classifyClaudeEntries([prompt(0, 'a'), prompt(0, '[Request interrupted by user]'), prompt(1, '把题目整理成 html')]);
  assert.equal(r.reason, 'prompt-unanswered');
  const n = ut.classifyClaudeEntries([...closed(0), prompt(5, '<task-notification>\n<task-id>x</task-id>\n<status>completed</status>', { origin: { kind: 'task-notification' } })]);
  assert.equal(n.reason, 'notification-unanswered');
});

test('closed turns, user interrupts and housekeeping records are finished', () => {
  assert.equal(ut.classifyClaudeEntries([prompt(0, 'a'), ...closed(1), ...meta]).state, 'finished');
  assert.equal(ut.classifyClaudeEntries([prompt(0, 'a'), asst(1, 'tool_use', ['tool_use']), prompt(2, '[Request interrupted by user for tool use]')]).state, 'finished');
  // s2 / burst-E：空闲时自动压缩，摘要是一条 user 记录。
  const idleCompact = [prompt(0, 'a'), ...closed(1), sys(50, 'compact_boundary', { compactMetadata: { trigger: 'auto' } }),
    prompt(50, 'This session is being continued from a previous conversation', { isCompactSummary: true }),
    sys(50, 'informational', { content: 'Compacted while idle, before the prompt cache expired' }), ...meta];
  assert.equal(ut.classifyClaudeEntries(idleCompact).state, 'finished');
  // 仿真代码GPU：上一轮在等用户点头，恢复时 CLI 补写「后台命令没收尾」通知。
  const resumeNote = '<task-notification>\n<task-id>bc7</task-id>\n<status>stopped</status>\n<summary>Background shell command didn\'t finish before the previous session ended</summary>';
  assert.equal(ut.classifyClaudeEntries([prompt(0, 'a'), ...closed(1), prompt(900, resumeNote, { origin: { kind: 'task-notification' } }), ...meta]).state, 'finished');
  const orphan = '<task-notification>\n<task-id>__orphan_summary__:shell</task-id>\n<status>stopped</status>';
  assert.equal(ut.classifyClaudeEntries([...closed(1), prompt(900, orphan)]).state, 'finished');
  // 老版本手动 /compact：命令原文是一条普通 user 记录。
  assert.equal(ut.classifyClaudeEntries([...closed(0), prompt(1, '/compact'), sys(3, 'compact_boundary'), prompt(3, 'summary', { isCompactSummary: true }),
    prompt(3, '<local-command-stdout>Compacted</local-command-stdout>')]).state, 'finished');
  assert.equal(ut.classifyClaudeEntries(meta).state, 'unknown');
});

test('auto compaction in the middle of a turn keeps the turn open', () => {
  const r = ut.classifyClaudeEntries([prompt(0, 'a'), asst(1, 'tool_use', ['tool_use']), sys(2, 'compact_boundary', { compactMetadata: { trigger: 'auto' } }),
    prompt(2, 'summary', { isCompactSummary: true })]);
  assert.equal(r.state, 'unfinished');
});

test('codex rollout: task_started without task_complete is unfinished', () => {
  const ev = (min, type) => ({ type: 'event_msg', timestamp: at(min), payload: { type } });
  assert.equal(ut.classifyCodexEntries([ev(0, 'task_started'), ev(1, 'task_complete'), ev(2, 'task_started')]).reason, 'task-not-complete');
  assert.equal(ut.classifyCodexEntries([ev(0, 'task_started'), ev(1, 'turn_aborted')]).state, 'finished');
  assert.equal(ut.classifyCodexEntries([{ type: 'session_meta' }]).state, 'unknown');
});

test('scan reads only non-live sessions, waits for quiet files, and skips unsupported kinds', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-unfinished-'));
  const file = path.join(dir, 'a.jsonl');
  fs.writeFileSync(file, [prompt(0, 'a'), asst(1, 'tool_use', ['tool_use'])].map(e => JSON.stringify(e)).join('\n') + '\n{"trunc');
  const items = [{ id: 'a', kind: 'claude', transcriptPath: file }, { id: 'b', kind: 'claude', transcriptPath: file }, { id: 'c', kind: 'gemini', transcriptPath: file }];
  const later = fs.statSync(file).mtimeMs + 10 * 60 * 1000;
  const r = await ut.scanUnfinishedTurns(items, { isLive: id => id === 'b', now: later });
  assert.equal(r.a.state, 'unfinished');
  assert.equal(r.b.state, 'live');
  assert.equal(r.c.state, 'unsupported');
  const fresh = await ut.scanUnfinishedTurns(items.slice(0, 1), { now: fs.statSync(file).mtimeMs + 1000 });
  assert.equal(fresh.a.state, 'settling', '刚写过的记录不下结论');
  assert.equal((await ut.scanUnfinishedTurns([{ id: 'x', kind: 'claude', transcriptPath: path.join(dir, 'none.jsonl') }])).x.state, 'unknown');
});

test('sidebar shows 上轮未完成 in the failure section until a new turn or the user opens it', () => {
  const s = { id: 'd2', kind: 'claude', status: 'idle', unfinishedTurn: { lastAt: T0, reason: 'tool-result-unanswered', message: '上轮没做完进程就停了', acknowledged: false } };
  assert.equal(sessionRuntimeIssue(s).label, '上轮未完成');
  const parts = partitionSidebarSessions([s]);
  assert.equal(parts.failed.length, 1);
  assert.equal(parts.states.get('d2'), 'error');
  assert.equal(sessionRuntimeIssue({ ...s, runStartedAt: T0 + 1 }), null, '新一轮开工后撤掉');
  assert.equal(sessionRuntimeIssue({ ...s, lastCompletedAt: T0 + 1 }), null, '之后有收工也撤掉');
  assert.equal(sessionRuntimeIssue({ ...s, status: 'running', _runSource: 'pty-semantic', runStartedAt: T0 - 1 }), null, '正在跑时不标');
  assert.equal(sessionRuntimeIssue({ ...s, unfinishedTurn: { ...s.unfinishedTurn, acknowledged: true } }), null, '点开看过就撤掉');
  assert.equal(sessionRuntimeIssue({ ...s, status: 'dormant' }).label, '上轮未完成', 'HUB-H：休眠会话也标（重启后都是休眠）');
  assert.equal(sessionRuntimeIssue({ id: 'n', kind: 'claude', status: 'idle' }), null);
});

// ---- HUB-H 移植补充（2026-11-28）：CodeAgent、休眠会话、与 cli-exit-watch 不重复 ----
test('CodeAgent 与 Claude 同一套判定；没有绑定路径时按原生会话 id 找记录', async () => {
  assert.equal(ut.familyOf('codeagent'), 'claude');
  assert.equal(ut.familyOf('codeagent-resume'), 'claude');
  assert.equal(ut.familyOf('deepseek-claude-resume'), 'claude');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-unfinished-cwd-'));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-unfinished-cfg-'));
  const proj = path.join(configDir, 'projects', require('../core/codeagent-transcript-dirs').projectSlugOf(cwd));
  fs.mkdirSync(proj, { recursive: true });
  const file = path.join(proj, 'ca-9.jsonl');
  fs.writeFileSync(file, [prompt(0, '改样式'), asst(1, 'tool_use', ['tool_use']), toolResult(2, 'Exit code 137')].map(e => JSON.stringify(e)).join('\n') + '\n');
  const later = fs.statSync(file).mtimeMs + 10 * 60 * 1000;
  // 渲染进程只知道 kind 与原生 id，配置目录从主进程的会话信息补上（metaOf）。
  const r = await ut.scanUnfinishedTurns([{ id: 'ca', kind: 'codeagent', ccSessionId: 'ca-9', cwd, codeagentConfigDir: '' }],
    { now: later, metaOf: () => ({ kind: 'codeagent', cwd, codeagentConfigDir: configDir }) });
  assert.equal(r.ca.state, 'unfinished');
  assert.match(r.ca.message, /CLI 就退出了（工具已返回结果，AI 没有接着回复）/);
  assert.match(r.ca.message, /不会自动重发/);
  const miss = await ut.scanUnfinishedTurns([{ id: 'cb', kind: 'codeagent', ccSessionId: 'nope', cwd, codeagentConfigDir: configDir }], { now: later });
  assert.equal(miss.cb.state, 'unknown', '对不上原生 id 就不下结论，不拿别的会话的记录');
});

test('休眠会话（HUB-H 重启后都是休眠）也显示「上轮未完成」，唤醒中、看过后不显示', () => {
  const s = { id: 'z', kind: 'codeagent', status: 'dormant', unfinishedTurn: { lastAt: T0, reason: 'tool-pending', message: '上一轮没跑完 CLI 就退出了', acknowledged: false } };
  assert.equal(sessionRuntimeIssue(s).label, '上轮未完成');
  assert.equal(partitionSidebarSessions([s]).states.get('z'), 'error');
  assert.equal(sessionRuntimeIssue({ ...s, _resumePending: true }), null);
  assert.equal(sessionRuntimeIssue({ ...s, unfinishedTurn: { ...s.unfinishedTurn, acknowledged: true } }), null);
  assert.equal(sessionRuntimeIssue({ id: 'y', kind: 'claude', status: 'dormant' }), null, '没有标记的休眠会话照旧');
});

test('CLI 退回终端已判失败的会话只出「运行异常」一种提示', () => {
  const s = { id: 'f', kind: 'codeagent', status: 'idle', runtimeTruth: { state: 'failed', evidence: 'CLI 已退出到系统终端', observedAt: T0 + 1 },
    unfinishedTurn: { lastAt: T0, reason: 'tool-pending', message: 'x', acknowledged: false } };
  const truth = { state: 'failed', evidence: 'CLI 已退出到系统终端' };
  assert.equal(sessionRuntimeIssue(s, truth).label, '运行异常');
});

test('侧栏分组缓存：休眠会话挂上或撤掉「上轮未完成」后分组跟着变', () => {
  const { createSidebarClassifier } = require('../core/session-sidebar-state');
  const classify = createSidebarClassifier();
  const s = { id: 'q', kind: 'codeagent', status: 'dormant' };
  assert.equal(classify(s).state, 'dorm');
  s.unfinishedTurn = { lastAt: T0, reason: 'tool-pending', message: 'x', acknowledged: false };
  assert.equal(classify(s).state, 'error', '同一个对象挂上标记后不能沿用缓存');
  s.unfinishedTurn.acknowledged = true;
  assert.equal(classify(s).state, 'dorm');
});

test('工具结果里写着用户按了 Esc：按用户中断收尾，不标未完成（审查建议 2）', () => {
  const r = ut.classifyClaudeEntries([prompt(0, 'a'), asst(1, 'tool_use', ['tool_use']), toolResult(2, '[Request interrupted by user for tool use]')]);
  assert.equal(r.state, 'finished');
});

test('已归档的会话不扫（审查阻断）：扫描前读归档记录，归档会话跳过并撤掉已有标记', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function scanUnfinishedTurns('), src.indexOf('setTimeout(scanUnfinishedTurns'));
  assert.match(fn, /sidebarArchiveController\.loaded\(\)\) await sidebarArchiveController\.refresh\(\)/);
  assert.match(fn, /if \(archived\(s\)\) \{ if \(s\.unfinishedTurn\) \{ delete s\.unfinishedTurn/);
});
