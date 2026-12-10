'use strict';
// Issue #521（RSI r6 排 8）：「issue 未提交成功时，框内的问题也不见了」。
// 根因：内源失败自动改发 WeLink（via=welink-fallback）分支和真正提交成功分支一样清空了标题与正文。
// 修复：只有真正提交到内源 Issue（via=openx-issue）才清空；改发 WeLink 时保留输入，按钮写「已改发 WeLink」；
// 点「再提一条」才清空开新表单。这里把 renderer/hub-feedback.js 里的真实分支切出来跑。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../renderer/hub-feedback.js'), 'utf8');
function slice(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `找不到 ${startMarker}`);
  return source.slice(start, end);
}

function run(r) {
  const fields = { desc: { value: '会话卡片不显示回答' }, 'issue-title': { value: '卡片空白' } };
  const ctx = {
    r, input: { wantGroup: false }, lastText: '', lastIssueSnapshot: null, messages: [], locks: [], follows: [],
    // 生产代码里 FOLLOW 在 hub-feedback.js 顶部 require；这里只切了提交分支，补一个桩并记录调用（12-08「同时关注 AI HUB」）
    FOLLOW: { afterSubmit: (_d, via) => { ctx.follows.push(via); } },
    dialog: { querySelector: sel => fields[(/data-hf="([^"]+)"/.exec(sel) || [])[1]] || null },
    esc: s => String(s), safeExternalUrl: () => true,
    imagesLine: () => '', // 附图（#927）的「附图 N 张」一句由 imagesLine(r) 生成；这里没附图
    shots: { clear() {} }, // 附图（#927）提交成功或改发 WeLink 后清空待传截图

    message(kind, html) { ctx.messages.push({ kind, html }); },
    markSubmitted(name, label) { ctx.locks.push([name, label]); },
    joinAfterSend() {},
  };
  const body = slice("    if (r && r.ok && r.via === 'openx-issue') {", "    if (r && r.code === 'public-risk') {");
  vm.runInNewContext(`(function(){${body}})()`, ctx);
  return { fields, ctx };
}

test('#521 内源失败自动改发 WeLink：标题和正文保留在框里，按钮不写「已提交」', () => {
  const { fields, ctx } = run({ ok: true, via: 'welink-fallback', to: 'm', text: 't', title: '卡片空白', issueReason: '403', fallbackNewIssueUrl: 'https://x/new' });
  assert.equal(fields.desc.value, '会话卡片不显示回答');
  assert.equal(fields['issue-title'].value, '卡片空白');
  assert.deepEqual(ctx.locks, [['issue-submit', '已改发 WeLink']]);
  assert.deepEqual(ctx.follows, [], '改发 WeLink 不算提交成功，不关注');
  assert.match(ctx.messages[0].html, /标题和正文已保留/);
  assert.match(ctx.messages[0].html, /data-hf-issue-snapshot/, '仍给「去网页补提」');
});

test('#521 真正提交到内源 Issue 成功才清空', () => {
  const { fields, ctx } = run({ ok: true, via: 'openx-issue', iid: 12, webUrl: 'https://x/12' });
  assert.equal(fields.desc.value, '');
  assert.equal(fields['issue-title'].value, '');
  assert.equal(ctx.locks.length, 1);
  assert.deepEqual(ctx.follows, ['feedback'], '真正提交到内源 Issue 成功后才关注');
});

test('#521「再提一条」负责清空标题与正文', () => {
  const handler = slice("    if (again) again.addEventListener('click', event => {", '    const joinNow');
  assert.match(handler, /\[data-hf="desc"\]'\)\.value = ''/);
  assert.match(handler, /\[data-hf="issue-title"\]'\)\.value = ''/);
});
