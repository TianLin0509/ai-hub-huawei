'use strict';
// #619（v5.6.158 黄区 ui158-1）：首开 PPT 页 Doctor 状态报英文原文「interrupted」。来源是 Doctor v2.0.7 hub_cli.py：
// SQLite 12 秒读预算用完 → INDEX_READ_FAILED，message 为 Python 异常原文。这里核对：英文原文换成人话（界面）、
// 日志/错误卡/一键反馈只用白名单结构化诊断（#624）、每次状态调用记一行日志、不自动重试。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawn } = require('node:child_process');
const { PptDoctor } = require('../core/company-assistant/ppt-doctor');
const { humanMessage, validateResult } = require('../core/company-assistant/ppt-doctor-protocol');

test('Doctor 失败原文：英文按错误码换成人话，带中文的原样保留', () => {
  const cases = [
    ['INDEX_READ_FAILED', 'interrupted', /状态读取被中断.*请重试/],
    ['INDEX_READ_FAILED', 'database is locked', /索引正被占用/],
    ['INDEX_READ_FAILED', 'disk I/O error', /读不了索引文件/],
    ['INDEX_READ_FAILED', 'no such column: x', /读取索引失败/],
    ['IO_ERROR', "[WinError 32] The process cannot access the file because it is being used by another process: 'C:\\x'", /读写本机文件失败/],
    ['INVALID_REQUEST', "'decision'", /没看懂 Hub 发来的请求/],
    ['INTERNAL_ERROR', 'RuntimeError', /内部出错.*一键反馈/],
    ['SOMETHING_NEW', 'boom', /没完成这次操作/],
  ];
  for (const [code, raw, re] of cases) { const text = humanMessage(code, raw); assert.match(text, re, `${code} ${raw}`); assert.doesNotMatch(text.replace(/PPT Doctor/g, ''), /[A-Za-z]{4,}/, '不夹英文原文'); }
  for (const [code, raw] of [['OCR_UNAVAILABLE', '内置识别组件准备失败：DLL load failed'], ['REQUEST_INTERRUPTED', 'Doctor 上次退出时任务尚未完成，请检查输出后重试'], ['QUERY_TIMEOUT', '素材查询超时，请减少查询组']]) {
    assert.equal(humanMessage(code, raw), raw);
  }
  assert.equal(humanMessage('X', ''), '');
});

test('v2.0.7 失败信封原样：错误码、可重试、耗时保留；diagnostic 只有白名单字段，没有原文', () => {
  const env = { apiVersion: 1, requestId: 'r1', action: 'status', doctorVersion: '2.0.7', elapsedMs: 12004 };
  assert.throws(() => validateResult({ ...env, ok: false, code: 'INDEX_READ_FAILED', error: { code: 'INDEX_READ_FAILED', message: 'interrupted' }, retryable: true }, 'r1', 'status', 3), e => {
    assert.equal(e.code, 'INDEX_READ_FAILED'); assert.match(e.message, /状态读取被中断/);
    assert.deepEqual(e.diagnostic, { code: 'INDEX_READ_FAILED', reason: 'interrupted', doctorVersion: '2.0.7' }); assert.ok(!('rawMessage' in e));
    assert.equal(e.retryable, true); assert.equal(e.doctorElapsedMs, 12004); assert.equal(e.exitCode, 3); return true;
  });
  assert.throws(() => validateResult({ ...env, ok: false, code: 'OCR_UNAVAILABLE', error: { code: 'OCR_UNAVAILABLE', message: '识别组件尚未安装' } }, 'r1', 'status', 3),
    e => e.message === '识别组件尚未安装' && JSON.stringify(e.diagnostic) === JSON.stringify({ code: 'OCR_UNAVAILABLE', doctorVersion: '2.0.7' }));
});

// #622/#624 反例：日志、状态 detail、错误卡标题和详情、一键反馈正文都不能出现路径和文件名（用户段一律虚构）
const RAWS = [
  ['IO_ERROR', String.raw`[Errno 13] Permission denied: 'D:\Confidential\Board-plan.pptx'`],
  ['IO_ERROR', String.raw`[Errno 2] No such file or directory: 'D:\机密 资料\董事会 计划.pptx'`],
  ['IO_ERROR', String.raw`PermissionError: [WinError 5] Access is denied: D:\Project X\Private Folder\deck.pptx`],
  ['IO_ERROR', String.raw`[WinError 32] The process cannot access the file because it is being used by another process: 'C:\Users\example-user\AppData\Local\Temp\x.db'`],
  ['IO_ERROR', String.raw`open failed at \\fileserver\team share\Private Folder\a.pptx`],
  ['IO_ERROR', 'cannot open /private'],
  ['INDEX_READ_FAILED', String.raw`sqlite3.OperationalError: unable to open database file D:\Private\index.db`],
  ['IO_ERROR', String.raw`D:\Private\index.db：文件被占用，请关闭文件后重试`],
  ['INTERNAL_ERROR', '缓存损坏。Board-plan.pptx 无法读取'],
];
const LEAKS = [/Confidential/i, /Board-plan/i, /董事会/, /机密/, /example-user/i, /fileserver/i, /Project X/i, /Private/i, /deck/i, /index\.db/i, /[A-Za-z]:\\/, /\\\\/, /\.pptx/i, /\/private/i];
const noLeak = (text, label) => { for (const l of LEAKS) assert.doesNotMatch(String(text), l, `${label}: ${text}`); };

