'use strict';
// 启动中心「AI 网页」F3、「恢复会话」F4 终版端到端（2026-12-10）：全新数据目录、隔离 Hub、无头 CDP、替身 Claude CLI。
// 真实点击路径：
//   AI 网页：8 家 + 登录状态、打开方式三选一（停靠只对 ChatGPT/Gemini）、真的打开一个网站（DeepSeek，国内直连）、
//            已开 N、网页圆桌勾选 / 至少 2 家 / 记住上次、真的建一个网页圆桌；
//   恢复会话：读取 → 列表、每页 6 条翻页、搜索高亮、按文件夹筛、恢复一条（替身 Claude）、再进来显示「Hub 已有」并直接跳过去、
//            命令行选择器入口、去掉英文术语；
//   两页 1440×900 亮暗都不滚动；英文界面没有漏翻的中文；页面没打开时不读历史。
// 第二轮审查补的场景（2026-12-10 r2）：
//   网页：没有会话时选二分屏 → 就地说明、启动中心不关、不白建网页；Enter 停在页签上触发主按钮；Ctrl+Shift+N 没记录时有提示、
//        设置窗开着时不穿透；
//   恢复：同一会话两个桶里各一份只出一行、DeepSeek 目录不进 Claude 列表、键盘 ↓ 逐条往下走、「重新扫描」读到新写的记录、
//        工作目录含中文和空格时接着聊恢复成功且目录对、页签上按 Enter 直接跳到 Hub 已有会话、单条失败满页时底部按钮不被裁。
// 产物：HUB_E2E_ARTIFACT_DIR（默认 artifacts/launch-f34-gui/）：截图 + report.json；SHOTS_DIR 另存四张验收图。
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/launch-f34-gui');
const shotsDir = process.env.SHOTS_DIR || '';
const SKIP_NETWORK = process.env.F34_SKIP_NETWORK === '1';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

