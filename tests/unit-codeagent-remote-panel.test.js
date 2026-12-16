'use strict';
// 启动中心 · CodeAgent「运行在」（远程 SSH 第 1 期，2026-12-11）：服务器列表排序去重、预检结果判定、界面源码约束。
// 真实点击路径见 tests/e2e-codeagent-remote-ssh-cdp.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeHosts, judgeResult, STEP_ORDER } = require('../renderer/codeagent-remote-panel');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('服务器列表：最近用过的在前，~/.ssh/config 在后；同一台在两处只留最近那条', () => {
  const list = normalizeHosts([
    { target: 'cfg-a', source: 'ssh-config', label: 'cfg-a（u@10.0.0.1）' },
    { target: 'me@box', dir: '/home/me/p', source: 'recent' },
    { target: 'me@box', source: 'ssh-config' },
    { target: ' me@box ', dir: '/home/me/p', source: 'recent' },
    { target: 'me@box', dir: '/home/me/q', source: 'recent' },
    { target: '', source: 'recent' },
    null,
  ]);
  assert.deepEqual(list.map(h => [h.source, h.target, h.dir || '']), [
    ['recent', 'me@box', '/home/me/p'],
    ['recent', 'me@box', '/home/me/q'],
    ['ssh-config', 'cfg-a', ''],
  ]);
  assert.equal(list[0].label, 'me@box · /home/me/p', '后端没给 label 时用 服务器 · 目录');
  assert.equal(list[2].label, 'cfg-a（u@10.0.0.1）', '后端给的 label 直接用');
});

test('服务器列表：旧后端只有「最近」且没有 source 字段时照样能用', () => {
  const list = normalizeHosts([{ target: 'a@b', dir: '~/x' }]);
  assert.equal(list.length, 1);
  assert.equal(list[0].source, 'recent');
});

test('预检判定：任一步 fail 挡创建，warn 不挡', () => {
  const ok = id => ({ id, state: 'ok' });
  const steps = STEP_ORDER.map(ok);
  assert.equal(judgeResult({ ok: true, steps }).passed, true);
  const warn = STEP_ORDER.map(id => (id === 'logged-in' ? { id, state: 'warn', action: 'copy', copyText: 'codeagent auth login' } : ok(id)));
  assert.equal(judgeResult({ ok: true, steps: warn }).passed, true, 'warn 不挡');
  const fail = STEP_ORDER.map((id, i) => (i === 1 ? { id, state: 'fail', action: 'edit-dir' } : i > 1 ? { id, state: 'skip' } : ok(id)));
  const judged = judgeResult({ ok: false, steps: fail });
  assert.equal(judged.passed, false);
  assert.equal(judged.needsSetupKey, false);
  assert.equal(judged.steps[1].label, '目录存在', '后端没给 label 时界面补中文');
});

test('预检判定：登录步 action=setup-key → 亮出密码框；旧后端只有 code=auth 时也亮', () => {
  const steps = [{ id: 'login', state: 'fail', action: 'setup-key' }, ...STEP_ORDER.slice(1).map(id => ({ id, state: 'skip' }))];
  assert.equal(judgeResult({ ok: false, code: 'auth', steps }).needsSetupKey, true);
  const legacy = judgeResult({ ok: false, code: 'auth', message: '认证失败' });
  assert.equal(legacy.needsSetupKey, true);
  assert.deepEqual(legacy.steps, [], '旧后端没有 steps：按一行状态显示');
  assert.equal(judgeResult({ ok: false, code: 'refused' }).needsSetupKey, false);
  assert.equal(judgeResult({ ok: true }).passed, true, '旧后端 ok:true 即通过');
});

test('界面源码约束：运行方式下拉不再有「远程」一档；密码框不留存', () => {
  const html = read('renderer/index.html');
  assert.ok(!/<option value="remote"/.test(html), '运行方式下拉删掉远程选项');
  const panel = read('renderer/codeagent-remote-panel.js');
  assert.match(panel, /type="password" autocomplete="off"/);
  assert.match(panel, /if \(input\) input\.value = '';/, '读出密码后立即清空输入框');
  assert.ok(!/localStorage/.test(panel), '面板不写本地存储');
  assert.ok(!/console\.\w+\([^)]*password/i.test(panel), '不把密码写进日志');
  // 配免密失败「服务器不允许密码登录」时给「复制公钥」按钮。
  assert.match(panel, /data-remote="copy-pub"/);
  assert.match(panel, /no-password-login/);
});

test('创建会话参数：远程只带 target/dir/command/jump/auth，不带密码', () => {
  const src = read('renderer/workspace-controller.js');
  // 点「创建」时读进本次选择（复审第 1 项补充），参数从本次选择里取。
  assert.match(src, /remote: codeagentRemoteSelected\(\) \? \(remotePanel\.value\(\) \|\| \{ invalid: true \}\) : null,/);
  assert.match(src, /opts\.codeagentRemote = c\.remote;/);
  assert.match(src, /opts\.codeagentRemoteRequired = true/);
  const panel = read('renderer/codeagent-remote-panel.js');
  const value = panel.match(/value: \(\) => \(checked \? \{([^\n]+)\n/);
  assert.ok(value, '找到 value()');
  assert.ok(!/password/i.test(value[1]), 'value() 不含密码');
});
