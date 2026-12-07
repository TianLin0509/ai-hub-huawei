'use strict';
// P4/P5 返工第 2 轮（三家窄复审）逐条单测：异步起进程后补登身份、出生时间上界、未接线家族不进结构化、
// literal 真实投递、权限档全集、静默行门限、撤回不回填、采集脚本规范化。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
// 整个文件只用临时数据目录：建会话 / 启动参数会写设置覆盖层，不能落到用户真实的数据目录。
// （个别用例另设自己的临时目录并在结束时还原到这里。）
process.env.CLAUDE_HUB_DATA_DIR = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'hubh-r2-'));
const { SessionManager } = require('../core/session-manager');

function bareManager({ sessions = {}, controller = null } = {}) {
  const m = Object.create(SessionManager.prototype);
  EventEmitter.call(m);
  m.sessions = new Map(Object.entries(sessions));
  if (controller) m._channelController = controller;
  m._ptyTerminationRequests = new WeakSet();
  m.protectedChannelPids = () => [];
  return m;
}
function fakeController() {
  const calls = [];
  const states = new Map();
  return { calls, states,
    has: id => states.has(id), getState: id => states.get(id) || null,
    register: (id, o) => { states.set(id, { ...o, phase: 'active' }); calls.push(['register', id]); },
    bindHolder: (id, holder) => calls.push(['bindHolder', id, holder]),
    onIdChange() {}, noteOutput() {}, _ctx: () => ({}), unregister: id => states.delete(id) };
}
const tick = () => new Promise(r => setImmediate(r));

// ── 1 ───────────────────────────────────────────────────────────────────────
test('1: structured Claude spawns after an async probe; the child found later gets a verified {pid,birth} and the holder is rebound', async t => {
  const tree = require('../core/channel/process-tree');
  t.mock.method(tree, 'snapshot', async pid => [{ pid, ppid: 1, birth: 1000 }]);
  // 结构化句柄：登记时子进程还没起（pid / childPid 都为空）。
  const handle = new EventEmitter();
  handle.runtime = { connection: 'connecting', childPid: null };
  const entry = { info: { id: 's1', kind: 'claude', channelPrimary: 'structured' }, pty: handle };
  const controller = fakeController();
  const m = bareManager({ sessions: { s1: entry }, controller });
  m.getChannelController = () => controller;
  m._channelBirthProbe = async () => 1000; // 出生时间早于「首次看到」时刻
  m._registerChannel('s1', 'claude', entry.info, handle, { primary: 'structured', runtime: 'structured' });
  await tick();
  assert.deepEqual(m.channelPids('s1').killablePids, []);
  // 握手完成：子进程号出现在运行态里。
  handle.runtime = { connection: 'connected', childPid: 4242 };
  handle.emit('state', handle.runtime);
  await tick(); await tick();
  assert.deepEqual(m.channelPids('s1').killablePids, [{ pid: 4242, birth: 1000 }]);
  const host = require('../core/session-channel-host').createChannelHost(m);
  assert.equal(host.holderOf('s1')?.birth ?? m._channelHolder(handle, entry).birth, 1000);
  assert.ok(controller.calls.some(c => c[0] === 'bindHolder' && c[2]?.pid === 4242 && c[2]?.birth === 1000), 'holder rebound with the real birth');
  assert.ok(entry.channelSnapshots?.has(4242), 'process tree snapshot taken for the late child');
});

// ── 2 ───────────────────────────────────────────────────────────────────────
test('2: a birth later than the moment the PID was first seen on this handle is a reused PID and is never trusted', async () => {
  const handle = { pid: 5150 };
  const entry = { info: { id: 's1', kind: 'claude', channelPrimary: 'structured' }, pty: handle };
  const m = bareManager({ sessions: { s1: entry } });
  m._channelBirthProbe = async () => Date.now() + 60_000; // 进程比我们看到这个 PID 还晚出生 → PID 已被复用
  assert.equal(await m._noteChannelPid('s1', 5150), null);
  const p = m.channelPids('s1');
  assert.deepEqual(p.killablePids, []);
  assert.deepEqual(p.unverifiedPids, [5150]);
  assert.equal(m._channelHolder(handle, entry).birth, null);
});

