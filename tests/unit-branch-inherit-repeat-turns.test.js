'use strict';
// 分支会话继承历史：父会话里重复出现的短轮次（两次「继续」）不能被吞，子会话自己说过同一句也不能吞父会话的（Issue #984）。
const test = require('node:test'), assert = require('node:assert/strict');
const { mergeInheritedTurns } = require('../core/branch-transcript-inheritance');

const parent = [
  { id: 'p1', role: 'user', text: '继续', ts: 1 }, { id: 'p1:a', role: 'assistant', text: '第一段', ts: 2 },
  { id: 'p2', role: 'user', text: '继续', ts: 3 }, { id: 'p2:a', role: 'assistant', text: '第二段', ts: 4 },
];
const view = turns => turns.map(t => [t.role, t.text, !!t.inherited]);

test('Codex 分支：父会话两次「继续」都保留', () => {
  const merged = mergeInheritedTurns(parent, [{ id: 'c1', role: 'user', text: '新问题', ts: 10 }], { forkAt: 5, sourceSessionId: 'P' });
  assert.deepEqual(view(merged), [
    ['user', '继续', true], ['assistant', '第一段', true], ['user', '继续', true], ['assistant', '第二段', true], ['user', '新问题', false]]);
});

test('Codex 分支：子会话也说了「继续」，父会话的「继续」照样保留', () => {
  const merged = mergeInheritedTurns(parent, [{ id: 'c1', role: 'user', text: '继续', ts: 10 }], { forkAt: 5, sourceSessionId: 'P' });
  assert.equal(merged.filter(t => t.text === '继续').length, 3);
});

test('Claude 分支：开头复制来的父历史只出现一次，父会话的重复轮次一条不少', () => {
  const child = [...parent, { id: 'c1', role: 'user', text: '继续', ts: 10 }, { id: 'c1:a', role: 'assistant', text: '第三段', ts: 11 }];
  const merged = mergeInheritedTurns(parent, child, { forkAt: 1, sourceSessionId: 'P' });
  assert.deepEqual(merged.map(t => t.id), ['p1', 'p1:a', 'p2', 'p2:a', 'c1', 'c1:a']);
  assert.deepEqual(merged.map(t => !!t.inherited), [true, true, true, true, false, false]);
});

test('Claude 分支：父会话只取了尾部窗口（复制段开头认不出）时，子文件里已有的父轮次仍不重复前置', () => {
  const older = { id: 'p0', role: 'user', text: '最早的问题', ts: 0 };
  const child = [older, ...parent, { id: 'c1', role: 'user', text: '新问题', ts: 10 }];
  const merged = mergeInheritedTurns(parent, child, { forkAt: 0, sourceSessionId: 'P' });
  assert.equal(merged.length, child.length);
});

test('Claude 分支复制父历史但重写 id（保留时间戳）：复制段只出现一次，父子各自的「继续」都在（复审 P1）', () => {
  const p = [
    { id: 'p1', role: 'user', text: '继续', ts: 1000 }, { id: 'p1:a', role: 'assistant', text: '答1', ts: 1001 },
    { id: 'p2', role: 'user', text: '继续', ts: 1002 }, { id: 'p2:a', role: 'assistant', text: '答2', ts: 1003 },
  ];
  const child = [
    { id: 'f1', role: 'user', text: '继续', ts: 1000 }, { id: 'f1:a', role: 'assistant', text: '答1', ts: 1001 },
    { id: 'f2', role: 'user', text: '继续', ts: 1002 }, { id: 'f2:a', role: 'assistant', text: '答2', ts: 1003 },
    { id: 'c1', role: 'user', text: '继续', ts: 9000 }, { id: 'c1:a', role: 'assistant', text: '答3', ts: 9001 },
  ];
  const merged = mergeInheritedTurns(p, child, { forkAt: 5000, sourceSessionId: 'P' });
  assert.deepEqual(merged.map(t => t.id), ['f1', 'f1:a', 'f2', 'f2:a', 'c1', 'c1:a']);
});

test('缺时间戳的记录不走时间戳兜底：同文不同 id 的父轮次照样保留', () => {
  const merged = mergeInheritedTurns([{ id: 'p1', role: 'user', text: '继续' }], [{ id: 'c1', role: 'user', text: '继续' }], { sourceSessionId: 'P' });
  assert.equal(merged.length, 2);
});
