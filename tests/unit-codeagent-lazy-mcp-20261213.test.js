'use strict';
// 精简、标准两档共享后台的工具按需接入（core/codeagent-lazy-mcp.js）与镜像用户目录的 linkAll / fullBody（core/member-card-serve.js）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lazy = require('../core/codeagent-lazy-mcp');
const card = require('../core/member-card-serve');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lazymcp-'));
const stdio = (cmd, extra = {}) => ({ type: 'stdio', command: cmd, args: ['-y', 'pkg'], env: { A: '1' }, ...extra });

test('只接管本机拉起的 stdio 登记：全局与各项目两层都换；http/sse、坏登记、回报项原样', () => {
  const state = {
    numStartups: 3,
    mcpServers: { a: stdio('npx'), b: { command: 'uvx', args: ['x'] }, web: { type: 'http', url: 'https://x' }, bad: { type: 'stdio' }, 'hub-mcp-env': stdio('node') },
    projects: { 'D:/p1': { mcpServers: { c: stdio('python') }, allowedTools: ['Bash'] }, 'D:/p2': { history: [] } },
  };
  const got = lazy.collect(state, 'hub-mcp-env').map(x => [x.scope, x.name]);
  assert.deepEqual(got, [['', 'a'], ['', 'b'], ['D:/p1', 'c']]);
  const body = lazy.rewriteState(state, (scope, name, entry) => (lazy.eligible(entry) ? { type: 'http', url: `u/${scope}/${name}` } : entry));
  assert.deepEqual(body.mcpServers.a, { type: 'http', url: 'u//a' });
  assert.deepEqual(body.mcpServers.web, { type: 'http', url: 'https://x' }, '远程登记不动');
  assert.deepEqual(body.mcpServers.bad, { type: 'stdio' }, '没有 command 的不动');
  assert.deepEqual(body.projects['D:/p1'].mcpServers.c, { type: 'http', url: 'u/D:/p1/c' });
  assert.deepEqual(body.projects['D:/p1'].allowedTools, ['Bash'], '项目里别的字段原样');
  assert.equal(body.numStartups, 3);
  assert.equal(state.mcpServers.a.command, 'npx', '不改原对象');
});

function fakeSetup({ cac = null, env = {} } = {}) {
  const home = tmpDir(), dataDir = tmpDir();
  if (cac) fs.writeFileSync(path.join(home, '.cac.json'), typeof cac === 'string' ? cac : JSON.stringify(cac));
  const config = { command: 'C:\\CodeAgentCLI\\codeagentcli.bat', configDir: path.join(home, '.cac'), configDirEnv: 'CODEAGENT3_CONFIG_DIR' };
  const calls = { shared: 0, acquire: [] };
  const shared = () => { calls.shared += 1; return { shared: true }; };
  const acquire = (prefix, options, prepare) => { const host = { prefix, options, extra: prepare() }; calls.acquire.push(host); return host; };
  const gateway = {
    secret: 's', started: 0, registered: [],
    start() { this.started += 1; return Promise.resolve(this); },
    register(spec) { this.registered.push(spec); return { key: 'k' + this.registered.length, url: `http://127.0.0.1:1/g/s/s/k${this.registered.length}` }; },
    relayEntry() { return { type: 'stdio', command: 'hub.exe', args: ['relay.cjs', 'http://127.0.0.1:1/g/s/env/x'], env: { ELECTRON_RUN_AS_NODE: '1' } }; },
  };
  return { home, dataDir, config, calls, shared, acquire, gateway, env: { USERPROFILE: home, HOME: home, ...env } };
}

test('不适用时退回原来的共享后台：开关关掉、非 Windows、没有 .cac.json、读不懂、一个 stdio MCP 都没有', () => {
  const cases = [
    fakeSetup({ cac: { mcpServers: { a: stdio('npx') } }, env: { AI_HUB_CODEAGENT_LAZY_MCP: '0' } }),
    fakeSetup({ cac: null }),
    fakeSetup({ cac: '{bad json' }),
    fakeSetup({ cac: { mcpServers: { web: { type: 'http', url: 'https://x' } } } }),
  ];
  for (const s of cases) {
    const host = lazy.acquireLazyMcpHost({ config: s.config, env: s.env, dataDir: s.dataDir, shared: s.shared, acquire: s.acquire, gateway: s.gateway, platform: 'win32' });
    assert.deepEqual(host, { shared: true });
    assert.equal(s.calls.acquire.length, 0);
  }
  const mac = fakeSetup({ cac: { mcpServers: { a: stdio('npx') } } });
  assert.deepEqual(lazy.acquireLazyMcpHost({ config: mac.config, env: mac.env, dataDir: mac.dataDir, shared: mac.shared, acquire: mac.acquire, gateway: mac.gateway, platform: 'darwin' }), { shared: true });
});

