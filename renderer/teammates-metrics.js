'use strict';
const { weekKey } = require('./teammates-weekly');
const pad = n => String(n).padStart(2, '0');
const dateKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const asDate = k => new Date(k + 'T12:00:00');
function addDay(k, n) {
  const d = asDate(k);
  d.setDate(d.getDate() + n);
  return dateKey(d);
}
function periodDays(period, date = new Date()) {
  const end = dateKey(date);
  const start = period === 'month' ? end.slice(0, 8) + '01' : period === 'day' ? end : weekKey(date);
  const dates = [];
  for (let k = start; k <= end; k = addDay(k, 1)) dates.push(k);
  return dates;
}
function numberLabel(value) {
  if (value == null) return '—';
  if (value < 10000) return value.toLocaleString('zh-CN');
  const unit = value >= 1e8 ? 1e8 : 1e4;
  return Number((value / unit).toFixed(value / unit < 100 ? 2 : 1)) + (unit === 1e8 ? ' 亿' : ' 万');
}
const states = { old: '对方版本较早', removed: '已移除', pending: '待同步', clock: '请核对双方时间', off: '未共享', empty: '暂无记录', running: '统计中', error: '统计失败' };
function readUsage(record, dates) {
  const days = record?.days || {};
  const values = dates.map(d => Number.isSafeInteger(days[d]) && days[d] >= 0 ? days[d] : null);
  const known = values.filter(x => x != null);
  const total = known.length ? known.reduce((a,b) => a + b, 0) : null;
  const partial = !!record?.partial || known.length < dates.length;
  const label = total == null ? states[record?.state] || '暂无记录' : partial ? '部分日期' : '已统计';
  return { values, total, partial, known: known.length, label, syncedAt: record?.syncedAt || 0 };
}
function totals(rows) {
  const counted = rows.filter(x => x.usage.total != null);
  const total = counted.length ? counted.reduce((sum,x) => sum + x.usage.total, 0) : null;
  return { total, count: counted.length, partial: counted.some(x => x.usage.partial) || counted.length < rows.length };
}
function dailyTotals(rows, dates) {
  return dates.map((day,i) => {
    const values = rows.map(row => row.usage.values[i]).filter(n => n != null);
    return { day, count: values.length, value: values.length ? values.reduce((a,b) => a + b, 0) : null };
  });
}
function isBlocker(text) {
  const value = String(text || '').trim();
  return !!value && !/^(?:[—–-]+|无|暂无|没有|无卡点|无阻塞|无阻碍|无需|无须|无需求|暂无卡点|暂无阻塞|暂?无需协助|不需要协助|暂时没有|不涉及|无需要协助的事项|N\/A)[。.!！\s]*$/i.test(value);
}
module.exports = { week: weekKey, dateKey, pad, addDay, asDate, periodDays, numberLabel, readUsage, totals, dailyTotals, isBlocker };
