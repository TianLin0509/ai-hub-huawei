'use strict';
// config.json 的 providers.codeagent（configDir 指定 CodeAgent 目录、choiceGate 提问拦截开关）从 v5.3.0 起不生效（2026-12-22 复现）：
// core/codeagent-config.js hubProviderConfig() 和 core/auto-dispatch-rules.js providerConfig() 都读 getConfig().providers.codeagent，
// 而 getConfig() 的返回值里从没有 providers。这里用真实 config.json + 真实 getConfig 走一遍：
// 旧代码写了也读不到（目录仍是 ~/.cac、拦截仍开着）；新代码生效；目录不存在 / 落在号池里退回默认并给人话；没写的用户行为不变。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-provider-cfg-'));
const DATA = path.join(ROOT, 'data');
fs.mkdirSync(DATA, { recursive: true });
process.env.CLAUDE_HUB_DATA_DIR = DATA;
process.on('exit', () => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} });

const hubConfig = require('../core/hub-config');
const caConfig = require('../core/codeagent-config');
const rules = require('../core/auto-dispatch-rules');
const HOME = path.join(ROOT, 'home');
fs.mkdirSync(HOME, { recursive: true });
// 干净的环境：不带本机的 AI_HUB_CODEAGENT_* / CODEAGENT3_CONFIG_DIR，用户目录指到临时目录
const ENV = { USERPROFILE: HOME, HOME, PATH: '' };
const DEFAULT_DIR = path.resolve(path.join(HOME, '.cac'));

function writeConfig(codeagent) {
  const raw = codeagent === undefined ? { proxy: { http: '' } } : { providers: { codeagent } };
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify(raw));
  hubConfig.clearConfigCache();
}
const dirOf = () => caConfig.resolveCodeAgentConfigDir(ENV, undefined, { decision: null });

test('写了 providers.codeagent.configDir（目录存在）：采用它；配置来源报 hub-config', () => {
  const mine = path.join(ROOT, 'my-cac');
  fs.mkdirSync(mine, { recursive: true });
  writeConfig({ configDir: mine });
  assert.equal(hubConfig.getConfig().providers.codeagent.configDir, mine, 'getConfig 带上 providers.codeagent');
  const r = dirOf();
  assert.equal(r.configDir, path.resolve(mine));
  assert.equal(r.configDirIgnored, undefined);
  assert.equal(caConfig.configDirSource(ENV, undefined, { decision: null }), 'hub-config');
});

test('写了 providers.codeagent.choiceGate=false：提问拦截关掉；choiceTools 生效', () => {
  writeConfig({ choiceGate: false, choiceTools: ['AskUserQuestion', 'AskHuman'] });
  const g = rules.gateConfig({});
  assert.equal(g.enabled, false);
  assert.deepEqual(g.tools, ['AskUserQuestion', 'AskHuman']);
});

test('指定的目录不存在：退回默认 ~/.cac，并给一次人话提示（同一目录本次运行不重复）', () => {
  const gone = path.join(ROOT, 'not-here');
  writeConfig({ configDir: gone });
  const r = dirOf();
  assert.equal(r.configDir, DEFAULT_DIR);
  assert.deepEqual(r.configDirIgnored, { reason: 'missing', dir: path.resolve(gone) });
  assert.equal(caConfig.configDirSource(ENV, undefined, { decision: null }), 'default');
  const n = caConfig.configDirNotice(r, { env: ENV, dataDir: DATA });
  assert.equal(n.level, 'warning');
  assert.match(n.message, /不存在/);
  assert.match(n.message, /providers\.codeagent\.configDir/);
  assert.equal(caConfig.configDirNotice(r, { env: ENV, dataDir: DATA }), null, '同一原因同一目录只提示一次');
});