test('白名单诊断：所有反例都只剩错误码、异常类名、errno/WinError、类别、版本；中文建议界面上保留', () => {
  const { diagnosticOf, diagnosticText, codeText } = require('../core/company-assistant/ppt-doctor-protocol');
  for (const [code, raw] of RAWS) {
    const d = diagnosticOf(code, raw, '2.0.7');
    assert.deepEqual(Object.keys(d).filter(k => !['code', 'kind', 'errno', 'winError', 'reason', 'doctorVersion'].includes(k)), [], raw);
    noLeak(JSON.stringify(d), raw); noLeak(diagnosticText(d, { exitCode: 3 }), raw); noLeak(codeText(d.code, d.reason), raw);
  }
  assert.deepEqual(diagnosticOf('IO_ERROR', RAWS[0][1]), { code: 'IO_ERROR', errno: 13 });
  assert.deepEqual(diagnosticOf('IO_ERROR', RAWS[2][1]), { code: 'IO_ERROR', kind: 'PermissionError', winError: 5 });
  assert.deepEqual(diagnosticOf('INDEX_READ_FAILED', RAWS[6][1]), { code: 'INDEX_READ_FAILED', kind: 'sqlite3.OperationalError', reason: 'unreadable' });
  assert.match(diagnosticText({ code: 'IO_ERROR', errno: 13, doctorVersion: '2.0.7' }, { exitCode: 3 }), /^IO_ERROR · errno 13 · PPT Doctor 2\.0\.7 · 退出码 3：PPT Doctor 读写本机文件失败/);
  // 界面（本机本人看）：Doctor 自己的中文原文照旧显示，中文建议不丢
  assert.equal(humanMessage('IO_ERROR', RAWS[7][1]), RAWS[7][1]);
  assert.equal(humanMessage('INTERNAL_ERROR', RAWS[8][1]), RAWS[8][1]);
  // 本人界面的中文判断不先删引号（#626 P2）：引号里的中文提示照原样；英文异常夹中文文件名也按原文显示（只在本机给本人看）
  assert.equal(humanMessage('IO_ERROR', "'文件被占用，请关闭后重试'"), "'文件被占用，请关闭后重试'");
  assert.equal(humanMessage('INDEX_READ_FAILED', '“缓存已损坏，请重新建立索引”'), '“缓存已损坏，请重新建立索引”');
  assert.equal(humanMessage('IO_ERROR', RAWS[1][1]), RAWS[1][1]);
});

