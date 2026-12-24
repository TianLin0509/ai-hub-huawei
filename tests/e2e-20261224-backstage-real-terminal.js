'use strict';
// 2026-12-24：「后台」只有一个意思——立即打开真实终端。隔离 Hub + 真实 node-pty，真实鼠标点按钮，不放任何账号：
// 卡片侧用 tests/fixtures/claude-stream.js 回放，终端侧用 PATH 里的替身 claude（回放真机录下的启动画面，并回显键盘输入）。
// 用法：node tests/e2e-20261224-backstage-real-terminal.js [截图目录] [main=只跑单屏 | split=只跑双屏与失败重试]
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net'), assert = require('assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const ONLY = process.argv[3] || 'all';
const REPO = path.resolve(__dirname, '..');
const J = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const port = () => new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-backstage-rt-'));
  const out = path.resolve(process.argv[2] || path.join(root, 'shots')); fs.mkdirSync(out, { recursive: true });
  const bin = path.join(root, 'bin'), work = path.join(root, 'work'), claudeHome = path.join(root, 'claude');
  for (const d of [bin, work, path.join(work, 'proj'), path.join(work, 'proj2'), claudeHome]) fs.mkdirSync(d);
  const failFlag = path.join(root, 'fail-terminal');
  const screen = path.join(__dirname, 'fixtures', 'claude-pty-startup', '20261203-claude-2.1.322-manual-mode.txt');
  fs.writeFileSync(path.join(bin, 'claude-standin.js'), `const fs=require('fs');
if(process.argv.includes('--version')){console.log('2.1.322 (Claude Code)');process.exit(0)}
if(process.argv.includes('--help')){console.log('Usage: claude [options]\\n  --model <model>\\n  --effort <level>\\n  --permission-mode <mode>\\n  --settings <file>\\n  --mcp-config <c>\\n  --session-id <uuid>\\n  -r, --resume [value]');process.exit(0)}
if(process.argv.includes('stream-json')){require(${J(path.join(__dirname, 'fixtures', 'claude-stream.js'))});}
else{ if(fs.existsSync(${J(failFlag)}))process.exit(1);
process.stdout.write(fs.readFileSync(${J(screen)},'utf8'));
try{process.stdin.setRawMode(true)}catch{};process.stdin.on('data',d=>process.stdout.write(d));setInterval(()=>{},1e6);}
`);
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\nnode "%~dp0claude-standin.js" %*\r\n');
  const result = { checks: [], timings: {}, shots: [], passed: false };
  const check = (ok, name, detail) => { result.checks.push({ ok: !!ok, name, detail }); if (!ok) throw new Error(name + ' ' + J(detail)); };
  let hub, c, sid, failShot = null;
  try {
    const pathKey = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') || 'PATH';
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: path.join(root, 'data'), port: await port(), windowMode: 'hidden', label: 'backstage-rt', extraEnv: {
      [pathKey]: bin + path.delimiter + process.env[pathKey], CLAUDE_CONFIG_DIR: claudeHome, CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), AI_HUB_WORKSPACE_ROOT: work,
      CLAUDE_HUB_CLAUDE_STREAM_FIXTURE: path.join(__dirname, 'fixtures', 'claude-stream.js'), CLAUDE_HUB_CLAUDE_FIXTURE_MODE: 'steer', CLAUDE_HUB_FIXTURE_TOOL_MS: '60000',
      CLAUDE_HUB_AGENT_RUNTIME: 'pty', HUB_STRUCTURED_PRIMARY: '1', DEEPSEEK_API_KEY: '', CLAUDE_HUB_ASSISTANT_TIMER: '0', AI_HUB_TEST_FREE_CLAIM_GATEWAY: 'http://127.0.0.1:9/' } });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url || ''));
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, label, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = await c.eval(expr); if (v) return v; } catch {} await sleep(50); }
      throw Error('等待超时：' + label + ' ' + J(await look().catch(() => null))); };
    const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, `20261224-backstage-${name}.png`); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
    failShot = () => shot('error');
    const look = () => c.eval(`(() => { const b = document.getElementById('btn-backstage'), m = document.getElementById('btn-backstage-menu'), t = terminalCache.get(activeSessionId); let text = '';
      try { const a = t.terminal.buffer.active; for (let i = 0; i < a.length; i++) text += a.getLine(i).translateToString(true) + '\\n'; } catch {}
      const tabs = document.querySelector('.codex-backstage:not([hidden]) .cb-tabs');
      const shown = el => !!el && el.getClientRects().length > 0;
      return { view: currentView, channel: channelUi.store.get(activeSessionId)?.channel || null, phase: channelUi.store.get(activeSessionId)?.phase || null, label: b.querySelector('span').textContent, title: b.title || b.dataset.hubTip,
        btn: shown(b), menuBtn: shown(m), tabs: shown(tabs) && [...tabs.children].some(shown), real: /v2\.1\.322/.test(text), termShown: shown(t?.container),
        status: document.querySelector('.composer-status-text')?.textContent || '', action: [...document.querySelectorAll('.composer-status-action')].filter(shown).map(x => x.textContent).join('|') }; })()`);
    const mouse = async (selector, button = 'left') => {
      const p = await c.eval(`(() => { const el = [...document.querySelectorAll(${J(selector)})].find(e => e.getClientRects().length); if (!el) return null; const r = el.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2; const top = document.elementFromPoint(x, y); return { x, y, w: r.width, h: r.height, hit: el.contains(top), top: top && (top.id || String(top.className?.baseVal ?? top.className)) }; })()`);
      check(p && p.hit, `${selector} 看得见、点得到`, p);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: type === 'mouseMoved' ? 'none' : button, clickCount: type === 'mouseMoved' ? 0 : 1 });
    };
    await until(`typeof sessions !== 'undefined' && typeof selectSession === 'function' && typeof channelUi === 'object'`, '界面就绪');
    sid = (await c.eval(`ipcRenderer.invoke('create-session', ${J({ kind: 'claude', opts: { cwd: path.join(work, 'proj') } })})`)).id;
    await until(`sessions.has(${J(sid)})`, '会话出现');
    await c.eval(`selectSession(${J(sid)})`);
    await until(`currentView === 'card' && channelUi.statusFor(sessions.get(${J(sid)})).channel === 'structured' && !!document.querySelector('.floating-input-box')`, '卡片会话就绪');
    await sleep(1500);
    let s = await look(); await shot('1-card');
    check(s.btn && !s.menuBtn && s.label === '后台', '卡片里直接有「后台」，旁边没有第二个选择', s);

    let t0; if (ONLY !== 'split') {
    t0 = Date.now(); await mouse('#btn-backstage');
    await until(`document.getElementById('btn-backstage').textContent.includes('打开中') || document.querySelector('.terminal-warmup') || currentView === 'pty'`, '点下去有反应', 2000); result.timings.firstFeedbackMs = Date.now() - t0;
    await sleep(600); const opening = await look(); result.opening = opening; await shot('2-opening');
    check(opening.view === 'pty' || /打开中/.test(opening.label) || opening.phase === 'handing-off', '打开过程中一直有进度', opening);
    await until(`currentView === 'pty'`, '画面切到终端'); result.timings.viewSwitchMs = Date.now() - t0;
    await until(`currentView === 'pty' && channelUi.store.get(activeSessionId)?.channel === 'pty' && channelUi.store.get(activeSessionId)?.phase === 'active'`, '一次点击进真实终端');
    result.timings.openMs = Date.now() - t0;
    await until(`(() => { const a = terminalCache.get(activeSessionId).terminal.buffer.active; for (let i = 0; i < a.length; i++) if (/v2\.1\.322/.test(a.getLine(i).translateToString(true))) return true; })()`, '终端里是真实进程的画面');
    await sleep(500); s = await look(); await shot('3-terminal');
    check(s.real && s.termShown && !s.tabs, '看到的是真实终端，没有「工作记录」页签', s);
    await c.eval(`terminalCache.get(activeSessionId).terminal.focus()`); await c.send('Input.insertText', { text: 'typed-ok' });
    await until(`(() => { const a = terminalCache.get(activeSessionId).terminal.buffer.active; for (let i = 0; i < a.length; i++) if (/typed-ok/.test(a.getLine(i).translateToString(true))) return true; })()`, '键盘能打进终端', 5000);
    check(true, '键盘能直接打进终端');

    await mouse('#btn-backstage'); await until(`currentView === 'card'`, '再点回卡片', 3000);
    t0 = Date.now(); await mouse('#btn-backstage'); await until(`currentView === 'pty'`, '终端开着时立即切回', 3000); result.timings.reopenMs = Date.now() - t0;
    await mouse('#btn-backstage'); await until(`currentView === 'card'`, '回卡片', 3000);
    await mouse('#btn-backstage', 'right'); await sleep(200); await shot('4-right-click');
    const items = await c.eval(`[...document.querySelectorAll('#backstage-menu button')].filter(b => b.getClientRects().length).map(b => b.querySelector('strong').textContent)`);
    check(items.includes('左右并排') && items.includes('收起真实终端') && !items.some(x => /立即/.test(x)), '低频项仍在右键菜单里，隐藏项不露出来', items);
    check(await c.eval(`[...document.querySelectorAll('#backstage-menu svg')].filter(x => x.getClientRects().length).every(x => getComputedStyle(x).fill === 'none')`), '菜单图标是线条，不是黑块');
    await mouse('#backstage-menu [data-backstage-action="force-pty"]');
    await until(`channelUi.store.get(activeSessionId)?.channel === 'structured' && channelUi.store.get(activeSessionId)?.phase === 'active'`, '收起真实终端');

    // 回合进行中：也是立即打开，不等这一轮。
    await c.eval(`ipcRenderer.invoke('session:send-prompt', { sessionId: ${J(sid)}, text: '跑一个长任务', clientSubmissionId: 'long-1' })`);
    await until(`['running','starting'].includes(sessions.get(${J(sid)})?.nativeRuntime?.state)`, '回合开始', 10000); await sleep(1200);
    s = await look(); check(/会中断正在进行的这一轮/.test(s.title), '悬停说明会中断正在进行的这一轮', s.title);
    t0 = Date.now(); await mouse('#btn-backstage');
    await until(`currentView === 'pty' && channelUi.store.get(activeSessionId)?.channel === 'pty' && channelUi.store.get(activeSessionId)?.phase === 'active'`, '回合进行中也立即打开');
    result.timings.openWhileRunningMs = Date.now() - t0; await sleep(800); result.runningAfter = await look(); await shot('5-opened-while-running');
    await mouse('#btn-backstage', 'right'); await sleep(200); await mouse('#backstage-menu [data-backstage-action="force-pty"]');
    await until(`channelUi.store.get(activeSessionId)?.channel === 'structured' && channelUi.store.get(activeSessionId)?.phase === 'active' && currentView === 'card'`, '收起后回到卡片，不停在工作记录');
    check(true, '收起后回到卡片，不停在工作记录');
    }

    // 打开失败：终端进程一启动就退出；修好后左键就能重新打开，不停在失效的终端上。
    if (ONLY !== 'main') {
    await c.eval(`ipcRenderer.invoke('session:interrupt', { sessionId: ${J(sid)} }).catch(() => {})`);
    const other = (await c.eval(`ipcRenderer.invoke('create-session', ${J({ kind: 'claude', opts: { cwd: path.join(work, 'proj2') } })})`)).id;
    await until(`sessions.has(${J(other)}) && channelUi.statusFor(sessions.get(${J(other)})).channel === 'structured'`, '第二个会话'); await sleep(1500);

    // 双屏：右屏点「后台」开的是右屏的终端，左屏不动；右键收起的也是右屏。
    await c.eval(`(async () => { if (activeSessionId !== ${J(sid)}) await selectSession(${J(sid)}); document.querySelector('[data-session-layout="two"]').click(); await sessionSplit.route(${J(other)}, 'right'); })()`);
    await until(`sessionSplit.isSecondaryFocused() && sessionSplit.secondary()?.sessionId === ${J(other)}`, '右屏聚焦'); await sleep(800);
    const ch = id => `channelUi.store.get(${J(id)})?.channel`, active = id => `channelUi.store.get(${J(id)})?.phase === 'active'`;
    const leftBefore = await c.eval(ch(sid));
    await mouse('#btn-backstage');
    await until(`sessionSplit.secondary()?.mode() === 'pty' && ${ch(other)} === 'pty' && ${active(other)}`, '右屏进真实终端'); await sleep(1500); await shot('6-split-right');
    result.right = await c.eval(`(() => { const t = terminalCache.get(${J(other)}); const a = t.terminal.buffer.active; let text = ''; for (let i = 0; i < a.length; i++) text += a.getLine(i).translateToString(true) + '\\n';
      const r = t.container.getBoundingClientRect(), top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { paused: t.terminal._core._renderService._isPaused, real: /v2\\.1\\.322/.test(text), len: a.length, base: a.baseY, viewportY: a.viewportY, w: r.width, h: r.height, covered: !t.container.contains(top), top: String(top?.className || top?.id), tail: text.trim().slice(-300) }; })()`);
    check(result.right.real && !result.right.paused && result.right.h > 100 && !result.right.covered, '右屏看到的是真实终端的画面', result.right);
    check(await c.eval(`currentView === 'card'`) && (await c.eval(ch(sid))) === leftBefore, '左屏不受影响');
    await mouse('#btn-backstage'); await until(`sessionSplit.secondary().mode() === 'card'`, '右屏回卡片', 3000);
    await mouse('#btn-backstage'); await until(`sessionSplit.secondary().mode() === 'pty'`, '右屏终端开着时立即切回', 3000);
    check((await c.eval(ch(other))) === 'pty' && await c.eval(active(other)), '右屏来回切不重新接管');
    await mouse('#btn-backstage', 'right'); await sleep(200); await mouse('#backstage-menu [data-backstage-action="force-pty"]');
    await until(`${ch(other)} === 'structured' && ${active(other)} && sessionSplit.secondary().mode() === 'card'`, '右键收起的是右屏，并回到卡片');
    check((await c.eval(ch(sid))) === leftBefore, '收起右屏时左屏通道没变');
    await c.eval(`document.querySelector('[data-session-layout="single"]').click()`); await until(`!sessionSplit.isSecondaryFocused() && activeSessionId === ${J(other)}`, '回到单屏'); await sleep(800);

    fs.writeFileSync(failFlag, '1'); await mouse('#btn-backstage');
    await until(`!['pty','pty-now','force'].some(to => channelUi.isTakeoverBusy(activeSessionId, to)) && channelUi.store.get(activeSessionId)?.phase !== 'handing-off'`, '失败有终态', 110000); await sleep(500);
    result.afterFail = await look(); await shot('7-failed');
    fs.unlinkSync(failFlag);
    if (result.afterFail.view === 'pty') { await mouse('#btn-backstage'); await until(`currentView === 'card'`, '失败后能回卡片', 5000); }
    await c.eval(`document.querySelector('#hub-err-toast [data-hub-err-toast="close"]')?.click()`); await sleep(300);
    await mouse('#btn-backstage');
    await until(`currentView === 'pty' && channelUi.store.get(activeSessionId)?.channel === 'pty' && channelUi.store.get(activeSessionId)?.phase === 'active' && terminalCache.get(activeSessionId).terminal.buffer.active.length > 0`, '失败后左键能重新打开', 40000); await sleep(1500);
    result.afterRetry = await look(); await shot('8-retried'); check(result.afterRetry.real, '重新打开后是真实终端', result.afterRetry);
    }
    result.passed = true;
  } catch (error) { result.error = error.stack || String(error); process.exitCode = 1; try { await failShot?.(); } catch {} }
  finally {
    try { c?.close?.(); } catch {}
    try { if (hub) await gracefulQuit(hub); } catch (error) { result.quit = error.message; }
    fs.writeFileSync(path.join(out, '20261224-backstage-report.json'), JSON.stringify(result, null, 1));
    console.log(JSON.stringify({ ...result, checks: result.checks.filter(x => !x.ok).length + ' 失败 / ' + result.checks.length }, null, 1));
  }
})();
