'use strict';
// 2026-11-29 黄区 E2 S6：输入框发多行，用户的 1 个空行到 CodeAgent 变成 2 个（PTY 与 Lite 都是 10/10）。
// 根因在取文本：粘贴 / CDP 输入多行时 Chromium 存成「a<div><br></div><div>b</div>」，innerText 给 "a\n\n\nb"。
// 下面的 DOM 结构原样取自真实 Chromium（Electron 隐藏窗口里 execCommand insertText / insertLineBreak / webContents.insertText 的结果）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { contenteditableText } = require('../renderer/contenteditable-text');

// 最小 DOM：只要 nodeType / tagName / firstChild / nextSibling / nodeValue。
function link(node, children) {
  node.firstChild = children[0] || null;
  children.forEach((child, i) => { child.nextSibling = children[i + 1] || null; });
  return node;
}
const t = value => ({ nodeType: 3, nodeValue: value });
const br = () => ({ nodeType: 1, tagName: 'BR', firstChild: null });
const el = (tag, ...children) => link({ nodeType: 1, tagName: tag }, children);
const box = (...children) => el('DIV', ...children);

test('pasted text with one blank line keeps exactly one blank line', () => {
  // 真实结构：a<div><br></div><div>b</div>（innerText = "a\n\n\nb"）
  assert.equal(contenteditableText(box(t('a'), el('DIV', br()), el('DIV', t('b')))), 'a\n\nb');
});

test('two blank lines stay two (innerText gave four)', () => {
  assert.equal(contenteditableText(box(t('a'), el('DIV', br()), el('DIV', br()), el('DIV', t('b')))), 'a\n\n\nb');
});

test('plain multi-line paste without blank lines is unchanged', () => {
  assert.equal(contenteditableText(box(t('a'), el('DIV', t('b')), el('DIV', t('c')))), 'a\nb\nc');
});

test('leading blank line', () => {
  // <div><br></div><div>a</div>
  assert.equal(contenteditableText(box(el('DIV', br()), el('DIV', t('a')))), '\na');
});

test('Shift+Enter (insertLineBreak) keeps its newlines as typed (156 behaviour)', () => {
  // white-space:pre-wrap 输入框里 insertLineBreak 写成文字里的 \n
  assert.equal(contenteditableText(box(t('a\n\nb'))), 'a\n\nb');
  assert.equal(contenteditableText(box(t('a'), br(), t('b'))), 'a\nb');
});

test('paste then Shift+Enter then typing', () => {
  // a<div><br></div><div>b\nc</div>
  assert.equal(contenteditableText(box(t('a'), el('DIV', br()), el('DIV', t('b\nc')))), 'a\n\nb\nc');
});

test('paste chip markers and inline spans pass through untouched', () => {
  const chip = el('SPAN', t('⁣p1⁤'));
  assert.equal(contenteditableText(box(t('x'), chip, t('y'))), 'x⁣p1⁤y');
});

test('block-only content: <div>a</div><div>b</div>', () => {
  assert.equal(contenteditableText(box(el('DIV', t('a')), el('DIV', t('b')))), 'a\nb');
});

test('empty and null inputs', () => {
  assert.equal(contenteditableText(null), '');
  assert.equal(contenteditableText(box()), '');
  // 空输入框里 Chromium 留的那个 <br> 只是占位。
  assert.equal(contenteditableText(box(br())), '');
});

// 复审 P2-①：最后一个空段落里的占位 <br> 不算换行（草稿、展开编辑、恢复拼接都会读到）。
test('trailing empty paragraph counts as one line end, not two', () => {
  assert.equal(contenteditableText(box(t('a'), el('DIV', br()))), 'a\n');
  assert.equal(contenteditableText(box(el('DIV', t('a')), el('DIV', br()))), 'a\n');
  assert.equal(contenteditableText(box(el('DIV', t('a'), br()))), 'a', '块里文字后面的占位 <br>');
  assert.equal(contenteditableText(box(t('a'), br(), br())), 'a\n', '行尾 Shift+Enter 后 Chromium 补的占位 <br>');
});

// 复审 P2-②：块结束后接着的行内文字另起一行。
test('inline text right after a block starts a new line', () => {
  assert.equal(contenteditableText(box(el('DIV', t('a')), t('b'))), 'a\nb');
  assert.equal(contenteditableText(box(el('DIV', t('a')), el('SPAN', t('b')))), 'a\nb');
  assert.equal(contenteditableText(box(el('DIV', el('DIV', t('a'))), t('b'))), 'a\nb', '嵌套块');
});

test('session composer reads through the new serializer, not innerText', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  const fn = src.slice(src.indexOf('function readContenteditableRawText'), src.indexOf('function readContenteditablePlainText'));
  assert.match(fn, /contenteditable-text'\)\.contenteditableText\(el\)/);
  assert.doesNotMatch(fn, /innerText/);
});