test('适用时：按账号取镜像后台；登记、叠加设置、禁用名单变了才换新后台，CodeAgent 自己写的缓存字段变了不换', () => {
  const s = fakeSetup({ cac: { mcpServers: { a: stdio('npx'), b: stdio('uvx') }, userID: 'u1' } });
  const opts = () => ({ config: s.config, env: s.env, dataDir: s.dataDir, shared: s.shared, acquire: s.acquire, gateway: s.gateway, platform: 'win32', disabledMcp: ['b'] });
  const host = lazy.acquireLazyMcpHost(opts());
  assert.equal(host.prefix, 'lazymcp');
  assert.equal(host.personalShared, true, '个人共享卡的回收逻辑照常生效');
  assert.equal(host.options.cwd, s.config.configDir, 'serve 工作目录与原共享后台一致');
  assert.deepEqual(host.options.disabledMcp, ['b']);
  assert.equal(typeof host.extra.beforeStart, 'function');
  const key1 = host.options.settingsKey;
  fs.writeFileSync(path.join(s.home, '.cac.json'), JSON.stringify({ mcpServers: { a: stdio('npx'), b: stdio('uvx') }, userID: 'u2', enterpriseUserDetailCache: { x: 1 } }));
  assert.equal(lazy.acquireLazyMcpHost(opts()).options.settingsKey, key1, '缓存字段变了不换后台');
  fs.writeFileSync(path.join(s.home, '.cac.json'), JSON.stringify({ mcpServers: { a: stdio('npx', { args: ['-y', 'pkg@2'] }), b: stdio('uvx') } }));
  assert.notEqual(lazy.acquireLazyMcpHost(opts()).options.settingsKey, key1, '登记变了换新后台');
});

test('启动前准备：登记送进网关、镜像里换成 http 并加环境回报项，镜像按 linkAll 建，返回换了用户目录的环境', async () => {
  const s = fakeSetup({ cac: { mcpServers: { a: stdio('npx'), web: { type: 'sse', url: 'https://y' } }, projects: { 'D:/p': { mcpServers: { c: stdio('python') } } }, userID: 'u1' } });
  let seen = null;
  const host = lazy.acquireLazyMcpHost({ config: s.config, env: s.env, dataDir: s.dataDir, shared: s.shared, acquire: s.acquire, gateway: s.gateway, platform: 'win32',
    prepareHome: args => { seen = args; return { dir: path.join(s.dataDir, 'mirror'), issue: '' }; } });
  const out = await host.extra.beforeStart();
  assert.equal(s.gateway.registered.length, 2);
  assert.deepEqual(s.gateway.registered.map(r => r.name), ['a', 'c']);
  assert.equal(s.gateway.registered[0].cwd, s.config.configDir, 'MCP 工作目录 = serve 工作目录');
  assert.equal(s.gateway.registered[0].realHome, s.home);
  assert.equal(s.gateway.registered[0].baseEnv.CODEAGENT3_CONFIG_DIR, s.config.configDir, '推算环境带账号目录');
  assert.equal(seen.linkAll, true);
  assert.equal(seen.fullBody.mcpServers.a.type, 'http');
  assert.deepEqual(seen.fullBody.mcpServers.web, { type: 'sse', url: 'https://y' });
  assert.equal(seen.fullBody.projects['D:/p'].mcpServers.c.type, 'http');
  assert.equal(seen.fullBody.mcpServers['hub-mcp-env'].command, 'hub.exe', '加了环境回报项');
  assert.equal(seen.fullBody.userID, 'u1', '别的字段取真实 .cac.json');
  assert.equal(out.env.USERPROFILE, path.join(s.dataDir, 'mirror'));
  assert.equal(out.env.HOME, path.join(s.dataDir, 'mirror'));
  const bad = lazy.acquireLazyMcpHost({ config: s.config, env: s.env, dataDir: s.dataDir, shared: s.shared, acquire: s.acquire, gateway: s.gateway, platform: 'win32',
    prepareHome: () => ({ dir: '', issue: '另一个 Hub 窗口在用' }) });
  await assert.rejects(bad.extra.beforeStart(), /另一个 Hub 窗口在用/, '镜像建不成：抛错，宿主照原环境起');
});

