'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const profile = require('../core/dsh-cli-profile');
const locator = require('../core/harness-locator');
const registry = require('../core/cli-tools/registry');

// 只生成启动参数，不执行外壳。用调用次数衡量同步查找，避免依赖机器负载。
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-dsh-taskmode-'));
  t.after(() => fs.rmSync(home, { recursive: true }));
  t.mock.method(os, 'homedir', () => home);
  const env = { HOME: home, USERPROFILE: home, CLAUDE_HUB_HOME_DIR: home, PATH: '',
    APPDATA: path.join(home, 'roaming'), LOCALAPPDATA: path.join(home, 'local'),
    AI_HUB_CLI_TOOLS_DIR: path.join(home, 'tools') };
  const recorded = path.join(home, 'recorded'), npm = path.join(env.APPDATA, 'npm');
  const put = (file, json) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(json));
  };
  put(path.join(home, '.dsh', 'hub-cli-runtime.json'), { root: recorded });
  function install(root) {
    const modules = path.join(root, 'node_modules');
    const tui = path.join(modules, '@deepseek-ai/dsh-tui');
    put(path.join(modules, '@deepseek-ai/dsh/lib/bin.js'), {});
    put(path.join(modules, '@deepseek-ai/dsh/package.json'), { version: '1.0.0' });
    const peers = { '@deepseek-ai/dsh-a': '^1', '@deepseek-ai/dsh-b': '^1' };
    put(path.join(tui, 'package.json'), { peerDependencies: peers });
    for (const name of Object.keys(peers)) put(path.join(modules, name, 'package.json'), { version: '1.0.0' });
    return tui;
  }
  const search = t.mock.method(locator, 'quickAll', () => []);
  const managed = t.mock.method(registry, 'managedDshRoot', () => null);
  return { home, env, recorded, npm, install, search, managed };
}

test('DSH 已登记的安装配套时停止找其他目录，仍逐个检查插件并感知变化', t => {
  const { env, recorded, npm, install, search, managed } = fixture(t);
  const tui = install(recorded);
  install(npm);
  const realpath = t.mock.method(fs, 'realpathSync');
  assert.equal(profile.resolveDshCliRuntime({}, env).root, recorded);
  assert.equal(realpath.mock.calls.filter(c => c.arguments[0] === tui).length, 1);
  assert.equal(search.mock.callCount(), 0);
  assert.equal(managed.mock.callCount(), 0);

  fs.unlinkSync(path.join(recorded, 'node_modules/@deepseek-ai/dsh-b/package.json'));
  const next = profile.diagnoseDshRuntime({}, env);
  assert.equal(next.runtime.root, npm);
  assert.equal(next.userRoot, recorded, '一键补齐仍指向第一份有核心和界面包的安装');
  assert.equal(search.mock.callCount(), 0);
  fs.unlinkSync(path.join(npm, 'node_modules/@deepseek-ai/dsh-a/package.json'));
  const broken = profile.diagnoseDshRuntime({}, env);
  assert.equal(broken.state, 'incomplete');
  assert.deepEqual(broken.missing, ['@deepseek-ai/dsh-b']);
  assert.equal(search.mock.callCount(), 1);
  assert.equal(managed.mock.callCount(), 1);
  install(recorded);
  assert.equal(profile.resolveDshCliRuntime({}, env).root, recorded);
});

test('DSH 指定目录跳过后备查找，体检仍报告桌面版，配置失效时查自管目录', t => {
  const { home, env, recorded, install, managed } = fixture(t);
  install(recorded);
  fs.mkdirSync(path.join(home, '.dsh/profiles/desktop'), { recursive: true });
  fs.writeFileSync(path.join(home, '.dsh/profiles/desktop/package.json'), '{}');
  assert.equal(profile.resolveDshCliRuntime({ cliRoot: recorded }, env).root, recorded);
  assert.equal(managed.mock.callCount(), 0);
  assert.equal(profile.diagnoseDshRuntime({ cliRoot: recorded }, env).desktop.via, 'profile');
  managed.mock.mockImplementation(() => recorded);
  assert.equal(profile.resolveDshCliRuntime({ cliRoot: path.join(home, 'missing') }, env).root, recorded);
  assert.equal(managed.mock.callCount(), 1);
});

test('DSH 双档卡片分别按本次模型、权限和 MCP 生成启动参数', t => {
  const { home, env, recorded, install, search } = fixture(t);
  install(recorded);
  const config = { companyCli: true, dshBackend: 'api', dshApiBaseUrl: 'https://example.invalid/v1',
    acp: { nodePath: process.execPath, providers: { 'deepseek-acp': {} } } };
  for (const [taskMode, permissionMode] of [['lean', 'default'], ['standard', 'acceptEdits']]) {
    const server = { name: 'extra', command: process.execPath, args: [taskMode], env: [] };
    const options = profile.buildDshCliOptions('deepseek-acp', {
      id: taskMode, cwd: home, dshCardAcp: true, taskMode, model: 'local-' + taskMode,
      permissionMode, extraAcpMcpServers: [server],
    }, config, path.join(home, 'data'), env);
    assert.equal(options.model, 'local-' + taskMode);
    assert.equal(options.permissionPolicy, 'ask');
    assert.equal(options.launch.env.DSH_PERMISSION_MODE, require('../core/permission-modes').dshPermission(permissionMode).sandbox);
    assert.deepEqual(options.mcpServers, [server]);
  }
  assert.equal(search.mock.callCount(), 0);
});
