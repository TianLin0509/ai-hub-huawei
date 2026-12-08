'use strict';
//   预置本机打卡记录：今天只有一次上班卡，时刻按「现在 − 3 分钟正好满 8 小时」反推（扣默认休息段），
//   考勤服务的真实定时 tick（首次在启动后 45 秒）调 dailyReminders → 提醒总线 → 桌宠举卡片；
//   截桌宠卡片，再点卡片（桌宠调试口 click，同一处理函数），确认 Hub 切到考勤页。
// 用法：node tests/capture-attendance-reminder-pet-cdp.js [截图目录]
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');
const calc = require('../core/attendance-calc');
const { workClock } = require('../core/company-attendance/reminders');
const REPO = path.resolve(__dirname, '..');
const OUT = path.resolve(process.argv[2] || path.join(REPO, 'artifacts', 'attendance-reminder-' + Date.now()));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => resolve(n)); }); });
const targets = base => new Promise((resolve, reject) => { http.get(base + '/json/list', res => { let b = ''; res.on('data', c => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }).on('error', reject); });
async function wait(fn, label, timeout = 30000, every = 200) {
  for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await fn(); if (v) return v; } catch { /* */ } await sleep(every); }
  throw Error('Timeout: ' + label);
}

// 反推今天的上班卡：默认口径（未读到班次）规定 8 小时，扣 12:30–13:30、17:30–18:00。
function arrivalFor(now) {
  const { day, minute } = workClock(now);
  const r = calc.rulesFromWorkTime({});
  let best = null;
  for (let a = 300; a < 1440; a += 1) if (calc.leaveAfterCounted(a, 480, r.restBreaks) <= minute - 3) best = a;
  return { day, minute, arrive: best, at: best == null ? null : calc.leaveAfterCounted(best, 480, r.restBreaks) };
}

async function run() {
  fs.mkdirSync(OUT, { recursive: true });
  const now = new Date();
  const plan = arrivalFor(now);
  const evidence = { plan: { ...plan, arriveText: calc.fmtClock(plan.arrive), fullText: calc.fmtClock(plan.at) }, steps: [], errors: [], screenshots: [] };
  if (plan.arrive == null || !calc.isWorkKind(calc.dayKind(plan.day))) { console.log(JSON.stringify({ skipped: '今天不是工作日或时刻太早，推不出上班卡', plan })); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-att-rem-')), data = path.join(root, 'data');
  const ad = path.join(data, 'company-attendance');
  fs.mkdirSync(ad, { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false, attendance: true }));
  fs.writeFileSync(path.join(data, 'hub-pet.json'), JSON.stringify({ enabled: true, introduced: true, role: '01-cat', mode: 'gentle', showGrowth: false, optInV: 1 }));
  // 不自动取数（autoDaily:false），只用预置记录；域名随便给一个，免得去找。
  fs.writeFileSync(path.join(ad, 'settings.json'), JSON.stringify({ domain: 'example.com', autoDaily: false }));
  const t = calc.fmtClock(plan.arrive);
  fs.writeFileSync(path.join(ad, 'records.json'), JSON.stringify([{ date: plan.day, first: t, last: t, firstTag: '智', lastTag: '智', fetchedAt: now.toISOString() }]));
  let hub, mainPage, pet;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'background', label: 'attendance-reminder', extraEnv: {
      CLAUDE_HUB_COMPANY_ATTENDANCE: '1', CLAUDE_HUB_ATTENDANCE_EDGE: '0', CLAUDE_HUB_ATTENDANCE_URL: 'http://127.0.0.1:9/none',
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    } });
    mainPage = await connectFirstPage(hub, null, { waitMainMs: 40000 });
    await mainPage.send('Runtime.enable');
    mainPage.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') evidence.errors.push('main: ' + m.params.exceptionDetails.text); } catch { /* */ } });
    await mainPage.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const target = await wait(async () => (await targets(hub.cdpHttpBase)).find(x => /hub-pet\/pet\.html/.test(x.url)), 'pet target', 40000);
    pet = await connectCDP(target.webSocketDebuggerUrl);
    await pet.send('Runtime.enable');
    evidence.steps.push('桌宠已起，等考勤定时 tick（启动后约 45 秒）');
    const title = await wait(() => pet.eval(`(()=>{const c=document.getElementById('ncard');const t=document.getElementById('ncard-title');return c&&!c.hidden&&t&&/今天已满/.test(t.textContent)?t.textContent:''})()`), 'pet card 今天已满', 90000, 300);
    evidence.cardTitle = title;
    evidence.card = JSON.parse(await pet.eval(`JSON.stringify({kind:document.getElementById('ncard-kind')?.textContent,text:document.getElementById('ncard-text')?.textContent,cta:document.getElementById('ncard-cta')?.textContent})`));
    assert.match(title, /^今天已满 8 小时，可以下班了$/);
    assert.equal(evidence.card.kind, '考勤');
    await sleep(600);
    await pet.eval(`document.documentElement.style.backgroundColor=document.body.style.backgroundColor='#e2e8f0'`);
    const size = JSON.parse(await pet.eval(`JSON.stringify({w: innerWidth, h: innerHeight})`));
    const shot = await pet.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: size.w, height: size.h, scale: 2 } });
    const f1 = path.join(OUT, '20261208-attendance-reminder-pet-card-m4.png');
    fs.writeFileSync(f1, Buffer.from(shot.data, 'base64')); evidence.screenshots.push(f1);
    await pet.eval(`document.documentElement.style.backgroundColor=document.body.style.backgroundColor=''`);
    evidence.steps.push('桌宠卡片截图');
    // 点卡片：桌宠窗口平时点穿，真实点击要经主进程按屏幕光标判定「点 / 拖」，CDP 合成的鼠标事件走不到；
    // 这里用桌宠调试口的 click（与真实点击落到同一个 handleClick → openItem → hub-pet:open-page）。
    await mainPage.eval(`ipcRenderer.invoke('hub-pet:debug', {op:'click', target:'bubble'})`);
    await wait(() => mainPage.eval(`(()=>{const p=document.getElementById('company-attendance-page');return !!p&&!p.hidden&&getComputedStyle(p).display!=='none'})()`), 'attendance page opened', 15000);
    await sleep(1200);
    const s2 = await mainPage.send('Page.captureScreenshot', { format: 'png' });
    const f2 = path.join(OUT, '20261208-attendance-reminder-opened-page-m4.png');
    fs.writeFileSync(f2, Buffer.from(s2.data, 'base64')); evidence.screenshots.push(f2);
    evidence.steps.push('点卡片 → 考勤页已打开');
    const saved = JSON.parse(fs.readFileSync(path.join(ad, 'state.json'), 'utf8'));
    evidence.remindersTold = saved.remindersTold;
    evidence.ok = true;
  } catch (e) { evidence.ok = false; evidence.errors.push(e.stack || e.message); process.exitCode = 1; }
  finally {
    for (const c of [pet, mainPage]) { try { c && c.close(); } catch { /* */ } }
    if (hub) evidence.cleanup = await gracefulQuit(hub).catch(e => String(e));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* */ }
    fs.writeFileSync(path.join(OUT, '20261208-attendance-reminder-evidence-m4.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ ok: evidence.ok, plan: evidence.plan, title: evidence.cardTitle, card: evidence.card, steps: evidence.steps, shots: evidence.screenshots, errors: evidence.errors.map(x => String(x).slice(0, 400)) }, null, 1));
  }
}
run().catch(e => { console.error(e.stack); process.exitCode = 1; });
