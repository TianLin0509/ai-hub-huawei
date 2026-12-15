'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { structuredPrimaryForm } = require('../main/ipc/config-handlers');
const registry = require('../core/channel/registry');

test('主进程给出每家的启动结论：开关开但还没放开（验收中）的家不显示结构化', () => {
  const form = structuredPrimaryForm({ structuredPrimaryByKind: { claude: true, codeagent: true, dsh: false, codex: false } });
  assert.deepEqual(Object.keys(form.structuredLaunchReady).sort(), ['claude', 'codeagent', 'codex', 'dsh', 'glm', 'kimi', 'opencode', 'pi', 'qwen']);  // glm：公司版 ZCode（开关开时）
  for (const family of ['claude', 'codeagent', 'dsh', 'codex']) {
    if (registry.STRUCTURED_AVAILABLE[family] !== true) assert.equal(form.structuredLaunchReady[family], false, family);
  }
  assert.equal(form.structuredLaunchReady.dsh, false, '开关关着');
});

test('启动中心按主进程结论显示只读行，不只看开关', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/workspace-controller.js'), 'utf8');
  assert.match(src, /structuredSwitches\[structuredFamily\] === true && structuredLaunchReady\[structuredFamily\] === true/);
});
