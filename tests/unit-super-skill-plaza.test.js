'use strict';
// 超级技能与办公插件广场（2026-12-09）：6 大场景归类、同名多源去重、首屏截断、云端目录回退、
// 官方命令行参数白名单与防注入、一键装齐新人包幂等、公开版隔离。夹具全部自造，不联网、不起真进程。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const scenes = require('../core/skill-plaza/scenes');
const cloudMod = require('../core/skill-plaza/agentcenter-cloud');

test('市场按需取后续页，前一页不污染下一页，连接器本地过滤可继续', async () => {
  const cloud = new cloudMod.AgentCenterCloud({ dataDir: tmp(), domain: () => 'example.com' });
  const calls = [];
  cloud.query = async plan => {
    calls.push(plan);
    const n = plan[0].body.pageNum;
    return { ok: true, results: {
      ...(n === 1 ? { skills: { total: 1, rows: [{ skillId: 'wiki-cli' }] } } : {}),
      mcps: { total: 61, rows: [{ mcpId: n === 1 ? 'drawio' : 'wiki-mcp' }] },
    } };
  };
  const first = await cloud.search({ query: 'wiki' });
  assert.equal(first.nextScope, 'mcp');
  const next = await cloud.search({ query: 'wiki', scope: first.nextScope, page: 2 });
  assert.equal(next.nextScope, '');
  assert.deepEqual(next.items.map(i => i.name), ['wiki-mcp']);
  assert.deepEqual(calls[1].map(x => [x.kind, x.body.pageNum]), [['mcp', 2]]);
  await cloud.search({ query: 'wiki', scope: 'mcp', page: 2 });
  assert.equal(calls.length, 2);
  await assert.rejects(cloud.search({ query: 'wiki', page: -1 }));
});

test('同名技能和连接器分卡，同类型跨来源合并；已装技能不冒充连接器', () => {
  const skill = { id: 'local:wiki-mcp', source: 'local', name: 'wiki-mcp', use: 'installed' };
  const mcp = scenes.curatedCloudItems({ installedNames: new Set(['skill:wiki-mcp']) }).find(x => x.name === skill.name);
  assert.equal(mcp.use, 'ok');
  const merged = scenes.mergeByName([skill, { ...skill, source: 'weclaw', id: 'weclaw:wiki-mcp' }, mcp]);
  assert.equal(merged.length, 2);
  assert.equal(merged.find(it => it.kind === 'mcp').use, 'ok');
});
const wiring = require('../core/skill-plaza/cloud-wiring');
const { SkillPlazaService } = require('../core/skill-plaza/service');
const corner = require('../renderer/community-skill-corner');

test('新人包组件失败后不对每款重复下载，其他来源继续，下一批可以再试', async () => {
  const { createPackInstaller } = require('../renderer/skill-catalog');
  let attempts = 0, ready = false;
  const install = async (item, { setupAgc }) => {
    if (item.source !== 'cloud') return { ok: true };
    if (!ready && setupAgc) {
      attempts++;
      if (attempts === 1) throw new Error('网络中断');
      ready = true;
    }
    return ready ? { ok: true } : { needAgc: true };
  };
  const cloud = { source: 'cloud' }, local = { source: 'weclaw' };
  const first = createPackInstaller(install);
  assert.equal((await first(local)).ok, true);
  await assert.rejects(first(cloud), /网络中断/);
  assert.equal((await first(local)).ok, true);
  assert.equal((await first(cloud)).ok, false);
  assert.equal(attempts, 1);
  const retry = createPackInstaller(install);
  assert.equal((await retry(cloud)).ok, true);
  assert.equal((await retry(cloud)).ok, true);
  assert.equal(attempts, 2);
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'super-plaza-'));

