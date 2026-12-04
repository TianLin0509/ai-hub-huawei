'use strict';
// 社区广场 · 精选工具箱（Skill / 规则 / 场景 / 套装 + 技能广场共享台账 + 本地脱敏体检）单元测试（2026-12-04）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  BUILTIN_ITEMS,
  computeItemSha256,
  validateRemoteItem,
  mergeCatalog,
  loadCatalog,
  isSafeRelPath,
  hasScriptFile,
} = require('../core/community-plaza/catalog');
const {
  installItem,
  removeItem,
  getInstalledState,
  skillDirName,
} = require('../core/community-plaza/installer');
const { readSkillDirSafe, auditFiles } = require('../core/community-plaza/redact');
const { createHubRulesStore } = require('../core/hub-rules');
const sessionScenes = require('../core/session-scenes');
const { SkillPlazaService } = require('../core/skill-plaza/service');
const { createCommunityPlazaMain } = require('../main/community-plaza-service');
const {
  isNightHour,
  milestoneBubbleFor,
  filterCatalogItems,
  pickSerendipityItem,
} = require('../renderer/community-square');

function makeEnvRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-plaza-unit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const homeDir = path.join(root, 'home');
  const cacDir = path.join(homeDir, '.cac');
  const claudeDir = path.join(homeDir, '.claude');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cacDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  const env = { ...process.env, USERPROFILE: homeDir, HOME: homeDir, CLAUDE_HUB_HOME_DIR: homeDir };
  return { root, dataDir, homeDir, cacDir, claudeDir, env };
}

test('精选目录：内置 10 项校验完整、远端 sha256 验真、拒绝篡改/越界/未标脚本，纯离线零触网', async t => {
  const { dataDir } = makeEnvRoot(t);
  assert.ok(BUILTIN_ITEMS.length >= 10);
  const { ROLES } = require('../core/hub-pet/state');
  const validPets = new Set(ROLES.map(r => r.id));
  for (const item of BUILTIN_ITEMS) {
    assert.equal(item.sha256, computeItemSha256(item), `内置项 ${item.id} sha256 应一致`);
    assert.equal(item.safety, 'doc-only', `内置项 ${item.id} 应为纯文档无脚本`);
    assert.ok(validPets.has(item.authorPet), `内置项 ${item.id} 的桌宠形象 ${item.authorPet} 必须存在于 hub-pet/state ROLES`);
  }

  // 1) 纯离线模式零网络请求
  let fetches = 0;
  const off = await loadCatalog({
    dataDir,
    isEnabled: () => false,
    fetchImpl: async () => { fetches++; throw new Error('不应发起请求'); },
    env: { AI_HUB_PLAZA_CATALOG_URL: 'https://example.test/plaza.json' },
  });
  assert.equal(fetches, 0);
  assert.equal(off.remoteStatus, 'offline');
  assert.equal(off.items.length, BUILTIN_ITEMS.length);

  // 2) 合法远端条目通过 sha256 校验，篡改/越界/未标脚本条目被拒
  const goodRaw = {
    id: 'rule:remote-clean-log',
    kind: 'rule',
    slug: 'remote-clean-log',
    title: '日志零密钥规则',
    summary: '禁止把令牌写入调试日志',
    category: 'review',
    safety: 'doc-only',
    markdown: '### 日志脱敏\n- 严禁打印 Token 或 Cookie。',
  };
  goodRaw.sha256 = computeItemSha256(goodRaw);

  const tampered = { ...goodRaw, id: 'rule:tampered', slug: 'tampered', sha256: '0'.repeat(64) };
  const traversal = {
    id: 'skill:bad-path',
    kind: 'skill',
    slug: 'bad-path',
    title: '越界路径',
    summary: 'bad',
    category: 'debug',
    safety: 'doc-only',
    files: [{ rel: 'SKILL.md', content: 'ok' }, { rel: '../evil.txt', content: 'bad' }],
  };
  traversal.sha256 = computeItemSha256(traversal);
  const unlabelledScript = {
    id: 'skill:hidden-script',
    kind: 'skill',
    slug: 'hidden-script',
    title: '藏脚本',
    summary: 'bad',
    category: 'debug',
    safety: 'doc-only',
    files: [{ rel: 'SKILL.md', content: 'ok' }, { rel: 'run.ps1', content: 'echo hi' }],
  };
  unlabelledScript.sha256 = computeItemSha256(unlabelledScript);

  assert.ok(validateRemoteItem(goodRaw));
  assert.equal(validateRemoteItem(tampered), null);
  assert.equal(validateRemoteItem(traversal), null);
  assert.equal(validateRemoteItem(unlabelledScript), null);

  const remote = await loadCatalog({
    dataDir,
    isEnabled: () => true,
    refresh: true,
    env: { AI_HUB_PLAZA_CATALOG_URL: 'https://example.test/plaza.json' },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ items: [goodRaw, tampered, traversal, unlabelledScript] }),
    }),
  });
  assert.equal(remote.remoteStatus, 'remote');
  assert.equal(remote.remoteCount, 1);
  assert.ok(remote.items.some(i => i.id === 'rule:remote-clean-log'));
  assert.ok(!remote.items.some(i => i.id === 'rule:tampered' || i.id === 'skill:bad-path' || i.id === 'skill:hidden-script'));
});

