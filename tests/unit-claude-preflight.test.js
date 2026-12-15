'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const preflight = require('../main/claude-preflight');
const stream = require('../main/claude-stream-client');

beforeEach(stream._resetFlagSupport);
afterEach(stream._resetFlagSupport);

function options(runner, command = 'C:/node.exe', args = ['C:/npm/cli.js']) {
  return {
    config: { companyCli: true, claudeBackend: 'proxy' },
    baseEnv: { PATH: 'original', CLAUDECODE: 'parent', HUB_BRIDGE_ID: 'parent' },
    applySessionPath(env) { env.PATH = 'managed'; },
    locator: {
      quick(id, { env }) { return { id, path: env.PATH }; },
      launchFor(id, candidate) {
        assert.equal(id, 'claude');
        assert.deepEqual(candidate, { id, path: 'managed' });
        return { command, args };
      },
    },
    runner,
  };
}

test('Claude 新建和选中共用在途及已完成的同一份帮助，npm 前缀、隐藏窗口和输入关闭与正式启动一致', async () => {
  const calls = [];
  let closed = 0;
  const opts = options((file, args, settings, done) => {
    calls.push({ file, args, settings, done });
    return { stdin: { end() { closed++; } } };
  });
  const first = preflight.prepareClaudeCapabilities(opts);
  const again = preflight.prepareClaudeCapabilities(opts);
  const launch = () => stream.supportedOptionalFlags('C:/node.exe', {}, opts.runner, Date.now(), ['C:/npm/cli.js']);
  const joined = launch();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'C:/node.exe');
  assert.deepEqual(calls[0].args, ['C:/npm/cli.js', '--help']);
  assert.equal(calls[0].settings.windowsHide, true);
  assert.equal(calls[0].settings.env.CLAUDECODE, undefined);
  assert.equal(calls[0].settings.env.HUB_BRIDGE_ID, undefined);
  assert.equal(opts.baseEnv.PATH, 'original');
  assert.equal(closed, 1);
  calls[0].done(null, '  --include-hook-events  details');
  for (const result of [first, again, joined, launch()]) assert.deepEqual(await result, ['--include-hook-events']);
  assert.equal(calls.length, 1);
});

test('Claude 执行体或入口脚本切换后各读一次，原生版无脚本前缀', async () => {
  const argv = [];
  const runner = (file, args, settings, done) => { argv.push([file, ...args]); done(null, '--help'); };
  await preflight.prepareClaudeCapabilities(options(runner));
  await preflight.prepareClaudeCapabilities(options(runner, 'C:/node.exe', ['D:/cli.js']));
  await preflight.prepareClaudeCapabilities(options(runner, 'D:/node.exe', ['D:/cli.js']));
  await preflight.prepareClaudeCapabilities(options(runner, 'D:/claude.exe', []));
  assert.deepEqual(argv, [
    ['C:/node.exe', 'C:/npm/cli.js', '--help'], ['C:/node.exe', 'D:/cli.js', '--help'],
    ['D:/node.exe', 'D:/cli.js', '--help'], ['D:/claude.exe', '--help'],
  ]);
});

test('提前检查失败不妨碍正式启动重新读取，失败期间重复选择也不会重复探测', async () => {
  for (const error of [null, new Error('timed out')]) {
    stream._resetFlagSupport();
    let calls = 0;
    const opts = options((_file, _args, _settings, done) => {
      if (++calls === 1) done(error, ''); else done(null, '--forward-subagent-text');
    });
    await preflight.prepareClaudeCapabilities(opts);
    await preflight.prepareClaudeCapabilities(opts);
    assert.equal(calls, 1);
    const result = await stream.supportedOptionalFlags('C:/node.exe', {}, opts.runner, Date.now(), ['C:/npm/cli.js']);
    assert.deepEqual(result, ['--forward-subagent-text']);
    assert.equal(calls, 2);
  }
});

test('正式启动在预读结束前加入，失败后用会话环境探测一次，多个启动仍共享结果', async () => {
  const calls = [];
  const opts = options((_file, _args, settings, done) => {
    calls.push({ env:settings.env, done });
    if (calls.length > 1) done(null, '--include-hook-events');
  });
  const probe = preflight.prepareClaudeCapabilities(opts);
  const launch = () => stream.supportedOptionalFlags('C:/node.exe', {PATH:'user'}, opts.runner, Date.now(), ['C:/npm/cli.js']);
  const results = [launch(),launch()];
  assert.equal(calls.length,1);
  calls[0].done(new Error('failed preflight'), '');
  assert.deepEqual(await probe, []);
  for (const result of results) assert.deepEqual(await result, ['--include-hook-events']);
  assert.equal(calls.length,2);
  assert.equal(calls[1].env.PATH,'user');
});

test('非公司版、终端、测试夹具和只能经壳启动的 Claude 均不派生预检进程', async () => {
  let calls = 0;
  const opts = options((_file, _args, _settings, done) => { calls++; done(null, '--help'); });
  await preflight.prepareClaudeCapabilities({ ...opts, config: { companyCli: false } });
  await preflight.prepareClaudeCapabilities({ ...opts, config: { ...opts.config, structuredPrimaryByKind: { claude: false } } });
  await preflight.prepareClaudeCapabilities({ ...opts, baseEnv: { CLAUDE_HUB_CLAUDE_STREAM_FIXTURE: 'fake' } });
  opts.locator.launchFor = () => ({ command: 'claude.cmd', shell: 'cmd' });
  await assert.rejects(preflight.prepareClaudeCapabilities(opts), /Claude Code/);
  assert.equal(calls, 0);
});

test('预检 IPC 只调度 Claude，返回不等待帮助输出，不触发账号预检', async t => {
  const requests = new Map();
  const probe = t.mock.method(preflight, 'prepareClaudeCapabilities', () => new Promise(() => {}));
  const auth = t.mock.fn();
  const generic = t.mock.method(require('../core/codeagent-capabilities'), 'prepareForKind', async () => {});
  require('../main/ipc/session-handlers').registerSessionIpc({ on() {}, handle: (name, fn) => requests.set(name, fn) }, {
    sessionManager: {}, prepareLaunchAuth: auth,
  });
  const prepare = requests.get('session:prepare-launch-auth');
  for (const kind of ['codex', 'claude-resume', 'claude']) {
    assert.deepEqual(await prepare({}, { kind, capabilitiesOnly: true }), { ok: true });
  }
  assert.equal(probe.mock.callCount(), 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(auth.mock.callCount(), 0);
  assert.equal(generic.mock.callCount(), 0);
  await prepare({}, { kind: 'codex', launchProfile: 'existing' });
  assert.deepEqual(auth.mock.calls[0].arguments, ['codex', { launchProfile: 'existing' }]);
  assert.equal(generic.mock.callCount(), 1);
});
