'use strict';
// 发版冒烟的告警/乱码扫描（scripts/release-warn-scan.js）：每条规则正反例，正常中英文日志、base64、普通 JSON 不误报。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scanText, scanPaths, stripAnsi } = require('../scripts/release-warn-scan');

const hit = (text, rule) => {
  const r = scanText(text, 't');
  assert.strictEqual(r.length, 1, `应命中一条：${JSON.stringify(text).slice(0, 120)} → ${JSON.stringify(r)}`);
  if (rule) assert.match(r[0], new RegExp(`^\\[t\\]\\[${rule}\\] `));
  return r[0];
};
const clean = text => assert.deepStrictEqual(scanText(text, 't'), [], `不该命中：${JSON.stringify(text).slice(0, 160)}`);

// 12-11 真机看到的那一类（ppt 守卫 deny 规则括号不配对）
const BAD_RULE = 'Invalid permission rule "Bash(*taskkill*POWERPNT*" was skipped: Mismatched parentheses in rule content';

test('权限规则无效：Invalid permission rule', () => {
  hit('[warn] invalid permission RULE in settings: Bash(foo', 'invalid-permission-rule');
  hit(BAD_RULE, 'invalid-permission-rule');
  clean('permission rule loaded: Bash(npm test:*)');
  clean('权限规则已加载 12 条，均有效');
});

test('括号/引号不配对：Mismatched parentheses/brackets/braces/quotes', () => {
  for (const w of ['parentheses', 'parenthesis', 'brackets', 'brace', 'quotes']) hit(`rule skipped: Mismatched ${w} at 7`, 'mismatched');
  clean('Mismatched versions: node 20 vs 22');
  clean('brackets balanced, parentheses ok');
});

test('设置文件解析失败', () => {
  hit('Failed to parse settings from D:/x/codeagent-serve-ppt-guard.json', 'settings-parse');
  hit('settings.json: SyntaxError: Unexpected end of JSON input', 'settings-parse');
  hit('读取 settings.local.json 解析失败：第 3 行', 'settings-parse');
  hit('C:/cfg/settings.json Unexpected token } in JSON at position 42', 'settings-parse');
  // 只提 settings.json、没有解析错误；或有解析错误但和 settings 无关：都不算
  clean('loaded settings.json (3 keys)');
  clean('SyntaxError: Unexpected token in package.json');
  clean('Failed to parse response from server');
});

test('不可读字符：U+FFFD、锟斤拷/烫烫烫、Latin-1 乱码', () => {
  hit('output: \uFFFD\uFFFD\uFFFD\uFFFD', 'garbled');
  hit('锟斤拷锟斤拷', 'garbled');
  hit('buffer 烫烫烫烫', 'garbled');
  // 「会话已启动，正在等待回复」按 UTF-8 编码后当 Latin-1 解码
  const moji = Buffer.from('会话已启动，正在等待回复', 'utf8').toString('latin1');
  hit(`[serve] ${moji}`, 'garbled');
  // 按 cp1252 解（0x80–0x9F 变成 “ ” – 等标点）也认
  const cp = Buffer.from('会话已启动正在等待', 'utf8');
  const cp1252 = [...cp].map(b => (b >= 0x80 && b < 0xa0 ? '\u2013' : String.fromCharCode(b))).join('');
  hit(cp1252, 'garbled');
  // 反例：两个 U+FFFD、正常带重音的外文、中文分隔线、单个 ×°±
  clean('bad byte \uFFFD\uFFFD here');
  clean('Café crème brûlée – naïve façade, Zürich Größe');
  clean('——————————————————————————');
  clean('·································');
  clean('……………………………………');
  clean('温度 25°C，误差 ±0.5，尺寸 3×4');
});

test('正常中英文日志、base64、普通 JSON 不误报', () => {
  const lines = [
    '[2026-12-12 01:02:03] INFO codeagent serve ready on 127.0.0.1:40123 (pid 1234)',
    '会话已启动，正在等待回复；首字 3.2 秒',
    'npm warn deprecated inflight@1.0.6: This module is not supported',
    'Error: connect ECONNREFUSED 127.0.0.1:9 — 重试 1/3',
    'PASS 群聊回车发送 (12.3s)',
    Buffer.from(crypto().randomBytes(3000)).toString('base64'),
    JSON.stringify({ permissions: { deny: ['Bash(*taskkill*POWERPNT*)', 'Read(//c/x/**)'] }, model: 'm', ok: true, text: '只回复 OK' }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } }),
    '{"note":"含中文的 JSON","list":[1,2,3],"nested":{"a":"b"}}',
  ];
  clean(lines.join('\n'));
});

test('ANSI 转义先剥掉：颜色码不打断关键字，也不当乱码', () => {
  assert.strictEqual(stripAnsi('\x1b[31mred\x1b[0m'), 'red');
  hit('\x1b[33mInvalid\x1b[0m permission rule', 'invalid-permission-rule');
  hit('"\\u001b[33mMismatched\\u001b[39m parentheses"', 'mismatched');
  clean('\x1b[2K\x1b[1G\x1b[32m✔\x1b[39m done \x1b]0;title\x07');
});

