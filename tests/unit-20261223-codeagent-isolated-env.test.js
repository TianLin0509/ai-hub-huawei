'use strict';
// 仅用临时目录、假登录和注入的注册表读数，走启动器 → 启动快照 → 产品目录判定。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { buildIsolatedHubEnv } = require('./helpers/hub-launcher');
const { codeAgentLoginDir } = require('./helpers/codeagent-login-dir');
const launch = require('../core/clean-launch-env');
const config = require('../core/codeagent-config');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cac-env-'));
  const home = path.join(root, 'parent'), outside = path.join(home, '.cac'), data = path.join(root, 'run', 'data');
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  t.after(() => { config.setInheritedDecision(null); fs.rmSync(root, { recursive: true, force: true }); });
  return { data, home, outside, base: { USERPROFILE: home, CODEAGENT3_CONFIG_DIR: outside } };
}

async function startup(env, layer, outside) {
  launch.cleanOwnEnvAtStartup({ env });
  const snapshot = launch.inheritedEnv(), reads = [];
  await config.loadInheritedDecision({ env: snapshot, provider: {}, dataDir: env.CLAUDE_HUB_DATA_DIR,
    read: async name => { reads.push(name); return { [layer]: outside }; } });
  return { source: config.configDirSource(snapshot, {}), dir: config.resolveCodeAgentConfigDir(env, {}).configDir, reads };
}

test('父进程和用户级变量都指向外部目录：显式置空，默认使用隔离用户目录', async t => {
  const { data, outside, base } = fixture(t);
  const env = buildIsolatedHubEnv(data, {}, base);
  assert.deepEqual(await startup(env, 'user', outside), { source: 'default', dir: path.join(data, 'user-home', '.cac'), reads: [] });
  assert.equal(env.CODEAGENT3_CONFIG_DIR, '');
  assert.equal(base.CODEAGENT3_CONFIG_DIR, outside);
});

test('改名的变量也不能带进来，Windows 大小写变体不残留', async t => {
  const { data, outside, base } = fixture(t);
  for (const key of ['CUSTOM_CA_HOME', 'custom_ca_home']) {
    const env = buildIsolatedHubEnv(data, {}, { ...base, AI_HUB_CODEAGENT_CONFIG_ENV: 'CUSTOM_CA_HOME', [key]: outside });
    assert.deepEqual(await startup(env, 'user', outside), { source: 'default', dir: path.join(data, 'user-home', '.cac'), reads: [] });
    assert.equal(env.CUSTOM_CA_HOME, '');
    assert.equal(env.custom_ca_home, undefined);
  }
});

for (const layer of ['user', 'system']) {
  test(`模拟启动快照再次带上外部目录：隔离实例不读、不采用 ${layer} 环境，普通实例照旧`, async t => {
    const { data, outside, base } = fixture(t);
    const env = buildIsolatedHubEnv(data, {}, base, { windowMode: 'hidden' });
    env.CODEAGENT3_CONFIG_DIR = outside; // 单独验证产品防线，不依赖启动器已清空。
    assert.deepEqual(await startup(env, layer, outside), { source: 'default', dir: path.join(data, 'user-home', '.cac'), reads: [] });
    delete env.CLAUDE_HUB_E2E_WINDOW_MODE;
    delete env.CLAUDE_HUB_E2E;
    assert.deepEqual(await startup(env, layer, outside), { source: 'inherited-' + layer + '-env', dir: outside, reads: ['CODEAGENT3_CONFIG_DIR'] });
  });
}

test('显式目录只许在测试根内，改名、大小写变体和放开数据目录都不能越界', t => {
  const { data, outside, base } = fixture(t);
  const rename = { AI_HUB_CODEAGENT_CONFIG_ENV: 'CUSTOM_CA_HOME' };
  for (const key of ['CODEAGENT3_CONFIG_DIR', 'AI_HUB_CODEAGENT_CONFIG_DIR', 'CUSTOM_CA_HOME', 'custom_ca_home']) {
    assert.throws(() => buildIsolatedHubEnv(data, { ...rename, [key]: outside }, base, { allowExternalState: true }),
      /account homes outside the test root.*codeagent/i, key);
  }
  const dir = path.join(data, 'fixture');
  const env = buildIsolatedHubEnv(data, { ...rename, CUSTOM_CA_HOME: dir, AI_HUB_CODEAGENT_CONFIG_DIR: dir }, base);
  assert.equal(env.CUSTOM_CA_HOME, dir);
  assert.equal(config.resolveCodeAgentConfigDir(env, {}).configDir, dir);
});

test('共用入口登记的原目录照旧由用户目录解析，另一个继承目录不能顶替它', async t => {
  const { data, home, outside, base } = fixture(t);
  fs.writeFileSync(path.join(outside, '.credentials.json'), '{"fake":true}');
  const login = codeAgentLoginDir(null, { env: base, argv: ['node', 'x', '--codeagent-config', outside, '--on-test-machine'] });
  const other = path.join(home, 'other');
  const env = buildIsolatedHubEnv(data, login.hubEnv(data), { ...base, AI_HUB_CODEAGENT_CONFIG_ENV: 'ALT_DIR', ALT_DIR: other });
  assert.deepEqual(await startup(env, 'user', other), { source: 'default', dir: outside, reads: [] });
  assert.equal(env.CODEAGENT3_CONFIG_DIR, '');
  assert.equal(env.AI_HUB_CODEAGENT_CONFIG_DIR, '');
});
