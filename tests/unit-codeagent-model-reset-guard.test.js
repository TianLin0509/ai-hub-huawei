'use strict';
// CodeAgent 自动会话工作区残留清理、fixCodeAgentModel 防空转、set-personal-model 联动清理、
// 与默认模型看护非法值自动回滚（2026-12-02）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function (name, ...args) {
  if (name === 'node-pty') return {};
  return originalLoad.call(this, name, ...args);
};
const { _private: sessionPrivate } = require('../core/session-manager');
Module._load = originalLoad;

const ws = require('../core/codeagent-workspace-settings');
const guard = require('../core/codeagent-default-model-guard');
const { setPersonalModel } = require('../core/codeagent-personal-model');
const pool = require('../core/codeagent-pool');
const workRoot = require('../core/work-file-root');

const RETIRED = 'GLM-5.2-WX-Auto';
const GLM53 = 'GLM-5.3-CodeAgent-Auto';
const DS = 'deepseek-v4.1-flash-1017';
const HELP = 'Usage: codeagent\n --settings <file>\n --setting-sources <sources>\n --resume <id>\n';

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function makeEnv(t, { allowed = [GLM53, DS], authoritative = true, settingsModel = GLM53, extraSettings = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-reset-guard-'));
  const dataDir = path.join(root, 'hub-data');
  const configDir = path.join(root, 'user-home', '.cac');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  writeJson(path.join(configDir, 'settings.json'), { model: settingsModel, keepField: { ok: true }, ...extraSettings });
  if (authoritative) {
    writeJson(pool.personalModelsFile(dataDir), {
      models: allowed,
      source: 'serve',
      authoritative: true,
      at: new Date().toISOString(),
    });
  }
  const prevDataDir = process.env.CLAUDE_HUB_DATA_DIR;
  const prevAutoRollback = process.env.AI_HUB_CODEAGENT_MODEL_AUTO_ROLLBACK;
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  delete process.env.AI_HUB_CODEAGENT_MODEL_AUTO_ROLLBACK;
  const hubConfig = require('../core/hub-config');
  hubConfig.clearConfigCache();
  workRoot.configure('', []);
  t.mock.method(require('../core/codeagent-capabilities'), 'readHelp', () => HELP);
  t.mock.method(require('../core/codeagent-serve'), 'serveEnabled', () => true);
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prevDataDir;
    if (prevAutoRollback === undefined) delete process.env.AI_HUB_CODEAGENT_MODEL_AUTO_ROLLBACK; else process.env.AI_HUB_CODEAGENT_MODEL_AUTO_ROLLBACK = prevAutoRollback;
    workRoot.configure('', []);
    hubConfig.clearConfigCache();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, dataDir, configDir, homeDir: path.join(root, 'user-home') };
}

// ---------------------------------------------------------------- 1. 自动工作区局部配置清理
test('automatic session launch cleans retired model & stale provider in managed assistant workspace', t => {
  const f = makeEnv(t);
  const assistantWs = path.join(f.dataDir, 'company-assistant', 'workspace');
  const localFile = path.join(assistantWs, '.cac', 'settings.local.json');
  writeJson(localFile, { model: RETIRED, provider: 'w3', permissions: { allow: ['Read'] } });

  const built = sessionPrivate.buildCodeAgentPtyLaunch(
    'assist-001', 'codeagent',
    { purpose: 'company-assistant', model: GLM53, codeagentModelPick: true, codeagentAccountModel: GLM53 },
    assistantWs, { HOME: f.homeDir, USERPROFILE: f.homeDir },
    { command: 'never-run', configDir: f.configDir },
  );

  assert.equal(built.settingsModel, GLM53);
  assert.equal(built.requiresMenu, false);
  const after = readJson(localFile);
  assert.equal(after.model, undefined, '已下线模型应从自管工作区移除');
  assert.equal(after.provider, undefined, '随之残留的 provider 应一起清理');
  assert.deepEqual(after.permissions, { allow: ['Read'] }, '其他字段保持原样');
  const backups = fs.readdirSync(path.join(assistantWs, '.cac')).filter(n => n.includes(ws.BACKUP_PREFIX));
  assert.equal(backups.length, 1, '清理前应保留原文件备份');
  const logText = fs.readFileSync(path.join(f.dataDir, 'logs', 'codeagent-model.log'), 'utf8');
  assert.match(logText, /event=workspace-model-sanitized .*before=GLM-5\.2-WX-Auto .*reason=unpermitted/);
});

