'use strict';
// #2668：官方市场安装失败提示只截报错末两行。agentcenter（Node 程序）崩溃时末两行固定是「}」和「Node.js v24.x」，
// 用户只看到「}；Node.js v24.18.1」，真正原因（Error: ... / code）在前面被丢掉。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AgcInstaller } = require('../core/skill-plaza/agentcenter-cloud');

const NODE_CRASH = "node:internal/process/promises:394\n    triggerUncaughtException(err, true);\n    ^\n\nError: connect ECONNREFUSED 10.0.0.1:443\n    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1637:16) {\n  errno: -4078,\n  code: 'ECONNREFUSED',\n  syscall: 'connect',\n  address: '10.0.0.1',\n  port: 443\n}\n\nNode.js v24.18.1\n";

async function reasonFor(err, out = '') {
  const a = new AgcInstaller({ env: {}, findAgc: () => 'agentcenter', nodeDir: () => '', run: async () => ({ code: 1, out, err }) });
  const r = await a.install({ kind: 'skill', id: 'x', targets: [{ id: 'claude', present: true }] });
  assert.equal(r.ok, false);
  return r.skipped[0].reason;
}

test('Node 崩溃时提示真正的错误行，不再只剩「}；Node.js v24.x」', async () => {
  const reason = await reasonFor(NODE_CRASH);
  assert.notEqual(reason, '}；Node.js v24.18.1');
  assert.match(reason, /ECONNREFUSED/);
  assert.doesNotMatch(reason, /Node\.js v24|^}|\bat\s+TCP/);
  assert.doesNotMatch(reason, /10\.0\.0\.1/, '不贴源地址');
  assert.ok(reason.length <= 200);
});

test('报错里的用户目录和源地址不贴到界面', async () => {
  const reason = await reasonFor("Error: ENOENT: no such file or directory, open 'C:\\Users\\example-user\\.agentcenter\\cfg.json'\n    at Object.openSync (node:fs:573:3)\n}\n\nNode.js v24.18.1\n");
  assert.match(reason, /ENOENT/);
  assert.doesNotMatch(reason, /example-user|C:\\Users/);
  const r2 = await reasonFor('下载失败：https://mirrors.example.com/npm/pkg.tgz 返回 500\n');
  assert.match(r2, /下载失败/);
  assert.doesNotMatch(r2, /mirrors\.example\.com/);
});

test('普通两行报错保持原样', async () => {
  assert.equal(await reasonFor('skill not found\nplease check id\n'), 'skill not found；please check id');
  // 审查 r1：第一行带 Error 时也照旧保留末两行原顺序，不丢第二行的操作建议
  assert.equal(await reasonFor('Error: skill not found\nplease check id\n'), 'Error: skill not found；please check id');
  assert.equal(await reasonFor('starting\nError: skill not found\nplease check id\n'), 'Error: skill not found；please check id');
});

test('审查 r1：Node 崩溃里的主机名、带空格的用户目录都不贴到界面', async () => {
  const host = await reasonFor("Error: getaddrinfo ENOTFOUND registry.example.test\n    at GetAddrInfoReqWrap.onlookup (node:dns:120:26) {\n  code: 'ENOTFOUND',\n  hostname: 'registry.example.test'\n}\n\nNode.js v24.18.1\n");
  assert.match(host, /ENOTFOUND/);
  assert.doesNotMatch(host, /registry|example\.test/);
  const host2 = await reasonFor("Error: getaddrinfo ENOTFOUND gw\n    at x (node:dns:1:1)\n}\n\nNode.js v24.18.1\n");
  assert.doesNotMatch(host2, /ENOTFOUND gw\b/, '单段主机名也不显示');
  const quoted = await reasonFor("Error: EPERM: operation not permitted, open 'C:\\Users\\John Smith\\.agentcenter\\cfg.json'\n    at Object.openSync (node:fs:573:3)\n}\n\nNode.js v24.18.1\n");
  assert.match(quoted, /EPERM/);
  assert.doesNotMatch(quoted, /John|Smith|agentcenter|cfg\.json/);
  const bare = await reasonFor('Error: cannot write C:\\Users\\John Smith\\AppData\\x.json\n}\nNode.js v24.18.1\n');
  assert.doesNotMatch(bare, /John|Smith|AppData/);
  const posix = await reasonFor("Error: EACCES: permission denied, mkdir '/home/john smith/.cache/agc'\n}\nNode.js v24.18.1\n");
  assert.doesNotMatch(posix, /john|smith|\.cache/);
});

test('审查 r2：undici 崩溃里的内部源码行不抢报错行名额；EAI_AGAIN 主机名、Program Files 路径也遮', async () => {
  const undici = await reasonFor("node:internal/deps/undici/undici:13510\n      Error.captureStackTrace(err);\n      ^\n\nTypeError: fetch failed\n    at node:internal/deps/undici/undici:13510:13\n    at async main (file:///x.mjs:1:1) {\n  [cause]: Error: self-signed certificate in certificate chain\n      at TLSSocket.onConnectSecure (node:_tls_wrap:1677:34) {\n    code: 'SELF_SIGNED_CERT_IN_CHAIN'\n  }\n}\n\nNode.js v24.18.1\n");
  assert.doesNotMatch(undici, /captureStackTrace/);
  assert.match(undici, /fetch failed/);
  assert.match(undici, /self-signed certificate/);
  for (const host of ['mirrors.tools.example.test', 'gw']) {
    const r = await reasonFor(`Error: getaddrinfo EAI_AGAIN ${host}\n    at x (node:dns:1:1) {\n  code: 'EAI_AGAIN'\n}\n\nNode.js v24.18.1\n`);
    assert.match(r, /EAI_AGAIN/);
    assert.ok(!r.includes(`EAI_AGAIN ${host}`), r);
  }
  const pf = await reasonFor("Error: EPERM: operation not permitted, open 'C:\\Users\\Li Ming\\.agentcenter\\cfg.json'\n    at x (node:fs:1:1)\n}\nNode.js v24.18.1\n");
  assert.doesNotMatch(pf, /Li|Ming|agentcenter/);
  assert.doesNotMatch(await reasonFor('Error: spawn C:\\Program Files\\nodejs\\node.exe ENOENT\n}\nNode.js v24.18.1\n'), /Program|nodejs/);
});

test('审查 r3：逐行去敏后再拼接，行尾地址不吞掉下一行的建议', async () => {
  assert.equal(await reasonFor('Error: fetch https://registry.example.test\n请检查网络连接\n'), 'Error: fetch <地址>；请检查网络连接');
  assert.equal(await reasonFor("Error: open 'C:\\Users\\x y\\a.json\n请检查权限\n"), "Error: open '<路径>；请检查权限");
  assert.equal(await reasonFor('Error: fetch https://registry.example.test\nError: 请检查网络连接\n}\nNode.js v24.18.1\n'), 'Error: fetch <地址>；Error: 请检查网络连接');
});
