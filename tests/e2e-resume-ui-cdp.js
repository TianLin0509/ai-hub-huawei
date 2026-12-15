'use strict';
// 真实隔离 Hub：一键续跑界面（2-2）。数据目录里预放「上一个 Hub 留下的会话清单」+ 一份停在工具调用的记录，
// 界面里注入同 id 的假会话（Hub 重开后恢复的会话只在界面那边）。验：概览条「续跑 1」→ 在跑一览「续跑」列 →
// 点「续跑」第一次走真实提交闭环（主进程没有这个终端 → 明确没发出去 → 认领还回、可再点）→
// 第二次把发送换成桩（不起 CLI）→ 只提交一次、卡消失、1-1「上轮未完成」一起确认；侧栏「疑似停住」小标。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const ROOT = path.resolve(__dirname, '..');
const OUT = process.env.HUB_E2E_OUT || path.join(ROOT, 'artifacts', '20261128-resume');
const TEMP = path.join(os.tmpdir(), `hub-resume-ui-${Date.now()}-${process.pid}`);
const DATA = path.join(TEMP, 'data');

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer(); s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(e => e ? reject(e) : resolve(port)); });
  });
}
async function waitFor(client, expression, ms = 20000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await client.eval(`Boolean(${expression})`).catch(() => false)) return;
    await _waitMs(200);
  }
  throw new Error(`Timed out: ${expression}`);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(path.join(DATA, 'auto-resume'), { recursive: true });
  const T = Date.now() - 30 * 60 * 1000;
  const tx = path.join(TEMP, 'stuck.jsonl');
  fs.writeFileSync(tx, [
    { type: 'user', timestamp: new Date(T).toISOString(), message: { content: '跑回归' } },
    { type: 'assistant', timestamp: new Date(T + 1000).toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  fs.utimesSync(tx, new Date(T), new Date(T));
  const deadPid = 999992;
  fs.writeFileSync(path.join(DATA, 'auto-resume', `live-${deadPid}.json`), JSON.stringify({ pid: deadPid, writtenAt: Date.now() - 60000,
    sessions: [{ id: 'old-1', kind: 'codeagent', title: '夜里的回归测试', transcriptPath: tx }] }));
  // 本驱动测的是「手点续跑」：关掉 W5 自动续跑（默认开），免得预放的卡 60 秒后自己续、和手点抢跑。自动续跑另见 e2e-w5-auto-resume-real-cdp.js。
  fs.writeFileSync(path.join(DATA, 'optional-features.json'), JSON.stringify({ autoResume: false }));
  const result = { checks: [], screenshots: [], ok: false };
  let hub, client;
  const shot = async name => {
    // 隐藏窗口不一定及时出帧：先等两帧，截图前强制从合成面取图。
    await client.eval('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))', { awaitPromise: true }).catch(() => {});
    const s = await client.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(s.data, 'base64'));
    result.screenshots.push(path.join(OUT, name));
  };
  try {
    hub = await launchIsolatedHub({ dataDir: DATA, port: await freePort(), label: 'resume-ui', windowMode: 'hidden', extraEnv: { CLAUDE_HUB_E2E: '1' } });
    client = await connectFirstPage(hub, t => t.type === 'page' && /renderer[\\/]index\.html/.test(t.url));
    await client.send('Runtime.enable'); await client.send('Page.enable');
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor(client, 'window.__hubE2E?.addFakeSessions');
    assert.equal(await client.eval('process.env.CLAUDE_HUB_DATA_DIR'), DATA);
    await client.eval(`(() => {
      const now = Date.now(); window.__hubE2E.clearSessions();
      const base = { kind: 'codeagent', status: 'idle', cwd: ${JSON.stringify(ROOT)}, lastMessageTime: now - 1800000, updatedAt: now - 1800000 };
      window.__hubE2E.addFakeSessions([
        { ...base, id: 'old-1', title: '夜里的回归测试', transcriptPath: ${JSON.stringify(tx)} },
        { ...base, id: 'live-1', kind: 'claude', title: '活着却停住的会话', lastMessageTime: now - 600000, updatedAt: now - 600000 },
        { ...base, id: 'calm', kind: 'claude', title: '普通会话' },
      ]);
      renderSessionList();
    })()`);
    // 主进程启动 20 秒后读旧清单出卡。
    await waitFor(client, `window.__hubResume && window.__hubResume.list().some(c => c.sessionId === 'old-1')`, 60000);
    await client.eval('scanUnfinishedTurns()');
    await waitFor(client, `sessions.get('old-1')?.unfinishedTurn`, 10000);
    await client.eval('window.__overviewStrip?.load()', { awaitPromise: true });
    await waitFor(client, `document.querySelector('#ov-strip .ov-strip-resume b')?.textContent === '1'`, 10000);
    result.strip = await client.eval(`document.querySelector('#ov-strip')?.innerText`);
    result.checks.push('概览条：Hub 重开后出现「续跑 1」（旧 Hub 清单里停在工具调用的会话，休眠态只在界面那边也能计入）');

    await client.eval('window.__runningOverview.open()');
    await waitFor(client, `document.querySelector('.ro-col-resume .ro-row-resume [data-resume-key]')`, 10000);
    result.columns = await client.eval(`[...document.querySelectorAll('.ro-col > header span')].map(e => e.textContent)`);
    assert.deepEqual(result.columns, ['在等你回复', '续跑', '卡住嫌疑', '运行中', '刚完成']);
    result.row = await client.eval(`document.querySelector('.ro-row-resume')?.innerText`);
    assert.match(result.row, /夜里的回归测试/);
    assert.match(result.row, /Hub 退出时没做完/);
    assert.match(result.row, /停在：工具调用发出后没有结果/);
    await shot('20261129-resume-overview-m8.png');
    result.checks.push('在跑一览多出「续跑」列：标题、原因、停在哪一步，带「续跑 / 忽略」');

    // 第一次点：真实提交闭环。主进程没有这个终端 → 明确没发出去 → 认领还回，按钮恢复可点。
    await client.eval(`document.querySelector('.ro-row-resume [data-resume-key]').click()`);
    await waitFor(client, `/没发出去/.test(document.querySelector('.ro-foot-text')?.textContent || '')`, 30000);
    await waitFor(client, `document.querySelector('.ro-row-resume [data-resume-key]') && !document.querySelector('.ro-row-resume [data-resume-key]').disabled`, 10000);
    const listAfterFail = await client.eval(`require('electron').ipcRenderer.invoke('resume:list')`, { awaitPromise: true });
    assert.equal(listAfterFail.cards.length, 1);
    assert.equal(listAfterFail.cards[0].claimedBy, null, '没发出去要把认领还回去');
    result.firstClick = await client.eval(`document.querySelector('.ro-foot-text')?.textContent`);
    result.checks.push('第一次点：真实 IPC 明确没发出去 → 提示原因、认领还回、可再点');

    // 第二次点：发送换成桩（不起 CLI），记下提交了几次。
    await client.eval(`(() => {
      const ipc = require('electron').ipcRenderer; const orig = ipc.invoke.bind(ipc); window.__sent = [];
      ipc.invoke = (channel, ...args) => channel === 'session:send-prompt' ? (window.__sent.push(args[0]), Promise.resolve({ ok: true })) : orig(channel, ...args);
    })()`);
    await client.eval(`document.querySelector('.ro-row-resume [data-resume-key]').click()`);
    await waitFor(client, `!document.querySelector('.ro-col-resume')`, 15000);
    result.sent = await client.eval('window.__sent');
    assert.equal(result.sent.length, 1, '只提交一次');
    assert.equal(result.sent[0].sessionId, 'old-1');
    assert.match(result.sent[0].clientSubmissionId, /^resume:hub-999992:old-1$/);
    assert.ok(result.sent[0].text && result.sent[0].text.length > 4);
    const listAfterOk = await client.eval(`require('electron').ipcRenderer.invoke('resume:list')`, { awaitPromise: true });
    assert.equal(listAfterOk.cards.length, 0);
    assert.equal(await client.eval(`sessions.get('old-1').unfinishedTurn.acknowledged`), true, '续上后 1-1「上轮未完成」一起确认');
    const again = await client.eval(`require('electron').ipcRenderer.invoke('resume:prepare', { key: 'old-1|hub-999992' })`, { awaitPromise: true });
    assert.equal(again.ok, false);
    result.checks.push('第二次点：只提交一次（编号 resume:<中断>:<会话>），卡和「续跑」列消失，1-1 标记一起确认');
    await client.eval('window.__runningOverview.close()');

    // 侧栏「疑似停住」小标：模拟主进程推来一张巡逻卡（真巡逻要活着的 CLI，这里不起）。
    await client.eval(`require('electron').ipcRenderer.emit('resume:changed', {}, { cards: [{ key: 'live-1|stall-1', sessionId: 'live-1', source: 'stall',
      label: '工具跑完后没接着说', reason: '疑似停住：工具跑完后没接着说，停了 10 分钟' }] })`);
    await waitFor(client, `document.querySelector('#session-list .session-item[data-session-id="live-1"] .rs-stall-badge, #session-list .session-item[data-id="live-1"] .rs-stall-badge')`, 10000);
    await _waitMs(800);
    result.badge = await client.eval(`(() => { const b = document.querySelector('.rs-stall-badge'); if (!b) return null; const r = b.getBoundingClientRect(); const cs = getComputedStyle(b);
      return { tip: b.getAttribute('title'), x: r.x, y: r.y, w: r.width, h: r.height, display: cs.display, visibility: cs.visibility, inList: !!b.closest('#session-list'),
        listVisible: (() => { const l = document.querySelector('#session-list'); const lr = l && l.getBoundingClientRect(); return lr ? [lr.x, lr.y, lr.width, lr.height] : null; })() }; })()`);
    assert.ok(result.badge && result.badge.w > 0 && result.badge.h > 0, '小标看得见：' + JSON.stringify(result.badge));
    assert.equal(await client.eval(`document.querySelectorAll('.rs-stall-badge').length`), 1, '只标停住的那一个');
    await shot('20261129-resume-sidebar-m8.png');
    result.checks.push('侧栏：活着却停住的会话标「疑似停住」，悬停写原因和去哪点续跑');
    result.ok = true;
  } finally {
    if (client) try { client.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(OUT, '20261129-resume-ui-e2e-m8.json'), JSON.stringify(result, null, 2), 'utf8');
  }
  console.log(JSON.stringify({ ok: result.ok, checks: result.checks, screenshots: result.screenshots }, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
