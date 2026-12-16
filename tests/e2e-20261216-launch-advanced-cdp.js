'use strict';
// 启动中心「高级设置」折叠 · 真实界面验收（2026-12-16 产品负责人：CodeAgent 配置太多，初始只留关键配置）。
// 隔离数据目录 + 空 HOME + 隐藏窗口的真实 AI Hub，CodeAgent 用替身（同 e2e-codeagent-lean2-launch-cdp.js）。
// 用户路径（全用真实鼠标点）：
//   1) 新用户打开启动中心（CodeAgent）：只看得到「模型」「工作目录」两行和「高级设置」开关，开关后面不写字；1440×900 主区不出纵向滚动；
//   2) 点「高级设置」：任务模式、思考深度、外接工具、运行在、运行方式、权限模式、初始指令都出现；
//   3) 在高级区点 思考「中」、运行方式「终端视图」、权限「自动编辑」，再点「高级设置」收起：开关后一行列出改过的三项；
//   4) 收着点「启动」：新会话记录 effort=medium、运行方式终端、权限 acceptEdits（改了高级项建会话真的生效）；
//   5) 重开启动中心：仍是收起（记住上次），「终端视图」仍列在已改里（运行方式是全局设置）。
// 用法：node tests/e2e-20261216-launch-advanced-cdp.js（截图与报告写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/launch-advanced）
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/launch-advanced');
const STAMP = '20261216-launch-adv-';
const j = JSON.stringify;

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
  fs.writeFileSync(providers, j({ providers: [{ id: 'w3', status: 'available',
    models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const js = path.join(dir, 'codeagent-standin-adv.js');
  fs.writeFileSync(js, `'use strict';
if (process.argv[2] === 'serve') {
  process.env.SERVE_FAKE_SESSION = '1';
  process.env.SERVE_FAKE_PROVIDERS = ${j(providers)};
  require(${j(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});
} else {
  require(${j(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
}
`);
  const cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  return cmd;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-launch-adv-'));
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  for (const dir of [home, data, out, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'codeagent'), path.join(root, 'empty')]) fs.mkdirSync(dir, { recursive: true });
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
  // 真实鼠标点在控件中心；被盖住（用户点不到）就失败。
  async function click(selector) {
    const point = await cdp.eval(`(()=>{const e=[...document.querySelectorAll(${j(selector)})].find(x=>x.getBoundingClientRect().width>0);if(!e)throw Error('Missing '+${j(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;const hit=document.elementFromPoint(x,y);if(hit!==e&&!e.contains(hit))throw Error('Covered '+${j(selector)}+' by '+(hit&&(hit.id||hit.className||hit.tagName)));return {x,y};})()`);
    await clickAt(point);
  }
  const pickSeg = async (rowKey, text) => {
    const point = await cdp.eval(`(()=>{const r=document.querySelector('[data-f1-row="${rowKey}"]');const b=r&&[...r.querySelectorAll('button[role="radio"]')].find(x=>x.textContent.trim()===${j(text)}&&x.getBoundingClientRect().width>0);if(!b)throw Error('Missing ${rowKey} '+${j(text)});b.scrollIntoView({block:'nearest'});const q=b.getBoundingClientRect();const x=q.x+q.width/2,y=q.y+q.height/2;const hit=document.elementFromPoint(x,y);if(hit!==b&&!b.contains(hit))throw Error('Covered ${rowKey} '+${j(text)});return {x,y};})()`);
    await clickAt(point);
  };
  async function shot(name) {
    await sleep(400);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, STAMP + name + '.png');
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.shots.push(file);
    return file;
  }
  const record = (item, ok, detail) => { report.results.push({ item, ok, ...detail }); console.log(`[${item}] ${ok ? '通过' : '不通过'} ${j(detail).slice(0, 500)}`); };
  async function openLauncher() {
    await cdp.eval('window.WorkspaceController?.openNewSessionModal?.({})');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 20000);
    await until(`document.querySelector('.new-session-option[data-kind="codeagent"]')?.getAttribute('aria-pressed')==='true'`, 'CodeAgent 选中');
    await sleep(1500);
  }
  // 主区里看得见的行、开关状态、开关后的摘要、主区是否要纵向滚动、本地记录。
  const advView = () => cdp.eval(`(()=>{
    const vis = e => { if (!e) return false; const r = e.getBoundingClientRect(); if (!r.width || !r.height) return false; for (let n = e; n; n = n.parentElement) { if (n.hidden) return false; const cs = getComputedStyle(n); if (cs.display === 'none' || cs.visibility === 'hidden') return false; } return true; };
    const rowsShown = [...document.querySelectorAll('#lc-f1-rows .lc-f1-row')].filter(vis).map(r => r.dataset.f1Row);
    const t = document.getElementById('lc-f1-adv-toggle'); const m = document.getElementById('lc-f1-main');
    return { rowsShown, toggle: vis(t), expanded: t && t.getAttribute('aria-expanded'), sum: (document.getElementById('lc-f1-adv-sum') || {}).textContent || '',
      mainScroll: m ? m.scrollHeight - m.clientHeight : null, stored: localStorage.getItem('hub.launch.f1.advOpen') };
  })()`);
  const sessionsExpr = `require('electron').ipcRenderer.invoke('get-sessions').then(l=>Array.isArray(l)?l:(l.sessions||[]))`;

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'launch-advanced', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController?.openNewSessionModal', 'renderer ready', 60000);
    await sleep(1500);
    await openLauncher();

    let v = await advView();
    record('1-新用户只见关键项', v.toggle && v.expanded === 'false' && v.rowsShown.join(',') === 'model,dir' && v.sum === '' && v.mainScroll <= 0,
      { ...v, shot: await shot('1-收起-1440x900') });

    await click('#lc-f1-adv-toggle'); await sleep(600);
    v = await advView();
    const want = ['task', 'effort', 'tools', 'where', 'run', 'perm', 'prompt'];
    record('2-展开看到全部高级项', v.expanded === 'true' && v.stored === '1' && want.every(k => v.rowsShown.includes(k)), { ...v, shot: await shot('2-展开-1440x900') });

    await pickSeg('effort', '中'); await sleep(400);
    await pickSeg('run', '终端视图');
    await until(`document.getElementById('new-session-run-mode')?.value === 'pty'`, '运行方式切到终端', 15000);
    await sleep(800);
    // 切到终端后权限分段会按新运行方式重画：点到生效为止（机器忙时第一下可能落在重画前的旧按钮上）。
    for (let i = 0; i < 5 && await cdp.eval(`document.getElementById('new-session-permission').value`) !== 'acceptEdits'; i++) { await pickSeg('perm', '自动编辑'); await sleep(600); }
    await click('#lc-f1-adv-toggle'); await sleep(600);
    v = await advView();
    record('3-收起后列出改过的高级项', v.expanded === 'false' && v.stored === '0' && v.rowsShown.join(',') === 'model,dir'
      && /思考 中/.test(v.sum) && /终端视图/.test(v.sum) && /权限 自动编辑/.test(v.sum), { ...v, shot: await shot('3-收起带已改-1440x900') });

    const before = await cdp.eval(`${sessionsExpr}.then(l=>l.map(s=>s.id))`);
    await click('#new-session-submit');
    const sid = await until(`${sessionsExpr}.then(l=>{const s=l.find(s=>!${j(before)}.includes(s.id));return s?s.id:null;})`, 'session created', 60000);
    await sleep(2500);
    const info = await cdp.eval(`${sessionsExpr}.then(l=>{const s=l.find(x=>x.id===${j(sid)});return s?{kind:s.kind,mode:s.codeagentRunMode||(s.info&&s.info.codeagentRunMode),acp:s.acpProfileId||'',effort:s.effort,permission:s.permissionMode,taskMode:s.taskMode,rt:[s.runtimeBackend,s.nativeRuntime,s.agentRuntime]}:null;})`);
    record('4-收着建会话高级项生效', !!info && info.kind === 'codeagent' && info.effort === 'medium' && info.permission === 'acceptEdits' && info.rt[2] === 'pty' && info.acp !== 'codeagent-serve',
      { info, shot: await shot('4-会话已建-1440x900') });

    await openLauncher();
    v = await advView();
    record('5-重开仍收起并记得改过的运行方式', v.expanded === 'false' && v.rowsShown.join(',') === 'model,dir' && /终端视图/.test(v.sum), { ...v, shot: await shot('5-重开-1440x900') });

    // 6) PowerShell：「启动命令」在关键区，能点进去输入（审查 P1-1）。
    await click('.new-session-option[data-kind="powershell"]');
    await until(`window.WorkspaceController.launchSnapshot().kind==='powershell'`, '选中 PowerShell', 10000);
    await until(`document.getElementById('lc-f1-prompt').getBoundingClientRect().width>0`, '启动命令出现', 10000);
    await click('#lc-f1-prompt');
    v = await advView();
    record('6-PowerShell 启动命令可见可点', v.rowsShown.includes('prompt') && !v.toggle && await cdp.eval(`document.activeElement===document.getElementById('lc-f1-prompt')`), { ...v, shot: await shot('6-PowerShell-1440x900') });

    // 7) 原生 CLI 有草稿、高级收着：草稿和说明在关键区（审查 P1-2）。
    await click('.new-session-option[data-kind="codeagent"]');
    await until(`window.WorkspaceController.launchSnapshot().kind==='codeagent'`, '回到 CodeAgent', 10000);
    await until(`document.getElementById('lc-f1-adv-toggle').getBoundingClientRect().width>0`, '高级设置开关出现', 10000);
    await click('#lc-f1-adv-toggle'); await sleep(500);
    await cdp.eval(`(()=>{const p=document.getElementById('lc-f1-prompt');p.value='草稿一句';p.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
    await click('.tm-pick[data-mode="native"]'); await sleep(800);
    await click('#lc-f1-adv-toggle'); await sleep(600);
    v = await advView();
    record('7-原生有草稿时草稿和说明露在外面', v.expanded === 'false' && v.rowsShown.includes('prompt') && v.rowsShown.includes('native'), { ...v, shot: await shot('7-原生草稿-1440x900') });
    report.ok = report.results.every(x => x.ok);
  } catch (error) {
    report.ok = false; report.error = error.stack || error.message;
    console.error(error);
    try { await shot('error'); } catch { /* 截不到就算了 */ }
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch (e) { report.notes.push('gracefulQuit: ' + e.message); }
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, STAMP + 'e2e-report.json'), j(report, null, 2));
  }
  console.log(j({ ok: report.ok, results: report.results.map(x => `${x.item}:${x.ok ? 'ok' : 'FAIL'}`), error: report.error ? String(report.error).split('\n')[0] : undefined }));
  if (!report.ok) process.exitCode = 1;
}
main();
