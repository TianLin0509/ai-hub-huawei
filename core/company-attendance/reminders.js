'use strict';
/* 考勤日常提醒（2026-12-08）：纯函数，service 的定时 tick 调 dueNotices，再经提醒总线发给桌宠或右下角通知。
 * 5 类，每类都能在考勤设置里单独关（settings.reminders = { full, missing, lastSat, holiday, care }，默认全开）：
 *   full     今天已满工时：按今天的上班卡、班次休息段和标准工时推算时刻，到点后 1 小时内提醒一次；周末、节假日、整天单据不提醒；
 *   missing  缺卡：昨天（工作日）只有一次打卡、又没有请假或公干单据，上午 08:00 起提醒补卡；
 *   lastSat  明天要上班的周末（月末周六、法定调休补班日）：前一天 14:00 起提醒；
 *   holiday  节假日倒计时：连休第一天前 3 天、前 1 天各一句（公司假期日历 + 内置补班表）；
 *   care     连续晚走关怀：前 3 个工作日都 22 点后才走，今天（工作日）16:00–21:30 提醒早点走。
 * 每天考勤类提醒最多 2 条（红线提醒在 service.redLine 里另算）。「满工时」最有用：它今天还没到点时，
 * 其他低优先级提醒只在发完后仍给它留出 1 个名额时才发。
 * 防重复：state = { day, sent: [id…] }，「一天」按考勤口径 05:00 切日，跨午夜不会重发。 */
const calc = require('../attendance-calc');

const DAILY_CAP = 2;
const DEFAULT_REMINDERS = Object.freeze({ full: true, missing: true, lastSat: true, holiday: true, care: true });
const LATE = 22 * 60;
const FULL_WINDOW = 60;

function normalizeReminders(r) {
  const src = r && typeof r === 'object' ? r : {};
  const out = {};
  for (const k of Object.keys(DEFAULT_REMINDERS)) out[k] = src[k] === undefined ? DEFAULT_REMINDERS[k] : !!src[k];
  return out;
}

// 考勤口径的「今天」与当天分钟数：05:00 前算前一天，分钟数 +1440。
function workClock(now, dayStart = calc.DEFAULT_RULES.dayStart) {
  let minute = now.getHours() * 60 + now.getMinutes();
  let day = calc.dateKey(now);
  if (minute < dayStart) { day = calc.shiftDay(day, -1); minute += 1440; }
  return { day, minute };
}

function daysBetween(a, b) { return Math.round((calc.parseDate(b) - calc.parseDate(a)) / 86400000); }
const WEEK_NAME = (k) => '周' + calc.WEEK[calc.parseDate(k).getDay()];
const md = (k) => `${Number(k.slice(5, 7))}/${Number(k.slice(8, 10))}`;
// 过了午夜的时刻说「次日 00:30」。
const clockSay = (m) => (m >= 1440 ? '次日 ' : '') + calc.fmtClock(m);

/* 满工时时刻：今天第一次打卡起累计规定工时（跳过班次休息段）。没有上班卡返回 null。 */
function fullTimeOf(day, rules) {
  if (!day || day.arrive == null) return null;
  const need = Number(rules.dailyRequired) > 0 ? Number(rules.dailyRequired) : 480;
  const breaks = Array.isArray(rules.breaks) && rules.breaks.length ? rules.breaks : (rules.restBreaks || []);
  const at = calc.leaveAfterCounted(day.arrive, need, breaks);
  // 开了「下班后加班时段」：截止后不计工时，截止前满不了就是今天满不了，不报满工时（审查 P1）。
  if (rules.company && Number.isFinite(rules.workTo) && at > rules.workTo) return null;
  return { at, need };
}

// 从 today 之后找下一个连休：假期日历里落在工作日的法定假，往前并上相连的周末，回溯到连休真正的第一天。
// 已经在这段连休里（第一天 ≤ 今天）就跳过它，接着往后找；只看 30 天内（终审必改 2：以前起点被截在明天，假期里天天说「明天就放」）。
function nextBreak(today, opts) {
  for (let i = 1; i <= 30; i += 1) {
    const k = calc.shiftDay(today, i);
    if (calc.dayKind(k, opts) !== 'holiday') continue;
    let start = k;
    for (let j = 0; j < 40 && !calc.isWorkKind(calc.dayKind(calc.shiftDay(start, -1), opts)); j += 1) start = calc.shiftDay(start, -1);
    let len = 0, d = start;
    while (len < 40 && !calc.isWorkKind(calc.dayKind(d, opts))) { len += 1; d = calc.shiftDay(d, 1); }
    if (start <= today) { i = daysBetween(today, d); continue; }
    return { start, holiday: k, len };
  }
  return null;
}

/* dueNotices(state, now, ctx) → { notices, state }
 * ctx：{ records, rules（service.rules() 的完整口径）, holidays: { 'YYYY-MM-DD': 名称 }, forms, reminders（设置）} */
