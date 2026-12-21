'use strict';
// 卡片划词「问一下」（2026-12-21）：浮钮什么时候出现、点了带什么进问一下；引用拼问题；设置开关默认开。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCardSelectionAskButton, countChars } = require('../renderer/card-selection-ask.js');
const { composeQuoteQuestion, splitQuoteQuestion, DEFAULT_QUOTE_QUESTION } = require('../renderer/ask-aside-ui.js');
const { normalizeCardDisplayConfig, normalizeCardSelectionAsk } = require('../core/card-display-config.js');

// ---- 最小 DOM：只实现浮钮用到的接口（仓里没有 jsdom） ----
function makeEl(tag, { classes = [], attrs = {}, parent = null, text = '' } = {}) {
  const el = {
    nodeType: 1, tagName: tag.toUpperCase(), classList: new Set(classes), attrs: { ...attrs }, parentElement: parent,
    children: [], hidden: false, isConnected: true, style: {}, listeners: {}, textContent: text, offsetWidth: 56, offsetHeight: 24, dataset: attrs.dataset || {},
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    contains(node) { for (let n = node; n; n = n.parentElement) if (n === this) return true; return false; },
    getBoundingClientRect() { return this.rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    matches(sel) { return sel.split(',').map(s => s.trim()).some(s => matchOne(this, s)); },
    closest(sel) { for (let n = this; n; n = n.parentElement) if (n.matches(sel)) return n; return null; },
  };
  if (parent) parent.children.push(el);
  return el;
}
// 支持本模块用到的选择器：tag、.cls、[attr]、[attr="v"]、以及「祖先 后代」两段式。
function matchSimple(el, s) {
  const m = s.match(/^([a-z]*)((?:\.[\w-]+)*)((?:\[[^\]]+\])*)$/i);
  if (!m) return false;
  if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
  for (const c of (m[2].match(/\.[\w-]+/g) || [])) if (!el.classList.has(c.slice(1))) return false;
  for (const a of (m[3].match(/\[[^\]]+\]/g) || [])) {
    const [, name, value] = a.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
    if (!(name in el.attrs)) return false;
    if (value !== undefined && String(el.attrs[name]) !== value) return false;
  }
  return true;
}
function matchOne(el, s) {
  const parts = s.split(/\s+/);
  if (!matchSimple(el, parts.pop())) return false;
  let node = el.parentElement;
  while (parts.length) { const want = parts.pop(); while (node && !matchSimple(node, want)) node = node.parentElement; if (!node) return false; node = node.parentElement; }
  return true;
}
function textNode(parent, text) { return { nodeType: 3, parentElement: parent, textContent: text }; }

function setup({ askHidden = false, setting = 'on', currentSid = 's1' } = {}) {
  const docListeners = {};
  const body = makeEl('body');
  const overlay = makeEl('div', { classes: ['msg-overlay'], attrs: { id: 'msg-overlay' }, parent: body });
  const card = makeEl('div', { classes: ['turn-card', 'assistant'], attrs: { dataset: { sessionId: 's1' } }, parent: overlay });
  card.dataset = { sessionId: 's1' };
  const turnBody = makeEl('div', { classes: ['turn-body'], parent: card });
  const thinking = makeEl('div', { classes: ['turn-thinking-body'], parent: card });
  const code = makeEl('pre', { parent: turnBody });
  const otherCard = makeEl('div', { classes: ['turn-card'], parent: overlay }); otherCard.dataset = { sessionId: 's2' };
  const otherBody = makeEl('div', { classes: ['turn-body'], parent: otherCard });
  const composer = makeEl('textarea', { parent: body });
  const askDrawer = makeEl('section', { classes: ['ask', 'ask-aside'], parent: body });
  const askP = makeEl('p', { parent: askDrawer });
  const opened = [];
  const ui = { button: { hidden: askHidden }, openWithQuote: text => { opened.push(text); return true; }, currentSessionId: () => currentSid };
  let selection = null;
  const document = {
    body: { appendChild: el => { el.parentElement = body; } },
    documentElement: { dataset: { cardSelectionAsk: setting } },
    createElement: tag => makeEl(tag),
    addEventListener: (type, fn) => { (docListeners[type] ||= []).push(fn); },
  };
  const window = {
    innerWidth: 1440, innerHeight: 900, __askAsideUi: ui,
    getSelection: () => selection || { rangeCount: 0, isCollapsed: true, toString: () => '', removeAllRanges() {} },
    setTimeout: fn => fn(),
  };
  const quoteButton = makeEl('button'); quoteButton.hidden = true;
  const quoteController = { button: quoteButton, hide() { quoteButton.hidden = true; } };
  const ctl = createCardSelectionAskButton({ document, window, quoteController,
    getCardSessionId: c => c.dataset?.sessionId || null });
  ctl.init();
  const select = (node, text, focusNode = node) => {
    selection = { rangeCount: 1, isCollapsed: !text, anchorNode: textNode(node, text), focusNode: textNode(focusNode, text),
      toString: () => text, getRangeAt: () => ({ getBoundingClientRect: () => ({ left: 300, top: 200, right: 500, bottom: 220, width: 200, height: 20 }) }),
      removeAllRanges() { selection = null; } };
  };
  const fire = (type, event = {}) => { for (const fn of docListeners[type] || []) fn({ target: body, ...event }); };
  return { ctl, select, fire, opened, ui, document, quoteButton, nodes: { turnBody, thinking, code, otherBody, composer, askP } };
}

