'use strict';
// 顺序开关独立窗口，保留每组原始日志，只向调用方输出结果摘要。失败仍继续验证其余入口。
const fs = require('node:fs');
const p = require('node:path');
const { spawnSync } = require('node:child_process');
const root = p.resolve(process.argv[2] || 'artifacts/20261230-robot-suite');
const cases = [
  ['robot-ui', 'e2e-company-welink-bot-cdp.js', '--robot-ui'],
  ['robot-approval', 'e2e-company-welink-bot-cdp.js', '--robot'],
  ['assistant', 'e2e-company-welink-bot-cdp.js'],
  ['avatar-layout', 'e2e-20261229-avatar-robot-cdp.js'],
  ['personal-upgrade', 'e2e-20261225-avatar-s3-user-journey-cdp.js'],
  ['fallback', 'e2e-company-phone-bot-fallback-cdp.js'],
];
const options = process.argv.slice(3);
const units = options.filter(f => /^tests\/unit-[\w.-]+\.test\.js$/.test(f));
const requested = options.filter(name => !units.includes(name));
if (requested.some(name => !cases.some(c => c[0] === name))) throw Error('指定的界面用例不存在');
if (units.length) {
  fs.mkdirSync(root, { recursive: true });
  const r = spawnSync(process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=spec', ...units],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 12 * 1024 * 1024, env: { ...process.env, NO_COLOR: '1' } });
  const log = (r.stdout || '') + (r.stderr || '');
  fs.writeFileSync(p.join(root, 'units.log'), log);
  const fields = Object.fromEntries([...log.matchAll(/(?:^|\n)ℹ (tests|pass|fail|skipped|cancelled) (\d+)/g)].map(m => [m[1], Number(m[2])]));
  const passed = r.status === 0 && fields.tests > 0 && fields.tests === fields.pass;
  console.log('VERIFY ' + JSON.stringify({ name: 'units', count: units.length, rc: r.status, passed, ...fields,
    failures: log.split('\n').filter(s => /^✖ /.test(s)).map(s => s.slice(0, 155)).slice(0, 8) }));
  if (!passed) process.exitCode = 1;
}
for (const [name, file, ...args] of cases) {
  if (requested.length && !requested.includes(name)) continue;
  const now = Date.now();
  const dir = p.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const r = spawnSync(process.execPath, [p.join(__dirname, file), dir, ...args], {
    windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, HUB_E2E_SHOW_WINDOWS: '0' },
  });
  fs.writeFileSync(p.join(dir, 'windows.log'), (r.stdout || '') + (r.stderr || ''));
  let report;
  for (const line of (r.stdout || '').split('\n').reverse()) {
    if (!line.startsWith('{')) continue;
    try {
      const row = JSON.parse(line);
      if (typeof row?.passed === 'boolean') { report = row; break; }
    } catch { /* 普通日志 */ }
  }
  const passed = r.status === 0 && report?.passed === true;
  const failed = Array.isArray(report?.checks) && report.checks.find(c => c?.ok === false || String(c).startsWith('FAIL '));
  const error = passed ? '' : String(report?.error || failed?.name || failed || r.error || r.stderr || '缺少结果').slice(0, 450);
  console.log('VERIFY ' + JSON.stringify({ name, elapsedMs: Date.now() - now, rc: r.status, passed, checks: report?.checks?.length,
    steps: report?.steps?.length, shots: report?.shots?.length, error }));
  if (!passed) process.exitCode = 1;
}
