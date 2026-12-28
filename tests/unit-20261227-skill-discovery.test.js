'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHubCliService } = require('../core/hub-cli/service');
const { SkillPlazaService } = require('../core/skill-plaza/service');
const bundle = require('../core/codeagent-bundled-skills');
const { buildRequest } = require('../scripts/hub');
const { filterItems, projectCard, canInstall, choicesFor, cardAction } = require('../renderer/skill-plaza-page');
const { buildItems } = require('../renderer/skill-catalog');
const scenes = require('../core/skill-plaza/scenes');
const { parseQuery, search } = require('../core/skill-plaza/discovery');
const { invoke } = require('../core/skill-plaza/agent');

function box(t, cloud = null) {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'hub-skill-find-'));
  t.after(() => {
    assert.equal(path.dirname(root), tmp);
    fs.rmSync(root, { recursive: true, maxRetries: 4 });
  });
  const dataDir = path.join(root, 'data'), homeDir = path.join(root, 'home');
  const source = path.join(homeDir, '.config/weclaw/opencode/skills/company-team');
  const ca = path.join(homeDir, '.cac'), cc = path.join(homeDir, '.claude');
  for (const dir of [dataDir, ca, cc, source]) fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(bundle.BUNDLE_FILE, path.join(source, 'SKILL.md'));
  const market = new SkillPlazaService({ dataDir, homeDir, cloud, findInstall: () => false,
    locateInstall: async () => ({}), inline: true, log() {}, compatEnv: {}, expertsReader: { listCodeAgentExperts: () => ({ items: [] }) } });
  const sessions = { a: { id: 'a', kind: 'codeagent', status: 'idle' }, b: { id: 'b', kind: 'codeagent', status: 'idle' } };
  const cli = createHubCliService({ dataDir, deps: { getSession: sid => sessions[sid], teamOfMember: sid => sessions[sid]?.registeredMember ? { member: { access: 'write' } } : null, skillPlaza: () => market } });
  t.after(() => cli.stop());
  const run = (sid, ...argv) => {
    const { action, args } = buildRequest(['skill', ...argv]);
    return cli.invoke(sid, action, args);
  };
  return { dataDir, homeDir, source, market, sessions, ca, cc, run };
}
const company = { target: 'company', featureEnabled: () => true };

test('既有中文业务用语与组合搜索用了同一套排序，仍优先原名', () => {
  const rows = buildItems({ plazaList: { items: [...scenes.curatedCloudItems(), ...scenes.curatedPlaceholders([])] } });
  for (const [query, name] of [['工时填报', 'itimes-timesheet'], ['帮我装一个能填工时的技能', 'itimes-timesheet'],
    ['员工助手 会议纪要', 'weclaw-meeting-wenote'], ['帮我装一个能审批工时的技能', 'itimes-approve'],
    ['请找一个写胶片的技能', 'ppt'], ['请帮我找个查DTS的技能', 'DTS-MCP-Server'],
    ['CodeHub MR 检视', 'codehub-mr-review'], ['weclaw-meeting-wenote', 'weclaw-meeting-wenote']]) {
    const top = filterItems(rows, { query })[0];
    assert(top, query);
    if (query.includes('DTS')) assert.match(top.name, /dts|ticket|issue/i);
    else assert.equal(top.name, name, query);
  }
  assert.equal(parseQuery('帮我装一个能填工时的技能').remote, '工时填报');
  assert.equal(parseQuery('员工助手 会议纪要').remote, '会议纪要');
  assert.equal(search(rows, 'NoItem_WithThisName').length, 0);
  assert.equal(filterItems(rows, { query: '工时', sources: new Set(['inner']) }).length, 0);
});

test('口语、省略动词和中英文后缀都能查到员工助手原条目，并保留查找范围', () => {
  const rows = buildItems({ plazaList: { items: [...scenes.curatedCloudItems(), ...scenes.curatedPlaceholders([])] } });
  const expect = [
    ['weclaw-meeting-wenote', ['会议纪要技能', '会议纪要skill', '员工助手的会议纪要技能', '员工助手 会议纪要技能',
      '查一下员工助手的会议纪要技能', '查一下员工助手的会议纪要', '会议纪要技能安装', '怎么装会议纪要',
      '给我装一个会议纪要的skill', '给我装一个会议纪要的 Skill', '找个会议纪要技能']],
    ['itimes-timesheet', ['工时填报技能', '帮我装一个能填工时的技能']],
    ['itimes-approve', ['怎么安装工时审批技能', '找一个能审批工时的技能']],
    ['message-summary-analysis', ['群聊摘要技能', '员工助手的群聊摘要skill']],
    ['weclaw-search', ['查资料']],
  ];
  for (const [name, words] of expect) for (const query of words) {
    const first = filterItems(rows, { query })[0];
    assert.equal(first?.name, name, query);
    if (query.includes('员工助手')) assert.equal(parseQuery(query).source, 'weclaw');
  }
  assert.equal(parseQuery('员工助手的会议纪要技能').remote, '会议纪要');
  for (const q of ['DSH插件市场', '给我装 DSH 插件']) {
    assert.equal(parseQuery(q).dsh, true);
    assert.equal(parseQuery(q).source, 'inner');
    assert.equal(parseQuery(q).kind, 'extension');
  }
  for (const name of ['find-skill', 'org.skill', 'employee-skills', '@market/writing-skill', 'myskill']) {
    const parsed = parseQuery('给 Codex 装 ' + name);
    assert.equal(parsed.remote, name);
    assert.equal(parsed.target, 'codex');
  }
});

test('查目录时不把来源后的助词、空格或列表问法当作关键词，仍限定来源和插件类型', () => {
  const plugin = { kind: 'extension', source: 'inner', dshPlugin: true, repoName: 'DSH' };
  const welink = { ...plugin, name: '@dsh-welink/dsh-welink' };
  const manager = { ...plugin, name: '@michengai/dsh-skills-manager' };
  const meeting = { source: 'weclaw', kind: 'skill', name: 'weclaw-meeting-wenote', displayName: '会议纪要' };
  const approve = { source: 'weclaw', kind: 'skill', name: 'itimes-approve' };
  const rows = [welink, manager, meeting, approve, { ...welink, kind: 'skill' },
    { ...meeting, source: 'cloud' }, { ...welink, source: 'cloud' }];
  const groups = [
    [[welink], ['安装DSH的WeLink插件', '安装 DSH 的 WeLink 插件', '给 DSH 找个 WeLink 插件', '安装 DSH 的WeLink插件', 'DSH的 WeLink 插件', '从 DSH 下载 WeLink 插件']],
    [[welink, manager], ['下载DSH的插件', 'DSH 有哪些插件', 'DSH 的插件有哪些？', '有哪些 DSH 插件', '给 DSH 找个插件', 'DSH 专用插件', 'DSH 插件列表']],
    [[meeting, approve], ['下载员工助手的skill', '员工助手有哪些技能', '员工助手的 skill 有哪些', '员工助手的技能列表', '请问员工助手都有什么技能']],
    [[meeting], ['员工助手 会议纪要', '员工助手 的 会议纪要 技能', '从员工助手下载会议纪要 skill', '帮我从员工助手安装会议纪要', '帮我给 DSH 安装员工助手的会议纪要技能']],
  ];
  const missed = [];
  for (const [expected, forms] of groups) for (const q of forms) {
    const found = search(rows, q);
    const parsed = parseQuery(q);
    if (found.length !== expected.length || !expected.every(x => found.includes(x))
        || parsed.source !== expected[0].source || (expected[0] === welink && !(parsed.dsh && parsed.kind === 'extension'))) missed.push(q);
  }
  assert.deepEqual(missed, []);
  assert.deepEqual(search(rows, '我想看员工助手的技能'), [meeting, approve]);
  assert.deepEqual(search(rows, '请查看 DSH 的插件'), [welink, manager]);
  assert.equal(parseQuery('帮我给 DSH 安装员工助手的会议纪要技能').target, 'dsh');
  assert.equal(parseQuery('从员工助手下载会议纪要 skill').remote, '会议纪要');
  assert.equal(parseQuery('从官方市场下载 find-skill').remote, 'find-skill');
  assert.equal(parseQuery('从内源仓库下载 find-skill').source, 'inner');
  assert.equal(parseQuery('给 Codex 装 @dsh-welink/dsh-welink').target, 'codex');
  assert.equal(parseQuery('给 Codex 装 @dsh-welink/dsh-welink').remote, '@dsh-welink/dsh-welink');
});

