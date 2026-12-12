'use strict';
// 会话附带的 Hub 小工具合并成一个 hub_tools 进程（包2）：合并规则、合并进程的 tools/list 与路由、按需挂载、MCP 档位兜底。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { mergeHubToolsEntries, materializeRunner, HUB_TOOLS_MEMBERS, RUNNER_SOURCE } = require('../core/hub-tools-mcp/merge');
const { createHub } = require('../core/hub-tools-mcp/mcp');

const ROOT = path.join(__dirname, '..');
const MODULES = {
  w3_reader: path.join(ROOT, 'core', 'w3-reader', 'mcp.js'),
  onebox_doc: path.join(ROOT, 'core', 'onebox-mcp', 'mcp.js'),
  outlook_mail: path.join(ROOT, 'core', 'outlook-mail', 'mcp.js'),
  pet_reminder: path.join(ROOT, 'core', 'company-assistant', 'pet-mcp.js'),
};
const TOOLS = {
  w3_reader: ['w3_read_page', 'w3_search'],
  onebox_doc: ['onebox_read', 'onebox_space_list'],
  outlook_mail: ['outlook_mail_search', 'outlook_mail_read'],
  pet_reminder: ['pet_remind'],
};
const entry = (name, env = {}) => ({ name, command: process.execPath, args: [MODULES[name]], env: { ELECTRON_RUN_AS_NODE: '1', ...env } });

// 以 Node 方式起合并进程，发 initialize + tools/list，返回工具名。
function listTools(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    child.on('error', reject);
    child.on('close', () => {
      try {
        const rows = out.trim().split('\n').map(line => JSON.parse(line));
        resolve({ init: rows.find(r => r.id === 1)?.result, tools: (rows.find(r => r.id === 2)?.result?.tools || []).map(t => t.name), err });
      } catch (error) { reject(new Error(error.message + ' / ' + out + err)); }
    });
    child.stdin.end([{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }].map(r => JSON.stringify(r)).join('\n') + '\n');
  });
}

test('merge: all five Hub tool entries become one hub_tools entry; others keep their place', () => {
  const user = { name: 'local_docs', command: process.execPath, args: ['docs.js'], env: {} };
  const merged = mergeHubToolsEntries([entry('w3_reader', { HUB_W3_READER_PASS: 'a' }), user, ...HUB_TOOLS_MEMBERS.slice(1).map(n => entry(n, { [`X_${n}`]: '1' }))], { runnerPath: 'runner.js' });
  assert.deepEqual(merged.map(e => e.name), ['hub_tools', 'local_docs']);
  assert.deepEqual(merged[0].args, ['runner.js', ...HUB_TOOLS_MEMBERS.map(n => MODULES[n])]);
  assert.equal(merged[0].env.HUB_W3_READER_PASS, 'a');
  assert.equal(merged[0].env.X_pet_reminder, '1');
  assert.equal(merged[0].acp, undefined, '有不标 acp 的成员时合并条目不标 acp');
  assert.equal(mergeHubToolsEntries([{ ...entry('w3_reader'), acp: true }, { ...entry('onebox_doc'), acp: true }])[0].acp, true);
});

test('merge: entries that cannot share one process stay separate (different command, env clash, extra args or fields)', () => {
  const clash = mergeHubToolsEntries([entry('outlook_mail', { HUB_COMPANY_TOOLS_ENDPOINT: 'a' }), entry('pet_reminder', { HUB_COMPANY_TOOLS_ENDPOINT: 'b' })]);
  assert.deepEqual(clash.map(e => e.name), ['hub_tools', 'pet_reminder']);
  const same = mergeHubToolsEntries([entry('outlook_mail', { HUB_COMPANY_TOOLS_ENDPOINT: 'a' }), entry('pet_reminder', { HUB_COMPANY_TOOLS_ENDPOINT: 'a' })]);
  assert.deepEqual(same.map(e => e.name), ['hub_tools']);
  const other = mergeHubToolsEntries([entry('w3_reader'), { ...entry('onebox_doc'), command: 'other-node' }]);
  assert.deepEqual(other.map(e => e.name), ['hub_tools', 'onebox_doc']);
  const extra = mergeHubToolsEntries([{ ...entry('w3_reader'), args: ['a.js', '--x'] }, { ...entry('pet_reminder'), toolApprovalModes: { pet_remind: 'auto' } }]);
  assert.deepEqual(extra.map(e => e.name), ['w3_reader', 'pet_reminder']);
  const none = [{ name: 'local_docs', command: 'x', args: ['y'] }];
  assert.equal(mergeHubToolsEntries(none), none);
});

test('runner materializes once onto real disk and is rewritten only when content changes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-runner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = materializeRunner(dir);
  assert.equal(fs.readFileSync(file, 'utf8'), fs.readFileSync(RUNNER_SOURCE, 'utf8'));
  const stamp = fs.statSync(file).mtimeMs;
  assert.equal(materializeRunner(dir), file);
  assert.equal(fs.statSync(file).mtimeMs, stamp);
});

test('real process: all five on → one process lists every tool; one on → only that group (Node-mode initialize + tools/list)', async () => {
  const all = await listTools([RUNNER_SOURCE, ...HUB_TOOLS_MEMBERS.map(n => MODULES[n])]);
  assert.equal(all.init.serverInfo.name, 'hub-tools');
  assert.deepEqual(all.tools.sort(), Object.values(TOOLS).flat().sort());
  for (const name of HUB_TOOLS_MEMBERS) {
    const one = await listTools([RUNNER_SOURCE, MODULES[name]]);
    assert.deepEqual(one.tools.sort(), [...TOOLS[name]].sort(), name);
  }
  // 子模块加载失败只少它的工具。
  const broken = await listTools([RUNNER_SOURCE, path.join(os.tmpdir(), 'missing-hub-tool.js'), MODULES.pet_reminder]);
  assert.deepEqual(broken.tools, ['pet_remind']);
  assert.match(broken.err, /子模块加载失败/);
});

test('sub-modules no longer read stdin when required (only when run directly)', () => {
  for (const file of Object.values(MODULES)) {
    const src = fs.readFileSync(file, 'utf8');
    assert.match(src, /module\.exports = \{ handle \}/, file);
    assert.match(src, /if \(require\.main === module\)/, file);
  }
});

