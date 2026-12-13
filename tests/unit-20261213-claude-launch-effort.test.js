'use strict';
// #2578：会话里 /effort 切到 auto / ultracode 后记录照存，休眠唤醒、重启恢复把记录带回启动参数，
// --effort 只认五档 → 「Unsupported Claude effort」，会话再也起不来。启动前统一换算，不阻断启动。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { buildClaudeNativeArgs, resolveClaudeLaunchEffort } = require('../core/claude-native-launch');

// 本机 CLI 的 --help 列了 --effort 却没列出可选值（或探测缓存是空的）时，档位原样往下传——真机出事时就是这样。
const HELP = ['--model <model>', '--effort <level>  Effort level for the session', '--permission-mode <mode>', '--settings <file>',
  '--mcp-config <configs...>', '--strict-mcp-config', '--add-dir <directories...>', '--session-id <uuid>', '--resume [value]'].join('\n');

function loadHelpers(t) {
  const load = Module._load;
  Module._load = function (id, ...args) { return id === 'node-pty' ? { spawn() { throw Error('No PTY'); } } : load.call(this, id, ...args); };
  let helpers;
  try { helpers = require('../core/session-manager')._private; } finally { Module._load = load; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-launch-effort-'));
  const home = path.join(root, 'home'), cwd = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(cwd, { recursive: true });
  const prior = process.env.CLAUDE_HUB_DATA_DIR, noMax = process.env.CLAUDE_HUB_NO_EFFORT_MAX;
  process.env.CLAUDE_HUB_DATA_DIR = root;
  delete process.env.CLAUDE_HUB_NO_EFFORT_MAX;
  t.after(() => {
    if (prior === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prior;
    if (noMax !== undefined) process.env.CLAUDE_HUB_NO_EFFORT_MAX = noMax;
    fs.rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(require('../core/codeagent-capabilities'), 'readHelp', () => HELP);
  return { helpers, cwd, env: { CLAUDE_CONFIG_DIR: home, USERPROFILE: root } };
}
const effortOf = args => { const i = args.indexOf('--effort'); return i < 0 ? null : args[i + 1]; };

test('card (native) Claude wake/restore: recorded auto / ultracode / missing / invalid effort still launches', t => {
  const { helpers, cwd, env } = loadHelpers(t);
  const launch = effort => helpers.createNativeClaudeDriver('wake-' + String(effort), 'claude', {
    model: 'opus', lazyStart: true, fastMode: false, mcpProfile: 'none', claudeConnectionValues: {},
    resumeCCSessionId: '3a432daf-7436-4531-a823-123456789abc', ...(effort === undefined ? {} : { effort }),
  }, cwd, env, false).options.launchArgs;
  assert.equal(effortOf(launch('auto')), null, 'auto：不带 --effort，引擎不带参数起来就是 auto');
  assert.equal(effortOf(launch('ultracode')), 'max', 'ultracode：按启动参数能给的最高档 max');
  assert.equal(effortOf(launch(undefined)), 'max', '缺省：Hub 默认 max');
  assert.equal(effortOf(launch('banana')), 'max', '非法值：落回默认档，不阻断唤醒');
  assert.equal(effortOf(launch('high')), 'high', '对照：五档原样带上');
  assert.equal(effortOf(launch('xhigh')), 'xhigh');
});

test('PTY Claude launch uses the same conversion (auto no longer silently becomes max)', t => {
  const { helpers, cwd, env } = loadHelpers(t);
  const cmd = effort => helpers.buildClaudePtyLaunch('pty-' + effort, 'claude', { model: 'opus', fastMode: false, mcpProfile: 'none', effort },
    cwd, env, {}).cmd;
  assert.doesNotMatch(cmd('auto'), /--effort/);
  assert.match(cmd('ultracode'), /--effort max/);
  assert.match(cmd('banana'), /--effort max/);
  assert.match(cmd('medium'), /--effort medium/);
});

const pick = ({ effort, record, notice }) => ({ effort, record, notice });
test('conversion table: launch value, what the session records (effort chip), and the notice', () => {
  assert.deepEqual(pick(resolveClaudeLaunchEffort('high')), { effort: 'high', record: 'high', notice: '' });
  assert.deepEqual(pick(resolveClaudeLaunchEffort(' MAX ')), { effort: 'max', record: 'max', notice: '' });
  assert.deepEqual(pick(resolveClaudeLaunchEffort('auto')), { effort: null, record: 'auto', notice: '' });
  assert.deepEqual(pick(resolveClaudeLaunchEffort(undefined)), { effort: 'max', record: undefined, notice: '' });
  assert.deepEqual(pick(resolveClaudeLaunchEffort(null)), { effort: 'max', record: undefined, notice: '' });
  assert.deepEqual(pick(resolveClaudeLaunchEffort('')), { effort: 'max', record: undefined, notice: '' });
  const ultra = resolveClaudeLaunchEffort('ultracode');
  assert.equal(ultra.effort, 'max'); assert.equal(ultra.record, 'max');
  assert.match(ultra.notice, /ultracode.*max 启动.*重新选 ultracode/);
  const bad = resolveClaudeLaunchEffort('banana');
  assert.equal(bad.effort, 'max'); assert.equal(bad.record, undefined);
  assert.match(bad.notice, /「banana」不能用于启动 Claude，这次按 max 启动/);
  assert.ok(resolveClaudeLaunchEffort('x'.repeat(200)).notice.length < 120, '超长值截断，不把整串塞进提示');
});

test('builder: undefined effort is omitted; a genuinely invalid launch value is still rejected', () => {
  assert.equal(effortOf(buildClaudeNativeArgs({ model: 'opus' })), null);
  assert.equal(effortOf(buildClaudeNativeArgs({ model: 'opus', effort: null })), null);
  assert.equal(effortOf(buildClaudeNativeArgs({ model: 'opus', effort: 'high' })), 'high');
  assert.throws(() => buildClaudeNativeArgs({ model: 'opus', effort: 'auto' }), /Unsupported Claude effort/);
  assert.throws(() => buildClaudeNativeArgs({ model: 'opus', effort: 'banana' }), /Unsupported Claude effort/);
});

test('in-place CLI relaunch: auto keeps no --effort; ultracode relaunches at max, chip record follows, notice is shown', t => {
  const { cwd, env } = loadHelpers(t);
  const managerModule = require('../core/session-manager'), config = require('../core/hub-config');
  config.clearConfigCache(); managerModule.clearSessionManagerConfigCache();
  t.after(() => { config.clearConfigCache(); managerModule.clearSessionManagerConfigCache(); });
  for (const [effort, flag, recorded] of [['auto', null, 'auto'], ['ultracode', 'max', 'max'], ['high', 'high', 'high']]) {
    const commands = [], notices = [];
    const info = { id: 'relaunch-' + effort, kind: 'claude', currentModel: { id: 'opus' }, fastMode: false, mcpProfile: 'none', cwd, effort };
    const manager = Object.create(managerModule.SessionManager.prototype);
    manager.sessions = new Map([[info.id, { info, pty: { options: { env }, write: cmd => commands.push(cmd) } }]]);
    manager.emit = (event, payload) => { if (event === 'session-notice') notices.push(payload.message); };
    manager.hubRulesSystemPrompt = () => null;
    assert.equal(manager.relaunchCli(info.id), true, effort);
    const match = /--effort (\S+)/.exec(commands[0]);
    assert.equal(match ? match[1] : null, flag, effort);
    assert.equal(info.effort, recorded, effort);
    assert.equal(notices.some(n => /ultracode/.test(n)), effort === 'ultracode', effort);
    assert.equal(notices.some(n => /不支持 --effort/.test(n)), false, 'auto 不再被说成 CLI 不支持 --effort');
  }
});