test('选中卡片正文、思考块、代码块里的一句，松开鼠标后浮出「问一下」，点了带原文打开问一下', () => {
  for (const where of ['turnBody', 'thinking', 'code']) {
    const t = setup();
    t.select(t.nodes[where], '按仓库约定先判断能不能用回放');
    t.fire('mouseup');
    assert.equal(t.ctl.button?.hidden, false, `${where} 应浮出`);
    assert.equal(t.ctl.button.textContent, '问一下');
    for (const fn of t.ctl.button.listeners.click) fn({ preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(t.opened, ['按仓库约定先判断能不能用回放']);
    assert.equal(t.ctl.button.hidden, true, '点完收起');
  }
});

test('不该弹：不到 2 个字、输入框里、问一下抽屉里、没松开鼠标、会话不支持问一下、别的会话的卡片、设置关掉', () => {
  const cases = [
    ['单字', t => t.select(t.nodes.turnBody, ' 好 ')],
    ['输入框', t => t.select(t.nodes.composer, '输入框里的一句话')],
    ['问一下抽屉', t => t.select(t.nodes.askP, '抽屉里的回答')],
    ['跨两张卡', t => t.select(t.nodes.turnBody, '跨卡选中的文字', t.nodes.otherBody)],
    ['别的会话', t => t.select(t.nodes.otherBody, '分屏另一侧的卡片')],
  ];
  for (const [label, act] of cases) {
    const t = setup(); act(t); t.fire('mouseup');
    assert.ok(!t.ctl.button || t.ctl.button.hidden, label);
  }
  // 还在拖选：没有 mouseup 就不评估
  { const t = setup(); t.select(t.nodes.turnBody, '还在拖着选'); assert.equal(t.ctl.button, null, '拖选中'); }
  { const t = setup({ askHidden: true }); t.select(t.nodes.turnBody, '当前会话不支持问一下'); t.fire('mouseup'); assert.ok(!t.ctl.button || t.ctl.button.hidden, '不支持'); }
  { const t = setup(); t.ui.quoteBlocked = () => true; t.select(t.nodes.turnBody, '卡片方式的 Claude 会话'); t.fire('mouseup'); assert.ok(!t.ctl.button || t.ctl.button.hidden, '一直问不了的会话'); }
  { const t = setup({ setting: 'off' }); t.select(t.nodes.turnBody, '设置里关掉了'); t.fire('mouseup'); assert.ok(!t.ctl.button || t.ctl.button.hidden, '设置关'); }
});

test('拖选没松手时按 Shift 也不浮出；点之前切了会话或卡片没了就丢弃，不把选文带进别的会话（审查第 1 轮）', () => {
  { const t = setup(); t.select(t.nodes.turnBody, '按住左键还在拖'); t.fire('mousedown', { button: 0 }); t.fire('keyup', { key: 'Shift', shiftKey: true });
    assert.ok(!t.ctl.button || t.ctl.button.hidden, '左键按着'); t.fire('mouseup', { button: 0 }); assert.equal(t.ctl.button.hidden, false, '松手后才浮出'); }
  const clickFloat = t => { for (const fn of t.ctl.button.listeners.click) fn({ preventDefault() {}, stopPropagation() {} }); };
  { let sid = 's1'; const t = setup(); t.ui.currentSessionId = () => sid;
    t.select(t.nodes.turnBody, '甲会话里的一句'); t.fire('mouseup'); sid = 's2'; clickFloat(t); assert.deepEqual(t.opened, [], '切到乙后不带甲的选文'); }
  { const t = setup(); t.select(t.nodes.turnBody, '卡片被重画'); t.fire('mouseup'); t.ctl.pending.card.isConnected = false; clickFloat(t); assert.deepEqual(t.opened, []); }
});

test('Esc、点别处、滚动都收起', () => {
  for (const [type, event] of [['keydown', { key: 'Escape' }], ['mousedown', {}], ['scroll', {}]]) {
    const t = setup();
    t.select(t.nodes.turnBody, '一句要问的话'); t.fire('mouseup');
    assert.equal(t.ctl.button.hidden, false);
    t.fire(type, event);
    assert.equal(t.ctl.button.hidden, true, type);
    assert.equal(t.ctl.pending, null);
  }
});

test('「❝ 引用」浮钮在时贴在它左边同一行，不重叠', () => {
  const t = setup();
  t.quoteButton.hidden = false; t.quoteButton.rect = { left: 440, top: 170, right: 500, bottom: 194, width: 60, height: 24 };
  t.select(t.nodes.turnBody, '正文里的一句'); t.fire('mouseup');
  assert.equal(t.ctl.button.style.top, '170px');
  assert.ok(parseInt(t.ctl.button.style.left, 10) + t.ctl.button.offsetWidth <= 440, '在引用左边');
});

test('引用拼进问题：不填问默认「解释一下这段」，超 3000 字截断并注明，控制字符去掉，历史里能拆回引用和问题', () => {
  const q = composeQuoteQuestion('第一行\n第二行\x07', '');
  assert.ok(q.endsWith(DEFAULT_QUOTE_QUESTION));
  assert.ok(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(q), '服务端会拒控制字符');
  assert.deepEqual(splitQuoteQuestion(q), { quote: '第一行\n第二行', question: DEFAULT_QUOTE_QUESTION });
  const long = composeQuoteQuestion('字'.repeat(5000), '这段讲什么');
  assert.ok(long.length <= 8000, '服务端上限 8000 字');
  // 双单元字符（表情）按 UTF-16 计长：拼好后仍不超上限，且不截半个字符
  const wide = composeQuoteQuestion('😀'.repeat(3000), '字'.repeat(2000));
  assert.ok(wide.length <= 8000, `UTF-16 长度 ${wide.length}`);
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(wide), '没有截半的代理对');
  assert.ok(long.includes('引用过长'));
  assert.equal(splitQuoteQuestion(long).question, '这段讲什么');
  assert.equal(splitQuoteQuestion('普通问题'), null);
  assert.equal(composeQuoteQuestion('', '只问不引'), '只问不引');
  // 引用里自带「」和空行也能拆对
  const tricky = composeQuoteQuestion('他说「好」\n\n然后', '为什么');
  assert.deepEqual(splitQuoteQuestion(tricky), { quote: '他说「好」\n\n然后', question: '为什么' });
});

test('设置：默认开，明确关掉才关；读写走 ui.card_selection_ask', () => {
  assert.equal(normalizeCardSelectionAsk(undefined), true);
  assert.equal(normalizeCardSelectionAsk(''), true);
  assert.equal(normalizeCardSelectionAsk(false), false);
  assert.equal(normalizeCardSelectionAsk('false'), false);
  assert.equal(normalizeCardSelectionAsk('off'), false);
  assert.equal(normalizeCardDisplayConfig({}).cardSelectionAsk, true);
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  assert.ok(read('main/ipc/config-handlers.js').includes('card_selection_ask'));
  assert.ok(read('core/hub-config.js').includes("'ui.card_selection_ask'"));
  assert.ok(read('renderer/index.html').includes('id="cfg-card-selection-ask" checked'));
  // 只比对模块名与调用：别在测试源码里写出完整的 require 字面量（公开版引用检查会把它当成本目录下的模块）。
  assert.ok(read('renderer/renderer.js').includes("card-selection-ask.js').createCardSelectionAskButton("));
});

test('数字数时忽略空白', () => {
  assert.equal(countChars(' a \n'), 1);
  assert.equal(countChars('问一'), 2);
  assert.equal(countChars('😀😀'), 2);
});
