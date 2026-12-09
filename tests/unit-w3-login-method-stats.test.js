'use strict';
// w3 登录方式统计（只存本机）与首次准备页 w3 免密一行（2026-12-08）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const M = require('../core/w3-login/method-stats');
const { w3Row, layout, ST } = require('../core/first-run-prep');

test('分类：xGate 自动 / 手动输入 / 不记', () => {
  assert.strictEqual(M.kindOf({ outcome: 'ok', xgateOk: true }), 'xgate');
  assert.strictEqual(M.kindOf({ outcome: 'ok', xgateOk: true, manualInput: true }), 'manual');
  assert.strictEqual(M.kindOf({ outcome: 'ok' }), '');
  assert.strictEqual(M.kindOf({ outcome: 'need-login', manualInput: true }), '');
});

test('按天累加、只留 30 天、反馈一行只有两类次数', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3stats-'));
  try {
    const day = 86400000, t0 = Date.parse('2026-11-01T10:00:00');
    M.bump(dir, 'manual', { now: t0 });
    M.bump(dir, 'xgate', { now: t0 + 35 * day });
    M.bump(dir, 'xgate', { now: t0 + 35 * day + 1000 });
    M.bump(dir, 'manual', { now: t0 + 36 * day });
    assert.strictEqual(M.bump(dir, 'other', { now: t0 }), false);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'w3-login', M.FILE), 'utf8'));
    assert.deepStrictEqual(Object.keys(saved.days).sort(), ['2026-12-06', '2026-12-07'], '超过 30 天的那天已删');
    assert.deepStrictEqual(M.summary(dir, { now: t0 + 36 * day }), { xgate: 2, manual: 1, browser: 0, days: 2 });
    assert.strictEqual(M.feedbackSummary({ dataDir: dir, now: t0 + 36 * day }), '近 30 天 xGate 自动登上 2 次，手动输入 1 次');
    assert.strictEqual(M.feedbackSummary({ dataDir: path.join(dir, 'none') }), '');
    const out = require('../core/hub-feedback-slim').slimFeedback({ info: { productName: 'AI Hub', version: '9.9.9' }, description: 'w3 老要输密码', logsDir: path.join(dir, 'logs'), dataDir: dir, now: t0 + 36 * day });
    assert.match(out.text, /## 当时的状态[\s\S]*- w3 登录方式：近 30 天 xGate 自动登上 2 次，手动输入 1 次/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('首次准备页：公司版有 w3 免密一行；没开免密给推广和步骤（提醒级，不算问题）', () => {
  assert.ok(layout({ isCompany: true }).flatMap(g => g.rows).some(r => r.id === 'w3'));
  assert.ok(!layout({ isCompany: false }).flatMap(g => g.rows).some(r => r.id === 'w3'));
  assert.strictEqual(w3Row(null).status, ST.off);
  assert.strictEqual(w3Row({ xgate: 'on', port: 'running' }).status, ST.ok);
  assert.strictEqual(w3Row({ xgate: 'unknown', port: 'running' }).status, ST.ok);
  for (const r of [{ xgate: 'off', port: 'running' }, { xgate: 'unknown', port: 'absent' }, { xgate: 'no-xgate', port: 'absent' }]) {
    const row = w3Row(r);
    assert.strictEqual(row.status, ST.warn);
    assert.match(row.detail, /^开启 xGate 免密：以后不用再输密码，Hub 自动保持登录。/);
    assert.match(row.detail, /安全服务 → W3 免密登录/);
  }
  assert.match(w3Row({ xgate: 'off', port: 'running' }).detail, /没打开 W3 免密登录/);
  // 审查 m6 P1-4 / P2-3：先看实时端口；探不出来又没结论不下判断；xGate 在运行但未确认时也带步骤
  assert.match(w3Row({ xgate: 'off', port: 'absent' }).detail, /没检测到 xGate 在运行/);
  assert.strictEqual(w3Row({ xgate: 'unknown', port: 'unknown' }).status, ST.off);
  assert.match(w3Row({ xgate: 'unknown', port: 'running' }).detail, /安全服务 → W3 免密登录/);
});

test('首次准备页：w3 免密的提醒不算「准备未完成」，不触发首页提醒（审查 m6 P1-4）', () => {
  const { pendingCount } = require('../core/first-run-prep');
  assert.strictEqual(pendingCount({ at: 1, rows: { w3: { status: 'warn' }, disk: { status: 'ok' } }, problems: [] }), 0);
  assert.strictEqual(pendingCount({ at: 1, rows: { w3: { status: 'warn' }, clock: { status: 'warn' } }, problems: [] }), 1);
});

test('统计文件损坏或混入别的字段：只认日期键和两类正整数（审查 m6 P2-2）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3stats-'));
  try {
    fs.mkdirSync(path.join(dir, 'w3-login'), { recursive: true });
    const now = Date.parse('2026-12-08T10:00:00');
    fs.writeFileSync(path.join(dir, 'w3-login', M.FILE), JSON.stringify({ days: { foo: { xgate: 9 }, '2026-12-07': { xgate: 2, manual: -1, extra: 5 }, '2026-12-06': 'x' } }));
    assert.deepStrictEqual(M.summary(dir, { now }), { xgate: 2, manual: 0, browser: 0, days: 1 });
    M.bump(dir, 'manual', { now });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'w3-login', M.FILE), 'utf8')).days, { '2026-12-07': { xgate: 2 }, '2026-12-08': { manual: 1 } });
    fs.writeFileSync(path.join(dir, 'w3-login', M.FILE), '{坏的');
    assert.deepStrictEqual(M.summary(dir, { now }), { xgate: 0, manual: 0, browser: 0, days: 0 });
    assert.deepStrictEqual(M.summary('', { now }), { xgate: 0, manual: 0, browser: 0, days: 0 });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('默认浏览器回传计入 browser 类，反馈行里多一段（2026-12-09）', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const M = require('../core/w3-login/method-stats');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3ms-'));
  try {
    const now = Date.UTC(2026, 11, 9, 4);
    assert.ok(M.bump(dir, 'browser', { now }));
    assert.deepStrictEqual(M.summary(dir, { now }), { xgate: 0, manual: 0, browser: 1, days: 1 });
    assert.match(M.feedbackSummary({ dataDir: dir, now }), /日常浏览器登录 1 次/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
