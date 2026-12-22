'use strict';
//   假站点给出约 3 个月的打卡（含周末加班、缺卡、22 点后离开、跨午夜）和公司班次、请假 / 公干单据；Hub 走真实取数链路读一次，
//   然后在 1440×900 下截「本月」「本月 · ⓘ 口径说明」「日历」「日历 · 上个月」「年度」「明细抽屉 · 导出结果」「设置 · 导出」，
//   每个页签检查：内容区没有纵向滚动（scrollHeight ≤ clientHeight）、没有横向溢出；全程渲染端 0 报错；导出的 CSV 读回核对。
// 用法：node tests/capture-attendance-tabs-cdp.js --out <新目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const key = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const hhmm = m => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// 从 3 个月前的 1 号到昨天：工作日 08:10–09:40 到、18:20–22:50 走（确定性伪随机），少数周末来半天，一天缺卡，一天跨午夜。
function history() {
  const now = new Date(), start = new Date(now.getFullYear(), now.getMonth() - 3, 1);
  let seed = 7;
  const rnd = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
  const out = [];
  for (const d = new Date(start); key(d) < key(now); d.setDate(d.getDate() + 1)) {
    const w = d.getDay(), k = key(d), r = rnd();
    // 上个月的周末多来几天：把「今天」假设成上个月最后一天时，本月页能看到 26 天以上的满月数据。
    const prevMonth = d.getMonth() === (now.getMonth() + 11) % 12;
    if (w === 0 || w === 6) { if (r < 0.18 || (prevMonth && r < 0.6)) out.push([k, '10:05', hhmm(840 + Math.round(rnd() * 240))]); continue; }
    if (r < 0.04) continue;                                         // 偶尔请假没来
    const a = 490 + Math.round(rnd() * 90), b = 1100 + Math.round(rnd() * 270);
    out.push([k, hhmm(a), hhmm(b)]);
  }
  out[Math.floor(out.length / 3)][2] = out[Math.floor(out.length / 3)][1];          // 一天缺卡（只打一次）
  out[out.length - 4][2] = '00:40';                                                   // 一天跨午夜离开
  return out;
}
const card = (d, a, b) => ({ attendanceDate: d, clockInDate: d, earlyClockInTime: a, lateClockInTime: b, earlyClockTag: '智,S', lateClockTag: '智,S', dataSource: 'realtime' });
const SHIFT = { status: 200, data: { hrId: 1, lastName: '样例', shiftInformationDTO: { shiftCode: 'FLXG', shiftName: 'China/Flex,Work:08:00-17:30,Rest:12:30-14:00/17:30-18:00,Core:09:00-17:30,Card: 05:00-04:59', shiftDuration: 8,
  standardStartTime: '08:00', standardEndTime: '17:30', workCoreTimeStart: '09:00', workCoreTimeEnd: '17:30', restStartTime: '12:30', restEndTime: '14:00', shiftType: '弹性班次', shiftTypeCode: '1' } }, ok: true };

function fakeSite(rows) {
  const ym = key(new Date()).slice(0, 7), last = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5)), 0).getDate();
  const wd = rows.filter(r => r[0].slice(0, 7) === ym && new Date(r[0]).getDay() % 6 !== 0).map(r => r[0]);
  const forms = { status: 200, ok: true, data: wd.length >= 3 ? [
    { date: wd[1], formTypes: [{ attendanceCategory: 'Leave', attendanceCategoryName: '请假', startDateTime: `${wd[1]} 09:00`, endDateTime: `${wd[1]} 10:00`, statusDescription: '已生效' }] },
    { date: wd[2], formTypes: [{ attendanceCategory: 'BusinessTrip', attendanceCategoryName: '外出公干', startDateTime: wd[2], endDateTime: wd[2], statusDescription: '已生效' }] },
  ] : [] };
  const html = `<!doctype html><meta charset="utf-8"><title>考勤</title><body><div id="app"><h1>我的考勤</h1><span id="t">打卡记录</span><div id="out"></div></div><script>
    const post=(u,b)=>fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(r=>r.json());
    post('/attendanceDocument/services/v1/attendance/employeeController/queryEmployeeInfo',{locale:'zh'});
    post('/attendanceDocument/services/v1/attendance/mobileController/queryFormTypeByMonth',{startDate:'${ym}-01',endDate:'${ym}-${last}'});
    fetch('/attendanceDocument/homePage/queryHolidayCalendarDetails').then(r=>r.json());
    document.getElementById('t').onclick=()=>fetch('/attendanceCompanion/services/attendance/card/queryCardRecord',{method:'POST',body:'{"jsonParam":"x"}'}).then(r=>r.json()).then(j=>{document.getElementById('out').textContent='共 '+j.length+' 天'});
    </script>`;
  const json = (res, v) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
  const srv = http.createServer((req, res) => {
    if (req.url.includes('queryCardRecord')) return json(res, rows.map(r => card(...r)));
    if (req.url.includes('queryEmployeeInfo')) return json(res, SHIFT);
    if (req.url.includes('queryFormTypeByMonth')) return json(res, forms);
    if (req.url.includes('queryHolidayCalendarDetails')) return json(res, []);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html);
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv)));
}

