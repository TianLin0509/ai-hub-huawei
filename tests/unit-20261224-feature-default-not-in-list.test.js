'use strict';
// 真机两轮（12-23）测试账号的模型清单都是空的，没覆盖「清单已拉到、里面明确没有内置默认模型」；这里用真实的清单存取补上（#4782）。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const choice = require('../core/feature-agent-choice'), { recordMenu } = require('../core/codeagent-models'), BUILTIN = require('../core/model-options').DEFAULT_MODEL_BY_KIND.codeagent;
function row(t, menu) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feature-default-')), data = path.join(root, 'data'), cac = path.join(root, 'cac'); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(data); fs.mkdirSync(cac); fs.writeFileSync(path.join(cac, 'settings.json'), JSON.stringify({ model: 'deepseek-v4.1-flash-1017', provider: 'w3' })); recordMenu(data, menu, { complete: true });
  // 可用性检查认进程环境：放一个假命令，不执行。
  const cmd = path.join(root, 'codeagent.cmd'), had = process.env.AI_HUB_CODEAGENT_COMMAND; fs.writeFileSync(cmd, '@exit /b 1\r\n'); process.env.AI_HUB_CODEAGENT_COMMAND = cmd;
  t.after(() => { if (had === undefined) delete process.env.AI_HUB_CODEAGENT_COMMAND; else process.env.AI_HUB_CODEAGENT_COMMAND = had; });
  return choice.catalog(data, { env: { ...process.env, USERPROFILE: root, HOME: root, CLAUDE_HUB_HOME_DIR: root, AI_HUB_CODEAGENT_CONFIG_DIR: cac }, findCommand: k => (k === 'codeagent' ? 'codeagent' : '') }).find(x => x.kind === 'codeagent');
}
const ids = r => r.models.map(m => String(m.id || m.value || m).toLowerCase());
test('清单已拉到、里面没有内置默认：默认留空，跟账号默认走', t => {
  const r = row(t, ['GLM-5.3-CodeAgent-Auto', 'deepseek-v4.1-flash-1017']);
  assert.ok(ids(r).includes('deepseek-v4.1-flash-1017'), '清单确实读到了'); assert.ok(!ids(r).includes(BUILTIN.toLowerCase())); assert.equal(r.defaultModel, '');
});
test('清单里有内置默认：照旧用它', t => {
  const r = row(t, [BUILTIN, 'deepseek-v4.1-flash-1017']);
  assert.equal(String(r.defaultModel).toLowerCase(), BUILTIN.toLowerCase());
});