test('6 大用户场景：精选清单优先、关键词兜底，技术来源名不当分类', () => {
  assert.deepEqual(scenes.SCENES.map(s => s.id), ['newcomer', 'office', 'dev', 'knowledge', 'pro', 'connectors', 'installed']);
  assert.equal(scenes.classifyScene({ name: 'etravel' }), 'office');
  assert.equal(scenes.classifyScene({ name: 'mr-reviewer' }), 'dev');
  assert.equal(scenes.classifyScene({ name: 'wiki-cli' }), 'connectors');
  assert.equal(scenes.classifyScene({ name: 'wxlaas-Mcp-Server' }), 'pro');
  assert.equal(scenes.classifyScene({ name: 'x', description: '帮你查 DTS 缺陷单进展' }), 'knowledge');
  assert.equal(scenes.classifyScene({ name: 'x', description: '鸿蒙 ArkTS 代码检视' }), 'pro', '专业领域排在写代码前');
  assert.equal(scenes.classifyScene({ name: 'x', description: '自动生成单元测试' }), 'dev');
  assert.equal(scenes.classifyScene({ name: 'x', description: '差旅报销' }), 'office');
  assert.equal(scenes.classifyScene({ name: 'any', kind: 'mcp' }), 'connectors');
  // 新人必装的条目本身归到它的业务场景（新人必装是额外视图，不是唯一归属）
  assert.equal(scenes.classifyScene({ name: 'weclaw-meeting-wenote' }), 'office');
  assert.equal(scenes.classifyScene({ name: 'codehub-mr-review' }), 'dev');
});

test('精选清单：新人必装 6–8 款；下载量只用实测值，没有就不写', () => {
  const newcomer = scenes.CURATED.filter(c => c.newcomer);
  assert.ok(newcomer.length >= 6 && newcomer.length <= 8, `新人必装 ${newcomer.length} 款`);
  assert.ok(newcomer.some(c => c.name === 'agentcenter-skill-finder'));
  for (const c of scenes.CURATED) {
    assert.ok(c.title && c.line, `${c.name} 要有中文名与一句话说明`);
    if (c.dl !== undefined) assert.ok(Number.isInteger(c.dl) && c.dl > 0);
    assert.ok(scenes.validAgcId(c.name), `${c.name} 编号合法`);
  }
  const keys = scenes.CURATED.map(c => scenes.nameKey(c.name));
  assert.equal(new Set(keys).size, keys.length, '精选清单不重复');
});

test('同名多源合并为 1 张卡：优先本机可直装渠道，角标列出合并来源，已装与真实热度取最好', () => {
  const items = [
    { id: 'cloud:skill:ppt', source: 'cloud', name: 'ppt', use: 'ok', downloads: 500, cloudKind: 'skill' },
    { id: 'weclaw:ppt', source: 'weclaw', name: 'ppt', use: 'ok', description: '员工助手 PPT' },
    { id: 'agentcenter:x', source: 'agentcenter', name: 'PPT', use: 'ok' },
    { id: 'cloud:skill:mr-reviewer', source: 'cloud', name: 'mr-reviewer', use: 'ok', downloads: 147341 },
    { id: 'local:mr-reviewer', source: 'local', name: 'mr-reviewer', use: 'installed', installedIn: ['claude'] },
    // 员工助手导入后装成 weclaw-<名>，与原件同名合并
    { id: 'local:weclaw-etravel', source: 'local', name: 'weclaw-etravel', use: 'installed', installedIn: ['claude'] },
    { id: 'weclaw:etravel', source: 'weclaw', name: 'etravel', use: 'delegate' },
  ];
  const merged = scenes.mergeByName(items);
  assert.equal(merged.length, 3);
  const ppt = merged.find(x => scenes.nameKey(x.name) === 'ppt');
  assert.equal(ppt.id, 'weclaw:ppt', '员工助手可直装的排在官方市场前');
  assert.deepEqual(ppt.mergedSources, ['员工助手', 'CodeAgent 市场', '官方市场']);
  assert.equal(ppt.downloads, 500);
  assert.equal(ppt.friendlyTitle, 'PPT 速读与生成');
  assert.equal(ppt.newcomer, true);
  const mr = merged.find(x => x.name === 'mr-reviewer');
  assert.equal(mr.use, 'installed');
  assert.equal(mr.downloads, 147341, '合并后保留真实下载量');
  assert.equal(mr.cert, 'company');
  const travel = merged.find(x => /etravel/.test(x.name));
  assert.equal(travel.use, 'installed');
  assert.equal(travel.mergedIds.length, 2);
});