async function run() {
  const i = process.argv.indexOf('--out');
  const out = path.resolve(i > 0 ? process.argv[i + 1] : path.join(REPO, 'artifacts', 'attendance-tabs-' + Date.now()));
  fs.mkdirSync(out, { recursive: true });
  const rows = history();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-att-tabs-')), data = path.join(root, 'data'), exportDir = path.join(root, 'export');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false, attendance: true }));
  const srv = await fakeSite(rows);
  const evidence = { punchDays: rows.length, from: rows[0][0], to: rows[rows.length - 1][0], steps: [], fits: {}, rendererErrors: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'attendance-tabs', extraEnv: {
      CLAUDE_HUB_COMPANY_ATTENDANCE: '1', CLAUDE_HUB_ATTENDANCE_TIMER: '0', CLAUDE_HUB_ATTENDANCE_EDGE: '0',
      CLAUDE_HUB_ATTENDANCE_URL: `http://127.0.0.1:${srv.address().port}/apps/attendanceflow/#/myAttendance`,
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      AI_HUB_ATTENDANCE_EXPORT_DIR: exportDir,
    } });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') evidence.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, label, timeout = 30000) => { for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* */ } await sleep(200); } throw Error('Timeout ' + label); };
    const shot = async name => { await sleep(600); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); evidence.steps.push('shot ' + name); };
    const clickSel = sel => c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return false;e.click();return true})()`);
    const text = sel => c.eval(`document.querySelector(${JSON.stringify(sel)})?.innerText || ''`);
    // 一屏检查：内容滚动区和整页都没有纵向滚动、没有横向溢出。
    const fits = name => c.eval(`(()=>{const p=document.getElementById('company-attendance-page'),s=p.querySelector('.att-scroll');
      const r={scrollH:s.scrollHeight,clientH:s.clientHeight,scrollW:s.scrollWidth,clientW:s.clientWidth,pageScrollH:p.scrollHeight,pageClientH:p.clientHeight};
      r.ok=r.scrollH<=r.clientH&&r.scrollW<=r.clientW&&r.pageScrollH<=r.pageClientH;return r})()`).then(v => { evidence.fits[name] = v; return v; });
    const tab = async t => { await clickSel(`#company-attendance-page [data-att="tab"][data-tab="${t}"]`); await wait(`document.querySelector('#company-attendance-page [data-slot="body"]').dataset.tab===${JSON.stringify(t)}`, 'tab ' + t); };

    await wait(`!!document.getElementById('btn-company-attendance')`, 'nav button');
    await clickSel('#btn-company-attendance');
    await wait(`(()=>{const p=document.getElementById('company-attendance-page');return p&&!p.hidden})()`, 'page open');
    const synced = await c.eval(`ipcRenderer.invoke('company-attendance:sync')`);
    evidence.sync = { ok: synced?.lastResult?.ok, got: synced?.lastResult?.got, error: synced?.lastResult?.error };
    if (!synced?.lastResult?.ok) throw Error('真实取数链路失败：' + JSON.stringify(evidence.sync));
    await clickSel('#btn-home'); await sleep(400); await clickSel('#btn-company-attendance');
    await wait(`document.querySelector('#company-attendance-page .att-hero')`, 'hero', 15000);
    evidence.shareButton = await c.eval(`(()=>{const b=document.querySelector('#company-attendance-page [data-att="share"]');return b?(b.hidden?'hidden':'shown'):'absent'})()`);

    // 本月
    await tab('month');
    await fits('month'); await shot('01-本月');
    // 口径 ⓘ：等页面这一轮读取、重画都结束再聚焦，截图前后都确认浮层确实显示着（终审建议 3：以前截到的是没弹出的样子）。
    const popShown = `(()=>{const p=document.querySelector('#company-attendance-page .att-title .att-pop');return p&&getComputedStyle(p).display!=='none'?p.innerText.slice(0,80):''})()`;
    await sleep(1500);
    for (let k = 0; k < 5 && !(await c.eval(popShown)); k += 1) { await c.eval(`document.querySelector('#company-attendance-page .att-title .att-info').focus()`); await sleep(300); }
    evidence.rulesPopover = await c.eval(popShown);
    await shot('02-本月-口径说明ⓘ');
    evidence.rulesPopoverAfterShot = !!(await c.eval(popShown));
    if (!evidence.rulesPopover || !evidence.rulesPopoverAfterShot) throw Error('口径说明浮层没有显示出来');
    await c.eval(`document.activeElement?.blur()`);
    await c.eval(`document.querySelector('#company-attendance-page .att-recon').focus()`);
    evidence.reconPopover = await c.eval(`(()=>{const p=document.querySelector('#company-attendance-page .att-recon .att-pop');return p&&getComputedStyle(p).display!=='none'?p.innerText.slice(0,120):''})()`);
    await shot('02b-本月-对账ⓘ');
    await c.eval(`document.activeElement?.blur()`);

    // 日历
    await tab('calendar');
    await fits('calendar');
    evidence.calendar = await c.eval(`(()=>{const g=document.querySelectorAll('#company-attendance-page .att-cal-grid .att-cell');const lv=['c0','c1','c2','c3','restot'].map(l=>l+':'+document.querySelectorAll('#company-attendance-page .att-cell.'+l+'.has').length);
      return {cells:g.length,clickable:document.querySelectorAll('#company-attendance-page button.att-cell').length,levels:lv,today:!!document.querySelector('#company-attendance-page .att-cell.today'),marks:[...document.querySelectorAll('#company-attendance-page .att-cell .mk i')].map(e=>e.textContent),head:document.querySelector('#company-attendance-page .att-cal-head').innerText}})()`);
    await shot('03-日历-本月');
    await clickSel('#company-attendance-page [data-att="cal-prev"]'); await sleep(200);
    await fits('calendar-prev');
    evidence.calendarPrev = await text('#company-attendance-page .att-cal-head');
    await shot('04-日历-上个月');
    // 日历背景（2026-12-22）：默认图 → 无 → 从公司内源真下一张并换上 → 换回默认 → 深色主题。--no-bg-download 跳过联网那步。
    {
      const P = '#company-attendance-page ';
      const bgOf = () => c.eval(`(()=>{const e=document.querySelector('#company-attendance-page .att-cal');return e.classList.contains('bg')?getComputedStyle(e,'::before').backgroundImage:''})()`);
      const loads = async u => c.eval(`new Promise(r=>{const i=new Image();i.onload=()=>r(i.naturalWidth);i.onerror=()=>r(0);i.src=${JSON.stringify(String(u).replace(/^url\("?|"?\)$/g, ''))}})`);
      const pick = async id => { if (!(await c.eval(`!!document.querySelector('#company-attendance-page .att-bg-panel')`))) await clickSel(P + '[data-att="bg"]'); await clickSel(P + `.att-bg-item[data-id="${id}"]`); };
      await wait(`!!document.querySelector('#company-attendance-page [data-att="bg"]')`, 'bg button');
      const d = await bgOf(); evidence.bg = { default: d.slice(-60), defaultWidth: await loads(d) };
      if (!/bay-dusk/.test(d) || !evidence.bg.defaultWidth) throw Error('默认背景没显示：' + d);
      await clickSel(P + '[data-att="bg"]'); await wait(`document.querySelectorAll('#company-attendance-page .att-bg-item').length===21`, 'bg panel');
      await shot('03b-背景-选择'); await fits('bg-panel');
      await pick('none'); await sleep(500); if (await bgOf()) throw Error('选「无」后还有背景');
      await clickSel(P + '.att-cal-sum'); await sleep(200);
      if (await c.eval(`!!document.querySelector('#company-attendance-page .att-bg-panel')`)) throw Error('点面板外没有收起');
      await shot('03c-背景-无');
      if (!process.argv.includes('--no-bg-download')) {
        const t0 = Date.now(); await pick('moon-bridge'); await sleep(60);
        evidence.bg.during = await text(P + '.att-bg-foot');
        await wait(`/moon-bridge/.test(document.querySelector('#company-attendance-page .att-cal').getAttribute('style')||'')||!!document.querySelector('#company-attendance-page .att-bg-foot .red')`, 'bg download', 120000);
        evidence.bg.error = await text(P + '.att-bg-foot .red'); evidence.bg.ms = Date.now() - t0;
        if (evidence.bg.error) { await shot('03d-背景-下载失败'); throw Error('内源下载背景失败：' + evidence.bg.error); }
        evidence.bg.downloadedWidth = await loads(await bgOf());
        if (!evidence.bg.downloadedWidth) throw Error('下载的背景打不开');
        await clickSel(P + '.att-cal-sum'); await shot('03d-背景-月亮桥');
      }
      const themeWas = await c.eval(`document.documentElement.dataset.theme`);
      await pick('bay-dusk'); await sleep(500); await clickSel(P + '.att-cal-sum');
      if (!/bay-dusk/.test(await bgOf())) throw Error('换回默认背景没生效');
      await c.eval(`document.documentElement.dataset.theme='dark'`); await shot('03e-背景-深色主题');
      await c.eval(`document.documentElement.dataset.theme=${JSON.stringify(themeWas)}`);
      await clickSel(P + '[data-att="cal-prev"]'); await sleep(200);
    }
    // 节假日 / 节日 / 节气标注（2026-12-21）：翻到指定月份读格子，和国务院通知、历表里的固定日子比；再在设置里关掉、开回来。
    const P = '#company-attendance-page ';
    const goto = async ym => { const want = `${ym.slice(0, 4)} 年 ${Number(ym.slice(5))} 月`;
      for (let k = 0; k < 24; k += 1) { const cur = await text(P + '.att-cal-head .att-month b'); if (cur === want) return; const m = cur.match(/(\d+) 年 (\d+) 月/), now = `${m[1]}-${String(m[2]).padStart(2, '0')}`;
        await clickSel(P + `[data-att="cal-${now < ym ? 'next' : 'prev'}"]`); await sleep(120); }
      throw Error('翻不到 ' + ym); };
    const marksIn = () => c.eval(`Object.fromEntries([...document.querySelectorAll('#company-attendance-page .att-cal-grid .att-cell:not(.out)')].map(e=>[e.querySelector('.dn').textContent,[e.querySelector('.fest')?.textContent||'',e.querySelector('.mk i')?.textContent||'']]).filter(([,v])=>v[0]||v[1]))`);
    const overlap = () => c.eval(`[...document.querySelectorAll('#company-attendance-page .att-cell .fest')].filter(e=>{const m=e.closest('.att-cell').querySelector('.mk'),a=e.getBoundingClientRect(),b=m&&m.getBoundingClientRect();return e.scrollWidth>e.clientWidth+1||(b&&a.right>b.left)}).map(e=>e.textContent)`);
    evidence.marks = {};
    const now0 = new Date();
    const expect = { '2026-12': { 7: '大雪', 22: '冬至', 24: '平安夜', 25: '圣诞节' }, '2027-01': { 1: '元旦', 5: '小寒', 15: '腊八节' }, '2027-02': { 4: '立春', 5: '除夕', 6: '春节', 14: '情人节', 20: '元宵节' } };
    const badges = { '2027-01': { 1: '休', 2: '休', 3: '休', 31: '班' }, '2027-02': { 5: '休', 13: '休', 14: '班' } };
    for (const ym of Object.keys(expect)) {
      await goto(ym); await fits('marks-' + ym);
      const got = await marksIn(), squeezed = await overlap(); evidence.marks[ym] = { got, squeezed };
      for (const [d, name] of Object.entries(expect[ym])) if (got[d]?.[0] !== name) throw Error(`标注不对：${ym}-${d} 应为 ${name}，实际 ${got[d]}`);
      for (const [d, mk] of Object.entries(badges[ym] || {})) if (got[d]?.[1] !== mk) throw Error(`角标不对：${ym}-${d} 应为 ${mk}，实际 ${got[d]}`);
      if (squeezed.length) throw Error('标注被挤压：' + ym + ' ' + squeezed);
      await shot('04b-标注-' + ym);
    }
    const toggleMarks = async on => { await clickSel(P + '[data-att="settings"]'); await wait(`document.querySelector('#company-attendance-page [data-f="calendarMarks"]')`, 'marks setting');
      if (await c.eval(`document.querySelector('#company-attendance-page [data-f="calendarMarks"]').checked`) !== on) await clickSel(P + '[data-f="calendarMarks"]');
      if (!on) { evidence.settingsPanel = await c.eval(`(()=>{const e=document.querySelector('#company-attendance-page [data-slot="panel"]');return {scrollH:e.scrollHeight,clientH:e.clientHeight}})()`); await shot('04c-设置-标注开关'); if (evidence.settingsPanel.scrollH > evidence.settingsPanel.clientH + 1) throw Error('设置面板一屏放不下：' + JSON.stringify(evidence.settingsPanel)); } await clickSel(P + '[data-att="save"]'); await sleep(900); };
    const monthNow = `${now0.getFullYear()} 年 ${now0.getMonth() + 1} 月`;
    await toggleMarks(false);   // 直接在 2027-02 上关：要回到本月
    evidence.marksOffMonth = await text(P + '.att-cal-head .att-month b');
    if (evidence.marksOffMonth !== monthNow) throw Error('关掉标注后还停在 ' + evidence.marksOffMonth);
    evidence.marksOff = await c.eval(`({fest:document.querySelectorAll('#company-attendance-page .fest').length,nextDisabled:document.querySelector('#company-attendance-page [data-att="cal-next"]').disabled})`);
    if (evidence.marksOff.fest || !evidence.marksOff.nextDisabled) throw Error('关掉标注后没有回到原样：' + JSON.stringify(evidence.marksOff));
    await shot('04d-标注关闭');
    await toggleMarks(true);
    if (!(await c.eval(`document.querySelectorAll('#company-attendance-page .fest').length`))) throw Error('重新打开标注后没有显示');
    await clickSel(P + '[data-att="cal-prev"]'); await sleep(200);
    // 点日历格子 → 明细抽屉定位到那天
    const firstDay = await c.eval(`document.querySelector('#company-attendance-page button.att-cell')?.dataset.date`);
    await clickSel(`#company-attendance-page button.att-cell[data-date="${firstDay}"]`);
    await wait(`document.querySelector('#company-attendance-page .att-dpanel .att-tl .dd.hl')`, 'drawer focus');
    evidence.drawerFromCalendar = { date: firstDay, focus: await text('#company-attendance-page .att-tl .dd.hl') };
    // 导出本月（抽屉里看的那个月）
    await clickSel('#company-attendance-page [data-att="export"][data-scope="month"]');
    await wait(`document.querySelector('#company-attendance-page [data-att-export-done]')`, 'export done');
    evidence.exportLine = await text('#company-attendance-page [data-att-export-done]');
    await shot('05-明细抽屉-导出本月');
    await clickSel('#company-attendance-page [data-att="view"][data-v="ledger"]');
    await wait(`document.querySelector('#company-attendance-page .att-ledger')`, 'ledger');
    evidence.ledgerNote = await text('#company-attendance-page .att-dnote');
    await shot('05b-明细抽屉-账本');
    await clickSel('#company-attendance-page [data-att="view"][data-v="time"]');
    await clickSel('#company-attendance-page .att-x'); await sleep(200);

    // 年度
    await tab('year');
    await fits('year');
    evidence.year = await c.eval(`(()=>({heatCells:document.querySelectorAll('#company-attendance-page .att-heat rect').length,funTiles:[...document.querySelectorAll('#company-attendance-page .att-fun-tile')].map(e=>e.innerText.replace(/\\n/g,' / ')),bars:document.querySelectorAll('#company-attendance-page .att-year-chart .bar').length}))()`);
    await shot('06-年度');

    // 设置里导出全部
    await clickSel('#company-attendance-page [data-att="settings"]'); await sleep(300);
    await clickSel('#company-attendance-page [data-slot="panel"] [data-att="export"][data-scope="all"]');
    await wait(`document.querySelector('#company-attendance-page [data-slot="panel"] [data-att-export-done]')`, 'export all');
    evidence.exportAllLine = await text('#company-attendance-page [data-slot="panel"] [data-att-export-done]');
    await shot('07-设置-导出全部');
    await clickSel('#company-attendance-page [data-att="settings"]'); await sleep(200);

    // 矮屏 1024×640：只记录是否一屏（日历必须一屏，其余作参考），并截日历
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 640, deviceScaleFactor: 1, mobile: false });
    await sleep(400);
    for (const t of ['month', 'calendar', 'year']) { await tab(t); await sleep(300); evidence.shortScreen = evidence.shortScreen || {}; const v = await fits('short-' + t); delete evidence.fits['short-' + t]; evidence.shortScreen[t] = v; if (t === 'calendar') await shot('09-矮屏1024x640-日历'); }
    if (!evidence.shortScreen.calendar.ok) evidence.fits['short-calendar'] = evidence.shortScreen.calendar;
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await tab('year');
    // 读回导出的 CSV
    const files = fs.readdirSync(exportDir).filter(f => f.endsWith('.csv'));
    evidence.exportFiles = files.map(f => { const t = fs.readFileSync(path.join(exportDir, f), 'utf8'); const lines = t.replace(/^\uFEFF/, '').trim().split(/\r\n/); return { name: f, bom: t.charCodeAt(0) === 0xFEFF, rows: lines.length - 1, head: lines[0], sample: lines.slice(1, 3) }; });
    for (const f of evidence.exportFiles) fs.copyFileSync(path.join(exportDir, f.name), path.join(out, '08-' + f.name));
    // 切页签后记住：重开页面仍在年度
    await clickSel('#btn-home'); await sleep(300); await clickSel('#btn-company-attendance'); await sleep(500);
    evidence.rememberedTab = await c.eval(`document.querySelector('#company-attendance-page [data-slot="body"]').dataset.tab`);

    // 满月：把渲染端读到的「今天」换成上个月最后一天（只改界面拿到的 today，不动主进程和数据），看本月页 26 天以上是否仍一屏。
    const now = new Date(), lastPrev = key(new Date(now.getFullYear(), now.getMonth(), 0));
    await c.eval(`(()=>{const orig=ipcRenderer.invoke.bind(ipcRenderer);ipcRenderer.invoke=async(ch,...a)=>{const r=await orig(ch,...a);if(/^company-attendance:(status|ensure-today|sync)$/.test(ch)&&r&&r.today)r.today=${JSON.stringify(lastPrev)};return r};return true})()`);
    await clickSel('#btn-home'); await sleep(300); await clickSel('#btn-company-attendance');
    await wait(`document.querySelector('#company-attendance-page .att-hero')||document.querySelector('#company-attendance-page [data-slot="body"]').dataset.tab==='year'`, 'reopen');
    await tab('month');
    await wait(`document.querySelectorAll('#company-attendance-page .att-strip .att-day').length>=20`, 'full month strip');
    evidence.fullMonth = { today: lastPrev, days: await c.eval(`document.querySelectorAll('#company-attendance-page .att-strip .att-day').length`) };
    await fits('month-full'); await shot('10-本月-满月');
    evidence.fullMonth.guard = await c.eval(`[...document.querySelectorAll('#company-attendance-page .att-kpi')].pop()?.innerText.split(String.fromCharCode(10)).join(' / ')`);
  } catch (error) { evidence.error = error.message; }
  finally {
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 2));
    try { c?.close?.(); } catch { /* */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    srv.close();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录，清不掉也不影响结论 */ }
  }
  const fitAll = Object.values(evidence.fits).every(v => v?.ok);
  console.log(JSON.stringify({ out, error: evidence.error || null, sync: evidence.sync, fits: Object.fromEntries(Object.entries(evidence.fits).map(([k, v]) => [k, v.ok])), rendererErrors: evidence.rendererErrors.length, exportFiles: evidence.exportFiles?.map(f => f.name + ':' + f.rows) }));
  if (evidence.error || !fitAll || evidence.rendererErrors.length) process.exitCode = 1;
}
run();
