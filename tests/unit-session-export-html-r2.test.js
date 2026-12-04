'use strict';
// 会话导出网页 r2（2026-12-05 审查返工）：工具输出字段、隐私规则补全、连发多图、内嵌总量上限、软链、文件名脱敏、英文界面。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { formatSessionHtml, createRedactor, MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES } = require('../renderer/session-export-html');
const { createSessionExporter } = require('../renderer/session-export');
const { createImageLoader } = require('../renderer/session-export-status');

const NOW = new Date(2026, 11, 5, 21, 7);
const tick = async () => {};
const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
// 样本在运行时拼出来，免得测试文件本身被泄露扫描当成真路径、真密钥。
const SL = String.fromCharCode(92);
const winPath = (...parts) => parts.join(SL);

test('工具结果：真实记录里的 output（Claude 内容块 / Codex 字符串）和 resultDisplay 都导出', async () => {
  // 结构照 core/claude-native-transcript.js（tool.output = tool_result.content）与 core/codex-native-transcript.js（tool.output = aggregatedOutput）
  const turns = [
    { role: 'user', text: '跑测试' },
    { role: 'assistant', text: '好', toolCalls: [
      { id: 'a', name: 'Bash', input: { command: 'npm test' }, output: [{ type: 'text', text: 'CLAUDE-OUT 期望 200 实际 500' }], isError: true, status: 'failed' },
      { id: 'b', callId: 'b', name: 'commandExecution', input: { type: 'commandExecution', command: 'ls' }, output: 'CODEX-OUT README.md', isError: false },
      { id: 'c', name: 'Read', input: { file_path: 'a.js' }, resultDisplay: 'DISPLAY-OUT 第 1 行' },
      { id: 'd', name: 'Grep', input: { pattern: 'x' }, result: 'RESULT-OUT 命中 3 处' },
    ] },
  ];
  const { html } = await formatSessionHtml({ title: 't', turns, kind: 'claude', now: NOW, tick });
  for (const out of ['CLAUDE-OUT 期望 200 实际 500', 'CODEX-OUT README.md', 'DISPLAY-OUT 第 1 行', 'RESULT-OUT 命中 3 处']) assert.ok(html.includes(out), out);
  assert.equal((html.match(/<div class="x-label">结果<\/div>/g) || []).length, 4);
});

test('隐私补全：UNC、URL 编码、带空格用户名、xAuthToken、Basic、Cookie、PEM；不吞反引号和括号', () => {
  const home = winPath('C:', 'Users', 'Lin Tian');
  const redact = createRedactor(['acct-zhang', 'default', 'personal'], { homeDirs: [home] });
  const cases = [
    [`看 \`${winPath('C:', 'Users', 'bob', 'a.js')}\` 和 (${winPath('C:', 'Users', 'bob', 'b')})`, `看 \`~${SL}a.js\` 和 (~${SL}b)`],
    [`${winPath(home, 'proj', 'x.js')}`, `~${SL}proj${SL}x.js`],
    [`${SL}${SL}${winPath('srv', 'c$', 'Users', 'bob', 'q.txt')}`, `~${SL}q.txt`],
    ['file:///' + ['C:', 'Users', 'Lin%20Tian', 'y.png'].join('/'), 'file:///~/y.png'],
    [['C%3A', 'Users', 'bob', 'z'].join('%5C'), '~%5Cz'],
    ['[文档](' + ['C:', 'Users', 'bob', 'd.md'].join('/') + ')', '[文档](~/d.md)'],
    ['{"xAuthToken":"' + 'k'.repeat(20) + '"}', '{"xAuthToken":"[已隐去]"}'],
    ['Authorization: Basic ' + 'dXNlcjpwYXNz' + 'd29yZA==', 'Authorization: Basic [密钥已隐去]'],
    ['Cookie: sid=' + 'x'.repeat(10) + '; theme=dark', 'Cookie: [已隐去]'],
    ['-----BEGIN ' + 'RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----', '[私钥已隐去]'],
    ['账号 ACCT-ZHANG，默认 default，personal 配置', '账号 [账号已隐去]，默认 default，personal 配置'],
  ];
  for (const [input, expected] of cases) assert.equal(redact(input), expected, input);
  assert.equal(redact('token 数量 12345，见 src/a.js，D:/work/b.py'), 'token 数量 12345，见 src/a.js，D:/work/b.py');
});

test('连发两张图（文字相同）两张都保留', async () => {
  const turns = [
    { role: 'user', text: '', attachments: [{ url: PNG_1PX, name: '一.png' }] },
    { role: 'user', text: '', attachments: [{ url: PNG_1PX, name: '二.png' }] },
  ];
  const loadImage = createImageLoader({ fs, path, maxBytes: MAX_IMAGE_BYTES });
  const { html } = await formatSessionHtml({ title: 't', turns, kind: 'claude', now: NOW, tick, loadImage });
  assert.equal((html.match(/<img class="x-img"/g) || []).length, 2);
});