test('首屏防淹没：每类默认 12 张，已装的不挤推荐位，展开更多给全部；搜索跨场景', () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `cloud:skill:dev-tool-${i}`, source: 'cloud', name: `dev-tool-${i}`, description: '代码检视', use: 'ok', downloads: i * 10, scene: 'dev' }));
  many.push({ id: 'local:dev-x', source: 'local', name: 'dev-x', description: '代码', use: 'installed', scene: 'dev', downloads: 999999 });
  const merged = scenes.mergeByName(many);
  const v = scenes.sceneShowcase(merged, { scene: 'dev' });
  assert.equal(v.items.length, 12);
  assert.equal(v.total, 31);
  assert.equal(v.more, 19);
  assert.notEqual(v.items[0].id, 'local:dev-x', '已装的不占推荐位');
  assert.equal(v.items[0].name, 'dev-tool-29', '按真实热度降序');
  assert.equal(scenes.sceneShowcase(merged, { scene: 'dev', expanded: true }).items.length, 31);
  assert.equal(scenes.sceneShowcase(merged, { scene: 'installed' }).items[0].id, 'local:dev-x');
  const hit = scenes.sceneShowcase(merged, { scene: 'office', query: 'dev-tool-3' });
  assert.ok(hit.items.some(x => x.name === 'dev-tool-3'), '搜索不受当前场景限制');
  const counts = scenes.sceneCounts(merged);
  assert.equal(counts.dev, 31);
  assert.equal(counts.installed, 1);
});

test('一键装齐新人必装：已装的自动跳过、装不了的单列原因，重复点幂等', () => {
  const merged = scenes.mergeByName([
    ...scenes.curatedCloudItems(),
    { id: 'weclaw:ppt', source: 'weclaw', name: 'ppt', use: 'installed' },
    { id: 'weclaw:docx', source: 'weclaw', name: 'docx', use: 'ok' },
    { id: 'curated:weclaw-search', source: 'curated', name: 'weclaw-search', use: 'unavailable', unavailableReason: '先装员工助手' },
    { id: 'weclaw:message-summary-analysis', source: 'weclaw', name: 'message-summary-analysis', use: 'delegate' },
  ]);
  const plan = scenes.planNewcomerPack(merged);
  assert.ok(plan.toInstall.includes('cloud:skill:agentcenter-skill-finder'));
  assert.ok(plan.toInstall.includes('weclaw:docx'));
  assert.deepEqual(plan.already, ['weclaw:ppt']);
  assert.ok(plan.unavailable.some(u => u.id === 'curated:weclaw-search' && /员工助手/.test(u.reason)));
  assert.ok(plan.unavailable.some(u => u.id === 'weclaw:message-summary-analysis'));
  // 装完一轮后全变已装：再点什么都不装
  const after = merged.map(it => (plan.toInstall.includes(it.id) ? { ...it, use: 'installed' } : it));
  const again = scenes.planNewcomerPack(after);
  assert.equal(again.toInstall.length, 0);
  assert.equal(again.already.length, plan.already.length + plan.toInstall.length);
});

test('官方命令行参数：只拼白名单，编号与目标带特殊字符一律拒绝', () => {
  assert.deepEqual(scenes.buildAgcArgs({ kind: 'skill', id: 'mr-reviewer', client: 'claudecode' }), ['skill', 'add', 'mr-reviewer', '--client', 'claudecode', '-g', '-f']);
  assert.deepEqual(scenes.buildAgcArgs({ kind: 'mcp', id: 'Codehub-Mcp-Server', client: 'codeAgent' }), ['mcp', 'add', 'Codehub-Mcp-Server', '--client', 'codeAgent', '-g', '--force']);
  assert.deepEqual(scenes.buildAgcArgs({ kind: 'cli', id: 'wiki-cli', client: 'claudecode' }), ['cli', 'add', 'wiki-cli']);
  for (const id of ['a&calc', 'x;rm', '../x', 'a b', '-g', 'a|b', 'a"b', 'a`b', '%PATH%', 'x\nY', '']) {
    assert.throws(() => scenes.buildAgcArgs({ kind: 'skill', id, client: 'claudecode' }), /不允许|编号/, `拒绝 ${JSON.stringify(id)}`);
  }
  assert.throws(() => scenes.buildAgcArgs({ kind: 'skill', id: 'ok', client: 'claudecode & calc' }), /安装目标/);
  assert.throws(() => scenes.buildAgcArgs({ kind: 'exe', id: 'ok', client: 'claudecode' }), /资产类型/);
  // 启动层再挡一遍
  assert.throws(() => cloudMod.launch('C:/x/agc.cmd', ['skill', 'add', 'a&b'], { platform: 'win32', spawnImpl: () => ({}) }), /不允许/);
  const calls = [];
  cloudMod.launch('C:/npm/agentcenter.cmd', ['skill', 'add', 'mr-reviewer'], { platform: 'win32', spawnImpl: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return {}; } });
  assert.equal(calls[0].cmd, 'cmd.exe');
  assert.equal(calls[0].opts.windowsHide, true, '子进程必须隐藏窗口');
});

