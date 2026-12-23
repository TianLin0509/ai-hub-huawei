'use strict';
//
// 1. 启动快照 = 接线前：按固定用例建会话（PowerShell、Claude 新建 / 带 id / 有历史恢复 / 指定权限档、卡片试点标记、Codex、
//    CodeAgent 终端与 Lite、DeepSeek），命令与参数、工作目录、Hub 设置的环境变量、PTY onData 监听数、
//    主进程写 PTY 的内容，逐项与 tests/fixtures/channel-switch-off-baseline.json 相同。
//    基线由同一个采集脚本在接线前的集成分支（ed2b92ffb）上生成：
//      git worktree add --detach <临时目录> <基线提交>
//      NODE_PATH=<本仓库>/node_modules node tests/fixtures/channel-switch-off-capture.js <临时目录> tests/fixtures/channel-switch-off-baseline.json
//    以后主线有意改了启动参数，按同样方法在新基线上重生成。
//    每个 PTY 只有启动时敲入的那一条（主进程主动写 PTY 的次数 = 0）。
// 3. 配置缺省：Claude / DSH / Codex 结构化默认开、CodeAgent 默认关（R3），额度自动续跑缺省开；
// 4. 既有专项（Lite 后台挂接 / 摘除、卡片后台交接、发送回执与重发、旧会话重开、低开销默认 Lite、原生 Claude）
//    见下面 SUITES 清单；本文件只校验它们在，跑法见交卷（逐个 node --test）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
// 基线随有意的默认行为变更更新（只改期望值，不放宽比较）：
//   2026-12-12 327 包2（按需降开销，99a353256「Claude launches without an MCP profile fall back to none, not full」）——
//   Claude 原生会话（新建、resumeCCSessionId 恢复、claude-resume、带 effort/model/权限的新建，共 5 例）没传档位时
//   默认不挂 Hub 的 MCP：--mcp-config 由 claude-mcp-full-none.json 改为 claude-mcp-none-none.json，且带 --strict-mcp-config
//   （claude-mcp-profile 对非 full 档一律加 strict，只认这份文件；与它 2026-08-29 定的默认档 none 对齐，用户在新建面板
//   选了档位的仍按所选档位）；Hub 会话工具改为新建面板勾选后挂载。
//   CodeAgent（codeagent 例）仍是 full，群聊成员（meetingId）仍按 full，不在此列。
//   2026-12-16 提速 ②（356dc6fe4 / 87d97d0b6 / ee20a3a56「终端直启」）——Claude 终端（新建、带 id、claude-resume、带 effort/model/权限、
//   卡片试点标记，共 5 例）不再先起交互 PowerShell 等首屏安静再敲命令，改为同一 PowerShell 参数后加 -NoExit -EncodedCommand 直接执行
//   同一条命令：args 多出这三项（采集脚本把 Base64 解码规整成 <ENCODED>+命令原文），onData 3→2（不再挂「等安静再敲」的监听），
//   writes 为空（命令不再由主进程写入 PTY）。更新时逐条核对 <ENCODED> 里的命令与旧基线敲入的命令逐字相同、其余字段全等
//   （核对脚本留在作者任务目录 probe/20261216-switchoff-rebase.js）；开关全关时不直启的其他工具（PowerShell、Codex、CodeAgent、DeepSeek）不变。
//   2026-12-20 #2653（「Windows 非直启 PTY 拆分正文与延迟回车」）——非直启的 Codex（例 7）、CodeAgent 终端（例 8）、
//   DeepSeek（例 10）在 Windows 下由 writePtyLaunchCommand 先同步写命令正文（不含末尾 \r\n），再挂一只短生命周期的
//   onData 回显静默监听（发出 \r 后立即 dispose，不泄漏），按长度延时 150–600ms 补发独立 "\r"：三例累计 onData 注册数各 +1
//   （2→3、4→5、2→3），writes 由 ["<cmd>\r\n"] 变为 ["<cmd>", "\r"]；命令正文逐字不变，其余 7 例全等。
//   2026-12-22 隔离测试指定假 home 时，例 2–6 显式传 CLAUDE_CONFIG_DIR=<TMP>\home\.claude，
//   防止主题与个人规则写入真实账号。对照变更前后采集的 10 例，其余字段全部相同。
const BASELINE = path.join(__dirname, 'fixtures', 'channel-switch-off-baseline.json');
const CAPTURE = path.join(__dirname, 'fixtures', 'channel-switch-off-capture.js');

