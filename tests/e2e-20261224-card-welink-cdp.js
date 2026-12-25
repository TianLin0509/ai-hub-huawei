'use strict';
// 卡片里用 /welink 的真实界面验收（2026-12-24）：隔离数据目录 + 空主目录 + 隐藏窗口，CodeAgent 的 serve 与终端都用替身，不碰真 WeLink、不带账号。
//   1) 输入 /wel 列表里有 /welink  2) 回车直接打开后台终端并代输  3) 停在菜单页时再发，不多按任何键  4) 连上后出现 WeLink 标记
//   5) 设 WELINK_KEEP_WAIT_MS=200000 时：点回卡片等过 3 分钟收起时间，终端仍在（默认跳过）
// 用法：node tests/e2e-20261224-card-welink-cdp.js（截图与报告在 HUB_E2E_ARTIFACT_DIR 或 artifacts/card-welink）
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/card-welink');
const RUNS = Math.max(1, Number(process.env.LITE_E2E_RUNS) || 1);
const PHASES = String(process.env.LITE_E2E_PHASES || 'edit,silent,queue,subtask').split(',').map(s => s.trim()).filter(Boolean);
const STAMP = '20261224-card-welink-';
const KEEP_WAIT_MS = Number(process.env.WELINK_KEEP_WAIT_MS) || 0;
const KEY_LOG = path.join(os.tmpdir(), `card-welink-keys-${process.pid}.jsonl`);
const LINKED_FLAG = KEY_LOG + '.linked';
const PROMPT_LOG = path.join(os.tmpdir(), `card-welink-prompts-${process.pid}.jsonl`);

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

