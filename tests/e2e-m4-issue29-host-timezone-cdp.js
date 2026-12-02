'use strict';
// Issue #29 实测：电脑时区是东一区（Europe/Berlin）时，主页助理「今天」栏的会议时刻按本机时区显示。
// 隔离 Hub（隐藏窗口）里用真实的助理页组件和助理服务，灌一场合成会议；不连 WeLink、不连 CodeAgent。
// 渲染进程在加载助理模块前把 TZ 设成 Europe/Berlin（模拟电脑改成东一区后重启 Hub）。
// 用法：node tests/e2e-m4-issue29-host-timezone-cdp.js [截图目录]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const out = path.resolve(process.argv[2] || 'D:/AIWork/20261201-hubh-issues-triage-claude/shots');
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-m4-i29-'));
  const port = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  let hub, c;
  const result = { ok: false, fixture: '真实 Electron 界面与助理页组件，合成一场会议；不连 WeLink、CodeAgent', shots: [] };
  try {
    hub = await launchIsolatedHub({ dataDir: path.join(root, 'hub'), port, windowMode: 'hidden', label: 'm4-i29', extraArgs: ['--enable-features=SharedArrayBuffer'],
      extraEnv: { CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0' } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    for (let i = 0; i < 100; i++) { if (await c.eval(`document.readyState === 'complete' && !!document.getElementById('btn-company-assistant')`)) break; await sleep(100); }
    result.facts = JSON.parse(await c.eval(`(async () => {
      process.env.TZ = 'Europe/Berlin';
      window.__companyAssistantHide?.(); document.querySelector('#company-assistant-page')?.remove(); window.__optionalFeatures = null;
      for (const k of Object.keys(require.cache)) if (/company-assistant|hub-pet[\\\\/]todo-parse/.test(k)) delete require.cache[k];
      const D = require('../core/company-assistant/data');
      const B = require('../core/company-assistant/brief');
      const { CompanyAssistant } = require('../core/company-assistant/service'), path = require('node:path');
      const dataDir = path.join(${JSON.stringify(root)}, 'fixture');
      const clock = Date.now();
      const a = new CompanyAssistant({ dataDir, now: () => clock, noTimer: true, noTools: true, noPrewarm: true, bus: { latest: () => [], publish: () => true },
        welinkRun: async () => ({ code: 0, stdout: '{}', stderr: '' }), createSession: async () => ({ ok: false }), getSession: () => null, closeSession: async () => {},
        sendPrompt: async () => ({ ok: false }), readFinals: () => [], isAgentTurnActive: () => false });
      a.cli = () => 'fixture-cli';
      a.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'owner' } });
      // 本机今天 14:00 开始的会（= 北京时间 21:00）；WeLink 给的是绝对毫秒。
      const day = D.dayKey(clock), start = D.zonedAt(day, '14:00:00'), end = D.zonedAt(day, '15:00:00');
      const meetings = D.meetings({ meetings: [{ meetingId: 'm-tz', subject: '方案评审（时区测试）', meetingStartTime: start, meetingEndTime: end, location: '线上' }] });
      const snap = { at: clock - 60000, day, login: { ok: true, uid: 'owner' }, conversations: [], messages: {}, meetings, calendar: [], mails: [], scope: { fetched: 0, known: 0 }, errors: [] };
      a.write('raw-' + day + '.json', snap);
      a.write('brief-' + day + '.json', B.fallbackBrief(snap, { day, now: clock }));
      const ipc = { on() {}, async invoke(channel) {
        if (channel === 'company-assistant:status') return a.status();
        if (channel === 'company-assistant:memory') return { ok: true, items: [] };
        return { ok: false, error: 'fixture: ' + channel };
      } };
      const page = window.__m4Page = require('../renderer/company-assistant-page').createCompanyAssistantPage({ document, window, ipcRenderer: ipc, showMessage: () => {} });
      await page.open();
      const sh = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(start);
      return JSON.stringify({ rendererZone: Intl.DateTimeFormat().resolvedOptions().timeZone, displayZone: D.DISPLAY_ZONE, zoneWord: D.ZONE_WORD, startIso: new Date(start).toISOString(), shanghaiClock: sh,
        meetingDisplayRange: meetings[0].displayRange, assistantNowLine: D.displayTime(clock) });
    })()`));
    for (let i = 0; i < 80; i++) { if (await c.eval(`!!document.querySelector('.ca-ti[data-key="meetings"]')`)) break; await sleep(100); }
    const row = await c.eval(`(()=>{const r=document.querySelector('.ca-ti[data-key="meetings"]');if(!r)return null;r.scrollIntoView({block:'nearest'});r.style.outline='2px solid #3478f6';return r.textContent.replace(/\\s+/g,' ').trim()})()`);
    result.facts.todayRow = row;
    const s = await c.send('Page.captureScreenshot', { format: 'png' });
    const f = path.join(out, '20261201-m4-issue29-today-berlin.png'); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f);
    assert.equal(result.facts.rendererZone, 'Europe/Berlin');
    assert.equal(result.facts.displayZone, 'Europe/Berlin');
    assert.ok(row && row.includes('14:00–15:00'), '今天栏显示本机时刻 14:00–15:00：' + row);
    assert.ok(!row.includes(result.facts.shanghaiClock), '不再显示北京时刻 ' + result.facts.shanghaiClock);
    assert.match(result.facts.meetingDisplayRange, /14:00 – 15:00（本机时区 UTC\+0[12]:00）/);
    result.ok = true;
  } catch (e) {
    result.error = e.stack; result.logTail = e.logTail; process.exitCode = 1;
    if (c) try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, '20261201-m4-issue29-failure.png'), Buffer.from(s.data, 'base64')); } catch {}
  } finally {
    try { if (c) await c.close(); } catch {}
    if (hub) result.teardown = await gracefulQuit(hub).catch(e => String(e));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    fs.writeFileSync(path.join(out, '20261201-m4-issue29-evidence.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ ok: result.ok, facts: result.facts, error: result.error && result.error.slice(0, 600) }));
  }
})();
