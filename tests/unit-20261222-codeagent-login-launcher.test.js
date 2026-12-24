'use strict';
// 启动器圈住用户目录后，绿区真机脚本仍要能用那台机器原来登录的 CodeAgent；别的脚本照样被圈住。全程用假用户目录和假登录。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const HUB = path.resolve(__dirname, '..');
function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-login-grant-')), home = path.join(root, 'who', 'home'), data = path.join(root, 'run', 'data');
  const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  fs.mkdirSync(data, { recursive: true }); put(path.join(home, '.cac', '.credentials.json'), '{"fake":true}');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, home, data, put };
}
// 在假用户目录的子进程里走一遍：entry=true 走共用入口；返回启动器给隔离 Hub 的环境、产品解析到的 CodeAgent 目录、账号核对结果。
function go(r, { entry, legacy = false, app = {}, extra = '{}' }) {
  const code = `const R=p=>require(process.cwd()+p),L=R('/tests/helpers/hub-launcher'),U=R('/tests/helpers/isolated-user-home'),D=${JSON.stringify(r.data)};
const login=${entry}?R('/tests/helpers/codeagent-login-dir').codeAgentLoginDir(null,{argv:['node','x','--codeagent-config',${JSON.stringify(path.join(r.home, '.cac'))},'--on-test-machine']}):null;
const out={};try{const env=L.buildIsolatedHubEnv(D,{...(login?login.hubEnv(D):{}),...${extra}},process.env,{});out.env=env;out.cac=R('/core/codeagent-config').resolveCodeAgentConfigDir(env,{}).configDir;
U.assertAccountHomesInside(env,{testRoot:U.accountRoot(D),hubRoot:process.cwd(),legacy:${legacy},app:${JSON.stringify(app)}});out.ok=true}catch(e){out.error=e.message}
process.stdout.write('@@'+JSON.stringify(out))`;
  const env = { ...process.env, USERPROFILE: r.home, HOME: r.home }; for (const k of ['CODEAGENT3_CONFIG_DIR', 'AI_HUB_CODEAGENT_CONFIG_DIR', 'CLAUDE_HUB_HOME_DIR']) delete env[k];
  const text = execFileSync(process.execPath, ['-e', code], { cwd: HUB, encoding: 'utf8', windowsHide: true, env });
  return JSON.parse(text.slice(text.lastIndexOf('@@') + 2));
}