function writeTranscript(dir, sessionId, { cwd, prompt, model = 'claude-opus-5-5', turns = 2, mtime }) {
  fs.mkdirSync(dir, { recursive: true });
  const lines = [];
  for (let i = 0; i < turns; i++) {
    lines.push(JSON.stringify({ type: 'user', cwd, sessionId, message: { role: 'user', content: i === 0 ? prompt : `第 ${i + 1} 轮` } }));
    lines.push(JSON.stringify({ type: 'assistant', cwd, sessionId, message: { role: 'assistant', model, content: [{ type: 'text', text: '好的' }] } }));
  }
  const file = path.join(dir, sessionId + '.jsonl');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  if (mtime) fs.utimesSync(file, mtime / 1000, mtime / 1000);
  return file;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub launch f34 '));
  const home = path.join(root, 'home dir');
  const data = path.join(root, 'data');
  const fakeBin = path.join(home, 'fake-bin');
  for (const dir of [home, data, out, fakeBin, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
  for (const kind of ['claude', 'codex']) {
    fs.copyFileSync(path.resolve(`tests/fixtures/fake-${kind}.ps1`), path.join(fakeBin, `fake-${kind}.ps1`));
    fs.writeFileSync(path.join(fakeBin, `${kind}.cmd`), `@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-${kind}.ps1" %*\r\n`);
  }
  // 历史记录：Claude 14 条，分在两个文件夹；第 1 条是要搜的；CodeAgent 2 条。
  // 工作目录同时含中文和空格（审查要求：接着聊要在这种目录下恢复成功）。
  const workA = path.join(root, 'work 目录', '20261207 六小区 对齐');
  const workB = path.join(root, 'work', '20261209-hubh-ui');
  for (const dir of [workA, workB]) fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const claudeProjects = path.join(home, '.claude', 'projects');
  writeTranscript(path.join(claudeProjects, 'proj-a'), '11111111-1111-4111-8111-111111111111', { cwd: workA, prompt: '排查六小区对齐第 42 拍 SRS 功率门限差异', turns: 3, mtime: now - 5 * 60e3 });
  for (let i = 2; i <= 14; i++) {
    const id = `${String(i).padStart(8, '0')}-2222-4222-8222-222222222222`;
    writeTranscript(path.join(claudeProjects, i % 2 ? 'proj-a' : 'proj-b'), id, { cwd: i % 2 ? workA : workB, prompt: `启动中心第 ${i} 号任务：整理界面细节`, mtime: now - i * 3600e3 });
  }
  // 同一会话在另一个项目桶里留了一份旧副本（续接同步会这样），列表里只应出一行。
  writeTranscript(path.join(claudeProjects, 'proj-copy'), '11111111-1111-4111-8111-111111111111', { cwd: workA, prompt: '排查六小区对齐第 42 拍 SRS 功率门限差异', turns: 2, mtime: now - 50 * 60e3 });
  // DeepSeek 目录的记录：不进 Claude 列表（用 Claude 恢复会开错账号）。
  writeTranscript(path.join(home, '.claude-deepseek', 'projects', 'proj-ds'), '44444444-4444-4444-8444-444444444444', { cwd: workB, prompt: 'DeepSeek 的会话', mtime: now - 60e3 });
  const cacProjects = path.join(home, '.cac', 'projects', 'proj-c');
  writeTranscript(cacProjects, '33333333-3333-4333-8333-333333333333', { cwd: workB, prompt: 'CodeAgent 核对默认枚举值', model: 'GLM-5.2-WX', mtime: now - 30 * 60e3 });

  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    [pathKey]: [fakeBin, system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const report = { checks: [], root, network: !SKIP_NETWORK };
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 400) }); if (!ok) console.error('FAIL', name, detail); };
  let hub, cdp;
  const ev = expression => cdp.eval(expression);
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { try { if (await ev(expression)) return true; } catch {} await sleep(200); }
    throw new Error('Timeout: ' + label);
  };
  async function point(selector) {
    return ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  }
  async function click(selector) {
    const p = await point(selector);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...p });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...p });
  }
  async function typeText(text) { await cdp.send('Input.insertText', { text }); }
  async function key(keyName, code, vk, modifiers = 0) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: keyName, code, windowsVirtualKeyCode: vk, modifiers });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code, windowsVirtualKeyCode: vk, modifiers });
  }
  const ctrlShiftN = () => key('N', 'KeyN', 78, 2 | 8);
  const webCount = () => ev(`(async()=>{const r=await require('electron').ipcRenderer.invoke('web-sessions:list');return (r&&r.items||[]).length})()`);
  // 底部按钮是否完整露在右栏可视区里（没有被裁掉）
  const inView = (rootId, selector) => ev(`(()=>{const r=document.querySelector('#${rootId} .lc-f34-right');const e=document.querySelector('#${rootId} ${selector}');if(!r||!e)return false;const a=r.getBoundingClientRect(),b=e.getBoundingClientRect();return b.height>0&&b.top>=a.top-1&&b.bottom<=a.bottom+1})()`);
  async function shot(name, copyAs) {
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const buf = Buffer.from(image.data, 'base64');
    fs.writeFileSync(path.join(out, name + '.png'), buf);
    if (copyAs && shotsDir) { fs.mkdirSync(shotsDir, { recursive: true }); fs.writeFileSync(path.join(shotsDir, copyAs), buf); }
  }
  const noScroll = rootId => `(()=>{const m=document.getElementById('new-session-menu');const r=document.querySelector('#${rootId} .lc-f34-right');const l=document.querySelector('#${rootId} .lc-f34-list');
    const ok=x=>!x||x.scrollHeight<=x.clientHeight+1;return ok(m)&&ok(r)&&ok(l)&&m.getBoundingClientRect().bottom<=900})()`;
  const sessionCount = () => ev(`(async()=>{const s=await require('electron').ipcRenderer.invoke('get-sessions');return Array.isArray(s)?s.length:-1})()`);
  const errs = () => ev('JSON.stringify(window.__f34Errors||[])');

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'launch-f34', extraEnv: env });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.LaunchCenter && !!window.LaunchF1 && !!window.LaunchF3Web && !!window.LaunchF4Resume', 'F1/F3/F4 mounted', 60000);
    await ev(`document.querySelectorAll('dialog[open]').forEach(d=>{try{d.close()}catch{}});1`);

    const theme0 = await ev(`document.documentElement.dataset.theme||''`);
    const setTheme = t => ev(`(()=>{const v=${JSON.stringify(t)};if(v)document.documentElement.dataset.theme=v;else delete document.documentElement.dataset.theme;return 1})()`);
    // 0. 零开销：启动后、没切到恢复页之前不读历史。
    check('恢复页没打开时不读历史', (await ev('window.LaunchF4Resume.state().load')) === 'idle');

    // ===== AI 网页 =====
    await ev(`window.LaunchCenter.open('web');1`);
    await until(`document.getElementById('new-session-menu').style.display==='flex' && !!document.querySelector('#lc-f3-web .lc-f34-row')`, 'web page open');
    await sleep(500);
    check('网页页：8 家网站', (await ev(`document.querySelectorAll('#lc-f3-web [data-f3-site]').length`)) === 8);
    check('网页页：新用户都是「没登过」', (await ev(`[...document.querySelectorAll('#lc-f3-web .lc-f34-login')].every(e=>e.dataset.login==='none')`)));
    check('网页页：旧页面已收起', await ev(`document.querySelector('#launch-center-web-panel > .launch-center-panel-body').hidden`));
    check('网页页：1440×900 不滚动（浅色）', await ev(noScroll('lc-f3-web')));
    await click('#lc-f3-web [data-f3-site="chatgpt"]');
    await sleep(200);
    const dockState = await ev(`(()=>{const b=document.querySelector('#lc-f3-web [data-f3-mode="dock"]');return {disabled:b.disabled,avail:!!(window.LaunchF3Web&&document.querySelector('#lc-f3-web'))}})()`);
    report.dockOnChatgpt = dockState;
    await click('#lc-f3-web [data-f3-site="deepseek"]');
    await sleep(200);
    check('网页页：DeepSeek 不能用 Chrome/Edge 停靠', await ev(`document.querySelector('#lc-f3-web [data-f3-mode="dock"]').disabled`));
    await click('#lc-f3-web [data-f3-mode="split"]');
    check('网页页：切到二分屏', (await ev('window.LaunchF3Web.state().mode')) === 'split');
    // r2 P1-1：还没有任何会话时选二分屏 → 就地说明原因、启动中心不关、不白建网页。焦点放在「AI 网页」页签上按 Enter（r2 P1-5）。
    const webBefore = await webCount();
    await ev(`document.getElementById('launch-intent-web').focus();1`);
    await key('Enter', 'Enter', 13);
    await until(`!!(window.LaunchF3Web.state().error)`, 'split blocked error', 15000);
    const splitErr = await ev(`document.querySelector('#lc-f3-web .lc-f34-error')?.textContent||''`);
    check('二分屏没会话：就地说明（页签上按 Enter 触发）', /二分屏要左边有一个打开着的会话/.test(splitErr), splitErr);
    check('二分屏没会话：启动中心不关', await ev(`document.getElementById('new-session-menu').style.display!=='none' && window.LaunchCenter.getActiveIntent()==='web'`));
    check('二分屏没会话：不白建网页', (await webCount()) === webBefore);
    check('二分屏没会话：不记「登录过」和「上次」', await ev(`window.LaunchF3Web.state().used.length===0 && !localStorage.getItem('hub.launch.web.last')`));
    await shot('01a-网页-二分屏没会话');
    // r2 P2-1：没有上次记录时按 Ctrl+Shift+N 给提示，不静默
    await ctrlShiftN();
    await sleep(300);
    check('Ctrl+Shift+N 没记录：有提示', /还没有上次打开的记录/.test(await ev(`document.querySelector('#lc-f3-web [data-f3-flash]')?.textContent||''`)));
    // r2 P1-5：设置窗（非 dialog 模态层）开着时 Ctrl+Shift+N 不穿透到本页
    await ev(`window.LaunchF3Web.state();document.getElementById('config-modal').classList.remove('hidden');1`);
    await sleep(3200);
    await ctrlShiftN();
    await sleep(300);
    check('设置窗开着时 Ctrl+Shift+N 不穿透', !(await ev(`!!document.querySelector('#lc-f3-web [data-f3-flash]')`)));
    await ev(`document.getElementById('config-modal').classList.add('hidden');1`);
    await click('#lc-f3-web [data-f3-mode="embed"]');
    check('网页页：切回在 Hub 里打开', (await ev('window.LaunchF3Web.state().mode')) === 'embed');
    // 圆桌：取消到只剩 1 家，按钮不可点、提示至少 2 家；再勾回来
    const picked = await ev('window.LaunchF3Web.state().picked');
    check('网页圆桌默认勾 DeepSeek、ChatGPT、Kimi', JSON.stringify([...picked].sort()) === JSON.stringify(['chatgpt', 'deepseek', 'kimi']), JSON.stringify(picked));
    await click('#lc-f3-web [data-f3-rt="chatgpt"]');
    await click('#lc-f3-web [data-f3-rt="kimi"]');
    await sleep(200);
    check('网页圆桌只剩 1 家时不能建', await ev(`document.querySelector('#lc-f3-web [data-f3-act="rt"]').disabled && document.querySelector('#lc-f3-web .lc-f34-rt-msg').textContent.includes('至少选 2 家')`));
    await click('#lc-f3-web [data-f3-rt="kimi"]');
    await sleep(200);
    check('网页圆桌记住勾选', (await ev(`JSON.parse(localStorage.getItem('hub.launch.web.rt')).sites.join()`)) === 'deepseek,kimi');
    await shot('01-网页-浅色-新用户');
    await setTheme('dark');
    await sleep(300);
    check('网页页：1440×900 不滚动（深色）', await ev(noScroll('lc-f3-web')));
    await shot('02-网页-深色-新用户');
    await setTheme(theme0);

    if (!SKIP_NETWORK) {
      // 真的打开 DeepSeek：点主按钮立刻变「正在打开」，成功后启动中心关闭、主区出现网页面板。
      await click('#lc-f3-web [data-f3-site="deepseek"]');
      await sleep(150);
      await click('#lc-f3-web [data-f3-act="open"]');
      const sawBusy = await ev(`window.LaunchF3Web.state().busy==='open' || document.getElementById('new-session-menu').style.display==='none'`);
      check('网页：点打开立刻有反应', sawBusy);
      await until(`document.getElementById('new-session-menu').style.display==='none'`, 'center closed after open', 30000);
      await until(`!!document.getElementById('web-session-panel') && !document.getElementById('web-session-panel').hidden`, 'web panel shown', 30000);
      check('网页：DeepSeek 已在 Hub 里打开', (await ev(`document.querySelector('#web-session-panel .ws-who')?.textContent||''`)).includes('DeepSeek'));
      await sleep(2500);
      await shot('03-网页-打开DeepSeek后');
      await ev(`window.LaunchCenter.open('web');1`);
      await until(`!!document.querySelector('#lc-f3-web [data-f3-site="deepseek"] .lc-f34-tag')`, 'opened tag', 15000);
      check('网页：左栏 DeepSeek 显示「已开 1」', (await ev(`document.querySelector('#lc-f3-web [data-f3-site="deepseek"] .lc-f34-tag').textContent`)).includes('1'));
      check('网页：DeepSeek 变「登录过」', (await ev(`document.querySelector('#lc-f3-web [data-f3-site="deepseek"] .lc-f34-login').dataset.login`)) !== 'none');
      check('网页：快速条出现（按上次方式打开）', await ev(`!document.querySelector('#lc-f3-web .lc-f1-quick').hidden`));
      // 建网页圆桌（DeepSeek + Kimi）
      await click('#lc-f3-web [data-f3-act="rt"]');
      await until(`document.getElementById('new-session-menu').style.display==='none'`, 'center closed after roundtable', 40000);
      const tables = await ev(`(async()=>{const r=await require('electron').ipcRenderer.invoke('web-roundtable:list');return (r&&r.tables||[]).length})()`);
      check('网页圆桌已建好', tables >= 1, `tables=${tables}`);
      await sleep(2500);
      await shot('04-网页-圆桌建好后');
      report.f3State = await ev('window.LaunchF3Web.state()');
      // 验收图：打开过网站、建过圆桌之后的网页页（亮、暗各一张）。
      await ev(`window.LaunchCenter.open('web');1`);
      await sleep(800);
      await ev(`window.LaunchF3Web.select('chatgpt');1`);
      await sleep(300);
      check('网页页（有数据）1440×900 不滚动', await ev(noScroll('lc-f3-web')));
      await shot('04b-网页-浅色-有数据', '20261210-launchtabs-AI网页-亮-m1.png');
      await setTheme('dark');
      await sleep(300);
      await shot('04c-网页-深色-有数据', '20261210-launchtabs-AI网页-暗-m1.png');
      await setTheme(theme0);
      await ev(`window.LaunchCenter.close();1`);
      await sleep(300);
    }

    // ===== 恢复会话 =====
    await ev(`window.LaunchCenter.open('resume');1`);
    await until(`window.LaunchF4Resume.state().load==='done'`, 'resume loaded', 40000);
    await sleep(300);
    const st = await ev('window.LaunchF4Resume.state()');
    report.f4State = st;
    check('恢复页：读到 Claude 与 CodeAgent 共 15 条（副本去重、DeepSeek 不算）', st.count === 15, `count=${st.count}`);
    check('恢复页：没有重复的会话', new Set(st.keys).size === st.keys.length);
    // 键盘 ↓：从第 1 条往下按 3 次，选中项逐条下移（r2 P1-3：重复行会让它原地打转）
    await ev(`document.querySelector('#lc-f4-resume [data-f4-item]').focus();1`);
    const sel0 = await ev('window.LaunchF4Resume.state().selected');
    const seen = [sel0];
    for (let i = 0; i < 3; i++) { await key('ArrowDown', 'ArrowDown', 40); await sleep(120); seen.push(await ev('window.LaunchF4Resume.state().selected')); }
    check('恢复页：键盘 ↓ 逐条往下', new Set(seen).size === 4 && seen[3] === st.keys[3], JSON.stringify(seen));
    // 「重新扫描」真的重读：新写一条，点重新扫描后出现
    writeTranscript(path.join(claudeProjects, 'proj-b'), '55555555-5555-4555-8555-555555555555', { cwd: workB, prompt: '重新扫描才看得到的新会话', mtime: now - 1000 });
    await click('#lc-f4-resume [data-f4-act="rescan"]');
    await until(`window.LaunchF4Resume.state().load==='done' && window.LaunchF4Resume.state().count===16`, 'rescan reads new file', 30000);
    check('恢复页：重新扫描读到新写的记录', (await ev('window.LaunchF4Resume.state().count')) === 16);
    fs.rmSync(path.join(claudeProjects, 'proj-b', '55555555-5555-4555-8555-555555555555.jsonl'), { force: true });
    await click('#lc-f4-resume [data-f4-act="rescan"]');
    await until(`window.LaunchF4Resume.state().load==='done' && window.LaunchF4Resume.state().count===15`, 'rescan back to 15', 30000);
    await ev(`window.LaunchF4Resume.paint();1`);
    await sleep(200);
    check('恢复页：每页 6 条', (await ev(`document.querySelectorAll('#lc-f4-resume [data-f4-item]').length`)) === 6);
    check('恢复页：不出现 PTY picker 等英文术语', await ev(`!/PTY|picker|rollout/i.test(document.getElementById('launch-center-resume-panel').innerText)`));
    check('恢复页：Codex 等保留「在命令行选择器里选」入口', await ev(`!!document.querySelector('#lc-f4-resume [data-f4-cli="codex-resume"]')`));
    check('恢复页：1440×900 不滚动（浅色）', await ev(noScroll('lc-f4-resume')));
    await shot('05-恢复-浅色', '20261210-launchtabs-恢复会话-亮-m1.png');
    await click('#lc-f4-resume [data-f4-page="3"]');
    await sleep(200);
    check('恢复页：翻到第 3 页剩 3 条', (await ev(`document.querySelectorAll('#lc-f4-resume [data-f4-item]').length`)) === 3);
    await shot('05b-恢复-第3页');
    await setTheme('dark');
    await sleep(300);
    check('恢复页：1440×900 不滚动（深色）', await ev(noScroll('lc-f4-resume')));
    await click('#lc-f4-resume [data-f4-page="1"]');
    await sleep(200);
    await shot('06-恢复-深色', '20261210-launchtabs-恢复会话-暗-m1.png');
    await setTheme(theme0);
    // 搜索（命中高亮）与按文件夹筛
    await click('#lc-f4-resume [data-f4-search]');
    await typeText('srs');
    await sleep(300);
    check('恢复页：搜 srs 只剩 1 条且高亮', await ev(`document.querySelectorAll('#lc-f4-resume [data-f4-item]').length===1 && !!document.querySelector('#lc-f4-resume [data-f4-item] mark')`));
    await ev(`window.LaunchF4Resume.setQuery('');1`);
    await ev(`(()=>{const s=document.querySelector('#lc-f4-resume [data-f4-folder]');s.value=${JSON.stringify(workB)};s.dispatchEvent(new Event('change',{bubbles:true}));return 1})()`);
    await sleep(200);
    check('恢复页：按文件夹筛（workB 8 条）', /共 8 条/.test(await ev(`document.querySelector('#lc-f4-resume .lc-f34-pager').textContent`)), await ev(`document.querySelector('#lc-f4-resume .lc-f34-pager')?.textContent`));
    await ev(`(()=>{const s=document.querySelector('#lc-f4-resume [data-f4-folder]');s.value='';s.dispatchEvent(new Event('change',{bubbles:true}));return 1})()`);
    // 恢复一条：搜到那一条，点主按钮
    await ev(`window.LaunchF4Resume.setQuery('SRS');1`);
    await sleep(200);
    const before = await sessionCount();
    await click('#lc-f4-resume [data-f4-act="resume"]');
    check('恢复：点了立刻有反应', await ev(`window.LaunchF4Resume.state().busy==='resume' || document.getElementById('new-session-menu').style.display==='none'`));
    await until(`document.getElementById('new-session-menu').style.display==='none'`, 'center closed after resume', 40000);
    await sleep(2500);
    const after = await sessionCount();
    check('恢复：建出一个 Claude 恢复会话', after === before + 1, `${before} -> ${after}`);
    const resumedCwd = await ev(`(async()=>{const s=await require('electron').ipcRenderer.invoke('get-sessions');const r=(s||[]).find(x=>x.kind==='claude-resume'||x.resumeCCSessionId==='11111111-1111-4111-8111-111111111111');return r?(r.cwd||''):''})()`);
    check('恢复：工作目录含中文和空格，会话开在原目录', String(resumedCwd).toLowerCase() === workA.toLowerCase(), `${resumedCwd} vs ${workA}`);
    await shot('07-恢复后');
    // 再进来：这条显示「Hub 已有」，点它直接跳过去、不再新建
    await ev(`window.LaunchCenter.open('resume');1`);
    await until(`window.LaunchF4Resume.state().load==='done'`, 'resume reloaded', 40000);
    await ev(`window.LaunchF4Resume.setQuery('SRS');1`);
    await sleep(300);
    const hubTag = await ev(`!!document.querySelector('#lc-f4-resume [data-f4-item] .lc-f34-hub')`);
    check('恢复：再进来显示「Hub 已有」', hubTag);
    if (hubTag) {
      check('恢复：主按钮变「直接跳到这个会话」', (await ev(`document.querySelector('#lc-f4-resume [data-f4-act="resume"]').textContent`)).includes('直接跳到'));
      // r2 P1-5：焦点停在「恢复会话」页签上按 Enter，就是右侧主按钮
      await ev(`document.getElementById('launch-intent-resume').focus();1`);
      await key('Enter', 'Enter', 13);
      await until(`document.getElementById('new-session-menu').style.display==='none'`, 'center closed after jump', 20000);
      await sleep(800);
      check('恢复：跳过去不新建（页签上 Enter 触发）', (await sessionCount()) === after);
      check('恢复：跳过去后列表仍不重复', await (async () => { await ev(`window.LaunchCenter.open('resume');1`); await sleep(500); const s2 = await ev('window.LaunchF4Resume.state()'); await ev(`window.LaunchCenter.close();1`); return new Set(s2.keys).size === s2.keys.length && s2.count === 15; })());
    }
    // 读取失败与单条失败的就地提示：用 CodeAgent 那条（本机没装 CodeAgent，建不起来时应就地报错）
    await ev(`window.LaunchCenter.open('resume');1`);
    await until(`window.LaunchF4Resume.state().load==='done'`, 'resume reloaded 2', 40000);
    await ev(`window.LaunchF4Resume.setQuery('核对默认枚举值');1`);
    await sleep(200);
    await click('#lc-f4-resume [data-f4-act="resume"]');
    await sleep(6000);
    const rowErr = await ev('window.LaunchF4Resume.state()');
    report.codeagentResume = { rowError: rowErr.rowError, centerOpen: await ev(`document.getElementById('new-session-menu').style.display`) };
    if (Object.keys(rowErr.rowError).length) {
      check('单条失败：就地报原因，主按钮变「重试恢复」', (await ev(`document.querySelector('#lc-f4-resume [data-f4-act="resume"]').textContent`)).includes('重试恢复'));
      await shot('08-恢复-单条失败');
      // r2 P1-4：清掉搜索回到满页，这条（第 1 页）的失败红条在，主按钮、打开文件夹、命令行入口都完整可见
      await ev(`window.LaunchF4Resume.setQuery('');1`);
      await sleep(300);
      report.fullPageWithError = await ev('window.LaunchF4Resume.state()');
      check('单条失败满页：一页少显示一条', (await ev(`document.querySelectorAll('#lc-f4-resume [data-f4-item]').length`)) === 5);
      check('单条失败满页：「重试恢复」完整可见', await inView('lc-f4-resume', '[data-f4-act="resume"]'));
      check('单条失败满页：「打开文件夹」完整可见', await inView('lc-f4-resume', '[data-f4-act="folder"]'));
      check('单条失败满页：命令行入口完整可见', await inView('lc-f4-resume', '.lc-f34-cliline'));
      check('单条失败满页：1440×900 不滚动', await ev(noScroll('lc-f4-resume')));
      await shot('08b-恢复-单条失败-满页', '20261210-launchtabs-恢复会话-单条失败-m1.png');
    }

    check('中文阶段无脚本错误', (await errs()) === '[]', await errs());

    // ===== 英文界面：设置里选 English（config.json 的 ui.language），重开隔离 Hub =====
    await cdp.close().catch(() => {}); cdp = null;
    report.teardownZh = await gracefulQuit(hub).catch(e => String(e)); hub = null;
    const cfgFile = path.join(data, 'config.json');
    let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch {}
    cfg.ui = { ...(cfg.ui || {}), language: 'en' };
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'launch-f34-en', extraEnv: env });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.LaunchF3Web && !!window.LaunchF4Resume', 'F3/F4 mounted (en)', 60000);
    await ev(`document.querySelectorAll('dialog[open]').forEach(d=>{try{d.close()}catch{}});1`);
    report.lang = await ev('document.documentElement.lang');
    await ev(`window.LaunchCenter.open('web');1`);
    await sleep(1200);
    const cjkOf = id => ev(`(()=>{const c=document.getElementById('${id}').cloneNode(true);c.querySelectorAll('[data-i18n-skip],select').forEach(n=>n.remove());return (c.textContent.replace(/\\s+/g, ' ').match(/[\u3400-\u9fff][^ ]{0,24}/g)||[]).filter(s=>!/^(千问|豆包|智谱清言)/.test(s)).slice(0,12)})()`);
    report.cjkWeb = await cjkOf('lc-f3-web');
    check('英文：网页页没有漏翻', report.cjkWeb.length === 0, JSON.stringify(report.cjkWeb));
    check('英文：网页页 1440×900 不滚动', await ev(noScroll('lc-f3-web')));
    await shot('09-网页-英文');
    await ev(`window.LaunchCenter.selectIntent('resume');1`);
    await until(`window.LaunchF4Resume.state().load==='done'`, 'resume loaded (en)', 40000);
    await sleep(800);
    report.cjkResume = await cjkOf('lc-f4-resume');
    check('英文：恢复页没有漏翻（会话标题、路径除外）', report.cjkResume.length === 0, JSON.stringify(report.cjkResume));
    check('英文：恢复页 1440×900 不滚动', await ev(noScroll('lc-f4-resume')));
    await shot('10-恢复-英文');
    check('全程无脚本错误', (await errs()) === '[]', await errs());
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    if (hub) { report.teardown = await gracefulQuit(hub).catch(e => String(e)); try { fs.writeFileSync(path.join(out, 'hub.log'), hub.log().join('\n')); } catch {} }
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  }
  const failed = report.checks.filter(c => !c.ok);
  console.log(`launch-f34 e2e: ${report.checks.length - failed.length}/${report.checks.length} passed; artifacts ${out}`);
  if (failed.length) { console.log(JSON.stringify(failed, null, 2)); process.exitCode = 1; }
  assert.ok(true);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
