'use strict';
/* 考勤趣味统计（2026-12-08）：纯函数，不碰文件和网络。年度页和分享卡共用。
 * 输入是 attendance-calc 的 buildDays 结果（按日期倒序，每天有 arrive/leave/span/net/kind/singlePunch 等）。
 * 时间单位与 calc 一致：当天 00:00 起的分钟数，次日凌晨记作 1440 以上。
 *
 * monthHighlights(days, 'YYYY-MM', todayKey, opts) / yearHighlights(days, year, todayKey, opts) 返回：
 *   earliest:{date,arrive}     最早到（只看工作日）
 *   latest:{date,leave}        最晚走（全部日子）
 *   longest:{date,span}        在岗最长的一天
 *   onTimeStreak               区间内最长「连续 N 个工作日 22 点前离开」（数字，没有工作日时 null）
 *   busiestWeekday:{weekday,name,avgLeave}  平均最晚走的周几（工作日、至少 2 天）
 *   totalSpan                  累计在岗分钟数
 *   vsLastMonth:{basis:'same-period',days,net,lastNet,diff,span,lastSpan,spanDiff}|null  与上月同期比：
 *     本月统计到第 N 天（当月 = 昨天为止，往月 = 整月），上月也只取 1–N 号，不拿本月几天去比上月整月；
 *     年度版里为 null，另给 vsLastYear（同样按同期：今年统计到几月几号，去年也取到同一天）
 *   leaveHistogram:[{hour,count}]  工作日下班时间分布，按整点分桶，连续不缺桶；24 代表次日 0 点后
 *   tag:{key,title,desc}       一句趣味标签
 * 缺数据的字段给 null。今天还没结束，统一不计入（和 calc.monthReport 一致）。 */
const calc = require('./attendance-calc');
// 时长统一写成「14 小时」「13.8 小时」（和分享卡、年度页的写法一致）。
const hoursText = (min) => { const h = Math.round(min / 6) / 10; return `${Number.isInteger(h) ? h : h.toFixed(1)} 小时`; };

const LATE = 22 * 60;

function inRange(days, prefix, todayKey) {
  return calc.completedDays(days || [], todayKey).filter((x) => x && x.date && x.date.startsWith(prefix));
}
const twoPunch = (x) => !x.singlePunch && x.leave > x.arrive;

function pickBy(list, score) {
  let best = null, bs = -Infinity;
  for (const x of list) { const s = score(x); if (s > bs) { bs = s; best = x; } }
  return best;
}

// 区间内最长连续「22 点前走」的工作日数（按日期升序；周末、节假日不打断也不计数；缺卡日跳过）。
function longestOnTimeStreak(list) {
  const work = list.filter((x) => calc.isWorkKind(x.kind) && twoPunch(x)).sort((a, b) => (a.date < b.date ? -1 : 1));
  if (!work.length) return null;
  let best = 0, cur = 0;
  for (const x of work) { cur = x.leave < LATE ? cur + 1 : 0; if (cur > best) best = cur; }
  return best;
}

function weekdayStats(list) {
  const acc = Array.from({ length: 7 }, () => ({ n: 0, sum: 0 }));
  for (const x of list) if (x.kind === 'workday' && twoPunch(x)) { acc[x.weekday].n += 1; acc[x.weekday].sum += x.leave; }
  let best = null;
  acc.forEach((v, i) => { if (v.n >= 2 && (!best || v.sum / v.n > best.avgLeave)) best = { weekday: i, name: '周' + calc.WEEK[i], avgLeave: Math.round(v.sum / v.n) }; });
  return best;
}

function histogram(list) {
  const hours = list.filter((x) => calc.isWorkKind(x.kind) && twoPunch(x)).map((x) => Math.min(24, Math.floor(x.leave / 60)));
  if (!hours.length) return [];
  const lo = Math.min(...hours), hi = Math.max(...hours);
  const out = [];
  for (let h = lo; h <= hi; h += 1) out.push({ hour: h, count: hours.filter((v) => v === h).length });
  return out;
}

