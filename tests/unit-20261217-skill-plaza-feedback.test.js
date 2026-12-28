'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { AgcInstaller, runCmd } = require('../core/skill-plaza/agentcenter-cloud');
const { SkillPlazaService } = require('../core/skill-plaza/service');
const { serializeLedgerWrite } = require('../core/skill-plaza/installer');
const { registerSkillPlazaIpc } = require('../main/ipc/skill-plaza-handlers');
const catalog = require('../renderer/skill-catalog');
test('技能卡标适配能力，官方总量与本机列表分开，离线不编造数字', () => {
  const { compatible, marketCount, installScope } = require('../renderer/skill-plaza-page');
  assert.equal(installScope({source:'cloud',kind:'mcp'}, [{target:'claude'}]), 'CodeAgent 本次未装　Claude Code 未验证　DSH 不支持');
  assert.equal(installScope({source:'cloud',kind:'skill'}, [{target:'dsh'}, {target:'codeagent'}]), 'CodeAgent 未验证　Claude Code 本次未装　DSH 未验证');
  const skill = { name: 'agentcenter-skill-finder', use: 'ok', source: 'cloud', kind: 'skill' };
  assert.ok(compatible(skill, []).includes('dsh'));
  assert.ok(!compatible({ ...skill, kind: 'mcp' }, []).includes('dsh'));
  assert.deepEqual(compatible({ ...skill, source: 'agentcenter' }, []), ['codeagent']);
  assert.equal(marketCount({}, 64), '当前列表 64 项');
  const empty = { complete: true, loaded: true, items: [] };
  assert.equal(marketCount(empty, 73), '未读到官方条目 · 当前列表 73 项');
  assert.equal(marketCount({ ...empty, loading: true }, 73), '当前列表 73 项');
  assert.equal(marketCount({ ...empty, items: [skill] }, 52), '当前列表 52 项');
  assert.equal(marketCount({ ...empty, stale: true, items: [skill] }, 21), '上次同步 · 当前列表 21 项');
  assert.equal(marketCount({ stats: { assetCount: 42841 } }, 64), '官方市场 42,841 项　·　当前列表 64 项');
  assert.match(marketCount({ stale: true, stats: { assetCount: 42841 } }, 64), /上次官方统计/);
});
const item = { name: 'wiki-mcp', source: 'cloud', cloudKind: 'mcp', cloudId: 'wiki-mcp', displayName: 'Wiki 连接器' };
const req = { id: item.name, kind: 'mcp', requestId: 'market-test-1217' };
function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'market-check-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const dir of ['.claude', '.cac']) fs.mkdirSync(path.join(home, dir));
  const calls = [], events = [], handlers = {};
  const sender = new EventEmitter();
  sender.send = (name, data) => events.push({ name, ...data });
  const agc = new AgcInstaller({ homeDir: home, findAgc: () => 'agentcenter', nodeDir: () => '',
    run: async (_, args) => { calls.push(args); return { code: 0 }; } });
  const svc = new SkillPlazaService({ homeDir: home, dataDir: home, agc, codeagentDir: () => path.join(home, '.cac') });
  svc.cloudStatus = () => ({ enabled: true });
  registerSkillPlazaIpc({ handle: (name, fn) => { handlers[name] = fn; } }, () => svc);
  const invoke = (key, body = req, owner = sender) => handlers['skill-plaza:' + key]({ sender: owner }, body);
  return { home, calls, events, agc, svc, invoke, sender };
}

test('Wiki 连接器只装进一家时，必须写清谁装上、谁要登录，不能承诺新开会话就能用', async () => {
  const ipc = { invoke: async () => ({ ok: true, data: { installed: [{ target: 'claude' }], skipped: [{ target: 'codeagent', reason: '需要登录' }] } }) };
  const r = await catalog.installSkill(ipc, item);
  assert.match(r.text, /Claude Code.*CodeAgent.*登录/);
  assert.doesNotMatch(r.text, /即可使用/);
});

