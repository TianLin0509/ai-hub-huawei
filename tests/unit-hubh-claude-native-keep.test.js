'use strict';
// Claude 原生层三方合并（P1）后必须保留的 HUB-H 改动，以及能力探测、权限档显式传参的回归。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const client = require('../main/claude-stream-client');
const { buildClaudeNativeArgs } = require('../core/claude-native-launch');
const { claudeTranscriptTurns } = require('../core/claude-native-transcript');
const { ClaudeNativeSession } = require('../core/claude-native-session');
const { createClaudeNativeWatcher } = require('../core/claude-native-watcher');

const NPM_CLI = path.join(__dirname, 'fixtures', 'claude-npm-cli.js');
const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test('keep 1: omitModel launches without --model; a missing model without omitModel still fails', () => {
  const base = { effort: null, permissionMode: 'default' };
  const args = buildClaudeNativeArgs({ ...base, omitModel: true });
  assert.ok(!args.includes('--model'));
  assert.deepEqual(args.slice(0, 2), ['--permission-mode', 'default']);
  assert.throws(() => buildClaudeNativeArgs({ ...base }), /Invalid Claude model/);
  assert.deepEqual(buildClaudeNativeArgs({ ...base, model: 'opus' }).slice(0, 2), ['--model', 'opus']);
});

test('keep 2: transcript turns append CodeAgent built-in command records in time order', () => {
  const record = { userMessageId: 'u1', submissionId: 'c1', text: 'hi', createdAt: 10, status: 'completed', finalText: 'ok', content: [] };
  const command = { id: 'cmd-1', role: 'command', text: '/clear', ts: 5 };
  const turns = claudeTranscriptTurns(Object.assign([record], { codeagentCommands: [command] }));
  assert.equal(turns[0], command, 'the earlier command record comes first');
  assert.ok(turns.some(turn => turn.role === 'user' && turn.id === 'u1'));
  assert.equal(claudeTranscriptTurns([record]).some(turn => turn.role === 'command'), false);
});

