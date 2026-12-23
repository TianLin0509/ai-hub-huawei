'use strict';
// 组件一键卸载（2026-12-21）：只卸 HUB-H 装的、凭据只删勾选的、有程序在用就不删、别处装的一个文件都不动。
// 全部用临时目录里的真实文件（不碰本机真实的 ~/.claude、tools 目录），进程列表用假的。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const registry = require('../core/cli-tools/registry');
const { createComponentUninstaller, removeUserPathUnder, AGENT_IDS } = require('../core/component-uninstall');

function sandbox(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-uninstall-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home'), data = path.join(tmp, 'data'), tools = path.join(tmp, 'tools');
  for (const d of [home, data, tools]) fs.mkdirSync(d, { recursive: true });
  return { tmp, home, data, tools, env: { AI_HUB_CLI_TOOLS_DIR: tools, USERPROFILE: home } };
}
function put(file, text = 'x') { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; }
// 在 tools 根下放一份「Hub 一键装好」的 CLI：版本目录 + installed.json 登记。
function hubInstall(tools, id, version, bin) {
  put(path.join(tools, id, version, bin));
  const cur = registry.readInstalled(tools);
  registry.writeInstalled(tools, { tools: { ...cur.tools, [id]: { version, dir: `${id}/${version}`, bin, installedAt: new Date().toISOString() } } });
}
function make(s, extra = {}) {
  const marks = { calls: [], markRemoved(dirs, agent) { this.calls.push({ dirs, agent }); } };
  const u = createComponentUninstaller({ env: s.env, homeDir: s.home, dataDir: s.data, processes: async () => [], userCandidates: () => [], marks, ...extra });
  return { u, marks };
}

test('组件卸载不能连带删除工作区里同名的配置目录和用户文件', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'claude', '2.1.42', 'claude.exe');
  const dir = path.join(s.data, 'workspaces', 'user', 'project', '.claude');
  const file = put(path.join(dir, 'CLAUDE.md'), 'project rules');
  s.env.CLAUDE_CONFIG_DIR = dir;
  const { u } = make(s);
  await u.uninstall({ ids: ['claude'], credentials: [dir] });
  assert.equal(fs.readFileSync(file, 'utf8'), 'project rules');
});

test('HUB-H 装的 Claude Code：删程序目录和登记，勾选的凭据删掉、没勾的保留，报告里用户目录打码', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'claude', '2.1.42', 'claude.exe');
  hubInstall(s.tools, 'codex', '0.71.0', 'bin/codex.exe');
  const dotClaude = path.join(s.home, '.claude'), dotJson = path.join(s.home, '.claude.json');
  put(path.join(dotClaude, '.credentials.json'), 'secret'); put(dotJson, '{}');
  const { u, marks } = make(s);
  const d = u.describe('claude');
  assert.equal(d.hub, true);
  assert.deepEqual(d.programs, [path.join(s.tools, 'claude')]);
  assert.deepEqual(d.credentials.map(c => [path.basename(c.path), c.defaultOn]), [['.claude', true], ['.claude.json', true]]);
  const r = await u.uninstall({ ids: ['claude'], credentials: [dotClaude] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(fs.existsSync(path.join(s.tools, 'claude')), false);
  assert.equal(registry.readInstalled(s.tools).tools.claude, undefined);
  assert.ok(registry.readInstalled(s.tools).tools.codex, '别的组件的登记不动');
  assert.ok(fs.existsSync(path.join(s.tools, 'codex', '0.71.0', 'bin', 'codex.exe')), '别的组件的程序不动');
  assert.equal(fs.existsSync(dotClaude), false);
  assert.equal(fs.existsSync(dotJson), true, '没勾的凭据保留');
  assert.deepEqual(marks.calls, [{ dirs: [dotClaude], agent: 'claude' }], '删掉的配置目录登记「别再建回来」');
  assert.match(r.report, /%USERPROFILE%[\\/]\.claude/);
  assert.ok(!r.report.includes(s.home), '报告里不出现真实用户目录');
});

