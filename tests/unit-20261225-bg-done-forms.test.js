'use strict';
// 2026-12-25：自动续跑数「还挂着几个后台任务」时，只认空闲时来的完成通知。干活途中回来的（attachment）、自己停掉的都一直算挂着：
// 会话说了接着做却停住 → 判成「正常等待」不续；已交卷的会话遇上 Hub 重启 → 判成「后台任务丢了」误续。
const test = require('node:test');
const assert = require('node:assert/strict');
const { summarize } = require('../core/auto-resume/transcript-state');
const { judgeStall } = require('../core/auto-resume/patrol-judge');
const T0 = Date.parse('2026-12-24T02:00:00Z');
function run(steps, facts) {
  let n = 0;
  const row = (type, content, extra = {}) => ({ type, timestamp: new Date(T0 + ++n * 1000).toISOString(), message: { role: type, content, ...extra } });
  const use = (id, name, input) => row('assistant', [{ type: 'tool_use', id, name, input }], { stop_reason: 'tool_use' });
  const back = (id, text) => row('user', [{ type: 'tool_result', tool_use_id: id, content: text }]);
  const notice = '<task-notification>\n<task-id>bg1</task-id>\n<tool-use-id>t1</tool-use-id>\n<status>completed</status>\n</task-notification>';
  const make = {
    start: () => [use('t1', 'Bash', { command: 'npm test', run_in_background: true }), back('t1', 'Command running in background with ID: bg1. Output is being written to: x')],
    midway: () => [{ type: 'attachment', timestamp: new Date(T0 + ++n * 1000).toISOString(), attachment: { type: 'queued_command', prompt: notice, commandMode: 'task-notification' } }],
    idle: () => [row('user', notice)],
    stop: () => [use('t2', 'TaskStop', { task_id: 'bg1' }), back('t2', '{"message":"Successfully stopped task: bg1"}')],
    agent: () => [use('t1', 'Agent', { prompt: '查' }), back('t1', 'Async agent launched successfully.\nagentId: bg1')],
    say: text => [row('assistant', [{ type: 'text', text }], { stop_reason: 'end_turn' })],
  };
  const state = summarize([row('user', '跑测试'), ...steps.flatMap(([k, v]) => make[k](v))]);
  return { bg: state.bgPending, verdict: judgeStall(state, { now: T0 + 48 * 3600e3, kind: 'claude', processAlive: true, ...facts }) };
}
const CONTINUE = ['say', '测试过了，我接着改下一处。'], DONE = ['say', '全部改完，测试通过。'];

test('干活途中回来的、自己停掉的后台任务都算结束：说了接着做却停住的会话认得出', () => {
  for (const end of ['idle', 'midway', 'stop']) {
    const r = run([['start'], [end], CONTINUE]);
    assert.equal(r.bg, 0, end);
    assert.equal(r.verdict.cause, 'stage-stop', `${end}: ${JSON.stringify(r.verdict)}`);
  }
});
test('后台任务早就回来、已交卷的会话，Hub 重启后不当成丢了后台任务去续', () => {
  const r = run([['start'], ['midway'], DONE], { processAlive: false, interruption: 'hub-restart' });
  assert.equal(r.verdict.stalled, false, JSON.stringify(r.verdict));
});
test('真的还没回来：照旧正常等待；进程没了照旧要续；默认在后台跑的子 Agent 也算', () => {
  for (const start of ['start', 'agent']) {
    assert.equal(run([[start], CONTINUE]).bg, 1, start);
    assert.equal(run([[start], CONTINUE]).verdict.stalled, false);
    assert.equal(run([[start], DONE], { processAlive: false, interruption: 'hub-restart' }).verdict.stalled, true);
  }
});
test('子 Agent 做完后又被发消息叫起：算还在跑，再次做完才算结束；别的通知正文里提到「进程已退出」不清空名单', () => {
  const { countPendingBackground: count } = require('../core/background-tasks-pending');
  const use = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const back = (id, text) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] } });
  const done = (task, tool, result = '') => ({ type: 'user', message: { content: `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${tool}</tool-use-id>\n<status>completed</status>\n<result>${result}</result>\n</task-notification>` } });
  const rows = [use('t1', 'Agent', { prompt: '查' }), back('t1', 'Async agent launched successfully.\nagentId: a1'), done('a1', 't1'),
    use('t2', 'SendMessage', { to: 'a1', summary: '再核一次' }), back('t2', '{"success":true,"message":"Resuming agent a1","resumedAgentId":"a1"}')];
  assert.equal(count(rows).pending, 1);
  assert.equal(count([...rows, done('a1', 't2')]).pending, 0);
  assert.equal(count([...rows, use('t3', 'SendMessage', { to: 'x' }), back('t3', '{"success":true,"message":"Message queued"}')]).pending, 1, '只是排队的消息不另算');
  assert.equal(count([...rows, done('other', 't9', 'The previous Claude Code process exited')]).pending, 1);
});
