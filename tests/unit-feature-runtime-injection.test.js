'use strict';
// 审查⑦：「运行时没注入 = 旧路径」。接口化功能只认主进程显式注入的运行时，模块自己不 require core/feature-runtime；
// 这样单测、隔离实例和没接线的调用方一律走原来的路径，新模块存在也不会悄悄改走接口。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');

const FILES = ['core/company-assistant/service.js', 'core/company-assistant/meeting.js', 'core/help-ask/engine.js', 'main/ask-aside/service.js',
  'core/avatar/fleet.js', 'core/company-assistant/toolloop-job.js'];

test('接口化功能模块不自行加载运行时', () => {
  for (const f of FILES) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert.doesNotMatch(src, /require\(\s*['"][./]*(?:core\/)?feature-runtime(?:\/[a-z-]+)?['"]\s*\)/, f);
  }
});

test('主进程显式注入：答疑、会中插问、公司助理（含会议理解与工具循环）、分身', () => {
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /createHelpAskService\(\{[^}]*runtime:/);
  assert.match(main, /createAskAsideService\(\{[\s\S]{0,200}featureRuntime:/);
  // 公司助理、分身两处必有；团队关注那处只在成员版里（公开版生成时整段去掉），不计入下限。
  assert.equal((main.match(/getFeatureRuntime: \(\) =>/g) || []).length >= 2, true);
});

test('答疑引擎没传运行时：不走接口，直接用原来的单次问答', async () => {
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'help-noinject-'));
  try {
    let spawned = 0;
    const engine = require('../core/help-ask/engine').createHelpAskEngine({ dataDir: dir, edition: 'member', env: {}, getConfig: () => ({}), findCommand: () => 'x',
      runOnce: async () => { spawned++; return { code: 1 }; } });
    await engine.ask({ question: 'Hub 日志在哪' }).catch(() => {});
    assert.ok(spawned >= 1, '走了原路径');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
