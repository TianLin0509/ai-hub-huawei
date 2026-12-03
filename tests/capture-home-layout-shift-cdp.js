'use strict';
// 首页按钮启动后挪位复现与验收（2026-12-04）：隔离 Hub，首页「新建会话」按钮一出现（有尺寸）起，0–5 秒每 100 ms
// 记一次「新建会话 / 新建群聊」两个按钮的位置；同时用浏览器自带的 layout-shift 记录列出是谁挪了、从哪挪到哪。
// 用法：node tests/capture-home-layout-shift-cdp.js [CPU 限速倍数，默认 1] [标签]
//   HOME_SHIFT_H=768 改窗口高度（默认 900）；HOME_SHIFT_FULL=1 结束时把「接着做」补满 4 行，量最满时是否超出一屏；
//   HUB_CAPTURE_DIR=<目录> 结束时存截图。
// 输出一行 RESULT JSON：samples（时间 ms → 两按钮中心点）、moves（按钮位置变化的时刻）、maxDrift（相对第一次的最大偏移 px）、
// shifts（layout-shift 来源节点与前后位置）。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const RATE = Math.max(1, Number(process.argv[2]) || 1);
const LABEL = process.argv[3] || 'run';
const wait = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

const OBSERVE = `(()=>{if(window.__shiftLog)return;window.__shiftLog=[];
  const name=n=>{if(!n||!n.nodeType)return '?';const e=n.nodeType===1?n:n.parentElement;if(!e)return '#text';return (e.tagName||'').toLowerCase()+(e.id?'#'+e.id:'')+(e.className&&typeof e.className==='string'?'.'+e.className.trim().split(/\\s+/).slice(0,2).join('.'):'');};
  const r=x=>x?[Math.round(x.x),Math.round(x.y),Math.round(x.width),Math.round(x.height)]:null;
  try{new PerformanceObserver(l=>{for(const e of l.getEntries())window.__shiftLog.push({t:Math.round(e.startTime),v:+e.value.toFixed(4),src:(e.sources||[]).map(s=>({n:name(s.node),from:r(s.previousRect),to:r(s.currentRect)}))});}).observe({type:'layout-shift',buffered:true});}catch(err){window.__shiftLog.push({err:String(err)});}
})()`;

const SAMPLE = `(()=>{const c=id=>{const b=document.getElementById(id);if(!b)return null;const r=b.getBoundingClientRect();return r.width>0?[Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)]:null};
  return {t:Math.round(performance.now()),s:c('home-create-session'),g:c('home-create-group')}})()`;

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'home-shift-'));
  const data = path.join(root, 'data'), home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ version: 1, sessions: [] }));
  const hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'home-shift-' + LABEL, extraEnv: {
    CLAUDE_HUB_E2E: '1', CLAUDE_HUB_HOME_DIR: home, HOME: home, USERPROFILE: home, CLAUDE_HUB_E2E_FAKE_HOME: '1' } });
  const result = { label: LABEL, rate: RATE };
  try {
    const c = await connectFirstPage(hub, t => t.type === 'page' && /renderer[\\/]index\.html/.test(t.url));
    if (RATE > 1) await c.send('Emulation.setCPUThrottlingRate', { rate: RATE });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: Number(process.env.HOME_SHIFT_H) || 900, deviceScaleFactor: 1, mobile: false });
    await c.eval(OBSERVE).catch(() => {});
    const t0 = Date.now();
    let first = null;
    while (Date.now() - t0 < 90000) {
      first = await c.eval(SAMPLE).catch(() => null);
      if (first && first.s) break;
      await wait(10);
    }
    if (!first || !first.s) throw new Error('首页按钮没出现');
    const start = Date.now();
    const samples = [];
    for (let k = 0; k <= 50; k++) {
      const due = start + k * 100;
      if (Date.now() < due) await wait(due - Date.now());
      const s = await c.eval(SAMPLE).catch(() => null);
      if (s) samples.push({ ms: Date.now() - start, s: s.s, g: s.g });
    }
    const moves = [];
    let prev = samples[0];
    let maxDrift = 0;
    for (const x of samples) {
      if (x.s && samples[0].s) maxDrift = Math.max(maxDrift, Math.abs(x.s[0] - samples[0].s[0]) + Math.abs(x.s[1] - samples[0].s[1]));
      if (JSON.stringify([x.s, x.g]) !== JSON.stringify([prev.s, prev.g])) moves.push({ ms: x.ms, from: prev.s, to: x.s, group: x.g });
      prev = x;
    }
    // 第一次见到的位置被「新建群聊」占了，就是误点风险。
    const firstPoint = samples[0].s;
    const finalGroup = samples[samples.length - 1].g;
    const g = samples[samples.length - 1];
    result.misclickRisk = !!(firstPoint && finalGroup && g && Math.abs(firstPoint[1] - finalGroup[1]) < 40 && Math.abs(firstPoint[0] - finalGroup[0]) < 200);
    Object.assign(result, { firstSeenAfterMs: start - t0, first: samples[0], last: samples[samples.length - 1], moves, maxDrift });
    result.shifts = (await c.eval('window.__shiftLog').catch(() => [])).filter(e => e.err || e.v >= 0.001).slice(0, 40);
    if (process.env.HOME_SHIFT_SAMPLES) result.samples = samples;
    if (process.env.HOME_SHIFT_FULL) {
      result.full = await c.eval(`(()=>{const sec=document.getElementById('home-recent');if(sec){sec.hidden=false;
        sec.innerHTML='<h2>接着做</h2><div class="home-recent-list">'+[1,2,3,4].map(i=>'<button type="button" class="home-recent-row"><span class="home-recent-dot"></span><span class="home-recent-title">示例会话 '+i+'</span><span class="home-recent-meta">D:/work · 5 分钟前</span></button>').join('')+'</div>';}
        const body=document.querySelector('.home-welcome-body'),wel=document.querySelector('.home-welcome');
        const kids=[...body.children].filter(k=>k.getBoundingClientRect().height>0);const last=kids[kids.length-1];
        return {kids:kids.map(k=>k.id||k.className),contentBottom:Math.round(last.getBoundingClientRect().bottom),visibleBottom:Math.round(wel.getBoundingClientRect().bottom)}})()`).catch(e => 'err ' + e.message);
    }
    if (process.env.HUB_CAPTURE_DIR) {
      const shot = path.join(process.env.HUB_CAPTURE_DIR, `20261204-首页跳动-${LABEL}.png`);
      fs.writeFileSync(shot, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      result.shot = shot;
    }
    console.log('RESULT ' + JSON.stringify(result));
  } finally { await gracefulQuit(hub).catch(e => console.log('teardown', e.message)); }
})().catch(e => { console.error(e); process.exitCode = 1; });
