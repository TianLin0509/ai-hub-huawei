'use strict';
// 三类会话矩阵（设计 v2 §2.3，硬约束）：纯 PTY / 旧试点（Lite、卡片接力）/ 新结构化 的「后台」行为与「⋯」菜单项。
// renderer.js 的后台按钮、「⋯」与旧试点终端接线都从 renderer/backstage-session-matrix.js 取结论，这里对同一份函数断言。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const matrix = require('../renderer/backstage-session-matrix.js');
const { createChannelStateStore, deriveChannelStatus } = require('../renderer/channel-status.js');

const NOW = 50_000_000;
const SESSIONS = {
  pty: [{ id: 'p1', kind: 'claude' }, { id: 'p2', kind: 'codeagent', codeagentRunMode: 'pty' }, { id: 'p3', kind: 'deepseek-acp' }],
  pilot: [{ id: 'l1', kind: 'codeagent', codeagentRunMode: 'serve' }, { id: 'c1', kind: 'claude', cardRunMode: 'card' }, { id: 'c2', kind: 'deepseek-acp', cardRunMode: 'card' }],
  structured: [{ id: 's1', kind: 'claude', channelPrimary: 'structured' }, { id: 's2', kind: 'codeagent', channelPrimary: 'structured' },
    { id: 's3', kind: 'deepseek-acp', channelPrimary: 'structured' }],
};
const store = createChannelStateStore();
for (const list of Object.values(SESSIONS)) for (const s of list) store.apply({ sessionId: s.id, channel: 'structured', phase: 'active' });
const statusOf = s => deriveChannelStatus(s, store.get(s.id), { now: NOW });

test('分类：channelPrimary=structured 才是结构化；codeagentRunMode=serve / cardRunMode=card 是旧试点；其余纯 PTY', () => {
  for (const s of SESSIONS.pty) assert.equal(matrix.sessionChannelClass(s), 'pty', s.id);
  for (const s of SESSIONS.pilot) assert.equal(matrix.sessionChannelClass(s), 'legacy-pilot', s.id);
  for (const s of SESSIONS.structured) assert.equal(matrix.sessionChannelClass(s), 'structured', s.id);
  assert.equal(matrix.sessionChannelClass({ kind: 'claude', channelPrimary: 'structured', cardRunMode: 'card' }), 'structured', '结构化优先于旧字段残留');
  assert.equal(matrix.sessionChannelClass(null), null);
});

test('点「后台」：三类会话按钮文案均保持「后台」不变；结构化会话点「后台」默认立即打开真实终端（群聊回答中受保护）', () => {
  for (const s of [...SESSIONS.pty, ...SESSIONS.pilot]) {
    assert.deepEqual(matrix.backstagePlan(s, statusOf(s), { inBackstage: false }), { action: 'toggle', title: '查看后台输出', pressed: false, label: '' }, s.id);
    assert.deepEqual(matrix.backstagePlan(s, statusOf(s), { inBackstage: true }), { action: 'toggle', title: '返回卡片视图', pressed: true, label: '' }, s.id);
  }
  for (const s of SESSIONS.structured) {
    const out = matrix.backstagePlan(s, statusOf(s), { inBackstage: false });
    assert.equal(out.action, 'open-pty', s.id);
    assert.equal(out.label, '', '结构化卡片态按钮文案保持「后台」不变');
    assert.match(out.title, /立即打开真实终端/);
    assert.equal(matrix.backstagePlan(s, statusOf(s), { inBackstage: true }).label, '', '已在后台按钮文案仍保持「后台」不变');
  }
  // 群聊成员回合进行中：不打断回合，返回 blocked 与说明
  const busyGroupMember = { id: 'gm1', kind: 'claude', channelPrimary: 'structured', runtimeBackend: 'claude-stream-json', meetingId: 'm1', groupChatMember: true, nativeRuntime: { state: 'running', startedAt: Date.now() } };
  const blocked = matrix.backstagePlan(busyGroupMember, statusOf(SESSIONS.structured[0]), { inBackstage: false });
  assert.equal(blocked.action, 'blocked');
  assert.ok(blocked.blocked);
});

