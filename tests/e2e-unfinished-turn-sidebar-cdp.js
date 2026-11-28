'use strict';
// 会话是 E2E 注入的假会话，记录文件是按生产样本结构写的 fixture；
// 扫描走真实的 renderer → IPC → 主进程读文件链路。不启动任何 CLI。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const ROOT = path.resolve(__dirname, '..');
const OUT = process.env.HUB_E2E_OUT || path.join(ROOT, 'artifacts', '20261128-unfinished-turn');
const TEMP = path.join(os.tmpdir(), `hub-unfinished-turn-${Date.now()}-${process.pid}`);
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
function writeTranscript(name, entries, dir = TX) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(file, old, old);
  return file;
}

async function main() {
  for (const dir of [OUT, DATA, TX]) fs.mkdirSync(dir, { recursive: true });
  const ts = min => new Date(Date.now() - 90 * 60 * 1000 + min * 60 * 1000).toISOString();
  const closed = min => [
    { type: 'assistant', timestamp: ts(min), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '完成' }] } },
    { type: 'system', subtype: 'turn_duration', timestamp: ts(min) },
  ];
  const killed = writeTranscript('killed.jsonl', [
    { type: 'user', timestamp: ts(0), message: { content: '改样式' } },
    { type: 'assistant', timestamp: ts(1), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use' }] } },
    { type: 'user', timestamp: ts(2), message: { content: [{ type: 'tool_result', content: 'Exit code 137' }] } },
  ]);
  const done = writeTranscript('done.jsonl', [{ type: 'user', timestamp: ts(0), message: { content: 'a' } }, ...closed(1)]);
  const idleCompact = writeTranscript('idle-compact.jsonl', [
    { type: 'user', timestamp: ts(0), message: { content: 'a' } }, ...closed(1),
    { type: 'system', subtype: 'compact_boundary', timestamp: ts(30), compactMetadata: { trigger: 'auto' } },
    { type: 'user', timestamp: ts(30), isCompactSummary: true, message: { content: 'This session is being continued' } },
  ]);
  // 休眠的 CodeAgent 会话：没有绑定记录路径，按原生会话 id 到号的配置目录里找（HUB-H 重启后会话都是休眠态）。
  const CA_CFG = path.join(TEMP, 'codeagent-config');
  const CA_CWD = path.join(TEMP, 'ca-project');
  fs.mkdirSync(CA_CWD, { recursive: true });
  const { projectSlugOf } = require('../core/codeagent-transcript-dirs');
  writeTranscript('ca-sid-1.jsonl', [
    { type: 'user', timestamp: ts(0), message: { content: '跑一遍回归' } },
    { type: 'assistant', timestamp: ts(1), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use' }] } },
  ], path.join(CA_CFG, 'projects', projectSlugOf(CA_CWD)));
  const result = { dataDir: DATA, checks: [], screenshots: [], ok: false };
  let hub, client;
  try {
    hub = await launchIsolatedHub({ dataDir: DATA, port: await freePort(), label: 'unfinished-turn', windowMode: 'hidden', extraEnv: { CLAUDE_HUB_E2E: '1' } });
    client = await connectFirstPage(hub, t => t.type === 'page' && /renderer[\\/]index\.html/.test(t.url));
    await client.send('Runtime.enable'); await client.send('Page.enable');
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor(client, 'window.__hubE2E?.addFakeSessions');
    assert.equal(await client.eval('process.env.CLAUDE_HUB_DATA_DIR'), DATA);
    await client.eval(`(() => {
      const now = Date.now(); window.__hubE2E.clearSessions();
      const base = { kind: 'claude', status: 'idle', cwd: ${JSON.stringify(ROOT)}, lastMessageTime: now - 3600000, updatedAt: now - 3600000 };
      window.__hubE2E.addFakeSessions([
        { ...base, id: 'killed', title: 'd2 设计师（进程被杀）', transcriptPath: ${JSON.stringify(killed)} },
        { ...base, id: 'done', title: '正常完成', transcriptPath: ${JSON.stringify(done)} },
        { ...base, id: 'idle-compact', title: '空闲时自动压缩', transcriptPath: ${JSON.stringify(idleCompact)} },
        { ...base, id: 'archived-killed', status: 'dormant', title: '已归档的半轮会话', transcriptPath: ${JSON.stringify(killed)} },
        { ...base, id: 'ca-dormant', kind: 'codeagent', status: 'dormant', title: '回归测试（Hub 更新时被打断）',
          ccSessionId: 'ca-sid-1', cwd: ${JSON.stringify(CA_CWD)}, codeagentConfigDir: ${JSON.stringify(CA_CFG)} },
      ]);
      renderSessionList();
    })()`);
    // 审查阻断：用户已归档的半轮会话不能被拽回「异常」。
    await client.eval(`window.__hubSidebarArchive.archive(['session:archived-killed'])`);
    await waitFor(client, `window.__hubSidebarArchive.recordOf({ id: 'archived-killed' }) > 0`, 10000);
    await client.eval('scanUnfinishedTurns()');
    await waitFor(client, `document.querySelector('.session-item[data-session-id="killed"], .session-item[data-id="killed"]')?.dataset.state === 'error'`, 10000).catch(() => {});
    result.rows = await client.eval(`(() => [...document.querySelectorAll('#session-list .session-item')].map(e => ({
      id: e.dataset.sessionId || e.dataset.id, state: e.dataset.state, error: e.classList.contains('runtime-error'),
      tip: e.querySelector('.sl-kind')?.getAttribute('title') || '', aria: e.getAttribute('aria-label') || '' })))()`);
    result.headers = await client.eval(`[...document.querySelectorAll('#session-list .session-sec-header span')].map(e => e.textContent)`);
    const row = id => result.rows.find(r => r.id === id);
    assert.ok(row('killed'), JSON.stringify(result.rows));
    assert.equal(row('killed').error, true, JSON.stringify(result.rows));
    assert.match(row('killed').tip, /上轮未完成：上一轮没跑完 CLI 就退出了（工具已返回结果/);
    assert.ok(row('ca-dormant'), JSON.stringify(result.rows));
    assert.equal(row('ca-dormant').error, true, JSON.stringify(result.rows));
    assert.match(row('ca-dormant').tip, /上轮未完成：.*工具调用发出后没有结果/);
    result.failedSection = await client.eval(`(() => { const out = []; let inFailed = false;
      for (const el of document.querySelectorAll('#session-list .session-sec-header, #session-list .session-item')) {
        if (el.classList.contains('session-sec-header')) { inFailed = /异常/.test(el.textContent); continue; }
        if (inFailed) out.push(el.dataset.sessionId || el.dataset.id); }
      return out; })()`);
    assert.deepEqual([...result.failedSection].sort(), ['ca-dormant', 'killed'], '两条都进「异常」分组：' + JSON.stringify(result.failedSection));
    assert.equal(await client.eval(`!!sessions.get('archived-killed').unfinishedTurn`), false, '归档的半轮会话不挂标记');
    assert.equal(row('done').error, false);
    assert.equal(row('idle-compact').error, false);
    result.checks.push('真实 IPC 扫描：被杀会话与休眠的 CodeAgent 会话标「上轮未完成」，正常完成、空闲压缩与已归档的半轮会话不标');
    const shotName = '20261128-unfinished-turn-sidebar-m8.png';
    const shot = await client.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, shotName), Buffer.from(shot.data, 'base64'));
    result.screenshots.push(path.join(OUT, shotName));
    // 用户点开会话的效果：直接调用打开会话时的同一个确认函数（不点击，避免拉起真实 CLI）。
    await client.eval(`acknowledgeSessionFailureState('killed')`);
    await _waitMs(300);
    const after = await client.eval(`document.querySelector('#session-list .session-item[data-session-id="killed"], #session-list .session-item[data-id="killed"]')?.classList.contains('runtime-error')`);
    assert.equal(after, false);
    await client.eval('scanUnfinishedTurns()');
    await _waitMs(300);
    const rescanned = await client.eval(`document.querySelector('#session-list .session-item[data-session-id="killed"], #session-list .session-item[data-id="killed"]')?.classList.contains('runtime-error')`);
    assert.equal(rescanned, false, '看过之后再扫描，同一次中断不再重新亮起');
    // 会话对象被替换（唤醒、Hub 再重启）后，看过的记录仍不重亮：确认记在本机。
    await client.eval(`(() => { const s = sessions.get('killed'); delete s.unfinishedTurn; })()`);
    await client.eval('scanUnfinishedTurns()');
    await _waitMs(300);
    const replaced = await client.eval(`document.querySelector('#session-list .session-item[data-session-id="killed"], #session-list .session-item[data-id="killed"]')?.classList.contains('runtime-error')`);
    assert.equal(replaced, false, '标记丢失后重扫也不重亮');
    result.checks.push('确认后标记撤掉，重扫不复亮');
    result.ok = true;
  } finally {
    if (client) try { client.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(OUT, '20261128-unfinished-turn-e2e-m8.json'), JSON.stringify(result, null, 2), 'utf8');
  }
  console.log(JSON.stringify({ ok: result.ok, checks: result.checks, screenshots: result.screenshots }, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
