'use strict';
// 「/」技能菜单顶部提示不露路径（2026-12-12，323 真机发现）：隔离数据目录 + 空 HOME + 隐藏窗口的真实 AI Hub，CodeAgent 用替身
// （同 e2e-codeagent-lite-slash-cdp.js）。在项目 .cac/skills 里放一个缺元数据的技能和一个名字带空格的技能，
// 新建 CodeAgent 会话 → 输入框打「/」→ 菜单顶部提示只写技能名，不出现路径分隔符、用户目录、SKILL.md；截图。
// 用法：node tests/e2e-20261212-skill-warning-no-path-cdp.js [产物目录]；SKW_LANG=en 跑英文界面。
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.argv[2] || process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/skill-warning-no-path');
const LANG = process.env.SKW_LANG === 'en' ? 'en' : 'zh';
const RUNS = Math.max(1, Number(process.env.LITE_E2E_RUNS) || 1);
const PHASES = String(process.env.LITE_E2E_PHASES || 'edit,silent,queue,subtask').split(',').map(s => s.trim()).filter(Boolean);
const STAMP = '20261212-skill-warning-' + LANG + '-';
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

  for (const [name, body] of [['broken-skill', '# no front matter here\n'], ['bad-name', '---\nname: has space\ndescription: x\n---\nbody\n'],
    ['good-skill', '---\nname: good-skill\ndescription: A normal skill\n---\nbody\n'],
    // 超过 2 MB 的技能：以前会让整个菜单报错打空，现在只记一行
    ['big-skill', '---\nname: big-skill\ndescription: x\n---\n' + 'x'.repeat(2 * 1024 * 1024 + 10)]]) {
    const dir = path.join(work, '.cac', 'skills', name); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'SKILL.md'), body);
  }
  if (LANG === 'en') fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ ui: { language: 'en' } }, null, 2));
  report.ok = true;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'skill-warning-' + LANG, extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController?.openNewSessionModal', 'renderer ready', 60000);
    await sleep(1500);
    const sid = await createLiteSession();
    const cwd = await cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(x=>x.id===${JSON.stringify(sid)});return s&&s.cwd;})()`);
    report.cwd = cwd;
    if (cwd && path.resolve(cwd) !== path.resolve(work)) for (const name of ['broken-skill', 'bad-name', 'good-skill', 'big-skill']) {
      const dir = path.join(cwd, '.cac', 'skills', name); fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(path.join(work, '.cac', 'skills', name, 'SKILL.md'), path.join(dir, 'SKILL.md'));
    }
    await type('/');
    const note = await until(`(()=>{const n=[...document.querySelectorAll('.fi-skill-picker .fi-skill-note')].find(x=>x.getBoundingClientRect().width>0);const t=n&&n.innerText.trim();return t&&!/正在读取|Loading/.test(t)?t:null;})()`, 'skill note', 30000);
    const picker = await cdp.eval(`(()=>{const p=[...document.querySelectorAll('.fi-skill-picker')].find(x=>x.getBoundingClientRect().width>0);return p?p.innerText:'';})()`);
    report.note = note; report.picker = picker.slice(0, 1500);
    const file = await shot('slash-menu-1440x900');
    const checks = {
      noSeparator: !/[\\/]/.test(note), noUserDir: !note.includes(root) && !note.includes(home) && !/Users|SKILL\.md/i.test(note),
      namesShown: note.includes('broken-skill') && note.includes('bad-name') && note.includes('big-skill'),
      language: LANG === 'en' ? !/[一-鿿]/.test(note) && /missing skill metadata/.test(note) : /缺少技能元数据/.test(note),
      goodSkillListed: /good-skill/.test(picker),
    };
    const ok = Object.values(checks).every(Boolean);
    record('slash 菜单提示不露路径-' + LANG, 1, ok, { note, checks, file });
    if (!ok) report.ok = false;
  } catch (error) {
    report.ok = false; report.error = error.stack || error.message;
    console.error(error);
    try { await shot('error'); } catch { /* 截不到就算了 */ }
    try { report.errorDom = await cdp.eval('document.body.innerText.slice(0,3000)'); } catch { /* */ }
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch (e) { report.notes.push('gracefulQuit: ' + e.message); }
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, STAMP + 'e2e-report.json'), JSON.stringify(report, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 日志占用时留给系统清 */ }
  }
  console.log(JSON.stringify({ ok: report.ok, results: report.results.map(r => `${r.item}:${r.ok ? 'ok' : 'FAIL'}`), error: report.error ? String(report.error).split('\n')[0] : undefined }));
  if (!report.ok) process.exitCode = 1;
}
main();
