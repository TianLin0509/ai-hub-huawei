'use strict';
// #2222（周末/节假日固定班次口径与工作日对齐）+ #2749（班次名中文/全角/分隔符/结构化第二休息段与旧 shift.json 晚饭段 17:30-18:00 补齐）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const A = require('../core/attendance-calc');
const X = require('../core/company-attendance/extras');
const { CompanyAttendance } = require('../core/company-attendance/service');

const card = (d, a, b = a) => ({ attendanceDate: d, earlyClockInTime: a, lateClockInTime: b, earlyClockTag: '智,S', lateClockTag: '智,S' });
const day = (days, d) => days.find((x) => x.date === d);

const FIXED = X.parseShift({ data: { shiftInformationDTO: {
  shiftCode: 'FIX', shiftName: 'China/Fix,Work:08:30-18:00,Rest:12:00-13:30', shiftDuration: 8,
  standardStartTime: '08:30', standardEndTime: '18:00', restStartTime: '12:00', restEndTime: '13:30', shiftType: '固定班次', shiftTypeCode: '0',
} } });

const FLXG = X.parseShift({ data: { shiftInformationDTO: {
  shiftCode: 'FLXG', shiftName: 'China/Flex,Work:08:00-17:30,Rest:12:30-14:00/17:30-18:00,Core:09:00-17:30,Card: 05:00-04:59', shiftDuration: 8,
  standardStartTime: '08:00', standardEndTime: '17:30', workCoreTimeStart: '09:00', workCoreTimeEnd: '17:30', restStartTime: '12:30', restEndTime: '14:00',
  shiftType: '弹性班次', shiftTypeCode: '1',
} } });

test('#2222.1 固定班次周末与节假日：早于班次开始不计；开启下班后加班时段后 18:00-19:00 与 21:00 后同样不计', () => {
  const onRules = A.calcRules(A.rulesFromShift(FIXED, { otWindow: true }));
  const offRules = A.calcRules(A.rulesFromShift(FIXED, { otWindow: false }));

  // 周六 08:10-22:00：开选项只算 08:30-12:00(210) + 13:30-18:00(270) + 19:00-21:00(120) = 600 分钟（10h）
  const satOn = day(A.buildDays([card('2026-12-12', '08:10', '22:00')], { rules: onRules }), '2026-12-12');
  assert.equal(satOn.kind, 'weekend');
  assert.equal(satOn.ot, 600, '周末 08:10-22:00 应为 600 分钟（扣早到 20m、18-19 60m、21 后 60m）');

  // 周六 08:10-18:40：开选项只算白天 8h（480 分钟）
  assert.equal(day(A.buildDays([card('2026-12-12', '08:10', '18:40')], { rules: onRules }), '2026-12-12').ot, 480);

  // 周六跨零点 08:10-次日 01:20：同样 21:00 截止 = 600 分钟
  assert.equal(day(A.buildDays([card('2026-12-12', '08:10', '01:20')], { rules: onRules }), '2026-12-12').ot, 600);

  // 周六 21:20-23:00（全在 21:00 后）：计 0
  assert.equal(day(A.buildDays([card('2026-12-12', '21:20', '23:00')], { rules: onRules }), '2026-12-12').ot, 0);

  // 法定节假日（工作日落在 holidays 中）同样生效
  const holOn = day(A.buildDays([card('2026-10-01', '08:10', '22:00')], { rules: onRules, holidays: { '2026-10-01': true } }), '2026-10-01');
  assert.equal(holOn.kind, 'holiday');
  assert.equal(holOn.ot, 600);

  // 关闭 otWindow 时的固定班次周末：早于 08:30 仍不计（08:10-18:00 = 480），18:00 后照常计
  const satOffEarly = day(A.buildDays([card('2026-12-12', '08:10', '18:00')], { rules: offRules }), '2026-12-12');
  assert.equal(satOffEarly.ot, 480, '固定班次周末早于 08:30 的 20 分钟不应计入');
  const satOffLate = day(A.buildDays([card('2026-12-12', '10:00', '22:00')], { rules: offRules }), '2026-12-12');
  assert.equal(satOffLate.ot, 630, '未开 otWindow 时下班后与 21:00 后保持原样');
});

