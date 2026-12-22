'use strict';
// 加载更早记录的完整性，真实界面验收：隔离数据目录 + 空 HOME 的真实 Hub，不启动任何 CLI、不联网。
// 三件事：加载途中点侧栏切走再回来不漏卡；途中到的新回答留在最后；加载完正在看的那张卡位置不动。
// 用法：HUB_E2E_WINDOW=background VIEW=classic|clean node tests/e2e-20261222-older-page-integrity-cdp.js [输出目录]
const fs = require('fs'), os = require('os'), net = require('net'), path = require('path'), crypto = require('crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { projectSlugOf } = require('../core/codeagent-transcript-dirs');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const outDir = path.resolve(process.argv[2] || 'artifacts/20261222-older-page-integrity');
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-older-page-'));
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
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: realistic ? 'background' : 'hidden', label: 'older-page-' + tag, extraEnv: env, entryPath, cwd: entryRoot });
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
      await until(`activeSessionId===${j(id)}`, 'active', 45000).catch(async()=>{await c.eval(`selectSession(${j(id)})`);await until(`activeSessionId===${j(id)}`,'active2');});
      if (await c.eval(`currentView!=='card'`)) await c.eval(`applyViewMode('card')`);
      await until(`document.querySelectorAll('#msg-overlay > .turn-card').length>0`, 'cards ' + id);
      await sleep(1000);
    };
    await openSession(CA);


    const out = {}, V = process.env.VIEW || 'classic';
    if (V === 'clean') { await c.eval(`document.querySelector('[data-card-style-pick="clean"]').click()`); await sleep(800); }
    const O = `document.getElementById('msg-overlay')`, ids = `[...${O}.querySelectorAll(':scope > .turn-card')].map(x=>x.dataset.turnId)`;
    const only = (process.env.ONLY || 'drop,order,drift').split(',');
    if (!only.some(x => ['drop', 'order', 'drift'].includes(x))) throw new Error('ONLY 没选中任何场景：' + process.env.ONLY);
    if (only.includes('drift')) out.drift = await c.eval(`(async()=>{const o=${O},r=[],w=ms=>new Promise(f=>setTimeout(f,ms));o._cardFollowController?.pause();
      for(let i=0;i<4&&cardHistoryPager.get(${j(CA)}).more;i++){o.scrollTop=40;await w(400);const top=o.getBoundingClientRect().top;const a=[...o.querySelectorAll(':scope > .turn-card')].find(x=>x.getBoundingClientRect().bottom>top);const y=a.getBoundingClientRect().top,st=o.scrollTop,d=()=>Math.round(a.getBoundingClientRect().top-y);await cardHistoryPager.more(${j(CA)},o);const p=[d()];for(const ms of [30,100,300,800]){await w(ms);p.push(d())}r.push({st,anchor:Math.round(y-top),drift:p})}return r})()`);
    // 挂卡满 12 毫秒才让出一次主线程，机器快时一口气挂完就没有「途中」。让计时每次多走 20 毫秒，每张卡都让出。
    await c.eval(`(()=>{const real=performance.now.bind(performance);let extra=0;performance.now=()=>real()+(extra+=20);return true})()`);
    if (only.includes('drop')) {
      out.dropMid = await c.eval(`(async()=>{const w=ms=>new Promise(f=>setTimeout(f,ms));const n0=window._sessionTurns.size;const p=cardHistoryPager.more(${j(CA)},${O});const t=Date.now();while(window._sessionTurns.size<=n0&&Date.now()-t<20000)await new Promise(f=>{const m=new MessageChannel();m.port1.onmessage=f;m.port2.postMessage(0)});const staged=window._sessionTurns.size-n0,busy=cardHistoryPager.get(${j(CA)}).busy;document.querySelector('.session-item[data-session-id="${DSH}"]').click();await p;return {staged,busy,active:activeSessionId===${j(DSH)}}})()`);
      await until(`document.querySelectorAll('#msg-overlay > .turn-card').length>0&&activeSessionId===${j(DSH)}`, 'dsh'); await sleep(1500);
      await openSession(CA); await sleep(1000);
    }
    if (only.includes('order')) {
      out.order = await c.eval(`(async()=>{const n0=window._sessionTurns.size;const p=cardHistoryPager.more(${j(CA)},${O});const t=Date.now();while(window._sessionTurns.size<=n0&&Date.now()-t<20000)await new Promise(f=>{const m=new MessageChannel();m.port1.onmessage=f;m.port2.postMessage(0)});const busy=cardHistoryPager.get(${j(CA)}).busy;window._mountSessionTurnCard(${j(CA)},{id:'live-new',role:'assistant',source:'claude-transcript',text:'加载途中到的新回答',ts:Date.now(),model:'GLM-5.2-WX'},{kind:'codeagent'});await p;const a=${ids};return {busy,total:a.length,at:a.indexOf('live-new')}})()`);
    }
    await c.eval(`(()=>{delete performance.now;return true})()`);
    out.count = await c.eval(`(async()=>{for(let i=0;i<40&&cardHistoryPager.get(${j(CA)}).more;i++)await cardHistoryPager.more(${j(CA)},${O});const a=${ids}.filter(x=>x!=='live-new');const nums=[...${O}.querySelectorAll(':scope > .turn-card.user')].map(x=>+(/第 (\\d+) 个/.exec(x.textContent)||[])[1]).filter(Boolean);const miss=[];for(let i=1;i<=${Number(process.env.HUB_E2E_ROUNDS) || 60};i++)if(!nums.includes(i))miss.push(i);return {cards:a.length,uniq:new Set(a).size,missingQuestions:miss,sorted:nums.every((n,i)=>!i||n>nums[i-1]),liveAt:${ids}.indexOf('live-new')}})()`);
    if (out.dropMid) check('加载途中切走再回来：不漏卡、不重复', out.dropMid.busy && out.dropMid.staged > 0 && !out.count.missingQuestions.length && out.count.cards === out.count.uniq, { mid: out.dropMid, count: out.count });
    if (out.order) check('途中到的新回答排在最后', out.order.busy && out.order.at === out.order.total - 1 && out.count.liveAt === out.count.cards && out.count.sorted, out.order);
    if (out.drift) check('加载完正在看的卡位置不动（≤2 像素）', out.drift.every(r => r.drift.every(d => Math.abs(d) <= 2)), { drift: out.drift.map(r => r.drift) });
    check('界面没有报错', !report.rendererErrors.length, { errors: report.rendererErrors.slice(0, 3) });
  } catch (e) { report.failures.push(e.message); console.log('FAIL ' + e.stack); }
  finally {
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 占用时留给系统清理 */ }
    console.log(report.failures.length ? 'FAILURES ' + report.failures.length : 'ALL PASS');
    process.exit(report.failures.length ? 1 : 0);
  }
})();
