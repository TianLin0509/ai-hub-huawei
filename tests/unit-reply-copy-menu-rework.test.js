'use strict';
// 「复制 ▾」审查返工（2026-12-09，Antigravity 审查 P1×6）：每条一个改前失败、改后通过的用例。
// HTML 清洗在真实 DOM 里的结果另见 tests/e2e-reply-copy-menu-cdp.js（恶意片段一节）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const menu = require('../renderer/reply-copy-menu');

// P1-1：地址按协议白名单，控制字符、vbscript、data:text/html、svg、file 都不放行。
test('P1-1 safeUrl：协议白名单', () => {
  for (const bad of ['javascript:alert(1)', 'java\tscript:alert(1)', ' \u0001javascript:x', 'JaVaScRiPt:x', 'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>', 'file:///D:/data/id.png', '//evil.example/x', '\\\\server\\share']) {
    assert.equal(menu.safeUrl('A', bad), null, bad);
  }
  for (const bad of ['data:image/svg+xml,<svg onload=alert(1)>', 'file:///C:/a.png', 'javascript:x', 'blob:abc', './a.png']) {
    assert.equal(menu.safeUrl('IMG', bad), null, `img ${bad}`);
  }
  assert.equal(menu.safeUrl('A', 'https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(menu.safeUrl('A', 'mailto:a@b.c'), 'mailto:a@b.c');
  assert.equal(menu.safeUrl('A', '#sec'), '#sec');
  assert.equal(menu.safeUrl('A', 'docs/readme.md'), 'docs/readme.md');
  assert.equal(menu.safeUrl('IMG', 'https://x/y.png'), 'https://x/y.png');
  assert.equal(menu.safeUrl('IMG', 'data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');
});

// P1-2：用户卡「复制为 Markdown」先剥 Hub 附带的规则 / 工作区规则 / 记忆索引，与卡片显示同口径。
test('P1-2 用户卡整卡 Markdown 不带 Hub 附带块', () => {
  const text = '<ai-hub-rules ref="r1">secret internal rules</ai-hub-rules>\n\n你好，请帮我查一下';
  assert.equal(menu.cardMarkdownSource({ role: 'user', text }), '你好，请帮我查一下');
  assert.equal(menu.cardMarkdownSource({ role: 'user', text: '普通问题' }), '普通问题');
  // ③ 公司助理：出处编号在卡片上是按钮，「复制」不带；Markdown 同样去掉，其余方括号不动。
  const answer = '结论见邮件 [mail:AAMkAD1] 与会议 `[meeting:9f2]`。\n备注 [备注] 保留，链接 [文档](https://x) 保留';
  assert.equal(menu.cardMarkdownSource({ role: 'assistant', assistantSourceMarks: true, text: answer }),
    '结论见邮件与会议。\n备注 [备注] 保留，链接 [文档](https://x) 保留');
  assert.equal(menu.cardMarkdownSource({ role: 'assistant', text: answer }), answer);
});

// P1-3：点外面、按 Esc 收起；同一时刻只开一个。
function fakeMenu(cls) {
  const m = { cls, open: true, contains: () => false, querySelector: () => null };
  return m;
}
function fakeDoc(menus) {
  return { activeElement: null, querySelectorAll: () => menus.filter(m => m.open) };
}
const target = (menuEl, item = false) => ({ closest: sel => (sel.includes('.ta-btn') ? (item ? {} : null) : menuEl) });
test('P1-3 每段下拉：点外面 / Esc 收起，开另一个时前一个收起', () => {
  const a = fakeMenu('reply-copy-menu'), b = fakeMenu('reply-copy-menu'), head = fakeMenu('card-actions-menu');
  menu.closeMenusForClick(fakeDoc([a, head]), target(null));
  assert.deepEqual([a.open, head.open], [false, false], '点空白处全部收起');
  a.open = true; b.open = true;
  menu.closeMenusForClick(fakeDoc([a, b]), target(b));
  assert.deepEqual([a.open, b.open], [false, true], '点开 b 时 a 收起，b 保持');
  menu.closeMenusForClick(fakeDoc([b]), target(b, true));
  assert.equal(b.open, false, '点下拉里的项后收起');
  a.open = true; b.open = true;
  assert.equal(menu.closeMenusForEscape(fakeDoc([a, b])), 2);
  assert.deepEqual([a.open, b.open], [false, false]);
  // 卡片头菜单的点击关闭也走同一个入口
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'card-detail-controls.js'), 'utf8');
  assert.match(src, /closeMenusForClick\(doc, event\.target\)/);
  assert.match(src, /closeMenusForEscape\(doc\)/);
});

// P1-4：结束即可再点；重绘删掉 data- 属性后复原成「复制」而不是空白；上一轮的「✓」不会被当成原文字。
function fakeButton(text = '复制') {
  const attrs = {};
  return { textContent: text, title: 'T', dataset: {}, disabled: false, closest: () => null,
    setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: k => { delete attrs[k]; }, attrs };
}
test('P1-4 按钮状态机：不吞点击、重绘不丢字、不把结果字样当原文字', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const copyText = async (text, extra) => { calls.push([text, extra?.html ? 'html' : 'text']); return { ok: true }; };
  const btn = fakeButton('✓'); // 卡片头上一轮「复制」留下的结果字样
  await menu.copyAs('markdown', { markdown: () => 'md', copyText, shownBtn: btn });
  assert.equal(btn.textContent, '已复制 Markdown');
  assert.equal(btn.disabled, false, '结束后不再禁用');
  assert.equal(btn.attrs['aria-busy'], undefined);
  // 「已复制」显示期间马上点别的格式：照常执行
  await menu.copyAs('markdown', { markdown: () => 'md2', copyText, shownBtn: btn });
  assert.equal(calls.length, 2, '第二次点击没被吞');
  // 模拟段落级原地更新删掉了按钮上的 data- 属性
  btn.dataset = {};
  t.mock.timers.tick(1900);
  assert.equal(btn.textContent, '复制', '复原成「复制」，不是空白，也不是上一轮的 ✓');
  assert.equal(btn.title, 'T');
  // 进行中再点：给提示，不叠加执行
  let release;
  const slow = () => new Promise(r => { release = r; });
  const notes = [];
  const first = menu.copyAs('markdown', { markdown: () => 'x', copyText: slow, shownBtn: btn });
  const second = await menu.copyAs('markdown', { markdown: () => 'y', copyText, shownBtn: btn, notify: m => notes.push(m) });
  assert.equal(second.busy, true);
  assert.equal(notes.length, 1);
  release({ ok: true }); await first;
  assert.equal(btn.textContent, '已复制 Markdown');
});