test('内嵌图片总量 20 MB 封顶，超出的只给文件名；单张超 2 MB 单独说明', async () => {
  const big = 'data:image/png;base64,' + 'A'.repeat(Math.floor((MAX_IMAGE_BYTES - 1024) / 3) * 4);
  const tooBig = 'data:image/png;base64,' + 'A'.repeat(Math.ceil((MAX_IMAGE_BYTES + 1024) / 3) * 4);
  const turns = [{ role: 'user', text: '一堆图', attachments: [...Array.from({ length: 14 }, (_, i) => ({ url: big, name: `p${i}.png` })), { url: tooBig, name: 'huge.png' }] }];
  const loadImage = createImageLoader({ fs, path, maxBytes: MAX_IMAGE_BYTES });
  const { html } = await formatSessionHtml({ title: 't', turns, kind: 'claude', now: NOW, tick, loadImage });
  const embedded = (html.match(/<img class="x-img"/g) || []).length;
  assert.equal(embedded, Math.floor(MAX_TOTAL_IMAGE_BYTES / (MAX_IMAGE_BYTES - 1024)));
  assert.equal((html.match(/内嵌图片已满 20 MB，未内嵌/g) || []).length, 14 - embedded);
  assert.match(html, /图片超过 2 MB 未内嵌：huge\.png/);
  assert.ok(html.length < MAX_TOTAL_IMAGE_BYTES * 1.4 + 200000, `产物 ${html.length} 字节`);
});

test('图片是软链时不跟过去读（只认 lstat）', async () => {
  let reads = 0;
  const fakeFs = { promises: {
    lstat: async () => ({ isFile: () => false, isSymbolicLink: () => true, size: 10 }),
    stat: async () => ({ isFile: () => true, size: 10 }),
    readFile: async () => { reads += 1; return Buffer.from('x'); },
  } };
  const loadImage = createImageLoader({ fs: fakeFs, path, maxBytes: MAX_IMAGE_BYTES });
  assert.equal(await loadImage({ path: path.resolve('link.png') }), null);
  assert.equal(reads, 0);
});

