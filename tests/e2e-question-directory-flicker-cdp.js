'use strict';
// 问题目录闪烁（2026-12-04，Issue #81 #98 + 群反馈：只在群聊、AI 思考中闪；窄窗整块闪、宽窗标题闪；点了固定也闪；鼠标不在上面也闪）。
// 隔离 Hub（不调用模型）里，用真实 Chromium 和 Hub 自己的样式，按群聊的接法建问题目录，模拟 AI 思考中的两种刷新：
//   ① 正在发言的那条消息每 50 ms 局部改一次内容（群聊的局部 patch）；
//   ② 每 400 ms 整个群聊面板重画一次（群聊的整面板兜底重画：旧目录 dispose、innerHTML 重建、新目录 init + refresh）。
// 逐帧记录目录宽度、背景、标题计数、列表滚动位置，以及目录列表被整表重建的次数。窄窗（700 宽）和宽窗（1440 宽）、
// 自动收起与固定展开各跑一遍。用法：node tests/e2e-question-directory-flicker-cdp.js [输出目录]（HUB_E2E_TAG 区分前后）
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const outDir = path.resolve(process.argv[2] || 'artifacts/question-directory-flicker');
const tag = process.env.HUB_E2E_TAG || 'hub';
const navModule = path.join(process.env.HUB_ENTRY || path.resolve(__dirname, '..'), 'renderer', 'card-question-navigator.js');