test('旧共享目录为空或入口不一致时保留原内容，不冒报复制成功', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'market-skill-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = 'agentcenter-skill-finder', shared = path.join(home, '.agents', 'skills');
  const src = path.join(home, '.claude', 'skills', id), dest = path.join(shared, id);
  for (const dir of [src, dest]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(src, 'SKILL.md'), id);
  const agc = new AgcInstaller({ homeDir: home });
  assert.notEqual(agc.copyToAgents(id, shared), true);
  fs.writeFileSync(path.join(dest, 'SKILL.md'), 'old');
  assert.notEqual(agc.copyToAgents(id, shared), true);
  assert.equal(fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8'), 'old');
});

test('退出码 0 仍核验目标的连接器配置，禁用或缺失均不算成功，进度中不含配置值', async t => {
  const { invoke, home, events, sender } = setup(t);
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'wiki-mcp': { url: 'https://example.invalid', headers: { auth: 'test-secret' } } } }));
  fs.writeFileSync(path.join(home, '.cac.json'), JSON.stringify({ mcpServers: { 'wiki-mcp': { disabled: true, command: 'node' } } }));
  const result = await invoke('cloud-install');
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.data.installed, [{ target: 'claude' }]);
  assert.match(result.data.skipped[0].reason, /禁用/);
  assert.ok(events.some(x => x.step.includes('核对') && x.requestId === req.requestId && x.estimate > 0));
  assert.doesNotMatch(JSON.stringify([events, result]), /test-secret|example.invalid/);
  assert.equal(sender.listenerCount('destroyed'), 0);
  fs.unlinkSync(path.join(home, '.claude.json'));
  const missing = await invoke('cloud-install');
  assert.deepEqual(missing.data.installed, []);
  assert.equal(missing.data.skipped.length, 2);
});

test('官方组件安装到指定的 npm 目录后，即使尚未更新 PATH 也能找到命令', async t => {
  const { home } = setup(t);
  const { findAgc } = require('../core/skill-plaza/agentcenter-cloud');
  const prefix = path.join(home, 'npm');
  fs.mkdirSync(prefix);
  const env = { PATH: '', APPDATA: path.join(home, 'roaming'), NPM_CONFIG_PREFIX: prefix };
  const exe = path.join(prefix, 'agentcenter.cmd');
  const opts = { env, platform: 'win32', extraDirs: [], exists: fs.existsSync };
  const installer = new AgcInstaller({ homeDir: home, env, findAgc: () => findAgc(opts), nodeDir: () => '',
    findNpm: () => 'npm', refreshNodeDirs: async () => {}, domain: () => 'example.test',
    run: async () => { fs.writeFileSync(exe, ''); return { code: 0 }; } });
  assert.equal(installer.present(), false);
  assert.equal((await installer.setup()).ok, true);
  assert.equal(installer.find(), exe);
  assert.equal(findAgc({ ...opts, env: { PATH: '', NPM_CONFIG_PREFIX: './npm' }, exists: () => true }), '');
  fs.mkdirSync(path.join(home, 'preferred'));
  env.PATH = path.join(home, 'preferred');
  const preferred = path.join(env.PATH, 'agentcenter.cmd');
  fs.writeFileSync(preferred, '');
  assert.equal(installer.find(), preferred);
});

test('全新用户安装 Wiki 连接器先说明初始化工具，缺目标时不下载安装组件', async t => {
  const { home, agc, invoke } = setup(t);
  fs.rmdirSync(path.join(home, '.claude'));
  fs.rmdirSync(path.join(home, '.cac'));
  agc.present = () => false;
  let attempts = 0;
  agc.setup = async () => { attempts++; return { ok: false, error: '组件不可用' }; };
  const result = await invoke('cloud-install', { ...req, setupAgc: true });
  assert.equal(attempts, 0);
  assert.equal(result.ok, false);
  assert.match(result.error, /启动中心.*CodeAgent.*Claude Code.*重试/);
  fs.mkdirSync(path.join(home, '.claude'));
  const retry = await invoke('cloud-install', { ...req, setupAgc: true });
  assert.equal(attempts, 1);
  assert.match(retry.error, /组件不可用/);
});

