'use strict';
// 问题目录「收起」（2026-12-04 同事诉求）：隔离 Hub（不调用模型）里用真实 Chromium 和 Hub 自己的样式，按群聊的接法建一个 1440 宽的群聊面板，
// 用真实鼠标点「收起」「展开」，截展开、收起两态；收起态下鼠标移上去不展开、新问题到达不展开且窄条问题数跟着变，
// 收起后消息区让出的宽度回到窄条宽度。用法：node tests/e2e-question-directory-fold-cdp.js [输出目录]
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const outDir = path.resolve(process.argv[2] || 'artifacts/question-directory-fold');
const tag = process.env.HUB_E2E_TAG || 'hub';
const navModule = path.join(path.resolve(__dirname, '..'), 'renderer', 'card-question-navigator.js');

const setup = `(() => {
  const { createCardQuestionNavigator } = require(${j(navModule)});
  localStorage.removeItem('hub.questionDirectoryFolded.v1');
  localStorage.setItem('hub.questionDirectoryPinned.v2.group:fold-test', 'expanded');
  const panel = document.createElement('div');
  panel.id = 'qdir-fold-panel';
  panel.style.cssText = 'position:fixed;inset:0;z-index:99999;background:var(--bg-primary,#fff)';
  document.body.appendChild(panel);
  panel.innerHTML = '<main class="mr-gc-thread" style="position:relative;height:100%"><div class="mr-gc-messages" style="height:100%;overflow:auto">'
    + Array.from({ length: 12 }, (_, i) => '<article class="mr-gc-msg user" data-user-question="true" data-gc-msg-id="u' + i + '" style="margin:14px 0;padding:12px 16px;border-radius:10px;background:rgba(52,120,246,.08)"><div class="conversation-user-text">第 ' + (i + 1) + ' 个问题：请大家一起看一下这个方案的风险和下一步</div></article>'
      + '<article class="mr-gc-msg ai" data-gc-msg-id="a' + i + '" style="margin:10px 0;padding:12px 16px;line-height:1.7">' + '成员回答：这里是一段较长的回答正文，用来看收起前后对话区的宽度。'.repeat(6) + '</article>').join('')
    + '</div><nav id="mr-question-nav" class="card-question-nav" aria-label="问题导航" hidden></nav></main>';
  const overlay = panel.querySelector('.mr-gc-messages'), root = panel.querySelector('#mr-question-nav');
  const nav = createCardQuestionNavigator({ document, window, root, overlay, layoutElement: overlay.parentElement,
    getActiveSessionId: () => 'group:fold-test', getCurrentView: () => 'card',
    getAnswerCards: () => [...overlay.querySelectorAll('.mr-gc-msg.ai')],
    requestAnimationFrame: cb => requestAnimationFrame(cb), cancelAnimationFrame: h => cancelAnimationFrame(h),
    getEntries: () => [...overlay.querySelectorAll('.mr-gc-msg[data-user-question="true"]')].map(card => ({ card, text: card.innerText, meta: '用户提问' })) });
  panel._questionDirectory = nav; nav.init(); nav.refresh();
  overlay.scrollTop = overlay.scrollHeight;
  return true;
})()`;
const state = `(() => { const p = document.getElementById('qdir-fold-panel'), root = p.querySelector('#mr-question-nav'), o = p.querySelector('.mr-gc-messages');
  const r = root.getBoundingClientRect();
  return { folded: root.classList.contains('directory-folded'), collapsed: root.classList.contains('directory-collapsed'), width: Math.round(r.width),
    padRight: getComputedStyle(o).paddingRight, foldCount: root.querySelector('.question-directory-fold-count')?.textContent || '',
    stored: localStorage.getItem('hub.questionDirectoryFolded.v1'), scrollbar: o.scrollHeight > o.clientHeight ? 'y' : 'none', docOverflow: document.documentElement.scrollHeight > innerHeight }; })()`;

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-qdir-fold-'));
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), j({ version: 1, cleanShutdown: true, meetings: [], immersiveByMeeting: {}, sessions: [] }));
  const report = { tag, results: [], failures: [] };
  let hub = null, c = null;
  const check = (name, ok, detail) => { report.results.push({ name, ok, ...detail }); if (!ok) report.failures.push(name); console.log((ok ? 'PASS ' : 'FAIL ') + name + ' ' + j(detail)); };
  const center = async sel => c.eval(`(()=>{const r=document.querySelector(${j(sel)}).getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  const click = async sel => { const p = await center(sel); await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p }); for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 }); };
  const shot = async name => { const f = path.join(outDir, `20261204-m5-${tag}-qdir-${name}.png`); fs.writeFileSync(f, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); return f; };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'background', label: `qdir-fold-${tag}`, extraEnv: { CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), DEEPSEEK_API_KEY: '', CLAUDE_PROXY: 'http://127.0.0.1:9' } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const end = Date.now() + 60000;
    while (Date.now() < end && !(await c.eval(`typeof require==='function' && document.readyState==='complete'`).catch(() => false))) await sleep(200);
    await sleep(1500);
    await c.eval(setup); await sleep(500);
    const open = await c.eval(state);
    check('默认展开（固定）', !open.folded && open.width > 200, { ...open, file: await shot('expanded') });
    await click('#qdir-fold-panel .question-directory-fold'); await sleep(400);
    const folded = await c.eval(state);
    check('点「收起」后只留窄条、记住本机设置、显示问题数', folded.folded && folded.width <= 40 && folded.stored === '1' && folded.foldCount === '12' && folded.padRight === '54px', { ...folded });
    // 鼠标在窄条上停一会儿：不展开
    const p = await center('#qdir-fold-panel #mr-question-nav');
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y + 120 }); await sleep(500);
    const hover = await c.eval(state);
    check('收起态鼠标移上去不展开', hover.folded && hover.width <= 40, hover);
    // 新问题到达：不展开，问题数跟着变，宽度逐帧不变
    const flicker = await c.eval(`(async()=>{const p=document.getElementById('qdir-fold-panel'),root=p.querySelector('#mr-question-nav'),o=p.querySelector('.mr-gc-messages');const widths=new Set();let run=true;
      const tick=()=>{widths.add(Math.round(root.getBoundingClientRect().width));if(run)requestAnimationFrame(tick);};requestAnimationFrame(tick);
      const a=document.createElement('article');a.className='mr-gc-msg user';a.dataset.userQuestion='true';a.dataset.gcMsgId='u-new';a.innerHTML='<div class="conversation-user-text">第 13 个问题：新来的</div>';o.appendChild(a);
      await new Promise(r=>setTimeout(r,600));run=false;return {widths:[...widths],foldCount:root.querySelector('.question-directory-fold-count').textContent,folded:root.classList.contains('directory-folded')};})()`);
    check('收起态新问题到达不展开不闪、问题数变为 13', flicker.folded && flicker.widths.length === 1 && flicker.foldCount === '13', { ...flicker, file: await shot('folded') });
    await click('#qdir-fold-panel .question-directory-unfold'); await sleep(400);
    const back = await c.eval(state);
    check('点窄条上的展开按钮恢复原来的固定展开', !back.folded && back.width > 200 && back.stored === '0', { ...back, file: await shot('unfolded') });
  } catch (error) {
    report.failures.push('error: ' + error.message); console.error(error);
  } finally {
    fs.writeFileSync(path.join(outDir, `20261204-m5-${tag}-qdir-fold.json`), JSON.stringify(report, null, 2));
    try { if (c) c.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  process.exit(report.failures.length ? 1 : 0);
})();
