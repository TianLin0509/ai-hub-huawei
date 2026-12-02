'use strict';
// id 换绑（/clear）、停止只经宿主（stopCurrent，本分支没有适配器自带的进程树结束）、同 id 启动参数、
// 会话记录尾部与待发箱游标、终端就绪判断与引导页 / 确认框按键、只能在终端做的命令、无人值守会话自动核对、
// 结构化驱动的同 id 兜底、绑定层的压缩与后台任务。
// 移植自 upstream 同名测试；进程树（core/channel/process-tree 另有单测）、「问一下」旁支、热切模型等用例不移植。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');

// 隔离数据目录：本文件里构建驱动、写诊断都只落在临时目录。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-claude-data-'));
process.env.CLAUDE_HUB_DATA_DIR = DATA_DIR;

const adapter = require('../core/channel/adapters/claude');
const { summarizeTail, readClaudeTranscriptTail, humanText } = require('../core/claude-native-tail');
const { ClaudeNativeSession } = require('../core/claude-native-session');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'channel-claude-'));
const user = (text, extra = {}) => ({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: text }, ...extra });
const toolUse = (id, name) => ({ type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] } });
const toolResult = (id, text = 'ok', isError = false) => ({ type: 'user', uuid: randomUUID(),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] } });
const say = text => ({ type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', content: [{ type: 'text', text }] } });
const slugOf = cwd => path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');

// ── nativeId 与 /clear 换绑 ─────────────────────────────────────────────
test('nativeId prefers the bound ccSessionId and rejects non-UUID values', () => {
  const id = randomUUID();
  assert.equal(adapter.nativeId({ ccSessionId: id }), id);
  assert.equal(adapter.nativeId({ nativeRuntime: { providerSessionId: id } }), id);
  assert.equal(adapter.nativeId({ resumeCCSessionId: id }), id);
  assert.equal(adapter.nativeId({ ccSessionId: 'not-a-uuid' }), null);
  assert.equal(adapter.nativeId(null), null);
});

test('conversation_reset rebinds the structured session to the id the engine actually uses next', async t => {
  const s = new ClaudeNativeSession({ id: 'reset-test', executable: process.execPath,
    commandArgs: [path.join(__dirname, 'fixtures/claude-stream.js'), '--fixture=hold'], closeTimeoutMs: 300, exitConfirmTimeoutMs: 30_000 });
  t.after(() => s.close());
  const from = s.sessionId;
  const hint = randomUUID();
  const next = randomUUID();
  const changes = [];
  const ctx = { onIdChange: (id, detail) => changes.push({ id, ...detail }) };
  const off = adapter.bindIdChange(ctx, s);
  assert.equal(adapter.bindIdChange(ctx, s), off, '重复绑定不重复通知');
  // reset 之前别的 id 的帧仍当外来帧丢弃
  const diagnostics = [];
  s.on('diagnostic', d => diagnostics.push(d));
  s.message({ type: 'system', subtype: 'status', uuid: randomUUID(), session_id: randomUUID() });
  assert.equal(s.sessionId, from);
  assert.ok(diagnostics.some(d => d.type === 'foreign-session'));
  s.message({ type: 'conversation_reset', new_conversation_id: hint, trigger: 'clear', uuid: hint, session_id: from });
  assert.equal(s.sessionId, from, 'reset 帧本身不换 id，等引擎下一帧给出真实 id');
  s.message({ type: 'system', subtype: 'init', uuid: randomUUID(), session_id: next, model: 'haiku' });
  assert.equal(s.sessionId, next);
  assert.equal(s.runtime.providerSessionId, next);
  assert.equal(s.options.resumeSessionId, next, '之后重连 / 兜底按新 id 恢复');
  assert.equal(s.options.fork, false);
  assert.deepEqual(changes, [{ id: next, from, trigger: 'clear' }]);
  // 换绑后再来别的 id 又是外来帧
  s.message({ type: 'system', subtype: 'status', uuid: randomUUID(), session_id: randomUUID() });
  assert.equal(s.sessionId, next);
  // 解绑后不再通知
  off();
  s.emit('session-id-changed', { from: next, to: randomUUID(), trigger: 'clear' });
  assert.equal(changes.length, 1);
});

test('bindIdChange ignores handles without events or a ctx without onIdChange', () => {
  assert.equal(typeof adapter.bindIdChange({ onIdChange() {} }, null), 'function');
  assert.equal(typeof adapter.bindIdChange({}, new EventEmitter()), 'function');
});

test('a restored journal keeps working after /clear: finished old-id submissions are skipped, open ones still refuse', () => {
  const { digest } = require('../core/claude-native-session');
  const old = randomUUID();
  const now = randomUUID();
  const content = [{ type: 'text', text: '/clear' }];
  const saved = status => ({ submissionId: randomUUID(), providerSessionId: old, content, promptFingerprint: digest(content), status });
  const ok = new ClaudeNativeSession({ id: 'restore', resumeSessionId: now, restoredRecords: [saved('completed')] });
  assert.equal(ok.records.size, 0);
  assert.throws(() => new ClaudeNativeSession({ id: 'restore2', resumeSessionId: now, restoredRecords: [saved('submitting')] }),
    /different Claude session/);
});

// ── 停止：本分支一律经宿主 ────────────────────────────────────────────────
test('stopStructured / stopPty delegate to the host stopCurrent and never touch the handle themselves', async () => {
  for (const method of ['stopStructured', 'stopPty']) {
    const calls = [];
    const handle = { pid: 500, close: async () => calls.push('close'), kill: () => calls.push('kill') };
    let asked = 0;
    const out = await adapter[method]({ handle, stopCurrent: async o => { calls.push('stopCurrent'); asked = o.timeoutMs; } });
    assert.equal(out.ok, true, method);
    assert.equal(out.sourceConfirmedStopped, true, method);
    assert.deepEqual(out.survivors, []);
    assert.deepEqual(calls, ['stopCurrent'], method + '：适配器不直接关会话对象、不自己结束进程');
    assert.ok(asked >= 1500 && asked <= 8000, method + ' stopCurrent 时限 ' + asked);
    assert.deepEqual(out.trace.map(x => x.step), ['stop-requested', 'core-stopped']);
    assert.equal(out.trace[0].root, 500);
  }
  // 自定义时限照传（不低于 1.5 秒下限）
  let asked = 0;
  await adapter.stopStructured({ handle: null, stopCurrent: async o => { asked = o.timeoutMs; } }, { timeoutMs: 3000 });
  assert.ok(asked > 1500 && asked <= 3000, String(asked));
});

test('without a host stop capability the adapter fails honestly (no blind process-tree killing)', async () => {
  const calls = [];
  const handle = { pid: 501, close: async () => calls.push('close'), kill: () => calls.push('kill') };
  await assert.rejects(adapter.stopStructured({ handle }), e => e.code === 'CLAUDE_STOP_UNSUPPORTED');
  await assert.rejects(adapter.stopPty({ handle: null }), e => e.code === 'CLAUDE_STOP_UNSUPPORTED');
  assert.deepEqual(calls, []);
  // 宿主停失败：原样抛给控制器
  await assert.rejects(adapter.stopPty({ handle, stopCurrent: async () => { throw new Error('host refused'); } }), /host refused/);
});

test('every stop attempt is noted in diagnostics/channel-claude-stop.jsonl under the ctx data dir', async () => {
  const dataDir = tmp();
  await adapter.stopStructured({ sessionId: 's-ok', dataDir, handle: { pid: 9 }, stopCurrent: async () => {} });
  await assert.rejects(adapter.stopPty({ sessionId: 's-bad', dataDir, handle: null }));
  const rows = fs.readFileSync(path.join(dataDir, 'diagnostics', 'channel-claude-stop.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r => [r.sessionId, r.channel, r.ok]), [['s-ok', 'structured', true], ['s-bad', 'pty', false]]);
  assert.match(rows[1].error, /stopCurrent/);
  assert.ok(Array.isArray(rows[0].trace) && rows[0].elapsedMs >= 0);
  // 没有 dataDir 时不写、不报错
  await adapter.stopStructured({ handle: null, stopCurrent: async () => {} });
});

// ── 启动：同 id、禁分支 ───────────────────────────────────────────────────
test('startPty asks for a same-id resume and refuses a launch that came up under another id', async () => {
  const id = randomUUID();
  const seen = [];
  const ctx = { info: { ccSessionId: id }, relaunchPty: async options => { seen.push(options); return { pid: 1, launch: { sessionId: id } }; } };
  await adapter.startPty(ctx, {});
  assert.deepEqual(seen[0], { resumeId: id, channelHandoffId: id, attach: false });
  ctx.relaunchPty = async () => ({ pid: 1, launch: { sessionId: randomUUID() } });
  await assert.rejects(adapter.startPty(ctx, { resumeId: id }), /不一致/);
  // 宿主重开后 info 绑定到了别的 id（分支）同样拒绝
  const forked = { info: { ccSessionId: id }, relaunchPty: async () => { forked.info = { ccSessionId: randomUUID() }; return { pid: 1 }; } };
  await assert.rejects(adapter.startPty(forked, { resumeId: id }), /不一致/);
  await assert.rejects(adapter.startPty({ info: {} }, {}), /明确的 Claude 会话 ID/);
  // 句柄给不出启动 id 时，不拿会话信息里的旧 id 放行，按交接失败处理
  await assert.rejects(adapter.startPty({ info: { ccSessionId: id }, relaunchPty: async () => ({ pid: 1 }) }, {}), e => e.code === 'CLAUDE_LAUNCH_ID_UNKNOWN');
  // 终端句柄带 channelLaunchSessionId（session-manager 建终端时写上）即可通过
  await adapter.startPty({ info: { ccSessionId: id }, relaunchPty: async () => ({ pid: 1, channelLaunchSessionId: id }) }, {});
});

test('startStructured resumes the same id, never forks, and wires the id-change listener', async () => {
  const id = randomUUID();
  const handle = Object.assign(new EventEmitter(), { sessionId: id });
  const changes = [];
  const ctx = { info: { ccSessionId: id }, onIdChange: next => changes.push(next),
    relaunchStructured: async options => { assert.deepEqual(options, { resumeId: id, sameIdFallback: true, fork: false }); return handle; } };
  assert.equal(await adapter.startStructured(ctx, {}), handle);
  const next = randomUUID();
  handle.emit('session-id-changed', { from: id, to: next, trigger: 'clear' });
  assert.deepEqual(changes, [next]);
  await assert.rejects(adapter.startStructured({ info: {} }, {}), /明确的 Claude 会话 ID/);
  const other = Object.assign(new EventEmitter(), { sessionId: randomUUID() });
  await assert.rejects(adapter.startStructured({ info: { ccSessionId: id }, relaunchStructured: async () => other }, {}), /不一致/);
});

test('buildClaudePtyLaunch honours channelHandoffId: --resume when history exists, --session-id otherwise, never --fork-session', () => {
  const home = tmp();
  const cwd = tmp();
  const { buildClaudePtyLaunch } = require('../core/session-manager')._private;
  const env = { CLAUDE_CONFIG_DIR: home };
  const id = randomUUID();
  const opts = { model: 'haiku', channelHandoffId: id, forkCCSessionId: randomUUID(), useContinue: true };
  const cv = { CLAUDE_BACKEND: 'subscription' };
  let launch = buildClaudePtyLaunch('s1', 'claude', opts, cwd, env, cv);
  assert.equal(launch.sessionId, id);
  assert.match(launch.cmd, new RegExp('--session-id ' + id));
  assert.doesNotMatch(launch.cmd, /--fork-session|--continue|--resume/);
  fs.mkdirSync(path.join(home, 'projects', slugOf(cwd)), { recursive: true });
  fs.writeFileSync(path.join(home, 'projects', slugOf(cwd), id + '.jsonl'), JSON.stringify(user('hi')) + '\n');
  launch = buildClaudePtyLaunch('s1', 'claude', opts, cwd, env, cv);
  assert.match(launch.cmd, new RegExp('--resume ' + id));
  assert.doesNotMatch(launch.cmd, /--fork-session|--session-id/);
  assert.throws(() => buildClaudePtyLaunch('s1', 'claude', { model: 'haiku', channelHandoffId: 'bad' }, cwd, env, cv), /明确的 Claude 会话 ID/);
});

test('structured session started for a not-yet-written id uses --session-id instead of a failing --resume', async () => {
  const home = tmp();
  const id = randomUUID();
  const seen = [];
  const fakeClient = options => {
    seen.push(options.launchArgs);
    const client = new EventEmitter();
    client.start = async () => { throw Object.assign(new Error('stop here'), { code: 'TEST_STOP' }); };
    client.close = async () => {};
    return client;
  };
  const make = extra => new ClaudeNativeSession({ id: 'same-id', resumeSessionId: id, cwd: tmp(), env: { CLAUDE_CONFIG_DIR: home },
    clientFactory: fakeClient, ...extra });
  await assert.rejects(make({ sameIdFallback: true }).start(), /stop here/);
  await assert.rejects(make({}).start(), /stop here/);
  assert.deepEqual(seen[0].slice(-2), ['--session-id', id]);
  assert.deepEqual(seen[1].slice(-2), ['--resume', id], '没开同 id 兜底时行为不变');
});

test('createNativeClaudeDriver: a channel-structured launch keeps the same id with same-id fallback; plain sessions do not', t => {
  const home = tmp(); const cwd = tmp(); const id = randomUUID();
  const { createNativeClaudeDriver } = require('../core/session-manager')._private;
  const env = { CLAUDE_CONFIG_DIR: home };
  // 协议替身：不去找本机真实的 Claude Code（结构化启动要它的可执行文件），构建驱动时也不启动任何进程。
  const prevFixture = process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE;
  process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE = path.join(__dirname, 'fixtures', 'claude-stream.js');
  t.after(() => { if (prevFixture === undefined) delete process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE; else process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE = prevFixture; });
  const driver = createNativeClaudeDriver('s-native', 'claude', { model: 'opus[1m]', effort: 'low', resumeCCSessionId: id,
    channelRuntime: 'structured', channelPrimary: 'structured', channelStructured: true, permissionMode: 'plan' }, cwd, env, false);
  assert.equal(driver.sessionId, id);
  assert.equal(driver.options.sameIdFallback, true);
  assert.equal(driver.options.structured, true);
  assert.equal(driver.options.fork, false);
  assert.equal(driver.options.permissionMode, 'plan');
  const plain = createNativeClaudeDriver('s-plain', 'claude', { model: 'opus[1m]', effort: 'low', resumeCCSessionId: id }, cwd, env, false);
  assert.notEqual(plain.options.sameIdFallback, true);
  assert.notEqual(plain.options.structured, true);
  assert.equal(plain.options.launchArgs[plain.options.launchArgs.indexOf('--model') + 1], 'opus[1m]');
});

test('createNativeClaudeDriver: handback to structured adopts the terminal model/permission and writes the dedicated egress', t => {
  const home = tmp(); const cwd = tmp(); const dataDir = tmp(); const id = randomUUID();
  const prev = { data: process.env.CLAUDE_HUB_DATA_DIR, fixture: process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE };
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE = path.join(__dirname, 'fixtures', 'claude-stream.js');
  t.after(() => {
    if (prev.data === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev.data;
    if (prev.fixture === undefined) delete process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE; else process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE = prev.fixture;
  });
  const { createNativeClaudeDriver } = require('../core/session-manager')._private;
  const slug = path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
  fs.mkdirSync(path.join(home, 'projects', slug), { recursive: true });
  fs.writeFileSync(path.join(home, 'projects', slug, id + '.jsonl'), [
    { type: 'user', permissionMode: 'plan', message: { role: 'user', content: 'x' } },
    { type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-5-5', content: [] } },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  const env = { CLAUDE_CONFIG_DIR: home };
  const egress = { HTTPS_PROXY: 'http://127.0.0.1:1' };
  const driver = createNativeClaudeDriver('s-handback', 'claude', { model: 'opus[1m]', effort: 'low', resumeCCSessionId: id,
    channelRuntime: 'structured', channelPrimary: 'structured', channelStructured: true, claudeNetworkEnv: egress }, cwd, env, false);
  const args = driver.options.launchArgs;
  assert.equal(args[args.indexOf('--model') + 1], 'claude-sonnet-5-5', 'terminal /model is carried back');
  assert.equal(driver.options.permissionMode, 'plan', 'terminal Shift+Tab mode is carried back');
  assert.equal(driver.sessionId, id);
  const overlay = JSON.parse(fs.readFileSync(driver.options.settingsFile, 'utf8'));
  assert.equal(overlay.env?.HTTPS_PROXY, egress.HTTPS_PROXY, 'structured process uses the account dedicated egress');
  // 普通会话：不读终端记录、覆盖层不写专线（与接线前一致）。
  const plain = createNativeClaudeDriver('s-plain2', 'claude', { model: 'opus[1m]', effort: 'low', resumeCCSessionId: id, claudeNetworkEnv: egress }, cwd, env, false);
  assert.equal(plain.options.launchArgs[plain.options.launchArgs.indexOf('--model') + 1], 'opus[1m]');
  const plainOverlay = JSON.parse(fs.readFileSync(plain.options.settingsFile, 'utf8'));
  assert.notEqual(plainOverlay.env?.HTTPS_PROXY, egress.HTTPS_PROXY);
});

// ── 会话记录尾部 ───────────────────────────────────────────────────────────
test('humanText keeps only what the user typed', () => {
  assert.equal(humanText(user('你好')), '你好');
  assert.equal(humanText(user([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }])), 'ab');
  assert.equal(humanText(user('<command-name>/clear</command-name>')), null);
  assert.equal(humanText(user('<local-command-stdout>x</local-command-stdout>')), null);
  assert.equal(humanText(user('[Request interrupted by user]')), null);
  assert.equal(humanText(user('meta', { isMeta: true })), null);
  assert.equal(humanText(user('side', { isSidechain: true })), null);
  assert.equal(humanText(user('bg', { origin: { kind: 'task-notification' } })), null);
  assert.equal(humanText(toolResult('t1')), null);
});

test('summarizeTail: a tool_use with no result after the last user message is dangling', () => {
  const rows = [user('first'), toolUse('t1', 'Bash'), toolResult('t1'), say('done'), user('second'), toolUse('t2', 'Bash')];
  const tail = summarizeTail(rows);
  assert.deepEqual(tail.userTexts, ['first', 'second']);
  assert.deepEqual(tail.danglingTool, { id: 't2', name: 'Bash', input: {}, interrupted: false });
});

test('summarizeTail: an interrupted tool result still counts as result-unknown; finished tools do not', () => {
  const interrupted = summarizeTail([user('go'), toolUse('t1', 'Write'), toolResult('t1', '[Request interrupted by user for tool use]', true)]);
  assert.deepEqual(interrupted.danglingTool, { id: 't1', name: 'Write', input: {}, interrupted: true });
  assert.equal(summarizeTail([user('go'), toolUse('t1', 'Bash'), toolResult('t1', 'exit 1', true), say('failed')]).danglingTool, null);
  // 更早被打断的工具，用户已经在后面的话里处理过：不再报
  assert.equal(summarizeTail([user('go'), toolUse('t1', 'Bash'), user('换个做法'), say('ok')]).danglingTool, null);
});

test('readClaudeTranscriptTail reads only the tail, drops the partial first and unterminated last line', () => {
  const dir = tmp();
  const file = path.join(dir, 'x.jsonl');
  const filler = say('x'.repeat(2000));
  const lines = [];
  for (let i = 0; i < 50; i++) lines.push(JSON.stringify(filler));
  lines.push(JSON.stringify(user('最后一句')));
  lines.push(JSON.stringify(toolUse('t9', 'Bash')));
  fs.writeFileSync(file, lines.join('\n') + '\n' + '{"type":"user","message":{"role":"us');
  const tail = readClaudeTranscriptTail(file, { maxBytes: 8000 });
  assert.deepEqual(tail.userTexts, ['最后一句']);
  assert.equal(tail.danglingTool.id, 't9');
  assert.deepEqual(readClaudeTranscriptTail(path.join(dir, 'missing.jsonl')).userTexts, []);
  assert.deepEqual(readClaudeTranscriptTail(null), { userTexts: [], userEntries: [], danglingTool: null, file: null });
});

test('adapter.transcriptTail locates the jsonl from the session id and config dir', async () => {
  const home = tmp();
  const cwd = tmp();
  const id = randomUUID();
  fs.mkdirSync(path.join(home, 'projects', slugOf(cwd)), { recursive: true });
  fs.writeFileSync(path.join(home, 'projects', slugOf(cwd), id + '.jsonl'),
    [user('问一句'), toolUse('tool-a', 'Bash')].map(r => JSON.stringify(r)).join('\n') + '\n');
  const tail = await adapter.transcriptTail({ info: { ccSessionId: id, claudeConfigDir: home, cwd } });
  assert.deepEqual(tail.userTexts, ['问一句']);
  assert.deepEqual(tail.danglingTool, { id: 'tool-a', name: 'Bash', input: {} });
  // transcriptPath 只在文件名就是当前 id 时采用（/clear 换 id 后旧路径作废）
  assert.equal(adapter.historyFile({ info: { ccSessionId: id, transcriptPath: 'C:/x/' + randomUUID() + '.jsonl', claudeConfigDir: home, cwd } }),
    path.join(home, 'projects', slugOf(cwd), id + '.jsonl'));
  assert.equal(adapter.historyFile({ info: {} }), null);
  assert.deepEqual(await adapter.transcriptTail({ info: {} }), { userTexts: [], messages: [], userEntries: [], complete: false, danglingTool: null });
});

test('transcriptTail danglingTool carries the tool input so the controller can judge safe redo', async () => {
  const dir = tmp();
  const id = '11111111-2222-4333-8444-555555555555';
  const file = path.join(dir, id + '.jsonl');
  const rows = [
    { type: 'user', uuid: 'u1', timestamp: new Date().toISOString(), message: { role: 'user', content: '跑一下' } },
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm publish' } }] } },
  ];
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const tail = await adapter.transcriptTail({ info: { ccSessionId: id, transcriptPath: file } });
  assert.deepEqual(tail.danglingTool, { id: 't1', name: 'Bash', input: { command: 'npm publish' } });
});

// ── 终端就绪与遮挡 ─────────────────────────────────────────────────────────
test('ptyScreenReady needs the input box and footer, and is blocked only by a dialog that comes after it', () => {
  const box = '╭────╮\n│ > \n╰────╯\n  ⏵⏵ bypass permissions on (shift+tab to cycle)';
  assert.equal(adapter.ptyScreenReady(box), true);
  assert.equal(adapter.ptyScreenReady('❯ \n? for shortcuts'), true);
  assert.equal(adapter.ptyScreenReady('Loading...'), false);
  assert.equal(adapter.ptyScreenReady('❯ 1. No, exit\n  2. Yes, I trust this folder\nEnter to confirm'), false);
  assert.equal(adapter.ptyScreenReady('> \n? for shortcuts\nNot logged in · Please run /login'), false);
  // 累积字节流里残留的旧信任框不挡：输入框底栏在它之后
  assert.equal(adapter.ptyScreenReady('Yes, I trust this folder\n... \n❯ \n? for shortcuts'), true);
  assert.equal(adapter.ptyScreenReady(''), false);
});

test('prelude walks the bypass-permissions confirmation one key at a time and leaves the trust dialog alone', () => {
  const head = 'WARNING: Claude Code running in Bypass Permissions mode\n';
  assert.deepEqual(adapter.prelude(head + '❯ 1. No, exit\n  2. Yes, I accept'), { keys: '\x1b[B', id: 'claude-bypass-down' });
  assert.deepEqual(adapter.prelude(head + '❯ 1. No, exit\n  2. Yes, I accept\n  1. No, exit\n❯ 2. Yes, I accept'), { keys: '\r', id: 'claude-bypass-accept' });
  assert.equal(adapter.prelude(head + '❯ 2. Yes, I accept\n...\n❯ \n? for shortcuts'), null, '已经进到输入框就不再按');
  assert.equal(adapter.prelude('Do you trust the files in this folder?\n❯ 1. Yes, I trust this folder'), null);
  assert.equal(adapter.prelude('> \n? for shortcuts'), null);
});

test('ready(pty) presses prelude keys (as strings) then waits for the input box', async () => {
  const head = 'WARNING: Bypass Permissions mode\n';
  let screen = 'Loading';
  const written = [];
  const ctx = { screenText: () => screen, writeRaw: key => {
    written.push(key);
    screen += key === '\x1b[B' ? '\n  1. No, exit\n❯ 2. Yes, I accept' : '\n❯ \n? for shortcuts';
  } };
  setTimeout(() => { screen = head + '❯ 1. No, exit\n  2. Yes, I accept'; }, 50);
  await adapter.ready(ctx, 'pty');
  assert.deepEqual(written, ['\x1b[B', '\r']);
});

test('ready(structured) waits for the engine handshake and rejects a disconnected session', async () => {
  await adapter.ready({ handle: { start: async () => {}, runtime: { connection: 'connected' } } }, 'structured');
  await assert.rejects(adapter.ready({ handle: { start: async () => {}, runtime: { connection: 'disconnected', reason: 'x' } } }, 'structured'), /未连上/);
  await assert.rejects(adapter.ready({ handle: null }, 'structured'), /还没建立/);
  await assert.rejects(adapter.ready({ handle: { start: async () => { throw new Error('handshake failed'); } } }, 'structured'), /handshake failed/);
});

// ── 首次引导页（账号目录缺 .claude.json）────────────────────────────────
// 屏幕文本取自真机抓屏
const THEME_PAGE = ' Choose the text style that looks best with your terminal\n To change this later, run /theme\n\n'
  + '     Auto (match terminal)\n     Dark mode\n     Light mode\n     Dark mode (colorblind-friendly)\n'
  + '     Light mode (colorblind-friendly)\n     Dark mode (ANSI colors only)\n     Light mode (ANSI colors only)\n'
  + ' ❯ ✔ AI Hub · 冷白   custom\n\n  Syntax theme: GitHub (ctrl+t to disable)\n';

test('prelude accepts the first-run theme page with Enter and fails fast on the login-method page', () => {
  const theme = adapter.prelude(THEME_PAGE);
  assert.equal(theme.keys, '\r');
  assert.equal(theme.id, 'claude-onboarding-theme'); assert.equal(theme.maxRetries, 1);
  assert.equal(adapter.prelude(THEME_PAGE + '\n❯ \n? for shortcuts'), null, '主题页之后已到输入框');
  assert.match(adapter.prelude(THEME_PAGE + '\n Security notes\n Press Enter to continue…').id, /^claude-onboarding-continue/);
  const login = adapter.prelude(THEME_PAGE + '\n Select login method:\n ❯ 1. Claude account with subscription');
  assert.equal(login.code, 'CLAUDE_ONBOARDING_REQUIRED');
  assert.match(login.fail, /还没在终端里完成首次引导/);
});

test('ready(pty) presses Enter on the theme page only once and reports onboarding immediately', async () => {
  let screen = THEME_PAGE;
  const written = [];
  const ctx = { screenText: () => screen, writeRaw: key => {
    written.push(key);
    setTimeout(() => { screen += '\n❯ \n? for shortcuts'; }, 900); // 画面晚于一个轮询周期才刷新
  } };
  await adapter.ready(ctx, 'pty');
  assert.deepEqual(written, ['\r'], '画面没刷新前不重复按');

  const started = Date.now();
  await assert.rejects(adapter.ready({ screenText: () => THEME_PAGE + '\n Select login method:\n', writeRaw: () => {} }, 'pty'),
    err => err.code === 'CLAUDE_ONBOARDING_REQUIRED');
  assert.ok(Date.now() - started < 2000, '不干等到超时');
});

test('ready(pty) under controller-managed prelude only judges readiness and never presses keys', async () => {
  let screen = THEME_PAGE;
  const written = [];
  setTimeout(() => { screen += '\n❯ \n? for shortcuts'; }, 300);
  await adapter.ready({ preludeManaged: true, screenText: () => screen, writeRaw: k => written.push(k) }, 'pty');
  assert.deepEqual(written, []);
  await assert.rejects(adapter.ready({ preludeManaged: true, screenText: () => 'Select login method:\n', writeRaw: () => {} }, 'pty'),
    err => err.code === 'CLAUDE_ONBOARDING_REQUIRED');
});

test('ready(pty) stops once the controller leaves the managed window, the terminal handle changes, or the signal aborts', async () => {
  const ctx = { preludeManaged: true, pty: { id: 1 }, screenText: () => 'Loading', writeRaw: () => {} };
  setTimeout(() => { ctx.preludeManaged = false; }, 300);
  const started = Date.now();
  await assert.rejects(adapter.ready(ctx, 'pty'), err => err.code === 'CLAUDE_READY_CANCELLED');
  assert.ok(Date.now() - started < 2000);
  const ctx2 = { pty: { id: 1 }, screenText: () => 'Loading', writeRaw: () => {} };
  setTimeout(() => { ctx2.pty = { id: 2 }; }, 300);
  await assert.rejects(adapter.ready(ctx2, 'pty'), err => err.code === 'CLAUDE_READY_CANCELLED');
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  await assert.rejects(adapter.ready({ signal: ac.signal, screenText: () => 'Loading', writeRaw: () => {} }, 'pty'), err => err.code === 'CLAUDE_READY_CANCELLED');
});

test('theme page is recognized from the 12-line visible tail even when the title has scrolled out', () => {
  const tail = '     Light mode (colorblind-friendly)\n     Dark mode (ANSI colors only)\n     Light mode (ANSI colors only)\n'
    + '     AI Hub · 冷白   custom\n\n ╌╌╌╌╌╌╌╌╌╌\n  1  function greet() {\n  2 -  console.log("Hello, World!");\n'
    + '  2 +  console.log("Hello, Claude!");\n  3  }\n ╌╌╌╌╌╌╌╌╌╌\n  Syntax theme: Monokai Extended (ctrl+t to disable)\n';
  const action = adapter.prelude(tail);
  assert.equal(action && action.id, 'claude-onboarding-theme');
  assert.equal(action.keys, '\r');
  assert.equal(adapter.ptyScreenReady(tail), false);
});

test('「把自动模式设为默认」询问：光标在 Yes 先下移、在 No 回车，未处理前不算就绪', () => {
  const base = '❯  \n────\n⏵⏵ bypass permissions on (shift+tab to cycle)\n────\n Make auto mode your default permission mode?'
    + ' Auto mode lets Claude handle permission prompts automatically.\n\n';
  const onYes = base + ' ❯ Yes, set auto mode as my default permission mode\n   No, keep bypass permissions\n';
  const onNo = base + '   Yes, set auto mode as my default permission mode\n ❯ No, keep bypass permissions\n';
  assert.equal(adapter.ptyScreenReady(onYes), false);
  assert.deepEqual([adapter.prelude(onYes).keys, adapter.prelude(onYes).id], ['\x1b[B', 'claude-auto-mode-down']);
  assert.deepEqual([adapter.prelude(onNo).keys, adapter.prelude(onNo).id], ['\r', 'claude-auto-mode-keep']);
  assert.equal(adapter.ptyScreenReady(onNo + '\n❯ \n⏵⏵ bypass permissions on (shift+tab to cycle)\n'), true, '框关掉后输入框重画在后面即就绪');
});

// ── 待发箱游标 ────────────────────────────────────────────────────────────
test('transcriptCursor + transcriptTail({cursor}) only report user messages written after the cursor', async () => {
  const home = tmp(); const cwd = tmp(); const id = randomUUID();
  const dir = path.join(home, 'projects', slugOf(cwd)); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  const at = iso => ({ timestamp: iso });
  fs.writeFileSync(file, [user('同一句话', at('2026-01-01T00:00:00Z')), say('ok')].map(r => JSON.stringify(r)).join('\n') + '\n');
  const ctx = { info: { ccSessionId: id, claudeConfigDir: home, cwd } };
  const cursor = adapter.transcriptCursor(ctx);
  assert.equal(cursor.file, file);
  assert.equal(cursor.offset, fs.statSync(file).size);
  assert.equal(cursor.sessionId, id);
  assert.equal(cursor.type, 'claude-jsonl');
  let tail = await adapter.transcriptTail(ctx, { cursor });
  assert.deepEqual(tail.userTexts, [], '游标之前的同一句话不算已送达');
  fs.appendFileSync(file, JSON.stringify(user('同一句话', at(new Date(cursor.at + 50).toISOString()))) + '\n');
  tail = await adapter.transcriptTail(ctx, { cursor });
  assert.deepEqual(tail.userTexts, ['同一句话']);
  assert.equal(tail.complete, true);
  assert.equal(tail.messages.length, 1);
  assert.equal(tail.messages[0].text, '同一句话');
  assert.ok(tail.messages[0].id && tail.messages[0].ts > 0 && tail.messages[0].sourceIndex >= cursor.offset);
  assert.equal(tail.messages[0].clientSubmissionId, null);
  assert.deepEqual(tail.userEntries.map(e => e.text), ['同一句话']);
  assert.ok(tail.userEntries[0].at > 0);
  assert.deepEqual((await adapter.transcriptTail(ctx, { since: cursor })).userTexts, ['同一句话']);
  // 结构化提交：jsonl 里的 uuid 就是 Hub 记的 userMessageId，带出提交号（一对一确认）
  const uuid = tail.messages[0].id;
  const withRecords = { ...ctx, structured: { records: new Map([['sub-1', { submissionId: 'sub-1', userMessageId: uuid }]]) } };
  assert.equal((await adapter.transcriptTail(withRecords, { cursor })).messages[0].clientSubmissionId, 'sub-1');
  // 游标之后、但时间早于发出时刻的条目不算（防止时序错乱的旧行被认作这次发出的）
  fs.appendFileSync(file, JSON.stringify(user('旧时间', at('2026-01-01T00:00:01Z'))) + '\n');
  tail = await adapter.transcriptTail(ctx, { cursor });
  assert.deepEqual(tail.userTexts, ['同一句话']);
  // /clear 换了文件：新文件全部算游标之后
  const next = randomUUID();
  fs.writeFileSync(path.join(dir, next + '.jsonl'), JSON.stringify(user('新对话', at(new Date(cursor.at + 100).toISOString()))) + '\n');
  tail = await adapter.transcriptTail({ info: { ccSessionId: next, claudeConfigDir: home, cwd } }, { cursor });
  assert.deepEqual(tail.userTexts, ['新对话']);
  assert.equal(tail.complete, true);
  // 还没有会话记录时游标为空文件
  assert.deepEqual(adapter.transcriptCursor({ info: {} }).offset, 0);
});

test('transcriptTail({cursor}) marks history it cannot trust as incomplete (truncated, rewritten, half-written, bad rows)', async () => {
  const NL = '\n';
  const home = tmp(); const cwd = tmp(); const id = randomUUID();
  const dir = path.join(home, 'projects', slugOf(cwd)); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(file, JSON.stringify(user('a')) + NL + JSON.stringify(say('b')) + NL);
  const ctx = { info: { ccSessionId: id, claudeConfigDir: home, cwd } };
  const cursor = adapter.transcriptCursor(ctx);
  // 写到一半的最后一行
  fs.appendFileSync(file, '{"type":"user","mess');
  assert.equal((await adapter.transcriptTail(ctx, { cursor })).complete, false);
  // 坏行
  fs.appendFileSync(file, 'age":1}' + NL + 'not json' + NL);
  assert.equal((await adapter.transcriptTail(ctx, { cursor })).complete, false);
  // 被截短（游标位置超过当前长度）
  fs.writeFileSync(file, JSON.stringify(user('a')) + NL);
  let tail = await adapter.transcriptTail(ctx, { cursor });
  assert.equal(tail.complete, false);
  assert.deepEqual(tail.messages, []);
  assert.equal(tail.userEntries, null, '控制器据 null 判「可能没送到」');
  // 控制器当前的 {since} 写法同样认
  assert.equal((await adapter.transcriptTail(ctx, { since: cursor })).complete, false);
  // 游标属于另一段对话（不同目录）
  const other = { ...cursor, sessionId: randomUUID(), file: path.join(tmp(), 'x.jsonl') };
  const foreign = await adapter.transcriptTail(ctx, { cursor: other });
  assert.equal(foreign.complete, false);
  assert.equal(foreign.userEntries, null);
  // 没给游标：最近若干条，complete 表示找到了记录
  tail = await adapter.transcriptTail(ctx, {});
  assert.deepEqual(tail.userTexts, ['a']);
  assert.equal(tail.complete, true);
});

// ── 终端里改过的模型与权限（尾部读取工具）────────────────────────────────
test('latestRuntime / resumeModel: keep the same-family alias, adopt a family switched in the terminal', () => {
  const { latestRuntime, resumeModel } = require('../core/claude-native-tail');
  const rows = [
    { type: 'user', permissionMode: 'bypassPermissions', message: { role: 'user', content: 'a' } },
    { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [] } },
    { type: 'user', permissionMode: 'plan', message: { role: 'user', content: 'b' } },
    { type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-5-5', content: [] } },
    { type: 'assistant', message: { role: 'assistant', model: '<synthetic>', content: [] } },
  ];
  assert.deepEqual(latestRuntime(rows), { model: 'claude-sonnet-5-5', permissionMode: 'plan' });
  assert.equal(latestRuntime([...rows, { type: 'user', permissionMode: 'auto', message: { role: 'user', content: 'c' } }]).permissionMode, 'auto', '终端里切到 auto 也带回');
  assert.equal(latestRuntime([...rows, { type: 'user', permissionMode: 'rm -rf', message: { role: 'user', content: 'c' } }]).permissionMode, 'plan', '非法值不收');
  assert.equal(resumeModel('opus[1m]', 'claude-opus-5-5'), 'opus[1m]', '同家族保留 1M 写法');
  assert.equal(resumeModel('opus[1m]', 'claude-sonnet-5-5'), 'claude-sonnet-5-5');
  assert.equal(resumeModel('haiku', null), 'haiku');
});

// ── /clear 换 id 同步到 Hub ───────────────────────────────────────────────
test('claude-native-binding: a session-id change rebinds info, drops the stale transcript path and rekeys the channel lock', () => {
  const { bindClaudeNativeSession } = require('../core/claude-native-binding');
  const driver = new EventEmitter();
  driver.historyPath = () => null;
  driver.runtime = { connection: 'unstarted', state: 'idle' };
  const info = { id: 'h1', kind: 'claude', ccSessionId: 'old', transcriptPath: 'C:/x/old.jsonl' };
  const rekeys = [];
  const manager = new EventEmitter();
  const controller = { onIdChange: (id, key) => rekeys.push([id, key]) };
  Object.assign(manager, { sessions: new Map([['h1', { pty: driver, info }]]), _toPublic: i => ({ ...i }),
    _channelKey: (id, kind, i) => 'claude:' + i.ccSessionId, _refreshOpenIdentity: () => {},
    _channelController: controller, getChannelController: () => controller, isChannelManaged: () => true });
  bindClaudeNativeSession(manager, 'h1', driver);
  const next = randomUUID();
  driver.emit('session-id-changed', { from: 'old', to: next, trigger: 'clear' });
  assert.equal(info.ccSessionId, next);
  assert.equal(info.transcriptPath, undefined);
  assert.deepEqual(rekeys, [['h1', 'claude:' + next]]);
});

test('binding publishes compact completion and the live background-task count', () => {
  const { bindClaudeNativeSession } = require('../core/claude-native-binding');
  const driver = new EventEmitter();
  driver.historyPath = () => null;
  driver.runtime = { connection: 'unstarted', state: 'idle', epoch: 1 };
  driver.sessionId = randomUUID();
  const info = { id: 'h2', kind: 'claude', transcriptPath: 'C:/x/a.jsonl' };
  const manager = new EventEmitter();
  Object.assign(manager, { sessions: new Map([['h2', { pty: driver, info }]]), _toPublic: i => ({ ...i }), _refreshOpenIdentity: () => {},
    noteAgentTurnStarted() {}, noteAgentTurnFinished() {} });
  const compacted = [];
  manager.on('native-agent-compacted', event => compacted.push(event));
  bindClaudeNativeSession(manager, 'h2', driver);
  driver.emit('item', { message: { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 42006 } } });
  assert.equal(compacted.length, 1);
  assert.equal(compacted[0].trigger, 'manual');
  assert.equal(compacted[0].preTokens, 42006);
  assert.equal(compacted[0].transcriptPath, 'C:/x/a.jsonl');
  assert.ok(info.lastCompactedAt > 0);
  driver.emit('item', { message: { type: 'assistant', message: { content: [] } } });
  assert.equal(compacted.length, 1, '普通帧不算压缩');
  driver.emit('state', { providerSessionId: driver.sessionId, state: 'running', backgroundTasks: [{ id: 't1' }, { id: 't2' }] });
  assert.equal(info.nativeBackgroundTasks, 2);
});

// ── 结构化下不支持的命令 ───────────────────────────────────────────────────
test('unsupportedInStructured flags terminal-only commands (list from a real 2.1.322 probe)', () => {
  for (const cmd of ['login', 'logout', 'theme', 'terminal-setup', 'vim', 'resume', 'permissions', 'status', 'memory', 'hooks', 'exit']) {
    assert.equal(adapter.unsupportedInStructured('/' + cmd), true, cmd);
  }
  assert.equal(adapter.unsupportedInStructured('/rewind'), true, '终端回退选择器');
  assert.equal(adapter.unsupportedInStructured('/config model=haiku'), false);
  assert.equal(adapter.unsupportedInStructured('/mcp'), false);
  assert.equal(adapter.unsupportedInStructured('/clear'), false);
  assert.equal(adapter.unsupportedResult("/theme isn't available in this environment."), true);
  assert.equal(adapter.unsupportedResult('OK'), false);
  assert.equal(adapter.unsupportedInStructured('  /LOGIN now'), true);
  assert.equal(adapter.unsupportedInStructured('/compact'), false);
  assert.equal(adapter.unsupportedInStructured('please /login'), false);
  assert.equal(adapter.unsupportedInStructured(''), false);
});

test('「!命令」只在用户亲手输入、且 ! 后是 ASCII 命令字符时转终端', () => {
  assert.equal(adapter.unsupportedInStructured('!git status', null, { source: 'user' }), true);
  assert.equal(adapter.unsupportedInStructured('! ls', null, { source: 'user' }), true);
  assert.equal(adapter.unsupportedInStructured('!git status', null, { source: 'group' }), false, '群聊 / 自动来源不当 bash 模式');
  assert.equal(adapter.unsupportedInStructured('!注意这个 bug', null, { source: 'user' }), false, '中文普通话照常发给模型');
  assert.equal(adapter.unsupportedInStructured('!git status'), false, '没有来源按普通话处理');
});

test('structuredBlockedReason keeps only unresolved pickers on the terminal (dedicated egress is supported)', () => {
  assert.equal(adapter.structuredBlockedReason({ claudeNetworkEnv: { HTTPS_PROXY: 'x' } }), null);
  assert.match(adapter.structuredBlockedReason({ resumePicker: true }), /选择/);
  assert.match(adapter.structuredBlockedReason({ useContinue: true }), /选择/);
  assert.equal(adapter.structuredBlockedReason({}), null);
  assert.deepEqual(adapter.structuredEligibility({}), { ok: true });
});

// ── 无人值守的结构化会话重连后不永远卡在「待核对」 ─────────────────────────
test('autonomous structured session reconnect: no dangling tool → auto-reconciled and usable; dangling tool → stays unknown with the tool name', async () => {
  const make = async (rows, extra = {}) => {
    const home = tmp(); const cwd = tmp(); const id = randomUUID();
    fs.mkdirSync(path.join(home, 'projects', slugOf(cwd)), { recursive: true });
    fs.writeFileSync(path.join(home, 'projects', slugOf(cwd), id + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const client = new EventEmitter();
    client.start = async () => ({});
    client.initialization = {};
    client.close = async () => {};
    client.control = async () => { throw new Error('no control in test'); };
    const s = new ClaudeNativeSession({ id: 'auto', resumeSessionId: id, cwd, env: { CLAUDE_CONFIG_DIR: home }, autonomous: true, structured: true,
      restoredRuntime: { state: 'running', epoch: 1, ownerPid: process.pid }, clientFactory: () => client, ...extra });
    s.on('action-error', () => {});
    assert.equal(s.unreconciled, true);
    await s.start();
    return s;
  };
  const clean = await make([user('跑一下'), toolUse('t1', 'Bash'), toolResult('t1', 'ok'), say('完成')]);
  assert.equal(clean.unreconciled, false, '没有悬空工具：自动核对放行');
  assert.equal(clean.runtime.state, 'idle');
  const dangling = await make([user('跑一下'), toolUse('t2', 'Write')]);
  assert.equal(dangling.unreconciled, true, '有悬空工具：停下等人确认');
  assert.match(dangling.runtime.reason, /Write 可能执行了一半/);
  await clean.close(); await dangling.close();
});

// ── 只读工具被打断不标「结果不明」 ───────────────────────────────────────
test('interrupted read-only tools are safe to redo; writes and side-effecting Bash still mark result-unknown', () => {
  const { isReadOnlyTool } = require('../core/claude-native-tail');
  const bash = (id, command) => ({ type: 'assistant', uuid: randomUUID(),
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  assert.equal(summarizeTail([user('看下'), toolUse('r1', 'Read')]).danglingTool, null);
  assert.equal(summarizeTail([user('看下'), toolUse('g1', 'Grep'), toolResult('g1', '[Request interrupted by user for tool use]', true)]).danglingTool, null);
  assert.equal(summarizeTail([user('看下'), bash('b1', 'git status')]).danglingTool, null);
  assert.equal(summarizeTail([user('看下'), bash('b2', 'ls -la')]).danglingTool, null);
  assert.deepEqual(summarizeTail([user('改'), bash('b3', 'git status && rm -rf build')]).danglingTool, { id: 'b3', name: 'Bash', input: { command: 'git status && rm -rf build' }, interrupted: false });
  { const d = summarizeTail([user('改'), toolUse('w1', 'Write')]).danglingTool; assert.deepEqual([d.id, d.name, d.interrupted], ['w1', 'Write', false]); }
  // 只读与写入混在同一段回答里：报写入那一个
  assert.equal(summarizeTail([user('改'), toolUse('e1', 'Edit'), toolUse('r2', 'Read')]).danglingTool.id, 'e1');
  for (const cmd of ['ls > a.txt', 'git push', 'node -e x', 'git log | tee x', 'git diff; rm x']) assert.equal(isReadOnlyTool('Bash', { command: cmd }), false, cmd);
});

test('结构化中断时 CLI 写的拒绝文案也算被打断：工具结果不明', () => {
  const rows = [
    { type: 'user', uuid: 'u', message: { role: 'user', content: [{ type: 'text', text: '跑一下' }] } },
    { type: 'assistant', uuid: 'a', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tb', name: 'Bash', input: { command: 'node -e "x"' } }] } },
    { type: 'user', uuid: 'r', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tb', is_error: true,
      content: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed." }] } },
    { type: 'user', uuid: 'i', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } },
  ];
  const tail = summarizeTail(rows);
  assert.equal(tail.danglingTool && tail.danglingTool.id, 'tb');
  assert.equal(tail.danglingTool.interrupted, true);
});
