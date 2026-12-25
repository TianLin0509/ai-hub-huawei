'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { SessionManager } = require('../core/session-manager');
const bg = require('../core/background-tasks-pending');

const at = () => new Date().toISOString();
const launch = (id, extra = {}) => [
  { type: 'assistant', timestamp: at(), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm test', run_in_background: true } }] } },
  { type: 'user', timestamp: at(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `Command running in background with ID: task-${id}.`, ...extra }] } },
  { type: 'assistant', timestamp: at(), message: { role: 'assistant', content: [{ type: 'text', text: '测试在跑，跑完再报' }], stop_reason: 'end_turn' } },
];
const notice = body => ({ type: 'user', timestamp: at(), origin: { kind: 'task-notification' }, message: { role: 'user', content: `<task-notification>${body}</task-notification>` } });

test('后台命令计数：启动后未完成算 1，完成通知按 task-id 或 tool-use-id 对上就清掉', () => {
  assert.equal(bg.countPendingBackground(launch('t1')).pending, 1);
  assert.equal(bg.countPendingBackground([...launch('t1'), notice('<task-id>task-t1</task-id><status>completed</status>')]).pending, 0);
  assert.equal(bg.countPendingBackground([...launch('t2'), notice('<task-id>x</task-id><tool-use-id>t2</tool-use-id><status>failed</status>')]).pending, 0);
  assert.equal(bg.countPendingBackground([...launch('t3'), notice('<task-id>task-t3</task-id><status>running</status>')]).pending, 1, '非终态不算完成');
  assert.equal(bg.countPendingBackground(launch('t4', { is_error: true })).pending, 0, '启动报错的不算挂着');
  assert.equal(bg.countPendingBackground([...launch('t5'), notice('<summary>Background shell command didn\'t finish before the previous session ended</summary><status>stopped</status>')]).pending, 0, '旧进程退出的补写通知清空');
  const plain = [{ type: 'assistant', timestamp: at(), message: { content: [{ type: 'tool_use', id: 'p', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', timestamp: at(), message: { content: [{ type: 'tool_result', tool_use_id: 'p', content: 'ok' }] } }];
  assert.equal(bg.countPendingBackground(plain).pending, 0, '前台命令不算');
  assert.equal(bg.countPendingBackground([]).pending, 0, '认不出的记录得 0，不误拦');
});

function withTranscript(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-suspend-'));
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, entries.map(x => JSON.stringify(x)).join('\n') + '\n');
  return { dir, file };
}

test('自动休眠跳过还挂着后台命令的 Claude 会话；手动休眠不拦；跑完后照常可收', () => {
  const { file } = withTranscript(launch('tu1'));
  const sm = new SessionManager();
  sm.sessions.set('s', { info: { id: 's', kind: 'claude', agentRuntime: 'pty', ccSessionId: 'cc', transcriptPath: file, status: 'idle' }, startedAt: 1 });
  const auto = sm._evaluateSuspendEligibility('s', { reason: 'memory-pressure', minIdleMs: 60000, now: Date.now() + 3600000 });
  assert.equal(auto.error, 'background-task');
  assert.match(auto.message, /1 个后台命令没跑完/);
  assert.equal(sm._evaluateSuspendEligibility('s', { reason: 'user' }).ok, true, '手动休眠不拦');
  fs.appendFileSync(file, JSON.stringify(notice('<task-id>task-tu1</task-id><status>completed</status>')) + '\n');
  assert.equal(sm._evaluateSuspendEligibility('s', { reason: 'memory-pressure', minIdleMs: 60000, now: Date.now() + 3600000 }).ok, true);
});

test('CodeAgent 会话没有绑定记录路径时按原生会话 id 到号的配置目录里找', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-cwd-'));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-cfg-'));
  const { projectSlugOf } = require('../core/codeagent-transcript-dirs');
  const proj = path.join(configDir, 'projects', projectSlugOf(cwd));
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'ca-1.jsonl'), launch('c1').map(x => JSON.stringify(x)).join('\n') + '\n');
  const sm = new SessionManager();
  sm.sessions.set('c', { info: { id: 'c', kind: 'codeagent', agentRuntime: 'pty', ccSessionId: 'ca-1', cwd, codeagentConfigDir: configDir, status: 'idle',
    agentTurnFinishedAt: 5 }, startedAt: 1 });
  assert.equal(sm._evaluateSuspendEligibility('c', { reason: 'idle-timeout', minIdleMs: 60000, now: Date.now() + 3600000 }).error, 'background-task');
  sm.sessions.get('c').info.ccSessionId = 'other';
  assert.equal(sm._evaluateSuspendEligibility('c', { reason: 'idle-timeout', minIdleMs: 60000, now: Date.now() + 3600000 }).ok, true, '找不到记录就不拦');
});

