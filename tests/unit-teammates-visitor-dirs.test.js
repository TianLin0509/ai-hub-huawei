'use strict';
// 团队 tab v2：来访会话不论选 CodeAgent 还是 Claude Code，所有启动 / 原地重拉路径都不附加本机聊天记录与项目档案目录。
// 静态核对：session-manager 里每一处 claudeNativeAddDirs 调用都按会话用途传 hubDirs。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('每一处附加目录的调用都对来访会话关掉本机记录目录', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  const calls = [...src.matchAll(/claudeNativeAddDirs\(([^\n]*)/g)].map(m => m[1]).filter(a => !a.startsWith('requested'));
  assert.ok(calls.length >= 8, '找到 ' + calls.length + ' 处调用');
  for (const c of calls) assert.match(c, /hubDirs:|teammate-visitor/, '未按来访会话关目录：' + c.slice(0, 80));
});