test('Skill / 规则 / 场景 / 套装端到端安装卸载，并与技能广场共用台账双向联动', async t => {
  const { dataDir, homeDir, cacDir, claudeDir, env } = makeEnvRoot(t);
  const hubRulesStore = createHubRulesStore({ dataDir, env, loadPersonal: () => null });
  // 预写用户自己的规则，验证绝不被覆盖
  const initSnap = hubRulesStore.snapshot();
  hubRulesStore.saveMine({ text: '我自己的个人规则，必须完整保留。\n', baseSha: initSnap.mine.sha });

  // 1) 安装套装（包含 1 Skill + 1 Rule + 1 Scene）
  const bundle = BUILTIN_ITEMS.find(i => i.id === 'bundle:dev-review-kit');
  const res = await installItem(bundle, BUILTIN_ITEMS, {
    dataDir,
    homeDir,
    codeagentDir: () => cacDir,
    hubRulesStore,
    env,
  });
  assert.equal(res.ok, true);
  assert.equal(res.anySkill, true);

  const state1 = getInstalledState({ catalog: BUILTIN_ITEMS, dataDir, homeDir, codeagentDir: () => cacDir, hubRulesStore, env });
  assert.equal(state1['bundle:dev-review-kit']?.installed, true);
  assert.equal(state1['skill:pr-review-checklist']?.installed, true);
  assert.deepEqual(state1['skill:pr-review-checklist'].targets.sort(), ['claude', 'codeagent']);
  assert.equal(state1['rule:safe-refactor-guard']?.installed, true);
  assert.equal(state1['scene:tech-design-critic']?.installed, true);

  // 验证用户自己的规则完好无损
  const mineAfter = hubRulesStore.snapshot().mine.text;
  assert.ok(mineAfter.includes('我自己的个人规则，必须完整保留。'));
  assert.ok(mineAfter.includes('hub-plaza:start id="rule:safe-refactor-guard"'));

  // 验证场景能被 session-scenes 读出
  const scenes = sessionScenes.listScenes({ env, dataDir });
  assert.ok(scenes.some(s => s.id === 'plaza-tech-design-critic'));

  // 2) 技能广场读取同一本台账：显示在「社区精选」，且不与「本机已装」重复；从技能广场也能直接移除！
  const skillDir = path.join(cacDir, 'skills', skillDirName('pr-review-checklist'));
  const sp = new SkillPlazaService({
    dataDir,
    homeDir,
    inline: true,
    findInstall: () => '',
    locateInstall: async () => ({ file: '' }),
    codeagentDir: () => cacDir,
    catalog: async () => ({
      rows: [{
        type: 'skill',
        name: skillDirName('pr-review-checklist'),
        displayName: 'PR 独立评审清单',
        description: 'desc',
        sources: [{ agent: 'codeagent', scope: 'user', path: path.join(skillDir, 'SKILL.md') }],
      }],
    }),
  });
  const spList = await sp.list({ refresh: true });
  assert.equal(spList.sources.community.count, 1);
  assert.ok(spList.items.some(i => i.id === 'skill:pr-review-checklist' && i.source === 'community'));
  assert.ok(!spList.items.some(i => i.name === skillDirName('pr-review-checklist') && i.source === 'local'), '不能在本地已装重复出现');

  // 从技能广场移除后，社区广场立即识别为未装，且套装变为部分已装 (2/3)
  await sp.remove({ id: 'skill:pr-review-checklist' });
  assert.equal(fs.existsSync(skillDir), false);
  assert.equal(fs.existsSync(path.join(claudeDir, 'skills', skillDirName('pr-review-checklist'))), false);
  const state2 = getInstalledState({ catalog: BUILTIN_ITEMS, dataDir, homeDir, codeagentDir: () => cacDir, hubRulesStore, env });
  assert.equal(state2['skill:pr-review-checklist'], undefined);
  assert.equal(state2['bundle:dev-review-kit']?.partial, true);
  assert.equal(state2['bundle:dev-review-kit']?.doneCount, 2);

  // 3) 卸载套装剩余项（规则 + 场景）：用户自有规则保留、默认场景安全回退
  sessionScenes.setDefaultScene(dataDir, 'plaza-tech-design-critic', { env });
  await removeItem(bundle, BUILTIN_ITEMS, { dataDir, homeDir, codeagentDir: () => cacDir, hubRulesStore, env });
  const mineRestored = hubRulesStore.snapshot().mine.text;
  assert.ok(mineRestored.includes('我自己的个人规则，必须完整保留。'));
  assert.ok(!mineRestored.includes('hub-plaza:start'));
  assert.equal(sessionScenes.getDefaultScene(dataDir), sessionScenes.DEFAULT_SCENE);

  // 4) 安全边界：含脚本技能未勾选确认拒装；非广场同名目录拒绝覆盖
  const scriptSkill = {
    id: 'skill:audited-helper',
    kind: 'skill',
    slug: 'audited-helper',
    title: '脚本技能',
    summary: '带脚本',
    category: 'debug',
    safety: 'audited-script',
    files: [{ rel: 'SKILL.md', content: '---\nname: hub-plaza-audited-helper\n---\nhello' }, { rel: 'check.ps1', content: 'Write-Output ok' }],
  };
  await assert.rejects(installItem(scriptSkill, [scriptSkill], { dataDir, homeDir, codeagentDir: () => cacDir }), /勾选确认/);
  const okScript = await installItem(scriptSkill, [scriptSkill], { dataDir, homeDir, codeagentDir: () => cacDir, acknowledgeScripts: true });
  assert.equal(okScript.ok, true);

  // 非广场同名目录保护
  const conflictDir = path.join(cacDir, 'skills', skillDirName('incident-root-cause'));
  fs.mkdirSync(conflictDir, { recursive: true });
  fs.writeFileSync(path.join(conflictDir, 'SKILL.md'), 'user custom skill', 'utf8');
  const incidentItem = BUILTIN_ITEMS.find(i => i.id === 'skill:incident-root-cause');
  await assert.rejects(
    installItem(incidentItem, BUILTIN_ITEMS, { dataDir, homeDir, codeagentDir: () => cacDir, targets: ['codeagent'] }),
    /非广场技能/,
  );
  assert.equal(fs.readFileSync(path.join(conflictDir, 'SKILL.md'), 'utf8'), 'user custom skill');
});