test('不是 HUB-H 装的：只给卸载方法，程序和凭据一个都不删（界面硬传凭据路径也不删）', async t => {
  const s = sandbox(t);
  const userBin = put(path.join(s.home, 'AppData', 'Roaming', 'npm', 'claude.cmd'));
  const dotClaude = path.join(s.home, '.claude'); put(path.join(dotClaude, 'settings.json'));
  const { u } = make(s, { userCandidates: spec => spec === 'claude' ? [{ path: userBin, source: 'npm-prefix', sourceLabel: 'npm 全局目录' }] : [] });
  const d = u.describe('claude');
  assert.equal(d.hub, false);
  assert.match(d.others[0].howTo, /npm uninstall -g @anthropic-ai\/claude-code/);
  assert.equal(d.credentials[0].defaultOn, false);
  const r = await u.uninstall({ ids: ['claude'], credentials: [dotClaude] });
  assert.equal(r.ok, true);
  assert.ok(fs.existsSync(userBin));
  assert.ok(fs.existsSync(dotClaude));
  assert.match(r.report, /不是 HUB-H/);
});

test('凭据只认算出来的路径：传进别的目录（用户目录本身、别的文件夹）一律不删', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'codex', '0.71.0', 'bin/codex.exe');
  const docs = put(path.join(s.home, 'Documents', 'a.txt'));
  const { u } = make(s);
  const r = await u.uninstall({ ids: ['codex'], credentials: [s.home, path.dirname(docs), 'C:\\'] });
  assert.equal(r.ok, true);
  assert.ok(fs.existsSync(docs));
  assert.equal(fs.existsSync(path.join(s.tools, 'codex')), false);
});

test('有程序在用就整次不删：Hub 会话里的列出会话，别的进程只列名字和 PID，不结束任何进程', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'claude', '2.1.42', 'claude.exe');
  const exe = path.join(s.tools, 'claude', '2.1.42', 'claude.exe');
  const procs = [
    { pid: 100, ppid: 1, name: 'pwsh.exe', exe: 'C:\\pwsh.exe', cmd: 'pwsh' },              // 会话根进程
    { pid: 101, ppid: 100, name: 'claude.exe', exe, cmd: `"${exe}"` },                        // 会话里的 claude
    { pid: 200, ppid: 1, name: 'claude.exe', exe, cmd: `"${exe}" --help` },                   // 不是 Hub 起的
  ];
  const { u } = make(s, { processes: async () => procs, sessions: () => [{ id: 's1', title: '周报草稿', pid: 100 }] });
  const r = await u.uninstall({ ids: ['claude'], credentials: [] });
  assert.equal(r.ok, false);
  assert.equal(r.blocked, true);
  assert.deepEqual(r.usage.sessions.map(x => x.title), ['周报草稿']);
  assert.deepEqual(r.usage.foreign.map(x => x.pid), [200]);
  assert.ok(fs.existsSync(exe), '被占用时一个文件都不删');
  assert.ok(registry.readInstalled(s.tools).tools.claude, '登记保留，关掉后还能再卸');
});

test('勾了凭据时，用户自己起的同名程序（claude.exe）也算在用', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'claude', '2.1.42', 'claude.exe');
  const dotClaude = path.join(s.home, '.claude'); put(path.join(dotClaude, 'x'));
  const procs = [{ pid: 300, ppid: 1, name: 'claude.exe', exe: 'C:\\Other\\claude.exe', cmd: 'claude' }];
  const { u } = make(s, { processes: async () => procs });
  assert.equal((await u.uninstall({ ids: ['claude'], credentials: [dotClaude] })).blocked, true);
  assert.equal((await u.uninstall({ ids: ['claude'], credentials: [] })).ok, true, '不删凭据时不受它影响');
});

test('查不到进程列表：为免删坏，这次不卸', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'codex', '0.71.0', 'bin/codex.exe');
  const { u } = make(s, { processes: async () => null });
  const r = await u.uninstall({ ids: ['codex'] });
  assert.equal(r.ok, false);
  assert.ok(fs.existsSync(path.join(s.tools, 'codex')));
});

test('凭据目录里装着别处装的程序（Kimi 官方装在 ~/.kimi-code/bin）：锁住不让删', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'kimi', '1.0.0', 'kimi.exe');
  const official = put(path.join(s.home, '.kimi-code', 'bin', 'kimi.exe'));
  const { u } = make(s, { userCandidates: spec => spec === 'kimi' ? [{ path: official, source: 'official', sourceLabel: '官方安装器的默认位置' }] : [] });
  const d = u.describe('kimi');
  assert.equal(d.credentials[0].locked, true);
  const r = await u.uninstall({ ids: ['kimi'], credentials: [path.join(s.home, '.kimi-code')] });
  assert.equal(fs.existsSync(path.join(s.tools, 'kimi')), false, 'Hub 装的那份照卸');
  assert.ok(fs.existsSync(official), '用户自己装的那份不动');
  assert.equal(r.ok, true);
});