test('搜索框原话和提炼的关键词保持相同用途、来源、工具和类型', () => {
  const cases = [
    ['我想在 Claude 里用员工助手那个出差报销的技能，帮我装一下。', '出差报销', 'weclaw', 'claude'],
    ['把员工助手的审批工时技能装到 Claude Code', '工时审批', 'weclaw', 'claude'],
    ['帮我装员工助手的会议纪要技能', '会议纪要', 'weclaw'],
    ['这一步只比较官方市场有没有做会议记录的技能，不要下载', '会议纪要', 'cloud'],
    ['我要安装 Codex 用的员工助手周报技能', '周报', 'weclaw', 'codex'],
    ['给 DSH 找会议纪要插件', '会议纪要', 'inner', 'dsh', 'extension'],
    ['想看有没有自动生成单测的工具，先不要安装', '单元测试'],
    ['帮我看看 DSH 的 WeLink 扩展能不能用，暂时别安装。', 'welink', 'inner', 'dsh', 'extension'],
    ['给我找个写胶片的技能', '幻灯片'],
    ['能装个在内网查资料的 skill 吗', '内网搜索'],
    ['在 Codex 里给我配个内网搜索的技能。', '内网搜索', '', 'codex'],
    ['帮我搜搜官方市场有没有能生成单元测试的技能，先给我看看。', '单元测试', 'cloud'],
    ['帮我找一下内源仓库里能做代码检视的技能', '代码检视', 'inner'],
    ['给我找个查内网资料的技能，只看员工助手。', '内网搜索', 'weclaw'],
    ['只在内源仓库找能查内网资料的技能。', '内网搜索', 'inner'],
  ];
  const misses = [];
  for (const [q, keyword, source = '', target, kind = ''] of cases) {
    const p = parseQuery(q);
    if (p.conflict || p.remote !== keyword || p.source !== source || p.target !== target || p.kind !== kind) misses.push(q);
  }
  assert.deepEqual(misses, []);
  for (const name of ['weclaw-search', 'inner-product', 'codex-search', '配色', '查资料助手', '@vendor/search-skill']) {
    assert.equal(parseQuery(name).remote, name);
  }
  assert.equal(parseQuery('给 Claude 搜内网资料技能装到 Codex').conflict, true);
  assert.equal(parseQuery('查内网资料，先不安装').remote, '内网搜索');
  const scoped = parseQuery('在 Codex 里给我配个内网搜索的技能，仅看员工助手。');
  assert.deepEqual([scoped.source, scoped.target, scoped.remote], ['weclaw', 'codex', '内网搜索']);
  const rows = buildItems({ plazaList: { items: scenes.curatedPlaceholders([]) } });
  for (const [q, keyword, source] of cases) {
    if (keyword !== '内网搜索') continue;
    const result = filterItems(rows, { query: q });
    if (source === 'inner') assert.equal(result.length, 0);
    else {
      assert.equal(result[0]?.name, 'weclaw-search', q);
      assert.deepEqual(cardAction(result[0]), { op: 'detail', label: '如何获取' });
      assert.equal(canInstall(result[0], [{ id: 'agents', present: true }], 'agents'), false);
    }
  }
});

test('来源筛选保留被合并的同名卡，目标切换只补缺少的工具', () => {
  const name = 'weclaw-meeting-wenote';
  const worker = { id: 'weclaw:meeting', name, use: 'installed', source: 'weclaw', installedIn: ['claude'], resumeUse: 'fix' };
  const official = { id: 'cloud:skill:' + name, name, cloudId: name, source: 'cloud', use: 'ok', kind: 'skill' };
  const all = [{ id: 'claude', present: true }, { id: 'codeagent', present: true }, { id: 'agents', present: false }];
  const [item] = scenes.mergeByName([worker, official]);
  assert.equal(projectCard(item, new Set(['cloud']), 'codeagent').id, official.id);
  const ca = projectCard(item, new Set(['weclaw']), 'codeagent');
  assert.equal(ca.use, 'fix');
  assert.equal(canInstall(ca, all, 'codeagent'), true);
  assert.equal(canInstall(ca, all, 'agents'), false);
  assert.deepEqual(choicesFor(ca, all, 'codeagent'), ['codeagent']);
  assert.equal(cardAction(projectCard(item, new Set(['weclaw']), 'claude')).op, 'remove');
  assert.equal(projectCard(item, new Set(['local']), 'codeagent'), null);
  assert.equal(item.use, 'installed');
  assert.equal(cardAction({ source: 'inner', kind: 'extension', use: 'unavailable' }).op, 'detail');
  assert.equal(canInstall({ source: 'inner', kind: 'skill', use: 'ok', packageCheck: 'pending' }, all, 'claude'), false);
});

