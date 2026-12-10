'use strict';
// Issue #32 实测：桌宠「只在提醒时出现」。隔离 Hub（后台窗口，屏幕外渲染，不抢焦点），真实 Electron 窗口可见性。
// 1) 用户路径：助理 → 设置 → 桌宠，点「有提醒才出来」，1440×900 截图并量纵向滚动；
// 2) 窗口可见性序列：选 notice 后 false → 发提醒 true → 卡片收起 + 6 秒后 false → 切回「一直在桌面」立即 true；
// 3) 右键菜单「只在提醒时出现」开关截图。
// 用法：node tests/e2e-m4-issue32-pet-notice-only-cdp.js [截图目录]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const OUT = path.resolve(process.argv[2] || 'D:/AIWork/20261201-hubh-issues-triage-claude/shots');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const port = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => resolve(n)); });
});
async function wait(fn, label, timeout = 25000, every = 120) {
  let last;
  for (const end = Date.now() + timeout; Date.now() < end;) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(every);
  }
  throw Error('Timeout: ' + label + (last ? ': ' + last.message : ''));
}
function targets(base) {
  return new Promise((resolve, reject) => {
    http.get(base + '/json/list', res => { let b = ''; res.on('data', c => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }).on('error', reject);
  });
}
async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const evidence = { version: require('../package.json').version, steps: [], facts: { seq: [] }, errors: [], screenshots: [] };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-m4-i32-'));
  const data = path.join(root, 'data'); fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'hub-pet.json'), JSON.stringify({ enabled: true, introduced: true, role: '01-cat', mode: 'gentle', showGrowth: true, optInV: 1 }));
  let hub, mainPage, pet, menu;
  const t0 = Date.now();
  const step = async (name, fn) => { await fn(); evidence.steps.push(name); };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await port(), label: 'm4-i32', windowMode: 'background', extraEnv: {
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_WELINK_CLI: path.join(REPO, 'tests/fixtures/welink-cli-standin.js'),
    } });
    mainPage = await connectFirstPage(hub, null, { waitMainMs: 40000 });
    await mainPage.send('Page.enable');
    const dbg = req => mainPage.eval(`ipcRenderer.invoke('hub-pet:debug', ${JSON.stringify(req)})`);
    const state = async () => (await dbg({ op: 'state' })) || {};
    const record = async (label) => {
      const s = await state();
      const row = { t: ((Date.now() - t0) / 1000).toFixed(1) + 's', label, visible: s.visible, bubble: s.lastSent?.bubble ? (s.lastSent.bubble.kind || s.lastSent.bubble.id) : null, dots: s.lastSent?.dots || 0, walking: !!s.lastSent?.walking };
      evidence.facts.seq.push(row); return row;
    };
    const noon = new Date(); noon.setHours(12, 0, 0, 0);
    await wait(() => dbg({ op: 'state' }), 'debug');
    await dbg({ op: 'override', nowShift: noon.getTime() - Date.now(), idleSec: 0, running: 0, sessions: [], fullscreen: false, meeting: false, virtual: true });
    const target = await wait(async () => (await targets(hub.cdpHttpBase)).find(t => /hub-pet\/pet\.html/.test(t.url)), 'pet target');
    pet = await connectCDP(target.webSocketDebuggerUrl);
    await pet.send('Runtime.enable');
    pet.ws.on('message', raw => { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') evidence.errors.push('pet: ' + m.params.exceptionDetails.text); });
    await wait(async () => (await state()).visible === true, 'pet visible (always)');
    await record('启动，默认「一直在桌面」');

    const mclick = async (page, sel) => {
      const pos = await page.eval(`JSON.stringify((()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})())`).then(JSON.parse);
      assert.ok(pos, 'element not found: ' + sel);
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...pos, button: 'left', clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...pos, button: 'left', clickCount: 1 });
      await sleep(350);
    };
    const shotMain = async name => {
      const r = await mainPage.send('Page.captureScreenshot', { format: 'png' });
      const f = path.join(OUT, name); fs.writeFileSync(f, Buffer.from(r.data, 'base64')); evidence.screenshots.push(f);
    };
    const shotPet = async (page, name) => {
      await page.eval(`document.documentElement.style.backgroundColor=document.body.style.backgroundColor='#e2e8f0'`);
      await sleep(200);
      const size = await page.eval(`JSON.stringify({w: innerWidth, h: innerHeight})`).then(JSON.parse);
      const r = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: size.w, height: size.h, scale: 2 } });
      const f = path.join(OUT, name); fs.writeFileSync(f, Buffer.from(r.data, 'base64')); evidence.screenshots.push(f);
      await page.eval(`document.documentElement.style.backgroundColor=document.body.style.backgroundColor=''`);
    };

    await step('助理 → 设置 → 桌宠，点「有提醒才出来」（真实鼠标），1440×900 截图', async () => {
      await mainPage.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      // 桌宠右键菜单「设置」走的就是这条事件（menuAct type:'settings' → openAssistant({ settingsTab: 'pet' })）。
      await mainPage.eval(`window.dispatchEvent(new CustomEvent('hub-pet:open-assistant', { detail: { settingsTab: 'pet' } }))`);
      await wait(() => mainPage.eval(`!!document.querySelector('[data-pet="showMode"][data-id="notice"]')`), 'pet tab showMode', 30000);
      await sleep(600);
      await shotMain('20261201-m4-issue32-settings-pet-tab-always.png');
      await mclick(mainPage, '[data-pet="showMode"][data-id="notice"]');
      await wait(() => mainPage.eval(`document.querySelector('[data-pet="showMode"][data-id="notice"]')?.classList.contains('on')`), 'notice button on', 8000);
      await sleep(500);
      const m = await mainPage.eval(`JSON.stringify((()=>{const els=[...document.querySelectorAll('*')].filter(e=>{const s=getComputedStyle(e);return /(auto|scroll)/.test(s.overflowY)&&e.scrollHeight>e.clientHeight+2&&e.clientHeight>200&&e.offsetParent!==null});
        const tab=document.querySelector('[data-slot="pet-tab"]');const r=tab&&tab.getBoundingClientRect();
        const top=document.querySelector('.pet-tab-top');const kids=top?[...top.children].map(c=>{const b=c.getBoundingClientRect();return{cls:String(c.className).slice(0,30),left:Math.round(b.left),right:Math.round(b.right),top:Math.round(b.top),h:Math.round(b.height)}}):[];
        const seg=[...document.querySelectorAll('[data-pet="showMode"]')].map(b=>({id:b.dataset.id,text:b.textContent,on:b.classList.contains('on'),w:Math.round(b.getBoundingClientRect().width),wrap:b.scrollWidth>b.clientWidth+1||b.getBoundingClientRect().height>40}));
        return {scrollers:els.map(e=>({id:e.id,cls:String(e.className).slice(0,60),sh:e.scrollHeight,ch:e.clientHeight})),viewport:{w:innerWidth,h:innerHeight},tabBottom:r&&Math.round(r.bottom),topRow:kids,topRowH:top&&Math.round(top.getBoundingClientRect().height),seg,hint:top&&top.querySelector('small')?.textContent}})())`).then(JSON.parse);
      evidence.facts.settingsTab = m;
      await shotMain('20261201-m4-issue32-settings-pet-tab-notice.png');
      // 隔离环境连不上内源，形象下面多一行「内源 · 连不上」，面板本来就超出一点；这里只证明新加的「出现方式」分段不增加高度。
      const noSeg = await mainPage.eval(`(()=>{const seg=document.querySelector('.pet-tab-top .pet-tab-seg');const p=document.querySelector('.ca-panel');const h1=p.scrollHeight;const t1=document.querySelector('.pet-tab-top').getBoundingClientRect().height;seg.style.display='none';const h0=p.scrollHeight;const t0=document.querySelector('.pet-tab-top').getBoundingClientRect().height;seg.style.display='';return JSON.stringify({withSeg:h1,withoutSeg:h0,topWith:t1,topWithout:t0,sourceLine:!!document.querySelector('.pet-tab [data-dl-source]')})})()`).then(JSON.parse);
      evidence.facts.segHeightDelta = noSeg;
      assert.equal(noSeg.withSeg, noSeg.withoutSeg, '出现方式分段不增加面板高度');
      assert.equal(noSeg.topWith, noSeg.topWithout, '顶行高度不变');
      const saved = JSON.parse(fs.readFileSync(path.join(data, 'hub-pet.json'), 'utf8'));
      evidence.facts.savedShowMode = saved.showMode;
    });

    await step('notice 模式：平时隐藏', async () => {
      await wait(async () => (await state()).visible === false, 'hidden after notice mode', 8000);
      await record('选「有提醒才出来」后');
    });

    await step('发一条提醒 → 出来；卡片收起 + 6 秒后 → 躲回去', async () => {
      const sent = Date.now();
      await dbg({ op: 'notice', notice: { id: 'm4-i32-notice', kind: 'w3', notify: true, title: '待办：14:00 前回复评审意见', text: '张三在等你的评审结论。' } });
      await wait(async () => (await state()).visible === true, 'visible after notice', 5000, 50);
      const shownMs = Date.now() - sent;
      await record(`发提醒后 ${shownMs}ms`);
      await sleep(700);
      await shotPet(pet, '20261201-m4-issue32-pet-notice-card.png');
      // 不碰鼠标，等卡片按自身时限收起；之后再等 NOTICE_LINGER_MS 躲回去。逐 250ms 采样。
      let bubbleGoneAt = null, hiddenAt = null;
      const end = Date.now() + 90000;
      while (Date.now() < end) {
        const s = await state();
        if (!bubbleGoneAt && !s.lastSent?.bubble) { bubbleGoneAt = Date.now(); await record('卡片收起'); }
        if (s.visible === false) { hiddenAt = Date.now(); await record('躲回去'); break; }
        await sleep(250);
      }
      evidence.facts.noticeTiming = { shownAfterMs: shownMs, bubbleShownMs: bubbleGoneAt && bubbleGoneAt - sent, hiddenAfterBubbleGoneMs: bubbleGoneAt && hiddenAt && hiddenAt - bubbleGoneAt, totalMs: hiddenAt && hiddenAt - sent };
      assert.ok(bubbleGoneAt && hiddenAt, 'bubble collapse then hide');
      const gap = hiddenAt - bubbleGoneAt;
      assert.ok(gap >= 5000 && gap <= 8000, 'linger ~6s, got ' + gap);
    });

    await step('返工 r1：点卡片 × 收进小圆点，再真实鼠标点小圆点打开详情面板，10 秒后面板仍在；关面板后约 6 秒躲回', async () => {
      await dbg({ op: 'notice', notice: { id: 'm4-i32-dot', kind: 'w3', notify: true, title: '会话「周报」答完了', text: '点开看结果。' } });
      await wait(async () => (await state()).visible === true, 'visible for dot notice', 5000, 50);
      await wait(() => pet.eval(`!document.getElementById('ncard-close')?.closest('[hidden]') && !!document.getElementById('ncard-close')`), 'card close btn', 5000);
      await mclick(pet, '#ncard-close');
      await wait(() => pet.eval(`!document.getElementById('dot').hidden`), 'dot shown', 5000);
      await record('卡片收进小圆点');
      await mclick(pet, '#dot');
      await wait(() => pet.eval(`!document.getElementById('panel').hidden`), 'panel open', 5000);
      const opened = Date.now();
      await record('点小圆点打开详情面板');
      await sleep(10000);
      const s10 = await state();
      const panel10 = await pet.eval(`!document.getElementById('panel').hidden`);
      await record(`面板打开 ${((Date.now() - opened) / 1000).toFixed(1)}s 后`);
      evidence.facts.panelAfter10s = { visible: s10.visible, panelOpenMain: s10.panelOpen, panelShown: panel10 };
      await shotPet(pet, '20261202-m4-issue32-panel-after-10s.png');
      assert.equal(s10.visible, true, '10 秒后桌宠仍在');
      assert.equal(panel10, true, '10 秒后面板仍在');
      await mclick(pet, '#panel-close');
      const closed = Date.now();
      await wait(async () => (await state()).visible === false, 'hidden after panel close', 15000, 200);
      const gap = Date.now() - closed;
      await record(`关面板后 ${gap}ms 躲回`);
      evidence.facts.hideAfterPanelCloseMs = gap;
      assert.ok(gap >= 5000 && gap <= 9000, 'linger after panel close ~6s, got ' + gap);
    });

    await step('右键菜单「只在提醒时出现」开关（开着菜单时桌宠会出来）', async () => {
      await pet.eval('window.hubPet.menu()');
      const mt = await wait(async () => (await targets(hub.cdpHttpBase)).find(t => /hub-pet\/pet-menu\.html/.test(t.url)), 'menu target', 8000);
      menu = await connectCDP(mt.webSocketDebuggerUrl);
      await wait(() => menu.eval(`!!document.getElementById('notice-only')`), 'menu item');
      await menu.eval(`document.getElementById('talk-row').click()`);   // 2026-12-10：开关收进「说话 ›」二级菜单
      await sleep(500);
      const ms = await menu.eval(`JSON.stringify((()=>{const b=document.getElementById('notice-only');return{text:b.textContent.trim(),checked:b.getAttribute('aria-checked'),cls:b.className,visible:b.offsetParent!==null}})())`).then(JSON.parse);
      evidence.facts.menuItem = ms;
      const menuRow = await record('打开右键菜单（busy，应可见）');
      assert.equal(menuRow.visible, true, '开着菜单时桌宠可见');
      await shotPet(menu, '20261201-m4-issue32-pet-menu-notice-only.png');
      await dbg({ op: 'menu-act', act: { type: 'close' } }).catch(() => {});
      await mainPage.eval(`ipcRenderer.invoke('hub-pet:debug', {op:'state'})`);
    });

    await step('切回「一直在桌面」（真实鼠标点设置页）→ 立即出现', async () => {
      // 关掉菜单（菜单窗口 hide），先确认又躲回去，再切回。
      try { menu && menu.close(); } catch (_) {} menu = null;
      await pet.eval(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`).catch(() => {});
      const hidden = await wait(async () => (await state()).visible === false, 'hidden again after menu', 15000).catch(() => false);
      await record('菜单关后' + (hidden ? '' : '（未躲回，见可见性）'));
      const before = Date.now();
      await mclick(mainPage, '[data-pet="showMode"][data-id="always"]');
      await wait(async () => (await state()).visible === true, 'visible after always', 3000, 50);
      await record(`切回「一直在桌面」后 ${Date.now() - before}ms`);
      evidence.facts.savedShowModeFinal = JSON.parse(fs.readFileSync(path.join(data, 'hub-pet.json'), 'utf8')).showMode;
      await shotMain('20261201-m4-issue32-settings-pet-tab-back-always.png');
    });
    await mainPage.send('Emulation.clearDeviceMetricsOverride');
    evidence.ok = evidence.errors.length === 0;
  } catch (e) { evidence.ok = false; evidence.errors.push(e.stack || e.message); process.exitCode = 1; }
  finally {
    for (const c of [menu, pet, mainPage]) { try { c && c.close(); } catch (_) {} }
    if (hub) evidence.cleanup = await gracefulQuit(hub).catch(e => String(e));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
    fs.writeFileSync(path.join(OUT, '20261201-m4-issue32-evidence.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ ok: evidence.ok, steps: evidence.steps, seq: evidence.facts.seq, timing: evidence.facts.noticeTiming, errors: evidence.errors.map(e => String(e).slice(0, 400)) }, null, 1));
  }
}
main().catch(e => { console.error(e.stack); process.exitCode = 1; });
