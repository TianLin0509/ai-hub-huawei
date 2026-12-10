'use strict';
// P1（2026-12-10）：Claude 卡片会话切「完全放行」报错。用户一键反馈（v5.6.287、Claude Code 2.1.319）：
// 「Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions」。
// 引擎只在启动时带着完全放行（或允许放开的参数）的进程里接受当场切到完全放行；否则改走「休眠 → 按原会话恢复」按新档冷重启。
// 受守卫的会话（组员、群聊、来访、只读）照旧不能切。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const sw = require('../core/session-permission-switch');

const REFUSED = 'Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions';
const card = (extra = {}) => ({ id: 's1', kind: 'claude', runtimeBackend: 'claude-stream-json', permissionMode: 'default', ccSessionId: 'c1',
  nativeRuntime: { permissionMode: 'default', bypassAvailable: false }, ...extra });

test('启动时没带完全放行的 Claude 卡片：切到完全放行走按新档重启，其余档照旧当场切', () => {
  const s = card();
  assert.equal(sw.routeFor(s, { mode: 'bypassPermissions' }).route, 'restart');
  assert.equal(sw.checkRequest(s, 'bypassPermissions').route, 'restart');
  for (const m of ['default', 'acceptEdits', 'plan']) assert.equal(sw.routeFor(s, { mode: m }).route, 'live-claude', m);
  // 引擎连接不在照旧灰掉（不因为要重启就绕过）。
  assert.equal(sw.routeFor(s, { mode: 'bypassPermissions', nativeClaude: false }).route, 'unsupported');
  // 不知道启动参数（旧运行态没记）：按要重启处理，重启一定能切成。
  assert.equal(sw.routeFor(card({ nativeRuntime: { permissionMode: 'default' } }), { mode: 'bypassPermissions' }).route, 'restart');
});

test('启动时就是完全放行的进程：切走再切回完全放行仍当场切', () => {
  const s = card({ permissionMode: 'default', nativeRuntime: { permissionMode: 'default', bypassAvailable: true } });
  assert.equal(sw.checkRequest(s, 'bypassPermissions').route, 'live-claude');
});

test('启动参数里认出「允许完全放行」：--permission-mode bypassPermissions、--dangerously-skip-permissions、--allow-dangerously-skip-permissions', () => {
  assert.equal(sw.launchAllowsBypass(['--model', 'x', '--permission-mode', 'bypassPermissions']), true);
  assert.equal(sw.launchAllowsBypass(['--dangerously-skip-permissions']), true);
  assert.equal(sw.launchAllowsBypass(['--allow-dangerously-skip-permissions', '--permission-mode', 'default']), true);
  assert.equal(sw.launchAllowsBypass(['--permission-mode', 'default']), false);
  assert.equal(sw.launchAllowsBypass([]), false);
  assert.equal(sw.engineRefusedBypass(new Error(REFUSED)), true);
  assert.equal(sw.engineRefusedBypass(new Error('请等当前任务结束')), false);
  const src = fs.readFileSync(path.join(__dirname, '../core/claude-native-session.js'), 'utf8');
  assert.match(src, /bypassAvailable:\s*this\.launchBypass/, '连上时把这次进程能不能当场放开记进运行态');
  assert.match(src, /launchAllowsBypass\(launchArgs\)/, '按真正启动用的参数判断');
});

test('受守卫的会话照旧整体拒绝，不因改走重启而放开', () => {
  const guarded = [card({ hubTeamMember: true }), card({ meetingId: 'g1' }), card({ purpose: 'teammate-visitor', visitorAccess: 'readonly' }), card({ readOnly: true })];
  for (const s of guarded) {
    const r = sw.checkRequest(s, 'bypassPermissions');
    assert.equal(r.ok, false);
    assert.equal(r.error, 'guarded');
  }
});

test('菜单说明：切到完全放行要重启会话；按钮在重启期间显示「正在重启以切换…」', () => {
  assert.match(sw.menuFor(card()).note, /完全放行[^。]*重启/);
  const chip = fs.readFileSync(path.join(__dirname, '../renderer/composer-permission.js'), 'utf8');
  assert.match(chip, /正在重启以切换…/);
  const renderer = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(renderer, /routeFor\(current, \{ mode: request\?\.mode \}\)\.route === 'restart'/, '分屏右屏按所选档判断要不要原地保持');
});