// P1-5：流式中间帧按段覆盖、不挤掉早先的原文；单条超限不清全表；哈希碰撞不串台。
test('P1-5 原文表：流式不挤占、超长不清表、碰撞不串', () => {
  const early = menu.rememberSource('早先已完成的回答 **原文**', 's1|done');
  for (let reply = 0; reply < 16; reply++) {
    let text = '';
    for (let frame = 0; frame < 200; frame++) { text += `第${frame}帧 `; menu.rememberSource(text, `s1|stream-${reply}`); }
  }
  assert.equal(menu.sourceFor(early), '早先已完成的回答 **原文**');
  assert.ok(menu._pools.slotPool.map.size < 100, `流式只占每段一条：${menu._pools.slotPool.map.size}`);
  const keep = menu.rememberSource('保留我', 's1|keep');
  const huge = menu.rememberSource('x'.repeat(8 * 1024 * 1024 + 1), 's1|huge');
  assert.equal(huge, '');
  assert.equal(menu.sourceFor(keep), '保留我', '超长那条不登记，也不清空别的');
  const hugeAnon = menu.rememberSource('y'.repeat(2 * 1024 * 1024 + 1));
  assert.equal(hugeAnon, '');
  // 32 位 FNV-1a 下同长度的碰撞对
  assert.equal(menu.sourceKey('declinate'), menu.sourceKey('macallums'));
  const k1 = menu.rememberSource('declinate'), k2 = menu.rememberSource('macallums');
  assert.notEqual(k1, k2);
  assert.equal(menu.sourceFor(k1), 'declinate');
  assert.equal(menu.sourceFor(k2), 'macallums');
  assert.equal(menu.rememberSource('declinate'), k1, '同内容仍同 key');
});

