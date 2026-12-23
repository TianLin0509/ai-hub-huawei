'use strict';
// #3056 第二个问题：问问 Hub 用了装了但没登录的 Claude Code，直接把英文 "Not logged in · Please run /login" 甩给用户。
// 期望：认出「没登录」，换下一个工具；都不行就用白话说明是哪个工具没登录，并标 needLogin（界面给登录 / 安装按钮）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createHelpAskEngine, manualFile, notLoggedIn } = require('../core/help-ask/engine');

const CLAUDE_HELP = '-p, --print --tools --permission-mode --strict-mcp-config --no-session-persistence --max-turns --settings';
function engineWith(t, { found, run }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'help-ask-auth-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return createHelpAskEngine({
    dataDir, edition: 'member', env: {}, getConfig: () => ({}), runtime: null,
    findCommand: id => found[id] || null, resolveCodeAgent: () => ({ command: found.codeagent || null }),
    runOnce: async opts => (opts.args[0] === '--help' || opts.args[1] === '--help') ? { code: 0, stdout: CLAUDE_HELP } : run(opts),
    manualPath: () => manualFile('member'),
  });
}

test('没装 CodeAgent、Claude Code 没登录：不甩英文原文，白话说明并给安装 CodeAgent 的出口', async t => {
  const engine = engineWith(t, { found: { claude: 'C:/fake/claude.cmd' }, run: () => ({ code: 1, stdout: 'Not logged in · Please run /login' }) });
  const r = await engine.ask({ question: '怎么改默认模型？' });
  assert.equal(r.ok, false);
  assert.equal(r.needLogin, true);
  assert.equal(r.codeagentMissing, true);
  assert.doesNotMatch(r.error, /Not logged in|Please run/i, '不把英文原文给用户');
  assert.match(r.error, /Claude Code 装了但还没登录/);
  assert.match(r.error, /一键安装 CodeAgent/);
});

test('Claude Code 没登录、Codex 能答：换到 Codex 照常作答', async t => {
  const engine = engineWith(t, { found: { claude: 'C:/fake/claude.cmd', codex: 'C:/fake/codex.cmd' },
    run: opts => /claude/.test(opts.command) ? { code: 1, stdout: 'Not logged in · Please run /login' } : { code: 0, stdout: '这是 Codex 的回答' } });
  const r = await engine.ask({ question: '怎么改默认模型？' });
  assert.equal(r.tried?.[0]?.auth, true, '记下 Claude Code 是因为没登录才跳过');
  if (r.ok) assert.equal(r.engine, 'codex');
  else assert.doesNotMatch(r.error, /Claude Code 装了但还没登录/, '不是全都没登录时不套这句');
});

test('认法：常见的未登录 / 鉴权失败文字都算，网络和限流不算', () => {
  for (const s of ['Not logged in · Please run /login', 'Invalid API key · Please run /login', '401 Unauthorized', 'authentication_error', '未登录']) assert.equal(notLoggedIn(Error(s)), true, s);
  for (const s of ['network timeout', 'rate limit exceeded', 'model not found']) assert.equal(notLoggedIn(Error(s)), false, s);
});

test('快审 P1：用户手动选了 Claude Code、所选和默认的都没登录——同样白话说明，不甩英文', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'help-ask-auth-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  require('../core/feature-agent-choice').save?.(dataDir, 'help', { kind: 'claude' });
  const choice = require('../core/feature-agent-choice');
  const orig = choice.resolve;
  choice.resolve = (d, f) => (d === dataDir && f === 'help' ? { selected: { kind: 'claude', model: 'm' } } : orig(d, f));
  t.after(() => { choice.resolve = orig; });
  const run = require('../core/feature-agent-run');
  const origRun = run.run;
  run.run = async () => { throw new Error('Not logged in · Please run /login'); };
  t.after(() => { run.run = origRun; });
  const engine = createHelpAskEngine({
    dataDir, edition: 'member', env: {}, getConfig: () => ({}), runtime: null,
    findCommand: id => (id === 'claude' ? 'C:/fake/claude.cmd' : null), resolveCodeAgent: () => ({ command: null }),
    runOnce: async opts => (opts.args[0] === '--help' || opts.args[1] === '--help') ? { code: 0, stdout: CLAUDE_HELP } : { code: 1, stdout: 'Not logged in · Please run /login' },
    manualPath: () => manualFile('member'),
  });
  const r = await engine.ask({ question: '怎么改默认模型？' });
  assert.equal(r.ok, false);
  assert.equal(r.needLogin, true);
  assert.doesNotMatch(r.error, /Not logged in/i);
});
