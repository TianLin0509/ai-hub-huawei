'use strict';
// 精简 / 标准再提速（2026-12-13 产品负责人定）：
//  1) 卡片 CodeAgent 后台环境加 WINELOADERNOEXEC=1——Git Bash 登录 shell 不再加载 Git 自带补全与提示符，
//     CodeAgent 每条命令前 source 的 shell 快照从 51 个函数降到 2 个（黄区 1.2616.01 实测每条命令 5.2 → 2.5 秒）；
//  2) 精简默认低思考档（标准沿用 AI 默认 high），没带思考档的建会话路径也按任务档补。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const serve = require('../core/codeagent-serve');
const defaults = require('../core/session-creation-defaults');

test('卡片后台环境：Windows 上补 WINELOADERNOEXEC=1；非 Windows、用户自己设过、显式关闭时都不动', t => {
  const old = process.env.AI_HUB_CODEAGENT_FAST_SHELL;
  t.after(() => { if (old === undefined) delete process.env.AI_HUB_CODEAGENT_FAST_SHELL; else process.env.AI_HUB_CODEAGENT_FAST_SHELL = old; });
  delete process.env.AI_HUB_CODEAGENT_FAST_SHELL;
  assert.equal(serve.applyFastShellEnv({ PATH: 'x' }, { platform: 'win32' }).WINELOADERNOEXEC, '1');
  assert.equal('WINELOADERNOEXEC' in serve.applyFastShellEnv({ PATH: 'x' }, { platform: 'linux' }), false, '非 Windows 不加');
  assert.equal(serve.applyFastShellEnv({ WINELOADERNOEXEC: '' }, { platform: 'win32' }).WINELOADERNOEXEC, '', '用户自己设过（哪怕是空）不碰');
  assert.equal(serve.applyFastShellEnv({ WINELOADERNOEXEC: 'yes' }, { platform: 'win32' }).WINELOADERNOEXEC, 'yes');
  const mixed = serve.applyFastShellEnv({ WineLoaderNoExec: '' }, { platform: 'win32' });
  assert.deepEqual(Object.keys(mixed), ['WineLoaderNoExec'], '大小写不同的写法也算设过，不再补一个（Windows 环境变量名不分大小写）');
  assert.equal('WINELOADERNOEXEC' in serve.applyFastShellEnv({ AI_HUB_CODEAGENT_FAST_SHELL: '0' }, { platform: 'win32' }), false, '传进来的环境里关掉也认');
  process.env.AI_HUB_CODEAGENT_FAST_SHELL = '0';
  assert.equal('WINELOADERNOEXEC' in serve.applyFastShellEnv({}, { platform: 'win32' }), false, 'AI_HUB_CODEAGENT_FAST_SHELL=0 关掉');
});

test('serveEnv（卡片后台、卡片会话的后台终端都用它）在本机 Windows 上带上 WINELOADERNOEXEC，其余清理照旧', { skip: process.platform !== 'win32' }, t => {
  const old = process.env.AI_HUB_CODEAGENT_FAST_SHELL;
  t.after(() => { if (old === undefined) delete process.env.AI_HUB_CODEAGENT_FAST_SHELL; else process.env.AI_HUB_CODEAGENT_FAST_SHELL = old; });
  delete process.env.AI_HUB_CODEAGENT_FAST_SHELL;
  const out = serve.serveEnv({ PATH: 'p', CLAUDE_HUB_SESSION_ID: 's1', CODEAGENT_HUB_X: 'y' }, { configDirEnv: '', configDir: '' });
  assert.equal(out.WINELOADERNOEXEC, '1');
  assert.equal(out.CLAUDE_HUB_SESSION_ID, undefined, '共享后台照旧不带第一个会话的身份');
  assert.equal(out.CODEAGENT_HUB_X, undefined);
});

test('原生终端不走卡片后台环境：WINELOADERNOEXEC 只在 serveEnv 里加', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'codeagent-serve.js'), 'utf8');
  assert.match(src, /applyFastShellEnv\(childEnv\);\r?\n  return childEnv;/, 'serveEnv 末尾补');
  const sm = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.doesNotMatch(sm, /WINELOADERNOEXEC/, '会话管理（含原生终端启动）不直接设这个变量');
});

