'use strict';
// #2757：窗口矮（≤810px）又不够宽时，设置主表顶到距窗口顶 15px，右上角 ✕ 落进 Windows 自己画的
//   最小化 / 最大化 / 关闭按钮区（titleBarOverlay，右上约 136×44，永远盖在网页之上）——点 ✕ 实际点到系统按钮。
//   这里按样式表把设置主表的几何算出来（与隔离实例实测一致：v5.6.345 在 1366×768 / 1280×720 / 1024×720 / 900×700
//   量到 ✕ 在 y=25..60、中心落在系统按钮区内），要求 ✕ 整体落在 44px 以下；宽或高的窗口外观不变。
// #2758：右上角报错浮条是一行 nowrap，「已知解法」块和求助按钮也排在这一行里，报错原文被挤成 0 宽、解法冲出窗口；
//   没解法时看不见的求助按钮也白占 214px，原文只露 31%。报错级浮条要能换行：原文独占第一行，解法另起一行，
//   求助按钮只在悬停 / 聚焦时出现在下一行。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

// 极简 CSS 切分：顶层规则与 @media 块（本文件够用，不处理嵌套 @supports 等）
function parseBlocks(css, media = null, out = []) {
  css = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open < 0) break;
    const head = css.slice(i, open).trim();
    let depth = 1, j = open + 1;
    for (; j < css.length && depth; j++) { if (css[j] === '{') depth++; else if (css[j] === '}') depth--; }
    const body = css.slice(open + 1, j - 1);
    if (head.startsWith('@media')) parseBlocks(body, head.slice(6).trim(), out);
    else out.push({ media, selectors: head.split(/,(?![^(]*\))/).map(s => s.trim()), body });
    i = j;
  }
  return out;
}
const mediaMatches = (media, W, H) => !media || media.split(/\band\b/).every(part => {
  const m = /\(\s*(max|min)-(width|height)\s*:\s*(\d+)px\s*\)/.exec(part);
  if (!m) return false;
  const v = m[2] === 'width' ? W : H;
  return m[1] === 'max' ? v <= Number(m[3]) : v >= Number(m[3]);
});
const decl = (body, prop) => { const m = new RegExp('(?:^|[;{\\s])' + prop + '\\s*:\\s*([^;]+)').exec(body); return m ? m[1].trim() : null; };
// 计算 calc / min / 100vh / 100vw / var(--app-toolbar-h,44px) 这几种写法
function evalLen(expr, W, H, toolbarH) {
  const s = expr.replace(/var\(--app-toolbar-h\s*(?:,\s*[^)]*)?\)/g, toolbarH + 'px')
    .replace(/(\d+(?:\.\d+)?)vh/g, (_, n) => (H * n / 100) + 'px').replace(/(\d+(?:\.\d+)?)vw/g, (_, n) => (W * n / 100) + 'px')
    .replace(/(\d+(?:\.\d+)?)px/g, '$1').replace(/calc\(/g, '(').replace(/min\(/g, 'Math.min(').replace(/max\(/g, 'Math.max(');
  assert.match(s, /^(?:[\d\s.+\-*/(),]|Math\.m(?:in|ax))+$/, '看不懂的长度：' + expr);
  return Function('return ' + s)();
}

const CONTENT = '#config-modal .config-modal-content:has(#cfg-sections):has(#config-main-view:not(.hidden))';
const OVERLAY = '#config-modal:has(#cfg-sections):has(#config-main-view:not(.hidden))';
const toolbarH = Number(/--app-toolbar-h:\s*(\d+)px/.exec(read('renderer/styles/toolbar.css'))[1]);
const overlayH = Number(/HUB_TITLE_BAR_OVERLAY_DEFAULT = Object\.freeze\(\{[\s\S]*?height:\s*(\d+)/.exec(read('main.js'))[1]);
const ctlW = 136; // 实测 WCO：1200 宽窗口 titlebar-area 宽 1064 → 系统按钮区 136px（toolbar.css 默认 138）
const CLOSE_H = 35, CLOSE_W = 32; // 实测 ✕ 按钮 32×35

function settingsGeometry(W, H) {
  const blocks = parseBlocks(read('renderer/styles/settings-workspace.css')).filter(b => mediaMatches(b.media, W, H));
  let height = null, maxHeight = null, width = null, maxWidth = null, rows = null, padTop = '0px';
  for (const b of blocks) {
    if (b.selectors.includes(CONTENT)) {
      height = decl(b.body, 'height') || height; maxHeight = decl(b.body, 'max-height') || maxHeight;
      width = decl(b.body, 'width') || width; maxWidth = decl(b.body, 'max-width') || maxWidth;
      rows = decl(b.body, 'grid-template-rows') || rows;
    }
    if (b.selectors.includes(OVERLAY)) padTop = decl(b.body, 'padding-top') || padTop;
  }
  const pt = evalLen(padTop, W, H, toolbarH);
  const h = Math.min(evalLen(height, W, H, toolbarH), evalLen(maxHeight, W, H, toolbarH));
  const w = Math.min(evalLen(width, W, H, toolbarH), evalLen(maxWidth, W, H, toolbarH));
  const headerH = Number(/^(\d+)px/.exec(rows)[1]);
  const top = pt + (H - pt - h) / 2; // 遮罩 flex 居中，padding-top 让出的那段不参与居中
  const right = (W + w) / 2;
  // ✕ 在标题行第 3 列（54px 宽）里居中
  const close = { x: right - 27 - CLOSE_W / 2, right: right - 27 + CLOSE_W / 2, y: top + (headerH - CLOSE_H) / 2 };
  close.bottom = close.y + CLOSE_H;
  return { top, h, w, right, headerH, close };
}

test('#2757 系统按钮区高度：标题栏覆盖层高 = 工具栏高 44px', () => {
  assert.equal(overlayH, 44);
  assert.equal(toolbarH, 44);
});

test('#2757 设置 ✕ 在常见窄 / 矮窗口下不落进系统按钮区（v5.6.345 实测 1366×768、1280×720、1024×720、900×700 都压住）', () => {
  for (const [W, H] of [[1366, 768], [1366, 720], [1280, 800], [1280, 720], [1100, 700], [1024, 768], [1024, 720], [960, 700], [900, 700], [1440, 810], [1480, 760]]) {
    const g = settingsGeometry(W, H);
    const inZoneX = g.close.right > W - ctlW;
    assert.ok(!inZoneX || g.close.y >= overlayH, `${W}×${H}：✕ 在 x=${g.close.x}..${g.close.right}、y=${g.close.y}..${g.close.bottom}，系统按钮区 x≥${W - ctlW}、y<${overlayH}`);
    assert.ok(g.top + g.h <= H, `${W}×${H}：设置窗不超出窗口底边`);
    assert.ok(g.h >= H - toolbarH - 16 - 0.5, `${W}×${H}：只让出工具栏高度，设置窗高 ${g.h}`);
  }
});

test('#2757 宽或高的窗口外观不变（与 v5.6.345 实测一致）', () => {
  // v5.6.345 实测：1920×1080 顶 127 高 826；1600×900、1440×900 顶 37；1536×864 顶 29 高 806；1600×800 顶 15（✕ 在系统按钮区左边）
  const expect = { '1920x1080': [127, 826], '1600x900': [37, 826], '1440x900': [37, 826], '1536x864': [29, 806], '1600x800': [15, 770] };
  for (const [k, [top, h]] of Object.entries(expect)) {
    const [W, H] = k.split('x').map(Number);
    const g = settingsGeometry(W, H);
    assert.equal(Math.round(g.top), top, k + ' 顶边');
    assert.equal(Math.round(g.h), h, k + ' 高度');
    assert.ok(g.close.right <= W - ctlW || g.close.y >= overlayH, k + ' ✕ 不在系统按钮区');
  }
});

const errCss = read('renderer/styles/hub-error-card.css');
const errBlocks = parseBlocks(errCss);
const rulesFor = (sel, media) => errBlocks.filter(b => b.selectors.includes(sel) && (media === undefined || b.media === media)).map(b => b.body).join(';');

test('#2758 浮条结构仍是 正文容器(nowrap) > 原文行 + 解法 + 求助按钮，且带 data-level（样式选择器依赖这些）', () => {
  const src = read('renderer/sticky-notice.js');
  assert.match(src, /body\.className = 'hub-sticky-notice-text'/);
  assert.match(src, /whiteSpace: 'nowrap'/);
  assert.match(src, /line\.className = 'hub-sticky-notice-line'/);
  assert.match(src, /item\.dataset\.level = level === 'error' \? 'error' : 'warning'/);
  assert.match(src, /card\.knownHtml\(ctx\) \+ card\.assistHtml\(ctx\)/);
  assert.match(src, /body\.append\(\.\.\.extra\.childNodes\)/, '解法和求助按钮挂在正文容器里，和原文同一个 flex 行');
});

test('#2758 报错级浮条可换行：原文占满第一行，解法另起一行并正常换行', () => {
  assert.match(rulesFor('.hub-sticky-notice[data-level="error"] .hub-sticky-notice-text'), /flex-wrap:\s*wrap/);
  assert.match(rulesFor('.hub-sticky-notice[data-level="error"] .hub-sticky-notice-line'), /flex:\s*1 1 0/);
  const known = rulesFor('.hub-sticky-notice[data-level="error"] .hub-err-known');
  assert.match(known, /flex:\s*1 1 100%/);
  assert.match(known, /white-space:\s*normal/);
  assert.match(known, /order:\s*1/, '排在原文和「登录 / 重试」等按钮之后');
});

test('#2758 求助按钮不白占原文的宽度：平时不占位，悬停 / 聚焦时另起一行；触屏常显', () => {
  const host = rulesFor('.hub-sticky-notice[data-level="error"] .hub-err-assist-host');
  assert.match(host, /flex:\s*1 1 100%/);
  assert.match(host, /order:\s*2/);
  const hidden = rulesFor('.hub-sticky-notice[data-level="error"]:not(:hover):not(:focus-within) .hub-err-assist-host', '(hover: hover)');
  assert.match(hidden, /clip-path:\s*inset\(50%\)/, '只在有悬停能力的设备上收起，且只做视觉隐藏');
  assert.match(hidden, /position:\s*absolute/, '平时不占原文的宽度');
  assert.ok(!/display:\s*none|visibility:\s*hidden/.test(hidden), '不能移出 Tab 顺序：键盘要能走到求助按钮');
  // 警告级浮条（登录、模型降级等）的正文行不受影响
  const plain = errCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/\.hub-sticky-notice(?!\[data-level="error"\])[^{,;]*\.hub-sticky-notice-(?:text|line)\b/.test(plain), '只改报错级');
});
