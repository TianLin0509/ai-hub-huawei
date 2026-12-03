'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { appendRotating, readRotatedTail, pruneStaleLifecycleFiles } = require('../core/log-rotate.js');

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  OK ${name}`); } catch (error) { failed += 1; console.error(`  FAIL ${name}\n${error.stack}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'log-rotate-'));

test('超过上限改名为 .1 并写新文件，最多保留一份旧的', () => {
  const file = path.join(tmp, 'a', 'x.jsonl');
  for (let i = 0; i < 30; i += 1) appendRotating(file, JSON.stringify({ i }) + '\n', { maxBytes: 100 });
  assert(fs.existsSync(`${file}.1`));
  assert(fs.statSync(file).size < 100 + 20);
  assert(!fs.existsSync(`${file}.2`));
  const all = [fs.readFileSync(`${file}.1`, 'utf8'), fs.readFileSync(file, 'utf8')].join('');
  assert(all.trim().endsWith('{"i":29}'));
});

test('读尾部时当前文件不够，从 .1 补齐且按时间顺序', () => {
  const file = path.join(tmp, 'b.jsonl');
  fs.writeFileSync(`${file}.1`, '{"i":1}\n{"i":2}\n');
  fs.writeFileSync(file, '{"i":3}\n');
  const rows = readRotatedTail(file, 1024).trim().split('\n').map((l) => JSON.parse(l).i);
  assert.deepStrictEqual(rows, [1, 2, 3]);
  // 预算只够当前文件时不读 .1；截断时丢掉半行
  assert.deepStrictEqual(readRotatedTail(file, 8).trim(), '{"i":3}');
  assert.strictEqual(readRotatedTail(path.join(tmp, 'none.jsonl'), 100), '');
});

test('只淘汰心跳过期且 PID 已不在的生命周期文件，自己和活着的不动', () => {
  const dir = path.join(tmp, 'diag');
  fs.mkdirSync(dir);
  const old = Date.now() - 20 * 86400000;
  for (const pid of [11, 22, 33, 44]) {
    fs.writeFileSync(path.join(dir, `process-lifecycle-${pid}.jsonl`), 'x');
    const hb = path.join(dir, `process-lifecycle-${pid}.heartbeat.json`);
    fs.writeFileSync(hb, '{}');
    if (pid !== 44) fs.utimesSync(hb, old / 1000, old / 1000);
  }
  fs.writeFileSync(path.join(dir, 'session-manifest-11.json'), '{}');
  const result = pruneStaleLifecycleFiles(dir, { isAlive: (pid) => pid === 22, selfPid: 33 });
  assert.strictEqual(result.removed, 2);
  const left = fs.readdirSync(dir).sort();
  assert(!left.includes('process-lifecycle-11.jsonl') && !left.includes('process-lifecycle-11.heartbeat.json'));
  for (const pid of [22, 33, 44]) assert(left.includes(`process-lifecycle-${pid}.heartbeat.json`));
  assert(left.includes('session-manifest-11.json'), '会话清单归别的模块管，不动');
});

test('只追加的诊断日志都接上了轮转（新加的日志点漏接会在这里报出来）', () => {
  const root = path.join(__dirname, '..');
  const sites = {
    'core/channel/handoff-controller.js': 'appendRotating(this.diagFile',
    'core/channel/adapters/claude.js': "appendRotating(file, JSON.stringify({ at: new Date(started)",
    'core/claude-account-runtime.js': 'appendRotating(log, JSON.stringify(entry)',
    'core/managed-launch-audit.js': 'appendRotating(auditPath',
    'core/completion-notifier.js': 'appendRotatingAsync(logPath',
    'core/codeagent-prefix-branch.js': "appendRotating(path.join(dir, 'codeagent-prefix-fork.log')",
    'main/ipc/codeagent-prefix-fork-handlers.js': "appendRotating(path.join(dataDir, 'diagnostics/codeagent-prefix-fork.jsonl')",
    'main/hub-feedback-service.js': "appendRotating(path.join(logsDir, 'hub-feedback.log')",
    'core/voice-engine.js': 'appendRotating(file, JSON.stringify({ at: new Date().toISOString(), ...entry, sec',
    'core/account-center.js': "appendRotating(path.join(this.root,'events.jsonl')",
    'core/process-lifecycle-journal.js': 'pruneStaleLifecycleFiles(paths.diagnosticsDir',
  };
  for (const [file, needle] of Object.entries(sites)) {
    assert(fs.readFileSync(path.join(root, file), 'utf8').includes(needle), `${file} 应接上 log-rotate`);
  }
  const svc = fs.readFileSync(path.join(root, 'core/company-assistant/service.js'), 'utf8');
  for (const name of ['company-assistant-welink.log', 'company-assistant-query.log', 'company-assistant-message-refresh.log']) {
    assert(svc.includes(`appendRotating(path.join(logs, '${name}')`), `${name} 应接上 log-rotate`);
  }
});

test('读送达记录：刚轮转时从 .1 补齐，去重不丢', () => {
  const file = path.join(tmp, 'n', 'notification-delivery.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.1`, JSON.stringify({ old: 1 }) + '\n');
  fs.writeFileSync(file, JSON.stringify({ cur: 1 }) + '\n');
  const text = readRotatedTail(file, 1024);
  assert(text.includes('"old":1') && text.includes('"cur":1'));
  assert(text.indexOf('"old"') < text.indexOf('"cur"'), '按时间先后');
});

fs.rmSync(tmp, { recursive: true, force: true });
if (failed) process.exit(1);
console.log('log-rotate tests passed');