test('程序目录是目录链接时只摘链接，不穿透删目标目录', { skip: process.platform !== 'win32' }, async t => {
  const s = sandbox(t);
  const target = path.join(s.tmp, 'elsewhere'); put(path.join(target, 'keep.txt'));
  fs.symlinkSync(target, path.join(s.tools, 'codex'), 'junction');
  const cur = registry.readInstalled(s.tools);
  registry.writeInstalled(s.tools, { tools: { ...cur.tools, codex: { version: '1', dir: 'codex/1' } } });
  const { u } = make(s);
  const r = await u.uninstall({ ids: ['codex'] });
  assert.equal(r.ok, true, JSON.stringify(r.results));
  assert.ok(fs.existsSync(path.join(target, 'keep.txt')));
  assert.equal(fs.existsSync(path.join(s.tools, 'codex')), false);
});

test('WeLink CLI：删 Hub 装的目录、从用户 PATH 去掉对应项、清掉助理设置里的自动路径', async t => {
  const s = sandbox(t);
  const adir = path.join(s.data, 'company-assistant');
  const exe = put(path.join(adir, 'tools', 'welink-cli', '1.8.3', 'welink-cli.exe'));
  const settings = { cliPath: exe, cliPathManual: false };
  const assistant = { dir: adir, settings: () => settings, setSettings: p => Object.assign(settings, p) };
  let written = null;
  const regRun = async args => {
    if (args[0] === 'query') return `\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\bin;${path.dirname(exe)};C:\\Tools\r\n`;
    written = args[args.indexOf('/d') + 1]; return '';
  };
  const { u } = make(s, { assistant: () => assistant, regRun });
  assert.equal(u.describe('welink').hub, true);
  const r = await u.uninstall({ ids: ['welink'] });
  assert.equal(r.ok, true, JSON.stringify(r.results));
  assert.equal(fs.existsSync(path.join(adir, 'tools', 'welink-cli')), false);
  assert.equal(written, '%USERPROFILE%\\bin;C:\\Tools');
  assert.equal(settings.cliPath, '');
});

test('用户手动选的 WeLink 路径不清；用户 PATH 里没有 Hub 的项时不写注册表', async t => {
  const calls = [];
  const r = await removeUserPathUnder('D:\\x\\welink-cli', { run: async args => { calls.push(args[0]); return '    Path    REG_SZ    C:\\a;D:\\y\r\n'; } });
  assert.deepEqual(r.removed, []);
  assert.deepEqual(calls, ['query']);
});

test('外部 Agent 范围：不含公司内源 CodeAgent，也不含 Git、Node', () => {
  assert.ok(AGENT_IDS.includes('claude') && AGENT_IDS.includes('codex') && AGENT_IDS.includes('gemini'));
  for (const id of ['codeagent', 'git', 'node', 'welink', 'ppt-doctor']) assert.ok(!AGENT_IDS.includes(id), id);
});

test('卸完后再装回：登记清空后新装写入同一位置能被认出', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'codex', '0.71.0', 'bin/codex.exe');
  const { u } = make(s);
  assert.equal((await u.uninstall({ ids: ['codex'] })).ok, true);
  assert.equal(registry.managed('codex', s.env), null);
  hubInstall(s.tools, 'codex', '0.72.0', 'bin/codex.exe');
  assert.equal(registry.managed('codex', s.env).version, '0.72.0');
  assert.equal(u.describe('codex').hub, true);
});

