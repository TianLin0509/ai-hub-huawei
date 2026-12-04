'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { formatSessionHtml, htmlExportFileName, createRedactor, MAX_IMAGE_BYTES } = require('../renderer/session-export-html');
const { createSessionExporter } = require('../renderer/session-export');
const { createImageLoader, createSessionExportStatus } = require('../renderer/session-export-status');
const { saveSessionExport } = require('../main/ipc/session-export-handlers');

const NOW = new Date(2026, 11, 5, 21, 7);
// 样本在运行时拼出来，免得测试文件本身被泄露扫描当成真密钥、真用户路径。
const WIN_HOME = ['C:', 'Users', 'someone'].join('\\');
const FAKE_KEY = 'sk-' + 'ant-api03-' + 'A'.repeat(22);
const FAKE_GH = 'ghp' + '_' + 'B'.repeat(24);
const tick = async () => {};
const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const TURNS = [
  { role: 'user', text: '帮我看下 <script>alert(1)</script> 这段', ts: NOW.getTime() },
  { role: 'assistant', model: 'GLM-5.2', thinking: '先读文件', text: '结论如下：\n\n```js\nfunction a() {\n    return 1;\n}\n```\n\n<img src=x onerror=alert(2)>\n\n[坏链接](javascript:alert(3)) [好链接](https://example.com)',
    toolCalls: [{ name: 'Bash', input: { command: 'ls -la' }, result: '<b>file</b>\nREADME.md' },
      { name: 'Read', input: { file_path: 'x.js' }, result: [{ type: 'text', text: '内容' }], isError: true }] },
  { role: 'user', text: '再画个图' },
  { role: 'assistant', text: '```mermaid\ngraph TD; A-->B\n```' },
];

test('文件名：日期时间在前、标题在后、扩展名 html，去掉非法字符', () => {
  assert.equal(htmlExportFileName('改 a/b:c', NOW), '20261205-2107-改 a b c.html');
  assert.equal(htmlExportFileName('', NOW), '20261205-2107-对话.html');
  assert.equal(htmlExportFileName('CON', NOW), '20261205-2107-对话.html');
});

