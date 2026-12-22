'use strict';
// 卡片 Ctrl+F 搜整个会话，真实界面验收：隔离数据目录 + 空 HOME + 隐藏窗口的真实 Hub，不启动任何 CLI、不联网。
// 预置两条休眠会话的真实格式记录：CodeAgent（Claude 格式 jsonl，60 轮）与 DSH（hub-events，40 轮），
// 唤醒请求在界面里拦成「一直等待」，卡片照常从记录读出（首屏只挂最近几张）。
// 走用户路径：打开会话 → Ctrl+F → 打字；量命中是否自动加载并定位、计数文字、Shift+Enter 走到更早的命中；1440×900 截图。
// 用法：node tests/e2e-20261222-card-whole-session-search-cdp.js [输出目录]
const fs = require('fs'), os = require('os'), net = require('net'), path = require('path'), crypto = require('crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { projectSlugOf } = require('../core/codeagent-transcript-dirs');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const outDir = path.resolve(process.argv[2] || 'artifacts/20261222-card-whole-session-search');
const tag = process.env.HUB_E2E_TAG || 'after';

const para = (label, n) => Array.from({ length: n }, (_, i) => `${label}：第 ${i + 1} 段说明，给出结论、依据和下一步。`).join('\n\n');
function codeagentTranscript(sid, cwd) {
  const lines = [];
  const ROUNDS = Number(process.env.HUB_E2E_ROUNDS) || 60;
  for (let n = 1; n <= ROUNDS; n += 1) {
    const ts = new Date(Date.UTC(2026, 11, 22, 1, 0, n * 2)).toISOString();
    const u = crypto.randomUUID(), a = crypto.randomUUID();
    const q = n === 3 ? '第 3 个问题：上行信道估计用什么算法？' : n === 12 ? '第 12 个问题：导频开销怎么算？' : `第 ${n} 个问题：继续看下一项`;
    const ans = n === 3 ? '上行信道估计用的是 LMMSE 算法，导频按梳状图样插入。\n\n' + para('LMMSE 细节', 3)
      : n === 12 ? '导频开销按每个资源块 2 个导频符号计算，约 14%。导频图样见上一轮。' : n === ROUNDS - 2 ? '最后再核对一次导频配置。' : para(`回答 ${n}`, 2);
    lines.push({ type: 'user', uuid: u, timestamp: ts, sessionId: sid, cwd, message: { role: 'user', content: q } });
    // 性能场景：每轮先跑 3 步工具（卡片里是折叠的过程块），接近真实 CodeAgent 会话。
    for (let k = 1; process.env.HUB_E2E_TOOLS === '1' && k <= 3; k += 1) {
      const id = `t-${n}-${k}`, m = crypto.randomUUID();
      lines.push({ type: 'assistant', uuid: m, timestamp: ts, sessionId: sid, cwd, message: { id: 'msg_' + m, role: 'assistant', model: 'GLM-5.2-WX', stop_reason: 'tool_use',
        content: [{ type: 'text', text: `第 ${k} 步：先查相关文件。` }, { type: 'tool_use', id, name: 'Bash', input: { command: `grep -rn pilot src/step${k}` } }] } });
      lines.push({ type: 'user', uuid: crypto.randomUUID(), timestamp: ts, sessionId: sid, cwd, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: Array.from({ length: 20 }, (_, i) => `src/step${k}/file${i}.c:${i}: pilot config line ${i}`).join('\n') }] } });
    }
    lines.push({ type: 'assistant', uuid: a, parentUuid: u, timestamp: ts, sessionId: sid, cwd,
      message: { id: 'msg_' + a, role: 'assistant', model: 'GLM-5.2-WX', stop_reason: 'end_turn', content: [{ type: 'text', text: ans }] } });
  }
  return lines.map(l => j(l)).join('\n') + '\n';
}
function dshTranscript(sessionId) {
  const events = []; let seq = 0;
  for (let n = 1; n <= 40; n += 1) {
    const at = Date.parse('2026-12-22T02:00:00Z') + n * 10_000;
    events.push({ seq: ++seq, type: 'turn/start', time: at, data: { turn: n } });
    events.push({ seq: ++seq, type: 'user/message', time: at + 1, data: { id: 'u-' + n, source: { kind: 'user' }, content: [{ type: 'text', text: n === 2 ? '第 2 个问题：波束赋形增益多少？' : `第 ${n} 个问题` }] } });
    events.push({ seq: ++seq, type: 'assistant/message', time: at + 4, data: { turn: n, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: n === 2 ? '波束赋形增益约 3 dB（64 天线对 32 天线）。' : para(`DSH 回答 ${n}`, 2) }] } } });
    events.push({ seq: ++seq, type: 'turn/end', time: at + 5, data: { turn: n, reason: { kind: 'completed' } } });
  }
  return [j({ type: 'ready' }), j({ type: 'bound', sessionId, events })].join('\n') + '\n';
}

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-whole-search-'));
  const data = path.join(root, 'data'), home = path.join(root, 'home'), cwd = path.join(root, 'work'), caDir = path.join(root, 'codeagent');
  for (const d of [data, home, cwd, caDir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  const sid = crypto.randomUUID();
  const caFile = path.join(caDir, 'projects', projectSlugOf(cwd), sid + '.jsonl');
  fs.mkdirSync(path.dirname(caFile), { recursive: true });
  fs.writeFileSync(caFile, codeagentTranscript(sid, cwd));
  const dshFile = path.join(cwd, '.dsh', 'hub-events', 'dsh-e2e.jsonl');
  fs.mkdirSync(path.dirname(dshFile), { recursive: true });
  fs.writeFileSync(dshFile, dshTranscript('dsh-e2e'));
  const now = Date.now();
  const CA = 'ws-codeagent-' + now, DSH = 'ws-dsh-' + now;
  fs.writeFileSync(path.join(data, 'state.json'), j({ version: 1, cleanShutdown: true, meetings: [], immersiveByMeeting: {}, sessions: [
    { hubId: CA, title: 'CodeAgent 长会话', kind: 'codeagent', cwd, ccSessionId: sid, transcriptPath: caFile, codeagentConfigDir: caDir, lastMessageTime: now, updatedAt: now, savedAt: now, schemaVersion: 1 },
    { hubId: DSH, title: 'DSH 长会话', kind: 'deepseek-acp', cwd, transcriptPath: dshFile, lastMessageTime: now - 1000, updatedAt: now - 1000, savedAt: now, schemaVersion: 1 },
  ] }));
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    AI_HUB_CODEAGENT_COMMAND: path.join(root, 'no-codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: caDir,
    [pathKey]: [path.dirname(process.execPath), system].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: path.join(root, 'claude'), ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
    CLAUDE_PROXY: 'http://127.0.0.1:9', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const report = { tag, root, results: [], failures: [], rendererErrors: [] };
  let hub = null, c = null;
  const check = (name, ok, detail) => { report.results.push({ name, ok: !!ok, ...detail }); if (!ok) report.failures.push(name); console.log((ok ? 'PASS ' : 'FAIL ') + name + ' ' + j(detail).slice(0, 400)); };
  const until = async (expr, what, ms = 45000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { try { last = await c.eval(expr); if (last) return last; } catch (e) { last = e.message; } await sleep(120); } throw Error('timeout ' + what + ' ' + String(last).slice(0, 200)); };
  const shot = async name => { const f = path.join(outDir, `20261222-${tag}-${name}.png`); fs.writeFileSync(f, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); return f; };
  const key = async (k, modifiers = 0) => {
    const codes = { Enter: 13, Escape: 27, f: 70 };
    for (const type of ['rawKeyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: k, code: k.length === 1 ? 'Key' + k.toUpperCase() : k, windowsVirtualKeyCode: codes[k], modifiers });
  };
  const click = async sel => {
    const p = await c.eval(`(()=>{const e=document.querySelector(${j(sel)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+Math.min(60,r.width/2),y:r.y+r.height/2};})()`);
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
  };
  const state = () => c.eval(`(()=>{const o=document.getElementById('msg-overlay');const cur=CSS.highlights?.get('session-find-current');let curText='',curCard=null,visible=false;
    if(cur){for(const r of cur){curText=r.toString();const card=r.startContainer.parentElement?.closest('.turn-card');curCard=card?card.innerText.slice(0,60):null;const rr=r.getBoundingClientRect(),ob=o.getBoundingClientRect();visible=rr.top>=ob.top&&rr.bottom<=ob.bottom;}}
    return {count:document.getElementById('terminal-search-count').textContent,title:document.getElementById('terminal-search-count').title,placeholder:document.getElementById('terminal-search-input').placeholder,
      cards:o.querySelectorAll(':scope > .turn-card').length,curText,curCard,visible};})()`);
  const typeQuery = async text => {
    await c.eval(`(()=>{const i=document.getElementById('terminal-search-input');i.focus();i.select();})()`);
    await c.send('Input.insertText', { text });
  };
  let s;
  try {
    // 耗时场景用 background 窗口并关掉后台节流（与 e2e-card-open-latest-question 相同做法），否则隐藏窗口里 rAF 不触发，分批挂卡每批要等 40 ms 兜底计时，量出来偏慢。
    const entryRoot = path.resolve(process.env.HUB_ENTRY || path.join(__dirname, '..'));
    const realistic = process.env.HUB_E2E_WINDOW === 'background';
    let entryPath = entryRoot;
    if (realistic) {
      entryPath = path.join(root, 'foreground-scheduling.cjs');
      fs.writeFileSync(entryPath, `const {app}=require('electron');app.on('browser-window-created',(_e,w)=>w.webContents.setBackgroundThrottling(false));require(${j(path.join(entryRoot, 'main-bootstrap.js'))});`);
    }
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: realistic ? 'background' : 'hidden', label: 'whole-search-' + tag, extraEnv: env, entryPath, cwd: entryRoot });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') report.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* framing */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof sessions!=='undefined' && typeof selectSession==='function' && !!document.querySelector('.session-item[data-session-id="${CA}"]')`, 'rows');
    // 清爽视图（HUB_E2E_CLEAN=1）：点顶栏「清爽」，整套流程同样走一遍。
    if (process.env.HUB_E2E_CLEAN === '1') {
      await until(`!!document.querySelector('[data-card-style-pick="clean"]')`, 'clean toggle');
      await click('[data-card-style-pick="clean"]');
      await until(`document.documentElement.dataset.cardStyle==='clean'`, 'clean on');
    }
    // 不唤醒 CLI：唤醒请求一直等待，卡片照常从记录读。
    await c.eval(`(()=>{const inv=ipcRenderer.invoke.bind(ipcRenderer);ipcRenderer.invoke=(ch,...a)=>{if(ch==='resume-session')return new Promise(()=>{});if(ch==='resume-session:status')return Promise.resolve({canRetry:false});return inv(ch,...a)};return true})()`);
    const openSession = async id => {
      await click(`.session-item[data-session-id="${id}"]`);
      await until(`activeSessionId===${j(id)}`, 'active');
      if (await c.eval(`currentView!=='card'`)) await c.eval(`applyViewMode('card')`);
      await until(`document.querySelectorAll('#msg-overlay > .turn-card').length>0`, 'cards ' + id);
      await sleep(1200);
    };

    // 补卡途中切走再切回（HUB_E2E_SWITCH=1，配 HUB_E2E_ROUNDS=520 HUB_E2E_TOOLS=1）：作废的那段不能让卡片丢失，
    // 之后把更早对话补到底，卡片数要等于整段回合数。
    if (process.env.HUB_E2E_SWITCH === '1') {
      await openSession(CA);
      await click('#msg-overlay'); await key('f', 2);
      await until(`document.getElementById('terminal-search').style.display==='flex'`, 'find bar');
      await typeQuery('LMMSE');
      await until(`/正在加载更早记录/.test(document.getElementById('terminal-search-count').textContent) && cardHistoryPager.get(${j(CA)}).busy`, 'loading', 60000);
      await sleep(1500);
      await click(`.session-item[data-session-id="${DSH}"]`);
      await until(`activeSessionId===${j(DSH)}`, 'switched');
      await sleep(3000);
      await key('Escape');
      await openSession(CA);
      await until(`!cardHistoryPager.get(${j(CA)}).busy`, 'idle', 60000);
      await c.eval(`(async()=>{for(let i=0;i<40&&cardHistoryPager.get(${j(CA)}).more;i++)await cardHistoryPager.more(${j(CA)},document.getElementById('msg-overlay'),{limitTo:100000});return true})()`);
      await until(`!cardHistoryPager.get(${j(CA)}).more && !cardHistoryPager.get(${j(CA)}).busy`, 'all loaded', 300000);
      await sleep(1000);
      const total = await c.eval(`ipcRenderer.invoke('search-session-transcript',{hubSessionId:${j(CA)},kind:'codeagent',query:'第'}).then(r=>r.totalTurns)`);
      const cards = await c.eval(`document.querySelectorAll('#msg-overlay > .turn-card[data-turn-id]').length`);
      check('补卡途中切走再切回：补到底后卡片数等于整段回合数（作废的那段不丢卡）', cards === total, { cards, total });
      return;
    }
    // 深会话（HUB_E2E_DEEP=1，配 HUB_E2E_ROUNDS=520 HUB_E2E_TOOLS=1）：搜只在最早几轮出现的词，量按键到定位的耗时、
    // 期间主线程最长卡顿（longtask）与「正在加载」提示出现的时刻；再验证加载中按 Esc 能取消、不再定位。
    if (process.env.HUB_E2E_DEEP === '1') {
      await openSession(CA);
      await c.eval(`(()=>{window.__lt=[];window.__ltObs?.disconnect();window.__ltObs=new PerformanceObserver(l=>{for(const e of l.getEntries())__lt.push({d:Math.round(e.duration),t:Math.round(e.startTime)})});__ltObs.observe({type:'longtask',buffered:false});return true})()`);
      await c.eval(`(()=>{window.__ipc=[];const inv=ipcRenderer.invoke;ipcRenderer.invoke=function(ch,...a){const t=performance.now();const p=inv.call(this,ch,...a);if(/transcript/.test(ch))Promise.resolve(p).then(r=>__ipc.push({ch,limit:a[0]?.opts?.limit,ms:Math.round(performance.now()-t),turns:r?.turns?.length,searchMs:r?.searchMs,cached:r?.cached}),()=>{});return p};
        window.__loads=[];const m=cardHistoryPager.more;cardHistoryPager.more=async function(...a){const t=performance.now();try{return await m.apply(this,a)}finally{__loads.push({limitTo:a[2],t0:Math.round(t),t1:Math.round(performance.now()),ms:Math.round(performance.now()-t),cards:document.querySelectorAll('#msg-overlay > .turn-card').length})}};return true})()`);
      // 先验证取消：开始补卡后按 Esc，查找条关闭、之后不再加卡、分页不再忙。
      await click('#msg-overlay'); await key('f', 2);
      await until(`document.getElementById('terminal-search').style.display==='flex'`, 'find bar');
      await typeQuery('LMMSE');
      await until(`/正在加载更早记录 · \\d+ \\/ \\d+/.test(document.getElementById('terminal-search-count').textContent)`, 'progress', 60000);
      const progressText = await c.eval(`document.getElementById('terminal-search-count').textContent`);
      const progressShot = await shot('05-deep-progress');
      await key('Escape');
      const atEsc = await c.eval(`document.querySelectorAll('#msg-overlay > .turn-card').length`);
      // 正在补的那一段照常补完（中途作废会丢卡），之后不再起新段。
      await until(`!cardHistoryPager.get(${j(CA)}).busy`, 'segment settles', 120000);
      await sleep(4000);
      const afterEsc = await c.eval(`({cards:document.querySelectorAll('#msg-overlay > .turn-card').length,bar:document.getElementById('terminal-search').style.display,busy:cardHistoryPager.get(${j(CA)}).busy,hl:CSS.highlights?.get('session-find-current')?.size||0})`);
      await sleep(4000);
      const later = await c.eval(`document.querySelectorAll('#msg-overlay > .turn-card').length`);
      check('深会话：补卡途中显示进度，按 Esc 关闭后不再起新段、不定位（当前段补完不丢卡）', /Esc 取消/.test(progressText) && afterEsc.bar === 'none' && later === afterEsc.cards && afterEsc.cards < 1000 && !afterEsc.busy && afterEsc.hl === 0,
        { progressText, atEsc, afterEsc, later, file: progressShot });
      await c.eval(`__lt.length=0;__ipc.length=0;__loads.length=0`);
      await click('#msg-overlay'); await key('f', 2);
      await until(`document.getElementById('terminal-search').style.display==='flex'`, 'find bar');
      await c.eval(`(()=>{window.__hint=null;window.__t0=performance.now();const el=document.getElementById('terminal-search-count');window.__hintObs=new MutationObserver(()=>{if(window.__hint==null&&/正在/.test(el.textContent))window.__hint={at:Math.round(performance.now()-__t0),text:el.textContent}});__hintObs.observe(el,{childList:true,characterData:true,subtree:true});return true})()`);
      if (process.env.HUB_E2E_PROFILE === '1') { await c.send('Profiler.enable'); await c.send('Profiler.setSamplingInterval', { interval: 1000 }); await c.send('Profiler.start'); }
      await typeQuery('LMMSE');
      const t0 = Date.now();
      await until(`(CSS.highlights?.get('session-find-current')?.size||0)>0`, 'deep reveal', 120000);
      const wall = Date.now() - t0;
      if (process.env.HUB_E2E_PROFILE === '1') {
        const { profile } = await c.send('Profiler.stop');
        report.profileFile = path.join(outDir, `20261222-${tag}-reveal.cpuprofile`);
        fs.writeFileSync(report.profileFile, j(profile));
        const self = new Map(); const dt = profile.timeDeltas || []; const byId = new Map(profile.nodes.map(n => [n.id, n]));
        (profile.samples || []).forEach((id, i) => { const n = byId.get(id); const f = n.callFrame; const k = (f.functionName || '(anon)') + ' ' + (f.url || '').split('/').pop() + ':' + (f.lineNumber + 1); self.set(k, (self.get(k) || 0) + (dt[i] || 0) / 1000); });
        report.profileTop = [...self].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, ms]) => k + ' ' + Math.round(ms));
        console.log('PROFILE\n' + report.profileTop.join('\n'));
      }
      await sleep(800);
      s = await state();
      report.deep = { wallMs: wall, ipc: await c.eval('__ipc'), loads: await c.eval('__loads'), longTasks: await c.eval(`(()=>{const ls=__loads;const lastEnd=ls.length?ls[ls.length-1].t1:0;const tag=e=>ls.some(l=>e.t>=l.t0&&e.t<=l.t1)?'挂卡':e.t>lastEnd?'挂卡后(分片收集与定位)':'挂卡前(检索与首次查找)';return __lt.slice().sort((a,b)=>b.d-a.d).slice(0,10).map(e=>e.d+'ms@'+tag(e))})()`), hint: await c.eval('__hint'), ...s };
      check('深会话：搜最早一处能定位', /LMMSE/.test(s.curText) && s.visible, { ...report.deep, file: await shot('06-deep-reveal') });
      console.log('DEEP ' + j(report.deep));
      return;
    }
    // 性能（HUB_E2E_PERF_ONLY=1，改前改后同一脚本对比）：整段 120 张卡全部挂上，量查找文字收集与匹配的耗时。
    if (process.env.HUB_E2E_PERF_ONLY === '1') {
      await openSession(CA);
      await c.eval(`(async()=>{for(let i=0;i<60&&cardHistoryPager.get(${j(CA)}).more;i++)await cardHistoryPager.more(${j(CA)},document.getElementById('msg-overlay'),100000);return true})()`);
      await until(`!cardHistoryPager.get(${j(CA)}).more && !cardHistoryPager.get(${j(CA)}).busy`, 'all cards', 300000);
      await sleep(1500);
      report.perf = await c.eval(`(()=>{const o=document.getElementById('msg-overlay');const f=require(${j(path.join(entryRoot, 'renderer', 'transcript-search.js'))});const out=[];
        for(const q of ['回答','导频','LMMSE']){const t=performance.now();const n=f.collectTranscriptMatches(o,q).length;out.push({q,n,ms:Math.round((performance.now()-t)*10)/10});}
        const s=f.createTranscriptSearch(document);const t1=performance.now();s.find(o,'回答',1,false);const first=performance.now()-t1;const t2=performance.now();s.find(o,'回答',1,true);const next=performance.now()-t2;s.clear();
        const raw=[];if(f.collectTextRecords)for(let i=0;i<2;i++){const t=performance.now();f.collectTextRecords(o);raw.push(Math.round(performance.now()-t));}
        return {cards:o.querySelectorAll(':scope > .turn-card').length,collect:out,rawCollectNoRenderMs:raw,findFirstMs:Math.round(first*10)/10,findNextMs:Math.round(next*10)/10};})()`);
      console.log('PERF ' + j(report.perf));
      return;
    }
    if (process.env.HUB_E2E_STREAM_ONLY === '1') { /* 直接跳到第 5 步 */ } else {
    // 1) 已加载与未加载都有：计数附「更早 N 处」，Shift+Enter 从第一处往前走到更早的命中
    await openSession(CA);
    await click('#msg-overlay');
    await key('f', 2);
    await until(`document.getElementById('terminal-search').style.display==='flex'`, 'find bar');
    s = await state();
    check('卡片视图 Ctrl+F：占位文字说明会搜整个对话', s.placeholder === '查找整个对话…', s);
    await typeQuery('导频');
    await until(`/更早 \\d+ 处/.test(document.getElementById('terminal-search-count').textContent)`, 'older count', 20000);
    s = await state();
    check('CodeAgent：已加载区有、更早也有 → 计数后附「更早 N 处」，悬停有说明', /^1 \/ \d+ · 更早 \d+ 处$/.test(s.count) && !!s.title, { ...s, file: await shot('01-codeagent-older-count') });
    const loadedBefore = s.cards;
    await c.eval(`document.getElementById('terminal-search-input').focus()`);
    await key('Enter', 8);
    await until(`document.querySelectorAll('#msg-overlay > .turn-card').length>${loadedBefore} && (CSS.highlights?.get('session-find-current')?.size||0)>0`, 'shift-enter reveal', 20000);
    await sleep(600);
    s = await state();
    check('Shift+Enter 越过已加载的第一处 → 加载更早的卡片并定位到那张卡里的最后一处（往回走的下一处）', s.cards > loadedBefore && /导频/.test(s.curText) && s.visible && /^4 \/ 5/.test(s.count), { loadedBefore, ...s, file: await shot('02-codeagent-shift-enter') });
    await key('Escape');

    // 2) CodeAgent：只在第 3 轮（仍未加载）出现的词 → 自动加载并定位
    const before = await c.eval(`document.querySelectorAll('#msg-overlay > .turn-card').length`);
    await click('#msg-overlay'); await key('f', 2);
    await typeQuery('LMMSE');
    await until(`(CSS.highlights?.get('session-find-current')?.size||0)>0`, 'reveal LMMSE', 20000);
    await sleep(500);
    s = await state();
    check('CodeAgent：命中只在未加载的更早记录里 → 自动加载到那附近并高亮定位', s.cards > before && /LMMSE/i.test(s.curText) && s.visible && /^1 \/ \d+/.test(s.count), { before, ...s, file: await shot('03-codeagent-auto-reveal') });

    // 3) DSH：hub-events 记录同样能搜到未加载部分
    await openSession(DSH);
    const dshBefore = await c.eval(`document.querySelectorAll('#msg-overlay > .turn-card').length`);
    await click('#msg-overlay'); await key('f', 2);
    await typeQuery('波束赋形');
    await until(`(CSS.highlights?.get('session-find-current')?.size||0)>0`, 'dsh reveal', 20000);
    await sleep(500);
    s = await state();
    check('DSH：命中在未加载的更早记录里 → 自动加载并定位', s.cards > dshBefore && /波束赋形/.test(s.curText) && s.visible, { dshBefore, ...s, file: await shot('04-dsh-auto-reveal') });
    // 4) 搜不到：只显示 0 / 0，不出多余文字
    await typeQuery('不存在的词ZZQ');
    await sleep(1200);
    s = await state();
    check('整段都没有：计数只显示 0 / 0', s.count === '0 / 0', s);
    await key('Escape');
    }
    // 5) 流式输出中搜索：查找停在较早的卡片上时，新输出陆续到达，不把页面拉回底部、当前命中仍在眼前。
    // （HUB_E2E_STREAM_ONLY=1 时跳过前面各步、先用分页器把卡片补全，改前改后都能跑这一步做对照。）
    await openSession(CA);
    if (process.env.HUB_E2E_STREAM_ONLY === '1') {
      await c.eval(`(async()=>{for(let i=0;i<20&&cardHistoryPager.get(${j(CA)}).more;i++)await cardHistoryPager.more(${j(CA)},document.getElementById('msg-overlay'),100000);return true})()`);
      await sleep(1500);
    }
    await click('#msg-overlay'); await key('f', 2);
    await typeQuery('导频开销');
    await until(`(CSS.highlights?.get('session-find-current')?.size||0)>0`, 'stream find', 20000);
    await sleep(600);
    const streamBefore = await state();
    const streamTop = await c.eval(`document.getElementById('msg-overlay').scrollTop`);
    for (let k = 1; k <= 3; k += 1) {
      const a = crypto.randomUUID();
      fs.appendFileSync(caFile, j({ type: 'assistant', uuid: a, timestamp: new Date().toISOString(), sessionId: sid, cwd,
        message: { id: 'msg_' + a, role: 'assistant', model: 'GLM-5.2-WX', stop_reason: k === 3 ? 'end_turn' : null, content: [{ type: 'text', text: para('STREAM_' + k + ' 新输出', 6) }] } }) + '\n');
      await c.eval(`loadSessionHistoryToOverlay(${j(CA)}, { incremental: true })`);
      await sleep(700);
    }
    await until(`document.getElementById('msg-overlay').innerText.includes('STREAM_3')`, 'stream appended', 20000);
    await sleep(1200);
    s = await state();
    const streamAfterTop = await c.eval(`document.getElementById('msg-overlay').scrollTop`);
    const gapToBottom = await c.eval(`(()=>{const o=document.getElementById('msg-overlay');return Math.round(o.scrollHeight-o.clientHeight-o.scrollTop)})()`);
    // 清爽视图下流式到达时页面会有一次重新定位（改前同样存在，且改前偏得更多），这里只要求不被拉回底部、命中仍在眼前；偏移量记进报告。
    check('流式输出中：查找停在较早卡片时不被拉回底部，当前命中仍在眼前', s.visible && /导频开销/.test(s.curText) && gapToBottom > 200,
      { drift: Math.round(streamAfterTop - streamTop), gapToBottom,
        streamTop, streamAfterTop, before: streamBefore.count, after: s.count, file: await shot('05-stream-stays') });
    await key('Escape');
    check('渲染进程无未捕获异常', report.rendererErrors.length === 0, { errors: report.rendererErrors.slice(0, 5) });
  } catch (error) {
    report.failures.push('exception: ' + error.message); console.error(error);
    if (c) { try { await shot('zz-failure'); } catch { /* ignore */ } }
  } finally {
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(outDir, `20261222-${tag}-report.json`), j(report, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 占用时留给系统清理 */ }
    console.log(report.failures.length ? 'FAILURES ' + report.failures.length : 'ALL PASS');
    process.exit(report.failures.length ? 1 : 0);
  }
})();