// 回归（旧代码会失败）：卸载删掉 ~/.claude 后，Hub 启动时和每 10 秒的 hook 看护会把它凭空建回来（只含 Hub 的 hook 配置）。
test('回归：卸载时删掉的 ~/.claude 不被 hook 看护重建；没登记的照常部署；装回后撤销登记', t => {
  const s = sandbox(t);
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = s.data;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; });
  const { ensureClaudeHookIntegration } = require('../core/claude-hook-integration');
  const marks = require('../core/component-uninstall-marks');
  let claudeOnMachine = false;
  marks._resetForTests(() => claudeOnMachine);   // 不看本机真实装没装 Claude
  t.after(() => marks._resetForTests());
  const src = path.join(__dirname, '..', 'scripts');
  const removed = path.join(s.home, '.claude');
  marks.markRemoved([removed], 'claude');
  const quiet = { log() {}, warn() {} };
  ensureClaudeHookIntegration({ claudeDir: removed, sourceScriptsDir: src, logger: quiet });
  assert.equal(fs.existsSync(removed), false, '删掉的配置目录不应被重建');
  const other = path.join(s.home, '.claude-deepseek');
  ensureClaudeHookIntegration({ claudeDir: other, sourceScriptsDir: src, logger: quiet });
  assert.equal(fs.existsSync(path.join(other, 'settings.json')), true, '没登记的目录照常部署');
  assert.equal(marks.releaseAgent('claude'), true);
  ensureClaudeHookIntegration({ claudeDir: removed, sourceScriptsDir: src, logger: quiet });
  assert.equal(fs.existsSync(path.join(removed, 'settings.json')), true, '装回后照常部署');
});

test('一键安装器 forget：卸完这一项回到 idle；正在装的不动', () => {
  const { createCliInstaller } = require('../core/cli-tools/installer');
  const states = [];
  const inst = createCliInstaller({ sources: [], env: { AI_HUB_CLI_TOOLS_DIR: path.join(os.tmpdir(), 'hub-uninstall-none') }, onState: st => states.push(st) });
  assert.equal(typeof inst.forget, 'function');
  assert.equal(inst.forget('claude'), true);
  assert.equal(inst.snapshot().tools.claude.phase, 'idle');
  assert.equal(inst.forget('nope'), false);
});

// ---------- 第 1 轮审查（Codex）修复的回归 ----------
test('审查 P0-1：CODEX_HOME 指到 Documents 这类非标准位置，锁住不整目录删', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'codex', '0.71.0', 'bin/codex.exe');
  const docs = path.join(s.home, 'Documents'); const keep = put(path.join(docs, 'report.docx'));
  const { u } = make(s, { env: { ...s.env, CODEX_HOME: docs } });
  const cred = u.describe('codex').credentials[0];
  assert.equal(cred.locked, true); assert.equal(cred.defaultOn, false);
  const r = await u.uninstall({ ids: ['codex'], credentials: [docs] });
  assert.ok(fs.existsSync(keep), 'Documents 里的文件不能被删');
  assert.equal(r.ok, true);
});

test('审查 P0-1：凭据目录是用户目录的上级或 Hub 数据目录时一律拒绝', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'claude', '2.1.42', 'claude.exe');
  const { u } = make(s, { env: { ...s.env, CLAUDE_CONFIG_DIR: s.data } });
  const cred = u.describe('claude').credentials.find(c => c.path === s.data);
  assert.equal(cred.locked, true);
  await u.uninstall({ ids: ['claude'], credentials: [s.data] });
  assert.ok(fs.existsSync(s.data));
});

test('审查 P0-2：自己装的 Claude 和 HUB-H 装的共存时，共用的凭据锁住（主进程也拒绝）', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'claude', '2.1.42', 'claude.exe');
  const userBin = put(path.join(s.home, 'AppData', 'Roaming', 'npm', 'claude.cmd'));
  const dotClaude = path.join(s.home, '.claude'); put(path.join(dotClaude, '.credentials.json'));
  const { u } = make(s, { userCandidates: spec => spec === 'claude' ? [{ path: userBin, source: 'npm-prefix', sourceLabel: 'npm' }] : [] });
  assert.equal(u.describe('claude').credentials[0].locked, true);
  const r = await u.uninstall({ ids: ['claude'], credentials: [dotClaude] });
  assert.equal(r.ok, true);
  assert.equal(fs.existsSync(path.join(s.tools, 'claude')), false, 'HUB-H 那份照卸');
  assert.ok(fs.existsSync(path.join(dotClaude, '.credentials.json')), '共用凭据保留');
});

test('审查 P0-2：查不清有没有别处装的（定位出错）时凭据锁住；没有定位规格的 Agent 按 PATH 找', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'codex', '0.71.0', 'bin/codex.exe');
  put(path.join(s.home, '.codex', 'auth.json'));
  const { u } = make(s, { userCandidates: () => null });
  assert.equal(u.describe('codex').credentials[0].locked, true);
  hubInstall(s.tools, 'qwen', '1.0.0', 'qwen.exe');
  put(path.join(s.home, '.qwen', 'x'));
  const npm = path.join(s.home, 'AppData', 'Roaming', 'npm'); put(path.join(npm, 'qwen.cmd'));
  const { u: u2 } = make(s, { env: { ...s.env, APPDATA: path.join(s.home, 'AppData', 'Roaming'), PATH: '' } });
  const q = u2.describe('qwen');
  assert.equal(q.others.length, 1);
  assert.ok(q.credentials.every(c => c.locked));
});

