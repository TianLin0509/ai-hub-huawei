'use strict';
// 复现「CodeAgent Lite 回合进行中被收走 / 中断、点进去又在重启」（2026-12-04 P0）：
// 隔离 Hub + 标准档（AI_HUB_HW_TIER=standard，省资源模式自动打开），CodeAgent 用替身（serve 走脚本会话版假 serve）。
// 建两个 Lite 会话：A 发「沉默」（一个 running 的 Bash 之后再无事件，代表长时间思考 / 长工具调用），B 留空闲并切到 B（A 失去焦点）。
// 之后每 15 秒记 A、B 的状态，统计：A 是否被休眠（dormant）、是否收到中断（假 serve 记下 /abort）、共享 serve 是否重启、
// Hub 日志里的休眠 / 降速 / 回退行。
// 用法：node tests/repro-lite-busy-cdp.js [分钟，默认 14] [标签]
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const MINUTES = Math.max(1, Number(process.argv[2]) || 14);
const LABEL = process.argv[3] || 'run';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

function writeStandIn(root, logs) {
  const dir = path.join(root, 'standin');
  fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json');
  fs.writeFileSync(providers, JSON.stringify({ providers: [{ id: 'w3', status: 'available',
    models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const js = path.join(dir, 'codeagent-standin-lite.js');
  fs.writeFileSync(js, `'use strict';
if (process.argv[2] === 'serve') {
  process.env.SERVE_FAKE_SESSION = '1';
  process.env.SERVE_FAKE_PROVIDERS = ${JSON.stringify(providers)};
  process.env.SERVE_FAKE_LOG = ${JSON.stringify(logs.serve)};
  process.env.SERVE_FAKE_PROMPT_LOG = ${JSON.stringify(logs.prompt)};
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});
} else {
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
}
`);
  const cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  return cmd;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-lite-busy-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'work');
  for (const dir of [home, data, work, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'codeagent')]) fs.mkdirSync(dir, { recursive: true });
  const logs = { serve: path.join(root, 'serve-starts.jsonl'), prompt: path.join(root, 'prompts.jsonl') };
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    AI_HUB_CODEAGENT_COMMAND: writeStandIn(root, logs), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'),
    AI_HUB_HW_TIER: process.env.REPRO_TIER || 'standard',
    [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const report = { label: LABEL, minutes: MINUTES, tier: env.AI_HUB_HW_TIER, timeline: [], logHits: [] };
  let hub, cdp;
  const allLog = [];
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout; let last;
    while (Date.now() < deadline) { try { last = await cdp.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(250); }
    throw new Error('Timed out: ' + label + ' ' + JSON.stringify(last));
  };
  async function clickAt(point) {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
  }
  async function click(selector) {
    const point = await cdp.eval(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(x=>x.getBoundingClientRect().width>0);if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await clickAt(point);
  }
  const visibleInput = `[...document.querySelectorAll('.floating-input-box')].find(x=>x.getBoundingClientRect().width>0)`;
  async function sendText(text) {
    await click('.floating-input-box');
    await sleep(150);
    await cdp.send('Input.insertText', { text });
    await sleep(200);
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  }
  const sessions = () => cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');return (Array.isArray(l)?l:l.sessions||[]).map(s=>({id:s.id,status:s.status,mode:s.codeagentRunMode,backend:s.runtimeBackend,state:s.nativeRuntime?.state,conn:s.nativeRuntime?.connection,sub:s.nativeRuntime?.submission?.status}));})()`);
  async function createLite() {
    await cdp.eval('window.WorkspaceController?.openNewSessionModal?.({})');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 20000);
    await sleep(800);
    await until('!!document.querySelector(".new-session-option[data-kind=\\"codeagent-lite\\"]")', 'lite button');
    const pressed = `[...document.querySelectorAll('.new-session-option[data-kind="codeagent-lite"]')].some(e=>e.getAttribute('aria-pressed')==='true'||e.classList.contains('selected')||e.classList.contains('active'))`;
    // 省资源模式下启动中心可能已默认选中 Lite：已选中就不再点（再点可能切走）。
    // 启动中心刚弹出时偶尔吞掉第一下点击：没选中就再点，最多 3 次。
    for (let i = 0; i < 3 && !(await cdp.eval(pressed)); i++) { await click('.new-session-option[data-kind="codeagent-lite"]'); await sleep(1200); }
    await until(pressed, 'lite pressed', 10000).catch(async () => {
      report.notes = (report.notes || []).concat(await cdp.eval(`[...document.querySelectorAll('.new-session-option')].map(e=>e.dataset.kind+':'+e.getAttribute('aria-pressed')+':'+e.className).join(' | ')`));
      throw new Error('lite not selectable');
    });
    await sleep(600);
    const before = (await sessions()).map(s => s.id);
    await click('#new-session-submit');
    const sid = await until(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(s=>!${JSON.stringify(before)}.includes(s.id));return s?s.id:null;})()`, 'session created', 60000);
    await until(`!!(${visibleInput})`, 'input box', 60000);
    await sleep(1500);
    return sid;
  }
  const readLines = file => { try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'lite-busy-' + LABEL, extraEnv: env, windowMode: 'hidden' });
    hub.child.stdout?.on('data', d => allLog.push(...String(d).split(/\r?\n/).filter(Boolean)));
    hub.child.stderr?.on('data', d => allLog.push(...String(d).split(/\r?\n/).filter(Boolean)));
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController?.openNewSessionModal', 'renderer ready', 60000);
    await sleep(1500);
    report.lowOverhead = await cdp.eval(`require('electron').ipcRenderer.invoke('low-overhead:state').then(s=>({on:s.on,keepAlive:s.keepAlive,tier:s.tier&&s.tier.tier}))`).catch(e => 'err ' + e.message);
    const a = await createLite();
    await sendText('请做一个长任务（沉默）');
    await sleep(3000);
    const b = await createLite();   // 焦点移到 B，A 在后台继续跑
    await sendText('你好');            // B 答完一轮后闲着（「已答完且闲置」的 Lite）
    report.ids = { a, b };
    const t0 = Date.now();
    let last = '';
    while (Date.now() - t0 < MINUTES * 60000) {
      const list = await sessions().catch(() => []);
      const A = list.find(s => s.id === a) || { status: 'gone' }, B = list.find(s => s.id === b) || { status: 'gone' };
      const aborts = readLines(logs.prompt).filter(x => x.abort === undefined ? false : true).length;
      const serves = readLines(logs.serve).length;
      const key = JSON.stringify([A.status, A.state, A.conn, A.sub, B.status, B.state, aborts, serves]);
      if (key !== last) { last = key; report.timeline.push({ s: Math.round((Date.now() - t0) / 1000), A: [A.status, A.state, A.conn, A.sub], B: [B.status, B.state], aborts, serveStarts: serves }); console.log('TL', JSON.stringify(report.timeline.at(-1))); }
      await sleep(15000);
    }
    // 第二段：自动休眠预演对 A、B 的判定；手动休眠在跑的 A、答完闲着的 B；之后 A 必须还在跑、共享 serve 没被中断或重启。
    const ipc = (ch, arg) => cdp.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(ch)}, ${JSON.stringify(arg)}).then(r=>JSON.parse(JSON.stringify(r)),e=>({error:e.message}))`);
    const preview = await ipc('preview-auto-suspend', null);
    const pick = id => (preview?.items || preview?.sessions || []).filter(x => x && (x.sessionId === id || x.id === id)).map(x => ({ ok: x.ok, error: x.error, reason: x.reason, remainingMs: x.remainingMs }));
    report.preview = { A: pick(a), B: pick(b), raw: preview && !pick(a).length ? JSON.stringify(preview).slice(0, 600) : undefined };
    report.suspendA = await ipc('suspend-session', a);
    await sleep(3000);
    report.suspendB = await ipc('suspend-session', b);
    await sleep(8000);
    const after = await sessions().catch(() => []);
    report.afterSuspend = { A: after.find(s => s.id === a) || { status: 'gone' }, B: after.find(s => s.id === b) || { status: 'gone/dormant' } };
    console.log('PHASE2', JSON.stringify({ preview: report.preview, suspendA: report.suspendA, suspendB: report.suspendB, afterSuspend: report.afterSuspend }));
    report.final = { sessions: await sessions().catch(() => null), aborts: readLines(logs.prompt).filter(x => x.abort), serveStarts: readLines(logs.serve).length };
  } catch (error) {
    report.error = error.message;
  } finally {
    report.logHits = allLog.filter(l => /auto-suspend|low-overhead|suspend|休眠|serve|fallback|回退|abort|中断|eco/i.test(l)).slice(-200).map(l => l.slice(0, 240));
    if (hub) report.teardown = await gracefulQuit(hub).catch(e => ({ error: e.message }));
    fs.writeFileSync(path.join(os.tmpdir(), `20261204-repro-lite-busy-${LABEL}.json`), JSON.stringify(report, null, 1));
    console.log('RESULT ' + JSON.stringify({ label: LABEL, lowOverhead: report.lowOverhead, timeline: report.timeline, final: report.final && { aborts: report.final.aborts.length, serveStarts: report.final.serveStarts }, preview: report.preview, suspendA: report.suspendA, suspendB: report.suspendB, afterSuspend: report.afterSuspend, error: report.error || null }));
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