test('内网 npm 安装参数：域名动态拼、不改 strict-ssl；装组件时用系统证书库', async () => {
  const args = cloudMod.npmInstallArgs('example.com');
  assert.ok(args.includes('@aimarket/agentcenter'));
  assert.ok(args.some(a => a === '--registry=http://mirrors.tools.example.com/npm'));
  assert.ok(!args.some(a => /strict-ssl/.test(a)));
  assert.throws(() => cloudMod.npmInstallArgs(''), /公司域名/);
  assert.throws(() => cloudMod.npmInstallArgs('evil.com && calc'), /公司域名/);
  const runs = [];
  let agc = '';
  const inst = new cloudMod.AgcInstaller({ homeDir: tmp(), domain: () => 'example.com', findNpm: () => 'C:/node/npm.cmd', findAgc: () => agc,
    run: async (cmd, a, opts) => { runs.push({ cmd, a, env: opts.env }); agc = 'C:/npm/agentcenter.cmd'; return { code: 0, out: '', err: '' }; } });
  const r = await inst.setup();
  assert.equal(r.ok, true);
  assert.equal(runs[0].env.NODE_USE_SYSTEM_CA, '1');
  const noNpm = new cloudMod.AgcInstaller({ homeDir: tmp(), domain: () => 'example.com', findNpm: () => '', findAgc: () => '' });
  assert.match((await noNpm.setup()).error, /Node\.js/);
});

test('跨 CLI 安装：装进 Claude 与 CodeAgent，再复制给 Codex · DSH · pi；没有官方组件时先回 needAgc', async () => {
  const home = tmp();
  const runs = [];
  const inst = new cloudMod.AgcInstaller({ homeDir: home, findAgc: () => 'C:/npm/agentcenter.cmd',
    run: async (cmd, args) => {
      runs.push(args);
      if (args.includes('codeAgent')) { const d = path.join(home, '.cac', 'skills', args[2]); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'SKILL.md'), '---\nname: x\n---\n'); }
      if (args.includes('claudecode')) { const d = path.join(home, '.claude', 'skills', args[2]); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'SKILL.md'), '---\nname: x\n---\n'); }
      return { code: 0, out: '', err: '' };
    } });
  const targets = [
    { id: 'codeagent', present: true, dir: path.join(home, '.cac', 'skills') },
    { id: 'claude', present: true, dir: path.join(home, '.claude', 'skills') },
    { id: 'agents', present: true, dir: path.join(home, '.agents', 'skills') },
  ];
  const r = await inst.install({ kind: 'skill', id: 'code-tree-graph', targets });
  assert.equal(r.ok, true);
  assert.deepEqual(r.installed.map(x => x.target).sort(), ['agents', 'claude', 'codeagent']);
  assert.ok(fs.existsSync(path.join(home, '.agents', 'skills', 'code-tree-graph', 'SKILL.md')));
  assert.deepEqual(runs.map(a => a[4]).sort(), ['claudecode', 'codeAgent']);
  // 未登录官方市场：给人话原因
  const authFail = new cloudMod.AgcInstaller({ homeDir: home, findAgc: () => 'C:/a.cmd', run: async () => ({ code: 1, out: '', err: 'Error: 401 please login' }) });
  const r2 = await authFail.install({ kind: 'mcp', id: 'drawio', targets });
  assert.equal(r2.ok, false);
  assert.match(r2.skipped[0].reason, /auth login/);
  const none = new cloudMod.AgcInstaller({ homeDir: home, findAgc: () => '' });
  assert.equal((await none.install({ kind: 'skill', id: 'x', targets })).needAgc, true);
});