test('审查 P1-4：开着的同类 Hub 会话（DSH 由 node 承载、命令行认不出）也算在用', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'dsh', '1.0.0', 'node_modules/.bin/dsh.cmd');
  const procs = [{ pid: 500, ppid: 1, name: 'node.exe', exe: 'C:\\node\\node.exe', cmd: 'node lib\\bin.js' }];
  const { u } = make(s, { processes: async () => procs, sessions: () => [{ id: 'd1', title: 'DSH 会话', pid: 500, kind: 'deepseek-acp' }] });
  const r = await u.uninstall({ ids: ['dsh'] });
  assert.equal(r.blocked, true);
  assert.deepEqual(r.usage.sessions.map(x => x.title), ['DSH 会话']);
  assert.ok(fs.existsSync(path.join(s.tools, 'dsh')));
});

test('审查 P1-5：凭据删不掉时登记保留，还能再点卸载；程序删不掉时凭据不动', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'codex', '0.71.0', 'bin/codex.exe');
  const cred = path.join(s.home, '.codex'); put(path.join(cred, 'auth.json'));
  const realRm = p => fs.promises.rm(p, { recursive: true, force: true });
  const { u } = make(s, { rm: async p => { if (p === cred) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return realRm(p); } });
  const r = await u.uninstall({ ids: ['codex'], credentials: [cred] });
  assert.equal(r.ok, false);
  assert.ok(registry.readInstalled(s.tools).tools.codex, '登记保留');
  assert.equal(u.describe('codex').hub, true, '仍显示「卸载…」可重试');
  const { u: u2 } = make(s);
  const r2 = await u2.uninstall({ ids: ['codex'], credentials: [cred] });
  assert.equal(r2.ok, true);
  assert.equal(registry.readInstalled(s.tools).tools.codex, undefined);

  hubInstall(s.tools, 'claude', '2.1.42', 'claude.exe');
  const c2 = path.join(s.home, '.claude'); put(path.join(c2, 'x'));
  const { u: u3 } = make(s, { rm: async p => { if (p.endsWith(path.join('tools', 'claude'))) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return realRm(p); } });
  const r3 = await u3.uninstall({ ids: ['claude'], credentials: [c2] });
  assert.equal(r3.ok, false);
  assert.ok(fs.existsSync(path.join(c2, 'x')), '程序没删掉时凭据不动');
});

test('审查 P1-6：凭据目录是链接时报告写「目标数据仍保留」，不算删了凭据', { skip: process.platform !== 'win32' }, async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'codex', '0.71.0', 'bin/codex.exe');
  const target = path.join(s.tmp, 'codex-data'); put(path.join(target, 'auth.json'));
  const link = path.join(s.home, '.codex'); fs.symlinkSync(target, link, 'junction');
  const { u, marks } = make(s);
  const r = await u.uninstall({ ids: ['codex'], credentials: [link] });
  assert.equal(r.ok, true);
  assert.ok(fs.existsSync(path.join(target, 'auth.json')));
  assert.match(r.report, /已移除链接[\s\S]*目标数据仍保留/);
  assert.deepEqual(marks.calls, [], '只摘链接不记「已删配置目录」');
});

test('审查 P1-7：官方安装器装的不建议删整个 ~/.local/bin', t => {
  const s = sandbox(t);
  const bin = put(path.join(s.home, '.local', 'bin', 'claude.exe'));
  const { u } = make(s, { userCandidates: spec => spec === 'claude' ? [{ path: bin, source: 'official', sourceLabel: '官方' }] : [] });
  const how = u.describe('claude').others[0].howTo;
  assert.ok(!how.includes('删除'), how);
});

