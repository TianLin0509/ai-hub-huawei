'use strict';
// Claude 的带时区重置钟点及网关的重置字段。没有明确时间就只提醒。
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const RESET_RE = /resets\s+(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([^)]+)\))?/i;

// 某时区在某一刻相对 UTC 的偏移（分钟）。
function offsetMinutes(timeZone, at) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(at)).reduce((o, x) => (o[x.type] = x.value, o), {});
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(at / 1000) * 1000) / 60000);
}
function partsIn(timeZone, at) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(at)).reduce((o, x) => (o[x.type] = x.value, o), {});
  return { y: +p.year, m: +p.month, d: +p.day };
}
// 时区里的「年月日 时分」→ 毫秒（处理夏令时：按那一刻的偏移再校一次）。
function zonedToUtc(timeZone, y, m, d, hh, mm) {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let at = guess - offsetMinutes(timeZone, guess) * 60000;
  at = guess - offsetMinutes(timeZone, at) * 60000;
  return at;
}

function parseResetAt(text, messageAt = Date.now()) {
  if (!Number.isFinite(messageAt)) return null;
  const raw = String(text || '');
  // 网关无时区的日期为北京时间。出现多项配额时不猜哪一项触发。
  const dates = [...raw.matchAll(/(?:reset_?at|重置时间|恢复时间)["']?\s*[:=：]\s*["']?(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.\d+)?(Z|[+-]\d\d:\d\d)?/gi)];
  if (dates.length > 1) return null;
  if (dates.length) {
    const [, date, time, zone] = dates[0];
    const utc = Date.parse(date + 'T' + time + 'Z');
    if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 19) !== date + 'T' + time) return null;
    const at = Date.parse(date + 'T' + time + (zone || '+08:00'));
    return at > messageAt ? at : null;
  }
  // 号池提示采用北京时间的月日与时分。只在跨年时把一月解释为下一年。
  const planned = /预计\s*(\d\d)-(\d\d) (\d\d):(\d\d)\s*恢复/.exec(raw);
  if (planned) {
    const base = new Date(messageAt + 8 * 3600000);
    const year = base.getUTCFullYear() + (base.getUTCMonth() === 11 && planned[1] === '01' ? 1 : 0);
    return parseResetAt(`resetAt: ${year}-${planned[1]}-${planned[2]} ${planned[3]}:${planned[4]}:00`, messageAt);
  }
  const httpDate = /\bretry-after["']?\s*:\s*["']?([a-z]{3}, \d\d [a-z]{3} \d{4} \d\d:\d\d:\d\d GMT)/i.exec(raw);
  if (httpDate) {
    const at = Date.parse(httpDate[1]);
    return at > messageAt && new Date(at).toUTCString() === httpDate[1] ? at : null;
  }
  const retry = /\bretry[-_]after["']?\s*[:=]\s*["']?(\d{1,7})(?=["',}\r\n]|\s*$|\s+seconds?\b)/i.exec(raw);
  if (retry && +retry[1] > 0) return messageAt + Number(retry[1]) * 1000;
  const m = RESET_RE.exec(String(text || ''));
  if (!m || +m[3] < 1 || +m[3] > 12 || Number(m[4] || 0) > 59 || (m[1] && (!MONTHS[m[1].toLowerCase()] || +m[2] < 1 || +m[2] > 31))) return null;
  let tz = (m[6] || '').trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { return null; }
  let hh = Number(m[3]) % 12; if (/pm/i.test(m[5])) hh += 12;
  const mm = Number(m[4] || 0);
  if (m[1] && MONTHS[m[1].toLowerCase()]) {
    const base = partsIn(tz, messageAt);
    let at = zonedToUtc(tz, base.y, MONTHS[m[1].toLowerCase()], Number(m[2]), hh, mm);
    if (at <= messageAt) at = zonedToUtc(tz, base.y + 1, MONTHS[m[1].toLowerCase()], Number(m[2]), hh, mm);
    return at;
  }
  const base = partsIn(tz, messageAt);
  for (let k = 0; k < 9; k++) {
    const day = new Date(Date.UTC(base.y, base.m - 1, base.d + k));
    const at = zonedToUtc(tz, day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hh, mm);
    if (at > messageAt) return at;
  }
  return null;
}

module.exports = { parseResetAt, offsetMinutes };