test('异常类名只认已知表、输出常量（#626 P1）：前缀里的文件名和路径段不进 kind', () => {
  const { diagnosticOf, diagnosticText } = require('../core/company-assistant/ppt-doctor-protocol');
  const cases = [
    ['BoardPlan.pptx.PermissionError: [Errno 13] Permission denied', 'PermissionError'],
    ['D.Confidential.BoardPlan.pptx.PermissionError: denied', 'PermissionError'],
    ['PermissionError: [WinError 5] Access is denied', 'PermissionError'],
    ['FileNotFoundError: [Errno 2] No such file', 'FileNotFoundError'],
    ['sqlite3.OperationalError: database is locked', 'sqlite3.OperationalError'],
    ['Secret.Folder.sqlite3.DatabaseError: file is not a database', 'sqlite3.DatabaseError'],
    ['OSError', 'OSError'],
    ['BoardPlanError: x', undefined], ['Confidential.CustomException: y', undefined], ['OperationalError: z', undefined], ['PermissionErrorX: q', undefined],
  ];
  for (const [raw, kind] of cases) {
    const d = diagnosticOf('IO_ERROR', raw);
    assert.equal(d.kind, kind, raw);
    noLeak(JSON.stringify(d) + diagnosticText(d), raw);
    assert.doesNotMatch(JSON.stringify(d) + diagnosticText(d), /BoardPlan|Secret|Folder|CustomException/, raw);
  }
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ppt-doctor-human-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = { dir, settings: () => ({ ppt: { doctorExe: process.execPath } }) };
  const calls = [];
  const doctor = new PptDoctor(a, { dataDir: dir, pptDoctorTrustedExecutable: true, pptDoctorArgs: [path.join(__dirname, 'fixtures/ppt-doctor-fake.js')], pptDoctorSpawn: (exe, args, opts) => spawn(exe, args, opts) });
  t.after(() => doctor.close());
  const call = doctor.call.bind(doctor);
  return { doctor, dir, calls, inject(mode, extra = {}) { doctor.call = (action, request, options) => { calls.push(action); return call(action, { ...request, fixture: mode, ...extra }, options); }; } };
}
const logRows = dir => fs.readFileSync(path.join(dir, 'logs', 'company-assistant-ppt-doctor-status.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const feedbackOf = s => require('../renderer/hub-error-card').createHubAssist({}).feedbackText({ area: 'ppt-doctor', title: s.errorSafe || s.error, details: s.detail || s.errorSafe || s.error });

test('状态读取被 SQLite 中断：界面人话、detail 与日志只有白名单字段，不自动重试', async t => {
  const f = fixture(t); f.inject('sqlite-interrupted');
  const s = await f.doctor.status({ force: true });
  assert.equal(s.state, 'error'); assert.equal(s.code, 'INDEX_READ_FAILED');
  assert.match(s.error, /状态读取被中断/); assert.match(s.detail, /^INDEX_READ_FAILED · 类别 interrupted · PPT Doctor 9\.9\.fixture · 退出码 3：PPT Doctor 状态读取被中断/);
  assert.match(s.errorSafe, /状态读取被中断/);
  assert.deepEqual(f.calls, ['status'], '只调一次，不自动重试');
  const [row] = logRows(f.dir);
  assert.equal(row.ok, false); assert.equal(row.code, 'INDEX_READ_FAILED'); assert.equal(row.reason, 'interrupted'); assert.equal(row.doctorMs, 12004); assert.equal(row.exitCode, 3); assert.equal(row.retryable, true);
  assert.ok(!('raw' in row)); assert.ok(Number.isFinite(row.ms) && row.ms >= 0);
  // 用户点「重试」＝ ppt-status 强制重读：这次成功，日志再记一行
  f.inject('ok');
  const ok = await f.doctor.status({ force: true });
  assert.equal(ok.state, 'ready');
  const rows = logRows(f.dir); assert.equal(rows.length, 2); assert.equal(rows[1].ok, true); assert.equal(rows[1].doctorVersion, '9.9.fixture');
  assert.doesNotMatch(JSON.stringify(rows), /documents|paths|\.pptx/i, '日志里没有文稿路径和内容');
});

test('Doctor 真实进程回所有反例：detail / errorSafe / 日志 / 一键反馈正文都没有路径和文件名，界面中文原文保留', async t => {
  const f = fixture(t);
  for (const [rawCode, rawMessage] of RAWS) {
    f.inject('raw-error', { rawCode, rawMessage });
    const s = await f.doctor.status({ force: true });
    assert.equal(s.state, 'error');
    for (const [label, text] of [['detail', s.detail], ['errorSafe', s.errorSafe], ['feedback', feedbackOf(s)]]) noLeak(text, label);
    if (/[㐀-鿿]/.test(rawMessage.replace(/'[^']*'/g, ''))) assert.equal(s.error, rawMessage, '本机界面照旧显示 Doctor 的中文原文');
  }
  const rows = logRows(f.dir); assert.equal(rows.length, RAWS.length);
  noLeak(JSON.stringify(rows), 'log');
});

test('素材来源出错（errors[].source 是文件夹路径）：错误卡与反馈只写「有 N 个素材来源读取出错」', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ppt-lib-src-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { PptLibrary } = require('../core/company-assistant/ppt-library');
  const a = { dir, deps: { dataDir: dir }, settings: () => ({ ppt: {} }), now: () => Date.now(), changed() {} };
  const lib = new PptLibrary(a, { dataDir: dir, pptDoctor: { status: async () => ({ ok: true, available: true, doctorVersion: '2.0.7' }), close() {} } });
  lib.execute = async () => ({ indexed_files: 1, indexed_pages: 2, sources: [], warnings: [], errors: [
    { source: String.raw`D:\Project X\Private Folder`, message: '缓存损坏。Board-plan.pptx 无法读取' }, { source: String.raw`\\fileserver\team share`, message: 'database is locked' }] });
  const s = await lib.refresh({ force: true });
  assert.match(s.error, /Private Folder/, '界面本机本人看，照旧列出来源');
  assert.equal(s.errorSafe, '有 2 个素材来源读取出错');
  for (const [label, text] of [['detail', s.detail], ['errorSafe', s.errorSafe], ['feedback', feedbackOf(s)]]) noLeak(text, label);
});

test('状态日志 1 MiB 上限按「已有字节 + 待写这一行」判断，写完不超过上限（#622 P2）', async t => {
  const f = fixture(t); f.inject('sqlite-interrupted');
  const logs = path.join(f.dir, 'logs'), file = path.join(logs, 'company-assistant-ppt-doctor-status.log');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(1024 * 1024 - 10, 0x61));
  await f.doctor.status({ force: true });
  assert.equal(fs.statSync(file).size, 1024 * 1024 - 10, '这一行放不下就不写');
  fs.writeFileSync(file, Buffer.alloc(1000, 0x61));
  await f.doctor.status({ force: true });
  const size = fs.statSync(file).size; assert.ok(size > 1000 && size <= 1024 * 1024);
});