test('云端目录：同源页面脚本不拼接检索词；断网或没登录时回退缓存与本地筛', async () => {
  const evil = '"); alert(1); ("';
  const plan = cloudMod.buildPlan({ query: evil, skills: 5 });
  const script = cloudMod.pageScript(plan);
  assert.ok(script.includes('const plan = ' + JSON.stringify(plan) + ';'), '检索词只以 JSON 字面量出现');
  assert.doesNotThrow(() => new Function('return ' + script), '脚本语法完整');
  // 绿区真机 12-09：不带官方前端的 X-CSRF-TOKEN 时接口回 200 但没有数据，记下的令牌以 JSON 字面量注入
  const withCsrf = cloudMod.pageScript(plan, 'tok"en');
  assert.ok(withCsrf.includes('const csrf = "tok\\"en" ||'));
  assert.doesNotThrow(() => new Function('return ' + withCsrf));
  assert.equal(cloudMod.marketOrigin('example.com'), 'https://agent.example.com');
  assert.equal(cloudMod.marketOrigin('bad domain'), '');
  assert.equal(cloudMod.cleanQuery('a'.repeat(100)).length, 40);

  const dataDir = tmp();
  let online = true;
  const pageResult = { host: 'agent.example.com', results: [
    { key: 'stats', status: 200, stats: { assetCount: '42841', userCount: '157495', downloadCount: '22654792', statDate: '2026-12-08' } },
    { key: 'skills', status: 200, total: 37073, rows: [{ skillId: 'git-ai', publisher: '装备部', downloadCount: 3439477, latestDescription: '追踪 AI 代码占比', certificationTypeList: ['公司认证'] }, { skillId: 'bad id;rm', downloadCount: 1 }] },
    { key: 'mcps', status: 200, total: 1276, rows: [{ mcpId: 'drawio', downloadNum: 300, description: '画架构图' }] },
  ] };
  const cloud = new cloudMod.AgentCenterCloud({ dataDir, domain: () => 'example.com',
    runInPage: async (origin, s) => { assert.equal(origin, 'https://agent.example.com'); return online ? { ok: true, text: JSON.stringify(pageResult) } : { ok: false, error: '网络不通' }; } });
  const ov = await cloud.overview({ refresh: true });
  assert.equal(ov.stats.assetCount, 42841);
  assert.equal(ov.items.length, 2, '非法编号被丢弃');
  const git = ov.items.find(x => x.name === 'git-ai');
  assert.equal(git.downloads, 3439477);
  assert.equal(git.cert, 'company');
  assert.equal(ov.items.find(x => x.name === 'drawio').scene, 'connectors');
  assert.equal(corner.plazaHeadline({ stats: ov.stats }), '已连通全公司 4.2 万+ 官方技能与办公插件 · 为你精选 6 大场景');
  online = false;
  const off = await cloud.overview({ refresh: true });
  assert.equal(off.stale, true);
  assert.equal(off.stats.assetCount, 42841, '断网回退上次缓存');
  const s = await cloud.search({ query: 'git' });
  assert.equal(s.stale, true);
  assert.deepEqual(s.items.map(x => x.name), ['git-ai']);
  // 没登录 w3：页面停在登录页
  const needLogin = new cloudMod.AgentCenterCloud({ dataDir: tmp(), domain: () => 'example.com', runInPage: async () => ({ ok: false, needsLogin: true }) });
  const nl = await needLogin.overview({});
  assert.equal(nl.needsLogin, true);
  assert.deepEqual(nl.items, []);
  assert.match(corner.plazaHeadline({ cloudEnabled: true, needsLogin: true }), /登录 w3/);
  // 不知道公司域名：直接说明，不发请求
  const noDomain = new cloudMod.AgentCenterCloud({ dataDir: tmp(), domain: () => '', runInPage: async () => { throw new Error('不该调用'); } });
  assert.equal((await noDomain.overview({})).enabled, false);
});

