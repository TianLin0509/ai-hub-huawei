'use strict';
// 结构化会话「工具正在跑」按事件判断：Claude tool_use/tool_result、Codex items、ACP acpTool。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { activeTools, isToolRunning, attach } = require('../core/channel/tool-activity');
const { describe } = require('../core/channel/session-activity');

function manager(entries) { const m = new EventEmitter(); m.sessions = new Map(Object.entries(entries)); return m; }

// Claude：tool_use 开、tool_result 关；子 Agent 内部工具不算；回合结束清空；回合不在跑时不报
{
  const info = { runtimeBackend: 'claude-stream-json', nativeRuntime: { state: 'running' } };
  const m = manager({ s1: { info } });
  attach(m);
  assert.equal(isToolRunning(m, 's1'), false);
  m.emit('native-agent-item', { sessionId: 's1', source: 'claude-stream-json', message: { type: 'assistant', message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_use', id: 't1', name: 'Bash' }] } } });
  assert.deepEqual(activeTools(m, 's1').map(t => t.name), ['Bash']);
  m.emit('native-agent-item', { sessionId: 's1', source: 'claude-stream-json', message: { type: 'assistant', parent_tool_use_id: 't1', message: { content: [{ type: 'tool_use', id: 'sub', name: 'Read' }] } } });
  assert.deepEqual(activeTools(m, 's1').map(t => t.name), ['Bash'], '子 Agent 内部工具不计');
  info.nativeRuntime.state = 'idle';
  assert.equal(isToolRunning(m, 's1'), false, '回合不在跑时不报工具');
  info.nativeRuntime.state = 'running';
  m.emit('native-agent-item', { sessionId: 's1', source: 'claude-stream-json', message: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } } });
  assert.equal(isToolRunning(m, 's1'), false, 'tool_result 后关闭');
  m.emit('native-agent-item', { sessionId: 's1', source: 'claude-stream-json', message: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Grep' }] } } });
  assert.equal(isToolRunning(m, 's1'), true);
  m.emit('native-agent-lifecycle', { sessionId: 's1', type: 'agent-turn-complete' });
  assert.equal(isToolRunning(m, 's1'), false, '回合结束清空');
  // 切到终端（runtimeBackend 清空）：不按结构化判断
  m.emit('native-agent-item', { sessionId: 's1', source: 'claude-stream-json', message: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't3', name: 'Bash' }] } } });
  info.runtimeBackend = null;
  assert.equal(isToolRunning(m, 's1'), false, 'PTY 会话不走事件判断');
}

// Codex：命令执行未完成算在跑，对话类与已完成的不算
{
  const items = new Map([
    ['a', { id: 'a', type: 'agentMessage', hubStartedAt: 1 }],
    ['b', { id: 'b', type: 'commandExecution', status: 'inProgress', hubStartedAt: 5 }],
    ['c', { id: 'c', type: 'mcpToolCall', server: 'fs', tool: 'read', hubStartedAt: 2, hubCompletedAt: 3 }],
  ]);
  const m = manager({ s2: { info: { runtimeBackend: 'codex-app-server', nativeRuntime: { state: 'running' } }, pty: { items } } });
  assert.deepEqual(activeTools(m, 's2').map(t => t.name), ['Shell']);
  m.sessions.get('s2').info.nativeRuntime.state = 'interrupted';
  assert.equal(isToolRunning(m, 's2'), false, '回合已停：残留条目不算');
  m.sessions.get('s2').info.nativeRuntime.state = 'running';
  items.get('b').hubCompletedAt = 9;
  assert.equal(isToolRunning(m, 's2'), false);
}

// ACP：acpTool 且 inProgress
{
  const items = new Map([['x', { id: 'x', type: 'acpTool', title: 'read_file', status: 'inProgress', hubStartedAt: 1 }], ['y', { id: 'y', type: 'acpTool', status: 'completed', hubCompletedAt: 2 }]]);
  const m = manager({ s3: { info: { runtimeBackend: 'acp', nativeRuntime: { state: 'running' } }, pty: { items } } });
  assert.deepEqual(activeTools(m, 's3').map(t => t.name), ['read_file']);
  m.getGroupChatLastActivity = () => 5;
  m.getChannelController = () => ({ getState: () => ({ channel: 'structured', lastOutputAt: 20 }) });
  assert.equal(describe(m, 's3').lastOutputAt, 20);
  assert.deepEqual(describe(m, 's3').tools.map(tool => tool.name), ['read_file']);
}

assert.deepEqual(activeTools(manager({}), 'none'), []);
console.log('unit-channel-tool-activity: ok');

// 工具开始/结束立即推一次运行状态（不等 2 秒输出限频）
{
  const m = new EventEmitter(); const refreshed = [];
  m.sessions = new Map([['s9', { info: { runtimeBackend: 'claude-stream-json', nativeRuntime: { state: 'running' } } }]]);
  m.getChannelController = () => ({ refresh: id => refreshed.push(id) });
  attach(m);
  m.emit('native-agent-item', { sessionId: 's9', source: 'claude-stream-json', message: { type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] } } });
  assert.equal(refreshed.length, 0, '纯文字不推');
  m.emit('native-agent-item', { sessionId: 's9', source: 'claude-stream-json', message: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash' }] } } });
  m.emit('native-agent-item', { sessionId: 's9', source: 'claude-stream-json', message: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a' }] } } });
  assert.deepEqual(refreshed, ['s9', 's9'], '开始、结束各推一次');
  console.log('unit-channel-tool-activity refresh: ok');
}