test('keep 2b: queued supplements stay marked on both user and assistant cards', () => {
  const record = { userMessageId: 'u1', submissionId: 'c1', text: 'more', createdAt: 10, status: 'completed', finalText: 'ok',
    content: [], queuedSupplement: true };
  const { captureClaudeMessage } = require('../core/claude-native-transcript');
  captureClaudeMessage(record, { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
  const turns = claudeTranscriptTurns([record]);
  assert.equal(turns.find(turn => turn.role === 'user').queuedSupplement, true);
  assert.equal(turns.find(turn => turn.role === 'assistant')?.queuedSupplement, true);
});

test('keep 3: cross-Hub ownership scans the .ai-hub-community data directory by default', async t => {
  const home = tmp('hubh-owner-');
  const control = path.join(home, '.ai-hub-community', 'control');
  fs.mkdirSync(control, { recursive: true });
  // The parent process is alive and is not this Hub, so the scan must read its session rows.
  fs.writeFileSync(path.join(control, process.ppid + '.json'), JSON.stringify({ pid: process.ppid }));
  const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = home; process.env.HOME = home;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  assert.equal(os.homedir(), home);
  const ownership = require('../core/native-session-ownership');
  let read = 0;
  await ownership.assertNoOtherHubOwner({ env: {}, nativeProvider: 'claude', id: 'mine' }, 'thread-1', async () => { read++; return []; })
    .catch(() => {});
  assert.ok(read >= 1, 'control files under .ai-hub-community were read');
  const source = fs.readFileSync(require.resolve('../core/native-session-ownership'), 'utf8');
  assert.ok(!source.includes("'.claude-session-hub'"), 'no fallback to the other product data directory');
  assert.ok(!source.includes('sharedBroker'), 'the removed shared broker exemption stays removed');
});

test('keep 4: assistant frames are not retained in an unbounded items map', async t => {
  const native = new ClaudeNativeSession({ id: 'keep4', executable: process.execPath, commandArgs: [NPM_CLI],
    env: { ...process.env, CLAUDE_FIXTURE_HELP_FLAGS: '' } });
  t.after(() => native.close());
  await native.submit('hello', { clientSubmissionId: 'k4' });
  const done = createClaudeNativeWatcher(native, { sid: 'keep4', submissionId: 'k4' });
  assert.equal((await done.wait()).status, 'completed');
  assert.equal(native.items, undefined);
});

test('keep 5: the --help probe runs for node + cli.js and is cached per executable + prefix', async () => {
  client._resetFlagSupport();
  const calls = [];
  const runner = (file, args, options, done) => { calls.push([file, ...args]); assert.equal(options.windowsHide, true);
    setImmediate(() => done(null, '  --include-hook-events   x\n')); };
  assert.deepEqual(await client.supportedOptionalFlags('node.exe', {}, runner, Date.now(), ['C:/npm/cli.js']), ['--include-hook-events']);
  assert.deepEqual(await client.supportedOptionalFlags('node.exe', {}, runner, Date.now(), ['C:/npm/cli.js']), ['--include-hook-events']);
  assert.deepEqual(calls, [['node.exe', 'C:/npm/cli.js', '--help']], 'probed once, with the CLI script before --help');
  await client.supportedOptionalFlags('node.exe', {}, runner, Date.now(), ['D:/other/cli.js']);
  assert.equal(calls.length, 2, 'another script behind the same node gets its own probe');
  client._resetFlagSupport();
});

async function startNpm(t, helpFlags, extra = {}) {
  const dir = tmp('hubh-npm-cli-');
  const log = path.join(dir, 'argv.jsonl');
  const c = new client.ClaudeStreamClient({ executable: process.execPath, commandArgs: [NPM_CLI],
    env: { ...process.env, CLAUDE_FIXTURE_HELP_FLAGS: helpFlags, CLAUDE_FIXTURE_LOG: log },
    closeTimeoutMs: 300, structured: true, launchArgs: ['--permission-mode', 'default'], ...extra });
  t.after(async () => { await c.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); });
  return { c, calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [] };
}

test('keep 5 (structured, npm form, end to end): an older CLI is probed and started without the flags it does not know', async t => {
  client._resetFlagSupport();
  const { c, calls } = await startNpm(t, '--include-hook-events');
  await c.start();
  assert.ok(calls().some(args => args.includes('--help')), 'the --help probe really ran against node + cli.js');
  assert.ok(c.proc.spawnargs.includes('--include-hook-events'));
  assert.ok(!c.proc.spawnargs.includes('--forward-subagent-text'), 'an unsupported optional flag is not passed');
  assert.equal(c.proc.spawnargs[1], NPM_CLI, 'cli.js stays right after node');
  client._resetFlagSupport();
});

test('keep 5 (structured, npm form): a CLI listing neither flag starts with none of them', async t => {
  client._resetFlagSupport();
  const { c } = await startNpm(t, '');
  await c.start();
  assert.ok(!c.proc.spawnargs.includes('--include-hook-events') && !c.proc.spawnargs.includes('--forward-subagent-text'));
  client._resetFlagSupport();
});

test('keep 5 (contrast): skipping the probe on the npm form passes both flags and the CLI refuses to start', async t => {
  client._resetFlagSupport();
  const { c, calls } = await startNpm(t, '', { skipOptionalFlagProbe: true, initializeTimeoutMs: 5000 });
  await assert.rejects(c.start());
  assert.ok(!calls().some(args => args.includes('--help')), 'only the explicit test flag skips the probe');
  assert.match(c.stderrTail || '', /unknown option/);
  client._resetFlagSupport();
});

// Snapshot of the transport arguments on main before the structured channel: switch-off launches must match it byte for byte.
const MAIN_STREAM_ARGS = ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
  '--verbose', '--replay-user-messages', '--include-partial-messages', '--permission-prompt-tool', 'stdio'];

test('switch-off snapshot: the legacy card pilot (npm form) spawns exactly the main arguments, with no probe', async t => {
  client._resetFlagSupport();
  const launchArgs = buildClaudeNativeArgs({ model: 'opus', effort: 'max', permissionMode: 'bypassPermissions', settingsFile: 'D:/x/s.json' });
  const { c, calls } = await startNpm(t, '--include-hook-events,--forward-subagent-text', { structured: undefined, launchArgs });
  await c.start();
  assert.deepEqual(c.proc.spawnargs, [process.execPath, NPM_CLI, ...MAIN_STREAM_ARGS,
    '--model', 'opus', '--effort', 'max', '--permission-mode', 'bypassPermissions', '--settings', 'D:/x/s.json']);
  assert.deepEqual(calls().filter(args => args.includes('--help')), [], 'no --help probe outside the structured channel');
  client._resetFlagSupport();
});

