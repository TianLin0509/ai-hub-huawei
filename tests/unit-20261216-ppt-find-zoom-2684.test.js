'use strict';
// #2684 PPT 找页：右侧详情栏固定 360px 不变，点预览弹出大图，浮层里保留「打开到第 N 页」。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const { zoomCardHtml } = require('../renderer/company-ppt-page.js');
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok -', name); }

test('大图浮层：标题带文件名和页码，保留「打开到第 N 页」，有关闭按钮', () => {
  const html = zoomCardHtml({ id: 's:4:10', name: '季度汇报.pptx', pageNo: 10, inner: '<img src="file:///x.png" alt="大图">', drawn: false, esc });
  assert.match(html, /role="dialog" aria-modal="true"/);
  assert.match(html, /季度汇报\.pptx · 第 10 页/);
  assert.match(html, /<button type="button" class="pptw-btn pri" data-ppt="open" data-id="s:4:10">打开到第 10 页<\/button>/);
  assert.match(html, /data-ppt="zoom-close" aria-label="关闭"/);
  // 复用做页「参考原页大图」的卡片样式，且大图区带 data-ppt-thumb：版式图异步画完会被 paintPreview 原地刷新
  assert.match(html, /class="pptk-pop-card pptk-ref-modal pptw-zoom-card"/);
  assert.match(html, /<div class="pptk-ref-big" data-ppt-thumb="s:4:10"><img src="file:\/\/\/x\.png" alt="大图"><\/div>/);
  assert.doesNotMatch(html, /按原稿版式绘制/, '截图预览不加多余提示');
});

test('版式绘制（非截图）时才提示以原稿为准；名称与 id 做转义', () => {
  const html = zoomCardHtml({ id: 'a"b', name: '<x>.pptx', pageNo: 3, inner: '<svg></svg>', drawn: true, esc });
  assert.match(html, /按原稿版式绘制（不是截图），以打开原稿为准/);
  assert.match(html, /&lt;x&gt;\.pptx · 第 3 页/);
  assert.match(html, /data-id="a&quot;b"/);
  assert.doesNotMatch(html, /<x>/);
});

const src = read('renderer/company-ppt-page.js');
test('详情栏预览可点开大图，键盘 Enter/空格也能打开', () => {
  assert.match(src, /<div class="pptw-preview pptw-zoomable" data-ppt-thumb="\$\{esc\(c\.id\)\}" data-ppt="zoom" data-id="\$\{esc\(c\.id\)\}" role="button" tabindex="0"/);
  assert.match(src, /if \(name === 'zoom'\) \{ zoom\(button\.dataset\.id\); return; \}/);
  assert.match(src, /\(e\.key === 'Enter' \|\| e\.key === ' '\) && e\.target\.dataset\?\.ppt === 'zoom'/);
});

test('Esc、点空白、× 都能关闭；从浮层点「打开」先关浮层；离开 PPT 页时收起', () => {
  assert.match(src, /e\.key === 'Escape' && !page\.querySelector\('\[data-ppt-zoom\]'\)\.hidden\) \{ e\.preventDefault\(\); zoom\(''\); \}/);
  assert.match(src, /querySelector\('\[data-ppt-zoom\]'\)\.addEventListener\('click', e => \{ if \(e\.target === e\.currentTarget\) zoom\(''\); \}\)/);
  assert.match(src, /if \(name === 'zoom-close'\) \{ zoom\(''\); return; \}/);
  assert.match(src, /if \(button\.closest\('\[data-ppt-zoom\]'\)\) zoom\(''\);/);
  assert.match(src, /function close\(\) \{ if \(!page\) return; zoom\(''\);/);
  // 浮层挂在页面根节点下（滚动区之外），覆盖整页；默认隐藏
  assert.match(src, /<\/div><\/div><div class="pptk-pop" data-ppt-zoom hidden><\/div>`;/);
});

test('原有行为不变：右侧栏 360px、详情操作按钮齐全、结果卡片仍是「选中」而非放大', () => {
  const css = read('renderer/styles/company-ppt-page.css');
  assert.match(css, /\.pptw-workspace\{flex:1;min-height:440px;display:grid;grid-template-columns:minmax\(0,1fr\) 360px;gap:12px\}/);
  for (const action of ['open', 'copy', 'to-make', 'show-folder']) assert.match(src, new RegExp(`class="pptw-detail-actions">[\\s\\S]*data-ppt="${action}" data-id="\\$\\{esc\\(c\\.id\\)\\}"`));
  assert.match(src, /<button type="button" class="pptw-btn pri" data-ppt="open" data-id="\$\{esc\(c\.id\)\}">打开到第 \$\{esc\(pageNo\)\} 页<\/button>/);
  assert.match(src, /<button type="button" class="pptw-select" data-ppt="select" data-id="\$\{esc\(c\.id\)\}" aria-pressed="\$\{c\.id === selectedId\}"><span class="pptw-preview" data-ppt-thumb=/);
  assert.match(src, /预览按原稿版式绘制（不是截图），图表与特殊字体可能有出入，以打开原稿为准。/);
  // 大图卡片尺寸覆写比做页 .pptk-ref-modal 更具体（studio.css 后加载），且只用主题令牌
  assert.match(css, /\.company-ppt-page \.pptk-pop-card\.pptk-ref-modal\.pptw-zoom-card\{width:min\(1100px,94vw,calc\(\(100vh - 220px\) \* 16 \/ 9\)\)/);
  const added = css.slice(css.indexOf('/* 找页大图浮层')).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(added, /#[0-9a-f]{3,8}\b|rgba?\(/i, '新增样式不写死颜色，深浅主题通用');
  assert.match(read('renderer/styles/company-ppt-studio.css'), /\.company-ppt-page \.pptk-pop-card\.pptk-ref-modal \{ width: min\(820px, 94vw\); gap: 10px; \}/, '做页参考原页大图样式不受影响');
});

console.log(`\n${passed} passed`);