test('每条 ≤300 字、同样的行只记一次、总数封顶 50', () => {
  const long = BAD_RULE + ' ' + 'x'.repeat(1000);
  assert.ok(hit(long).length <= 300);
  assert.strictEqual(scanText(`${BAD_RULE}\n${BAD_RULE}\n`, 't').length, 1);
  const many = Array.from({ length: 200 }, (_, i) => `${BAD_RULE} #${i}`).join('\n');
  assert.strictEqual(scanText(many, 't').length, 50);
});

test('scanPaths：递归目录、只读指定扩展名、跳过 node_modules 与二进制、单文件读前 4 MB', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warn-scan-unit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const w = (rel, body) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); return f; };
  w('a/serve.log', 'ok\n' + BAD_RULE + '\n');
  w('a/b/notes.md', '# 正常\n没问题');
  w('a/b/c/trace.jsonl', '{"x":1}\n{"msg":"Failed to parse settings: bad"}\n');
  w('a/picture.png', BAD_RULE);
  w('a/node_modules/pkg/readme.md', BAD_RULE);
  w('a/Local Storage/leveldb/000003.log', BAD_RULE);
  w('a/hub-data/transcripts/a601.md', '对话原文里本来就有的坏字：操\uFFFD\uFFFD\uFFFD');
  w('a/bin.log', Buffer.concat([Buffer.from([0, 1, 2, 0xff, 0xfe]), Buffer.from(BAD_RULE)]));
  // 4 MB 之后的内容不读
  w('big.txt', 'a'.repeat(4 * 1024 * 1024 + 10) + '\n' + BAD_RULE);
  const r = scanPaths([path.join(root, 'a'), path.join(root, 'big.txt'), path.join(root, 'a', 'serve.log'), path.join(root, 'missing')]);
  assert.strictEqual(r.length, 2, JSON.stringify(r));
  assert.ok(r.some(x => x.includes('serve.log') && x.includes('invalid-permission-rule')));
  assert.ok(r.some(x => x.includes('trace.jsonl') && x.includes('settings-parse')));
  assert.deepStrictEqual(scanPaths([path.join(root, 'a', 'b', 'notes.md')]), []);
  assert.deepStrictEqual(scanPaths([]), []);
});

test('scanPaths：不顺着目录联接/符号链接扫出去', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warn-scan-link-'));
  // 先只摘联接本身，再删测试目录（联接指向的 outside 也在测试目录里）
  t.after(() => { const link = path.join(root, 'mirror', 'home'); try { fs.unlinkSync(link); } catch { try { fs.rmdirSync(link); } catch {} } fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, 'outside'), { recursive: true });
  fs.writeFileSync(path.join(root, 'outside', 'x.log'), BAD_RULE);
  fs.mkdirSync(path.join(root, 'mirror'));
  try { fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'mirror', 'home'), 'junction'); }
  catch { t.skip('建不了目录联接'); return; }
  assert.deepStrictEqual(scanPaths([path.join(root, 'mirror')]), []);
});

test('scanPaths：硬链接的文件不扫（镜像用户目录、卡片独立配置目录里的都是用户真实文件的硬链接，2026-12-15 黄区误报）', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warn-scan-hardlink-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userHome = path.join(root, 'user'), mirror = path.join(root, 'data', 'member-card-settings', 'home-x');
  fs.mkdirSync(userHome, { recursive: true }); fs.mkdirSync(mirror, { recursive: true });
  // 用户主目录里别的软件留下的 GBK 文本（按 UTF-8 解就是一串 U+FFFD）
  fs.writeFileSync(path.join(userHome, 'license.txt'), Buffer.from([0xc8, 0xed, 0xbc, 0xfe, 0xd0, 0xed, 0xbf, 0xc9, 0xd0, 0xad, 0xd2, 0xe9, 0x0a]));
  try { fs.linkSync(path.join(userHome, 'license.txt'), path.join(mirror, 'license.txt')); }
  catch { t.skip('建不了硬链接'); return; }
  assert.deepStrictEqual(scanPaths([path.join(root, 'data')]), [], '镜像里的硬链接不扫');
  // 这次运行自己写的文件照样扫
  fs.writeFileSync(path.join(root, 'data', 'run.log'), '\uFFFD\uFFFD\uFFFD 坏字\n');
  assert.strictEqual(scanPaths([path.join(root, 'data')]).length, 1);
});

function crypto() { return require('node:crypto'); }

test('12-17：宽松版本对中间「:*」只打告警，同样判坏', () => {
  hit('Permission deny rule (x.json): Bash(*method:*post*h*) has a :* that is not at the end, so it is matched as a * wildcard', 'colon-star-mid');
  hit('Files with errors are skipped entirely', 'colon-star-mid');
});