test('思考档按任务档：CodeAgent 精简默认 low，标准与未分档沿用 high；其他 AI 不受影响', () => {
  assert.equal(defaults.taskModeEffort('codeagent', 'lean'), 'low');
  assert.equal(defaults.taskModeEffort('codeagent-resume', 'lean'), 'low');
  assert.equal(defaults.taskModeEffort('codeagent', 'standard'), '');
  assert.equal(defaults.taskModeEffort('codeagent', ''), '');
  assert.equal(defaults.taskModeEffort('claude', 'lean'), '');
  assert.equal(defaults.defaultEffortFor('codeagent', { taskMode: 'lean' }), 'low');
  assert.equal(defaults.defaultEffortFor('codeagent', { taskMode: 'standard' }), 'high');
  assert.equal(defaults.defaultEffortFor('codeagent'), 'high');
  assert.equal(defaults.defaultEffortFor('claude', { companyApi: true }), 'low', '公司版 Claude Code 仍 low');
  assert.equal(defaults.defaultEffortFor('codex', { companyApi: false, taskMode: 'lean' }), 'high', '其他 AI 不按任务档改');
});

test('主进程兜底：没带思考档的 CodeAgent 卡片会话按任务档补（精简 → low），带了就照带的', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /effort: opts\.effort \|\| require\('\.\/session-creation-defaults'\)\.taskModeEffort\('codeagent', require\('\.\/task-mode'\)\.modeFor\(\{ \.\.\.opts, kind: 'codeagent' \}\)\)/);
  const { modeFor } = require('../core/task-mode');
  const pick = opts => opts.effort || defaults.taskModeEffort('codeagent', modeFor({ ...opts, kind: 'codeagent' }));
  assert.equal(pick({ taskMode: 'lean' }), 'low');
  assert.equal(pick({ taskMode: 'lean', effort: 'max' }), 'max', '用户选了档照选的');
  assert.equal(pick({ taskMode: 'standard' }), '', '标准不带就交后台默认');
  assert.equal(pick({ taskMode: 'lean', hubTeamMember: true }), '', '组队成员没有任务档');
});

test('启动中心：CodeAgent 在公司版也给思考深度；思考档跟任务档走，手动改过就照手选', () => {
  const wc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8');
  assert.match(wc, /const effortPickerFor = kind => EFFORT_PICKER \|\| kind === 'codeagent';/);
  assert.match(wc, /const showEffort = EFFORT_KINDS\.has\(selectedKind\) && effortPickerFor\(selectedKind\) && codeagentEffortAvailable\(\);/);
  // 默认读当前窗口；建会话时按点「创建」时固定的那份核对（settleCreatePlan，网页圆桌交接复审第 1 项补充）。
  assert.match(wc, /function codeagentModeEffort\(options, kind = selectedKind, touched = effortTouchedByUser, taskMode = currentTaskMode\(\)\) \{\r?\n    if \(kind !== 'codeagent' \|\| touched\) return null;/);
  assert.match(wc, /const modeEffort = codeagentModeEffort\(efforts, kind, plan\.effortTouched, plan\.taskMode\);/);
  assert.match(wc, /effortTouchedByUser = true;\r?\n        selectedEffort = effortSelect\.value;/, '下拉 change 记为手动');
  const f1 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'launch-f1.js'), 'utf8');
  assert.match(f1, /const effortRow = row\('effort', '思考深度'\);/);
  assert.match(f1, /renderSeg\('new-session-effort', EFFORT_TEXT\)/);
  assert.match(f1, /low: \['低', '想得少、出字快；精简模式默认。'\]/);
});

// ---- 精简「不加载外接工具」（2026-12-13 产品负责人定）----
const os = require('node:os');

