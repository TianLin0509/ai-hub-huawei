'use strict';
// A-08 附带（2026-11-28 黄区 f09d）：新会话日志先记「CLI 记着 GLM-5.2-WX-Auto，不开菜单」，随后仍为同一个模型开 /model 菜单，
// 撞上启动公告被判未就绪，首句没发出。模型是从账号默认推出来的、又正是 CLI 这次启动会用的那个时，不再开菜单。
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
const { _private } = require('../core/session-manager');
Module._load = originalLoad;
const GLM = 'GLM-5.2-WX-Auto', DS = 'deepseek-v4.1-flash-1017';

// 首次打开：serve 清单还没读到（没有探测文件），--settings 写法拿不准，以前只能靠 /model 菜单。
const HELP = 'Usage: codeagent\n --settings <file>\n --resume <id>\n';
function fixture(t, help = HELP) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'menu-skip-'));
  const cfg = path.join(root, '.cac');
  fs.mkdirSync(cfg);
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ model: GLM }));
  const before = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = root;
  const config = require('../core/hub-config');
  config.clearConfigCache();
  t.mock.method(require('../core/codeagent-capabilities'), 'readHelp', () => help);
  t.mock.method(require('../core/codeagent-serve'), 'serveEnabled', () => true);
  t.after(() => {
    if (before === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = before;
    config.clearConfigCache(); fs.rmSync(root, { recursive: true, force: true });
  });
  const launch = (opts, cwd = root) => _private.buildCodeAgentPtyLaunch('menu-skip', 'codeagent', { mcpProfile: 'full', ...opts }, cwd,
    { HOME: root, USERPROFILE: root }, { command: 'never-run', configDir: cfg });
  return { launch, cwd: root, modelsFile: require('../core/codeagent-pool').personalModelsFile(root) };
}

test('model pinned from the account default and equal to what CLI starts with: no /model menu', t => {
  const built = fixture(t).launch({});
  assert.equal(built.settingsModel, '', '首次打开、清单未知时 --settings 写法拿不准（夹具前提）');
  assert.equal(built.model, GLM);
  assert.equal(built.requiresMenu, false);
  assert.equal(built.menuSkippedSameAsCli, true);
});

// 2026-11-29 黄区 156（PPT 素材助理首问失败）：明确指定、清单未知（没法用 --settings）、又正是 CLI 默认时也不开菜单，回答后核对实际模型。
test('explicitly chosen model equal to the CLI default with an unknown list: no /model menu', t => {
  const built = fixture(t).launch({ model: GLM, codeagentModelPick: true });
  assert.equal(built.settingsModel, '');
  assert.equal(built.requiresMenu, false);
  assert.equal(built.menuSkippedSameAsCli, true);
});

test('explicit model differing from the CLI default only by case: still skipped', t => {
  const f = fixture(t);
  const built = f.launch({ model: GLM.toUpperCase(), codeagentModelPick: true });
  assert.equal(built.requiresMenu, false);
  assert.equal(built.menuSkippedSameAsCli, true);
});

test('explicit model with a known serve list: original path (--settings), no skip flag', t => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.modelsFile), { recursive: true });
  fs.writeFileSync(f.modelsFile, JSON.stringify({ models: [GLM, DS], source: 'serve', at: new Date().toISOString() }));
  const built = f.launch({ model: GLM, codeagentModelPick: true });
  assert.equal(built.settingsModel, GLM);
  assert.equal(built.requiresMenu, false);
  assert.ok(!built.menuSkippedSameAsCli);
});

// 审查 P1：工作目录 .cac/settings.local.json 的 model 会盖过账号默认，有效模型不是它就照开菜单。
test('explicit model equal to the account default but overridden by a local settings file: menu opens', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.cwd, '.cac', 'settings.local.json'), JSON.stringify({ model: DS }));
  const built = f.launch({ model: GLM, codeagentModelPick: true });
  assert.equal(built.requiresMenu, true);
  assert.ok(!built.menuSkippedSameAsCli);
});

