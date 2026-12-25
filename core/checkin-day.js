'use strict';
// 模型网关的「今天」什么时候开始（2026-12-25）：网关不是按北京零点换日，只实测到 00:05 还算前一天、11:37 已是当天，
// 确切时刻不知道。所以「已签过」「签成了」都要看是哪一天的，不能直接算成今天。
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const OPEN_HOUR = 8, OPEN_MINUTE = 5; // 自动签到从本地 08:05 起
const SURE_HOUR_CN = 12;              // 北京时间中午以后，网关一定已换到当天
const dateOf = (y, m, d) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
function localDate(ms) { const d = new Date(ms); return dateOf(d.getFullYear(), d.getMonth(), d.getDate()); }
// 这一刻网关至少已经到了哪一天（与电脑时区无关）：北京中午前只能保证是前一天。
function gatewayDayAtLeast(ms) { const d = new Date(ms + (8 - SURE_HOUR_CN) * 3600_000); return dateOf(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); }
function openAt(ms) { const d = new Date(ms); d.setHours(OPEN_HOUR, OPEN_MINUTE, 0, 0); return d.getTime(); }
// 某天（YYYY-MM-DD）网关一定已换日的时刻：北京 12:00。
function sureAt(day) { const [y, m, d] = day.split('-').map(Number); return Date.UTC(y, m - 1, d, SURE_HOUR_CN - 8); }
const dayOf = c => { const s = String((c && c.date) || '').slice(0, 10); return DAY.test(s) ? s : ''; };
// 签到结果算不算本地今天的：有签到日期只看日期；没有日期时，「早就签过」要到北京中午后才算数，刚签成的从 08:05 起算数。
function isToday(c, ms) {
  if (!c || !c.done) return false;
  const today = localDate(ms), day = dayOf(c);
  if (day) return day >= today;
  return gatewayDayAtLeast(ms) >= today || (!c.already && ms >= openAt(ms));
}
module.exports = { localDate, gatewayDayAtLeast, openAt, sureAt, dayOf, isToday };
