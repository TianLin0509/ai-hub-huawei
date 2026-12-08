'use strict';
//   假站点除打卡记录外，还像公司考勤页一样在加载时发出「本人班次」「本月单据」请求；Hub 走真实取数链路读一次，
//   然后截首屏（按公司班次的大数字 + 公司系统月度对账行）、时间轴（单据虚线块与标签）、账本、口径说明、设置（计算口径），
//   再切到「自己设定」确认口径能切回来。
// 用法：node tests/capture-attendance-shift-cdp.js --out <新目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

// 本月（运行当天所在月）的 1–7 号工作日样例：第 3 个工作日 09:29 才到但 09:00–09:29 有请假单；第 4 个工作日整天公干只打一次卡。
function monthDays() {
  const now = new Date(), y = now.getFullYear(), m = now.getMonth();
  const key = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const out = [];
  for (let d = new Date(y, m, 1); d.getMonth() === m && out.length < 5; d.setDate(d.getDate() + 1)) if (d.getDay() >= 1 && d.getDay() <= 5 && key(d) < key(now)) out.push(key(d));
  return out;
}
const PUNCH = [['08:00', '21:48'], ['08:40', '20:10'], ['09:29', '19:00'], ['10:00', '10:00'], ['08:50', '18:20']];
const card = (d, a, b) => ({ attendanceDate: d, clockInDate: d, earlyClockInTime: a, lateClockInTime: b, earlyClockTag: '智,S', lateClockTag: '智,S', dataSource: 'realtime' });
const SHIFT = { status: 200, data: { hrId: 1, lastName: '样例', shiftInformationDTO: { shiftCode: 'FLXG', shiftName: 'China/Flex,Work:08:00-17:30,Rest:12:30-14:00/17:30-18:00,Core:09:00-17:30,Card: 05:00-04:59', shiftDuration: 8,
  standardStartTime: '08:00', standardEndTime: '17:30', workCoreTimeStart: '09:00', workCoreTimeEnd: '17:30', restStartTime: '12:30', restEndTime: '14:00', shiftType: '弹性班次', shiftTypeCode: '1' } }, ok: true };

function fakeSite(days) {
  const ym = days[0].slice(0, 7), last = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5)), 0).getDate();
  const forms = { status: 200, ok: true, data: [
    { date: days[2], formTypes: [{ attendanceCategory: 'Leave', attendanceCategoryName: '请假', startDateTime: `${days[2]} 09:00`, endDateTime: `${days[2]} 09:29`, statusDescription: '已生效' }] },
    { date: days[3], formTypes: [{ attendanceCategory: 'BusinessTrip', attendanceCategoryName: '外出公干', startDateTime: days[3], endDateTime: days[3], statusDescription: '已生效' }] },
  ] };
  const html = `<!doctype html><meta charset="utf-8"><title>考勤</title><body><div id="app"><h1>我的考勤</h1><span id="t">打卡记录</span><div id="out"></div></div><script>
    const post=(u,b)=>fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(r=>r.json());
    post('/attendanceDocument/services/v1/attendance/employeeController/queryEmployeeInfo',{locale:'zh'});
    post('/attendanceDocument/services/v1/attendance/mobileController/queryFormTypeByMonth',{startDate:'${ym}-01',endDate:'${ym}-${last}'});
    fetch('/attendanceDocument/homePage/queryHolidayCalendarDetails').then(r=>r.json());
    document.getElementById('t').onclick=()=>fetch('/attendanceCompanion/services/attendance/card/queryCardRecord',{method:'POST',body:'{"jsonParam":"x"}'}).then(r=>r.json()).then(j=>{document.getElementById('out').textContent='共 '+j.length+' 天'});
    </script>`;
  const json = (res, v) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
  const srv = http.createServer((req, res) => {
    if (req.url.includes('queryCardRecord')) return json(res, days.map((d, i) => card(d, ...PUNCH[i])));
    if (req.url.includes('queryEmployeeInfo')) return json(res, SHIFT);
    if (req.url.includes('queryFormTypeByMonth')) return json(res, forms);
    if (req.url.includes('queryHolidayCalendarDetails')) return json(res, []);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html);
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv)));
}