test('指定的目录落在号池里：不采用（防个人会话开进号池账号），退回默认并提示', () => {
  const inPool = path.join(require('../core/codeagent-pool').poolRoot(DATA), 'accounts', 'p1');
  fs.mkdirSync(inPool, { recursive: true });
  writeConfig({ configDir: inPool });
  const r = dirOf();
  assert.equal(r.configDir, DEFAULT_DIR);
  assert.equal(r.configDirIgnored.reason, 'in-pool');
  assert.match(caConfig.configDirNotice(r, { env: ENV, dataDir: DATA }).message, /号池/);
});

test('设置第一次真正生效（和默认目录不同）：提示一次原来的会话和登录在哪、怎么退回；再建会话不重复', () => {
  const mine = path.join(ROOT, 'switch-cac');
  fs.mkdirSync(mine, { recursive: true });
  writeConfig({ configDir: mine });
  const r = dirOf();
  const n = caConfig.configDirNotice(r, { env: ENV, dataDir: DATA });
  assert.equal(n.level, 'info');
  assert.ok(n.message.includes(DEFAULT_DIR) && n.message.includes(path.resolve(mine)));
  assert.equal(caConfig.configDirNotice(dirOf(), { env: ENV, dataDir: DATA }), null);
});

test('没写 providers.codeagent 的用户：目录、来源、拦截开关与改动前一致，不出提示', () => {
  writeConfig(undefined);
  assert.deepEqual(hubConfig.getConfig().providers, { codeagent: {} });
  const r = dirOf();
  assert.deepEqual(r, { configDirEnv: caConfig.DEFAULT_CONFIG_ENV, configDir: DEFAULT_DIR });
  assert.equal(caConfig.configDirSource(ENV, undefined, { decision: null }), 'default');
  assert.deepEqual(rules.gateConfig({}), { enabled: true, tools: [...rules.DEFAULT_TOOLS] });
  assert.equal(caConfig.configDirNotice(r, { env: ENV, dataDir: DATA }), null);
});

test('环境变量 AI_HUB_CODEAGENT_CONFIG_DIR 仍然优先，且不检查存在（与改动前一致）', () => {
  writeConfig({ configDir: path.join(ROOT, 'not-here-2') });
  const envDir = path.join(ROOT, 'env-dir-not-created');
  const r = caConfig.resolveCodeAgentConfigDir({ ...ENV, AI_HUB_CODEAGENT_CONFIG_DIR: envDir }, undefined, { decision: null });
  assert.deepEqual(r, { configDirEnv: caConfig.DEFAULT_CONFIG_ENV, configDir: path.resolve(envDir) });
});

test('真实建 CodeAgent 会话：指定目录不存在时会话里出现人话提示', { timeout: 30000 }, async t => {
  const gone = path.join(ROOT, 'gone-for-session');
  writeConfig({ configDir: gone });
  // 用户目录也指到临时目录：退回的默认 ~/.cac 和建会话时的信任记录都只落在假 home 里，不碰本机真实目录
  const keys = ['AI_HUB_CODEAGENT_COMMAND', 'USERPROFILE', 'HOME', 'CLAUDE_HUB_HOME_DIR'];
  const savedEnv = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  process.env.AI_HUB_CODEAGENT_COMMAND = path.join(__dirname, 'fixtures/codeagent-pool-fake/codeagent.cmd');
  process.env.USERPROFILE = HOME; process.env.HOME = HOME; process.env.CLAUDE_HUB_HOME_DIR = HOME;
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  const notices = [];
  sm.on('session-notice', n => notices.push(n));
  t.after(() => { try { sm.dispose(); } catch {} for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } });
  const cwd = fs.mkdtempSync(path.join(ROOT, 'cwd-'));
  try { await sm.createSession('codeagent', { cwd, title: 't' }); } catch { /* 假 CLI 起不来不影响提示 */ }
  for (let i = 0; i < 100 && !notices.some(n => /CodeAgent 目录/.test(n.message || '')); i++) await new Promise(r => setTimeout(r, 20));
  const n = notices.find(x => /CodeAgent 目录/.test(x.message || ''));
  assert.ok(n, '会话里有提示');
  assert.match(n.message, /不存在/);
  assert.equal(n.level, 'warning');
  assert.equal(n.noticeKind, 'blocking', '做成常驻浮条，不收进 ⓘ');
});
// 启动部署（main.js → core/codeagent-startup-deploy.js）：hook 脚本、settings.json、skills/company-team。
// 隔离 Hub 绝不往 config.json 指定的目录写任何东西；正式版照常写到用户指定的目录。用真实 config.json、真实部署函数、假目录。
function startupDeploy(env, fakeDir) {
  writeConfig({ configDir: fakeDir });
  const cfg = caConfig.resolveCodeAgentConfig(env);
  assert.equal(path.resolve(cfg.configDir), path.resolve(fakeDir), 'configDir 已按配置文件生效');
  return require('../core/codeagent-startup-deploy').deployCodeAgentStartup({ cfg, env, dataDir: DATA,
    sourceScriptsDir: path.join(__dirname, '..', 'scripts'), logger: { warn() {}, log() {}, error() {} } });
}
const listAll = dir => fs.readdirSync(dir, { recursive: true });

