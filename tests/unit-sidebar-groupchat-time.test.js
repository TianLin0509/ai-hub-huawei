'use strict';
// 会话栏三项改版（2026-12-08）：群聊折叠与 m1 标签、右侧时间槽状态感知、目录 / 时间 二选一。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const slot = require('../renderer/sidebar-time-slot');
const { meetingMemberTag } = require('../core/meeting-member-titles');

const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

test('计时：一小时内 m:ss，超过一小时 1h05', () => {
  assert.equal(slot.compactDuration(0), '0:00');
  assert.equal(slot.compactDuration(200 * 1000), '3:20');
  assert.equal(slot.compactDuration(59 * 60000 + 59000), '59:59');
  assert.equal(slot.compactDuration(65 * 60000), '1h05');
  assert.equal(slot.compactDuration(-5000), '0:00');
});

test('时间槽：在跑蓝点 + 计时，等你，出错「!」带原因，其余不换样', () => {
  const now = 1_000_000_000_000;
  const run = slot.slotHtml({ state: 'run', since: now - 200000, now, tip: '运行中', escapeHtml: esc });
  assert.match(run, /data-slot="run"/);
  assert.match(run, /sl-state-dot/);
  assert.match(run, /<span class="sl-clock" data-since="\d+">3:20<\/span>/);
  assert.doesNotMatch(slot.slotHtml({ state: 'run', since: 0, now, escapeHtml: esc }), /sl-clock/, '没有开工时间只画点');
  assert.match(slot.slotHtml({ state: 'wait', now, escapeHtml: esc }), />等你<\/span>$/);
  const err = slot.slotHtml({ state: 'error', tip: '运行异常：<额度用尽>', now, escapeHtml: esc });
  assert.match(err, /data-slot="err"/);
  assert.match(err, /title="出错 · 运行异常：&lt;额度用尽&gt;"/, '原因要转义');
  assert.equal(slot.slotHtml({ state: 'idle', now }), '');
  assert.equal(slot.slotHtml({ state: 'unread', now }), '');
});

test('每秒只改计时文字；缓存比对去掉计时', () => {
  const node = { nodeType: 3, nodeValue: '0:01', nextSibling: null };
  const el = { dataset: { since: '1000' }, firstChild: node, get textContent() { return node.nodeValue; } };
  const root = { querySelectorAll: sel => (sel === '.sl-clock[data-since]' ? [el] : []) };
  assert.equal(slot.tickSidebarClocks(root, 1000 + 125000), true);
  assert.equal(node.nodeValue, '2:05');
  assert.equal(slot.tickSidebarClocks(root, 1000 + 125400), false, '文字没变就不动');
  const a = '<span class="sl-clock" data-since="123">0:01</span>', b = '<span class="sl-clock" data-since="123">9:59</span>';
  assert.equal(slot.stripSidebarClocks(a), slot.stripSidebarClocks(b));
  assert.notEqual(slot.stripSidebarClocks(a), slot.stripSidebarClocks('<span class="sl-clock" data-since="124">0:01</span>'));
});

test('群聊成员短编号：按稳定 memberId，没有时按位置', () => {
  const meeting = { id: 'g', subSessions: ['a', 'b', 'c'], slotSpecs: [{ memberId: 'm4' }, {}, { memberId: 'x' }] };
  assert.equal(meetingMemberTag({ id: 'a', meetingId: 'g' }, meeting), 'm4');
  assert.equal(meetingMemberTag({ id: 'b', meetingId: 'g' }, meeting), 'm2');
  assert.equal(meetingMemberTag({ id: 'c', meetingId: 'g' }, meeting), 'm3');
  assert.equal(meetingMemberTag({ id: 'z', meetingId: 'g' }, meeting), null);
  assert.equal(meetingMemberTag({ id: 'a', meetingId: 'other' }, meeting), null);
});

test('接线：群聊折叠键默认折叠、成员行写标签、时间模式分段且记在本机', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'session-list-renderer.js'), 'utf8');
  assert.match(src, /const expanded = _expandedMeetings\.has\(s\.id\);/);
  assert.match(src, /data-action="toggle-expand"/);
  assert.match(src, /if \(!expanded && !activeMember\) return;/, '折叠时只露出当前打开的成员');
  assert.match(src, /filter\(t => isSidebarMemberWorking\(t\.session, renderNow\)\)/, '群聊计时只取在干活的成员');
  assert.match(src, /memberTagHtml/);
  assert.match(src, /GROUP_MODE_KEY = 'hubSidebarGroupMode'/);
  assert.match(src, /at >= midnight\.getTime\(\) \? '今天' : at >= yesterday \? '昨天' : at >= weekStart \? '本周' : '更早'/, 'Opus B：今天 / 昨天 / 本周 / 更早');
  assert.match(src, /stripSidebarClocks\(sessionListEl\.innerHTML\)/, '计时走字不能让整栏缓存每秒失效');
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'sidebar-v3.css'), 'utf8');
  assert.match(css, /\.sidebar-group-mode button\[aria-pressed="true"\]/);
  assert.match(css, /\.sl-time\.sl-state\[data-slot="err"\]/);
});