test('公司版随包部署，用户改过、自建同名、其他发行版和目录链接均不覆盖', t => {
  const { ca, cc, homeDir } = box(t);
  const sync = root => bundle.syncFindSkill(root, { distribution: company, logger: null });
  assert.equal(bundle.syncFindSkill(ca, { distribution: { target: 'community' } }).status, 'disabled');
  bundle.syncAccountSkills(ca, { distribution: company, logger: null });
  const file = path.join(ca, 'skills/find-skill/SKILL.md');
  assert.match(fs.readFileSync(file, 'utf8'), /hub skill install --ticket/);
  assert.equal(sync(ca).status, 'current');
  fs.appendFileSync(file, '\nPersonal');
  assert.equal(sync(ca).status, 'preserved');
  assert.match(fs.readFileSync(file, 'utf8'), /Personal$/);
  fs.mkdirSync(path.join(cc, 'skills/find-skill'), { recursive: true });
  assert.equal(sync(cc).status, 'preserved');
  const other = path.join(homeDir, 'other');
  fs.mkdirSync(other);
  fs.symlinkSync(path.join(cc, 'skills'), path.join(other, 'skills'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(sync(other).reason, 'linked-or-invalid-directory');
});

test('内置指令→命令解析→普通会话→本机员工助手安装→检查→移除，不给另一家写入', async t => {
  const { run, sessions, market, source, ca, cc } = box(t);
  const find = () => run('a', 'find', '--query', 'company-team', '--source', 'weclaw', '--target', 'claude');
  const hit = await find();
  const { ticket } = hit.results[0];
  assert.match(ticket, /^[a-f0-9]{32}$/);
  assert(!JSON.stringify(hit).includes(ca));
  await assert.rejects(run('b', 'install', '--ticket', ticket), /本会话/);
  sessions.a.permissionMode = 'plan';
  await assert.rejects(run('a', 'install', '--ticket', ticket), /只读/);
  delete sessions.a.permissionMode;
  const res = await run('a', 'install', '--ticket', ticket);
  assert.equal(res.status, 'written');
  assert.equal(res.target, 'claude');
  assert.equal(res.entry, 'weclaw-company-team');
  const dest = path.join(cc, 'skills', res.entry);
  assert(fs.statSync(path.join(dest, 'SKILL.md')).size > 0);
  assert(!fs.existsSync(path.join(ca, 'skills', res.entry)));
  await assert.rejects(run('a', 'install', '--ticket', ticket), /重新查找/);
  const second = (await find()).results[0];
  assert(second.installed && !second.ticket);
  const third = await run('a', 'search', '--query', 'company-team', '--source', 'weclaw');
  assert(third.results[0].ticket);
  await market.remove({ id: 'weclaw:company-team' });
  assert(!fs.existsSync(dest));
  assert(fs.readFileSync(path.join(source, 'SKILL.md')).equals(fs.readFileSync(bundle.BUNDLE_FILE)));
});

test('只允许当前本机会话、已知来源和固定工具，命令不接受自选路径或执行参数', async t => {
  const { run, sessions } = box(t);
  for (const extra of ['--path', '--command', '--url', '--target', '--session']) {
    assert.throws(() => buildRequest(['skill', 'install', '--ticket', 'foo', extra, 'x']));
  }
  await assert.rejects(run('a', 'find', '--query', 'tool', '--source', 'public'), /无效/);
  await assert.rejects(run('a', 'find', '--query', 'tool', '--target', '../repo'), /无效/);
  for (const deny of [{ visitorAccess: true }, { codeagentRemote: true }, { purpose: 'teammate-visitor' },
    { autonomous: true }, { hiddenFromSidebar: true }, { status: 'closed' }]) {
    sessions.a = { id: 'a', kind: 'codeagent', ...deny };
    await assert.rejects(run('a', 'find', '--query', 'company-team'));
  }
});

test('查询与落盘之间换了账号、已有同名或超过有效期，不执行下载', async t => {
  const { run, market, ca, cc } = box(t);
  const name = 'agentcenter-skill-finder';
  let writes = 0;
  market._cloud = { status: () => ({ enabled: true }) };
  market._agc = { present: () => true, install: async () => { writes++; throw Error('unexpected'); } };
  const issue = async () => (await run('a', 'find', '--query', name, '--source', 'cloud')).results[0].ticket;
  const install = token => run('a', 'install', '--ticket', token);
  let token = await issue();
  assert(token);
  market.codeagentDir = () => cc;
  await assert.rejects(install(token), /变化|位置/);
  market.codeagentDir = () => ca;
  token = await issue();
  const dest = path.join(ca, 'skills', name);
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'mine.txt'), 'personal');
  await assert.rejects(install(token), /同名/);
  assert.equal(fs.readFileSync(path.join(dest, 'mine.txt'), 'utf8'), 'personal');
  token = await issue();
  const now = Date.now;
  try {
    Date.now = () => now() + 601000;
    await assert.rejects(install(token), /重新查找/);
  } finally { Date.now = now; }
  assert.equal(writes, 0);
});

test('离线有目录时保留可用结果，无技能入口、需登录、扩展不会报装好', async t => {
  const { market, ca } = box(t);
  const item = { id: 'cloud:skill:wiki', name: 'wiki', cloudId: 'wiki', kind: 'skill', source: 'cloud', use: 'ok' };
  const plugin = { ...item, id: 'cloud:extension:wiki', kind: 'extension' };
  market._cloud = { status: () => ({ enabled: true }), search: async () => ({ error: 'offline', needsLogin: true, items: [item, plugin] }) };
  const request = { sid: 'a', kind: 'codeagent', action: 'skill-find', args: { query: 'wiki', source: 'cloud' }, check() {} };
  const r = await invoke(market, request);
  const ticket = r.results.find(x => x.name === 'wiki' && x.kind === 'skill').ticket;
  assert(ticket && r.warnings.some(x => x.includes('登录')));
  assert(!r.results.find(x => x.kind === 'extension').ticket);
  market.cloudInstall = async () => ({ installed: [{ target: 'codeagent', dir: path.join(ca, 'skills/wiki') }] });
  const done = await invoke(market, { ...request, action: 'skill-install', args: { ticket } });
  assert(!done.ok && done.status === 'unverified');
});

test('仅本机普通会话提示对话安装，受限环境和无命令行的后端不提示', () => {
  const { skillGuideFor } = require('../core/skill-plaza/guide');
  assert.match(skillGuideFor({ kind: 'codeagent-resume' }, company).text, /find-skill/);
  assert.match(skillGuideFor({ kind: 'claude' }, company).text, /hub skill install/);
  assert.equal(skillGuideFor({ kind: 'codeagent' }, { target: 'community' }), null);
  for (const key of ['autonomous', 'meetingId', 'codeagentRemote', 'purpose', 'visitorAccess'])
    assert.equal(skillGuideFor({ kind: 'codeagent', [key]: true }, company), null);
  for (const key of ['readOnly', 'hubTeamMember']) {
    const rule = skillGuideFor({ kind: 'codeagent', [key]: true }, company);
    assert.match(rule.text, /hub w3 search/);
    assert.doesNotMatch(rule.text, /hub skill|find-skill|安装/);
  }
  assert.equal(skillGuideFor({ kind: 'codex', nativeCodex: true }, company), null);
  assert.equal(skillGuideFor({ kind: 'deepseek-acp' }, company), null);
});

test('输入插件名时过滤同名技能，录入常用动作和来源仍能命中', () => {
  const rows = [{ name: 'dsh-helper', id: 'a', source: 'cloud', displayName: 'DSH 插件', kind: 'skill' },
    { name: 'dsh-welink', id: 'b', source: 'inner', repoName: 'DSH', kind: 'extension' },
    { name: 'another', id: 'c', source: 'inner', repoName: 'DSH', kind: 'mcp' }];
  for (const query of ['给我装 DSH 插件', 'DSH 插件', '搜一下DSH的插件', 'dsh plugin']) {
    assert.deepEqual(search(rows, query).map(x => x.id), ['b'], query);
  }
  assert.deepEqual(search(rows, 'DSH 连接器').map(x => x.id), ['c']);
  assert.equal(search([{ name: 'message-summary-analysis' }], '有没有汇总群消息的技能').length, 1);
  assert.equal(search([{ name: 'weekly-report' }], '请帮我装一个写周报的技能').length, 1);
  assert.equal(search([{ name: 'dts-cli' }], 'dts-cli').length, 1);
  assert.equal(parseQuery('查 DTS').remote, 'dts');
});