let snapshot = null;
function capture() {
  if (snapshot) return snapshot;
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-switch-off-out-')), 'snapshot.json');
  // 外层若带了专门用例的采集开关（CAPTURE_*，见 unit-claude-pty-no-inherit-cursor），基线里清掉，免得污染快照
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CAPTURE_(PTY_INHERIT|EXTRA_ENV|CASES|BUNDLED_CONPTY)$/.test(k)));
  // 公司版会话在 npm 配了代理时补 npm_config_noproxy（2026-12-22，core/company-network-env.js applySessionNpmNoProxy），
  // 补不补取决于这台机器的代理变量和 .npmrc：采集时清掉代理变量、npm 用户配置指向空文件，快照不随机器变
  for (const k of Object.keys(env)) if (/^(?:https?_proxy|all_proxy|npm_config_(?:https_)?proxy|npm_config_userconfig)$/i.test(k)) delete env[k];
  const emptyRc = path.join(path.dirname(out), 'empty-npmrc');
  fs.writeFileSync(emptyRc, '');
  env.npm_config_userconfig = emptyRc;
  const r = spawnSync(process.execPath, [CAPTURE, ROOT, out], { cwd: ROOT, windowsHide: true, encoding: 'utf8', timeout: 120000, env });
  assert.equal(r.status, 0, 'capture failed: ' + String(r.stderr || '').slice(-2000));
  snapshot = JSON.parse(fs.readFileSync(out, 'utf8'));
  fs.rmSync(path.dirname(out), { recursive: true, force: true });
  return snapshot;
}

// 只比对 Hub 注入的环境（2026-12-12 C22）：采集脚本已只记相对启动前基础环境新增 / 改写的键，但有三处值取决于
// 「这台机器」而不是 Hub 的接线行为，换台机器就和基线对不上（黄区、绿区同一提交都挂过）。比较前两边按同一规则规整，
// 只动这三处，其余（命令、参数、工作目录、其他注入的键和值、PATH 其余各段及顺序和空段、onData 监听数、PTY 写入）逐项比：
//   1. CLAUDE_CODE_GIT_BASH_PATH：本机找到 Git Bash 才设（registry.applySessionPath → git-bash.locateGitBash）。
//      采集脚本已把找到的路径换成 <GITBASH>；只在值正是 <GITBASH> 时去掉，空串等异常值照样进比较。
//   2. PATH 里的 Windows 目录：SystemRoot 各机器大小写不同（原生 PowerShell 下常是 C:\WINDOWS），统一写成 <WINDIR>。
//   3. Codex 家族（codex、deepseek）的探测目录：ensureCodexOnSessionPath 找到 PATH 外的 Codex 时，在 PATH 最前面插
//      一段它的安装目录（%APPDATA%\npm、官方安装目录……），有没有、是哪段随机器变。只在这两个用例里、只去掉紧挨在
//      <BASE> 前的那一段沙箱外目录；别的用例和别的位置一段都不丢（插到 <BASE> 后面、多插一段都会红）。
const GIT_BASH_KEY = 'CLAUDE_CODE_GIT_BASH_PATH';
const WINDIR_RE = /^[A-Za-z]:\\Windows(?=\\|$)/i;
const CODEX_PROBE_KINDS = new Set(['codex', 'deepseek']);
const isProbedInstallDir = seg => /^(?:[A-Za-z]:\\|<USERHOME>\\)/.test(seg);
function normalizePath(kind, value) {
  const segs = String(value).split(';').map(seg => seg.replace(WINDIR_RE, '<WINDIR>'));
  if (CODEX_PROBE_KINDS.has(kind) && segs.length >= 2 && segs[1] === '<BASE>' && isProbedInstallDir(segs[0])) segs.shift();
  return segs.join(';');
}
function hubInjectedOnly(caseRec) {
  const c = JSON.parse(JSON.stringify(caseRec));
  for (const rec of c.spawns || []) {
    const env = {};
    for (const [k, v] of Object.entries(rec.env || {})) {
      if (k === GIT_BASH_KEY && v === '<GITBASH>') continue;
      env[k] = k.toUpperCase() === 'PATH' && typeof v === 'string' ? normalizePath(c.kind, v) : v;
    }
    rec.envKeys = (rec.envKeys || []).filter(k => k !== GIT_BASH_KEY || k in env);
    rec.env = env;
  }
  return c;
}