// 在页面里搭一个群聊面板并跑 durationMs，返回逐帧统计。
const scenario = ({ width, pinned, durationMs }) => `(async () => {
  const { createCardQuestionNavigator } = require(${j(navModule)});
  const key = 'hub.questionDirectoryPinned.v2.group:flicker-test';
  localStorage.setItem(key, ${j(pinned ? 'expanded' : 'collapsed')});
  const panel = document.createElement('div');
  panel.style.cssText = 'position:fixed;left:0;top:0;width:${width}px;height:820px;z-index:99999;background:var(--bg-primary,#fff)';
  document.body.appendChild(panel);
  const QUESTIONS = 24;
  let tick = 0;
  const html = () => '<main class="mr-gc-thread" style="position:relative;height:100%"><div class="mr-gc-messages" style="height:100%;overflow:auto">'
    + Array.from({ length: QUESTIONS }, (_, i) => '<article class="mr-gc-msg user" data-user-question="true" data-gc-msg-id="u' + i + '"><div class="conversation-user-text">第 ' + (i + 1) + ' 个问题：群聊里请大家看一下这一块</div></article>'
      + '<article class="mr-gc-msg ai" data-gc-msg-id="a' + i + '"><p>' + '回答正文。'.repeat(40) + '</p></article>').join('')
    + '<article class="mr-gc-msg ai" data-gc-msg-id="pending-x"><p class="live">思考中 ' + tick + '</p></article>'
    + '</div><nav id="mr-question-nav" class="card-question-nav" aria-label="问题导航" hidden></nav></main>';
  let nav = null;
  function render() {
    panel._questionDirectory?.dispose();
    panel.innerHTML = html();
    const overlay = panel.querySelector('.mr-gc-messages'), root = panel.querySelector('#mr-question-nav');
    nav = createCardQuestionNavigator({ document, window, root, overlay, layoutElement: overlay.parentElement,
      getActiveSessionId: () => 'group:flicker-test', getCurrentView: () => 'card',
      getAnswerCards: () => [...overlay.querySelectorAll('.mr-gc-msg.ai')],
      requestAnimationFrame: cb => requestAnimationFrame(cb), cancelAnimationFrame: h => cancelAnimationFrame(h),
      getEntries: () => [...overlay.querySelectorAll('.mr-gc-msg[data-user-question="true"]')].map((card, i) => ({ card, text: card.innerText, meta: (i % 3) + ' 位成员已回复' })) });
    panel._questionDirectory = nav; nav.init(); nav.refresh();
    overlay.scrollTop = overlay.scrollHeight;
  }
  render();
  await new Promise(r => setTimeout(r, 600));
  // 宽窗固定展开时，先把目录列表滚到底（最新提问处），看重画后会不会被打回顶部。
  const track0 = panel.querySelector('.card-question-nav-track');
  if (track0) track0.scrollTop = track0.scrollHeight;
  await new Promise(r => setTimeout(r, 100));
  const stats = { frames: 0, widths: new Set(), bgs: new Set(), counts: new Set(), widthChanges: 0, bgChanges: 0, countChanges: 0, trackRebuilds: 0, trackTopResets: 0,
    initialTrackTop: track0 ? Math.round(track0.scrollTop) : -1 };
  let last = null;
  const watch = new MutationObserver(rs => { for (const r of rs) if (r.target.classList?.contains('card-question-nav-track') && r.removedNodes.length >= QUESTIONS) stats.trackRebuilds++; });
  watch.observe(panel, { childList: true, subtree: true });
  const end = performance.now() + ${durationMs};
  const patch = setInterval(() => { tick++; const live = panel.querySelector('.mr-gc-msg[data-gc-msg-id="pending-x"]'); if (live) live.innerHTML = '<p class="live">思考中 ' + tick + '</p>'; }, 50);
  const full = setInterval(render, 400);
  await new Promise(resolve => {
    const frame = () => {
      const root = panel.querySelector('#mr-question-nav'), cs = root && getComputedStyle(root), track = root?.querySelector('.card-question-nav-track');
      const now = { w: root && !root.hidden ? Math.round(root.getBoundingClientRect().width) : 0, bg: cs ? cs.backgroundColor : '', count: root?.querySelector('.question-directory-count')?.textContent || '',
        top: track ? Math.round(track.scrollTop) : 0 };
      stats.frames++; stats.widths.add(now.w); stats.bgs.add(now.bg); stats.counts.add(now.count);
      if (last) { if (now.w !== last.w) stats.widthChanges++; if (now.bg !== last.bg) stats.bgChanges++; if (now.count !== last.count) stats.countChanges++; if (now.top < last.top - 20) stats.trackTopResets++; }
      last = now;
      if (performance.now() < end) requestAnimationFrame(sample); else resolve();
    };
    // 每帧画完之后再量（rAF 里排一个 0 ms 定时器），量到的就是屏幕上实际显示的样子。
    const sample = () => setTimeout(frame, 0);
    requestAnimationFrame(sample);
  });
  clearInterval(patch); clearInterval(full); watch.disconnect();
  window.__qdirShotPanel = panel;
  return { ...stats, widths: [...stats.widths], bgs: [...stats.bgs], counts: [...stats.counts] };
})()`;

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-qdir-flicker-'));
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), j({ version: 1, cleanShutdown: true, meetings: [], immersiveByMeeting: {}, sessions: [] }));
  const entryPath = path.join(root, 'foreground-scheduling.cjs');
  fs.writeFileSync(entryPath, `const {app}=require('electron');app.on('browser-window-created',(_e,w)=>w.webContents.setBackgroundThrottling(false));require(${j(path.join(process.env.HUB_ENTRY || path.resolve(__dirname, '..'), 'main-bootstrap.js'))});`);
  const env = { CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), DEEPSEEK_API_KEY: '', CLAUDE_PROXY: 'http://127.0.0.1:9' };
  const report = { tag, entry: process.env.HUB_ENTRY || 'worktree', cases: [], failures: [] };
  let hub = null, c = null;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'background', label: `qdir-flicker-${tag}`, entryPath, extraEnv: env });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const end = Date.now() + 60000;
    while (Date.now() < end && !(await c.eval(`typeof require==='function' && document.readyState==='complete'`).catch(() => false))) await sleep(200);
    await sleep(1500);
    const CASES = [
      { key: 'narrow-auto', title: '窄窗（700 宽）自动收起', width: 700, pinned: false },
      { key: 'wide-auto', title: '宽窗（1100 宽）自动收起', width: 1100, pinned: false },
      { key: 'wide-pinned', title: '宽窗（1100 宽）固定展开', width: 1100, pinned: true },
    ];
    for (const x of CASES) {
      const r = await c.eval(scenario({ width: x.width, pinned: x.pinned, durationMs: 3000 }));
      const file = path.join(outDir, `20261204-m5-${tag}-qdir-${x.key}.png`);
      fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      await c.eval(`(()=>{const p=window.__qdirShotPanel;p._questionDirectory?.dispose();p.remove();return true;})()`);
      const checks = [
        ['目录宽度逐帧不变', r.widthChanges === 0],
        ['目录背景逐帧不变', r.bgChanges === 0],
        ['标题计数逐帧不变', r.countChanges === 0],
        ['局部刷新不整表重建目录列表', r.trackRebuilds <= Math.ceil(3000 / 400) + 1],
        ['目录列表滚动位置不被打回顶部', r.trackTopResets === 0],
      ];
      const failed = checks.filter(([, ok]) => !ok).map(([n]) => n);
      report.cases.push({ ...x, ...r, failed, file });
      for (const n of failed) report.failures.push(`${x.title}：${n}`);
      console.log(`${failed.length ? 'FAIL' : 'PASS'} ${x.title} ${j({ frames: r.frames, widths: r.widths, widthChanges: r.widthChanges, bgChanges: r.bgChanges, countChanges: r.countChanges, counts: r.counts, trackRebuilds: r.trackRebuilds, trackTopResets: r.trackTopResets, initialTrackTop: r.initialTrackTop })}${failed.length ? ' ← ' + failed.join('；') : ''}`);
    }
  } catch (error) {
    report.failures.push('error: ' + error.message); console.error(error);
  } finally {
    fs.writeFileSync(path.join(outDir, `20261204-m5-${tag}-qdir-flicker.json`), JSON.stringify(report, null, 2));
    try { if (c) c.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  process.exit(report.failures.length ? 1 : 0);
})();
