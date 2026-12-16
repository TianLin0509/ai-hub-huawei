'use strict';
// Ctrl+Shift+N「按上次配置快速启动」没反应的行为级回归（2026-12-16）。隔离 Hub（后台窗口）+ CodeAgent 替身，不连模型。
// 真实用户路径：
//   1) 启动中心选 CodeAgent、运行方式点「卡片模式」、点「创建」→ 建出一个卡片会话（最近配置 last.runMode = serve）；
//   2) 再开启动中心，选 CodeAgent，运行方式点「终端模式（PTY）」（立即存盘），不建会话，点 × 关掉启动中心；
//   3) 按 Ctrl+Shift+N。
// 判据：30 秒内「创建」确实执行 —— F1 建成计数（launch-center:created 事件）+1 且主进程会话数 +1。
// 旧代码：快速启动把运行方式套回「卡片」时异步存盘，存盘期间「创建」按钮禁用，紧接着的 .click() 落在禁用按钮上被浏览器丢掉，毫无反应。
// 用法：node tests/e2e-20261216-quickstart-runmode-cdp.js（截图与报告写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/quickstart-runmode）
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const OUT = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(REPO, 'artifacts', 'quickstart-runmode'));
const STAMP = '20261216-qs-runmode-';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

// 替身入口（同 tests/e2e-codeagent-lite-parity-cdp.js）：serve 交给假 serve，其余（--version、终端会话）交给号池替身。
function writeStandIn(root) {
  const dir = path.join(root, 'standin');
  fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json');
  fs.writeFileSync(providers, JSON.stringify({ providers: [{ id: 'w3', status: 'available',
    models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const js = path.join(dir, 'codeagent-standin-qs.js');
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
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-qs-runmode-'));
  const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal');
  for (const dir of [DATA, WORK, PERSONAL, OUT]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  fs.writeFileSync(path.join(PERSONAL, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'fixture', expiresAt: Date.now() + 72 * 3600e3 } }));
  fs.writeFileSync(path.join(PERSONAL, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  const report = { startedAt: new Date().toISOString(), root: ROOT, checks: [], shots: [] };
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' ' + detail : ''}`); assert.ok(ok, `${name} ${detail}`); };
  let hub, c;
  const ev = expression => c.eval(expression);
  const until = async (expression, label, timeout = 40000) => {
    const end = Date.now() + timeout; let last;
    while (Date.now() < end) { try { last = await ev(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(150); }
    throw new Error(`Timeout ${label}: ${JSON.stringify(last)}`);
  };
  async function click(selector) {
    const xy = await until(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(x=>x.getBoundingClientRect().width>0);if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();const x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);return h&&(h===e||e.contains(h))?{x,y}:null})()`, 'clickable ' + selector, 20000);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...xy });
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...xy, button: 'left', clickCount: 1 });
  }
  async function key(keyName, code, vk, modifiers = 0) {
    await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: keyName, code, windowsVirtualKeyCode: vk, modifiers });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code, windowsVirtualKeyCode: vk, modifiers });
  }
  async function shot(name) {
    const image = await c.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, STAMP + name + '.png');
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.shots.push(file);
  }
  const sessions = () => ev(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');return (Array.isArray(l)?l:l.sessions||[]).map(s=>({id:s.id,kind:s.kind,runMode:s.codeagentRunMode||null,backend:s.runtimeBackend||null}))})()`);
  const created = () => ev('window.LaunchF1.state().createdCount');
  const menuOpen = `document.getElementById('new-session-menu').style.display==='flex'`;
  const runSeg = value => `.lcc-seg[data-for="new-session-run-mode"] [data-lcc-value="${value}"]`;
  // 选 CodeAgent 前先等它装好检测完（在「已安装」一组、没有安装徽标），点击后行可能被重排，最多点 3 次；仍不成就把左栏状态写进报错。
  const kindDiag = `(()=>{const o=document.querySelector('.new-session-option[data-kind="codeagent"]');const sel=document.querySelector('.new-session-option.selected');
    return {title:document.querySelector('#lc-f1-title h2')?.textContent||'',selected:sel?.dataset.kind||'',inMissing:!!o?.closest('.lc-f1-missing'),installed:o?.dataset.installed??null,
      cls:o?.className||'',end:o?.querySelector('.lc-f1-row-end')?.textContent||'',status:document.getElementById('lc-f1-status')?.textContent||'',
      kinds:[...document.querySelectorAll('.new-session-option[data-kind]')].map(b=>b.dataset.kind+(b.closest('.lc-f1-missing')?'(缺)':'')+(b.hidden||b.style.display==='none'?'(隐)':'')).join(',')}})()`;
  async function openCenterOnCodeagent() {
    await click('#btn-new');
    await until(`${menuOpen} && !!document.querySelector('.new-session-option.selected')`, 'launch center open');
    const ready = await until(`(()=>{const o=document.querySelector('.new-session-option[data-kind="codeagent"]');return !!o&&!o.hidden&&o.style.display!=='none'&&o.dataset.installed!=='0'&&!o.closest('.lc-f1-missing')})()`, 'codeagent installed row', 60000).catch(() => false);
    if (!ready) throw new Error('CodeAgent 不在已安装一组：' + JSON.stringify(await ev(kindDiag)));
    await sleep(800);
    for (let i = 0; i < 3; i++) {
      if ((await ev(`document.querySelector('#lc-f1-title h2')?.textContent`)) === 'CodeAgent') break;
      await click('.new-session-option[data-kind="codeagent"]');
      await sleep(1000);
    }
    await until(`document.querySelector('#lc-f1-title h2')?.textContent==='CodeAgent'`, 'codeagent selected', 10000).catch(async error => { throw new Error(error.message + ' ' + JSON.stringify(await ev(kindDiag))); });
    await until(`(()=>{const f=document.getElementById('new-session-run-mode-field'),s=document.getElementById('new-session-run-mode');return !!f&&!f.hidden&&!!s&&!s.disabled})()`, 'run mode row ready');
    await sleep(600);
  }
  async function pickRunMode(value) {
    if ((await ev(`document.getElementById('new-session-run-mode').value`)) !== value) await click(runSeg(value));
    // 点下即存盘（session:set-codeagent-run-mode），存完下拉恢复可用。
    await until(`document.getElementById('new-session-run-mode').value===${JSON.stringify(value)} && !document.getElementById('new-session-run-mode').disabled && !document.getElementById('new-session-submit').disabled`, 'run mode saved ' + value, 20000);
  }

  try {
    // 空家目录（同 tests/e2e-codeagent-lite-parity-cdp.js）：不读测试机上真实用户的 Hub / CLI 配置。
    const HOME = path.join(ROOT, 'home');
    for (const dir of [HOME, path.join(HOME, 'AppData', 'Roaming'), path.join(HOME, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
    const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'qs-runmode', windowMode: 'background', extraEnv: {
      USERPROFILE: HOME, HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: HOME, CLAUDE_HUB_E2E_FAKE_HOME: '1',
      [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
      ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
      AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: writeStandIn(ROOT), AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: path.join(ROOT, 'fake.jsonl'),
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    } });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
    await c.send('Runtime.evaluate', { expression: "localStorage.setItem('hub.launch.f1.advOpen','1')" }); // 本用例要点高级区控件：先展开「高级设置」（12-16 精简后默认收起）
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`document.readyState==='complete' && !!window.LaunchCenter && !!window.LaunchF1 && !!window.WorkspaceController`, 'app ready', 60000);
    await ev(`document.querySelectorAll('dialog[open]').forEach(d=>{try{d.close()}catch{}});1`);

    // 1) 卡片模式建一个 CodeAgent 会话。
    await openCenterOnCodeagent();
    await pickRunMode('serve');
    const before1 = (await sessions()).length;
    await click('#new-session-submit');
    await until(`window.LaunchF1.state().createdCount===1`, 'card session created', 90000);
    const list1 = await sessions();
    check('卡片模式建出第一个 CodeAgent 会话', list1.length === before1 + 1 && list1.some(s => s.runMode === 'serve'), JSON.stringify(list1));
    const last = await ev('window.LaunchF1.state().last');
    check('最近配置记下 CodeAgent + 卡片模式', last?.kind === 'codeagent' && last?.runMode === 'serve', JSON.stringify(last));
    await until(`!(${menuOpen})`, 'launch center closed after create', 20000);
    await sleep(1500);

    // 2) 再开启动中心，运行方式改成终端（立即存盘），不建会话，点 × 关掉。
    await openCenterOnCodeagent();
    await pickRunMode('pty');
    check('运行方式已改成终端模式', (await ev(`document.getElementById('new-session-run-mode').value`)) === 'pty');
    await shot('1-改成终端后');
    await click('#new-session-close');
    await until(`!(${menuOpen})`, 'launch center closed by ×', 10000);
    await sleep(800);
    check('快速启动的上次配置仍是卡片模式', (await ev('window.LaunchF1.state().last?.runMode')) === 'serve');

    // 3) Ctrl+Shift+N。记录这段时间「创建」按钮是否禁用过、提示文字（仅供诊断，不作判据）。
    await ev(`(()=>{window.__qsDiag={disabledSeen:false,notices:[],settlingSeen:false};const b=document.getElementById('new-session-submit');
      const tick=()=>{const d=window.__qsDiag;if(b.disabled)d.disabledSeen=true;try{if(window.WorkspaceController.isSettling&&window.WorkspaceController.isSettling())d.settlingSeen=true}catch{}
        const n=document.getElementById('lc-f1-notice');if(n&&!n.hidden&&n.textContent&&!d.notices.includes(n.textContent))d.notices.push(n.textContent);};
      window.__qsObs=new MutationObserver(tick);window.__qsObs.observe(document.getElementById('new-session-menu'),{subtree:true,childList:true,characterData:true,attributes:true});return 1})()`);
    const beforeCount = await created();
    const beforeList = await sessions();
    const t0 = Date.now();
    await key('N', 'KeyN', 78, 2 | 8);
    let ok = false;
    try { await until(`window.LaunchF1.state().createdCount>${beforeCount}`, 'quick start created', 30000); ok = true; } catch (error) { report.waitError = error.message; }
    const elapsed = Date.now() - t0;
    await sleep(1500);
    const afterList = await sessions();
    report.diag = await ev(`(()=>{window.__qsObs&&window.__qsObs.disconnect();const d=window.__qsDiag||{};const s=window.WorkspaceController.launchSnapshot();
      return {...d,menuOpen:${menuOpen},submitDisabled:document.getElementById('new-session-submit').disabled,submitText:document.getElementById('new-session-submit').textContent.trim(),
        runMode:s.runMode,kind:s.kind,createdCount:window.LaunchF1.state().createdCount,errors:window.__f1Errors||[]}})()`);
    console.log('DIAG ' + JSON.stringify({ elapsedMs: elapsed, ...report.diag }));
    await shot(ok ? '2-快速启动后' : '2-快速启动没反应');
    const fresh = afterList.filter(s => !beforeList.some(b => b.id === s.id));
    check('Ctrl+Shift+N 后 30 秒内「创建」被执行（建成计数 +1）', ok, `createdCount ${beforeCount} -> ${report.diag.createdCount}，用时 ${elapsed} 毫秒`);
    check('主进程多出一个 CodeAgent 卡片会话', fresh.length === 1 && /^codeagent/.test(fresh[0].kind || '') && fresh[0].runMode === 'serve', JSON.stringify(fresh));
    report.passed = true;
  } catch (error) {
    report.error = error.stack || String(error);
    if (c) await shot('failure').catch(() => {});
    throw error;
  } finally {
    if (c) await c.close().catch(() => {});
    if (hub) {
      try { report.teardown = await gracefulQuit(hub); } catch (error) { report.teardownError = error.message; }
      try { fs.writeFileSync(path.join(OUT, STAMP + 'hub.log'), hub.log().join('\n')); } catch { /* 只影响诊断 */ }
    }
    fs.writeFileSync(path.join(OUT, STAMP + 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ passed: !!report.passed, checks: report.checks.map(x => `${x.ok ? 'ok' : 'FAIL'} ${x.name}`), error: report.error && report.error.split('\n')[0] }, null, 2));
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* 临时目录，删不掉不影响结果 */ }
  }
}

main().then(() => process.exit(process.exitCode || 0), error => { console.error('FAIL', error && error.stack || error); process.exit(1); });
