'use strict';
// 清爽卡片视图：输入框随内容长高时，输入栏内容栈要贴栏底往上长，提交按钮不被挤出栏底（#2667）。
// 经典视图的固定高度规则（fixed-session-layout.css）锁住内容栈高度 calc(100% - 17px)；清爽视图让输入框长高到 180px，
// 必须在清爽样式里把内容栈高度放开（height:auto），且只作用于清爽视图。jsdom 不排版，这里按样式表文本核对规则。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '');
// 拆成 { selectors, body }（样式表里没有嵌套 @ 规则包住这些选择器，顶层拆分够用）
const rules = css => Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), m => ({ selectors: m[1].split(',').map(s => s.trim()).filter(Boolean), body: m[2] }));
const STACK = /\.floating-input-bar\.geometry-locked\s*>\s*\.fi-content-stack$/;

test('清爽样式放开锁定输入栏内容栈的高度，且只作用于清爽视图', () => {
  const hits = rules(read('renderer/styles/clean-paper.css')).filter(r => r.selectors.some(s => STACK.test(s)) && /(^|;)\s*height\s*:\s*auto\s*!important/.test(r.body));
  assert.ok(hits.length >= 1, 'clean-paper.css 缺少 .floating-input-bar.geometry-locked > .fi-content-stack { height:auto !important } 覆盖');
  for (const r of hits) for (const s of r.selectors) assert.match(s, /^:root\[data-card-style="clean"\]\s/, `选择器外溢到经典视图：${s}`);
});

test('前提不变：经典视图的固定高度规则仍在，内容栈仍贴栏底绝对定位（高度放开后向上长）', () => {
  assert.ok(rules(read('renderer/styles/fixed-session-layout.css')).some(r => r.selectors.some(s => STACK.test(s)) && /height\s*:\s*calc\(100% - 17px\)/.test(r.body)));
  const preset = rules(read('renderer/styles/task-presets.css')).find(r => r.selectors.some(s => STACK.test(s)) && /position\s*:\s*absolute/.test(r.body));
  assert.ok(preset && /bottom\s*:\s*8px/.test(preset.body));
});

// 第 1 轮审查 P1：窄窗/分屏/开文件栏时 composer-fit 进 3 级，经典规则把内容栈切回 position:static、整栏锁 max-height:240px，
// 而清爽输入框最高 180px，多行时整栈超过 240px 向下溢出、提交键被挤出视口。清爽视图在 3 级也要保持贴栏底绝对定位、往上长。
const FIT3_STACK = /\.floating-input-bar\.visible\.geometry-locked:has\(\.composer\[data-fit=(['"])3\1\]\)\s*>\s*\.fi-content-stack$/;

test('清爽视图 data-fit=3：内容栈仍贴栏底绝对定位往上长，不随经典规则切回 static 向下溢出', () => {
  const hits = rules(read('renderer/styles/clean-paper.css')).filter(r => r.selectors.some(s => FIT3_STACK.test(s)));
  assert.ok(hits.some(r => /(^|;)\s*position\s*:\s*absolute\s*!important/.test(r.body) && /(^|;)\s*bottom\s*:\s*8px\s*!important/.test(r.body)),
    'clean-paper.css 缺少 data-fit=3 下 .fi-content-stack { position:absolute !important; bottom:8px !important } 覆盖');
  for (const r of hits) for (const s of r.selectors) assert.match(s, /^:root\[data-card-style="clean"\]\s/, `选择器外溢到经典视图：${s}`);
});

test('经典视图 data-fit=3 规则不变：内容栈 static、整栏最高 240px', () => {
  const css = rules(read('renderer/styles/fixed-session-layout.css'));
  assert.ok(css.some(r => r.selectors.some(s => FIT3_STACK.test(s)) && /position\s*:\s*static/.test(r.body)));
  assert.ok(css.some(r => r.selectors.some(s => /\.floating-input-bar\.visible:has\(\.composer\[data-fit='3'\]\)$/.test(s)) && /max-height\s*:\s*240px/.test(r.body)));
});
