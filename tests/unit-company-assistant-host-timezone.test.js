'use strict';
// Issue #29：电脑时区不是东八区时（出差到东一区），会议、待办、提醒按电脑当前时区显示与计算。
// 必须在加载任何模块前设好时区：显示时区在模块加载时读一次。
process.env.TZ = 'Europe/Berlin';
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../core/company-assistant/data');
const reviewer = require('../core/company-assistant/reply-review');
const { queryRange } = require('../core/company-assistant/query-tool');
const { request } = require('../core/company-assistant/meeting-search');
const page = require('../renderer/company-assistant-page');

// 北京时间 2026-12-01 18:00 开始、19:00 结束的会（冬令时柏林 UTC+01:00，应显示 11:00）。
const START = Date.parse('2026-12-01T18:00:00+08:00'), END = Date.parse('2026-12-01T19:00:00+08:00');

test('显示时区跟电脑走：东一区显示 11:00，标注本机时区', () => {
  assert.equal(D.DISPLAY_ZONE, 'Europe/Berlin');
  assert.equal(D.ZONE_WORD, '本机时区');
  const [m] = D.meetings({ meetings: [{ meetingId: 'm1', subject: '方案评审', meetingStartTime: START, meetingEndTime: END }] });
  assert.equal(m.start, START); // 存储仍是绝对时间
  assert.equal(D.clock(m.start), '11:00');
  assert.match(m.displayRange, /^2026-12-01（周二）11:00 – 12:00（本机时区 UTC\+01:00）$/);
  assert.equal(page.shortMeetingText(`${m.displayRange} 方案评审`), '11:00 – 12:00 方案评审');
  assert.equal(page.shanghaiClock(START), '11:00'); // 界面「今天」栏同一时区
});

test('日历带 China Standard Time 的会也换算成本机时间', () => {
  const [e] = D.calendarEvents({ events: [{ id: 'c1', subject: '周会', start: { dateTime: '2026-12-01T18:00:00', timeZone: 'China Standard Time' }, end: { dateTime: '2026-12-01T19:00:00', timeZone: 'China Standard Time' } }] });
  assert.equal(e.start, START);
  assert.equal(D.clock(e.start), '11:00');
});

test('「今天」按本机日界线：柏林 12-01 23:30 的会算 12-01，不算北京的 12-02', () => {
  assert.equal(D.zonedAt('2026-12-01'), Date.UTC(2026, 10, 30, 23));
  const late = Date.parse('2026-12-01T23:30:00+01:00');
  const snap = { meetings: D.meetings({ meetings: [{ meetingId: 'late', subject: '晚会', meetingStartTime: late, meetingEndTime: late + 1800000 }] }), calendar: [] };
  assert.deepEqual(D.todaysMeetings(snap, '2026-12-01').map(m => m.id), ['late']);
  assert.deepEqual(D.todaysMeetings(snap, '2026-12-02').map(m => m.id), []);
  const r = queryRange({ period: 'today' }, late);
  assert.equal(r.start, Date.UTC(2026, 10, 30, 23)); assert.equal(r.end, Date.UTC(2026, 11, 1, 23)); assert.equal(r.timeZone, 'Europe/Berlin');
});

test('夏令时切换日的「今天」是 23 小时，不是写死 24 小时', () => {
  const r = queryRange({ period: 'today' }, Date.parse('2026-03-29T12:00:00+02:00'));
  assert.equal(r.end - r.start, 23 * 3600000);
});

test('定点任务按本机墙上时刻触发：复核 9 点是柏林 9 点', () => {
  const next = reviewer.nextSlotAt(Date.parse('2026-12-01T08:00:00+01:00'));
  assert.equal(next, Date.parse('2026-12-01T09:00:00+01:00'));
});

test('会议检索的日期按本机整天算', () => {
  const q = request({ query: '评审', from: '2026-12-01', to: '2026-12-01' });
  assert.equal(q.from, Date.parse('2026-12-01T00:00:00+01:00'));
  assert.equal(q.to, Date.parse('2026-12-02T00:00:00+01:00') - 1);
});

test('桌宠待办：「3点 交周报」是本机 15 点，卡片上的时刻也按本机时区写', () => {
  const { parseTodo, whenText } = require('../core/hub-pet/todo-parse');
  const now = Date.parse('2026-12-01T10:00:00+01:00');
  const r = parseTodo('3点 交周报', now);
  assert.equal(r.at, Date.parse('2026-12-01T15:00:00+01:00'));
  assert.equal(whenText(START, now), '11:00');
  assert.equal(whenText(Date.parse('2026-12-02T09:00:00+01:00'), now), '明天 9:00');
});

test('让助理「下午三点提醒我」：不带时区的时刻按本机时区理解，提醒到点时刻正确', () => {
  assert.equal(D.timeValue('2026-12-01T15:00:00', D.DISPLAY_ZONE).at, Date.parse('2026-12-01T15:00:00+01:00'));
});

