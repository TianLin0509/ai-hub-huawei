'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const marks = require('../core/component-uninstall-marks');
const hooks = require('../core/claude-hook-integration');

test('公司启动脚本只改数据目录时不换账号，明确给出测试 home 才隔离 Claude 和 DeepSeek', () => {
  const { configDir } = require('../core/deepseek-claude-profile');
  const { isolatedCliHome } = require('../core/data-dir');
  const data = path.resolve(os.tmpdir(), 'hub-test-data');
  const env = { USERPROFILE: path.join(data, 'original'), CLAUDE_HUB_DATA_DIR: data };
  assert.equal(configDir(env), path.join(env.USERPROFILE, '.claude-deepseek'));
  assert.equal(isolatedCliHome(env), null);
  env.CLAUDE_HUB_HOME_DIR = path.join(data, 'test-home');
  assert.equal(isolatedCliHome(env), env.CLAUDE_HUB_HOME_DIR);
  assert.equal(configDir(env), path.join(env.CLAUDE_HUB_HOME_DIR, '.claude-deepseek'));
});

for (const deepseek of [false, true]) test((deepseek ? 'DeepSeek' : 'Claude') + ' 后装首轮和后续看护', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-hooks-'));
  const sourceScriptsDir = path.resolve(__dirname, '../scripts');
  const before = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = path.join(home, 'data');
  marks._resetForTests(() => false);
  t.after(() => {
    if (before == null) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = before;
    marks._resetForTests();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const options = { home, sourceScriptsDir, logger: {} };
  const { dirs, shouldAudit, deployForSession } = hooks.claudeHomeHooks(options);
  const target = path.join(home, deepseek ? '.claude-deepseek' : '.claude');
  const settings = path.join(target, 'settings.json');
  assert.deepEqual(dirs.filter(shouldAudit), []);
  const watcher = hooks.startClaudeHookIntegrationWatchdog({ claudeDirs: dirs, shouldAudit, sourceScriptsDir, logger: {} });
  t.after(() => watcher.stop());
  assert.deepEqual(watcher.audit(), []);
  assert.deepEqual(fs.readdirSync(home), []);
  assert.doesNotThrow(() => deployForSession(target, deepseek, null));
  assert.ok(!fs.existsSync(target));
  marks.markRemoved([target], 'claude');
  watcher.audit();
  const executable = path.join(home, 'claude.cmd');
  fs.writeFileSync(executable, '@exit /b 0');
  assert.equal(marks.agentAvailable('claude'), false);
  hooks.claudeHomeHooks({ ...options, isolated: true }).deployForSession(target, deepseek, executable);
  assert.ok(!fs.existsSync(target));
  deployForSession(target, deepseek, executable);
  const stop = () => hooks.hasManagedHook(JSON.parse(fs.readFileSync(settings, 'utf8')), 'Stop');
  assert.ok(stop());
  assert.ok(fs.existsSync(path.join(target, 'scripts', 'session-hub-hook.js')));
  assert.ok(!fs.existsSync(dirs.find(d => d !== target)));
  fs.writeFileSync(settings, '{"theme":"dark","hooks":{"Stop":[]}}');
  watcher.audit();
  assert.ok(stop());
  assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).theme, 'dark');
  if (deepseek) {
    marks._resetForTests(() => true);
    watcher.audit();
    assert.ok(hooks.hasManagedHook(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')), 'Stop'));
  }
});

test('启动配置指定的绝对路径可以部署，临时会话给的任意路径不写入', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-hook-custom-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const custom = path.join(home, 'custom');
  fs.mkdirSync(custom);
  const config = { home, sourceScriptsDir: path.resolve(__dirname, '../scripts'), logger: {},
    env: { CLAUDE_CONFIG_DIR: custom + path.sep } };
  const h = hooks.claudeHomeHooks(config);
  h.deployForSession(custom, false, process.execPath);
  assert.ok(fs.existsSync(path.join(custom, 'settings.json')));
  const other = path.join(home, 'other');
  h.deployForSession(other, false, process.execPath);
  assert.ok(!fs.existsSync(other));
});