test('2: a verified birth belongs to the handle it was seen on; a new handle with the same PID number is not trusted', async () => {
  const first = { pid: 6000 };
  const entry = { info: { id: 's1', kind: 'claude', channelPrimary: 'structured' }, pty: first };
  const m = bareManager({ sessions: { s1: entry } });
  m._channelBirthProbe = async () => 1000;
  assert.equal(await m._noteChannelPid('s1', 6000), 1000);
  assert.deepEqual(m.channelPids('s1').killablePids, [{ pid: 6000, birth: 1000 }]);
  entry.pty = { pid: 6000 }; // 重启后新句柄碰巧拿到同一个 PID
  assert.deepEqual(m.channelPids('s1').killablePids, [], 'old birth is not carried over to a new handle');
});

test('2: a probe that resolves after the handle changed does not register anything', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const entry = { info: { id: 's1', kind: 'claude', channelPrimary: 'structured' }, pty: { pid: 7000 } };
  const m = bareManager({ sessions: { s1: entry } });
  m._channelBirthProbe = async () => { await gate; return 1000; };
  const pending = m._noteChannelPid('s1', 7000);
  entry.pty = { pid: 7001 }; // 代次变了
  release();
  assert.equal(await pending, null);
  assert.equal(entry.channelBirths?.size || 0, 0);
});

test('2: the structured root comes from the live handle only, never from a stale nativeRuntime snapshot in the session info', () => {
  const entry = { info: { id: 's1', kind: 'claude', channelPrimary: 'structured', nativeRuntime: { childPid: 8888 } }, pty: { pid: 9000 } };
  const m = bareManager({ sessions: { s1: entry } });
  m._channelBirthProbe = async () => null;
  const p = m.channelPids('s1');
  assert.ok(!p.unverifiedPids.includes(8888), 'old snapshot pid is not a root');
  assert.deepEqual(p.unverifiedPids, [9000]);
});

// ── 3 ───────────────────────────────────────────────────────────────────────
test('3: a hand-edited switch never opens the structured path for a family whose wiring is not done; restored structured sessions are unaffected', t => {
  const hubConfig = require('../core/hub-config');
  const registry = require('../core/channel/registry');
  t.mock.method(hubConfig, 'getConfig', () => ({ runtime: { structuredPrimaryByKind: { claude: true, codeagent: true, dsh: true } },
    structuredPrimaryByKind: { claude: true, codeagent: true, dsh: true }, companyCli: true, claudeBackend: 'proxy' }));
  t.mock.method(registry, 'structuredEnabledFor', () => true);
  t.mock.method(registry, 'structuredEligibility', () => ({ ok: true }));
  const real = { noop: false, kind: 'test' };
  t.mock.method(registry, 'adapterFor', () => real);
  const m = bareManager();
  for (const kind of ['claude', 'deepseek-acp', 'codex']) assert.equal(m._channelPlan(kind, {}, true).primary, 'structured', kind + ' (wired) opens');
  for (const kind of ['codeagent']) {
    assert.equal(m._channelPlan(kind, {}, true).primary, null, kind + ' new launch stays on the old path');
    assert.equal(m._channelPlan(kind, { channelPrimary: 'structured' }, false).primary, 'structured', kind + ' restore by record is unaffected');
  }
});

// ── 4 ───────────────────────────────────────────────────────────────────────
test('4: literal send reaches the real Claude driver as a normal submit (not the command channel); without literal it stays a command', async () => {
  const watcher = require('../core/group-chat-watcher');
  const { CHANNEL_ROUTED } = require('../core/session-channel-host');
  const calls = [];
  const native = { slash: async t => { calls.push(['slash', t]); return { ok: true, mode: 'native-command' }; },
    submit: async (t, o) => { calls.push(['submit', t, o.literal === true]); return { ok: true, sendStatus: 'ok', submissionId: 'x' }; } };
  const m = { getNativeClaude: () => native, getSession: () => ({ id: 's1', kind: 'claude', runtimeBackend: 'claude-stream-json', channelPrimary: 'structured' }),
    isChannelManaged: () => true, channelSendRefusal: () => null };
  watcher.init({ sessionManager: m });
  await watcher.sendToPty('s1', '/foo bar', 'claude', { [CHANNEL_ROUTED]: true, channelSource: 'user' });
  await watcher.sendToPty('s1', '/foo bar', 'claude', { [CHANNEL_ROUTED]: true, channelSource: 'user', literal: true });
  assert.deepEqual(calls.map(c => c[0]), ['slash', 'submit']);
});

