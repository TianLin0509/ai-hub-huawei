'use strict';
// 公开仓库发布前自检（scripts/audit-public.js）的行规则：带 ~ 的 8.3 短名也要认成真实用户目录。
// 起因：注释里的「C:/Users/<工号前几位>~1/」因为字符集不含 ~ 漏过了检查，进了公开版安装包。
const test = require('node:test');
const assert = require('node:assert/strict');
const { lineRules, hasUserPath } = require('../scripts/audit-public');

const BS = String.fromCharCode(92);   // 反斜杠，避免源码里出现真实路径的写法
const win = (...parts) => parts.join(BS);
// 样例短名在运行时拼出来：源码里不出现完整的「字母+数字~N」，免得本文件自己被自检拦下。
// 8.3 短名「~」前最多 6 个字符。
const SN = 'AB' + '1234' + '~1';                  // 2 字母 + 4 数字
const SHORTS = ['A' + '12345' + '~1', 'AB' + '1234' + '~1', 'ABC' + '123' + '~1', 'AB' + '1234' + '~10'];
const NAME_SN = 'QWER' + 'TY~1';                  // 纯字母短名（虚构）

test('account-id style 8.3 short name in a user path is caught (forward and back slashes)', () => {
  assert.ok(lineRules(`// TEMP 常是 C:/Users/${SN}/AppData`).includes('machine user path'));
  assert.ok(lineRules('// ' + win('C:', 'Users', SN, 'AppData')).includes('machine user path'));
  assert.ok(lineRules(`// 8.3 短名（C:/Users/${SN}/…）`).includes('account short name'));
});

test('bare account-id short names of every real 8.3 shape are caught (1+5, 2+4, 3+3, two-digit suffix)', () => {
  for (const s of SHORTS) assert.deepEqual(lineRules(`// Windows 短文件名（如 ${s}）要认成同一个`), ['account short name'], s);
});

test('letters-only short name of a real user folder is caught; only the named placeholders pass', () => {
  assert.ok(lineRules(`// C:/Users/${NAME_SN}/AppData`).includes('machine user path'));
  assert.ok(lineRules('// ' + win('C:', 'Users', NAME_SN, 'AppData')).includes('machine user path'));
  assert.equal(hasUserPath(Buffer.from(win('C:', 'Users', NAME_SN, 'AppData'), 'utf8')), true);
});

test('lower-case user path is caught by the line rule too', () => {
  assert.ok(lineRules('// c:/' + 'users/someone/appdata').includes('machine user path'));
});

test('a 7-char git short SHA with a parent suffix is not mistaken for a short name', () => {
  assert.deepEqual(lineRules('// git diff ab' + '12345~1..ab12345'), []);
  assert.deepEqual(lineRules('// a' + '123456~1'), []);
});

test('generic placeholders stay allowed', () => {
  for (const line of [
    '// 8.3 短名（C:/Users/ABCDEF~1/…，TEMP 常是这种）',
    '// ' + win('C:', 'Users', 'ABCDEF~1', '...'),
    '// ' + win('C:', 'Users', 'USERNA~1', 'AppData'),
    '// Windows 短文件名（如 ABCDEF~1）',
    '// ' + win('C:', 'Users', 'you', 'AppData'),
    '// C:/PROGRA~1/nodejs',
    '// 长名 ' + win('C:', 'Users', 'abcdefghij') + ' 不以分隔符结尾',
  ]) assert.deepEqual(lineRules(line), [], line);
});

test('real-looking long user folder is still caught', () => {
  assert.ok(lineRules('// ' + win('C:', 'Users', 'someone', 'Desktop')).includes('machine user path'));
});

test('binary scan recognizes a ~ short-name user path in UTF-8 and UTF-16', () => {
  const p = win('C:', 'Users', SN, 'AppData');
  assert.equal(hasUserPath(Buffer.from('xx' + p + 'yy', 'utf8')), true);
  assert.equal(hasUserPath(Buffer.from(p, 'utf16le')), true);
  assert.equal(hasUserPath(Buffer.from(win('C:', 'Users', 'ABCDEF~1', 'AppData'), 'utf8')), false);
});