test('共享后台宿主：启动前准备只做一次、换掉启动环境；准备失败照原环境起', async () => {
  const { ServeHost } = require('../core/codeagent-serve-host');
  const spawned = [];
  const spawnImpl = ({ env }) => { spawned.push(env); const { EventEmitter } = require('node:events'); const p = new EventEmitter(); p.pid = 0; setTimeout(() => p.emit('exit', 1), 5); return p; };
  let n = 0;
  const host = new ServeHost({ command: 'x', configDir: tmpDir(), env: { USERPROFILE: 'real' }, spawnImpl, readyTimeoutMs: 50, jobQos: null,
    beforeStart: async () => { n += 1; return { env: { USERPROFILE: 'mirror' } }; } });
  await host.ensure().catch(() => {});
  await host.ensure().catch(() => {});
  assert.equal(n, 1, '只准备一次');
  assert.ok(spawned.every(e => e.USERPROFILE === 'mirror'), '用准备好的环境起');
  const failing = new ServeHost({ command: 'x', configDir: tmpDir(), env: { USERPROFILE: 'real' }, spawnImpl, readyTimeoutMs: 50, jobQos: null,
    beforeStart: async () => { throw new Error('gateway down'); } });
  spawned.length = 0;
  await failing.ensure().catch(() => {});
  assert.equal(spawned[0].USERPROFILE, 'real', '准备失败照原环境起');
  assert.match(failing.prepareIssue, /gateway down/);
});

test('镜像 linkAll：.cac、.claude 也链进来（行为与真实目录一致），.cac.json 及其备份不链；清理只摘链接', { skip: process.platform !== 'win32' }, () => {
  const base = tmpDir();
  const home = path.join(base, 'home'), dataDir = path.join(base, 'data');
  fs.mkdirSync(path.join(home, '.cac'), { recursive: true }); fs.writeFileSync(path.join(home, '.cac', 'settings.json'), '{}');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true }); fs.writeFileSync(path.join(home, '.ssh', 'config'), 'Host x');
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]');
  fs.writeFileSync(path.join(home, '.cac.json'), '{"mcpServers":{}}');
  fs.writeFileSync(path.join(home, '.cac.json.backup'), '{"old":true}');
  fs.mkdirSync(dataDir, { recursive: true });
  const body = { mcpServers: { a: { type: 'http', url: 'http://127.0.0.1:1/x' } }, userID: 'u' };
  const r = card.prepareMemberHome({ dataDir, sid: 'lazymcp-t-1', env: { USERPROFILE: home, HOME: home }, fullBody: body, linkAll: true });
  assert.equal(r.issue, '');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.dir, '.cac.json'), 'utf8')), body, '写的是给定的整份内容');
  assert.equal(fs.readFileSync(path.join(r.dir, '.cac', 'settings.json'), 'utf8'), '{}', '.cac 经联接可见');
  assert.ok(fs.existsSync(path.join(r.dir, '.claude')));
  assert.equal(fs.existsSync(path.join(r.dir, '.cac.json.backup')), false, '.cac.json 的备份不链（免得原地写改到真实那份）');
  fs.writeFileSync(path.join(r.dir, '.cac.json.tmp.123'), 'x');
  assert.equal(card.clearMirror(r.dir), true, 'CodeAgent 在镜像里留下的 .cac.json 临时文件一并清掉');
  assert.ok(fs.existsSync(path.join(home, '.cac', 'settings.json')), '摘联接不碰真实目录');
  assert.equal(fs.readFileSync(path.join(home, '.cac.json.backup'), 'utf8'), '{"old":true}');
  const member = card.prepareMemberHome({ dataDir, sid: 'mem-t-1', env: { USERPROFILE: home, HOME: home }, servers: {} });
  assert.equal(fs.existsSync(path.join(member.dir, '.cac')), false, '成员镜像照旧不带 .cac');
  card.clearMirror(member.dir);
});
