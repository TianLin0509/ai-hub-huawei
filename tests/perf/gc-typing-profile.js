'use strict';
// 群聊打字小剖面：隔离 Hub + 独立 CDP，建 2 成员群聊、发一轮消息让成员流式输出，
// 同时在群聊输入框打字，抓渲染进程 CPU 剖面，输出按函数聚合的自身 / 总耗时排行和打字延迟。
// 手动脚本，不进 npm test。依赖低配实测台的替身 CLI（tests/perf/lowspec-bench/）。
//
//   node tests/perf/gc-typing-profile.js --out <目录> [--type-s 50] [--cpu-mask 0x3C] [--flags "k=v,k2=v2"] [--label x]
// --flags 在页面里设 window.<k>=<v>（v 按 JSON 解析），用于对比退路开关。
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const BENCH = path.join(__dirname, 'lowspec-bench');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function args(argv) {
  const o = { out: path.join(REPO, 'artifacts', 'gc-profile-' + Date.now()), typeS: 50, cpuMask: '', flags: '', label: 'run', streamS: 90, members: 2, bg: 0 };
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i].replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    o[k] = ['typeS', 'streamS', 'members', 'bg'].includes(k) ? Number(argv[i + 1]) : argv[i + 1];
  }
  o.out = path.resolve(o.out);
  return o;
}
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const readJsonl = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };

function aggregate(profile) {
  const byId = new Map(profile.nodes.map(n => [n.id, n]));
  const parent = new Map();
  for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id);
  const dt = profile.timeDeltas; const samples = profile.samples;
  const selfT = new Map(); const totT = new Map();
  const key = n => { const f = n.callFrame; const file = (f.url || '').split('/').pop(); return `${f.functionName || '(anon)'} ${file}:${f.lineNumber + 1}`; };
  for (let i = 0; i < samples.length; i++) {
    const d = (dt[i + 1] || 0) / 1000; // ms，归给当前样本
    let n = byId.get(samples[i]); if (!n) continue;
    const k0 = key(n); selfT.set(k0, (selfT.get(k0) || 0) + d);
    const seen = new Set();
    for (let id = n.id; id != null; id = parent.get(id)) { const k = key(byId.get(id)); if (seen.has(k)) continue; seen.add(k); totT.set(k, (totT.get(k) || 0) + d); }
  }
  const top = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => [k, +v.toFixed(1)]);
  return { self: top(selfT, 45), total: top(totT, 70) };
}

