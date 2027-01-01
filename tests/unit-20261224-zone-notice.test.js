'use strict';
// #4781：没区域时点图标、装完自动开、点创建，都在启动窗口的状态行一直写着「没识别出区域」和下一步，按钮直接停在区域下拉框。
// 接线检查；真界面见 tests/e2e-20261224-zone-notice-cdp.js。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const f1 = read('renderer/launch-f1.js');
const fn = (head, end = '\n  }\n') => { const at = f1.indexOf(head); assert.ok(at > 0, head); return f1.slice(at, f1.indexOf(end, at)); };
test('缺区域：快速启动留在启动窗口，不跳连接管理，也不只留 6 秒的提示', () => {
  const body = fn('async function quickStart(');
  assert.match(body, /if \(result\.needZone\) \{ if \(state\.view === 'conn'\) showView\('start'\); schedulePaint\(\); return null; \}/);
  assert.ok(body.indexOf('result.needZone') < body.indexOf('if (result.needConn)'));
});
test('缺区域只有一支，排在「免费模型领取失败」和笼统的「当前不可用」前面，把下一步说全', () => {
  const body = fn('function paintStatus(');
  const zone = body.indexOf('} else if (snap.modelNeedsZone'), claim = body.indexOf("} else if (claim?.phase === 'bad'"), generic = body.indexOf("['needs', 'error'].includes(snap.modelState)");
  assert.ok(zone > 0 && zone < claim && claim < generic); assert.equal(body.split('} else if (snap.modelNeedsZone').length, 2, '不留两套分支'); assert.equal(body.split('data-f1-act="zone"').length, 2);
  const text = body.slice(zone, claim);
  assert.match(text, /改用部门 Key 或免费模型/); assert.match(text, /部门 Key。免费模型也没领到/, '免费模型自动领取也失败时，仍先说区域和下一步');
});
test('选的是部门 Key、那个模型不在清单里、公司通道缺区域：不报缺区域；选的是公司模型才报', () => {
  const wc = read('renderer/workspace-controller.js'), at = wc.indexOf('  function selectedModelView('), cards = require('../renderer/launch-model-cards');
  const src = wc.slice(at, wc.indexOf('\n  }\n', at) + 4), status = { state: 'not-ready', code: 'ZONE_UNKNOWN', message: '还没识别出区域' };
  const provider = { claude: { backend: 'proxy', upstream: 'company', companyModels: [{ id: 'glm' }], gatewayModels: [{ id: 'gw-a' }] } };
  const view = (pick, p = provider) => new Function('companyApiKind', 'companyProvider', 'modelCards', 'companyProxyStatus', 'selectedKind', 'companyPick', 'require', src + '\nreturn selectedModelView;')(
    () => true, p, cards, status, 'claude', { claude: pick }, () => ({ detectedInstalled: () => true }))();
  assert.match(wc, /modelNeedsZone: model\.text === modelCards\.ZONE_NEEDED,/);
  const needs = v => v.text === cards.ZONE_NEEDED;
  assert.equal(needs(view({ source: 'gateway', model: '已下架' })), false, '部门 Key');
  assert.equal(needs(view({ source: 'gateway', gatewayId: 'src_x', model: '已下架' }, { claude: { ...provider.claude, gatewayModels: [] } })), false, '另加的自有 API，且只剩公司模型的卡');
  assert.equal(needs(view({ source: 'gateway', model: 'gw-a' })), false);
  assert.equal(needs(view({ source: 'company', model: '已下架' })), true, '公司模型不在清单里也认得出');
  assert.equal(needs(view({ source: 'company', model: 'glm' })), true);
});
test('「去选所在区域」打开公司模型那一页并停在区域下拉框', async () => {
  let opened = null, focused = 0, asked = 0;
  const select = { scrollIntoView() {}, focus() { focused += 1; } };
  const openZone = new Function('window', 'document', 'wc', fn('async function openZone()') + '\n  }\nreturn openZone;')(
    { __companyApiOpen: async (...a) => { opened = a; } }, { querySelector: s => { assert.equal(s, '[data-proxy-zone-select]'); asked += 1; return asked > 2 ? select : null; } }, () => ({ launchSnapshot: () => ({ kind: 'deepseek-acp' }) }));
  await openZone();
  assert.deepEqual(opened, ['deepseek-acp', undefined, { mode: 'proxy' }]); assert.equal(focused, 1, '页面晚一点画出来也要等到');
  assert.match(f1, /if \(a === 'zone'\) \{ closePops\(\); void openZone\(\); return; \}/);
});
