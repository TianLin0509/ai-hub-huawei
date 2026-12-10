'use strict';
// CodeAgent 终端会话：CLI 续接旧会话时沿用开会话时的权限（绿区 r4 实测：底栏显示 Bypass、实际仍按编辑前确认执行），
// 所以不提供中途换档——菜单灰掉写明原因，点档位改为「用新权限新建会话」（同一工作目录、同一账号）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const sw = require('../core/session-permission-switch');

const terminal = { id: 't1', kind: 'codeagent', cwd: 'D:/w/proj', permissionMode: 'default', codeagentPoolAccount: 'pool-a', effort: 'high', title: '终端会话' };

test('CodeAgent 终端：走「新建会话」，原因写明；会话里不能换档，主进程也不切', () => {
  const route = sw.routeFor(terminal);
  assert.equal(route.route, 'new-session');
  assert.equal(route.reason, 'CodeAgent 终端会话续接后仍按开会话时的权限执行，要换权限请新建会话（卡片方式可以当场切换）。');
  const menu = sw.menuFor(terminal);
  assert.equal(menu.enabled, false, '不能在这个会话里换档');
  assert.equal(menu.newSession, true, '可以用新权限新建会话');
  assert.match(menu.note, /新建一个会话（同一工作目录、同一账号，原会话保留）/);
  const r = sw.checkRequest(terminal, 'bypassPermissions');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'unsupported');
  assert.match(r.message, /续接后仍按开会话时的权限执行/);
});

test('CodeAgent 卡片照旧当场切（下一条起生效）；Claude、Codex 终端照旧按新档重启续接', () => {
  assert.equal(sw.routeFor({ kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve' }).route, 'live-serve');
  assert.equal(sw.routeFor({ kind: 'claude', agentRuntime: 'pty' }).route, 'restart');
  assert.equal(sw.routeFor({ kind: 'codex', agentRuntime: 'pty' }).route, 'restart');
  assert.equal(sw.routeFor({ kind: 'codeagent-resume' }).route, 'new-session', '恢复出来的 CodeAgent 终端同样');
});

test('受约束的 CodeAgent 终端（组队成员、来访、PPT）仍是不能切，也不给「新建会话」', () => {
  for (const extra of [{ hubTeamMember: true }, { purpose: 'teammate-visitor', visitorAccess: 'readonly' }, { featureAgent: 'ppt' }, { meetingId: 'm' }]) {
    const menu = sw.menuFor({ ...terminal, ...extra });
    assert.equal(menu.route, 'guarded', JSON.stringify(extra));
    assert.equal(menu.newSession, false);
  }
});

test('新建会话参数：同一工作目录、同一账号、同一思考强度、守卫随原会话、权限用所选的（只认白名单）', () => {
  assert.deepEqual(sw.newSessionOpts(terminal, 'bypassPermissions'), {
    cwd: 'D:/w/proj', codeagentAccount: 'pool', codeagentPoolAccount: 'pool-a', effort: 'high', codeagentRunMode: 'pty',
    permissionMode: 'bypassPermissions', title: '终端会话 · 完全放行' });
  const personal = sw.newSessionOpts({ kind: 'codeagent', cwd: 'D:/w', workspaceGuard: true }, 'acceptEdits');
  assert.equal(personal.codeagentAccount, 'personal');
  assert.equal(personal.workspaceGuard, true, '原会话开着工作目录限制就带上');
  assert.equal(sw.newSessionOpts(terminal, 'dontAsk'), null);
  assert.equal(sw.newSessionOpts(terminal, '__proto__'), null);
});

test('芯片：CodeAgent 终端点档位先确认「用新权限新建会话」，完全放行带风险提示；renderer 建会话并切过去', () => {
  const chip = fs.readFileSync(path.join(__dirname, '../renderer/composer-permission.js'), 'utf8');
  assert.ok(chip.includes("if (info.newSession) { if (canNew()) { pendingNew = mode; paint(info); } return; }"));
  assert.ok(chip.includes('用新权限新建会话</button>'));
  assert.ok(chip.includes("const risk = pendingNew === 'bypassPermissions' ? `<p>${esc(modes.BYPASS_RISK)}</p>` : '';"));
  assert.ok(chip.includes("`权限 · ${busy.newSession ? '新建中…' : busy.restart ? '正在重启以切换…' : '切换中…'}`"), '点下即有反馈');
  const renderer = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.ok(renderer.includes('newSession: mode => newSessionWithPermission(sessionId, mode) });'));
  assert.ok(renderer.includes("const created = await ipcRenderer.invoke('create-session', { kind: String(s.kind || 'codeagent').replace(/-resume$/, ''), opts });"));
});

test('新会话标题带档位后缀，侧栏分得清；原标题已有档位后缀就替换、不叠加；没有标题不硬加', () => {
  assert.equal(sw.titleWithMode('重构登录页', 'bypassPermissions'), '重构登录页 · 完全放行');
  assert.equal(sw.titleWithMode('重构登录页 · 完全放行', 'default'), '重构登录页 · 编辑前确认');
  assert.equal(sw.titleWithMode('A · B', 'acceptEdits'), 'A · B · 自动编辑', '不是档位名的「 · 」后缀保留');
  assert.equal('title' in sw.newSessionOpts({ kind: 'codeagent', cwd: 'D:/w' }, 'plan'), false, '没有标题时让 Hub 照常按第一句起名');
});
