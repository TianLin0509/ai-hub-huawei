'use strict';
// 「复制为 HTML」粘到 Word / OneNote 字号错乱（#2794）：Word 导入剪贴板 HTML 时表格单元格不继承外层 div 的字号，
// 回落到默认字号，于是正文与表格字号不一致。导出的正文块（段落、列表项、表格、表头、单元格）都要显式写同一套字体字号。
// 仓里没有 jsdom，这里用最小的假 DOM 跑 htmlOf（只实现它用到的接口）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { htmlOf } = require('../renderer/reply-copy-menu');

class El {
  constructor(tag, attrs = {}, children = []) {
    this.tagName = tag.toUpperCase();
    this._attrs = new Map(Object.entries(attrs));
    this.children = children;
    this.parentElement = null;
    children.forEach(c => { if (typeof c !== 'string') c.parentElement = this; });
    this.ownerDocument = fakeDoc;
  }
  get attributes() { return Array.from(this._attrs, ([name, value]) => ({ name, value })); }
  setAttribute(n, v) { this._attrs.set(n, String(v)); }
  removeAttribute(n) { this._attrs.delete(n); }
  hasAttribute(n) { return this._attrs.has(n); }
  cloneNode() { return new El(this.tagName, Object.fromEntries(this._attrs), this.children.map(c => typeof c === 'string' ? c : c.cloneNode(true))); }
  _all() { return this.children.filter(c => typeof c !== 'string').flatMap(c => [c, ...c._all()]); }
  querySelectorAll(sel) { return sel === '*' ? this._all() : []; }
  querySelector() { return null; }
  contains() { return true; }
  get innerHTML() {
    return this.children.map(c => typeof c === 'string' ? c : c.outerHTML).join('');
  }
  get outerHTML() {
    const a = this.attributes.map(x => ` ${x.name}="${x.value}"`).join('');
    const t = this.tagName.toLowerCase();
    return `<${t}${a}>${this.innerHTML}</${t}>`;
  }
}
const fakeDoc = {
  createElement: t => new El(t),
  createTextNode: s => s,
  createTreeWalker: () => ({ nextNode: () => null }),
};

const h = (t, a, ...kids) => new El(t, a || {}, kids);
const reply = h('div', { class: 'md' },
  h('p', null, '正文段落'),
  h('ul', null, h('li', { class: 'x' }, '列表项')),
  h('table', null,
    h('tr', null, h('th', null, '表头')),
    h('tr', null, h('td', null, '单元格'))));

const styleOf = (html, tag) => {
  const m = html.match(new RegExp(`<${tag}\\b[^>]*style="([^"]*)"`));
  return m ? m[1] : '';
};
const prop = (style, name) => (style.match(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`)) || [])[1]?.trim() || null;

test('正文、列表项、表格、表头、单元格都显式带字号，且与外层正文字号一致（#2794）', () => {
  const html = htmlOf(reply);
  const wrapSize = prop(styleOf(html, 'div'), 'font-size');
  const wrapFamily = prop(styleOf(html, 'div'), 'font-family');
  assert.ok(wrapSize, '外层要有字号');
  for (const tag of ['p', 'li', 'table', 'th', 'td']) {
    const st = styleOf(html, tag);
    assert.equal(prop(st, 'font-size'), wrapSize, `<${tag}> 字号应与正文一致，实际 style="${st}"`);
    assert.equal(prop(st, 'font-family'), wrapFamily, `<${tag}> 字体应与正文一致，实际 style="${st}"`);
  }
});

test('字号用 pt（Office 按 pt 计，避开 px 换算差异），浏览器里仍等于原来的 14px', () => {
  const html = htmlOf(reply);
  assert.equal(prop(styleOf(html, 'div'), 'font-size'), '10.5pt');
});

test('原有表格样式（边框、表头加粗底色）与类名清理不受影响', () => {
  const html = htmlOf(reply);
  assert.match(styleOf(html, 'th'), /border:1px solid #c8ccd2/);
  assert.match(styleOf(html, 'th'), /font-weight:bold/);
  assert.match(styleOf(html, 'td'), /padding:4px 8px/);
  assert.doesNotMatch(html, /class=/);
});