function dueNotices(state, now, ctx = {}) {
  const rules = ctx.rules || calc.rulesFromWorkTime({});
  const { day: today, minute } = workClock(now, rules.dayStart || calc.DEFAULT_RULES.dayStart);
  const prev = state && state.day === today ? state : { day: today, sent: [] };
  const next = { day: today, sent: [...(prev.sent || [])] };
  const on = normalizeReminders(ctx.reminders);
  const names = ctx.holidays || {};
  const holidays = {};
  for (const k of Object.keys(names)) holidays[k] = true;
  const opts = { holidays, rules: calc.calcRules(rules), forms: ctx.forms || {} };
  const days = calc.buildDays(ctx.records || [], opts);
  const byDate = new Map(days.map((x) => [x.date, x]));
  const todayKind = calc.dayKind(today, opts);
  const todayWork = calc.isWorkKind(todayKind);
  const base = { kind: 'attendance', notify: true, page: 'attendance', cta: '打开考勤', tone: 'info' };
  const sentHas = (id) => next.sent.includes(id);

  // 满工时（是否今天还会到点，用来给它预留名额）
  let full = null;
  const todayRec = byDate.get(today);
  const todayForms = calc.formsOfDay(ctx.forms, today, rules.formWindow);
  if (on.full && todayWork && todayRec && !todayForms.allDay) {
    const f = fullTimeOf(todayRec, rules);
    const leftAlready = todayRec.leave > todayRec.arrive && todayRec.leave >= (f ? f.at : Infinity);
    if (f && !leftAlready) full = { ...f, id: `attendance-full:${today}` };
  }
  // 今天是工作日、还没读到上班卡（10 点会补读一次）时，也先给满工时留名额，免得早上的节假日提醒占掉晚上的满工时。
  const fullExpected = on.full && todayWork && !todayRec && !todayForms.allDay && minute < 22 * 60 && !sentHas(`attendance-full:${today}`);
  const fullPending = fullExpected || (!!full && !sentHas(full.id) && minute < full.at);

  const candidates = [];
  // 缺卡、节假日、周末上班都有截止时刻，不跨午夜：00:00–04:59 仍算前一天，这时说「昨天 / 明天」会差一天（终审必改 6）。
  // 1. 缺卡（高优先级）
  if (on.missing && minute >= 8 * 60 && minute < 22 * 60) {
    const y = calc.shiftDay(today, -1);
    const yd = byDate.get(y);
    const yForms = calc.formsOfDay(ctx.forms, y, rules.formWindow);
    if (yd && calc.isWorkKind(yd.kind) && yd.singlePunch && !yForms.allDay && !yForms.labels.length) {
      candidates.push({ high: true, notice: { ...base, id: `attendance-missing:${y}`, title: '昨天少一次打卡，记得补卡', text: `${WEEK_NAME(y)}（${md(y)}）只看到 ${calc.fmtClock(yd.arrive)} 这一次，趁还记得去补一下吧` } });
    }
  }
  // 2. 满工时（高优先级）
  if (full && minute >= full.at && minute < full.at + FULL_WINDOW) {
    const h = full.need % 60 ? (full.need / 60).toFixed(1) : String(full.need / 60);
    candidates.push({ high: true, notice: { ...base, tone: 'good', id: full.id, title: `今天已满 ${h} 小时，可以下班了`, text: `${calc.fmtClock(todayRec.arrive)} 到岗，按你的${rules.company ? '班次' : '工作时间'} ${clockSay(full.at)} 就满了，辛苦啦` } });
  }
  // 3. 节假日倒计时
  if (on.holiday && minute >= 9 * 60 && minute < 22 * 60) {
    const b = nextBreak(today, opts);
    const n = b ? daysBetween(today, b.start) : null;
    if (b && (n === 3 || n === 1)) {
      const name = String(names[b.holiday] || '假期').replace(/^(法定假|法定节假日|假期)\s*/, '').slice(0, 20) || '假期';
      const span = b.len > 1 ? `，连休 ${b.len} 天` : '';
      candidates.push({ notice: { ...base, id: `attendance-holiday:${b.start}:${n}`, title: n === 1 ? `明天就放${name}啦${span}` : `离${name}还有 3 天${span}`,
        text: n === 1 ? '手头的事收个尾，好好歇几天' : `${WEEK_NAME(b.start)}（${md(b.start)}）开始放，可以盘算怎么过了` } });
    }
  }
  // 4. 明天是要上班的周末（月末周六、调休补班）
  if (on.lastSat && minute >= 14 * 60 && minute < 23 * 60) {
    const t = calc.shiftDay(today, 1), w = calc.parseDate(t).getDay();
    const kind = calc.dayKind(t, opts);
    if ((w === 0 || w === 6) && calc.isWorkKind(kind)) {
      const why = kind === 'lastSaturday' ? '月末周六' : (calc.CN_MAKEUP_WORKDAYS[t] || '调休补班');
      candidates.push({ notice: { ...base, id: `attendance-workweekend:${t}`, title: `明天是${why}，正常上班`, text: `${WEEK_NAME(t)}（${md(t)}）照常上班，闹钟别关哦` } });
    }
  }
  // 5. 连续晚走关怀：前 3 个工作日都 22 点后走
  if (on.care && todayWork && minute >= 16 * 60 && minute < 21 * 60 + 30) {
    const late = [];
    for (let i = 1, k = calc.shiftDay(today, -1); i <= 14 && late.length < 3; i += 1, k = calc.shiftDay(k, -1)) {
      if (!calc.isWorkKind(calc.dayKind(k, opts))) continue;
      const x = byDate.get(k);
      if (!x || x.singlePunch || x.leave < LATE) break;
      late.push(x);
    }
    if (late.length === 3) {
      candidates.push({ notice: { ...base, id: `attendance-care:${today}`, title: '连着 3 天忙到 22 点后，今天早点回吧', text: `前 3 个工作日分别 ${late.slice().reverse().map((x) => clockSay(x.leave)).join('、')} 才走，今天给自己放个早` } });
    }
  }

  const notices = [];
  for (const c of candidates) {
    const id = c.notice.id;
    if (sentHas(id)) continue;
    const used = next.sent.length;
    const room = DAILY_CAP - used;
    if (room <= 0) break;
    if (!c.high && fullPending && room < 2) continue;
    next.sent.push(id);
    notices.push(c.notice);
  }
  return { notices, state: next };
}

module.exports = { dueNotices, normalizeReminders, DEFAULT_REMINDERS, DAILY_CAP, workClock, fullTimeOf, nextBreak };
