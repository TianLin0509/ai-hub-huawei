'use strict';
// 2026-12-16 同事反馈（CodeAgent 卡片）：回答头部「工具 3 条 · 1 项失败」点开的明细浮层没有定位，作为普通块从 22px 高的头部行溢出，
// 底色画在正文文字下面，两层字叠在一起；点开也看不出哪一项失败、为什么。
// 本测试用截图那一轮的真实工具记录（Edit 写记忆被「File has not been read yet」拒绝）：
//   1) 浮层顶部列出失败项与人话原因；2) 清爽视图样式里浮层有绝对定位、实色底与阴影、限高可滚（旧代码只有 z-index，会失败）。
// 真实界面的叠字检查见 tests/e2e-20261216-ui-overlay-scan.js（旧代码 1 条 P1 重叠，新代码 0 条）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { failureReason, renderFailureList } = require('../renderer/tool-failure-reason');

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const FAILED_EDIT = { id: 't2', name: 'Edit', input: { file_path: 'D:/work/.claude/memory/MEMORY.md' }, status: 'failed', isError: true,
  result: '<tool_use_error>File has not been read yet. Read it first before writing to it.</tool_use_error>' };

function cardRenderer() {
  return require('../renderer/turn-card-renderer.js').createTurnCardRenderer({ document: { addEventListener() {} }, window: {}, navigator: {}, escapeHtml: esc,
    marked: { parse: s => '<p>' + esc(s) + '</p>' }, DOMPurify: { sanitize: s => s }, formatAbsoluteTime: () => '', normalizeMarkdownPathBreaks: s => s,
    getSessionContext: () => ({ id: 'ca', kind: 'codeagent', status: 'idle' }) });
}

test('截图那一轮：「1 项失败」点开后第一眼看到哪一步、哪个文件、为什么失败', () => {
  const turn = { id: 'a-1', role: 'assistant', simpleChat: true, kind: 'codeagent', stopReason: 'completed', text: '收到，我是小肥鱼，你的小助理。',
    toolCalls: [{ id: 't1', name: 'Read', input: { file_path: 'D:/work/.claude/CLAUDE.md' }, status: 'completed', result: '# 约定' }, FAILED_EDIT,
      { id: 't3', name: 'Write', input: { file_path: 'D:/work/.claude/memory/nickname.md' }, status: 'completed', result: 'File created successfully' }] };
  const html = cardRenderer().renderTurnCard(turn, { sessionId: 'ca' });
  assert.match(html, /1 项失败/);
  const body = html.slice(html.indexOf('class="chat-process-body"'));
  assert.ok(body.indexOf('chat-process-failures') >= 0 && body.indexOf('chat-process-failures') < body.indexOf('tc-cluster'), '失败清单在工具明细之前');
  assert.match(body, /没做成 1 项/);
  assert.match(body, /修改文件 <span class="cpf-target" title="D:\/work\/.claude\/memory\/MEMORY.md">MEMORY.md<\/span>/);
  assert.match(body, /改文件前没有先读取它/);
  // 全部成功的回合不出失败清单
  const ok = cardRenderer().renderTurnCard({ ...turn, id: 'a-2', toolCalls: [turn.toolCalls[0]] }, { sessionId: 'ca' });
  assert.doesNotMatch(ok, /chat-process-failures/);
});

