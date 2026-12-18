'use strict';

// 流式稳定返工（负责人 #1173，m14 审查 P1-1 / P1-2）的真实渲染用例：隔离 Hub + 真实 meeting-room 渲染代码。
// P1-2：成员流式输出时点开卡片的「更多」菜单，之后流式片段继续来，菜单要保持打开、浮层坐标不变（以前 ≤150ms 被关掉）。
// P1-1：上一轮这张卡还在进行中，新一轮的 attempt 推送先到——必须整面重画、换成新一轮的卡，
//       不能把上一轮的卡原地改成新一轮（以前会留在上一轮分隔条下面）。
// 用法：node tests/e2e-gc-stream-rework-cdp.js   （全部通过退出码 0，任一失败退出码 1）

const fs = require('node:fs');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');
const { MEETING_ID, MEMBERS, DATA_DIR, TEMP_ROOT, FAKE_BIN_DIR, INSTALL, writeFixtures, reservePort, waitFor } = require('./e2e-gc-stream-stability-cdp.js');

const MENU_CASE = sid => `(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const sel = '.mr-gc-msg[data-gc-msg-id="pending-${sid}"]';
  let text = '链路自适应：BLER 目标 10%，上调步长 0.3 dB。';
  window.__gcPush('groupchat-partial-update', { turnNum: 7, sid: '${sid}', attemptId: 'att-${sid}', status: 'streaming', text });
  window.__gcPush('groupchat-attempt-changed', { turnNum: 7, sid: '${sid}', attemptId: 'att-${sid}', status: 'running', signalSource: 'acp' });
  for (let i=0; i<30 && !document.querySelector(sel)?.querySelector('.gc-journal-text')?.textContent.includes('链路自适应'); i++) await wait(100);
  const card = document.querySelector(sel);
  card?.scrollIntoView({block:'center'});
  await wait(500);
  const menu = card?.querySelector('details.gc-journal-menu');
  if (!menu) return { ok: false, error: '流式卡片上没有「更多」菜单' };
  menu.querySelector('summary').click();
  await wait(150);
  const body = menu.querySelector('.gc-journal-menu-body');
  const before = { open: menu.open, left: body.style.left, top: body.style.top };
  const samples = [];
  for (let k = 0; k < 4; k++) {
    text += ' 第 ' + (k + 2) + ' 段：下调保持 1 dB，观察 CQI 抖动。';
    window.__gcPush('groupchat-partial-update', { turnNum: 7, sid: '${sid}', attemptId: 'att-${sid}', status: 'streaming', text });
    window.__gcPush('groupchat-attempt-changed', { turnNum: 7, sid: '${sid}', attemptId: 'att-${sid}', status: 'running', signalSource: 'acp' });
    for (let i=0; i<30 && !document.querySelector(sel)?.textContent.includes('第 ' + (k + 2) + ' 段'); i++) await wait(100);
    const m = document.querySelector(sel)?.querySelector('details.gc-journal-menu');
    const b = m?.querySelector('.gc-journal-menu-body');
    samples.push({ open: !!m?.open, left: b?.style.left || '', top: b?.style.top || '', textGrew: (document.querySelector(sel)?.textContent || '').includes('第 ' + (k + 2) + ' 段') });
  }
  // 收尾：关掉菜单，免得影响下一条用例。
  const m = document.querySelector(sel)?.querySelector('details.gc-journal-menu'); if (m) m.open = false;
  const ok = before.open && samples.every(s => s.open && s.left === before.left && s.top === before.top && s.textGrew);
  return { ok, before, samples };
})()`;

const CROSS_TURN_CASE = sid => `(async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const sel = '.mr-gc-msg[data-gc-msg-id="pending-${sid}"]';
  const boxBefore = document.querySelector('.mr-gc-messages');
  const cardBefore = document.querySelector(sel);
  const turnBefore = cardBefore?.dataset.readTurn;
  // 第 7 轮这张卡还在进行中（streaming），第 8 轮的推送先到。
  window.__gcPush('groupchat-attempt-changed', { turnNum: 8, sid: '${sid}', attemptId: 'att-${sid}-t8', status: 'prepared' });
  for (let i=0; i<30 && document.querySelector(sel)?.dataset.readTurn !== '8'; i++) await wait(100);
  const box = document.querySelector('.mr-gc-messages');
  const card = box.querySelector(sel);
  const seps = [...box.querySelectorAll('.mr-gc-turn-sep')];
  // 这张卡前面最近的那条分隔条。
  let sepBefore = null;
  for (const s of seps) if (card && (s.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING)) sepBefore = s;
  const result = {
    turnBefore, turnAfter: card?.dataset.readTurn,
    sepTexts: seps.map(s => s.textContent.replace(/\\s+/g, ' ').trim()).slice(-3),
    sepBeforeCard: sepBefore ? sepBefore.textContent.replace(/\\s+/g, ' ').trim() : null,
    sameNodeReused: cardBefore === card,
  };
  result.panelRebuilt = boxBefore !== box;
  // 这一刻缓存里还没有第 8 轮的提问，所以面板里暂时没有「第 8 轮」分隔条（进行中的卡按设计排在最下面）；
  // 要守住的是：卡片不能被原地改成第 8 轮，必须整面重画、换成新一轮的卡（以前原地复用同一个节点）。
  result.ok = result.turnBefore === '7' && result.turnAfter === '8' && !result.sameNodeReused && result.panelRebuilt;
  return result;
})()`;

