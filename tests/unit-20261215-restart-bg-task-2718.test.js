'use strict';
// #2718：模型用 run_in_background 开的后台子任务在本轮回答结束后还在跑，但「立即重启」、关 Hub 的判忙只看回合，
// 回合一结束就判空闲，不等就重启，把后台子任务一起杀掉。改为复用自动休眠那份后台任务计数，也算忙。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { answeringSessions } = require('../core/session-busy');
const { SessionManager } = require('../core/session-manager');

const at = () => new Date().toISOString();
const launch = id => [
  { type: 'assistant', timestamp: at(), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm test', run_in_background: true } }] } },
  { type: 'user', timestamp: at(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `Command running in background with ID: task-${id}.` }] } },
  { type: 'assistant', timestamp: at(), message: { role: 'assistant', content: [{ type: 'text', text: '测试在后台跑，跑完再报' }], stop_reason: 'end_turn' } },
];
const done = id => ({ type: 'user', timestamp: at(), origin: { kind: 'task-notification' }, message: { role: 'user', content: `<task-notification><task-id>task-${id}</task-id><status>completed</status></task-notification>` } });

const idle = { listSessionIds: () => ['s1'], getSession: () => ({ id: 's1', kind: 'claude', status: 'idle', title: '跑测试' }), isAgentTurnActive: () => false, hasPendingPrompt: () => false };

test('回合已结束但还有后台任务：算忙；没有后台任务：照旧空闲', () => {
  assert.deepEqual(answeringSessions({ ...idle, hasBackgroundWork: () => true }).map(x => x.sessionId), ['s1']);
  assert.deepEqual(answeringSessions({ ...idle, hasBackgroundWork: () => false }), []);
  assert.deepEqual(answeringSessions(idle), [], '不传时行为不变');
});

test('公司关口（isBusy 口径）同样把后台任务算忙', () => {
  assert.deepEqual(answeringSessions({ ...idle, isBusy: () => false, hasBackgroundWork: () => true }).map(x => x.sessionId), ['s1']);
  assert.deepEqual(answeringSessions({ ...idle, isBusy: () => false, hasBackgroundWork: () => false }), []);
});

test('真实记录：后台命令没跑完时会话算忙，收到完成通知后空闲', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-restart-'));
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, launch('tu1').map(x => JSON.stringify(x)).join('\n') + '\n');
  const sm = new SessionManager();
  sm.sessions.set('s', { info: { id: 's', kind: 'claude', agentRuntime: 'pty', ccSessionId: 'cc', transcriptPath: file, status: 'idle', title: '跑测试' }, startedAt: 1 });
  const list = () => answeringSessions({ listSessionIds: () => [...sm.sessions.keys()], getSession: id => sm.getSession(id),
    isAgentTurnActive: () => false, hasPendingPrompt: () => false, hasBackgroundWork: id => sm.hasBackgroundWork(id) });
  assert.equal(sm.hasBackgroundWork('s'), true);
  assert.deepEqual(list().map(x => x.sessionId), ['s']);
  fs.appendFileSync(file, JSON.stringify(done('tu1')) + '\n');
  assert.equal(sm.hasBackgroundWork('s'), false);
  assert.deepEqual(list(), []);
  assert.equal(sm.hasBackgroundWork('none'), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