function stdDev(xs) {
  if (xs.length < 2) return null;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
}

/* 趣味标签：按顺序挑第一个成立的。语气俏皮、不评判，不用「卷王」这类带负面评价的词。 */
const TAGS = [
  { key: 'night-owl', title: '夜行侠', test: (c) => c.workdays >= 3 && c.late22 / c.workdays >= 0.4, desc: (c) => `有 ${c.late22} 天 22 点后才收工，月亮都认识你了，记得早点回家` },
  { key: 'long-runner', title: '长跑选手', test: (c) => c.longest && c.longest.span >= 13 * 60, desc: (c) => `最长一天在岗 ${hoursText(c.longest.span)}，体力满格，也别忘了补觉` },
  { key: 'early-bird', title: '早鸟', test: (c) => c.avgArrive != null && c.workdays >= 3 && c.avgArrive <= 8 * 60 + 30, desc: (c) => `平均 ${calc.fmtClock(c.avgArrive)} 就到岗，比闹钟还守时` },
  { key: 'weekday-hero', title: '', test: (c) => c.busiest && c.avgLeave != null && c.busiest.avgLeave - c.avgLeave >= 40, desc: (c) => `每逢${c.busiest.name}走得最晚，平均 ${calc.fmtClock(c.busiest.avgLeave)}，这天一定很精彩` },
  { key: 'clockwork', title: '稳如时钟', test: (c) => c.leaveStd != null && c.workdays >= 5 && c.leaveStd <= 20, desc: (c) => `下班时间几乎天天一个点，波动不到 ${Math.max(1, Math.round(c.leaveStd))} 分钟` },
  { key: 'weekend-star', title: '周末也在线', test: (c) => c.restDays >= 2, desc: (c) => `周末、假日来了 ${c.restDays} 天，辛苦啦，记得把休息补回来` },
  { key: 'on-time', title: '准点达人', test: (c) => c.streak != null && c.streak >= 8, desc: (c) => `连续 ${c.streak} 个工作日 22 点前离开，生活工作两不误` },
  { key: 'balanced', title: '节奏大师', test: (c) => c.workdays >= 5 && Math.abs(c.net) <= 10 * 60, desc: () => '加班不多不少，节奏刚刚好' },
  { key: 'steady', title: '稳步前行', test: () => true, desc: (c) => (c.workdays ? `${c.workdays} 个工作日，按自己的节奏稳稳走完` : '数据还不多，先攒几天再来看') },
];

function pickTag(c) {
  for (const t of TAGS) {
    if (!t.test(c)) continue;
    const title = t.key === 'weekday-hero' ? `${c.busiest.name}战神` : t.title;
    return { key: t.key, title, desc: t.desc(c) };
  }
  return null;
}

function highlightsOf(list) {
  const valid = list.filter(twoPunch);
  const work = valid.filter((x) => calc.isWorkKind(x.kind));
  const earliestDay = pickBy(work, (x) => -x.arrive);
  const latestDay = pickBy(valid, (x) => x.leave);
  const longestDay = pickBy(valid, (x) => x.span);
  const s = calc.summarize(list);
  const streak = longestOnTimeStreak(list);
  const busiest = weekdayStats(list);
  const workLeaves = work.map((x) => x.leave);
  const ctx = {
    workdays: work.length, restDays: valid.length - work.length, late22: work.filter((x) => x.leave >= LATE).length,
    avgArrive: work.length ? work.reduce((a, x) => a + x.arrive, 0) / work.length : null,
    avgLeave: workLeaves.length ? workLeaves.reduce((a, b) => a + b, 0) / workLeaves.length : null,
    leaveStd: stdDev(workLeaves), longest: longestDay ? { span: longestDay.span } : null, busiest, streak, net: s.net,
  };
  return {
    earliest: earliestDay ? { date: earliestDay.date, arrive: earliestDay.arrive } : null,
    latest: latestDay ? { date: latestDay.date, leave: latestDay.leave } : null,
    longest: longestDay ? { date: longestDay.date, span: longestDay.span } : null,
    onTimeStreak: streak,
    busiestWeekday: busiest,
    totalSpan: list.length ? s.span : null,
    net: list.length ? s.net : null,
    workdays: s.workdays,
    leaveHistogram: histogram(list),
    tag: list.length ? pickTag(ctx) : null,
  };
}

