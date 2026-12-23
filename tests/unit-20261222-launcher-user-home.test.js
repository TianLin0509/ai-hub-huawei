'use strict';
// 隔离实例默认不碰真实用户目录（2026-12-22）：起因见 helpers/isolated-user-home.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { buildIsolatedHubEnv, launchIsolatedHub } = require('./helpers/hub-launcher');
const { accountHomes, accountRoot, assertAccountHomesInside } = require('./helpers/isolated-user-home');
const HUB = path.resolve(__dirname, '..');
function rig(t, config) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-home-iso-')), data = path.join(root, 'data');
  fs.mkdirSync(data); if (config) fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify(config));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, data };
}

test('默认把用户目录圈进测试根，三家账号目录都不越界', t => {
  const { root, data } = rig(t);
  const env = buildIsolatedHubEnv(data);
  for (const k of ['USERPROFILE', 'HOME']) assert.equal(env[k], path.join(data, 'user-home'), k);
  assert.equal(Object.keys(env).some(k => /^HOME(DRIVE|PATH)$/i.test(k)), false);
  const homes = accountHomes(env, HUB);
  assert.ok(homes.some(x => x.kind === 'antigravity' && x.id === 'second'), '列到了默认账号'); // 公司版把 Codex、Claude 的多账号列表清空，只剩这家
  for (const x of homes) assert.ok(!path.relative(root, x.dir).startsWith('..'), `${x.kind}/${x.id} ${x.dir}`);
  assert.doesNotThrow(() => assertAccountHomesInside(env, { testRoot: root, hubRoot: HUB }));
});

test('allowExternalState 也不带出真实用户目录；没有放开的口子', t => {
  const { data } = rig(t);
  for (const opts of [{ allowExternalState: true }, { realUserHome: '要核对本机证书库里的真实条目' }])
    assert.equal(buildIsolatedHubEnv(data, {}, process.env, opts).USERPROFILE, path.join(data, 'user-home'));
});

test('用例自己指定的用户目录要在测试根内', t => {
  const { root, data } = rig(t);
  const own = path.join(root, 'me');
  const env = buildIsolatedHubEnv(data, { USERPROFILE: own });
  assert.equal(env.USERPROFILE, own); assert.equal(env.HOME, own);
  assert.throws(() => buildIsolatedHubEnv(data, { USERPROFILE: os.homedir() }), /inside the test root/);
});

test('配置里写了测试根以外的账号目录：拒绝启动，不起进程', async t => {
  for (const key of ['antigravity']) { // 另两家的列表公司版读完就清空
    const { data } = rig(t, { providers: { [key]: { subscription_profiles: [{ id: 'outside', label: 'x', home: path.join(os.homedir(), '.some-real-profile') }] } } });
    await assert.rejects(launchIsolatedHub({ dataDir: data, port: 1, label: 'never', executablePath: path.join(data, 'never.exe') }), /account homes outside the test root/, key);
  }
});

test('没有启动器时，默认第二个 Codex 账号也跟着隔离变量走（和 Claude、Antigravity 一致）', () => {
  const run = env => require('node:child_process').execFileSync(process.execPath, ['-e', "process.stdout.write(require(process.cwd()+'/core/hub-config').normalizeCodexSubscriptionProfiles().find(p=>p.id==='second').home)"], { cwd: HUB, encoding: 'utf8', windowsHide: true, env: { ...process.env, CLAUDE_HUB_DATA_DIR: path.join(os.tmpdir(), 'no-such-hub-data'), CLAUDE_HUB_HOME_DIR: '', ...env } });
  const iso = path.join(os.tmpdir(), 'iso-home');
  assert.equal(run({ CLAUDE_HUB_HOME_DIR: iso }), path.join(iso, '.codex-profiles', 'second'));
  assert.equal(run({}), path.join(os.homedir(), '.codex-profiles', 'second'), '生产不变');
});

// 算目录的函数会顺手读该目录的登录文件：子进程的系统用户目录一律换成临时目录，测试本身不碰真实登录。
function fakeSystemHome(t) { const { root } = rig(t); const env = { ...process.env, USERPROFILE: root, HOME: root }; delete env.CLAUDE_HUB_HOME_DIR; delete env.CODEX_HOME; return { home: root, env }; }
test('查 Codex 主账号额度的目录跟着隔离变量走，不落到真实用户目录', t => {
  const sys = fakeSystemHome(t);
  const run = env => require('node:child_process').execFileSync(process.execPath, ['-e', "process.stdout.write(require(process.cwd()+'/core/codex-usage-scope').resolveCodexUsageScope({}, { hubDataDir: '.' }).home)"],
    { cwd: HUB, encoding: 'utf8', windowsHide: true, env: { ...sys.env, ...env } });
  const iso = path.join(sys.home, 'iso-home');
  assert.equal(path.resolve(run({ CLAUDE_HUB_HOME_DIR: iso })), path.join(iso, '.codex'));
  assert.equal(path.resolve(run({})), path.join(sys.home, '.codex'), '生产不变');
  const main = fs.readFileSync(path.join(HUB, 'main.js'), 'utf8');
  assert.doesNotMatch(main, /homeDir:\s*os\.homedir\(\)/, 'main.js 不能绕过隔离变量直接传系统用户目录');
});