test('旧试点终端接线：Lite 看后台接 serve 终端、卡片接力看后台接 card-relay；纯 PTY 与结构化都不接', () => {
  assert.deepEqual(matrix.legacyTerminalTargets(SESSIONS.pilot[0], true), { cardRelay: false, serveTerminal: true });
  assert.deepEqual(matrix.legacyTerminalTargets(SESSIONS.pilot[1], true), { cardRelay: true, serveTerminal: false });
  assert.deepEqual(matrix.legacyTerminalTargets(SESSIONS.pilot[2], true), { cardRelay: true, serveTerminal: false });
  for (const s of SESSIONS.pilot) assert.deepEqual(matrix.legacyTerminalTargets(s, false), { cardRelay: false, serveTerminal: false }, '不看后台不接');
  for (const s of [...SESSIONS.pty, ...SESSIONS.structured]) assert.deepEqual(matrix.legacyTerminalTargets(s, true), { cardRelay: false, serveTerminal: false }, s.id);
  // 结构化会话即使残留旧字段也不触发旧接线（不白起一个终端）
  assert.deepEqual(matrix.legacyTerminalTargets({ kind: 'codeagent', channelPrimary: 'structured', codeagentRunMode: 'serve' }, true), { cardRelay: false, serveTerminal: false });
});

test('「⋯」菜单项：纯 PTY 与旧试点没有真实终端条目；结构化有「打开真实终端」，开着时是「收起真实终端」', () => {
  for (const s of [...SESSIONS.pty, ...SESSIONS.pilot]) assert.deepEqual(matrix.terminalMenuItems(s, statusOf(s)), [], s.id);
  for (const s of SESSIONS.structured) assert.deepEqual(matrix.terminalMenuItems(s, statusOf(s)).map(i => [i.to, i.label]), [['pty', '打开真实终端']], s.id);
  const st = createChannelStateStore();
  st.apply({ sessionId: 's2', channel: 'pty-attached', phase: 'active' });
  const opened = deriveChannelStatus(SESSIONS.structured[1], st.get('s2'), { now: NOW });
  assert.deepEqual(matrix.terminalMenuItems(SESSIONS.structured[1], opened).map(i => [i.to, i.label]), [['structured', '收起真实终端']]);
});

test('renderer.js 接线：旧试点判定、「⋯」条目、后台按钮都走矩阵函数；终端键盘对非结构化会话沿用原规则', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  const has = (re, what) => assert.ok(re.test(src), what);
  has(/backstageMatrix\.legacyTerminalTargets\(active, showing\)\.cardRelay/, '卡片接力判定走矩阵');
  has(/backstageMatrix\.legacyTerminalTargets\(active, showing\)\.serveTerminal/, 'Lite 判定走矩阵');
  has(/terminalItems: \(\) => \{ const s = sessions\.get\(focusedBackstageSessionId\(\)\); return backstageMatrix\.terminalMenuItems\(s, channelUi\.statusFor\(s\)\); \}/, '「⋯」条目走矩阵');
  has(/backstageMatrix\.backstagePlan\(planSession/, '后台按钮走矩阵');
  has(/if \(session\?\.channelPrimary === 'structured'\) return channelTerminalWritable\(sessionId\);\n\s*return session\?\.runtimeBackend !== 'claude-stream-json';/, '终端键盘：非结构化沿用原规则');
  // 旧试点的 IPC 仍在（行为不变，只是判定收口）
  has(/'card-relay:terminal', \{ sessionId: target, action: 'attach' \}/, 'card-relay 接线仍在');
  has(/'codeagent-serve:terminal', \{ sessionId: target, action: 'attach'/, 'Lite 接线仍在');
});
