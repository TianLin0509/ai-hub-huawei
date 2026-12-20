'use strict';
/* 考勤页自己会加载的三份补充数据（2026-12-08 公司真机只读实测，正式员工考勤页 attendanceDocument 服务，均为明文 JSON）：
 *   - employeeController/queryEmployeeInfo → data.shiftInformationDTO：本人班次（标准工时、上下班、核心时段、休息段）；
 *   - mobileController/queryFormTypeByMonth → data: [{ date, formTypes: [{ attendanceCategory, attendanceCategoryName, startDateTime, endDateTime, statusDescription }] }]
 *     当月每天的请假、公干等单据（带时分的是按时段请，只有日期的是整天）；
 *   - homePage/getAttendanceStatistics → data: { leaveDays, overtimeHours, businessTripDays, remoteWorkDays, forgotClockCardTimes, oweHours }：公司系统的月度统计。
 * 这些请求由页面自己发出，Hub 只旁路接住（页面外自己拼请求会被网关拦回登录页）；这里只做解析，只留算工时要用的字段，不留姓名、工号、部门。 */

const SHIFT_API = /queryEmployeeInfo/;
const FORMS_API = /queryFormTypeByMonth/;
const STATS_API = /getAttendanceStatistics/;

const HM = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const hm = (v) => { const s = String(v ?? '').trim(); return HM.test(s) ? s.padStart(5, '0') : ''; };
const ymd = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v ?? '')); return m ? `${m[1]}-${m[2]}-${m[3]}` : ''; };
const unwrap = (json) => (json && typeof json === 'object' && 'data' in json ? json.data : json);
// 接口报错包（{ status: 500, ok: false, data: [] } 一类）：一律当没读到，免得用空数据覆盖已存的单据与统计（审查必改 4）。
const failed = (json) => !!json && typeof json === 'object' && !Array.isArray(json) && (json.ok === false || (typeof json.status === 'number' && json.status >= 400));
const parsePost = (post) => { try { return typeof post === 'string' ? JSON.parse(post) : (post && typeof post === 'object' ? post : {}); } catch { return {}; } };

// 「Rest:12:30-14:00/17:30-18:00」：第二段休息（晚饭）常写在班次名里，结构化字段往往只有第一段。
// #2749：兼容中文标签（休息/午休/晚休/晚餐/晚饭/用餐）、全角冒号/数字、~ / – / — 连接符以及逗号/顿号/分号/空格分隔，并扫描多处休息标签。
function restFromName(name) {
  const normalized = String(name || '')
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/：/g, ':')
    .replace(/[～~–—−]/g, '-');
  const out = [];
  const clauseRe = /(?:rest|休息|午休|晚休|晚餐|晚饭|用餐)(?:\s*(?:时间|时段))?\s*:?\s*([0-9:\-\/,\s、;；&和与]+)/gi;
  const pairRe = /(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})/g;
  let cm;
  while ((cm = clauseRe.exec(normalized)) !== null) {
    pairRe.lastIndex = 0;
    let pm;
    while ((pm = pairRe.exec(cm[1])) !== null) {
      const a = hm(pm[1]), b = hm(pm[2]);
      if (a && b && a < b && !out.some((x) => x[0] === a && x[1] === b)) out.push([a, b]);
    }
  }
  return out;
}

function appendUniqueRest(rests, startRaw, endRaw) {
  const a = hm(startRaw), b = hm(endRaw);
  if (a && b && a < b && !rests.some((x) => x[0] === a && x[1] === b)) rests.push([a, b]);
}

// 兼容旧版本已落盘的 shift.json：若班次名里含先前漏解析的晚饭/休息段，读盘时无损补齐（#2749）。
function normalizeShiftRests(shift) {
  if (!shift || typeof shift !== 'object') return shift;
  const base = Array.isArray(shift.rests) ? shift.rests.filter((x) => Array.isArray(x) && x.length >= 2) : [];
  const fromName = restFromName(shift.name);
  if (!fromName.length) return shift;
  const merged = base.map(([a, b]) => [a, b]);
  let changed = false;
  for (const [a, b] of fromName) {
    if (!merged.some((x) => x[0] === a && x[1] === b)) { merged.push([a, b]); changed = true; }
  }
  if (!changed) return shift;
  merged.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return { ...shift, rests: merged };
}

