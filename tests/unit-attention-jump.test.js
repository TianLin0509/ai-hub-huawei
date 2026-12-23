'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { attentionQueue, leadMapFrom, nextTarget, summary } = require('../renderer/attention-jump');
const { ATTENTION_NEEDS_INPUT, ATTENTION_REPLY_READY, attentionStateOf } = require('../core/session-attention-state.js');

// 用真实的状态判断函数验证两类状态的字段写法没有猜错。
function sessionWith(state, id, at, extra = {}) {
  const s = { id, kind: 'codeagent', lastMessageTime: at, ...extra };
  if (state === 'input') { s.attentionState = ATTENTION_NEEDS_INPUT; s.status = 'waiting'; }
  if (state === 'ready') { s.attentionState = ATTENTION_REPLY_READY; s.unreadCount = 1; }
  return s;
}

test('限流倒计时的终端输出不进待你看，停手后恢复，真授权和登录故障仍优先', () => {
  const { sidebarItemClassification } = require('../core/session-sidebar-state');
  const at = Date.now();
  const resumeCandidate = { source: 'rate', auto: true };
  const s = sessionWith('ready', 'limited', at, { resumeCandidate, lastError: '429 Too Many Requests' });
  assert.equal(attentionQueue([s]).length, 0);
  assert.equal(attentionQueue([{ ...s, resumeCandidate: null }]).length, 1);
  const approval = sessionWith('input', 'approval', at, { resumeCandidate });
  assert.equal(attentionQueue([approval])[0].needsInput, true);
  assert.equal(sidebarItemClassification(approval).state, 'wait');
  const auth = { ...s, status: 'error', lastError: '401 Unauthorized 登录失效', lastCompletedAt: at };
  assert.equal(sidebarItemClassification(auth).state, 'error');
});

test('只有未读计数（后台答完的真实情况）也算有新结果', () => {
  const queue = attentionQueue([{ id: 'u', kind: 'codeagent', unreadCount: 1, status: 'idle', attentionState: 'none', lastMessageTime: 5 }]);
  assert.deepEqual(queue.map(row => row.session.id), ['u']);
  assert.equal(queue[0].needsInput, false);
});

test('测试夹具的字段确实能被真实状态函数认出来', () => {
  assert.equal(attentionStateOf(sessionWith('input', 'a', 1)), ATTENTION_NEEDS_INPUT);
  assert.equal(attentionStateOf(sessionWith('ready', 'b', 1)), ATTENTION_REPLY_READY);
  assert.notEqual(attentionStateOf({ id: 'c', kind: 'codeagent' }), ATTENTION_NEEDS_INPUT);
});

test('要你回复的排前面，同类里等得最久的先看', () => {
  const queue = attentionQueue([
    sessionWith('ready', 'r-new', 300),
    sessionWith('ready', 'r-old', 100),
    sessionWith('input', 'i-new', 400),
    sessionWith('input', 'i-old', 200),
    { id: 'none', kind: 'codeagent', lastMessageTime: 50 },
  ]);
  assert.deepEqual(queue.map(row => row.session.id), ['i-old', 'i-new', 'r-old', 'r-new']);
  assert.equal(summary(queue), '2 个要你回复，2 个有新结果');
});

test('后台用途和隐藏的会话不算；当前打开的不用再跳', () => {
  const queue = attentionQueue([
    sessionWith('ready', 'assistant', 1, { purpose: 'company-assistant' }),
    sessionWith('ready', 'hidden', 1, { hiddenFromSidebar: true }),
    sessionWith('ready', 'a', 2),
    sessionWith('ready', 'b', 3),
  ]);
  assert.deepEqual(queue.map(row => row.session.id), ['a', 'b']);
  assert.equal(nextTarget(queue, 'a').id, 'b');
  assert.equal(nextTarget(queue, 'x').id, 'a');
  assert.equal(nextTarget([], 'x'), null);
});