test('隔离 Hub（隔离数据目录或 CLAUDE_HUB_HOME_DIR）：config.json 指定的目录里一个文件都不写', () => {
  for (const extra of [{ CLAUDE_HUB_DATA_DIR: DATA }, { CLAUDE_HUB_HOME_DIR: HOME }]) {
    const fake = fs.mkdtempSync(path.join(Object.values(extra)[0], 'fake-cac-iso-'));
    const out = startupDeploy({ ...ENV, ...extra }, fake);
    assert.equal(out.dir, '');
    assert.deepEqual(listAll(fake), [], `隔离（${Object.keys(extra)[0]}）时假目录应保持为空`);
  }
});

test('正式版：hook、settings.json 照常写到 config.json 指定的目录', () => {
  const fake = fs.mkdtempSync(path.join(ROOT, 'fake-cac-prod-'));
  const before = fs.existsSync(DEFAULT_DIR) ? listAll(DEFAULT_DIR).sort() : null;
  const out = startupDeploy({ ...ENV }, fake);
  assert.equal(path.resolve(out.dir), path.resolve(fake));
  assert.ok(fs.existsSync(path.join(fake, 'settings.json')), '写了 settings.json');
  const settings = JSON.parse(fs.readFileSync(path.join(fake, 'settings.json'), 'utf8'));
  assert.ok(settings.hooks && Object.keys(settings.hooks).length, 'settings.json 里有 Hub 的 hook');
  assert.deepEqual(fs.existsSync(DEFAULT_DIR) ? listAll(DEFAULT_DIR).sort() : null, before, '默认目录 ~/.cac 没被碰');
});

test('隔离 Hub：config.json 指向隔离目录以外（真实目录）时不采用，退回默认并说明', () => {
  const real = fs.mkdtempSync(path.join(ROOT, 'real-cac-'));
  writeConfig({ configDir: real });
  const r = caConfig.resolveCodeAgentConfigDir({ ...ENV, CLAUDE_HUB_DATA_DIR: DATA }, undefined, { decision: null });
  assert.equal(r.configDir, DEFAULT_DIR);
  assert.equal(r.configDirIgnored.reason, 'isolated');
  assert.match(caConfig.configDirNotice(r, { env: ENV, dataDir: DATA }).message, /改过 Hub 的数据目录/);
});

test('设置里的 command 路径已失效、PATH 里有能用的 codeagent：用 PATH 里的，不报未安装', () => {
  writeConfig(undefined);
  const env = { ...ENV, PATH: path.join(__dirname, 'fixtures', 'codeagent-pool-fake') };
  const stale = path.join(ROOT, 'uninstalled', 'codeagent.cmd');
  const r = caConfig.resolveCodeAgentConfig(env, { command: stale }, { decision: null, discovered: null });
  assert.notEqual(r.command, stale);
  assert.ok(/codeagent/i.test(r.command));
});

