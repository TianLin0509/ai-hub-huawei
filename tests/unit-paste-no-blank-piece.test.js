'use strict';
// 2026-11-29 黄区：CodeAgent 收到内容全是空白的一次粘贴就去读剪贴板图片（[Image #N]），大截图被模型拒收、整条消息丢失。
// 投递时每一段粘贴都必须带文字；空行并进相邻段，每段换行不超过 2（Claude 不折叠的上限），放不下就整段一次粘贴。
const test = require('node:test');
const assert = require('node:assert/strict');
const { writeBracketedPaste, splitInlinePastes, mergeBlankPieces, BP_START, BP_END } = require('../core/pty-prompt-submit');

async function pastes(text, options = { inlinePieces: true, gapMs: 0 }) {
  let raw = '';
  await writeBracketedPaste({ writeToSession: (_id, data) => { raw += data; } }, 's1', text, options);
  // 按起止符切出每一次粘贴的内容
  const list = [];
  let at = 0;
  while ((at = raw.indexOf(BP_START, at)) >= 0) { const end = raw.indexOf(BP_END, at); list.push(raw.slice(at + BP_START.length, end)); at = end + BP_END.length; }
  return list;
}
const nl = s => (s.match(/\n/g) || []).length;

const SAMPLES = {
  groupml: 'GM0 第一段\n\n第二段（上面 1 个空行）\n\n\n第三段（上面 2 个空行）\n@m1 请只回复 好的',
  roundtrip: 'RT0 第一段\n\n第二段（上面 1 个空行）\n续写 请只回复 好的',
  leadingBlank: '\n\n开头两个空行\n正文',
  trailingBlank: '正文\n结尾一个空行\n\n',
  spacesLine: '第一行\n   \n第三行',
  noBlank: '第一行\n第二行\n第三行',
};

for (const [name, text] of Object.entries(SAMPLES)) {
  test(`${name}: every paste carries text, content unchanged, ≤2 newlines per paste`, async () => {
    const list = await pastes(text);
    assert.equal(list.join(''), text.replace(/\r\n?/g, '\n'));
    for (const p of list) assert.match(p, /\S/, '有一段只有空白：' + JSON.stringify(p));
    if (list.length > 1) for (const p of list) assert.ok(nl(p) <= 2, JSON.stringify(p));
  });
}

test('blank lines that cannot fit next to text fall back to one whole paste (still carries text)', async () => {
  const text = '第一段\n\n\n\n\n第二段（上面 4 个空行）\n';
  const list = await pastes(text);
  assert.deepEqual(list, [text]);
});

test('before the fix the split produced newline-only pieces (the trigger)', () => {
  assert.ok(splitInlinePastes(SAMPLES.groupml).some(p => !/\S/.test(p)));
  assert.equal(mergeBlankPieces(splitInlinePastes(SAMPLES.groupml)).some(p => !/\S/.test(p)), false);
});

test('merge keeps pieces without blank lines as they were', () => {
  const pieces = splitInlinePastes(SAMPLES.noBlank);
  assert.deepEqual(mergeBlankPieces(pieces), pieces);
});

test('whitespace-only text cannot be split safely', () => {
  assert.equal(mergeBlankPieces(['\n', '\n']), null);
});

test('non-inline (whole paste) path unchanged', async () => {
  assert.deepEqual(await pastes(SAMPLES.groupml, { gapMs: 0 }), [SAMPLES.groupml]);
});

// 复审 P2：整条只有空白时 mergeBlankPieces 放不下、会回退成整段空白粘贴——底层直接拒绝，不写终端。
test('whole-blank message is refused before anything is written (notSent, both paths)', async () => {
  for (const options of [{ inlinePieces: true, gapMs: 0 }, { gapMs: 0 }]) {
    for (const text of ['\n', '\n\n', '   ', ' \n \n']) {
      let writes = 0;
      await assert.rejects(writeBracketedPaste({ writeToSession: () => { writes += 1; } }, 's1', text, options),
        e => e.notSent === true && e.code === 'blank-prompt');
      assert.equal(writes, 0, JSON.stringify(text));
    }
  }
});

test('empty text keeps its old behaviour (empty paste does not read the clipboard)', async () => {
  assert.deepEqual(await pastes(''), ['']);
});