test('4: literal is kept when the send is queued, and the release-time terminal-only check honours it', async () => {
  const watcher = require('../core/group-chat-watcher');
  const { registerPromptSubmitIpc } = require('../main/ipc/prompt-submit-handlers');
  const calls = [];
  const controller = { has: () => true, getState: () => ({ phase: 'active', channel: 'structured' }), isBusy: () => false,
    queueForRecovery: (id, text, source, opts) => { calls.push(opts); return { ok: true, queued: true }; } };
  const native = { runtime: { connection: 'connected' }, prepareForNewPrompt: async () => { throw new Error('断线'); } };
  const m = { isChannelManaged: () => true, getChannelController: () => controller, getNativeClaude: () => native, getNativeSession: () => native,
    getSession: () => ({ id: 's1', kind: 'claude', runtimeBackend: 'claude-stream-json', channelPrimary: 'structured' }), on() {},
    beginChannelRestart: () => ({ ok: true }), endChannelRestart() {}, channelSendRefusal: () => null };
  watcher.init({ sessionManager: m });
  const ipc = new Map();
  registerPromptSubmitIpc({ handle: (k, fn) => ipc.set(k, fn) }, { sessionManager: m });
  const r = await ipc.get('session:send-prompt')({}, { sessionId: 's1', text: '/foo', clientSubmissionId: 'c1', literal: true });
  assert.equal(r.queued, true);
  assert.equal(calls[0]?.literal, true, 'queued options keep literal');
  // 补发时控制器重查「只能在终端里做」：带 literal 的条目放行，不带的照旧转终端。
  const { ChannelController } = require('../core/channel/handoff-controller');
  const adapter = require('../core/channel/adapters/claude');
  const st = { sessionId: 's1', kind: 'claude', adapter };
  const c = Object.create(ChannelController.prototype);
  c.host = {}; c._ctx = () => ({ sessionId: 's1' });
  assert.equal(c._unsupportedInStructured(st, '/login', 'user'), true);
  assert.equal(c._unsupportedInStructured(st, '/login', 'user', { literal: true }), false);
});

