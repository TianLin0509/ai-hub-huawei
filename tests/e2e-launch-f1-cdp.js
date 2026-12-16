'use strict';
// 启动中心「新建会话」F1 终版端到端（2026-12-09）：全新数据目录、隔离 Hub、无头 CDP、替身 Claude / Codex CLI，不连任何 AI 服务。
// 按真实点击路径覆盖：F1 布局与一屏不滚动、Tab 切换（Alt+1～4）、左栏选 Agent、权限 / MCP / 初始指令、Enter 启动、
// 最近配置与快速条（含悬停完整配置）、恢复默认与撤销、设为默认后重启仍保留、Ctrl+Shift+N 快速启动、连点不重复建、Esc 先关弹层。
// 产物：artifacts/launch-f1-gui/（截图 + report.json）。
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/launch-f1-gui');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub launch f1 '));
  const home = path.join(root, 'home dir');
  const data = path.join(root, 'data');
  const fakeBin = path.join(home, 'fake-bin');
  for (const dir of [home, data, out, fakeBin, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
  for (const kind of ['claude', 'codex']) {
    fs.copyFileSync(path.resolve(`tests/fixtures/fake-${kind}.ps1`), path.join(fakeBin, `fake-${kind}.ps1`));
    fs.writeFileSync(path.join(fakeBin, `${kind}.cmd`), `@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-${kind}.ps1" %*\r\n`);
  }
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    [pathKey]: [fakeBin, system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const trace = path.join(home, 'fake-claude-trace.log');
  const traceText = () => { try { return fs.readFileSync(trace, 'utf8'); } catch { return ''; } };
  const report = { checks: [], root, providerNetworkTested: false };
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok: !!ok, detail }); assert.ok(ok, `${name} ${detail}`); };
  let hub, cdp;
  const ev = expression => cdp.eval(expression);
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { try { if (await ev(expression)) return; } catch {} await sleep(200); }
    throw new Error('Timeout: ' + label);
  };
  const waitFor = async (predicate, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (predicate()) return; await sleep(200); }
    throw new Error('Timeout: ' + label);
  };
  async function point(selector) {
    return ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  }
  async function click(selector) {
    const p = await point(selector);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...p });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...p });
  }
  async function key(keyName, code, vk, modifiers = 0) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: keyName, code, windowsVirtualKeyCode: vk, modifiers });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code, windowsVirtualKeyCode: vk, modifiers });
  }
  async function shot(name) {
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(image.data, 'base64'));
  }
  async function launch(label) {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label, extraEnv: env });
    cdp = await connectFirstPage(hub);
    await cdp.send('Runtime.evaluate', { expression: "localStorage.setItem('hub.launch.f1.advOpen','1')" }); // 本用例要点高级区控件：先展开「高级设置」（12-16 精简后默认收起）
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.LaunchCenter && !!window.LaunchF1', 'F1 mounted', 60000);
    await ev(`document.querySelectorAll('dialog[open]').forEach(d=>{try{d.close()}catch{}});1`);
  }
  async function quit() {
    if (cdp) await cdp.close().catch(() => {});
    cdp = null;
    if (hub) { report.teardown = await gracefulQuit(hub); fs.writeFileSync(path.join(out, 'hub.log'), hub.log().join('\n')); }
    hub = null;
  }
  const sessionCount = () => ev(`(async()=>{const s=await require('electron').ipcRenderer.invoke('get-sessions');return Array.isArray(s)?s.length:-1})()`);
  const snap = field => ev(`window.WorkspaceController.launchSnapshot().${field}`);
  async function openCenter() {
    await ev(`window.LaunchCenter.open('session');1`);
    await until(`document.getElementById('new-session-menu').style.display==='flex' && !!document.querySelector('.new-session-option.selected')`, 'launch center open');
    await sleep(600);
  }
  const noScroll = `(()=>{const m=document.getElementById('new-session-menu'),a=document.getElementById('lc-f1-main');return m.scrollHeight<=m.clientHeight+1&&a.scrollHeight<=a.clientHeight+1&&m.getBoundingClientRect().bottom<=900})()`;

  try {
    await launch('launch-f1');
    await openCenter();
    // 1. 布局：F1 已挂上，新用户无快速条，初始指令为空（不替用户预填、不自动发送，审查 P1-1），1440×900 不滚动。
    check('F1 布局已启用', await ev(`document.getElementById('new-session-menu').classList.contains('lc-f1') && !!document.getElementById('lc-f1-left') && !!document.getElementById('lc-f1-right')`));
    check('新用户不显示快速条', await ev(`document.getElementById('lc-f1-quick').hidden`));
    check('新用户初始指令为空', (await ev(`document.getElementById('lc-f1-prompt').value`)) === '');
    check('「管理 Token ›」常驻在标题栏', await ev(`(()=>{const t=document.getElementById('lc-f1-token');return !!t&&!t.closest('.lc-f1-pop')&&t.getBoundingClientRect().width>0})()`));
    check('1440×900 一屏不滚动（浅色）', await ev(noScroll));
    check('无脚本错误（打开）', (await ev('JSON.stringify(window.__f1Errors||[])')) === '[]', await ev('JSON.stringify(window.__f1Errors||[])'));
    await shot('01-新用户-浅色');

    // 2. Tab：Alt+2/3/4/1，群聊、网页、恢复照常可用。
    for (const [digit, intent, sel] of [['2', 'group', '#launch-center-group-host'], ['3', 'web', '#lc-f3-web'], ['4', 'resume', '#lc-f4-resume']]) {
      await key(digit, 'Digit' + digit, 48 + Number(digit), 1);
      await sleep(900);
      check(`Alt+${digit} 切到 ${intent}`, (await ev('window.LaunchCenter.getActiveIntent()')) === intent);
      check(`${intent} 页有内容`, await ev(`(()=>{const h=document.querySelector(${JSON.stringify(sel)});return !!h&&h.getBoundingClientRect().height>40})()`));
    }
    await shot('02-恢复会话Tab');
    await key('1', 'Digit1', 49, 1);
    await sleep(600);
    check('Alt+1 回到新建会话', (await ev('window.LaunchCenter.getActiveIntent()')) === 'session');

    // 2b. 连接管理：左下角进入、Esc 返回；账号页「连接与安装」入口跳到这里。
    await click('#lc-f1-conn-link');
    await until(`window.LaunchF1.state().view==='conn' && !document.getElementById('lc-f1-conn').hidden`, 'conn view');
    check('连接管理三类来源都在', await ev(`(()=>{const t=document.getElementById('lc-f1-conn').textContent;return t.includes('免费模型')&&t.includes('部门 API Key')&&t.includes('自建服务')})()`));
    check('连接管理一屏不滚动', await ev(`(()=>{const c=document.getElementById('lc-f1-conn');return c.scrollHeight<=c.clientHeight+1})()`));
    await shot('02b-连接管理');
    await key('Escape', 'Escape', 27);
    await sleep(400);
    check('Esc 从连接管理返回', await ev(`window.LaunchF1.state().view==='start' && document.getElementById('new-session-menu').style.display==='flex'`));
    // 停在连接管理时关掉启动中心：连接管理随之收起，重开回到新建会话（审查 P1-7）。
    await click('#lc-f1-conn-link');
    await until(`window.LaunchF1.state().view==='conn'`, 'conn view again');
    await ev('window.LaunchCenter.close();1');
    await sleep(300);
    check('关窗收起连接管理', await ev(`window.LaunchF1.state().view==='start' && document.getElementById('lc-f1-conn').hidden`));
    // 12-10 合入 main：账号页已改为 Token 页，「连接与安装」并入 Token 页「部门 API」子页，以 Token 页为准；启动中心经「管理 Token ›」跳过去。
    await ev(`window.LaunchCenter.open('session');1`);
    await sleep(400);
    check('模型弹层有「管理 Token ›」', await ev(`!!document.getElementById('lc-f1-token')`));
    await ev(`document.getElementById('lc-f1-token').click();1`);
    await sleep(800);
    check('管理 Token 跳转：启动中心关闭', await ev(`document.getElementById('new-session-menu').style.display!=='flex'`));
    await ev('window.__codeagentAccountsHide && window.__codeagentAccountsHide();1');
    await sleep(300);
    await ev(`window.LaunchCenter.open('session');1`);
    await sleep(400);

    // 3. 左栏：选 Codex、PowerShell（只剩工作目录与启动命令），再回 Claude。
    await click('.new-session-option[data-kind="codex"]');
    await until(`document.querySelector('#lc-f1-title h2')?.textContent==='Codex CLI'`, 'codex title');
    await ev(`(()=>{const p=document.getElementById('lc-f1-prompt');p.value='不该当命令执行';return 1})()`);
    await click('.new-session-option[data-kind="powershell"]');
    await until(`document.querySelector('#lc-f1-title h2')?.textContent==='PowerShell'`, 'ps title');
    check('切到 PowerShell 清空初始指令', (await ev(`document.getElementById('lc-f1-prompt').value`)) === '');
    check('PowerShell 隐藏模型 / 运行方式 / 权限行', await ev(`['model','run','perm'].every(k=>document.querySelector('[data-f1-row="'+k+'"]').hidden)`));
    check('PowerShell 初始指令改叫启动命令', (await ev(`document.querySelector('[data-f1-row="prompt"] .lc-f1-lbl').textContent`)) === '启动命令');
    await shot('03-PowerShell');
    // 3b. CodeAgent 远程（SSH）：面板在「运行方式」行，输入服务器地址时不消失（审查 P0-3）。
    await click('.new-session-option[data-kind="codeagent"]');
    await until(`document.querySelector('#lc-f1-title h2')?.textContent==='CodeAgent'`, 'codeagent title');
    await sleep(600);
    const remoteSel = '.lcc-seg[data-for="new-session-run-mode"] [data-lcc-value="remote"]';
    const remoteOk = await ev(`(()=>{const b=document.querySelector(${JSON.stringify(remoteSel)});return !!b&&!b.disabled&&b.getBoundingClientRect().width>0})()`);
    if (remoteOk) {
      await click(remoteSel);
      await until(`(()=>{const p=document.getElementById('new-session-remote-panel');return !!p&&!p.hidden&&p.getBoundingClientRect().height>0})()`, 'remote panel shown');
      await ev(`document.querySelector('#new-session-remote-panel [data-remote="target"]').focus();1`);
      await cdp.send('Input.insertText', { text: 'u' });
      await sleep(400);
      await cdp.send('Input.insertText', { text: 'ser@host' });
      await sleep(400);
      check('远程面板输入时仍在运行方式行且可见', await ev(`(()=>{const p=document.getElementById('new-session-remote-panel');return !!p.closest('[data-f1-row="run"]')&&!p.closest('.lc-f1-pop')&&p.getBoundingClientRect().height>0&&document.activeElement===p.querySelector('[data-remote="target"]')})()`));
      await shot('03b-CodeAgent远程');
      await click('.lcc-seg[data-for="new-session-run-mode"] [data-lcc-value]:not([data-lcc-value="remote"])');
      await sleep(400);
    } else {
      report.checks.push({ name: '远程面板（本环境无远程选项，跳过）', ok: true, detail: 'skip' });
    }
    await click('.new-session-option[data-kind="claude"]');
    await until(`document.querySelector('#lc-f1-title h2')?.textContent==='Claude Code'`, 'claude title');

    // 4. 权限「自动编辑」、MCP「浏览器」。
    await click('.lcc-seg[data-for="new-session-permission"] [data-lcc-value="acceptEdits"]');
    await until(`window.WorkspaceController.launchSnapshot().permission==='acceptEdits'`, 'permission acceptEdits');
    await click('#lc-f1-mcp');
    await until(`!document.getElementById('lc-f1-pop-mcp').hidden`, 'mcp pop');
    await shot('04-MCP弹层');
    await click('[data-f1-mcp="browser"]');
    await until(`window.WorkspaceController.launchSnapshot().mcpProfile==='browser'`, 'mcp browser');
    // Esc 先关弹层，启动中心仍开着。
    await key('Escape', 'Escape', 27);
    await sleep(300);
    check('Esc 先关弹层', await ev(`document.getElementById('lc-f1-pop-mcp').hidden && document.getElementById('new-session-menu').style.display==='flex'`));

    // 5. 初始指令里按 Enter 启动；连点启动不重复建。
    await ev(`(()=>{const p=document.getElementById('lc-f1-prompt');p.value='f1 e2e hello';p.focus();return 1})()`);
    const before = await sessionCount();
    // 进度行：点下即出现「步骤…（已用 N 秒）」，创建很快也要能抓到（用 MutationObserver 记下出现过的文字）。
    await ev(`(()=>{window.__f1Prog='';const o=new MutationObserver(()=>{const p=document.getElementById('new-session-progress');if(p&&!p.hidden&&p.textContent)window.__f1Prog=p.textContent;});o.observe(document.getElementById('lc-f1-main'),{subtree:true,childList:true,characterData:true,attributes:true});window.__f1ProgObs=o;return 1})()`);
    await key('Enter', 'Enter', 13);
    for (let i = 0; i < 5; i++) { await ev(`document.getElementById('new-session-submit').click();1`).catch(() => {}); }
    await until(`window.LaunchF1.state().createdCount===1`, 'created via Enter', 60000);
    await sleep(2500);
    check('Enter 启动且连点只建一个', (await sessionCount()) === before + 1, `sessions ${before} -> ${await sessionCount()}`);
    const prog = await ev(`(()=>{window.__f1ProgObs&&window.__f1ProgObs.disconnect();return window.__f1Prog||''})()`);
    check('创建进度行显示步骤与已用秒数', /已用 \d+ 秒/.test(prog), prog);
    await waitFor(() => /prompt: f1 e2e hello/.test(traceText()), 'initial prompt delivered', 60000);
    check('初始指令送达 CLI', true);
    check('权限送达 CLI', /permission-mode: acceptEdits/.test(traceText()), traceText().split('\n').filter(l => l.startsWith('permission-mode')).join(' | '));
    const last = await ev('JSON.stringify(window.LaunchF1.state().last)');
    check('最近配置记下这一组', /"kind":"claude"/.test(last) && /"permission":"acceptEdits"/.test(last) && /"mcpProfile":"browser"/.test(last), last);

    // 6. 重开：快速条显示上次配置，悬停看完整配置；最近配置一条。
    await openCenter();
    check('快速条出现', await ev(`!document.getElementById('lc-f1-quick').hidden`));
    check('快速条写明上次配置', /Claude Code/.test(await ev(`document.getElementById('lc-f1-quick-desc').textContent`)));
    check('悬停完整配置含工作目录', /工作目录/.test(await ev(`document.getElementById('lc-f1-quick-desc').title`)));
    check('最近配置一条', (await ev(`document.querySelectorAll('[data-f1-recent]').length`)) === 1);
    check('老用户初始指令留空', (await ev(`document.getElementById('lc-f1-prompt').value`)) === '');
    await ev(`(()=>{const p=document.getElementById('lc-f1-prompt');p.value='LEAKED_OLD_PROMPT';return 1})()`);
    await ev('window.LaunchCenter.close();1');
    await sleep(300);
    await openCenter();
    check('关窗重开不沿用上次填的初始指令', (await ev(`document.getElementById('lc-f1-prompt').value`)) === '');
    await shot('05-老用户-快速条');

    // 7. 恢复默认与撤销。
    await click('#lc-f1-reset');
    await until(`!document.getElementById('lc-f1-notice').hidden && !!document.getElementById('lc-f1-undo')`, 'reset notice');
    const afterReset = await snap('permission');
    check('恢复默认改回出厂权限', afterReset !== 'acceptEdits', afterReset);
    check('恢复默认改回出厂 MCP', (await snap('mcpProfile')) === 'none');
    await shot('06-恢复默认-撤销');
    await click('#lc-f1-undo');
    await until(`window.WorkspaceController.launchSnapshot().permission==='acceptEdits' && window.WorkspaceController.launchSnapshot().mcpProfile==='browser'`, 'undo restored');
    check('撤销回到恢复前', true);

    // 8. 设为默认（自动编辑 + 精简 MCP）→ 改乱 → 重启 Hub → 恢复默认回到所设默认。
    await click('#lc-f1-mcp');
    await click('[data-f1-mcp="lean"]');
    await until(`window.WorkspaceController.launchSnapshot().mcpProfile==='lean'`, 'mcp lean');
    await key('Escape', 'Escape', 27);
    await click('#lc-f1-more');
    await until(`!document.getElementById('lc-f1-pop-more').hidden`, 'more pop');
    await shot('07-更多设置');
    await click('#lc-f1-setdefault');
    await until(`!!JSON.parse(localStorage.getItem('hub.launch.f1Defaults.v1')||'{}').claude`, 'default saved');
    await quit();
    await launch('launch-f1-restart');
    await openCenter();
    await click('.lcc-seg[data-for="new-session-permission"] [data-lcc-value="default"]');
    await click('#lc-f1-mcp');
    await click('[data-f1-mcp="none"]');
    await key('Escape', 'Escape', 27);
    await until(`window.WorkspaceController.launchSnapshot().mcpProfile==='none'`, 'changed away');
    await click('#lc-f1-reset');
    await until(`window.WorkspaceController.launchSnapshot().mcpProfile==='lean' && window.WorkspaceController.launchSnapshot().permission==='acceptEdits'`, 'reset to saved default');
    check('设为默认重启后保留', true);
    check('重启后快速条仍在', await ev(`!document.getElementById('lc-f1-quick').hidden`));

    // 9. 关掉启动中心后 Ctrl+Shift+N：按上次配置直接建；连按两次只建一个。
    await ev(`window.LaunchCenter.close();1`);
    await sleep(500);
    const beforeQuick = await sessionCount();
    await key('N', 'KeyN', 78, 2 | 8);
    await key('N', 'KeyN', 78, 2 | 8);
    await until(`window.LaunchF1.state().createdCount>=1`, 'quick created', 60000);
    await sleep(3000);
    check('Ctrl+Shift+N 连按只建一个', (await sessionCount()) === beforeQuick + 1, `sessions ${beforeQuick} -> ${await sessionCount()}`);

    // 10. 深色主题一屏不滚动（截图核对）。
    await openCenter();
    await ev(`document.documentElement.dataset.theme='dark';1`);
    await sleep(400);
    check('1440×900 一屏不滚动（深色）', await ev(noScroll));
    await shot('08-老手-深色');
    check('全程无脚本错误', (await ev('JSON.stringify(window.__f1Errors||[])')) === '[]', await ev('JSON.stringify(window.__f1Errors||[])'));
  } finally {
    await quit().catch(() => {});
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(out, 'fake-claude-trace.log'), traceText());
  }
  const failed = report.checks.filter(c => !c.ok);
  console.log(`launch-f1 e2e: ${report.checks.length - failed.length}/${report.checks.length} passed; artifacts ${out}`);
  if (failed.length) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
