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
  assert.equal(contenteditableText(box(br())), '\n');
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