// ── 5 ───────────────────────────────────────────────────────────────────────
test('5: handback adopts auto / dontAsk / manual chosen in the terminal even when the old mode was bypass; plain sessions keep the four launcher modes', t => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path'); const { randomUUID } = require('node:crypto');
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-r2perm-'));
  const home = tmp(); const cwd = tmp(); const dataDir = tmp();
  const prev = { data: process.env.CLAUDE_HUB_DATA_DIR, fixture: process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE };
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE = path.join(__dirname, 'fixtures', 'claude-stream.js');
  t.after(() => {
    for (const [k, v] of [['CLAUDE_HUB_DATA_DIR', prev.data], ['CLAUDE_HUB_CLAUDE_STREAM_FIXTURE', prev.fixture]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  const { createNativeClaudeDriver } = require('../core/session-manager')._private;
  const slug = path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
  fs.mkdirSync(path.join(home, 'projects', slug), { recursive: true });
  const history = (id, mode) => fs.writeFileSync(path.join(home, 'projects', slug, id + '.jsonl'),
    JSON.stringify({ type: 'user', permissionMode: mode, message: { role: 'user', content: 'x' } }) + '\n');
  for (const mode of ['auto', 'dontAsk', 'manual']) {
    const id = randomUUID(); history(id, mode);
    const driver = createNativeClaudeDriver('s-' + mode, 'claude', { model: 'opus[1m]', resumeCCSessionId: id, permissionMode: 'bypassPermissions',
      channelRuntime: 'structured', channelPrimary: 'structured', channelStructured: true }, cwd, { CLAUDE_CONFIG_DIR: home }, false);
    assert.equal(driver.options.permissionMode, mode, 'driver mode ' + mode);
    const args = driver.options.launchArgs || [];
    assert.ok(args.includes('--permission-mode'), 'launch has a mode');
    assert.equal(args[args.indexOf('--permission-mode') + 1], mode, 'launch arg ' + mode);
  }
  // 普通原生 Claude 会话：启动中心不开放的档照旧落回缺省。
  const plain = createNativeClaudeDriver('s-plain', 'claude', { model: 'opus[1m]', resumeCCSessionId: randomUUID(), permissionMode: 'auto' }, cwd, { CLAUDE_CONFIG_DIR: home }, false);
  const plainArgs = plain.options.launchArgs || [];
  assert.ok(plainArgs.includes('--permission-mode'), 'plain launch has a mode');
  assert.equal(plainArgs[plainArgs.indexOf('--permission-mode') + 1], 'bypassPermissions');
});

test('5: a structured session handed to the terminal launches the PTY with the terminal-only mode too', t => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-r2pty-')); // 启动会写设置覆盖层：只写临时目录
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; });
  const { buildClaudePtyLaunch } = require('../core/session-manager')._private;
  const cv = { COMPANY_CLI: false };
  const pick = opts => { const l = buildClaudePtyLaunch('s1', 'claude', { model: 'opus', ...opts }, process.cwd(), {}, cv);
    return (/--permission-mode\s+(\w+)/.exec(String(l.cmd)) || [])[1] || 'none'; };
  assert.equal(pick({ permissionMode: 'dontAsk', channelPrimary: 'structured' }), 'dontAsk');
  assert.equal(pick({ permissionMode: 'dontAsk' }), 'bypassPermissions', 'plain sessions unchanged');
});

// ── 8 / 9（界面）──────────────────────────────────────────────────────────────
test('8: the dropped-keys hint shows the reason the main process gave (Chinese sentence), falling back only when it gave none', () => {
  const { inputDroppedText } = require('../renderer/channel-status');
  assert.equal(inputDroppedText({ reason: '正在交接通道，这次按键没有发出' }), '正在交接通道，这次按键没有发出');
  assert.equal(inputDroppedText({ reason: '写权没能存盘，这个会话暂停发送' }), '写权没能存盘，这个会话暂停发送');
  assert.equal(inputDroppedText({}), '此刻由卡片在写，这几下按键没有送进终端，稍后再试');
  const renderer = require('node:fs').readFileSync(require('node:path').join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.doesNotMatch(renderer, /payload\.reason === 'handing-off'/);
  // 2026-12-04 起改为输入栏常驻灰字（不再弹 toast），文字仍出自 inputDroppedText。
  assert.match(renderer, /inputDroppedNotes\.note\(sessionId, payload/);
  assert.doesNotMatch(renderer, /showToast\(require\('\.\/channel-status'\)\.inputDroppedText\(payload\)/);
});

test('9: a bubble the user withdrew (dropped + cancelled) is not treated as not-sent and is not put back into the composer', () => {
  const { settledWithdrawn } = require('../renderer/channel-status');
  assert.equal(settledWithdrawn({ outcome: 'dropped', result: { ok: false, error: 'cancelled' } }), true);
  assert.equal(settledWithdrawn({ outcome: 'dropped', result: { ok: false, error: 'session-closed' } }), false);
  assert.equal(settledWithdrawn({ outcome: 'not-sent', result: { ok: false, error: 'cancelled' } }), false);
  const renderer = require('node:fs').readFileSync(require('node:path').join(__dirname, '../renderer/renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  const handler = renderer.slice(renderer.indexOf("ipcRenderer.on('channel-submission-settled'"));
  assert.match(handler.slice(0, 400), /if \(require\('\.\/channel-status'\)\.settledWithdrawn\(payload\)\) return;/, 'withdrawn settles return before any receipt or restore');
});