test('审查 P1-9：WeLink 卸载同时去掉 Hub 进程 PATH 里的那一项；读不到用户 PATH 时报错不当作成功', async t => {
  const { removeProcessPathUnder } = require('../core/component-uninstall');
  const env = { Path: 'C:\\a;D:\\data\\company-assistant\\tools\\welink-cli\\1.8.3;C:\\b' };
  assert.equal(removeProcessPathUnder('D:\\data\\company-assistant\\tools\\welink-cli', env), 1);
  assert.equal(env.Path, 'C:\\a;C:\\b');
  await assert.rejects(removeUserPathUnder('D:\\x', { run: async () => { throw Object.assign(new Error('Access is denied'), { stderr: 'ERROR: Access is denied.' }); } }));
});

// ---------- 第 1 轮审查（Antigravity）修复的回归 ----------
test('审查 AG-6：批量卸载时别的组件挂着的旧「done」不撤记号；刚装好的才撤；多账号子目录跟着上级算', t => {
  const s = sandbox(t);
  const prev = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = s.data;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; });
  const marks = require('../core/component-uninstall-marks');
  let available = false;
  marks._resetForTests(() => available); t.after(() => marks._resetForTests());
  marks.noteInstallState({ tools: { claude: { phase: 'done' }, codex: { phase: 'done' } } });   // 本次运行早先装好的
  const profiles = path.join(s.home, '.claude-profiles');
  marks.markRemoved([path.join(s.home, '.codex')], 'codex'); marks.markRemoved([profiles], 'claude');
  marks.noteInstallState({ tools: { claude: { phase: 'idle' }, codex: { phase: 'done' } } });   // forget(claude) 推送时 codex 仍是旧 done
  assert.equal(marks.isRemovedConfigDir(path.join(s.home, '.codex')), true, '旧 done 不能撤 codex 的记号');
  assert.equal(marks.isRemovedConfigDir(path.join(profiles, 'second')), true, '子目录跟着上级算');
  assert.equal(marks.shouldSkipDeploy(path.join(profiles, 'second')), true);
  available = true; marks._resetForTests(() => available);
  assert.equal(marks.shouldSkipDeploy(path.join(profiles, 'second')), false, '本机又有 Claude 了（自己装回）就照常部署');
  marks.noteInstallState({ tools: { codex: { phase: 'downloading' } } });
  marks.noteInstallState({ tools: { codex: { phase: 'done' } } });
  assert.equal(marks.isRemovedConfigDir(path.join(s.home, '.codex')), false, '刚装好才撤');
});

test('审查 AG-5：管理员进程读不到路径时按名字算在用；npm 版靠包名认出；目录名前缀不误判', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'git', '2.47.1', 'cmd/git.exe');
  const { u } = make(s, { processes: async () => [{ pid: 9, ppid: 1, name: 'git.exe', exe: '', cmd: '' }] });
  assert.equal((await u.uninstall({ ids: ['git'] })).blocked, true);
  hubInstall(s.tools, 'claude', '2.1.42', 'claude.exe');
  const dot = path.join(s.home, '.claude'); put(path.join(dot, 'x'));
  const npmClaude = [{ pid: 10, ppid: 1, name: 'node.exe', exe: 'C:\\nodejs\\node.exe', cmd: 'node C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js' }];
  const { u: u2 } = make(s, { processes: async () => npmClaude });
  assert.equal((await u2.uninstall({ ids: ['claude'], credentials: [dot] })).blocked, true);
  const similar = [{ pid: 11, ppid: 1, name: 'x.exe', exe: path.join(s.tools, 'claude2', 'x.exe'), cmd: '' }];
  const { u: u3 } = make(s, { processes: async () => similar });
  assert.equal((await u3.inUse([u3.describe('claude')], { credentialPaths: [] })).foreign.length, 0);
  const quoted = [{ pid: 12, ppid: 1, name: 'y.exe', exe: 'C:\\y.exe', cmd: `y --dir "${path.join(s.tools, 'claude')}"` }];
  const { u: u4 } = make(s, { processes: async () => quoted });
  assert.equal((await u4.inUse([u4.describe('claude')], { credentialPaths: [] })).foreign.length, 1, '命令行里目录后面没有斜杠也认');
});

test('审查 AG 中危 5：共享 serve 的多个会话都列出来', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'codex', '0.71.0', 'bin/codex.exe');
  const exe = path.join(s.tools, 'codex', '0.71.0', 'bin', 'codex.exe');
  const { u } = make(s, { processes: async () => [{ pid: 7, ppid: 1, name: 'codex.exe', exe, cmd: '' }],
    sessions: () => [{ id: 'a', title: '甲', pid: 7 }, { id: 'b', title: '乙', pid: 7 }] });
  const r = await u.uninstall({ ids: ['codex'] });
  assert.deepEqual(r.usage.sessions.map(x => x.title).sort(), ['乙', '甲']);
});

