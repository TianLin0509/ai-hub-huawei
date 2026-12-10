'use strict';
// 桌宠右键菜单压缩（2026-12-10）真 Hub + CDP：隔离数据、后台窗口。右键桌宠 → 截主菜单 → 逐个悬停「状态 / 让助理帮我 / 说话 / 形象」截二级菜单 →
// 键盘上下 / 右进 / 左退 / 回车 / Esc → 开专注看「说话」行显示剩余分钟 → 手动选状态再恢复自动 → 暗色 → 靠屏幕右边打开时二级菜单换到左边。
// 用法：node tests/e2e-pet-menu-compact-cdp.js <输出目录> [--before]   （--before：只截主菜单，用来在旧版上截改前图）
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const OUT = path.resolve(process.argv[2] || path.join(REPO, 'artifacts/pet-menu-compact-e2e'));
const BEFORE = process.argv.includes('--before');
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
  const ev = { version: require('../package.json').version, before: BEFORE, steps: [], errors: [], screenshots: [], facts: {} };
  const step = (name, detail) => { ev.steps.push({ name, ...(detail ? { detail } : {}) }); console.log('✓', name, detail ? JSON.stringify(detail) : ''); };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-pet-menu-'));
  const data = path.join(root, 'data'); fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'hub-pet.json'), JSON.stringify({ enabled: true, introduced: true, clickHinted: true, role: '01-cat', mode: 'quiet', optInV: 1 }));
  let hub = null;
  const pages = [];
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await port(), label: 'pet-menu-compact', windowMode: 'background', extraEnv: {
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    } });
    const mainPage = await connectFirstPage(hub, null, { waitMainMs: 40000 });
    await mainPage.send('Runtime.enable');
    const dbg = req => mainPage.eval(`ipcRenderer.invoke('hub-pet:debug', ${JSON.stringify(req)})`);
    await wait(() => dbg({ op: 'state' }), 'pet debug');
    await dbg({ op: 'override', idleSec: 0, running: 0, sessions: [], fullscreen: false, meeting: false, virtual: true });
    // 造几条「没看的」：安静档下通知只进小圆点；之后切回温和档
    for (let i = 1; i <= 3; i++) await dbg({ op: 'notice', notice: { id: 'e2e-menu-' + i, kind: 'answer', notify: true, page: 'assistant', title: '助理答好了：第 ' + i + ' 问', text: '第 ' + i + ' 条的内容。' } });
    await dbg({ op: 'menu-act', act: { type: 'mode', mode: 'gentle' } });
    const attach = async (re, label) => {
      const t = await wait(async () => (await targets(hub.cdpHttpBase)).find(x => re.test(x.url)), label);
      const c = await connectCDP(t.webSocketDebuggerUrl); pages.push(c);
      await c.send('Runtime.enable');
      c.ws.on('message', raw => { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.errors.push(label + ': ' + m.params.exceptionDetails.text); });
      return c;
    };
    const pet = await attach(/hub-pet\/pet\.html/, 'pet');
    const json = (c, expr) => c.eval(`JSON.stringify(${expr})`).then(JSON.parse);
    const shot = async (c, name, clipSel) => {
      await c.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 226, g: 232, b: 240, a: 1 } });
      await c.eval(`document.documentElement.style.backgroundColor=document.body.style.backgroundColor=document.body.classList.contains('dark')?'#0f1520':'#e2e8f0'`);
      await sleep(180);
      // clipSel：只截卡片和开着的二级菜单合起来的范围（后台沙箱可能把窗口放大，整窗截会多出大片空白）
      const size = clipSel ? await json(c, `(()=>{const rs=[...document.querySelectorAll(${JSON.stringify(clipSel)})].filter(e=>!e.hidden).map(e=>e.getBoundingClientRect());const x=Math.max(0,Math.min(...rs.map(r=>r.left))-14),y=Math.max(0,Math.min(...rs.map(r=>r.top))-10);return {x,y,width:Math.max(...rs.map(r=>r.right))+14-x,height:Math.max(...rs.map(r=>r.bottom))+18-y}})()`) : await json(c, '({x: 0, y: 0, width: innerWidth, height: innerHeight})');
      const r = await c.send('Page.captureScreenshot', { format: 'png', clip: { ...size, scale: 2 } });
      fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(r.data, 'base64')); ev.screenshots.push(name + '.png');
    };
    const key = async (c, k, code, vk) => { for (const t of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type: t, key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, ...(t === 'keyDown' && k === 'Enter' ? { text: String.fromCharCode(13) } : {}) }); await sleep(60); };
    const center = (c, sel) => json(c, `(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    const hover = async (c, sel) => { const p = await center(c, sel); await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y }); };
    const click = async (c, sel) => {
      const p = await center(c, sel);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
      await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    };
    await sleep(1500);
    const body = await json(pet, `(()=>{const r=document.getElementById('body').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height*0.6}})()`);
    const rightClickPet = async () => {
      await pet.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: body.x, y: body.y, button: 'right', clickCount: 1 });
      await pet.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: body.x, y: body.y, button: 'right', clickCount: 1 });
    };
    const area = (await dbg({ op: 'state' })).area;
    ev.facts.workArea = area;

    // 1. 主菜单
    await dbg({ op: 'cursor', pos: { x: area.x + 200, y: area.y + 120 } });
    await rightClickPet();
    const menu = await attach(/hub-pet\/pet-menu\.html/, 'menu');
    await wait(() => menu.eval(`document.querySelectorAll('#quick .item').length > 0`), 'menu items');
    // 复审 r2 P1-3：打开后 0–300ms 内每 15ms 采一次，任何一帧卡片出现滚动（被截断）都算失败——冷启动首开那一闪也要抓到
    const samples = JSON.parse(await menu.eval(`(async()=>{const c=document.getElementById('card'),out=[];const t0=performance.now();while(performance.now()-t0<300){out.push({t:Math.round(performance.now()-t0),client:c.clientHeight,scroll:c.scrollHeight,win:innerHeight});await new Promise(r=>setTimeout(r,15));}return JSON.stringify(out)})()`));
    const clipped = samples.filter(x => x.scroll > x.client + 1);
    ev.facts.firstOpenSamples = { n: samples.length, clipped: clipped.length, first: samples[0], worst: clipped[0] || null };
    assert.ok(samples.length > 5, 'sampled first open');
    assert.equal(clipped.length, 0, '首开任何一帧都不截断: ' + JSON.stringify(clipped.slice(0, 3)));
    await sleep(250);
    const measure = () => json(menu, `(()=>{const c=document.getElementById('card');const vis=[...c.querySelectorAll('.item, .seg, .roles, .live-grid button')].filter(e=>e.offsetParent!==null);
      return {cardHeight: c.offsetHeight, scrollHeight: c.scrollHeight, rows: [...c.querySelectorAll('.item')].filter(e=>e.offsetParent!==null && !e.classList.contains('mini')).length,
        labels: [...c.querySelectorAll('.item .txt, .row-title, .label')].filter(e=>e.offsetParent!==null).map(e=>e.textContent.trim()), win: {w: innerWidth, h: innerHeight}}})()`);
    const m = await measure();
    ev.facts.main = m;
    ev.facts.mainRatio = +(m.cardHeight / area.height).toFixed(2);
    await shot(menu, BEFORE ? '20261210-before-01-主菜单' : '20261210-after-01-主菜单');
    step('主菜单', { cardHeight: m.cardHeight, rows: m.rows, workAreaHeight: area.height, ratio: ev.facts.mainRatio, labels: m.labels });
    if (BEFORE) { ev.ok = true; return; }

    assert.ok(m.cardHeight <= 520, '主卡片不超过约 520px（900 高屏幕工作区的一半多一点）: ' + m.cardHeight);
    assert.equal(m.scrollHeight <= m.cardHeight + 1, true, '主卡片里没有滚动');
    assert.deepEqual(m.labels.slice(0, 2), ['待办', '每日提醒…']);
    const status = await menu.eval(`document.getElementById('status').textContent`);
    assert.doesNotMatch(status, /条没看/, '名字下不再重复没看的条数');
    assert.ok(m.labels.some(l => /^看 \d+ 条没看的$/.test(l)), '可点的「看 N 条没看的」还在');

    // 2. 逐个悬停二级菜单入口
    const flies = [['live-row', 'fly-live', '02-状态'], ['actions-row', 'fly-actions', '03-让助理帮我'], ['talk-row', 'fly-talk', '04-说话'], ['roles-row', 'fly-roles', '05-形象']];
    for (const [row, fly, name] of flies) {
      if (await menu.eval(`document.getElementById('${row}').hidden`)) { step('跳过（本环境没有这一项）', { row }); continue; }
      const t0 = Date.now();
      await hover(menu, '#' + row);
      await wait(() => menu.eval(`!document.getElementById('${fly}').hidden`), fly + ' open');
      const ms = Date.now() - t0;
      const box = await json(menu, `(()=>{const f=document.getElementById('${fly}').getBoundingClientRect(),c=document.getElementById('card').getBoundingClientRect();return {left:Math.round(f.left),right:Math.round(f.right),top:Math.round(f.top),bottom:Math.round(f.bottom),cardRight:Math.round(c.right),side:document.getElementById('${fly}').dataset.side,items:document.querySelectorAll('#${fly} .item, #${fly} .seg button, #${fly} .roles button').length}})()`);
      assert.ok(box.left >= box.cardRight, 'flyout on the right of the card');
      assert.ok(box.bottom <= m.win.h, 'flyout inside window');
      await shot(menu, '20261210-after-' + name);
      step('悬停「' + row + '」弹出二级菜单', { openMs: ms, ...box });
    }
    // 从「形象」斜着划回主卡片别的行：缓冲后关上
    await hover(menu, '#open-settings');
    await wait(() => menu.eval(`document.getElementById('fly-roles').hidden`), 'flyout closes after leaving');
    step('移到主卡片普通行，二级菜单约 0.2 秒后收起');

    // 3. 键盘
    await menu.eval(`document.activeElement && document.activeElement.blur(); true`);
    for (let i = 0; i < 25; i++) {
      if (await menu.eval(`document.activeElement && document.activeElement.id === 'talk-row'`)) break;
      await key(menu, 'ArrowDown', 'ArrowDown', 40);
    }
    assert.equal(await menu.eval(`document.activeElement.id`), 'talk-row');
    await key(menu, 'ArrowRight', 'ArrowRight', 39);
    assert.equal(await menu.eval(`document.getElementById('fly-talk').contains(document.activeElement)`), true, '→ 进入二级菜单');
    await key(menu, 'ArrowDown', 'ArrowDown', 40);
    const inFly = await menu.eval(`document.activeElement.textContent.trim()`);
    // 横排「活泼 / 温和 / 安静」里 ← 先在组内移到「活泼」，到头再按 ← 才退回（复审 P2-2）
    await key(menu, 'ArrowLeft', 'ArrowLeft', 37);
    assert.equal(await menu.eval(`document.activeElement.textContent.trim()`), '活泼', '← 在横排组内移动');
    await key(menu, 'ArrowLeft', 'ArrowLeft', 37);
    assert.equal(await menu.eval(`document.activeElement.id + '|' + document.getElementById('fly-talk').hidden`), 'talk-row|true', '← 退回');
    await key(menu, 'Enter', 'Enter', 13);
    await wait(() => menu.eval(`document.getElementById('fly-talk').contains(document.activeElement)`), '回车进入');
    await key(menu, 'Escape', 'Escape', 27);
    assert.equal(await menu.eval(`document.activeElement.id + '|' + document.getElementById('fly-talk').hidden`), 'talk-row|true', 'Esc 先退回一层');
    step('键盘：↓ 到「说话」→ 进入 → ↓ 移动 → ← 退回 → 回车进入 → Esc 退回一层', { focusedInFly: inFly });

    // 4. 开专注：「说话」行显示剩余分钟；二级菜单保持开着
    await hover(menu, '#talk-row');
    await wait(() => menu.eval(`!document.getElementById('fly-talk').hidden`), 'talk open');
    const t1 = Date.now();
    await click(menu, '#focus');
    await wait(() => menu.eval(`document.getElementById('focus').classList.contains('on')`), 'focus on');
    ev.facts.toggleMs = Date.now() - t1;
    const talkHint = await menu.eval(`document.getElementById('talk-txt').textContent + ' · ' + document.getElementById('talk-hint').textContent`);
    assert.match(talkHint, /专注中 剩 2[45] 分/);
    assert.equal(await menu.eval(`!document.getElementById('fly-talk').hidden`), true, '点开关后二级菜单还开着');
    await shot(menu, '20261210-after-06-说话-专注中');
    await click(menu, '#focus');
    await wait(() => menu.eval(`!document.getElementById('focus').classList.contains('on')`), 'focus off');
    step('开专注：主卡片「说话」行直接显示剩余时间，二级菜单不关', { talkHint, toggleMs: ev.facts.toggleMs });

    // 5. 手动选状态 → 行上显示「手动」；恢复自动
    if (!(await menu.eval(`document.getElementById('live-row').hidden`))) {
      await hover(menu, '#live-row');
      await wait(() => menu.eval(`!document.getElementById('fly-live').hidden`), 'live open');
      await click(menu, '#live-list .item:nth-child(3)');
      await wait(() => menu.eval(`document.getElementById('live-hint').textContent === '手动'`), 'manual');
      const manual = await menu.eval(`document.getElementById('live-txt').textContent`);
      await shot(menu, '20261210-after-07-状态-手动');
      await click(menu, '#live-auto');
      await wait(() => menu.eval(`document.getElementById('live-hint').textContent !== '手动'`), 'auto again');
      const auto = await menu.eval(`document.getElementById('live-txt').textContent + ' · ' + document.getElementById('live-hint').textContent`);
      step('手动选状态后行上显示「手动」，点「恢复自动识别」回到自动', { manual, auto });

      // 复审 P1-2：纯键盘选一个状态、再回车「恢复自动识别」，焦点留在二级菜单里，← 还能退回
      await menu.eval(`document.getElementById('live-row').focus(); true`);
      await key(menu, 'ArrowRight', 'ArrowRight', 39);
      await key(menu, 'ArrowDown', 'ArrowDown', 40);
      await key(menu, 'ArrowDown', 'ArrowDown', 40);
      await key(menu, 'Enter', 'Enter', 13);
      await wait(() => menu.eval(`document.getElementById('live-hint').textContent === '手动'`), 'kbd manual');
      for (let i = 0; i < 12 && !(await menu.eval(`document.activeElement.id === 'live-auto'`)); i++) await key(menu, 'ArrowDown', 'ArrowDown', 40);
      assert.equal(await menu.eval(`document.activeElement.id`), 'live-auto');
      await key(menu, 'Enter', 'Enter', 13);
      await wait(() => menu.eval(`document.getElementById('live-hint').textContent !== '手动'`), 'kbd auto');
      const after = await json(menu, `({tag: document.activeElement.tagName, inFly: document.getElementById('fly-live').contains(document.activeElement), text: document.activeElement.textContent.trim()})`);
      assert.equal(after.inFly, true, '恢复自动后焦点仍在二级菜单里: ' + JSON.stringify(after));
      await key(menu, 'ArrowLeft', 'ArrowLeft', 37);
      assert.equal(await menu.eval(`document.activeElement.id + '|' + document.getElementById('fly-live').hidden`), 'live-row|true', '← 退回');
      step('键盘回车「恢复自动识别」后焦点落回二级菜单当前项，← 照常退回', after);

      // 复审 P1-1：在社区广场手动选菜单 8 项以外的「查资料」，桌宠菜单如实显示「状态：查资料 · 手动」
      await mainPage.eval(`ipcRenderer.invoke('community:set-live-prefs', { manualStatus: 'research' })`);
      await wait(() => menu.eval(`document.getElementById('live-txt').textContent === '状态：查资料' && document.getElementById('live-hint').textContent === '手动'`), 'research manual shown', 8000);
      await hover(menu, '#live-row');
      await wait(() => menu.eval(`!document.getElementById('fly-live').hidden`), 'live open research');
      const autoBtn = await json(menu, `({disabled: document.getElementById('live-auto').disabled, text: document.querySelector('#live-auto .txt').textContent})`);
      assert.deepEqual(autoBtn, { disabled: false, text: '恢复自动识别' }, '主从两层一致');
      await shot(menu, '20261210-after-10-广场手动选查资料');
      await mainPage.eval(`ipcRenderer.invoke('community:set-live-prefs', { manualStatus: '' })`);
      await wait(() => menu.eval(`document.getElementById('live-hint').textContent !== '手动'`), 'research back to auto', 8000);
      step('社区广场手动选「查资料」：主卡片显示「状态：查资料 · 手动」，二级菜单可恢复自动', autoBtn);
    }

    // 6. 暗色
    await menu.eval(`document.body.classList.add('dark'); true`);
    await hover(menu, '#talk-row');
    await wait(() => menu.eval(`!document.getElementById('fly-talk').hidden`), 'talk open dark');
    await shot(menu, '20261210-after-08-暗色-说话');
    await menu.eval(`document.body.classList.remove('dark'); true`);
    step('暗色截图');

    // 7. 靠屏幕右边打开：二级菜单换到左边
    await dbg({ op: 'menu-act', act: { type: 'close' } });
    await sleep(300);
    await dbg({ op: 'cursor', pos: { x: area.x + area.width - 120, y: area.y + 120 } });
    await rightClickPet();
    // 等渲染端收到这次打开（方向已换到左边）再移鼠标，免得打开时的重置把刚弹出的二级菜单关掉
    await wait(() => menu.eval(`window.__hubPetMenuDebug().flySide === 'left'`), 'menu reopened at edge');
    await sleep(300);
    await hover(menu, '#actions-row');
    await wait(() => menu.eval(`!document.getElementById('fly-actions').hidden`), 'actions open (edge)');
    const edge = await json(menu, `(()=>{const f=document.getElementById('fly-actions').getBoundingClientRect(),c=document.getElementById('card').getBoundingClientRect();return {flyRight:Math.round(f.right),cardLeft:Math.round(c.left),side:document.getElementById('fly-actions').dataset.side}})()`);
    assert.equal(edge.side, 'left');
    assert.ok(edge.flyRight <= edge.cardLeft, 'flyout on the left of the card');
    await shot(menu, '20261210-after-09-屏幕右边-二级菜单换到左边', '#card, .fly');
    step('靠屏幕右边打开，二级菜单自动开到左边', edge);

    // 8. 点外面的透明处收起
    await menu.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 3, y: 3, button: 'left', clickCount: 1 });
    await menu.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 3, y: 3, button: 'left', clickCount: 1 });
    await wait(async () => (await dbg({ op: 'state' })).top.blocked === false, 'menu hidden (pet no longer yields)');
    step('点透明处收起菜单');
    assert.equal(ev.errors.length, 0, 'no page exceptions: ' + ev.errors.join('; '));
    ev.ok = true;
  } catch (error) {
    ev.ok = false; ev.failure = error.stack || String(error);
    console.error(error);
  } finally {
    for (const p of pages) { try { p.close?.(); } catch (_) {} }
    if (hub) { try { await gracefulQuit(hub, { allowAlreadyExited: true }); } catch (e) { ev.quitError = String(e && e.message || e); } }
    fs.writeFileSync(path.join(OUT, BEFORE ? '20261210-before-evidence.json' : '20261210-after-evidence.json'), JSON.stringify(ev, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
    process.exitCode = ev.ok ? 0 : 1;
  }
}
main();
