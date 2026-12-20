'use strict';
/* 考勤统计：纯函数，不碰文件和网络，主进程与界面共用。
 * 加班口径（默认值，可由设置覆盖）：
 *   - 一天从 05:00 算起，05:00 前的打卡归前一天；
 *   - 额定上班 09:00–12:30、13:30–17:30，共 7.5 小时；
 *   - 工作日 09:00 前（05:00 起）和 18:00 后算加班；
 *   - 规定每天 8 小时，比额定多 0.5 小时，每个出勤工作日扣 0.5 小时，按月统计；
 *   - 周末、法定节假日在岗都算加班，但扣掉午休（12:30–13:30）和晚饭（17:30–18:00）时段，和公司考勤系统一致；
 *     月末周六是正常上班日，按工作日算；
 *   - 只算有打卡的时段，同一天离开后又回来，中间不算。
 * 弹性工作制（可选，默认关）见 DEFAULT_FLEX 处说明。
 * 时间统一用「当天 00:00 起的分钟数」，次日凌晨为 1440 以上。 */

const DEFAULT_RULES = Object.freeze({
  dayStart: 300,          // 05:00
  amEnd: 540,             // 09:00 前算早上加班
  pmStart: 1080,          // 18:00 后算晚上加班
  owePerWorkday: 30,      // 每个出勤工作日扣 0.5 小时
  monthCap: 80 * 60,      // 月净加班红线 80 小时
  lastSaturdayIsWorkday: true,
  restBreaks: [[750, 810], [1050, 1080]], // 周末、节假日不计加班的休息段：午休、晚饭
});

// 核心工作时间（用户可在考勤设置里改，各公司、各人不一样）。加班口径由它推出：
//   上班前算早上加班；「晚上加班起算」之后算晚上加班（默认下班后 30 分钟）；
//   规定每天 8 小时，额定上班不足 8 小时的差额每个出勤工作日扣掉。
const DEFAULT_WORK_TIME = Object.freeze({ amStart: '09:00', amEnd: '12:30', pmStart: '13:30', pmEnd: '17:30', eveningFrom: '18:00' });
const REQUIRED_DAILY = 8 * 60;