// 群聊输入框（renderer/meeting-room.js 等）同一个毛病：取文字收口到同一个函数，粘贴多行后空行数不变。
test('group composer: pasted multi-line with blank lines keeps its blank lines', () => {
  // 群聊输入框粘贴同样走 execCommand insertText，结构与会话输入框相同。
  const pasted = box(t('第一段'), el('DIV', br()), el('DIV', t('第二段')), el('DIV', br()), el('DIV', br()), el('DIV', t('第三段')));
  assert.equal(contenteditableText(pasted), '第一段\n\n第二段\n\n\n第三段');
});

test('group composer: text before the caret uses the same serialization (mention lookup)', () => {
  // 光标在第二段中间：range.cloneContents() 得到「a<div><br></div><div>b」这种被截断的片段。
  const before = { nodeType: 11, firstChild: null };
  link(before, [t('a'), el('DIV', br()), el('DIV', t('@b'))]);
  const full = contenteditableText(box(t('a'), el('DIV', br()), el('DIV', t('@bc'))));
  const head = contenteditableText(before);
  assert.equal(full.slice(0, head.length), head);
  assert.equal(head.lastIndexOf('@'), 3);
});

test('plain objects without DOM fields fall back to innerText/textContent', () => {
  assert.equal(contenteditableText({ innerText: 'x\ny' }), 'x\ny');
  assert.equal(contenteditableText({ textContent: 'z' }), 'z');
});

test('group composer and composer helpers no longer read the input box via innerText', () => {
  const read = name => fs.readFileSync(path.join(__dirname, '..', 'renderer', name), 'utf8');
  const room = read('meeting-room.js');
  assert.match(room, /contenteditableText: _composerText/);
  // 剩下的 innerText 只能是卡片 / 面板文字，不是输入框。
  const left = room.split('\n').filter(line => /innerText/.test(line) && !/^\s*\/\//.test(line));
  for (const line of left) assert.match(line, /conversation-user-text|mr-ft-preview|mr-ft-bottom|panel\.innerText/, line.trim());
  for (const name of ['group-composer-tools.js', 'composer-codeagent-input.js', 'prompt-polish.js']) {
    assert.doesNotMatch(read(name), /input\.innerText/, name);
  }
});

// 复审 P1（d548f9d7c）：读去掉了尾部占位，写回时得补回，否则「a\n」恢复后续写成「ab\n」。
// 这里用最小 DOM 模拟写回，逐个核对「写回 → 读」不丢不多；续写那半段在真实 Chromium 里核过（Electron 隐藏窗口探针）。
function fakeDocument() {
  const append = (parent, child) => {
    child.nextSibling = null;
    if (!parent.firstChild) parent.firstChild = child; else { let n = parent.firstChild; while (n.nextSibling) n = n.nextSibling; n.nextSibling = child; }
    return child;
  };
  const mk = tag => ({ nodeType: 1, tagName: tag, firstChild: null, dataset: {}, appendChild(child) { return append(this, child); },
    set textContent(v) { this.firstChild = null; if (v) append(this, { nodeType: 3, nodeValue: String(v) }); } });
  return { createTextNode: v => ({ nodeType: 3, nodeValue: String(v) }), createElement: mk, mk };
}
test('write back then read returns the same text, including trailing blank lines', () => {
  const chips = require('../renderer/composer-paste-chips');
  const doc = fakeDocument();
  for (const v of ['a\n', 'a\n\n', 'a\n\nb', 'a', '\n', 'a\n\n\nretry', '第一段\n\n第二段\n']) {
    const input = doc.mk('DIV');
    chips.renderRawComposerText(input, v, { document: doc });
    assert.equal(contenteditableText(input), v, JSON.stringify(v));
    const last = (() => { let n = input.firstChild, l = null; while (n) { l = n; n = n.nextSibling; } return l; })();
    assert.equal(!!last && String(last.tagName).toUpperCase() === 'BR', v.endsWith('\n'), '以换行结尾才补占位 <br>：' + JSON.stringify(v));
  }
});

// 复审 P2（d548f9d7c）：@ 前缀在整框上按同一规则算光标，不把截下来的片段末尾 <br> 当占位。
test('caret index for @ lookup is computed on the whole box', () => {
  const { contenteditableTextAt } = require('../renderer/contenteditable-text');
  const botText = t('@bot'), tail = t('tail');
  const inner = el('DIV', botText, br(), tail);
  const root = box(t('a'), el('DIV', br()), inner);
  const query = (container, offset) => {
    const r = contenteditableTextAt(root, container, offset);
    const before = r.text.slice(0, r.caret), at = before.lastIndexOf('@');
    const q = at < 0 ? null : before.slice(at + 1);
    return q === null || /\s/.test(q) ? null : q;
  };
  assert.equal(contenteditableTextAt(root, tail, 0).text, 'a\n\n@bot\ntail');
  assert.equal(query(tail, 0), null, '光标在 tail 前不能匹配上一行的 @bot');
  assert.equal(query(botText, 2), 'b');
  assert.equal(query(botText, 4), 'bot');
  assert.equal(query(tail, 4), null);
  assert.equal(contenteditableTextAt(root, root, 3).caret, 'a\n\n@bot\ntail'.length, '光标在整框末尾');
});
