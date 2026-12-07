'use strict';
// CodeAgent-Lite 体验补齐真实界面验收（2026-12-04）：隔离数据目录 + 空 HOME + 隐藏窗口的真实 AI Hub，
// CodeAgent 用替身：serve 走 tests/fixtures/codeagent-serve-fake 的脚本会话（SERVE_FAKE_SESSION=1），其他命令走号池替身。
// 用户路径：启动中心用默认卡片模式创建 CodeAgent 会话，在输入框键入并回车：
//   1) 「改文件」：卡片出现 Edit 的 diff / 改动文件标签与待办进度
//   2) 「沉默」：15 秒后输入框状态行出现「最近一步」（2026-12-07 起不再在输入框上方另起一行），90 秒「可能卡住」细条 +「看后台」「停止」；输入框按 Esc 停止本轮
//   3) 忙时再发一句：「排队中 · 第 1 条」，点行尾 ×（撤回）原文回到输入框
//   4) 「子任务」：一行「子任务 · 1 个进行中」
// 用法：node tests/e2e-codeagent-lite-parity-cdp.js（截图与报告写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/codeagent-lite-parity）
// 环境：LITE_E2E_RUNS=2 每项跑几次（默认 1）；LITE_E2E_PHASES=edit,silent,queue,subtask 只跑其中几项。
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/codeagent-lite-parity');
const RUNS = Math.max(1, Number(process.env.LITE_E2E_RUNS) || 1);
const PHASES = String(process.env.LITE_E2E_PHASES || 'edit,silent,queue,subtask').split(',').map(s => s.trim()).filter(Boolean);
const STAMP = '20261204-lite-';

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-lite-parity-'));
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
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'codeagent-lite-parity', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController?.openNewSessionModal', 'renderer ready', 60000);
    await sleep(1500);
    if (PHASES.includes('group')) {
      const result = await cdp.eval(`(async()=>{
        const ipc = require('electron').ipcRenderer;
        const group = await ipc.invoke('create-meeting', { title: '卡片模式群聊', groupChat: true,
          workspace: ${JSON.stringify(work)}, slots: [{kind:'codeagent'}, {kind:'codeagent'}] });
        if (group?.subSessions?.length !== 2) return { group };
        const raw = await ipc.invoke('get-sessions');
        const sessions = (Array.isArray(raw)?raw:raw.sessions).filter(s=>group.subSessions.includes(s.id))
          .map(s=>({id:s.id, mode:s.codeagentRunMode, backend:s.runtimeBackend}));
        const turn = await ipc.invoke('groupchat:turn', { meetingId:group.id, userInput:'群聊卡片模式', turnTimeoutMs:15000 });
        return { sessions, turn };
      })()`);
      record('group', 1, result.sessions?.length === 2 && result.turn?.results?.length === 2, result);
      assert.equal(result.sessions?.length, 2, JSON.stringify(result));
      assert.ok(result.sessions.every(s => s.mode === 'serve' && s.backend === 'acp'), JSON.stringify(result.sessions));
      assert.equal(result.turn?.status, 'completed');
      assert.equal(result.turn?.results?.length, 2);
      assert.ok(result.turn.results.every(r => r.status === 'completed' && r.text.includes('收到：')), JSON.stringify(result.turn));
    }
    const sid = await createLiteSession();
    const info = await cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(x=>x.id===${JSON.stringify(sid)});return s?{kind:s.kind,mode:s.codeagentRunMode,backend:s.runtimeBackend,cwd:s.cwd,state:s.nativeRuntime?.state,conn:s.nativeRuntime?.connection}:null;})()`);
    report.session = info;
    console.log('session', JSON.stringify(info));
    await shot('0-Lite会话已创建-1440x900');

    for (let run = 1; run <= RUNS; run++) {
      if (PHASES.includes('edit')) {
        try {
          await sendText(`请改文件 第${run}次`);
          await until(`document.body.innerText.includes('已把 src/app.js 里的 a 改成 2')`, 'edit reply', 30000);
          await idleNow();
          await sleep(1200);
          const dom = await cdp.eval(`(()=>{
            const hits=[...document.querySelectorAll('body *')].filter(e=>e.children.length===0&&/app\\.js|读代码|改代码|const a/.test(e.textContent)&&e.getBoundingClientRect().width>0);
            const chain=e=>{const a=[];for(let x=e;x&&x!==document.body&&a.length<6;x=x.parentElement)a.push((x.className&&typeof x.className==='string'?x.className.split(' ')[0]:x.tagName.toLowerCase()));return a.join(' < ');};
            const diffs=[...document.querySelectorAll('[class*="diff"]')].filter(e=>e.getBoundingClientRect().width>0).map(e=>({cls:e.className,text:e.innerText.replace(/\\s+/g,' ').slice(0,160)}));
            const todos=[...document.querySelectorAll('[class*="todo"]')].filter(e=>e.getBoundingClientRect().width>0).map(e=>({cls:e.className,text:e.innerText.replace(/\\s+/g,' ').slice(0,160)}));
            return {hits:hits.slice(0,20).map(e=>({text:e.textContent.slice(0,120),chain:chain(e)})),diffs:diffs.slice(0,12),todos:todos.slice(0,8)};
          })()`);
          const bodyText = await cdp.eval('document.body.innerText');
          // 改动文件标签「app.js +1 −1」与展开后的红绿行；待办进度只在本轮进行中显示（与结构化卡片同一口径），答完不再要求。
          const plusMinus = /app\.js\s*\+1\s*[−-]1/.test(bodyText) || dom.diffs.some(d => /\+1/.test(d.text) && /[−-]1/.test(d.text));
          const diffShown = plusMinus || dom.hits.some(h => /const a = [12]/.test(h.text) && /diff/.test(h.chain));
          const todoShown = dom.todos.length > 0 || dom.hits.some(h => /读代码|改代码/.test(h.text));
          const file = await shot(`1-改文件-卡片diff与待办-第${run}次-1440x900`);
          const diag = await cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(x=>x.id===window.__liteSid);
            const tog=[...document.querySelectorAll('summary, button, [role=button], span')].filter(e=>/^▸?\\s*工具 \\d+ 条/.test(e.textContent.trim())&&e.getBoundingClientRect().width>0).pop();
            if(tog)tog.click();
            await new Promise(r=>setTimeout(r,800));
            const del=[...document.querySelectorAll('summary')].filter(e=>/交付结果/.test(e.textContent)&&e.getBoundingClientRect().width>0).pop();if(del)del.click();
            await new Promise(r=>setTimeout(r,800));
            const rows=[...document.querySelectorAll('.tc-cluster-list, .tool-call-row, [class*="tool-row"], [class*="tc-"], .turn-delivery-body')].filter(e=>e.getBoundingClientRect().width>0).map(e=>({cls:String(e.className).slice(0,60),text:e.innerText.replace(/\\s+/g,' ').slice(0,200)}));
            return {channelPrimary:s?.channelPrimary??null,runtimeBackend:s?.runtimeBackend,toggled:!!tog,rows:rows.slice(0,12)};})()`);
          const fileX = await shot(`1-改文件-展开工具与交付结果-第${run}次-1440x900`);
          record('1-改文件', run, diffShown && plusMinus, { diffShown, plusMinus, todoShown, dom, diag, files: [file, fileX] });
        } catch (error) { record('1-改文件', run, false, { error: error.message, file: await shot(`1-改文件-失败-第${run}次`) }); await idleNow(); }
      }

      if (PHASES.includes('silent') || PHASES.includes('queue')) {
        try {
          const t0 = Date.now();
          await sendText(`请保持沉默 第${run}次`);
          if (PHASES.includes('queue')) {
            // 3) 忙时再发一句：排队序号，点「撤回」放回输入框
            await until(`!!document.querySelector('.floating-input-stop') && [...document.querySelectorAll('.floating-input-stop')].some(x=>x.getBoundingClientRect().width>0)`, 'busy', 20000).catch(() => null);
            await sleep(1500);
            const queuedText = `排队的一句话 第${run}次`;
            await sendText(queuedText);
            const seen = await until(`(()=>{const c=${CONTROLS};return c&&/排队中 · 第 1 条/.test(c.innerText)?c.innerText.replace(/\\s+/g,' ').trim():null;})()`, 'queued', 15000).catch(() => null);
            const inputAfterQueue = await inputText();
            const fileQ = await shot(`3-排队中第1条-第${run}次-1440x900`);
            let restored = null, fileR = null;
            if (seen) {
              // 2026-12-07 待发送细条：撤回在行尾的 ×（title「撤回到输入框（不发送）」）。
              await click('.codex-native-controls .acp-queued-prompt [data-queue-action="remove"]');
              restored = await until(`(()=>{const b=${visibleInput};return b&&b.innerText.includes(${JSON.stringify(queuedText)})?b.innerText.trim():null;})()`, 'restored', 15000).catch(() => null);
              fileR = await shot(`3-撤回后原文回到输入框-第${run}次-1440x900`);
            }
            const queueGone = !/排队中/.test(await controlsText());
            record('3-排队与撤回', run, !!seen && !!restored && queueGone, { controls: seen, inputAfterQueue, restored, queueGone, files: [fileQ, fileR] });
            // 清掉输入框里撤回的文字，免得后面 Esc 先清草稿
            await cdp.eval(`(()=>{const b=${visibleInput};b.textContent='';b.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
          }
          if (PHASES.includes('silent')) {
            const working = await until(`(()=>{const d=[...document.querySelectorAll('.composer-status-detail')].find(x=>x.getBoundingClientRect().width>0);return d&&/最近一步|秒没有新内容/.test(d.textContent)?d.textContent.trim():null;})()`, 'working', 40000).catch(() => null);
            const workingAt = Math.round((Date.now() - t0) / 1000);
            const fileW = await shot(`2a-沉默-正在工作-第${run}次-1440x900`);
            const stuck = await until(`(()=>{const c=${CONTROLS};return c&&/可能卡住/.test(c.innerText)?c.innerText.replace(/\\s+/g,' ').trim():null;})()`, 'stuck', 120000).catch(() => null);
            const stuckAt = Math.round((Date.now() - t0) / 1000);
            const buttons = await cdp.eval(`(()=>{const c=${CONTROLS};return c?[...c.querySelectorAll('.lite-watch-stuck button')].map(b=>b.textContent.trim()):[];})()`);
            const fileS = await shot(`2b-沉默-可能卡住-第${run}次-1440x900`);
            // Esc：先点进输入框，再按 Esc
            await click(INPUT);
            await sleep(200);
            const beforeEsc = await state();
            await key('Escape', 'Escape', 27);
            const afterEsc = await until(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(x=>x.id===window.__liteSid);const st=s?.nativeRuntime?.state;return st&&!['running','waiting'].includes(st)?st:null;})()`, 'stopped', 20000).catch(() => null);
            await sleep(1200);
            const cardTail = await cdp.eval(`document.body.innerText.split('\\n').filter(l=>/中断|停止|已停|aborted|interrupt/i.test(l)).slice(-6)`);
            const fileE = await shot(`2c-Esc停止后-第${run}次-1440x900`);
            record('2-沉默提示与Esc停止', run, !!working && !!stuck && buttons.includes('看后台') && buttons.includes('停止') && /interrupt|cancel|abort/i.test(String(afterEsc)),
              { working, workingAt, stuck, stuckAt, buttons, beforeEsc, afterEsc, cardTail, files: [fileW, fileS, fileE] });
          } else {
            await click(INPUT); await key('Escape', 'Escape', 27);
          }
          await idleNow();
          await sleep(1000);
        } catch (error) { record('2/3-沉默与排队', run, false, { error: error.message, file: await shot(`2-沉默-失败-第${run}次`) }); await idleNow(); }
      }

      if (PHASES.includes('subtask')) {
        try {
          await sendText(`请派子任务 第${run}次`);
          const seen = await until(`(()=>{const c=${CONTROLS};return c&&/子任务\\s*1 个进行中/.test(c.innerText)?c.innerText.replace(/\\s+/g,' ').trim():null;})()`, 'subtask', 15000).catch(() => null);
          const file = await shot(`4-子任务进行中-第${run}次-1440x900`);
          const ended = await until(`document.body.innerText.includes('子任务查完了')`, 'subtask reply', 40000).catch(() => false);
          const leaked = await cdp.eval(`document.body.innerText.includes('子任务的正文')`);
          const fileEnd = await shot(`4-子任务结束-第${run}次-1440x900`);
          record('4-子任务', run, !!seen && !!ended && !leaked, { controls: seen, ended: !!ended, childTextLeakedIntoMain: leaked, files: [file, fileEnd] });
          await idleNow();
        } catch (error) { record('4-子任务', run, false, { error: error.message, file: await shot(`4-子任务-失败-第${run}次`) }); await idleNow(); }
      }
    }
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
