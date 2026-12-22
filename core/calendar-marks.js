'use strict';
// 考勤日历的节假日 / 节日 / 节气标注（2026-12-21）：全部查 core/cn-calendar-data.json，不联网、不现算。
// 只管显示，不参与加班计算（计算仍以 attendance-calc 的 dayKind 和公司假期日历为准）。
// 不用系统自带的农历（Intl chinese）：它把 2027、2030 年春节算错一天。
// 每年 11 月国务院公布下一年安排后：数据文件 off 加一年，attendance-calc 的 CN_MAKEUP_WORKDAYS 加调休上班日。
const { CN_MAKEUP_WORKDAYS } = require('./attendance-calc');
const DATA = require('./cn-calendar-data.json');

const SOLAR = Object.freeze({
  '01-01': '元旦', '02-14': '情人节', '03-08': '妇女节', '03-12': '植树节', '05-01': '劳动节', '05-04': '青年节', '06-01': '儿童节',
  '07-01': '建党节', '08-01': '建军节', '09-10': '教师节', '10-01': '国庆节', '12-24': '平安夜', '12-25': '圣诞节',
});
const byYear = new Map();
const pad = n => String(n).padStart(2, '0');
// 某月第 n 个周日（母亲节 5 月第 2 个，父亲节 6 月第 3 个）。
function nthSunday(y, m, n) { const w = new Date(y, m - 1, 1).getDay(); return `${pad(m)}-${pad(1 + (7 - w) % 7 + (n - 1) * 7)}`; }

function yearMarks(y) {
  if (byYear.has(y)) return byYear.get(y);
  const map = new Map();
  const at = md => { if (!map.has(md)) map.set(md, { labels: [], off: '' }); return map.get(md); };
  // 同一天有多个名字时的先后：农历节日、公历节日、节气。
  for (const [name, days] of Object.entries(DATA.lunar[y] || {})) for (const md of days.split(' ')) at(md).labels.push({ name, type: 'fest' });
  for (const [md, name] of Object.entries(SOLAR)) at(md).labels.push({ name, type: 'fest' });
  at(nthSunday(y, 5, 2)).labels.push({ name: '母亲节', type: 'fest' });
  at(nthSunday(y, 6, 3)).labels.push({ name: '父亲节', type: 'fest' });
  if (DATA.terms[y]) DATA.terms[y].split(' ').forEach((md, i) => at(md).labels.push({ name: DATA.termNames[i], type: DATA.termNames[i] === '清明' ? 'fest' : 'term' }));
  for (const [from, to, name] of DATA.off[y] || []) {
    const end = new Date(y, Number(to.slice(0, 2)) - 1, Number(to.slice(3)));
    for (const d = new Date(y, Number(from.slice(0, 2)) - 1, Number(from.slice(3))); d <= end; d.setDate(d.getDate() + 1)) at(`${pad(d.getMonth() + 1)}-${pad(d.getDate())}`).off = name;
  }
  byYear.set(y, map);
  return map;
}

// 某天的标注：{ labels: [{ name, type: 'fest' | 'term' }], off: 放假名, work: 调休名, mark: '休' | '班' | '' }；没有就是 null。
function marksOf(key) {
  const m = yearMarks(Number(key.slice(0, 4))).get(key.slice(5)), work = CN_MAKEUP_WORKDAYS[key] || '';
  if (!m && !work) return null;
  const off = m?.off || '';
  return { labels: m?.labels || [], off, work, mark: work ? '班' : off ? '休' : '' };
}

// 日历往后能翻到哪个月：放假安排已公布的最后一年的 12 月。
const lastMonth = () => `${Object.keys(DATA.off).sort().pop()}-12`;

module.exports = { marksOf, lastMonth };