/* 班次 → { code, name, type, flexible, duration(小时), start, end, coreStart, coreEnd, rests: [[HH:MM,HH:MM]…] }；读不出关键字段返回 null。 */
function parseShift(json) {
  if (failed(json)) return null;
  const d = unwrap(json);
  const s = d && typeof d === 'object' ? (d.shiftInformationDTO || d) : null;
  if (!s || typeof s !== 'object') return null;
  const duration = Number(s.shiftDuration);
  const start = hm(s.standardStartTime), end = hm(s.standardEndTime);
  if (!Number.isFinite(duration) || duration < 1 || duration > 16 || !start || !end) return null;
  const rests = [];
  for (const [a, b] of [
    [s.restStartTime, s.restEndTime],
    [s.secondRestStartTime, s.secondRestEndTime],
    [s.restStartTime2, s.restEndTime2],
    [s.rest2StartTime, s.rest2EndTime],
    [s.dinnerRestStartTime, s.dinnerRestEndTime],
  ]) appendUniqueRest(rests, a, b);
  const listRests = Array.isArray(s.restTimeList) ? s.restTimeList : Array.isArray(s.restTimes) ? s.restTimes : [];
  for (const item of listRests) {
    if (Array.isArray(item)) appendUniqueRest(rests, item[0], item[1]);
    else if (item && typeof item === 'object') appendUniqueRest(rests, item.restStartTime ?? item.startTime ?? item.start, item.restEndTime ?? item.endTime ?? item.end);
  }
  for (const r of restFromName(s.shiftName)) appendUniqueRest(rests, r[0], r[1]);
  rests.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const type = String(s.shiftType || '').slice(0, 20);
  return {
    code: String(s.shiftCode || '').slice(0, 20), name: String(s.shiftName || '').slice(0, 160), type,
    flexible: /弹性|flex/i.test(type + ' ' + (s.shiftName || '')) || String(s.shiftTypeCode || '') === '1',
    duration, start, end, coreStart: hm(s.workCoreTimeStart), coreEnd: hm(s.workCoreTimeEnd), rests,
    scheduling: s.scheduling === true,
  };
}

// 撤销、驳回、作废的单据不算；已生效、审批中都算（审批中的多数会生效，算上更接近月底的结果）。
const DEAD_STATUS = /撤|驳回|拒|作废|取消|失效|草稿|退回|cancel|reject|withdraw|invalid|draft/i;
// 只有这几类单据算在岗工时：请假、公干 / 出差、远程办公。加班申请、补卡、异常申诉等不算（审查必改 4）。
const WORK_CATS = /^(Leave|BusinessTrip|BusinessTravel|Trip|RemoteWork|WorkFromHome)$/i;
const WORK_NAMES = /请假|休假|公干|出差|远程|居家办公/;
/* 单据 → { 'YYYY-MM-DD': [{ cat, label, from, to, allDay, status }] }，from/to 是当天的 HH:MM（整天单据为空）。 */
function parseForms(json) {
  if (failed(json)) return null;
  const list = unwrap(json);
  const out = {};
  if (!Array.isArray(list)) return null;
  for (const day of list) {
    const date = ymd(day?.date);
    if (!date || !Array.isArray(day.formTypes)) continue;
    for (const f of day.formTypes) {
      if (!f || typeof f !== 'object') continue;
      const status = String(f.statusDescription || '').slice(0, 20);
      if (DEAD_STATUS.test(status)) continue;
      const cat = String(f.attendanceCategory || ''), name = String(f.attendanceCategoryName || '');
      if (!WORK_CATS.test(cat) && !WORK_NAMES.test(name)) continue;
      const sd = String(f.startDateTime || ''), ed = String(f.endDateTime || '');
      if (!ymd(sd) && !ymd(ed)) continue;   // 连日期都没有的单据认不出是哪段，不算
      const st = /\d{4}-\d{2}-\d{2}\s+(\d{1,2}:\d{2})/.exec(sd), et = /\d{4}-\d{2}-\d{2}\s+(\d{1,2}:\d{2})/.exec(ed);
      // 带时分：只取落在这一天的那一段。跨天的按时段单据：开头那天从开始时刻起、最后一天到结束时刻止（另一端由计算层裁到班次上下班），
      // 中间整天都在单据里，按整天算（审查必改 2：以前中间日记成 00:00–23:59，夜里也被算成工时）。
      const s0 = ymd(sd), e0 = ymd(ed);
      let from = '', to = '', allDay = !st || !et || (s0 && e0 && s0 < date && date < e0);
      if (!allDay) {
        from = s0 === date ? hm(st[1]) : '00:00';
        to = e0 === date ? hm(et[1]) : '23:59';
        if (!from || !to || from >= to) continue;
      }
      (out[date] ||= []).push({ cat: String(f.attendanceCategory || '').slice(0, 30), label: String(f.attendanceCategoryName || f.attendanceCategory || '单据').slice(0, 20), from, to, allDay, status });
    }
  }
  return out;
}

