'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const calc = require('../core/attendance-calc.js');
const R = require('../core/company-attendance/reminders.js');

const rec = (d, a, b) => ({ attendanceDate: d, earlyClockInTime: a, lateClockInTime: b || a, earlyClockTag: '智', lateClockTag: '智' });
// 公司班次：08:30–17:30，休息 12:00–13:30、17:30–18:00，标准 8 小时。
const SHIFT_RULES = calc.rulesFromShift({ start: '08:30', end: '17:30', duration: 8, rests: [['12:00', '13:30'], ['17:30', '18:00']] });
const at = (s) => new Date(s.replace(' ', 'T') + ':00');
const ids = (r) => r.notices.map((n) => n.id.split(':')[0]);
const ctx = (records, extra = {}) => ({ records, rules: SHIFT_RULES, holidays: {}, forms: {}, ...extra });

test('满工时：到点后 1 小时内提醒，扣掉休息段；没到点不提醒', () => {
  // 2026-12-08 周二 09:00 上班 → 09:00–12:00 3h，13:30–17:30 4h，18:00 起再 1h → 19:00 满 8 小时
  const c = ctx([rec('2026-12-08', '09:00')]);
  assert.equal(R.dueNotices(null, at('2026-12-08 18:50'), c).notices.length, 0);
  const r = R.dueNotices(null, at('2026-12-08 19:05'), c);
  assert.equal(r.notices.length, 1);
  assert.equal(r.notices[0].title, '今天已满 8 小时，可以下班了');
  assert.equal(r.notices[0].kind, 'attendance');
  assert.equal(r.notices[0].page, 'attendance');
  assert.equal(r.notices[0].cta, '打开考勤');
  assert.equal(r.notices[0].id, 'attendance-full:2026-12-08');
  assert.match(r.notices[0].text, /19:00/);
  // 过了 1 小时窗口（例如 Hub 晚上才开）不再补发
  assert.equal(R.dueNotices(null, at('2026-12-08 20:10'), c).notices.length, 0);
});

test('满工时：防重复、周末不提醒、整天单据不提醒、关掉开关不提醒', () => {
  const c = ctx([rec('2026-12-08', '09:00')]);
  const r1 = R.dueNotices(null, at('2026-12-08 19:05'), c);
  const r2 = R.dueNotices(r1.state, at('2026-12-08 19:20'), c);
  assert.equal(r2.notices.length, 0);
  // 2026-12-12 周六（不是月末周六）
  assert.equal(R.dueNotices(null, at('2026-12-12 19:05'), ctx([rec('2026-12-12', '09:00')])).notices.length, 0);
  const forms = { '2026-12-08': [{ label: '年假', allDay: true }] };
  assert.equal(R.dueNotices(null, at('2026-12-08 19:05'), ctx([rec('2026-12-08', '09:00')], { forms })).notices.length, 0);
  assert.equal(R.dueNotices(null, at('2026-12-08 19:05'), ctx([rec('2026-12-08', '09:00')], { reminders: { full: false } })).notices.length, 0);
});

test('跨午夜：16:00 才到，满工时在次日 00:30，算在当天、不重发', () => {
  // 16:00–17:30 1.5h，18:00 起 6.5h → 00:30
  const c = ctx([rec('2026-12-08', '16:00')]);
  const r = R.dueNotices(null, at('2026-12-09 00:35'), c);
  assert.deepEqual(ids(r), ['attendance-full']);
  assert.equal(r.notices[0].id, 'attendance-full:2026-12-08');
  assert.equal(r.state.day, '2026-12-08');
  assert.equal(R.dueNotices(r.state, at('2026-12-09 01:00'), c).notices.length, 0);
});