// 替身入口：serve 交给脚本会话版假 serve，其余（--version、--help、后台终端）交给号池替身。
function writeStandIn(root) {
  const dir = path.join(root, 'standin');
  fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json');
  fs.writeFileSync(providers, JSON.stringify({ providers: [{ id: 'w3', status: 'available',
    models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const js = path.join(dir, 'codeagent-standin-lite.js');
  fs.writeFileSync(js, `'use strict';
if (process.argv[2] === 'serve') {
  process.env.SERVE_FAKE_SESSION = '1';
  process.env.SERVE_FAKE_PROMPT_LOG = ${JSON.stringify(PROMPT_LOG)};
  process.env.SERVE_FAKE_PROVIDERS = ${JSON.stringify(providers)};
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});
} else if (process.argv.includes('--server-url')) {
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-welink-tui-fake.js'))}).run(${JSON.stringify(KEY_LOG)}, ${JSON.stringify(LINKED_FLAG)});
} else {
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
}
`);
  const cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  return cmd;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-card-welink-'));
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  const work = path.join(root, 'work');
  for (const dir of [home, data, out, work, path.join(work, 'src'), path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'codeagent')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, 'src', 'app.js'), 'const a = 1;\n');
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    AI_HUB_CODEAGENT_COMMAND: writeStandIn(root),
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'),
    [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const report = { startedAt: new Date().toISOString(), root, runs: RUNS, phases: PHASES, results: [], shots: [], notes: [] };
  let hub, cdp;
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) { try { last = await cdp.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(250); }
    throw new Error('Timed out: ' + label);
  };
  async function clickAt(point) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async function click(selector) {
    const point = await cdp.eval(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(x=>x.getBoundingClientRect().width>0);if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;const hit=document.elementFromPoint(x,y);if(hit!==e&&!e.contains(hit))throw Error('Covered '+${JSON.stringify(selector)}+' by '+(hit&&(hit.id||hit.className||hit.tagName))+' at '+Math.round(x)+','+Math.round(y));return {x,y};})()`);
    await clickAt(point);
  }
  async function clickButtonText(scopeSel, text) {
    const point = await cdp.eval(`(()=>{const s=[...document.querySelectorAll(${JSON.stringify(scopeSel)})].find(x=>x.getBoundingClientRect().width>0);if(!s)throw Error('Missing scope');const b=[...s.querySelectorAll('button')].find(x=>x.textContent.trim()===${JSON.stringify(text)}&&x.getBoundingClientRect().width>0);if(!b)throw Error('Missing button '+${JSON.stringify(text)});const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await clickAt(point);
  }
  async function key(keyName, code, vk) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: keyName, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    if (keyName === 'Enter') await cdp.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  }
  const INPUT = '.terminal-panel.active .floating-input-box, .floating-input-box';
  const visibleInput = `[...document.querySelectorAll('.floating-input-box')].find(x=>x.getBoundingClientRect().width>0)`;
  async function type(text) {
    await click(INPUT);
    await sleep(150);
    await cdp.send('Input.insertText', { text });
    await sleep(200);
  }
  async function sendText(text) { await type(text); await key('Enter', 'Enter', 13); }
  const inputText = () => cdp.eval(`(()=>{const b=${visibleInput};return b?b.innerText.trim():null;})()`);
  const CONTROLS = `[...document.querySelectorAll('.codex-native-controls')].find(x=>!x.hidden&&x.getBoundingClientRect().width>0)`;
  const controlsText = () => cdp.eval(`(()=>{const c=${CONTROLS};return c?c.innerText.replace(/\\s+/g,' ').trim():'';})()`);
  const state = () => cdp.eval(`(async()=>{const ipc=require('electron').ipcRenderer;const list=await ipc.invoke('get-sessions');const s=(Array.isArray(list)?list:list.sessions||[]).find(x=>x.id===window.__liteSid);return s?{state:s.nativeRuntime?.state,cancellation:s.nativeRuntime?.cancellation?.status||null,queued:(s.nativeRuntime?.queued||[]).length,watch:s.nativeRuntime?.liteWatch||null,subtasks:s.nativeRuntime?.liteSubtasks||null}:null;})()`).catch(e => ({ error: e.message }));
  async function shot(name) {
    await sleep(300);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, STAMP + name + '.png');
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.shots.push(file);
    return file;
  }
  const record = (item, run, ok, detail) => { report.results.push({ item, run, ok, ...detail }); console.log(`[${item} #${run}] ${ok ? '通过' : '不通过'} ${JSON.stringify(detail).slice(0, 300)}`); };
  // 等本轮结束（state 不是 running/waiting）。
  const idleNow = () => until(`(()=>{const b=${visibleInput};const stop=[...document.querySelectorAll('.floating-input-stop')].find(x=>x.getBoundingClientRect().width>0);return !!b && !stop;})()`, 'turn idle', 60000).catch(() => null);

  async function createLiteSession() {
    await cdp.eval('window.WorkspaceController?.openNewSessionModal?.({})');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 20000);
    await sleep(800);
    await until(`document.querySelector('.new-session-option[data-kind="codeagent"]')?.getAttribute('aria-pressed')==='true'
      && document.getElementById('new-session-run-mode')?.value === 'serve'`, 'default Card mode');
    await sleep(600);
    // 工作目录：有输入框就填隔离目录（真实用户是浏览选择，这里直接填，不是被测点）。
    await cdp.eval(`(()=>{const i=document.querySelector('#new-session-cwd, #new-session-menu input[name="cwd"], #new-session-menu .new-session-cwd input');if(i){i.value=${JSON.stringify(work)};i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new Event('change',{bubbles:true}));}return !!i;})()`);
    const before = await cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');return (Array.isArray(l)?l:l.sessions||[]).map(s=>s.id);})()`);
    await click('#new-session-submit');
    const sid = await until(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(s=>!${JSON.stringify(before)}.includes(s.id));return s?s.id:null;})()`, 'session created', 60000);
    await cdp.eval(`window.__liteSid=${JSON.stringify(sid)}`);
    await until(`!!(${visibleInput})`, 'input box', 60000);
    await sleep(1500);
    return sid;
  }

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'card-welink', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController?.openNewSessionModal', 'renderer ready', 60000);
    await sleep(1500);
    const sid = await createLiteSession();
    const info = await cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(x=>x.id===${JSON.stringify(sid)});return s?{kind:s.kind,mode:s.codeagentRunMode,backend:s.runtimeBackend,cwd:s.cwd,state:s.nativeRuntime?.state,conn:s.nativeRuntime?.connection}:null;})()`);
    report.session = info;
    console.log('session', JSON.stringify(info));
    await shot('0-Lite会话已创建-1440x900');

    const promptLog = () => { try { return fs.readFileSync(PROMPT_LOG, 'utf8'); } catch { return ''; } };
    const keys = () => { try { return fs.readFileSync(KEY_LOG, 'utf8').split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };
    const typed = () => keys().filter(k => k.key).map(k => k.key).join('');
    const pressed = value => `document.getElementById('btn-backstage')?.getAttribute('aria-pressed')==='${value}'`;
    const badge = `!!document.querySelector('.wl-linked-badge')?.getBoundingClientRect().width`;
    const step = async (name, run) => { try { const r = await run(); record(name, 1, r.ok, { ...r, file: await shot(name) }); } catch (error) { record(name, 1, false, { error: error.message, file: await shot(name + '-失败') }); } };
    const popup = `[...document.querySelectorAll('.fi-skill-picker')].find(x=>!x.hidden&&x.getBoundingClientRect().width>0)`;
    const pick = async () => { await type('/wel'); await until(`/\\/welink/.test((${popup})?.innerText||'')`, '列表里有 /welink'); };

    await step('1-列表里能看到', async () => { await pick(); return { ok: true, list: await cdp.eval(`(${popup}).innerText`) }; });
    await step('2-回车即打开终端并代输', async () => {
      await key('Enter', 'Enter', 13);
      await until(pressed('true'), '切到后台', 40000);
      for (let i = 0; i < 40 && !keys().some(k => k.page === 'menu'); i++) await sleep(250);
      await sleep(1500);
      return { ok: /\/welink\r$/.test(typed()) && keys().filter(k => k.page === 'menu').length === 1 && !promptLog().includes('/welink'), typed: typed() };
    });
    await step('3-停在菜单页再发不按键', async () => {
      const before = typed();
      await click('#btn-backstage'); await until(pressed('false'), '回到卡片');
      await pick(); await key('Enter', 'Enter', 13);
      await until(pressed('true'), '再次切到后台', 40000); await sleep(1500);
      return { ok: typed() === before && !keys().some(k => k.confirmed), typed: typed() };
    });
    await step('4-连上后有小标', async () => {
      fs.writeFileSync(LINKED_FLAG, '1');
      await until(badge, 'WeLink 标记');
      return { ok: true };
    });
    if (KEEP_WAIT_MS) await step('5-点回卡片后终端不关', async () => {
      await click('#btn-backstage'); await until(pressed('false'), '回到卡片');
      await sleep(KEEP_WAIT_MS);
      const pid = keys().find(k => k.pid).pid; let alive = true; try { process.kill(pid, 0); } catch { alive = false; }
      return { ok: alive && await cdp.eval(badge), waitedMs: KEEP_WAIT_MS, alive };
    });

    report.ok = report.results.every(r => r.ok);
  } catch (error) {
    report.ok = false; report.error = error.stack || error.message;
    console.error(error);
    try { await shot('error'); } catch { /* 截不到就算了 */ }
    try { report.errorDom = await cdp.eval('document.body.innerText.slice(0,3000)'); } catch { /* */ }
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch (e) { report.notes.push('gracefulQuit: ' + e.message); }
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, STAMP + 'e2e-report.json'), JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify({ ok: report.ok, results: report.results.map(r => `${r.item}#${r.run}:${r.ok ? 'ok' : 'FAIL'}`), error: report.error ? String(report.error).split('\n')[0] : undefined, root }));
  if (!report.ok) process.exitCode = 1;
}
main();

