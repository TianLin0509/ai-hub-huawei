'use strict';
// 桌宠每日固定提醒 + 待办紧急程度（2026-12-04）：排期（跨天、工作日、指定星期、时区与夏令时）、到点气泡、
// Hub 关着时只补最近一次并标「错过」、开关/修改/删除、持久化与旧数据兼容；待办红黄绿三档与排序持久化。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { NoticeBus } = require('../core/company-assistant/notice-bus');
const { dailyPrev, dailyNext, repeatText, DAILY_MAX } = require('../core/company-assistant/pet-reminders');

// 本机时区 2026-12-03（周四）10:00
const at = (y, mo, d, h, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const NOW = at(2026, 12, 3, 10);
const MIN = 60000, HOUR = 3600000, DAY = 24 * HOUR;

function fixture(t, { pet = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-daily-'));
  const timers = new Map(), instances = [];
  let time = NOW, serial = 0;
  function create() {
    const bus = new NoticeBus({ now: () => time });
    const published = [];
    bus.on('notice', n => published.push(n));
    const a = new CompanyAssistant({ dataDir: root, noTools: true, now: () => time, bus, isPetEnabled: () => pet,
      getSession: () => null, resolveCli: () => null, logger: { warn() {} },
      reminderSetTimeout: (fn, ms) => { const id = ++serial; timers.set(id, { fn, ms }); return id; }, reminderClearTimeout: id => timers.delete(id) });
    a.saveState({ sessionId: 'assistant-session' });
    a.published = published;
    instances.push(a);
    return a;
  }
  const a = create();
  a.petReminders.start();
  t.after(() => { for (const i of instances) i.petReminders.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, a, create, timers, now: () => time, set: v => { time = v; },
    nextTimer: () => [...timers.values()].sort((x, y) => x.ms - y.ms)[0],
    // 模拟定时器到点：时间推到最近一个定时器的时刻再触发。
    fire: () => { const [id, timer] = [...timers.entries()].sort((x, y) => x[1].ms - y[1].ms)[0]; timers.delete(id); time += timer.ms; timer.fn(); },
    file: () => JSON.parse(fs.readFileSync(a.file('pet-reminders.json'), 'utf8')) };
}

test('schedule math: daily, weekdays over the weekend, chosen weekdays, and across midnight', () => {
  const daily = { time: '09:00', days: [0, 1, 2, 3, 4, 5, 6] }, wd = { time: '09:00', days: [1, 2, 3, 4, 5] };
  assert.equal(dailyPrev(daily, NOW), at(2026, 12, 3, 9));
  assert.equal(dailyNext(daily, NOW), at(2026, 12, 4, 9));
  assert.equal(dailyNext(daily, at(2026, 12, 3, 8, 59)), at(2026, 12, 3, 9), 'same day before the time');
  assert.equal(dailyPrev(daily, at(2026, 12, 3, 9)), at(2026, 12, 3, 9), 'exactly on time counts as due');
  // 周五 18:00 之后的下一个工作日是下周一；周日回看最近一次是周五。
  assert.equal(dailyNext(wd, at(2026, 12, 4, 18)), at(2026, 12, 7, 9));
  assert.equal(dailyPrev(wd, at(2026, 12, 6, 12)), at(2026, 12, 4, 9));
  // 跨零点：23:30 的规则，23:50 时上一次是今晚、下一次是明晚；00:10 时上一次是昨晚。
  const late = { time: '23:30', days: [0, 1, 2, 3, 4, 5, 6] };
  assert.equal(dailyPrev(late, at(2026, 12, 3, 23, 50)), at(2026, 12, 3, 23, 30));
  assert.equal(dailyNext(late, at(2026, 12, 3, 23, 50)), at(2026, 12, 4, 23, 30));
  assert.equal(dailyPrev(late, at(2026, 12, 4, 0, 10)), at(2026, 12, 3, 23, 30));
  // 只选周三：周四之后下一次是下周三。
  assert.equal(dailyNext({ time: '14:00', days: [3] }, NOW), at(2026, 12, 9, 14));
  assert.equal(dailyPrev({ time: '14:00', days: [3] }, NOW), at(2026, 12, 2, 14));
  assert.equal(repeatText([0, 1, 2, 3, 4, 5, 6]), '每天');
  assert.equal(repeatText([1, 2, 3, 4, 5]), '工作日');
  assert.equal(repeatText([0, 1, 3]), '每周一、三、日');
  assert.equal(dailyNext({ time: '25:00', days: [1] }, NOW), null);
  assert.equal(dailyNext({ time: '09:00', days: [] }, NOW), null);
});

test('time zones: wall-clock time is kept on DST switch days in another zone', () => {
  // 在纽约时区（2026-03-08 凌晨 2 点切夏令时）跑：前后两天的 9:00 都是当地墙上 9:00，间隔 23 小时。
  const code = `process.env.TZ = 'America/New_York';
    const { dailyPrev, dailyNext } = require(${JSON.stringify(path.join(__dirname, '../core/company-assistant/pet-reminders.js'))});
    const r = { time: '09:00', days: [0,1,2,3,4,5,6] };
    const now = new Date(2026, 2, 7, 12).getTime();
    const next = dailyNext(r, now), prev = dailyPrev(r, now);
    console.log(JSON.stringify({ next: new Date(next).toString(), hours: (next - prev) / 3600000, local: new Date(next).getHours() }));`;
  const out = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', windowsHide: true });
  assert.equal(out.status, 0, out.stderr);
  const r = JSON.parse(out.stdout.trim());
  assert.equal(r.local, 9);
  assert.equal(r.hours, 23, 'the DST day is 23 hours long');
  assert.match(r.next, /Mar 08 2026 09:00/);
});

test('a new rule does not fire for a time already past today; it fires next day with 知道了 / 10 分钟后 chips', t => {
  const f = fixture(t), r = f.a.petReminders;
  const v = r.dailySave({ title: '写日报', time: '09:00', days: 'daily' });
  assert.equal(v.repeatText, '每天');
  assert.equal(v.next, at(2026, 12, 4, 9));
  assert.equal(v.nextText, '明天 9:00');
  assert.equal(f.a.published.length, 0, 'nothing fires on save');
  assert.equal(f.nextTimer().ms, at(2026, 12, 4, 9) - NOW, 'timer set for tomorrow 9:00');
  f.fire();
  assert.equal(f.now(), at(2026, 12, 4, 9));
  assert.equal(f.a.published.length, 1);
  const n = f.a.published[0];
  assert.equal(n.title, '写日报');
  assert.deepEqual(n.chips.map(c => c.label), ['知道了', '10 分钟后']);
  assert.match(n.text, /每日提醒/);
  assert.doesNotMatch(n.title, /错过/);
  const todo = r.todos().today.find(x => x.title === '写日报');
  assert.equal(todo.daily, true);
  assert.equal(todo.due, true);
  // 下一次排到后天 9:00；没点「知道了」的旧一条在后天到点时自动收起，只留一条。
  assert.equal(f.nextTimer().ms, DAY);
  f.fire();
  assert.equal(f.a.published.length, 2);
  assert.equal(r.todos().today.filter(x => x.title === '写日报').length, 1);
  // 「知道了」：完成这一次，规则继续。
  assert.deepEqual(f.a.bus.acknowledgeReminders([f.a.published[1].id]), [f.a.published[1].id]);
  assert.equal(r.todos().today.filter(x => x.title === '写日报').length, 0);
  assert.equal(r.dailyList().rules[0].next, at(2026, 12, 6, 9));
});

test('snooze from the bubble re-fires the daily one in 10 minutes and keeps the 知道了 chip', t => {
  const f = fixture(t), r = f.a.petReminders;
  r.dailySave({ title: '喝水', time: '10:30', days: 'daily' });
  f.fire();
  const first = f.a.published[0];
  assert.equal(f.a.bus.snoozeReminder(first.id, 10 * MIN), true);
  assert.equal(f.nextTimer().ms, 10 * MIN);
  assert.deepEqual(f.a.bus.reminders(), [], 'snoozed one leaves the pet until due again');
  f.fire();
  assert.equal(f.now(), at(2026, 12, 3, 10, 40));
  const [again] = f.a.bus.reminders();
  assert.equal(again.id, first.id);
  assert.equal(again.chips[0].label, '知道了');
});

test('Hub closed for days: on start only the latest missed occurrence fires, marked missed; older than 24h is skipped', t => {
  const f = fixture(t), r = f.a.petReminders;
  r.dailySave({ title: '站会', time: '09:30', days: 'daily' });
  r.dailySave({ title: '周报', time: '17:00', days: [4] });            // 只在周四
  r.close();
  // 关了三天，周日 12:00 打开：每天的只补今天 9:30 一次；周四的上一次已超过 24 小时，不补。
  f.set(at(2026, 12, 6, 12));
  const b = f.create();
  b.petReminders.start();
  assert.equal(b.published.length, 1);
  const n = b.published[0];
  assert.match(n.title, /^错过的提醒：站会/);
  assert.match(n.text, /原定/);
  assert.equal(n.scheduledAt, at(2026, 12, 6, 9, 30));
  const rules = b.petReminders.dailyList().rules;
  assert.equal(rules.find(x => x.title === '周报').next, at(2026, 12, 10, 17));
  // 再重启一次不会重复补。
  b.petReminders.close();
  const c = f.create();
  c.petReminders.start();
  assert.equal(c.published.length, 0);
});

test('weekday rule: nothing on the weekend, Monday morning fires on time', t => {
  const f = fixture(t), r = f.a.petReminders;
  f.set(at(2026, 12, 4, 18));                                          // 周五傍晚建
  r.dailySave({ title: '看日程', time: '08:50', days: 'weekdays' });
  // 定时器一次最多等 24 小时，周末醒两次但什么都不发。
  while (!f.a.published.length) f.fire();
  assert.equal(f.now(), at(2026, 12, 7, 8, 50), 'skips Saturday and Sunday');
  assert.equal(f.a.published.length, 1);
  assert.equal(f.a.published[0].missed, undefined);
  assert.doesNotMatch(f.a.published[0].title, /错过/);
});

test('toggle, edit and remove: paused rules never fire; re-enabling or moving earlier does not fire the past one', t => {
  const f = fixture(t), r = f.a.petReminders;
  const v = r.dailySave({ title: '打卡', time: '11:00', days: 'daily' });
  r.dailyToggle(v.id, false);
  assert.equal(r.dailyList().rules[0].enabled, false);
  assert.equal(f.timers.size, 0, 'no timer for a paused rule');
  f.set(at(2026, 12, 3, 12));
  r.tick();
  assert.equal(f.a.published.length, 0);
  r.dailyToggle(v.id, true);
  assert.equal(f.a.published.length, 0, 're-enabling after 11:00 does not fire today');
  assert.equal(r.dailyList().rules[0].next, at(2026, 12, 4, 11));
  // 改成 11:30（也已过去）：不补；内容改了照样保存。
  const e = r.dailySave({ id: v.id, title: '下班打卡', time: '11:30', days: 'weekdays' });
  assert.equal(e.title, '下班打卡');
  assert.equal(e.repeatText, '工作日');
  assert.equal(f.a.published.length, 0);
  assert.equal(r.dailyRemove(v.id), true);
  assert.equal(r.dailyRemove(v.id), false);
  assert.deepEqual(r.dailyList().rules, []);
  assert.equal(f.timers.size, 0);
});

test('validation and limits', t => {
  const f = fixture(t), r = f.a.petReminders;
  assert.throws(() => r.dailySave({ title: '  ', time: '09:00', days: 'daily' }), /不能为空/);
  assert.throws(() => r.dailySave({ title: '一\n二', time: '09:00', days: 'daily' }), /不能为空/);
  assert.throws(() => r.dailySave({ title: '开会', time: '24:00', days: 'daily' }), /09:00/);
  assert.throws(() => r.dailySave({ title: '开会', time: '9点', days: 'daily' }), /09:00/);
  assert.throws(() => r.dailySave({ title: '开会', time: '09:00', days: [] }), /至少选一天/);
  assert.throws(() => r.dailySave({ id: 'pet-daily:nope', title: '开会', time: '09:00', days: 'daily' }), /找不到/);
  assert.equal(r.dailySave({ title: '开会', time: '9:05', days: [9, 3, 3, '5'] }).time, '09:05');
  assert.deepEqual(r.dailyList().rules[0].days, [3, 5]);
  for (let i = 1; i < DAILY_MAX; i++) r.dailySave({ title: '第' + i, time: '09:00', days: 'daily' });
  assert.throws(() => r.dailySave({ title: '超了', time: '09:00', days: 'daily' }), /最多 20 条/);
});

test('persistence: rules survive restart in the same file, written atomically, and old files without rules still load', t => {
  const f = fixture(t), r = f.a.petReminders;
  r.addTodo({ title: '老待办' });
  r.dailySave({ title: '写日报', time: '17:30', days: 'weekdays' });
  const file = f.file();
  assert.equal(file.version, 1);
  assert.equal(file.daily.length, 1);
  // 旧版本的读取校验只看 items：每条 at 是数字、state 合法、deliveredAt 为数字或空。
  for (const item of file.items) {
    assert.equal(typeof item.id, 'string'); assert.ok(Number.isFinite(item.at));
    assert.ok(['pending', 'acknowledged', 'cancelled', 'delivered'].includes(item.state));
  }
  assert.deepEqual(fs.readdirSync(path.dirname(f.a.file('pet-reminders.json'))).filter(n => n.endsWith('.tmp')), [], 'no leftover temp file');
  r.close();
  const b = f.create();
  assert.equal(b.petReminders.dailyList().rules[0].title, '写日报');
  // 旧文件（没有 daily 字段，或 daily 里有坏数据）照常读，坏规则丢掉、待办不丢。
  fs.writeFileSync(f.a.file('pet-reminders.json'), JSON.stringify({ version: 1, items: file.items, daily: [{ id: 'x' }, null] }));
  assert.deepEqual(b.petReminders.dailyList().rules, []);
  assert.equal(b.petReminders.todos().today.length, 1);
  fs.writeFileSync(f.a.file('pet-reminders.json'), JSON.stringify({ version: 1, items: file.items }));
  assert.deepEqual(b.petReminders.dailyList().rules, []);
  assert.equal(b.petReminders.todos().today[0].title, '老待办');
});

test('pet disabled: the daily one still goes out as a desktop notice and does not pile up in the todo list', t => {
  const f = fixture(t, { pet: false }), r = f.a.petReminders;
  r.dailySave({ title: '拉伸', time: '10:05', days: 'daily' });
  f.fire();
  assert.equal(f.a.published.length, 1);
  assert.equal(r.todos().today.length, 0);
});

test('urgency: old todos show green, the dot cycles green → yellow → red → green, explicit level works, done ones are locked', t => {
  const f = fixture(t), r = f.a.petReminders;
  const a = r.addTodo({ title: '老的' });
  // 模拟旧数据：没有 urgency 字段。
  assert.equal(f.file().items[0].urgency, undefined);
  assert.equal(r.todos().today[0].urgency, 'green');
  assert.equal(r.todoAction({ op: 'urgency', id: a.id }), true);
  assert.equal(r.todos().today[0].urgency, 'yellow');
  r.todoAction({ op: 'urgency', id: a.id });
  assert.equal(r.todos().today[0].urgency, 'red');
  assert.equal(f.file().items[0].urgency, 'red', 'persisted');
  r.todoAction({ op: 'urgency', id: a.id });
  assert.equal(r.todos().today[0].urgency, 'green');
  assert.equal(f.file().items[0].urgency, undefined, 'green is stored as no field (same as old data)');
  assert.equal(r.todoAction({ op: 'urgency', id: a.id, level: 'red' }), true);
  assert.equal(r.todos().today[0].urgency, 'red');
  r.todoAction({ op: 'done', id: a.id });
  assert.equal(r.todoAction({ op: 'urgency', id: a.id, level: 'green' }), false);
  assert.equal(r.todos().done[0].urgency, 'red');
});

test('manual order persists across restart, including moving an item to the very bottom', t => {
  const f = fixture(t), r = f.a.petReminders;
  const ids = ['一', '二', '三'].map(title => r.addTodo({ title }).id);
  assert.deepEqual(r.todos().today.map(x => x.title), ['一', '二', '三']);
  assert.equal(r.todoAction({ op: 'reorder', ids: [ids[1], ids[2], ids[0]] }), true);
  r.close();
  const b = f.create();
  assert.deepEqual(b.petReminders.todos().today.map(x => x.title), ['二', '三', '一']);
  // 新记的放在排过序的组最上面（原有行为不变）。
  b.petReminders.addTodo({ title: '四' });
  assert.deepEqual(b.petReminders.todos().today.map(x => x.title), ['四', '二', '三', '一']);
});

test('an unacknowledged earlier one is collapsed as cancelled, not listed under 今天已完成', t => {
  const f = fixture(t), r = f.a.petReminders;
  r.dailySave({ title: '写日报', time: '10:30', days: 'daily' });
  f.fire();                                   // 今天 10:30
  f.set(at(2026, 12, 4, 10, 31)); r.tick();   // 明天 10:30，昨天那条没点
  assert.equal(r.todos().today.filter(x => x.title === '写日报').length, 1);
  assert.equal(r.todos().done.length, 0, 'auto-collapsed one is not shown as done');
  assert.equal(f.file().items.filter(x => x.daily && x.state === 'cancelled').length, 1);
});

test('after sleep or unlock, a recheck fires a reminder whose long timer has not come back yet', t => {
  const f = fixture(t), r = f.a.petReminders;
  r.dailySave({ title: '站会', time: '10:20', days: 'daily' });
  f.set(at(2026, 12, 3, 10, 25));             // 睡过了 10:20，定时器还没回调
  assert.equal(f.a.published.length, 0);
  f.a.bus.recheckReminders();
  assert.equal(f.a.published.length, 1);
  assert.match(f.a.published[0].title, /错过/, 'late by more than 2 minutes is marked missed');
});