test('#2222.2 非受影响口径保持不变：弹性班次与手动模式周末不受 workFrom/workTo 裁切', () => {
  const flexRules = A.calcRules(A.rulesFromShift(FLXG, { otWindow: true }));
  // 弹性班次 07:30-22:00：从 07:30 算起，仅扣 12:30-14:00(90) 与 17:30-18:00(30) = 870-120 = 750 分钟
  assert.equal(day(A.buildDays([card('2026-12-12', '07:30', '22:00')], { rules: flexRules }), '2026-12-12').ot, 750);

  // 手动标准口径 07:30-22:00：仅扣 12:30-13:30(60) 与 17:30-18:00(30) = 780 分钟
  const manualRules = A.calcRules(A.rulesFromWorkTime({}));
  assert.equal(day(A.buildDays([card('2026-12-12', '07:30', '22:00')], { rules: manualRules }), '2026-12-12').ot, 780);
});

test('#2749.1 restFromName 兼容中文标签/全角冒号/波浪号/逗号/顿号/多段标签，不误抓非休息段', () => {
  assert.deepEqual(X.restFromName('中国/弹性,工作:08:00-17:30,休息：12:30~14:00、17:30~18:00,核心:09:00-17:30'), [['12:30', '14:00'], ['17:30', '18:00']]);
  assert.deepEqual(X.restFromName('China/Flex,Work:08:00-17:30,Rest:12:30-14:00, 17:30-18:00,Core:09:00-17:30'), [['12:30', '14:00'], ['17:30', '18:00']]);
  assert.deepEqual(X.restFromName('标准班 午休12:30–13:30 晚饭：17:30—18:00'), [['12:30', '13:30'], ['17:30', '18:00']]);
  assert.deepEqual(X.restFromName('China/Flex,Work:08:00-17:30,Rest：12:30-14:00;17:30-18:00,Card:05:00-04:59'), [['12:30', '14:00'], ['17:30', '18:00']]);
  // 不含晚饭的固定班次不得凭空造出第二休息段，也不得抓到 Core/Work 时段
  assert.deepEqual(X.restFromName('China/Fix,Work:08:30-18:00,Rest:12:00-13:30,Core:09:00-17:30'), [['12:00', '13:30']]);
});

test('#2749.2 parseShift 支持结构化第二休息段，且服务读取旧 shift.json 时自动补齐漏解析的 17:30-18:00', t => {
  // 1) 结构化 secondRestStartTime / restTimeList 也能读出晚饭段
  const s1 = X.parseShift({ data: { shiftInformationDTO: {
    shiftCode: 'S1', shiftName: 'China/Flex,Work:08:00-17:30', shiftDuration: 8,
    standardStartTime: '08:00', standardEndTime: '17:30', restStartTime: '12:30', restEndTime: '14:00',
    secondRestStartTime: '17:30', secondRestEndTime: '18:00', shiftType: '弹性班次', shiftTypeCode: '1',
  } } });
  assert.deepEqual(s1.rests, [['12:30', '14:00'], ['17:30', '18:00']]);

  const s2 = X.parseShift({ data: { shiftInformationDTO: {
    shiftCode: 'S2', shiftName: 'China/Flex', shiftDuration: 8,
    standardStartTime: '08:00', standardEndTime: '17:30',
    restTimeList: [{ startTime: '12:30', endTime: '14:00' }, { startTime: '17:30', endTime: '18:00' }],
    shiftType: '弹性班次', shiftTypeCode: '1',
  } } });
  assert.deepEqual(s2.rests, [['12:30', '14:00'], ['17:30', '18:00']]);

  // 2) 旧版已落盘的 shift.json（rests 只有午休，name 里有中文/逗号写法的晚饭段）：无需重新同步即可自动扣除 17:30-18:00 的 30 分钟
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'att-2749-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'company-attendance');
  fs.mkdirSync(dir, { recursive: true });
  const staleShift = {
    code: 'FLX_CN', name: '中国/弹性,工作:08:00-17:30,休息：12:30~14:00、17:30~18:00',
    type: '弹性班次', flexible: true, duration: 8, start: '08:00', end: '17:30',
    coreStart: '09:00', coreEnd: '17:30', rests: [['12:30', '14:00']],
  };
  fs.writeFileSync(path.join(dir, 'shift.json'), JSON.stringify(staleShift));
  const svc = new CompanyAttendance({ dataDir: root, noTimer: true });
  const r = svc.rules();
  assert.deepEqual(r.breaks, [[750, 840], [1050, 1080]], '读取旧 shift.json 应自动补齐 17:30-18:00 晚饭段');
  const d = day(A.buildDays([card('2026-12-15', '08:00', '20:00')], { rules: A.calcRules(r) }), '2026-12-15');
  // 08:00-20:00 = 720m - 90m(午休) - 30m(晚饭) = 600m，净加班 120m（旧代码漏扣晚饭多算 30m -> 150m）
  assert.equal(d.worked, 600);
  assert.equal(d.net, 120);
  assert.deepEqual(svc.status().shift.rests, [['12:30', '14:00'], ['17:30', '18:00']]);
});