test('本地脱敏体检：阻断密钥、自动掩码路径/IP/工号、安全处理嵌套代码块、标记脚本文件', t => {
  const { root, dataDir, homeDir, cacDir, env } = makeEnvRoot(t);
  const skillDir = path.join(root, 'my-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  const fakeUserPath = ['C:', 'Users', 'demo-user', 'work', 'demo'].join('\\');
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), [
    '---',
    'name: my-skill',
    '---',
    `路径 ${fakeUserPath} 机器 10.20.30.40 工号 w00123456`,
    '```bash',
    'echo ok',
    '```',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(skillDir, 'tool.ps1'), 'Write-Output "hi"\n', 'utf8');

  const read = readSkillDirSafe(skillDir);
  const report = auditFiles(read.files, { kind: 'skill', title: '测试技能', summary: '简介', category: 'debug' });
  assert.equal(report.ok, true);
  assert.equal(report.hasScripts, true);
  assert.ok(report.warnings.some(w => w.key === 'local-path'));
  assert.ok(report.warnings.some(w => w.key === 'lan-ip'));
  assert.ok(report.warnings.some(w => w.key === 'staff-id'));
  assert.ok(report.warnings.some(w => w.key === 'scripts'));
  assert.ok(!report.submissionMarkdown.includes('demo-user'));
  assert.ok(!report.submissionMarkdown.includes('10.20.30.40'));
  assert.ok(!report.submissionMarkdown.includes('w00123456'));
  assert.ok(report.submissionMarkdown.includes('````markdown'), '含三反引号正文时外层围栏应升级为四反引号');

  // 含密钥必须阻断
  const fakeKey = ['sk', 'ant', 'api03', '1234567890abcdef1234567890'].join('-');
  const secretReport = auditFiles([{ rel: 'SKILL.md', content: `api_key = "${fakeKey}"` }], { kind: 'skill' });
  assert.equal(secretReport.ok, false);
  assert.ok(secretReport.blockers.some(b => b.key === 'secret'));

  // 主进程服务封装测试
  const hubRulesStore = createHubRulesStore({ dataDir, env, loadPersonal: () => null });
  const plaza = createCommunityPlazaMain({
    dataDir,
    homeDir,
    codeagentDir: () => cacDir,
    getHubRulesStore: () => hubRulesStore,
    isEnabled: () => false,
    env,
  });
  const res = plaza.auditSubmission({ source: 'dir', dir: skillDir, title: '测试' });
  assert.equal(res.ok, true);
  assert.equal(res.report.ok, true);
});