test('负责人的成员新回复不进待你看，独立会话照算', () => {
  const leads = new Map([['m1', 'lead'], ['m2', 'lead']]);
  const queue = attentionQueue([
    { id: 'lead', title: '负责人', kind: 'codeagent', lastMessageTime: 1 },
    sessionWith('ready', 'm1', 2, { title: 'm1' }),
    sessionWith('ready', 'solo', 3, { title: '零碎' }),
  ], { leadOf: id => leads.get(id) || null });
  assert.deepEqual(queue.map(row => row.session.id), ['solo']);
});

test('成员等你拍板或出错卡住汇总到负责人一条，不漏也不重复', () => {
  const leads = new Map([['m1', 'lead'], ['m2', 'lead'], ['m3', 'lead'], ['m4', 'lead']]);
  const queue = attentionQueue([
    { id: 'lead', title: '负责人', kind: 'codeagent', lastMessageTime: 1 },
    sessionWith('input', 'm1', 2, { title: 'm1' }),
    { id: 'm2', title: 'm2', kind: 'codeagent', lastMessageTime: 3, status: 'idle', connectionIssue: { type: 'stream-disconnected', message: '连接中断' } },
    sessionWith('ready', 'm3', 4, { title: 'm3' }),
    { id: 'm4', title: 'm4', kind: 'codeagent', lastMessageTime: 5, status: 'dormant', connectionIssue: { type: 'stream-disconnected' } },
  ], { leadOf: id => leads.get(id) || null });
  assert.equal(queue.length, 1, JSON.stringify(queue.map(r => r.session.id)));
  assert.equal(queue[0].session.id, 'lead');
  assert.equal(queue[0].needsInput, true);
  assert.ok(queue[0].memberAlerts.some(a => a.session.id === 'm1' && a.reason === '等你拍板'));
  assert.ok(queue[0].memberAlerts.some(a => a.session.id === 'm2' && a.reason === '连接异常'), JSON.stringify(queue[0].memberAlerts.map(a => a.reason)));
  assert.equal(queue[0].memberAlerts.length, 2, '成员 m3 只是有新回复、m4 已休眠，都不进汇总');
  assert.match(summary(queue), /负责人：m1等你拍板、m2连接异常/);
});

test('负责人自己有新回复时只占一条；负责人不在侧栏时成员的拍板退回成员自己', () => {
  const leads = new Map([['m1', 'lead'], ['x1', 'gone']]);
  const queue = attentionQueue([
    sessionWith('ready', 'lead', 1, { title: '负责人' }),
    sessionWith('input', 'm1', 2, { title: 'm1' }),
    sessionWith('input', 'x1', 3, { title: 'x1' }),
  ], { leadOf: id => leads.get(id) || null });
  assert.deepEqual(queue.map(row => row.session.id).sort(), ['lead', 'x1']);
  assert.equal(queue.find(r => r.session.id === 'lead').needsInput, true);
});

test('leadMapFrom：按组队界面算出成员→负责人，没有组队界面时为空', () => {
  const sessions = new Map([['lead', {}], ['m1', {}], ['solo', {}]]);
  const teamUi = { isLead: id => id === 'lead', membersOf: id => (id === 'lead' ? ['m1'] : []) };
  assert.deepEqual([...leadMapFrom(teamUi, sessions, {})], [['m1', 'lead']]);
  assert.equal(leadMapFrom(undefined, sessions, {}).size, 0);
});

test('连续跳转按当前位置循环：6 个都在等输入时依次走遍，不在头两个之间来回（2026-11-29）', () => {
  const full = [1, 2, 3, 4, 5, 6].map(n => ({ session: { id: 'w' + n }, needsInput: true }));
  let active = 'none';
  const seen = [];
  for (let i = 0; i < 6; i += 1) {
    const queue = full.filter(row => row.session.id !== active);
    active = nextTarget(queue, active, full, row => row.needsInput).id;
    seen.push(active);
  }
  assert.deepEqual(seen, ['w1', 'w2', 'w3', 'w4', 'w5', 'w6']);
  assert.equal(nextTarget(full.filter(r => r.session.id !== 'w6'), 'w6', full).id, 'w1');
});

