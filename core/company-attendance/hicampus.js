'use strict';
/* 园区门禁估算（2026-12-10，第一版 A + B）：纯函数，不碰文件和网络。
 * 来源：智慧园区门户打开时自己会发 queryHisSwipeRecord_HWAndNoEmp（POST {pageNo,pageSize,startTime,endTime}，
 *   带 csrf-token 请求头；请求里没有工号，按当前登录人返回，正式员工与 OD 通用）。绿区真机探路 2026-12-10：
 *   今年 1–12 月每月都有记录，pageSize=3000 一次回全年（2078 条），total 给总条数，按 pageNo 翻页。
 * 口径：只用通行成功的刷卡；05:00 前的刷卡归前一天（和 HR 考勤一致）；每天只留最早、最晚一次与次数，不留地点、工号。
 * 权威分级：HR 考勤页是正式数据，园区只补 HR 没有的日子（calc.withEstimates），不参与红线与提醒。 */
const calc = require('../attendance-calc');

const SWIPE_API = /queryHisSwipeRecord_HWAndNoEmp/;
const PORTAL_PATH = '/magno/render/SmartCampus__UnifiedPortal_0000000000aT0ehKmviL/MainPortal';
const PAGE_SIZE = 3000;
const MAX_PAGES = 12;
// 门禁和 HR 打卡不是一回事：HR 首卡可能是到园区附近用手机打的，门禁记的是进楼刷脸/刷卡。
// 绿区实测（2026-12-10，与 HR 最近 8 天重叠 6 天）：门禁首次比 HR 首卡晚，中位 36.5 分、最多 47 分；末次比 HR 末卡早，中位 4 分、最多 78 分。
// 界面优先用本机自己的对照（calibrate，HR 与门禁都有的日子 ≥3 天），不够时用这组实测数。
const PROBE_CALIB = Object.freeze({ n: 6, inMedian: 36.5, inMax: 47, outMedian: -4.2, outMax: 78, probe: true });

function portalUrl(domain) {
  const d = String(domain || '').trim().toLowerCase();
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d) ? `https://access.hicampus.roma.${d}${PORTAL_PATH}` : '';
}

const pad = (n) => String(n).padStart(2, '0');
function parseWhen(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' || /^\d{13}$/.test(String(v))) { const d = new Date(Number(v)); return Number.isNaN(d.getTime()) ? null : d; }
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})/.exec(String(v));
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null;
}
const whenOf = (r) => parseWhen(r?.createTime ?? r?.swipeTime ?? r?.passTime ?? r?.time);
// passingResult：1 = 通行成功；没有这个字段时都算。
const passed = (r) => r && (r.passingResult == null || String(r.passingResult) === '1');

/* 原始刷卡 → { 'YYYY-MM-DD': { first:'HH:MM', last:'HH:MM', n } }。dayStart 前的刷卡归前一天（last 写成当时的钟点，
 * buildDays 见到 last < first 会自动当次日）。只有凌晨刷卡、白天没有的「日子」丢掉（算不出到岗）。 */
function dayMapOf(records, dayStart = calc.DEFAULT_RULES.dayStart) {
  const acc = new Map();
  for (const r of records || []) {
    if (!passed(r)) continue;
    const w = whenOf(r);
    if (!w) continue;
    let mm = w.getHours() * 60 + w.getMinutes();
    let day = calc.dateKey(w);
    if (mm < dayStart) { day = calc.shiftDay(day, -1); mm += 1440; }
    const x = acc.get(day) || { lo: Infinity, hi: -Infinity, n: 0 };
    x.lo = Math.min(x.lo, mm); x.hi = Math.max(x.hi, mm); x.n += 1;
    acc.set(day, x);
  }
  const out = {};
  for (const [day, x] of acc) {
    if (x.lo >= 1440) continue;
    out[day] = { first: calc.fmtClock(x.lo), last: calc.fmtClock(x.hi), n: x.n };
  }
  return out;
}

function monthEnd(ym) { const [y, m] = ym.split('-').map(Number); return calc.dateKey(new Date(y, m, 0)); }

/* 哪些月份要拉（A 历史回填）：今年 1 月到本月，按月记「已拉到哪天」（hc.months[ym] = 'YYYY-MM-DD'）。
 * 某月要拉 ⇔ 截至昨天，这个月在「已拉到」之后还有工作日既没有 HR 记录、也没有园区记录。
 * 所以：新装用户第一次把今年空白一次补齐；之后每天 HR 例行读取覆盖最近 8 天，旧月份不再重复拉；
 * 只有隔了很多天没读 HR、出现新空白时才补那一个月。 */
function monthsToFetch(hc, hrDates, todayKey, opts = {}) {
  const have = new Set(hrDates || []);
  const days = (hc && hc.days) || {};
  const months = (hc && hc.months) || {};
  const yesterday = calc.shiftDay(todayKey, -1);
  const out = [];
  const y = todayKey.slice(0, 4);
  for (let m = 1; m <= Number(todayKey.slice(5, 7)); m += 1) {
    const ym = `${y}-${pad(m)}`;
    const end = monthEnd(ym) < yesterday ? monthEnd(ym) : yesterday;
    const from = months[ym] && months[ym] >= `${ym}-01` ? calc.shiftDay(months[ym], 1) : `${ym}-01`;
    for (let k = from; k <= end; k = calc.shiftDay(k, 1)) {
      if (calc.isWorkKind(calc.dayKind(k, opts)) && !have.has(k) && !days[k]) { out.push(ym); break; }
    }
  }
  return out;
}