test('a separate work folder whose .cac/settings.local.json names another model: menu opens', t => {
  const f = fixture(t);
  const proj = path.join(f.cwd, 'proj');
  fs.mkdirSync(path.join(proj, '.cac'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.cac', 'settings.local.json'), JSON.stringify({ model: DS }));
  const built = f.launch({ model: GLM, codeagentModelPick: true }, proj);
  assert.equal(built.requiresMenu, true);
  assert.ok(!built.menuSkippedSameAsCli);
  // 同一目录没有局部覆盖时照样跳过。
  const clean = path.join(f.cwd, 'clean');
  fs.mkdirSync(clean);
  assert.equal(f.launch({ model: GLM, codeagentModelPick: true }, clean).menuSkippedSameAsCli, true);
});

test('work folder local GLM + account DS + explicitly DS: menu opens', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.cwd, '.cac', 'settings.json'), JSON.stringify({ model: DS }));
  const proj = path.join(f.cwd, 'proj-glm');
  fs.mkdirSync(path.join(proj, '.cac'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.cac', 'settings.local.json'), JSON.stringify({ model: GLM }));
  const built = f.launch({ model: DS, codeagentModelPick: true }, proj);
  assert.equal(built.requiresMenu, true);
  assert.ok(!built.menuSkippedSameAsCli);
});

test('a settings file that cannot be read reliably: menu opens', t => {
  const f = fixture(t);
  for (const body of ['{ not json', JSON.stringify({ model: 42 }), JSON.stringify({ model: '' }), '[]']) {
    const proj = fs.mkdtempSync(path.join(f.cwd, 'proj-bad-'));
    fs.mkdirSync(path.join(proj, '.cac'));
    fs.writeFileSync(path.join(proj, '.cac', 'settings.json'), body);
    const built = f.launch({ model: GLM, codeagentModelPick: true }, proj);
    assert.equal(built.requiresMenu, true, body);
  }
});

test('channel session with a project override: skip only if --setting-sources user survives the CLI capability filter', t => {
  const setup = f => {
    const proj = path.join(f.cwd, 'proj-channel');
    fs.mkdirSync(path.join(proj, '.cac'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.cac', 'settings.local.json'), JSON.stringify({ model: DS }));
    return proj;
  };
  const opts = { model: GLM, codeagentModelPick: true, purpose: 'company-assistant' };
  const oldCli = fixture(t);
  const dropped = oldCli.launch(opts, setup(oldCli));
  assert.ok(!dropped.cmd.includes('--setting-sources'), '夹具前提：旧 CLI 的 help 没有 --setting-sources，被删掉');
  assert.equal(dropped.requiresMenu, true);
  assert.ok(!dropped.menuSkippedSameAsCli);
});

// 2026-11-29 黄区 157 真机：带 --setting-sources user 时 CLI 仍按工作区 settings.local.json 的模型作答，所以照样核项目配置。
test('channel session keeping --setting-sources user still honours a project override: menu opens', t => {
  const f = fixture(t, HELP + ' --setting-sources <sources>\n');
  const proj = path.join(f.cwd, 'proj-channel');
  fs.mkdirSync(path.join(proj, '.cac'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.cac', 'settings.local.json'), JSON.stringify({ model: DS }));
  const built = f.launch({ model: GLM, codeagentModelPick: true, purpose: 'company-assistant' }, proj);
  assert.ok(built.cmd.includes('--setting-sources user'), '夹具前提：参数保留');
  assert.equal(built.requiresMenu, true);
  assert.ok(!built.menuSkippedSameAsCli);
  // 工作区没有覆盖时照样跳过。
  const clean = path.join(f.cwd, 'proj-channel-clean');
  fs.mkdirSync(clean);
  assert.equal(f.launch({ model: GLM, codeagentModelPick: true, purpose: 'company-assistant' }, clean).menuSkippedSameAsCli, true);
});

test('local settings naming the same model (other case) does not block the skip', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.cwd, '.cac', 'settings.local.json'), JSON.stringify({ model: GLM.toLowerCase() }));
  const built = f.launch({ model: GLM, codeagentModelPick: true });
  assert.equal(built.requiresMenu, false);
  assert.equal(built.menuSkippedSameAsCli, true);
});

test('explicit model not equal to the CLI default with an unknown list: menu opens', t => {
  const built = fixture(t).launch({ model: DS, codeagentModelPick: true });
  assert.equal(built.requiresMenu, true);
  assert.ok(!built.menuSkippedSameAsCli);
});

test('default differs from what Hub pins (e.g. replacement): menu still opens', t => {
  const built = fixture(t).launch({ fixedModel: DS });
  assert.ok(built.settingsModel || built.requiresMenu);
  assert.ok(!built.menuSkippedSameAsCli);
});