test('审查 AG-8：写安装登记失败不中断整批，记为没卸干净，报告里的错误信息也打码', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'codex', '0.71.0', 'bin/codex.exe');
  hubInstall(s.tools, 'kimi', '1.0.0', 'kimi.exe');
  const reg = { ...registry, writeInstalled: () => { throw Object.assign(new Error(`EPERM ${s.home}\\x`), { code: undefined }); } };
  const { u } = make(s, { registry: reg });
  const r = await u.uninstall({ ids: ['codex', 'kimi'] });
  assert.equal(r.results.length, 2, '第二个照样处理');
  assert.ok(r.results.every(x => x.failed.length));
  assert.ok(!r.report.toLowerCase().includes(s.home.toLowerCase()), r.report);
});

// ---------- 第 2 轮核对（Codex）修复的回归 ----------
test('核对 2-1：按 PATH 找别处安装时读不了文件（权限）按「判不准」锁住凭据', t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'qwen', '1.0.0', 'qwen.exe');
  put(path.join(s.home, '.qwen', 'x'));
  const { u } = make(s, { env: { ...s.env, PATH: 'C:\\locked' }, statSync: p => { if (/locked/i.test(p)) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return fs.statSync(p); } });
  assert.ok(u.describe('qwen').credentials.every(c => c.locked));
});

test('核对 2-2：PATH 里带引号的 Hub 目录也能去掉', async t => {
  const { removeProcessPathUnder } = require('../core/component-uninstall');
  const env = { Path: 'C:\\a;"D:\\my data\\welink-cli\\1.8.3"' };
  assert.equal(removeProcessPathUnder('D:\\my data\\welink-cli', env), 1);
  let written = null;
  await removeUserPathUnder('D:\\my data\\welink-cli', { run: async args => { if (args[0] === 'query') return '    Path    REG_SZ    C:\\a;"D:\\my data\\welink-cli\\1.8.3"\r\n'; written = args[args.indexOf('/d') + 1]; return ''; } });
  assert.equal(written, 'C:\\a');
});

// ---------- 绿区真机发现：装完立刻卸，Hub 自己的版本探测 claude.exe 被当成「不是 Hub 启动的程序」 ----------
test('真机回归：Hub 主进程的后台子进程（版本探测）先等它结束，不列成别的程序；一直不退才如实挡住', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'claude', '2.1.42', 'claude.exe');
  const exe = path.join(s.tools, 'claude', '2.1.42', 'claude.exe');
  let calls = 0;
  const probe = { pid: 77, ppid: 4242, name: 'claude.exe', exe, cmd: `"${exe}" --version` };
  const { u } = make(s, { hubPid: 4242, hubBackgroundWaitMs: 3000, processes: async () => (++calls <= 2 ? [{ pid: 4242, ppid: 1, name: 'electron.exe', exe: 'C:\\hub.exe', cmd: '' }, probe] : [{ pid: 4242, ppid: 1, name: 'electron.exe', exe: 'C:\\hub.exe', cmd: '' }]) });
  const r = await u.uninstall({ ids: ['claude'] });
  assert.equal(r.ok, true, JSON.stringify(r.usage || r.results));
  assert.ok(calls >= 3, '等过再查');
  hubInstall(s.tools, 'claude', '2.1.42', 'claude.exe');
  const { u: u2 } = make(s, { hubPid: 4242, hubBackgroundWaitMs: 1500, processes: async () => [probe] });
  const r2 = await u2.uninstall({ ids: ['claude'] });
  assert.equal(r2.blocked, true);
  assert.equal(r2.usage.foreign.length, 0, '不列成「不是 Hub 启动的」');
  assert.equal(r2.usage.hubBackground.length, 1);
});

test('真机发现：「卸载全部」结果和报告不列本机根本没有的 Agent', async t => {
  const s = sandbox(t);
  hubInstall(s.tools, 'codex', '0.71.0', 'bin/codex.exe');
  const { u } = make(s);
  const r = await u.uninstall({ ids: AGENT_IDS });
  assert.deepEqual(r.results.map(x => x.id), ['codex']);
  assert.ok(!/Kimi|Qwen|ZCode/.test(r.report), r.report);
});
