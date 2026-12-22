'use strict';
// 2026-12-21：技能卡上的适用 Agent 从「CA / CC / D / CX」字母换成各家真实图标（悬停显示「可用于 全名」）；
// 需要转换格式的员工助手技能不再「预览改写」：点导入就在后台自动转换，不弹预览、不要勾选确认。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { toolBadge, cardAction } = require('../renderer/skill-plaza-page');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('卡片的适用 Agent 画真实图标：CodeAgent 新「A」、Claude Code、DSH（DeepSeek 图标）、Codex；悬停写全名；没有字母', () => {
  const html = ['codeagent', 'claude', 'dsh', 'agents'].map(k => toolBadge(k)).join('');
  for (const [logo, name] of [['codeagent', 'CodeAgent'], ['claude', 'Claude Code'], ['deepseek', 'DSH'], ['codex', 'Codex / pi']]) {
    assert.match(html, new RegExp(`class="spz-tool ai-logo logo-${logo}"[^>]*title="可用于 ${name.replace('/', '\\/')}"`), name);
  }
  assert.doesNotMatch(html, />(CA|CC|D|CX)</, '不再画字母');
  const off = toolBadge('dsh', false);
  assert.match(off, /logo-deepseek off/);
  assert.match(off, /title="可用于 DSH（本机还没装好：请先在启动中心安装或修复 DSH，再重新扫描）"/);
  for (const logo of ['codeagent', 'claude', 'deepseek', 'codex']) assert.ok(fs.existsSync(path.join(__dirname, '..', 'renderer', 'assets', 'ai-logos', logo + '.svg')), logo);
  assert.match(read('renderer/styles/skill-plaza.css'), /\.spz-tool\.ai-logo[^{]*\{[^}]*background-size:16px 16px/);
  // 审查 P1-1：原小框规则若用 background 简写，会把 .logo-* 的背景图清掉，卡片只剩空框
  for (const m of read('renderer/styles/skill-plaza.css').matchAll(/\.spz-tool(?![\w-])[^{]*\{([^}]*)\}/g)) assert.doesNotMatch(m[1], /(^|;)\s*background\s*:/, m[0]);
});

