'use strict';
// 启动中心 F1 · harness 参数矩阵（2026-12-09 测试线 m2）。
// 启动中心只负责把所选配置交给主进程（WorkspaceController.tuningOpts → create-session）；真正变成命令行参数 / 环境变量的
// 是下面这些纯函数。这里按「harness × 运行方式 × 权限档 × MCP 档」逐格断言最终参数，并断言不支持的组合是「置灰 / 不传 / 落回默认」，
// 不会静默传错。F1 自己的文案表也在这里核对：每个能选的档都有中文名，不出现英文原值。
// 不方便纯测的（各 CLI 的线路、密钥、安装定位）由 tests/e2e-launch-f1-harness-cdp.js 与绿区真机实测覆盖。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const modes = require('../core/permission-modes');
const mcp = require('../core/claude-mcp-profile');
const runMode = require('../core/codeagent-run-mode');
const card = require('../core/card-run-mode');
const families = require('../core/acp-cli-families');
const kimi = require('../core/kimi-acp-profile');
const qwen = require('../core/qwen-acp-profile');
const opencode = require('../core/opencode-cli-profile');
const pi = require('../core/pi-cli-profile');
const hermes = require('../core/hermes-cli-profile');
const f1 = require('../renderer/launch-f1');

const ALL_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];
const MCP_PROFILES = ['none', 'lean', 'browser', 'wireless', 'full'];
// 启动中心左栏的每种 harness（DSH 在左栏叫 deepseek，建会话时是 deepseek-acp）。
const HARNESS = {
  claude: { kind: 'claude', modes: ['bypassPermissions', 'acceptEdits', 'default', 'plan'] },
  codex: { kind: 'codex', modes: ['bypassPermissions', 'default'] },
  codeagent: { kind: 'codeagent', modes: ['bypassPermissions', 'acceptEdits', 'default', 'plan', 'auto'] },
  dsh: { kind: 'deepseek-acp', modes: ['bypassPermissions', 'acceptEdits', 'default'] },
  kimi: { kind: 'kimi', modes: ['bypassPermissions', 'acceptEdits', 'default', 'plan'] },
  qwen: { kind: 'qwen', modes: ['bypassPermissions', 'acceptEdits', 'default', 'plan'] },
  opencode: { kind: 'opencode', modes: ['bypassPermissions', 'acceptEdits', 'default', 'plan'] },
  pi: { kind: 'pi', modes: ['bypassPermissions', 'acceptEdits', 'default', 'plan'] },
  hermes: { kind: 'hermes', modes: ['bypassPermissions', 'acceptEdits', 'default'] },
  powershell: { kind: 'powershell', modes: ['bypassPermissions'] },
};

