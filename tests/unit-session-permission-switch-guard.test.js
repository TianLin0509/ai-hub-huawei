'use strict';
// 审查补充单测（m62）：来访 / 成员守卫 / 白名单变体 / 休眠恢复元数据。
const test = require('node:test');
const assert = require('node:assert');
const sw = require('../core/session-permission-switch');
const wg = require('../core/workspace-guard');
const { buildSessionResumeMeta } = require('../core/session-capabilities');

const base = { id: 's1', kind: 'claude', permissionMode: 'default', ccSessionId: 'abc' };

test('来访会话：readonly / full / 只有 purpose 三种都拒，bypass 与 acceptEdits 都不放', () => {
  for (const extra of [{ purpose: 'teammate-visitor', visitorAccess: 'readonly' }, { purpose: 'teammate-visitor', visitorAccess: 'full' },
    { purpose: 'teammate-visitor' }, { kind: 'codeagent', codeagentRunMode: 'serve', purpose: 'teammate-visitor' }]) {
    for (const mode of ['bypassPermissions', 'acceptEdits']) {
      const r = sw.checkRequest({ ...base, ...extra }, mode, { nativeClaude: true, serve: true });
      assert.equal(r.ok, false); assert.equal(r.error, 'guarded');
    }
  }
});

test('成员守卫：会话元数据没有任何成员标记，仅靠主进程 memberPredicate（按会话 id）也拒', () => {
  wg.setMemberPredicate(id => id === 'm-1');
  try {
    const s = { ...base, id: 'm-1' };
    const r = sw.checkRequest(s, 'bypassPermissions', { isMember: x => wg.isMember(x, 'm-1') });
    assert.equal(r.ok, false); assert.equal(r.error, 'guarded');
    // 非成员同样请求能通过（证明拦下靠的是 predicate，不是别的字段）
    const ok = sw.checkRequest({ ...base, id: 'x-2' }, 'acceptEdits', { isMember: x => wg.isMember(x, 'x-2') });
    assert.equal(ok.ok, true);
  } finally { wg.setMemberPredicate(null); }
});

test('PPT / 助理 / 群聊 / 自动运行 / 旁观：bypass 一律拒', () => {
  for (const extra of [{ featureAgent: 'pptMake' }, { purpose: 'company-assistant', cwd: 'D:/x/ppt' }, { purpose: 'hub-assistant' },
    { meetingId: 'm' }, { autonomous: true }, { hubTeamMember: true }, { nativeSharedControl: { role: 'viewer' } }]) {
    assert.equal(sw.checkRequest({ ...base, ...extra }, 'bypassPermissions', { nativeClaude: true }).error, 'guarded', JSON.stringify(extra));
  }
});

test('白名单：未知值、空串、大小写变体、非字符串都拒；Claude 不开放 auto', () => {
  for (const mode of ['', 'BypassPermissions', 'BYPASSPERMISSIONS', 'bypass', ' bypassPermissions', 'dontAsk', 'auto', null, undefined, 1, ['bypassPermissions'], { toString: () => 'bypassPermissions' }]) {
    const r = sw.checkRequest(base, mode, { nativeClaude: true });
    assert.equal(r.ok, false, String(mode)); assert.equal(r.error, 'unsupported-mode');
  }
});

test('终端换档的恢复元数据：成员标记、purpose、workspaceGuard 保留，覆盖只带权限档', () => {
  const s = { ...base, hubTeamMember: true, purpose: 'teammate-visitor', visitorAccess: 'readonly', workspaceGuard: true, meetingId: 'g' };
  const meta = buildSessionResumeMeta(s, { launchOverrides: { permissionMode: 'acceptEdits' } });
  assert.equal(meta.hubTeamMember, true); assert.equal(meta.purpose, 'teammate-visitor');
  assert.equal(meta.workspaceGuard, true); assert.equal(meta.meetingId, 'g');
  assert.deepEqual(meta.launchOverrides, { permissionMode: 'acceptEdits' });
});
