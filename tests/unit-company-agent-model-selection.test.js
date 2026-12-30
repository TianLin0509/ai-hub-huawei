'use strict';
// A name in the launch card must still mean the same thing after the runner reloads its catalog.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const catalog = require('../core/company-proxy/model-catalog.cjs');
const proxy = require('../core/company-model-proxy');
const onlyCoding = require('../core/coding-driver').enabled() ? test : test.skip;
const flash = 'deepseek-v4.1-flash-1017';
const newer = 'deepseek-v4.1-flash-1214';
const unavailable = { code: 'MODEL_NOT_IN_CATALOG', status: 422, notSent: true };

onlyCoding('公司模型开聊与切模型：版本、变体或构建号不符时，指出当前可用选项且没有发送', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'company-agent-choice-'));
  t.after(() => fs.rmSync(dataDir, { force: true, recursive: true }));
  // 还没有目录（首次安装）不判断下架，原样往下传；有目录后当场点名的才严格核对。
  for (const name of [newer, 'deepseek-v4.1-pro', 'glm-5.3']) assert.equal(proxy.launchModel(name, { dataDir, strict: true }), name);
  catalog.writeCache(dataDir, { schema: 1, accounts: { personal: { models: catalog.BUILTIN.map(m => ({ ...m })) } } });
  for (const name of [newer, 'deepseek-v4.1-pro', 'deepseek-pro', 'glm-5.3', 'GLM-5.3-CodeAgent-Auto']) {
    assert.equal(proxy.launchModel(name, { dataDir }), /glm/i.test(name) ? 'GLM-5.2-WX' : flash, '没说是当场点名：换同家族可用的，不抛错');
    assert.throws(() => proxy.launchModel(name, { dataDir, strict: true }), e =>
      Object.entries(unavailable).every(([k, v]) => e[k] === v) && e.message.includes(name) && e.message.includes(flash));
    assert.throws(() => proxy.normalizeModel(name, dataDir), unavailable);
  }
  assert.equal(proxy.launchModel(flash.toUpperCase(), { dataDir }), flash);
  assert.equal(proxy.launchModel('DeepSeek V4.1 Flash', { dataDir }), flash);
  assert.equal(proxy.launchModel('glm-5.2', { dataDir }), 'GLM-5.2-WX');
  assert.equal(proxy.launchModel('claude-haiku-4-5', { dataDir }), proxy.companyDefaultModel(dataDir));
  assert.equal(proxy.launchModel('', { dataDir }), proxy.companyDefaultModel(dataDir));
});

test('反代刷新后的目录不应把显式型号换成同版本另一款，保留已声明的菜单别名', () => {
  const list = [{ id: flash }, { id: 'maas-glm-5-3-260814', menuId: 'GLM-5.3-CodeAgent-Auto' }];
  const choose = name => catalog.resolveModel(name, list, '', { strict: true }).id;
  assert.throws(() => choose(newer), unavailable);
  assert.throws(() => choose('deepseek-v4.1-pro'), unavailable);
  assert.throws(() => choose('GLM-5.2-WX'), unavailable);
  assert.equal(choose('GLM-5.3-CodeAgent-Auto'), list[1].id);
  assert.equal(choose('deepseek-v4.1-flash'), flash);
  assert.equal(choose('claude-haiku-4-5'), list[1].id);
  list.push({ id: newer });
  assert.equal(choose(newer), newer);
  assert.equal(catalog.resolveModel('GLM-5.2-WX', list).how, 'retired-upgrade', '其他产品原行为不变');
});

test('部门 API：仅未选模型和框架后台别名使用默认值；精确匹配忽略大小写', async () => {
  const { gatewayModel } = await import('../core/company-proxy/server.mjs');
  const g = { models: ['glm-5.3', flash], defaultModel: 'glm-5.3' };
  assert.throws(() => gatewayModel(g, newer, true), unavailable);
  assert.equal(gatewayModel(g, flash.toUpperCase(), true), flash);
  assert.equal(gatewayModel(g, 'claude-haiku-4-5', true), 'glm-5.3');
  assert.equal(gatewayModel(g, '', true), 'glm-5.3');
  assert.equal(gatewayModel(g, newer), 'glm-5.3');
  assert.equal(gatewayModel({ ...g, models: [] }, newer, true), newer);
});