async function run() {
  const i = process.argv.indexOf('--out');
  const out = path.resolve(i > 0 ? process.argv[i + 1] : path.join(REPO, 'artifacts', 'attendance-shift-' + Date.now()));
  fs.mkdirSync(out, { recursive: true });
  const days = monthDays();
  if (days.length < 5) { console.log(JSON.stringify({ skipped: '本月已过的工作日不足 5 天，样例放不下（月初几天运行时跳过）' })); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-att-shift-')), data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false, attendance: true }));
  const srv = await fakeSite(days);
  const evidence = { days, steps: [], rendererErrors: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'attendance-shift', extraEnv: {
      CLAUDE_HUB_COMPANY_ATTENDANCE: '1', CLAUDE_HUB_ATTENDANCE_TIMER: '0', CLAUDE_HUB_ATTENDANCE_EDGE: '0',
      CLAUDE_HUB_ATTENDANCE_URL: `http://127.0.0.1:${srv.address().port}/apps/attendanceflow/#/myAttendance`,
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    } });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') evidence.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, label, timeout = 30000) => { for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* */ } await sleep(200); } throw Error('Timeout ' + label); };
    const shot = async name => { await sleep(700); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); evidence.steps.push('shot ' + name); };
    const clickSel = sel => c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return false;e.click();return true})()`);
    const text = sel => c.eval(`document.querySelector(${JSON.stringify(sel)})?.innerText || ''`);

    await wait(`!!document.getElementById('btn-company-attendance')`, 'nav button');
    await clickSel('#btn-company-attendance');
    await wait(`(()=>{const p=document.getElementById('company-attendance-page');return p&&!p.hidden})()`, 'page open');
    const synced = await c.eval(`ipcRenderer.invoke('company-attendance:sync')`);
    evidence.sync = { ok: synced?.lastResult?.ok, via: synced?.lastResult?.via, got: synced?.lastResult?.got, error: synced?.lastResult?.error };
    if (!synced?.lastResult?.ok) throw Error('真实取数链路失败：' + JSON.stringify(evidence.sync));
    const st = await c.eval(`ipcRenderer.invoke('company-attendance:status').then(s=>({mode:s.settings.shiftMode,company:!!s.rules.company,shift:s.shift&&s.shift.code,rests:s.shift&&s.shift.rests,forms:Object.keys(s.forms||{})}))`);
    evidence.afterSync = st;
    if (!st.company || st.shift !== 'FLXG' || st.forms.length !== 2) throw Error('班次或单据没有读进来：' + JSON.stringify(st));
    const ym = days[0].slice(0, 7);
    fs.writeFileSync(path.join(data, 'company-attendance', 'company-stats.json'), JSON.stringify({ [ym]: { month: ym, leaveDays: 0.06, overtimeHours: 0, businessTripDays: 1, remoteWorkDays: 0, forgotClockCardTimes: 0, oweHours: 0 } }));
    await clickSel('#btn-home'); await sleep(400); await clickSel('#btn-company-attendance');
    await wait(`/公司考勤系统本月/.test(document.querySelector('#company-attendance-page .att-hero')?.textContent||'')`, 'company stats line', 15000);
    evidence.hero = await text('#company-attendance-page .att-hero');
    await shot('01-首屏-按公司班次');
    // 抽屉：时间轴（单据虚线块 + 标签）与账本
    await clickSel(`#company-attendance-page .att-day[data-date="${days[2]}"]`);
    await wait(`document.querySelector('#company-attendance-page .att-dpanel .att-tl')`, 'drawer');
    evidence.formBlocks = await c.eval(`document.querySelectorAll('#company-attendance-page .att-tl .br.fm').length`);
    evidence.tags = await c.eval(`[...document.querySelectorAll('#company-attendance-page .att-tl .att-tag')].map(e=>e.textContent)`);
    await shot('02-时间轴-单据');
    await clickSel('#company-attendance-page [data-att="view"][data-v="ledger"]');
    await wait(`document.querySelector('#company-attendance-page .att-ledger')`, 'ledger');
    evidence.ledger = await text('#company-attendance-page .att-ledger');
    await shot('03-账本');
    await clickSel('#company-attendance-page .att-x'); await sleep(300);
    await c.eval(`(()=>{const r=document.querySelector('#company-attendance-page .att-rules');if(r){r.setAttribute('open','');r.scrollIntoView()}})()`);
    evidence.rules = await text('#company-attendance-page .att-rules');
    await shot('04-口径说明');
    await c.eval(`document.querySelector('#company-attendance-page .att-scroll').scrollTop=0`);
    // 设置：计算口径
    await clickSel('#company-attendance-page [data-att="settings"]'); await sleep(400);
    evidence.settings = await text('#company-attendance-page .att-settings');
    evidence.settingsFits = await c.eval(`(()=>{const p=document.querySelector('#company-attendance-page [data-slot="panel"] .att-settings');if(!p)return null;const b=p.getBoundingClientRect();return {bottom:Math.round(b.bottom),vh:innerHeight}})()`);
    await shot('05-设置-计算口径');
    const netAuto = await text('#company-attendance-page .att-hero .v');
    await clickSel('#company-attendance-page [data-f="modeManual"]');
    await clickSel('#company-attendance-page [data-att="save"]'); await sleep(900);
    evidence.manual = { netAuto, netManual: await text('#company-attendance-page .att-hero .v'), sub: await text('#company-attendance-page .att-hero-sub'),
      mode: await c.eval(`ipcRenderer.invoke('company-attendance:status').then(s=>s.settings.shiftMode+'/'+!!s.rules.company)`) };
    await shot('06-切回自己设定');
    await clickSel('#company-attendance-page [data-att="settings"]'); await sleep(300);
    await clickSel('#company-attendance-page [data-f="modeAuto"]');
    await clickSel('#company-attendance-page [data-att="save"]'); await sleep(900);
    evidence.backToAuto = await c.eval(`ipcRenderer.invoke('company-attendance:status').then(s=>s.settings.shiftMode+'/'+!!s.rules.company)`);
    evidence.overflowX = await c.eval(`(()=>{const p=document.querySelector('#company-attendance-page .att-scroll');return p.scrollWidth>p.clientWidth})()`);
  } catch (error) { evidence.error = error.message; }
  finally {
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 2));
    try { c?.close?.(); } catch { /* */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    srv.close();
  }
  console.log(JSON.stringify({ out, error: evidence.error || null, sync: evidence.sync, afterSync: evidence.afterSync, formBlocks: evidence.formBlocks, manual: evidence.manual, backToAuto: evidence.backToAuto, rendererErrors: evidence.rendererErrors.length, overflowX: evidence.overflowX }));
  if (evidence.error) process.exitCode = 1;
}
run();
