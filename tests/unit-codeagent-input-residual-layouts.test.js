'use strict';
// Issue #46（2026-12-03）：v5.6.166 修过「宽终端右侧会话信息栏被当成残留草稿」，v5.6.182 仍有同事遇到
// 「终端输入框未能清空，请到终端确认后再发送」而输入框其实是空的。这里覆盖其余几种会被当成草稿的界面内容：
//   ① 窄终端：占位后面的快捷键提示「(Ctrl+J 换行 · esc×2 清空 · ↑↓ 历史)」折到第二行，或占位本身折行、被截成「…」；
//   ② 换主题 / 字体后框线画成直角「┌┐└┘」或粗线「┏┓┗┛」，找不到右框线，右侧信息栏又被算进来；
//   ③ 输入框比屏幕高、上下框都不在屏幕上时，同样不能把信息栏算进来；
// 每种都同时验证：真草稿照样认得出（不放过真残留）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { inputSnapshot, createCodeAgentInputGuard } = require('../core/codeagent-input-guard');
const { codeAgentInputState, codeAgentPlaceholderRow } = require('../core/pty-prompt-submit');
const REAL = require('./fixtures/codeagent-commands-opentui.json').firstUnrecognized;

// 按显示宽度补齐（中文、全角占两列），与真实终端一致。
const cols = text => [...text].reduce((n, ch) => n + (/[　-鿿＀-￯]/.test(ch) ? 2 : 1), 0);
const pad = (text, width) => text + ' '.repeat(Math.max(0, width - cols(text)));
// 一个宽 W 列（框内）的 opentui 输入框；rows 是框内各行（不含框线），右边可选挂信息栏。
function box(rows, { width = 30, corners = '╭╮╰╯', panel = [] } = {}) {
  const [tl, tr, bl, br] = [...corners];
  const side = corners === '┏┓┗┛' ? '┃' : '│';
  const bar = '─'.repeat(width);
  const lines = ['  ● some earlier output', '', ` ${tl}${bar}${tr}${panel[0] ? '     ' + panel[0] : ''}`];
  rows.forEach((row, i) => lines.push(` ${side}${pad(row, width)}${side}${panel[i + 1] ? '     ' + panel[i + 1] : ''}`));
  lines.push(` ${bl}${bar}${br}`, '');
  return lines;
}
const FOOTER = ' Auto (Cycle shift+tab) | GLM';

test('窄终端：占位后的快捷键提示折到下一行，框是空的', () => {
  const screen = box([' > Anything I can assist you', ' with? (Ctrl+J 换行 · esc×2', ' 清空 · ↑↓ 历史)', FOOTER]);
  assert.equal(codeAgentInputState(screen, ''), 'empty');
  assert.deepEqual(inputSnapshot(screen), { state: 'empty', text: '' });
  const busy = box([' > 补充指令（Enter 排队等待发送）', ' (Ctrl+J 换行 · esc×2 清空)', FOOTER], { width: 40 });
  assert.deepEqual(inputSnapshot(busy), { state: 'empty', text: '' });
});

test('更窄：占位被截成「Anything I can assi…」也是空框', () => {
  const screen = box([' > Anything I can assi…', FOOTER]);
  assert.deepEqual(inputSnapshot(screen), { state: 'empty', text: '' });
  assert.equal(codeAgentPlaceholderRow('Anything I can assi…'), true);
  assert.equal(codeAgentPlaceholderRow('Anything'), false, '太短的前缀不算占位（可能是真草稿）');
  assert.equal(codeAgentPlaceholderRow('Anything else?'), false);
});

test('窄终端里真草稿折成两行，照样认出完整草稿', () => {
  const screen = box([' > 帮我看一下这个日志里为什么', ' 一直报超时', FOOTER]);
  assert.equal(inputSnapshot(screen).state, 'nonempty');
  assert.equal(inputSnapshot(screen).text, '帮我看一下这个日志里为什么\n一直报超时');
});

const PANEL = ['SESSION 9126c82a-bf70-4b35-9', '        954-144f5bded888', 'VERSION         1.2615.02.01', '', 'Update detected: 1.2615.02.'];
for (const corners of ['┌┐└┘', '┏┓┗┛']) {
  test(`框线换成 ${corners}（主题 / 字体）：右侧信息栏不算草稿，真草稿照样认出`, () => {
    const empty = box([' > Anything I can assist you with?', '', '', FOOTER], { width: 60, corners, panel: PANEL });
    assert.equal(codeAgentInputState(empty, ''), 'empty');
    assert.deepEqual(inputSnapshot(empty), { state: 'empty', text: '' });
    const draft = box([' > ', ' 第二行是旧草稿', '', FOOTER], { width: 60, corners, panel: PANEL });
    assert.equal(inputSnapshot(draft).state, 'nonempty');
    assert.equal(inputSnapshot(draft).text, '第二行是旧草稿');
  });
}

test('上下框都不在屏幕上：信息栏照样不算草稿', () => {
  const at = REAL.findIndex(line => line.includes('Anything I can assist you with?'));
  // 只保留输入行到底栏这几行（上框、下框都不在），右侧信息栏还在。
  const cut = [...REAL.slice(0, at - 1).filter(line => !/[╭╰]/.test(line)), ...REAL.slice(at, at + 4)];
  assert.ok(!cut.some(line => /[╭╰]/.test(line)), '确实没有框角');
  assert.equal(codeAgentInputState(cut, ''), 'empty');
  assert.deepEqual(inputSnapshot(cut), { state: 'empty', text: '' });
});

test('复核 P1/P2：像占位开头的真草稿不能判空，含「(Cycle shift+tab)」的草稿行不能当底栏截掉', () => {
  for (const draft of ['Try "npm test" again', '补充指令', '补充指令（E', 'Anything I can', 'Anything I c…x']) {
    const screen = box([` > ${draft}`, FOOTER], { width: 40 });
    assert.equal(inputSnapshot(screen).state, 'nonempty', draft);
    assert.equal(inputSnapshot(screen).text, draft, draft);
    assert.equal(codeAgentPlaceholderRow(draft), false, draft);
  }
  assert.equal(codeAgentPlaceholderRow('Try "refactor the auth module"'), true, 'Claude 系整句示例占位仍认');
  const second = box([' > ', ' 按 Auto (Cycle shift+tab)', FOOTER], { width: 40 });
  assert.equal(codeAgentInputState(second, ''), 'other');
  assert.equal(inputSnapshot(second).text, '按 Auto (Cycle shift+tab)');
  const third = box([' > ', ' 按 shift+tab (Cycle 模式) 切换', FOOTER], { width: 40 });
  assert.equal(inputSnapshot(third).text, '按 shift+tab (Cycle 模式) 切换');
});

test('发送前检查：窄终端空框直接放行，不按 Ctrl+U、不报「未能清空」', async () => {
  const screen = box([' > Anything I can assist you', ' with? (Ctrl+J 换行 · esc×2', ' 清空 · ↑↓ 历史)', FOOTER]);
  const writes = [];
  const manager = { getSession: () => ({ id: 's1', kind: 'codeagent', status: 'running' }), sessions: new Map(), writeToSession: (_sid, data) => writes.push(data) };
  let clock = 0;
  const guard = createCodeAgentInputGuard(manager, { openScreen: async () => ({ lines: async () => screen, dispose() {} }),
    sleep: async ms => { clock += ms; }, now: () => clock, diagnose: () => {}, setTimer: () => 0, clearTimer: () => {} });
  assert.equal((await guard.check('s1', {})).ok, true);
  assert.deepEqual(writes, []);
});