test('没装 CodeAgent、没装员工助手也不空白：公司版给官方精选与「装员工助手后可用」卡', async () => {
  const base = tmp();
  const home = path.join(base, 'home'), data = path.join(base, 'data');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const fakeCloud = { status: () => ({ enabled: true }), overview: async () => ({ enabled: true, items: [] }), search: async () => ({ enabled: true, items: [] }) };
  const svc = new SkillPlazaService({ dataDir: data, homeDir: home, findInstall: () => '', locateInstall: async () => ({ file: '' }), log: () => {}, inline: true,
    cloud: fakeCloud, agc: { present: () => false } });
  const list = await svc.list({});
  assert.equal(list.sources.agentcenter.present, false);
  assert.equal(list.sources.cloud.enabled, true);
  assert.ok(list.items.length >= 40, `首屏有 ${list.items.length} 张卡`);
  assert.ok(list.items.every(i => i.scene), '每张卡都有场景');
  const merged = corner.buildSuperPlaza({ plazaList: list });
  const counts = scenes.sceneCounts(merged);
  for (const s of ['newcomer', 'office', 'dev', 'knowledge', 'pro', 'connectors']) assert.ok(counts[s] > 0, `${s} 有内容`);
  assert.ok(merged.some(i => i.id === 'curated:weclaw-meeting-wenote' && i.use === 'unavailable'));
  // 云端技能点安装：没组件时回 needAgc，不直接起进程
  const r = await svc.import({ id: 'cloud:skill:mr-reviewer' });
  assert.equal(r.needAgc, true);
  await assert.rejects(() => svc.cloudInstall({ kind: 'skill', id: 'a&b' }), /编号/);
  await assert.rejects(() => svc.import({ id: 'curated:weclaw-search' }), /员工助手/);
  // 没开官方市场（社区版）：清单与以前一样，不出现官方精选
  const plain = new SkillPlazaService({ dataDir: path.join(base, 'd2'), homeDir: home, findInstall: () => '', locateInstall: async () => ({ file: '' }), log: () => {}, inline: true });
  const pl = await plain.list({});
  assert.equal(pl.items.filter(i => i.source === 'cloud' || i.source === 'curated').length, 0);
  assert.equal(pl.sources.cloud.enabled, false);
});

test('公开版隔离：只有公司版接官方市场；源码不出现公司明文域名', () => {
  assert.equal(wiring.cloudEnabled({}, { target: 'company' }), true);
  assert.equal(wiring.cloudEnabled({}, { target: 'community' }), false);
  assert.equal(wiring.cloudEnabled({}, {}), false);
  assert.equal(wiring.cloudEnabled({ CLAUDE_HUB_SKILL_PLAZA_CLOUD: '0' }, { target: 'company' }), false);
  assert.equal(wiring.cloudEnabled({ CLAUDE_HUB_SKILL_PLAZA_CLOUD: '1' }, { target: 'community' }), false, '没有隔离数据目录时不能打开');
  const corp = String.fromCharCode(104, 117, 97, 119, 101, 105) + '.com';
  for (const f of ['core/skill-plaza/scenes.js', 'core/skill-plaza/agentcenter-cloud.js', 'core/skill-plaza/cloud-wiring.js', 'renderer/community-skill-corner.js', 'renderer/community-square.js']) {
    const text = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.ok(!text.toLowerCase().includes(corp), `${f} 不写公司明文域名`);
    assert.ok(!/strict-ssl=false/.test(text), `${f} 不关 SSL 校验`);
  }
});

test('卡片：单颗主按钮、真实热度标签，没有数字不显示数字', () => {
  assert.deepEqual(corner.superCardAction({ use: 'ok', source: 'cloud' }), { op: 'install', label: '一键安装', primary: true });
  assert.equal(corner.superCardAction({ use: 'installed', source: 'local' }).label, '已安装');
  assert.equal(corner.superCardAction({ use: 'installed', source: 'weclaw' }).removable, true);
  assert.equal(corner.superCardAction({ use: 'unavailable' }).label, '查看详情');
  assert.deepEqual(corner.superCardBadges({ downloads: 192927, cert: 'company' }).map(b => b.text), ['🔥 19.3w 下载', '公司认证']);
  assert.deepEqual(corner.superCardBadges({ downloads: 0 }), []);
});

