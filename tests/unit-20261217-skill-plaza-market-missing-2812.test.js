'use strict';
// #2812：装了 CodeAgent 但还没同步过 AI 市场（aimarket 目录不存在）是正常状态，
// 技能页不该在页首常驻红字「AgentCenter 的技能这次没读到」；改为在「CodeAgent 市场」来源旁就地给灰色说明。
// 清单真的读坏（JSON 损坏、读权限）仍按失败报红。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodeAgentMarket } = require('../core/codeagent-market');
const { SkillPlazaService } = require('../core/skill-plaza/service');
const { sourceNotices, sourceHint } = require('../renderer/skill-plaza-page');

function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'spz-2812-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home'), configDir = path.join(home, '.cac');
  fs.mkdirSync(configDir, { recursive: true });
  const market = new CodeAgentMarket({ available: () => true, config: () => ({ configDir }), catalog: async () => ({ rows: [] }) });
  const service = new SkillPlazaService({ dataDir: path.join(base, 'data'), homeDir: home, market, catalog: async () => ({ rows: [] }),
    findInstall: () => '', locateInstall: async () => ({ file: '' }), log: () => {} });
  return { configDir, service };
}

test('没同步过 AI 市场：页首不出红行，来源旁给去哪弄的说明', async t => {
  const { service } = setup(t);
  const list = await service.list(true);
  const ac = list.sources.agentcenter;
  assert.equal(ac.error, undefined, '没同步过市场不算读取失败');
  assert.equal(ac.count, 0);
  assert.ok(!sourceNotices(list.sources).some(n => n.key === 'agentcenter' && n.bad), '页首不出 AgentCenter 红行');
  assert.match(sourceHint('agentcenter', list.sources) || '', /\/plugin/, '来源为空时就地说明去 CodeAgent 运行 /plugin');
});

test('市场清单损坏：仍按失败报红', async t => {
  const { configDir, service } = setup(t);
  const file = path.join(configDir, 'plugins', 'marketplaces', 'aimarket', 'marketplace.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{broken');
  const list = await service.list(true);
  assert.ok(list.sources.agentcenter.error);
  assert.ok(sourceNotices(list.sources).some(n => n.key === 'agentcenter' && n.bad));
});

test('市场目录在但清单缺：不当成没同步，仍按失败报红', async t => {
  const { configDir, service } = setup(t);
  fs.mkdirSync(path.join(configDir, 'plugins', 'marketplaces', 'aimarket'), { recursive: true });
  const list = await service.list(true);
  assert.ok(list.sources.agentcenter.error, '目录在、清单缺是异常');
  assert.ok(sourceNotices(list.sources).some(n => n.key === 'agentcenter' && n.bad));
});

test('市场位置被同名普通文件占了：仍按失败报红', async t => {
  const { configDir, service } = setup(t);
  const p = path.join(configDir, 'plugins', 'marketplaces', 'aimarket');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'x');
  const list = await service.list(true);
  assert.ok(list.sources.agentcenter.error);
});
