'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { weekKey, shiftWeek, parseBrief, composeWeekly, createNotebook } = require('../renderer/teammates-weekly');

const week = '2026-12-07';
const next = '2026-12-14';
function memoryStore() {
  const entries = new Map();
  return {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key),
    entries,
  };
}

test('周一到周日使用本机日历日，跨年与闰年均支持往返', () => {
  const late = new Date(2026, 11, 13, 23, 59);
  const before = late.getTime();
  assert.equal(weekKey(late), week);
  assert.equal(late.getTime(), before);
  assert.equal(weekKey(new Date(2026, 11, 14, 0, 1)), next);
  assert.equal(weekKey('2027-01-01'), '2026-12-28');
  assert.equal(weekKey('2024-02-29'), '2024-02-26');
  assert.equal(shiftWeek('2026-12-28', 1), '2027-01-04');
  assert.equal(shiftWeek(next, -1), week);
  assert.throws(() => shiftWeek('2026-12-13', 0), /周一/);
  assert.throws(() => shiftWeek(week, 0.5), /整数/);
  assert.throws(() => weekKey('2026-02-29'), /日期/);
});

test('无标题回复保留行文、段落和列表，缺少内容不补写', () => {
  assert.deepEqual(parseBrief('梳理了风险\r\n\r\n- 计划内的两组用例都已通过。\r\n  明天继续。'),
    { progress: '梳理了风险\n\n- 计划内的两组用例都已通过。\n  明天继续。', plan: '', blocker: '' });
  assert.deepEqual(parseBrief(null), { progress: '', plan: '', blocker: '' });
});

test('识别分行标题、中文冒号、Markdown 加粗和编号，重复进展不丢', () => {
  assert.deepEqual(parseBrief('### 本周进展\n- 完成建模\n- 补了测试\n**下周计划：** 跟进联调\n【需要协助】等样本\n1. 进展: 交付样例'),
    { progress: '- 完成建模\n- 补了测试\n交付样例', plan: '跟进联调', blocker: '等样本' });
  assert.deepEqual(parseBrief('一、本周工作进展：回归通过\n二、下一步计划\n- 试用\n三、卡点：无'),
    { progress: '回归通过', plan: '- 试用', blocker: '无' });
  assert.deepEqual(parseBrief('**本周进展**：整理记录\n**下周计划**：准备评审'),
    { progress: '整理记录', plan: '准备评审', blocker: '' });
});

test('导出按成员对照上周计划，草稿与本人填写不混淆，协助项非必填', () => {
  const text = composeWeekly(week, [
    { name: '队友甲', source: 'self', progress: '完成实验', lastPlan: '跑三轮对照' },
    { name: '队友乙', source: 'agent', progress: '第一轮\n第二轮', plan: '补样本', blocker: '需要设备' },
    { name: '队友丙', source: 'edited', plan: '完善方案' },
    { name: '队友丁', source: 'empty', lastPlan: '资料收集', progress: '不应沿用的进展', plan: '不应沿用的计划' },
  ]);
  assert.match(text, /2026-12-07 至 2026-12-13/);
  assert.match(text, /队友甲（本人填写）\n上周计划\n跑三轮对照\n本周进展\n完成实验\n下周计划\n未填写/);
  assert.match(text, /队友乙（分身草稿，未经本人确认）\n本周进展\n第一轮\n第二轮\n下周计划\n补样本\n需要协助\n需要设备/);
  assert.match(text, /队友丙（我整理的草稿，未经本人确认）/);
  assert.match(text, /队友丁（未回复）\n上周计划\n资料收集$/);
  assert.doesNotMatch(text, /不应沿用/);
  assert.equal(text.match(/需要协助/g).length, 1);
  assert.doesNotMatch(composeWeekly(week, [{ name: '来源未知', progress: '已完成' }]), /本人填写/);
});

test('本机草稿按所有者、成员、周隔离，刷新保留，删除只影响指定记录', () => {
  const store = memoryStore();
  const first = createNotebook(store, 'a/b');
  const other = createNotebook(store, 'a');
  assert.equal(first.read(week, 'c'), null);
  const saved = first.save(week, 'c', { source: 'agent', progress: '进展\n', plan: '下一步', updatedAt: 51, replyId: 'q1', unused: '丢弃' });
  assert.deepEqual(saved, { source: 'agent', progress: '进展\n', plan: '下一步', blocker: '', replyId: 'q1', updatedAt: 51 });
  assert.equal(other.read(week, 'b/c'), null);
  assert.equal(other.read(week, 'c'), null);
  assert.equal(first.read(week, 'd'), null);
  assert.equal(first.read(next, 'c'), null);
  const second = createNotebook(store, 'a/b');
  assert.deepEqual(second.read(week, 'c'), saved);
  const mine = second.save(next, 'c', { source: 'self', progress: '自己填写' });
  assert.ok(mine.updatedAt > 0);
  other.save(week, 'c', { source: 'edited', plan: '已整理' });
  second.remove(week, 'c');
  assert.equal(first.read(week, 'c'), null);
  assert.deepEqual(first.read(next, 'c'), mine);
  assert.equal(other.read(week, 'c').plan, '已整理');
  assert.equal(store.entries.size, 2);
});

test('缺少身份、异常记录、不可写存储明确报错，不冒充保存成功或空草稿', () => {
  const store = memoryStore();
  assert.throws(() => createNotebook(store, ''), /成员/);
  const book = createNotebook(store, 0);
  assert.throws(() => book.read(week, null), /成员/);
  assert.throws(() => book.save(week, 'b', { source: 'unknown' }), /来源/);
  book.save(week, 'b', { source: 'self' });
  const key = store.entries.keys().next().value;
  store.entries.set(key, '{');
  assert.throws(() => book.read(week, 'b'), SyntaxError);
  assert.equal(store.getItem(key), '{');
  store.setItem = () => { throw new Error('空间不足'); };
  store.removeItem = () => { throw new Error('只读'); };
  assert.throws(() => book.save(week, 'b', { source: 'edited' }), /空间不足/);
  assert.throws(() => book.remove(week, 'b'), /只读/);
});