test('w3 临时页流程：等官方前端发出目录请求、记下 CSRF 头后再查；没落到市场域名按需登录处理', async () => {
  const mk = ({ land = true, csrf = 'T1' } = {}) => {
    const sent = [];
    let listener = null;
    const page = {
      closed: false,
      on: f => { listener = f; }, off: () => { listener = null; },
      send: async (method, params) => {
        sent.push({ method, params });
        if (method === 'Page.navigate' && csrf) setTimeout(() => listener && listener({ method: 'Network.requestWillBeSent', params: { request: { url: 'https://agent.example.com/mcpService/x', headers: { 'X-CSRF-TOKEN': csrf } } } }), 10);
        if (method === 'Runtime.evaluate' && params.expression === 'location.host') return { result: { result: { value: land ? 'agent.example.com' : 'login.example.com' } } };
        if (method === 'Runtime.evaluate') return { result: { result: { value: JSON.stringify({ host: 'agent.example.com', results: [{ key: 'stats', status: 200, stats: { assetCount: '5' } }] }) } } };
        return {};
      },
    };
    return { sent, center: { withPage: async (_o, fn) => fn(page) } };
  };
  const a = mk();
  const cloud = new cloudMod.AgentCenterCloud({ dataDir: tmp(), domain: () => 'example.com', center: () => a.center });
  const r = await cloud.overview({ refresh: true });
  assert.equal(r.stats.assetCount, 5);
  const evalCall = a.sent.filter(x => x.method === 'Runtime.evaluate' && x.params.awaitPromise).pop();
  assert.ok(evalCall.params.expression.includes('const csrf = "T1" ||'), '注入官方前端的 CSRF 头');
  assert.ok(a.sent.some(x => x.method === 'Network.enable'));
  const b = mk({ land: false });
  const cloud2 = new cloudMod.AgentCenterCloud({ dataDir: tmp(), domain: () => 'example.com', center: () => b.center });
  cloud2.now = (() => { let t = 0; return () => (t += 5000); })();
  const r2 = await cloud2.overview({ refresh: true });
  assert.equal(r2.needsLogin, true);
});

test('怠速零开销：实例化广场服务、未打开未查询时 0 次网络请求、0 个定时器、不加载官方市场模块', async () => {
  const realFetch = global.fetch, realSetInterval = global.setInterval, realSetTimeout = global.setTimeout;
  let fetches = 0, intervals = 0, timeouts = 0;
  global.fetch = async () => { fetches += 1; throw new Error('不该联网'); };
  global.setInterval = (...a) => { intervals += 1; return realSetInterval(...a); };
  global.setTimeout = (...a) => { timeouts += 1; return realSetTimeout(...a); };
  const cloudPath = require.resolve('../core/skill-plaza/agentcenter-cloud');
  const cached = require.cache[cloudPath];
  delete require.cache[cloudPath];
  let factoryCalls = 0;
  try {
    const base = tmp();
    const wired = wiring.wire({ dataDir: base, homeDir: base, center: () => null, env: { CLAUDE_HUB_SKILL_PLAZA_CLOUD: '1', CLAUDE_HUB_DATA_DIR: base } });
    assert.equal(typeof wired.cloudFactory, 'function');
    assert.equal(require.cache[cloudPath], undefined, '接线时不加载官方市场模块');
    const svc = new SkillPlazaService({ dataDir: base, homeDir: base, log: () => {}, inline: true,
      cloudFactory: () => { factoryCalls += 1; return wired.cloudFactory(); } });
    await new Promise(r => setImmediate(r));
    assert.equal(fetches, 0);
    assert.equal(intervals, 0);
    assert.equal(timeouts, 0);
    assert.equal(factoryCalls, 0);
    assert.equal(svc.cloudLoaded(), false);
    assert.equal(require.cache[cloudPath], undefined, '未打开广场时官方市场模块不在内存里');
    // 第一次真正用到才创建
    svc.cloudStatus();
    assert.equal(factoryCalls, 1);
    assert.equal(svc.cloudLoaded(), true);
    assert.equal(fetches, 0, '创建也不联网');
  } finally {
    global.fetch = realFetch; global.setInterval = realSetInterval; global.setTimeout = realSetTimeout;
    if (cached) require.cache[cloudPath] = cached;
  }
});

test('搜索缓存有上限：合计 ≤200 张卡、≤256 KB，按最久未用淘汰', async () => {
  let n = 0;
  const rows = Array.from({ length: 30 }, (_, i) => ({ skillId: `s-${i}`, downloadCount: i, latestDescription: 'x'.repeat(100) }));
  const cloud = new cloudMod.AgentCenterCloud({ dataDir: tmp(), domain: () => 'example.com',
    runInPage: async () => { n += 1; return { ok: true, text: JSON.stringify({ host: 'agent.example.com', results: [{ key: 'skills', total: 30, rows }, { key: 'mcps', rows: [] }] }) }; } });
  for (let i = 0; i < 12; i++) await cloud.search({ query: 'q' + i });
  const st = cloud.memStats();
  assert.ok(st.items <= 200, `缓存 ${st.items} 张`);
  assert.ok(st.bytes <= 256 * 1024);
  assert.equal(n, 12);
  await cloud.search({ query: 'q11' });
  assert.equal(n, 12, '最近的命中缓存');
  await cloud.search({ query: 'q0' });
  assert.equal(n, 13, '最早的已被淘汰');
});