test('走共用入口：解析到原来的 ~/.cac；Claude、Codex、Gemini、Kimi 都固定在测试根', t => {
  const r = rig(t), got = go(r, { entry: true });
  assert.equal(got.error, undefined); assert.equal(got.cac, path.join(r.home, '.cac')); assert.equal(got.env.USERPROFILE, r.home);
  for (const k of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_CLI_HOME', 'KIMI_CODE_HOME', 'CLAUDE_HUB_HOME_DIR']) assert.ok(got.env[k].startsWith(path.join(r.root, 'run') + path.sep), `${k} ${got.env[k]}`);
});

test('不走共用入口：照样圈住，解析不到原来的 ~/.cac', t => {
  const r = rig(t), got = go(r, { entry: false });
  assert.equal(got.ok, true); assert.notEqual(got.cac, path.join(r.home, '.cac')); assert.ok(got.env.USERPROFILE.startsWith(r.data));
});

test('放行时别家目录照样核对；旧安装包遇到本机有 Codex、WeLink 登录或会改默认模型就拒绝', t => {
  const r = rig(t), outside = path.join(r.root, 'who', 'other');
  assert.match(go(r, { entry: true, extra: JSON.stringify({ KIMI_CODE_HOME: outside }) }).error, /account homes outside the test root.*kimi/);
  assert.match(go(r, { entry: true, extra: JSON.stringify({ USERPROFILE: path.join(r.data, 'x') }) }).error, /不能再改 USERPROFILE/);
  assert.match(go(r, { entry: true, legacy: true }).error || '', /安装包太旧/, '只有 .credentials.json、没有 settings.json 也拦'); assert.equal(go(r, { entry: true, legacy: true, app: { entryPath: HUB } }).ok, true);
  const exe = (name, text) => { const f = path.join(r.root, name, 'Hub.exe'); r.put(path.join(r.root, name, 'resources', 'app.asar'), text); return { entryPath: '--x', executablePath: f }; };
  const codex = 'opts.homeDir || process.env.CLAUDE_HUB_HOME_DIR || os.homedir()', welink = 'function offLimits(', menu = 'AI_HUB_TEST_FORBID_MODEL_MENU', desk = 'AI_HUB_TEST_WELINK_DESKTOP_DIR', pad = 'x'.repeat((4 << 20) - 9); // 标记故意跨在两段读取之间
  const old = exe('old', 'x'.repeat(5e6)), now = exe('now', pad + codex + 'x'.repeat(99) + welink + menu + desk);
  for (const [rel, half] of [['.codex/auth.json', welink + menu + desk], ['.welink-cli/credentials.json', codex + menu + desk],
    ['.cac/settings.json', codex + welink + desk], ['AppData/Roaming/WeLink_Desktop/UserData/x00200002/user.db', codex + welink + menu]]) {
    const file = path.join(r.home, ...rel.split('/')); r.put(file, '{}');
    for (const app of [old, exe('half', pad + half)]) assert.match(go(r, { entry: true, legacy: true, app }).error || '', /安装包太旧/, rel);
    assert.equal(go(r, { entry: true, legacy: true, app: now }).ok, true, '新安装包认得固定目录');
    assert.equal(go(r, { entry: true, legacy: true, app: { entryPath: HUB } }).ok, true, '源码目录');
    assert.match(go(r, { entry: true, legacy: true, app: { ...old, entryPath: HUB } }).error || '', /安装包太旧/, '旧安装包配新源码目录：实际跑的是旧包');
    assert.equal(go(r, { entry: true }).ok, true); fs.rmSync(file);
  }
});

test('自己收尾的驱动：显式给了目录才登记得上；没给、给错都不行', t => {
  const r = rig(t), { allowLogin } = require('./helpers/codeagent-login-dir'), env = { USERPROFILE: r.home };
  assert.throws(() => allowLogin(r.data, { argv: ['node', 'x'], env }), /--codeagent-config/);
  assert.throws(() => allowLogin(r.data, { argv: ['node', 'x', `--codeagent-config=${path.join(r.root, 'other')}`], env }), /必须是本机用户目录下的/);
  allowLogin(r.data, { argv: ['node', 'x', `--codeagent-config=${path.join(r.home, '.cac')}`], env });
  const got = require('./helpers/hub-launcher').buildIsolatedHubEnv(r.data, { AI_HUB_CODEAGENT_CONFIG_DIR: '' }, process.env, {});
  assert.equal(require('../core/codeagent-config').resolveCodeAgentConfigDir(got, {}).configDir, path.join(r.home, '.cac'));
  assert.ok(got.CLAUDE_CONFIG_DIR.startsWith(r.data) && got.CODEX_HOME.startsWith(r.data));
});

test('不走共用入口直接传真实 CodeAgent 目录：拒绝；测试根里的假目录照常', t => {
  const r = rig(t);
  for (const k of ['AI_HUB_CODEAGENT_CONFIG_DIR', 'CODEAGENT3_CONFIG_DIR']) assert.match(go(r, { entry: false, extra: JSON.stringify({ [k]: path.join(r.home, '.cac') }) }).error || '', /account homes outside the test root.*codeagent/, k);
  assert.equal(go(r, { entry: false, extra: JSON.stringify({ AI_HUB_CODEAGENT_CONFIG_DIR: path.join(r.root, 'run', 'personal') }) }).ok, true);
});

test('放行时：命中产品的 WeLink 隔离判断，命令默认用替身', t => {
  const r = rig(t), env = go(r, { entry: true }).env, { offLimits } = require('../core/company-assistant/welink-home');
  assert.equal(offLimits(env.USERPROFILE, env, r.home), true); assert.equal(offLimits(r.home, { USERPROFILE: r.home }, r.home), false, '生产不变');
  assert.match(env.CLAUDE_HUB_WELINK_CLI, /welink-cli-standin\.js$/); assert.ok(fs.existsSync(env.CLAUDE_HUB_WELINK_CLI));
});

test('保留真实用户目录时企业助理、助理定时器关死，welink-cli 只能是替身脚本；调用方覆盖不了', t => {
  const r = rig(t), standin = require('./helpers/isolated-user-home').WELINK_STANDIN;
  const got = go(r, { entry: true });
  assert.equal(got.error, undefined);
  assert.deepEqual([got.env.CLAUDE_HUB_COMPANY_ASSISTANT, got.env.CLAUDE_HUB_ASSISTANT_TIMER, got.env.CLAUDE_HUB_WELINK_CLI], ['0', '0', standin]);
  // 后写键想打开：定时器照样关；打开助理直接拒绝启动
  assert.equal(go(r, { entry: true, extra: JSON.stringify({ CLAUDE_HUB_ASSISTANT_TIMER: '1', CLAUDE_HUB_WELINK_HOME: path.join(r.home, 'x') }) }).env.CLAUDE_HUB_ASSISTANT_TIMER, '0');
  assert.match(go(r, { entry: true, extra: JSON.stringify({ CLAUDE_HUB_COMPANY_ASSISTANT: '1' }) }).error, /不能打开企业助理/);
  // 测试根外的 CLI、测试根里的 exe、不存在的替身、清空：都拒绝或回到仓库替身
  const realCli = path.join(r.home, 'npm', 'welink-cli.exe'), rootExe = path.join(r.root, 'run', 'welink-cli.exe'), rootJs = path.join(r.root, 'run', 'fake-welink.js');
  r.put(realCli, ''); r.put(rootExe, ''); r.put(rootJs, '');
  // 仓库里不是登记替身的脚本（main.js、别的 fixtures）也拒绝
  for (const cli of [realCli, rootExe, path.join(r.root, 'run', 'missing.js'), path.join(HUB, 'main.js'), path.join(HUB, 'tests', 'fixtures', 'welink-blackboard-snapshots.js')]) assert.match(go(r, { entry: true, extra: JSON.stringify({ CLAUDE_HUB_WELINK_CLI: cli }) }).error || '', /必须是仓库登记的替身/, cli);
  assert.equal(go(r, { entry: true, extra: JSON.stringify({ CLAUDE_HUB_WELINK_CLI: standin }) }).env.CLAUDE_HUB_WELINK_CLI, standin);
  assert.equal(go(r, { entry: true, extra: JSON.stringify({ CLAUDE_HUB_WELINK_CLI: rootJs }) }).env.CLAUDE_HUB_WELINK_CLI, rootJs);
  assert.equal(go(r, { entry: true, extra: JSON.stringify({ CLAUDE_HUB_WELINK_CLI: '' }) }).env.CLAUDE_HUB_WELINK_CLI, standin);
  // 不走共用入口的照旧，不受影响
  assert.equal(go(r, { entry: false, extra: JSON.stringify({ CLAUDE_HUB_COMPANY_ASSISTANT: '1' }) }).env.CLAUDE_HUB_COMPANY_ASSISTANT, '1');
});

test('保留真实用户目录：从终端继承的真 welink-cli——共用入口换成替身，只调 allowLogin 的驱动拒绝启动', t => {
  const r = rig(t), realCli = path.join(r.home, 'npm', 'welink-cli.exe'), had = process.env.CLAUDE_HUB_WELINK_CLI;
  r.put(realCli, ''); process.env.CLAUDE_HUB_WELINK_CLI = realCli;
  try {
    assert.equal(go(r, { entry: true }).env.CLAUDE_HUB_WELINK_CLI, require('./helpers/isolated-user-home').WELINK_STANDIN);
    require('./helpers/codeagent-login-dir').allowLogin(r.data, { argv: ['node', 'x', `--codeagent-config=${path.join(r.home, '.cac')}`], env: { USERPROFILE: r.home } });
    assert.throws(() => require('./helpers/hub-launcher').buildIsolatedHubEnv(r.data, {}, process.env, {}), /必须是仓库登记的替身/);
  } finally { if (had === undefined) delete process.env.CLAUDE_HUB_WELINK_CLI; else process.env.CLAUDE_HUB_WELINK_CLI = had; }
});

test('放行时，Hub 自己拼的卡片镜像目录不挡重启；不放行照查', t => {
  const r = rig(t); r.put(path.join(r.data, 'member-card-settings', 'home-1', '.claude.json'), JSON.stringify({ accessToken: 'k'.repeat(48) }));
  assert.equal(go(r, { entry: true }).ok, true); assert.match(go(r, { entry: false }).error || '', /真实登录文件/);
});

test('终端里的密钥不带进去；放行时搜索不读别家的历史', t => {
  const r = rig(t), keys = ['HUB_CLAUDE_API_KEY', 'HUB_CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'AI_HUB_API_GATEWAY_KEY'], had = {};
  for (const k of keys) { had[k] = process.env[k]; process.env[k] = 'inherited'; }
  try {
    const got = go(r, { entry: false }); for (const k of keys) assert.notEqual(got.env[k], 'inherited', k);
    const login = go(r, { entry: true }); for (const k of ['CLAUDE', 'CODEX', 'KIMI', 'GEMINI']) assert.ok(login.env[`HUB_SESSION_SEARCH_${k}_ROOTS`].startsWith(r.data), k);
  } finally { for (const k of keys) if (had[k] === undefined) delete process.env[k]; else process.env[k] = had[k]; }
});

test('数据目录 config.json 里的真实按量 Key 也拦；现编的重复密钥放行', t => {
  const r = rig(t), put = key => r.put(path.join(r.data, 'config.json'), JSON.stringify({ providers: { codex: { api_key: key } } }));
  put(['sk', '9fK2mQ7xLw3RbT8v', 'Yc5NzH1dPj6GsA4eUo0i'].join('-')); // 拆开写：连着写会被公开版的密钥扫描当真 assert.match(go(r, { entry: false }).error || '', /真实登录文件或密钥/);
  for (const fake of ['sk-' + 'e2eroutepin'.repeat(4), 'sk-canary-wrong-key-' + 'x'.repeat(16)]) { put(fake); assert.equal(go(r, { entry: false }).ok, true, fake); }
});

test('测试根里有任何一家的真实登录文件就拒绝启动；短假值放行；走共用入口也一样', t => {
  const long = 'k'.repeat(48);
  for (const [rel, body] of [['cac/.credentials.json', { idaasOAuth: { xAuthToken: long } }], ['home/.claude/.credentials.json', { claudeAiOauth: { refreshToken: long } }], ['codex/auth.json', { tokens: { refresh_token: long } }],
    ['kimi/credentials/kimi-code.json', { access_token: long }], ['h/.antigravity-profiles/a/.gemini/antigravity-cli/antigravity-oauth-token', { token: { refresh_token: '1//' + long } }]]) {
    const r = rig(t), file = path.join(r.root, 'run', ...rel.split('/'));
    r.put(file, JSON.stringify(body)); for (const entry of [false, true]) assert.match(go(r, { entry }).error || '', /真实登录文件/, rel);
    r.put(file, '{"accessToken":"FIXTURE-AT"}'); assert.equal(go(r, { entry: false }).ok, true, rel);
  }
});

test('用共用入口的脚本：登记用的数据目录就是启动用的那个；只有共用入口能登记', () => {
  const read = f => fs.readFileSync(path.join(__dirname, f), 'utf8'), files = fs.readdirSync(__dirname).filter(f => f.endsWith('.js') && f !== path.basename(__filename));
  const users = files.filter(f => !f.startsWith('unit-') && /codeAgentLoginDir\(module\)/.test(read(f)) && /launchIsolatedHub\(/.test(read(f)));
  assert.ok(users.length >= (files.includes('canary-real.js') ? 17 : 16), String(users.length)); // 公开版不带 canary-real.js
  for (const f of users) {
    const s = read(f), at = s.search(/(?:await|=) *launchIsolatedHub\(\{/), call = s.slice(at, at + 1800), dir = call.match(/dataDir(?:: *([\w$]+))?/), reg = call.match(/hubEnv\(([\w$]+)\)/);
    assert.ok(dir && reg, `${f}：启动参数里没有并进 hubEnv`); assert.equal(reg[1], dir[1] || 'dataDir', `${f}：登记的目录和启动的目录不是同一个`);
  }
  // 自己核对收尾的驱动（进展卡、事项黑板）：用了原登录目录，就要在启动前为同一个数据目录登记。
  for (const f of files.filter(f => !f.startsWith('unit-') && !users.includes(f) && /launchIsolatedHub\(\{/.test(read(f)) && /\brequireLogin\(/.test(read(f)))) {
    const s = read(f), at = s.search(/launchIsolatedHub\(\{/), dir = s.slice(at, at + 1800).match(/dataDir(?:: *([\w$]+))?/), reg = s.slice(0, at).match(/allowLogin\(([\w$]+)\)/);
    assert.ok(reg, `${f}：launchIsolatedHub 之前要调 allowLogin(数据目录)，否则找不到原登录`); assert.equal(reg[1], dir[1] || 'dataDir', f);
  }
  const all = [...files, ...fs.readdirSync(path.join(__dirname, 'helpers')).map(f => 'helpers/' + f)].filter(f => f.endsWith('.js') && /grantCodeAgentLogin\(/.test(read(f)));
  assert.deepEqual(all.sort(), ['helpers/codeagent-login-dir.js', 'helpers/isolated-user-home.js']);
});
