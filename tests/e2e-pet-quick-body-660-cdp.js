'use strict';
// #660 回归（真 Hub + CDP，隔离数据）：鼠标停到身上冒出快捷钮后，核对快捷钮不压在「看得见的身体」上。
// 覆盖：内置形象 × 大小 0.6/1/1.6 × 不贴边/贴左/贴右（伸出 80、120）× 状态灯 1/7/20 盏（超过 6 盏点开展开）。
// 起因：同事反馈悬停时工具栏叠到桌宠身体正中间；快捷钮的避让清单只有状态灯和小圆点，头顶被挡时兜底位置可能落在身体上。
// 用法：node tests/e2e-pet-quick-body-660-cdp.js <输出目录> [--roles=01-cat] [--scales=1,1.6] [--counts=1,20] [--dot] [--shots=<前缀>] [--shotcase=<组名片段>]
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const OUT = path.resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : path.join(REPO, 'artifacts/pet-quick-body-660'));
const arg = k => (process.argv.find(a => a.startsWith('--' + k + '=')) || '').slice(k.length + 3);
const ROLES = arg('roles') ? arg('roles').split(',') : ['01-cat', '03-penguin'];
const SHOT_PREFIX = arg('shots');
const SHOT_CASE = arg('shotcase');   // 指定的这一组不论有没有重叠都截一张（改后对照用）
const WITH_DOT = process.argv.includes('--dot');   // 模拟小圆点亮着（未读 3 条）
const SCALES = arg('scales') ? arg('scales').split(',').map(Number) : [0.6, 1, 1.6];
const EDGES = [{ left: 0, right: 0 }, { left: 80, right: 0 }, { left: 120, right: 0 }, { left: 0, right: 80 }, { left: 0, right: 120 }];
const COUNTS = arg('counts') ? arg('counts').split(',').map(Number) : [1, 7, 20];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const port = () => new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); s.on('error', reject); });
async function wait(fn, label, timeout = 25000) {
  const t0 = Date.now(); let last;
  while (Date.now() - t0 < timeout) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(120); }
  throw new Error('timeout: ' + label + ' ' + (last && last.message || ''));
}
const targets = base => new Promise((resolve, reject) => {
  http.get(base + '/json/list', res => { let b = ''; res.on('data', c => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }).on('error', reject);
});

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const evidence = { version: require('../package.json').version, roles: ROLES, cases: [], overlaps: [], hidden: [], failures: [], errors: [], screenshots: [] };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-pet-660-'));
  const data = path.join(root, 'data'); fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'hub-pet.json'), JSON.stringify({ enabled: true, introduced: true, role: '01-cat', mode: 'gentle', showGrowth: true, optInV: 1 }));
  let hub = null, pet = null, mainPage = null;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await port(), label: 'pet-660', windowMode: 'background', extraEnv: {
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_WELINK_CLI: path.join(REPO, 'tests/fixtures/welink-cli-standin.js'),
    } });
    mainPage = await connectFirstPage(hub, null, { waitMainMs: 40000 });
    const dbg = req => mainPage.eval(`ipcRenderer.invoke('hub-pet:debug', ${JSON.stringify(req)})`);
    const settings = patch => mainPage.eval(`ipcRenderer.invoke('hub-pet:set-settings', ${JSON.stringify(patch)})`);
    await wait(() => dbg({ op: 'state' }), 'debug');
    await dbg({ op: 'override', idleSec: 0, running: 0, sessions: [], fullscreen: false, meeting: false, virtual: true });
    const target = await wait(async () => (await targets(hub.cdpHttpBase)).find(t => /hub-pet\/pet\.html/.test(t.url)), 'pet target');
    pet = await connectCDP(target.webSocketDebuggerUrl);
    await pet.send('Runtime.enable');
    pet.ws.on('message', raw => { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') evidence.errors.push(m.params.exceptionDetails.text); });
    const json = expr => pet.eval(`JSON.stringify(${expr})`).then(JSON.parse);
    const debug = () => json('window.__hubPetDebug()');
    const mouse = (x, y) => pet.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    const click = async (x, y) => { for (const type of ['mousePressed', 'mouseReleased']) await pet.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); };
    const shot = async name => {
      await pet.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 226, g: 232, b: 240, a: 1 } });
      await pet.eval(`document.documentElement.style.backgroundColor=document.body.style.backgroundColor='#e2e8f0'`);
      const size = await json('({w: innerWidth, h: innerHeight})');
      const r = await pet.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: size.w, height: size.h, scale: 2 } });
      const file = path.join(OUT, name + '.png');
      fs.writeFileSync(file, Buffer.from(r.data, 'base64')); evidence.screenshots.push(file);
    };

    for (const role of ROLES) for (const scale of SCALES) {
      await settings({ role, scale, mode: 'gentle' }); await sleep(1200);
      for (let i = 0; i < 3; i++) { await pet.eval('window.hubPet.dismiss()'); await sleep(250); }
      for (const edge of EDGES) for (const n of COUNTS) {
        const label = `${role} ×${scale} 伸出左${edge.left}/右${edge.right} ${n}灯`;
        try {
          await mouse(1, 1); await sleep(700);
          await dbg({ op: 'override', edge });
          const sessions = Array.from({ length: n }, (_, i) => ({ id: `q660-${n}-${i}`, title: '会话 ' + (i + 1) }));
          await dbg({ op: 'override', sessions, running: n }); await sleep(500);
          let lamps = await wait(async () => { const d = await debug(); return d.lamps && (n > 6 ? d.lamps.merged : d.lamps.items.length === n) && d.lamps; }, 'lamps ' + label, 10000);
          if (lamps.merged) {
            const c = await json('(()=>{const r=document.getElementById("lamps").getBoundingClientRect();return {x:(r.left+r.right)/2,y:(r.top+r.bottom)/2}})()');
            await click(c.x, c.y);
            lamps = await wait(async () => { const d = await debug(); return d.lamps && !d.lamps.merged && d.lamps.items.length > 6 && d.lamps; }, 'expand ' + label, 4000);
          }
          if (WITH_DOT) await pet.eval(`(()=>{const d=document.getElementById('dot');d.hidden=false;if(!d.textContent)d.textContent='3';})()`);
          const center = await json(`(()=>{const e=document.getElementById("body"),W=innerWidth;const l=e.offsetLeft,t=e.offsetTop,w=e.offsetWidth;
            const visL=${edge.left}+6,visR=W-${edge.right}-6;const x=Math.max(visL+w*.2,Math.min(visR-w*.2,l+w/2));return {x,y:t+w*.6}})()`);
          await mouse(center.x, center.y); await sleep(200); await mouse(center.x + 2, center.y);
          await wait(async () => (await debug()).quick, 'quick ' + label, 3000).catch(() => null);
          await sleep(350);
          const g = await json(`(()=>{const d=window.__hubPetDebug(),b=d.box||{left:0,right:0,top:0,bottom:0};
            const e=document.getElementById('body'),l=e.offsetLeft,t=e.offsetTop,w=e.offsetWidth,h=e.offsetHeight;
            const vb={left:Math.max(l+w*b.left,${edge.left}),right:Math.min(l+w*(1-b.right),innerWidth-${edge.right}),top:t+h*b.top,bottom:t+h*(1-b.bottom)};
            const q=document.getElementById('quick');const hidden=q.hidden||getComputedStyle(q).visibility==='hidden';
            const r=q.getBoundingClientRect();const qr={left:r.left,right:r.right,top:r.top,bottom:r.bottom};
            const ox=Math.min(qr.right,vb.right)-Math.max(qr.left,vb.left),oy=Math.min(qr.bottom,vb.bottom)-Math.max(qr.top,vb.top);
            return {hidden,quick:qr,col:q.classList.contains('col'),body:vb,overlap:!hidden&&ox>1&&oy>1?{w:ox,h:oy}:null,dots:!document.getElementById('dot').hidden}})()`);
          const rec = { label, role, scale, edge, n, dots: g.dots, hidden: g.hidden, col: g.col, quick: g.quick, body: g.body, overlap: g.overlap };
          evidence.cases.push(rec);
          console.log((g.overlap ? 'OVERLAP ' : g.hidden ? 'hidden  ' : 'ok      ') + label);
          if (g.overlap) { evidence.overlaps.push(rec); if (SHOT_PREFIX && evidence.overlaps.length <= 3) await shot(`${SHOT_PREFIX}-${evidence.overlaps.length}`); }
          if (SHOT_PREFIX && SHOT_CASE && label.includes(SHOT_CASE)) await shot(`${SHOT_PREFIX}-case`);
          if (g.hidden) evidence.hidden.push(label);
        } catch (e) { evidence.failures.push({ label, error: e.message }); }
      }
    }
  } catch (e) { evidence.errors.push(e.stack || String(e)); }
  finally {
    try { pet && pet.close(); } catch (_) {} try { mainPage && mainPage.close(); } catch (_) {}
    if (hub) evidence.cleanup = await gracefulQuit(hub);
    evidence.summary = { cases: evidence.cases.length, overlaps: evidence.overlaps.length, hidden: evidence.hidden.length, failures: evidence.failures.length, errors: evidence.errors.length };
    fs.writeFileSync(path.join(OUT, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ summary: evidence.summary, overlaps: evidence.overlaps.slice(0, 8).map(o => o.label + ' ' + JSON.stringify(o.overlap)), failures: evidence.failures.slice(0, 5), errors: evidence.errors.slice(0, 3), out: OUT }));
    if (evidence.overlaps.length || evidence.failures.length || evidence.errors.length) process.exitCode = 1;
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
