'use strict';
// 398：启动窗口写真实原因、创建失败不写「可用」；卡片菜单靠底部时不出界。
const test = require('node:test');
const assert = require('node:assert/strict');
const cards = require('../renderer/launch-model-cards');
const { placeMenu } = require('../renderer/reply-copy-menu');

test('按上次配置启动用不了：缺区域直说去选区域，没用过的不说「上次使用的」', () => {
  const reason = cards.proxyBadge({ state: 'not-ready', code: 'ZONE_UNKNOWN' }).text;
  assert.equal(reason, cards.ZONE_NEEDED);
  assert.equal(cards.proxyReason({ state: 'not-ready', code: 'ZONE_UNKNOWN' }), reason, '没有选中的模型卡时也认得出缺区域');
  assert.equal(cards.proxyReason({ state: 'running' }), ''); assert.equal(cards.proxyReason(null), '');
  assert.equal(cards.proxyReason({ state: 'stopped', code: 'ZONE_UNKNOWN' }), '', '停掉以后还带着的旧错误码不算');
  const fresh = cards.unavailableNote({ name: 'GLM', reason, neverUsed: true });
  assert.match(fresh, /区域/); assert.doesNotMatch(fresh, /上次使用的|连接管理/);
  assert.match(cards.unavailableNote({ name: 'GLM', reason }), /^上次使用的「GLM」.*选好区域/);
  assert.equal(cards.unavailableNote({ name: 'GLM', reason: '公司上游信息不全' }), '上次使用的「GLM」当前不可用（公司上游信息不全），且没有其他可用模型，请在连接管理中检查');
  assert.equal(cards.unavailableNote({ name: 'GLM', reason, alt: 'Qwen' }), `上次使用的「GLM」当前不可用（${reason}），本次改用「Qwen」`);
});

test('公司模型卡的状态文字在 statusText：启动窗口按它取原因，缺区域时给「去选所在区域」', () => {
  const list = cards.cardsFor('claude', { backend: 'proxy', upstream: 'company', companyModels: [{ id: 'glm' }, { id: 'qwen' }] }, { state: 'not-ready', code: 'ZONE_UNKNOWN' }, null, {});
  const company = list.filter(c => c.source === 'company');
  assert.ok(company.length === 2 && company.every(c => c.statusText === cards.ZONE_NEEDED && !('text' in c)));
  const src = require('node:fs').readFileSync(require.resolve('../renderer/workspace-controller.js'), 'utf8');
  assert.match(src, /text: picked\.statusText \|\| ''/); assert.doesNotMatch(src, /picked\?\.text\b/);
});

// 会话区 100～500 高、0～400 宽；菜单按钮 20 高，弹层 174 宽
function layout({ top, height, right = 390 }) {
  const rect = (l, t, r, b) => ({ left: l, top: t, right: r, bottom: b, width: r - l, height: b - t });
  const pop = { style: {}, getBoundingClientRect: () => rect(right - 174, top + 23, right, top + 23 + height) };
  const body = {}, area = { parentElement: body, getBoundingClientRect: () => rect(0, 100, 400, 500) };
  const menu = { open: true, parentElement: area, ownerDocument: { body }, querySelector: () => pop, getBoundingClientRect: () => rect(right - 30, top, right, top + 20) };
  placeMenu(menu, { innerWidth: 1000, innerHeight: 760, getComputedStyle: () => ({ overflowX: 'hidden', overflowY: 'auto' }) });
  return pop.style;
}
test('卡片菜单：下面放得下照旧朝下；靠底部朝上；都放不下就滚动；左边出界往右挪', () => {
  assert.deepEqual(layout({ top: 120, height: 150 }), { top: '', bottom: '', right: '', maxHeight: '', overflowY: '' });
  const low = layout({ top: 460, height: 150 });
  assert.equal(low.top, 'auto'); assert.match(low.bottom, /100%/); assert.equal(low.maxHeight, '');
  const tall = layout({ top: 290, height: 600 });
  assert.equal(tall.overflowY, 'auto'); assert.ok(parseInt(tall.maxHeight, 10) <= 200);
  assert.equal(layout({ top: 120, height: 150, right: 100 }).right, '-80px');
});
