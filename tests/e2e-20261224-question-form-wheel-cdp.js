'use strict';
// #3132：Claude 一次问 4 个问题，提问框放不下时鼠标滚轮应能滚。真实隐藏 Hub + 真实滚轮事件；提问请求由夹具注入，不用真实凭据。
// 用法：node tests/e2e-20261224-question-form-wheel-cdp.js（旧代码上应失败）
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms)), j = JSON.stringify;
const port = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => r(n)); }); });
const questions = [1, 2, 3, 4].map(n => ({ question: `第 ${n} 个问题：这次改动要怎么处理？`, header: `问题${n}`, options: ['先做甲方案', '先做乙方案', '两个都做'].map(label => ({ label, description: label })) }));
(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-wheel3132-')), dir = n => { const d = path.join(root, n); fs.mkdirSync(d, { recursive: true }); return d; };
  const out = { rows: [] }; let hub, c;
  try {
    const home = dir('home');
    hub = await launchIsolatedHub({ dataDir: dir('data'), port: await port(), windowMode: 'hidden', label: 'wheel 3132', extraEnv: {
      USERPROFILE: home, APPDATA: dir('home/AppData/Roaming'), AI_HUB_WORKSPACE_ROOT: dir('work'), CLAUDE_CONFIG_DIR: dir('claude'), CODEX_HOME: dir('codex'),
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0' } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, name, ms = 60000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (await c.eval(expr).catch(() => false)) return; throw Error('等待超时：' + name); };
    await wait(`typeof ipcRenderer!=='undefined'&&typeof selectSession==='function'`, '界面就绪');
    const id = await c.eval(`(async()=>{const r=await ipcRenderer.invoke('create-session',{kind:'powershell',opts:{title:'提问框滚轮'}});return r?.id||r?.session?.id||r?.sessionId||''})()`), S = j(id);
    await wait(`sessions.has(${S})`, '会话');
    const runtime = { state: 'waiting', connection: 'connected', epoch: 3, revision: 9, turnId: 'u-1', startedAt: Date.now() - 60000, queued: [],
      requests: [{ id: 'q-1', epoch: 3, submissionId: 's-1', method: 'claude/requestUserInput', params: { questions }, raw: { input: { questions } } }] };
    await c.eval(`Object.assign(sessions.get(${S}),{kind:'claude',channelPrimary:'structured',runtimeBackend:'claude-stream-json',nativeRuntime:${j(runtime)}});selectSession(${S});true`);
    for (const mode of ['card', 'terminal']) {
      await c.eval(`applyViewMode(${j(mode)}),true`); await sleep(1500);
      await c.eval(`(()=>{sessions.get(${S}).nativeRuntime=${j(runtime)};updateFloatingBarState();return true})()`);
      const sel = `[...document.querySelectorAll('.claude-native-controls')].find(e=>e.getClientRects().length&&e.querySelector('form'))`;
      await wait(`!!(${sel})`, mode + ' 提问框');
      const get = () => c.eval(`(()=>{const e=${sel},r=e.getBoundingClientRect(),b=[...e.querySelectorAll('button')].find(x=>x.textContent==='提交回答').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2,top:e.scrollTop,max:e.scrollHeight-e.clientHeight,submitVisible:b.bottom<=r.bottom+1&&b.top>=r.top-1}})()`);
      await c.eval(`(${sel}).scrollTop=0`); await sleep(200); // 两种视图用同一个提问框，上一轮滚到底的位置要归零
      const before = await get();
      for (let i = 0; i < 12; i++) { await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: before.x, y: before.y, deltaX: 0, deltaY: 120 }); await sleep(60); }
      await sleep(500); const after = await get();
      out.rows.push({ mode, max: before.max, from: before.top, to: after.top, submitVisible: after.submitVisible, ok: before.max > 0 && before.top === 0 && after.top > before.top && after.submitVisible });
    }
  } catch (e) { out.error = String(e.stack || e).slice(0, 700); }
  finally { try { c?.close(); } catch {} if (hub) await gracefulQuit(hub).catch(e => { out.quit = e.message; }); try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} }
  const pass = !out.error && out.rows.length === 2 && out.rows.every(r => r.ok);
  console.log('SUMMARY ' + JSON.stringify({ pass, ...out })); process.exitCode = pass ? 0 : 1;
})();