function loadSessionManager() {
  const load = Module._load;
  Module._load = function patched(id, ...args) {
    if (id === 'node-pty') return { spawn() { throw new Error('F1 矩阵单测不起真实 CLI'); } };
    return load.call(this, id, ...args);
  };
  try { return require('../core/session-manager'); } finally { Module._load = load; }
}
function tempDataDir(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const before = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = root;
  t.after(() => {
    if (before === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = before;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

// ---------- 1. 权限档：每个 harness 五档全列，支持的可选、不支持的置灰并有原因 ----------
for (const [name, h] of Object.entries(HARNESS)) {
  test(`权限矩阵 · ${name}：支持 ${h.modes.join('/')}，其余置灰且写明原因`, () => {
    assert.deepEqual([...modes.modesFor(h.kind)].sort(), [...h.modes].sort(), `${name} 支持的档变了：先同步 F1 与本矩阵`);
    const options = modes.optionsFor(h.kind);
    assert.deepEqual(options.map(o => o.id), modes.ORDER, `${name}：下拉五档全列、保守在前`);
    for (const option of options) {
      const want = h.modes.includes(option.id);
      assert.equal(option.supported, want, `${name}/${option.id} supported`);
      if (!want) {
        assert.match(option.label, /不支持/, `${name}/${option.id} 置灰标签`);
        assert.ok(modes.unsupportedReason(h.kind, option.id).length > 4, `${name}/${option.id} 置灰要写原因`);
        assert.equal(modes.normalize(h.kind, option.id), null, `${name}/${option.id} 主进程不认（落回默认），不会把不支持的档拼进命令行`);
      } else if (modes.supportsSwitch(h.kind)) {
        assert.equal(modes.normalize(h.kind, option.id), option.id, `${name}/${option.id} 原样通过`);
      }
    }
    // 新用户默认取最保守的可用档（PowerShell 只有完全放行）。
    assert.ok(h.modes.includes(modes.launchDefault(h.kind)), `${name} 默认档在支持表里`);
    if (h.modes.includes('default')) assert.equal(modes.launchDefault(h.kind), 'default', `${name} 新用户默认「编辑前确认」`);
    // 注入式取值一律不认。
    for (const evil of ['default; rm -rf /', '--yolo', '__proto__', 'Plan', '']) assert.equal(modes.normalize(h.kind, evil), null, `${name} 不认 ${JSON.stringify(evil)}`);
  });
}

// ---------- 2. 权限档 → 每个 harness 的最终 CLI 参数 / 会话模式 ----------
test('权限→参数 · Claude Code：每档 --permission-mode 原样；不支持的 auto 落回完全放行（不让建会话失败）', t => {
  const { _private } = loadSessionManager();
  const root = tempDataDir(t, 'f1-mx-claude-');
  t.mock.method(require('../core/codeagent-capabilities'), 'readHelp', () => '');
  const env = { USERPROFILE: root, HOME: root };
  const cmd = extra => _private.buildClaudePtyLaunch('f1', 'claude', { model: 'claude-opus-4-8', effort: 'high', fastMode: false, mcpProfile: 'none', ...extra }, root, env, {}).cmd;
  for (const mode of HARNESS.claude.modes) assert.match(cmd({ permissionMode: mode }), new RegExp(`--permission-mode ${mode}(\\s|$)`), mode);
  assert.match(cmd({ permissionMode: 'auto' }), /--permission-mode bypassPermissions\b/);
  assert.equal(_private.claudePermissionModeArg({ permissionMode: 'auto' }), '', 'claudePermissionModeArg 自身不认 auto');
  assert.equal(_private.claudePermissionModeArg({ permissionMode: 'plan' }), ' --permission-mode plan');
});

test('权限→参数 · Codex：编辑前确认 = on-request + 只读沙箱、无旁路参数；完全放行 = 旁路参数；不支持的档按完全放行', () => {
  const { _private } = loadSessionManager();
  const arg = mode => _private.buildCodexReasoningConfigArg('high', mode);
  assert.match(arg('default'), /approval_policy="on-request"/);
  assert.match(arg('default'), /sandbox_mode="read-only"/);
  assert.equal(modes.codexPermissionArgs('default').flag, '');
  assert.match(arg('bypassPermissions'), /approval_policy="never"/);
  assert.match(arg('bypassPermissions'), /sandbox_mode="danger-full-access"/);
  assert.match(modes.codexPermissionArgs('bypassPermissions').flag, /--dangerously-bypass-approvals-and-sandbox/);
  // acceptEdits / plan / auto 在 Codex 上置灰；万一传进来，normalize 先挡成 null，命令行按完全放行（与主进程缺省一致）。
  for (const mode of ['acceptEdits', 'plan', 'auto']) assert.equal(modes.normalize('codex', mode), null, mode);
});

test('权限→参数 · CodeAgent：五档含 auto 原样带上；非法值落回完全放行', t => {
  const { _private } = loadSessionManager();
  const tmp = tempDataDir(t, 'f1-mx-codeagent-');
  const configDir = path.join(tmp, 'cac');
  fs.mkdirSync(path.join(configDir, 'projects'), { recursive: true });
  const config = { command: 'codeagent-probe-not-installed', configDir, configDirEnv: 'CODEAGENT3_CONFIG_DIR', stateFile: '.cac.json' };
  t.mock.method(require('../core/codeagent-capabilities'), 'readHelp', () => '');
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  const launch = opts => _private.buildCodeAgentPtyLaunch('f1-ca', 'codeagent', opts, tmp, { USERPROFILE: tmp, HOME: tmp }, config);
  for (const mode of HARNESS.codeagent.modes) assert.match(launch({ permissionMode: mode }).cmd, new RegExp(`--permission-mode ${mode}\\b`), mode);
  assert.match(launch({ permissionMode: 'dontAsk' }).cmd, /--permission-mode bypassPermissions\b/);
  assert.match(launch({}).cmd, /--disable-update/);
});

test('权限→参数 · DSH：每档沙箱 + 审批；完全放行单档、保守档的 Shift+Tab 轮换表不含完全放行', () => {
  const want = { bypassPermissions: ['danger-full-access', 'bypass'], acceptEdits: ['workspace-write', 'ask'], default: ['read-only', 'ask'] };
  for (const [mode, [sandbox, policy]] of Object.entries(want)) {
    const p = modes.dshPermission(mode);
    assert.deepEqual([p.mode, p.sandbox, p.policy], [mode, sandbox, policy], mode);
    if (mode !== 'bypassPermissions') assert.ok(!p.modes.some(m => m.sandbox === 'danger-full-access'), `${mode} 轮换表不含完全放行`);
  }
  assert.equal(modes.dshPermission('bypassPermissions').modes.length, 1);
  for (const mode of ['plan', 'auto', 'evil']) assert.equal(modes.dshPermission(mode).mode, 'bypassPermissions', `${mode} 不支持 → 主进程缺省`);
});

test('权限→参数 · Kimi：终端参数（2.x）与卡片代答方式', () => {
  const term = { bypassPermissions: '--auto', acceptEdits: '--yolo', default: '', plan: '--plan' };
  for (const [mode, flag] of Object.entries(term)) {
    const p = kimi.permissionFor(mode);
    assert.deepEqual([p.mode, p.terminalFlag], [mode, flag], mode);
    assert.equal(p.policy, mode === 'bypassPermissions' ? 'bypass' : 'ask');
    assert.ok(kimi.CARD_MODES[mode], `${mode} 卡片有对应`);
  }
  assert.equal(kimi.CARD_MODES.plan.agentMode, 'plan');
  assert.equal(kimi.permissionFor('auto').mode, 'bypassPermissions', 'auto 不支持 → 缺省');
});

test('权限→参数 · Qwen：终端 approval-mode 四档；卡片按档代答', () => {
  const term = { bypassPermissions: 'yolo', acceptEdits: 'auto-edit', default: 'default', plan: 'plan' };
  for (const [mode, value] of Object.entries(term)) {
    assert.deepEqual(qwen.permissionFor(mode), { mode, terminalMode: value }, mode);
    assert.ok(qwen.CARD_MODES[mode], `${mode} 卡片有对应`);
  }
  assert.equal(qwen.permissionFor('auto').mode, 'bypassPermissions');
});

test('权限→参数 · opencode：permission 配置四档（plan 用 plan 智能体、禁止改文件）', () => {
  assert.deepEqual(opencode.permissionConfig('bypassPermissions'), { permission: 'allow' });
  assert.equal(opencode.permissionConfig('plan').default_agent, 'plan');
  const s = mode => JSON.stringify(opencode.permissionConfig(mode));
  assert.match(s('plan'), /"deny"/);
  assert.match(s('acceptEdits'), /"allow"/);
  assert.match(s('default'), /"ask"/);
  assert.notEqual(s('default'), s('acceptEdits'));
  assert.deepEqual(opencode.permissionConfig('auto'), { permission: 'allow' }, '不支持的 auto 按完全放行（启动中心已置灰）');
});

test('权限→参数 · pi：Hub 权限关卡按档；自动运行一律完全放行', () => {
  for (const mode of HARNESS.pi.modes) assert.equal(pi.piPermissionMode({ permissionMode: mode }), mode, mode);
  assert.equal(pi.piPermissionMode({ permissionMode: 'auto' }), 'bypassPermissions');
  assert.equal(pi.piPermissionMode({ permissionMode: 'plan', autonomous: true }), 'bypassPermissions');
});

test('权限→参数 · Hermes：会话模式三档，plan 不支持落回完全放行', () => {
  const want = { bypassPermissions: 'dont_ask', acceptEdits: 'accept_edits', default: 'default' };
  for (const [mode, id] of Object.entries(want)) assert.equal(hermes.permissionFor(mode).sessionModeId, id, mode);
  assert.equal(hermes.permissionFor('plan').mode, 'bypassPermissions');
});

test('权限→参数 · ACP 卡片族（kimi/qwen/pi/opencode）：四档代答表齐全', () => {
  for (const mode of ['bypassPermissions', 'acceptEdits', 'default', 'plan']) assert.ok(families.permissionPlan(mode).policy, mode);
  assert.equal(families.permissionPlan('plan').agentMode, 'plan');
  assert.equal(families.permissionPlan('auto'), families.PERMISSION_PLAN.bypassPermissions);
});

// ---------- 3. MCP 档 → 参数 ----------
test('MCP 矩阵 · Claude Code：none/lean/browser/wireless 加 --strict-mcp-config 且只留对应工具；full 不加 strict', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-mx-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'); fs.mkdirSync(home);
  const servers = { playwright: { command: 'pw' }, 'wireless-sim': { command: 'ws' }, ppt: { command: 'ppt' }, hubtools: { command: 'h' } };
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: servers }));
  const want = { none: [], lean: ['hubtools'], browser: ['hubtools', 'playwright'], wireless: ['hubtools', 'wireless-sim'], full: [] };
  for (const profile of MCP_PROFILES) {
    const r = mcp.buildClaudeMcpProfileArgs({ mcpProfile: profile, cwd: root, hubDataDir: path.join(root, 'data'), homeDir: home, extraAllowed: ['hubtools'], logger: { warn() {} } });
    assert.equal(r.profile, profile);
    assert.match(r.args, /--mcp-config "/, profile);
    if (profile === 'full') assert.doesNotMatch(r.args, /--strict-mcp-config/, 'full 继承全部');
    else {
      assert.match(r.args, /--strict-mcp-config/, profile);
      const written = JSON.parse(fs.readFileSync(r.configPath, 'utf8')).mcpServers;
      assert.deepEqual(Object.keys(written).filter(k => k !== 'web_roundtable').sort(), want[profile], profile);
    }
  }
  assert.equal(mcp.normalizeClaudeMcpProfile('all; rm'), 'none', '不认的档落回 none，不会全量加载');
});

test('MCP 矩阵 · Claude Code PTY 命令：所选档真正进命令行', t => {
  const { _private } = loadSessionManager();
  const root = tempDataDir(t, 'f1-mx-claudemcp-');
  t.mock.method(require('../core/codeagent-capabilities'), 'readHelp', () => '');
  const env = { USERPROFILE: root, HOME: root };
  const cmd = profile => _private.buildClaudePtyLaunch('f1m', 'claude', { model: 'claude-opus-4-8', effort: 'high', fastMode: false, mcpProfile: profile }, root, env, {}).cmd;
  for (const profile of ['none', 'lean', 'browser', 'wireless']) assert.match(cmd(profile), /--strict-mcp-config/, profile);
  assert.doesNotMatch(cmd('full'), /--strict-mcp-config/);
});

test('MCP 矩阵 · Codex：none 关掉全部、browser 只留浏览器、wireless 只留无线、full 不加覆盖', t => {
  const { _private } = loadSessionManager();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-mx-codexmcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'config.toml'), ['playwright', 'wireless-sim', 'ppt'].map(n => `[mcp_servers.${n}]\ncommand = "x"\n`).join('\n'));
  const off = profile => {
    const args = _private.buildCodexMcpIsolationArgs(dir, { mcpProfile: profile, cwd: dir, allowedNames: [] });
    return ['playwright', 'wireless-sim', 'ppt'].filter(n => args.includes(`mcp_servers.${n}.enabled=false`)).sort();
  };
  assert.deepEqual(off('none'), ['playwright', 'ppt', 'wireless-sim']);
  assert.deepEqual(off('lean'), ['playwright', 'ppt', 'wireless-sim']);
  assert.deepEqual(off('browser'), ['ppt', 'wireless-sim']);
  assert.deepEqual(off('wireless'), ['playwright', 'ppt']);
  assert.equal(_private.buildCodexMcpIsolationArgs(dir, { mcpProfile: 'full', cwd: dir }), '');
  assert.equal(_private.resolveCodexMcpProfile('codex', undefined), 'none', '没传按 none（启动中心默认）');
  assert.equal(_private.resolveCodexMcpProfile('codex', 'evil'), 'none');
});