test('常见工具报错换成人话；认不出的保留原文首句，不丢信息', () => {
  const cases = [
    [FAILED_EDIT, '修改文件', '改文件前没有先读取它'],
    [{ name: 'Edit', input: { file_path: 'D:/a/b.md' }, result: 'String to replace not found in file.' }, '修改文件', '要替换的原文在文件里没找到'],
    [{ name: 'Read', input: { file_path: 'D:/x/不存在.txt' }, result: 'File does not exist.' }, '读取文件', '找不到这个文件或目录'],
    [{ name: 'Bash', input: { command: 'npm run build' }, result: 'Error: Exit code 2\nsrc/a.ts(3,1): error TS1005' }, '执行命令', '命令执行出错（退出码 2）'],
    [{ name: 'Bash', input: { command: 'foo' }, result: "'foo' is not recognized as an internal or external command" }, '执行命令', '命令不存在'],
    [{ name: 'WebFetch', input: { url: 'https://example.com' }, result: 'Request failed: ECONNREFUSED' }, '打开网页', '网络连不上'],
    [{ name: 'Grep', input: { pattern: 'x' }, result: 'Some brand new failure nobody has seen' }, '搜索内容', '工具报错：Some brand new failure nobody has seen'],
  ];
  for (const [activity, action, reason] of cases) {
    const f = failureReason(activity);
    assert.equal(f.action, action, JSON.stringify(activity));
    assert.ok(f.reason.includes(reason), `${f.reason} 应含 ${reason}`);
  }
  assert.equal(failureReason({ name: 'Bash', result: 'x' }, '等你授权时没人点，已超时').reason, '等你授权时没人点，已超时');
  // 审查 P2：编译错误里的行号 401 / 429 不算「没登录 / 限流」
  assert.ok(!/没登录|限流/.test(failureReason({ name: 'Bash', input: { command: 'tsc' }, result: 'src/app.ts(401,8): error TS1005: ; expected' }).reason));
  assert.ok(failureReason({ name: 'WebFetch', result: 'Request failed with status 401' }).reason.includes('没登录'));
  // 审查 r2 P2：退出码 401 / 429、文件名或参数里的 timeout 都不算；只有非零退出码时说退出码；带下划线的 MCP 服务名
  for (const result of ['Exit code 401', 'Exit code 429', 'src/timeout.ts(15,3): error TS1005', 'pytest: error: unrecognized arguments: --timeout=60']) {
    assert.ok(!/没登录|限流|等待超时/.test(failureReason({ name: 'Bash', result }).reason), result);
  }
  assert.equal(failureReason({ name: 'Bash', input: { command: 'make' }, exitCode: 2, result: '' }).reason, '命令执行出错（退出码 2）');
  assert.equal(failureReason({ name: 'mcp__hub_assistant__create_session', result: 'boom' }).action, 'create session');
  assert.equal(renderFailureList([], esc), '');
  // 原文带尖括号与引号时转义，不注入 HTML
  assert.doesNotMatch(renderFailureList([{ activity: { name: 'Bash', input: { command: '<img src=x onerror=alert(1)>' }, result: '"><script>' } }], esc), /<img|<script/);
});

test('清爽视图：工具明细浮层有定位、实色底、阴影、限高滚动，深色主题有自己的浮层底色', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'clean-paper.css'), 'utf8');
  const rule = css.split('\n').find(l => /\.turn-head \.chat-process\[open\] > \.chat-process-body \{/.test(l));
  assert.ok(rule, '找不到浮层样式');
  assert.match(rule, /position: absolute !important/);
  assert.match(rule, /top: var\(--cp-tp-top, calc\(100% \+ 6px\)\)/);
  assert.match(css, /\.turn-head \.chat-process\[open\] \{ position: relative !important/, '定位参照是「工具 N 条」本身，不动头部行（复制 / 引用按钮不移位）');
  assert.doesNotMatch(css, /\.turn-head:has\(> \.chat-process\[open\]\) \{ position: relative/);
  assert.match(rule, /background: var\(--cp-pop-bg, #fff\) !important/);
  assert.match(rule, /box-shadow: var\(--cp-e3\)/);
  assert.match(rule, /max-height: var\(--cp-tp-maxh[^;]+; overflow: auto/);
  assert.match(css, /html\[data-card-style="clean"\] \{[^}]*--cp-pop-bg: #fff;/);
  assert.match(css, /html\[data-card-style="clean"\]:is\(\[data-theme="dark"\], \[data-theme="frost"\]\) \{[^}]*--cp-pop-bg: var\(--surface-overlay/);
});
