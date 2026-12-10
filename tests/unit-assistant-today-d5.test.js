'use strict';
// 助理「今天」栏 D5 来源折叠（2026-12-10）：分组、合并成一行、逾期固定在「现在」、Tab 计数、一句小结。
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../renderer/company-assistant-today');

const H = 3600000, NOW = Date.UTC(2026, 11, 9, 8, 47);   // 北京 16:47
const clock = at => { const d = new Date(at + 8 * H); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); };
const at = (h, m) => Date.UTC(2026, 11, 9, h - 8, m);
const data = {
  day: '2026-12-09',
  brief: { day: '2026-12-09', by: 'ai', sections: [
    { key: 'meetings', items: [
      { source: 'm1', subject: '晨会', start: at(9, 30), end: at(10, 0) },
      { source: 'm2', subject: '项目对齐', start: at(16, 0), end: at(18, 0), location: 'Teams' },
      { source: 'm3', subject: '方案对齐', start: at(16, 50), end: at(17, 20), preparation: '带测试结论' },
      { source: 'm4', subject: '大赛复盘', start: at(19, 0), end: at(20, 0) },
      { source: 'm5', subject: '合作例会', start: at(14, 30), end: at(15, 30), cancelled: true },
    ] },
    { key: 'awaiting', items: [
      { source: 'a1', text: '同事甲发来的私聊待回复，已过 4 小时：周报口径', hours: 4 },
      { source: 'a2', text: '同事乙发来的私聊待回复，已过 2 小时：参数确认', hours: 2 },
      { source: 'a3', text: '同事丙发来的私聊待回复，已过 5 小时：材料意见', hours: 5 },
      { source: 'a4', text: '同事丁发来的私聊待回复：好的', hours: 6, settledLabel: '像是已说完' },
    ] },
    { key: 'commitments', items: [
      { source: 'c1', text: '给合作方发测试材料', due: '2026-12-08' },
      { source: 'c2', text: '周五前给评审结论', due: '2026-12-11' },
    ] },
    { key: 'groups', items: [{ source: 'g1', text: '项目群：复盘材料分工' }] },
    { key: 'mail', items: [{ source: 'e1', text: '人事：年度材料' }, { source: 'e2', text: 'IT：今晚补丁' }] },
  ] },
  notices: [
    { id: 'n1', kind: 'reminder', title: '起身活动 5 分钟', at: at(16, 45), detail: { reminderId: 'pet-reminder:1' }, chips: [{ id: 'done', label: '完成' }] },
    { id: 'n2', kind: 'awaiting-reply', title: '同事甲等你回复 4 小时', at: at(16, 9) },
  ],
  todos: { today: [{ id: 't1', title: '整理预审意见', when: '18:30', due: false }], later: [{ id: 't2', title: '准备评审材料', when: '12-12' }], done: [{ id: 't0', title: '提交申请', done: true }] },
};

test('三组：进行中、1 小时内的会、逾期、到点提醒在「现在」，且逾期排在进行中之后', () => {
  const m = T.buildToday(data, NOW, { clock, day: '2026-12-09' });
  const now = m.groups[0].items.map(r => r.id);
  assert.equal(now[0], 'm2');                 // 进行中第一
  assert.equal(now[1], 'c1');                 // 逾期第二
  assert.ok(now.includes('m3'));              // 3 分钟后开的会
  assert.ok(now.includes('n1'));              // 到点的定时提醒
  assert.ok(!now.includes('m4'));             // 19:00 的会在「今天」
  assert.ok(m.groups[1].items.some(r => r.id === 'm4'));
  assert.ok(m.groups[2].items.some(r => r.id === 'c2') && m.groups[2].items.some(r => r.id === 't2'));
});

test('已结束、已取消的会和像是已说完的消息不进总览；和栏里重复的提醒不单列', () => {
  const m = T.buildToday(data, NOW, { clock, day: '2026-12-09' });
  const all = m.groups.flatMap(g => g.items).map(r => r.id);
  for (const id of ['m1', 'm5', 'a4', 'n2']) assert.ok(!all.includes(id), id);
  assert.equal(m.low, 1);
  const cancelled = m.rows.find(r => r.id === 'm5');
  assert.equal(cancelled.state, 'cancelled');   // 留在会议 Tab 里划线
});

