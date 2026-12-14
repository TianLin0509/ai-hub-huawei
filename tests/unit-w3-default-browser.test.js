'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { detectDefaultBrowser, browserFromProgId, parseRegOutput } = require('../core/w3-login/default-browser');

test('默认浏览器：ProgId 映射只认常见几种，其余给空', () => {
  assert.equal(browserFromProgId('ChromeHTML'), 'chrome');
  assert.equal(browserFromProgId('ChromeHTML.ABCDEF'), 'chrome');
  assert.equal(browserFromProgId('MSEdgeHTM'), 'edge');
  assert.equal(browserFromProgId('FirefoxURL-308046B0AF4A39CB'), 'firefox');
  assert.equal(browserFromProgId('360SE6HTML'), '');
  assert.equal(browserFromProgId(''), '');
});

test('默认浏览器：解析 reg query 输出', () => {
  const out = '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice\r\n    ProgId    REG_SZ    ChromeHTML\r\n\r\n';
  assert.equal(parseRegOutput(out), 'ChromeHTML');
  assert.equal(parseRegOutput('错误: 系统找不到指定的注册表项或值。'), '');
});

test('默认浏览器 r1 P1-1：查的是 http 关联（登录回调是 http://），不是 https', async () => {
  let args = null;
  const fake = async () => '    ProgId    REG_SZ    ChromeHTML\r\n';
  // 通过注入 run 拿不到参数，直接核对模块里用的注册表键
  const src = require('fs').readFileSync(require.resolve('../core/w3-login/default-browser'), 'utf8');
  args = /UrlAssociations\\\\(https?)\\\\UserChoice/.exec(src);
  assert.ok(args, '找到注册表键');
  assert.equal(args[1], 'http');
  assert.equal(await detectDefaultBrowser({ platform: 'win32', run: fake }), 'chrome');
});

test('默认浏览器：非 Windows 直接给空；命令失败给空', async () => {
  assert.equal(await detectDefaultBrowser({ platform: 'linux', run: () => { throw new Error('不该调用'); } }), '');
  assert.equal(await detectDefaultBrowser({ platform: 'win32', run: async () => { throw new Error('boom'); } }), '');
  assert.equal(await detectDefaultBrowser({ platform: 'win32', run: async () => '    ProgId    REG_SZ    MSEdgeHTM\r\n' }), 'edge');
});
