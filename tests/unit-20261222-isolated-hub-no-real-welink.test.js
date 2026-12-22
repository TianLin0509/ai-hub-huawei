'use strict';
// 隔离 Hub 不复制、不使用这台电脑真实的 WeLink 登录（2026-12-22）。全程用假目录扮演「系统登记的真实用户目录」，不碰真的。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const W = require('../core/company-assistant/welink-home');
const realInfo = os.userInfo;

function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-welink-iso-')), user = path.join(root, 'user'), data = path.join(root, 'run', 'data'), iso = path.join(data, 'company-assistant', 'welink-home');
  const login = path.join(user, '.welink-cli', 'credentials.json');
  fs.mkdirSync(path.dirname(login), { recursive: true }); fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(login, JSON.stringify({ userToken: 'FAKE-TOKEN', refreshToken: 'FAKE-REFRESH', uid: 'fake01', signature: 'fake-sign' }));
  os.userInfo = () => ({ ...realInfo(), homedir: user });
  const had = { ...process.env }; W.resetForTest();
  t.after(() => { os.userInfo = realInfo; W.resetForTest(); for (const k of ['CLAUDE_HUB_DATA_DIR', 'CLAUDE_HUB_HOME_DIR']) if (had[k] === undefined) delete process.env[k]; else process.env[k] = had[k]; fs.rmSync(root, { recursive: true, force: true }); });
  // dataDir 有值就带上；hub = 是不是测试启动器起的（它一定设 CLAUDE_HUB_HOME_DIR）
  const env = (dataDir, home = user, hub = true) => { const e = { ...process.env, USERPROFILE: home, HOME: home }; for (const [k, v] of [['CLAUDE_HUB_DATA_DIR', dataDir], ['CLAUDE_HUB_HOME_DIR', dataDir && hub ? path.join(root, 'run', 'hub-home') : '']]) { if (v) e[k] = process.env[k] = v; else { delete e[k]; delete process.env[k]; } } return e; };
  const before = fs.readFileSync(login, 'utf8');
  return { root, user, data, iso, env, copied: () => fs.existsSync(path.join(iso, '.welink-cli', 'credentials.json')), untouched: () => fs.readFileSync(login, 'utf8') === before };
}

test('隔离 Hub + 真实用户目录：查询、登录、退出都不复制登录，也不在用户目录上跑', async t => {
  const r = rig(t), env = r.env(r.data);
  for (const [args, allowSetup] of [[['auth', 'status'], false], [['--version'], false], [['auth', 'login'], true], [['auth', 'logout'], true]]) {
    for (const home of [r.iso, '']) { // '' = 调用方关掉了副本
      const seen = [];
      await W.runIsolated(args, { env, home, allowSetup }, async (_a, o) => { seen.push(o.env.USERPROFILE); return { code: 1, stdout: '', stderr: 'Not logged in' }; }, s => /Not logged in/.test(s));
      assert.deepEqual(seen, [path.join(r.data, 'company-assistant', 'isolated', 'welink-home')], `${args.join(' ')}：只跑一次，且在测试自己的目录里`); assert.equal(r.copied(), false, args.join(' ')); assert.ok(r.untouched());
    }
  }
  assert.deepEqual(W.syncFromGlobal({ iso: r.iso, home: r.user, force: true }), { synced: false, reason: 'isolated-hub' });
});

