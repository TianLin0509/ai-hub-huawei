'use strict';
// 分身会话的专用 serve（core/avatar-card-serve.js，2026-12-11）：每账号一个、镜像用户目录不带 MCP、镜像失败退回共享 serve。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const avatar = require('../core/avatar-card-serve');
const hostMod = require('../core/codeagent-serve-host');
const tmp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-avatar-card-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

test('只有走卡片方式的分身会话用分身 serve：终端方式、远程、卡片成员、其他用途不用', () => {
  const base = { purpose: 'avatar-agent', codeagentRunMode: 'serve' };
  assert.equal(avatar.isAvatarCard('codeagent', base), true);
  assert.equal(avatar.isAvatarCard('codeagent', { ...base, codeagentRunMode: 'pty' }), false);
  assert.equal(avatar.isAvatarCard('codeagent', { ...base, codeagentRemote: { host: 'x' } }), false);
  assert.equal(avatar.isAvatarCard('codeagent', { ...base, codeagentMemberCard: true }), false);
  assert.equal(avatar.isAvatarCard('codeagent', { ...base, purpose: 'company-ai' }), false);
  assert.equal(avatar.isAvatarCard('claude', base), false);
  assert.equal(avatar.isAvatarCard('codeagent', null), false);
});

test('同账号的分身会话共用一个 serve（镜像只准备一次、不带任何 MCP），不同账号分开，不占用户共享 serve 的登记名', t => {
  const dir = tmp(t);
  const configA = path.join(dir, 'acc-a'), configB = path.join(dir, 'acc-b');
  const calls = [];
  const prepareHome = args => { calls.push(args); return { dir: path.join(dir, 'home-' + calls.length), issue: '' }; };
  const env = { USERPROFILE: dir, HOME: dir };
  let sharedTaken = 0;
  const take = configDir => avatar.acquireAvatarCardHost({ config: { command: 'codeagent', configDir }, env, dataDir: dir, mcpCount: () => 1,
    shared: () => { sharedTaken += 1; return null; }, prepareHome, settingsFileOf: () => '' });
  const a1 = take(configA), a2 = take(configA), b1 = take(configB);
  t.after(() => { for (const r of [a1, b1]) r.host.stop().catch(() => {}); });
  assert.equal(a1.mirror, true);
  assert.equal(a1.host, a2.host, '同账号共用');
  assert.notEqual(a1.host, b1.host, '不同账号分开');
  assert.equal(a1.host.refs, 2);
  assert.equal(calls.length, 2, '每个账号只准备一次镜像目录');
  for (const c of calls) assert.deepEqual(c.servers, {}, '镜像里的 MCP 登记为空');
  assert.match(calls[0].sid, /^avatar-[0-9a-f]{10}-[0-9a-f]{8}$/);
  assert.match(a1.host.key, /^avatar:/);
  assert.notEqual(a1.host.key, hostMod.hostKey(configA));
  assert.equal(a1.host.env.USERPROFILE, path.join(dir, 'home-1'), 'serve 用镜像用户目录启动');
  assert.equal(sharedTaken, 0);
});

test('镜像没建成：放掉空壳、这次借共享 serve（和改动前一样能用）；没人在用时下次重试镜像', t => {
  const dir = tmp(t);
  const configDir = path.join(dir, 'acc');
  let fail = true, prepared = 0;
  const prepareHome = () => { prepared += 1; return fail ? { dir: '', issue: 'Hub 数据目录和用户目录不在同一个盘' } : { dir: path.join(dir, 'home-ok'), issue: '' }; };
  const shared = { name: 'shared' };
  t.mock.method(console, 'warn', () => {});
  const take = () => avatar.acquireAvatarCardHost({ config: { command: 'codeagent', configDir }, env: { USERPROFILE: dir }, dataDir: dir, mcpCount: () => 1,
    shared: () => shared, prepareHome, settingsFileOf: () => '' });
  const first = take();
  assert.equal(first.host, shared);
  assert.equal(first.mirror, false);
  assert.match(first.issue, /同一个盘/);
  const shell = hostMod.listHosts().find(h => h.key === 'avatar:' + hostMod.hostKey(configDir));
  assert.equal(shell, undefined, '空壳当场摘掉，不在登记里挂着（复审 S2）');
  fail = false;
  const second = take();
  t.after(() => { second.host.stop().catch(() => {}); });
  assert.equal(prepared, 2, '没人在用：重来一次镜像');
  assert.equal(second.mirror, true);
  assert.notEqual(second.host, shared);
});