test('router: tools/call goes to the module that listed the tool, unknown tools are rejected', async () => {
  const calls = [];
  const mod = (names) => ({ handle: async req => {
    if (req.method === 'tools/list') return { tools: names.map(name => ({ name })) };
    calls.push(req.params.name); return { content: [{ type: 'text', text: req.params.name }] };
  } });
  const hub = createHub([mod(['a1', 'a2']), mod(['b1']), { handle: async () => { throw new Error('列不出来'); } }]);
  // 没先 tools/list 也能调（按需补一次列表）。
  assert.equal((await hub.handle({ method: 'tools/call', params: { name: 'b1' } })).content[0].text, 'b1');
  assert.deepEqual((await hub.handle({ method: 'tools/list' })).tools.map(t => t.name), ['a1', 'a2', 'b1']);
  await hub.handle({ method: 'tools/call', params: { name: 'a2' } });
  assert.deepEqual(calls, ['b1', 'a2']);
  await assert.rejects(hub.handle({ method: 'tools/call', params: { name: 'zz' } }), /未知工具/);
  assert.deepEqual(await hub.handle({ method: 'ping' }), {});
});

test('session-manager: a stale config that still lists the old per-tool servers is replaced by hub_tools, not doubled', t => {
  const { SessionManager } = require('../core/session-manager');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-sm-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; fs.rmSync(dir, { recursive: true, force: true }); });
  const stale = path.join(dir, 'stale.json');
  fs.writeFileSync(stale, JSON.stringify({ mcpServers: { mine: { command: 'x' }, w3_reader: { command: 'old' }, pet_reminder: { command: 'old' } } }));
  const holder = { extraMcpProvider: () => ({ mcp: [entry('w3_reader'), entry('pet_reminder')] }) };
  const claude = SessionManager.prototype._withExtraMcp.call(holder, 'claude', { id: 'c1', mcpConfigFile: stale });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(claude.mcpConfigFile, 'utf8')).mcpServers), ['mine', 'hub_tools']);
  const codex = SessionManager.prototype._withExtraMcp.call(holder, 'codex', { id: 'x1', codexPinnedMcpEntries: [{ name: 'w3_reader' }, { name: 'keep' }] });
  assert.deepEqual(codex.codexPinnedMcpEntries.map(e => e.name), ['keep', 'hub_tools']);
});

// ---------- 包2#2 按需挂载：普通会话按 main.js 的提供者链顺序（桌宠/邮件 → w3 → OneBox）走一遍 ----------
// 判据走真实链（返工#7）：core/hub-tools-mcp/mount-rules.js（main.js 用的同一份）+ 真实的 w3 登录判定、员工助手门面、
// SPES5 试探缓存、Outlook 门面、可选功能开关；只有「外部世界」用替身：登录中心状态、员工助手装没装、免密端口通不通、Outlook 装没装。
async function chainFixture(t, { w3 = false, w3Center = false, onebox = false, mail = false, consent = false, pet = false, home = false, coldStart = false, spesProbe = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-chain-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; fs.rmSync(dir, { recursive: true, force: true }); });
  const rules = require('../core/hub-tools-mcp/mount-rules');
  const { HubTools } = require('../core/company-assistant/hub-tools');
  const { W3Reader } = require('../core/w3-reader/service');
  const { OneboxMcpService } = require('../core/onebox-mcp/service');
  const { WeclawFetch } = require('../core/weclaw-fetch');
  const env = {}; // 不带隔离测试的强开变量
  const center = { status: () => ({ state: w3Center ? 'ok' : 'unknown', hasSession: false, lastConfirmedAt: 0, xgate: 'no-xgate', enabled: true }) };
  const weclaw = new WeclawFetch({ installed: () => w3 });
  const spesGate = require('../core/onebox-mcp/spes-gate').createSpesGate({ probe: spesProbe || (async () => onebox) });
  if (!coldStart) await spesGate.refresh(); // coldStart：模拟 Hub 刚启动、SPES5 还没探完
  const outlookGate = require('../core/outlook-mail/gate').createOutlookMailGate({ dataDir: dir, env: { ProgramFiles: 'C:/PF' }, platform: 'win32', existsSync: () => mail }); // mail：装了经典版 Outlook（包2 第二版起邮件不另设条件，挂不挂看勾选）
  if (consent) outlookGate.saveSettings({ consent: true });
  const features = require('../core/optional-features').createOptionalFeatures({ dataDir: dir, defaults: { assistant: mail } });
  const tools = new HubTools({ dir, sessionPlan: () => null, state: () => ({}) }, {
    nodeExecutable: process.execPath,
    isPetMcpEnabled: () => pet,
    outlookMailGate: () => outlookGate,
  });
  const quiet = { warn() {}, log() {}, error() {} };
  const w3Reader = new W3Reader({ dataDir: dir, logger: quiet, mountWhen: () => rules.w3Mount({ center, weclaw, env }) });
  w3Reader.bridge = { url: 'http://127.0.0.1:1/tool' }; w3Reader.endpointFile = path.join(dir, 'w3-endpoint.json');
  const oneboxSvc = new OneboxMcpService({ dataDir: dir, logger: quiet,
    mountWhen: () => rules.oneboxMount({ center, writeOn: features.get('oneboxWrite'), spesGate, env }) });
  oneboxSvc.bridge = { url: 'http://127.0.0.1:1/tool' }; oneboxSvc.endpointFile = path.join(dir, 'onebox-endpoint.json');
  let bridgePlan = () => null;
  const provider = request => oneboxSvc.sessionPlan(request, w3Reader.sessionPlan(request,
    tools.outlookSessionPlan(request, tools.petSessionPlan(request, bridgePlan(request)))));
  return { dir, holder: { extraMcpProvider: provider } };
}

// 计数：这段代码里有没有起子进程（含 *Sync 与 fork）、开定时器。
function countSideEffects(fn) {
  const cp = require('node:child_process');
  const names = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'];
  const saved = Object.fromEntries(names.map(n => [n, cp[n]]));
  const savedTimers = { setTimeout: global.setTimeout, setInterval: global.setInterval, setImmediate: global.setImmediate };
  const counts = { children: 0, timers: 0 };
  for (const n of names) cp[n] = () => { counts.children += 1; throw new Error('不该起子进程：' + n); };
  global.setTimeout = global.setInterval = global.setImmediate = () => { counts.timers += 1; return 0; };
  try { return { result: fn(), counts }; } finally {
    Object.assign(cp, saved);
    Object.assign(global, savedTimers);
  }
}

test('closed state (real criteria chain): w3 not signed in, no SPES5, assistant/mail off, not paired, pet off → 0 extra MCP, 0 child processes, 0 timers', async t => {
  const { SessionManager } = require('../core/session-manager');
  const f = await chainFixture(t);
  for (const kind of ['claude', 'codeagent', 'codex', 'deepseek-acp']) {
    const { result, counts } = countSideEffects(() => SessionManager.prototype._withExtraMcp.call(f.holder, kind, { id: 'k-' + kind }));
    assert.equal(result.mcpConfigFile, undefined, kind);
    assert.equal(result.codexPinnedMcpEntries, undefined, kind);
    assert.equal(result.extraAcpMcpServers, undefined, kind);
    assert.deepEqual(counts, { children: 0, timers: 0 }, kind);
  }
  assert.equal(fs.existsSync(path.join(f.dir, 'extra-mcp')), false, '没有要挂的就不写任何配置');
});