test('automatic session with --settings cleans conflicting valid model in custom work-file-root workspace', t => {
  const f = makeEnv(t);
  const customRoot = path.join(f.root, 'd-drive-work');
  workRoot.configure(customRoot, []);
  const customAssistantWs = path.join(customRoot, 'assistant-workspace');
  const localFile = path.join(customAssistantWs, '.cac', 'settings.local.json');
  writeJson(localFile, { model: DS, provider: 'w3' });

  sessionPrivate.buildCodeAgentPtyLaunch(
    'assist-002', 'codeagent',
    { purpose: 'company-assistant', model: GLM53, codeagentModelPick: true, codeagentAccountModel: GLM53 },
    customAssistantWs, { HOME: f.homeDir, USERPROFILE: f.homeDir },
    { command: 'never-run', configDir: f.configDir },
  );

  const after = readJson(localFile);
  assert.equal(after.model, undefined, '与 --settings 冲突的自管工作区旧模型应清理');
  assert.equal(after.provider, undefined);
});

test('user project directory is NEVER modified by workspace sanitization', t => {
  const f = makeEnv(t);
  const userProj = path.join(f.root, 'my-user-project');
  const localFile = path.join(userProj, '.cac', 'settings.local.json');
  writeJson(localFile, { model: RETIRED, provider: 'w3' });

  // 手动会话与自动会话传入用户项目目录，都不应改用户目录里的文件。
  sessionPrivate.buildCodeAgentPtyLaunch(
    'manual-001', 'codeagent',
    { mcpProfile: 'full', model: GLM53, codeagentModelPick: true },
    userProj, { HOME: f.homeDir, USERPROFILE: f.homeDir },
    { command: 'never-run', configDir: f.configDir },
  );
  sessionPrivate.buildCodeAgentPtyLaunch(
    'auto-outside', 'codeagent',
    { purpose: 'company-assistant', model: GLM53, codeagentModelPick: true, codeagentAccountModel: GLM53 },
    userProj, { HOME: f.homeDir, USERPROFILE: f.homeDir },
    { command: 'never-run', configDir: f.configDir },
  );

  assert.deepEqual(readJson(localFile), { model: RETIRED, provider: 'w3' });
  const backups = fs.readdirSync(path.join(userProj, '.cac')).filter(n => n.includes(ws.BACKUP_PREFIX));
  assert.equal(backups.length, 0);
});

test('self-configured custom provider model is treated as permitted and never stripped', t => {
  const CUSTOM = 'custom-team-llm-70b';
  const f = makeEnv(t, {
    extraSettings: {
      enterprise: {
        providers: {
          custom1: { mainModel: CUSTOM },
        },
      },
    },
  });
  const assistantWs = path.join(f.dataDir, 'company-assistant', 'workspace');
  const localFile = path.join(assistantWs, '.cac', 'settings.local.json');
  writeJson(localFile, { model: CUSTOM });

  const res = ws.sanitizeWorkspaceCac(assistantWs, {
    dataDir: f.dataDir, configDir: f.configDir,
    allowed: [GLM53, DS], authoritative: true, removeConflict: false,
  });
  assert.equal(res.cleaned.length, 0);
  assert.equal(readJson(localFile).model, CUSTOM);
});

// ---------------------------------------------------------------- 2. fixCodeAgentModel 防 settings-only 空转 & 菜单不还原失效默认模型

