'use strict';
// 桌宠「总在最前」（2026-12-04）真 Hub + CDP，隔离数据、后台窗口：默认置顶且在复查；右键菜单有「总在最前」开关（默认开）
// 和「收起桌宠」；点开关关掉 → 普通窗口、不再复查、写进本机设置；再点打开 → 恢复置顶。
// 用法：node tests/e2e-pet-always-top-cdp.js <输出目录>
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const OUT = path.resolve(process.argv[2] || path.join(REPO, 'artifacts/pet-always-top-e2e'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const port = () => new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); s.on('error', reject); });
async function wait(fn, label, timeout = 25000) {
  const t0 = Date.now(); let last;
  while (Date.now() - t0 < timeout) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(150); }
  throw new Error('timeout: ' + label + ' ' + (last && last.message || ''));
}
const targets = base => new Promise((resolve, reject) => {
  http.get(base + '/json/list', res => { let b = ''; res.on('data', c => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }).on('error', reject);
});

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const ev = { version: require('../package.json').version, steps: [], errors: [], screenshots: [] };
  const step = (name, detail) => { ev.steps.push({ name, ...(detail ? { detail } : {}) }); console.log('✓', name, detail ? JSON.stringify(detail) : ''); };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-pet-top-'));
  const data = path.join(root, 'data'); fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'hub-pet.json'), JSON.stringify({ enabled: true, introduced: true, clickHinted: true, role: '01-cat', mode: 'gentle', optInV: 1 }));
  let hub = null;
  const pages = [];
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await port(), label: 'pet-top', windowMode: 'background', extraEnv: {
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_WELINK_CLI: path.join(REPO, 'tests/fixtures/welink-cli-standin.js'),
    } });
    const mainPage = await connectFirstPage(hub, null, { waitMainMs: 40000 });
    const dbg = req => mainPage.eval(`ipcRenderer.invoke('hub-pet:debug', ${JSON.stringify(req)})`);
    await wait(() => dbg({ op: 'state' }), 'pet debug');
    await dbg({ op: 'override', idleSec: 0, running: 0, sessions: [], fullscreen: false, meeting: false, virtual: true });
    const attach = async (re, label) => {
      const t = await wait(async () => (await targets(hub.cdpHttpBase)).find(x => re.test(x.url)), label);
      const c = await connectCDP(t.webSocketDebuggerUrl); pages.push(c);
      await c.send('Runtime.enable');
      c.ws.on('message', raw => { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.errors.push(label + ': ' + m.params.exceptionDetails.text); });
      return c;
    };
    const pet = await attach(/hub-pet\/pet\.html/, 'pet');
    const json = (c, expr) => c.eval(`JSON.stringify(${expr})`).then(JSON.parse);
    const mouse = async (c, x, y, button = 'left') => {
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: 1 });
      await sleep(40);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1 });
    };
    const center = (c, sel) => json(c, `(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await sleep(1500);

    const st0 = await dbg({ op: 'state' });
    // 隔离测试的窗口沙箱（core/e2e-desktop-sandbox.js）把 setAlwaysOnTop / moveTop 换成空操作，免得测试窗口盖住正在打字的人；
    // 所以这里核对的是「想要置顶 + 在复查 + 没被误判为让位」，真实 z 序另用独立探针验证（见交付说明）。
    assert.deepEqual({ want: st0.top.want, watching: st0.top.watching, blocked: st0.top.blocked, error: st0.top.error }, { want: true, watching: true, blocked: false, error: '' });
    step('全新用户：桌宠默认总在最前，并在定时复查', st0.top);
    const body = await json(pet, `(()=>{const r=document.getElementById('body').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height*0.6}})()`);
    const openMenu = async () => {
      await pet.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: body.x, y: body.y, button: 'right', clickCount: 1 });
      await pet.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: body.x, y: body.y, button: 'right', clickCount: 1 });
    };
    await openMenu();
    const menu = await attach(/hub-pet\/pet-menu\.html/, 'menu');
    await wait(() => menu.eval(`document.getElementById('always-top') && document.getElementById('always-top').getAttribute('aria-checked') === 'true'`), 'toggle on by default');
    assert.equal(await menu.eval(`!!document.getElementById('hide-pet')`), true, '收起桌宠 is there');
    const stMenu = await dbg({ op: 'state' });
    assert.equal(stMenu.top.blocked, true, 'menu open: the pet yields so the menu stays above');
    await menu.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 226, g: 232, b: 240, a: 1 } });
    await menu.eval(`document.documentElement.style.backgroundColor=document.body.style.backgroundColor='#e2e8f0'`);
    const size = await json(menu, '({width: innerWidth, height: innerHeight})');
    const shot = await menu.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, ...size, scale: 2 } });
    fs.writeFileSync(path.join(OUT, 'm3-08-右键总在最前.png'), Buffer.from(shot.data, 'base64')); ev.screenshots.push('m3-08-右键总在最前.png');
    step('右键菜单有「总在最前」（默认勾上）和「收起桌宠」；菜单开着时桌宠让位');

    // 2026-12-10：「总在最前」收进「说话 ›」二级菜单，悬停那一行就弹出
    const talkRow = await center(menu, '#talk-row');
    await menu.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: talkRow.x, y: talkRow.y });
    await wait(() => menu.eval(`!document.getElementById('fly-talk').hidden`), 'talk flyout');
    const toggle = await center(menu, '#always-top');
    await mouse(menu, toggle.x, toggle.y);
    await wait(async () => { const s = await dbg({ op: 'state' }); return s.top.want === false && s.top.watching === false; }, 'turned off');
    const saved = JSON.parse(fs.readFileSync(path.join(data, 'hub-pet.json'), 'utf8'));
    assert.equal(saved.alwaysTop, false);
    await wait(() => menu.eval(`document.getElementById('always-top').getAttribute('aria-checked') === 'false'`), 'toggle shows off');
    step('取消勾选：桌宠变回普通窗口、停止复查，设置写进本机');
    await mouse(menu, toggle.x, toggle.y);
    await wait(async () => { const s = await dbg({ op: 'state' }); return s.top.want && s.top.watching; }, 'turned back on');
    step('再勾上：恢复总在最前');
    assert.equal(ev.errors.length, 0, 'no page exceptions: ' + ev.errors.join('; '));
    ev.ok = true;
  } catch (error) {
    ev.ok = false; ev.failure = error.stack || String(error);
    console.error(error);
  } finally {
    for (const c of pages) { try { c.close(); } catch (_) {} }
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(OUT, 'evidence-always-top.json'), JSON.stringify(ev, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
  }
  process.exitCode = ev.ok ? 0 : 1;
}
main();
