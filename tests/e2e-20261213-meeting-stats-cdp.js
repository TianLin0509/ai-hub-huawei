'use strict';
// 会议按天统计（Issue #2223）截图：隐藏隔离 Hub，造最近几天的本机会议记录 + 助理日程快照，打开会议页「统计」页签截 1440 宽图。
// 只用造的数据，不连模型、账号和生产 Hub。
// node tests/e2e-20261213-meeting-stats-cdp.js <截图前缀> [before|after|empty]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { randomUUID } = require('node:crypto');
const repo = path.resolve(__dirname, '..');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const D = require('../core/company-assistant/data');

const prefix = process.argv[2] || path.join(repo, 'artifacts', '20261213-meeting-stats');
const mode = process.argv[3] || 'after';
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const MIN = 60000;

function meeting(title, startedAt, minutes) {
  return { id: randomUUID(), title, startedAt, endedAt: startedAt + minutes * MIN, state: 'ended', audio: [], sourceName: 'synthetic stats fixture',
    capturedMs: minutes * MIN, transcribedMs: minutes * MIN, understoodMs: minutes * MIN, cursor: 0, revision: 1, autoUnderstand: false,
    primeRequested: false, finalRequested: false, sessionId: null, agent: { state: 'none' }, questionSessionId: null, questionPrimeRequested: false,
    questionAgent: { state: 'none' }, speed: 'normal', questionSpeed: 'fast', events: [], answers: [], summary: '', error: '' };
}
function seed(assistantDir, meetingsDir) {
  const today = D.dayKey(Date.now()), at = (offset, hm) => D.zonedAt(D.shiftDate(today, offset), hm + ':00');
  const recs = [
    meeting('周例会', at(-6, '09:30'), 55), meeting('需求评审', at(-6, '14:00'), 80),
    meeting('未命名会议', at(-5, '10:02'), 48), meeting('技术分享', at(-4, '16:00'), 60),
    meeting('版本复盘', at(-3, '23:20'), 95), meeting('客户沟通', at(-1, '11:00'), 40), meeting('周例会', at(-1, '15:30'), 70),
  ];
  for (const m of recs) { const dir = path.join(meetingsDir, m.id); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'meeting.json'), JSON.stringify(m), 'utf8'); }
  const row = (id, subject, start, minutes, kind = 'cal') => ({ sourceId: `${kind}:${id}`, id, subject, start, end: start + minutes * MIN });
  const snaps = {
    [-5]: { meetings: [row('m1', '架构评审', at(-5, '10:00'), 60, 'meeting')], calendar: [row('c1', '架构评审', at(-5, '10:00'), 60)] },
    [-4]: { calendar: [row('c2', '项目同步', at(-4, '09:00'), 30), row('c3', '一对一沟通', at(-4, '13:30'), 30)] },
    [-2]: { calendar: [row('c4', '季度规划', at(-2, '14:00'), 120)] },
    [0]: { calendar: [row('c5', '晨会', at(0, '00:05'), 25), row('c6', '晚间同步', at(0, '23:30'), 20)] },
  };
  for (const [offset, s] of Object.entries(snaps)) {
    const day = D.shiftDate(today, Number(offset));
    fs.writeFileSync(path.join(assistantDir, `raw-${day}.json`), JSON.stringify({ at: Date.now(), day, meetings: [], calendar: [], conversations: [], messages: {}, mails: [], errors: [], ...s }), 'utf8');
  }
  // 一天的日程文件损坏：页面应就地说明这天只算了录制（复审 P1-1）。
  fs.writeFileSync(path.join(assistantDir, `raw-${D.shiftDate(today, -3)}.json`), '{damaged', 'utf8');
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-stats-shot-')), dataDir = path.join(root, 'data'), work = path.join(root, 'work');
  const assistantDir = path.join(dataDir, 'company-assistant'), meetingsDir = path.join(assistantDir, 'workspace', 'meetings');
  for (const dir of [dataDir, work, meetingsDir, path.join(root, 'personal'), path.join(root, 'scan'), path.join(root, 'unused-claude'), path.join(root, 'unused-codex')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), ''); fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false }));
  const welink = path.join(root, 'welink-disabled.js'); fs.writeFileSync(welink, 'process.stdout.write(JSON.stringify({authenticated:false,loggedIn:false}));');
  if (mode !== 'empty') seed(assistantDir, meetingsDir);
  let hub, c; const report = { mode, root, shots: [] };
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'meeting stats shot', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: work, AI_HUB_CODEAGENT_COMMAND: path.join(root, 'missing-cli.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline fixture' }, foreign: { ok: false, error: 'offline fixture' } }),
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: welink,
    } });
    report.hubPid = hub.pid; console.log('hub pid', hub.pid);
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const end = Date.now() + 60000;;) { if (await c.eval('!!document.getElementById("btn-company-meeting")')) break; if (Date.now() >= end) throw Error('会议入口没出现'); await _waitMs(200); }
    await c.eval('document.getElementById("btn-company-meeting").click()'); await _waitMs(2500);
    const shot = async name => { const img = await c.send('Page.captureScreenshot', { format: 'png' }); const file = `${prefix}-${name}.png`; fs.writeFileSync(file, Buffer.from(img.data, 'base64')); report.shots.push(file); };
    if (mode === 'before') { await shot('before'); }
    else {
      await shot(mode === 'empty' ? 'meeting-tab-empty' : 'meeting-tab');
      await c.eval('document.querySelector("[data-page-tab=stats]").click()');
      for (const end = Date.now() + 20000;;) { if (await c.eval('!!document.querySelector(".mst-row[data-mst-day]") || !!document.querySelector(".mst-error")')) break; if (Date.now() >= end) throw Error('统计没画出来'); await _waitMs(200); }
      await _waitMs(400);
      report.check = await c.eval(`(() => { const s = document.querySelector('.meeting-stats'); return { prevDisabled: document.querySelector('[data-mst-act=prev]').disabled, nextDisabled: document.querySelector('[data-mst-act=next]').disabled, scrollH: s.scrollHeight, clientH: s.clientHeight, docScroll: document.scrollingElement.scrollHeight > innerHeight + 2, facts: document.querySelector('[data-mst="facts"]').innerText, status: document.querySelector('[data-mst="status"]').innerText, rows: [...document.querySelectorAll('.mst-row[data-mst-day]')].map(r => r.innerText.replace(/\\s+/g, ' ')), detail: document.querySelector('[data-mst="detail"]').innerText.slice(0, 600) }; })()`);
      await shot(mode === 'empty' ? 'empty' : 'after');
      if (mode !== 'empty') {
        // 点有跨天的那天看明细
        await c.eval('[...document.querySelectorAll(".mst-row[data-mst-day]")][3].click()'); await _waitMs(300);
        report.detail2 = await c.eval('document.querySelector("[data-mst=detail]").innerText.slice(0,600)');
        await shot('after-day');
      }
    }
  } catch (e) { report.error = e.stack || String(e); }
  finally {
    try { if (c) await c.close(); } catch {}
    if (hub) { try { await gracefulQuit(hub); } catch (e) { report.quitError = String(e); } }
    console.log(JSON.stringify(report, null, 2));
  }
})();