test('从对话装官方技能时先下载到单独目录，安装范围可以是自定义 CodeAgent 目录', async t => {
  const { AgcInstaller } = require('../core/skill-plaza/agentcenter-cloud');
  const { market, run, ca, cc, homeDir } = box(t);
  const account = path.join(homeDir, 'custom');
  fs.mkdirSync(account);
  market.codeagentDir = () => account;
  const name = 'agentcenter-skill-finder';
  const log = [];
  const item = { id: 'cloud:skill:' + name, source: 'cloud', cloudId: name, name, kind: 'skill', use: 'ok' };
  market._cloud = { status: () => ({ enabled: true }), search: async () => ({ items: [item] }) };
  market._agc = new AgcInstaller({ homeDir, findAgc: () => 'agentcenter', env: {}, netEnv: () => ({}),
    compatEnv: () => ({}), nodeDir: () => '', log() {}, run: async (_, args) => {
      log.push(args);
      assert(args.includes('--path') && !args.includes('-g') && args.includes('cac'));
      const dir = path.join(args[args.indexOf('--path') + 1], name);
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(bundle.BUNDLE_FILE, path.join(dir, 'SKILL.md'));
      return { code: 0, out: '', err: '' };
    } });
  const ticket = (await run('a', 'find', '--query', name, '--source', 'cloud')).results[0].ticket;
  const result = await run('a', 'install', '--ticket', ticket);
  assert.equal(result.status, 'written');
  assert.equal(log.length, 1);
  assert(fs.existsSync(path.join(account, 'skills', name, 'SKILL.md')));
  for (const dir of [ca, cc]) assert(!fs.existsSync(path.join(dir, 'skills', name)));
  assert(!fs.existsSync(log[0][log[0].indexOf('--path') + 1]));
});

test('原始链接、邮箱和路径不提交市场，缺失的本机条目不算已装', async t => {
  const { market, run } = box(t);
  for (const input of ['https://example.org/demo', 'c:\\private', 'name@example.org', 'notes\nnew line', '口令=example']) {
    await assert.rejects(run('a', 'find', '--query', input), /简短用途/);
  }
  assert.equal(market.localItems([{ type: 'skill', name: 'gone', sources: [{ agent: 'codeagent', missing: true }] }], new Set()).length, 0);
});

test('员工助手目录与技能原名带数字差异时，一张卡、两个名字都能搜，按原件限制保留委托', async t => {
  const { source, market, run } = box(t);
  const folder = path.join(path.dirname(source), 'itimes-timesheet');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'SKILL.md'), '---\nname: itimes-timesheet-1\ndescription: 工时填报\n---\n# 工时填报\n');
  const { items } = await market.list({ refresh: true });
  const actual = items.find(row => row.name === 'itimes-timesheet-1');
  assert.equal(actual.directoryAlias, 'itimes-timesheet');
  assert(!scenes.curatedPlaceholders(items).some(it => it.name === 'itimes-timesheet'));
  const rows = scenes.mergeByName(items);
  assert.equal(filterItems(rows, { query: '帮我装一个能填工时的技能' })[0].friendlyTitle, '工时填报');
  for (const query of ['itimes-timesheet', 'itimes-timesheet-1', '填工时']) {
    const hit = (await run('a', 'find', '--query', query, '--source', 'weclaw')).results[0];
    assert.equal(hit.name, actual.name);
    assert.equal(actual.use, 'delegate');
    assert.equal(hit.ticket, undefined);
    assert.equal(hit.note, '需要在员工助手内使用');
  }
});

test('指定员工助手不从其他来源代装，DSH 专用插件与同名通用扩展分开', async t => {
  let external = 0;
  const { run } = box(t, { status: () => ({ enabled: true }), search: () => { external++; return { items: [] }; } });
  const rows = scenes.mergeByName([
    { id: 'cloud', source: 'cloud', name: 'office', kind: 'extension', use: 'ok' },
    { id: 'dsh', source: 'inner', repoName: 'DSH', name: 'office', kind: 'extension', dshPlugin: true, use: 'unavailable' },
  ]);
  assert.equal(rows.length, 2);
  assert.deepEqual(search(rows, 'DSH 插件').map(x => x.id), ['dsh']);
  assert.equal(canInstall(rows[1], [{ id: 'dsh', present: true }], 'dsh'), false);
  assert.deepEqual(search([{ id: 'off', source: 'cloud', name: 'weclaw', displayName: '员工助手会议纪要' }], '员工助手 会议纪要'), []);
  // 明确选择本机来源时，登录和联网都不应成为前置条件。
  const searchResults = await run('a', 'find', '--query', '员工助手 会议纪要');
  assert(searchResults.results.length && searchResults.results.every(r => r.source === 'weclaw' && !r.ticket));
  assert.equal(external, 0);
  await assert.rejects(run('a', 'find', '--query', '员工助手 会议纪要', '--source', 'cloud'), /来源/);
});

test('同仓库两个同名文件夹分别展示，不以名字选错目录', () => {
  const pair = ['one','two'].map(id => ({ id, source: 'inner', repoName: 'repo', kind: 'skill',
    use: 'ok', folder: 'skills/' + id + '/team', name: 'team' }));
  assert.deepEqual(scenes.mergeByName(pair).map(x => x.id), ['one', 'two']);
});

test('只移除所选工具的员工助手副本，第二处仍能查到和单独移除', async t => {
  const { market, ca, cc } = box(t);
  const id = 'weclaw:company-team';
  const at = root => fs.existsSync(path.join(root, 'skills/weclaw-company-team/SKILL.md'));
  const wrote = await market.import({ id, targets: ['codeagent', 'claude'], acknowledgeRewrite: true });
  assert.equal(wrote.installed.length, 2);
  await market.remove({ id, targets: ['claude'] });
  assert(at(ca) && !at(cc), '选中 Claude 后不能删除 CodeAgent 副本');
  assert.deepEqual((await market.list({ refresh: true })).items.find(x => x.id === id).installedIn, ['codeagent']);
  for (const targets of [null, [], ['bad'], ['claude'], ['codeagent', 'wrong'], 'codeagent'])
    await assert.rejects(market.remove({ id, targets }), /工具|位置|记录|重新扫描/);
  assert(at(ca));
  await market.remove({ id, targets: ['codeagent'] });
  assert(!at(ca));
});

test('员工助手原先安装的目录已被用户移走，只清理这条失效记录，保留移走的原件', async t => {
  const { market, homeDir, cc } = box(t);
  const id = 'weclaw:company-team';
  const { removalTargets } = require('../renderer/skill-plaza-page');
  const wrote = await market.import({ id, targets: ['claude'], acknowledgeRewrite: true });
  assert.equal(wrote.installed.length, 1);
  const src = path.join(cc, 'skills/weclaw-company-team');
  const moved = path.join(homeDir, 'saved-company-team');
  const before = fs.readFileSync(path.join(src, 'SKILL.md'));
  fs.renameSync(src, moved);
  const read = async () => (await market.list({ refresh: true })).items.find(x => x.id === id);
  const item = await read();
  assert.deepEqual(item.installedIn, []);
  const picked = removalTargets(item);
  assert.deepEqual(picked, ['claude']);
  assert.deepEqual(removalTargets(item, 'codeagent'), []);
  const res = await market.remove({ id, targets: picked });
  assert.deepEqual(res.removed, []);
  assert.notEqual((await read()).use, 'installed');
  assert.deepEqual(fs.readFileSync(path.join(moved, 'SKILL.md')), before);
});

test('员工助手的同名文件夹被替换，记录能定位但不会删除用户的文件', async t => {
  const { market, homeDir, cc } = box(t);
  const id = 'weclaw:company-team';
  const { removalTargets } = require('../renderer/skill-plaza-page');
  await market.import({ id, targets: ['claude'], acknowledgeRewrite: true });
  const src = path.join(cc, 'skills/weclaw-company-team');
  fs.renameSync(src, path.join(homeDir, 'saved-company-team'));
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'my-notes.md'), 'mine');
  const item = (await market.list({ refresh: true })).items.find(x => x.id === id);
  const picked = removalTargets(item);
  assert.deepEqual(picked, ['claude']);
  const res = await market.remove({ id, targets: picked });
  assert.deepEqual(res.removed, []);
  assert.equal(res.kept?.length, 1);
  assert.match(res.reasons[0], /没有删除/);
  assert.equal(fs.readFileSync(path.join(src, 'my-notes.md'), 'utf8'), 'mine');
});