test('图片是软链时不跟过去读：真实文件系统（本机允许建软链时）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-html-r2-'));
  try {
    const real = path.join(dir, 'real.png');
    fs.writeFileSync(real, Buffer.from(PNG_1PX.split(',')[1], 'base64'));
    const link = path.join(dir, 'link.png');
    try { fs.symlinkSync(real, link, 'file'); } catch { t.skip('本机不允许建软链'); return; }
    const loadImage = createImageLoader({ fs, path, maxBytes: MAX_IMAGE_BYTES });
    assert.equal(await loadImage({ path: link }), null);
    assert.ok((await loadImage({ path: real }))?.dataUri);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('建议文件名用脱敏后的标题；CSP 禁 base 与表单提交', async () => {
  const calls = [];
  const exporter = createSessionExporter({
    invoke: async (channel, payload) => { calls.push({ channel, payload });
      return channel === 'parse-session-transcript' ? { turns: [{ role: 'user', text: '问' }, { role: 'assistant', text: '答' }] } : { ok: true, filePath: 'D:/o.html' }; },
    getSession: () => ({ id: 's', title: '给 acct-zhang 的排查', kind: 'claude' }),
    toast: () => {}, now: () => NOW, secretsOf: () => ['acct-zhang'],
  });
  await exporter.run('s', { format: 'html' });
  const save = calls.find(c => c.channel === 'session-export:save').payload;
  assert.equal(save.suggestedName, '20261205-2107-给 [账号已隐去] 的排查.html');
  assert.match(save.content, /base-uri 'none'; form-action 'none'/);
});

test('英文界面：进度、完成、失败整句是英文，不夹中文', async () => {
  const i18n = require('../core/i18n');
  const prev = i18n.getLanguage();
  i18n.loadDictionaries();
  i18n.setLanguage('en');
  try {
    const log = [];
    const status = { progress: text => log.push(text), done: text => log.push(text), fail: text => log.push(text), clear: () => {} };
    const turns = Array.from({ length: 50 }, (_, i) => [{ role: 'user', text: `问 ${i}` }, { role: 'assistant', text: '答' }]).flat();
    let exporter = createSessionExporter({
      invoke: async channel => (channel === 'parse-session-transcript' ? { turns } : { ok: true, filePath: 'D:/o.html' }),
      getSession: () => ({ id: 's', title: 't', kind: 'claude' }), toast: () => {}, now: () => NOW, status,
    });
    await exporter.run('s', { format: 'html' });
    exporter = createSessionExporter({
      invoke: async channel => (channel === 'parse-session-transcript' ? { turns } : { ok: false, error: 'disk full' }),
      getSession: () => ({ id: 's', title: 't', kind: 'claude' }), toast: () => {}, now: () => NOW, status,
    });
    await exporter.run('s', { format: 'html' });
    assert.ok(log.includes('Building the web page… 40/100 messages'), JSON.stringify(log));
    assert.ok(log.includes('Exported 50 rounds as a web page'), JSON.stringify(log));
    assert.ok(log.includes('Export failed: disk full'), JSON.stringify(log));
    for (const line of log) assert.ok(!/[\u4e00-\u9fff]/.test(line), line);
  } finally { i18n.setLanguage(prev); }
});

test('r3 \u8d26\u53f7\u540d\u53ea\u6309\u6574\u8bcd\u66ff\u6362\uff0c\u77ed\u540d\u4e0d\u5f53\u8d26\u53f7\uff0c\u666e\u901a\u5355\u8bcd\u4e0d\u88ab\u5207\u788e', () => {
  const redact = createRedactor(['lin', 'ken', 'dev', 'tianl', 'Lin Tian', '\u5f20\u4e09\u4e30']);
  assert.equal(redact('line online token broken develop devops'), 'line online token broken develop devops');
  assert.equal(redact('\u4f5c\u8005 tianl\uff0ctianl_x \u4e0d\u52a8\uff0cTIANL. \u548c Lin Tian \u90fd\u9690\u53bb\uff1b\u5f20\u4e09\u4e30\u5728\u6b64'),
    '\u4f5c\u8005 [\u8d26\u53f7\u5df2\u9690\u53bb]\uff0ctianl_x \u4e0d\u52a8\uff0c[\u8d26\u53f7\u5df2\u9690\u53bb]. \u548c [\u8d26\u53f7\u5df2\u9690\u53bb] \u90fd\u9690\u53bb\uff1b[\u8d26\u53f7\u5df2\u9690\u53bb]\u5728\u6b64');
});

test('r3 \u8def\u5f84\u9047\u4e2d\u6587\u6807\u70b9\u5373\u6b62\uff1b\u542b\u7a7a\u683c\u4e3b\u76ee\u5f55\u4e0b\u7684 Hub \u6570\u636e\u76ee\u5f55\u6574\u6bb5\u9690\u53bb', () => {
  const home = winPath('C:', 'Users', 'Lin Tian');
  const redact = createRedactor([], { homeDirs: [home] });
  assert.equal(redact(`\u89c1 ${winPath('C:', 'Users', 'bob')}\u3002\u4e0b\u4e00\u53e5`), '\u89c1 ~\u3002\u4e0b\u4e00\u53e5');
  assert.equal(redact(`\u6587\u4ef6\u5728 ${winPath('C:', 'Users', 'bob', 'a.js')}\uff0c\u7136\u540e\uff08${winPath('C:', 'Users', 'bob')}\uff09\u7ed3\u675f`), `\u6587\u4ef6\u5728 ~${SL}a.js\uff0c\u7136\u540e\uff08~\uff09\u7ed3\u675f`);
  assert.equal(redact(`\u8bb0\u5f55 ${winPath(home, '.claude-session-hub', 'transcripts', 'x.jsonl')} \u5728\u8fd9`), '\u8bb0\u5f55 [Hub \u5185\u90e8\u8def\u5f84] \u5728\u8fd9');
  assert.equal(redact(`\u8bb0\u5f55 ${winPath('C:', 'Users', 'bob', '.claude-session-hub', 'a.jsonl')}\u3002\u4e0b\u53e5`), '\u8bb0\u5f55 [Hub \u5185\u90e8\u8def\u5f84]\u3002\u4e0b\u53e5');
});

test('r3 \u5de5\u5177\u7ed3\u679c\u4e3a\u7a7a\u4e32\u65f6\u56de\u843d\u5230 output', async () => {
  const turns = [{ role: 'user', text: '\u8dd1' }, { role: 'assistant', text: '\u597d',
    toolCalls: [{ name: 'Bash', input: { command: 'ls' }, result: '', output: 'FALLBACK-OUT' }] }];
  const { html } = await formatSessionHtml({ title: 't', turns, kind: 'claude', now: NOW, tick });
  assert.ok(html.includes('FALLBACK-OUT'));
});

test('r3 \u8bfb\u8bb0\u5f55\u4e00\u76f4\u4e0d\u56de\uff1a\u5230\u70b9\u843d\u5230\u300c\u8bfb\u53d6\u8d85\u65f6\u300d\u5e76\u7ed9\u91cd\u8bd5', async () => {
  const log = [];
  const status = { progress: text => log.push(['progress', text]), done: () => {}, clear: () => {},
    fail: (text, retry) => log.push(['fail', text, typeof retry]) };
  const exporter = createSessionExporter({
    invoke: () => new Promise(() => {}), getSession: () => ({ id: 's', title: 't', kind: 'claude' }),
    toast: () => {}, now: () => NOW, status, readTimeoutMs: 30,
  });
  const result = await exporter.run('s', { format: 'html' });
  assert.equal(result.reason, 'read-timeout');
  assert.deepEqual(log.at(-1), ['fail', '\u5bfc\u51fa\u5931\u8d25\uff1a\u8bfb\u53d6\u4f1a\u8bdd\u8bb0\u5f55\u8d85\u65f6\uff080 \u79d2\u6ca1\u6709\u54cd\u5e94\uff09', 'function']);
});
