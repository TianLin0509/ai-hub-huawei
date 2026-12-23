'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawnSync } = require('node:child_process');
const { codeAgentLoginDir } = require('./helpers/codeagent-login-dir');
const { teamStuckEnv, checkAssistantHome } = require('./helpers/team-stuck-env');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-stuck-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'test-home'), dir = path.join(home, '.cac');
  fs.mkdirSync(dir, { recursive: true });
  return { root, home, dir };
}

test('成员确认驱动在空目录、缺参数或指定其他目录时均拒绝启动', t => {
  const { root, home, dir } = fixture(t);
  const script = require.resolve('./e2e-team-stuck-permission-real');
  for (const args of [[], ['--codeagent-config', dir], ['--codeagent-config', root, '--on-test-machine'],
    ['--codeagent-config', dir, '--on-test-machine']]) {
    const result = spawnSync(process.execPath, [script, ...args], {
      windowsHide: true, timeout: 15000, encoding: 'utf8',
      env: { USERPROFILE: home, HOME: home, TEMP: root, TMP: root, SystemRoot: process.env.SystemRoot || '' },
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /未运行/);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.deepEqual(fs.readdirSync(root), ['test-home']);
  }
});

test('空白成员和指定登录成员都只用隔离主目录、替身并关闭助理，共用入口仅清本次记录', t => {
  const { root, home, dir } = fixture(t);
  const old = '11111111-1111-4111-8111-111111111111', own = '22222222-2222-4222-8222-222222222222';
  const project = path.join(dir, 'projects', 'test');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), '{}');
  fs.writeFileSync(path.join(project, old + '.jsonl'), '');
  const login = codeAgentLoginDir(null, {
    env: { USERPROFILE: home }, argv: ['node', 'test', '--codeagent-config', dir, '--on-test-machine'],
  });
  for (const grant of [null, login]) {
    const run = fs.mkdtempSync(path.join(root, 'run-'));
    const env = teamStuckEnv(run, grant);
    for (const name of ['HOME', 'USERPROFILE', 'CLAUDE_HUB_DATA_DIR', 'AI_HUB_SERVE_REGISTRY_DIR', 'CODEX_HOME']) {
      assert.ok(env[name].startsWith(run + path.sep));
    }
    assert.equal(env.CLAUDE_HUB_WELINK_CLI, require.resolve('./fixtures/welink-cli-standin.js'));
    assert.equal(env.CLAUDE_HUB_ASSISTANT_TIMER, '0');
    assert.equal(env.CLAUDE_HUB_COMPANY_ASSISTANT, '0');
    assert.equal(env.CODEAGENT3_CONFIG_DIR, grant ? '' : path.join(env.USERPROFILE, '.cac'));
    assert.deepEqual(fs.readdirSync(path.join(env.USERPROFILE, '.cac')), []);
    checkAssistantHome(run);
  }
  fs.writeFileSync(path.join(project, own + '.jsonl'), '');
  const done = login.finish({ sessionIds: [old, own], quitOk: true });
  assert.equal(done.settingsUnchanged, true);
  assert.deepEqual(fs.readdirSync(project), [old + '.jsonl']);
});
