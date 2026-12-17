'use strict';
// #2848 窗口缩小时左上角文字重叠：公司版标题栏左侧品牌区固定成「左栏 + 会话栏」宽（--hw-main-left）且不许收缩，
// 主页等整页视图的视图名（面包屑）被挤成 0 宽，「主页」两个字溢出到右边的全局搜索框底下。
// 隔离 Hub 实测（窗口 1024×700、系统缩放 125%，CSS 视口 819×528）：视图名 25px 宽的文字有 21px 压在搜索框下。
// 修法：品牌区在任何视图下都可以先收缩到自身内容宽度；整页视图的视图名不参与收缩、超出部分裁掉，不再画到别的元素上。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'renderer/styles/hw-float.css'), 'utf8');
const rulesFor = selectorRe => css.split('\n').filter(line => selectorRe.test(line.split('{')[0] || ''));

test('整页视图的视图名不被挤成 0 宽，溢出部分裁掉（不画到搜索框底下）', () => {
  const rules = rulesFor(/#toolbar-crumb\[data-mode="view"\]\s*$/).join('\n');
  assert.match(rules, /flex:\s*none/, '视图名所在的面包屑不参与收缩');
  assert.match(rules, /overflow:\s*hidden/, '超出部分裁掉，不和右边的元素叠字');
});

test('品牌区在主页等整页视图下也能收缩到自身内容宽度，把位置让给视图名', () => {
  // 旧规则只在会话视图（:not([data-mode="view"])）下放开收缩；整页视图下品牌区固定 --hw-main-left 宽、flex:none。
  const shrink = rulesFor(/#hub-identity\s*$/).filter(line => /flex:\s*0 (?:1|0?\.\d+) auto/.test(line));
  assert.ok(shrink.some(line => !/:not\(\[data-mode="view"\]\)/.test(line)), '存在不限于会话视图的品牌区收缩规则：\n' + shrink.join('\n'));
  assert.ok(shrink.every(line => /min-width:\s*max-content/.test(line)), '收缩下限仍是品牌名 + 版本号的完整宽度，不截字');
});

test('宽屏外观不变：品牌区平时仍与「左栏 + 会话栏」对齐', () => {
  assert.match(css, /#hub-identity \{[^}]*width: var\(--hw-main-left, 296px\);/);
});
