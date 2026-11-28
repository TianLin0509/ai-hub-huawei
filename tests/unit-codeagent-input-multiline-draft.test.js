'use strict';
// 2026-11-29 审查 P1：判断「输入框是空的」只看了首行。首行「> 」空着、第二行还留着没发出去的草稿时，
// inputSnapshot 和 codeAgentInputState 都判成「空」，preserveInput 也放行，新消息会和旧草稿拼在一起发出去。
// 修法：看整个输入区（从「│ >」到底栏 / 框线），框里的空行不算结束。
const test = require('node:test');
const assert = require('node:assert/strict');
const { inputSnapshot, createCodeAgentInputGuard } = require('../core/codeagent-input-guard');
const { codeAgentInputState } = require('../core/pty-prompt-submit');

const box = rows => [
  '      ╭────────────────────────────────────────────────────────────────────╮     ',
  ...rows.map(row => `      │ ${row.padEnd(66)} │     `),
  '      │ Bypass (Cycle shift+tab) | GLM-5.2-WX-Auto          @  ✲  ↵  ▷   │     ',
  '      ╰────────────────────────────────────────────────────────────────────╯     ',
];
// 审查给的那一屏：首行「> 」后面是空白，第二行是没发出去的草稿。
const DRAFT_ON_ROW_2 = box(['> ', 'user unsent draft']);

test('first row empty, draft on the second row → not empty', () => {
  assert.equal(codeAgentInputState(DRAFT_ON_ROW_2, ''), 'other');
  assert.deepEqual(inputSnapshot(DRAFT_ON_ROW_2), { state: 'nonempty', text: 'user unsent draft' });
});

test('draft after a blank line inside the box is still seen', () => {
  const screen = box(['> ', '', 'second paragraph of an old draft']);
  assert.equal(codeAgentInputState(screen, ''), 'other');
  assert.equal(inputSnapshot(screen).state, 'nonempty');
  assert.match(inputSnapshot(screen).text, /second paragraph of an old draft/);
});

test('the prompt being sent that wraps onto row 2 counts as pending, not as another draft', () => {
  const prompt = '请帮我把下周 MU 灰度评审的数据对比整理成一页表格';
  assert.equal(codeAgentInputState(box(['> 请帮我把下周 MU 灰度评审的', '数据对比整理成一页表格']), prompt), 'pending');
});

test('really empty box (placeholder, blank row, footer) stays empty', () => {
  for (const rows of [['> Anything I can assist you with? (Ctrl+J 换行 · esc×2 清空 · ↑↓ 历史)', ''], ['> ', ''], ['> ']]) {
    assert.equal(codeAgentInputState(box(rows), ''), 'empty', JSON.stringify(rows));
    assert.deepEqual(inputSnapshot(box(rows)), { state: 'empty', text: '' }, JSON.stringify(rows));
  }
});

test('the box below the input (RECENT SESSIONS) is not read as part of the draft', () => {
  const screen = [...box(['> ']), ...box(['RECENT SESSIONS                   /sessions'])];
  assert.equal(codeAgentInputState(screen.slice(0, 5), ''), 'empty');
  assert.equal(inputSnapshot(screen.slice(0, 5)).state, 'empty');
});

// 复核 P1（2026-11-29）：正文里带框线字符、或提到「Cycle shift+tab」，不能被当成输入框结束而截掉。
for (const draft of ['项目结构：└── src/index.js', '草稿中引用 Cycle shift+tab 这个快捷键', '│ 表格里的竖线 | 和 ─── 分隔']) {
  test(`draft on row 2 containing box glyphs or the footer phrase is still seen: ${draft}`, async () => {
    const screen = box(['> ', draft]);
    assert.equal(codeAgentInputState(screen, ''), 'other');
    assert.equal(inputSnapshot(screen).state, 'nonempty');
    assert.ok(inputSnapshot(screen).text.includes(draft.replace(/^│ /, '')), inputSnapshot(screen).text);
    const manager = { getSession: () => ({ id: 's1', kind: 'codeagent', status: 'running' }), sessions: new Map(), writeToSession: () => { throw new Error('must not write'); } };
    const guard = createCodeAgentInputGuard(manager, { openScreen: async () => ({ lines: async () => screen, dispose() {} }), sleep: async () => {}, diagnose: () => {} });
    assert.equal((await guard.check('s1', { preserveInput: true })).ok, false);
  });
}

test('only a whole border row or the aligned footer row ends the box', () => {
  const { codeAgentBoxEnd } = require('../core/pty-prompt-submit');
  assert.equal(codeAgentBoxEnd('      ╰────────────────────────╯     '), true);
  assert.equal(codeAgentBoxEnd('      │ Bypass (Cycle shift+tab) | GLM-5.2-WX-Auto     @  ✲  ↵  ▷   │'), true);
  assert.equal(codeAgentBoxEnd('      │ 项目结构：└── src/index.js                 │'), false);
  assert.equal(codeAgentBoxEnd('      │ 草稿中引用 Cycle shift+tab 这个快捷键       │'), false);
  assert.equal(codeAgentBoxEnd('      │                                          │'), false);
});

test('preserveInput check refuses to send over a draft on row 2', async () => {
  const manager = { getSession: () => ({ id: 's1', kind: 'codeagent', status: 'running' }), sessions: new Map(), writeToSession: () => { throw new Error('must not write'); } };
  const guard = createCodeAgentInputGuard(manager, { openScreen: async () => ({ lines: async () => DRAFT_ON_ROW_2, dispose() {} }), sleep: async () => {}, diagnose: () => {} });
  const result = await guard.check('s1', { preserveInput: true });
  assert.equal(result.ok, false);
  assert.equal(result.input?.text, 'user unsent draft');
});
