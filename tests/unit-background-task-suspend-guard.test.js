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