test('缺卡：昨天只有一次打卡、没单据时提醒；有单据或打满两次不提醒', () => {
  const recs = [rec('2026-12-07', '09:00'), rec('2026-12-08', '09:00')];
  const r = R.dueNotices(null, at('2026-12-08 09:30'), ctx(recs));
  assert.deepEqual(ids(r), ['attendance-missing']);
  assert.equal(r.notices[0].title, '昨天少一次打卡，记得补卡');
  assert.equal(r.notices[0].id, 'attendance-missing:2026-12-07');
  // 08:00 前不打扰
  assert.equal(R.dueNotices(null, at('2026-12-08 07:30'), ctx(recs)).notices.length, 0);
  // 整天单据
  const allDay = { '2026-12-07': [{ label: '事假', allDay: true }] };
  assert.equal(R.dueNotices(null, at('2026-12-08 09:30'), ctx(recs, { forms: allDay })).notices.length, 0);
  // 有按时段的单据也不提醒（可能是公干出门）
  const part = { '2026-12-07': [{ label: '公干', from: '13:30', to: '17:30' }] };
  assert.equal(R.dueNotices(null, at('2026-12-08 09:30'), ctx(recs, { forms: part })).notices.length, 0);
  // 两次打卡
  assert.equal(R.dueNotices(null, at('2026-12-08 09:30'), ctx([rec('2026-12-07', '09:00', '18:30'), rec('2026-12-08', '09:00')])).notices.length, 0);
  // 昨天是周末
  assert.equal(R.dueNotices(null, at('2026-12-14 09:30'), ctx([rec('2026-12-13', '10:00')])).notices.length, 0);
  assert.equal(R.dueNotices(null, at('2026-12-08 09:30'), ctx(recs, { reminders: { missing: false } })).notices.length, 0);
});

test('月末周六：前一天 14:00 起提醒；普通周五不提醒', () => {
  // 2026-12-26 是 12 月最后一个周六
  assert.equal(calc.dayKind('2026-12-26'), 'lastSaturday');
  const r = R.dueNotices(null, at('2026-12-25 15:00'), ctx([]));
  assert.deepEqual(ids(r), ['attendance-workweekend']);
  assert.equal(r.notices[0].title, '明天是月末周六，正常上班');
  assert.equal(R.dueNotices(null, at('2026-12-25 11:00'), ctx([])).notices.length, 0);
  assert.equal(R.dueNotices(null, at('2026-12-18 15:00'), ctx([])).notices.length, 0);
  assert.equal(R.dueNotices(null, at('2026-12-25 15:00'), ctx([], { reminders: { lastSat: false } })).notices.length, 0);
});

test('调休补班的周日也提醒', () => {
  // 2027-01-31 周日 春节调休
  const r = R.dueNotices(null, at('2027-01-30 15:00'), ctx([]));
  assert.equal(r.notices[0].title, '明天是春节调休，正常上班');
});

test('节假日倒计时：连休前 3 天和前 1 天各一句，其他天不说', () => {
  // 2027 元旦：2027-01-01 周五放假，连上周末共 3 天
  const holidays = { '2027-01-01': '元旦', '2027-01-02': '元旦', '2027-01-03': '元旦' };
  const r3 = R.dueNotices(null, at('2026-12-29 10:00'), ctx([], { holidays }));
  assert.deepEqual(ids(r3), ['attendance-holiday']);
  assert.equal(r3.notices[0].title, '离元旦还有 3 天，连休 3 天');
  const r1 = R.dueNotices(null, at('2026-12-31 10:00'), ctx([], { holidays }));
  assert.equal(r1.notices[0].title, '明天就放元旦啦，连休 3 天');
  assert.equal(R.dueNotices(null, at('2026-12-30 10:00'), ctx([], { holidays })).notices.length, 0);
  assert.equal(R.dueNotices(null, at('2026-12-29 10:00'), ctx([], { holidays, reminders: { holiday: false } })).notices.length, 0);
});

test('连续晚走关怀：前 3 个工作日都 22 点后走才提醒', () => {
  const late = [rec('2026-12-03', '09:00', '22:30'), rec('2026-12-04', '09:00', '22:10'), rec('2026-12-07', '09:00', '23:00'), rec('2026-12-08', '09:30')];
  const r = R.dueNotices(null, at('2026-12-08 17:00'), ctx(late));
  assert.deepEqual(ids(r), ['attendance-care']);
  assert.match(r.notices[0].text, /22:30、22:10、23:00/);
  const broken = [rec('2026-12-03', '09:00', '22:30'), rec('2026-12-04', '09:00', '19:00'), rec('2026-12-07', '09:00', '23:00')];
  assert.equal(R.dueNotices(null, at('2026-12-08 17:00'), ctx(broken)).notices.length, 0);
  assert.equal(R.dueNotices(null, at('2026-12-08 12:00'), ctx(late)).notices.length, 0);
  assert.equal(R.dueNotices(null, at('2026-12-08 17:00'), ctx(late, { reminders: { care: false } })).notices.length, 0);
});

