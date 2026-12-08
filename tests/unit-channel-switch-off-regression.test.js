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
const BASELINE = path.join(__dirname, 'fixtures', 'channel-switch-off-baseline.json');
const CAPTURE = path.join(__dirname, 'fixtures', 'channel-switch-off-capture.js');

let snapshot = null;
function capture() {
  if (snapshot) return snapshot;
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-switch-off-out-')), 'snapshot.json');
  const r = spawnSync(process.execPath, [CAPTURE, ROOT, out], { cwd: ROOT, windowsHide: true, encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, 'capture failed: ' + String(r.stderr || '').slice(-2000));
  snapshot = JSON.parse(fs.readFileSync(out, 'utf8'));
  fs.rmSync(path.dirname(out), { recursive: true, force: true });
  return snapshot;
}

test('spawn snapshot equals the pre-wiring baseline (command, args, cwd, env, onData listeners, PTY writes)', () => {
  const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  const current = capture();
  assert.equal(current.length, baseline.length);
  for (let i = 0; i < baseline.length; i++) {
    assert.deepEqual(current[i], baseline[i], `case ${i + 1} (${baseline[i].kind} ${baseline[i].opts.join(',')})`);
  }
});

test('runtime: no controller, no channel fields, main process never answers terminal queries', () => {
  for (const c of capture()) {
    assert.equal(c.controllerCreated, false, c.kind);
    if (c.channelFields) assert.deepEqual(c.channelFields, [], c.kind);
    for (const rec of c.spawns) {
      if (rec.mode !== 'pty') continue;
      // 每个 PTY 只有启动时敲入的一条（PowerShell 初始化或 CLI 命令）；DA1 / 光标位置查询没有被主进程代答。
      assert.equal(rec.writes.length, 1, `${c.kind}: ${rec.writes.join(' | ')}`);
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