test('只移除所选工具的社区精选副本，技能页与社区共用安装位置', async t => {
  const { market, dataDir, homeDir } = box(t);
  const id = 'skill:pr-review-checklist';
  const row = require('../core/community-plaza/catalog').BUILTIN_ITEMS.find(x => x.id === id);
  const installer = require('../core/community-plaza/installer');
  const wrote = installer.installSkill(row, { homeDir, dataDir, targets: ['codeagent', 'claude'] });
  assert.equal(wrote.installed.length, 2);
  const pick = name => path.join(wrote.installed.find(t => t.target === name).dir, 'SKILL.md');
  const remote = buildItems({ commCat: { items: [{ ...row, source: 'remote' }], installed: {
    [id]: { installed: true, targets: ['codeagent', 'claude'] },
  } } }).find(x => x.id === id);
  const sent = [];
  const ipc = { invoke: async (channel, payload) => {
    sent.push({ channel, payload });
    return { ok: true, data: await market.remove(payload) };
  } };
  await require('../renderer/skill-catalog').removeSkill(ipc, remote, ['claude']);
  assert(fs.existsSync(pick('codeagent')) && !fs.existsSync(pick('claude')));
  assert.deepEqual(sent, [{ channel: 'skill-plaza:remove', payload: { id, targets: ['claude'] } }]);
  assert.deepEqual(remote.installedIn, ['codeagent', 'claude']);
  await market.remove({ id, targets: ['codeagent'] });
  assert(!fs.existsSync(pick('codeagent')));
});

test('整句搜索拆出目标、目录和用途，尾句不参与市场搜索', () => {
  const cases = [
    ['给你自己找个管待办的技能，可以装的话就装上。', '待办事项'],
    ['找能提单的 DSH 插件。', '故障单', 'inner', 'dsh', 'extension'],
    ['给 DSH 装一个能查资料的通用技能。', '内网搜索', '', 'dsh'],
    ['在 Codex 里装个算 Excel 的 skill，别把文档内容发到外面。', 'excel', '', 'codex'],
    ['员工助手里那个能看群聊摘要的，搜出来给我看看。', '消息汇总', 'weclaw'],
    ['找个查公司通讯录的技能。', '查人'],
    ['去内源仓库找找有没有写工作日报的技能，给 Claude 用。', '日报', 'inner', 'claude'],
    ['麻烦把员工助手里面请假的技能装到 CodeAgent。', '请假', 'weclaw', 'codeagent'],
    ['查一下现在我本机装了哪些 PPT 技能，不要再装一份。', 'ppt', 'local'],
  ];
  const misses = [];
  for (const [q, keyword, source = '', target, kind = ''] of cases) {
    const p = parseQuery(q);
    if (p.conflict || p.remote !== keyword || p.source !== source || p.target !== target || p.kind !== kind) misses.push(q);
  }
  assert.deepEqual(misses, []);
  for (const name of ['@x/dsh-plugin', 'ppt', 'excel', '本机备份', '管理平台', '计算器', '通讯录助手']) {
    assert.equal(parseQuery(name).remote, name);
  }
  assert.equal(parseQuery('给 Codex 找能提单的 DSH 插件').conflict, true);
  assert.equal(parseQuery('在 Claude 里查周报技能，给 Codex 用').conflict, true);
  assert.equal(parseQuery('给 Claude 找请假技能，给 Claude Code 用').target, 'claude');
  assert.equal(parseQuery('只查本机已装的会议纪要技能').source, 'local');
  assert.equal(parseQuery('查公司通讯录，先别下载').remote, '查人');
  assert.equal(parseQuery('从官方市场里面搜会议纪要').remote, '会议纪要');
  assert.equal(parseQuery('去内源仓库找 @scope/repo-skill，给 Codex 用').remote, '@scope/repo-skill');
});

test('只查本机时不访问市场，不列远程同名项，不给安装编号', async () => {
  const local = { id: 'local:ppt', source: 'local', name: 'ppt', installedIn: ['codeagent'] };
  const remote = { id: 'cloud:ppt', source: 'cloud', name: 'ppt' };
  const query = '查一下现在我本机装了哪些 PPT 技能，不要再装一份。';
  const rows = [remote, local];
  assert.deepEqual(filterItems(rows, { query }), [local]);
  let reads = 0;
  const market = {
    list: async () => ({ items: rows, targets: [] }),
    cloud: { status() { reads++; return { enabled: false }; } },
  };
  const request = { sid: 'search', kind: 'codeagent', action: 'skill-find', args: { query }, check() {} };
  const found = await invoke(market, request);
  assert.equal(found.matched, 1);
  assert.equal(found.results[0].source, 'local');
  assert.equal(found.results[0].installed, true);
  assert.equal(found.results[0].ticket, undefined);
  await assert.rejects(invoke(market, { ...request, args: { query, source: 'cloud' } }), /来源/);
  assert.equal(reads, 0);
});

test('查本机也包括从员工助手实际装入的技能，保留安装位置并且不签发补装编号', async t => {
  const { run, market } = box(t);
  const found = await run('a', 'find', '--query', 'company-team', '--source', 'weclaw', '--target', 'claude');
  const done = await run('a', 'install', '--ticket', found.results[0].ticket);
  assert.equal(done.target, 'claude');
  const args = ['find', '--query', 'company-team', '--source', 'local'];
  const here = await run('a', ...args, '--target', 'claude');
  const other = await run('a', ...args);
  for (const out of [here, other]) {
    assert.equal(out.matched, 1);
    assert.equal(out.results[0].source, 'weclaw');
    assert.deepEqual(out.results[0].installedIn, ['claude']);
    assert.equal(out.results[0].ticket, undefined);
  }
  assert.equal(here.results[0].installed, true);
  assert.equal(other.results[0].installed, false);
  const typed = await run('a', 'find', '--query', '查一下现在我本机装了哪些 company-team 技能，不要再装一份。');
  assert.deepEqual(typed.results, other.results);
  const batch = await market.list();
  const item = batch.items.find(x => x.name === 'company-team' && x.source === 'weclaw');
  assert.equal(projectCard(item, null, 'claude', true).use, 'installed');
  assert.equal(projectCard(item, null, 'codeagent', true), null);
  assert.equal(projectCard({ ...item, installedIn: [] }, null, '', true), null);
});

test('指定工具的自然语言只搜用途，和命令行指定冲突时不签发安装编号', async t => {
  const { run, ca, cc } = box(t);
  for (const [input, target] of [['给 DSH 找会议纪要插件', 'dsh'], ['帮我给 Claude 装会议纪要技能', 'claude'],
    ['把会议纪要装到 Codex', 'codex'], ['在 CodeAgent 里安装会议纪要', 'codeagent']]) {
    const q = parseQuery(input);
    assert.equal(q.target, target);
    assert.equal(q.q, '会议纪要');
    assert.equal(!!q.dsh, target === 'dsh');
    assert.equal(q.remote, '会议纪要');
  }
  assert.equal(parseQuery('claude-code-review').q, 'claude-code-review');
  const found = await run('a', 'find', '--query', '帮我给 Claude Code 装员工助手的 company-team 技能');
  assert.equal(found.target, 'claude');
  const installed = await run('a', 'install', '--ticket', found.results[0].ticket);
  assert.equal(installed.target, 'claude');
  assert(fs.existsSync(path.join(cc, 'skills', installed.entry, 'SKILL.md')));
  assert(!fs.existsSync(path.join(ca, 'skills', installed.entry)));
  await assert.rejects(run('a', 'find', '--query', '给 Claude 装 company-team', '--target', 'codeagent'), /目标|工具/);
});