test('cold start: SPES5 not probed yet (even if the port would answer), probe throwing, or gate throwing → 0 extra MCP; probed open → OneBox only', async t => {
  const { SessionManager } = require('../core/session-manager');
  const none = r => r.mcpConfigFile === undefined && r.codexPinnedMcpEntries === undefined && r.extraAcpMcpServers === undefined;
  // 冷启动：端口其实开着，但还没探完——第一批会话不挂（不提前 await refresh）。
  const cold = await chainFixture(t, { onebox: true, coldStart: true });
  for (const kind of ['claude', 'codeagent', 'codex', 'deepseek-acp']) {
    const { result, counts } = countSideEffects(() => SessionManager.prototype._withExtraMcp.call(cold.holder, kind, { id: 'cold-' + kind }));
    assert.ok(none(result), kind);
    assert.deepEqual(counts, { children: 0, timers: 0 }, kind);
  }
  assert.equal(fs.existsSync(path.join(cold.dir, 'extra-mcp')), false);
  // 探测本身抛错：按端口不通处理。
  const broken = await chainFixture(t, { spesProbe: async () => { throw new Error('probe boom'); } });
  assert.ok(none(SessionManager.prototype._withExtraMcp.call(broken.holder, 'claude', { id: 'broken' })));
  // 门面整个抛错：按不挂处理。
  const rules = require('../core/hub-tools-mcp/mount-rules');
  assert.equal(rules.oneboxMount({ center: null, spesGate: { peek() { throw new Error('x'); } }, env: {} }), false);
  assert.equal(rules.oneboxMount({ center: null, spesGate: null, env: {} }), false, '没有门面＝没探过');
  // 探完确认端口开着：之后新开的会话只挂 OneBox（装了 xGate 的公司电脑全关态挂 1 个 hub_tools，负责人已定可接受）。
  const warm = await chainFixture(t, { onebox: true });
  const r = SessionManager.prototype._withExtraMcp.call(warm.holder, 'claude', { id: 'warm' });
  assert.deepEqual(JSON.parse(fs.readFileSync(r.mcpConfigFile, 'utf8')).mcpServers.hub_tools.args.slice(1).map(a => path.basename(path.dirname(a))), ['onebox-mcp']);
});

test('all on → exactly one hub_tools process whose real tools/list has every tool; one on → only that group', async t => {
  const { SessionManager } = require('../core/session-manager');
  const spawnEntry = async entry => (await listTools(entry.args, entry.env)).tools.sort();
  const f = await chainFixture(t, { w3: true, w3Center: true, onebox: true, mail: true, pet: true, home: true });
  const all = SessionManager.prototype._withExtraMcp.call(f.holder, 'codeagent', { id: 'all-on' });
  const servers = JSON.parse(fs.readFileSync(all.mcpConfigFile, 'utf8')).mcpServers;
  assert.deepEqual(Object.keys(servers), ['hub_tools']);
  assert.deepEqual(await spawnEntry(servers.hub_tools), Object.values(TOOLS).flat().sort());
  // 单开：w3 靠员工助手、OneBox 靠 SPES5 免密、邮件靠助理开着。
  const groups = { w3: 'w3_reader', onebox: 'onebox_doc', mail: 'outlook_mail', pet: 'pet_reminder' };
  for (const [flag, name] of Object.entries(groups)) {
    const one = await chainFixture(t, { [flag]: true });
    const r = SessionManager.prototype._withExtraMcp.call(one.holder, 'codeagent', { id: 'one-' + flag });
    const s = JSON.parse(fs.readFileSync(r.mcpConfigFile, 'utf8')).mcpServers;
    assert.deepEqual(Object.keys(s), ['hub_tools'], flag);
    assert.deepEqual(await spawnEntry(s.hub_tools), [...TOOLS[name]].sort(), flag);
  }
  // w3 登录中心登好：w3 和 OneBox 一起挂。
  const signed = await chainFixture(t, { w3Center: true });
  const rs = SessionManager.prototype._withExtraMcp.call(signed.holder, 'claude', { id: 'signed' });
  assert.deepEqual(await spawnEntry(JSON.parse(fs.readFileSync(rs.mcpConfigFile, 'utf8')).mcpServers.hub_tools), [...TOOLS.w3_reader, ...TOOLS.onebox_doc].sort());
});

test('w3 sign-in rule: confirmed or previously signed in counts; need-login, paused, disabled, never signed in do not', () => {
  const { w3SignedIn } = require('../core/w3-login/signed-in');
  assert.equal(w3SignedIn({ state: 'ok' }), true);
  assert.equal(w3SignedIn({ state: 'checking', hasSession: true }), true);
  assert.equal(w3SignedIn({ state: 'unknown', hasSession: true }), true);
  assert.equal(w3SignedIn({ state: 'need-login', hasSession: true }), false);
  assert.equal(w3SignedIn({ state: 'unknown', hasSession: false }), false);
  // 老版本登上过、还没有登录标记文件的冷启动：凭状态文件里的确认时间算已登录。
  assert.equal(w3SignedIn({ state: 'unknown', hasSession: false, lastConfirmedAt: 1765000000000 }), true);
  assert.equal(w3SignedIn({ state: 'need-login', lastConfirmedAt: 1765000000000 }), false);
  assert.equal(w3SignedIn({ state: 'ok', paused: true }), false);
  assert.equal(w3SignedIn({ state: 'ok', enabled: false }), false);
  assert.equal(w3SignedIn(null), false);
});

test('mail: Outlook detected → the provider offers the mail tools (whether to mount is the user pick, 包2 第二版); no Outlook → not offered', t => {
  const { HubTools } = require('../core/company-assistant/hub-tools');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-mail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const make = on => new HubTools({ dir, sessionPlan: () => null, state: () => ({}) }, { outlookMailGate: () => ({ enabled: () => on }) });
  const req = { kind: 'claude', opts: { id: 's1' } };
  assert.equal(make(true).outlookSessionPlan(req, null).mcp[0].name, 'outlook_mail');
  assert.equal(make(false).outlookSessionPlan(req, null), null);
  assert.equal(require('../core/optional-features').CATALOG.outlookSessionMail, undefined, '第一版的「普通会话也能查本机邮件」可选功能已由勾选取代');
});