test('结构：单文件、页头四项、思考和工具用 details 默认折叠、代码缩进保留、mermaid 留源码', async () => {
  const { html, rounds, entries } = await formatSessionHtml({ title: '修 bug', turns: TURNS, kind: 'codeagent', now: NOW, tick });
  assert.equal(rounds, 2);
  assert.equal(entries, 4);
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /<h1>修 bug<\/h1>/);
  assert.match(html, /后端\/模型：CodeAgent · GLM-5.2/);
  assert.match(html, /导出时间：2026-12-05 21:07/);
  assert.match(html, /共 2 轮问答/);
  assert.match(html, /<style>/);
  assert.doesNotMatch(html, /<link\b|<script\b|src="http/i, '不引用外部资源、不带脚本');
  assert.equal((html.match(/<details class="conversation-activity/g) || []).length, 3, '1 个思考 + 2 个工具');
  assert.doesNotMatch(html, /<details[^>]*\bopen\b/, '默认折叠');
  assert.match(html, /<summary>思考过程<\/summary>/);
  assert.match(html, /工具 · Bash · ls -la/);
  assert.match(html, /x-tool-error"><summary>工具 · Read · x\.js · 出错/);
  assert.match(html, /<pre class="x-code" data-lang="js"><code>function a\(\) \{\n {4}return 1;\n\}/);
  assert.match(html, /mermaid 图（离线保留源码）<\/div><pre class="x-code" data-lang="mermaid"><code>graph TD; A--&gt;B/);
  assert.match(html, /name="viewport"/);
});

test('防 XSS：消息、工具输出里的 HTML 原样显示，javascript: 链接不生成，页面禁脚本', async () => {
  const { html } = await formatSessionHtml({ title: '<img src=x onerror=alert(0)>', turns: TURNS, kind: 'claude', now: NOW, tick });
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x onerror=alert\(2\)&gt;/);
  assert.match(html, /<title>&lt;img src=x onerror=alert\(0\)&gt;<\/title>/);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.match(html, /<a href="https:\/\/example\.com" target="_blank" rel="noopener noreferrer">好链接<\/a>/);
  assert.match(html, /&lt;b&gt;file&lt;\/b&gt;/);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; img-src data:/);
});

test('隐私：本机用户目录、Hub 数据目录、密钥、邮箱、账号都不进产物', async () => {
  const turns = [
    { role: 'user', text: `看 ${WIN_HOME}\\.claude-session-hub\\transcripts\\abc.jsonl 和 ${WIN_HOME}\\proj\\a.js` },
    { role: 'assistant', text: `用 ${FAKE_KEY} 和 ${FAKE_GH}，发给 who@example.com`,
      toolCalls: [{ name: 'Bash', input: { command: 'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123"' }, result: 'api_key=SUPERSECRET123 user=acct-zhang /home/bob/.claude/projects/x' }] },
  ];
  const { html } = await formatSessionHtml({ title: 't', turns, kind: 'claude', now: NOW, tick, secrets: ['acct-zhang'] });
  for (const leak of ['someone', '.claude-session-hub', FAKE_KEY, FAKE_GH, 'who@example.com', 'abcdefghijklmnopqrstuvwxyz0123', 'SUPERSECRET123', 'acct-zhang', '/home/bob', '.claude/projects']) {
    assert.ok(!html.includes(leak), `不应出现：${leak}`);
  }
  assert.match(html, /~\\proj\\a\.js/);
  assert.match(html, /\[Hub 内部路径\]/);
  assert.match(html, /\[密钥已隐去\]/);
  assert.match(html, /api_key=\[已隐去\]/);
});

test('回合没记模型时页头用会话当前模型补上', async () => {
  const { html } = await formatSessionHtml({ title: 't', kind: 'codeagent', model: 'GLM-5.2-WX-Auto', now: NOW, tick,
    turns: [{ role: 'user', text: '问' }, { role: 'assistant', text: '答' }] });
  assert.match(html, /后端\/模型：CodeAgent · GLM-5.2-WX-Auto/);
});

test('redactor 不误伤普通内容', () => {
  const redact = createRedactor([]);
  assert.equal(redact('token 数量 12345，见 src/a.js，D:\\work\\b.py'), 'token 数量 12345，见 src/a.js，D:\\work\\b.py');
});

test('图片：2 MB 内内嵌，超过只给文件名；文中 data 图片内嵌、本地图片给文件名占位', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-html-'));
  try {
    const small = path.join(dir, 'small.png');
    fs.writeFileSync(small, Buffer.from(PNG_1PX.split(',')[1], 'base64'));
    const big = path.join(dir, 'big.png');
    fs.writeFileSync(big, Buffer.alloc(MAX_IMAGE_BYTES + 1));
    const loadImage = createImageLoader({ fs, path, maxBytes: MAX_IMAGE_BYTES });
    const turns = [
      { role: 'user', text: '看图', attachments: [{ path: small }, { path: big }, { path: 'rel.png' }], attachmentCwd: dir },
      { role: 'assistant', text: `![小](${PNG_1PX}) ![本地](${WIN_HOME}\\pic\\shot.png)` },
    ];
    const { html } = await formatSessionHtml({ title: 't', turns, kind: 'claude', now: NOW, tick, loadImage });
    assert.equal((html.match(/<img class="x-img" src="data:image\/png;base64,/g) || []).length, 2);
    assert.match(html, /\[图片超过 2 MB 未内嵌：big\.png\]/);
    assert.match(html, /\[图片：rel\.png\]/);
    assert.match(html, /\[图片：shot\.png\]/);
    assert.ok(!html.includes(dir), '图片路径不进产物');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('大会话：600 轮带工具在 3 秒内生成，并分批让出界面、报告进度', async () => {
  const turns = [];
  for (let i = 0; i < 600; i += 1) {
    turns.push({ role: 'user', text: `第 ${i} 问` });
    turns.push({ role: 'assistant', text: `回答 ${i}\n\n\`\`\`\ncode ${i}\n\`\`\`\n\n- 列表\n- **加粗：**正文`,
      thinking: '想一想', toolCalls: [{ name: 'Bash', input: { command: `echo ${i}` }, result: 'x'.repeat(2000) }] });
  }
  let ticks = 0; const progress = [];
  const started = Date.now();
  const { rounds, entries } = await formatSessionHtml({ title: '大', turns, kind: 'claude', now: NOW,
    tick: async () => { ticks += 1; }, onProgress: (done, total) => progress.push([done, total]) });
  const elapsed = Date.now() - started;
  assert.equal(rounds, 600);
  assert.equal(entries, 1200);
  assert.ok(ticks >= 29, `应分批让出，实际 ${ticks} 次`);
  assert.deepEqual(progress.at(-1), [1200, 1200]);
  assert.ok(elapsed < 3000, `耗时 ${elapsed} ms`);
});

function htmlExporter(answers) {
  const calls = [], toasts = [], statusLog = [];
  const status = { progress: t => statusLog.push(['progress', t]), done: (t, f) => statusLog.push(['done', t, f]),
    fail: (t, retry) => statusLog.push(['fail', t, typeof retry]), clear: () => statusLog.push(['clear']) };
  const instance = createSessionExporter({
    invoke: async (channel, payload) => {
      calls.push({ channel, payload });
      const answer = answers[channel];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    getSession: id => (id === 's1' ? { id, title: '标题', kind: 'claude', cwd: 'D:/w', transcriptPath: 'x.jsonl', accountId: 'acct-1', currentModel: { id: 'opus-x', displayName: 'Opus X' } } : null),
    toast: (message, level) => toasts.push({ message, level }), now: () => NOW, status,
    secretsOf: session => [session.accountId],
  });
  return { instance, calls, toasts, statusLog };
}

test('导出流程：先显示进度，存 html 格式，完成给文件路径（用于打开文件夹）', async () => {
  const { instance, calls, statusLog } = htmlExporter({
    'parse-session-transcript': { turns: [{ role: 'user', text: '问 acct-1' }, { role: 'assistant', text: '答' }] },
    'session-export:save': { ok: true, filePath: 'D:/w/x.html' },
  });
  const result = await instance.run('s1', { format: 'html' });
  assert.deepEqual(result, { ok: true, filePath: 'D:/w/x.html', rounds: 1 });
  assert.deepEqual(statusLog[0], ['progress', '正在读取会话记录…']);
  assert.deepEqual(statusLog.at(-1), ['done', '已导出 1 轮问答为网页', 'D:/w/x.html']);
  const save = calls[1].payload;
  assert.equal(save.format, 'html');
  assert.equal(save.suggestedName, '20261205-2107-标题.html');
  assert.ok(!save.content.includes('acct-1'));
  assert.match(save.content, /后端\/模型：Claude · opus-x/, '会话当前模型是对象时取 id');
  assert.ok(!save.content.includes('x.jsonl') && !save.content.includes('D:/w'), '会话内部字段不进页面');
});

test('导出流程：失败给重试，取消和空会话安静收起', async () => {
  let t = htmlExporter({ 'parse-session-transcript': new Error('文件被占用') });
  assert.equal((await t.instance.run('s1', { format: 'html' })).reason, 'read-failed');
  assert.deepEqual(t.statusLog.at(-1), ['fail', '导出失败：读不到这个会话的记录（文件被占用）', 'function']);

  t = htmlExporter({ 'parse-session-transcript': { turns: [{ role: 'user', text: '问' }] }, 'session-export:save': { ok: true, canceled: true } });
  assert.deepEqual(await t.instance.run('s1', { format: 'html' }), { ok: true, canceled: true });
  assert.deepEqual(t.statusLog.at(-1), ['clear']);

  t = htmlExporter({ 'parse-session-transcript': { turns: [] } });
  assert.equal((await t.instance.run('s1', { format: 'html' })).reason, 'empty');
  assert.match(t.toasts[0].message, /还没有可以导出/);

  t = htmlExporter({ 'parse-session-transcript': { turns: [{ role: 'user', text: '问' }] }, 'session-export:save': { ok: false, error: '磁盘满了' } });
  assert.equal((await t.instance.run('s1', { format: 'html' })).reason, 'save-failed');
  assert.match(t.statusLog.at(-1)[1], /磁盘满了/);
});

test('保存对话框：html 用网页过滤器；隔离实例的脚本路径自动换成 .html', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-html-'));
  try {
    let seen = null;
    const target = path.join(dir, 'a.html');
    await saveSessionExport({ content: '<p>x</p>', suggestedName: '20261205-2107-t.html', format: 'html', cwd: dir }, {
      env: {}, documentsDir: dir, showSaveDialog: async options => { seen = options; return { canceled: false, filePath: target }; } });
    assert.deepEqual(seen.filters, [{ name: '网页', extensions: ['html'] }]);
    assert.equal(path.basename(seen.defaultPath), '20261205-2107-t.html');
    const scripted = await saveSessionExport({ content: '<p>y</p>', format: 'html' }, {
      env: { CLAUDE_HUB_E2E_WINDOW_MODE: 'hidden', AI_HUB_SESSION_EXPORT_PATH: path.join(dir, 'e2e.md') }, documentsDir: dir, showSaveDialog: async () => assert.fail('不该弹框') });
    assert.equal(scripted.filePath, path.join(dir, 'e2e.html'));
    assert.equal(fs.readFileSync(scripted.filePath, 'utf8'), '<p>y</p>');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function fakeDocument() {
  const byId = new Map();
  const make = tag => {
    const node = { tagName: tag.toUpperCase(), style: {}, children: [], listeners: {}, attrs: {}, _text: '',
      setAttribute(k, v) { this.attrs[k] = v; if (k === 'id') byId.set(v, this); },
      append(...kids) { this.children.push(...kids); }, appendChild(kid) { this.children.push(kid); },
      addEventListener(type, fn) { this.listeners[type] = fn; }, click() { this.listeners.click?.(); },
      get textContent() { return this._text + this.children.map(c => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.children = []; },
      buttons() { return this.children.flatMap(c => (c.tagName === 'BUTTON' ? [c] : c.buttons())); } };
    Object.defineProperty(node, 'id', { set(v) { byId.set(v, node); } });
    return node;
  };
  return { body: make('body'), createElement: make, getElementById: id => byId.get(id) };
}

test('进度条：点下即显示，超过 2 秒带已用秒数；完成给打开文件夹，失败给重试', async () => {
  const doc = fakeDocument();
  let clock = 0; const opened = []; let retried = 0;
  const status = createSessionExportStatus({ document: doc, openFolder: async f => { opened.push(f); return { success: true }; }, now: () => clock,
    setTimer: () => 1, clearTimer: () => {}, setTicker: () => 2, clearTicker: () => {} });
  status.progress('正在读取会话记录…');
  const el = doc.getElementById('session-export-status');
  assert.equal(el.style.display, 'flex');
  assert.ok(status.busy);
  clock = 3500; status.progress('正在生成网页… 40/80 条');
  assert.match(el.textContent, /正在生成网页… 40\/80 条（已用 3 秒）/);
  status.done('已导出 3 轮问答为网页', 'D:/x.html');
  assert.ok(!status.busy);
  el.buttons().find(b => b.textContent === '打开所在文件夹').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(opened, ['D:/x.html']);
  assert.equal(el.style.display, 'none');
  status.fail('导出失败：磁盘满了', () => { retried += 1; });
  assert.equal(el.style.display, 'flex');
  el.buttons().find(b => b.textContent === '重试').click();
  assert.equal(retried, 1);
});

test('进度条：打开文件夹失败时就地说明原因，不静默关掉', async () => {
  const doc = fakeDocument();
  const status = createSessionExportStatus({ document: doc, openFolder: async () => ({ error: 'file not found' }),
    setTimer: () => 1, clearTimer: () => {}, setTicker: () => 2, clearTicker: () => {} });
  status.done('已导出 1 轮问答为网页', 'D:/gone.html');
  const el = doc.getElementById('session-export-status');
  el.buttons().find(b => b.textContent === '打开所在文件夹').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(el.style.display, 'flex');
  assert.match(el.textContent, /打不开文件夹：导出的文件已被移动或删除/);
  const doc2 = fakeDocument();
  const thrower = createSessionExportStatus({ document: doc2, openFolder: async () => { throw new Error('通道断了'); },
    setTimer: () => 1, clearTimer: () => {}, setTicker: () => 2, clearTicker: () => {} });
  thrower.done('ok', 'D:/x.html');
  const el2 = doc2.getElementById('session-export-status');
  el2.buttons().find(b => b.textContent === '打开所在文件夹').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(el2.textContent, /打不开文件夹：通道断了/);
});
