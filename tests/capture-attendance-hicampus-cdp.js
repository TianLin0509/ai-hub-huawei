'use strict';
//   假考勤站点只给最近 8 天（和真实考勤页一样）；数据目录里预置一份园区门禁估算 hicampus.json（今年 1 月 1 日到 9 天前，
//   加上今天的首次刷卡），模拟「新装用户、园区回填已完成」。Hub 走真实取数链路读一次 HR，然后在 1440×900 下截
//   「本月（今日到岗 · 预计满工时）」「日历（估算月份）」「日历 · 门禁估算 ⓘ」「明细抽屉（估算日标注）」「年度（热力图与趣味统计）」，
//   每页检查内容区没有纵向滚动、没有横向溢出；并核对首屏红线数字只按 HR 算（估算日不进红线）。
// 用法：node tests/capture-attendance-hicampus-cdp.js --out <新目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const key = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const hhmm = m => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// 今年 1 月 1 日到昨天：工作日 08:10–09:40 到、18:20–22:50 走（确定性伪随机），少数周末来半天。全部虚构。
function days() {
  const now = new Date(), start = new Date(now.getFullYear(), 0, 1);
  let seed = 11;
  const rnd = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
  const out = [];
  for (const d = new Date(start); key(d) < key(now); d.setDate(d.getDate() + 1)) {
    const w = d.getDay(), k = key(d), r = rnd();
    if (w === 0 || w === 6) { if (r < 0.15) out.push([k, 605, 840 + Math.round(rnd() * 240)]); continue; }
    if (r < 0.05) continue;
    out.push([k, 490 + Math.round(rnd() * 90), 1100 + Math.round(rnd() * 270)]);
  }
  return out;
}
const card = (d, a, b) => ({ attendanceDate: d, clockInDate: d, earlyClockInTime: a, lateClockInTime: b, earlyClockTag: '智,S', lateClockTag: '智,S', dataSource: 'realtime' });

function fakeSite(rows) {
  const html = `<!doctype html><meta charset="utf-8"><title>考勤</title><body><div id="app"><h1>我的考勤</h1><span id="t">打卡记录</span><div id="out"></div></div><script>
    document.getElementById('t').onclick=()=>fetch('/attendanceCompanion/services/attendance/card/queryCardRecord',{method:'POST',body:'{"jsonParam":"x"}'}).then(r=>r.json()).then(j=>{document.getElementById('out').textContent='共 '+j.length+' 天'});
    </script>`;
  const json = (res, v) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
  const srv = http.createServer((req, res) => {
    if (req.url.includes('queryCardRecord')) return json(res, rows.map(r => card(...r)));
    if (req.url.includes('queryHolidayCalendarDetails')) return json(res, []);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html);
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv)));
}