test('超过 6 小时没写入的旧记录不拦（后台命令早就随旧进程没了）', () => {
  const old = new Date(Date.now() - 7 * 3600 * 1000).toISOString();
  const entries = launch('o1').map(e => ({ ...e, timestamp: old }));
  const { file } = withTranscript(entries);
  const sm = new SessionManager();
  sm.sessions.set('s', { info: { id: 's', kind: 'claude', agentRuntime: 'pty', ccSessionId: 'cc', transcriptPath: file, status: 'idle' }, startedAt: 1 });
  assert.equal(sm._evaluateSuspendEligibility('s', { reason: 'memory-pressure', minIdleMs: 60000, now: Date.now() + 3600000 }).ok, true);
});

test('6 小时按未完成后台命令的启动时刻算：之后照常聊天不续命（审查建议 1）', () => {
  const old = new Date(Date.now() - 7 * 3600 * 1000).toISOString();
  const entries = [...launch('z1').map(e => ({ ...e, timestamp: old })),
    { type: 'user', timestamp: at(), message: { role: 'user', content: '顺便问一句' } },
    { type: 'assistant', timestamp: at(), message: { role: 'assistant', content: [{ type: 'text', text: '好的' }], stop_reason: 'end_turn' } }];
  const r = bg.countPendingBackground(entries);
  assert.equal(r.pending, 1);
  assert.ok(Date.now() - r.pendingAt > 6 * 3600 * 1000, '启动时刻是 7 小时前');
  const { file } = withTranscript(entries);
  const sm = new SessionManager();
  sm.sessions.set('s', { info: { id: 's', kind: 'claude', agentRuntime: 'pty', ccSessionId: 'cc', transcriptPath: file, status: 'idle' }, startedAt: 1 });
  assert.equal(sm._evaluateSuspendEligibility('s', { reason: 'memory-pressure', minIdleMs: 60000, now: Date.now() + 3600000 }).ok, true);
});

// 下面几种写法取自真实 Claude 会话记录（只留结构和固定用语）。
const use = (id, name, input) => ({ type: 'assistant', timestamp: '2026-12-25T06:00:00.000Z', message: { content: [{ type: 'tool_use', id, name, input }] } });
const res = (id, text, isError = false) => ({ type: 'user', timestamp: '2026-12-25T06:00:01.000Z', message: { content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] } });
const block = (taskId, toolId, status = 'completed') => `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolId}</tool-use-id>\n<status>${status}</status>\n</task-notification>`;
const queued = prompt => ({ type: 'attachment', attachment: { type: 'queued_command', prompt, commandMode: 'task-notification' } });
const bash = (id, taskId) => [use(id, 'Bash', { command: 'npm test', description: id, run_in_background: true }), res(id, `Command running in background with ID: ${taskId}. Output is being written to: x`)];
const openIds = rows => bg.countPendingBackground(rows).tasks.map(task => task.id);

