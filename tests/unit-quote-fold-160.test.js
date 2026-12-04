'use strict';
// #160 已发消息里的长引用默认收起（renderer/conversation-message-view.js renderUserText）：
// 渲染口径、多段与 CRLF、展开态在重绘 / 乐观卡转正后保持（message-disclosure-state）、跟底暂停、复制为图片隐藏开关、英文文案。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const quote = require('../renderer/card-quote.js');
const view = require('../renderer/conversation-message-view.js');

const NL = String.fromCharCode(10), CRLF = String.fromCharCode(13, 10);
const ts = new Date(2026, 11, 5, 14, 32).getTime();
const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const md = v => `<p>${esc(v)}</p>`;
const render = text => view.renderMessageBody(text, { isUser: true, escapeHtml: esc, renderMarkdown: md });
const lines = (n, tag = '行') => Array.from({ length: n }, (_, i) => `第${i + 1}${tag} <b>`).join(NL);
const block = body => quote.formatQuoteBlock({ who: 'Claude', role: 'assistant', ts }, body);
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('20 行引用：默认收起、全文仍在、开关不进复制、追问紧跟其后', () => {
  const html = render(block(lines(20)) + '那这个怎么改？');
  assert.equal((html.match(/class="conversation-quote-fold"/g) || []).length, 1);
  assert.match(html, /<details class="conversation-quote-toggle" data-fold-index="0" data-copy-exclude><summary>/);
  assert.ok(!/<details class="conversation-quote-toggle"[^>]*\sopen/.test(html), '默认不展开');
  assert.match(html, /<span class="conversation-quote-expand">展开<\/span><span class="conversation-quote-collapse">收起<\/span>/);
  assert.ok(html.includes('&gt; 第20行 &lt;b&gt;'), '全文保留（已转义），收起只靠 CSS');
  assert.match(html, /<\/details><\/div>那这个怎么改？<\/div>$/, '引用块后不多出空行');
});

test('短引用（≤3 行）、普通 > 文字、助手回答都不动', () => {
  const short = block(['a', 'b', 'c'].join(NL)) + '追问';
  assert.equal(render(short), `<div class="conversation-user-text">${esc(short)}</div>`);
  assert.ok(!render(['> 普通引用', '> 1', '> 2', '> 3', '> 4'].join(NL)).includes('quote-fold'));
  assert.ok(!view.renderMessageBody(block(lines(20)), { isUser: false, escapeHtml: esc, renderMarkdown: md }).includes('quote-fold'));
});

test('一条消息多段长引用各自编号；CRLF 换行同样识别', () => {
  const html = render(block(lines(5)) + '中间一句' + NL + block(lines(6, '条')) + '最后');
  assert.deepEqual([...html.matchAll(/data-fold-index="(\d)"/g)].map(m => m[1]), ['0', '1']);
  assert.ok(html.includes('中间一句') && html.includes('最后'));
  const crlf = render(block(lines(8)).split(NL).join(CRLF) + '追问');
  assert.ok(crlf.includes('class="conversation-quote-fold"'), 'CRLF 文本也收起');
});

// 最小假 DOM：只实现 message-disclosure-state 用到的 closest / querySelectorAll / dataset / open。
function fakeCard(turnId, foldCount, doc) {
  const card = { dataset: { sessionId: 's1', turnId }, ownerDocument: doc, closest: sel => (sel.includes('data-turn-id') ? card : null) };
  card.folds = Array.from({ length: foldCount }, (_, i) => {
    const details = { className: 'conversation-quote-toggle', dataset: { foldIndex: String(i) }, open: false,
      matches: sel => sel.includes('details.conversation-quote-toggle'),
      closest: sel => (sel.includes('data-turn-id') ? card : null) };
    details.summary = { parentElement: details, closest: sel => (sel === 'summary' ? details.summary : null) };
    return details;
  });
  card.querySelectorAll = () => card.folds;
  return card;
}
function fakeDoc() {
  const doc = { listeners: [], addEventListener: (type, fn) => doc.listeners.push(fn) };
  doc.click = details => { doc.listeners.forEach(fn => fn({ target: details.summary })); details.open = !details.open; };
  return doc;
}

