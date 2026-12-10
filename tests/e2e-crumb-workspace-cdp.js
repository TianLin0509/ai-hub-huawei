'use strict';

// Issue #1008「每个对话需要有个地方显示所在工作区的目录」：隔离 Hub 真实鼠标操作。
// 1440 / 1280（宽导航）两种宽度下标题栏都看得到工作目录名；点开小菜单有完整路径、复制路径、在资源管理器中打开、文件管理；
// 「在资源管理器中打开」用一个不存在的目录走失败路径（不弹真实资源管理器窗口）：按钮变「重试」、留一行原因。不写系统剪贴板。
// 用法：node tests/e2e-crumb-workspace-cdp.js [截图目录]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-crumb-cwd-'));
const out = path.resolve(process.argv[2] || path.join('output', '20261211-crumb-workspace'));
fs.mkdirSync(out, { recursive: true });
const CWD = path.join(root, '20261211-演示项目-工作目录');
const MISSING = path.join(root, '20261211-已删除的目录');
fs.mkdirSync(CWD, { recursive: true });

let hub, c;
async function until(expr, ms = 15000, debug = '') {
  for (const t = Date.now(); Date.now() - t < ms;) { if (await c.eval(expr)) return; await sleep(100); }
  throw new Error('timeout: ' + expr + (debug ? ' | ' + j(await c.eval(debug)) : ''));
}
async function click(selector) {
  const p = await c.eval(`(()=>{const e=document.querySelector(${j(selector)});if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  assert.ok(p, 'missing ' + selector);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
  for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 });
}
async function shot(file) {
  const res = await c.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(out, file), Buffer.from(res.data, 'base64'));
  return path.join(out, file);
}
const crumbState = () => c.eval(`(()=>{const b=document.querySelector('#toolbar-crumb .crumb-workspace');if(!b)return null;
  const r=b.getBoundingClientRect();return {text:b.textContent,title:b.title,display:getComputedStyle(b).display,width:Math.round(r.width)}})()`);

async function main() {
  const ev = { out, shots: [] };
  const port = await new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port, label: 'crumb-cwd', windowMode: 'background', extraEnv: {
    CLAUDE_HUB_E2E: '1', CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude') } });
  c = await connectFirstPage(hub);
  await until('!!window.__hubE2E');
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await c.eval(`window.__hubE2E.addFakeSession({id:'crumb-cwd',kind:'claude',title:'Issue 1008 演示会话',cwd:${j(CWD)},status:'idle'})`);
  await c.eval(`window.__hubE2E.selectSession('crumb-cwd')`);
  await until(`document.querySelector('#toolbar-crumb')?.dataset.signature==='session:crumb-cwd'`, 15000, `document.querySelector('#toolbar-crumb')?.dataset.signature`);
  ev.hwShell = await c.eval(`document.documentElement.hasAttribute('data-hw-shell')`);

  // 1440：目录名显示，悬停提示是完整路径
  ev.at1440 = await crumbState();
  assert.equal(ev.at1440.text, path.basename(CWD));
  assert.notEqual(ev.at1440.display, 'none');
  assert.match(ev.at1440.title, new RegExp('工作目录：' + CWD.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')));

  // 点开小菜单
  await click('#toolbar-crumb .crumb-workspace'); await sleep(200);
  ev.menu = await c.eval(`(()=>{const m=document.querySelector('.crumb-workspace-menu');if(!m)return null;
    return {path:m.querySelector('.crumb-workspace-path')?.textContent,items:[...m.querySelectorAll('button')].map(b=>b.textContent)}})()`);
  assert.deepEqual(ev.menu, { path: CWD, items: ['复制路径', '在资源管理器中打开', '文件管理'] });
  // 同一会话的标题栏会被频繁重画（按钮换新）：菜单要一直开着、挂到新按钮上，不能一闪就没
  await c.eval(`document.querySelector('#toolbar-crumb .crumb-workspace')._e2eOld=1`);
  await sleep(1500);
  ev.menuSurvivesRepaint = await c.eval(`(()=>{const b=document.querySelector('#toolbar-crumb .crumb-workspace');
    return {open:!!document.querySelector('.crumb-workspace-menu'),rebuilt:b._e2eOld!==1,expanded:b.getAttribute('aria-expanded')}})()`);
  assert.equal(ev.menuSurvivesRepaint.open, true, j(ev.menuSurvivesRepaint));
  assert.equal(ev.menuSurvivesRepaint.expanded, 'true', j(ev.menuSurvivesRepaint));
  { // 鼠标移到菜单上再截图，悬停提示不挡菜单
    const p = await c.eval(`(()=>{const r=document.querySelector('.crumb-workspace-menu').getBoundingClientRect();return {x:r.x+r.width/2,y:r.bottom-12}})()`);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y }); await sleep(400);
  }
  ev.shots.push(await shot('20261211-plus5-6-session-cwd.png'));
  // Esc 收起
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await sleep(150);
  ev.escClosed = await c.eval(`!document.querySelector('.crumb-workspace-menu')`);
  assert.ok(ev.escClosed);

  // 1280 + 宽导航（以前这里整段藏掉）：仍显示，只截短
  // 走用户真实入口：「设置」菜单里的「导航显示文字」（宽导航）；hwRail 由导航实际宽度算出，直接改属性会被立刻改回
  await c.eval(`document.getElementById('options-rail-wide').click()`);
  await until(`document.documentElement.dataset.hwRail==='wide'`, 5000, `document.documentElement.dataset.hwRail`);
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }); await sleep(300);
  ev.at1280wide = await crumbState();
  assert.notEqual(ev.at1280wide.display, 'none');
  assert.ok(ev.at1280wide.width > 20 && ev.at1280wide.width <= 96 + 10, j(ev.at1280wide));
  ev.shots.push(await shot('20261211-plus5-6-session-cwd-1280.png'));
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }); await sleep(200);

  // 复审 P1：菜单开着时切会话，旧菜单要收起，不留指向上一个会话的浮层
  await c.eval(`window.__hubE2E.addFakeSession({id:'crumb-other',kind:'claude',title:'另一个会话',cwd:${j(root)},status:'idle'})`);
  await click('#toolbar-crumb .crumb-workspace'); await sleep(200);
  assert.ok(await c.eval(`!!document.querySelector('.crumb-workspace-menu')`));
  await c.eval(`window.__hubE2E.selectSession('crumb-other')`);
  await until(`document.querySelector('#toolbar-crumb')?.dataset.signature==='session:crumb-other'`);
  ev.switchClosedMenu = await c.eval(`document.querySelectorAll('.crumb-workspace-menu').length === 0`);
  assert.ok(ev.switchClosedMenu, '切会话后不留旧菜单');

  // 失败路径：目录已被删 → 「在资源管理器中打开」留原因、按钮变「重试」
  await c.eval(`window.__hubE2E.addFakeSession({id:'crumb-missing',kind:'claude',title:'目录已删的会话',cwd:${j(MISSING)},status:'idle'})`);
  await c.eval(`window.__hubE2E.selectSession('crumb-missing')`);
  await until(`document.querySelector('#toolbar-crumb')?.dataset.signature==='session:crumb-missing'`);
  await click('#toolbar-crumb .crumb-workspace'); await sleep(200);
  await click('.crumb-workspace-menu [data-crumb-action="reveal"]');
  await until(`/^重试/.test(document.querySelector('.crumb-workspace-menu [data-crumb-action="reveal"]')?.textContent||'')`, 10000,
    `document.querySelector('.crumb-workspace-menu [data-crumb-action="reveal"]')?.textContent`);
  ev.revealFail = await c.eval(`({btn:document.querySelector('.crumb-workspace-menu [data-crumb-action="reveal"]').textContent,
    reason:document.querySelector('.crumb-workspace-menu .crumb-workspace-err')?.textContent||''})`);
  assert.match(ev.revealFail.reason, /^打不开这个文件夹/);
  ev.shots.push(await shot('20261211-plus5-6-session-cwd-reveal-fail.png'));

  ev.passed = true;
  fs.writeFileSync(path.join(out, '20261211-plus5-6-evidence.json'), JSON.stringify(ev, null, 2));
  console.log(JSON.stringify(ev, null, 2));
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; })
  .finally(async () => { try { if (c) c.close?.(); if (hub) await gracefulQuit(hub); } catch {} try { fs.rmSync(root, { recursive: true, force: true }); } catch {} });