test('大于 8 MB 的连接器历史和自定义 CodeAgent 目录均按能力清单口径核验，旧入口也检查配置', async t => {
  const { home, agc, invoke } = setup(t);
  const row = { mcpServers: { 'wiki-mcp': { command: 'node' } } };
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ ...row, history: 'x'.repeat(9 * 1024 * 1024) }));
  fs.writeFileSync(path.join(home, '.cac', '.cac.json'), JSON.stringify(row));
  const response = await invoke('cloud-install', { kind: 'mcp', id: item.name });
  assert.equal(response.data.installed.length, 2);
  const profile = path.join(home, 'custom');
  const options = { kind: 'mcp', id: item.name, targets: [{ id: 'codeagent', present: true, dir: path.join(profile, 'skills') }] };
  fs.writeFileSync(path.join(home, '.cac.json'), JSON.stringify(row));
  assert.equal((await agc.install(options)).ok, false, '另一账号的配置不算成功');
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, '.cac.json'), JSON.stringify(row));
  assert.equal((await agc.install(options)).ok, true);
});

test('Wiki 首装授权提示跨块到达，在命令退出前通知一次，不转发网址和凭据', async t => {
  const { agc, invoke, events } = setup(t);
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  let launched;
  const started = new Promise(resolve => { launched = resolve; });
  agc.run = (cmd, args, opts) => runCmd(cmd, args, { ...opts, spawnImpl: () => { launched(); return child; } });
  const pending = invoke('cloud-install');
  await started;
  const auth = () => events.filter(e => e.step?.includes('浏览器'));
  try {
    child.stderr.emit('data', 'auth cache miss, login-helper\n安装登录工具\n');
    child.stdout.emit('data', '请在浏览器');
    assert.equal(auth().length, 0);
    child.stdout.emit('data', '中完成\x1b[32m授权\x1b[0m https://example.invalid/?token=private-value\n');
    child.stderr.emit('data', '等待用户授权\n');
    assert.equal(auth().length, 1);
    assert.equal(auth()[0].requestId, req.requestId);
    assert.equal(auth()[0].estimate, 60);
    assert.doesNotMatch(JSON.stringify(events), /private-value|example\.invalid/);
  } finally {
    child.stderr.emit('data', '授权超时');
    child.emit('close', 1);
    await pending;
  }
});

test('登录超时不再对第二家重复拉起授权，显式登录不把授权地址返回页面', async t => {
  const { agc, invoke } = setup(t);
  const commands = [];
  agc.run = async (_, args) => {
    commands.push(args);
    return args[0] === 'auth' ? { code: 0, out: 'private-response', err: '' }
      : { code: 1, err: '授权超时，请重试', out: '' };
  };
  const res = await invoke('cloud-install');
  assert.equal(commands.length, 1);
  assert.match(res.data.skipped[0].reason, /登录/);
  const login = await invoke('cloud-login');
  assert.deepEqual(commands[1], ['auth', 'login']);
  assert.deepEqual(login, { ok: true, data: { completed: true } });
});

test('排队取消立即返回，不能跨窗口取消，排到后不得再启动命令', async t => {
  const { home, calls, invoke, svc } = setup(t);
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const first = serializeLedgerWrite(home, () => hold);
  try {
    const pending = invoke('cloud-install');
    assert.equal((await invoke('cancel', req, new EventEmitter())).ok, false);
    assert.equal((await invoke('cloud-install')).ok, false);
    assert.equal((await invoke('cancel')).ok, true);
    assert.match((await pending).error, /取消/);
    assert.equal((await invoke('cancel')).ok, false);
  } finally { release(); await first; await svc.whenIdle(); }
  assert.equal(calls.length, 0);
});

test('写入中取消保留首个工具的真实回执，不再写入下一家', async t => {
  const { invoke, agc, home } = setup(t);
  let count = 0;
  agc.run = async (_, args) => {
    count++;
    const file = args.includes('cac') ? '.cac.json' : '.claude.json';
    fs.writeFileSync(path.join(home, file), JSON.stringify({ mcpServers: { 'wiki-mcp': { command: 'node' } } }));
    assert.equal((await invoke('cancel')).ok, true);
    return { code: 0 };
  };
  const result = await invoke('cloud-install');
  assert.equal(count, 1);
  assert.equal(result.data.installed.length, 1);
  assert.match(result.data.skipped[0].reason, /取消/);
});

