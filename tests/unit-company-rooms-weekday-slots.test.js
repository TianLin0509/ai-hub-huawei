'use strict';
// 会议室按星期分别设时段（2026-12-11 用户群反馈「周二和周四想要不一样的时间段」）：
// 旧配置（统一时段）兼容、按星期取时段、未单独设的星期沿用统一时段、保存前只留真正不同的那几天。
const test = require('node:test');
const assert = require('node:assert/strict');
const { slotOf, cleanDaySlots, planSpanText, slotProblem, planSummary, daySlotsFollow } = require('../renderer/company-rooms-page');
const { RULES } = require('../core/company-assistant/rooms');

const base = { 开始时间: '14:00', 时长小时: 2, 时长分钟: 0, 抢订日: [1, 2, 3, 4, 5] };

test('旧配置没有分日时段：每天都用统一时段，保存时得到空对象', () => {
  for (const d of [1, 2, 7]) assert.deepEqual(slotOf(base, d), { 开始时间: '14:00', 时长小时: 2, 时长分钟: 0 });
  assert.deepEqual(cleanDaySlots(base), {});
  assert.equal(planSpanText(base), '14:00–16:00');
});

test('按星期取时段：周二、周四单独设，其他天沿用统一时段', () => {
  const rules = { ...base, 分日时段: { 2: { 开始时间: '14:00', 时长小时: 1, 时长分钟: 0 }, 4: { 开始时间: '10:00', 时长小时: 1, 时长分钟: 30 } } };
  assert.equal(slotOf(rules, 2).时长小时, 1);
  assert.equal(slotOf(rules, '4').开始时间, '10:00');
  assert.deepEqual(slotOf(rules, 3), { 开始时间: '14:00', 时长小时: 2, 时长分钟: 0 });
  assert.equal(planSpanText(rules), '周二 14:00–15:00、周四 10:00–11:30，其他天 14:00–16:00');
  assert.match(planSummary({ days: rules.抢订日, span: planSpanText(rules), rooms: ['A'], advanceDays: 7, openTime: '12:00:00' }), /周二 14:00–15:00、周四 10:00–11:30，其他天 14:00–16:00 的会议室/);
});

test('保存前整理：没勾选的星期、与统一时段相同的星期、缺字段的条目都不保存', () => {
  const rules = { ...base, 抢订日: [2, 4], 分日时段: {
    2: { 开始时间: '14:00', 时长小时: '2', 时长分钟: '0' }, // 与统一时段相同（界面里的字符串也算相同）
    4: { 开始时间: '09:30', 时长小时: '1', 时长分钟: '30' },
    6: { 开始时间: '09:00', 时长小时: 1, 时长分钟: 0 }, // 周六没勾
    5: { 开始时间: '09:00' } } };
  assert.deepEqual(cleanDaySlots(rules), { 4: { 开始时间: '09:30', 时长小时: 1, 时长分钟: 30 } });
  assert.equal(planSpanText(rules), '周四 09:30–11:00，其他天 14:00–16:00');
  // 每个勾选的星期都单独设了：不再写「其他天」
  assert.equal(planSpanText({ ...rules, 抢订日: [4] }), '周四 09:30–11:00');
});

test('单独设的时段守与统一时段相同的约束：半点起、30 分钟至 12 小时、不跨天', () => {
  assert.equal(slotProblem({ 开始时间: '10:00', 时长小时: 1, 时长分钟: 0 }), '');
  assert.match(slotProblem({ 开始时间: '10:15', 时长小时: 1, 时长分钟: 0 }), /整点或半点/);
  assert.match(slotProblem({ 开始时间: '10:00', 时长小时: 0, 时长分钟: 0 }), /30 分钟至 12 小时/);
  assert.match(slotProblem({ 开始时间: '22:00', 时长小时: 3, 时长分钟: 0 }), /不能跨天/);
});

test('Hub 放行「分日时段」这一项设置，补抢快照也把它算进规则', () => {
  assert.ok(RULES.includes('分日时段'));
  const src = require('node:fs').readFileSync(require.resolve('../core/company-assistant/room-w3-retry.js'), 'utf8');
  assert.match(src, /RULE_KEYS = \[[^\]]*'分日时段'/);
  // 组件侧 jobs.W3_RETRY_RULES 必须同步，否则补抢会因规则签名不一致被拒
  const jobs = require('node:fs').readFileSync(require.resolve('../core/company-assistant/room-component/jobs.py'), 'utf8');
  assert.match(jobs, /W3_RETRY_RULES = \([^)]*"分日时段"/);
});

// 复审 P1-2：统一时段改成与周四分日时段相同后保存，周四条目要一起重存（整理后为空），不能在组件配置里残留、下次改统一时段时复活。
test('改统一时段与某天分日时段重合：分日时段也进保存，整理后去掉那天', () => {
  const saved = { ...base, 抢订日: [2, 4], 分日时段: { 4: { 开始时间: '10:00', 时长小时: 1, 时长分钟: 0 } } };
  for (const f of ['开始时间', '时长小时', '时长分钟', '抢订日']) assert.equal(daySlotsFollow(f, saved), true, f);
  assert.equal(daySlotsFollow('主题', saved), false);
  assert.equal(daySlotsFollow('开始时间', base), false, '旧配置没有分日时段时不多发这一项');
  const edited = { ...saved, 开始时间: '10:00', 时长小时: 1 };
  assert.deepEqual(cleanDaySlots(edited), {});
  const src = require('node:fs').readFileSync(require.resolve('../renderer/company-rooms-page.js'), 'utf8');
  assert.match(src, /if \(daySlotsFollow\(e\.dataset\.crField, draft\)\) changed\.add\('分日时段'\);/);
});
