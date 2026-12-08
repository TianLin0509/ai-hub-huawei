'use strict';
// Issue #117（2026-12-08 用户回帖）：CodeAgent settings.json 里自配了与账号模型同名的模型（如 GLM-5.3-flash），
// 进会话后的切换菜单能选到，新建会话的模型下拉里却没有。会话内菜单按「模型名＋供应商」去重；
// 新建面板经 core/model-options.js setRuntimeModelOptions 存清单时只按模型名去重，自配那条线路被先到的同名项吞掉。
// 全部用临时目录和假清单，不启动 CLI。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const pool = require('../core/codeagent-pool');
const models = require('../core/codeagent-models');
const probe = require('../core/codeagent-model-probe');
const serve = require('../core/codeagent-serve');
const modelOptions = require('../core/model-options');
const modelChoice = require('../core/codeagent-model-choice');

function rig(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-117-'));
  t.after(() => { fs.rmSync(dataDir, { recursive: true, force: true }); modelOptions.clearRuntimeModelOptions('codeagent'); });
  const configDir = path.join(dataDir, 'personal'); fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ enterprise: { providers: {
    myglm: { apiBaseUrl: 'https://glm.example/v1', apiKey: 'fixture-not-a-key', mainModel: 'GLM-5.3-flash' },
  } } }));
  const parsed = serve.parseProviders({ providers: [
    { id: 'w3', status: 'available', models: { 'GLM-5.3-Auto': { id: 'GLM-5.3-Auto' }, 'GLM-5.3-flash': { id: 'GLM-5.3-flash' } } },
  ] });
  probe.writeProbed(pool.personalModelsFile(dataDir), { models: ['GLM-5.3-Auto', 'GLM-5.3-flash'], source: 'serve', details: parsed.models, skipped: parsed.skipped });
  return { dataDir, configDir };
}

test('#117 同名自配模型（名同、供应商不同）进新建面板的清单，和会话内菜单口径一致', t => {
  const { dataDir, configDir } = rig(t);
  const ui = models.modelOptions(dataDir, { configDir, includeUnavailable: true });
  const flash = ui.filter(o => o.id.toLowerCase() === 'glm-5.3-flash');
  assert.equal(flash.length, 2, '会话内菜单口径：账号自带的一条 + 自配供应商 myglm 的一条');
  assert.ok(flash.some(o => o.provider === 'myglm'));
  // 新建面板：workspace-controller 把主进程清单存进 setRuntimeModelOptions，再按 modelOptionsFor 画下拉。
  const stored = modelOptions.setRuntimeModelOptions('codeagent', ui.filter(o => !o.unavailable));
  const storedFlash = stored.filter(o => o.id.toLowerCase() === 'glm-5.3-flash');
  assert.equal(storedFlash.length, 2, '新建面板也要两条都在');
  assert.ok(storedFlash.some(o => o.provider === 'myglm'), '自配线路不被同名项吞掉');
  // 两条选项的值不同（带供应商），选中自配那条不会落到账号自带的那条。
  assert.notEqual(modelChoice.choiceValue(storedFlash[0]), modelChoice.choiceValue(storedFlash[1]));
  // 名字、供应商都相同的才算重复。
  const again = modelOptions.setRuntimeModelOptions('codeagent', [...stored, { ...storedFlash[1] }, { id: 'glm-5.3-FLASH', provider: storedFlash[1].provider }]);
  assert.equal(again.length, stored.length);
});
