'use strict';
// 没装 CodeAgent 时读模型清单的报错（2026-12-06 压测发现：会议页「更多」里写「CodeAgent serve 启动后退出了（退出码 1）」，
// 让人以为装坏了）。读失败时先看 CodeAgent 在不在，不在就直说没装、去哪装。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('读模型清单失败且找不到 CodeAgent：原因改为「没找到 CodeAgent」并指到连接与安装', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'session-handlers.js'), 'utf8');
  const start = src.indexOf('function probeCodeAgentAccount(id)');
  assert.ok(start > 0);
  const body = src.slice(start, src.indexOf('const tracked = Promise.resolve().then(run)', start));
  assert.match(body, /findCommand\('codeagent'/);
  assert.match(body, /if \(\/启动后退出了\|启动 CodeAgent serve 失败\|ENOENT\|不是内部或外部命令\|not recognized\/i\.test\(error\.message\)\) try \{/, '只对「程序没起来」类失败改说法');
  assert.match(body, /failure = new Error\('这台电脑上没找到 CodeAgent，先到 Token 页「部门 API」安装'\)/);
  assert.match(body, /codeagentProbeFailures\.set\(id, [^\n]*failure\.message/);
  assert.match(body, /throw failure;/);
});