// ---------- 包2#3 程序化入口没传 MCP 档位：Claude 按 none（群聊成员 full），CodeAgent 默认 full 不变 ----------
test('MCP profile fallback: Claude without a profile launches none (strict), group members full, explicit profiles kept; CodeAgent default stays full', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-profile-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; fs.rmSync(dir, { recursive: true, force: true }); });
  const { buildClaudePtyLaunch, recordedClaudeMcpProfile } = require('../core/session-manager')._private;
  const cv = { CLAUDE_BACKEND: 'subscription' };
  const strict = opts => /--strict-mcp-config/.test(String(buildClaudePtyLaunch('s1', 'claude', { model: 'haiku', ...opts }, dir, { CLAUDE_CONFIG_DIR: dir }, cv).cmd));
  assert.equal(strict({}), true, '没传档位 → none（只认 Hub 给的配置，不拉起用户的全部 MCP）');
  assert.equal(recordedClaudeMcpProfile('claude', {}), 'none', '启动与落盘同一口径');
  assert.equal(strict({ mcpProfile: 'full' }), false, '显式 full 照旧');
  assert.equal(strict({ meetingId: 'm1' }), false, '群聊成员没传档位仍按 full（2026-12-06 口径）');
  assert.equal(require('../core/session-creation-defaults').creationDefaults('codeagent', {}).mcpProfile, 'full', 'CodeAgent 新建默认 full 不动');
});

// ---------- 返工#1 OneBox 挂载判据：w3 登录、表格写入、xGate / SPES5 免密任一可用就挂 ----------
test('OneBox mount rule: any of w3 signed in, write enabled, xGate port seen, SPES5 confirmed reachable; unknown does not mount', () => {
  const { oneboxMountable } = require('../core/onebox-mcp/spes-gate');
  assert.equal(oneboxMountable({ w3SignedIn: true, spes: false }), true);
  assert.equal(oneboxMountable({ writeOn: true, spes: false }), true, '勾过表格写入＝用过，保留');
  assert.equal(oneboxMountable({ xgate: 'on', spes: false }), true);
  assert.equal(oneboxMountable({ xgate: 'off', spes: false }), true, 'xGate 在跑但没开 w3 免密：SPES5 仍可能可用');
  assert.equal(oneboxMountable({ xgate: 'unknown', spes: true }), true, '没登 w3 但本机免密端口在');
  assert.equal(oneboxMountable({ xgate: 'unknown', spes: null }), false, '还没探过（冷启动）：不挂，关闭态不被「不知道」击穿');
  assert.equal(oneboxMountable({ xgate: 'unknown' }), false, '探测缺失：不挂');
  assert.equal(oneboxMountable({ xgate: 'no-xgate', spes: false }), false);
  assert.equal(oneboxMountable({ spes: false }), false);
});

test('SPES5 probe: one TCP try per port, cached, refreshed in the background only when stale, no timers', async () => {
  let t = 0, calls = 0;
  let open = false;
  const { createSpesGate } = require('../core/onebox-mcp/spes-gate');
  const gate = createSpesGate({ probe: async () => { calls += 1; return open; }, now: () => t, staleMs: 1000 });
  assert.equal(gate.reachable(), null);
  const { counts } = countSideEffects(() => gate.peek());
  assert.equal(counts.timers, 0);
  await gate.refresh();
  assert.equal(gate.reachable(), false);
  const before = calls;
  gate.peek(); assert.equal(calls, before, '没过期不重探');
  open = true; t = 2000; gate.peek(); await gate.refresh();
  assert.equal(gate.reachable(), true);
});

// ---------- 返工#3 合并进程隔离：一个子模块同步抛错、一个永久卡住，其他工具照常列、照常调 ----------
// 起真实合并进程，按 id 等齐回包后再关标准输入（MCP 宿主平时一直开着标准输入）。
function rpc(args, requests, env = {}, waitMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const want = new Set(requests.filter(r => r.id != null).map(r => r.id));
    const got = new Map();
    let buf = '', err = '';
    const guard = setTimeout(() => { child.kill(); reject(new Error('合并进程没在时限内回齐：' + [...want].filter(id => !got.has(id)).join(',') + ' / ' + err)); }, waitMs);
    child.stderr.on('data', d => { err += d; });
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line); got.set(msg.id, msg);
        if ([...want].every(id => got.has(id))) { clearTimeout(guard); child.stdin.end(); child.kill(); resolve({ got, err }); }
      }
    });
    child.on('error', reject);
    for (const r of requests) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...r }) + '\n');
  });
}

function fixtureModules(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, body) => { const file = path.join(dir, name); fs.writeFileSync(file, `'use strict';\n${body}\nmodule.exports = { handle };\n`); return file; };
  return {
    good: write('good.js', `function handle(req) {
  if (req.method === 'tools/list') return Promise.resolve({ tools: [{ name: 'good_echo' }] });
  return Promise.resolve({ content: [{ type: 'text', text: 'echo:' + JSON.stringify(req.params.arguments) }] });
}`),
    syncThrow: write('sync-throw.js', `function handle() { throw null; }`),
    hang: write('hang.js', `function handle(req) {
  if (req.method === 'tools/list') return new Promise(() => {});
  return new Promise(() => {});
}`),
    listOkCallHang: write('call-hang.js', `function handle(req) {
  if (req.method === 'tools/list') return Promise.resolve({ tools: [{ name: 'slow_tool' }] });
  return new Promise(() => {});
}`),
  };
}

test('real process isolation: a sync-throwing module and a forever-hanging module do not take down the other tools', async t => {
  const m = fixtureModules(t);
  const { got, err } = await rpc([RUNNER_SOURCE, m.syncThrow, m.hang, m.good, m.listOkCallHang], [
    { id: 1, method: 'initialize', params: {} },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'good_echo', arguments: { a: 1 } } },
    { id: 4, method: 'tools/call', params: { name: 'slow_tool', arguments: {} } },
    { id: 5, method: 'tools/call', params: { name: 'nope', arguments: {} } },
  ], { HUB_TOOLS_LIST_TIMEOUT_MS: '400', HUB_TOOLS_CALL_TIMEOUT_MS: '600' });
  assert.deepEqual(got.get(2).result.tools.map(x => x.name), ['good_echo', 'slow_tool'], '卡住和抛错的子模块只少自己的工具');
  assert.equal(got.get(3).result.content[0].text, 'echo:{"a":1}');
  assert.equal(got.get(4).result.isError, true, '调用卡住的工具按时返回失败，不永远挂着');
  assert.match(got.get(4).result.content[0].text, /没有响应/);
  assert.match(got.get(5).error.message, /未知工具/);
  assert.match(err, /列工具失败/);
});