test('MCP 矩阵 · 只有 Claude Code / Codex / DeepSeek 系列在启动中心露出 MCP 档；其余 harness 不传 mcpProfile', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8');
  const m = src.match(/const MCP_KINDS = new Set\(\[([^\]]*)\]\)/);
  assert.ok(m, '找不到 MCP_KINDS');
  const kinds = m[1].split(',').map(s => s.trim().replace(/['"]/g, '')).filter(Boolean).sort();
  assert.deepEqual(kinds, ['claude', 'codex', 'deepseek', 'deepseek-claude']);
  // buildSessionTuningOpts 只在 showMcp（= MCP_KINDS）时写 mcpProfile。
  assert.match(src, /if \(tuning\.showMcp\) opts\.mcpProfile = tuning\.mcpProfile;/);
  assert.match(src, /showMcp: MCP_KINDS\.has\(kind\)/);
});

// ---------- 4. 运行方式 ----------
test('运行方式矩阵 · CodeAgent：终端=PTY、卡片=serve、远程只认 CodeAgent 且必须检查通过', () => {
  assert.equal(runMode.usesServeRuntime('codeagent', { codeagentRunMode: 'pty' }), false);
  assert.equal(runMode.usesServeRuntime('codeagent', { codeagentRunMode: 'serve' }), true);
  const good = { target: 'me@h', dir: '~/p' };
  assert.equal(runMode.remoteAllowed('codeagent', { codeagentRemote: good }), true);
  assert.equal(runMode.usesServeRuntime('codeagent', { codeagentRemote: good, codeagentRunMode: 'serve' }), true);
  for (const kind of ['claude', 'codex', 'deepseek-acp', 'kimi', 'qwen', 'opencode', 'pi', 'hermes', 'powershell']) {
    assert.equal(runMode.remoteAllowed(kind, { codeagentRemote: good }), false, `${kind} 不走远程`);
    assert.equal(runMode.resolveRemote(kind, { codeagentRemote: good, codeagentRemoteRequired: true }).remote, null, `${kind} 远程设置被去掉`);
    assert.equal(runMode.usesServeRuntime(kind, { codeagentRunMode: 'serve' }), false, `${kind} 不走 CodeAgent serve`);
  }
  // 选了远程但没检查通过：报错拦下，绝不悄悄建本机会话。
  assert.equal(runMode.resolveRemote('codeagent', { codeagentRemote: { invalid: true }, codeagentRemoteRequired: true }).error, runMode.REMOTE_INVALID_MESSAGE);
  // 组队成员、带工作区守卫的会话不走远程。
  assert.equal(runMode.remoteAllowed('codeagent', { codeagentRemote: good, teamId: 't' }), false);
  assert.equal(runMode.remoteAllowed('codeagent', { codeagentRemote: good, workspaceGuard: true }), false);
});

test('运行方式矩阵 · 卡片试点（Claude Code / DSH）只给公司反代线路；其余 harness 传了 card 也按终端', () => {
  const proxy = { companyCli: true, claudeBackend: 'proxy', dshBackend: 'proxy' };
  assert.equal(card.usesCardDriver('claude', { cardRunMode: 'card' }, proxy), true);
  assert.equal(card.usesCardDriver('deepseek-acp', { cardRunMode: 'card' }, proxy), true);
  assert.equal(card.usesCardDriver('claude', { cardRunMode: 'card' }, { companyCli: false, claudeBackend: 'proxy' }), false, '非公司版无卡片试点');
  assert.equal(card.usesCardDriver('claude', { cardRunMode: 'card', cardTerminal: true }, proxy), false, '点了后台走终端');
  assert.equal(card.usesCardDriver('claude', { cardRunMode: 'card', teamId: 't' }, proxy), false, '组队成员一律终端');
  for (const kind of ['codex', 'codeagent', 'kimi', 'qwen', 'opencode', 'pi', 'hermes', 'powershell']) {
    assert.equal(card.usesCardDriver(kind, { cardRunMode: 'card' }, proxy), false, `${kind} 不走旧卡片试点`);
  }
  // kimi / qwen / pi / opencode 的卡片走 ACP 族（结构化），Hermes 只有卡片，PowerShell 只有终端。
  assert.deepEqual(families.kinds().slice().sort(), ['glm', 'kimi', 'opencode', 'pi', 'qwen']);  // glm：公司版 ZCode（开关开时）
  for (const kind of ['hermes', 'powershell', 'claude', 'codex', 'codeagent']) assert.equal(families.isAcpCliKind(kind), false, kind);
});

test('运行方式矩阵 · DSH 卡片：不同权限档不共用一个共享进程，完全放行沿用老目录', () => {
  const cfg = { dshBackend: 'proxy', dshUpstream: 'u' };
  const scope = mode => card.dshCardScope(cfg, { model: 'm', permissionMode: mode });
  assert.equal(scope('bypassPermissions'), scope(undefined));
  assert.notEqual(scope('default'), scope('bypassPermissions'));
  assert.notEqual(scope('acceptEdits'), scope('default'));
});

// ---------- 5. 全组合：harness × 运行方式 × 权限 × MCP 不抛错、不支持的不传 ----------
test('全组合扫一遍：每格要么得到确定参数，要么明确「不传 / 落回默认」，不抛错', () => {
  const RUN = ['pty', 'card', 'remote'];
  let cells = 0, passthrough = 0, fallback = 0;
  for (const [name, h] of Object.entries(HARNESS)) {
    for (const run of RUN) for (const mode of ALL_MODES) for (const profile of MCP_PROFILES) {
      cells += 1;
      const normalized = modes.normalize(h.kind, mode);
      if (normalized) passthrough += 1; else fallback += 1;
      // 不支持的档绝不原样出现在最终值里。
      if (!h.modes.includes(mode)) assert.equal(normalized, null, `${name}/${run}/${mode}/${profile}`);
      if (run === 'remote') assert.equal(runMode.remoteAllowed(h.kind, { codeagentRemote: { target: 'a@b', dir: '~/x' } }), name === 'codeagent', `${name} remote`);
    }
  }
  assert.equal(cells, 10 * 3 * 5 * 5);
  assert.ok(passthrough > 0 && fallback > 0);
});

// ---------- 6. F1 文案表与真实取值对齐 ----------
test('F1 文案：每个权限档 / 运行方式 / MCP 档都有正式中文名，左栏覆盖全部 harness', () => {
  for (const mode of modes.ORDER) assert.ok(f1.PERMISSION_TEXT[mode]?.[0], `权限 ${mode} 缺中文名`);
  for (const run of ['pty', 'serve', 'remote']) assert.ok(f1.RUN_TEXT[run]?.[0], `运行方式 ${run} 缺中文名`);
  for (const profile of mcp.CLAUDE_MCP_PROFILES) assert.ok(f1.MCP_TEXT[profile]?.[0], `MCP ${profile} 缺中文名`);
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const kinds = [...html.matchAll(/new-session-option[^>]*data-kind="([^"]+)"/g)].map(m => m[1]);
  assert.ok(kinds.length >= 10, '左栏行数');
  for (const kind of kinds) assert.ok(f1.KIND_META[kind]?.name, `左栏 ${kind} 缺名称`);
  assert.equal(f1.OFF_KEY, 'hub.launch.f1');
});
