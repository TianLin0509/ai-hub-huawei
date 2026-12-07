'use strict';
// RSI r6 X3（#574 同类）真实界面点测：隔离 Hub（后台窗口）+ 模拟 CodeAgent，不调模型。
//   ① 会话右键 →「加入群聊…」浮层菜单；② 输入框选中文字右键（选中文字菜单）；③ 网址链接右键（路径链接菜单）。
//   每个菜单在 1280×680（1080p 屏 150% 缩放）和 1280×300（很矮的窗口）下，分别在右下角、中部右键，
//   检查菜单整体在窗口内、第一项与最后一项都点得到（elementFromPoint 命中）。终端图片预览浮窗由单测覆盖。
// 用法：node tests/e2e-rsi-r6-x3-menus-viewport-cdp.js   截图目录用 HUB_E2E_ARTIFACT_DIR 指定；SHOT_TAG 区分改前改后
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'x3-menus-vp-e2e-'));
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
  const hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'x3-menus-vp', windowMode: 'background', extraEnv: {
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
    // 真实的输入框（带选中文字）与网址链接，铺满窗口但几乎透明，供在任意位置右键
    await c.eval(`(()=>{const t=document.createElement('textarea');t.id='x3-probe-input';t.value='一段要复制的文字 selected text';t.style.cssText='position:fixed;left:0;top:0;width:100vw;height:100vh;opacity:0.01;z-index:1;display:none';document.body.appendChild(t);
      const a=document.createElement('a');a.id='x3-probe-link';a.href='https://example.com/x3';a.textContent='link';a.style.cssText='position:fixed;left:0;top:0;width:100vw;height:100vh;opacity:0.01;z-index:1;display:none';document.body.appendChild(a);})()`);
    const hideProbes = `document.getElementById('x3-probe-input').style.display='none';document.getElementById('x3-probe-link').style.display='none';`;
    const closeAll = async () => { await c.eval(`document.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));document.dispatchEvent(new MouseEvent('click',{bubbles:true}));document.querySelectorAll('.mr-quote-menu').forEach(m=>m.remove());${hideProbes}`); await sleep(150); };
    const kinds = {
      group: { sel: '.mr-quote-menu', items: '.mr-quote-menu-item', open: async (x, y) => {
        await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(row)});e.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:${x},clientY:${y},button:2}));})()`);
        await sleep(200);
        await c.eval(`document.querySelector('#context-menu [data-action="join-group"]').click()`);
      } },
      selection: { sel: '#card-selection-context-menu', items: '[data-action]', open: async (x, y) => {
        await c.eval(`(()=>{const t=document.getElementById('x3-probe-input');t.style.display='block';t.focus();t.setSelectionRange(0,t.value.length);t.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:${x},clientY:${y},button:2}));t.style.display='none';})()`);
      } },
      link: { sel: '#path-link-context-menu', items: '[data-action]', open: async (x, y) => {
        await c.eval(`(()=>{const a=document.getElementById('x3-probe-link');a.style.display='block';a.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:${x},clientY:${y},button:2}));a.style.display='none';})()`);
      } },
    };
    const cases = [
      { w: 1280, h: 680, at: 'corner' },
      { w: 1280, h: 300, at: 'corner' },
      { w: 1280, h: 300, at: 'middle' },
    ];
    for (const [kind, k0] of Object.entries(kinds)) for (const k of cases) {
      await c.send('Emulation.setDeviceMetricsOverride', { width: k.w, height: k.h, deviceScaleFactor: 1, mobile: false });
      await sleep(300);
      await closeAll();
      // 会话行在底部状态栏（约 40px，层级高于群聊浮层）之上，右键点不到状态栏里；群聊浮层就出在右键点，角落用例取状态栏上沿。
      const bottomY = kind === 'group' ? k.h - 50 : k.h - 6;
      const x = k.at === 'corner' ? k.w - 6 : Math.round(k.w / 2), y = k.at === 'corner' ? bottomY : Math.round(k.h / 2);
      await k0.open(x, y);
      await sleep(300);
      const probe = `(()=>{const m=[...document.querySelectorAll(${JSON.stringify(k0.sel)})].find(e=>getComputedStyle(e).display!=='none'&&e.getBoundingClientRect().height>0);if(!m)return null;
        const r=m.getBoundingClientRect();const vis=[...m.querySelectorAll(${JSON.stringify(k0.items)})].filter(b=>!b.hidden&&b.style.display!=='none'&&b.getBoundingClientRect().height>0);
        const hit=b=>{const q=b.getBoundingClientRect();const el=document.elementFromPoint(q.left+q.width/2,q.top+q.height/2);return el===b||b.contains(el);};
        const first=vis[0],last=vis[vis.length-1];const fq=first.getBoundingClientRect();const fb=document.elementFromPoint(fq.left+fq.width/2,fq.top+fq.height/2);const blocker=fb&&!(fb===first||first.contains(fb))?(fb.id||String(fb.className)).slice(0,60)+'|z'+getComputedStyle(fb.closest('[style],[id],[class]')||fb).zIndex:'';const firstHit=hit(first);last.scrollIntoView({block:'nearest'});const lastHit=hit(last);m.scrollTop=0;
        return {top:Math.round(r.top),bottom:Math.round(r.bottom),left:Math.round(r.left),right:Math.round(r.right),height:Math.round(r.height),items:vis.length,
          blocker,first:first.textContent.trim().slice(0,20),last:last.textContent.trim().slice(0,20),firstHit,lastHit,scroll:m.scrollHeight>m.clientHeight+1,vw:innerWidth,vh:innerHeight}})()`;
      const m = await wait(() => c.eval(probe), `${kind} menu open`, 15000);
      const inside = m.top >= 0 && m.left >= 0 && m.bottom <= m.vh && m.right <= m.vw;
      const pass = inside && m.firstHit && m.lastHit;
      if (!pass) failed++;
      const name = `20261208-rsi-r6-x3-574-${TAG}-${kind}-${k.w}x${k.h}-${k.at}.png`;
      const image = await c.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(OUT, name), Buffer.from(image.data, 'base64'));
      results.push({ kind, viewport: `${k.w}x${k.h}`, at: k.at, click: [x, y], ...m, inside, pass, shot: path.join(OUT, name) });
      console.log((pass ? 'PASS ' : 'FAIL ') + JSON.stringify(results[results.length - 1]));
    }
    fs.writeFileSync(path.join(OUT, `20261208-rsi-r6-x3-574-${TAG}.json`), JSON.stringify(results, null, 2));
    console.log(failed ? `FAILED ${failed}` : 'ALL PASS');
  } finally {
    await gracefulQuit(hub).catch(error => console.error('quit:', error.message));
  }
  return failed;
}
run().then(f => process.exit(f ? 1 : 0), error => { console.error('FAIL', error && error.stack || error); process.exit(1); });