test('「今天」组同一来源 2 条以上合成一行；会议不合并；「现在」组逐条', () => {
  const m = T.buildToday(data, NOW, { clock, day: '2026-12-09' });
  const today = T.foldGroup(m.groups[1].items, 'today');
  const agg = today.find(f => f.kind === 'agg' && f.src === 'awaiting');
  assert.equal(agg.title, '3 人在等你回复');
  assert.equal(agg.sub, '同事丙、同事甲、同事乙');   // 按等待时长排
  assert.equal(agg.tab, 'msg');
  assert.ok(today.some(f => f.kind === 'row' && f.row.id === 'm4'));
  assert.ok(T.foldGroup(m.groups[0].items, 'now').every(f => f.kind === 'row'));
});

test('Tab 计数与一句小结', () => {
  const m = T.buildToday(data, NOW, { clock, day: '2026-12-09' });
  assert.equal(m.counts.mtg, 3);       // m2 m3 m4
  assert.equal(m.counts.msg, 6);       // 3 等你回 + 1 群 + 2 邮件（像是已说完的不算）
  assert.equal(m.counts.todo, 5);      // 1 提醒 + 2 待办 + 2 承诺
  assert.equal(m.summary, '今天还有 3 个会，3 人在等你回复，1 件已逾期');
  assert.equal(m.doneTodos.length, 1);
});

test('会前准备提醒按开会时间现算「N 分钟后」，会开完就不再出现', () => {
  const d = { ...data, notices: [{ id: 'p', kind: 'meeting-prep', title: '5 分钟后开会：方案对齐', text: '方案对齐', at: at(16, 0), detail: { start: at(18, 0), end: at(19, 0), subject: '方案对齐' } }] };
  const m = T.buildToday(d, NOW, { clock, day: '2026-12-09' });
  assert.equal(m.rows.find(r => r.id === 'p').title, '1 小时 13 分后开会：方案对齐');
  const later = T.buildToday(d, at(19, 30), { clock, day: '2026-12-09' });
  assert.ok(!later.rows.some(r => r.id === 'p'));
});

test('没有简报、没有待办数据时不报错', () => {
  const m = T.buildToday({}, NOW, { clock });
  assert.equal(m.open.length, 0);
  assert.equal(m.summary, '今天的事都处理完了');
});

test('会前准备提醒和那场会是同一件事：总览只留会议，提醒仍在待办 Tab', () => {
  const d = { ...data, notices: [{ id: 'p', kind: 'meeting-prep', title: '3 分钟后开会：方案对齐', at: at(16, 40), detail: { joinUrl: 'joinwelink://x' } }] };
  const m = T.buildToday(d, NOW, { clock, day: '2026-12-09' });
  assert.ok(!m.groups.flatMap(g => g.items).some(r => r.id === 'p'));
  assert.ok(m.open.some(r => r.id === 'p' && r.tab === 'todo'));
});

test('到点的定时待办只出现一次（提醒那一行），计数不翻倍', () => {
  const d = { ...data, notices: [{ id: 'pet-reminder:x', kind: 'reminder', title: '交周报', at: at(16, 40), detail: { reminderId: 'pet-reminder:x' } }],
    todos: { today: [{ id: 'pet-reminder:x', title: '交周报', when: '16:40', due: true }], later: [], done: [] } };
  const m = T.buildToday(d, NOW, { clock, day: '2026-12-09' });
  assert.equal(m.open.filter(r => r.id === 'pet-reminder:x').length, 1);
  assert.equal(m.open.find(r => r.id === 'pet-reminder:x').src, 'reminder');
});

test('旧的会前卡没有 detail.subject：标题去掉时间段，只留会议主题', () => {
  const d = { notices: [{ id: 'p', kind: 'meeting-prep', title: '11 分钟后开会：14:26–15:26 方案评审', text: '14:26–15:26 方案评审 · 会议室A', at: at(16, 0) }] };
  assert.equal(T.buildToday(d, NOW, { clock }).rows[0].title, '会前准备：方案评审');
});

test('没有简报时提醒和我的待办照样在', () => {
  const m = T.buildToday({ notices: data.notices, todos: data.todos }, NOW, { clock, day: '2026-12-09' });
  assert.ok(m.open.some(r => r.src === 'reminder') && m.open.some(r => r.src === 'todo'));
  assert.ok(m.counts.todo >= 2);
});