function clockText(min) { return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`; }
// 校验并补齐；不合理时 ok=false 并说明哪里不对。
function normalizeWorkTime(w = {}) {
  const t = {};
  for (const key of Object.keys(DEFAULT_WORK_TIME)) {
    const m = toMinutes(w[key] ?? DEFAULT_WORK_TIME[key]);
    t[key] = m == null || m >= 1440 ? toMinutes(DEFAULT_WORK_TIME[key]) : m;
  }
  // 没单独填晚上加班起算时，跟着下班时间走：下班后 30 分钟。
  if (w.eveningFrom == null || w.eveningFrom === '') t.eveningFrom = Math.min(1439, t.pmEnd + 30);
  const order = [['amStart', 'amEnd', '上午上班要早于上午下班'], ['amEnd', 'pmStart', '午休结束不能早于午休开始'], ['pmStart', 'pmEnd', '下午上班要早于下午下班'], ['pmEnd', 'eveningFrom', '晚上加班起算不能早于下班']];
  let error = '';
  if (t.amStart < 300) error = '上班时间不能早于 05:00（05:00 前算前一天）';
  for (const [a, b, msg] of order) if (!error && (a === 'amEnd' || a === 'pmEnd' ? t[a] > t[b] : t[a] >= t[b])) error = msg;
  const text = {};
  for (const key of Object.keys(t)) text[key] = clockText(t[key]);
  return { ok: !error, error, workTime: text, minutes: t };
}
// 弹性工作制（2026-11-20，反馈「考勤不适用弹性工作制」）：默认关。开启后工作日不再看「几点前 / 几点后」，
// 而是「当天在岗时长 − 不计工时的休息段 − 每日规定工时」= 当天净加班（可为负）；核心时段只用来标出没覆盖到的日子。
// 休息段：午休（核心工作时间里的上午下班–下午上班）一律不计；晚饭段（下午下班–晚上加班起算）可选，默认也不计，
// 这样按 09:00 准点上班的人，开不开弹性结果一样。周末、节假日仍整段算加班。
const DEFAULT_FLEX = Object.freeze({ on: false, coreStart: '10:00', coreEnd: '16:00', dailyHours: 8, dinnerBreak: true });
function normalizeFlex(f = {}) {
  const src = f && typeof f === 'object' ? f : {};
  const cs = toMinutes(src.coreStart ?? DEFAULT_FLEX.coreStart), ce = toMinutes(src.coreEnd ?? DEFAULT_FLEX.coreEnd);
  const hours = Number(src.dailyHours ?? DEFAULT_FLEX.dailyHours);
  let error = '';
  if (cs == null || ce == null || cs >= 1440 || ce >= 1440) error = '弹性制必在时段要填成 时:分';
  else if (cs >= ce) error = '弹性制必在时段的开始要早于结束';
  else if (cs < 300) error = '弹性制必在时段不能早于 05:00（05:00 前算前一天）';
  else if (!Number.isFinite(hours) || hours < 1 || hours > 16) error = '每日工时要在 1 到 16 小时之间';
  const okVals = !error;
  const flex = {
    on: !!src.on,
    coreStart: okVals ? clockText(cs) : DEFAULT_FLEX.coreStart,
    coreEnd: okVals ? clockText(ce) : DEFAULT_FLEX.coreEnd,
    dailyHours: okVals ? Math.round(hours * 4) / 4 : DEFAULT_FLEX.dailyHours,
    dinnerBreak: src.dinnerBreak === undefined ? DEFAULT_FLEX.dinnerBreak : !!src.dinnerBreak,
  };
  return { ok: okVals, error, flex };
}

function rulesFromWorkTime(w, flexIn) {
  const n = normalizeWorkTime(w);
  const t = n.ok ? n.minutes : normalizeWorkTime(DEFAULT_WORK_TIME).minutes;
  const rated = (t.amEnd - t.amStart) + (t.pmEnd - t.pmStart);
  // 周末、节假日加班扣掉的休息段（2026-11-20 反馈：加班日 09:06–18:08，公司考勤系统算 7.53 小时 = 9h02 − 午休 1h − 晚饭 0.5h）。
  // 跟着核心工作时间走：午休 = 上午下班–下午上班，晚饭 = 下午下班–晚上加班起算。
  const restBreaks = [[t.amEnd, t.pmStart], [t.pmEnd, t.eveningFrom]].filter(([a, b]) => b > a);
  const base = { amEnd: t.amStart, pmStart: t.eveningFrom, owePerWorkday: Math.max(0, REQUIRED_DAILY - rated), ratedMinutes: rated, restBreaks, workTime: n.ok ? n.workTime : { ...DEFAULT_WORK_TIME } };
  const f = normalizeFlex(flexIn).flex;
  if (!f.on) return base;
  const breaks = [[t.amEnd, t.pmStart]];
  if (f.dinnerBreak && t.eveningFrom > t.pmEnd) breaks.push([t.pmEnd, t.eveningFrom]);
  return { ...base, flex: true, flexSettings: f, coreStart: toMinutes(f.coreStart), coreEnd: toMinutes(f.coreEnd), dailyRequired: Math.round(f.dailyHours * 60), breaks: breaks.filter(([a, b]) => b > a), formWindow: [t.amStart, t.pmEnd] };
}
/* 按公司班次算（2026-12-08，对齐公司考勤系统的官方算法）：考勤页自己会加载本人班次（core/company-attendance/extras.js 解析），
 * 官方口径是「首末打卡之间的时长，扣掉班次规定的休息段」，工作日与班次标准工时（多为 8 小时）比，多出的是加班、不足的是欠工时；
 * 请假、公干按单据时段计入工时，整天的单据当天按满标准工时算。周末、节假日在岗整段算加班，同样扣班次休息段。
 * 例：班次休息 12:30–14:00、17:30–18:00，打卡 08:00–21:48 → 计工时 13h48 − 1h30 − 0h30 = 11h48，比 8 小时多 3h48。
 * 和弹性制共用一套逐日算法（按时长算），只是参数全部来自班次，不用用户填。 */
// 个人选项「下班后加班时段」（#2222，默认关）：固定班次下班后 1 小时内不计、21:00 后不计（工作日、周末与节假日口径一致）。
// 不计段按班次下班时间推（下班 + 1 小时，最晚到 21:00 为止）；截止写死 21:00；下班不早于 21:00 的班次不生效。
const OT_CUTOFF = 21 * 60;
function rulesFromShift(shift, opts = {}) {
  if (!shift || !shift.start || !shift.end || !Number.isFinite(Number(shift.duration))) return null;
  const start = toMinutes(shift.start), end = toMinutes(shift.end);
  if (start == null || end == null || end <= start || Number(shift.duration) < 1 || Number(shift.duration) > 16) return null;
  // 结构化字段与班次名里的休息段若有重叠，先合并，免得重复扣（审查建议 1）。
  const rests = unionSegs((shift.rests || []).map(([a, b]) => [toMinutes(a), toMinutes(b)]).filter(([a, b]) => a != null && b != null && b > a));
  const lunch = rests[0] || null, dinner = rests[1] || null;
  const coreStart = toMinutes(shift.coreStart) ?? start, coreEnd = toMinutes(shift.coreEnd) ?? end;
  const required = Math.round(Number(shift.duration) * 60);
  // 界面沿用「核心工作时间」五个字段的显示：上午上班–午休开始、午休结束–下班，晚上加班起算 = 晚饭段结束（没有晚饭段就是下班后 30 分钟）。
  const workTime = {
    amStart: clockText(start), amEnd: clockText(lunch ? lunch[0] : Math.min(end, start + 240)), pmStart: clockText(lunch ? lunch[1] : Math.min(end, start + 240)),
    pmEnd: clockText(end), eveningFrom: clockText(dinner ? dinner[1] : Math.min(1439, end + 30)),
  };
  const dinnerBreak = !!dinner;
  const win = opts.otWindow && !shift.flexible && end < OT_CUTOFF;
  const breaks = win ? unionSegs([...rests, [end, Math.min(end + 60, OT_CUTOFF)]]) : rests;
  if (win) workTime.eveningFrom = clockText(Math.min(end + 60, OT_CUTOFF));
  return {
    amEnd: start, pmStart: dinner ? dinner[1] : Math.min(1439, end + 30), owePerWorkday: 0, ratedMinutes: required, restBreaks: breaks, workTime,
    flex: true, company: true, shiftCode: shift.code || '', shiftType: shift.type || '', flexible: !!shift.flexible,
    flexSettings: { on: true, coreStart: clockText(coreStart), coreEnd: clockText(coreEnd), dailyHours: required / 60, dinnerBreak },
    coreStart, coreEnd, dailyRequired: required, breaks, formWindow: [start, end], ...(win ? { workTo: OT_CUTOFF } : {}),
    // 固定班次：公司考勤系统对班次上班时间之前的到岗不计工时（#2222，含周末与节假日）；弹性班次照旧从首次打卡算。
    ...(shift.flexible ? {} : { workFrom: start }),
  };
}
// 计算用的口径子集（界面和后台红线提醒共用，免得两处各拼一份漏掉弹性字段）。
function calcRules(r = {}) {
  const out = { amEnd: r.amEnd, pmStart: r.pmStart, owePerWorkday: r.owePerWorkday };
  if (Array.isArray(r.restBreaks)) out.restBreaks = r.restBreaks;
  if (r.flex) Object.assign(out, { flex: true, coreStart: r.coreStart, coreEnd: r.coreEnd, dailyRequired: r.dailyRequired, breaks: r.breaks || [] });
  if (r.company) out.company = true;
  if (r.company && Number.isFinite(r.workFrom)) out.workFrom = r.workFrom;
  if (r.company && Number.isFinite(r.workTo)) out.workTo = r.workTo;
  if (Array.isArray(r.formWindow)) out.formWindow = r.formWindow;
  return out;
}
// 某段在岗时间里扣掉休息段后实际计工时的分钟数。
function countedMinutes(a, b, breaks = []) {
  let v = Math.max(0, b - a);
  for (const [p, q] of breaks) v -= overlap(a, b, p, q);
  return Math.max(0, v);
}
// 从 start 起要累计 need 分钟计工时，跳过休息段，最早几点能走。
function leaveAfterCounted(start, need, breaks = []) {
  let t = start, left = Math.max(0, need);
  const bs = breaks.slice().sort((x, y) => x[0] - y[0]);
  for (const [p, q] of bs) {
    if (q <= t) continue;
    if (p > t) { const run = p - t; if (run >= left) return t + left; left -= run; }
    t = Math.max(t, q);
  }
  return t + left;
}

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

function toMinutes(t) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t || '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function parseDate(k) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(k || ''));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function dateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function shiftDay(k, n) {
  const d = parseDate(k);
  d.setDate(d.getDate() + n);
  return dateKey(d);
}

function lastSaturday(year, monthIndex) {
  const d = new Date(year, monthIndex + 1, 0);
  while (d.getDay() !== 6) d.setDate(d.getDate() - 1);
  return dateKey(d);
}

/* 法定调休补班日（落在周末、但要上班的日子），内置静态表，不在线拉取。
 * 公司假期日历只列休息日、不列补班日，补班的周六周日以前被当成周末、全天算加班（2026-11-27 用户反馈 9/20、10/10）。
 * 来源：国务院办公厅关于部分节假日安排的通知——
 *   2026 年：国办发明电〔2025〕7号（2025-11-04），https://www.gov.cn/zhengce/content/202511/content_7047090.htm
 *   2027 年：国办发明电〔2026〕10号（2026-11-05），https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm
 * 每年 11 月前后国务院公布下一年安排，照通知里「X月X日（周X）上班」补一行即可。 */
const CN_MAKEUP_WORKDAYS = Object.freeze({
  '2026-01-04': '元旦调休', '2026-02-14': '春节调休', '2026-02-28': '春节调休', '2026-05-09': '劳动节调休',
  '2026-09-20': '国庆调休', '2026-10-10': '国庆调休',
  '2027-01-31': '春节调休', '2027-02-14': '春节调休', '2027-05-08': '劳动节调休',
  '2027-09-26': '国庆调休', '2027-10-09': '国庆调休',
});

/* 日子类型：工作日 / 周末 / 月末周六 / 节假日。holidays、extraWorkdays 为 { 'YYYY-MM-DD': true }；
 * 内置补班表 CN_MAKEUP_WORKDAYS 总是生效。 */
function dayKind(k, opts = {}) {
  const rules = { ...DEFAULT_RULES, ...(opts.rules || {}) };
  if (opts.extraWorkdays && opts.extraWorkdays[k]) return 'workday';
  if (CN_MAKEUP_WORKDAYS[k]) return 'workday';
  const d = parseDate(k);
  const w = d.getDay();
  // 公司假期日历把周末也列成休息日（11-08 真机：31 条里含 11/07 周六）。周末一律按周末 / 月末周六规则算，
  // 假期日历只用来认出落在周一到周五的法定假，免得月末周六被当成假日、整天算加班。
  if (w >= 1 && w <= 5 && opts.holidays && opts.holidays[k]) return 'holiday';
  if (w === 6 && rules.lastSaturdayIsWorkday && k === lastSaturday(d.getFullYear(), d.getMonth())) return 'lastSaturday';
  return w === 0 || w === 6 ? 'weekend' : 'workday';
}

function isWorkKind(kind) { return kind === 'workday' || kind === 'lastSaturday'; }

/* 把系统返回的一条打卡记录统一成 { date, first, last, firstTag, lastTag } */
function normalizeRecord(r) {
  if (!r || typeof r !== 'object') return null;
  const date = String(r.attendanceDate || r.clockInDate || r.date || '').slice(0, 10);
  if (!parseDate(date)) return null;
  const first = String(r.earlyClockInTime || r.first || '').slice(0, 5);
  const last = String(r.lateClockInTime || r.last || '').slice(0, 5);
  if (toMinutes(first) == null && toMinutes(last) == null) return null;
  const tag = (v) => String(v || '').split(',')[0].trim().slice(0, 1);
  return {
    date,
    first: toMinutes(first) == null ? last : first,
    last: toMinutes(last) == null ? first : last,
    firstTag: tag(r.earlyClockTag || r.firstTag),
    lastTag: tag(r.lateClockTag || r.lastTag),
    ...(r.source === HICAMPUS ? { source: HICAMPUS } : {}),
  };
}

/* 双源合并（2026-12-10）：HR 考勤页的正式记录永远优先；园区门禁估算（source:'hicampus'）只补 HR 没有的日子。
 * hc：{ 'YYYY-MM-DD': { first, last } }（园区每天最早、最晚一次刷卡）。返回 HR 原样 + 补上的估算记录，按日期升序。
 * 用途只限展示（日历、年度、趣味统计）：80 小时红线、月底预计、守线倒推与一切提醒只用 HR 记录，不调用这里。 */
const HICAMPUS = 'hicampus';
function withEstimates(hrRecords, hc, opts = {}) {
  const out = (hrRecords || []).map(normalizeRecord).filter(Boolean).map(({ source, ...r }) => r);
  const have = new Set(out.map((r) => r.date));
  for (const [date, v] of Object.entries(hc || {})) {
    if (have.has(date) || !parseDate(date) || !v) continue;
    if (opts.before && date >= opts.before) continue;
    if (toMinutes(v.first) == null && toMinutes(v.last) == null) continue;
    out.push({ date, first: v.first || v.last, last: v.last || v.first, firstTag: '', lastTag: '', source: HICAMPUS });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

/* 合并：同一天以新抓到的为准（早上抓到的「今天」只有上班卡，第二天会被完整记录覆盖） */
function mergeRecords(existing, incoming, fetchedAt) {
  const by = new Map();
  for (const r of existing || []) if (r && r.date) by.set(r.date, r);
  let added = 0, updated = 0;
  for (const raw of incoming || []) {
    const r = normalizeRecord(raw);
    if (!r) continue;
    const old = by.get(r.date);
    const next = { ...r, fetchedAt: fetchedAt || old?.fetchedAt || null };
    if (!old) added += 1;
    else if (old.first !== r.first || old.last !== r.last || old.firstTag !== r.firstTag || old.lastTag !== r.lastTag) updated += 1;
    else next.fetchedAt = old.fetchedAt || next.fetchedAt;
    by.set(r.date, next);
  }
  const list = [...by.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
  return { list, added, updated };
}

function overlap(a, b, c, d) { return Math.max(0, Math.min(b, d) - Math.max(a, c)); }
// 若干段 [a,b] 合并成互不重叠的段（打卡在岗段 + 请假、公干的时段）。
function unionSegs(list) {
  const xs = list.filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0]);
  const out = [];
  for (const [a, b] of xs) { const l = out[out.length - 1]; if (l && a <= l[1]) l[1] = Math.max(l[1], b); else out.push([a, b]); }
  return out;
}
/* 某天的请假、公干单据 → { segs: [[分钟,分钟]…], allDay, labels }；opts.forms 为 { 'YYYY-MM-DD': [{ label, from, to, allDay }] }。 */
// window：[上班, 下班]（分钟）。按时段的单据裁到这个窗口里再算：跨天单据的开头那天「到 24 点」、最后一天「从 0 点」，
// 以及请在班次外的时段，都不会把夜里算成工时（审查必改 2）。不给窗口时按 05:00–24:00。
function formsOfDay(forms, k, window = null) {
  const list = forms && Array.isArray(forms[k]) ? forms[k] : [];
  const segs = [], labels = [];
  const [lo, hi] = Array.isArray(window) && window[1] > window[0] ? window : [300, 1440];
  let allDay = false;
  for (const f of list) {
    if (!f) continue;
    const label = String(f.label || '单据') + (f.allDay ? ' · 整天' : '');
    if (!labels.includes(label)) labels.push(label);
    if (f.allDay) { allDay = true; continue; }
    const a = toMinutes(f.from), b0 = toMinutes(f.to);
    const b = b0 === 23 * 60 + 59 ? 1440 : b0;
    if (a == null || b == null) continue;
    const ca = Math.max(a, lo), cb = Math.min(b, hi);
    if (cb > ca) segs.push([ca, cb]);
  }
  return { segs, allDay, labels };
}

/* 逐日计算：05:00 切日后，每天若干段在岗时段，再按口径算加班 */
function buildDays(records, opts = {}) {
  const rules = { ...DEFAULT_RULES, ...(opts.rules || {}) };
  const by = new Map();
  for (const raw of records || []) {
    const r = normalizeRecord(raw);
    if (!r) continue;
    let a = toMinutes(r.first);
    let b = toMinutes(r.last);
    let k = r.date;
    if (b < a) b += 1440;
    if (a < rules.dayStart) { k = shiftDay(k, -1); a += 1440; b += 1440; }
    if (!by.has(k)) by.set(k, { date: k, segs: [] });
    by.get(k).segs.push({ a, b, ta: r.firstTag, tb: r.lastTag, moved: k !== r.date, ...(r.source ? { src: r.source } : {}) });
  }
  const days = [];
  for (const x of by.values()) {
    x.segs.sort((p, q) => p.a - q.a);
    const kind = dayKind(x.date, opts);
    const fm = formsOfDay(opts.forms, x.date, rules.formWindow);
    const first = x.segs[0];
    const last = x.segs[x.segs.length - 1];
    const singlePunch = x.segs.length === 1 && first.a === first.b;
    const flexDay = !!rules.flex && isWorkKind(kind);
    const from = rules.company && Number.isFinite(rules.workFrom) ? rules.workFrom : -Infinity;
    const to = rules.company && Number.isFinite(rules.workTo) ? rules.workTo : Infinity;
    let span = 0, otAm = 0, otPm = 0, otRest = 0, worked = 0;
    for (const s of x.segs) {
      span += s.b - s.a;
      if (!isWorkKind(kind)) otRest += countedMinutes(Math.max(s.a, from), Math.min(s.b, to), rules.restBreaks);
      else if (flexDay) { if (!fm.segs.length) worked += countedMinutes(Math.max(s.a, from), Math.min(s.b, to), rules.breaks); }
      else {
        otAm += overlap(s.a, s.b, rules.dayStart, rules.amEnd);
        otPm += overlap(s.a, s.b, rules.pmStart, rules.dayStart + 1440);
      }
    }
    // 有按时段的请假、公干单据：和打卡在岗段合并后再扣休息段（官方「按打卡、公干、请假自动统计」）。
    if (flexDay && fm.segs.length) {
      const merged = unionSegs([...x.segs.filter((s) => s.b > s.a).map((s) => [Math.max(s.a, from), Math.min(s.b, to)]), ...fm.segs]);
      for (const [a, b] of merged) worked += countedMinutes(a, b, rules.breaks);
    }
    const formFull = flexDay && fm.allDay;
    if (formFull) worked = Math.max(worked, rules.dailyRequired);
    // 只打了一次卡时，按时段的单据要自己就够满规定工时才算补齐；否则仍按「缺卡」不计不扣（审查必改 3：以前反而倒扣到 8 小时）。
    const formCovered = flexDay && fm.segs.length > 0 && (!singlePunch || worked >= rules.dailyRequired);
    const d = parseDate(x.date);
    let ot, owe, extra = {};
    if (flexDay) {
      // 只有一次打卡时算不出在岗时长：不计加班也不扣，单独标「缺卡」，免得一天扣满 8 小时（有整天或按时段的单据时照常算）。
      const missing = singlePunch && !formFull && !formCovered;
      const diff = missing ? 0 : worked - rules.dailyRequired;
      ot = Math.max(0, diff); owe = Math.max(0, -diff);
      // 必在时段：单据覆盖到的部分不算没到（例：09:00–09:29 请了假，09:29 才打上班卡不算晚到）。
      const presentFrom = Math.min(first.a, ...fm.segs.map((g) => g[0])), presentTo = Math.max(last.b, ...fm.segs.map((g) => g[1]));
      extra = { worked: missing ? 0 : worked, required: missing ? 0 : rules.dailyRequired, flex: true, company: !!rules.company,
        coreLate: !missing && !formFull && presentFrom > rules.coreStart, coreEarly: !missing && !formFull && presentTo < rules.coreEnd };
    } else {
      ot = otAm + otPm + otRest;
      owe = isWorkKind(kind) ? rules.owePerWorkday : 0;
    }
    days.push({
      date: x.date, weekday: d.getDay(), weekdayName: WEEK[d.getDay()], kind, segs: x.segs,
      arrive: first.a, leave: last.b, arriveTag: first.ta, leaveTag: last.tb,
      span, otAm, otPm, otRest, ot, owe, net: ot - owe,
      singlePunch: flexDay ? (singlePunch && !formFull && !formCovered) : singlePunch,
      forms: fm.labels.length ? fm.labels : undefined, formFull: formFull || undefined,
      nightReturn: x.segs.some((s) => s.moved),
      manual: x.segs.some((s) => s.ta === '手' || s.tb === '手'),
      ...(x.segs.some((s) => s.src === HICAMPUS) ? { estimated: true } : {}),
      ...extra,
    });
  }
  return days.sort((p, q) => (p.date < q.date ? 1 : -1));
}

/* 某月应出勤的工作日数（周一到周五 + 月末周六 − 节假日 + 调休上班日） */
function monthWorkdays(year, monthIndex, opts = {}) {
  let n = 0;
  const d = new Date(year, monthIndex, 1);
  while (d.getMonth() === monthIndex) {
    if (isWorkKind(dayKind(dateKey(d), opts))) n += 1;
    d.setDate(d.getDate() + 1);
  }
  return n;
}

function remainingWorkdays(todayKey, opts = {}) {
  const t = parseDate(todayKey);
  let n = 0;
  const d = new Date(t);
  // 汇总尚未结算今天，剩余预算也要包含今天。
  while (d.getMonth() === t.getMonth()) {
    if (isWorkKind(dayKind(dateKey(d), opts))) n += 1;
    d.setDate(d.getDate() + 1);
  }
  return n;
}

// 先按 05:00 规则归属日期，再排除今天及未来；原始打卡保留供后续补全。
function completedDays(days, todayKey) {
  return todayKey ? days.filter((x) => x.date < todayKey) : days;
}

// required：班次或弹性制规定的每日工时（分钟），折算日均工时以它为底；不传按 8 小时（标准工时制）。
function summarize(days, required = 0) {
  const r = { days: days.length, workdays: 0, avgDays: 0, restDays: 0, span: 0, am: 0, pm: 0, rest: 0, gross: 0, owe: 0, net: 0, late22: 0, leaveSum: 0, arriveSum: 0, worked: 0, coreMiss: 0, singlePunchDays: 0, formDays: 0 };
  for (const x of days) {
    if (x.forms && isWorkKind(x.kind)) r.formDays += 1;
    r.span += x.span; r.am += x.otAm; r.pm += x.otPm; r.rest += x.otRest; r.gross += x.ot; r.owe += x.owe;
    if (isWorkKind(x.kind)) {
      r.workdays += 1;
      // 缺卡日（只打了一次卡、页面写「缺卡未计」，#2638）不进平均：净加班记 0、唯一那次卡也不是离开时刻。
      if (!(x.flex && x.singlePunch)) { r.avgDays += 1; r.leaveSum += x.leave; r.arriveSum += x.arrive; }
      if (x.leave >= 22 * 60) r.late22 += 1;
      if (x.flex) { r.worked += x.worked || 0; if (x.coreLate || x.coreEarly) r.coreMiss += 1; if (x.singlePunch) r.singlePunchDays += 1; }
    } else r.restDays += 1;
  }
  r.net = r.gross - r.owe;
  r.avgLeave = r.avgDays ? r.leaveSum / r.avgDays : null;
  r.avgArrive = r.avgDays ? r.arriveSum / r.avgDays : null;
  r.avgNetPerWorkday = r.avgDays ? r.net / r.avgDays : 0;
  r.convertedDaily = r.avgDays ? (required || 8 * 60) + r.avgNetPerWorkday : 0;
  r.equivalentDays = r.net / 480;
  return r;
}

/* 当月统计 + 80 小时红线推算 */
function monthReport(days, ym, todayKey, opts = {}) {
  const rules = { ...DEFAULT_RULES, ...(opts.rules || {}) };
  const list = completedDays(days, todayKey).filter((x) => x.date.slice(0, 7) === ym);
  const s = summarize(list, rules.flex ? rules.dailyRequired : 0);
  const [y, m] = ym.split('-').map(Number);
  const total = monthWorkdays(y, m - 1, opts);
  const isCurrent = todayKey && todayKey.slice(0, 7) === ym;
  const left = isCurrent ? remainingWorkdays(todayKey, opts) : 0;
  const projected = isCurrent ? s.net + s.avgNetPerWorkday * left : s.net;
  const budget = rules.monthCap - s.net;
  const perDay = left > 0 ? budget / left : null;
  const amAvg = s.workdays ? s.am / s.workdays : 0;
  let leaveBy = perDay != null && perDay >= 0 ? rules.pmStart + perDay + rules.owePerWorkday - amAvg : null;
  // 弹性制：今天几点走取决于几点到。今天已有上班卡就按它，没有就按本月平均到岗，再累计「规定工时 + 每天可加班」并跳过休息段。
  if (rules.flex && leaveBy != null) {
    const todayRec = isCurrent ? (days || []).find((x) => x.date === todayKey) : null;
    const arrive = todayRec ? todayRec.arrive : s.avgArrive;
    // 公司固定班次：早于班次上班时间的到岗不计工时（#2222），倒推起点取到岗和上班时间中较晚的；到岗显示仍用实际打卡。
    const from = arrive != null && rules.company && Number.isFinite(rules.workFrom) ? Math.max(arrive, rules.workFrom) : arrive;
    leaveBy = arrive == null ? null : leaveAfterCounted(from, rules.dailyRequired + perDay, rules.breaks);
  }
  // 开了「下班后加班时段」：截止后不再计工时。截止前凑不满额度就说明工作日怎么待都不会超，不给「几点前离开」（审查 P1）。
  const workdayCapped = leaveBy != null && rules.flex && rules.company && Number.isFinite(rules.workTo) && leaveBy >= rules.workTo;
  if (workdayCapped) leaveBy = null;
  return {
    ym, ...s, monthWorkdays: total, leftWorkdays: left, projected, cap: rules.monthCap,
    over: s.net > rules.monthCap, willExceed: projected > rules.monthCap,
    budget, perDayAllowance: perDay, leaveBy, days: list, ...(workdayCapped ? { workdayCapped: true } : {}),
  };
}

/* 年度统计：逐月净加班、超红线月份、全年合计和几个「有意思」的数 */
function yearReport(days, year, todayKey, opts = {}) {
  const rules = { ...DEFAULT_RULES, ...(opts.rules || {}) };
  const list = completedDays(days, todayKey).filter((x) => x.date.slice(0, 4) === String(year));
  const months = [];
  for (let m = 1; m <= 12; m += 1) {
    const ym = `${year}-${String(m).padStart(2, '0')}`;
    const md = list.filter((x) => x.date.slice(0, 7) === ym);
    if (!md.length) { months.push({ ym, month: m, hasData: false }); continue; }
    const s = summarize(md);
    // 有门禁估算日的月份只展示数字，不判「超红线」（红线只认 HR 正式记录）。
    const estDays = md.filter((x) => x.estimated).length;
    months.push({ ym, month: m, hasData: true, net: s.net, gross: s.gross, workdays: s.workdays, coveredDays: md.length, estDays, over: !estDays && s.net > rules.monthCap });
  }
  const s = summarize(list, rules.flex ? rules.dailyRequired : 0);
  const withData = months.filter((m) => m.hasData);
  const peak = withData.reduce((a, m) => (!a || m.net > a.net ? m : a), null);
  const latest = list.reduce((a, x) => (!a || x.leave > a.leave ? x : a), null);
  const weekdayLeave = [0, 0, 0, 0, 0, 0, 0].map(() => ({ n: 0, sum: 0 }));
  for (const x of list) if (x.kind === 'workday') { weekdayLeave[x.weekday].n += 1; weekdayLeave[x.weekday].sum += x.leave; }
  let busiestWeekday = null;
  weekdayLeave.forEach((v, i) => { if (v.n >= 2 && (!busiestWeekday || v.sum / v.n > busiestWeekday.avgLeave)) busiestWeekday = { weekday: i, name: WEEK[i], avgLeave: v.sum / v.n }; });
  return {
    year: Number(year), ...s, months, monthsWithData: withData.length,
    overMonths: withData.filter((m) => m.over).length,
    estimatedDays: list.filter((x) => x.estimated).length,
    peakMonth: peak, latestLeave: latest ? { date: latest.date, leave: latest.leave } : null,
    busiestWeekday, firstDate: list.length ? list[list.length - 1].date : null,
  };
}

function fmtHours(min, digits = 1) { return (min / 60).toFixed(digits); }
function fmtHm(min) {
  const v = Math.round(Math.abs(min));
  return `${min < 0 ? '−' : ''}${Math.floor(v / 60)}h${String(v % 60).padStart(2, '0')}`;
}
function fmtClock(min) {
  if (min == null) return '—';
  const v = Math.round(min) % 1440;
  return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
}

// 守线时刻从当天零点起算。跨零点标出次日，跨过 05:00 考勤日界就不再提示离开时刻。
function formatLeaveBy(min) {
  if (!Number.isFinite(min)) return '';
  const t = Math.round(min);
  if (t >= 1440 + DEFAULT_RULES.dayStart) return '';
  return (t >= 1440 ? '次日' : '') + fmtClock(t);
}

module.exports = {
  DEFAULT_RULES, DEFAULT_WORK_TIME, DEFAULT_FLEX, normalizeWorkTime, normalizeFlex, rulesFromWorkTime, rulesFromShift, calcRules, unionSegs, formsOfDay, countedMinutes, leaveAfterCounted, WEEK, toMinutes, parseDate, dateKey, shiftDay, lastSaturday, dayKind, isWorkKind, CN_MAKEUP_WORKDAYS,
  normalizeRecord, mergeRecords, withEstimates, HICAMPUS, buildDays, monthWorkdays, remainingWorkdays, completedDays, summarize,
  monthReport, yearReport, fmtHours, fmtHm, fmtClock, formatLeaveBy,
};
