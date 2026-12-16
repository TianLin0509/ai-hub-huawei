'use strict';
// 精简 / 标准再提速 · 启动中心真实界面验收（2026-12-13）：隔离数据目录 + 空 HOME + 隐藏窗口的真实 AI Hub，
// CodeAgent 用替身（同 e2e-codeagent-lite-parity-cdp.js：serve 走脚本会话假 serve，其他命令走号池替身）。
// 用户路径：打开启动中心（CodeAgent、卡片）：
//   1) 精简：「思考深度」一行可见且选中「低」；「外接工具」一行可见且选中「不加载」；
//   2) 点「标准」：思考深度变「高」、外接工具变「用到才加载」；
//   3) 点回「精简」，手动点思考深度「中」，再点「标准」：仍是「中」（手动选的不被任务档覆盖）；
//   4) 关掉重开启动中心，精简（低 / 不加载）建会话：会话记录 effort=low、codeagentTools=none；输入框下方思考档按钮可见、可点。
// 用法：node tests/e2e-codeagent-lean2-launch-cdp.js（截图与报告写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/codeagent-lean2）
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/codeagent-lean2');
const STAMP = '20261213-lean2-';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

function writeStandIn(root) {
  const dir = path.join(root, 'standin');
  fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json');
  fs.writeFileSync(providers, JSON.stringify({ providers: [{ id: 'w3', status: 'available',
    models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const js = path.join(dir, 'codeagent-standin-lean2.js');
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-lean2-'));
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  const work = path.join(root, 'work');
  for (const dir of [home, data, out, work, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'codeagent')]) fs.mkdirSync(dir, { recursive: true });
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
  const report = { startedAt: new Date().toISOString(), root, results: [], shots: [], notes: [] };
  let hub, cdp;
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) { try { last = await cdp.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(250); }
    throw new Error('Timed out: ' + label + ' (' + String(last).slice(0, 200) + ')');
  };
  async function clickAt(point) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async function click(selector) {
    const point = await cdp.eval(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(x=>x.getBoundingClientRect().width>0);if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;const hit=document.elementFromPoint(x,y);if(hit!==e&&!e.contains(hit))throw Error('Covered '+${JSON.stringify(selector)}+' by '+(hit&&(hit.id||hit.className||hit.tagName)));return {x,y};})()`);
    await clickAt(point);
  }
  async function shot(name) {
    await sleep(400);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, STAMP + name + '.png');
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.shots.push(file);
    return file;
  }
  const record = (item, ok, detail) => { report.results.push({ item, ok, ...detail }); console.log(`[${item}] ${ok ? '通过' : '不通过'} ${JSON.stringify(detail).slice(0, 400)}`); };
  // 读启动中心两行：可见与否、选中的按钮字。
  const rows = () => cdp.eval(`(()=>{
    const read = key => { const r = document.querySelector('[data-f1-row="' + key + '"]');
      if (!r || r.hidden || r.getBoundingClientRect().height === 0) return { visible: false };
      const on = [...r.querySelectorAll('[aria-checked="true"]')].map(b => b.textContent.trim());
      return { visible: true, checked: on[0] || '', buttons: [...r.querySelectorAll('button[role="radio"]')].map(b => b.textContent.trim()) }; };
    const tm = [...document.querySelectorAll('.tm-pick[aria-pressed="true"]')].map(b => b.dataset.mode)[0] || '';
    return { taskMode: tm, effort: read('effort'), tools: read('tools') };
  })()`);
  const pickMode = mode => click(`.tm-pick[data-mode="${mode}"]`);
  const pickSeg = async (rowKey, text) => {
    const point = await cdp.eval(`(()=>{const r=document.querySelector('[data-f1-row="${rowKey}"]');const b=r&&[...r.querySelectorAll('button[role="radio"]')].find(x=>x.textContent.trim()===${JSON.stringify(text)});if(!b)throw Error('Missing ${rowKey} '+${JSON.stringify(text)});const q=b.getBoundingClientRect();return {x:q.x+q.width/2,y:q.y+q.height/2};})()`);
    await clickAt(point);
  };
  async function openLauncher() {
    await cdp.eval('window.WorkspaceController?.openNewSessionModal?.({})');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 20000);
    await sleep(800);
    await until(`document.querySelector('.new-session-option[data-kind="codeagent"]')?.getAttribute('aria-pressed')==='true'
      && document.getElementById('new-session-run-mode')?.value === 'serve'`, 'CodeAgent 卡片');
    await sleep(800);
  }

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'codeagent-lean2', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Runtime.evaluate', { expression: "localStorage.setItem('hub.launch.f1.advOpen','1')" }); // 本用例要点高级区控件：先展开「高级设置」（12-16 精简后默认收起）
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController?.openNewSessionModal', 'renderer ready', 60000);
    await sleep(1500);
    await openLauncher();

    await pickMode('lean'); await sleep(500);
    let r = await rows();
    record('1-精简默认', r.taskMode === 'lean' && r.effort.visible && r.effort.checked === '低' && r.tools.visible && r.tools.checked === '不加载', { ...r, shot: await shot('1-精简默认-1440x900') });

    await pickMode('standard'); await sleep(500);
    r = await rows();
    record('2-标准默认', r.taskMode === 'standard' && r.effort.checked === '高' && r.tools.checked === '用到才加载', { ...r, shot: await shot('2-标准默认-1440x900') });

    await pickMode('lean'); await sleep(400);
    await pickSeg('effort', '中'); await sleep(400);
    await pickMode('standard'); await sleep(500);
    r = await rows();
    record('3-手动选的不被覆盖', r.effort.checked === '中', { ...r });

    // 4) 重开启动中心（手动选择清空），精简建会话。
    await cdp.eval('document.querySelector("#new-session-cancel, .session-create-close, [data-action=\\"close-new-session\\"]")?.click()');
    await sleep(800);
    await openLauncher();
    await pickMode('lean'); await sleep(500);
    r = await rows();
    await cdp.eval(`(()=>{const i=document.querySelector('#new-session-cwd, #new-session-menu input[name="cwd"], #new-session-menu .new-session-cwd input');if(i){i.value=${JSON.stringify(work)};i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new Event('change',{bubbles:true}));}return !!i;})()`);
    const before = await cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');return (Array.isArray(l)?l:l.sessions||[]).map(s=>s.id);})()`);
    await click('#new-session-submit');
    const sid = await until(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(s=>!${JSON.stringify(before)}.includes(s.id));return s?s.id:null;})()`, 'session created', 60000);
    await until(`!![...document.querySelectorAll('.floating-input-box')].find(x=>x.getBoundingClientRect().width>0)`, 'input box', 60000);
    await sleep(2500);
    const info = await cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(x=>x.id===${JSON.stringify(sid)});return s?{kind:s.kind,mode:s.codeagentRunMode,taskMode:s.taskMode,effort:s.effort,tools:s.codeagentTools,backend:s.runtimeBackend}:null;})()`);
    const chip = await until(`(()=>{const c=[...document.querySelectorAll('.composer-chip.composer-thinking')].find(x=>!x.hidden&&x.getBoundingClientRect().width>0);return c?{text:c.innerText.trim(),disabled:c.disabled,aria:c.getAttribute('aria-disabled')}:null;})()`, 'thinking chip', 20000).catch(() => null);
    record('4-精简建会话', !!info && info.taskMode === 'lean' && info.tools === 'none' && /low/i.test(String(info.effort || '')) && !!chip && !chip.disabled,
      { launcherRows: r, info, chip, shot: await shot('4-精简会话输入框-1440x900') });
    report.ok = report.results.every(x => x.ok);
  } catch (error) {
    report.ok = false; report.error = error.stack || error.message;
    console.error(error);
    try { await shot('error'); } catch { /* 截不到就算了 */ }
    try { report.errorDom = await cdp.eval('document.body.innerText.slice(0,2000)'); } catch { /* */ }
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch (e) { report.notes.push('gracefulQuit: ' + e.message); }
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, STAMP + 'e2e-report.json'), JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify({ ok: report.ok, results: report.results.map(x => `${x.item}:${x.ok ? 'ok' : 'FAIL'}`), error: report.error ? String(report.error).split('\n')[0] : undefined }));
  if (!report.ok) process.exitCode = 1;
}
main();
