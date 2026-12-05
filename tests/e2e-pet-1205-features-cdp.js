'use strict';
// 2026-12-05 桌宠 4 版功能的真 Hub 端到端回归：隔离 Hub（后台窗口、隔离数据目录）里逐项走用户路径，CDP 进桌宠页核 DOM。
// 覆盖：等你确认（紫灯 + 15 秒卡片）、会话灯速览、消息不漏（逐条 ×、全部已读）、卡片「10 分钟后」、四颗快捷钮与记待办、
// 专注 25 分钟（胶囊、只进小圆点、到点提醒）、静音月牙。只用内置形象 01-cat。
// 安全：每步前后检查桌宠窗口在屏幕外（后台模式把窗口停在 x≈-24000）；不在就立刻退出，不在真实桌面上显示桌宠。不用 override virtual。
// 用法：node tests/e2e-pet-1205-features-cdp.js <输出目录>
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const OUT = path.resolve(process.argv[2] || path.join(REPO, 'artifacts/pet-1205-features'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const port = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => resolve(n)); });
});
async function wait(fn, label, timeout = 15000) {
  let last;
  for (const end = Date.now() + timeout; Date.now() < end;) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(120);
  }
  throw Error('Timeout: ' + label + (last ? ': ' + last.message : ''));
}
function targets(base) {
  return new Promise((resolve, reject) => {
    http.get(base + '/json/list', res => { let b = ''; res.on('data', c => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }).on('error', reject);
  });
}
const RUN2 = [{ id: 'run-a', title: '登录页改版' }, { id: 'run-b', title: '回归测试' }];
const WAIT1 = [{ id: 'wait-a', title: '信道仿真', hint: '要不要覆盖上次的输出目录？' }];

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const evidence = { version: require('../package.json').version, ok: false, steps: [], facts: {}, errors: [], screenshots: [] };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-pet-1205-'));
  const data = path.join(root, 'data'); fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'hub-pet.json'), JSON.stringify({ enabled: true, introduced: true, clickHinted: true, role: '01-cat', mode: 'gentle', showGrowth: true, optInV: 1 }));
  let hub, mainPage, pet;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await port(), label: 'pet-1205', windowMode: 'background', extraEnv: {
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_WELINK_CLI: path.join(REPO, 'tests/fixtures/welink-cli-standin.js'),
    } });
    mainPage = await connectFirstPage(hub, null, { waitMainMs: 40000 });
    const dbg = req => mainPage.eval(`ipcRenderer.invoke('hub-pet:debug', ${JSON.stringify(req)})`);
    const settings = patch => mainPage.eval(`ipcRenderer.invoke('hub-pet:set-settings', ${JSON.stringify(patch)})`);
    await wait(() => dbg({ op: 'state' }), 'debug');

    // 安全闸：桌宠窗口必须在屏幕外，否则立刻退出（不能把透明桌宠放到用户桌面上）。
    const offscreen = async label => {
      const st = await dbg({ op: 'state' });
      const b = st && st.bounds;
      if (!b || !(b.x < -10000)) throw Error('SAFETY: pet window not offscreen at ' + label + ': ' + JSON.stringify(b));
      return st;
    };
    // 桌宠窗口创建要一点时间：等它有了位置再查（没窗口时 bounds 为 null，不算通过）。
    await wait(async () => (await dbg({ op: 'state' }))?.bounds, 'pet window created', 30000);
    await offscreen('start');

    let shift = 0;
    const noon = new Date(); noon.setHours(12, 0, 0, 0);
    shift = noon.getTime() - Date.now();
    const advance = async ms => { shift += ms; await dbg({ op: 'override', nowShift: shift }); };
    await dbg({ op: 'override', nowShift: shift, idleSec: 0, running: 0, sessions: [], waiting: [], hubFocused: false, fullscreen: false, meeting: false });

    const target = await wait(async () => (await targets(hub.cdpHttpBase)).find(t => /hub-pet\/pet\.html/.test(t.url)), 'pet target');
    pet = await connectCDP(target.webSocketDebuggerUrl);
    await pet.send('Runtime.enable');
    pet.ws.on('message', raw => { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') evidence.errors.push('pet: ' + m.params.exceptionDetails.text); });
    const json = expr => pet.eval(`JSON.stringify(${expr})`).then(JSON.parse);
    const debug = () => json('window.__hubPetDebug()');
    const dom = sel => json(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const r=e.getBoundingClientRect();return {hidden:e.hidden||getComputedStyle(e).display==='none'||getComputedStyle(e).visibility==='hidden',text:e.textContent,cls:e.className&&e.className.baseVal!==undefined?e.className.baseVal:e.className,x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height}})()`);
    const shot = async name => {
      await pet.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 226, g: 232, b: 240, a: 1 } });
      await sleep(150);
      const size = await json('({w: innerWidth, h: innerHeight})');
      const r = await pet.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: size.w, height: size.h, scale: 2 } });
      const file = `20261205-pet-e2e-${name}-claude.png`;
      fs.writeFileSync(path.join(OUT, file), Buffer.from(r.data, 'base64')); evidence.screenshots.push(file);
    };
    const move = async (x, y) => { await pet.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); };
    const clickAt = async (x, y) => {
      await move(x, y); await sleep(80);
      await pet.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await sleep(60);
      await pet.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      await sleep(350);
    };
    const away = async () => { await move(2, 2); await sleep(800); };
    const dots = async () => (await dbg({ op: 'state' })).lastSent?.dots || 0;
    const step = async (name, fn) => {
      await offscreen('before ' + name);
      const facts = await fn();
      await offscreen('after ' + name);
      evidence.steps.push({ name, ok: true, ...(facts ? { facts } : {}) });
    };
    // 主窗口收「打开会话」：会话灯速览点一行后，主进程发给 Hub 页面的事件。
    await mainPage.eval(`(()=>{window.__petOpened=[];ipcRenderer.on('desktop-notification:open-session',(_e,p)=>window.__petOpened.push(p&&p.sessionId));return true})()`);
    await wait(async () => (await debug()).pose, 'pet ready');
    await sleep(1200);

    await step('1 等你确认：紫灯排第一、满 15 秒举卡片带提问、处理掉撤下', async () => {
      await dbg({ op: 'override', sessions: RUN2, running: 2, waiting: WAIT1, hubFocused: false });
      const d = await wait(async () => { const x = await debug(); return x.lamps && x.lamps.items.length === 3 ? x : null; }, 'lamps 3');
      assert.equal(d.lamps.items[0].st, 'ask', '等你确认的灯排第一：' + JSON.stringify(d.lamps.items));
      assert.equal(d.lamps.items[0].id, 'wait-a');
      const asking = await dom('#lamps .lamp.asking');
      assert.ok(asking && !asking.hidden, '紫灯可见');
      await shot('01a-wait-lamp');
      await advance(16000);
      const card = await wait(async () => { const c = await dom('#ncard'); return c && !c.hidden && /\bwait\b/.test(c.cls) ? c : null; }, 'session-wait card');
      assert.match(card.text, /要不要覆盖上次的输出目录/);
      assert.match(card.text, /信道仿真/);
      await shot('01b-wait-card');
      await dbg({ op: 'override', waiting: [] });
      await wait(async () => { const c = await dom('#ncard'); const x = await debug(); return c.hidden && x.lamps && !x.lamps.items.some(l => l.st === 'ask') ? true : null; }, 'wait card + lamp gone');
      await shot('01c-wait-cleared');
      return { firstLamp: d.lamps.items[0], cardText: card.text.slice(0, 80) };
    });

    await step('2 会话灯速览：悬停出速览、行数与灯数一致、等你确认在最前；点一行直达会话', async () => {
      await dbg({ op: 'override', sessions: RUN2, running: 2, waiting: WAIT1 });
      await wait(async () => { const x = await debug(); return x.lamps && x.lamps.items.length === 3 ? x : null; }, 'lamps again');
      const lamp = await dom('#lamps [data-lamp]');
      await move(lamp.x, lamp.y);
      const pop = await wait(async () => { const p = await dom('#lamp-pop'); return p && !p.hidden ? p : null; }, 'lamp-pop');
      const rows = await json(`[...document.querySelectorAll('#lamp-pop .lp-row')].map(r=>r.dataset.lamp)`);
      const lampCount = (await debug()).lamps.items.length;
      assert.equal(rows.length, lampCount, '速览行数与灯数一致 ' + JSON.stringify(rows));
      assert.equal(rows[0], 'wait-a', '等你确认行在最前');
      await shot('02a-lamp-pop');
      const row = await dom('#lamp-pop .lp-row[data-lamp="run-b"]');
      await clickAt(row.x, row.y);
      const opened = await wait(async () => { const o = await mainPage.eval('JSON.stringify(window.__petOpened)').then(JSON.parse); return o.includes('run-b') ? o : null; }, 'open-session reached Hub page');
      await away();
      await dbg({ op: 'override', waiting: [], sessions: [], running: 0 });
      // 测完这步 15 秒卡片可能又举起来：收掉
      await pet.eval('window.hubPet.dismiss()'); await sleep(400);
      return { rows, opened, popText: pop.text.slice(0, 80) };
    });

    await step('3 消息不漏：3 条进小圆点 → 面板 3 条 → × 一条剩 2 → 关了再开仍 2 → 全部已读 0', async () => {
      // 先清掉前面步骤留在小圆点里的
      if (await dots()) { await dbg({ op: 'click', target: 'dot' }); await sleep(300); await pet.eval(`document.getElementById('panel-all').click()`); await sleep(600); }
      assert.equal(await dots(), 0, '起点小圆点为 0');
      await dbg({ op: 'override', meeting: true });   // 开会时只亮小圆点，通知直接进圆点
      for (let i = 1; i <= 3; i++) await dbg({ op: 'notice', notice: { id: 'e2e-inbox-' + i, kind: 'answer', notify: true, page: 'assistant', title: '助理答好了：第 ' + i + ' 问', text: '第 ' + i + ' 条的内容。' } });
      await dbg({ op: 'override', meeting: false });
      await wait(async () => (await dots()) === 3, 'dots 3');
      await dbg({ op: 'click', target: 'dot' });
      const n1 = await wait(async () => { const n = await json(`document.getElementById('panel').hidden ? -1 : document.querySelectorAll('#panel-list .panel-item').length`); return n === 3 ? n : null; }, 'panel 3 rows');
      await shot('03a-panel-3');
      await pet.eval(`document.querySelector('#panel-list .panel-item .read').click()`);
      await wait(async () => (await dots()) === 2, 'dots 2 after ×');
      await shot('03b-panel-2');
      await pet.eval(`document.getElementById('panel-close').click()`); await sleep(400);
      await dbg({ op: 'click', target: 'dot' });
      const n2 = await wait(async () => { const n = await json(`document.getElementById('panel').hidden ? -1 : document.querySelectorAll('#panel-list .panel-item').length`); return n === 2 ? n : null; }, 'reopen 2 rows');
      await pet.eval(`document.getElementById('panel-all').click()`);
      await wait(async () => (await dots()) === 0, 'dots 0 after 全部已读');
      await sleep(500);
      await shot('03c-all-read');
      return { first: n1, afterClose: n2, end: 0 };
    });

    await step('4 卡片「10 分钟后」：悬停出按钮、点了先说好再收起、不进小圆点', async () => {
      const before = await dots();
      await dbg({ op: 'notify', payload: { sessionId: 'later-a', title: '周报草稿', body: '初稿写好了，等你过目。', completedAt: Date.now() } });
      const card = await wait(async () => { const c = await dom('#ncard'); return c && !c.hidden ? c : null; }, 'session card');
      await move(card.x, card.y); await sleep(400);
      const btn = await dom('#ncard-later');
      assert.ok(btn && !btn.hidden && btn.w > 0, '「10 分钟后」按钮可见 ' + JSON.stringify(btn));
      await shot('04a-card-later-btn');
      await clickAt(btn.x, btn.y);
      const said = await wait(async () => { const b = await dom('#ncard-later'); return /好，10 分钟后/.test(b.text) ? b.text : null; }, 'later ok text', 4000).catch(() => '');
      await wait(async () => (await dom('#ncard')).hidden, 'card hidden');
      await shot('04b-card-later-gone');
      assert.equal(await dots(), before, '不进小圆点');
      await away();
      // 10 分钟后重举用主进程的真实定时器（不随 nowShift 推进），这里只验前半，见回执。
      return { saidOk: !!said, dotsBefore: before, dotsAfter: await dots(), reraiseChecked: false };
    });

    await step('5 快捷钮：悬停身体出 4 颗钮，「记待办」点了待办卡片可见', async () => {
      const body = await dom('#body');
      await move(body.x, body.y + body.h * 0.15); await sleep(150);
      await move(body.x + 2, body.y + body.h * 0.15);
      const quick = await wait(async () => { const q = await dom('#quick'); return q && !q.hidden ? q : null; }, 'quick shown', 4000);
      const qs = await json(`[...document.querySelectorAll('#quick [data-q]')].map(b=>b.dataset.q)`);
      assert.deepEqual(qs, ['ask', 'inbox', 'pet', 'todo']);
      await shot('05a-quick');
      const todo = await dom('#quick [data-q="todo"]');
      await clickAt(todo.x, todo.y);
      const tc = await wait(async () => { const st = await dbg({ op: 'state' }); return st.todoCard && st.todoCard.visible ? st.todoCard : null; }, 'todo card visible', 8000);
      await away();
      return { quick: qs, todoCard: tc };
    });

    await step('6 专注：胶囊可见、普通通知只进小圆点、等你确认照常举卡；到点出完成气泡、胶囊消失', async () => {
      // 胶囊的剩余分钟由桌宠页按自己的真实时钟算：主进程的 nowShift 要先归零，否则「专注 N 分」会多出偏移量（只是测试假象）。
      shift = 0; await dbg({ op: 'override', nowShift: 0 });
      await dbg({ op: 'menu-act', act: { type: 'focus', value: true } });
      const pill = await wait(async () => { const p = await dom('#focus-pill'); return p && !p.hidden ? p : null; }, 'focus pill');
      assert.match(pill.text, /专注 2[45] 分/, '刚开始专注剩 24–25 分：' + pill.text);
      await shot('06a-focus-pill');
      const before = await dots();
      await dbg({ op: 'notice', notice: { id: 'e2e-focus-normal', kind: 'answer', notify: true, page: 'assistant', title: '助理答好了：专注中', text: '这条应只进小圆点。' } });
      await wait(async () => (await dots()) === before + 1, 'normal notice → dot');
      assert.ok((await dom('#ncard')).hidden, '专注时普通通知不举卡片');
      await dbg({ op: 'override', sessions: [{ id: 'wait-f', title: '回归' }], waiting: [{ id: 'wait-f', title: '回归', hint: '要跑全量吗？' }], hubFocused: false });
      await advance(16000);
      const wcard = await wait(async () => { const c = await dom('#ncard'); return c && !c.hidden && /\bwait\b/.test(c.cls) ? c : null; }, 'wait card during focus');
      await shot('06b-focus-wait-card');
      await dbg({ op: 'override', waiting: [], sessions: [] });
      await wait(async () => (await dom('#ncard')).hidden, 'wait card gone');
      await advance(25 * 60000 + 2000);
      const bubble = await wait(async () => { const b = await dom('#bubble'); return b && !b.hidden && /专注 25 分钟完成/.test(b.text) ? b : null; }, 'focus done bubble');
      await wait(async () => (await dom('#focus-pill')).hidden, 'pill gone');
      await shot('06c-focus-done');
      await pet.eval('window.hubPet.dismiss()'); await sleep(400);
      return { pill: pill.text, waitCard: wcard.text.slice(0, 60), done: bubble.text.slice(0, 40) };
    });

    await step('7 静音月牙：安静一小时挂上、关掉撤下', async () => {
      await settings({ quietHour: true });
      const m = await wait(async () => { const x = await dom('#mute'); return x && !x.hidden ? x : null; }, 'mute on');
      const title = await json(`document.getElementById('mute').title`);
      assert.match(title, /^安静到 \d\d:\d\d/);
      await shot('07a-mute-on');
      await settings({ quietHour: false });
      await wait(async () => (await dom('#mute')).hidden, 'mute off');
      await shot('07b-mute-off');
      return { title, size: [m.w, m.h] };
    });

    evidence.facts.final = { bounds: (await offscreen('end')).bounds };
    assert.deepEqual(evidence.errors, []);
    evidence.ok = true;
  } catch (e) { evidence.ok = false; evidence.errors.push(e.stack || e.message); process.exitCode = 1; }
  finally {
    if (pet) pet.close(); if (mainPage) mainPage.close();
    if (hub) evidence.cleanup = await gracefulQuit(hub);
    fs.writeFileSync(path.join(OUT, '20261205-pet-e2e-evidence-claude.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ ok: evidence.ok, steps: evidence.steps.map(s => s.name), errors: evidence.errors, screenshots: evidence.screenshots.length, output: OUT }));
  }
}
main().catch(e => { console.error(e.stack); process.exitCode = 1; });