async function main() {
  const o = args(process.argv.slice(2));
  fs.mkdirSync(o.out, { recursive: true });
  if (o.cpuMask) spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', `$p=Get-Process -Id ${process.pid};$p.ProcessorAffinity=[IntPtr]${Number(o.cpuMask)}`], { windowsHide: true });
  const { launchIsolatedHub, gracefulQuit } = require(path.join(REPO, 'tests/helpers/hub-launcher'));
  const { connectFirstPage } = require(path.join(REPO, 'tests/helpers/cdp-client'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-gcprof-'));
  const data = path.join(root, 'data'), work = path.join(root, 'work'), personal = path.join(root, 'personal');
  for (const d of [data, work, personal, path.join(root, 'scan')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(personal, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'bench-personal', expiresAt: Date.now() + 86400000 } }));
  fs.writeFileSync(path.join(personal, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  require(path.join(REPO, 'core/codeagent-model-probe')).writeProbed(path.join(personal, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
  const trace = path.join(o.out, 'standin-trace.jsonl');
  try { fs.rmSync(trace); } catch { /* 首次 */ }
  process.env.HUB_TEST_PRIORITY = 'normal';
  const extraEnv = {
    AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    AI_HUB_CODEAGENT_COMMAND: path.join(BENCH, 'codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal, AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
    CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'),
    BENCH_STANDIN_MB: '16', BENCH_STANDIN_TRACE: trace, BENCH_STREAM_S: String(o.streamS),
  };
  const res = { label: o.label, flags: o.flags, cpuMask: o.cpuMask, errors: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'background', label: 'gcprof', extraEnv, extraArgs: ['--disable-backgrounding-occluded-windows'] });
    c = await connectFirstPage(hub);
    await c.send('Runtime.enable');
    const wait = async (expr, label, timeout = 60000) => { let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(150); } throw Error('Timeout ' + label + (last ? ': ' + last : '')); };
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('typeof selectSession === "function" && (window.__hubMeetingRoomReady?.() || (window.__hubEnsureMeetingRoom?.().catch(()=>{}), false))', 'renderer ready', 120000);
    if (o.flags) for (const kv of o.flags.split(',')) { const [k, v] = kv.split('='); await c.eval(`(window[${JSON.stringify(k)}]=${v}, true)`); }
    await sleep(2000);
    // 背景会话：先建 N 个普通会话并各发一条消息，打字期间它们在后台流式输出（对齐低配实测台 E 段）
    const bgIds = [];
    for (let i = 0; i < o.bg; i++) {
      const r = await c.eval(`ipcRenderer.invoke('create-session',${JSON.stringify({ kind: 'codeagent', opts: { cwd: work, title: '背景会话 ' + (i + 1) } })})`);
      if (r && r.id) bgIds.push(r.id);
    }
    for (const end = Date.now() + 90000; Date.now() < end;) { if (readJsonl(trace).filter(e => e.ev === 'frame').length >= bgIds.length) break; await sleep(500); }
    const slots = Array.from({ length: o.members }, () => ({ kind: 'codeagent' }));
    const m = await c.eval(`ipcRenderer.invoke('create-meeting',${JSON.stringify({ title: '剖面群聊', scene: 'general', workspace: work, slots })})`);
    const meetingId = m && (m.id || (m.meeting && m.meeting.id)); const meetingObj = m && m.meeting ? m.meeting : m;
    if (!meetingId) throw Error('create-meeting: ' + JSON.stringify(m).slice(0, 300));
    for (const end = Date.now() + 90000; Date.now() < end;) { if (readJsonl(trace).filter(e => e.ev === 'frame').length >= o.members + bgIds.length) break; await sleep(500); }
    await c.eval(`(window.MeetingRoom.openMeeting(${JSON.stringify(meetingId)}, ${JSON.stringify(meetingObj)}), true)`);
    await wait(`document.querySelector('#mr-input-box')&&document.querySelector('#mr-input-box').getBoundingClientRect().width>0`, 'meeting input', 30000);
    await sleep(4000);
    await c.eval(`(()=>{if(window.__prof)return true;const st={long:[],typing:[],pend:[],patches:0,partials:0};window.__prof=st;require('electron').ipcRenderer.on('groupchat-partial-update',()=>{st.partials++});new MutationObserver(r=>{for(const x of r){const a=x.target.closest&&x.target.closest('.mr-gc-msg[data-gc-msg-id^="pending-"]');if(a){st.patches++;break}}}).observe(document.body,{childList:true,subtree:true,characterData:true});
      new PerformanceObserver(l=>{for(const e of l.getEntries())st.long.push([Math.round(e.startTime),Math.round(e.duration)])}).observe({type:'longtask'});
      document.addEventListener('keydown',e=>{if(e.key&&e.key.length===1&&!e.ctrlKey)st.pend.push(e.timeStamp)},true);
      document.addEventListener('input',()=>{const t0=st.pend.shift();if(t0==null)return;requestAnimationFrame(()=>{const ch=new MessageChannel();ch.port1.onmessage=()=>st.typing.push(performance.now()-t0);ch.port2.postMessage(0)})},true);
      return true})()`);
    const typeChars = async n => {
      await c.eval(`(document.querySelector('#mr-input-box').focus(),true)`);
      const letters = 'thequickbrownfoxjumpsoverthelazydog';
      for (let i = 0; i < n; i++) {
        const ch = letters[i % letters.length];
        await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch, code: 'Key' + ch.toUpperCase(), windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0) });
        await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code: 'Key' + ch.toUpperCase(), windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0) });
        await sleep(125);
      }
      await c.eval(`(()=>{const b=document.querySelector('#mr-input-box');b.textContent='';b.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
    };
    // 发一轮：成员流式输出
    await c.eval(`document.querySelector('#mr-input-box').focus()`);
    await c.send('Input.insertText', { text: '两位一起评审这段调度器实现，各给三条改进意见' });
    await sleep(200);
    await c.eval(`(document.querySelector('#mr-send-btn').click(), true)`);
    for (const sid of bgIds) await c.eval(`ipcRenderer.invoke('session:send-prompt',${JSON.stringify({ sessionId: sid, text: '请给出调度器比例公平算法的完整实现和单测' })})`).catch(e => res.errors.push('bg send: ' + e.message));
    for (const end = Date.now() + 30000; Date.now() < end;) { if (readJsonl(trace).filter(e => e.ev === 'stream-start').length >= 1) break; await sleep(300); }
    await sleep(3000);
    await c.eval(`(()=>{const s=window.__prof;s.long.length=0;s.typing.length=0;s.pend.length=0;return true})()`);
    await c.send('Profiler.enable');
    await c.send('Profiler.setSamplingInterval', { interval: 250 });
    await c.send('Profiler.start');
    const tEnd = Date.now() + o.typeS * 1000;
    res.batches = [];
    while (Date.now() < tEnd) {
      const before = await c.eval(`JSON.stringify([window.__prof.typing.length, window.__prof.pend.length, document.activeElement && (document.activeElement.id || document.activeElement.className || document.activeElement.tagName)])`);
      await typeChars(40);
      const after = await c.eval(`JSON.stringify([window.__prof.typing.length, window.__prof.pend.length, Math.round(Math.max(0,...window.__prof.typing.slice(-40))), window.__prof.patches||0])`);
      res.batches.push([Date.now(), JSON.parse(before), JSON.parse(after)]);
      await sleep(2000);
    }
    const { profile } = await c.send('Profiler.stop');
    fs.writeFileSync(path.join(o.out, `${o.label}.cpuprofile`), JSON.stringify(profile));
    const st = await c.eval(`JSON.stringify(window.__prof)`);
    const p = JSON.parse(st);
    const q = (a, pc) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.ceil(pc / 100 * s.length) - 1)].toFixed(1); };
    const d = p.long.map(x => x[1]);
    res.typing = { n: p.typing.length, p50: q(p.typing, 50), p95: q(p.typing, 95), max: p.typing.length ? +Math.max(...p.typing).toFixed(1) : null };
    res.long = { n: d.length, over100: d.filter(x => x > 100).length, max: d.length ? Math.max(...d) : 0, total: d.reduce((a, b) => a + b, 0) };
    res.streams = readJsonl(trace).filter(e => e.ev === 'stream-start').length;
    // 功能核对：成员卡在打字停手后继续更新、@ 点名菜单、问题目录、作战面板字数、功能入口按钮
    const pendingLen = `[...document.querySelectorAll('.mr-gc-msg[data-gc-msg-id^="pending-"]')].map(e=>e.textContent.length).reduce((a,b)=>a+b,0)`;
    const check = {};
    check.pendingLen0 = await c.eval(pendingLen); check.patches0 = await c.eval('window.__prof.patches'); check.partials0 = await c.eval('window.__prof.partials');
    await sleep(1800);
    check.pendingLen1 = await c.eval(pendingLen); check.patches1 = await c.eval('window.__prof.patches'); check.partials1 = await c.eval('window.__prof.partials'); check.pendingSample = await c.eval(`(document.querySelector('.mr-gc-msg[data-gc-msg-id^="pending-"]')||{}).textContent?.slice(0,160)`);
    await c.eval(`(document.querySelector('#mr-input-box').focus(),true)`);
    await c.send('Input.insertText', { text: '@' });
    await sleep(400);
    check.mentionItems = await c.eval(`(()=>{const m=document.querySelector('.mr-gc-mention-item');return m&&m.offsetParent?document.querySelectorAll('.mr-gc-mention-item').length:0})()`);
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await c.eval(`(()=>{const b=document.querySelector('#mr-input-box');b.textContent='';b.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
    await c.send('Input.insertText', { text: 'abcde' });
    await sleep(400);
    // #198 起群聊里「字数」只在超过 1200 字时出现：短输入看不到标签（null）是预期，不再当成读数失败。
    check.charChip = await c.eval(`(()=>{const t=(document.querySelector('#mr-input-preflight, .mr-input-preflight')||{}).textContent||'';const m=t.match(/字数\\s*(\\d+)/);return m?Number(m[1]):null})()`);
    check.questionNav = await c.eval(`(()=>{const r=document.querySelector('#mr-question-nav');return r?{hidden:r.hidden,buttons:r.querySelectorAll('.card-question-nav-track button').length}:null})()`);
    check.featureAgentBtn = await c.eval(`document.querySelectorAll('[data-feature-agent]').length`);
    res.check = check;
    res.agg = aggregate(profile);
  } catch (e) { res.error = e.stack || String(e); process.exitCode = 1; } finally {
    if (hub) { try { await gracefulQuit(hub, { timeoutMs: 30000 }); } catch (e) { if (hub.isAlive && hub.isAlive()) spawnSync('taskkill', ['/T', '/F', '/PID', String(hub.pid)], { windowsHide: true }); } }
    try { await c?.close(); } catch { /* 已关 */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录 */ }
    fs.writeFileSync(path.join(o.out, `${o.label}.json`), JSON.stringify(res, null, 1));
    console.log('PROFILE_SUMMARY ' + JSON.stringify({ label: res.label, typing: res.typing, long: res.long, streams: res.streams, check: res.check, error: res.error && res.error.slice(0, 300) }));
  }
}
main();
