'use strict';
// 走真实 renderer → IPC → 主进程读记录 → 写 diagnostics/ 的链路；再用报告脚本读同一个数据目录。不启动任何 CLI。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const ROOT = path.resolve(__dirname, '..');
const OUT = process.env.HUB_E2E_OUT || path.join(ROOT, 'artifacts', '20261128-status-audit');
const TEMP = path.join(os.tmpdir(), `hub-status-audit-${Date.now()}-${process.pid}`);
const DATA = path.join(TEMP, 'data');
const TX = path.join(TEMP, 'transcripts');

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer(); s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(e => e ? reject(e) : resolve(port)); });
  });
}
async function waitFor(client, expression, ms = 20000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await client.eval(`Boolean(${expression})`)) return;
    await _waitMs(100);
  }
  throw new Error(`Timed out: ${expression}`);
}

async function main() {
  for (const dir of [OUT, DATA, TX]) fs.mkdirSync(dir, { recursive: true });
  const ts = min => new Date(Date.now() - 30 * 60 * 1000 + min * 60 * 1000).toISOString();
  const write = (name, entries) => { const f = path.join(TX, name); fs.writeFileSync(f, entries.map(e => JSON.stringify(e)).join('\n') + '\n'); return f; };
  const stuck = write('stuck.jsonl', [
    { type: 'user', timestamp: ts(0), message: { content: '跑回归' } },
    { type: 'assistant', timestamp: ts(1), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use' }] } },
  ]);
  const done = write('done.jsonl', [
    { type: 'user', timestamp: ts(0), message: { content: 'a' } },
    { type: 'assistant', timestamp: ts(1), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '好了' }] } },
    { type: 'system', subtype: 'turn_duration', timestamp: ts(1) },
  ]);
  const result = { dataDir: DATA, checks: [], ok: false };
  let hub, client;
  try {
    hub = await launchIsolatedHub({ dataDir: DATA, port: await freePort(), label: 'status-audit', windowMode: 'hidden', extraEnv: { CLAUDE_HUB_E2E: '1' } });
    client = await connectFirstPage(hub, t => t.type === 'page' && /renderer[\\/]index\.html/.test(t.url));
    await client.send('Runtime.enable');
    await waitFor(client, 'window.__hubE2E?.addFakeSessions');
    assert.equal(await client.eval('process.env.CLAUDE_HUB_DATA_DIR'), DATA);
    await client.eval(`(() => {
      window.__hubE2E.clearSessions();
      const base = { kind: 'claude', status: 'idle', cwd: ${JSON.stringify(ROOT)} };
      window.__hubE2E.addFakeSessions([
        { ...base, id: 'stuck', title: '界面说完成、记录停在工具调用', transcriptPath: ${JSON.stringify(stuck)} },
        { ...base, id: 'done', title: '两边一致', transcriptPath: ${JSON.stringify(done)} },
      ]);
    })()`);
    // 每分钟一次的定时器在测试里直接调两次：连续两次都不一致才计数。
    await client.eval('auditSessionStatus()');
    await client.eval('auditSessionStatus()');
    await _waitMs(300);
    const summary = JSON.parse(fs.readFileSync(path.join(DATA, 'diagnostics', 'status-audit-summary.json'), 'utf8'));
    const day = Object.values(summary.days)[0];
    result.summary = day;
    assert.equal(day.checks, 4, JSON.stringify(day));
    assert.equal(day.missedWorking, 1, JSON.stringify(day));
    assert.equal(day.falseWorking, 0, JSON.stringify(day));
    const samples = fs.readFileSync(path.join(DATA, 'diagnostics', 'status-audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(samples.length, 1);
    assert.equal(samples[0].id, 'stuck');
    result.checks.push('真实 IPC：界面「已完成」而记录停在工具调用的会话，第二次扫描起记 1 次「在干活没显示」，样本 1 条；一致的会话不记');
    result.report = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'status-audit-report.js')],
      { env: { ...process.env, CLAUDE_HUB_DATA_DIR: DATA }, encoding: 'utf8', windowsHide: true });
    assert.match(result.report, /合计：4 次核对里 1 次不一致（在干活没显示 1，没干活却显示 0）/);
    result.checks.push('报告脚本读出同样的数字');
    result.ok = true;
  } finally {
    if (client) try { client.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(OUT, '20261128-status-audit-e2e-m8.json'), JSON.stringify(result, null, 2), 'utf8');
  }
  console.log(JSON.stringify({ ok: result.ok, checks: result.checks, summary: result.summary }, null, 2));
  if (result.report) console.log(result.report);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
