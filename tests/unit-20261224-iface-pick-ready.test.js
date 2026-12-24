'use strict';
// 内源 398：第三格选的模型「还能不能用」按真实的来源配置和模型清单判断（不替换判断函数）。
// 停用来源、取消勾选模型、公司模型下架后，界面提示、「实际」和真正发出的请求要是同一个结论。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const routes = require('../core/codeagent-assistant-route'), rt = require('../core/feature-runtime'), sources = require('../core/api-sources'), gw = require('../core/api-gateway');
const catalog = require('../core/company-proxy/model-catalog.cjs'), choice = require('../core/feature-agent-choice');
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iface-ready-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  gw.writeRaw(dir, { encryptedKey: 'x', baseURL: 'http://127.0.0.1:9/v1', models: ['gw-a', 'gw-b'], model: 'gw-a' });
  sources.writeRawOf(dir, 'src_mine', { encryptedKey: 'y', label: '组里的', baseURL: 'http://127.0.0.1:9/v1', models: ['gw-a', 'gw-b'], model: 'gw-a' }, { create: true });
  rt.configure({ dataDir: () => dir, detect: () => ({ company: true, gateway: true }) });
  return { dir, plan: () => { const p = rt.resolveRuntime('forum', { dataDir: dir }); return [p.source, p.model, p.gatewayId || '']; } };
}
const company = ids => ({ schema: 1, accounts: { personal: { models: ids.map(id => ({ id, label: id })) } } });

test('另加的来源停用后不再发给它，重新启用就恢复', t => {
  const { dir, plan } = setup(t);
  routes.setFeatureInterface(dir, 'forum', { source: 'gateway', model: 'gw-b', gatewayId: 'src_mine' }); assert.deepEqual(plan(), ['gateway', 'gw-b', 'src_mine']);
  sources.update(dir, 'src_mine', { enabled: false }); assert.deepEqual(plan(), ['company', '', '']);
  sources.update(dir, 'src_mine', { enabled: true }); assert.deepEqual(plan(), ['gateway', 'gw-b', 'src_mine']);
});
test('部门 key 停用、或取消勾选那个模型后按默认的走；手填测通的模型一直算能用', t => {
  const { dir, plan } = setup(t);
  routes.setFeatureInterface(dir, 'forum', { source: 'gateway', model: 'gw-b' }); assert.deepEqual(plan(), ['gateway', 'gw-b', '']);
  gw.setEnabledModels(dir, ['gw-a']); assert.deepEqual(plan(), ['company', '', '']);
  gw.setEnabledModels(dir, ['gw-a', 'gw-b']); gw.writeRaw(dir, { ...gw.readRaw(dir), enabled: false }); assert.deepEqual(plan(), ['company', '', '']);
  gw.writeRaw(dir, { ...gw.readRaw(dir), enabled: true, customModels: ['mine-x'] }); routes.setFeatureInterface(dir, 'forum', { source: 'gateway', model: 'mine-x' }); assert.deepEqual(plan(), ['gateway', 'mine-x', '']);
});
test('公司模型下架、清单里有新版时：不悄悄换成新版还写旧名，提示重选并按默认的走', t => {
  const { dir, plan } = setup(t);
  catalog.writeCache(dir, company(['GLM-5.2-WX', 'deepseek-v4.1-flash-1017']));
  routes.setFeatureInterface(dir, 'forum', { source: 'company', model: 'glm-5.2-wx' }); assert.deepEqual(plan(), ['company', 'glm-5.2-wx', ''], '大小写不同也认');
  for (const [old, next] of [['GLM-5.2-WX', 'GLM-5.3'], ['deepseek-v4.1-flash-1017', 'deepseek-v4.1-pro']]) {
    routes.setFeatureInterface(dir, 'forum', { source: 'company', model: old }); catalog.writeCache(dir, company([next])); assert.deepEqual(plan(), ['company', '', ''], old);
    const backends = [{ kind: 'codeagent', label: 'CodeAgent', available: true, models: [] }, { kind: 'claude', label: 'Claude Code', harness: true, available: true, models: [{ source: 'company', id: next, label: `公司 · ${next}` }] }];
    const f = choice.state(dir, { backends }).features.find(x => x.id === 'forum'); assert.match(f.warning, /现在用不了/); assert.doesNotMatch(f.routeText, new RegExp(old.replace(/\./g, '\\.')));
  }
});
