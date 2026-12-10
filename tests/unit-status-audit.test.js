'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStatusAudit, verdict } = require('../core/status-audit.js');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');

test('verdict: open on both sides agrees; background-task running is expected', () => {
  assert.equal(verdict({ shown: 'running' }, 'unfinished'), null);
  assert.equal(verdict({ shown: 'waiting' }, 'unfinished'), null);
  assert.equal(verdict({ shown: 'completed' }, 'finished'), null);
  assert.equal(verdict({ shown: 'completed' }, 'unfinished'), 'missed-working');
  assert.equal(verdict({ shown: 'unknown' }, 'unfinished'), 'missed-working');
  assert.equal(verdict({ shown: 'running', source: 'claude-stop' }, 'finished'), 'false-working');
  assert.equal(verdict({ shown: 'running', source: 'claude-background-tasks' }, 'finished'), null);
  assert.equal(verdict({ shown: 'failed' }, 'unfinished'), null, '界面已标运行异常不算漏报');
});

test('a mismatch counts from its second consecutive scan and is sampled once', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-status-audit-'));
  let record = 'unfinished';
  let now = new Date(2026, 10, 10, 9, 0, 0).getTime();
  const audit = createStatusAudit({ dataDir, clock: () => now, classify: async () => ({ state: record, lastAt: now - 7000, reason: 'tool-pending' }) });
  const item = { id: 's1', kind: 'claude', title: 'MILP', transcriptPath: 'x.jsonl', shown: 'completed', source: 'claude-stop' };

  assert.deepEqual(await audit.scan([item]), { checks: 1, mismatches: 0, missedWorking: 0, falseWorking: 0 });
  assert.deepEqual(await audit.scan([item]), { checks: 1, mismatches: 1, missedWorking: 1, falseWorking: 0 });
  assert.equal((await audit.scan([item])).mismatches, 1);
  // 状态对上了，再不一致要重新连续两次。
  assert.equal((await audit.scan([{ ...item, shown: 'running' }])).mismatches, 0);
  assert.equal((await audit.scan([item])).mismatches, 0);
  // 不支持的会话类型、没有记录路径、记录读不出结论的都不计入核对。
  record = 'unknown';
  assert.equal((await audit.scan([item, { id: 'p', kind: 'powershell', transcriptPath: 'y' }, { id: 'n', kind: 'claude' }])).checks, 0);

  const summary = JSON.parse(fs.readFileSync(audit.summaryFile, 'utf8'));
  assert.deepEqual(summary.days['2026-11-10'], { checks: 5, mismatches: 2, missedWorking: 2, falseWorking: 0 });
  const samples = fs.readFileSync(audit.logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(samples.length, 1);
  assert.equal(samples[0].mismatch, 'missed-working');
  assert.equal(samples[0].quietSeconds, 7);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('the summary keeps the latest 30 days', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-status-audit-'));
  let now = new Date(2026, 0, 1, 12).getTime();
  const audit = createStatusAudit({ dataDir, clock: () => now, classify: async () => ({ state: 'finished', lastAt: now }) });
  for (let day = 0; day < 35; day += 1) {
    await audit.scan([{ id: 's', kind: 'codex', transcriptPath: 'r.jsonl', shown: 'completed' }]);
    now += 24 * 60 * 60 * 1000;
  }
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(audit.summaryFile, 'utf8')).days).length, 30);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('renderer reports the displayed truth every minute; main only records', () => {
  const renderer = read('renderer/renderer.js');
  const fn = renderer.slice(renderer.indexOf('async function auditSessionStatus('), renderer.indexOf('// Even fully idle sessions age'));
  assert.match(fn, /shown: truth\.state, source: truth\.source/);
  assert.match(fn, /visibleInterval\(auditSessionStatus, 60 \* 1000/);
  assert.match(fn, /lowOverheadStore\.isEnabled\(\)/, '低开销模式下不对账');
  assert.match(read('main.js'), /ipcMain\.handle\('session:status-audit'/);
});

test('CodeAgent 会话没有绑定记录路径时按原生会话 id 找到记录再核对', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-status-audit-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-status-audit-cwd-'));
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-status-audit-cfg-'));
  const proj = path.join(cfg, 'projects', require('../core/codeagent-transcript-dirs').projectSlugOf(cwd));
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'ca-1.jsonl'), JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { content: '跑测试' } }) + '\n');
  const audit = createStatusAudit({ dataDir });
  const item = { id: 'c', kind: 'codeagent', ccSessionId: 'ca-1', cwd, codeagentConfigDir: cfg, shown: 'completed', source: 'pty-hook' };
  assert.equal((await audit.scan([item])).checks, 1);
  assert.equal((await audit.scan([item])).missedWorking, 1);
  assert.equal((await audit.scan([{ ...item, ccSessionId: 'none' }])).checks, 0, '找不到记录不计入');
  fs.rmSync(dataDir, { recursive: true, force: true });
});
