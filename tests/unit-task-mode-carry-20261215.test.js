'use strict';
// 三档补审（2026-12-15）的 3 个常见路径缺口：任务档（精简 / 标准）在分支、重启恢复、原地重建时都跟着走；休眠会话不显示切档按钮。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const NATIVE = '22222222-2222-4222-8222-222222222222';

test('创建分支 / 前缀分支沿用源会话的任务档；群聊分支、没有任务档的照旧不带', () => {
  const { planSessionFork } = require('../core/session-fork-plan');
  const fork = (source, extra = {}) => {
    const r = planSessionFork({ source: { cwd: os.tmpdir(), title: 't', ccSessionId: NATIVE, ...source }, ...extra });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.opts;
  };
  assert.equal(fork({ id: 'a', kind: 'codeagent', taskMode: 'lean' }).taskMode, 'lean');
  assert.equal(fork({ id: 'b', kind: 'claude', taskMode: 'standard' }).taskMode, 'standard');
  assert.equal(fork({ id: 'c', kind: 'codeagent' }).taskMode, undefined, '老会话没有任务档：不补');
  assert.equal(fork({ id: 'd', kind: 'codeagent', taskMode: 'native' }).taskMode, undefined, '只认精简 / 标准');
});

test('重启、恢复用的公共元数据带上任务档', () => {
  const { buildSessionResumeMeta } = require('../core/session-capabilities');
  assert.equal(buildSessionResumeMeta({ id: 's1', kind: 'codeagent', taskMode: 'standard' }).taskMode, 'standard');
  assert.equal(buildSessionResumeMeta({ id: 's2', kind: 'codeagent' }).taskMode, undefined);
  assert.equal(buildSessionResumeMeta({ id: 's3', kind: 'codeagent', taskMode: 'lean', meetingId: 'm' }).taskMode, undefined, '群聊成员不参与任务档');
});

test('原地重建按会话当前的任务档，不被建会话时记下的旧档覆盖', () => {
  const { currentLaunchConfig, overlayLaunchConfig } = require('../core/session-launch-config');
  assert.equal(currentLaunchConfig({ taskMode: 'standard' }).taskMode, 'standard');
  assert.equal(overlayLaunchConfig({ taskMode: 'lean', effort: 'low' }, { taskMode: 'standard' }).taskMode, 'standard');
  assert.equal(overlayLaunchConfig({ taskMode: 'lean' }, {}).taskMode, 'lean', '会话没改过就沿用启动参数');
});

test('休眠的会话不显示切档按钮；在跑的照常显示', () => {
  const { composerModeFor } = require('../core/task-mode');
  assert.equal(composerModeFor({ kind: 'codeagent', taskMode: 'lean', status: 'dormant' }), '');
  assert.equal(composerModeFor({ kind: 'codeagent', taskMode: 'lean', status: 'idle' }), 'lean');
});

test('输入框旁切档后当场落盘（不等界面防抖存盘）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'session-handlers.js'), 'utf8');
  const handler = src.slice(src.indexOf("ipcMain.handle('session:set-task-mode'"), src.indexOf("ipcMain.handle('session:set-fast'"));
  assert.match(handler, /updateSessionMeta\(sessionId, \{ taskMode \}\)/);
  assert.match(handler, /saveSessionFile\(sessionId, saved\)/, '更新后立即写会话文件');
});