test('每天最多 2 条；低优先级给待到点的满工时留名额', () => {
  // 12-31：昨天缺卡 + 明天放元旦 + 前 3 天晚走 + 今天 09:00 上班（19:00 满 8 小时）
  const holidays = { '2027-01-01': '元旦' };
  const recs = [rec('2026-12-25', '09:00', '22:30'), rec('2026-12-28', '09:00', '22:30'), rec('2026-12-29', '09:00', '22:30'), rec('2026-12-30', '09:00'), rec('2026-12-31', '09:00')];
  // 上午：缺卡发出；节假日要等，因为满工时还没到点、只剩 1 个名额
  const a = R.dueNotices(null, at('2026-12-31 10:00'), ctx(recs, { holidays }));
  assert.deepEqual(ids(a), ['attendance-missing']);
  // 晚上 19:05：满工时发出，名额用完
  const b = R.dueNotices(a.state, at('2026-12-31 19:05'), ctx(recs, { holidays }));
  assert.deepEqual(ids(b), ['attendance-full']);
  const c = R.dueNotices(b.state, at('2026-12-31 19:30'), ctx(recs, { holidays }));
  assert.equal(c.notices.length, 0);
  assert.equal(c.state.sent.length, 2);
  // 满工时关掉时，节假日可以占第 2 个名额
  const d = R.dueNotices(null, at('2026-12-31 10:00'), ctx(recs, { holidays, reminders: { full: false } }));
  assert.deepEqual(ids(d), ['attendance-missing', 'attendance-holiday']);
});

test('新的一天名额重置', () => {
  const s = { day: '2026-12-07', sent: ['a', 'b'] };
  const r = R.dueNotices(s, at('2026-12-08 19:05'), ctx([rec('2026-12-08', '09:00')]));
  assert.equal(r.notices.length, 1);
  assert.equal(r.state.day, '2026-12-08');
});

