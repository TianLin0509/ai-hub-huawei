'use strict';
// Issue #2295（子点 1、2）：缩进代码块、引用里的围栏代码、四反引号里嵌三反引号时，代码里成对的 ** 不该变成加粗；
// restoreBold 收到空值时输出空串，不是字面量 "null"。
const test = require('node:test');
const assert = require('node:assert/strict');
const { marked } = require('marked');
const { tidyMarkdown, restoreBold } = require('../core/hub-assistant/markdown-tidy');

const render = md => restoreBold(marked.parse(tidyMarkdown(md)));

test('#2295 四空格 / Tab 缩进的代码块里 x**2 + y**2 不加粗', () => {
  assert.doesNotMatch(render('    x**2 + y**2'), /<strong>/);
  assert.doesNotMatch(render('说明：\n\n\tx**2 + y**2'), /<strong>/);
});

test('#2295 引用块里的围栏代码不加粗', () => {
  assert.doesNotMatch(render('> ```\n> x**2 + y**2\n> ```'), /<strong>/);
});

test('#2295 四反引号围栏里嵌三反引号：内层结束行不提前关掉代码区', () => {
  assert.doesNotMatch(render('````md\n```js\nx**2 + y**2\n````'), /<strong>/);
});

test('#2295 复审 P1：普通围栏里示范引用围栏，「> ```」不提前关掉外层代码区', () => {
  assert.doesNotMatch(render('```markdown\n> ```\n> **示例**\n> ```\n```'), /<strong>/);
});

test('#2295 复审 P1：引用里的围栏随引用结束，下文中文加粗修正照常', () => {
  assert.match(render('> ```\n> code\n\n**注意：**这里'), /<strong>注意：<\/strong>这里/);
});

test('#2295 中文加粗修正照常：**注意：**这里', () => {
  assert.match(render('**注意：**这里'), /<strong>注意：<\/strong>这里/);
  assert.match(render('```\ncode\n```\n\n**注意：**这里'), /<strong>注意：<\/strong>这里/);
});

test('#2295 restoreBold 收到空值输出空串', () => {
  assert.equal(restoreBold(null), '');
  assert.equal(restoreBold(undefined), '');
});

test('#2295 复审 P1：列表里缩进 4 格以上的围栏代码照样不加粗', () => {
  assert.doesNotMatch(render('1. 第一步\n    ```js\n    x**2 + y**2\n    ```'), /<strong>/);
  assert.doesNotMatch(render('1. 第一步\n\n    ```js\n    x**2 + y**2\n    ```'), /<strong>/);
  assert.doesNotMatch(render('- 外层\n  - 内层\n\n        ```\n        a**b**c\n        ```'), /<strong>/);
});

test('#2295 复审 P1：宽松列表空行后缩进的续段、嵌套列表照常修正中文加粗', () => {
  assert.match(render('1. 项目\n\n    **注意：**这里'), /<strong>注意：<\/strong>这里/);
  assert.match(render('- 外层\n\n    - **提示：**内层'), /<strong>提示：<\/strong>内层/);
});

test('#2295 列表结束后（空行后顶格正文）缩进代码块仍按代码处理', () => {
  assert.doesNotMatch(render('- 一项\n\n正文\n\n    x**2 + y**2'), /<strong>/);
});

test('#2295 第二轮 P1：列表内按内容起始列再缩进 4 格的是代码块（无序 6 格、有序 7 格）', () => {
  assert.doesNotMatch(render('- 示例\n\n      x**2 + y**2'), /<strong>/);
  assert.doesNotMatch(render('1. 示例\n\n       x**2 + y**2'), /<strong>/);
});

test('#2295 第二轮 P1：顶层缩进代码里的「- 」不当列表，代码不加粗', () => {
  assert.doesNotMatch(render('下面是 Markdown 源码：\n\n    - **重点**说明\n    - x**2 + y**2'), /<strong>/);
});

// 逐行判断做不到和渲染器 100% 一致（已知限制），这里压比例防退化：主线 338 同样本约 37%。
test('#2295 随机组合 4000 篇（列表、引用、围栏、缩进、标题）：代码区被误加粗的比例在 5% 以下', () => {
  const parts = ['- 项', '1. 项', '  - 内', '    - 深', '', '', '正文 **注意：**这里', '    x**a**y', '      x**a**y', '       x**a**y', '        x**a**y', '```', '    ```', '> ```', '> x**a**y', '~~~~', '````', '\tx**a**y', '> - 引', '**提示：**好', '## 标题', '- 1. 项', '  回到外层'];
  let seed = 7; const rnd = n => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) % n; };
  let bad = 0;
  for (let i = 0; i < 4000; i++) {
    const md = Array.from({ length: 2 + rnd(8) }, () => parts[rnd(parts.length)]).join('\n');
    const codes = render(md).match(/<code[^>]*>[\s\S]*?<\/code>/g) || [];
    if (codes.some(c => /<strong>/.test(c))) bad += 1;
  }
  assert.ok(bad < 200, `误加粗 ${bad} / 4000`);
});

test('#2295 引用里的围栏随引用结束，紧跟的 Tab 缩进行是代码块', () => {
  assert.doesNotMatch(render('> ```\n\tx**a**y'), /<strong>/);
});

test('#2295 第三轮：标题后紧跟的缩进行是代码块；「- 1.」同一行嵌套列表的续段照常修正加粗', () => {
  assert.doesNotMatch(render('## 计算公式\n    x**2 + y**2'), /<strong>/);
  assert.match(render('- 1. 第一项\n\n      **注意：**这里仍是第一项的续段'), /<strong>注意：<\/strong>这里/);
});