// ---------------------------------------------------------------- 3. setPersonalModel 联动清理局部与自管工作区残留
test('setPersonalModel cleans unpermitted model in personal settings.local.json and managed workspaces', t => {
  const f = makeEnv(t, { settingsModel: RETIRED });
  const personalLocal = path.join(f.configDir, 'settings.local.json');
  writeJson(personalLocal, { model: RETIRED, keepLocal: 1 });
  const assistantWsLocal = path.join(f.dataDir, 'company-assistant', 'workspace', '.cac', 'settings.local.json');
  writeJson(assistantWsLocal, { model: RETIRED, provider: 'w3', keepWs: 2 });
  // 多层自管分身目录（avatar/<owner>/fleet/<id>）也要同步清理
  const avatarWsLocal = path.join(f.dataDir, 'avatar', 'owner1234', 'fleet', 'av01', '.cac', 'settings.local.json');
  writeJson(avatarWsLocal, { model: RETIRED, provider: 'w3' });
  // 有效模型与用户项目目录不应被误清
  const pptWsLocal = path.join(f.dataDir, 'company-assistant', 'ppt-workspace', '.cac', 'settings.local.json');
  writeJson(pptWsLocal, { model: DS, keepPpt: 3 });
  const userProjLocal = path.join(f.root, 'unrelated-project', '.cac', 'settings.local.json');
  writeJson(userProjLocal, { model: RETIRED });

  const r = setPersonalModel({ dataDir: f.dataDir, personalDir: f.configDir, model: GLM53, now: 1796200000000 });
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.equal(r.cleanedLocal, 1);
  assert.equal(r.cleanedWorkspaces, 2);
  assert.equal(r.cleanedTotal, 3);
  assert.deepEqual(readJson(personalLocal), { keepLocal: 1 });
  assert.deepEqual(readJson(assistantWsLocal), { keepWs: 2 });
  assert.deepEqual(readJson(avatarWsLocal), {});
  assert.deepEqual(readJson(pptWsLocal), { model: DS, keepPpt: 3 }, '工作区里仍在清单中的合法模型保留不动');
  assert.deepEqual(readJson(userProjLocal), { model: RETIRED }, '用户项目目录绝不能动');
});

test('setPersonalModel still cleans stale companion leftovers even when settings.json already has target model', t => {
  const f = makeEnv(t, { settingsModel: GLM53 });
  const assistantWsLocal = path.join(f.dataDir, 'company-assistant', 'workspace', '.cac', 'settings.local.json');
  writeJson(assistantWsLocal, { model: RETIRED });

  const r = setPersonalModel({ dataDir: f.dataDir, personalDir: f.configDir, model: GLM53, now: 1796200001000 });
  assert.equal(r.ok, true);
  assert.equal(r.changed, false);
  assert.equal(r.cleanedWorkspaces, 1);
  assert.equal(readJson(assistantWsLocal).model, undefined);
});

// ---------------------------------------------------------------- 4. 看护自动回滚非法失效模型
test('watchPersonal rolls back external write of retired unpermitted model and preserves other fields', t => {
  const f = makeEnv(t, { settingsModel: GLM53 });
  let clock = 1796201000000;
  const w = guard.watchPersonal({ dataDir: f.dataDir, dir: f.configDir, intervalMs: 60000, now: () => clock });
  t.after(() => w.stop());

  // 模拟外部进程（如 CLI）把全局 settings.json 覆盖成已下线的 GLM-5.2-WX-Auto
  clock += 10000;
  writeJson(path.join(f.configDir, 'settings.json'), { model: RETIRED, keepField: { ok: true }, extra: 'keep' });
  w.check();

  const restored = readJson(path.join(f.configDir, 'settings.json'));
  assert.equal(restored.model, GLM53, '应自动回滚到改前的合法模型');
  assert.deepEqual(restored.keepField, { ok: true });
  assert.equal(restored.extra, 'keep');
  const backups = fs.readdirSync(f.configDir).filter(n => n.startsWith(guard.ROLLBACK_BACKUP_PREFIX));
  assert.equal(backups.length, 1, '回滚前应留备份');
  const logText = fs.readFileSync(path.join(f.dataDir, 'logs', 'codeagent-model.log'), 'utf8');
  assert.match(logText, /source=external/);
  assert.match(logText, /before=GLM-5\.2-WX-Auto .*after=GLM-5\.3-CodeAgent-Auto .*source=guard:invalid-model-rollback/);
  assert.equal(guard.lastChange(f.dataDir).source, 'guard:invalid-model-rollback');
});

test('watchPersonal NEVER rolls back a user switch to another valid permitted model', t => {
  const f = makeEnv(t, { settingsModel: GLM53 });
  let clock = 1796202000000;
  const w = guard.watchPersonal({ dataDir: f.dataDir, dir: f.configDir, intervalMs: 60000, now: () => clock });
  t.after(() => w.stop());

  clock += 10000;
  writeJson(path.join(f.configDir, 'settings.json'), { model: DS, keepField: { ok: true } });
  w.check();

  assert.equal(readJson(path.join(f.configDir, 'settings.json')).model, DS, '合法模型切换绝不能拦截');
  assert.equal(guard.lastChange(f.dataDir).source, 'external');
});