test('自定义目录变量名 + 继承了指向号池的标准变量：子进程两个变量都改成选定目录', () => {
  const poolDir = path.join(require('../core/codeagent-pool').poolRoot(DATA), 'accounts', 'p1');
  const mine = path.join(ROOT, 'custom-env-cac');
  const env = { CODEAGENT3_CONFIG_DIR: poolDir };
  require('../core/codeagent-launch-env').applyAccountEnv(env, { configDir: mine, configDirEnv: 'CAC_CONFIG_DIR', command: 'codeagent' });
  assert.equal(env.CAC_CONFIG_DIR, mine);
  assert.equal(env.CODEAGENT3_CONFIG_DIR, mine);
});

test('继承值落在号池、同时 config.json 指定了可用目录：仍判为号池（Hub 自己的环境会清掉这个变量）', () => {
  const poolDir = path.join(require('../core/codeagent-pool').poolRoot(DATA), 'accounts', 'p1');
  fs.mkdirSync(poolDir, { recursive: true });
  const mine = path.join(ROOT, 'my-cac');
  fs.mkdirSync(mine, { recursive: true });
  writeConfig({ configDir: mine });
  const d = caConfig.decideInherited({ env: { ...ENV, CODEAGENT3_CONFIG_DIR: poolDir }, dataDir: DATA, persisted: { user: null, system: null } });
  assert.equal(d.reason, 'in-pool');
});
test('恢复历史会话（不是新建）不出目录提示，也不消耗一次性提示', async () => {
  const gone = path.join(ROOT, 'gone-for-resume');
  writeConfig({ configDir: gone });
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  const notices = [];
  sm.on('session-notice', n => notices.push(n));
  try {
    sm._resolveCodeAgentLaunchAccount('codeagent', {}, { id: 'resume-1', freshLaunch: false });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(notices.length, 0, '恢复时不提示');
    sm._resolveCodeAgentLaunchAccount('codeagent', {}, { id: 'new-1', freshLaunch: true });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(notices.length, 1, '之后新建照样提示一次');
  } finally { try { sm.dispose(); } catch {} }
});
// 恢复 / 分支换目录前的旧会话（负责人 2026-12-22 定）：新目录没有、原来的目录有 → 用原来的目录并提示；两处都没有 → 明确报错；没写这项的行为不变。
test('换目录后恢复 / 分支旧会话：接着用原来的目录；两处都没有就报错不新开；没写这项的照旧', async t => {
  const keys = ['USERPROFILE', 'HOME', 'CLAUDE_HUB_HOME_DIR'];
  const savedEnv = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  process.env.USERPROFILE = HOME; process.env.HOME = HOME; process.env.CLAUDE_HUB_HOME_DIR = HOME;
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  const notices = [];
  sm.on('session-notice', n => notices.push(n));
  t.after(() => { try { sm.dispose(); } catch {} for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } });
  const oldId = '11111111-2222-4333-8444-555555555555', newId = '66666666-7777-4888-8999-aaaaaaaaaaaa', ghost = '00000000-0000-4000-8000-00000000abcd';
  const writeHistory = (dir, sid) => { const d = path.join(dir, 'projects', 'D--some-project'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, sid + '.jsonl'), '{}\n'); };
  writeHistory(DEFAULT_DIR, oldId);
  const switched = fs.mkdtempSync(path.join(HOME, 'switched-cac-'));
  writeHistory(switched, newId);
  writeConfig({ configDir: switched });
  const cwd = path.join(ROOT, 'proj');
  const run = (opts, id) => sm._resolveCodeAgentLaunchAccount('codeagent', { cwd, ...opts }, { id, freshLaunch: false });
  // 旧会话：用原来的 ~/.cac，并提示
  assert.equal(path.resolve(run({ resumeCCSessionId: oldId }, 'r-old').codeagentConfig.configDir), DEFAULT_DIR);
  assert.equal(path.resolve(run({ forkCCSessionId: oldId }, 'f-old').codeagentConfig.configDir), DEFAULT_DIR, '分支同样');
  await new Promise(r => setTimeout(r, 30));
  assert.ok(notices.some(n => n.sessionId === 'r-old' && /接着用原来的目录/.test(n.message)), '恢复时有提示');
  // 新目录里有：照常用新目录
  assert.equal(path.resolve(run({ resumeCCSessionId: newId }, 'r-new').codeagentConfig.configDir), path.resolve(switched));
  // CodeAgent-Lite：记录只在卡片独立目录或归档里（原目录或新目录各一份）→ 也算有，不误报
  const card = require('../core/codeagent-card-home');
  const liteOld = '12121212-3434-4565-8787-909090909090', liteNew = '13131313-3434-4565-8787-909090909090', liteArc = '14141414-3434-4565-8787-909090909090';
  writeHistory(card.cardDirFor(DEFAULT_DIR, DATA), liteOld);
  writeHistory(card.cardDirFor(switched, DATA), liteNew);
  writeHistory(card.archiveDirFor(DEFAULT_DIR, DATA), liteArc);
  assert.equal(path.resolve(run({ resumeCCSessionId: liteOld }, 'l-old').codeagentConfig.configDir), DEFAULT_DIR, 'Lite 原目录卡片记录');
  assert.equal(path.resolve(run({ resumeCCSessionId: liteNew }, 'l-new').codeagentConfig.configDir), path.resolve(switched), 'Lite 新目录卡片记录');
  assert.equal(path.resolve(run({ forkCCSessionId: liteArc }, 'l-arc').codeagentConfig.configDir), DEFAULT_DIR, 'Lite 原目录归档记录（分支）');
  // 两处都没有：明确报错，不静默新开
  assert.throws(() => run({ resumeCCSessionId: ghost }, 'r-ghost'), /找不到这条 CodeAgent 会话的记录.*没有新开/);
  // 没写这一项：两处都没有也照旧（不报错，目录不变）
  writeConfig(undefined);
  assert.equal(path.resolve(run({ resumeCCSessionId: ghost }, 'r-plain').codeagentConfig.configDir), DEFAULT_DIR);
});

