'use strict';
// 只导出某一条回答（用户原话：「能增加一个导出 HTML 或者 MD 格式的功能吗？只想单独只导出一个答案」）。
// 入口：每段回复悬停「复制 ▾」和卡片头「复制 ▾」里的「导出为 Markdown 文件 / 导出为 HTML 文件」；
// 内容与「复制为 Markdown / HTML」同口径，保存复用整会话导出的 session-export:save（选位置、默认会话工作目录）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const rc = require('../renderer/reply-copy-menu');

function fakeBtn() {
  const attrs = {};
  return { textContent: '复制', title: '', attrs, setAttribute(k, v) { attrs[k] = v; }, removeAttribute(k) { delete attrs[k]; }, closest: () => null };
}
const NOW = () => new Date(2026, 11, 11, 9, 5);

test('文件名：日期时间 + 回答第一句（去掉 Markdown 符号和非法字符），空的叫「回答」', () => {
  assert.equal(rc.replyExportFileName('## 结论：A/B 方案*选 B*\n正文', 'md', NOW()), '20261211-0905-结论：A B 方案选 B.md');
  assert.equal(rc.replyExportFileName('', 'html', NOW()), '20261211-0905-回答.html');
  assert.equal(rc.replyExportFileName('CON', 'md', NOW()), '20261211-0905-回答.md');
});

test('导出 Markdown：存原文、带建议文件名和会话工作目录；按钮 导出中… → 已导出，提示带路径', async () => {
  const btn = fakeBtn();
  const calls = [], notes = [];
  let seenBusy = '';
  const res = await rc.exportReply('md', {
    el: null, markdown: () => '# 标题\n\n正文 **加粗**', cwd: 'D:\\AIWork\\demo', shownBtn: btn, now: NOW,
    save: async payload => { seenBusy = btn.textContent; calls.push(payload); return { ok: true, filePath: 'D:\\AIWork\\demo\\x.md' }; },
    notify: (text, level) => notes.push([text, level]),
  });
  assert.equal(seenBusy, '导出中…', '点下立刻显示进行中');
  assert.deepEqual(calls, [{ suggestedName: '20261211-0905-标题.md', cwd: 'D:\\AIWork\\demo', content: '# 标题\n\n正文 **加粗**\n', format: 'md' }]);
  assert.equal(res.ok, true);
  assert.equal(btn.textContent, '已导出');
  assert.equal(btn.attrs['aria-busy'], undefined);
  assert.deepEqual(notes, [['已导出到 D:\\AIWork\\demo\\x.md', 'info']]);
});

test('导出 HTML：整页离线网页（UTF-8、标题），格式标 html', async () => {
  let payload;
  await rc.exportReply('html', { el: null, markdown: () => '回答正文', shownBtn: fakeBtn(), now: NOW,
    save: async p => { payload = p; return { ok: true, filePath: 'C:\\x.html' }; } });
  assert.equal(payload.format, 'html');
  assert.equal(payload.suggestedName, '20261211-0905-回答正文.html');
  assert.match(payload.content, /^<!DOCTYPE html>/);
  assert.match(payload.content, /<meta charset="utf-8">/);
  assert.match(payload.content, /<title>20261211-0905-回答正文<\/title>/);
  assert.match(rc.replyHtmlDocument('<p>x</p>', 'a<b'), /<title>a&lt;b<\/title>[\s\S]*<p>x<\/p>/);
});

test('取消保存：按钮回「已取消」，不报错；保存失败：按钮「导出失败」+ 一行原因', async () => {
  const b1 = fakeBtn();
  const r1 = await rc.exportReply('md', { el: null, markdown: () => 'x', shownBtn: b1, save: async () => ({ ok: true, canceled: true }) });
  assert.equal(r1.canceled, true);
  assert.equal(b1.textContent, '已取消');
  const b2 = fakeBtn(), notes = [];
  const r2 = await rc.exportReply('md', { el: null, markdown: () => 'x', shownBtn: b2, notify: (t, l) => notes.push([t, l]),
    save: async () => ({ ok: false, error: '没有权限写入 C:\\x.md，换个位置再试' }) });
  assert.equal(r2.ok, false);
  assert.equal(b2.textContent, '导出失败');
  assert.deepEqual(notes, [['导出失败：没有权限写入 C:\\x.md，换个位置再试', 'error']]);
});

test('空回答不弹保存框，直接说明', async () => {
  let called = false;
  const r = await rc.exportReply('md', { el: null, markdown: () => '  ', shownBtn: fakeBtn(), save: async () => { called = true; return { ok: true }; } });
  assert.equal(called, false);
  assert.match(r.error, /没有可导出的文字/);
});

test('入口：每段回复的下拉和回答卡片头下拉都有两项导出；用户消息卡片头不出现', () => {
  const html = rc.menuHtml();
  assert.match(html, /data-reply-copy="export-md"[^>]*>导出为 Markdown 文件</);
  assert.match(html, /data-reply-copy="export-html"[^>]*>导出为 HTML 文件</);
  const tcr = fs.readFileSync(path.join(root, 'renderer', 'turn-card-renderer.js'), 'utf8');
  assert.match(tcr, /\(user \? '' : '<button class="ta-btn ta-export-first" data-action="export-markdown"/);
  assert.match(tcr, /data-action="export-html"/);
  const rr = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
  assert.match(rr, /action === 'export-markdown' \|\| action === 'export-html'[\s\S]{0,600}session-export:save/);
});