test('不加载外接工具：名单含用户 / 号目录 / AI 市场 / 插件 MCP（插件两种写法），白名单 read-KIA 保留', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-off-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home'); const acct = path.join(dir, 'acct'); const plug = path.join(dir, 'plug');
  for (const d of [home, acct, plug, path.join(acct, 'plugins')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(home, '.cac.json'), JSON.stringify({ mcpServers: { 'demo-mcp': { command: 'py' }, 'read-KIA': { command: 'k' } },
    projects: { 'D:/p': { mcpServers: { 'proj-tool': { command: 'n' } } } } }));
  fs.writeFileSync(path.join(acct, '.cac.json'), JSON.stringify({ mcpServers: { 'acct-tool': { command: 'x' } } }));
  fs.writeFileSync(path.join(acct, 'inner-installed.json'), JSON.stringify({ mcpServers: { 'market-tool': { version: '1' } } }));
  fs.writeFileSync(path.join(acct, 'settings.json'), JSON.stringify({ enabledPlugins: { 'codebase-win@aimarket': true, 'off@aimarket': false } }));
  fs.writeFileSync(path.join(acct, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'codebase-win@aimarket': [{ installPath: plug }] } }));
  fs.writeFileSync(path.join(plug, '.mcp.json'), JSON.stringify({ mcpServers: { 'codebase-mcp': { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/x.js'] } } }));
  const list = require('../core/codeagent-tools-off').toolsOffList({ realHome: home, configDir: acct });
  // 插件自带 MCP 的名字只有成员版能取（core/codeagent-member-mcp.js 不进公开版），公开版名单里没有这两项。
  const plugin = fs.existsSync(path.join(__dirname, '../core/codeagent-member-mcp.js')) ? ['codebase-mcp', 'plugin:codebase-win:codebase-mcp'] : [];
  for (const n of ['demo-mcp', 'proj-tool', 'acct-tool', 'market-tool', ...plugin]) assert.ok(list.includes(n), n);
  assert.equal(list.includes('read-KIA'), false, '白名单保留');
  assert.equal(list.some(n => /:read-KIA$/i.test(n)), false, '插件形式的 read-KIA 也保留');
  assert.equal(list.some(n => n.startsWith('plugin:off:')), false, '没启用的插件不列');
  assert.deepEqual(require('../core/codeagent-tools-off').toolsOffList({ realHome: path.join(dir, 'none'), configDir: '' }), [], '读不到就空表');
});

test('不加载外接工具：本机 stdio 工具全在禁用名单里时不走网关，直接借普通共享后台', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-off-lazy-'));
  try {
    fs.writeFileSync(path.join(dir, '.cac.json'), JSON.stringify({ mcpServers: { 'demo-mcp': { command: 'py' } } }));
    const lazy = require('../core/codeagent-lazy-mcp');
    const SHARED = { shared: true };
    const got = lazy.acquireLazyMcpHost({ config: { configDir: dir }, env: { USERPROFILE: dir }, dataDir: dir, disabledMcp: ['demo-mcp'], shared: () => SHARED, platform: 'win32' });
    assert.equal(got, SHARED);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('不加载外接工具：建会话、记录、对外形态都带 codeagentTools；启动中心精简默认不加载、标准默认加载', () => {
  const sm = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  // 2026-12-15 审查 P1：个人共享后台的取用抽成 personalSharedServe（建会话与预热共用），远程、卡片成员仍不带禁用名单。
  assert.match(sm, /const toolsOff = mcpFilter && require\('\.\/codeagent-tools-off'\)\.normalizeTools\(opts\.codeagentTools\) === 'none';/);
  assert.match(sm, /const \{ acquire: sharedHost \} = personalSharedServe\(\{ opts, config, env, dataDir, mcpFilter: !remote && !permissionGate \}\);/);
  assert.match(sm, /isCodeAgentKind\(kind\) && \['none', 'all'\]\.includes\(opts\.codeagentTools\) \? \{ codeagentTools: opts\.codeagentTools \}/);
  assert.match(sm, /\['none', 'all'\]\.includes\(info\.codeagentTools\) \? \{ codeagentTools: info\.codeagentTools \}/);
  assert.match(sm, /const tools = require\('\.\/codeagent-tools-off'\)\.effectiveTools\(opts, \{ kind, freshLaunch \}\);/, '主进程统一定默认值');
  const store = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-store.js'), 'utf8');
  assert.match(store, /\['none', 'all'\]\.includes\(data\.codeagentTools\) \? \{ codeagentTools: data\.codeagentTools \}/);
  const wc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8');
  assert.match(wc, /return codeagentToolsChoice \|\| \(currentTaskMode\(\) === 'lean' \? 'none' : 'all'\);/);
  // 点「创建」时随整组配置一起固定（readLaunchChoices），建会话参数只从这份读。
  assert.match(wc, /codeagentTools: codeagentToolsValue\(\),/);
  assert.match(wc, /if \(c\.codeagentTools\) opts\.codeagentTools = c\.codeagentTools;/);
  const f1 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'launch-f1.js'), 'utf8');
  assert.match(f1, /const toolsRow = row\('tools', '外接工具'\);/);
  assert.match(f1, /wc\(\)\.selectCodeagentTools\?\.\(button\.dataset\.f1Tools\)/);
});

test('不加载外接工具：落盘、休眠恢复、重启、原地改建都带回 codeagentTools（不悄悄变回带工具的后台）', () => {
  const persistence = require('../main/ipc/persistence-handlers');
  assert.ok(persistence.RESUME_META_FIELDS.includes('codeagentTools'));
  // 界面自动保存的快照缺这个字段时，从上一份落盘记录继承。
  const list = [{ hubId: 'h1', kind: 'codeagent' }];
  persistence.mergeResumeMetaFields(list, [{ hubId: 'h1', kind: 'codeagent', codeagentTools: 'none' }]);
  assert.equal(list[0].codeagentTools, 'none');
  const read = rel => fs.readFileSync(path.join(__dirname, '..', ...rel.split('/')), 'utf8');
  assert.match(read('main/ipc/persistence-handlers.js'), /if \(\['none', 'all'\]\.includes\(authoritative\?\.codeagentTools\)\) session\.codeagentTools = authoritative\.codeagentTools;/);
  assert.match(read('main/ipc/resume-session-handlers.js'), /codeagentTools: meta\.codeagentTools === 'none' \? 'none' : 'all'/);
  const handlers = read('main/ipc/session-handlers.js');
  assert.equal((handlers.match(/\{ codeagentTools: old\.codeagentTools === 'none' \? 'none' : 'all' \}/g) || []).length, 3, '原地改建、重启、改回终端兜底三处：旧会话没有记录的按「加载」');
  assert.match(handlers, /opts\.codeagentTools = old\.codeagentTools === 'none' \? 'none' : 'all';/);
  const renderer = read('renderer/renderer.js');
  assert.match(renderer, /\.\.\.\(\['none', 'all'\]\.includes\(s\.codeagentTools\) \? \{ codeagentTools: s\.codeagentTools \} : \{\}\),/);
  assert.match(renderer, /\.\.\.\(\['none', 'all'\]\.includes\(meta\.codeagentTools\) \? \{ codeagentTools: meta\.codeagentTools \} : \{\}\),/);
  assert.match(read('renderer/workspace-controller.js'), /codeagentToolsChoice = \['none', 'all'\]\.includes\(record\.codeagentTools\)[^\n]* \? record\.codeagentTools : null;/, '按历史记录重开照当时的选择');
});

test('主进程统一定外接工具（Codex 复核 P1）：明确选的照选；新建的精简默认不加载；标准、没有任务档、恢复与改建不补', () => {
  const { effectiveTools } = require('../core/codeagent-tools-off');
  assert.equal(effectiveTools({ taskMode: 'lean', codeagentTools: 'all' }, { freshLaunch: true }), 'all', '手选加载照选');
  assert.equal(effectiveTools({ taskMode: 'standard', codeagentTools: 'none' }, { freshLaunch: true }), 'none');
  assert.equal(effectiveTools({ taskMode: 'lean' }, { freshLaunch: true }), 'none', '快捷新建等入口没带选择：精简默认不加载');
  assert.equal(effectiveTools({ taskMode: 'standard' }, { freshLaunch: true }), '', '标准不补');
  assert.equal(effectiveTools({}, { freshLaunch: true }), '', '后台任务等没有任务档的不补');
  assert.equal(effectiveTools({ taskMode: 'lean' }, { freshLaunch: false }), '', '恢复的旧会话没有记录：按加载');
  assert.equal(effectiveTools({ taskMode: 'lean', purpose: 'x' }, { freshLaunch: true }), '', '有用途的会话（不参与任务档）不补');
  assert.equal(effectiveTools({ taskMode: 'lean', codeagentTools: 'bogus' }, { freshLaunch: true }), 'none', '认不出的值当没选');
});
