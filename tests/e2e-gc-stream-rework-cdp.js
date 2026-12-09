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
  await wait(400);
  const card = document.querySelector(sel);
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
    await wait(200);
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
  await wait(500);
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
      dataDir: DATA_DIR, port: await reservePort(), label: 'gc-stream-rework', windowMode: 'background',
      extraEnv: { [pathKey]: `${FAKE_BIN_DIR}${path.delimiter}${process.env[pathKey] || ''}`, HUB_CLAUDE_BACKEND: 'subscription', HUB_SESSION_SEARCH_PREWARM: '0' },
    });
    await _waitMs(1000);
    client = await connectFirstPage(hub, target => target.type === 'page' && /index\.html/i.test(target.url || ''));
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await client.send('Runtime.enable');
    await waitFor('meeting in sidebar', () => client.eval(`!!document.querySelector('[data-meeting-id="${MEETING_ID}"]')`));
    await client.eval(INSTALL);
    await client.eval(`window.__gcOverlay = ${JSON.stringify({ currentMode: 'parallel', currentTurn: 7 })}`);
    await client.eval(`document.querySelector('[data-meeting-id="${MEETING_ID}"]').click()`);
    await waitFor('group panel', () => client.eval(`activeMeetingId === ${JSON.stringify(MEETING_ID)} && !!document.querySelector('.mr-gc-messages')`));
    await _waitMs(1500);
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
