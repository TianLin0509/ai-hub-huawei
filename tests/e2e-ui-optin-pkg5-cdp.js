'use strict';
// 按需降开销 包5（2026-12-10）真实界面用例：隔离 Hub（隐藏窗口 1440x900）+ CodeAgent 忙碌替身。
//   1 首屏没加载群聊页（meeting-room.js）、公式组件（katex）、分身页；
//   2 开 3 个在跑的会话，侧栏「运行中」没有无限动画（截图看静态样式）；
//   3 窗口隐藏 60 秒：界面侧周期定时器按来源文件计唤醒次数（待你看 / 进展页 / 侧栏计时 / 状态对账应为 0）；
//   4 有公式的内容才加载 katex，加载后公式正常渲染（截图）；
//   5 第一次打开群聊才加载 meeting-room.js，群聊页正常打开（截图）。
// 用法：node tests/e2e-ui-optin-pkg5-cdp.js [截图目录] [结果 json 路径]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/ui-optin-pkg5');
const jsonOut = path.resolve(process.argv[3] || path.join(out, '20261210-ui-optin-pkg5.json'));
const HIDDEN_MS = Number(process.env.PKG5_HIDDEN_MS) || 60000;
const VISIBLE_MS = Number(process.env.PKG5_VISIBLE_MS) || 30000;
const { launchIsolatedHub, gracefulQuit, _waitMs } = require(path.join(repo, 'tests/helpers/hub-launcher'));
const { connectFirstPage } = require(path.join(repo, 'tests/helpers/cdp-client'));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const j = JSON.stringify;