test('switch-off snapshot: the legacy card pilot through ClaudeNativeSession keeps the main arguments too', async t => {
  client._resetFlagSupport();
  const launchArgs = buildClaudeNativeArgs({ omitModel: true, effort: null, permissionMode: 'default' });
  const native = new ClaudeNativeSession({ id: 'snap', executable: process.execPath, commandArgs: [NPM_CLI], launchArgs,
    env: { ...process.env, CLAUDE_FIXTURE_HELP_FLAGS: '' } });
  t.after(() => native.close());
  await native.start();
  const spawned = native.client.proc.spawnargs;
  assert.deepEqual(spawned, [process.execPath, NPM_CLI, ...MAIN_STREAM_ARGS, '--permission-mode', 'default', '--session-id', native.sessionId]);
  client._resetFlagSupport();
});

test('switch-off snapshot: a caller without a permission mode keeps its arguments untouched (no mode added)', async t => {
  const { c } = await startNpm(t, '', { structured: undefined, launchArgs: ['--model', 'opus'] });
  await c.start();
  assert.deepEqual(c.proc.spawnargs, [process.execPath, NPM_CLI, ...MAIN_STREAM_ARGS, '--model', 'opus']);
});

test('switch-off snapshot: PTY launch arguments match main for representative options', () => {
  assert.deepEqual(buildClaudeNativeArgs({ model: 'opus', effort: 'max', permissionMode: 'bypassPermissions', settingsFile: 'D:/x/s.json',
    mcpConfigPaths: ['D:/x/m.json'], strictMcpConfig: true, addDirs: ['D:/a'], disableSlashCommands: false }),
  ['--model', 'opus', '--effort', 'max', '--permission-mode', 'bypassPermissions', '--settings', 'D:/x/s.json',
    '--mcp-config', 'D:/x/m.json', '--strict-mcp-config', '--add-dir', 'D:/a']);
  assert.deepEqual(buildClaudeNativeArgs({ omitModel: true, effort: null, permissionMode: 'default' }), ['--permission-mode', 'default']);
  assert.deepEqual(buildClaudeNativeArgs({ model: 'sonnet', effort: 'high', permissionMode: 'plan', appendSystemPromptFile: 'D:/p.md',
    noChrome: true, tools: ['Read', 'Bash'] }),
  ['--model', 'sonnet', '--effort', 'high', '--permission-mode', 'plan', '--append-system-prompt-file', 'D:/p.md',
    '--no-chrome', '--tools', 'Read,Bash']);
});

test('permission mode helper: launch args win, a given mode is appended, a required mode must exist', () => {
  assert.deepEqual(client.withPermissionMode(['--model', 'x'], { permissionMode: 'plan' }), ['--model', 'x', '--permission-mode', 'plan']);
  assert.deepEqual(client.withPermissionMode(['--permission-mode', 'acceptEdits'], { permissionMode: 'plan' }),
    ['--permission-mode', 'acceptEdits'], 'launch arguments already carrying a mode win');
  assert.deepEqual(client.withPermissionMode(['--permission-mode=default'], { requirePermissionMode: true }), ['--permission-mode=default']);
  assert.throws(() => client.withPermissionMode([], { requirePermissionMode: true }), /explicit permission mode/);
  assert.throws(() => client.withPermissionMode([], { permissionMode: 'bogus' }), /Unsupported Claude permission mode/);
});

test('permission mode (structured): the selected mode is explicit on the command line', async t => {
  client._resetFlagSupport();
  const { c } = await startNpm(t, '', { launchArgs: [], permissionMode: 'plan' });
  await c.start();
  const at = c.proc.spawnargs.indexOf('--permission-mode');
  assert.ok(at > 0 && c.proc.spawnargs[at + 1] === 'plan', 'spawned with --permission-mode plan');
  client._resetFlagSupport();
});

test('permission mode (structured): a launch without any mode refuses to start instead of letting the CLI pick auto', async t => {
  client._resetFlagSupport();
  const { c, calls } = await startNpm(t, '', { launchArgs: [] });
  await assert.rejects(c.start(), error => error.code === 'CLAUDE_PERMISSION_MODE');
  assert.ok(!calls().some(args => !args.includes('--help')), 'no Claude process was started');
  client._resetFlagSupport();
});