async function main() {
  writeFixtures();
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'Path';
  const sid = MEMBERS[0].hubId;
  const result = { cases: {} };
  let hub = null, client = null;
  try {
    hub = await launchIsolatedHub({
      dataDir: DATA_DIR, port: await reservePort(), label: 'gc-stream-rework', windowMode: 'hidden',
      extraArgs: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
      extraEnv: { [pathKey]: `${FAKE_BIN_DIR}${path.delimiter}${process.env[pathKey] || ''}`, HUB_CLAUDE_BACKEND: 'subscription', HUB_SESSION_SEARCH_PREWARM: '0' },
    });
    await _waitMs(1000);
    client = await connectFirstPage(hub, target => target.type === 'page' && /index\.html/i.test(target.url || ''));
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await client.send('Runtime.enable');
    await waitFor('meeting in sidebar', () => client.eval(`(() => {
      if (document.querySelector('[data-meeting-id="${MEETING_ID}"]')) return true;
      document.querySelector('[data-sidebar-render-key="dormant-groups"][aria-expanded="false"], [data-sidebar-render-key^="dormant-fold:"][aria-expanded="false"]')?.click();
      return false;
    })()`));
    await client.eval(INSTALL);
    await client.eval(`window.__gcOverlay = ${JSON.stringify({ currentMode: 'parallel', currentTurn: 7 })}`);
    await client.eval(`document.querySelector('[data-meeting-id="${MEETING_ID}"]').click()`);
    await waitFor('group panel', () => client.eval(`activeMeetingId === ${JSON.stringify(MEETING_ID)} && !!document.querySelector('.mr-gc-messages')`));
    await _waitMs(1500);
    // 两个成员同时回答时，其他成员的回答文件就绪会刷新整面。用真鼠标点上一轮的「更多」。
    const menu = '.mr-gc-msg[data-gc-msg-id="a6-' + sid + '"] .gc-journal-menu';
    const xy = await client.eval(`(() => {
      const e = document.querySelector('${menu} summary');
      e.scrollIntoView({block:'center'});
      const r = e.getBoundingClientRect();
      return { x:r.x+r.width/2, y:r.y+r.height/2 };
    })()`);
    for (const type of ['mousePressed','mouseReleased']) await client.send('Input.dispatchMouseEvent', {type, ...xy, button:'left', clickCount:1});
    await waitFor('open more', () => client.eval(`!!document.querySelector('${menu}[open]')`));
    await _waitMs(1000);
    const hitMenu = () => client.eval(`(() => {
      const m=document.querySelector('${menu}'), b=m?.querySelector('button:not(:disabled)');
      const r=b?.getBoundingClientRect();
      return {open:!!m?.open, ok:!!(m?.open && r?.width && b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)))};
    })()`);
    result.cases.olderMenuClickable = await hitMenu();
    await client.eval("window.__previousMenu=document.querySelector('.gc-journal-menu[open]');window.__gcPush('groupchat:answer-file',{});true");
    await waitFor('full refresh', () => client.eval('!window.__previousMenu.isConnected'));
    await _waitMs(300);
    result.cases.openAfterRefresh = await hitMenu();
    for (const key of ['ArrowDown', 'Escape']) {
      for (const type of ['keyDown','keyUp']) await client.send('Input.dispatchKeyEvent', { type, key, code:key, windowsVirtualKeyCode:key==='Escape'?27:40 });
      if (key === 'ArrowDown') result.cases.arrowAfterRefresh = { ok: await client.eval(`!!document.activeElement.closest('${menu} button')`) };
    }
    result.cases.escapeAfterRefresh = { ok: await client.eval(`!document.querySelector('${menu}').open && document.activeElement.matches('${menu} summary')`) };
    await client.eval(`(() => {
      const m=document.querySelector('${menu}');
      m.open=true;
      window.__previousMenu=m;
      const input=document.createElement('input');
      input.id='outside-menu-input';document.body.append(input);input.focus();
      window.__gcPush('groupchat:room-state',{});
    })()`);
    await waitFor('refresh without menu focus', () => client.eval('!window.__previousMenu.isConnected'));
    result.cases.keepExternalFocus = {ok:await client.eval("document.activeElement.id==='outside-menu-input'")};
    await client.eval(`document.getElementById('outside-menu-input').remove();document.querySelector('${menu}').open=false`);
    for (const m of MEMBERS) await client.eval(`window.__gcPush('groupchat-partial-update', ${JSON.stringify({ turnNum: 7, sid: m.hubId, attemptId: 'att-' + m.hubId, status: 'thinking', text: '' })})`);
    await _waitMs(800);
    result.cases.P1_2_moreMenuStaysOpen = await client.eval(MENU_CASE(sid), { timeoutMs: 30000 });
    result.cases.P1_1_crossTurnNotPatchedInPlace = await client.eval(CROSS_TURN_CASE(sid), { timeoutMs: 30000 });
    result.ok = Object.values(result.cases).every(c => c && c.ok);
  } catch (error) {
    result.ok = false; result.error = error && error.stack || String(error);
  } finally {
    console.log(JSON.stringify(result, null, 2));
    for (const [name, c] of Object.entries(result.cases)) console.log(`${c && c.ok ? 'PASS' : 'FAIL'} ${name}`);
    process.exitCode = result.ok ? 0 : 1;
    if (client) { try { client.close(); } catch {} }
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch {}
  }
}

main();