test('不再「预览改写」：需转换的技能卡片直接「导入」，导入流程自动带上转换许可，详情里没有预览表和勾选框', () => {
  assert.deepEqual(cardAction({ use: 'fix', source: 'weclaw' }), { op: 'import', label: '导入', primary: true });
  const page = read('renderer/skill-plaza-page.js');
  assert.doesNotMatch(page, /预览改写|我知道导入后需要改写|data-spz-ack|导入前后对照|call\('preview'/);
  assert.match(page, /if \(item\.use === 'fix'\) acknowledgeRewrite = true;/);
  // 仓库里界面和服务端都不再出现「预览改写」
  for (const f of ['renderer/skill-plaza-page.js', 'core/skill-plaza/service.js', 'core/skill-plaza/ops.js']) assert.doesNotMatch(read(f), /预览改写|勾选「我知道要改写」/, f);
});

test('审查 P1-2：转换不了的员工助手专属用法照实告知——详情列出来、装好的提示里点名（不挡导入）', () => {
  const page = read('renderer/skill-plaza-page.js');
  assert.match(page, /导入后要留意/);
  assert.match(page, /员工助手专属用法，在 HUB-H 里可能用不了，详见技能目录里的迁移说明/);
  assert.doesNotMatch(page, /自动转换成 HUB-H 能用的写法/, '不再承诺正文能自动改好');
});

test('审查 P1-3/P1-4：社区 Skill 角和新人包也不再要确认——需转换的员工助手技能一键安装、算进新人包、批量装自动带转换许可', async () => {
  const { superCardAction } = require('../renderer/community-skill-corner');
  assert.deepEqual(superCardAction({ use: 'fix', source: 'weclaw' }), { op: 'install', label: '一键安装', primary: true });
  const { planNewcomerPack } = require('../core/skill-plaza/scenes');
  const plan = planNewcomerPack([{ id: 'weclaw:a', newcomer: true, use: 'fix', source: 'weclaw' }, { id: 'weclaw:b', newcomer: true, use: 'delegate', source: 'weclaw' }, { id: 'remote:c', newcomer: true, use: 'ok', source: 'remote' }]);
  assert.deepEqual(plan.toInstall, ['weclaw:a', 'remote:c'], '需转换的算能一键装（旧代码排除）');
  assert.deepEqual(plan.unavailable, [{ id: 'weclaw:b', reason: '要交员工助手执行' }]);
  const calls = [];
  const ipc = { invoke: async (ch, payload) => { calls.push([ch, payload]); return { ok: true, data: { installed: [{ target: 'claude' }], skipped: [] } }; } };
  await require('../renderer/skill-catalog').installSkill(ipc, { id: 'weclaw:a', source: 'weclaw', use: 'fix', name: 'a' }, { targets: ['claude'] });
  const imp = calls.find(([ch]) => ch === 'skill-plaza:import');
  assert.equal(imp?.[1].acknowledgeRewrite, true, '没传确认也自动带上转换许可（新人包、Skill 角走这里）');
  for (const f of ['renderer/community-square.js', 'renderer/community-skill-corner.js']) assert.doesNotMatch(read(f), /改写导入|确认导入|skillPreview/, f);
});

test('第 2 轮 P1：新人包批量装好后也点名带员工助手专属用法的技能（两个批量入口都用 packCaveat）', () => {
  const { packCaveat } = require('../renderer/community-skill-corner');
  assert.equal(packCaveat([{ use: 'ok', name: 'a' }]), '');
  assert.match(packCaveat([{ use: 'fix', deps: [{ label: 'welink-cli' }], friendlyTitle: '会议纪要' }, { use: 'ok', name: 'b' }]), /^；其中「会议纪要」用到员工助手专属用法，在 HUB-H 里可能用不了/);
  for (const f of ['renderer/skill-plaza-page.js', 'renderer/community-square.js']) assert.match(read(f), /packCaveat\(done\)/, f);
});

test('12-21 第三源（员工助手插件与 MCP）：页面并行请求 weclaw 目录，卡片只读「仅供查阅」、不画 Agent 图标、无导入；同名时可用项排前', () => {
  const page = read('renderer/skill-plaza-page.js');
  assert.match(page, /const SOURCE_LIST = \['official', 'inner', 'weclaw'\];/);
  assert.match(page, /'weclaw-tools': '员工助手插件与 MCP'/);
  const { cardAction, compatible } = require('../renderer/skill-plaza-page');
  const it = { id: 'weclaw-tools:mcp:x', source: 'weclaw-tools', kind: 'mcp', use: 'unavailable' };
  assert.equal(cardAction(it).op, 'detail');
  assert.deepEqual(compatible(it), []);
  const { channelRank } = require('../core/skill-plaza/scenes');
  if (channelRank) assert.ok(channelRank(it) < channelRank({ source: 'weclaw', use: 'ok' }), '只展示的排在可用的后面');
});

test('第 4 轮 P1：新版卡片（marketCard）也给只读卡标「仅供查阅」', () => {
  const page = read('renderer/skill-plaza-page.js');
  const body = page.slice(page.indexOf('function marketCard('), page.indexOf('function cardHtml('));
  assert.match(body, /useLabel\(it\) === '仅供查阅'/);
  assert.match(body, /footer = labels \+ viewOnly/);
  const { useLabel } = require('../renderer/skill-plaza-page');
  if (useLabel) for (const source of ['inner', 'cloud', 'weclaw-tools']) assert.equal(useLabel({ source, use: 'unavailable' }), '仅供查阅', source);
});

test('合树重档审查 P1：带作用域的员工助手插件各自成卡（@tools/pkg 与 @tools/office 不再并成一张）', () => {
  const scenes = require('../core/skill-plaza/scenes');
  assert.equal(scenes.nameKey('@tools/pkg'), '@tools/pkg');
  assert.equal(scenes.nameKey('@tools/office@1.2.0'), '@tools/office');
  assert.equal(scenes.nameKey('skill@market'), 'skill');
  const mk = name => ({ id: 'weclaw-tools:extension:' + name, name, kind: 'extension', source: 'weclaw-tools', use: 'unavailable' });
  const merged = scenes.mergeByName([mk('@tools/pkg'), mk('@tools/office')]);
  assert.equal(merged.length, 2);
});

test('合树重档审查 P1：搜索未回时点安装不锁死、新人包入口不被目录状态遮住、登录 w3 等结果再重读、首屏不等本机扫描、页脚图例用图标', () => {
  const page = read('renderer/skill-plaza-page.js');
  assert.match(page, /const remote = \(cloudSearch\?\.query === query\.trim\(\) && cloudSearch\.items\) \|\| \[\];/);
  const bar = page.slice(page.indexOf('function renderBar('));
  assert.ok(bar.indexOf("category === 'newcomer' && !q && data && planNewcomerPack") < bar.indexOf('cloud.loading && companyMarket'), '新人包分支排在目录状态之前');
  assert.match(page, /function waitW3Login\(\)/);
  assert.match(page, /void waitW3Login\(\)\.then\(/);
  assert.doesNotMatch(page, /invoke\('w3-login:login'\)\.catch\(\(\) => \{\}\)\.then\(\(\) => \{ cloudSearch = null; return loadCloud\(true\)/);
  const load = page.slice(page.indexOf('async function load('), page.indexOf('const sum = fields'));
  assert.ok(load.indexOf('void loadCloud()') < load.indexOf('await skillCatalog.fetchCatalog'), '公司版先发目录请求再等本机扫描');
  assert.doesNotMatch(page, /CA　CodeAgent/);
  assert.match(page, /toolBadge\(k\) \+ tools\[k\]\[1\]/);
});
