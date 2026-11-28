'use strict';
// 助理页标题栏与输入框（英文界面）：「历史」「设置」按钮、提示与输入框占位符都有英文译文（2026-11-29 实机反馈英文模式下仍显示「历史」）。
// 直接从助理页骨架里取界面中文，和真实词典比对，骨架改了文案这里也跟着报。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('助理页骨架的按钮文字、提示和占位符在英文词典里都有译文', () => {
  const i18n = require('../core/i18n');
  i18n.loadDictionaries();
  i18n.setLanguage('en');
  try {
    const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-assistant-page.js'), 'utf8');
    const start = src.indexOf('page.innerHTML = `<main class="ca-main">');
    const end = src.indexOf('<aside class="ca-today"', start);
    assert.ok(start > 0 && end > start, '找到助理页骨架');
    const block = src.slice(start, end);
    const strings = new Set();
    for (const m of block.matchAll(/>([^<>$`{}]*[\u4e00-\u9fff][^<>$`{}]*)</g)) strings.add(m[1].trim());
    for (const m of block.matchAll(/(?:title|placeholder|aria-label)="([^"]*[\u4e00-\u9fff][^"]*)"/g)) strings.add(m[1]);
    assert.ok(strings.has('历史'), '骨架里有「历史」按钮');
    const missing = [...strings].filter(s => i18n.hasCjk(i18n.translate(s)));
    assert.deepEqual(missing, []);
    assert.equal(i18n.translate('历史'), 'History');
  } finally { i18n.setLanguage('zh-CN'); }
});
