'use strict';
// 「年度徽章」是年末限定：12 月 1 日到次年 1 月 31 日左栏有独立入口，其余时间入口收起（助理页头的按钮照旧能打开）。
// 1 月打开看的是刚过去的一年，不是只有几天数据的新年。一律按北京时间。
const ZONE = 8 * 3600000, DAY = 86400000;
const parts = now => { const d = new Date(now + ZONE); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1 }; };
const reportYear = (now = Date.now()) => { const { y, m } = parts(now); return m === 1 ? y - 1 : y; };
const yearStart = y => Date.UTC(y, 0, 1) - ZONE;
// 统计区间：报告年 1 月 1 日 0 点到年底（年内则到现在）。
const yearRange = (now = Date.now()) => { const y = reportYear(now); return { year: y, start: yearStart(y), end: Math.min(now, yearStart(y + 1) - 1) }; };
function season(now = Date.now(), env = process.env) {
  const { y, m } = parts(now), force = String(env.CLAUDE_HUB_BADGE_SEASON || '');
  const on = force === '1' || (force !== '0' && (m === 12 || m === 1));
  const close = yearStart(m === 1 ? y : y + 1) + 31 * DAY; // 次年 2 月 1 日 0 点
  return { on, year: reportYear(now), daysLeft: on ? Math.max(1, Math.ceil((close - now) / DAY)) : 0 };
}
module.exports = { season, reportYear, yearRange };