test('旧测试目录里残留的登录副本不再被用；自己起程序的两处也走同一个环境', t => {
  const r = rig(t), env = r.env(r.data), own = path.join(r.data, 'company-assistant', 'isolated', 'welink-home');
  fs.cpSync(path.join(r.user, '.welink-cli'), path.join(r.iso, '.welink-cli'), { recursive: true });
  assert.equal(W.prepare(['auth', 'status'], { env, iso: r.iso }).env.USERPROFILE, own); assert.equal(W.guardEnv(env).HOME, own);
  const plain = r.env(''); assert.equal(W.guardEnv(plain), plain, '生产原样返回');
  for (const [f, re] of [['service.js', /guardEnv\(process\.env\), HUB_WELINK_EXE/], ['welink-media.js', /guardEnv\(env\), \.\.\.\(isScript/]]) assert.match(fs.readFileSync(path.join(__dirname, '../core/company-assistant', f), 'utf8'), re, f);
});

test('会议室助手的子进程也用测试自己的用户目录；生产原样', t => {
  const r = rig(t), { runtimeEnv } = require('../core/company-assistant/room-component'), a = { dir: r.data };
  assert.equal(runtimeEnv(a, r.env(r.data)).USERPROFILE, path.join(r.data, 'company-assistant', 'isolated', 'welink-home'));
  assert.equal(runtimeEnv(a, r.env(r.data, r.user, false)).USERPROFILE, r.user);
});

test('隔离 Hub 也不从真实登录里读工号；生产照旧读', t => {
  const r = rig(t), A = require('../core/company-assistant/welink-account'), S = require('../core/self-distill/self-ids');
  const login = path.join(r.user, '.welink-cli', 'credentials.json'); fs.writeFileSync(login, JSON.stringify({ uid: 'l00123456', w3Account: 'lwx7654321', userToken: 'FAKE' }));
  const ids = home => S.localSelfIds({ owner: 'l00123456', home }).extra;
  assert.equal(A.cliAccount({ env: r.env(r.data) }), null); assert.deepEqual(ids(r.user), []);
  assert.equal(A.cliAccount({ env: r.env(r.data, r.user, false) }).account, 'l00123456'); assert.deepEqual(ids(r.user), ['lwx7654321']);
});

test('挪了数据目录、没设 CLAUDE_HUB_HOME_DIR 的正式用户：每条命令在哪跑、跑几次、复制了什么，和没有这道判断时逐字一致', async t => {
  // 对照组：同一份源码去掉这道判断（offLimits 恒为假），就是改前的行为。
  const file = require.resolve('../core/company-assistant/welink-home'), src = fs.readFileSync(file, 'utf8');
  const off = src.replace(/return !!\(env\.CLAUDE_HUB_HOME_DIR[^\n]*/, 'return false;'); assert.notEqual(off, src);
  const old = { exports: {} }; new Function('require', 'module', 'exports', '__filename', '__dirname', off)(require('node:module').createRequire(file), old, old.exports, file, path.dirname(file));
  const trace = async (mod, r) => {
    const env = r.env(r.data, r.user, false), out = [], rel = p => path.relative(r.root, p || ''); mod.resetForTest();
    for (const [args, allowSetup] of [[['--version'], false], [['auth', 'status'], false], [['im', 'list'], false], [['auth', 'login'], true], [['auth', 'logout'], true]]) for (const fail of [false, true]) {
      const res = await mod.runIsolated(args, { env, home: r.iso, allowSetup }, async (a, o) => { out.push([a, rel(o.env.USERPROFILE), rel(o.env.HOME), o.env.CLAUDE_HUB_DATA_DIR === r.data]); return fail ? { code: 1, stdout: '', stderr: 'Not logged in' } : { code: 0, stdout: 'ok', stderr: '' }; }, x => /Not logged in/.test(x));
      out.push([res.code, r.copied()]);
    }
    out.push(rel(mod.guardEnv(env).USERPROFILE)); return out;
  };
  assert.deepEqual(await trace(W, rig(t)), await trace(old.exports, rig(t)));
});

test('测试启动器给的那套环境：一份登录都不复制', async t => {
  const r = rig(t), was = [process.env.USERPROFILE, process.env.HOME]; process.env.USERPROFILE = process.env.HOME = r.user;
  let env; try { env = require('./helpers/hub-launcher').buildIsolatedHubEnv(r.data, {}); } finally { [process.env.USERPROFILE, process.env.HOME] = was; }
  assert.ok(env.CLAUDE_HUB_HOME_DIR); env.USERPROFILE = env.HOME = r.user; // 保留真实用户目录是最坏情况
  for (const [args, allowSetup] of [[['auth', 'status'], false], [['im', 'list'], false], [['auth', 'login'], true]]) await W.runIsolated(args, { env, home: r.iso, allowSetup }, async () => ({ code: 0, stdout: 'ok', stderr: '' }), () => false);
  assert.deepEqual(fs.readdirSync(r.data, { recursive: true }).filter(f => /credentials/.test(f)), []); assert.ok(r.untouched());
});

test('测试自己造的假用户目录：照旧复制，相关用例不受影响', t => {
  const r = rig(t), fake = path.join(r.root, 'fake'); fs.cpSync(r.user, fake, { recursive: true });
  const plan = W.prepare(['auth', 'status'], { env: r.env(r.data, fake), iso: r.iso });
  assert.equal(plan.isolated, true); assert.equal(r.copied(), true);
});

test('生产不变：没设数据目录、会话子进程带着默认数据目录、公司脚本自定义了数据目录，都照旧用副本', t => {
  const r = rig(t);
  for (const dir of ['', path.join(r.user, '.ai-hub-community'), r.data]) {
    fs.rmSync(r.iso, { recursive: true, force: true });
    const plan = W.prepare(['auth', 'status'], { env: r.env(dir, r.user, false), iso: r.iso });
    assert.equal(plan.isolated, true, dir || '没设'); assert.equal(plan.env.USERPROFILE, r.iso); assert.equal(r.copied(), true);
  }
});