test('点过展开的引用，整卡重绘后仍展开；同卡另一段不受影响', () => {
  const state = require('../renderer/message-disclosure-state');
  const doc = fakeDoc();
  const first = fakeCard('t-redraw', 2, doc);
  state.restore(first);
  doc.click(first.folds[1]);
  const redrawn = fakeCard('t-redraw', 2, doc);
  state.restore(redrawn);
  assert.equal(redrawn.folds[1].open, true, '第 2 段保持展开');
  assert.equal(redrawn.folds[0].open, false, '第 1 段仍收起');
  doc.click(redrawn.folds[1]);
  const again = fakeCard('t-redraw', 2, doc);
  state.restore(again);
  assert.equal(again.folds[1].open, false, '再点收起后重绘也是收起');
});

test('乐观卡转正：在乐观卡上点开的引用，换成真实 turn id 的卡片后仍展开', () => {
  const state = require('../renderer/message-disclosure-state');
  const doc = fakeDoc();
  const pending = fakeCard('pending-user-1', 1, doc);
  state.restore(pending);
  doc.click(pending.folds[0]);
  state.carry(pending, 'real-turn-9');
  const real = fakeCard('real-turn-9', 1, doc);
  state.restore(real);
  assert.equal(real.folds[0].open, true);
  assert.match(read('renderer/turn-card-renderer.js'), /message-disclosure-state'\)\.carry\(first, turn\.id\)/, '转正处接了 carry');
});

test('接线：重绘快照认这个开关、跟底按 summary 暂停、复制为图片隐藏开关、颜色用主题变量', () => {
  assert.match(read('renderer/message-disclosure-state.js'), /details\.conversation-quote-toggle/);
  assert.match(read('renderer/turn-card-renderer.js'), /contains\('conversation-quote-toggle'\)\) return require\('\.\/message-disclosure-state'\)\.key/);
  assert.match(read('renderer/card-follow-scroll.js'), /closest\?\.\('summary/, '点 summary（含引用开关）即停止跟底');
  const css = read('renderer/conversation-stream.css');
  assert.match(css, /\.conversation-quote-fold:not\(:has\(> details\[open\]\)\) > \.conversation-quote-text \{[^}]*-webkit-line-clamp: 4/);
  assert.match(css, /\.hub-image-capture-target \.conversation-quote-toggle,/);
  assert.match(read('renderer/meeting-room.js'), /require\('\.\/visible-card-text'\)\.extractVisibleCardText\(shown\)/, '群聊问题目录兜底读文字时排除开关');
  const rules = css.split(NL).filter(line => line.includes('conversation-quote'));
  assert.ok(rules.every(line => !/#[0-9a-f]{3,8}\b|rgba?\(/i.test(line)), '没有写死颜色');
});

test('英文界面：开关文字经 core/i18n 取到 Expand / Collapse', () => {
  const i18n = require('../core/i18n');
  const before = i18n.getLanguage();
  try {
    i18n.setLanguage('en');
    const html = render(block(lines(10)) + 'q');
    assert.match(html, /conversation-quote-expand">Expand</);
    assert.match(html, /conversation-quote-collapse">Collapse</);
  } finally { i18n.setLanguage(before); }
});

test('复制为图片：收起的长引用截图时临时展开拿全文，截完恢复收起；用户已展开的保持展开', () => {
  const { prepare } = require('../renderer/message-image-copy.js');
  const classes = () => { const set = new Set(); return { add: c => set.add(c), remove: c => set.delete(c), has: c => set.has(c) }; };
  const collapsed = { open: false }, opened = { open: true };
  const el = { classList: classes(), matches: () => false,
    querySelectorAll: sel => (sel === 'details.conversation-quote-toggle' ? [collapsed, opened] : []) };
  const doc = { body: { classList: classes() }, querySelectorAll: () => [] };
  const restore = prepare(el, doc);
  assert.equal(collapsed.open, true, '截图期间展开，图片里是全文');
  assert.equal(opened.open, true);
  assert.ok(el.classList.has('hub-image-capture-target'), '截图态（开关隐藏）');
  restore();
  assert.equal(collapsed.open, false, '截完回到收起态');
  assert.equal(opened.open, true, '用户原本展开的不动');
  assert.ok(!el.classList.has('hub-image-capture-target'));
});

test('问题目录兜底读文字排除开关（单会话卡片）', () => {
  assert.match(read('renderer/card-question-navigator.js'), /require\('\.\/visible-card-text'\)\.extractVisibleCardText\(body\)/);
});
