'use strict';

// 界面崩溃自动重新载入后回到原来的页面（负责人 #1362 / m16 审查 P1-1、P1-2、P2）：
// 10 分钟内自动恢复最多 3 次（第 4 次停在「连续崩溃」页），所以只崩 3 次：
//   1. 群聊：打开长群（成员都是休眠会话）后让界面进程崩溃 → 重新载入后群聊占满主区（不和主页各占半屏），activeMeetingId 是这个群；
//   3. 卡片视图的会话：切到卡片视图后崩溃 → 回到这个会话、仍是卡片视图（不被启动默认拍回终端）；
//   4. 同一个群 10 分钟内第 2 次崩溃：不自动打开，停在主页，提示群名。
// 用法：node tests/e2e-crash-restore-view-cdp.js   结果：output/playwright/gc-crash/20261210-崩溃恢复视图.json

const fs = require('node:fs');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');
const { reservePort, waitFor } = require('./e2e-gc-stream-stability-cdp.js');
const L = require('./e2e-gc-longhist-cdp.js');

const OUT = path.join(path.resolve(__dirname, '..'), 'output', 'playwright', 'gc-crash');
const isPage = t => t.type === 'page' && /index\.html/i.test(t.url || '');
const checks = [];
const ok = (cond, name, detail) => { checks.push({ ok: !!cond, name, detail }); console.log(`${cond ? '  ✓' : '  ✗'} ${name}${cond ? '' : ' ' + JSON.stringify(detail || '')}`); };

async function main() {
  L.writeFixtures();
  fs.mkdirSync(OUT, { recursive: true });
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'Path';
  const hub = await launchIsolatedHub({ dataDir: L.DATA_DIR, port: await reservePort(), label: 'crash-restore-view', windowMode: 'background',
    extraEnv: { [pathKey]: `${L.FAKE_BIN_DIR}${path.delimiter}${process.env[pathKey] || ''}`, HUB_CLAUDE_BACKEND: 'subscription', HUB_SESSION_SEARCH_PREWARM: '0' } });
  let c = null;
  const result = {};
  const crashAndReload = async () => {
    c.send('Runtime.evaluate', { expression: 'setTimeout(() => process.crash(), 50); 1' }).catch(() => {});
    try { c.close(); } catch {}
    c = null;
    await _waitMs(3000);
    const end = Date.now() + 60000;
    for (;;) {
      try { c = await connectFirstPage(hub, isPage); if (await c.eval('typeof sessions !== "undefined" && document.readyState === "complete" && (window.__hubMeetingRoomReady?.() || (window.__hubEnsureMeetingRoom?.().catch(()=>{}), false))')) break; } catch {}
      try { c && c.close(); } catch {}
      c = null;
      if (Date.now() > end) throw new Error('page did not come back');
      await _waitMs(500);
    }
    await waitFor('toast', () => c.eval(`(document.getElementById('gc-fork-toast')?.textContent || '').includes('界面刚才')`), 20000).catch(() => {});
    await _waitMs(2500);
  };
  const view = () => c.eval(`(() => { const panel = document.getElementById('meeting-room-panel'); const r = panel ? panel.getBoundingClientRect() : { width: 0 };
    return { activeMeetingId, roomActive: window.MeetingRoom?.getActiveMeetingId?.() ?? null, activeSessionId, currentView,
      panelWidth: Math.round(r.width), mainWidth: Math.round(document.getElementById('terminal-panel')?.parentElement?.getBoundingClientRect().width || innerWidth),
      homeShown: !!document.getElementById('terminal-panel')?.classList.contains('home-active') && getComputedStyle(document.getElementById('terminal-panel')).display !== 'none',
      cards: document.querySelectorAll('#mr-group-chat-panel .mr-gc-msg').length, toast: document.getElementById('gc-fork-toast')?.textContent || '' }; })()`);
  try {
    c = await connectFirstPage(hub, isPage);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor('sidebar', () => c.eval(`!!document.querySelector('[data-meeting-id="${L.A}"]')`), 60000);

    // 1. 长群
    await c.eval(`document.querySelector('[data-meeting-id="${L.A}"]').click()`);
    await waitFor('群聊卡片', () => c.eval(`document.querySelectorAll('#mr-group-chat-panel .mr-gc-msg').length > 0`), 30000);
    await _waitMs(1800);
    await crashAndReload();
    result.group = await view();
    ok(result.group.activeMeetingId === L.A && result.group.roomActive === L.A, '崩溃后回到原来的群（界面和群聊模块都认这个群）', result.group);
    ok(!result.group.homeShown && result.group.panelWidth > 0.6 * result.group.mainWidth, '群聊占满主区，没有和主页各占半屏', result.group);
    ok(result.group.cards > 0, '群里的消息画出来了', result.group);
    ok(/^界面刚才崩溃了，已自动恢复到原来的页面/.test(result.group.toast), '提示「界面刚才崩溃了，已自动恢复到原来的页面」', result.group.toast);

    // 3. 卡片视图的会话
    const created = await c.eval(`ipcRenderer.invoke('create-session', { kind: 'claude', opts: { cwd: ${JSON.stringify(path.dirname(L.DATA_DIR))} } })`, { timeoutMs: 60000 });
    const sid = created && created.id;
    await waitFor('会话出现', () => c.eval(`sessions.has(${JSON.stringify(sid)})`), 30000);
    await c.eval(`selectSession(${JSON.stringify(sid)})`);
    await _waitMs(1500);
    await c.eval(`applyViewMode('card')`);
    await _waitMs(1800);
    result.cardBefore = await view();
    await crashAndReload();
    result.card = await view();
    ok(result.cardBefore.currentView === 'card', '出事前会话在卡片视图', result.cardBefore);
    ok(result.card.activeSessionId === sid && result.card.currentView === 'card', '崩溃后回到这个会话，仍是卡片视图（没有被拍回终端）', result.card);

    // 4. 同一个长群 10 分钟内第 2 次
    await c.eval(`document.querySelector('[data-meeting-id="${L.A}"]').click()`);
    await waitFor('群聊卡片', () => c.eval(`window.MeetingRoom?.getActiveMeetingId?.() === ${JSON.stringify(L.A)} && document.querySelectorAll('#mr-group-chat-panel .mr-gc-msg').length > 0`), 30000);
    await _waitMs(1800);
    await crashAndReload();
    result.blocked = await view();
    ok(!result.blocked.activeMeetingId && /「长历史群」10 分钟内连续两次让界面崩溃，这次没有自动打开它/.test(result.blocked.toast), '同一个群 10 分钟内第 2 次：不自动打开，提示群名', result.blocked);
  } catch (error) {
    ok(false, '运行出错', String(error && error.stack || error).slice(0, 400));
  } finally {
    result.checks = checks;
    fs.writeFileSync(path.join(OUT, '20261210-崩溃恢复视图.json'), JSON.stringify(result, null, 1), 'utf8');
    if (c) { try { c.close(); } catch {} }
    await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(L.TEMP_ROOT, { recursive: true, force: true }); } catch {}
    const failed = checks.filter(x => !x.ok).length;
    console.log(failed ? `FAIL ${failed}/${checks.length}` : `PASS ${checks.length} checks`);
    process.exitCode = failed ? 1 : 0;
  }
}

main();