test('real process tools/call: merged env reaches the right sub-module and its callback hits the local Hub endpoint', async t => {
  const http = require('node:http');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-call-'));
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', d => { body += d; });
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, session: req.headers['x-hub-company-assistant-session'] || '', body: JSON.parse(body) });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(req.url === '/w3' ? { ok: true, result: { ok: true, query: 'x', scope: 'all', via: 'test', items: [], tookMs: 1 } } : { ok: true, result: { delivery: 'desktop-only' } }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  fs.writeFileSync(path.join(dir, 'w3.json'), JSON.stringify({ url: base + '/w3' }));
  fs.writeFileSync(path.join(dir, 'tools.json'), JSON.stringify({ url: base + '/tools', token: 'tok' }));
  const merged = mergeHubToolsEntries([
    entry('w3_reader', { HUB_W3_READER_ENDPOINT: path.join(dir, 'w3.json'), HUB_W3_READER_PASS: 'w3pass' }),
    entry('pet_reminder', { HUB_COMPANY_TOOLS_ENDPOINT: path.join(dir, 'tools.json'), HUB_PET_SESSION_ID: 'code-9' }),
  ], { runnerPath: RUNNER_SOURCE })[0];
  const { got } = await rpc(merged.args, [
    { id: 1, method: 'tools/call', params: { name: 'w3_search', arguments: { query: 'x' } } },
    { id: 2, method: 'tools/call', params: { name: 'pet_remind', arguments: { title: '喝水' } } },
  ], merged.env);
  assert.match(got.get(1).result.content[0].text, /检索词：x/);
  assert.equal(JSON.parse(got.get(2).result.content[0].text).delivery, 'desktop-only');
  const w3 = seen.find(s => s.body.name === 'w3_search'), pet = seen.find(s => s.body.name === 'pet_remind_create');
  assert.equal(w3.auth, 'Bearer w3pass');
  assert.equal(pet.auth, 'Bearer tok');
  assert.equal(pet.session, 'code-9');
});

// ---------- 返工#5 恢复已有 Claude 原生会话：沿用 Hub 记下的档位，没记录才按 none ----------
test('resume without a profile reuses the profile Hub recorded for that native session; no record → null (falls back to none)', () => {
  const { recordedResumeMcpProfile } = require('../core/session-manager')._private;
  const files = {
    h1: { hubId: 'h1', ccSessionId: 'cc-full', mcpProfile: 'full' },
    h2: { hubId: 'h2', ccSessionId: 'cc-old', mcpProfile: null },
    h3: { hubId: 'h3', ccSessionId: 'cc-lean', mcpProfile: 'lean' },
  };
  const store = { loadSessionFile: id => files[id] || null, listSessionFiles: () => Object.keys(files) };
  const live = new Map([['l1', { info: { ccSessionId: 'cc-live', mcpProfile: 'browser' } }]]);
  const pick = (opts, id = '', kind = 'claude-resume') => recordedResumeMcpProfile(kind, opts, id, live, store);
  assert.equal(pick({ resumeCCSessionId: 'cc-full' }), 'full', '历史弹窗 / 昨日之我恢复：沿用记下的 full');
  assert.equal(pick({ resumeCCSessionId: 'cc-lean' }, 'h3'), 'lean', '同一个 Hub 会话');
  assert.equal(pick({ resumeCCSessionId: 'cc-live' }), 'browser', '开着的会话');
  assert.equal(pick({ resumeCCSessionId: 'cc-old' }), null, '记录里没有档位 → 按 none');
  assert.equal(pick({ resumeCCSessionId: 'cc-unknown' }), null, '外部原生会话没有 Hub 记录 → 按 none');
  assert.equal(pick({}), null, '新建（没有恢复编号）不查记录');
  assert.equal(pick({ resumeCCSessionId: 'cc-full', mcpProfile: 'none' }), null, '调用方传了档位就用调用方的');
  assert.equal(pick({ resumeCCSessionId: 'cc-full', meetingId: 'm' }), null, '群聊成员走自己的 full 口径');
  assert.equal(pick({ resumeCCSessionId: 'cc-full' }, '', 'codex-resume'), null, '只管 Claude');
});

// ---------- 返工#6 DSH 分支去旧服务名；合并脚本落盘撞占用时退避重试、清临时文件、失败写日志 ----------
test('DSH (ACP): stale per-tool server names already in the session are replaced by hub_tools, not doubled', t => {
  const { SessionManager } = require('../core/session-manager');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-acp-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; fs.rmSync(dir, { recursive: true, force: true }); });
  const holder = { extraMcpProvider: () => ({ mcp: [{ ...entry('w3_reader'), acp: true }, { ...entry('onebox_doc'), acp: true }] }) };
  const old = [{ name: 'w3_reader', command: 'x', args: [], env: [] }, { name: 'onebox_doc', command: 'x', args: [], env: [] }, { name: 'mine', command: 'x', args: [], env: [] }];
  const dsh = SessionManager.prototype._withExtraMcp.call(holder, 'deepseek-acp', { id: 'd1', extraAcpMcpServers: old });
  assert.deepEqual(dsh.extraAcpMcpServers.map(s => s.name), ['mine', 'hub_tools']);
});

function fakeFs({ failCodes = [], existing = false } = {}) {
  const files = new Map(), log = { renames: 0, removed: [] };
  if (existing) files.set('OLD', Buffer.from('old'));
  return { log, files, fs: {
    readFileSync: p => { if (p === RUNNER_SOURCE) return Buffer.from('runner'); const hit = [...files.keys()].find(k => p.endsWith('hub-tools-mcp.js') && k === 'OLD'); if (hit) return files.get('OLD'); throw Object.assign(new Error('no'), { code: 'ENOENT' }); },
    mkdirSync: () => {},
    writeFileSync: (p, b) => { files.set(p, b); },
    renameSync: (from) => { log.renames += 1; const code = failCodes.shift(); if (code) throw Object.assign(new Error(code), { code }); files.delete(from); files.set('FINAL', Buffer.from('runner')); },
    rmSync: p => { log.removed.push(p); files.delete(p); },
    existsSync: () => existing,
  } };
}

test('materializeRunner: EBUSY/EPERM retried, temp files always cleaned, persistent failure logged (old copy kept, never silent)', () => {
  const warns = [];
  const logger = { warn: m => warns.push(m) };
  const ok = fakeFs({ failCodes: ['EBUSY', 'EPERM'] });
  assert.equal(path.basename(materializeRunner('D:/x', { fsModule: ok.fs, logger, delayMs: 1 })), 'hub-tools-mcp.js');
  assert.equal(ok.log.renames, 3, '两次占用后第三次成功');
  assert.equal([...ok.files.keys()].filter(k => String(k).endsWith('.tmp')).length, 0, '临时文件都清掉了');
  assert.equal(warns.length, 0);
  const bad = fakeFs({ failCodes: ['EPERM', 'EPERM', 'EPERM', 'EPERM', 'EPERM', 'EPERM'], existing: true });
  assert.equal(path.basename(materializeRunner('D:/x', { fsModule: bad.fs, logger, delayMs: 1 })), 'hub-tools-mcp.js', '旧副本还在就先用它');
  assert.equal(bad.log.renames, 5, '最多试 5 次');
  assert.equal([...bad.files.keys()].filter(k => String(k).endsWith('.tmp')).length, 0);
  assert.match(warns.join('\n'), /没能写到数据目录（EPERM）：先用已有的旧副本/);
  const none = fakeFs({ failCodes: ['ENOSPC'] });
  assert.equal(materializeRunner('D:/x', { fsModule: none.fs, logger, delayMs: 1 }), RUNNER_SOURCE);
  assert.equal(none.log.renames, 1, '不是占用类错误不重试');
  assert.match(warns.at(-1), /退回包内路径/);
});

