'use strict';
// 结构化 Claude「⋯ 收起真实终端」回到卡片：真实终端里聊的那一轮要出现在卡片上（真机 P5）。
// 走真实的 session-updated / channel-session-swapped 监听、applyViewMode、loadSessionHistoryToOverlay 与卡片历史视图缓存，
// 只在主进程边界替换 parse-session-transcript：整页加载（读会话记录 jsonl）返回含终端那一轮的历史，
// 实时刷新（nativeLive）只返回原生实时记录（新句柄为空）——与主进程 transcript-handlers 的两条分支一致。
//   node tests/e2e-structured-swap-history-cdp.js
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const repo = path.resolve(__dirname, '..');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-swap-history-')), dataDir = path.join(root, 'data'), work = path.join(root, 'work');
  for (const p of [dataDir, work]) fs.mkdirSync(p, { recursive: true });
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'swap-history', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: work, CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'),
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    const until = async (expr, label, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { try { if (await c.eval(expr)) return; } catch { /* 页面还没好 */ } await _waitMs(150); } throw Error('timeout: ' + label); };
    await until(`document.readyState==='complete' && typeof channelUi==='object' && typeof loadSessionHistoryToOverlay==='function'`, 'renderer ready');

    const sid = await c.eval(`(async()=>{const r=await ipcRenderer.invoke('create-session',{kind:'powershell',opts:{title:'换句柄历史'}});return r?.id||r?.session?.id||r?.sessionId||''})()`);
    assert.ok(sid);
    await until(`sessions.has(${JSON.stringify(sid)})`, 'session in map');
    const S = JSON.stringify(sid);
    // 主进程边界：会话记录（jsonl）与原生实时记录。phase=before 时 jsonl 里还没有终端那一轮。
    await c.eval(`(()=>{const T=Date.now()-600000;const base=[
        {id:'u1',role:'user',kind:'claude',text:'卡片里的第一问',ts:T},{id:'a1',role:'assistant',kind:'claude',text:'卡片里的第一答',ts:T+1000,stopReason:'completed'}];
      const term=[{id:'u-term',role:'user',kind:'claude',text:'终端里问的 4711',ts:T+5000},{id:'a-term',role:'assistant',kind:'claude',text:'终端里答的 4711',ts:T+6000,stopReason:'completed'}];
      window.__swapHistory={phase:'before',calls:[],views:[]};
      const act=cardHistoryViews.activate;cardHistoryViews.activate=session=>{const v=act(session);window.__swapHistory.views.push(v.hydrated?'hydrated':'fresh');return v;};
      const original=ipcRenderer.invoke.bind(ipcRenderer);
      ipcRenderer.invoke=async(ch,a)=>{
        if(ch!=='parse-session-transcript')return original(ch,a);
        const live=!!a?.opts?.nativeLive;const t0=Date.now();window.__swapHistory.calls.push(live?'live':'page');
        await new Promise(r=>setTimeout(r,live?50:2500));window.__swapHistory.calls.push((live?'live':'page')+'-done+'+(Date.now()-(window.__swapHistory.t||t0)));
        return {turns:live?[]:(window.__swapHistory.phase==='after'?[...base,...term]:base),transcriptPath:null,source:'claude-stream-json',error:null};
      };})()`);
    const rt = (epoch, revision, extra = {}) => ({ state: 'idle', connection: 'connected', epoch, revision, turnId: 'u1', requests: [], ...extra });
    const structured = (fence, runtime) => ({ id: sid, title: '换句柄历史', kind: 'claude', channelPrimary: 'structured', channel: 'structured', channelFence: fence,
      agentRuntime: 'native', runtimeBackend: 'claude-stream-json', ccSessionId: 'cc-swap-1', nativeRuntime: runtime });
    const pty = (fence, runtime) => ({ ...structured(fence, runtime), channel: 'pty', agentRuntime: 'pty', runtimeBackend: null,
      nativeRuntime: { ...runtime, connection: 'disconnected' } });

    // 1. 结构化会话，卡片已整页加载（视图缓存已加载）
    await c.eval(`Object.assign(sessions.get(${S}),${JSON.stringify(structured(1, rt(3, 10)))})`);
    await c.eval(`selectSession(${S})`);
    await until(`activeSessionId===${S}`, 'active');
    await c.eval(`applyViewMode('card')`);
    await until(`[...document.querySelectorAll('#msg-overlay .turn-card')].some(n=>n.textContent.includes('卡片里的第一答'))`, 'first cards');
    await until(`cardHistoryViews.stats().hydrated===true`, 'hydrated');

    // 2. ⋯ 打开真实终端：视图切到终端，主进程推终端视图；终端里聊了一轮（写进 jsonl）
    await c.eval(`applyViewMode('pty');ipcRenderer.emit('session-updated',{}, {session:${JSON.stringify(pty(2, rt(3, 10)))}})`);
    await c.eval(`window.__swapHistory.phase='after'`);

    // 3. ⋯ 收起真实终端：主进程换句柄（新句柄 epoch 变大、revision 从 0），随即回到卡片；新句柄连上立刻来一次实时刷新
    await c.eval(`(()=>{window.__swapHistory.calls=[];window.__swapHistory.views=[];window.__swapHistory.t=Date.now();
      ipcRenderer.emit('session-updated',{}, {session:${JSON.stringify(structured(3, rt(4, 0)))}});
      ipcRenderer.emit('channel-session-swapped',{}, {session:${JSON.stringify(structured(3, rt(4, 0)))}});
      applyViewMode('card');
      ipcRenderer.emit('session-updated',{}, {session:${JSON.stringify(structured(3, rt(4, 1, { state: 'running' })))}});
      requestCardIncrementalRefresh(${S},{reason:'native-runtime',force:true});
      setTimeout(()=>requestCardIncrementalRefresh(${S},{reason:'native-runtime',force:true}),800);})()`);
    const verify = async (label) => {
      let shown = 0;
      for (const end = Date.now() + 15000; Date.now() < end && !shown; await _waitMs(250)) {
        shown = await c.eval(`[...document.querySelectorAll('#msg-overlay .turn-card')].filter(n=>n.textContent.includes('终端里答的 4711')).length`);
      }
      await _waitMs(3500); // 等在途的加载都落定，再数是否重复
      const calls = await c.eval(`window.__swapHistory.calls.slice()`);
      const info = { label, calls, views: await c.eval(`window.__swapHistory.views.slice()`),
        termCards: await c.eval(`[...document.querySelectorAll('#msg-overlay .turn-card')].filter(n=>n.textContent.includes('终端里答的 4711')).length`),
        firstCards: await c.eval(`[...document.querySelectorAll('#msg-overlay .turn-card')].filter(n=>n.textContent.includes('卡片里的第一答')).length`) };
      console.log(JSON.stringify(info));
      assert.equal(calls.filter(x => x === 'page').length, 1, label + '：同一次换代只整页重载一次');
      assert.equal(info.views[0], 'fresh', label + '：换句柄后卡片历史视图已作废，这次加载走整页通道（loadLane=full）');
      const pageDone = calls.findIndex(x => x.startsWith('page-done')), firstLive = calls.indexOf('live');
      assert.ok(firstLive === -1 || firstLive > pageDone, label + '：实时刷新排在整页加载之后，不会把它作废');
      assert.equal(info.termCards, 1, label + '：真实终端里聊的那一轮挂出且只挂一次');
      assert.equal(info.firstCards, 1, label + '：原有卡片不重复');
    };
    await verify('视图在终端，回到卡片');

    // 4. 第二次往返，视图一直停在卡片上：两条通知分在两个时刻到达，中间夹实时刷新
    await c.eval(`ipcRenderer.emit('session-updated',{}, {session:${JSON.stringify(pty(4, rt(4, 3)))}})`);
    await c.eval(`(()=>{window.__swapHistory.calls=[];window.__swapHistory.views=[];window.__swapHistory.t=Date.now();
      ipcRenderer.emit('session-updated',{}, {session:${JSON.stringify(structured(5, rt(5, 0)))}});
      setTimeout(()=>requestCardIncrementalRefresh(${S},{reason:'native-runtime',force:true}),100);
      setTimeout(()=>{ipcRenderer.emit('channel-session-swapped',{}, {session:${JSON.stringify(structured(5, rt(5, 0)))}});
        requestCardIncrementalRefresh(${S},{reason:'native-runtime',force:true});},600);
      setTimeout(()=>ipcRenderer.emit('session-updated',{}, {session:${JSON.stringify(structured(5, rt(5, 1, { state: 'running' })))}}),900);})()`);
    await verify('视图在卡片，两条通知间夹实时刷新');
    // 5. 第三次往返（视图在卡片）：第一条通知引起的整页加载完成之后，同一代的第二条通知才到——不再整页读
    await c.eval(`ipcRenderer.emit('session-updated',{}, {session:${JSON.stringify(pty(6, rt(5, 3)))}})`);
    await _waitMs(3200);
    await c.eval(`(()=>{window.__swapHistory.calls=[];window.__swapHistory.views=[];window.__swapHistory.t=Date.now();
      ipcRenderer.emit('session-updated',{}, {session:${JSON.stringify(structured(7, rt(6, 0)))}});
      setTimeout(()=>ipcRenderer.emit('channel-session-swapped',{}, {session:${JSON.stringify(structured(7, rt(6, 0)))}}),3200);
      setTimeout(()=>requestCardIncrementalRefresh(${S},{reason:'native-runtime',force:true}),3400);})()`);
    await _waitMs(3000);
    await verify('第一笔完成后同代第二条通知才到');

    // 6. 第四次往返：第一条通知到达时视图在终端（不加载），两条通知之间切回卡片——回卡片与第二条通知共用同一笔整页读
    await c.eval(`applyViewMode('pty');ipcRenderer.emit('session-updated',{}, {session:${JSON.stringify(pty(8, rt(6, 2)))}})`);
    await _waitMs(500);
    await c.eval(`(()=>{window.__swapHistory.calls=[];window.__swapHistory.views=[];window.__swapHistory.t=Date.now();
      ipcRenderer.emit('session-updated',{}, {session:${JSON.stringify(structured(9, rt(7, 0)))}});
      setTimeout(()=>applyViewMode('card'),200);
      setTimeout(()=>requestCardIncrementalRefresh(${S},{reason:'native-runtime',force:true}),400);
      setTimeout(()=>ipcRenderer.emit('channel-session-swapped',{}, {session:${JSON.stringify(structured(9, rt(7, 0)))}}),700);})()`);
    await verify('第一条通知时视图在终端，两条之间切回卡片');
    console.log('PASS');
  } catch (error) {
    console.error(String(error && error.stack || error));
    process.exitCode = 1;
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* 已退出 */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 句柄未释放 */ }
  }
})();
