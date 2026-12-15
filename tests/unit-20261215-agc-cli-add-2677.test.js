'use strict';
// #2677：技能广场「官方命令行」（wiki-cli 等）一键安装报「agcpm.json文件不存在」。
// 原因：用了 `agentcenter install <包> -t cli`，它是按项目清单 agcpm.json 装依赖的；市场单装应走 `cli add <id>`（extension 同理走 `extension add`）。
// 实测 agentcenter 1.3.6：install 带不带 -g 都报 agcpm.json 不存在；cli add 能装上，但下载 + npm 全局安装超过 4 分钟。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const scenes = require('../core/skill-plaza/scenes');
const { AgcInstaller } = require('../core/skill-plaza/agentcenter-cloud');

test('官方命令行走 cli add，扩展走 extension add，都不再用按清单安装的 install', () => {
  assert.deepEqual(scenes.buildAgcArgs({ kind: 'cli', id: 'wiki-cli', client: 'claudecode' }), ['cli', 'add', 'wiki-cli']);
  assert.deepEqual(scenes.buildAgcArgs({ kind: 'extension', id: 'weq-aidk', client: 'codeAgent' }), ['extension', 'add', 'weq-aidk', '--client', 'codeAgent', '-g', '-f']);
  // 技能、连接器不变
  assert.deepEqual(scenes.buildAgcArgs({ kind: 'skill', id: 'mr-reviewer', client: 'claudecode' }), ['skill', 'add', 'mr-reviewer', '--client', 'claudecode', '-g', '-f']);
});

test('Claude 和 CodeAgent 都在时，命令行工具只装一次、给足时限，两边都算装上', async () => {
  const calls = [];
  const a = new AgcInstaller({ env: {}, findAgc: () => 'agentcenter.cmd', nodeDir: () => '', run: async (command, args, req) => { calls.push({ args, timeoutMs: req.timeoutMs }); return { code: 0, out: '', err: '' }; } });
  const r = await a.install({ kind: 'cli', id: 'wiki-cli', targets: [{ id: 'claude', present: true }, { id: 'codeagent', present: true }] });
  assert.equal(calls.length, 1, JSON.stringify(calls));
  assert.ok(calls[0].timeoutMs >= 600000, `时限 ${calls[0].timeoutMs}`);
  assert.equal(r.ok, true);
  assert.equal(r.installed.length, 2);
});