test('干活途中回来的后台：通知记成附件也算回来，几件并在一条里都算', () => {
  assert.deepEqual(openIds([...bash('t1', 'b1'), ...bash('t2', 'b2'), queued(block('b1', 't1'))]), ['t2']);
  assert.deepEqual(openIds([...bash('t1', 'b1'), ...bash('t2', 'b2'), queued(block('b1', 't1') + '\n' + block('b2', 't2', 'failed'))]), []);
  assert.deepEqual(openIds([...bash('t1', 'b1'), queued('用户排队的一句话，提到 <task-id>b1</task-id> <status>completed</status>')]), ['t1'], '不是通知的附件不算');
});
test('成员自己停掉的、取到终态的不算没回来；没停成的、还在跑的照旧算', () => {
  assert.deepEqual(openIds([...bash('t1', 'b1'), use('s', 'TaskStop', { task_id: 'b1' }), res('s', '{"message":"Successfully stopped task: b1"}')]), []);
  assert.deepEqual(openIds([...bash('t1', 'b1'), use('s', 'TaskStop', { task_id: 'b1' }), res('s', 'No task found', true)]), ['t1']);
  assert.deepEqual(openIds([...bash('t1', 'b1'), use('o', 'TaskOutput', { task_id: 'b1' }), res('o', '<status>running</status>\n<output>日志里写着 <status>completed</status></output>')]), ['t1']);
  assert.deepEqual(openIds([...bash('t1', 'b1'), use('o', 'TaskOutput', { task_id: 'b1' }), res('o', '<status>completed</status>')]), []);
});
test('没写后台参数、实际在后台跑的也算：子 Agent 默认后台、前台命令超时被转后台；同步跑完的和碰巧提到的不算', () => {
  const agent = [use('a1', 'Agent', { description: '查华东', prompt: 'x' }), res('a1', 'Async agent launched successfully. (internal)\nagentId: ag1 (internal ID)')];
  assert.deepEqual(openIds(agent), ['a1']);
  assert.deepEqual(openIds([...agent, queued(block('ag1', 'other'))]), [], '按子 Agent 编号对上');
  const moved = [use('m1', 'Bash', { command: 'npm run build', description: '构建' }), res('m1', 'line 1 agentId: nope\nCommand did not complete within its 60s timeout and was moved to the background (ID: bm1). Output is being written to: x')];
  assert.deepEqual(openIds(moved), ['m1']);
  assert.deepEqual(openIds([...moved, queued(block('bm1', 'other'))]), []);
  const moved2 = [use('m2', 'Bash', { command: 'npm run build', description: '构建' }), res('m2', 'line 1\nline 2\nCommand was moved to the background (ID: bm2) after running for 600s, the maximum for a foreground command. Output is being written to: x')];
  assert.deepEqual(openIds(moved2), ['m2']);
  assert.deepEqual(openIds([...moved2, queued(block('bm2', 'other'))]), []);
  assert.deepEqual(openIds([use('a2', 'Agent', { description: 'x', prompt: 'x' }), res('a2', '查完了，结论如下')]), []);
  assert.deepEqual(openIds([use('g1', 'Grep', { pattern: 'x' }), res('g1', 'Command did not complete within its 60s timeout and was moved to the background (ID: zz)')]), []);
});
test('启动后又写了很多记录：交卷那次读得长认得出，且不和自动休眠那次短读共用结果', t => {
  const file = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bg-long-')), 'a.jsonl');
  t.after(() => require('node:fs').rmSync(require('node:path').dirname(file), { recursive: true, force: true }));
  const filler = Array.from({ length: 700 }, () => ({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(1000) }] } }));
  require('node:fs').writeFileSync(file, [...bash('t1', 'b1'), ...filler].map(row => JSON.stringify(row)).join('\n') + '\n');
  assert.equal(bg.readPendingBackground(file).pending, 0, '短读看不到启动那一行');
  assert.equal(bg.readPendingBackground(file, { bytes: 8 * 1024 * 1024 }).pending, 1);
  const { terminalBackground } = require('../core/squad-background-wait');
  assert.deepEqual(terminalBackground({ kind: 'claude', transcriptPath: file }).open, ['t1']);
});