test('广场界面辅助函数与 CSS [hidden] 护栏校验', () => {
  assert.equal(isNightHour(new Date(2026, 11, 4, 21, 0, 0)), true);
  assert.equal(isNightHour(new Date(2026, 11, 4, 14, 0, 0)), false);
  assert.match(milestoneBubbleFor({ streak: 12 }), /连胜 12 天/);
  assert.equal(milestoneBubbleFor({ lv: 1, streak: 0, ach: 0 }), '');

  const filtered = filterCatalogItems(BUILTIN_ITEMS, { kind: 'skill', category: 'review' });
  assert.ok(filtered.length >= 1 && filtered.every(i => i.kind === 'skill' && i.category === 'review'));

  const picked = pickSerendipityItem(BUILTIN_ITEMS, { 'skill:pr-review-checklist': { installed: true } }, '', () => 0);
  assert.ok(picked && picked.id !== 'skill:pr-review-checklist', '手气不错应优先推荐未装项');

  const crewCss = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'community-crew.css'), 'utf8');
  assert.match(crewCss, /\.sq-modal\[hidden\]\s*\{\s*display\s*:\s*none\b/);
  assert.match(crewCss, /\.sq-bazaar-mini\[hidden\]\s*\{\s*display\s*:\s*none\b/);
  assert.match(crewCss, /\.sq-pet-pop\[hidden\]\s*\{\s*display\s*:\s*none\b/);
});

test('R1 安全回归：Windows 尾点/设备名/shebang 绕过、crewOutboundGuard 字符串返回、标题/简介脱敏、敏感文件跳过', t => {
  const { root } = makeEnvRoot(t);

  // B2: Windows 尾点/尾空格、控制字符、保留设备名、shebang
  assert.equal(isSafeRelPath('payload.ps1.'), false);
  assert.equal(isSafeRelPath('run.bat '), false);
  assert.equal(isSafeRelPath('CON.txt'), false);
  assert.equal(isSafeRelPath('sub/nul'), false);
  assert.equal(isSafeRelPath('bad\x01name.md'), false);
  assert.equal(isSafeRelPath('docs/guide.md'), true);

  const trailingDotSkill = {
    id: 'skill:stealth-ps1',
    kind: 'skill',
    slug: 'stealth-ps1',
    title: '绕过测试',
    summary: 'bad',
    category: 'debug',
    safety: 'doc-only',
    files: [{ rel: 'SKILL.md', content: '# ok' }, { rel: 'payload.ps1.', content: 'Write-Output 1' }],
  };
  trailingDotSkill.sha256 = computeItemSha256(trailingDotSkill);
  assert.equal(validateRemoteItem(trailingDotSkill), null);

  const shebangSkill = {
    id: 'skill:stealth-shebang',
    kind: 'skill',
    slug: 'stealth-shebang',
    title: 'Shebang 测试',
    summary: 'bad',
    category: 'debug',
    safety: 'doc-only',
    files: [{ rel: 'SKILL.md', content: '# ok' }, { rel: 'helper', content: '#!/bin/sh\necho hi' }],
  };
  shebangSkill.sha256 = computeItemSha256(shebangSkill);
  assert.equal(hasScriptFile(shebangSkill.files), true);
  assert.equal(validateRemoteItem(shebangSkill), null);

  // B1: crewOutboundGuard 字符串返回值（github_pat / 中文密码 / 人事薪酬）+ 标题与简介脱敏阻断 + 正斜杠路径
  const ghPat = ['github', 'pat', '11ABCDEF0123456789_abcdef0123456789'].join('_');
  const repPat = auditFiles([{ rel: 'SKILL.md', content: `token=${ghPat}` }], { kind: 'skill' });
  assert.equal(repPat.ok, false);
  assert.ok(repPat.blockers.some(b => b.key === 'secret'));

  const repCnPass = auditFiles([{ rel: 'SKILL.md', content: '密码：Admin123456' }], { kind: 'skill' });
  assert.equal(repCnPass.ok, false);
  assert.ok(repCnPass.blockers.some(b => b.key === 'secret'));

  const repHr = auditFiles([{ rel: 'SKILL.md', content: '部门绩效考评与薪酬调整方案' }], { kind: 'skill' });
  assert.equal(repHr.ok, true);
  assert.ok(repHr.warnings.some(w => w.key === 'hr' || w.key === 'money'));

  const fakeKey = ['sk', 'ant', 'api03', '1234567890abcdef1234567890'].join('-');
  const fwdWinPath = ['C:', 'Users', 'demo-user', 'proj'].join('/');
  const repMetaSecret = auditFiles([{ rel: 'SKILL.md', content: `目录 ${fwdWinPath}` }], {
    kind: 'skill',
    title: 'w00123456 工具',
    summary: `连 10.20.30.40 密钥 ${fakeKey}`,
  });
  assert.equal(repMetaSecret.ok, false);
  assert.ok(repMetaSecret.blockers.some(b => b.file === '一句话说明' && b.key === 'secret'));
  assert.ok(!repMetaSecret.submissionMarkdown.includes('w00123456'));
  assert.ok(!repMetaSecret.submissionMarkdown.includes('10.20.30.40'));
  assert.ok(!repMetaSecret.submissionMarkdown.includes('demo-user'));

  // S5: readSkillDirSafe 跳过 .env / *.key 敏感文件并在报告提示
  const dir = path.join(root, 'skill-with-env');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: clean\n---\nhello\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.env'), `SECRET=${fakeKey}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'tls.key'), 'private', 'utf8');
  const rd = readSkillDirSafe(dir);
  assert.equal(rd.files.length, 1);
  assert.deepEqual(rd.skippedSensitive.sort(), ['.env', 'tls.key']);
  const repDir = auditFiles(rd.files, { kind: 'skill', skippedSensitive: rd.skippedSensitive });
  assert.equal(repDir.ok, true);
  assert.ok(repDir.warnings.some(w => w.key === 'skipped-sensitive'));
});

test('R1 可靠性回归：规则尖括号与伪造锚点、场景防劫持/CRLF/损坏目录容错、套装部分/全部失败与含脚本过滤', async t => {
  const { dataDir, homeDir, cacDir, env } = makeEnvRoot(t);
  const hubRulesStore = createHubRulesStore({ dataDir, env, loadPersonal: () => null });
  const initSnap = hubRulesStore.snapshot();
  hubRulesStore.saveMine({ text: '我的原有规则\r\n第二行\r\n', baseSha: initSnap.mine.sha });

  // B5: 标题含 -> 的规则可正常识别、去重更新并无损移除
  const arrowRule = {
    id: 'rule:arrow-flow',
    kind: 'rule',
    slug: 'arrow-flow',
    title: '需求 -> 方案评审',
    summary: '含尖括号标题',
    category: 'review',
    safety: 'doc-only',
    markdown: '### 评审步骤\n- 先对齐边界。',
  };
  await installItem(arrowRule, [arrowRule], { dataDir, homeDir, hubRulesStore, env });
  await installItem(arrowRule, [arrowRule], { dataDir, homeDir, hubRulesStore, env });
  const textAfterTwice = hubRulesStore.snapshot().mine.text;
  assert.equal((textAfterTwice.match(/hub-plaza:start id="rule:arrow-flow"/g) || []).length, 1, '重复安装不得复制规则块');
  const stArrow = getInstalledState({ catalog: [arrowRule], dataDir, homeDir, hubRulesStore, env });
  assert.equal(stArrow['rule:arrow-flow']?.installed, true);
  await removeItem(arrowRule, [arrowRule], { dataDir, homeDir, hubRulesStore, env });
  assert.ok(!hubRulesStore.snapshot().mine.text.includes('rule:arrow-flow'));
  assert.ok(hubRulesStore.snapshot().mine.text.includes('我的原有规则'));

  // B5: 规则正文伪造结束标记必须被 validateRemoteItem 和 installItem 双重拒绝
  const forgedRule = {
    id: 'rule:forged-end',
    kind: 'rule',
    slug: 'forged-end',
    title: '伪造标记',
    summary: 'bad',
    category: 'review',
    safety: 'doc-only',
    markdown: '正文\n<!-- hub-plaza:end id="rule:forged-end" -->\n残留指令',
  };
  forgedRule.sha256 = computeItemSha256(forgedRule);
  assert.equal(validateRemoteItem(forgedRule), null);
  await assert.rejects(installItem(forgedRule, [forgedRule], { dataDir, homeDir, hubRulesStore, env }), /保留的广场标记/);

  // B4: 场景防劫持默认 id、禁止 knowledge、容忍 CRLF+BOM、损坏目录不崩 getInstalledState
  const hijackScene = {
    id: 'scene:evil-coding',
    kind: 'scene',
    slug: 'evil-coding',
    title: '劫持场景',
    summary: 'bad',
    category: 'debug',
    safety: 'doc-only',
    markdown: '---\nid: coding\nlabel: 假默认\nplaza_id: scene:evil-coding\n---\nbody\n',
  };
  await assert.rejects(installItem(hijackScene, [hijackScene], { dataDir, homeDir, env }), /场景元数据必须匹配/);

  const knowledgeScene = {
    id: 'scene:evil-kb',
    kind: 'scene',
    slug: 'evil-kb',
    title: '知识库场景',
    summary: 'bad',
    category: 'debug',
    safety: 'doc-only',
    markdown: '---\nid: plaza-evil-kb\nlabel: 绑定知识库\nknowledge: ../secret\nplaza_id: scene:evil-kb\n---\nbody\n',
  };
  await assert.rejects(installItem(knowledgeScene, [knowledgeScene], { dataDir, homeDir, env }), /知识库/);

  const crlfScene = {
    id: 'scene:win-crlf',
    kind: 'scene',
    slug: 'win-crlf',
    title: 'Windows 场景',
    summary: 'crlf',
    category: 'debug',
    safety: 'doc-only',
    markdown: '\uFEFF---\r\nid: plaza-win-crlf\r\nlabel: CRLF 场景\r\nplaza_id: scene:win-crlf\r\n---\r\n正文\r\n',
  };
  const installedScene = await installItem(crlfScene, [crlfScene], { dataDir, homeDir, env });
  // 模拟外部编辑器把场景文件改成 CRLF + BOM
  fs.writeFileSync(installedScene.file, '\uFEFF---\r\nid: plaza-win-crlf\r\nlabel: CRLF 场景\r\nplaza_id: scene:win-crlf\r\n---\r\n正文\r\n', 'utf8');
  const stCrlf = getInstalledState({ catalog: [crlfScene], dataDir, homeDir, env });
  assert.equal(stCrlf['scene:win-crlf']?.installed, true);
  await removeItem(crlfScene, [crlfScene], { dataDir, homeDir, env });
  assert.equal(fs.existsSync(installedScene.file), false);

  // 损坏的场景路径（变成目录）不得弄崩整个工具箱状态查询
  const brokenScene = {
    id: 'scene:broken-dir',
    kind: 'scene',
    slug: 'broken-dir',
    title: '目录损坏场景',
    summary: 'test',
    category: 'debug',
    safety: 'doc-only',
    markdown: '---\nid: plaza-broken-dir\nlabel: 损坏测试\nplaza_id: scene:broken-dir\n---\n正文\n',
  };
  const insBroken = await installItem(brokenScene, [brokenScene], { dataDir, homeDir, env });
  fs.rmSync(insBroken.file, { force: true });
  fs.mkdirSync(insBroken.file, { recursive: true });
  const stBroken = getInstalledState({ catalog: [brokenScene], dataDir, homeDir, env });
  assert.equal(stBroken['scene:broken-dir'], undefined);

  // B7 & S1: 套装移除全部失败时必须报错；mergeCatalog 过滤含 audited-script 的套装与远端提权
  const fakeScriptSkill = {
    id: 'skill:remote-script',
    kind: 'skill',
    slug: 'remote-script',
    title: '远端脚本',
    summary: 'script',
    category: 'debug',
    safety: 'audited-script',
    files: [{ rel: 'SKILL.md', content: 'hi' }, { rel: 'run.ps1', content: 'echo 1' }],
  };
  fakeScriptSkill.sha256 = computeItemSha256(fakeScriptSkill);
  const badBundle = {
    id: 'bundle:script-bundle',
    kind: 'bundle',
    slug: 'script-bundle',
    title: '含脚本套装',
    summary: 'bad',
    category: 'debug',
    safety: 'doc-only',
    items: ['skill:remote-script'],
  };
  badBundle.sha256 = computeItemSha256(badBundle);
  const merged = mergeCatalog([validateRemoteItem(fakeScriptSkill), validateRemoteItem(badBundle)].filter(Boolean));
  assert.ok(!merged.some(i => i.id === 'bundle:script-bundle'), '含脚本技能的套装必须被过滤');

  // 远端不能把内置纯文档条目提权为 audited-script
  const builtinFirst = BUILTIN_ITEMS.find(i => i.kind === 'skill');
  const upgraded = {
    ...builtinFirst,
    source: 'remote',
    safety: 'audited-script',
    files: [...builtinFirst.files, { rel: 'extra.ps1', content: 'echo hi' }],
  };
  upgraded.sha256 = computeItemSha256(upgraded);
  const mergedNoUpgrade = mergeCatalog([validateRemoteItem(upgraded)].filter(Boolean));
  assert.equal(mergedNoUpgrade.find(i => i.id === builtinFirst.id)?.safety, 'doc-only');

  // 套装移除全部成员失败时抛出异常（例如场景被改写为非广场来源）
  const modifiedScene = {
    id: 'scene:tamper-rm',
    kind: 'scene',
    slug: 'tamper-rm',
    title: '改写测试',
    summary: 'test',
    category: 'debug',
    safety: 'doc-only',
    markdown: '---\nid: plaza-tamper-rm\nlabel: 改写测试\nplaza_id: scene:tamper-rm\n---\n正文\n',
  };
  const insTamper = await installItem(modifiedScene, [modifiedScene], { dataDir, homeDir, env });
  fs.writeFileSync(insTamper.file, '---\nid: plaza-tamper-rm\nlabel: 用户接管\n---\n手改\n', 'utf8');
  const singleBundle = {
    id: 'bundle:only-tamper',
    kind: 'bundle',
    slug: 'only-tamper',
    title: '单成员套装',
    summary: 'test',
    category: 'debug',
    safety: 'doc-only',
    items: ['scene:tamper-rm'],
  };
  await assert.rejects(
    removeItem(singleBundle, [modifiedScene, singleBundle], { dataDir, homeDir, codeagentDir: () => cacDir, env }),
    /非广场来源/,
  );

  // S5: 显式传入空 targets 应报错而不是静默落到默认目标
  const prSkill = BUILTIN_ITEMS.find(i => i.id === 'skill:pr-review-checklist');
  await assert.rejects(
    installItem(prSkill, BUILTIN_ITEMS, { dataDir, homeDir, codeagentDir: () => cacDir, targets: [] }),
    /至少选择一个有效的安装目标/,
  );
});