test('watchPersonal NEVER rolls back when permission list is not authoritative', t => {
  const f = makeEnv(t, { authoritative: false, settingsModel: GLM53 });
  let clock = 1796203000000;
  const w = guard.watchPersonal({ dataDir: f.dataDir, dir: f.configDir, intervalMs: 60000, now: () => clock });
  t.after(() => w.stop());

  clock += 10000;
  writeJson(path.join(f.configDir, 'settings.json'), { model: RETIRED, keepField: { ok: true } });
  w.check();

  assert.equal(readJson(path.join(f.configDir, 'settings.json')).model, RETIRED, '清单不权威时只记日志不写盘');
});

test('watchPersonal catches rapid external flip immediately following setPersonalModel before poll tick', t => {
  const f = makeEnv(t, { settingsModel: RETIRED });
  let clock = 1796204000000;
  const w = guard.watchPersonal({ dataDir: f.dataDir, dir: f.configDir, intervalMs: 60000, now: () => clock });
  t.after(() => w.stop());

  // Hub 刚改好 GLM53，但还没等到下一次轮询，外部进程就在 2 秒后写回了 RETIRED。
  clock += 1000;
  setPersonalModel({ dataDir: f.dataDir, personalDir: f.configDir, model: GLM53, now: clock });
  clock += 2000;
  writeJson(path.join(f.configDir, 'settings.json'), { model: RETIRED, keepField: { ok: true } });
  w.check();

  assert.equal(readJson(path.join(f.configDir, 'settings.json')).model, GLM53, '应从持久化状态同步合法基线并拦截快速回写');
});

test('watchPersonal throttles rollback to avoid infinite write loops and respects env kill switch', t => {
  const f = makeEnv(t, { settingsModel: GLM53 });
  let clock = 1796205000000;
  const w = guard.watchPersonal({
    dataDir: f.dataDir, dir: f.configDir, intervalMs: 60000,
    rollbackMinGapMs: 5000, rollbackWindowMs: 60000, rollbackMaxInWindow: 2,
    now: () => clock,
  });
  t.after(() => w.stop());

  // 第 1 次触发回滚成功
  clock += 10000;
  writeJson(path.join(f.configDir, 'settings.json'), { model: RETIRED });
  w.check();
  assert.equal(readJson(path.join(f.configDir, 'settings.json')).model, GLM53);

  // 1 秒后（小于 minGapMs=5000）再次被写：应触发节流，不再循环写盘
  clock += 1000;
  writeJson(path.join(f.configDir, 'settings.json'), { model: RETIRED });
  w.check();
  assert.equal(readJson(path.join(f.configDir, 'settings.json')).model, RETIRED, '冷却期内应节流不写盘');
  const logText = fs.readFileSync(path.join(f.dataDir, 'logs', 'codeagent-model.log'), 'utf8');
  assert.match(logText, /event=default-model-rollback-throttled .*reason=min-gap/);

  // 环境变量开关关闭回滚
  process.env.AI_HUB_CODEAGENT_MODEL_AUTO_ROLLBACK = '0';
  const f2 = makeEnv(t, { settingsModel: GLM53 });
  process.env.AI_HUB_CODEAGENT_MODEL_AUTO_ROLLBACK = '0';
  const w2 = guard.watchPersonal({ dataDir: f2.dataDir, dir: f2.configDir, intervalMs: 60000, now: () => clock });
  t.after(() => w2.stop());
  clock += 10000;
  writeJson(path.join(f2.configDir, 'settings.json'), { model: RETIRED });
  w2.check();
  assert.equal(readJson(path.join(f2.configDir, 'settings.json')).model, RETIRED);
});

test('watchPersonal rolls back unpermitted model written while Hub was closed', t => {
  const f = makeEnv(t, { settingsModel: RETIRED });
  // 上一次 Hub 退出前记着的是合法的 GLM53
  writeJson(path.join(f.dataDir, 'logs', guard.STATE_FILE), { schema: 1, model: GLM53 });
  const w = guard.watchPersonal({ dataDir: f.dataDir, dir: f.configDir, intervalMs: 60000, now: () => 1796206000000 });
  t.after(() => w.stop());

  assert.equal(readJson(path.join(f.configDir, 'settings.json')).model, GLM53);
  assert.equal(guard.lastChange(f.dataDir).source, 'guard:invalid-model-rollback');
});
