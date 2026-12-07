'use strict';
// CodeAgent-Lite 斜杠命令真实界面验收（2026-12-04，m9）：隔离数据目录 + 空 HOME + 隐藏窗口的真实 AI Hub，CodeAgent 用替身
// #534 思考档下拉：点页面其他地方、按 Esc 能关；点下拉内部不关。隔离 Hub + CodeAgent Lite 假 serve 真实点测。
// （serve 走 tests/fixtures/codeagent-serve-fake 的脚本会话，接口形状照公司真机 1.2615.02.05）。
// 用户路径：启动中心点「CodeAgent-Lite」→ 创建会话 → 在输入框键入并回车：
//   1) 卡片里办：/context、/compact（计时 → 完成摘要），都不发给模型
//   2) 交给引擎：/git-ai（skill）照常发给 CodeAgent
//   3) 终端专用：/init 自动开后台终端代输入并切到「后台」
//   4) 拼错：/compct 拦下给相近命令、原文回输入框；同一句再按一次 Enter 按原文发
//   5) 思考强度：/effort high 后下一条带 20000 预算
// 用法：node tests/e2e-codeagent-lite-slash-cdp.js（截图与报告写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/codeagent-lite-slash）
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/effort-picker-dismiss');
const RUNS = Math.max(1, Number(process.env.LITE_E2E_RUNS) || 1);
const PHASES = String(process.env.LITE_E2E_PHASES || 'edit,silent,queue,subtask').split(',').map(s => s.trim()).filter(Boolean);
const STAMP = '20261207-effort-dismiss-';
const PROMPT_LOG = path.join(os.tmpdir(), `lite-slash-prompts-${process.pid}.jsonl`);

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
} else {
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
}
`);
  const cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  return cmd;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-lite-slash-'));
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

  const MENU = `document.querySelector('.effort-picker-menu')`;
  const menuOpen = () => cdp.eval(`!!${MENU}`);
  const openMenu = async () => {
    if (await menuOpen()) return true;
    await click('.composer-thinking');
    for (let i = 0; i < 20; i++) { if (await menuOpen()) return true; await sleep(100); }
    return false;
  };
  const centerOf = expr => cdp.eval(`(()=>{const e=${expr};if(!e)return null;const r=e.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+Math.min(r.height/2,120)),hit:(document.elementFromPoint(r.x+r.width/2,r.y+Math.min(r.height/2,120))||{}).className||''};})()`);
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'effort-picker-dismiss', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController?.openNewSessionModal', 'renderer ready', 60000);
    await sleep(1500);
    await createLiteSession();
    await until(`[...document.querySelectorAll('.composer-thinking')].some(x=>!x.hidden&&x.dataset.interactive==='1'&&x.getBoundingClientRect().width>0)`, 'thinking chip interactive', 30000);
    // 1 打开
    record('1-点思考档打开下拉', 1, await openMenu(), { file: await shot('1-下拉已打开-1440x900') });
    // 2 点下拉内部的说明文字（非选项）：不关
    const note = await centerOf(`${MENU}.querySelector('.model-picker-note, .model-picker-hint, div')`);
    if (note) { await clickAt(note); await sleep(300); }
    record('2-点下拉内部不关', 1, await menuOpen(), { at: note });
    // 3 点会话正文区（终端/卡片区域）：关
    const body = await centerOf(`[...document.querySelectorAll('.terminal-panel.active, .terminal-panel')].find(x=>x.getBoundingClientRect().width>0)`);
    await clickAt(body); await sleep(400);
    record('3-点会话正文区关闭', 1, !(await menuOpen()), { at: body, file: await shot('3-点正文区后-1440x900') });
    // 3b 点输入框（整个底栏在冒泡阶段拦掉 click，旧代码关不掉）
    await openMenu();
    // 点输入框左侧空白处（中间被下拉盖住）
    const input = await cdp.eval(`(()=>{const e=${visibleInput};const r=e.getBoundingClientRect();const x=r.left+30,y=r.top+r.height/2;const h=document.elementFromPoint(x,y);return {x:Math.round(x),y:Math.round(y),hit:h&&h.className||''};})()`);
    await clickAt(input); await sleep(400);
    record('3b-点输入框关闭', 1, !(await menuOpen()), { at: input, file: await shot('3b-点输入框后-1440x900') });
    // 3c 点会话里的回复卡片
    // 准备步骤（不是被测点）：旧代码这时下拉还开着、挡住输入框，先点一下它的触发按钮再按 Esc，仍关不掉就直接移除
    if (await menuOpen()) await key('Escape', 'Escape', 27);
    if (await menuOpen()) await cdp.eval(`${MENU}?.remove()`);
    await sendText('你好');
    await until(`document.body.innerText.includes('收到：你好')`, 'reply card', 30000);
    await openMenu();
    const card = await centerOf(`[...document.querySelectorAll('body *')].filter(x=>/收到：你好/.test(x.textContent)&&x.getBoundingClientRect().width>0&&!x.closest('.effort-picker-menu')).sort((a,b)=>a.textContent.length-b.textContent.length)[0]`);
    if (!card) throw new Error('找不到回复卡片');
    await clickAt(card); await sleep(400);
    record('3c-点回复卡片关闭', 1, !(await menuOpen()), { at: card, file: await shot('3c-点卡片后-1440x900') });
    // 4 点左侧会话列表：关
    await openMenu();
    const side = await centerOf(`[...document.querySelectorAll('.session-item, #session-list, .sidebar')].find(x=>x.getBoundingClientRect().width>0)`);
    await clickAt(side); await sleep(400);
    record('4-点左侧列表关闭', 1, !(await menuOpen()), { at: side, file: await shot('4-点左侧后-1440x900') });
    // 5 Esc：关（焦点不在下拉里也要关）
    await openMenu();
    await key('Escape', 'Escape', 27); await sleep(300);
    record('5-Esc关闭', 1, !(await menuOpen()), { file: await shot('5-Esc后-1440x900') });
    // 6 还能正常选档
    await openMenu();
    const item = await centerOf(`[...${MENU}.querySelectorAll('.model-picker-item')].find(x=>!x.classList.contains('current')&&!x.classList.contains('disabled'))`);
    if (item) { await clickAt(item); await sleep(1500); }
    const chip = await cdp.eval(`(()=>{const c=[...document.querySelectorAll('.composer-thinking')].find(x=>!x.hidden&&x.getBoundingClientRect().width>0);return c?c.innerText.trim():null;})()`);
    record('6-选档仍可用', 1, !!item, { chip, menuOpenAfter: await menuOpen(), file: await shot('6-选档后-1440x900') });
    report.ok = report.results.every(r => r.ok);
  } catch (error) {
    report.ok = false; report.error = error.stack || error.message;
    console.error(error);
    try { await shot('error'); } catch { /* */ }
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch (e) { report.notes.push('gracefulQuit: ' + e.message); }
    fs.writeFileSync(path.join(out, STAMP + 'e2e-report.json'), JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify({ ok: report.ok, results: report.results.map(r => `${r.item}:${r.ok ? 'ok' : 'FAIL'}`), error: report.error ? String(report.error).split('\n')[0] : undefined }));
  if (!report.ok) process.exitCode = 1;
}
main();
