'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { periodDays, readUsage, totals, numberLabel, dailyTotals, isBlocker } = require('../renderer/teammates-metrics');

test('周一与跨年按本地日期统计，不计未来日期', () => {
  const date = new Date(2027, 0, 1, 0, 1);
  assert.deepEqual(periodDays('day', date), ['2027-01-01']);
  assert.deepEqual(periodDays('week', date), ['2026-12-28','2026-12-29','2026-12-30','2026-12-31','2027-01-01']);
  assert.deepEqual(periodDays('month', date), ['2027-01-01']);
  assert.equal(periodDays('month', new Date(2028,1,29)).length, 29);
});
test('零用量、未同步和部分记录不能互相替代', () => {
  const dates = ['2026-12-07','2026-12-08'];
  const rows = [{ state:'off' },{days:{'2026-12-07':0}},{days:{'2026-12-07':100,'2026-12-08':200}},{days:{'2026-12-07':-1}}]
    .map(record => ({ usage:readUsage(record, dates) }));
  assert.deepEqual(rows.map(x=>x.usage.total), [null,0,300,null]);
  assert.deepEqual(totals(rows), {total:300,count:2,partial:true});
  assert.deepEqual(dailyTotals(rows, dates).map(d=>[d.value,d.count]), [[100,2],[200,1]]);
  assert.equal(totals([rows[0]]).total,null);
  assert.equal(numberLabel(0),'0');
  assert.equal(numberLabel(null),'—');
  assert.equal(numberLabel(100000000),'1 亿');
});
test('无协助事项不算待协调', () => {
  for (const value of ['暂无','无。','没有','—','无需协助','']) assert.equal(isBlocker(value),false);
  assert.equal(isBlocker('请确认本周评审范围。'),true);
});