test('只安装 CodeAgent 和 DSH 也能从已核对的 CodeAgent 入口落位，不写 Claude 或共享目录', async t => {
  const { home, agc, svc, invoke } = setup(t);
  fs.rmdirSync(path.join(home, '.claude'));
  fs.mkdirSync(path.join(home, '.dsh'));
  assert.equal(svc.targets().find(t => t.id === 'dsh').present, false);
  const registry = require('../core/cli-tools/registry');
  const tools = path.join(home, 'tools'), modules = path.join(tools, 'dsh', 'node_modules');
  for (const file of registry.DSH_RUNTIME_FILES) {
    fs.mkdirSync(path.dirname(path.join(modules, file)), { recursive: true });
    fs.writeFileSync(path.join(modules, file), '{}');
  }
  registry.writeInstalled(tools, { tools: { dsh: { dir: 'dsh', version: '0.3.0-rc.3' } } });
  const pkg = path.join(modules, '@deepseek-ai', 'dsh', 'package.json');
  fs.writeFileSync(pkg, JSON.stringify({ version: '0.2.1-rc.2' }));
  assert.equal(svc.targets().find(t => t.id === 'dsh').present, false);
  fs.writeFileSync(pkg, JSON.stringify({ version: '0.3.0-rc.3' }));
  const id = 'agentcenter-skill-finder';
  const target = svc.targets().find(t => t.id === 'dsh');
  assert.ok(target.present);
  agc.run = async (_, args) => {
    assert.ok(args.includes('cac'));
    const dir = path.join(home, '.cac', 'skills', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), id);
    return { code: 0 };
  };
  const r = await invoke('cloud-install', { ...req, kind: 'skill', id });
  assert.deepEqual(r.data.installed.map(x => x.target), ['codeagent', 'dsh']);
  assert.equal(fs.readFileSync(path.join(target.dir, id, 'SKILL.md'), 'utf8'), id);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false);
  assert.equal(fs.existsSync(path.join(home, '.agents')), false);
  const list = await svc.list({ refresh: true });
  assert.ok(list.items.some(it => it.name === id && it.installedIn?.includes('dsh')));
});

test('连接器部分失败仅重试失败目标，不接受前端指定写入路径', async t => {
  const { invoke, calls } = setup(t);
  await invoke('cloud-install', { ...req, targets: ['codeagent'] });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('cac'));
  const rejected = await invoke('cloud-install', { ...req, targets: [{ id: 'claude', dir: 'outside' }] });
  assert.equal(rejected.ok, false);
  assert.equal(calls.length, 1);
});