function prevYm(ym) {
  const [y, m] = ym.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

function compare(cur, prev, days) {
  if (!cur.length || !prev.length) return null;
  const a = calc.summarize(cur), b = calc.summarize(prev);
  return { basis: 'same-period', days, net: a.net, lastNet: b.net, diff: a.net - b.net, span: a.span, lastSpan: b.span, spanDiff: a.span - b.span };
}
// 本月统计到第几天：当月 = 昨天（今天不计），往月 = 整月。
function periodDays(ym, todayKey) {
  if (todayKey && todayKey.slice(0, 7) === ym) return Number(todayKey.slice(8, 10)) - 1;
  const [y, m] = ym.split('-').map(Number);
  return new Date(y, m, 0).getDate();
}

function monthHighlights(days, ym, todayKey, opts = {}) {
  const list = inRange(days, ym, todayKey);
  const out = highlightsOf(list);
  out.ym = ym;
  const n = periodDays(ym, todayKey);
  out.vsLastMonth = n > 0 ? compare(list, inRange(days, prevYm(ym), todayKey).filter((x) => Number(x.date.slice(8, 10)) <= n), n) : null;
  return out;
}

function yearHighlights(days, year, todayKey, opts = {}) {
  const y = String(year);
  const list = inRange(days, y + '-', todayKey);
  const out = highlightsOf(list);
  out.year = Number(year);
  out.vsLastMonth = null;
  // 今年还没过完：去年只取到同一个月日（不含）。
  const cut = todayKey && todayKey.startsWith(y + '-') ? todayKey.slice(5) : null;
  const last = inRange(days, `${Number(year) - 1}-`, todayKey).filter((x) => !cut || x.date.slice(5) < cut);
  const yearDays = Math.round(((cut ? calc.parseDate(todayKey) : new Date(Number(year) + 1, 0, 1)) - new Date(Number(year), 0, 1)) / 86400000);
  out.vsLastYear = compare(list, last, yearDays);
  return out;
}

/* 年度热力图：全年每一天一格。level 0 = 没打卡（或还没到）；有打卡的按当天净加班分 1–4 档：
 *   1 在岗（净加班 < 1 小时，含缺卡）；2 ≥ 1 小时；3 ≥ 2.5 小时；4 ≥ 4 小时。
 * opts：holidays/extraWorkdays/rules 同 calc.dayKind；opts.todayKey 给了的话，之后的日子 future=true。 */
function levelOf(net) {
  if (net >= 240) return 4;
  if (net >= 150) return 3;
  if (net >= 60) return 2;
  return 1;
}

function yearHeatmap(days, year, opts = {}) {
  const by = new Map();
  for (const x of days || []) if (x && x.date && x.date.startsWith(String(year) + '-')) by.set(x.date, x);
  const out = [];
  const d = new Date(Number(year), 0, 1);
  while (d.getFullYear() === Number(year)) {
    const k = calc.dateKey(d);
    const x = by.get(k);
    const kind = x ? x.kind : calc.dayKind(k, opts);
    const cell = { date: k, weekday: d.getDay(), kind, level: 0, net: null };
    if (x) { cell.net = x.net; cell.level = levelOf(x.net); }
    if (opts.todayKey && k > opts.todayKey) cell.future = true;
    if (opts.todayKey && k === opts.todayKey) cell.today = true;
    out.push(cell);
    d.setDate(d.getDate() + 1);
  }
  return out;
}

module.exports = { monthHighlights, yearHighlights, yearHeatmap, TAGS, levelOf, longestOnTimeStreak };
