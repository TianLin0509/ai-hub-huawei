'use strict';
// 考勤页「日历 / 年度 / 导出」的纯函数（2026-12-08）：月历格子、加班深浅分级、导出 CSV，
// 以及年度热力图按周排列；趣味统计本身在 core/attendance-fun.js。
// 只做计算、不碰 DOM，单测见 tests/unit-attendance-calendar-view.test.js。
const A = require('../core/attendance-calc');

const WEEK_HEAD = ['一', '二', '三', '四', '五', '六', '日'];

function addMonths(ym, n) {
  const y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7)) - 1 + n;
  const d = new Date(y, m, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

// 净加班（分钟）→ 0–4 级：不加班 0，<1h 1，<2h 2，<3h 3，≥3h 4。日历和热力图共用一把尺子。
function netLevel(net) {
  if (net == null || !(net > 0)) return 0;
  if (net < 60) return 1;
  if (net < 120) return 2;
  if (net < 180) return 3;
  return 4;
}

// 日历格子的底色只分 4 档（设计审查 r1）：不加班 0，<1.5h 1，<3h 2，≥3h 3；比热力图克制。
function calLevel(net) {
  if (net == null || !(net > 0)) return 0;
  if (net < 90) return 1;
  if (net < 180) return 2;
  return 3;
}

// 单据标签 → 角标：请假「假」，公干 / 出差 / 外出「差」，其他单据「单」。
function formMarks(labels) {
  const out = [];
  for (const l of labels || []) {
    const t = /假/.test(l) ? '假' : /公干|出差|外出|差旅/.test(l) ? '差' : '单';
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

// 某月的月历：周一开头，补齐前后两个月的日子，凑满整周（5 或 6 行）。
// days 是 A.buildDays 的结果（含今天也没关系：今天和以后的格子标 future，不显示加班）。
function monthGrid(ym, days, opts = {}, todayKey = '') {
  const by = new Map((days || []).map(x => [x.date, x]));
  const y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7)) - 1;
  const first = new Date(y, m, 1);
  const lead = (first.getDay() + 6) % 7;
  const start = new Date(y, m, 1 - lead);
  const last = new Date(y, m + 1, 0).getDate();
  const rows = Math.ceil((lead + last) / 7);
  const weeks = [];
  for (let r = 0; r < rows; r += 1) {
    const week = [];
    for (let c = 0; c < 7; c += 1) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + r * 7 + c);
      const key = A.dateKey(d);
      const kind = A.dayKind(key, opts);
      const weekend = d.getDay() === 0 || d.getDay() === 6;
      const rec = by.get(key) || null;
      const future = !!todayKey && key >= todayKey;
      const fm = A.formsOfDay(opts.forms, key, opts.rules?.formWindow);
      // 角标：法定假「休」；周末要上班（补班日、月末周六）「班」。
      const mark = kind === 'holiday' ? '休' : weekend && A.isWorkKind(kind) ? '班' : '';
      const settled = rec && !future;
      week.push({
        date: key, day: d.getDate(), inMonth: d.getMonth() === m, kind, rest: !A.isWorkKind(kind), mark,
        today: key === todayKey, future, rec: rec || null,
        net: settled && !rec.singlePunch ? rec.net : null,
        missing: !!(settled && rec.singlePunch),
        level: settled && !rec.singlePunch ? netLevel(rec.net) : 0,
        forms: formMarks(fm.labels.length ? fm.labels : rec?.forms),
      });
    }
    weeks.push(week);
  }
  return weeks;
}

// 格子的「休 / 班」角标：公司口径要上班的周末（补班日、月末周六）始终写「班」，国家放假也不盖掉它
//（2026-09-26 既在中秋假期里又是月末周六，考勤按上班算）；其余才用国家放假安排。
function dayMark(x, cn) {
  if (x.mark === '班') return '班';
  return cn?.mark || x.mark;
}

// 月份能翻到的范围：最早有数据的月份到本月（没有数据时只有本月）。
function monthRange(days, todayKey) {
  const cur = todayKey.slice(0, 7);
  let min = cur;
  for (const x of days || []) if (x.date.slice(0, 7) < min) min = x.date.slice(0, 7);
  return { min, max: cur };
}

// 防公式注入（终审建议 5）：以 = + - @ 制表符或回车开头的文字前加一个单引号，Excel 就当普通文字；纯数字（如 -1.25）不动，照样能求和。
const csvCell = v => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const hours = m => (m == null ? '' : (Math.round(m / 60 * 100) / 100).toFixed(2));
const KIND_TEXT = { workday: '工作日', lastSaturday: '月末周六', weekend: '周末', holiday: '节假日' };

// 导出 CSV：日期、星期、类型、首次、末次、在岗、计工时、净加班、单据。按日期从早到晚；带 BOM，Excel 打开不乱码。
// 时长按小时写两位小数，方便直接求和；缺卡的日子计工时、净加班留空，备注写「缺卡」；园区门禁估算的日子备注写「门禁估算」。
function csvFor(days) {
  const head = ['日期', '星期', '类型', '首次', '末次', '在岗(小时)', '计工时(小时)', '净加班(小时)', '单据', '备注'];
  const rows = (days || []).slice().sort((p, q) => (p.date < q.date ? -1 : 1)).map(x => {
    const counted = x.flex && !x.singlePunch ? x.worked : null;   // 计工时只有按时长算（公司班次 / 弹性制）才有
    return [
      x.date, '周' + x.weekdayName, KIND_TEXT[x.kind] || x.kind,
      A.fmtClock(x.arrive) + (x.arrive >= 1440 ? ' (次日)' : ''), A.fmtClock(x.leave) + (x.leave >= 1440 ? ' (次日)' : ''),
      hours(x.span), hours(counted), x.singlePunch && x.flex ? '' : hours(x.net),
      (x.forms || []).join('；'), [x.singlePunch && x.flex ? '缺卡' : '', x.estimated ? '门禁估算' : ''].filter(Boolean).join('；'),
    ];
  });
  return '\uFEFF' + [head, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

// 热力图按周排成列：第一列从 1 月 1 日所在那周的周一开始，每列 7 格（周一到周日），年外的格子为 null。
function heatWeeks(cells) {
  if (!cells?.length) return [];
  const first = A.parseDate(cells[0].date);
  const lead = (first.getDay() + 6) % 7;
  const flat = [...Array(lead).fill(null), ...cells];
  while (flat.length % 7) flat.push(null);
  const cols = [];
  for (let i = 0; i < flat.length; i += 7) cols.push(flat.slice(i, i + 7));
  return cols;
}

// 「连续 N 天」字段兼容数字或 { days / n / count }。
function streakDays(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  return v.days ?? v.n ?? v.count ?? v.best ?? null;
}

module.exports = { WEEK_HEAD, addMonths, netLevel, calLevel, formMarks, dayMark, monthGrid, monthRange, csvFor, heatWeeks, streakDays };
