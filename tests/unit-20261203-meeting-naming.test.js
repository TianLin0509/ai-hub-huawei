'use strict';
// 会议自动起名（2026-12-03 用户反馈：历史会议文件夹是一串编号，看不出是哪场会）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const naming = require('../core/company-assistant/meeting-naming');
const { MeetingCompanion } = require('../core/company-assistant/meeting');

const T0 = new Date(2026, 11, 3, 14, 30).getTime();
// 与助理快照一致：start / end 是毫秒数（data.js eventTimes 摊平后的形态），没有结束时间是 null。
const row = (subject, startMin, endMin) => ({ subject, start: T0 + startMin * 60000, end: endMin == null ? null : T0 + endMin * 60000 });

test('同一时段的 WeLink 会议 / 日历主题：提前 15 分钟内也算，几场对得上取开始最近的，占位主题不用', () => {
  const snap = { meetings: [row('上午评审', -300, -240), row('无线算法周例会', 5, 65)], calendar: [row('（无主题）', 0, 60), row('部门大会', -60, 60)] };
  assert.equal(naming.agendaTitle(snap, T0), '无线算法周例会');
  assert.equal(naming.agendaTitle(snap, T0 - 200 * 60000), '');
  assert.equal(naming.agendaTitle({ meetings: [row('没给结束时间', -30)] }, T0), '没给结束时间', '没结束时间按 2 小时算');
  assert.equal(naming.agendaTitle(null, T0), '');
  assert.equal(naming.agendaTitle({ calendar: [{ ...row('年假', -600, 900), allDay: true }] }, T0), '', '全天日程不当会议名');
  assert.equal(naming.agendaTitle({ calendar: [{ subject: '对象形态', start: { at: T0 }, end: { at: T0 + 3600000 } }] }, T0), '对象形态');
});

test('窗口标题：带会议名的取前半段，只有软件名的不算', () => {
  assert.equal(naming.windowTitle('无线算法周例会 - XX云会议'), '无线算法周例会');
  assert.equal(naming.windowTitle('XX云会议'), '');
  assert.equal(naming.windowTitle('屏幕 1'), '');
});

test('AI 给的「会议标题：…」：去引号、限 20 字，这一行从纪要里去掉；纪要第一条议题可作旧会议的名字', () => {
  const reply = '- [T1] 讨论步长调整 [事件 3]\n会议标题：「OLLA 步长调整讨论」\n本轮小结：定了步长';
  assert.equal(naming.parseTitleLine(reply), 'OLLA 步长调整讨论');
  assert.doesNotMatch(naming.withoutTitleLine(reply), /会议标题/);
  assert.match(naming.withoutTitleLine(reply), /\[T1\]/);
  assert.equal(naming.parseTitleLine('会议标题：' + '很'.repeat(40)).length, 20);
  assert.equal(naming.parseTitleLine('会议标题：未命名会议'), '');
  assert.equal(naming.parseTitleLine('**会议标题：无线算法周例会**'), '无线算法周例会');
  assert.equal(naming.summaryTitle('## 议题\n- [T1] 调度器优先级改造，涉及三个模块 [事件 12]\n- [T2] 其他'), '调度器优先级改造');
  assert.equal(naming.displayName({ startedAt: T0, title: '周例会' }), '2026-12-03 14:30 周例会');
});

function companion(t, snapshot) {
  const base = path.join(__dirname, '../artifacts'); fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'meeting-naming-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = T0;
  const m = new MeetingCompanion({ dir: root, workspace: root, changed() {}, sessionBusy: () => false, lastFinal: () => null, snapshot: () => snapshot }, {
    now: () => now, powerSaveBlocker: false, getSession: () => ({}), closeSession: async () => {}, meetingAsr: { status: () => ({ ready: false }), close() {} },
  });
  m.tools = { start: async () => {}, bind() {}, close() {}, unbind() {} };
  m.start = () => {}; m.tick = async () => {};
  t.after(() => m.close());
  return { m, setNow: v => { now = v; } };
}

test('开会没填名字：按同一时段的 WeLink 会议起名；填了的照用户的；都没有先叫「未命名会议」；总目录有对照表', t => {
  const { m, setNow } = companion(t, { meetings: [row('无线算法周例会', 0, 60)] });
  const a = m.create({}); m.control(a.id, 'stop');
  assert.equal(m.load(a.id).title, '无线算法周例会');
  assert.equal(m.load(a.id).titleSource, 'agenda');
  setNow(T0 + 70 * 60000);
  const b = m.create({ title: '我的会' }); m.control(b.id, 'stop');
  assert.equal(m.load(b.id).title, '我的会');
  setNow(T0 + 200 * 60000);
  const c = m.create({ title: '  ' }); m.control(c.id, 'stop');
  assert.equal(m.load(c.id).title, '未命名会议');
  const w = m.create({ title: '未命名会议', sourceName: '评审会 - XX云会议' }); m.control(w.id, 'stop');
  assert.equal(m.load(w.id).title, '评审会', '传了默认名也按窗口标题降级');
  assert.equal(path.basename(m.dir(a.id)), a.id, '文件夹仍是编号，不断链');
  const index = fs.readFileSync(path.join(m.root, '会议目录对照.txt'), 'utf8');
  assert.match(index, /2026-12-03 14:30 无线算法周例会\t[0-9a-f-]{36}/);
});

test('一键补名：只补「未命名会议」，按纪要第一条议题；用户起过名的不动，补不出的计数返回', t => {
  const { m, setNow } = companion(t, null);
  const a = m.create({}); m.control(a.id, 'stop');
  const x = m.load(a.id); x.summary = '## 议题\n- [T1] 调度器优先级改造 [事件 2]'; m.save(x);
  setNow(T0 + 90 * 60000);
  const b = m.create({ title: '评审会' }); m.control(b.id, 'stop');
  setNow(T0 + 180 * 60000);
  const c = m.create({}); m.control(c.id, 'stop');
  const r = m.autoNameAll();
  assert.deepEqual(r.named.map(n => n.title), ['调度器优先级改造']);
  assert.equal(r.left, 1);
  assert.equal(m.load(b.id).title, '评审会');
  assert.equal(m.load(c.id).title, '未命名会议');
});
