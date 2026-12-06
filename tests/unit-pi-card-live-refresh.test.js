'use strict';
// Issue #189（2026-12-05，v5.6.218）：pi 会话的卡片视图不实时更新工作状态，切走再切回才刷新。
// 根因：卡片增量刷新的闸门 cardSessionSupportsLiveRefresh 不认 pi / opencode（终端里跑、不是原生运行时），
// 主进程推来的 codex-content-updated 全被丢掉。这里从 renderer.js 取出闸门本身验证。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8').replace(/\r\n/g, '\n');
function gate() {
  const start = source.indexOf('function cardSessionSupportsLiveRefresh(session) {');
  assert.ok(start >= 0, 'renderer.js 里有卡片增量刷新闸门');
  const end = source.indexOf('\n}\n', start) + 2;
  // 与 renderer.js 顶部同一来源的真实判断函数（审查 P2：以前用手写替身）。
  const { isNativeSession } = require('../core/codex-native-runtime.js');
  const { isClaudeFamily, isCodexSessionKind: isCodexKind, isKimiCliKind } = require('../core/ai-kinds.js');
  const context = vm.createContext({
    require: name => require(path.join(__dirname, '..', 'renderer', name)),
    isNativeSession, isClaudeFamily, isCodexKind, isKimiCliKind,
  });
  vm.runInContext(source.slice(start, end), context);
  return context.cardSessionSupportsLiveRefresh;
}

test('#189: pi sessions (pty runtime) get live card refreshes, including resumed ones', () => {
  const supports = gate();
  for (const kind of ['pi', 'pi-resume', 'opencode']) {
    assert.equal(supports({ kind, agentRuntime: 'pty', runtimeBackend: null, nativeRuntime: null }), true, kind);
  }
});

test('existing kinds keep their behaviour; plain terminal kinds stay off', () => {
  const supports = gate();
  assert.equal(supports({ kind: 'claude' }), true);
  assert.equal(supports({ kind: 'codex' }), true);
  assert.equal(supports({ kind: 'qwen', runtimeBackend: 'acp' }), true);
  assert.equal(supports({ kind: 'powershell' }), false);
  assert.equal(supports({ kind: 'codeagent' }), true, 'CodeAgent 属于 Claude 家族，原来就实时刷新');
  assert.equal(supports(null), false);
});

// 审查 P2：pi 重新 bind（从会话文件读回）后，消息 id 与实时收到时一致，卡片增量合并不重复。
test('pi message ids are the same live and after a rebind from the session file', () => {
  const { PiCliSession } = require('../core/pi-cli-session');
  const live = Object.create(PiCliSession.prototype), replay = Object.create(PiCliSession.prototype);
  const messages = [{ role: 'user', timestamp: 1000 }, { role: 'assistant', timestamp: 2000 }, { role: 'toolResult', timestamp: 2000 }, { role: 'toolResult', timestamp: 2000 }];
  const a = messages.map(m => live.stableId(m)), b = messages.map(m => replay.stableId(m));
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, a.length, '同一毫秒的两条也不撞');
  assert.equal(live.stableId({ role: 'user' }), '', '没有时间戳时退回旧编号');
});

test('pi and opencode tail reads project only the requested tail', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'pi-cli-session.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'core', 'opencode-cli-session.js'), 'utf8');
  assert.equal((src.match(/options\.fromTail !== false\) (?:records|list) = (?:records|list)\.slice\(-options\.limit\)/g) || []).length, 2);
});