test('个人自建 find-skill 随账号同步，新号、旧的托管号都优先用个人版，保留账号独有修改', t => {
  const { ca, cc, homeDir } = box(t);
  const entry = base => path.join(base, 'skills/find-skill/SKILL.md');
  const options = { distribution: company, logger: null, personalDir: ca };
  const old = path.join(homeDir, 'old');
  bundle.syncFindSkill(old, options);
  fs.mkdirSync(path.dirname(entry(ca)), { recursive: true });
  fs.writeFileSync(entry(ca), 'personal-first');
  for (const dest of [cc, old]) {
    bundle.syncAccountSkills(dest, options);
    assert.equal(fs.readFileSync(entry(dest), 'utf8'), 'personal-first');
  }
  fs.writeFileSync(entry(ca), 'personal-second');
  fs.appendFileSync(entry(old), '-custom');
  bundle.syncAccountSkills(cc, options);
  bundle.syncAccountSkills(old, options);
  assert.equal(fs.readFileSync(entry(cc), 'utf8'), 'personal-second');
  assert.equal(fs.readFileSync(entry(old), 'utf8'), 'personal-first-custom');
  const modified = path.join(homeDir, 'linked');
  fs.mkdirSync(modified);
  fs.symlinkSync(path.join(ca, 'skills'), path.join(modified, 'skills'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(bundle.syncFindSkill(cc, { ...options, personalDir: modified }).status, 'preserved');
});

test('补装成功的卡片说明两个位置，保留未执行业务的提醒', () => {
  const { installedSummary, installScope } = require('../renderer/skill-plaza-page');
  const item = { name: 'company-team', source: 'weclaw', kind: 'skill', installedIn: ['claude', 'agents'] };
  const extra = [{ target: 'agents' }];
  assert.equal(installedSummary(item, extra), '已装到 Codex / pi。Claude Code 已有同名技能。请在新会话验证。');
  assert.match(installScope(item, extra), /Claude Code 已装/);
  assert.doesNotMatch(installScope(item, extra), /Claude Code 本次未装/);
  assert.equal(installedSummary(item, [{ target: 'claude' }, ...extra]), '已装到 Claude Code、Codex / pi。请在新会话验证。');
});

test('组队成员只能查找，不能用会话命令给本机安装技能', async t => {
  for (const flag of ['hubTeamMember', 'memberGuard', 'registeredMember']) {
    const { run, sessions, cc } = box(t);
    const find = () => run('a', 'find', '--query', 'company-team', '--source', 'weclaw', '--target', 'claude');
    const { ticket } = (await find()).results[0];
    assert(ticket);
    sessions.a[flag] = true;
    await assert.rejects(run('a', 'install', '--ticket', ticket), /限制|成员/);
    assert(!fs.existsSync(path.join(cc, 'skills', 'weclaw-company-team')));
    const listing = (await find()).results[0];
    assert(listing && !listing.ticket && listing.note);
  }
});

test('指定 DSH 目标查插件只读两个相关目录，公司市场关闭时不访问', async t => {
  const catalog = require('../core/skill-plaza/inner-catalog');
  const old = catalog.readInner;
  t.after(() => { catalog.readInner = old; });
  let only, lookups = 0, enabled = true, official = 0;
  catalog.readInner = async (_center, _signal, _notify, opts) => {
    lookups++; only = opts?.pluginsOnly;
    return { ok: true, items: [
      { source: 'inner', name: 'meeting', displayName: '会议纪要', id: 'dsh', kind: 'extension', repoName: 'DSH', dshPlugin: true, use: 'unavailable' },
      { source: 'inner', name: 'meeting', displayName: '会议纪要', id: 'other', kind: 'extension', repoName: 'other', use: 'unavailable' },
    ] };
  };
  const { run } = box(t, { status: () => ({ enabled }), search: async () => { official++; return { items: [] }; } });
  const read = (...args) => run('a', 'find', '--target', 'dsh', '--query', '会议纪要插件', ...args);
  const response = await read();
  assert.equal(official, 0);
  assert.equal(only, true);
  assert.deepEqual(response.results.map(r => r.origin), ['DSH']);
  await assert.rejects(read('--source', 'cloud'), /来源/);
  enabled = false;
  const off = await read();
  assert.equal(lookups, 1);
  assert.equal(off.results.length, 0);
  assert(off.warnings.some(w => /未启用|未开启/.test(w)));
});

test('原地重拉仍按只读、远程、成员、原生模式判断能否提示安装', () => {
  const { SessionManager } = require('../core/session-manager');
  const { skillGuideFor } = require('../core/skill-plaza/guide');
  for (const item of [
    { memberGuard: true }, { memberReadOnly: true }, { workspaceGuard: true }, { readOnly: true },
    { permissionMode: 'plan' }, { codeagentRemote: true }, { visitorAccess: true },
    { autonomous: true }, { hiddenFromSidebar: true }, { kind: 'codex', nativeCodex: true },
    { kind: 'codex', codexSandbox: 'workspace-write' }, { kind: 'codex', codexSandbox: 'read-only' },
  ]) {
    const flags = { kind: 'codeagent', ...item };
    for (const opts of [flags, SessionManager.teamGuideOpts(flags)]) {
      const rule = skillGuideFor(opts, company);
      if (item.codeagentRemote || item.visitorAccess || item.autonomous || item.hiddenFromSidebar || item.nativeCodex) {
        assert.equal(rule, null, JSON.stringify(item));
      } else {
        assert.match(rule.text, /hub w3 read/, JSON.stringify(item));
        assert.doesNotMatch(rule.text, /hub skill|find-skill|安装/, JSON.stringify(item));
      }
    }
  }
  assert(skillGuideFor(SessionManager.teamGuideOpts({ kind: 'codeagent' }), company));
});

test('关闭组队后仍可使用查找与安装，号池同步不会穿过个人技能保护', t => {
  const { dataDir, ca } = box(t);
  const pool = require('../core/codeagent-pool');
  const id = 'first001', account = pool.accountDir(dataDir, id);
  fs.mkdirSync(pool.poolRoot(dataDir), { recursive: true });
  fs.writeFileSync(path.join(pool.poolRoot(dataDir), 'pool.json'), JSON.stringify({ accounts: [{ id }] }));
  const distribution = { target: 'company', featureEnabled: () => false };
  const startup = bundle.syncCompanySkills || bundle.syncCompanyTeamSkills;
  startup({ dataDir, personalDir: ca, distribution, logger: null });
  for (const d of [ca, account]) {
    assert(fs.existsSync(path.join(d, 'skills/find-skill/SKILL.md')));
    assert(!fs.existsSync(path.join(d, 'skills/company-team/SKILL.md')));
  }
  assert(bundle.managesSkill('find-skill', distribution));
  assert(!bundle.managesSkill('company-team', distribution));
  assert(!bundle.managesSkill('find-skill', { ...distribution, target: 'personal' }));
});

// 真实号池模块只指向本次测试下的空目录，不写入任何登录信息。
function mirror(x, dir, registered = true) {
  const pool = require('../core/codeagent-pool');
  const id = registered ? pool.addAccount(x.dataDir, { personalDir: x.ca }) : 'notadded';
  const copy = path.join(pool.accountDir(x.dataDir, id), 'skills', path.basename(dir));
  fs.cpSync(dir, copy, { recursive: true });
  return copy;
}
const officeKey = 'weclaw:company-team';
async function officeInstall(x, all = false) {
  const r = await x.market.import({ id: officeKey, targets: all ? ['codeagent', 'claude'] : ['codeagent'], acknowledgeRewrite: true });
  return r.installed.find(t => t.target === 'codeagent').dir;
}

test('按位置移除只归档登记号池中完全一致的副本，保留自改、未登记和链接', async t => {
  const x = box(t), dir = await officeInstall(x, true);
  const same = mirror(x, dir), changed = mirror(x, dir), extra = mirror(x, dir), other = mirror(x, dir, false);
  fs.appendFileSync(path.join(changed, 'SKILL.md'), '\n用户改动');
  fs.mkdirSync(path.join(extra, '__pycache__'));
  const linked = mirror(x, dir);
  fs.symlinkSync(other, path.join(linked, 'private'), process.platform === 'win32' ? 'junction' : 'dir');
  const off = path.join(x.dataDir, 'skill-plaza', 'backups');
  await x.market.remove({ id: officeKey, targets: ['claude'], archivePool: true });
  assert(fs.existsSync(dir) && fs.existsSync(same) && !fs.existsSync(off));
  let result;
  const ui = await require('../renderer/skill-catalog').removeSkill({ invoke: async (channel, payload) => {
    assert.equal(channel, 'skill-plaza:remove');
    assert.equal(payload.archivePool, true);
    result = await x.market.remove(payload);
    return { ok: true, data: result };
  } }, { id: officeKey, name: 'company-team' }, ['codeagent']);
  assert.deepEqual(result.poolCopies, { archived: 1, kept: 2, incomplete: 1 });
  assert.match(ui.text, /1 份相同.*2 份.*保留.*无法核实/);
  assert(!fs.existsSync(dir) && !fs.existsSync(same));
  assert(fs.readFileSync(path.join(changed, 'SKILL.md'), 'utf8').includes('用户改动'));
  for (const item of [changed, extra, other, linked]) assert(fs.existsSync(path.join(item, 'SKILL.md')));
  assert.equal(fs.readdirSync(off).length, 1);
  const to = path.join(off, fs.readdirSync(off)[0], path.basename(dir));
  for (const name of ['SKILL.md', '_origin.json']) assert.deepEqual(fs.readFileSync(path.join(to, name)), fs.readFileSync(path.join(other, name)));
});

test('未确认、缺安装标记或主目录删除失败均不触碰号池，损坏登记与备份联接明确报保留', async t => {
  for (const scenario of ['legacy', 'absent', 'identity', 'busy', 'registry', 'linked']) {
    const x = box(t), dir = await officeInstall(x), same = mirror(x, dir);
    const other = path.join(x.homeDir, 'private');
    fs.mkdirSync(other);
    if (scenario === 'identity') fs.unlinkSync(path.join(dir, '_origin.json'));
    if (scenario === 'busy') x.market.fs = { ...fs, rmSync() { throw new Error('文件正被使用'); } };
    if (scenario === 'registry') fs.writeFileSync(path.join(x.dataDir, 'codeagent-pool/pool.json'), '!');
    if (scenario === 'linked') fs.symlinkSync(other, path.join(x.dataDir, 'skill-plaza/backups'), process.platform === 'win32' ? 'junction' : 'dir');
    const reply = await x.market.remove({ id: officeKey, targets: scenario === 'legacy' ? undefined : ['codeagent'], archivePool: scenario !== 'absent' });
    assert.equal(reply.removed.length, ['identity', 'busy'].includes(scenario) ? 0 : 1);
    assert(fs.existsSync(same) && !fs.readdirSync(other).length, scenario);
    if (['registry', 'linked'].includes(scenario)) assert.equal(reply.poolCopies?.incomplete, 1);
    else assert(!reply.poolCopies);
  }
});

test('社区和市场复用同一归档范围，内容校验不通过时不动号池副本', async t => {
  for (const source of ['community', 'cloud', 'inner', 'modified']) {
    const x = box(t);
    let id, dir;
    if (source === 'community') {
      id = 'skill:pr-review-checklist';
      const row = require('../core/community-plaza/catalog').BUILTIN_ITEMS.find(x => x.id === id);
      const { installed } = require('../core/community-plaza/installer').installSkill(row, { homeDir: x.homeDir, dataDir: x.dataDir, targets: ['codeagent'] });
      dir = installed[0].dir;
    } else {
      const name = 'agentcenter-skill-finder';
      dir = path.join(x.ca, 'skills', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(bundle.BUNDLE_FILE, path.join(dir, 'SKILL.md'));
      const ledger = require('../core/skill-plaza/cloud-ledger');
      ledger.recordInstall(x.dataDir, name, [{ target: 'codeagent' }], x.market.targets(), new Set(), { source });
      id = ledger.KEY(name);
      if (source === 'modified') fs.appendFileSync(path.join(dir, 'SKILL.md'), '\n个人改动');
    }
    const copy = mirror(x, dir);
    const reply = await x.market.remove({ id, targets: ['codeagent'], archivePool: true });
    const keep = source === 'modified';
    assert.equal(fs.existsSync(copy), keep, source);
    assert.equal(fs.existsSync(dir), keep, source);
    assert.equal(reply.poolCopies?.archived, keep ? undefined : 1);
  }
});

test('DeepSeek 的历史 Codex 会话和 DSH 会话分别沿用所属工具目录', async t => {
  const { run, sessions } = box(t);
  for (const [kind, target] of [['deepseek', 'codex'], ['deepseek-resume', 'codex'], ['deepseek-claude', 'claude'], ['deepseek-acp', 'dsh']]) {
    sessions.a.kind = kind;
    const found = await run('a', 'find', '--query', 'company-team', '--source', 'weclaw');
    assert.equal(found.target, target, kind);
  }
});

test('官方组件收到含空格的完整绝对暂存目录参数，其他参数的限制保留', async t => {
  const { dataDir } = box(t);
  const { launch, runCmd } = require('../core/skill-plaza/agentcenter-cloud');
  const stage = fs.mkdtempSync(path.join(dataDir, 'temporary space '));
  const dest = fs.mkdtempSync(path.join(stage, 'market-download-'));
  const probe = path.join(stage, 'agentcenter.cmd');
  const args = ['skill', 'add', 'meeting-notes', '--client', 'cac', '--path', dest, '-f'];
  if (process.platform === 'win32') {
    fs.writeFileSync(probe, '@echo off\r\nif not exist "%~7\\." exit /b 20\r\nif not "%~8"=="-f" exit /b 21\r\necho location-ok\r\n');
    const r = await runCmd(probe, args, { timeoutMs: 15000 });
    assert.equal(r.code, 0);
    assert.match(r.out, /location-ok/);
  }
  const capture = { spawnImpl: (_cmd, args) => args, platform: 'win32' };
  const cli = launch(probe, args, capture);
  assert(cli.at(-1).includes('"' + dest + '"'));
  for (const bad of ['relative path', dest + '&who', dest + '"', dest + '%var%', dest + '\tother', dest + '\nnext'])
    assert.throws(() => launch(probe, ['--path', bad], capture), /字符/);
  assert.throws(() => launch(probe, ['--client', 'a b'], capture), /字符/);
});

test('保留口语检索中的群聊摘要和提单，插件结果不会混入通用技能', () => {
  const rows = [
    { name: 'message-summary-analysis', kind: 'skill', source: 'weclaw' },
    { name: 'track', kind: 'extension', dshPlugin: true, source: 'inner', tags: ['问题单'] },
    { name: 'track', kind: 'skill', source: 'inner', tags: ['问题单'] },
  ];
  assert.equal(filterItems(rows, { query: '群聊摘要' })[0].name, 'message-summary-analysis');
  assert.deepEqual(filterItems(rows, { query: '给 DSH 找提单插件' }), [rows[1]]);
  assert.deepEqual(search(rows, '给 DSH 找提问题单插件'), [rows[1]]);
  assert.equal(parseQuery('工单查询').remote, '工单查询');
});

// 取自完整官方目录自查的三类冲突，名称和描述使用非敏感样例。
test('单独输入与类型词相同的英文技能编号也能查到本身，带限定词时仍按指定类型过滤', async t => {
  const item = { id: 'cloud:skill:plugin', name: 'plugin', cloudId: 'plugin', source: 'cloud', kind: 'skill', use: 'ok' };
  const ext = { ...item, id: 'cloud:extension:office', kind: 'extension', name: 'office', cloudId: 'office' };
  const rows = [ext, item];
  assert(search(rows, 'plugin').includes(item));
  assert.deepEqual(search(rows, 'office plugin'), [ext]);
  assert.deepEqual(search(rows, '插件'), [ext]);
  const { run } = box(t, { status: () => ({ enabled: true }), search: async () => ({ items: rows }) });
  const reply = await run('a', 'find', '--source', 'cloud', '--query', 'plugin');
  assert(reply.results.find(r => r.kind === 'skill' && r.name === 'plugin')?.ticket);
  assert(reply.results.filter(r => r.kind === 'extension').every(r => !r.ticket));
});

test('官方同名技能优先于连接器，显式查连接器或扩展时按原类型展示', () => {
  const items = ['mcp', 'extension', 'skill'].map(kind => ({
    name: 'team-review', source: 'cloud', kind, id: 'cloud:' + kind + ':team-review', cloudId: 'team-review', use: 'ok' }));
  assert.equal(filterItems(items, { query: 'team-review' })[0].kind, 'skill');
  assert.deepEqual(filterItems(items, { query: 'team-review MCP' }), [items[0]]);
  assert.deepEqual(filterItems(items, { query: 'team-review 扩展' }), [items[1]]);
});

test('只读版本记录不能借同名可装技能的按钮或移除标记，保留原版本可查', () => {
  const { withCloudResults } = require('../renderer/skill-plaza-page');
  const name = 'team-review', version = name + '@1.2.0';
  const skill = { id: 'cloud:skill:' + name, name, source: 'cloud', cloudId: name, use: 'ok', kind: 'skill' };
  const readOnly = { id: 'readonly:skill:' + version, name: version, source: 'cloud', use: 'unavailable', kind: 'skill' };
  const local = { ...skill, source: 'local', use: 'installed', id: 'local:' + name, installedIn: ['codeagent'], cloudRemovableId: skill.id };
  const cards = buildItems({ cloudItems: [skill, readOnly] });
  const result = filterItems(cards, { query: version })[0];
  assert.equal(result.id, readOnly.id);
  assert.equal(canInstall(result, [{ id: 'codeagent', present: true }], 'codeagent'), false);
  assert.equal(cards.length, 2);
  assert.deepEqual(withCloudResults([skill], [readOnly], [local]), [skill, readOnly]);
  assert.deepEqual(withCloudResults([], [readOnly], [local]), [readOnly]);
  assert.equal(scenes.nameKey(version), name);
});

test('从当前工具盘点全部已装时，保留只装在其他工具的来源和位置，不给补装编号', async () => {
  let reads = 0;
  const market = {
    list: async () => ({ targets: [], items: [
      { id: 'weclaw:meeting', source: 'weclaw', name: 'meeting', installedIn: ['claude'] },
      { id: 'local:report', source: 'local', name: 'report', installedIn: ['agents'] },
      { id: 'inner:read', source: 'inner', name: 'read', installedIn: ['dsh', 'codeagent'] },
      { id: 'cloud:other', source: 'cloud', name: 'other', installedIn: [] },
    ] }),
    cloud: { status() { reads++; throw Error('盘点不应访问市场'); } },
  };
  for (const input of ['本机已装', '只查本机已装', '我本机装了哪些', '本机有哪些', '我装了哪些技能']) {
    const { action, args } = buildRequest(['skill', 'find', '--query', input, '--source', 'local']);
    const found = await invoke(market, { sid: 'list', kind: 'codeagent', action, args, check() {} });
    assert.equal(found.matched, 3, input);
    assert.equal(found.results.length, 3);
    assert.deepEqual(found.results.map(x => x.name).sort(), ['meeting', 'read', 'report']);
    const meeting = found.results.find(x => x.name === 'meeting');
    assert(!meeting.installed && meeting.source === 'weclaw');
    assert.deepEqual(meeting.installedIn, ['claude']);
    assert.deepEqual(found.results.find(x => x.name === 'report').installedIn, ['codex']);
    assert(found.results.find(x => x.name === 'read').installed);
    assert(found.results.every(x => !x.ticket));
    assert.equal(found.nextOffset, undefined);
  }
  assert.equal(reads, 0);
});

test('本机已装超过八项可列出和续查，跨市场排序稳定、无重复，普通搜索仍只给八个候选', async () => {
  const entries = Array.from({ length: 69 }, (_, i) => ({
    id: 'id' + i, name: 'skill-' + i, source: ['weclaw', 'cloud', 'inner', 'local'][i % 4],
    installedIn: [['codeagent'], ['claude'], ['agents'], ['dsh']][i % 4], description: '不需要带回说明',
  }));
  let flip = false;
  const market = { list: async () => ({ targets: [], items: (flip = !flip) ? entries.slice() : entries.slice().reverse() }) };
  const find = args => invoke(market, { sid: 'scan', kind: 'codeagent', action: 'skill-find', args, check() {} });
  const cmd = ['skill', 'find', '--query', '本机已装', '--source', 'local'];
  const page1 = await find(buildRequest(cmd).args);
  assert.equal(page1.matched, 69);
  assert.equal(page1.results.length, 50);
  assert.equal(page1.nextOffset, 50);
  const page2 = await find(buildRequest([...cmd, '--offset', String(page1.nextOffset)]).args);
  assert.equal(page2.matched, 69);
  assert.equal(page2.nextOffset, undefined);
  const all = page1.results.concat(page2.results);
  assert.deepEqual(all.map(x => x.name).sort(), entries.map(x => x.name).sort());
  assert(all.every(x => x.source && x.installedIn.length && !x.description && !x.ticket));
  assert.equal((await find({ query: 'skill-' })).results.length, 8);
  for (const offset of [-1, '50', 1.2, false, Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(find({ query: '本机已装', source: 'local', offset }));
  await assert.rejects(find({ query: '使用', source: 'weclaw', offset: 5 }));
  for (const bad of ['1.3', 'none', '20x']) assert.throws(() => buildRequest([...cmd, '--offset', bad]));
});