// 页面加载前装上：给 setInterval 记账（按创建它的源文件），数每个来源的触发次数。
const INTERVAL_PROBE = `(() => {
  const orig = window.setInterval.bind(window), origClear = window.clearInterval.bind(window);
  const live = new Map(); const fires = {};
  window.__pkg5 = { live, fires };
  const srcOf = () => {
    const frames = String(new Error().stack || '').split('\\n').slice(2);
    for (const line of frames) {
      const m = line.match(/([\\w.-]+\\.js):(\\d+)/);
      if (m && m[1] !== 'visible-interval.js') return m[1] + ':' + m[2];
    }
    return '?';
  };
  window.setInterval = function (fn, ms, ...rest) {
    const src = srcOf();
    const wrapped = typeof fn === 'function' ? function () { fires[src] = (fires[src] || 0) + 1; return fn.apply(this, arguments); } : fn;
    const id = orig(wrapped, ms, ...rest);
    live.set(id, { src, ms });
    return id;
  };
  window.clearInterval = function (id) { live.delete(id); return origClear(id); };
})();`;

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-optin-pkg5-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), ws = path.join(root, 'ws'), cac = path.join(root, 'cac');
  for (const d of [home, data, ws, cac, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  const env = { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home,
    CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0',
    AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-busy-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: cac,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), BUSY_FAKE_TOOL_MS: '1500', BUSY_FAKE_STOP_FILE: path.join(root, 'stop') };
  const results = []; const facts = {};
  const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log(ok ? 'PASS' : 'FAIL', name, j(detail)); };
  let hub, c, error = null;
  const shot = async (name, clip) => {
    const img = await c.send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
    const file = path.join(out, `20261210-m5-${name}.png`);
    fs.writeFileSync(file, Buffer.from(img.data, 'base64'));
    facts.shots = [...(facts.shots || []), file];
  };
  const until = async (expr, ms = 40000) => { for (const end = Date.now() + ms; Date.now() < end;) { const v = await c.eval(expr).catch(() => null); if (v) return v; await _waitMs(300); } return null; };
  const rate = (a, b, ms) => {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    const res = {};
    for (const k of keys) { const n = (b[k] || 0) - (a[k] || 0); if (n) res[k] = Math.round(n * 60000 / ms * 10) / 10; }
    return res;
  };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'ui-optin-pkg5', windowMode: 'hidden', extraEnv: env });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof ipcRenderer!=='undefined'&&typeof selectSession==='function'`);
    await c.send('Page.enable').catch(() => {});
    await c.send('Page.addScriptToEvaluateOnNewDocument', { source: INTERVAL_PROBE });
    await c.send('Page.reload', { ignoreCache: true });
    await _waitMs(1500);
    if (!await until(`typeof ipcRenderer!=='undefined'&&typeof selectSession==='function'&&!!window.__pkg5`, 60000)) throw Error('定时器探针没装上（页面重载后 window.__pkg5 不存在）');
    await _waitMs(3000);

    // 1 首屏
    const first = await c.eval(`(()=>({scripts:[...document.scripts].map(s=>s.getAttribute('src')).filter(Boolean),
      meetingRoom: typeof window.MeetingRoom, katex: typeof window.katex, lazyMath: !!window.renderMathInElement?.__hubLazyMath,
      avatarModule: Object.keys(require.cache).some(k => /avatar-page\.js$/i.test(k)),
      meetingModule: Object.keys(require.cache).some(k => /meeting-room-format\.js$/i.test(k))}))()`);
    facts.firstScreen = { ...first, scripts: first.scripts.length };
    check('first-screen-no-meeting-room', first.meetingRoom === 'undefined' && !first.scripts.some(s => /meeting-room\.js$/.test(s)) && !first.meetingModule, first.scripts.filter(s => /meeting|katex/.test(s)));
    check('first-screen-no-katex', first.katex === 'undefined' && first.lazyMath && !first.scripts.some(s => /katex/.test(s)), { katex: first.katex, lazyMath: first.lazyMath });
    // 分身页：首屏模块没进 require 缓存；点「分身」后才进（入口按服务探测结果显示，没入口时如实记下）。
    const avatarOpen = await c.eval(`(async()=>{const b=document.getElementById('btn-avatar');for(let i=0;i<30&&b&&b.hidden;i++)await new Promise(r=>setTimeout(r,200));
      const entry=!!(b&&b.isConnected&&!b.hidden); if(entry){b.click();await new Promise(r=>setTimeout(r,800));window.__avatarHide?.();}
      return {entry, loadedAfterClick:Object.keys(require.cache).some(k=>/avatar-page\\.js$/i.test(k))};})()`);
    facts.avatar = { loadedAtStart: first.avatarModule, ...avatarOpen };
    check('first-screen-no-avatar-page', !first.avatarModule && (!avatarOpen.entry || avatarOpen.loadedAfterClick), facts.avatar);

    // 2 三个在跑的会话
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const created = await c.eval(`ipcRenderer.invoke('create-session',${j({ kind: 'codeagent', opts: { cwd: ws, effort: 'low', mcpProfile: 'none' } })})`);
      if (!created?.id) throw Error('create-session failed');
      ids.push(created.id);
    }
    await c.eval(`selectSession(${j(ids[0])})`);
    const running = await until(`(()=>{const n=[...sessions.values()].filter(s=>s.status==='running'||s._agentWorking===true).length;return n>=2?n:0})()`, 60000);
    await _waitMs(4000);
    const sidebarAnim = await c.eval(`(()=>{const list=document.getAnimations().filter(a=>{try{return a.effect.getTiming().iterations===Infinity && a.effect.target && a.effect.target.closest && a.effect.target.closest('#session-list')}catch{return false}});
      const marks=[...document.querySelectorAll('#session-list .sl-state-dot, #session-list .s2-st[data-s2="work"], #session-list .sl-dot.run, #session-list .sl-dot.start')];
      return {infinite:list.length, names:list.map(a=>a.animationName), runMarks:marks.length, styles:marks.slice(0,3).map(m=>{const cs=getComputedStyle(m);return {cls:m.className, anim:cs.animationName, color:cs.color||cs.backgroundColor, shadow:cs.boxShadow}})}})()`);
    facts.sidebar = { running, ...sidebarAnim };
    check('sidebar-running-static', running >= 2 && sidebarAnim.runMarks >= 1 && sidebarAnim.infinite === 0, facts.sidebar);
    const rect = await c.eval(`(()=>{const r=document.getElementById('session-sidebar')?.getBoundingClientRect();return r?{x:r.x,y:r.y,width:r.width,height:Math.min(r.height,600)}:null})()`);
    await shot('1-sidebar-running-static', rect);
    await shot('1-full-1440');

    // 3 定时器：先看得见 30 秒，再隐藏 60 秒
    // 本包改成「只在看得见时走」的定时器：按源码里 visibleInterval( 调用所在的「文件:行」认，探针记的正是这个调用点。
    const pkg5Sites = new Set();
    for (const file of ['renderer.js', 'attention-jump.js', 'progress-view.js', 'session-list-renderer.js', 'subagent-progress-view.js']) {
      fs.readFileSync(path.join(repo, 'renderer', file), 'utf8').split('\n').forEach((line, i) => { if ((/visibleInterval\(/.test(line) || /setTimer: \(fn, ms\) => clockWindow\.setInterval/.test(line)) && !/require\('\.\/visible-interval\.js'\);?\s*$/.test(line) && !/^\s*\/\//.test(line)) pkg5Sites.add(`${file}:${i + 1}`); });
    }
    const siteOf = s => s.split(' @')[0];
    const f0 = await c.eval(`({...window.__pkg5.fires})`);
    const liveVisible = await c.eval(`[...window.__pkg5.live.values()].map(v=>v.src+' @'+v.ms)`);
    await _waitMs(VISIBLE_MS);
    const f1 = await c.eval(`({...window.__pkg5.fires})`);
    await c.eval(`(document.__hubRealVisibility.setWindowHidden(true), document.hidden)`);
    const liveHidden = await c.eval(`[...window.__pkg5.live.values()].map(v=>v.src+' @'+v.ms)`);
    const pkg5Visible = liveVisible.filter(s => pkg5Sites.has(siteOf(s)));
    facts.pkg5Sites = [...pkg5Sites];
    facts.pkg5LiveVisible = pkg5Visible;
    // 不空转：看得见时这些定时器确实挂着（至少待你看、进展页、侧栏计时、状态对账、子任务条各一个）。
    check('visible-pkg5-intervals-present', ['attention-jump.js', 'progress-view.js', 'session-list-renderer.js', 'subagent-progress-view.js', 'renderer.js'].every(f => pkg5Visible.some(s => s.startsWith(f + ':'))), { pkg5Visible });
    await _waitMs(HIDDEN_MS);
    const f2 = await c.eval(`({...window.__pkg5.fires})`);
    await c.eval(`(document.__hubRealVisibility.setWindowHidden(false), document.hidden)`);
    await _waitMs(1500);
    const visibleRate = rate(f0, f1, VISIBLE_MS), hiddenRate = rate(f1, f2, HIDDEN_MS);
    const sum = o => Math.round(Object.values(o).reduce((a, b) => a + b, 0) * 10) / 10;
    const ours = /^(attention-jump|progress-view|session-list-renderer|renderer)\.js:/;
    const oursHidden = Object.fromEntries(Object.entries(hiddenRate).filter(([k]) => ours.test(k)));
    const oursLive = liveHidden.filter(s => pkg5Sites.has(siteOf(s)));
    facts.timers = { visiblePerMin: visibleRate, visibleTotal: sum(visibleRate), hiddenPerMin: hiddenRate, hiddenTotal: sum(hiddenRate), liveWhileHidden: liveHidden };
    check('hidden-no-pkg5-intervals', oursLive.length === 0, { oursLive, oursHidden });

    // 4 公式：走真实卡片渲染路径，模拟流式回复——先只有文字（不加载 katex），同一张卡原地更新时第一次出现公式，
    //   katex 加载完后在屏的卡要渲染出公式（复审必改 1 的场景）。
    await c.eval(`(selectSession(${j(ids[1])}), applyViewMode('card'), 1)`);
    await _waitMs(2000);
    const TURN = 'pkg5-stream-math';
    const textOnly = '先给结论：小区容量主要受带宽和信噪比限制，下面给公式。';
    const withMath = textOnly + '\n\n香农容量 \\(C = B\\log_2(1+\\mathrm{SNR})\\)，多用户总速率满足\n\n$$\\sum_{k=1}^{K} R_k \\le C$$\n';
    const ts = Date.now();
    const mount = text => c.eval(`(()=>{const card=turnCardRenderer.mountSessionTurnCard(${j(ids[1])},${j({ id: TURN, role: 'assistant', ts, text })},{container:document.getElementById('msg-overlay')});return !!card})()`);
    const before1 = await c.eval(`typeof window.katex`);
    const m1 = await mount(textOnly);
    await _waitMs(500);
    const afterText = await c.eval(`({katex:typeof window.katex, scripts:[...document.scripts].filter(s=>/katex/.test(s.src)).length})`);
    const m2 = await mount(withMath);
    const card = `document.querySelector('#msg-overlay .turn-card[data-turn-id="${TURN}"]')`;
    const rendered = await until(`(()=>{const c=${card};return c&&c.querySelectorAll('.katex').length>=2?c.querySelectorAll('.katex').length:0})()`, 15000);
    const mathState = await c.eval(`(()=>{const c=${card};const b=c&&c.querySelector('.turn-body');return {inDoc:!!c, katex:typeof window.katex, mathRendered:b&&b.dataset.mathRendered, katexNodes:c?c.querySelectorAll('.katex').length:0, rawLeft:b?/\\\\\\(|\\$\\$/.test(b.textContent):null}})()`);
    facts.math = { before: before1, mountedText: m1, afterTextOnly: afterText, mountedMath: m2, ...mathState };
    check('katex-not-loaded-for-plain-text', before1 === 'undefined' && afterText.katex === 'undefined' && afterText.scripts === 0, facts.math);
    check('streaming-card-first-math-renders', m1 && m2 && !!rendered && mathState.mathRendered === 'true' && mathState.rawLeft === false, facts.math);
    // 卡片滚到可见处再截；量不到合适的框就截整屏（截图超时不影响前面的判定）。
    const cardRect = await c.eval(`(()=>{const el=${card};if(!el)return null;el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect();const h=Math.min(r.height,360);return r.width>50&&h>30&&r.y>=0&&r.y<900?{x:Math.max(0,r.x),y:r.y,width:Math.min(r.width,1440),height:Math.min(h,900-r.y)}:null})()`);
    await _waitMs(500);
    await shot('2-math-rendered', cardRect).catch(async e => { console.log('WARN 公式截图（裁剪）失败，改截整屏：', e.message); await shot('2-math-rendered').catch(() => {}); });

    // 5 群聊：第一次打开才加载
    const before = await c.eval(`typeof window.MeetingRoom`);
    const group = await c.eval(`ipcRenderer.invoke('create-meeting',${j({ title: '包5 群聊懒加载', groupChat: true, workspace: ws, slots: [{ kind: 'codeagent' }, { kind: 'codeagent' }] })})`);
    if (!group?.id) throw Error('create-meeting failed: ' + j(group));
    await _waitMs(1500);
    const t0 = Date.now();
    await c.eval(`selectMeeting(${j(group.id)}),1`);
    const opened = await until(`(()=>{const p=document.getElementById('meeting-room-panel');return !!window.MeetingRoom && window.MeetingRoom.getActiveMeetingId?.()===${j(group.id)} && !!p && getComputedStyle(p).display!=='none'})()`, 30000);
    const openMs = Date.now() - t0;
    await _waitMs(2500);
    const gc = await c.eval(`(()=>({scripts:[...document.scripts].map(s=>s.getAttribute('src')).filter(s=>/meeting-room/.test(s||'')), title:document.querySelector('#meeting-room-panel')?.innerText?.slice(0,200)||'', notice: !!document.querySelector('.lazy-load-notice')}))()`);
    facts.groupChat = { beforeOpen: before, opened: !!opened, openMs, ...gc };
    check('groupchat-lazy-open', before === 'undefined' && !!opened && gc.scripts.length === 1 && !gc.notice, facts.groupChat);
    await shot('3-groupchat-opened');
  } catch (e) { error = e.message; console.log('ERROR', e.message); }
  finally {
    try { fs.writeFileSync(path.join(root, 'stop'), '1'); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  fs.mkdirSync(path.dirname(jsonOut), { recursive: true });
  fs.writeFileSync(jsonOut, j({ results, facts, error }, null, 2));
  process.exitCode = error || results.some(r => !r.ok) ? 1 : 0;
})();