// P1-6（r3 定型，对齐 AI Hub）：外层位置盒固定小尺寸，按钮条绝对定位向左伸展；float 只在公司外壳；
// 正文以代码块、表格、长消息框、公式块开头时不 float，单独占一行。
test('P1-6 定位样式规则在位', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'conversation-stream.css'), 'utf8');
  assert.match(css, /\.reply-copy \{\s*position: absolute; top: 4px; right: 6px; width: 58px; height: 22px;/);
  assert.match(css, /\.reply-copy-bar \{\s*position: absolute; top: 0; right: 0;/);
  assert.match(css, /:root\[data-hw-shell\] \.reply-copy-frame > \.reply-copy \{ position: relative; float: right;[^}]*height: 20px;/);
  assert.doesNotMatch(css.replace(/:root\[data-hw-shell\][^{]*\{[^}]*\}/g, ''), /float: right/, 'float 只在公司外壳');
  assert.match(css, /:root\[data-hw-shell\] \.reply-copy-frame > \.reply-copy:has\(\+ :is\(\.code-block-wrap, pre, table/);
  assert.match(css, /\.reply-copy:has\(\.reply-copy-menu\[open\]\) \{ z-index: 30; \}/);
  // 组件在正文前面：流式往后追加段落时不会和按钮错位对齐
  assert.match(menu.wrapBody('<p>x</p>', 'x', 'a|b'), /data-copy-src="s:a\|b"><div class="reply-copy" data-copy-exclude><div class="reply-copy-bar">/);
});

// r3 P2-1：同一段先 4M 再超限，计数要扣掉旧值；之后正常登记不受影响。
test('r3 P2-1 slot 池超限删除扣减计数', () => {
  const pool = menu._pools.slotPool;
  for (let i = 0; i < 2; i++) {
    menu.rememberSource('a'.repeat(4 * 1024 * 1024), 'leak|x');
    assert.equal(menu.rememberSource('b'.repeat(8 * 1024 * 1024 + 1), 'leak|x'), '');
  }
  const total = [...pool.map.values()].reduce((n, v) => n + v.length, 0);
  assert.equal(pool.chars, total, '计数与实际一致');
  const k = menu.rememberSource('正常回答', 's1|t1');
  assert.equal(menu.sourceFor(k), '正常回答');
});

// r3 P2-2：地址里的空格保留；/\ 开头的跨站写法拒绝。
test('r3 P2-2 safeUrl 保留空格、拒跨站写法', () => {
  assert.equal(menu.safeUrl('A', 'mailto:a@b.c?subject=Hello World'), 'mailto:a@b.c?subject=Hello World');
  assert.equal(menu.safeUrl('A', 'https://example.com/my file.pdf'), 'https://example.com/my file.pdf');
  assert.equal(menu.safeUrl('A', '/\\evil.example/x'), null);
  assert.equal(menu.safeUrl('A', ' java script:x'), null);
});

// r3 P2-3：不动别处的行尾双空格、跳过围栏代码块、不跨行；英文两旁留一个空格。
test('r3 P2-3 stripSourceMarks 边界', () => {
  const hard = '双空格硬换行  \n第二行无任何出处编号  \n第三行';
  assert.equal(menu.stripSourceMarks(hard), hard);
  const fenced = '```js\nconst arr = [mail:test];\n```';
  assert.equal(menu.stripSourceMarks(fenced), fenced);
  assert.equal(menu.stripSourceMarks('see [mail:AAMk1] now'), 'see now');
  assert.equal(menu.stripSourceMarks('结论见邮件 [mail:AAMk1] 与会议'), '结论见邮件与会议');
  assert.equal(menu.stripSourceMarks('[mail:a\nb]'), '[mail:a\nb]');
});
