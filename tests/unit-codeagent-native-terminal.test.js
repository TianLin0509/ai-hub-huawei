'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { nativeTerminal, NATIVE_TERMINAL, reopenTerminal } = require('../core/codeagent-native-terminal');
const config = require('../core/codeagent-config');
const { createTaskModeSelection } = require('../renderer/launch-task-mode');
const { taskRules, normalizeTaskMode } = require('../core/task-mode');
const cwd = __dirname;
const command = path.resolve(cwd, "agent's files & tools", 'codeagent.cmd');
const cfg = {
  DEFAULT_CONFIG_ENV: config.DEFAULT_CONFIG_ENV, commandHead: config.commandHead,
  resolveCodeAgentConfig: () => ({ command, configDir: 'hub-pool' }),
  commandFile: cmd => cmd, configDirSource: () => 'ignored-inherited-env',
};

test('原生只给本机 CodeAgent 显式选择，切回双档及新开继续使用原设置', () => {
  const modes = createTaskModeSelection({ defaults: { codeagent: { taskMode: 'standard' } } });
  assert.equal(modes.initial('codeagent'), 'standard');
  for (const kind of ['claude', 'codex', 'deepseek', 'pi', 'codeagent-resume', 'powershell']) {
    assert.equal(modes.pick(kind, 'native'), false);
  }
  assert.equal(modes.pick('codeagent', 'native'), true);
  assert.equal(modes.current('codeagent'), 'native');
  assert.equal(modes.initial('codeagent'), 'standard');
  assert.equal(normalizeTaskMode('native'), '');
  assert.ok(!taskRules({ kind: 'codeagent', taskMode: 'native' }, null));
  modes.pick('codeagent', 'lean');
  assert.equal(modes.current('codeagent'), 'lean');
  assert.equal(createTaskModeSelection().current('codeagent'), 'lean');
});

test('独立终端只执行主进程找到的 CLI，保留目录、不转交模型、工具、权限、草稿或自带命令', () => {
  const args = { cwd, workspaceLabel: 'demo', workspaceDraft: true, createRequestId: 'r-1',
    model: 'pool', permissionMode: 'danger', hubTools: ['x'], systemPrompt: 'text', mcpProfile: 'test',
    prompt: 'a command', title: 'injected', command: 'injected', env: { FOO: 1 },
    [NATIVE_TERMINAL]: { args: ['unsafe'] } };
  const { kind, opts } = nativeTerminal(args, { PATH: 'user' }, cfg);
  assert.equal(kind, 'powershell');
  assert.deepEqual(Object.keys(opts).sort(), ['createRequestId','cwd','title','workspaceDraft','workspaceLabel']);
  assert.equal(opts.cwd, cwd);
  assert.equal(opts.createRequestId, 'r-1');
  assert.match(opts.title, /CodeAgent.*原生/);
  assert.deepEqual(opts[NATIVE_TERMINAL].args, ['-NoLogo','-NoProfile','-Command',"& '" + command.replace("'", "''") + "'"]);
  assert.deepEqual(opts[NATIVE_TERMINAL].env, { PATH: 'user' });
  assert.ok(!JSON.stringify(opts).includes('user'));
  assert.ok(!JSON.stringify(opts).includes('unsafe'));
});

test('原生隔离 Hub 上下文，保留系统环境及用户明确配置的 CLI 目录，不污染父进程', () => {
  const env = { Path: 'usr', USERPROFILE: cwd, [cfg.DEFAULT_CONFIG_ENV]: 'dir',
    aI_HuB_SESSION_ID: 'parent', HUB_BRIDGE_SESSION_PASS: 'drop', Electron_Run_As_Node: '1',
    CLAUDE_HUB_CLI: 'custom', AI_HUB_CODEAGENT_CONFIG_DIR: 'tmp' };
  const before = { ...env };
  const get = c => nativeTerminal({ cwd }, env, c).opts[NATIVE_TERMINAL].env;
  assert.deepEqual(get(cfg), { Path: 'usr', USERPROFILE: cwd });
  assert.deepEqual(get({ ...cfg, configDirSource: () => 'inherited-user-env' }),
    { Path: 'usr', USERPROFILE: cwd, [cfg.DEFAULT_CONFIG_ENV]: 'dir' });
  assert.deepEqual(env, before);
});

test('原生重开从可信配置重新生成命令，不记忆命令行，普通终端不受影响', () => {
  const saved = { id: 'saved', kind: 'powershell', cwd, nativeCodeAgent: true, args: ['BAD'], env: { FOO: 'evil' } };
  assert.deepEqual(reopenTerminal({ ...saved, nativeCodeAgent: false }, {}, cfg), {});
  assert.deepEqual(reopenTerminal({ ...saved, kind: 'codeagent' }, {}, cfg), {});
  const next = reopenTerminal(saved, { HOME: 'ok' }, cfg);
  assert.deepEqual(next[NATIVE_TERMINAL], nativeTerminal({ cwd }, { HOME: 'ok' }, cfg).opts[NATIVE_TERMINAL]);
  assert.throws(() => reopenTerminal(saved, {}, { ...cfg, commandFile: () => '' }), /未找到/);
  assert.equal(JSON.stringify(next), '{}');
});

test('找不到命令或目录时明确失败，远程、受限、续接、团队场景不能转成原生', () => {
  for (const key of ['codeagentRemote','meetingId','purpose','hubTeamMember','codeagentMemberCard',
    'workspaceGuard','readOnly','memberReadOnly','resumeCCSessionId','forkCCSessionId','id']) {
    assert.throws(() => nativeTerminal({ cwd, [key]: true }, {}, cfg), /本机独立/);
  }
  for (const missing of ['', '.', __filename]) assert.throws(() => nativeTerminal({ cwd: missing }, {}, cfg), /目录/);
  assert.throws(() => nativeTerminal({ cwd }, {}, { ...cfg, commandFile: () => '' }), /未找到 CodeAgent/);
});