test('会话自己的账号环境不带进隔离实例；allowExternalState 也一样', t => {
  const { root, data } = rig(t);
  const base = { ...process.env, CODEX_HOME: 'C:\\outside\\codex', GEMINI_CLI_HOME: 'C:\\outside', SSH_TTY: '1', AI_HUB_ANTIGRAVITY_COMMAND: 'C:\\outside\\agy.exe', AI_HUB_ANTIGRAVITY_HOME: 'C:\\outside', KIMI_CODE_HOME: 'C:\\outside', CODEAGENT3_CONFIG_DIR: 'C:\\outside' };
  for (const allowExternalState of [false, true]) {
    const env = buildIsolatedHubEnv(data, {}, base, { allowExternalState });
    assert.notEqual(env.CODEX_HOME, base.CODEX_HOME);
    for (const k of ['GEMINI_CLI_HOME', 'SSH_TTY', 'AI_HUB_ANTIGRAVITY_COMMAND', 'AI_HUB_ANTIGRAVITY_HOME', 'KIMI_CODE_HOME']) assert.equal(env[k], undefined, k);
    assert.equal(env.CODEAGENT3_CONFIG_DIR, '');
    assert.doesNotThrow(() => assertAccountHomesInside(env, { testRoot: root, hubRoot: HUB }));
  }
});

test('旧安装包和隐藏账号也查', async t => {
  const { root, data } = rig(t);
  const env = { ...buildIsolatedHubEnv(data), USERPROFILE: path.join(os.tmpdir(), 'outside-home') };
  assert.throws(() => assertAccountHomesInside(env, { testRoot: root, hubRoot: HUB, legacy: true }), /codex\/default/);
  const cfg = rig(t, { providers: { antigravity: { subscription_profiles: [{ id: 'gone', label: 'x', hidden: true, home: path.join(os.homedir(), '.hidden-real') }] } } });
  await assert.rejects(launchIsolatedHub({ dataDir: cfg.data, port: 1, label: 'never', executablePath: path.join(cfg.data, 'never.exe') }), /antigravity\/gone/);
});

test('用例经 extraEnv 指到测试根以外的账号目录：拒绝启动', async t => {
  for (const key of ['AI_HUB_ANTIGRAVITY_HOME', 'GEMINI_CLI_HOME', 'CODEX_SQLITE_HOME', 'KIMI_CODE_HOME']) {
    const { data } = rig(t);
    await assert.rejects(launchIsolatedHub({ dataDir: data, port: 1, label: 'never', extraEnv: { [key]: path.join(os.tmpdir(), 'no-such-outside') }, executablePath: path.join(data, 'never.exe') }), new RegExp(`account homes outside the test root.*${key}`), key);
  }
});

test('数据目录的上一级装着用户目录或是盘根时，边界收窄成数据目录本身', () => {
  const home = os.homedir(), disk = path.parse(home).root;
  assert.equal(accountRoot(path.join(home, 'my-test')), path.join(home, 'my-test'));
  assert.equal(accountRoot(path.join(disk, 'my-test')), path.join(disk, 'my-test'));
  assert.equal(accountRoot(path.join(os.tmpdir(), 'a', 'data')), path.join(os.tmpdir(), 'a'));
});

test('查 Kimi 额度的目录跟着隔离变量走；生产不变', () => {
  const { resolveKimiHome } = require('../main/usage/kimi-account-usage');
  const iso = path.join(os.tmpdir(), 'iso-home');
  assert.equal(resolveKimiHome('', { CLAUDE_HUB_HOME_DIR: iso }), path.join(iso, '.kimi-code'));
  assert.equal(resolveKimiHome('', {}), path.join(os.homedir(), '.kimi-code'));
  const main = fs.readFileSync(path.join(HUB, 'main.js'), 'utf8');
  assert.match(main, /KIMI_CODE_HOME \|\| path\.join\(process\.env\.CLAUDE_HUB_HOME_DIR \|\| os\.homedir\(\), '\.kimi-code'\)/);
});

test('隔离实例起不了真实 Antigravity CLI；假 CLI 照常', async t => {
  const { data } = rig(t);
  const { resolveCommand } = require('../core/antigravity-config');
  assert.match(resolveCommand({ CLAUDE_HUB_HOME_DIR: data, PATH: process.env.PATH }), /no-real-antigravity/);
  assert.equal(resolveCommand({ CLAUDE_HUB_HOME_DIR: data, AI_HUB_ANTIGRAVITY_COMMAND: 'fake.exe' }), 'fake.exe');
  await assert.rejects(launchIsolatedHub({ dataDir: data, port: 1, label: 'never', extraEnv: { AI_HUB_ANTIGRAVITY_COMMAND: 'D:/DevTools/AntigravityCLI/bin/agy.exe' }, executablePath: path.join(data, 'never.exe') }), /real Antigravity CLI/);
  assert.doesNotMatch(resolveCommand({ PATH: '' }), /no-real-antigravity/, '生产不变');
});

test('没设隔离变量时，Codex 两个账号读的目录和改前逐字相同', t => {
  const sys = fakeSystemHome(t);
  const code = "const s=require(process.cwd()+'/core/codex-usage-scope').resolveCodexUsageScope({}, { hubDataDir: '.' });process.stdout.write(JSON.stringify([s.home,s.sessionsRoot,require(process.cwd()+'/core/hub-config').normalizeCodexSubscriptionProfiles().find(p=>p.id==='second').home]))";
  const got = JSON.parse(require('node:child_process').execFileSync(process.execPath, ['-e', code], { cwd: HUB, encoding: 'utf8', windowsHide: true, env: sys.env }));
  assert.deepEqual(got, [path.join(sys.home, '.codex'), path.join(sys.home, '.codex', 'sessions'), path.join(sys.home, '.codex-profiles', 'second')]);
});
