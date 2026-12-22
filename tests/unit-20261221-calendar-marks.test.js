'use strict';
// 考勤日历标注（core/calendar-marks.js）：放假、调休以国务院两份通知为准，节气、农历节日以公开历表为准。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const A = require('../core/attendance-calc');
const M = require('../core/calendar-marks');
const DATA = require('../core/cn-calendar-data.json');
const names = k => (M.marksOf(k)?.labels || []).map(l => l.name);

test('常见日子标对：冬至按北京时间是 12-22，圣诞、元旦、春节、清明', () => {
  assert.deepEqual(names('2026-12-22'), ['冬至']);           // 交节 12-22 04:50（北京时间）
  assert.equal(M.marksOf('2026-12-21'), null);
  assert.deepEqual(names('2026-12-25'), ['圣诞节']);
  assert.deepEqual([names('2027-01-01'), M.marksOf('2027-01-01').mark], [['元旦'], '休']);
  assert.deepEqual([names('2027-02-05'), names('2027-02-06')], [['除夕'], ['春节']]);  // 系统自带农历会算成 02-06 / 02-07
  assert.deepEqual(names('2027-04-05'), ['清明']);
  assert.deepEqual(names('2026-05-10'), ['母亲节']);
  assert.deepEqual(names('2026-06-21'), ['父亲节', '夏至']);
});

test('2026、2027 年休与班逐日对上国务院通知', () => {
  const off = {}, work = [];
  for (const d = new Date(2026, 0, 1); d.getFullYear() < 2028; d.setDate(d.getDate() + 1)) {
    const k = A.dateKey(d), m = M.marksOf(k);
    if (m?.mark === '休') off[k.slice(0, 4)] = (off[k.slice(0, 4)] || 0) + 1;
    if (m?.mark === '班') work.push(k);
  }
  assert.deepEqual(off, { 2026: 3 + 9 + 3 + 5 + 3 + 3 + 7, 2027: 3 + 9 + 3 + 5 + 1 + 1 + 7 });
  assert.deepEqual(work, ['2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10', '2027-01-31', '2027-02-14', '2027-05-08', '2027-09-26', '2027-10-09']);
  assert.equal(M.marksOf('2027-02-13').off, '春节');
  assert.deepEqual([names('2027-02-14'), M.marksOf('2027-02-14').mark], [['情人节'], '班']);
});

test('没有公布放假安排的年份只标节日和节气，不标休；数据之外的年份不报错', () => {
  assert.deepEqual([names('2028-10-01'), M.marksOf('2028-10-01').mark], [['国庆节'], '']);
  assert.deepEqual(names('2060-12-25'), ['圣诞节']);
  assert.equal(M.lastMonth(), '2027-12');
});

test('数据完整：每年 24 个节气按先后排列，放假区间首尾有效', () => {
  for (const [y, s] of Object.entries(DATA.terms)) { const a = s.split(' '); assert.equal(a.length, 24, y); assert.deepEqual([...a].sort(), a, y); }
  for (const rows of Object.values(DATA.off)) for (const [a, b] of rows) assert.ok(a <= b);
});

test('公司月末周六要上班时，国家放假不盖掉「班」', () => {
  const C = require('../renderer/attendance-calendar-view');
  const cell = k => C.monthGrid(k.slice(0, 7), [], {}, '2026-12-21').flat().find(x => x.date === k);
  const mark = k => C.dayMark(cell(k), M.marksOf(k));
  assert.equal(M.marksOf('2026-09-26').off, '中秋节');
  assert.deepEqual(['2026-09-25', '2026-09-26', '2026-09-27', '2026-10-10', '2026-12-26', '2027-01-01', '2026-12-25'].map(mark), ['休', '班', '休', '班', '班', '休', '']);
  assert.equal(C.dayMark(cell('2026-09-26'), null), '班');
});

test('标注只管显示，不改变加班口径', () => {
  assert.equal(A.dayKind('2026-12-25', {}), 'workday');
  assert.equal(A.dayKind('2027-01-01', { holidays: { '2027-01-01': true } }), 'holiday');
});

test('设置：默认开，关掉后记住，保存别的设置不影响它', () => {
  const { CompanyAttendance } = require('../core/company-attendance/service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cal-marks-'));
  try {
    const s = new CompanyAttendance({ dataDir: dir });
    assert.equal(s.settings().calendarMarks, true);
    s.setSettings({ calendarMarks: false });
    s.setSettings({ autoDaily: true });
    assert.equal(new CompanyAttendance({ dataDir: dir }).settings().calendarMarks, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