test('叠加设置（PowerPoint 拦截）变了：在用的旧进程留给在答的会话，新会话起新进程', t => {
  const dir = tmp(t);
  const configDir = path.join(dir, 'acc');
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{"permissions":{"deny":["A"]}}');
  let n = 0;
  const take = () => avatar.acquireAvatarCardHost({ config: { command: 'codeagent', configDir }, env: { USERPROFILE: dir }, dataDir: dir, mcpCount: () => 1,
    shared: () => null, prepareHome: () => ({ dir: path.join(dir, 'home-' + (++n)), issue: '' }), settingsFileOf: () => file });
  const first = take();
  fs.writeFileSync(file, '{"permissions":{"deny":["A","B"]}}');
  const second = take();
  t.after(() => { for (const r of [first, second]) r.host.stop().catch(() => {}); });
  assert.notEqual(second.host, first.host);
  assert.match(first.host.key, /^avatar:.*#retired-\d+$/);
  assert.equal(second.host.settingsFile, file, '分身 serve 照样叠加 PowerPoint 拦截');
});

test('真实镜像：分身镜像里的 .cac.json 去掉全部 MCP（全局与各目录的），其余状态保留', { skip: process.platform !== 'win32' && 'junction 只在 Windows 上测' }, t => {
  const dir = tmp(t);
  const home = path.join(dir, 'home'), dataDir = path.join(dir, 'data');
  fs.mkdirSync(path.join(home, 'docs'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n');
  fs.writeFileSync(path.join(home, '.cac.json'), JSON.stringify({ theme: 'dark', mcpServers: { a: { command: 'x' } }, enableAllProjectMcpServers: true,
    projects: { 'D:/w': { mcpServers: { b: { command: 'y' } }, enabledMcpjsonServers: ['repo-mcp'], trust: true } } }));
  const card = require('../core/member-card-serve');
  let seen = null;
  const res = avatar.acquireAvatarCardHost({ config: { command: 'codeagent', configDir: path.join(dir, 'acc') }, env: { USERPROFILE: home, HOME: home }, dataDir,
    shared: () => null, settingsFileOf: () => '',
    prepareHome: args => { seen = card.prepareMemberHome({ ...args }); return seen; } });
  t.after(() => { res.host.stop().catch(() => {}); if (seen?.dir) card.clearMirror(seen.dir); });
  assert.equal(res.mirror, true, seen && seen.issue);
  const cac = JSON.parse(fs.readFileSync(path.join(seen.dir, '.cac.json'), 'utf8'));
  assert.deepEqual(cac.mcpServers, {});
  assert.equal(cac.projects['D:/w'].mcpServers, undefined);
  assert.equal(cac.projects['D:/w'].trust, true);
  assert.equal(cac.projects['D:/w'].enabledMcpjsonServers, undefined, '项目 .mcp.json 的批准记录也去掉（复审 Q1）');
  assert.equal(cac.enableAllProjectMcpServers, undefined);
  assert.equal(cac.theme, 'dark');
  assert.ok(fs.existsSync(path.join(seen.dir, 'docs')), '其他目录按链接带上');
  assert.equal(res.host.env.USERPROFILE, seen.dir);
  // CodeAgent 在镜像里自建的运行目录 .cac：清理时整体删掉，镜像目录能删干净，不留 -kept-*（复审 S3）
  fs.mkdirSync(path.join(seen.dir, '.cac', 'logs'), { recursive: true });
  fs.writeFileSync(path.join(seen.dir, '.cac', 'logs', 'a.log'), 'x');
  assert.equal(card.clearMirror(seen.dir), true);
  assert.equal(fs.existsSync(seen.dir), false);
  assert.ok(fs.existsSync(path.join(home, 'docs')), '真实用户目录不受影响');
});

test('镜像里的 .cac 带联接就不整体删（防穿透），原样留存', { skip: process.platform !== 'win32' && 'junction 只在 Windows 上测' }, t => {
  const dir = tmp(t);
  const root = path.join(dir, 'member-card-settings');
  const mirror = path.join(root, 'home-avatar-x');
  const target = path.join(dir, 'target');
  fs.mkdirSync(path.join(mirror, '.cac'), { recursive: true });
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');
  fs.symlinkSync(target, path.join(mirror, '.cac', 'j'), 'junction');
  t.mock.method(console, 'warn', () => {});
  const card = require('../core/member-card-serve');
  assert.equal(card.clearMirror(mirror), false);
  assert.ok(fs.existsSync(path.join(target, 'keep.txt')));
  fs.rmdirSync(path.join(mirror, '.cac', 'j'));
});

test('用户一个 MCP 都没登记：直接借共享 serve，不另起分身 serve；有 1 个就起无 MCP 镜像；读不懂按有算', t => {
  const dir = tmp(t);
  const shared = { name: 'shared' };
  let prepared = 0;
  const base = { config: { command: 'codeagent', configDir: path.join(dir, 'acc') }, dataDir: dir, shared: () => shared,
    prepareHome: () => { prepared += 1; return { dir: path.join(dir, 'home-1'), issue: '' }; }, settingsFileOf: () => '' };
  const none = avatar.acquireAvatarCardHost({ ...base, env: { USERPROFILE: path.join(dir, 'nohome') } });
  assert.equal(none.host, shared);
  assert.equal(none.noMcp, true);
  assert.equal(prepared, 0, '没有 .cac.json：0 个 MCP，不建镜像');
  const home = path.join(dir, 'h');
  fs.mkdirSync(home);
  const cac = body => fs.writeFileSync(path.join(home, '.cac.json'), typeof body === 'string' ? body : JSON.stringify(body));
  cac({ mcpServers: {}, projects: { 'D:/w': { mcpServers: {} } } });
  assert.equal(avatar.userMcpCount({ USERPROFILE: home }), 0);
  cac({ projects: { 'D:/w': { mcpServers: { a: {} } } } });
  assert.equal(avatar.userMcpCount({ USERPROFILE: home }), 1, '目录级也算');
  cac({ projects: { 'D:/w': { enabledMcpjsonServers: ['r'] } } });
  assert.equal(avatar.userMcpCount({ USERPROFILE: home }), 1, '项目 .mcp.json 的批准也算');
  cac('{ 坏的');
  assert.equal(avatar.userMcpCount({ USERPROFILE: home }), Infinity, '读不懂按有算');
  const some = avatar.acquireAvatarCardHost({ ...base, env: { USERPROFILE: home } });
  t.after(() => { some.host.stop?.().catch(() => {}); });
  assert.equal(some.mirror, true);
  assert.equal(prepared, 1);
});

test('恢复的分身（codeagent-resume）同样判为分身卡片（复审 S4）', () => {
  assert.equal(avatar.isAvatarCard('codeagent-resume', { purpose: 'avatar-agent', codeagentRunMode: 'serve' }), true);
});

test('清旧镜像：拿不到在用清单就不清；-kept-* 留存目录不再反复扫（复审 S3/S5）', async () => {
  const dir = path.join(os.tmpdir(), 'hub-avatar-sweep-' + process.pid + '-' + Date.now());
  const root = path.join(dir, 'member-card-settings');
  fs.mkdirSync(path.join(root, 'home-avatar-t-old'), { recursive: true });
  fs.mkdirSync(path.join(root, 'home-avatar-t-old-kept-123'));
  const cleared = [];
  const card = { homePath: (d, sid) => path.join(d, 'member-card-settings', 'home-' + sid), clearMirror: d => { cleared.push(path.basename(d)); return true; }, ownerAlive: () => false };
  avatar.sweepOldMirrors(dir, 't', 'avatar-t-keep', { delayMs: 1, card, listHosts: () => { throw new Error('读不到'); } });
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(cleared, [], '在用清单拿不到：不清');
  avatar.sweepOldMirrors(dir, 't', 'avatar-t-keep', { delayMs: 1, card, listHosts: () => [] });
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(cleared, ['home-avatar-t-old']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('同名镜像正被另一个 Hub 窗口使用：不摘它的链接、不抢所有权（复审 S5）', t => {
  const dir = tmp(t);
  const home = path.join(dir, 'home'), dataDir = path.join(dir, 'data');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'member-card-settings', 'home-avatar-z'), { recursive: true });
  const card = require('../core/member-card-serve');
  const owner = card.ownerPath(dataDir, 'avatar-z');
  // 用父进程（一定活着、不是本进程）冒充另一个窗口。
  fs.writeFileSync(owner, JSON.stringify({ pid: process.ppid, startedAt: 1 }));
  const r = card.prepareMemberHome({ dataDir, sid: 'avatar-z', env: { USERPROFILE: home }, servers: {} });
  assert.equal(r.dir, '');
  assert.match(r.issue, /另一个 Hub 窗口/);
  assert.equal(JSON.parse(fs.readFileSync(owner, 'utf8')).pid, process.ppid, '所有权没被改写');
});

test('会话驱动：分身取分身 serve 排在卡片成员之后、共享 serve 之前；通用镜像主机可用', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  const start = src.indexOf('function createCodeAgentServeDriver(');
  const body = src.slice(start, start + 7000);
  // 拼出来比对：字面 require('./…') 会被公开版引用检查当成测试文件自己的依赖。
  const req = name => 'require(' + "'./" + name + "')";
  const member = body.indexOf(': permissionGate ? ' + req('member-card-serve') + '.acquireMemberCardHost');
  const av = body.indexOf(': ' + req('avatar-card-serve') + ".isAvatarCard('codeagent', opts) ? " + req('avatar-card-serve') + '.acquireAvatarCardHost({ config, env, dataDir, shared: sharedHost }).host');
  const shared = body.indexOf(': sharedHost();');
  assert.ok(member > 0 && av > member && shared > av);
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'core', 'codeagent-serve-host.js'), 'utf8');
  assert.match(hostSrc, /function acquireMirrorHost\(prefix, options, prepare = null\)/);
});

test('清旧镜像：只清本账号、没人在用、建它的 Hub 已不在的；别的窗口还活着的不动（复审 R-S5）', async t => {
  const dir = tmp(t);
  const root = path.join(dir, 'member-card-settings');
  fs.mkdirSync(root, { recursive: true });
  const mk = (name, pid) => { fs.mkdirSync(path.join(root, name)); if (pid) fs.writeFileSync(path.join(root, name + '.owner'), JSON.stringify({ pid, startedAt: 1 })); };
  mk('home-avatar-tag1-old', 0);
  mk('home-avatar-tag1-other', 4242);
  mk('home-avatar-tag1-keep', 0);
  mk('home-avatar-tag2-x', 0);
  const cleared = [];
  const card = { homePath: (d, sid) => path.join(d, 'member-card-settings', 'home-' + sid), clearMirror: d => { cleared.push(path.basename(d)); return true; },
    ownerAlive: f => f.includes('other') };
  avatar.sweepOldMirrors(dir, 'tag1', 'avatar-tag1-keep', { delayMs: 1, card, listHosts: () => [] });
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(cleared, ['home-avatar-tag1-old']);
});

test('复核小建议：没有用户目录按有 MCP 算；servers 给数组不当现成 MCP', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'avatar-card-serve.js'), 'utf8');
  assert.ok(src.includes('if (!home) return Infinity;'));
  const card = fs.readFileSync(path.join(__dirname, '..', 'core', 'member-card-serve.js'), 'utf8');
  assert.ok(card.includes("typeof presetServers === 'object' && !Array.isArray(presetServers)"));
});
