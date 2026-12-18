'use strict';
// 左栏「技能」Tab（B15，2026-12-11）：入口位置、技能页与社区 Skill 角共用的取数与安装层、CodeAgent 专家来源、页面纯函数。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const repo = path.resolve(__dirname, '..');
const catalog = require('../renderer/skill-catalog');
const { cardAction, sourceNotices, cardBadge, withCloudResults } = require('../renderer/skill-plaza-page');
const { SkillPlazaService } = require('../core/skill-plaza/service');

// 记下每次调用的假 ipcRenderer
function fakeIpc(replies) {
  const calls = [];
  return { calls, invoke: async (ch, payload) => { calls.push([ch, payload]); const r = replies[ch]; return typeof r === 'function' ? r(payload) : r; } };
}

test('入口：「技能」是一级 Tab，紧跟规则组、不在规则组里、不隐藏', () => {
  const html = fs.readFileSync(path.join(repo, 'renderer', 'index.html'), 'utf8');
  const btn = html.match(/<button[^>]*id="btn-skill-plaza"[^>]*>[\s\S]*?<\/button>/);
  assert.ok(btn, '有技能按钮');
  assert.doesNotMatch(btn[0], /\shidden[\s>]|display:none/, '不隐藏');
  assert.match(btn[0], /<span class="btn-label">技能<\/span>/);
  assert.match(btn[0], /aria-label="技能"/);
  const groupEnd = html.indexOf('</div>', html.indexOf('</div>', html.indexOf('id="rail-group-rules-menu"')) + 1); // 菜单、分组各一层
  const at = html.indexOf('id="btn-skill-plaza"');
  assert.ok(at > groupEnd, '在规则组外面');
  const between = html.slice(groupEnd, html.lastIndexOf('<button', at));
  assert.doesNotMatch(between, /<button/, '规则组和技能之间没有别的入口');
  const css = fs.readFileSync(path.join(repo, 'renderer', 'styles', 'hw-shell.css'), 'utf8');
  assert.match(css, /#btn-skill-plaza \{ order: 22; \}/, '公司版外壳里与规则同序，排在 Beta（89/90）之前');
  assert.match(css, /:not\(#rail-group-rules\):not\(#btn-skill-plaza\) \{ order: 30; \}/, '不被兜底 order:30 甩到后面');
  assert.match(css, /#btn-skill-plaza \{ --ico: var\(--shell-ico-skill\)/, '有自己的图标');
});

test('取数：本机与内源两路并行，一路失败不挡另一路', async () => {
  const ipc = fakeIpc({
    'skill-plaza:list': { ok: true, data: { items: [{ id: 'weclaw:ppt', source: 'weclaw', name: 'ppt', use: 'ok' }], targets: [{ id: 'claude', present: true }], sources: { cloud: { enabled: true } } } },
    'community-plaza:catalog': { ok: false, error: '断网' },
  });
  const cat = await catalog.fetchCatalog(ipc, { force: true });
  assert.deepEqual(ipc.calls.map(c => c[0]).sort(), ['community-plaza:catalog', 'skill-plaza:list']);
  assert.deepEqual(ipc.calls[0][1], { refresh: true });
  assert.equal(cat.cloudEnabled, true);
  assert.equal(cat.commCat, null);
  assert.equal(cat.error, '');
  assert.equal(cat.targets.length, 1);
  const bad = await catalog.fetchCatalog(fakeIpc({ 'skill-plaza:list': { ok: false, error: '读不到\n第二行' }, 'community-plaza:catalog': { ok: true, items: [] } }));
  assert.equal(bad.plazaList, null);
  assert.equal(bad.error, '读不到；第二行', '多行压成一行');
});

test('合并：内源精选与本机同名只留一张卡，排序与 Skill 角一致', () => {
  const items = catalog.buildItems({
    plazaList: { items: [{ id: 'local:xlsx', source: 'local', name: 'xlsx', use: 'installed', installedIn: ['claude'] }] },
    commCat: { items: [{ id: 'r1', source: 'remote', kind: 'skill', slug: 'review-pro', title: '评审助手', summary: '代码评审' }], installed: {} },
  });
  assert.deepEqual(items.map(i => i.source).sort(), ['local', 'remote']);
  assert.equal(items.find(i => i.source === 'remote').channel, 'community-plaza');
});

test('安装：按卡片主渠道走对应安装器', async () => {
  const ipc = fakeIpc({
    'skill-plaza:cloud-install': p => ({ ok: true, data: { installed: [{ target: 'claude' }], skipped: [] }, echo: p }),
    'community-plaza:install': { ok: true, result: { kind: 'skill', installed: [{ target: 'claude' }] } },
    'skill-plaza:import': { ok: true, data: { installed: [{ target: 'codeagent' }], skipped: [{ target: 'codex', reason: '没装' }] } },
  });
  const cloud = await catalog.installSkill(ipc, { id: 'cloud:skill:x', source: 'cloud', cloudKind: 'skill', cloudId: 'x', name: 'x' }, { setupAgc: true });
  assert.equal(cloud.ok, true);
  assert.deepEqual(ipc.calls.at(-1), ['skill-plaza:cloud-install', { kind: 'skill', id: 'x', setupAgc: true }]);
  const remote = await catalog.installSkill(ipc, { id: 'r1', source: 'remote', channel: 'community-plaza', name: 'r' }, { targets: ['claude'] });
  assert.equal(remote.ok, true);
  assert.deepEqual(ipc.calls.at(-1), ['community-plaza:install', { id: 'r1', targets: ['claude'] }]);
  const wc = await catalog.installSkill(ipc, { id: 'weclaw:a', source: 'weclaw', name: 'a' }, { targets: ['codeagent', 'codex'], acknowledgeRewrite: true });
  assert.deepEqual(ipc.calls.at(-1), ['skill-plaza:import', { id: 'weclaw:a', targets: ['codeagent', 'codex'], acknowledgeRewrite: true }]);
  assert.equal(wc.ok, true);
  assert.equal(wc.skipped[0].reason, '没装');
  await catalog.installSkill(ipc, { id: 'ac:a', source: 'agentcenter', name: 'a' });
  assert.deepEqual(ipc.calls.at(-1), ['skill-plaza:import', { id: 'ac:a' }], 'CodeAgent 市场不传 targets 时交主进程装进 CodeAgent');
});

test('安装失败、要装官方组件、后台进行中：各回一句人话', async () => {
  await assert.rejects(catalog.installSkill(fakeIpc({ 'skill-plaza:cloud-install': { ok: false, error: '没连上' } }), { id: 'c', source: 'cloud', name: 'c' }), /没连上/);
  const need = await catalog.installSkill(fakeIpc({ 'skill-plaza:cloud-install': { ok: true, data: { needAgc: true, message: '先装组件' } } }), { id: 'c', source: 'cloud', name: 'c' });
  assert.deepEqual([need.ok, need.needAgc, need.text], [false, true, '先装组件']);
  const pending = await catalog.installSkill(fakeIpc({ 'skill-plaza:import': { ok: true, data: { pending: true } } }), { id: 'w', source: 'weclaw', name: 'w' }, { targets: ['claude'] });
  assert.equal(pending.pending, true);
  const none = await catalog.installSkill(fakeIpc({ 'skill-plaza:import': { ok: true, data: { installed: [], skipped: [{ target: 'claude', reason: '目录只读' }] } } }), { id: 'w', source: 'weclaw', name: 'w' }, { targets: ['claude'] });
  assert.deepEqual([none.ok, none.text], [false, '目录只读']);
});

test('移除与委托：内源精选走社区台账；没删干净如实说', async () => {
  const ipc = fakeIpc({ 'community-plaza:remove': { ok: true }, 'skill-plaza:remove': { ok: true, data: { kept: ['x'], reasons: ['被占用'] } }, 'skill-plaza:delegate': { ok: true, data: { opened: true } } });
  assert.equal((await catalog.removeSkill(ipc, { id: 'r1', channel: 'community-plaza', name: 'r' })).ok, true);
  assert.equal(ipc.calls.at(-1)[0], 'community-plaza:remove');
  const kept = await catalog.removeSkill(ipc, { id: 'w', name: 'w' });
  assert.deepEqual([kept.ok, kept.text], [false, '没删干净：被占用']);
  assert.equal((await catalog.delegateSkill(ipc, { id: 'w', name: 'w' })).opened, true);
});

test('默认装到：本机找得到的几家；CodeAgent 市场只装 CodeAgent', () => {
  const t = [{ id: 'claude', present: true }, { id: 'codeagent', present: true }, { id: 'codex', present: false }];
  assert.deepEqual(catalog.defaultTargets(t, { source: 'weclaw' }), ['claude', 'codeagent']);
  assert.deepEqual(catalog.defaultTargets(t, { source: 'agentcenter' }), ['codeagent']);
});

test('页面纯函数：内源精选可移除、CodeAgent 专家只看详情、认证标、搜全公司结果去重并入', () => {
  assert.equal(cardAction({ use: 'installed', source: 'remote' }).op, 'remove');
  assert.equal(cardAction({ use: 'installed', source: 'codeagent-expert' }).op, 'detail');
  assert.equal(cardAction({ use: 'ok', source: 'remote' }).op, 'import');
  assert.equal(cardBadge({ cert: 'company', newcomer: true }).text, '公司认证', '认证优先');
  assert.equal(cardBadge({ newcomer: true }).text, '人人必备');
  assert.equal(cardBadge({ downloads: 100 }), null, '下载量另有位置，不重复');
  const merged = withCloudResults([{ id: 'a', name: 'PPT' }], [{ id: 'cloud:skill:ppt', name: 'ppt' }, { id: 'a', name: 'x' }, { id: 'cloud:skill:b', name: 'b' }]);
  assert.deepEqual(merged.map(i => i.id), ['a', 'cloud:skill:b']);
  assert.match(sourceNotices({ weclaw: { present: true, count: 1 }, 'codeagent-expert': { error: '清单坏了' } })[0].text, /CodeAgent 专家.*清单坏了/);
});

test('CodeAgent 专家来源：读取模块在就收进清单（CodeAgent 自带）；不在就当来源不在，不报错', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-tab-'));
  const home = path.join(base, 'home'), data = path.join(base, 'data');
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(data, { recursive: true });
  try {
    const mk = o => new SkillPlazaService({ dataDir: data, homeDir: home, findInstall: () => '', locateInstall: async () => ({ file: '' }), log: () => {}, inline: true, ...o });
    let seen = null;
    const reader = { listCodeAgentExperts: async opts => { seen = opts; return { items: [{ id: 'code-reviewer', name: '代码检视专家', description: '逐行检视' }, { id: '', name: '坏条目' }] }; } };
    const withExperts = await mk({ expertsReader: reader }).list({ refresh: true });
    assert.equal(seen.homeDir, home);
    assert.ok(seen.codeagentDir.endsWith('.cac'));
    const ex = withExperts.items.filter(i => i.source === 'codeagent-expert');
    assert.equal(ex.length, 1, '没有编号的条目丢掉');
    assert.deepEqual([ex[0].id, ex[0].use, ex[0].installedIn[0]], ['cae:code-reviewer', 'installed', 'codeagent']);
    assert.deepEqual(withExperts.sources['codeagent-expert'], { present: true, count: 1 });
    const broken = await mk({ expertsReader: { listCodeAgentExperts: async () => { throw new Error('清单坏了'); } } }).list({ refresh: true });
    assert.equal(broken.sources['codeagent-expert'].error, '清单坏了');
    // 默认按需加载：读取模块还没合进来时，来源不在、不报错
    const exists = fs.existsSync(path.join(repo, 'core', 'skill-plaza', 'codeagent-experts.js'));
    if (!exists) {
      const plain = await mk({}).list({ refresh: true });
      assert.equal(plain.sources['codeagent-expert'].present, false);
      assert.equal(plain.sources['codeagent-expert'].error, undefined);
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('社区 Skill 角改用公共层：不再自己直调安装接口', () => {
  const src = fs.readFileSync(path.join(repo, 'renderer', 'community-square.js'), 'utf8');
  assert.match(src, /require\('\.\/skill-catalog'\)/);
  for (const ch of ['skill-plaza:import', 'skill-plaza:cloud-install', 'community-plaza:install', 'skill-plaza:remove', 'community-plaza:remove', 'skill-plaza:delegate', 'skill-plaza:list'])
    assert.ok(!src.includes(`'${ch}'`), `Skill 角不再直调 ${ch}`);
  const page = fs.readFileSync(path.join(repo, 'renderer', 'skill-plaza-page.js'), 'utf8');
  assert.match(page, /require\('\.\/skill-catalog'\)/);
});

// ---- CodeAgent 专家读取与安装模块（core/skill-plaza/codeagent-experts.js）
const experts = require('../core/skill-plaza/codeagent-experts');
function cacSandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cae-'));
  const home = path.join(base, 'home'), cac = path.join(home, '.cac');
  const w = (rel, text) => { const f = path.join(cac, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  return { base, home, cac, w, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('专家读取：有 frontmatter、无 frontmatter、坏文件三种夹具，坏的单条跳过', async () => {
  const s = cacSandbox();
  try {
    s.w('agents/presentation-expert.md', '---\nname: presentation-expert\ndescription: "做汇报胶片，配合 ppt-maker"\ntools: Read, Write\n---\n你是演示文稿专家。用 ppt-maker 出图。\n');
    s.w('agents/my-notes.md', '# 随手记专家\n\n把零散想法整理成待办。\n\n第二段。');
    s.w('agents/huge.md', 'x'.repeat(300 * 1024));
    s.w('agents/readme.txt', '不是 md');
    s.w('skills/ppt-maker/SKILL.md', '---\nname: ppt-maker\n---\n');
    s.w('skills/data/SKILL.md', '---\nname: data\n---\n');
    s.w('.builtin-experts-manifest.json', JSON.stringify({ pluginVersion: '1', entries: { 'agents/presentation-expert.md': 'h' } }));
    const r = await experts.listCodeAgentExperts({ homeDir: s.home });
    assert.deepEqual(r.items.map(i => i.id), ['my-notes', 'presentation-expert']);
    const p = r.items.find(i => i.id === 'presentation-expert');
    assert.deepEqual([p.displayName, p.description, p.builtin, p.skills], ['演示文稿专家', '做汇报胶片，配合 ppt-maker', true, ['ppt-maker']]);
    const n = r.items.find(i => i.id === 'my-notes');
    assert.deepEqual([n.name, n.description, n.builtin], ['my-notes', '随手记专家', false], 'name 缺用文件名，description 缺取正文第一段');
    assert.deepEqual(r.skipped.map(x => x.file), ['huge.md']);
    assert.deepEqual(n.installedIn, ['codeagent']);
  } finally { s.cleanup(); }
});

test('专家读取：没有 ~/.cac 或没有 agents 目录，空列表加一句原因，不报错', async () => {
  const s = cacSandbox();
  try {
    assert.match((await experts.listCodeAgentExperts({ homeDir: s.home })).reason, /没装 CodeAgent/);
    fs.mkdirSync(s.cac, { recursive: true });
    const r = await experts.listCodeAgentExperts({ homeDir: s.home });
    assert.deepEqual(r.items, []);
    assert.match(r.reason, /没有专家/);
  } finally { s.cleanup(); }
});

test('专家安装：Claude 写成子 Agent、Codex 等转成技能、带上引用的内置技能；同名不覆盖；CodeAgent 不用装', async () => {
  const s = cacSandbox();
  try {
    const raw = '---\nname: presentation-expert\ndescription: 做汇报胶片\n---\n用 ppt-maker 出图。\n';
    s.w('agents/presentation-expert.md', raw);
    s.w('skills/ppt-maker/SKILL.md', '---\nname: ppt-maker\n---\n正文');
    const targets = [
      { id: 'codeagent', label: 'CodeAgent', dir: path.join(s.cac, 'skills'), present: true },
      { id: 'claude', label: 'Claude', dir: path.join(s.home, '.claude', 'skills'), present: true },
      { id: 'agents', label: 'Codex · DSH · pi', dir: path.join(s.home, '.agents', 'skills'), present: true },
    ];
    const r = await experts.installCodeAgentExpert('presentation-expert', targets, { homeDir: s.home });
    assert.deepEqual(r.installed.map(x => x.target), ['claude', 'agents']);
    assert.equal(r.skipped[0].target, 'codeagent');
    assert.equal(fs.readFileSync(path.join(s.home, '.claude', 'agents', 'presentation-expert.md'), 'utf8'), '---\nname: "presentation-expert"\ndescription: "做汇报胶片"\n---\n\n用 ppt-maker 出图。\n', '子 Agent 头部按 Claude 格式重写，正文原样'); void raw;
    assert.ok(fs.existsSync(path.join(s.home, '.claude', 'skills', 'ppt-maker', 'SKILL.md')), '引用的内置技能一起带上');
    const skill = fs.readFileSync(path.join(s.home, '.agents', 'skills', 'presentation-expert', 'SKILL.md'), 'utf8');
    assert.match(skill, /^---\nname: "presentation-expert"\ndescription: "做汇报胶片"\n---/);
    assert.match(skill, /用 ppt-maker 出图/);
    assert.deepEqual(experts.installedIn('presentation-expert', { homeDir: s.home }), ['codeagent', 'claude', 'agents']);
    const again = await experts.installCodeAgentExpert('presentation-expert', targets, { homeDir: s.home });
    assert.deepEqual(again.installed, []);
    assert.match(again.skipped.find(x => x.target === 'claude').reason, /已有同名.*没覆盖/);
    await assert.rejects(experts.readCodeAgentExpert('../evil', { homeDir: s.home }), /名字不对/);
  } finally { s.cleanup(); }
});

test('技能广场服务接上真实专家模块：本机有 Claude 没装过 → 「直接用」，装完 → 各家已装', async () => {
  const s = cacSandbox();
  const data = path.join(s.base, 'data'); fs.mkdirSync(data);
  try {
    s.w('agents/code-refactor.md', '---\nname: code-refactor\ndescription: 重构\n---\n正文');
    fs.mkdirSync(path.join(s.home, '.claude'), { recursive: true });
    const svc = new SkillPlazaService({ dataDir: data, homeDir: s.home, findInstall: () => '', locateInstall: async () => ({ file: '' }), log: () => {}, inline: true });
    let it = (await svc.list({ refresh: true })).items.find(i => i.id === 'cae:code-refactor');
    assert.deepEqual([it.use, it.displayName, it.scene], ['ok', '代码重构专家', 'dev']);
    const r = await svc.import({ id: 'cae:code-refactor', targets: ['claude'] });
    assert.deepEqual(r.installed.map(x => x.target), ['claude']);
    it = (await svc.list({ refresh: true })).items.find(i => i.id === 'cae:code-refactor');
    assert.deepEqual([it.use, it.installedIn], ['installed', ['codeagent', 'claude']]);
  } finally { s.cleanup(); }
});

// ---- 审查返工（Antigravity 只读审查 12-11）
test('专家安装防越界：目标目录是联接就不写；悬空链接也算已有；坏名字扫描时就跳过', async () => {
  const s = cacSandbox();
  try {
    s.w('agents/code-refactor.md', '---\nname: code-refactor\ndescription: 重构\n---\n正文');
    s.w('agents/CON.md', '---\nname: x\n---\n');
    s.w('agents/中文名.md', '---\nname: x\n---\n');
    const outside = path.join(s.base, 'outside'); fs.mkdirSync(outside);
    fs.mkdirSync(path.join(s.home, '.claude'), { recursive: true });
    fs.symlinkSync(outside, path.join(s.home, '.claude', 'agents'), 'junction');
    const agentsRoot = path.join(s.home, '.agents', 'skills'); fs.mkdirSync(agentsRoot, { recursive: true });
    fs.symlinkSync(path.join(s.base, 'nowhere'), path.join(agentsRoot, 'code-refactor'), 'junction'); // 悬空
    const targets = [
      { id: 'claude', label: 'Claude', dir: path.join(s.home, '.claude', 'skills'), present: true },
      { id: 'agents', label: 'Codex', dir: agentsRoot, present: true },
    ];
    const r = await experts.installCodeAgentExpert('code-refactor', targets, { homeDir: s.home });
    assert.deepEqual(r.installed, []);
    assert.match(r.skipped.find(x => x.target === 'claude').reason, /链接|联接|异常/);
    assert.match(r.skipped.find(x => x.target === 'agents').reason, /已有同名/);
    assert.deepEqual(fs.readdirSync(outside), [], '联接另一头没被写');
    const list = await experts.listCodeAgentExperts({ homeDir: s.home });
    assert.deepEqual(list.items.map(i => i.id), ['code-refactor']);
    assert.equal(list.skipped.length, 2);
    assert.ok(experts.badId('foo.') && experts.badId('aux') && experts.badId('../x') && !experts.badId('tech-design'));
  } finally { s.cleanup(); }
});

test('专家带的内置技能：跳过 node_modules、整体落位；超限不拷并说明', async () => {
  const s = cacSandbox();
  try {
    s.w('agents/data-analyst.md', '---\nname: data-analyst\ndescription: 分析\n---\n用 data-analysis 和 huge-skill。');
    s.w('skills/data-analysis/SKILL.md', 'x');
    s.w('skills/data-analysis/node_modules/a/index.js', 'x');
    for (let i = 0; i < 2002; i++) s.w(`skills/huge-skill/f${i}.txt`, 'x');
    const t = [{ id: 'claude', label: 'Claude', dir: path.join(s.home, '.claude', 'skills'), present: true }];
    const r = await experts.installCodeAgentExpert('data-analyst', t, { homeDir: s.home });
    assert.equal(r.installed.length, 1);
    assert.match(r.installed[0].note, /huge-skill 没拷：超过 2000 个文件/);
    const got = path.join(s.home, '.claude', 'skills', 'data-analysis');
    assert.ok(fs.existsSync(path.join(got, 'SKILL.md')));
    assert.ok(!fs.existsSync(path.join(got, 'node_modules')));
    assert.ok(!fs.existsSync(path.join(s.home, '.claude', 'skills', 'huge-skill')), '超限的不留半截');
    assert.deepEqual(fs.readdirSync(path.join(s.home, '.claude', 'skills')).filter(n => n.includes('.tmp-')), [], '不留临时目录');
  } finally { s.cleanup(); }
});

test('专家装给 Codex 后仍是专家卡（不被「本机已装」吞并），来源名中文', async () => {
  const s = cacSandbox();
  const data = path.join(s.base, 'data'); fs.mkdirSync(data);
  try {
    s.w('agents/tech-design.md', '---\nname: tech-design\ndescription: 方案\n---\n正文');
    fs.mkdirSync(path.join(s.home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(s.home, '.agents', 'skills', 'tech-design'), { recursive: true });
    fs.writeFileSync(path.join(s.home, '.agents', 'skills', 'tech-design', 'SKILL.md'), '---\nname: tech-design\ndescription: 方案\n---\n');
    const svc = new SkillPlazaService({ dataDir: data, homeDir: s.home, findInstall: () => '', locateInstall: async () => ({ file: '' }), log: () => {}, inline: true,
      catalog: async () => ({ rows: [{ type: 'skill', name: 'tech-design', sources: [{ agent: 'codex', path: path.join(s.home, '.agents', 'skills', 'tech-design', 'SKILL.md') }] }] }) });
    const list = await svc.list({ refresh: true });
    assert.equal(list.items.filter(i => i.name === 'tech-design' && i.source === 'local').length, 0);
    const it = list.items.find(i => i.id === 'cae:tech-design');
    assert.equal(it.use, 'ok', '还能装给 Claude');
    const merged = catalog.buildItems({ plazaList: list });
    assert.deepEqual(merged.find(i => i.name === 'tech-design').mergedSources, ['CodeAgent 专家']);
  } finally { s.cleanup(); }
});

test('内源精选按主进程真实结果报：部分跳过、移除没删干净', async () => {
  const ipc = fakeIpc({
    'community-plaza:install': { ok: true, result: { kind: 'skill', installed: [{ target: 'claude' }], skipped: [{ target: 'codeagent', reason: '已有同名' }] } },
    'community-plaza:remove': { ok: true, result: { kind: 'skill', removed: [], skipped: [{ reason: '被占用' }] } },
  });
  const r = await catalog.installSkill(ipc, { id: 'r1', channel: 'community-plaza', name: 'r' }, { targets: ['claude', 'codeagent'] });
  assert.deepEqual([r.ok, r.installed.length, r.skipped.length], [true, 1, 1]);
  assert.match(r.text, /部分跳过：已有同名/);
  const rm = await catalog.removeSkill(ipc, { id: 'r1', channel: 'community-plaza', name: 'r' });
  assert.deepEqual([rm.ok, rm.text], [false, '没删干净：被占用']);
  assert.equal(withCloudResults([], [{ id: 'cloud:skill:a', name: 'a', use: 'ok' }], [{ id: 'local:a', name: 'A', use: 'installed' }])[0].use, 'installed', '刚装好的搜索结果显示已装');
});

test('装到 Claude：去掉 CodeAgent 的 model，tools 只在全是 Claude 工具名时保留（2c758833 必修）', () => {
  const withModel = experts.parseExpertFile('---\nname: x\ndescription: 做事\nmodel: glm-5\ntools: codeagent_search, Read\n---\n正文', 'x');
  const t1 = experts.claudeAgentText(withModel);
  assert.doesNotMatch(t1, /model|glm|tools|codeagent_search/);
  assert.match(t1, /^---\nname: "x"\ndescription: "做事"\n---\n\n正文\n$/);
  const std = experts.parseExpertFile('---\nname: y\ndescription: d\ntools: Read, Grep, Bash\nmodel: inherit\n---\nB', 'y');
  assert.match(experts.claudeAgentText(std), /\ntools: Read, Grep, Bash\n/);
  assert.doesNotMatch(experts.claudeAgentText(std), /model/);
});

test('已装判断按技能广场 targets 的实际目录查', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cae-in-'));
  try {
    const codexDir = path.join(base, 'codex-skills');
    fs.mkdirSync(path.join(codexDir, 'z'), { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'z', 'SKILL.md'), 'x');
    assert.deepEqual(experts.installedIn('z', { homeDir: base, targets: [{ id: 'codex', dir: codexDir }] }), ['codeagent', 'codex']);
    assert.deepEqual(experts.installedIn('z', { homeDir: base }), ['codeagent']);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
