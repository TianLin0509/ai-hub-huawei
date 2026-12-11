'use strict';
// 清爽 · 纸面 长会话性能实测（2026-12-11 审查 B5）：同一份 1200 张卡片（600 问 600 答，每答带思考与产出文件）的会话，
// 经典与清爽各起一个隔离 Hub（隐藏窗口）测三件事：
//   1. 挂载后清爽补画用时（清爽只增量处理变动卡片）；
//   2. 滚动：从顶滚到底 150 步，每步之间记一帧间隔（requestAnimationFrame）与浏览器统计的脚本 / 排版 / 样式重算用时；
//   3. 流式：最后一张回答逐段长出 60 次，每次的界面处理用时。
//   node tests/e2e-20261211-clean-paper-perf-cdp.js <输出目录> [--pairs 600]
// 注意：隐藏窗口的帧率受系统合成节流影响，帧间隔只作两种视图的相对比较；主要看 CPU 用时。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const repo = path.resolve(__dirname, '..');
const out = path.resolve(args[0] && !args[0].startsWith('--') ? args[0] : 'artifacts/clean-paper-perf');
const PAIRS = Number(opt('--pairs', '600'));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

const MOUNT = String.raw`(async(pairs)=>{
  const r=await ipcRenderer.invoke('create-session',{kind:'powershell',opts:{title:'长会话性能测试'}});const sid=r?.id||r?.session?.id||r?.sessionId;
  const s=sessions.get(sid);Object.assign(s,{kind:'codeagent',channelPrimary:'structured',runtimeBackend:'acp',codeagentRunMode:'serve',nativeRuntime:{state:'idle',connection:'connected',epoch:3,revision:Date.now(),requests:[]}});
  await selectSession(sid);applyViewMode('card');
  const ov=document.getElementById('msg-overlay');ov.querySelectorAll('.turn-card').forEach(n=>n.remove());if(window._sessionTurns)window._sessionTurns.clear();
  const T=Date.now()-pairs*60000;const t0=performance.now();
  for(let i=0;i<pairs;i++){
    window._mountSessionTurnCard(sid,{id:'u-'+i,role:'user',text:'第 '+(i+1)+' 个问题：把这一段材料整理成三条要点，并给出下一步。',ts:T+i*60000,userMessageId:'u-'+i},{kind:'codeagent'});
    window._mountSessionTurnCard(sid,{id:'a-'+i,role:'assistant',ts:T+i*60000+5000,userMessageId:'u-'+i,stopReason:'completed',durationMs:12000,thinking:'Plan the answer.',usage:{input_tokens:1000,output_tokens:200},
      text:'**第 '+(i+1)+' 轮结论。**\n\n1. 要点一，说明材料里的主要进展。\n2. 要点二，列出风险和负责人。\n3. 要点三，给出下周安排。',
      toolCalls:[{id:'w'+i,name:'Write',input:{file_path:'D:/工作/输出/第'+(i+1)+'轮.md',content:'x'},status:'completed',startedAt:T,completedAt:T+500,result:'ok'}]},{kind:'codeagent'});
  }
  const mountMs=performance.now()-t0;
  return {sid,mountMs,cards:ov.querySelectorAll(':scope > .turn-card').length};
})`;