async function run() {
  const i = process.argv.indexOf('--out');
  const out = path.resolve(i > 0 ? process.argv[i + 1] : path.join(REPO, 'artifacts', 'attendance-hicampus-' + Date.now()));
  fs.mkdirSync(out, { recursive: true });
  const all = days();
  const now = new Date(), today = key(now);
  const cut = key(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 8));
  // HR 只给最近 8 天；园区估算只给更早的日子（到岗比 HR 晚 36 分钟左右，模拟实测偏差）。和 HR 没有重叠 → 本机对照不足 3 天，界面用绿区实测 36.5 分钟。
  const hrRows = all.filter(r => r[0] >= cut).map(([k, a, b]) => [k, hhmm(a), hhmm(b)]);
  const hcDays = {};
  for (const [k, a, b] of all) if (k < cut) hcDays[k] = { first: hhmm(a + 36), last: hhmm(b - 4), n: 6 };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-att-hc-')), data = path.join(root, 'data');
  fs.mkdirSync(path.join(data, 'company-attendance'), { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false, attendance: true }));
  const months = {};
  for (let m = 1; m <= now.getMonth() + 1; m += 1) months[`${now.getFullYear()}-${String(m).padStart(2, '0')}`] = key(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  fs.writeFileSync(path.join(data, 'company-attendance', 'hicampus.json'), JSON.stringify({ v: 1, days: hcDays, months,
    today: { date: today, first: '08:42', last: '11:05', n: 3, at: new Date().toISOString() }, lastResult: { at: new Date().toISOString(), reason: 'open', ok: true, days: Object.keys(hcDays).length } }));
  const srv = await fakeSite(hrRows);
  const evidence = { hrDays: hrRows.length, estimatedSeed: Object.keys(hcDays).length, steps: [], fits: {}, rendererErrors: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'attendance-hicampus', extraEnv: {
      CLAUDE_HUB_COMPANY_ATTENDANCE: '1', CLAUDE_HUB_ATTENDANCE_TIMER: '0', CLAUDE_HUB_ATTENDANCE_EDGE: '0',
      CLAUDE_HUB_ATTENDANCE_URL: `http://127.0.0.1:${srv.address().port}/apps/attendanceflow/#/myAttendance`,
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    } });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') evidence.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, label, timeout = 30000) => { for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* */ } await sleep(200); } throw Error('Timeout ' + label); };
    const shot = async name => { await sleep(600); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); evidence.steps.push('shot ' + name); };
    const clickSel = sel => c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return false;e.click();return true})()`);
    const text = sel => c.eval(`document.querySelector(${JSON.stringify(sel)})?.innerText || ''`);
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
    evidence.status = await c.eval(`ipcRenderer.invoke('company-attendance:status').then(s=>({records:s.records.length,est:s.hicampus&&s.hicampus.estimatedDays,today:s.hicampus&&s.hicampus.today,calib:s.hicampus&&s.hicampus.calib}))`);
    await clickSel('#btn-home'); await sleep(400); await clickSel('#btn-company-attendance');
    await wait(`document.querySelector('#company-attendance-page .att-hero')||document.querySelector('#company-attendance-page [data-slot="body"]').dataset.tab!=='month'`, 'body', 15000);

    // 本月：今日到岗 · 预计满工时；红线数字只按 HR
    await tab('month');
    await wait(`document.querySelector('#company-attendance-page .att-today')`, 'today line');
    evidence.todayLine = await text('#company-attendance-page .att-today');
    evidence.monthStripDays = await c.eval(`document.querySelectorAll('#company-attendance-page .att-strip .att-day').length`);
    evidence.monthHero = (await text('#company-attendance-page .att-hero-num')).replace(/\n/g, ' / ');
    await fits('month'); await shot('01-本月-今日到岗与预计满工时');

    // 日历：本月 + 往前翻到全是估算的月份
    await tab('calendar');
    await fits('calendar'); await shot('02-日历-本月');
    for (let k = 0; k < 2; k += 1) { await clickSel('#company-attendance-page [data-att="cal-prev"]'); await sleep(200); }
    evidence.calendarEst = await c.eval(`(()=>({head:document.querySelector('#company-attendance-page .att-cal-head').innerText.replace(/\\n/g,' / '),est:document.querySelectorAll('#company-attendance-page .att-cell.est').length,marks:[...document.querySelectorAll('#company-attendance-page .att-cell .mk i.e')].length}))()`);
    await fits('calendar-est'); await shot('03-日历-估算月份');
    await c.eval(`document.querySelector('#company-attendance-page .att-cal-head .att-est-info')?.focus()`);
    await sleep(300);
    evidence.estPopover = await c.eval(`(()=>{const p=document.querySelector('#company-attendance-page .att-cal-head .att-est-info .att-pop');return p&&getComputedStyle(p).display!=='none'?p.innerText.replace(/\\n/g,' / ').slice(0,400):''})()`);
    await shot('04-日历-门禁估算说明');
    await c.eval(`document.activeElement?.blur()`);
    const estDay = await c.eval(`document.querySelector('#company-attendance-page button.att-cell.est')?.dataset.date`);
    if (estDay) {
      await clickSel(`#company-attendance-page button.att-cell[data-date="${estDay}"]`);
      await wait(`document.querySelector('#company-attendance-page .att-dpanel .att-tl .dd.hl')`, 'drawer focus');
      evidence.drawerNote = await text('#company-attendance-page .att-dnote');
      evidence.drawerEstTags = await c.eval(`[...document.querySelectorAll('#company-attendance-page .att-dpanel .att-tag')].filter(e=>e.textContent==='门禁估算').length`);
      await shot('05-明细抽屉-估算日');
      await clickSel('#company-attendance-page .att-x'); await sleep(200);
    }

    // 年度：热力图与趣味统计含估算日
    await tab('year');
    await fits('year');
    evidence.year = await c.eval(`(()=>({head:document.querySelector('#company-attendance-page .att-year .att-card-head').innerText.replace(/\\n/g,' / '),bars:document.querySelectorAll('#company-attendance-page .att-year-chart .bar').length,estBars:document.querySelectorAll('#company-attendance-page .att-year-chart .bar.est').length,overBars:document.querySelectorAll('#company-attendance-page .att-year-chart .bar.over').length,heatLit:[...document.querySelectorAll('#company-attendance-page .att-heat rect')].filter(r=>/\\bl[1-4]\\b/.test(r.getAttribute('class'))).length,funTiles:[...document.querySelectorAll('#company-attendance-page .att-fun-tile')].map(e=>e.innerText.replace(/\\n/g,' / '))}))()`);
    await shot('06-年度-回填后的热力图与趣味统计');
  } catch (error) { evidence.error = error.message; if (error.logTail) console.error(error.logTail); }
  finally {
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 2));
    try { c?.close?.(); } catch { /* */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    srv.close();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录，清不掉也不影响结论 */ }
  }
  const fitAll = Object.values(evidence.fits).every(v => v?.ok);
  console.log(JSON.stringify({ out, error: evidence.error || null, sync: evidence.sync, fits: Object.fromEntries(Object.entries(evidence.fits).map(([k, v]) => [k, v.ok])), rendererErrors: evidence.rendererErrors.length, todayLine: evidence.todayLine, year: evidence.year && { bars: evidence.year.bars, estBars: evidence.year.estBars, heatLit: evidence.year.heatLit } }));
  if (evidence.error || !fitAll || evidence.rendererErrors.length || !/36.5 分钟/.test(evidence.todayLine || "")) process.exitCode = 1;
}
run();
