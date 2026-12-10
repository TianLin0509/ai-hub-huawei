'use strict';
// 2026-11-30 热修（v5.6.164 同事反馈「终端输入框未能清空，请到终端确认后再发送」，实际终端输入框是空的）：
// 终端够宽时 opentui 在输入框右边画会话信息栏（SESSION / VERSION / Update detected），和输入框共用屏幕行。
// 11-29 起判空要看整个输入区，信息栏的字被当成第二行草稿 → 判「有残留」→ Ctrl+U 清不掉 → 每条都发不出。
// 屏幕取自真实录屏 tests/fixtures/codeagent-commands-opentui.json（firstUnrecognized，带上框和右侧信息栏）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { inputSnapshot, createCodeAgentInputGuard } = require('../core/codeagent-input-guard');
const { codeAgentInputState } = require('../core/pty-prompt-submit');
const REAL = require('./fixtures/codeagent-commands-opentui.json').firstUnrecognized;

const AT = REAL.findIndex(line => line.includes('Anything I can assist you with?'));
const PLACEHOLDER = 'Anything I can assist you with? (Ctrl+J 换行 · esc×2 清空 · ↑↓ 历史)';
// 中文占两列：在框里写中文时，同一行按显示宽度补空格（与真实终端一致），右框线仍在原来的列上。
const width = text => [...text].reduce((n, ch) => n + (/[　-鿿＀-￯]/.test(ch) ? 2 : 1), 0);
function put(lines, row, prefix, text) {
  const s = [...lines];
  const line = s[row];
  const left = line.indexOf('│'), right = line.indexOf('│', left + 1);
  const inner = line.slice(left + 1, right);
  const content = prefix + text;
  s[row] = line.slice(0, left + 1) + content + ' '.repeat(Math.max(0, width(inner) - width(content))) + line.slice(right);
  return s;
}
const EMPTY = REAL;
const withRow1 = text => put(EMPTY, AT, ' > ', text);
const withRow2 = text => put(put(EMPTY, AT, ' > ', ''), AT + 1, ' ', text);
const withPanelBar = lines => lines.map((line, i) => (i === AT + 1 ? line + ' │ extra' : line));

test('real wide screen: empty box with the session panel on the right is empty', () => {
  assert.equal(codeAgentInputState(EMPTY, ''), 'empty');
  assert.deepEqual(inputSnapshot(EMPTY), { state: 'empty', text: '' });
  assert.equal(codeAgentInputState(withPanelBar(EMPTY), ''), 'empty');
});

test('real wide screen: a Chinese draft on row 1 or row 2 is read without the panel text (display columns, not string index)', () => {
  const chinese = withRow1('你好帮我看一下这个日志');
  assert.equal(codeAgentInputState(chinese, '你好帮我看一下这个日志'), 'pending');
  assert.equal(inputSnapshot(chinese).text, '你好帮我看一下这个日志');
  const second = withPanelBar(withRow2('第二行是没发出去的旧草稿'));
  assert.equal(codeAgentInputState(second, ''), 'other');
  assert.equal(inputSnapshot(second).text, '第二行是没发出去的旧草稿');
});

test('a draft that is only a vertical bar is still a draft', () => {
  const bar = withRow1('│');
  assert.equal(inputSnapshot(bar).state, 'nonempty');
  assert.equal(inputSnapshot(bar).text, '│');
});

function harness(initial, onWrite) {
  let screen = initial, clock = 0;
  const writes = [];
  const manager = { getSession: () => ({ id: 's1', kind: 'codeagent', status: 'running' }), sessions: new Map(),
    writeToSession: (_sid, data) => { writes.push(data); const next = onWrite?.(data, screen); if (next) screen = next; } };
  const events = [];
  const guard = createCodeAgentInputGuard(manager, {
    openScreen: async () => ({ lines: async () => screen, dispose() {} }),
    sleep: async ms => { clock += ms; }, now: () => clock, diagnose: event => events.push(event),
    setTimer: () => 0, clearTimer: () => {},
  });
  return { guard, writes, events, elapsed: () => clock, advance: ms => { clock += ms; } };
}

test('send check on the real wide empty screen passes without touching the terminal', async () => {
  const { guard, writes } = harness(EMPTY);
  assert.equal((await guard.check('s1', {})).ok, true);
  assert.deepEqual(writes, []);
});

test('a real draft on row 2 that Ctrl+U does not clear still blocks (no silent pass)', async () => {
  const { guard, writes } = harness(withRow2('old draft on row two'));
  const blocked = await guard.check('s1', {});
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'codeagent-input-residual');
  // 草稿在第 2 行（两行）：这个替身的会话状态是 running，不按 Esc（#1410，会打断这一轮）；按一组「Ctrl+U + 退格」×（行数 + 1），没进展就停，不再按第二批（#1372，Issue #928）
  assert.deepEqual(writes, ['\x15\x7f'.repeat(3)]);
});

test('「仍然发送」skips Ctrl+U and the clear wait for every check in the window, then expires', async () => {
  const { guard, writes, events, elapsed } = harness(withRow1('half typed message'));
  const blocked = await guard.check('s1', {});
  assert.equal(blocked.ok, false);
  assert.match(blocked.message, /终端输入框未能清空/);
  writes.length = 0;
  const before = elapsed();
  assert.equal(guard.allowOnce('s1').ok, true);
  for (let i = 0; i < 3; i += 1) assert.equal((await guard.check('s1', {})).ok, true);
  assert.deepEqual(writes, [], 'no Ctrl+U while forced');
  assert.ok(elapsed() - before < 1000, 'forced checks do not wait for the clear timeout');
  assert.ok(events.includes('input-residual-forced'));
});

test('「仍然发送」window expires after 15 seconds', async () => {
  const h = harness(withRow1('half typed message'));
  h.guard.allowOnce('s1');
  h.advance(16000);
  assert.equal((await h.guard.check('s1', {})).ok, false);
});

test('a real draft that Ctrl+U clears is cleared and sending continues', async () => {
  const { guard, writes } = harness(withRow1('half typed message'), data => (data === '\x15' ? EMPTY : null));
  assert.equal((await guard.check('s1', {})).ok, true);
  assert.deepEqual(writes, ['\x15']);
});
