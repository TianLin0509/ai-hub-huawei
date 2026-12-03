'use strict';
// CodeAgent-Lite 斜杠命令真实界面验收（2026-12-04，m9）：隔离数据目录 + 空 HOME + 隐藏窗口的真实 AI Hub，CodeAgent 用替身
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
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/codeagent-lite-slash');
const RUNS = Math.max(1, Number(process.env.LITE_E2E_RUNS) || 1);
const PHASES = String(process.env.LITE_E2E_PHASES || 'edit,silent,queue,subtask').split(',').map(s => s.trim()).filter(Boolean);
const STAMP = '20261204-lite-slash-';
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
    await until('!!document.querySelector(".new-session-option[data-kind=\\"codeagent-lite\\"]")', 'lite button');
    await click('.new-session-option[data-kind="codeagent-lite"]');
    await until(`document.querySelector('.new-session-option[data-kind="codeagent-lite"]')?.getAttribute('aria-pressed')==='true'`, 'lite pressed');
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
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'codeagent-lite-slash', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController?.openNewSessionModal', 'renderer ready', 60000);
    await sleep(1500);
    const sid = await createLiteSession();
    const info = await cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(x=>x.id===${JSON.stringify(sid)});return s?{kind:s.kind,mode:s.codeagentRunMode,backend:s.runtimeBackend,cwd:s.cwd,state:s.nativeRuntime?.state,conn:s.nativeRuntime?.connection}:null;})()`);
    report.session = info;
    console.log('session', JSON.stringify(info));
    await shot('0-Lite会话已创建-1440x900');

    const promptLog = () => { try { return fs.readFileSync(PROMPT_LOG, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
    const sentToModel = text => promptLog().some(p => p.text === text);
    const FEEDBACK = `[...document.querySelectorAll('.codex-command-feedback')].find(x=>!x.hidden&&x.getBoundingClientRect().width>0)`;
    const feedbackText = () => cdp.eval(`(()=>{const f=${FEEDBACK};return f?f.innerText.replace(/\\s+/g,' ').trim():'';})()`);
    const feedbackHas = (re, label, timeout = 20000) => until(`(()=>{const f=${FEEDBACK};return !!f && ${re}.test(f.innerText);})()`, label, timeout);

    // 一、卡片里办：/context、/compact（计时 → 完成摘要），都不发给模型
    try {
      await sendText('先说一句话');
      await until(`document.body.innerText.includes('收到：先说一句话')`, 'first reply', 30000);
      await idleNow();
      await sendText('/context');
      await feedbackHas('/上下文已用/', '/context 结果');
      const ctxText = await feedbackText();
      const f1 = await shot('1-卡片里办-context-1440x900');
      await sendText('/compact');
      const ticking = await feedbackHas('/正在压缩上下文/', '/compact 计时', 5000).then(() => true).catch(() => false);
      await feedbackHas('/已压缩上下文/', '/compact 完成', 30000);
      const compactText = await feedbackText();
      const f2 = await shot('1-卡片里办-compact-1440x900');
      const leaked = sentToModel('/context') || sentToModel('/compact');
      record('1-卡片里办', 1, /上下文已用/.test(ctxText) && /已压缩上下文/.test(compactText) && /摘要/.test(compactText) && !leaked,
        { ctxText, ticking, compactText, sentToModel: leaked, files: [f1, f2] });
    } catch (error) { record('1-卡片里办', 1, false, { error: error.message, file: await shot('1-卡片里办-失败') }); }

    // 二、交给引擎：skill 命令照常发给 CodeAgent 执行
    try {
      await sendText('/git-ai');
      await until(`document.body.innerText.includes('收到：/git-ai')`, 'skill reply', 30000);
      await idleNow();
      const f = await shot('2-交给引擎-skill-1440x900');
      record('2-交给引擎', 1, sentToModel('/git-ai'), { sentToModel: sentToModel('/git-ai'), file: f });
    } catch (error) { record('2-交给引擎', 1, false, { error: error.message, file: await shot('2-交给引擎-失败') }); }

    // 三、终端专用：/init 自动开后台终端代输入、切到「后台」
    try {
      await sendText('/init');
      await feedbackHas('/已在后台终端代你输入/', '/init 结果', 40000);
      const inBackstage = await until(`document.getElementById('btn-backstage')?.getAttribute('aria-pressed')==='true'`, 'switched to backstage', 10000).then(() => true).catch(() => false);
      const f = await shot('3-终端专用-init切到后台-1440x900');
      record('3-终端专用', 1, inBackstage && !sentToModel('/init'), { inBackstage, sentToModel: sentToModel('/init'), feedback: await feedbackText(), file: f });
      await click('#btn-backstage');
      await sleep(800);
    } catch (error) { record('3-终端专用', 1, false, { error: error.message, file: await shot('3-终端专用-失败') }); }

    // 四、拼错：拦下给相近命令、原文回输入框；同一句再按一次 Enter 按原文发
    try {
      await sendText('/compct');
      await feedbackHas('/相近的命令：\\/compact/', '拼错提示');
      const restored = await until(`(()=>{const b=${visibleInput};return b&&b.innerText.trim()==='/compct';})()`, 'text restored', 5000).then(() => true).catch(() => false);
      const f1 = await shot('4-拼错-拦下给相近命令-1440x900');
      const blocked = !sentToModel('/compct');
      await click(INPUT);
      await key('Enter', 'Enter', 13);
      await sleep(2500);
      const literal = sentToModel('/compct');
      const afterSecond = { feedback: await feedbackText(), input: await inputText(), bypass: await cdp.eval(`(()=>{const b=${visibleInput};return b?String(b._slashBypassText):null;})()`) };
      const bubbles = await cdp.eval(`[...document.querySelectorAll('body *')].filter(e=>e.children.length===0&&e.textContent.trim()==='/compct'&&e.getBoundingClientRect().width>0&&!e.closest('.floating-input-box')).length`);
      const f2 = await shot('4-拼错-再按回车按原文发-1440x900');
      await idleNow();
      record('4-拼错', 1, restored && blocked && literal && bubbles === 1, { restored, blockedFirst: blocked, literalSecond: literal, bubblesAfterLiteral: bubbles, afterSecond, files: [f1, f2] });
    } catch (error) { record('4-拼错', 1, false, { error: error.message, file: await shot('4-拼错-失败') }); }

    // 五、思考强度：/effort high 后下一条带 20000 预算
    try {
      // 上一项若失败，输入框里可能留着字：先清空（不是被测点）。
      await cdp.eval(`(()=>{const b=${visibleInput};if(b&&b.innerText.trim()){b.textContent='';b.dispatchEvent(new Event('input',{bubbles:true}));}})()`);
      await sendText('/effort high');
      await feedbackHas('/思考强度已改为 high/', '/effort 结果');
      await sendText('带思考的一句');
      await until(`document.body.innerText.includes('收到：带思考的一句')`, 'effort reply', 30000);
      const sent = promptLog().filter(p => p.text === '带思考的一句').pop();
      const chip = await cdp.eval(`(()=>{const c=[...document.querySelectorAll('.composer-thinking')].find(x=>!x.hidden&&x.getBoundingClientRect().width>0);return c?c.innerText.trim():null;})()`);
      const f = await shot('5-思考强度-high-1440x900');
      record('5-思考强度', 1, sent?.thinking?.budget_tokens === 20000, { thinking: sent?.thinking || null, chip, file: f });
    } catch (error) { record('5-思考强度', 1, false, { error: error.message, file: await shot('5-思考强度-失败') }); }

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

