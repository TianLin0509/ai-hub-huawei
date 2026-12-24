'use strict';
// #3132：Claude 一次问 4 个问题时，提问框里滚轮不动——输入栏把滚轮全转给了后面的终端。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { scrollsInsideComposer } = require('../renderer/composer-wheel');
function el(parentElement, { scroll = 100, client = 100, overflowY = 'visible', input = false } = {}) {
  const node = { nodeType: 1, parentElement, scrollHeight: scroll, clientHeight: client, overflowY };
  node.closest = () => { for (let n = node; n; n = n.parentElement) if (n.input) return n; return null; };
  node.input = input; return node;
}
const bar = el(null, { scroll: 900, overflowY: 'auto' });
bar.ownerDocument = { defaultView: { getComputedStyle: n => ({ overflowY: n.overflowY }) } };
test('放不下的提问框、授权详情自己滚；放得下的和输入框照旧转给终端', () => {
  const long = el(bar, { scroll: 900, client: 430, overflowY: 'auto' }), label = el(el(long));
  assert.equal(scrollsInsideComposer(label, bar), true);
  assert.equal(scrollsInsideComposer({ nodeType: 3, parentElement: label }, bar), true, '落在文字上也算');
  assert.equal(scrollsInsideComposer(el(el(bar, { overflowY: 'auto' })), bar), false, '内容放得下');
  assert.equal(scrollsInsideComposer(el(el(bar, { scroll: 900 })), bar), false, '不是滚动区');
  assert.equal(scrollsInsideComposer(el(el(bar, { scroll: 900, overflowY: 'auto', input: true })), bar), false, '输入框有自己的规则');
  assert.equal(scrollsInsideComposer(bar, bar), false);
});
test('输入栏的滚轮处理先问这一条，再决定转给终端', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  const body = src.slice(src.indexOf("bar.addEventListener('wheel'"));
  assert.ok(body.indexOf('scrollsInsideComposer(e.target, bar)') > 0 && body.indexOf('scrollsInsideComposer') < body.indexOf('e.preventDefault()'));
});