// ---- 返工 r1（审查 P1-3 / P1-4 / P1-5）----
test('非法日期不滚到下个月：2026-02-30 判无效，会议查询照样报日期无效', async () => {
  assert.ok(Number.isNaN(D.zonedAt('2026-02-30')));
  assert.ok(Number.isNaN(D.zonedAt('2026-13-01')));
  const { AssistantQuery } = require('../core/company-assistant/query-tool');
  assert.equal(AssistantQuery.prototype.localTime('2026-02-30'), '2026-02-30');
  // 夏令时缺失/重复的那一刻仍就近取，不是 NaN
  assert.equal(new Date(D.zonedAt('2026-03-29', '02:30:00')).toISOString(), '2026-03-29T01:30:00.000Z');
  assert.ok(Number.isFinite(D.zonedAt('2026-10-25', '02:30:00')));
});

test('日历拉取：本机不在东八区时请求日期两头各多一天，再按本机整天精确裁掉', async () => {
  const { collectCalendar } = require('../core/company-assistant/queries');
  const range = { start: D.zonedAt('2026-12-01'), end: D.zonedAt('2026-12-02') };
  let args;
  // 柏林 12-01 20:00（= 北京 12-02 03:00）的会：服务端若按北京日期过滤，原来的 12-01~12-02 会漏掉它
  const late = { id: 'late', subject: '晚会', start: { dateTime: '2026-12-02T03:00:00', timeZone: 'China Standard Time' }, end: { dateTime: '2026-12-02T04:00:00', timeZone: 'China Standard Time' } };
  const other = { id: 'other', subject: '次日', start: { dateTime: '2026-12-02T10:00:00', timeZone: 'W. Europe Standard Time' }, end: { dateTime: '2026-12-02T11:00:00', timeZone: 'W. Europe Standard Time' } };
  const out = await collectCalendar(async (_label, a) => { args = a; return { events: [late, other] }; }, range);
  assert.equal(args[args.indexOf('--start') + 1], '2026-11-30');
  assert.equal(args[args.indexOf('--end') + 1], '2026-12-03');
  assert.deepEqual(out.events.map(e => e.subject), ['晚会']);
});

test('Outlook 常见 Windows 时区名（欧洲、亚太、北美）都认得，不再判待核对', () => {
  const at = zone => D.timeValue({ dateTime: '2026-12-01T10:00:00', timeZone: zone });
  assert.equal(at('W. Europe Standard Time').at, Date.parse('2026-12-01T10:00:00+01:00'));
  assert.equal(at('Romance Standard Time').at, Date.parse('2026-12-01T10:00:00+01:00'));
  assert.equal(at('Central European Standard Time').at, Date.parse('2026-12-01T10:00:00+01:00'));
  assert.equal(at('Central Europe Standard Time').at, Date.parse('2026-12-01T10:00:00+01:00'));
  assert.equal(at('Tokyo Standard Time').at, Date.parse('2026-12-01T10:00:00+09:00'));
  assert.equal(at('Singapore Standard Time').at, Date.parse('2026-12-01T10:00:00+08:00'));
  assert.equal(at('India Standard Time').at, Date.parse('2026-12-01T10:00:00+05:30'));
  assert.equal(at('Central Standard Time').at, Date.parse('2026-12-01T10:00:00-06:00'));
  assert.equal(at('Mars Standard Time').status, 'unknown', '没列的仍判待核对，不猜');
});

test('「今天」栏：跨本地午夜的会标昨日/次日，全天事件标全天，不再只剩孤立起点', () => {
  const bj = s => Date.parse(s + '+08:00');
  // 北京 06:30–08:00 = 柏林昨晚 23:30 – 今天 01:00
  assert.equal(page.meetingWhen({ start: bj('2026-12-01T06:30:00'), end: bj('2026-12-01T08:00:00') }, '2026-12-01'), '昨日 23:30–01:00');
  assert.equal(page.meetingWhen({ start: bj('2026-12-02T06:30:00'), end: bj('2026-12-02T08:00:00') }, '2026-12-01'), '23:30–次日 01:00');
  assert.equal(page.meetingWhen({ start: START, end: END }, '2026-12-01'), '11:00–12:00');
  // 北京整天的全天事件在柏林是昨天 17:00 到今天 17:00
  const [e] = D.calendarEvents({ events: [{ id: 'a', subject: '培训', isAllDay: true, start: { dateTime: '2026-12-01T00:00:00', timeZone: 'China Standard Time' }, end: { dateTime: '2026-12-02T00:00:00', timeZone: 'China Standard Time' } }] });
  assert.equal(page.meetingWhen({ start: e.start, end: e.end, allDay: true }, '2026-12-01'), '全天（昨日 17:00–17:00）');
  assert.equal(page.meetingWhen({ start: Date.parse('2026-12-01T00:00:00+01:00'), end: Date.parse('2026-12-02T00:00:00+01:00'), allDay: true }, '2026-12-01'), '全天');
  assert.equal(page.meetingWhen({ allDay: true }, '2026-12-01'), '全天');
  // 简报条目把「全天」透传给界面
  const brief = require('../core/company-assistant/brief');
  const b = brief.fallbackBrief({ calendar: [e] }, { day: '2026-12-01', now: Date.parse('2026-12-01T09:00:00+01:00') });
  const item = b.sections.find(s => s.key === 'meetings')?.items?.[0];
  assert.equal(item?.allDay, true);
});