/* 统计 → { month:'YYYY-MM', leaveDays, overtimeHours, businessTripDays, remoteWorkDays, forgotClockCardTimes, oweHours }；月份来自请求体的 startDate。 */
function parseStats(json, post) {
  if (failed(json)) return null;
  const d = unwrap(json);
  const p = parsePost(post);
  const month = ymd(p.startDate).slice(0, 7);
  if (!d || typeof d !== 'object' || !month) return null;
  const n = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 10000) / 10000);
  return { month, leaveDays: n(d.leaveDays), overtimeHours: n(d.overtimeHours), businessTripDays: n(d.businessTripDays), remoteWorkDays: n(d.remoteWorkDays), forgotClockCardTimes: n(d.forgotClockCardTimes), oweHours: n(d.oweHours) };
}

// 单据请求的月份范围（同一个月重新读到时，整月替换，撤销的单据才会消失）。
function formsRange(post, forms) {
  const p = parsePost(post);
  const a = ymd(p.startDate), b = ymd(p.endDate);
  if (a && b && a <= b) return [a, b];
  const keys = Object.keys(forms || {}).sort();
  return keys.length ? [keys[0], keys[keys.length - 1]] : null;
}

/* 截到一条响应时调用：把能认的写进 acc = { shift, forms: [{ range, days }], stats: [] }。返回是否认出。 */
function collect(acc, url, json, post) {
  const u = String(url || '');
  if (SHIFT_API.test(u)) { const s = parseShift(json); if (s) { acc.shift = s; return true; } return false; }
  if (FORMS_API.test(u)) {
    const days = parseForms(json);
    if (!days) return false;
    const range = formsRange(post, days);
    if (!range) return false;
    (acc.forms ||= []).push({ range, days });
    return true;
  }
  if (STATS_API.test(u)) { const s = parseStats(json, post); if (s) { (acc.stats ||= []).push(s); return true; } return false; }
  return false;
}

/* 合并到本机存档：班次取最新；单据按月份范围整段替换；统计按月份覆盖。 */
function mergeForms(existing, batches) {
  const out = { ...(existing || {}) };
  for (const b of batches || []) {
    const [a, z] = b.range;
    for (const k of Object.keys(out)) if (k >= a && k <= z) delete out[k];
    for (const [k, v] of Object.entries(b.days || {})) if (k >= a && k <= z) out[k] = v;
  }
  return out;
}
function mergeStats(existing, list) {
  const out = { ...(existing || {}) };
  for (const s of list || []) if (s && s.month) out[s.month] = s;
  return out;
}

module.exports = { SHIFT_API, FORMS_API, STATS_API, parseShift, parseForms, parseStats, formsRange, collect, mergeForms, mergeStats, restFromName, normalizeShiftRests };