// ---------- 返工#7 原生（结构化）Claude 启动的档位兜底：none / 群聊 full / 显式保留 / 旧 DeepSeek 仍 lean ----------
test('createNativeClaudeDriver fallback: no profile → strict (none); group member and explicit full not strict; legacy DeepSeek keeps lean', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-native-'));
  const prev = { data: process.env.CLAUDE_HUB_DATA_DIR, fixture: process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE };
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  // 协议替身：构建驱动时不去找本机真实的 Claude Code，也不启动任何进程。
  process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE = path.join(__dirname, 'fixtures', 'claude-stream.js');
  t.after(() => {
    if (prev.data === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev.data;
    if (prev.fixture === undefined) delete process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE; else process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE = prev.fixture;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { createNativeClaudeDriver } = require('../core/session-manager')._private;
  const env = { CLAUDE_CONFIG_DIR: dir };
  const args = (opts, legacy = false) => createNativeClaudeDriver('s-' + Math.random().toString(16).slice(2), 'claude',
    { model: 'opus', effort: 'low', resumeCCSessionId: require('node:crypto').randomUUID(), ...opts }, dir, env, legacy).options.launchArgs;
  assert.ok(args({}).includes('--strict-mcp-config'), '没传档位 → none');
  assert.ok(!args({ meetingId: 'm1' }).includes('--strict-mcp-config'), '群聊成员 → full');
  assert.ok(!args({ mcpProfile: 'full' }).includes('--strict-mcp-config'), '显式 full 照旧');
  const lean = args({}, true);
  assert.ok(lean.includes('--strict-mcp-config'), '旧 DeepSeek 仍按 lean（strict）');
});

// ---------- 包2 第二版：默认不挂（用户勾选）+ 命令行按需调用 ----------
const selection = require('../core/hub-tools-mcp/selection');
const ALL_ON = { w3: true, w3Center: true, onebox: true, mail: true, pet: true, home: true };

test('opt-in default: everything usable (incl. xGate/SPES5 OneBox) but nothing ticked → 0 extra MCP, 0 child processes, 0 timers, on-demand list recorded', async t => {
  const { SessionManager } = require('../core/session-manager');
  const f = await chainFixture(t, ALL_ON);
  for (const kind of ['claude', 'codeagent', 'codex', 'deepseek-acp']) {
    const { result, counts } = countSideEffects(() => SessionManager.prototype._withExtraMcp.call(f.holder, kind, { id: 'd-' + kind, hubTools: [] }));
    assert.equal(result.mcpConfigFile, undefined, kind);
    assert.equal(result.codexPinnedMcpEntries, undefined, kind);
    assert.equal(result.extraAcpMcpServers, undefined, kind);
    assert.deepEqual(counts, { children: 0, timers: 0 }, kind);
    assert.ok(result.hubToolsOnDemand.includes('w3') && result.hubToolsOnDemand.includes('onebox'), kind);
  }
  // 只有 xGate 电脑上的 OneBox 能用：同样不挂。
  const xgate = await chainFixture(t, { onebox: true });
  const r = SessionManager.prototype._withExtraMcp.call(xgate.holder, 'codeagent', { id: 'x', hubTools: [] });
  assert.equal(r.mcpConfigFile, undefined);
  assert.deepEqual(r.hubToolsOnDemand, ['onebox']);
  assert.equal(fs.existsSync(path.join(f.dir, 'extra-mcp')), false, '一个都没勾就不写任何配置');
});

test('opt-in ticked: w3 + mail → exactly one hub_tools process whose real tools/list has only those tools; the rest stay on demand', async t => {
  const { SessionManager } = require('../core/session-manager');
  const f = await chainFixture(t, ALL_ON);
  const r = SessionManager.prototype._withExtraMcp.call(f.holder, 'codeagent', { id: 'picked', hubTools: ['w3', 'mail'] });
  const servers = JSON.parse(fs.readFileSync(r.mcpConfigFile, 'utf8')).mcpServers;
  assert.deepEqual(Object.keys(servers), ['hub_tools']);
  assert.deepEqual((await listTools(servers.hub_tools.args, servers.hub_tools.env)).tools.sort(), [...TOOLS.w3_reader, ...TOOLS.outlook_mail].sort());
  assert.ok(!r.hubToolsOnDemand.includes('w3') && !r.hubToolsOnDemand.includes('mail') && r.hubToolsOnDemand.includes('onebox'));
  // 勾了但这台电脑用不了（没登录 w3）：照旧不挂，不硬起进程。
  const off = await chainFixture(t);
  assert.equal(SessionManager.prototype._withExtraMcp.call(off.holder, 'claude', { id: 'off', hubTools: ['w3'] }).mcpConfigFile, undefined);
});

test('selection: explicit pick > recorded on resume > remembered > none; old records without the field keep the pre-change behaviour', () => {
  assert.deepEqual(selection.resolve({}), [], '程序化新建默认都不挂');
  assert.deepEqual(selection.resolve({ remembered: ['mail', 'w3', 'bogus'] }), ['w3', 'mail']);
  assert.deepEqual(selection.resolve({ explicit: [], remembered: ['w3'] }), [], '新建面板显式全不勾');
  assert.deepEqual(selection.resolve({ recorded: ['onebox'], remembered: ['w3'] }), ['onebox'], '恢复沿用原会话');
  assert.deepEqual(selection.resolve({ recorded: 'legacy', remembered: [] }), selection.KEYS.slice(), '改前建的老会话照条件全挂');
  assert.ok(!selection.exempt({}));
  assert.deepEqual(selection.filterEntries([{ name: 'w3_reader' }, { name: 'local_docs' }], []).kept.map(e => e.name), ['local_docs'], '别的 MCP 不受影响');
});

test('recordedHubTools: live session → its pick; saved record without the field → legacy; brand-new id → null; Claude resume matches ccSessionId', () => {
  const { _private: { recordedHubTools } } = require('../core/session-manager');
  const files = { old: { info: { ccSessionId: 'cc-old' } }, picked: { info: { hubTools: ['mail'], ccSessionId: 'cc-p' } } };
  const store = { loadSessionFile: id => files[id] || null, listSessionFiles: () => Object.keys(files) };
  const live = new Map([['live1', { info: { hubTools: ['w3'] } }]]);
  assert.deepEqual(recordedHubTools('codeagent', {}, 'live1', live, store), ['w3']);
  assert.equal(recordedHubTools('codeagent', {}, 'old', live, store), 'legacy');
  assert.deepEqual(recordedHubTools('codeagent', {}, 'picked', live, store), ['mail']);
  assert.equal(recordedHubTools('codeagent', {}, 'fresh-uuid', live, store), null);
  assert.deepEqual(recordedHubTools('claude', { resumeCCSessionId: 'cc-p' }, 'new-id', live, store), ['mail']);
  assert.equal(recordedHubTools('claude', { resumeCCSessionId: 'cc-old' }, 'new-id', live, store), 'legacy');
});

test('remembered pick: saved to the data dir, normalised, read back; bad file → none', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-pick-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(selection.loadPick(dir), []);
  assert.deepEqual(selection.savePick(dir, ['pet', 'w3', 'w3', 'x']), ['w3', 'pet']);
  assert.deepEqual(selection.loadPick(dir), ['w3', 'pet']);
  fs.writeFileSync(path.join(dir, selection.PICK_FILE), '{bad');
  assert.deepEqual(selection.loadPick(dir), []);
});

test('system prompt: unticked tools leave one line with the command-line usage; nothing dropped → no line', () => {
  const { SessionManager } = require('../core/session-manager');
  let seen = null;
  const holder = { memoryService: { hubRules: { injection: () => null, isSystemPromptFile: () => true,
    systemPromptFile: (rules, { extra }) => { seen = extra; return path.join(os.tmpdir(), 'rules-0123456789abcdef.md'); } } } };
  const r = SessionManager.prototype.hubRulesSystemPrompt.call(holder, { hubToolsOnDemand: ['w3', 'onebox', 'mail'] }, undefined, 'codeagent');
  assert.ok(r && seen);
  for (const cmd of ['hub w3 read <链接>', 'hub onebox read <链接>', 'hub mail search']) assert.ok(seen.text.includes(cmd), cmd);
  seen = null;
  SessionManager.prototype.hubRulesSystemPrompt.call(holder, {}, undefined, 'codeagent');
  assert.ok(!String(seen?.text || '').includes('Hub 小工具按需调用'), '都挂了或没有可用的：不加这一行');
  assert.equal(SessionManager.teamGuideOpts({ kind: 'codeagent', hubToolsOnDemand: ['w3'] }).hubToolsOnDemand[0], 'w3', '原地重拉沿用这一行');
});

test('DSH and native Codex sessions: the line asks the user to tick instead of giving hub commands; Claude/CodeAgent still get them', () => {
  const { SessionManager } = require('../core/session-manager');
  const selection = require('../core/hub-tools-mcp/selection');
  const dropped = ['w3', 'onebox', 'mail'];
  const noCli = [{ kind: 'deepseek-acp' }, { kind: 'deepseek-acp-resume' }, { kind: 'codex', runtimeBackend: 'codex-app-server' }, { kind: 'codex-resume', nativeCodex: true }];
  for (const session of noCli) {
    const rule = selection.onDemandRule(dropped, session);
    assert.ok(!/`hub /.test(rule.text) && !rule.text.includes('hub w3'), JSON.stringify(session));
    assert.ok(rule.text.includes('MCP 工具') && rule.text.includes('勾选'), JSON.stringify(session));
  }
  for (const session of [{ kind: 'claude' }, { kind: 'codeagent' }, { kind: 'claude-resume' }, { kind: 'codex', runtimeBackend: null }]) {
    assert.ok(selection.onDemandRule(dropped, session).text.includes('hub w3 read <链接>'), JSON.stringify(session));
  }
  // 经系统提示与原地重拉的口径一致。
  let seen = null;
  const holder = { memoryService: { hubRules: { injection: () => null, isSystemPromptFile: () => true,
    systemPromptFile: (rules, { extra }) => { seen = extra; return path.join(os.tmpdir(), 'rules-0123456789abcdef.md'); } } } };
  SessionManager.prototype.hubRulesSystemPrompt.call(holder, { hubToolsOnDemand: dropped }, undefined, 'deepseek-acp');
  assert.ok(seen && !seen.text.includes('hub w3'));
  SessionManager.prototype.hubRulesSystemPrompt.call(holder, SessionManager.teamGuideOpts({ kind: 'codex', runtimeBackend: 'codex-app-server', hubToolsOnDemand: dropped }));
  assert.ok(seen && !seen.text.includes('hub w3'));
  SessionManager.prototype.hubRulesSystemPrompt.call(holder, SessionManager.teamGuideOpts({ kind: 'claude', hubToolsOnDemand: dropped }));
  assert.ok(seen.text.includes('hub w3 read <链接>'));
  assert.ok(!/Codex、DSH 会话也能用/.test(fs.readFileSync(path.join(ROOT, 'scripts', 'hub.js'), 'utf8')), 'CLI 帮助不再说 DSH 也能用');
});

test('catalog: lists only what this Hub has, greys out unusable ones with a reason, marks remembered picks', () => {
  const { catalog } = require('../core/hub-tools-mcp/on-demand');
  const probes = { w3: { exists: () => true, available: () => false, reason: '还没登录 w3' }, onebox: { exists: () => false, available: () => true },
    mail: { exists: () => true, available: () => true }, pet: { exists: () => { throw new Error('x'); }, available: () => true } };
  const c = catalog(probes, ['mail', 'onebox']);
  assert.deepEqual(c.items.map(i => [i.key, i.available, i.on]), [['w3', false, false], ['mail', true, true]]);
  assert.equal(c.items[0].reason, '还没登录 w3');
  assert.deepEqual(c.picked, ['mail']);
});

test('hub w3/onebox/mail/pet: CLI request shape, server routes to the same tool entry, callers limited like the MCP', async () => {
  const hub = require('../scripts/hub.js');
  assert.deepEqual(hub.buildRequest(['w3', 'read', 'https://w3.example/x', '--max-chars', '3000']).args, { tool: 'w3_read_page', arguments: { url: 'https://w3.example/x', max_chars: 3000 } });
  assert.deepEqual(hub.buildRequest(['mail', 'read', 'a,b']).args.arguments, { ids: ['a', 'b'] });
  assert.equal(hub.buildRequest(['onebox', 'list', '--query', '周报']).args.tool, 'onebox_space_list');
  assert.throws(() => hub.buildRequest(['w3', 'read']), /用法/);
  const { createToolInvoker } = require('../core/hub-tools-mcp/on-demand');
  const calls = [];
  const invoke = createToolInvoker({ w3: () => ({ invoke: async r => { calls.push(r); return { ok: true, text: 'page' }; } }), onebox: () => null });
  assert.deepEqual(await invoke('s1', 'w3_read_page', { url: 'u' }), { ok: true, text: 'page' });
  assert.deepEqual(calls[0], { name: 'w3_read_page', arguments: { url: 'u' }, callerSessionId: 's1' });
  await assert.rejects(invoke('s1', 'onebox_read', {}), /没有 OneBox/);
  await assert.rejects(invoke('s1', 'onebox_sheet_write', {}), /不认识/);
  for (const name of ['toString', 'constructor', '__proto__']) await assert.rejects(invoke('s1', name, {}), /不认识/, '原型链上的名字不算工具');
  const { createHubCliService } = require('../core/hub-cli/service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-cli-'));
  const sessions = { c: { id: 'c', kind: 'claude' }, v: { id: 'v', kind: 'codeagent', purpose: 'teammate-visitor' }, p: { id: 'p', kind: 'powershell' } };
  const svc = createHubCliService({ dataDir: dir, getConfig: () => ({}), logger: { warn() {}, log() {} }, deps: { getSession: id => sessions[id], hubTool: (sid, tool, args) => ({ sid, tool, args }) } });
  try {
    assert.deepEqual(await svc.invoke('c', 'hub-tool', { tool: 'w3_search', arguments: { query: 'q' } }), { sid: 'c', tool: 'w3_search', args: { query: 'q' } }, 'Claude 普通会话也能用');
    await assert.rejects(svc.invoke('v', 'hub-tool', { tool: 'w3_search' }), /来访/);
    await assert.rejects(svc.invoke('p', 'hub-tool', { tool: 'w3_search' }), /AI 会话/);
    await assert.rejects(svc.invoke('nobody', 'hub-tool', { tool: 'w3_search' }), /不是本 Hub/);
  } finally { svc.stop?.(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub-tool callers match the original MCP whitelist: any purpose, visitor access, remote CodeAgent, group chat, unattended, closed/dormant all refused', async () => {
  const { createHubCliService } = require('../core/hub-cli/service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-cli-deny-'));
  const refused = {
    crew: [{ kind: 'codeagent', purpose: 'community-crew-task' }, /专用会话/],
    scene: [{ kind: 'claude', purpose: 'scene-tech' }, /专用会话/],
    remote: [{ kind: 'codeagent', codeagentRemote: { host: 'h', dir: '/w' } }, /远程/],
    visitorAccess: [{ kind: 'claude', visitorAccess: 'read' }, /来访/],
    assistant: [{ kind: 'codeagent', purpose: 'company-assistant' }, /助理|专用会话/],
    meeting: [{ kind: 'claude', meetingId: 'm1' }, /群聊/],
    autonomous: [{ kind: 'claude', autonomous: true }, /无人值守/],
    avatar: [{ kind: 'codeagent', purpose: 'avatar-agent', hiddenFromSidebar: true }, /无人值守|专用会话/],
    closed: [{ kind: 'claude', status: 'closed' }, /关闭或休眠/],
    dormant: [{ kind: 'codeagent', status: 'dormant' }, /关闭或休眠/],
    suspending: [{ kind: 'claude', status: 'suspending' }, /关闭或休眠/],
  };
  const sessions = { ok: { id: 'ok', kind: 'codeagent', status: 'idle' }, dsh: { id: 'dsh', kind: 'deepseek-acp', status: 'running' } };
  for (const [id, [s]] of Object.entries(refused)) sessions[id] = { id, ...s };
  const svc = createHubCliService({ dataDir: dir, getConfig: () => ({}), logger: { warn() {}, log() {} }, deps: { getSession: id => sessions[id], hubTool: (sid, tool) => ({ sid, tool }) } });
  try {
    assert.deepEqual(await svc.invoke('ok', 'hub-tool', { tool: 'w3_search' }), { sid: 'ok', tool: 'w3_search' }, '开着的普通会话照常');
    assert.deepEqual(await svc.invoke('dsh', 'hub-tool', { tool: 'onebox_read' }), { sid: 'dsh', tool: 'onebox_read' });
    for (const [id, [, msg]] of Object.entries(refused)) {
      for (const tool of ['w3_search', 'onebox_read', 'outlook_mail_search', 'pet_remind_create']) await assert.rejects(svc.invoke(id, 'hub-tool', { tool }), msg, `${id} ${tool}`);
    }
  } finally { svc.stop?.(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub pet remind: refused with a plain reason while the desktop pet is off, even for an ordinary CodeAgent session', async () => {
  const { HubTools } = require('../core/company-assistant/hub-tools');
  const { createToolInvoker } = require('../core/hub-tools-mcp/on-demand');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-pet-off-'));
  let added = 0;
  const make = pet => {
    const tools = new HubTools({ dir, sessionPlan: () => null, state: () => ({}), petReminders: { execute: async () => { added += 1; return { ok: true }; } }, changed() {} },
      { isPetMcpEnabled: () => pet, getSession: id => ({ id, kind: 'codeagent', title: 't' }) });
    return createToolInvoker({ assistantTools: () => tools, petEnabled: () => pet });
  };
  try {
    await assert.rejects(make(false)('s1', 'pet_remind_create', { title: '喝水' }), /桌宠没开/);
    assert.equal(added, 0, '桌宠关着时一条提醒也不建');
    assert.deepEqual(await make(true)('s1', 'pet_remind_create', { title: '喝水' }), { ok: true }, '桌宠开着照常建');
    assert.equal(added, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('real process: `hub w3 read` with no MCP mounted calls the Hub once, prints the JSON result and exits (no process left behind)', async t => {
  const http = require('node:http');
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', c => { body += c; });
    req.on('end', () => { seen.push({ url: req.url, body: JSON.parse(body) }); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, result: { ok: true, title: 'w3 页面', text: '正文' } })); });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const env = { ...process.env, CLAUDE_HUB_PORT: String(server.address().port), CLAUDE_HUB_TOKEN: 'tk', CLAUDE_HUB_SESSION_ID: 'sess-1', CLAUDE_HUB_TEAM_TOKEN: 'tt' };
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'hub.js'), 'w3', 'read', 'https://w3.example/page'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
  const code = await new Promise((resolve, reject) => { const timer = setTimeout(() => { child.kill(); reject(new Error('命令没有自己退出')); }, 15000); child.on('close', c => { clearTimeout(timer); resolve(c); }); });
  assert.equal(code, 0, err);
  assert.equal(child.exitCode, 0);
  assert.equal(JSON.parse(out).title, 'w3 页面');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/api/hub');
  assert.deepEqual([seen[0].body.action, seen[0].body.args.tool, seen[0].body.sessionId], ['hub-tool', 'w3_read_page', 'sess-1']);
});