test('设置项：默认全开，setSettings 只改给出的开关；service tick 发提醒且不重发', () => {
  assert.deepEqual(R.normalizeReminders(undefined), { full: true, missing: true, lastSat: true, holiday: true, care: true });
  const { CompanyAttendance } = require('../core/company-attendance/service.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-rem-'));
  try {
    let now = at('2026-12-08 19:05');
    const sent = [];
    const svc = new CompanyAttendance({ dataDir: dir, noTimer: true, now: () => now, publish: (n) => sent.push(n), accountEmail: () => 'a@example.com' });
    assert.equal(svc.settings().reminders.full, true);
    const s = svc.setSettings({ reminders: { care: false } });
    assert.deepEqual(s.reminders, { full: true, missing: true, lastSat: true, holiday: true, care: false });
    svc.setSettings({ reminders: { holiday: false } });
    assert.equal(svc.settings().reminders.care, false);
    assert.equal(svc.settings().reminders.holiday, false);
    svc.write('records', [{ date: '2026-12-08', first: '09:00', last: '09:00', firstTag: '智', lastTag: '智' }]);
    const out = svc.dailyReminders();
    assert.equal(out.length, 1);
    assert.match(sent[0].title, /^今天已满 \d/);
    now = at('2026-12-08 19:15');
    assert.equal(svc.dailyReminders().length, 0);
    assert.equal(sent.length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('补读上班卡：今天读成功但没有今天的上班卡，10:00 后补读一次，之后不再读', async () => {
  const { CompanyAttendance } = require('../core/company-attendance/service.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-retry-'));
  try {
    let now = at('2026-12-08 07:30');
    let calls = 0, withToday = false;
    const card = (d, a, b) => ({ attendanceDate: d, earlyClockInTime: a, lateClockInTime: b, earlyClockTag: '智', lateClockTag: '智' });
    const svc = new CompanyAttendance({ dataDir: dir, noTimer: true, now: () => now, accountEmail: () => 'a@corp.example',
      browser: { capture: async () => { calls += 1; return { json: [{ url: 'https://x/queryCardRecord', json: [card('2026-12-07', '09:00', '19:00'), ...(withToday ? [card('2026-12-08', '09:05', '09:05')] : [])] }] }; }, login: async () => ({ ok: true }) } });
    await svc.tick();                       // 07:30 当天第一次读：还没打上班卡
    assert.equal(calls, 1);
    assert.equal(svc.arrivalRetryDue(), false); // 10 点前不补
    now = at('2026-12-08 09:50');
    await svc.tick();
    assert.equal(calls, 1);
    now = at('2026-12-08 10:05');
    withToday = true;
    assert.equal(svc.arrivalRetryDue(), true);
    await svc.tick();                       // 补读一次，拿到今天的上班卡
    assert.equal(calls, 2);
    assert.ok(svc.status().records.some((r) => r.date === '2026-12-08'));
    now = at('2026-12-08 12:00');
    await svc.tick();
    assert.equal(calls, 2);
    // 补读失败或仍没有上班卡，也不再读第二次
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'att-retry2-'));
    try {
      now = at('2026-12-08 07:30'); let n2 = 0;
      const s2 = new CompanyAttendance({ dataDir: dir2, noTimer: true, now: () => now, accountEmail: () => 'a@corp.example',
        browser: { capture: async () => { n2 += 1; return { json: [{ url: 'https://x/queryCardRecord', json: [card('2026-12-07', '09:00', '19:00')] }] }; }, login: async () => ({ ok: true }) } });
      await s2.tick(); now = at('2026-12-08 10:30'); await s2.tick(); now = at('2026-12-08 15:00'); await s2.tick();
      assert.equal(n2, 2);
      // 周末不补
      now = at('2026-12-12 07:30'); await s2.tick(); now = at('2026-12-12 11:00'); await s2.tick();
      assert.equal(n2, 3);
    } finally { fs.rmSync(dir2, { recursive: true, force: true }); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('文案：一句话、有温度，跨午夜写「次日」，不写「扣掉休息段」', () => {
  const full = R.dueNotices(null, at('2026-12-08 19:05'), ctx([rec('2026-12-08', '09:00')])).notices[0];
  assert.equal(full.text, '09:00 到岗，按你的班次 19:00 就满了，辛苦啦');
  const night = R.dueNotices(null, at('2026-12-09 00:35'), ctx([rec('2026-12-08', '16:00')])).notices[0];
  assert.equal(night.text, '16:00 到岗，按你的班次 次日 00:30 就满了，辛苦啦');
  const own = R.dueNotices(null, at('2026-12-08 18:35'), { records: [rec('2026-12-08', '09:00')], holidays: {}, forms: {} }).notices[0];
  assert.equal(own.text, '09:00 到岗，按你的工作时间 18:30 就满了，辛苦啦');
  const hol = R.dueNotices(null, at('2026-12-31 10:00'), ctx([], { holidays: { '2027-01-01': '法定假 元旦' } })).notices[0];
  assert.match(hol.title, /^明天就放元旦啦/);
  const miss = R.dueNotices(null, at('2026-12-08 09:30'), ctx([rec('2026-12-07', '09:00'), rec('2026-12-08', '09:00')])).notices[0];
  assert.equal(miss.text, '周一（12/7）只看到 09:00 这一次，趁还记得去补一下吧');
  for (const n of [full, night, own, hol, miss]) assert.doesNotMatch(n.title + n.text, /扣掉|休息段|单据/);
});

test('终审必改 2：假期里不再天天说「明天就放」，连休前一天照常说', () => {
  // 国庆 2026-10-01（周四）–10-07（周三），10-10 周六补班
  const holidays = {};
  for (let d = 1; d <= 7; d += 1) holidays[`2026-10-0${d}`] = '法定假 国庆';
  const say = (day) => R.dueNotices(null, at(day + ' 10:00'), ctx([], { holidays })).notices.filter((n) => n.id.startsWith('attendance-holiday')).map((n) => n.title);
  assert.deepEqual(say('2026-09-30'), ['明天就放国庆啦，连休 7 天']);
  for (const d of ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06']) assert.deepEqual(say(d), [], d);
  // 周末连着周一的法定假：周五说一次，周六、周日不说
  const may = { '2026-05-04': '劳动节' };
  const sayMay = (day) => R.dueNotices(null, at(day + ' 10:00'), ctx([], { holidays: may })).notices.filter((n) => n.id.startsWith('attendance-holiday')).map((n) => n.title);
  assert.equal(R.nextBreak('2026-05-01', { holidays: { '2026-05-04': true } }).start, '2026-05-02');
  assert.deepEqual(sayMay('2026-04-29'), ['离劳动节还有 3 天，连休 3 天']);
  assert.deepEqual(sayMay('2026-05-01'), ['明天就放劳动节啦，连休 3 天']);
  assert.deepEqual(sayMay('2026-05-02'), []);
  assert.deepEqual(sayMay('2026-05-03'), []);
  // 假期里能看到下一段连休（跳过当前这段继续找）
  const b = R.nextBreak('2026-10-03', { holidays: { ...Object.fromEntries(Object.keys(holidays).map((k) => [k, true])), '2026-10-26': true } });
  assert.equal(b.start, '2026-10-24');
});

test('终审必改 6：凌晨 00:00–04:59 不发缺卡、节假日、周末上班（日期称呼会差一天）', () => {
  // 2026-12-26 00:30（仍算 12-25 周五）：不说「明天是月末周六」
  assert.equal(R.dueNotices(null, at('2026-12-26 00:30'), ctx([])).notices.length, 0);
  assert.equal(R.dueNotices(null, at('2026-12-25 22:50'), ctx([])).notices[0].title, '明天是月末周六，正常上班');
  assert.equal(R.dueNotices(null, at('2026-12-25 23:10'), ctx([])).notices.length, 0);
  // 2027-01-01 00:30：不说「明天就放元旦啦」
  assert.equal(R.dueNotices(null, at('2027-01-01 00:30'), ctx([], { holidays: { '2027-01-01': '元旦' } })).notices.length, 0);
  assert.equal(R.dueNotices(null, at('2026-12-31 22:10'), ctx([], { holidays: { '2027-01-01': '元旦' } })).notices.length, 0);
  // 12-09 00:30（仍算 12-08）：不把 12-07 说成「昨天」
  const recs = [rec('2026-12-07', '09:00'), rec('2026-12-08', '09:00', '19:00')];
  assert.equal(R.dueNotices(null, at('2026-12-09 00:30'), ctx(recs)).notices.length, 0);
  assert.equal(R.dueNotices(null, at('2026-12-08 22:10'), ctx(recs)).notices.length, 0);
  // 满工时仍允许跨午夜（见跨午夜用例）
});

test('还没读到今天的上班卡时，早上的节假日提醒也给晚上的满工时留名额', () => {
  const holidays = { '2027-01-01': '元旦' };
  const recs = [rec('2026-12-30', '09:00')];   // 昨天缺卡；今天还没读到上班卡
  const a = R.dueNotices(null, at('2026-12-31 09:30'), ctx(recs, { holidays }));
  assert.deepEqual(ids(a), ['attendance-missing']);
  const b = R.dueNotices(a.state, at('2026-12-31 19:05'), ctx([...recs, rec('2026-12-31', '09:00')], { holidays }));
  assert.deepEqual(ids(b), ['attendance-full']);
});

test('终审必改 3：同步途中 tick 写下的提醒记录、补读标记，不被同步结尾的写回抹掉；同步在跑时不补读', { timeout: 10000 }, async () => {
  const { CompanyAttendance } = require('../core/company-attendance/service.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-race-'));
  try {
    let now = at('2026-12-08 07:30');
    let calls = 0, release = null;
    const card = (d, a, b) => ({ attendanceDate: d, earlyClockInTime: a, lateClockInTime: b, earlyClockTag: '智', lateClockTag: '智' });
    const sent = [];
    const svc = new CompanyAttendance({ dataDir: dir, noTimer: true, now: () => now, accountEmail: () => 'a@corp.example', publish: (n) => sent.push(n.id),
      browser: { capture: async () => {
        calls += 1;
        if (calls >= 2 && !release) await new Promise((r) => { release = r; });
        return { json: [{ url: 'https://x/queryCardRecord', json: [card('2026-12-07', '09:00', '09:00')] }] };
      }, login: async () => ({ ok: true }) } });
    await svc.tick();                                  // 07:30 当天第一次读成功；昨天缺卡（10 点前不提醒缺卡要 08:00 后）
    assert.equal(calls, 1);
    now = at('2026-12-08 10:05');
    const manual = svc.sync({ reason: 'manual' });     // 手动刷新，卡在网络上
    await new Promise((r) => setImmediate(r));
    await svc.tick();                                  // 同步在跑：不补读、不记补读标记；照常发缺卡提醒
    assert.equal(calls, 2);
    assert.equal(svc.read('state', {}).arrivalRetryDay, undefined);
    assert.deepEqual(sent, ['attendance-missing:2026-12-07']);
    release(); await manual;
    const st = svc.read('state', {});
    assert.deepEqual(st.remindersTold.sent, ['attendance-missing:2026-12-07'], '同步写回后提醒记录还在');
    now = at('2026-12-08 10:15');
    await svc.tick();                                  // 同步结束、仍没有今天的上班卡 → 补读一次
    assert.equal(calls, 3);
    assert.equal(svc.read('state', {}).arrivalRetryDay, '2026-12-08');
    for (const t of ['10:25', '10:35', '11:00']) { now = at('2026-12-08 ' + t); await svc.tick(); }
    assert.equal(calls, 3, '补读只一次');
    assert.deepEqual(sent, ['attendance-missing:2026-12-07'], '同一条提醒不重发');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