function harness(sessions, extra = {}) {
  const handlers = new Map();
  const meta = [];
  const manager = new Proxy({
    getSession: id => sessions.get(id) || null,
    getNativeClaude: id => (sessions.has(id) ? extra.nativeClaude?.[id] || null : null),
    updateSessionMeta: (id, patch) => { meta.push({ id, patch }); const s = sessions.get(id); if (!s) return null; Object.assign(s, patch); return { ...s }; },
    isChannelManaged: () => false,
    suspendSession: id => { extra.suspended?.push(id); sessions.delete(id); return { ok: true }; },
    on() {}, emit() {},
  }, { get: (t, k) => (k in t ? t[k] : (() => undefined)) });
  require('../main/ipc/session-handlers').registerSessionIpc({ handle: (ch, fn) => handlers.set(ch, fn), on() {} }, {
    sessionManager: manager, sendToRenderer: () => {},
    resumeSession: extra.resumeSession, permissionRestartReady: extra.ready || (async () => true), permissionRestartReadyMs: 50,
  });
  return { invoke: req => handlers.get('session:set-permission-mode')(null, req), meta };
}

test('主进程：没带放开参数的卡片切到完全放行 → 休眠后按原会话恢复，新进程带着完全放行，引擎控制帧一次都不发', async () => {
  const sessions = new Map([['s1', card()]]);
  const calls = [], resumed = [], suspended = [];
  const native = { setPermissionMode: async mode => { calls.push(mode); throw new Error(REFUSED); } };
  const resumeSession = async m => { resumed.push(m); const fresh = card({ permissionMode: m.launchOverrides?.permissionMode, nativeRuntime: { permissionMode: m.launchOverrides?.permissionMode, bypassAvailable: true } }); sessions.set('s1', fresh); return fresh; };
  const h = harness(sessions, { nativeClaude: { s1: native }, resumeSession, suspended });
  const r = await h.invoke({ sessionId: 's1', mode: 'bypassPermissions' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.route, 'restart');
  assert.deepEqual(calls, []);
  assert.deepEqual(suspended, ['s1']);
  assert.equal(resumed[0].launchOverrides.permissionMode, 'bypassPermissions');
  assert.equal(resumed[0].ccSessionId, 'c1', '按原会话恢复，聊天记录接着用');
});

test('主进程：运行态记错（以为能当场放开）被引擎拒时，自动改走按新档重启', async () => {
  const sessions = new Map([['s1', card({ nativeRuntime: { permissionMode: 'default', bypassAvailable: true } })]]);
  const calls = [], resumed = [];
  const native = { setPermissionMode: async mode => { calls.push(mode); throw new Error(REFUSED); } };
  const resumeSession = async m => { resumed.push(m); const fresh = card({ permissionMode: m.launchOverrides?.permissionMode, nativeRuntime: { connection: 'connected', permissionMode: 'bypassPermissions', bypassAvailable: true } }); sessions.set('s1', fresh); return fresh; };
  const h = harness(sessions, { nativeClaude: { s1: native }, resumeSession, suspended: [] });
  const r = await h.invoke({ sessionId: 's1', mode: 'bypassPermissions' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.route, 'restart');
  assert.deepEqual(calls, ['bypassPermissions']);
  assert.equal(resumed.length, 1);
});

test('主进程：从完全放行切回默认仍当场切（不重启）', async () => {
  const sessions = new Map([['s1', card({ permissionMode: 'bypassPermissions', nativeRuntime: { permissionMode: 'bypassPermissions', bypassAvailable: true } })]]);
  const calls = [];
  const native = { setPermissionMode: async mode => { calls.push(mode); return { permissionMode: mode }; } };
  const h = harness(sessions, { nativeClaude: { s1: native }, resumeSession: async () => assert.fail('不该重启') });
  const r = await h.invoke({ sessionId: 's1', mode: 'default' });
  assert.deepEqual(r, { ok: true, mode: 'default', route: 'live-claude', appliesOn: 'now' });
  assert.deepEqual(calls, ['default']);
});

test('旧入口 /permissions bypassPermissions：要重启才能切时不发控制帧，提示用权限选择框', async () => {
  const handlers = new Map();
  const calls = [];
  const s = card();
  const native = { setPermissionMode: async mode => { calls.push(mode); throw new Error(REFUSED); } };
  const manager = new Proxy({ getSession: () => s, getNativeClaude: () => native, isChannelManaged: () => false, on() {} },
    { get: (t, k) => (k in t ? t[k] : (() => undefined)) });
  require('../main/ipc/prompt-submit-handlers').registerPromptSubmitIpc({ handle: (ch, fn) => handlers.set(ch, fn), on() {} }, { sessionManager: manager, sendToRenderer: () => {} });
  const r = await handlers.get('claude-native:set-permission-mode')(null, { sessionId: 's1', mode: 'bypassPermissions' });
  assert.equal(r.ok, false);
  assert.match(r.error, /权限」选择框/);
  assert.deepEqual(calls, []);
});

// ---- 审查 C3（m6）返工 ----
const resumedAs = (sessions, runtime) => async m => { const fresh = card({ permissionMode: m.launchOverrides?.permissionMode, nativeRuntime: runtime }); sessions.set('s1', fresh); return fresh; };

test('审查 P1-1：卡片冷重启时引擎没起来，带出真实原因，不指去「后台」终端；记录退回原档，给「重试 / 保持原档」', async () => {
  const sessions = new Map([['s1', card()]]);
  const ready = async () => { throw new Error('No conversation found with session ID c1'); };
  const h = harness(sessions, { nativeClaude: { s1: { setPermissionMode: async () => assert.fail('不该发控制帧') } }, suspended: [], ready,
    resumeSession: resumedAs(sessions, { connection: 'disconnected', permissionMode: null }) });
  const r = await h.invoke({ sessionId: 's1', mode: 'bypassPermissions' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'engine-start-failed');
  assert.match(r.message, /No conversation found/);
  assert.doesNotMatch(r.message, /终端|后台/);
  assert.deepEqual(r.retry, { mode: 'bypassPermissions', previous: 'default' });
  assert.equal(sessions.get('s1').permissionMode, 'default', '记录退回原档');
});

test('审查 P1-1：卡片冷重启超时也用卡片的话，不让去后台看终端', async () => {
  const sessions = new Map([['s1', card()]]);
  const h = harness(sessions, { nativeClaude: { s1: { setPermissionMode: async () => assert.fail('不该发控制帧') } }, suspended: [], ready: async () => false,
    resumeSession: resumedAs(sessions, { connection: 'connecting', permissionMode: null }) });
  const r = await h.invoke({ sessionId: 's1', mode: 'bypassPermissions' });
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.message, /终端|后台/);
  assert.ok(r.retry, '给重试');
});

test('审查 P1-2：冷重启连上后引擎回报的档不是所选的，报没切成并按引擎实际档回滚记录，不报假成功', async () => {
  for (const runtime of [{ connection: 'connected', permissionMode: 'default', bypassAvailable: false },
    { connection: 'connected', permissionMode: 'bypassPermissions', bypassAvailable: false }]) {
    const sessions = new Map([['s1', card()]]);
    const h = harness(sessions, { nativeClaude: { s1: { setPermissionMode: async () => assert.fail('不该发控制帧') } }, suspended: [], resumeSession: resumedAs(sessions, runtime) });
    const r = await h.invoke({ sessionId: 's1', mode: 'bypassPermissions' });
    assert.equal(r.ok, false, JSON.stringify(runtime));
    assert.equal(r.error, 'engine-mismatch');
    assert.ok(r.retry);
    assert.equal(sessions.get('s1').permissionMode, runtime.permissionMode === 'bypassPermissions' ? 'default' : runtime.permissionMode);
  }
});

test('审查 P1：选择框在卡片重启失败时给「重试」「保持原档」两个按钮', () => {
  const chip = fs.readFileSync(path.join(__dirname, '../renderer/composer-permission.js'), 'utf8');
  assert.match(chip, /保持原档/);
  assert.match(chip, /result\?\.retry/);
  assert.match(chip, /data-retry/);
});

test('审查 P2-2：启动参数取最后一个 --permission-mode，认 = 写法', () => {
  assert.equal(sw.launchAllowsBypass(['--permission-mode', 'default', '--permission-mode', 'bypassPermissions']), true);
  assert.equal(sw.launchAllowsBypass(['--permission-mode', 'bypassPermissions', '--permission-mode', 'default']), false);
  assert.equal(sw.launchAllowsBypass(['--permission-mode=bypassPermissions']), true);
  const { persistNativeRuntime } = require('../core/native-agent-runtime');
  assert.equal('bypassAvailable' in persistNativeRuntime({ runtimeBackend: 'claude-stream-json', nativeRuntime: { connection: 'connected', bypassAvailable: true } }), false, '不落盘');
});

test('审查 P2-4：旧 /permissions 入口目标就是当前档时直接成功，不误报要重启', async () => {
  const handlers = new Map();
  const s = card({ permissionMode: 'bypassPermissions', nativeRuntime: { permissionMode: 'bypassPermissions', bypassAvailable: false } });
  const manager = new Proxy({ getSession: () => s, getNativeClaude: () => ({ setPermissionMode: async () => assert.fail('不该发') }), isChannelManaged: () => false, on() {} },
    { get: (t, k) => (k in t ? t[k] : (() => undefined)) });
  require('../main/ipc/prompt-submit-handlers').registerPromptSubmitIpc({ handle: (ch, fn) => handlers.set(ch, fn), on() {} }, { sessionManager: manager, sendToRenderer: () => {} });
  const r = await handlers.get('claude-native:set-permission-mode')(null, { sessionId: 's1', mode: 'bypassPermissions' });
  assert.equal(r.ok, true);
});

// ---- 复审 C3 r2 P1-1：回滚必须让活引擎的实际档 = 告诉用户的档，不留「半放开」 ----
const { EventEmitter } = require('events');
function fakeClaude() {
  const made = [];
  const factory = options => {
    const c = new EventEmitter();
    c.launchArgs = options.launchArgs;
    let release;
    c.handshake = new Promise(r => { release = r; });
    c.finish = () => release();
    c.closed = false;
    c.proc = { pid: 4242 + made.length };
    c.initialization = { current_permission_mode: 'bypassPermissions' };
    c.start = () => c.handshake;
    c.close = async () => { c.closed = true; };
    made.push(c);
    return c;
  };
  return { made, factory };
}
const nativeSession = (fake, args = ['--permission-mode', 'bypassPermissions']) => {
  const { ClaudeNativeSession } = require('../core/claude-native-session');
  return new ClaudeNativeSession({ executable: 'claude', launchArgs: args, clientFactory: fake.factory });
};

test('复审 PROBE1：not-ready 回滚后，迟到连上的完全放行进程被丢弃并结束，引擎不会翻成完全放行', async () => {
  const fake = fakeClaude();
  const native = nativeSession(fake);
  const starting = native.start();
  starting.catch(() => undefined);
  for (let i = 0; i < 20 && !fake.made.length; i++) await new Promise(r => setImmediate(r));
  assert.equal(fake.made.length, 1, '握手已开始');
  native.keepLaunchPermissionMode('default', { abort: true });
  fake.made[0].finish(); // 迟到 2 秒的握手完成
  await assert.rejects(starting, e => e.code === 'CLAUDE_SUPERSEDED');
  assert.equal(fake.made[0].closed, true, '过期进程被结束');
  assert.notEqual(native.runtime.permissionMode, 'bypassPermissions');
  assert.notEqual(native.runtime.connection, 'connected');
  assert.equal(native.runtime.bypassAvailable, false);
  assert.deepEqual(native.options.launchArgs, ['--permission-mode', 'default']);
  assert.equal(require('../core/session-permission-switch').launchAllowsBypass(native.options.launchArgs), false);
});

test('复审 P2-1：回滚启动参数去掉所有权限档写法和放开标志，只留一个原档', () => {
  const native = nativeSession(fakeClaude(), ['--model', 'x', '--permission-mode', 'plan', '--permission-mode=bypassPermissions',
    '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--effort', 'high']);
  native.keepLaunchPermissionMode('acceptEdits');
  assert.deepEqual(native.options.launchArgs, ['--model', 'x', '--effort', 'high', '--permission-mode', 'acceptEdits']);
});

function recordingNative() {
  const calls = [];
  return { calls, native: { setPermissionMode: async () => assert.fail('不该发控制帧'), keepLaunchPermissionMode: (mode, opts) => calls.push({ mode, abort: !!opts?.abort }) } };
}

test('复审 PROBE1（主进程）：卡片 not-ready 时回滚要结束在途握手（abort），不只改下次启动参数', async () => {
  const sessions = new Map([['s1', card()]]);
  const rec = recordingNative();
  const h = harness(sessions, { nativeClaude: { s1: rec.native }, suspended: [], ready: async () => false,
    resumeSession: resumedAs(sessions, { connection: 'connecting', permissionMode: null }) });
  const r = await h.invoke({ sessionId: 's1', mode: 'bypassPermissions' });
  assert.equal(r.error, 'not-ready');
  assert.deepEqual(rec.calls, [{ mode: 'default', abort: true }]);
});

test('复审 PROBE2：引擎回报的档既不是所选也不是原档，下次启动参数也改成引擎实际档，不残留完全放行', async () => {
  const sessions = new Map([['s1', card()]]);
  const rec = recordingNative();
  const h = harness(sessions, { nativeClaude: { s1: rec.native }, suspended: [],
    resumeSession: resumedAs(sessions, { connection: 'connected', permissionMode: 'acceptEdits', bypassAvailable: false }) });
  const r = await h.invoke({ sessionId: 's1', mode: 'bypassPermissions' });
  assert.equal(r.error, 'engine-mismatch');
  assert.equal(r.mode, 'acceptEdits');
  assert.deepEqual(rec.calls, [{ mode: 'acceptEdits', abort: false }]);
});

test('复审 PROBE4：引擎报完全放行但没有放开标志，按原档结束这个进程，不宣称保持原档却留着完全放行', async () => {
  const sessions = new Map([['s1', card()]]);
  const rec = recordingNative();
  const h = harness(sessions, { nativeClaude: { s1: rec.native }, suspended: [],
    resumeSession: resumedAs(sessions, { connection: 'connected', permissionMode: 'bypassPermissions', bypassAvailable: false }) });
  const r = await h.invoke({ sessionId: 's1', mode: 'bypassPermissions' });
  assert.equal(r.error, 'engine-mismatch');
  assert.equal(r.mode, 'default');
  assert.deepEqual(rec.calls, [{ mode: 'default', abort: true }]);
});

test('复审 PROBE1 后续：点「保持原档」再发话，按原档干净重连，引擎报原档、没有放开能力', async () => {
  const fake = fakeClaude();
  const native = nativeSession(fake);
  const starting = native.start(); starting.catch(() => undefined);
  for (let i = 0; i < 20 && !fake.made.length; i++) await new Promise(r => setImmediate(r));
  native.keepLaunchPermissionMode('default', { abort: true });
  fake.made[0].finish();
  await assert.rejects(starting);
  const again = native.reconnect();
  for (let i = 0; i < 20 && fake.made.length < 2; i++) await new Promise(r => setImmediate(r));
  assert.equal(fake.made.length, 2, '重连起了新进程');
  const second = fake.made[1];
  assert.ok(!second.launchArgs.includes('bypassPermissions'), second.launchArgs.join(' '));
  second.initialization = { current_permission_mode: 'default' };
  second.finish();
  await again;
  assert.equal(native.runtime.connection, 'connected');
  assert.equal(native.runtime.permissionMode, 'default');
  assert.equal(native.runtime.bypassAvailable, false);
  await native.close();
});
