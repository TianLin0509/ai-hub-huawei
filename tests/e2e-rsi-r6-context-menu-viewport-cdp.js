'use strict';
// #574 真实界面点测：隔离 Hub（后台窗口）+ 模拟 CodeAgent，不调模型。
//   建一个会话 → 在多种窗口尺寸下右键侧栏会话（在窗口中下部位置右键），
//   检查菜单整体在窗口内、第一项与最后一项都点得到（elementFromPoint 命中），菜单比窗口高时出现内部滚动。
//   1280×680 = 1920×1080 屏 150% 缩放后的实际视口（#574 现场），1280×480 用来验证超高滚动。
// 用法：node tests/e2e-rsi-r6-context-menu-viewport-cdp.js   截图目录用 HUB_E2E_ARTIFACT_DIR 指定；SHOT_TAG 区分改前改后
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxmenu-vp-e2e-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal'), LOG = path.join(ROOT, 'fake.jsonl');
const OUT = process.env.HUB_E2E_ARTIFACT_DIR || path.join(ROOT, 'artifacts');
const TAG = process.env.SHOT_TAG || 'after';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
async function wait(fn, label, timeout = 60000) { const end = Date.now() + timeout; let last; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(150); } throw Error('Timeout ' + label + (last ? ': ' + last.message : '')); }

// 替身入口（同 tests/e2e-codeagent-lite-slash-cdp.js）：serve 交给假 serve，其余（--version、终端会话）交给号池替身。
function writeStandIn(root) {
  const dir = path.join(root, 'standin');
  fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json');
  fs.writeFileSync(providers, JSON.stringify({ providers: [{ id: 'w3', status: 'available',
    models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const js = path.join(dir, 'codeagent-standin-lite.js');
  fs.writeFileSync(js, `'use strict';
if (process.argv[2] === 'serve') {
  process.env.SERVE_FAKE_SESSION = '1';
  process.env.SERVE_FAKE_PROVIDERS = ${JSON.stringify(providers)};
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});
} else {
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
}
`);
  const cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(cmd, `@echo off
"${process.execPath}" "${js}" %*
`);
  return cmd;
}

async function run() {
  for (const dir of [DATA, WORK, PERSONAL, OUT]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  fs.writeFileSync(path.join(PERSONAL, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'fixture', expiresAt: Date.now() + 72 * 3600e3 } }));
  fs.writeFileSync(path.join(PERSONAL, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  const hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'ctxmenu-vp', windowMode: 'background', extraEnv: {
    AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: writeStandIn(ROOT), AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: LOG,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
  } });
  const c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
  const results = [];
  let failed = 0;
  try {
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait(() => c.eval('document.readyState==="complete"&&typeof selectSession==="function"'), 'app ready');
    const invoke = (channel, payload) => c.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)},${JSON.stringify(payload)})`);
    const created = await invoke('create-session', { kind: 'codeagent', opts: { cwd: WORK, title: 'menu probe', codeagentAccount: 'personal', codeagentRunMode: 'serve', explicitCodeagentLite: true } });
    assert.ok(created && created.id, JSON.stringify(created));
    await wait(async () => (await invoke('get-sessions')).find(s => s.id === created.id), 'session ready');
    const row = `.session-item[data-session-id=${JSON.stringify(created.id)}]`;
    await wait(() => c.eval(`!!document.querySelector(${JSON.stringify(row)})`), 'row visible');
    // 视口尺寸 + 右键位置（y 取窗口中下部：会话列表长时，用户右键的就是中下部那些行）
    const cases = [
      { w: 1920, h: 1080, yRatio: 0.6 },
      { w: 1440, h: 900, yRatio: 0.6 },
      { w: 1280, h: 680, yRatio: 0.55 },
      { w: 1280, h: 480, yRatio: 0.5 },
    ];
    for (const k of cases) {
      await c.send('Emulation.setDeviceMetricsOverride', { width: k.w, height: k.h, deviceScaleFactor: 1, mobile: false });
      await sleep(300);
      await c.eval(`document.dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
      const rr = await c.eval(`(()=>{const r=document.querySelector(${JSON.stringify(row)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
      const y = Math.round(k.h * k.yRatio), x = Math.round(rr.x);
      await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(row)});e.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:${x},clientY:${y},button:2}));})()`);
      await sleep(250);
      const probe = `(()=>{const m=document.getElementById('context-menu');if(m.style.display!=='block')return null;
        const r=m.getBoundingClientRect();const vis=[...m.querySelectorAll('.context-menu-item')].filter(b=>b.style.display!=='none'&&b.getBoundingClientRect().height>0);
        const hit=b=>{const q=b.getBoundingClientRect();const el=document.elementFromPoint(q.left+q.width/2,q.top+q.height/2);return el===b||b.contains(el);};
        const first=vis[0],last=vis[vis.length-1];
        const firstHit=hit(first);last.scrollIntoView({block:'nearest'});const lastHit=hit(last);const lq=last.getBoundingClientRect();const bl=document.elementFromPoint(lq.left+lq.width/2,lq.top+lq.height/2);const blocker=lastHit?'':(bl?(bl.id||bl.className||bl.tagName)+'':'none');const chain=[];for(let a=m.parentElement;a&&a!==document.body;a=a.parentElement){const cs=getComputedStyle(a);if(cs.zIndex!=='auto'||cs.transform!=='none'||cs.contain!=='none'||cs.filter!=='none')chain.push((a.id||a.className)+':z'+cs.zIndex+':t'+cs.transform.slice(0,10)+':c'+cs.contain);}m.scrollTop=0;
        return {top:Math.round(r.top),bottom:Math.round(r.bottom),left:Math.round(r.left),right:Math.round(r.right),height:Math.round(r.height),items:vis.length,
          first:first.textContent,last:last.textContent,firstHit,lastHit,blocker,chain,scroll:m.scrollHeight>m.clientHeight+1,vw:innerWidth,vh:innerHeight}})()`;
      const m = await wait(() => c.eval(probe), 'menu open');
      const inside = m.top >= 0 && m.left >= 0 && m.bottom <= m.vh && m.right <= m.vw;
      const pass = inside && m.firstHit && m.lastHit;
      if (!pass) failed++;
      const name = `20261207-rsi-r6-574-${TAG}-${k.w}x${k.h}.png`;
      const image = await c.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(OUT, name), Buffer.from(image.data, 'base64'));
      results.push({ viewport: `${k.w}x${k.h}`, clickY: y, ...m, inside, pass, shot: path.join(OUT, name) });
      console.log((pass ? 'PASS ' : 'FAIL ') + JSON.stringify(results[results.length - 1]));
      await c.eval(`document.dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
    }
    fs.writeFileSync(path.join(OUT, `20261207-rsi-r6-574-${TAG}.json`), JSON.stringify(results, null, 2));
    console.log(failed ? `FAILED ${failed}` : 'ALL PASS');
  } finally {
    await gracefulQuit(hub).catch(error => console.error('quit:', error.message));
  }
  return failed;
}
run().then(f => process.exit(f ? 1 : 0), error => { console.error('FAIL', error && error.stack || error); process.exit(1); });
