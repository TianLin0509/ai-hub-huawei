'use strict';
// 桌宠每日提醒 + 待办紧急程度/拖拽（2026-12-04）真 Hub + CDP，隔离数据、后台窗口，按真实路径走：
// 右键桌宠「每日提醒…」→ 助理页上弹出小面板（助理功能没开也能用）→ 加两条（其中一条 1～2 分钟后）→
// 到点桌宠气泡带「知道了 / 10 分钟后」→ 点「知道了」→ 双击桌宠开待办 → 点圆点标红/黄 → 鼠标拖动把第一条拖到最后 → Alt+↑ 再挪一位。
// 用法：node tests/e2e-pet-daily-cdp.js <输出目录>
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const OUT = path.resolve(process.argv[2] || path.join(REPO, 'artifacts/pet-daily-e2e'));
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
function findFile(dir, name) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return p;
    if (e.isDirectory()) { const hit = findFile(p, name); if (hit) return hit; }
  }
  return null;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const ev = { version: require('../package.json').version, steps: [], errors: [], screenshots: [] };
  const step = (name, detail) => { ev.steps.push({ name, ...(detail ? { detail } : {}) }); console.log('✓', name, detail ? JSON.stringify(detail) : ''); };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-pet-daily-'));
  const data = path.join(root, 'data'); fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'hub-pet.json'), JSON.stringify({ enabled: true, introduced: true, clickHinted: true, role: '01-cat', mode: 'gentle', optInV: 1 }));
  let hub = null;
  const pages = [];
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await port(), label: 'pet-daily', windowMode: 'background', extraEnv: {
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_WELINK_CLI: path.join(REPO, 'tests/fixtures/welink-cli-standin.js'),
    } });
    const mainPage = await connectFirstPage(hub, null, { waitMainMs: 40000 });
    await mainPage.send('Runtime.enable');
    mainPage.ws.on('message', raw => { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.errors.push('main: ' + m.params.exceptionDetails.text); });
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
    const shot = async (c, name, { bg = '#e2e8f0', clip = null } = {}) => {
      if (bg) {
        await c.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 226, g: 232, b: 240, a: 1 } });
        await c.eval(`document.documentElement.style.backgroundColor=document.body.style.backgroundColor=${JSON.stringify(bg)}`);
      }
      const size = clip || await json(c, '({x: 0, y: 0, width: innerWidth, height: innerHeight})');
      const r = await c.send('Page.captureScreenshot', { format: 'png', clip: { ...size, scale: bg ? 2 : 1 } });
      fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(r.data, 'base64')); ev.screenshots.push(name + '.png');
    };
    const mouse = async (c, x, y, button = 'left') => {
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: 1 });
      await sleep(40);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1 });
    };
    const center = (c, sel) => json(c, `(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    const type = async (c, text) => {
      await c.send('Input.insertText', { text });
      await sleep(250);
      for (const t of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type: t, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    };
    await sleep(1500);
    const body = await json(pet, `(()=>{const r=document.getElementById('body').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height*0.6}})()`);

    // 1. 右键桌宠 → 「每日提醒…」
    await pet.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: body.x, y: body.y, button: 'right', clickCount: 1 });
    await pet.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: body.x, y: body.y, button: 'right', clickCount: 1 });
    const menu = await attach(/hub-pet\/pet-menu\.html/, 'menu');
    const labels = await wait(async () => { const l = await json(menu, `[...document.querySelectorAll('#quick .item .txt')].map(e=>e.textContent)`); return l.length ? l : null; }, 'menu items');
    assert.deepEqual(labels.slice(0, 2), ['待办', '每日提醒…']);   // 2026-12-10：「添加待办」并成「待办」行右边的 +
    await sleep(250);
    await shot(menu, 'm3-01-桌宠右键入口');
    const dailyItem = await center(menu, '#quick > :nth-child(2)');
    await mouse(menu, dailyItem.x, dailyItem.y);
    await mainPage.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait(() => mainPage.eval(`!!document.querySelector('#company-assistant-page:not([hidden]) [data-slot="panel"][data-kind="daily"] .cad')`), 'daily panel on assistant page');
    await wait(() => mainPage.eval(`!!document.querySelector('.cad [data-f="title"]')`), 'empty state opens the form');
    step('右键「每日提醒…」打开助理页上的小面板，第一次就直接给出填写框', { labels: labels.slice(0, 4) });

    // 2. 填两条：工作日 17:30 写日报；今天（自选当天星期）1～2 分钟后 喝口水
    const setForm = async (title, time) => mainPage.eval(`(()=>{const t=document.querySelector('.cad [data-f="title"]'), h=document.querySelector('.cad [data-f="time"]'); t.value=${JSON.stringify(title)}; h.value=${JSON.stringify(time)}; return true})()`);
    const clickMain = async sel => { const p = await center(mainPage, sel); await mouse(mainPage, p.x, p.y); };
    await setForm('写日报', '17:30');
    await clickMain('.cad [data-d="save"]');
    await wait(() => mainPage.eval(`document.querySelectorAll('.cad-row').length === 1`), 'first rule saved');
    await clickMain('.cad [data-d="new"]');
    const d = new Date(), soon = new Date(d.getTime() + (d.getSeconds() < 40 ? 60000 : 120000));
    const hhmm = String(soon.getHours()).padStart(2, '0') + ':' + String(soon.getMinutes()).padStart(2, '0');
    await setForm('起来走走，喝口水', hhmm);
    await clickMain('.cad [data-d="preset"][data-v="custom"]');
    await sleep(150);
    // 「自选」后先清掉默认的周一到周五，再只选今天这一天
    for (const day of [1, 2, 3, 4, 5]) if (day !== soon.getDay()) await clickMain(`.cad [data-d="day"][data-v="${day}"]`);
    if (![1, 2, 3, 4, 5].includes(soon.getDay())) await clickMain(`.cad [data-d="day"][data-v="${soon.getDay()}"]`);
    await sleep(150);
    await shot(mainPage, 'm3-02-每日提醒面板-填写', { bg: null });
    // 在内容框里连按两下回车：保存中再按不重复新建
    await mainPage.eval(`document.querySelector('.cad [data-f="title"]').focus()`);
    for (let i = 0; i < 2; i++) for (const t of ['keyDown', 'keyUp']) await mainPage.send('Input.dispatchKeyEvent', { type: t, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, ...(t === 'keyDown' ? { text: String.fromCharCode(13) } : {}) });
    await wait(() => mainPage.eval(`document.querySelectorAll('.cad-row').length === 2 && !document.querySelector('.cad-form')`), 'second rule saved');
    const rows = await json(mainPage, `[...document.querySelectorAll('.cad-row')].map(r=>r.innerText.replace(/\\s+/g,' ').trim())`);
    await sleep(200);
    await shot(mainPage, 'm3-03-每日提醒面板-列表', { bg: null });
    const file = await wait(() => findFile(data, 'pet-reminders.json'), 'pet-reminders.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    await sleep(600);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).daily.length, 2, 'double Enter creates one rule');
    step('面板里加了两条（工作日 17:30、自选今天 ' + hhmm + '），列表显示重复方式和下次时间；写进桌宠提醒文件', { rows });
    // 暂停开关：关上再打开
    await clickMain('.cad-row:nth-child(1) .cad-switch input');
    await wait(() => mainPage.eval(`document.querySelector('.cad-row:nth-child(1)').classList.contains('off')`), 'paused');
    await clickMain('.cad-row:nth-child(1) .cad-switch input');
    await wait(() => mainPage.eval(`!document.querySelector('.cad-row:nth-child(1)').classList.contains('off')`), 'resumed');
    step('开关可暂停 / 恢复');
    const escKey = async c => { for (const t of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type: t, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }); };
    // 焦点不在页面里也能 Esc 关
    await mainPage.eval(`document.activeElement && document.activeElement.blur(); document.body.focus(); true`);
    await escKey(mainPage);
    await wait(() => mainPage.eval(`document.querySelector('[data-slot="panel"]').hidden`), 'Esc closes panel without focus');
    // 关掉后打开设置、点保存：每日面板的事件不残留到设置页
    await clickMain('.ca-head [data-ca="settings"]');
    await wait(() => mainPage.eval(`document.querySelector('[data-slot="panel"]').dataset.kind === 'settings'`), 'settings open');
    const saveBtn = await mainPage.eval(`!!document.querySelector('[data-slot="panel"] [data-x="save"]')`);
    if (saveBtn) { await clickMain('[data-slot="panel"] [data-x="save"]'); await sleep(800); }
    await escKey(mainPage);
    step('Esc 无焦点也能关；关后打开设置并保存，每日面板事件不残留', { settingsSaveClicked: saveBtn });
    // 助理页页头的入口也在
    assert.equal(await mainPage.eval(`!!document.querySelector('.ca-head [data-ca="daily"]')`), true);

    // 3. 到点：桌宠气泡「知道了 / 10 分钟后」
    const chips = await wait(async () => { const c = await json(pet, `[...document.querySelectorAll('#bubble-chips .chip')].map(e=>e.textContent)`); return c.length ? c : null; }, 'daily bubble', 180000);
    assert.deepEqual(chips, ['知道了', '10 分钟后']);
    const bubbleText = await pet.eval(`document.getElementById('bubble') ? document.getElementById('bubble').innerText : ''`);
    await sleep(400);
    await shot(pet, 'm3-04-到点气泡');
    const known = await center(pet, '#bubble-chips .chip:nth-child(1)');
    await mouse(pet, known.x, known.y);
    await wait(() => JSON.parse(fs.readFileSync(file, 'utf8')).items.some(x => x.daily && x.state === 'acknowledged'), 'acknowledged');
    step('到点桌宠气泡带「知道了 / 10 分钟后」，点「知道了」完成这一次', { bubbleText: bubbleText.slice(0, 60) });

    // 4. 双击开待办：三条 → 标红、标黄 → 拖第一条到最后 → Alt+↑
    await mouse(pet, body.x, body.y); await sleep(120); await mouse(pet, body.x, body.y);
    const card = await attach(/hub-pet\/pet-todo\.html/, 'todo card');
    const cdbg = () => json(card, 'window.__hubPetTodoDebug()');
    await wait(async () => (await card.eval('document.activeElement && document.activeElement.id')) === 'input', 'card input');
    for (const t of ['交周报', '订会议室', '回评审意见']) await type(card, t);
    await wait(async () => (await cdbg()).state.today.length >= 3, '3 todos');
    const titles = async () => (await cdbg()).state.today.map(x => x.title);
    const order0 = await titles();
    const dot = async (title, times) => {
      for (let i = 0; i < times; i++) {
        const p = await json(card, `(()=>{const li=[...document.querySelectorAll('#today .trow')].find(r=>r.innerText.includes(${JSON.stringify(title)}));const r=li.querySelector('.urg').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
        await mouse(card, p.x, p.y); await sleep(250);
      }
    };
    // 交周报：两下连点（不等主进程回来），应走两档到红灯
    { const p = await json(card, `(()=>{const li=[...document.querySelectorAll('#today .trow')].find(r=>r.innerText.includes('交周报'));const r=li.querySelector('.urg').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await mouse(card, p.x, p.y); await mouse(card, p.x, p.y); await sleep(300); }
    await dot('回评审意见', 1);
    await wait(async () => { const s = (await cdbg()).state.today; return s.find(x => x.title === '交周报').urgency === 'red' && s.find(x => x.title === '回评审意见').urgency === 'yellow'; }, 'urgency saved');
    // 鼠标拖：按住第一行，慢慢拖到最后一行下方
    const box = await json(card, `(()=>{const rs=[...document.querySelectorAll('#today .trow')].map(r=>r.getBoundingClientRect());return {x:rs[0].x+rs[0].width*0.6,y0:rs[0].y+rs[0].height/2,y1:rs[rs.length-1].bottom-2}})()`);
    await card.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y0 });
    await card.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y0, button: 'left', clickCount: 1 });
    for (let y = box.y0; y <= box.y1; y += 6) { await card.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y, button: 'left', buttons: 1 }); await sleep(16); }
    const midDrag = await card.eval(`!!document.querySelector('.trow.dragging') && document.querySelector('.card').classList.contains('sorting')`);
    await shot(card, 'm3-05-待办拖动中');
    await card.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y1, button: 'left', clickCount: 1 });
    const moved = order0.slice(1).concat(order0[0]);
    await wait(async () => JSON.stringify(await titles()) === JSON.stringify(moved), 'drag to bottom');
    step('点圆点切到红 / 黄；鼠标把第一条拖到最后，拖动中这一行高亮当占位', { before: order0, after: moved, placeholderShown: midDrag });
    // 键盘：聚焦最后一行，Alt+↑
    await card.eval(`document.querySelector('#today .trow:last-child').focus()`);
    for (const t of ['keyDown', 'keyUp']) await card.send('Input.dispatchKeyEvent', { type: t, key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, modifiers: 1 });
    const keyed = moved.slice(0, -2).concat(moved.at(-1), moved.at(-2));
    await wait(async () => JSON.stringify(await titles()) === JSON.stringify(keyed), 'alt+up');
    await sleep(300);
    await shot(card, 'm3-06-待办三色与排序后');
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8')).items.filter(x => x.todo && x.state === 'delivered').sort((a, b) => a.order - b.order).map(x => x.title);
    assert.deepEqual(persisted, keyed);
    step('Alt+↑ 上移一位；顺序和紧急程度都写进文件', { order: persisted });
    await card.eval('window.hubPetTodo.act({ type: "close" })');
    // 助理功能关着：从桌宠打开每日提醒 → 临时揭开；关掉面板后「未开启」提示层盖回去
    await mainPage.eval(`window.__optionalFeatures.set('assistant', false).then(() => true)`);
    await sleep(500);
    await mainPage.eval(`window.dispatchEvent(new CustomEvent('hub-pet:open-assistant', { detail: { source: 'pet', dailyReminders: true } })); true`);
    await wait(() => mainPage.eval(`!!document.querySelector('[data-slot="panel"][data-kind="daily"]:not([hidden]) .cad-row') && document.querySelector('#company-assistant-page .of-gate').hidden`), 'daily panel with gate off');
    await shot(mainPage, 'm3-07-助理未开启时的每日提醒', { bg: null });
    await escKey(mainPage);
    await wait(() => mainPage.eval(`!document.querySelector('#company-assistant-page .of-gate').hidden`), 'gate restored after close');
    await sleep(800);
    step('助理未开启时也能从桌宠打开每日提醒，关闭后「未开启」提示层盖回');
    assert.equal(ev.errors.length, 0, 'no page exceptions: ' + ev.errors.join('; '));
    ev.ok = true;
  } catch (error) {
    ev.ok = false; ev.failure = error.stack || String(error);
    console.error(error);
  } finally {
    for (const c of pages) { try { c.close(); } catch (_) {} }
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(OUT, 'evidence.json'), JSON.stringify(ev, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
  }
  process.exitCode = ev.ok ? 0 : 1;
}
main();