test('社区安装通知先于回执，包内多次刷新合并等待最后一轮目录', async () => {
  const pending = [];
  const scan = catalog.sharedRefresh(force => new Promise(resolve => pending.push({ resolve, force })));
  const first = scan(false);
  await Promise.resolve();
  assert.equal(pending.length, 1);
  let unlocked = false;
  const done = scan(true).then(() => { unlocked = true; });
  assert.equal(scan(true), first);
  pending[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(unlocked, false);
  assert.equal(pending.length, 2);
  assert.ok(pending[1].force);
  pending[1].resolve();
  await done;
  assert.equal(unlocked, true);
});

test('显式指定 DSH 运行时和工具目录时，市场按会话实际使用的版本判断', t => {
  const { home } = setup(t);
  const { dshTarget } = require('../core/skill-plaza/dsh-target');
  const root = path.join(home, 'runtime'), data = path.join(home, 'data');
  const modules = path.join(root, 'node_modules');
  for (const file of require('../core/cli-tools/registry').DSH_RUNTIME_FILES) {
    fs.mkdirSync(path.dirname(path.join(modules, file)), { recursive: true });
    fs.writeFileSync(path.join(modules, file), '{}');
  }
  t.mock.method(os, 'homedir', () => home);
  for (const [key, value] of Object.entries({ AI_HUB_CLI_TOOLS_DIR: path.join(data, 'tools'), AI_HUB_DSH_CLI_ROOT: root })) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  for (const [version, expected] of [['0.3.0-rc.3', true], ['0.2.1-rc.2', false]]) {
    fs.writeFileSync(path.join(modules, '@deepseek-ai/dsh/package.json'), JSON.stringify({ version }));
    assert.equal(dshTarget(data, home)[0].present, expected);
    assert.equal(dshTarget(data, path.join(home, 'other'))[0].present, false);
  }
});

test('仅装 DSH 时使用隔离下载目录，完成后不残留 Claude 文件', async t => {
  const { home, agc } = setup(t);
  fs.rmdirSync(path.join(home, '.claude'));
  const id = 'agentcenter-skill-finder', dir = path.join(home, 'dsh', 'skills');
  const temp = path.join(home, 'temporary long folder');
  fs.mkdirSync(temp);
  const alias = path.join(home, 'tmp');
  fs.symlinkSync(temp, alias, process.platform === 'win32' ? 'junction' : 'dir');
  t.mock.method(os, 'tmpdir', () => alias);
  let staging;
  agc.run = async (_, args) => {
    assert.ok(args.includes('--path'));
    assert.ok(!args.includes('-g'));
    staging = args[args.indexOf('--path') + 1];
    assert.equal(path.dirname(staging), fs.realpathSync.native(temp));
    fs.mkdirSync(path.join(staging, id));
    fs.writeFileSync(path.join(staging, id, 'SKILL.md'), id);
    return { code: 0 };
  };
  const r = await agc.install({ kind: 'skill', id, targets: [{ id: 'dsh', dir, present: true }] });
  assert.deepEqual(r.installed, [{ target: 'dsh' }]);
  assert.equal(fs.existsSync(staging), false);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false);
  assert.equal(fs.readFileSync(path.join(dir, id, 'SKILL.md'), 'utf8'), id);
});

test('没有安装回执不能按用户勾选的目标推断安装成功', async () => {
  const r = await catalog.installSkill({ invoke: async () => ({ ok: true }) }, { ...item, source: 'remote', channel: 'community-plaza' }, { targets: ['claude'] });
  assert.equal(r.ok, false);
});

test('copyToAgents 在严格 errorOnExist 语义（Node 24.22+）下不把已存在的临时根直接传给 cpSync，且不留临时目录', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'market-strict-cp-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = 'agentcenter-skill-finder';
  const src = path.join(home, '.claude', 'skills', id);
  const shared = path.join(home, '.agents', 'skills');
  fs.mkdirSync(path.join(src, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(src, 'SKILL.md'), '---\nname: demo\ndescription: d\n---\nbody\n');
  fs.writeFileSync(path.join(src, 'scripts', 'run.js'), 'console.log(1)\n');
  let cpTarget = '';
  const strictFs = {
    ...fs,
    cpSync(from, to, opts) {
      cpTarget = to;
      if (opts && opts.errorOnExist && opts.force === false && fs.existsSync(to)) {
        const err = new Error(`Target already exists: cp returned EEXIST (${to})`);
        err.code = 'ERR_FS_CP_EEXIST';
        throw err;
      }
      return fs.cpSync(from, to, opts);
    },
  };
  const agc = new AgcInstaller({ homeDir: home, fs: strictFs });
  const result = agc.copyToAgents(id, shared);
  assert.equal(result, true, String(result));
  assert.ok(cpTarget, '应经过 cpSync 落位');
  assert.equal(fs.readFileSync(path.join(shared, id, 'SKILL.md'), 'utf8'), '---\nname: demo\ndescription: d\n---\nbody\n');
  assert.equal(fs.readFileSync(path.join(shared, id, 'scripts', 'run.js'), 'utf8'), 'console.log(1)\n');
  const leftovers = fs.readdirSync(path.dirname(shared)).filter(name => name.startsWith('.market-stage-'));
  assert.deepEqual(leftovers, []);
});