// #112：底栏「未读」的数字来自 buildHomeLanes（含群聊、带 purpose 的会话、组队成员），点击跳转必须用同一套名单。
const { pickUnreadTarget } = require('../renderer/attention-jump');
test('#112 未读跳转与底栏数字同一套名单：群聊、带 purpose 的会话、组队成员都能跳到', () => {
  const sessions = new Map([
    ['p', { id: 'p', kind: 'codeagent', purpose: 'assistant', unreadCount: 2, status: 'idle', lastMessageTime: 100 }],
    ['m1', { id: 'm1', kind: 'codeagent', unreadCount: 0, status: 'idle', lastMessageTime: 50 }],
  ]);
  const meetings = { g1: { id: 'g1', title: '群聊A', unreadCount: 1, members: [], lastMessageTime: 200 } };
  const first = pickUnreadTarget({ sessions, meetings, activeId: null });
  assert.ok(first.target, JSON.stringify(first));
  assert.equal(first.total, 2);
  const seen = new Set([first.target.id]);
  const second = pickUnreadTarget({ sessions, meetings, activeId: first.target.id });
  seen.add(second.target.id);
  assert.deepEqual([...seen].sort(), ['g1', 'p']);
  const g = [first.target, second.target].find(t => t.id === 'g1');
  assert.equal(g.type, 'meeting');
});

test('#112 唯一的未读就是当前打开的：不跳，但给出原因', () => {
  const sessions = new Map([['a', { id: 'a', title: '会话甲', kind: 'codeagent', unreadCount: 1, status: 'idle', lastMessageTime: 10 }]]);
  const r = pickUnreadTarget({ sessions, meetings: {}, activeId: 'a' });
  assert.equal(r.target, null);
  assert.match(r.reason, /会话甲/);
  const none = pickUnreadTarget({ sessions: new Map(), meetings: {}, activeId: null });
  assert.equal(none.target, null);
  assert.match(none.reason, /没有/);
});

test('#112 复审遗留：切到群聊时页面还留着切走前的会话 id，那个未读会话不算「当前打开」，照常跳过去', () => {
  const sessions = new Map([['a', { id: 'a', title: '会话甲', kind: 'codeagent', unreadCount: 1, status: 'idle', lastMessageTime: 10 }]]);
  const meetings = { g1: { id: 'g1', title: '群聊A', unreadCount: 0, members: [], lastMessageTime: 5 } };
  const r = pickUnreadTarget({ sessions, meetings, activeId: 'a', activeMeetingId: 'g1' });
  assert.equal(r.target && r.target.id, 'a', JSON.stringify(r));
  // 没在群聊里时，打开的就是它：仍不跳、给原因（默认行为不变）
  assert.equal(pickUnreadTarget({ sessions, meetings, activeId: 'a', activeMeetingId: null }).target, null);
});

test('#112 mount.jumpTo(unread)：群聊走打开群聊，无可跳时提示原因', () => {
  const { mount } = require('../renderer/attention-jump');
  const listeners = {};
  const bar = { append() {} };
  const doc = {
    querySelector: sel => (sel === '.session-detail-bar' ? bar : null),
    createElement: () => ({ addEventListener() {}, hidden: true, textContent: '', title: '' }),
    addEventListener: (t, f) => { listeners[t] = f; },
    hidden: false, visibilityState: 'visible',
  };
  const opened = [], notes = [];
  const sessions = new Map();
  const meetings = { g1: { id: 'g1', title: '群聊A', unreadCount: 1, members: [], lastMessageTime: 200 } };
  const api = mount({ document: doc, getSessions: () => sessions, getMeetings: () => meetings, getActiveSessionId: () => null,
    selectSession: id => opened.push(['s', id]), selectMeeting: id => opened.push(['m', id]), notify: m => notes.push(m),
    timers: { setTimer: () => 0, clearTimer() {} } });
  assert.equal(api.jumpTo('unread'), true);
  assert.deepEqual(opened, [['m', 'g1']]);
  meetings.g1.unreadCount = 0;
  assert.equal(api.jumpTo('unread'), false);
  assert.equal(notes.length, 1);
  api.dispose();
});
