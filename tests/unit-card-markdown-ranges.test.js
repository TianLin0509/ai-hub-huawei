'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Marked } = require('marked');
const { parseCardMarkdown } = require('../renderer/card-markdown');
const { formatSessionHtml } = require('../renderer/session-export-html');

const range = '处理用时 5~8 分钟，空闲 10~12 分钟';
const paths = '~/.claude、~/.codex';

test('回复里的范围、主目录和短路径按原文显示', () => {
  const md = new Marked();
  for (const text of [range, '2~5、7~10', 'α~β，γ~δ', '周一~周二，周四~周五', 'A~C、D~F', '0.3~0.6、-3~-1', paths, 'D:\\DOCUME~1\\PROGRA~1']) {
    assert.equal(parseCardMarkdown(md, text).trim(), '<p>' + text + '</p>');
  }
});

test('约数、百分比和路径混排时，范围两侧都不能接上删除线', () => {
  const md = new Marked();
  for (const text of [
    '大约 ~5 分钟，空闲 10~12 分钟',
    '约~80行（~30行），耗时 5~8 分钟',
    '预计 ~2 小时，窗口 2026-12-01~2026-12-28',
    '大约 ~5 分钟，见 D:\\PROGRA~1\\app',
    '占比 20%~30%，温度 10℃~20℃，持续 3~5 天',
    '12月1日(周二)~12月3日(周四)，周期 3~5 天',
    '「一」~「三」，「四」~「六」',
    '预计 ~2 天，参考 ~/.claude、~/.codex',
  ]) {
    assert.equal(parseCardMarkdown(md, text).trim(), '<p>' + text + '</p>');
  }
});

test('范围不提前结束外层删除线，代码与粗体分隔的范围保留原文', () => {
  const md = new Marked();
  assert.equal(parseCardMarkdown(md, '~旧排期 1~2 天~').trim(), '<p><del>旧排期 1~2 天</del></p>');
  assert.equal(parseCardMarkdown(md, '大约 ~5 分钟，~~原定 10~20 分钟~~').trim(),
    '<p>大约 ~5 分钟，<del>原定 10~20 分钟</del></p>');
  assert.equal(parseCardMarkdown(md, '`10`~`20` 和 **30**~**40**').trim(),
    '<p><code>10</code>~<code>20</code> 和 <strong>30</strong>~<strong>40</strong></p>');
});

test('只消除误删，保留显式删除线、加粗、代码、链接和转义', () => {
  const md = new Marked();
  assert.match(parseCardMarkdown(md, range + '，~~已过期~~'), /5~8 分钟，空闲 10~12 分钟，<del>已过期<\/del>/);
  assert.match(parseCardMarkdown(md, '1~2，**重点：**检查 3~4'), /1~2，<strong>重点：<\/strong>检查 3~4/);
  assert.match(parseCardMarkdown(md, '周一~周二，周四~周五。 ~改期~ 和 ~~作废~~'), /周一~周二，周四~周五。 <del>改期<\/del> 和 <del>作废<\/del>/);
  assert.match(parseCardMarkdown(md, '~不再使用~ 及 ~~1~2 与 3~4~~'), /<del>不再使用<\/del> 及 <del>1~2 与 3~4<\/del>/);
  assert.match(parseCardMarkdown(md, '`~~原样~~` 和 [文档](https://example.test/~user) \\~'), /<code>~~原样~~<\/code> 和 <a href="https:\/\/example.test\/~user">文档<\/a> ~/);
  assert.match(parseCardMarkdown(md, '~~~txt\n1~2、3~4\n~~~'), /<code class="language-txt">1~2、3~4/);
});

test('先读回复再打开文件预览，lexer 和 parser 仍走原有规则', () => {
  const md = new Marked();
  const samples = ['`10`~`20` 和 `30`~`40`', range, '大约 ~5 分钟，空闲 10~12 分钟'];
  for (const text of samples) {
    const plain = new Marked();
    const expected = plain.parser(plain.lexer(text));
    parseCardMarkdown(md, '处理中 1~2 分钟，等待 3~5 分钟');
    assert.equal(md.parser(md.lexer(text)), expected);
    assert.doesNotMatch(parseCardMarkdown(md, text), /<del>/);
    assert.equal(md.parser(md.lexer(text)), expected);
  }
});

test('预览与会话卡共用解析器也互不改变规则', () => {
  const md = new Marked();
  const before = md.parse(range);
  parseCardMarkdown(md, range);
  assert.equal(md.parse(range), before);
  assert.doesNotMatch(parseCardMarkdown(md, range), /<del>/);
});

test('导出对话网页与回复卡用同一套范围规则，继续转义原生 HTML', async () => {
  const { html } = await formatSessionHtml({ title: '核对时间', kind: 'codeagent', tick: async () => {},
    turns: [{ role: 'user', text: '需要多久' }, { role: 'assistant', text: range + '，~~已过期~~ <b>原文</b>' }] });
  assert.ok(html.includes(range + '，<del>已过期</del>'));
  assert.doesNotMatch(html, /<b>原文<\/b>/);
  const mix = '预计 ~2 小时，成功率 60%~80%，实际 5~8 分钟';
  const mixed = await formatSessionHtml({ title: '导出核对', kind: 'codeagent', tick: async () => {},
    turns: [{ role: 'user', text: '进展' }, { role: 'assistant', text: mix }] });
  assert.ok(mixed.html.includes(mix));
});