test('spawn snapshot equals the pre-wiring baseline (command, args, cwd, Hub-injected env, onData listeners, PTY writes)', () => {
  const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  const current = capture();
  assert.equal(current.length, baseline.length);
  for (let i = 0; i < baseline.length; i++) {
    assert.deepEqual(hubInjectedOnly(current[i]), hubInjectedOnly(baseline[i]), `case ${i + 1} (${baseline[i].kind} ${baseline[i].opts.join(',')})`);
  }
});

test('machine-probe normalisation: only Git Bash placeholder, WINDIR case and the one Codex probe dir before <BASE>', () => {
  const ps = 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0';
  const norm = (kind, PATH, extra = {}) => hubInjectedOnly({ kind, spawns: [{ envKeys: Object.keys({ ...extra, PATH }).sort(), env: { ...extra, PATH } }] }).spawns[0];
  // Git Bash：占位值去掉；空串等异常值保留（照样和基线比）。
  assert.deepEqual(norm('claude', '<BASE>', { CLAUDE_CODE_GIT_BASH_PATH: '<GITBASH>' }), { envKeys: ['PATH'], env: { PATH: '<BASE>' } });
  assert.deepEqual(norm('claude', '<BASE>', { CLAUDE_CODE_GIT_BASH_PATH: '' }).envKeys, ['CLAUDE_CODE_GIT_BASH_PATH', 'PATH']);
  // Windows 目录大小写统一；空段保留。
  assert.equal(norm('powershell', `<BASE>;${ps}`).env.PATH, '<BASE>;<WINDIR>\\System32\\WindowsPowerShell\\v1.0');
  assert.equal(norm('powershell', `;;<BASE>;${ps};`).env.PATH, ';;<BASE>;<WINDIR>\\System32\\WindowsPowerShell\\v1.0;');
  // Codex 家族：只去掉 <BASE> 前紧挨的那一段沙箱外目录。
  assert.equal(norm('codex', `<USERHOME>\\AppData\\Roaming\\npm;<BASE>;${ps}`).env.PATH, '<BASE>;<WINDIR>\\System32\\WindowsPowerShell\\v1.0');
  assert.equal(norm('deepseek', `D:\\nodejs;<BASE>;${ps}`).env.PATH, '<BASE>;<WINDIR>\\System32\\WindowsPowerShell\\v1.0');
  assert.equal(norm('codex', `<BASE>;<USERHOME>\\AppData\\Roaming\\npm;${ps}`).env.PATH, '<BASE>;<USERHOME>\\AppData\\Roaming\\npm;<WINDIR>\\System32\\WindowsPowerShell\\v1.0', 'append 不去');
  assert.equal(norm('codex', `C:\\Leak;D:\\nodejs;<BASE>`).env.PATH, 'C:\\Leak;D:\\nodejs;<BASE>', '两段不去');
  assert.equal(norm('codex', `<TMP>\\data\\tools\\codex;<BASE>`).env.PATH, '<TMP>\\data\\tools\\codex;<BASE>', '沙箱内目录不去');
  // 其他用例一段不丢。
  assert.equal(norm('claude', `<USERHOME>\\AppData\\Roaming\\npm;<BASE>;undefined`).env.PATH, '<USERHOME>\\AppData\\Roaming\\npm;<BASE>;undefined');
});