async function measure(style) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-clean-perf-')), dataDir = path.join(root, 'data'), work = path.join(root, 'work');
  for (const p of [dataDir, work]) fs.mkdirSync(p, { recursive: true });
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'clean-perf-' + style, extraEnv: {
      AI_HUB_WORKSPACE_ROOT: work, CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', AI_HUB_CARD_STYLE: style,
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }) } });
    c = await connectFirstPage(hub, null, { commandTimeoutMs: 180000 });
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await c.send('Performance.enable');
    for (const end = Date.now() + 40000; Date.now() < end;) { try { if (await c.eval(`document.readyState==='complete'&&typeof window._mountSessionTurnCard==='function'&&typeof selectSession==='function'`)) break; } catch { /* 页面还没好 */ } await _waitMs(200); }
    await _waitMs(1500);
    const metrics = async () => Object.fromEntries((await c.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
    console.error(style, '挂载开始');
    const mount = await c.eval(`${MOUNT}(${PAIRS})`);
    console.error(style, '挂载', JSON.stringify(mount));
    await _waitMs(2500);
    const statsAfterMount = await c.eval(`window.__hubCardViewStyle && window.__hubCardViewStyle.stats ? {...window.__hubCardViewStyle.stats} : null`);
    // 滚动：150 步从顶到底，每步等一帧，记帧间隔；浏览器统计的脚本 / 排版 / 样式重算用时取前后差
    await c.eval(`document.getElementById('msg-overlay').scrollTop=0`); await _waitMs(500);
    const m0 = await metrics();
    const scroll = await c.eval(`(async()=>{const ov=document.getElementById('msg-overlay');const steps=150;const max=ov.scrollHeight-ov.clientHeight;const gaps=[];let last=performance.now();
      for(let i=1;i<=steps;i++){ov.scrollTop=Math.round(max*i/steps);await new Promise(r=>{requestAnimationFrame(()=>r());setTimeout(r,100);});void ov.offsetHeight;const now=performance.now();gaps.push(now-last);last=now;}
      gaps.sort((a,b)=>a-b);const avg=gaps.reduce((a,b)=>a+b,0)/gaps.length;return {steps,avgFrameMs:+avg.toFixed(1),p95FrameMs:+gaps[Math.floor(gaps.length*0.95)].toFixed(1),maxFrameMs:+gaps[gaps.length-1].toFixed(1)};})()`);
    const m1 = await metrics();
    console.error(style, '滚动', JSON.stringify(scroll));
    const d = k => +(((m1[k] || 0) - (m0[k] || 0)) * 1000).toFixed(1);
    scroll.scriptMs = d('ScriptDuration'); scroll.layoutMs = d('LayoutDuration'); scroll.styleMs = d('RecalcStyleDuration'); scroll.taskMs = d('TaskDuration');
    // 流式：最后一张回答逐段长出 60 次
    const m2 = await metrics();
    const stream = await c.eval(`(async()=>{const sid=activeSessionId;const n=${PAIRS}-1;let text='';const per=[];
      for(let i=0;i<60;i++){text+='第 '+(i+1)+' 段输出，继续补充说明。';const t0=performance.now();
        window._mountSessionTurnCard(sid,{id:'a-'+n,role:'assistant',ts:Date.now(),userMessageId:'u-'+n,liveStream:'text',text},{kind:'codeagent'});
        await new Promise(r=>{requestAnimationFrame(()=>requestAnimationFrame(()=>r()));setTimeout(r,100);});per.push(performance.now()-t0);}
      per.sort((a,b)=>a-b);return {updates:60,avgUpdateMs:+(per.reduce((a,b)=>a+b,0)/per.length).toFixed(1),p95UpdateMs:+per[Math.floor(per.length*0.95)].toFixed(1)};})()`);
    const m3 = await metrics();
    const d2 = k => +(((m3[k] || 0) - (m2[k] || 0)) * 1000).toFixed(1);
    stream.scriptMs = d2('ScriptDuration'); stream.layoutMs = d2('LayoutDuration'); stream.styleMs = d2('RecalcStyleDuration');
    const statsEnd = await c.eval(`window.__hubCardViewStyle && window.__hubCardViewStyle.stats ? {...window.__hubCardViewStyle.stats} : null`);
    const shot = await c.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, `20261211-perf-${style}.png`), Buffer.from(shot.data, 'base64'));
    return { style, cards: mount.cards, mountMs: Math.round(mount.mountMs), statsAfterMount, scroll, stream, statsEnd };
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* 已退出 */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
  }
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const result = { pairs: PAIRS, runs: [] };
  try {
    for (const style of ['classic', 'clean']) { result.runs.push(await measure(style)); fs.writeFileSync(path.join(out, '20261211-perf-结果.json'), JSON.stringify(result, null, 2)); }
    console.log(JSON.stringify(result, null, 1));
  } catch (error) {
    result.error = String(error && error.stack || error);
    fs.writeFileSync(path.join(out, '20261211-perf-结果.json'), JSON.stringify(result, null, 2));
    console.error(result.error); process.exitCode = 1;
  }
})();