/* 要拉的月份 → 查询时段（相邻月份并成一段，少发请求）。 */
function rangesOf(months, todayKey) {
  const ranges = [];
  for (const ym of (months || []).slice().sort()) {
    const from = `${ym}-01`, to = monthEnd(ym) < todayKey ? monthEnd(ym) : todayKey;
    const last = ranges[ranges.length - 1];
    if (last && calc.shiftDay(last.to, 1) === from) last.to = to; else ranges.push({ from, to });
  }
  return ranges;
}
const fmtTime = (k, end) => `${k} ${end ? '23:59:59' : '00:00:00'}`;

/* 把一次拉取的结果并进 hicampus.json：
 *   days     只更新这次时段里的日子（园区记录不会改历史，覆盖无妨）；今天不进 days（今天在 today 里单独放）
 *   months   记已拉到哪天（这次拉的月份 → min(月底, 昨天)）
 *   today    今日首卡/最新末卡（B）：first 只要拿到过就不再变早晚，last 取最新 */
function mergeFetch(hc, { dayMap = {}, months = [], todayKey, at, today = null } = {}) {
  const next = { v: 1, days: { ...((hc && hc.days) || {}) }, months: { ...((hc && hc.months) || {}) }, today: (hc && hc.today) || null };
  for (const [k, v] of Object.entries(dayMap)) if (k < todayKey) next.days[k] = v;
  const yesterday = calc.shiftDay(todayKey, -1);
  for (const ym of months) { const end = monthEnd(ym) < yesterday ? monthEnd(ym) : yesterday; if (!next.months[ym] || next.months[ym] < end) next.months[ym] = end; }
  if (today) {
    const t = dayMap[todayKey];
    const keep = next.today && next.today.date === todayKey ? next.today : null;
    next.today = t ? { date: todayKey, first: keep?.first && keep.first < t.first ? keep.first : t.first, last: t.last, n: t.n, at }
      : keep ? { ...keep, checkedAt: at } : { date: todayKey, first: '', last: '', n: 0, at };
  }
  return next;
}

/* B：今天 HR 还没有记录时的「今日到岗 · 预计满工时」。hcToday 是 mergeFetch 存的 today。
 * rules 用 service.rules() 的完整口径（班次或弹性制给 dailyRequired + breaks；标准工时制按 8 小时、扣午休与晚饭段）。 */
function todayEstimate(hcToday, rules = {}, todayKey, hrHasToday = false) {
  if (hrHasToday || !hcToday || hcToday.date !== todayKey || !hcToday.first) return null;
  const arrive = calc.toMinutes(hcToday.first);
  if (arrive == null) return null;
  // 和「满工时提醒」同一个算法（reminders.fullTimeOf）：从到岗起累计规定工时，跳过班次休息段。
  const f = require('./reminders').fullTimeOf({ arrive }, rules);
  let lastMin = calc.toMinutes(hcToday.last);
  if (lastMin != null && lastMin < arrive) lastMin += 1440;
  return { date: todayKey, arrive, last: lastMin != null && lastMin !== arrive ? lastMin : null, fullAt: f ? f.at : null, need: f ? f.need : (Number(rules.dailyRequired) > 0 ? Number(rules.dailyRequired) : 480), at: hcToday.at || null };
}

/* 本机对照：HR 与门禁都有的日子，门禁比 HR 晚多少（分钟，正 = 门禁更晚）。不足 3 天返回实测兜底 PROBE_CALIB。 */
function calibrate(hrRecords, hcDays) {
  const median = (a) => { const v = a.slice().sort((x, y) => x - y); const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
  const dIn = [], dOut = [];
  for (const raw of hrRecords || []) {
    const r = calc.normalizeRecord(raw);
    const h = r && hcDays && hcDays[r.date];
    if (!h || r.source) continue;
    const a = calc.toMinutes(r.first), ha = calc.toMinutes(h.first);
    if (a == null || ha == null) continue;
    dIn.push(ha - a);
    let b = calc.toMinutes(r.last), hb = calc.toMinutes(h.last);
    if (b != null && hb != null && b !== a) { if (b < a) b += 1440; if (hb < ha) hb += 1440; dOut.push(hb - b); }
  }
  if (dIn.length < 3) return PROBE_CALIB;
  const r1 = (x) => Math.round(x * 10) / 10;
  return { n: dIn.length, inMedian: r1(median(dIn)), inMax: Math.max(...dIn.map(Math.abs)), outMedian: dOut.length ? r1(median(dOut)) : null, outMax: dOut.length ? Math.max(...dOut.map(Math.abs)) : null, probe: false };
}

module.exports = { SWIPE_API, PORTAL_PATH, PAGE_SIZE, MAX_PAGES, PROBE_CALIB, calibrate, portalUrl, parseWhen, dayMapOf, monthsToFetch, rangesOf, fmtTime, mergeFetch, todayEstimate, monthEnd };