test('runtime: no controller, no channel fields, main process never answers terminal queries', () => {
  for (const c of capture()) {
    assert.equal(c.controllerCreated, false, c.kind);
    if (c.channelFields) assert.deepEqual(c.channelFields, [], c.kind);
    for (const rec of c.spawns) {
      if (rec.mode !== 'pty') continue;
      // 每个 PTY 只写启动命令（PowerShell 初始化 1 笔；Claude 直启随 -EncodedCommand 执行 0 笔；
      // #2653 Windows 非直启 CLI 拆成正文 + 独立 "\r" 共 2 笔）；DA1 / 光标位置查询没有被主进程代答。
      const direct = (rec.args || []).includes('-EncodedCommand');
      const splitLaunch = process.platform === 'win32' && !direct && c.kind !== 'powershell';
      if (splitLaunch) {
        assert.equal(rec.writes.length, 2, `${c.kind}: ${rec.writes.join(' | ')}`);
        assert.equal(rec.writes[1], '"\\r"', `${c.kind}: second write must be delayed Enter`);
      } else {
        assert.equal(rec.writes.length, direct ? 0 : 1, `${c.kind}: ${rec.writes.join(' | ')}`);
      }
      assert.ok(!rec.writes.some(w => /\\u001b\[\??\d*(;\d+)*[cR]/.test(w)), `${c.kind}: terminal reply written by main process`);
    }
  }
});

test('config defaults: Claude / DSH / Codex structured on, CodeAgent off, explicit false honoured; quota auto-resume on', () => {
  const hubConfig = require('../core/hub-config');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-switch-off-cfg-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  try {
    hubConfig.clearConfigCache();
    const config = hubConfig.getConfig();
    for (const kind of ['claude', 'deepseek-acp', 'codex']) assert.equal(hubConfig.structuredPrimaryFor(config, kind), true, kind);
    assert.equal(hubConfig.structuredPrimaryFor(config, 'codeagent'), false);
    assert.equal(config.claudeQuotaAutoResume, true);
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ runtime: { structuredPrimaryByKind: { claude: false, codeagent: false, dsh: false, codex: false, kimi: false, qwen: false } } }));
    hubConfig.clearConfigCache();
    const saved = hubConfig.getConfig().structuredPrimaryByKind || {};
    assert.ok(['claude', 'codeagent', 'dsh', 'codex'].every(k => saved[k] === false), '显式关掉的四家都关');
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev;
    hubConfig.clearConfigCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('channel plan is {primary:null, runtime:null} for every kind and loads no adapter', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-switch-off-plan-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ runtime: { structuredPrimaryByKind: { claude: false, codeagent: false, dsh: false, codex: false, kimi: false, qwen: false } } }));
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  const hubConfig = require('../core/hub-config');
  try {
    hubConfig.clearConfigCache();
    const { SessionManager } = require('../core/session-manager');
    const manager = Object.create(SessionManager.prototype);
    manager.sessions = new Map();
    const adapterIds = Object.keys(require.cache).filter(k => /[\\/]core[\\/]channel[\\/]adapters[\\/]/.test(k));
    for (const id of adapterIds) delete require.cache[id];
    const kinds = ['claude', 'claude-resume', 'codex', 'codeagent', 'codeagent-resume', 'deepseek', 'dsh', 'powershell', 'gemini', 'kimi'];
    // 没有结构化记录的会话（开关全关时的全部会话）：新建、恢复都走原路，且不加载适配器。
    for (const kind of kinds) {
      for (const fresh of [true, false]) {
        const plan = manager._channelPlan(kind, { cwd: dir }, fresh);
        assert.deepEqual([plan.primary, plan.runtime], [null, null], `${kind} fresh=${fresh}`);
      }
    }
    assert.deepEqual(Object.keys(require.cache).filter(k => /[\\/]core[\\/]channel[\\/]adapters[\\/]/.test(k)), [], 'no adapter loaded');
    assert.equal(manager._channelController, undefined, 'no controller created');
    for (const kind of ['claude', 'deepseek-acp', 'codex']) {
      const recorded = manager._channelPlan(kind, { channelPrimary: 'structured', channel: 'structured' }, false);
      assert.deepEqual([recorded.primary, recorded.runtime, recorded.reason, recorded.manual], ['structured', 'pty', 'switch-off', false], kind);
    }
    for (const kind of ['codeagent', 'dsh', 'powershell']) {
      const plan = manager._channelPlan(kind, { channelPrimary: 'structured', channel: 'structured' }, false);
      assert.deepEqual([plan.primary, plan.runtime], [null, null], kind);
    }
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev;
    hubConfig.clearConfigCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('old native cards: receipts and /clear id changes do not create the channel controller', () => {
  const { EventEmitter } = require('node:events');
  const { SessionManager } = require('../core/session-manager');
  const manager = Object.create(SessionManager.prototype);
  EventEmitter.call(manager);
  const driver = new EventEmitter();
  driver.historyPath = () => null; driver.runtime = {}; driver.start = async () => {};
  manager.sessions = new Map([['card-1', { pty: driver, info: { id: 'card-1', kind: 'claude', runtimeBackend: 'claude-stream-json' } }]]);
  manager._toPublic = info => info; manager._refreshOpenIdentity = () => {};
  require('../core/claude-native-binding').bindClaudeNativeSession(manager, 'card-1', driver);
  driver.emit('lifecycle', { type: 'submission-accepted', clientSubmissionId: 'c1' });
  driver.emit('lifecycle', { type: 'submission-cancelled', clientSubmissionId: 'c2', withdrawn: true });
  driver.emit('session-id-changed', { to: '11111111-2222-4333-8444-555555555555' });
  assert.equal(manager.hasChannelController(), false);
});

// 既有专项（逐个 node --test 跑，结果写进交卷）。
const SUITES = {
  'Lite 后台挂接 / 摘除、终端同步': ['unit-codeagent-lite', 'unit-codeagent-lite-guard', 'unit-codeagent-lite-persist', 'unit-codeagent-lite-model-switch', 'unit-codeagent-serve-session', 'unit-codeagent-serve-kill-by-token'],
  '卡片后台交接': ['unit-card-relay-pilot'],
  '发送回执与重发': ['unit-cli-exit-resend', 'unit-receipts-notsent-resend', 'unit-busy-queued-send', 'unit-composer-resend-strip'],
  '旧会话重开': ['unit-session-model-member-resume', 'unit-dormant-resume-exits', 'unit-dormant-resume-timeout'],
  '低开销默认 Lite': ['unit-low-overhead-mode', 'unit-low-overhead-mode-p1'],
  '原生 Claude 与 DSH': ['unit-claude-native-integration', 'unit-claude-native-recovery', 'unit-hubh-claude-native-gating', 'unit-hubh-claude-native-keep', 'unit-dsh-branch-cards', 'unit-dsh-turn-outcome'],
  '通道接线（本期新增）': ['unit-channel-config-persist', 'unit-channel-ipc', 'unit-channel-send-entries', 'unit-channel-open-owner-clear-pid',
    'unit-channel-claude', 'unit-channel-session-wiring', 'unit-channel-meta-follows-channel', 'unit-channel-review-fix-p4'],
};
test('regression suite manifest: every listed suite exists', () => {
  for (const [label, files] of Object.entries(SUITES)) {
    for (const name of files) assert.ok(fs.existsSync(path.join(__dirname, name + '.test.js')), `${label}: ${name}`);
  }
});

module.exports = { SUITES };