test('以前采用的是用户级环境变量里的目录：换目录提示说的「以前的目录」是它；写的就是它时不提示', () => {
  const inherited = fs.mkdtempSync(path.join(ROOT, 'inherited-cac-'));
  const mine = fs.mkdtempSync(path.join(ROOT, 'mine-cac-'));
  const env = { ...ENV, CODEAGENT3_CONFIG_DIR: inherited };
  const saved = caConfig.getInheritedDecision();
  try {
    writeConfig({ configDir: mine });
    caConfig.setInheritedDecision(caConfig.decideInherited({ env, dataDir: DATA, persisted: { user: inherited, system: null } }));
    const n = caConfig.configDirNotice(caConfig.resolveCodeAgentConfigDir(env), { env, dataDir: fs.mkdtempSync(path.join(ROOT, 'notice-data-')) });
    assert.ok(n && n.message.includes(path.resolve(inherited)), '以前的目录报成继承来的那个，不是 ~/.cac');
    writeConfig({ configDir: inherited });
    caConfig.setInheritedDecision(caConfig.decideInherited({ env, dataDir: DATA, persisted: { user: inherited, system: null } }));
    assert.equal(caConfig.configDirNotice(caConfig.resolveCodeAgentConfigDir(env), { env, dataDir: fs.mkdtempSync(path.join(ROOT, 'notice-data-')) }), null, '没换目录不提示');
  } finally { caConfig.setInheritedDecision(saved); }
});

test.after(() => setTimeout(() => process.exit(process.exitCode || 0), 200).unref());
