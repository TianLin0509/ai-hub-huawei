'use strict';
// 远程 CodeAgent（SSH）真实界面验收（2026-12-05 试点；2026-12-11 第 1 期改为启动中心「运行在」一行）：隔离数据目录 + 空 HOME + 隐藏窗口的真实 AI Hub。
// 远端用替身：假 ssh（tests/fixtures/ssh-fake，本机开 -L 转发、Git Bash 执行远端命令）+ 假 serve（脚本会话）。
// 用户路径：启动中心选 CodeAgent →「运行在」选「添加服务器…」→ 填服务器与目录 →「检查连接」（要密码的服务器：登录一步打叉、就地出密码框）
//   → 输密码点「帮我配免密」→ 自动重新检查、逐项打勾 → 创建会话 → 卡片收发一轮 → 点「后台」接终端 → 断线一次（自动重连，再问一轮）
//   → 再断且网络不通（「正在重连（第 N 次）」→ 重拨用尽进终态 +「核对连接」）→ 点「核对连接」重新接上再问一轮
//   → 关闭会话后 ssh 与远端 serve 都退出 → 重开启动中心「运行在」下拉里直接选这台服务器（选中即自动检查）再建一个（首连失败 → 核对连接）；
//   周边：重开启动中心默认「本机」、运行方式没有远程一档、本机 Lite 会话照常收发。
// 用法：node tests/e2e-codeagent-remote-ssh-cdp.js（截图与报告写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/codeagent-remote-ssh；
//   REMOTE_E2E_STAMP 文件名前缀，REMOTE_E2E_SHOT_SUFFIX 文件名后缀）
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

// REMOTE_E2E_WSL=1：真 OpenSSH + 本机隔离 WSL 里的 sshd（hubh-ssh-test，见 D:/AIWork/20261211-hubh-remote-ssh/wsl/ 的说明与 up 脚本），
//   走到「配免密 → 逐项打勾 → 创建会话 → 卡片收发一轮 → 关会话远端不留进程」为止（断线类步骤只在替身上测）。
const WSL = process.env.REMOTE_E2E_WSL === '1';
const WSL_DIR = process.env.REMOTE_E2E_WSL_DIR || 'D:/AIWork/20261211-hubh-remote-ssh/wsl';
const PASSWORD = WSL ? (process.env.REMOTE_E2E_WSL_PASSWORD || 'hubtest-dev-1') : (process.env.FAKE_SSH_PASSWORD || 'secret');
const PW_TARGET = WSL ? (process.env.REMOTE_E2E_WSL_TARGET || 'dev@127.0.0.1:2222') : 'me@pw.test';
const PW_DIR = WSL ? '~/proj' : '~/proj dir';
const { spawnSync } = require('child_process');
const wslPs1 = (file, args = []) => spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(WSL_DIR, file), ...args], { windowsHide: true, encoding: 'utf8', timeout: 600000 });
const wslServeCount = () => spawnSync('wsl.exe', ['-d', 'hubh-ssh-test', '-u', 'root', '--exec', 'sh', '-c', "ps -o args | grep -c '[c]odeagent-serve-fake' || true"], { windowsHide: true, encoding: 'utf8', env: { ...process.env, WSL_UTF8: '1' } }).stdout.trim();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/codeagent-remote-ssh');
const STAMP = process.env.REMOTE_E2E_STAMP || '20261211-p1-remote-';
const SHOT_SUFFIX = process.env.REMOTE_E2E_SHOT_SUFFIX || '';
const posix = p => p.split(path.sep).join('/');
const KEYGEN = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-keygen.exe');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

function writeStandIns(root) {
  const dir = path.join(root, 'standin');
  fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json');
  fs.writeFileSync(providers, JSON.stringify({ providers: [{ id: 'w3', status: 'available',
    models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const argsLog = path.join(root, 'local-codeagent-args.log');
  // 本机 CodeAgent 替身：serve 给本机 Lite 用；其余（含「后台」终端 --server-url）记下参数后交给号池替身。
  const js = path.join(dir, 'codeagent-standin-remote.js');
  fs.writeFileSync(js, `'use strict';
require('fs').appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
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
  // 「远端」上的 codeagent（Git Bash 里跑）：--version 报版本，serve 交给假 serve，并登记 pid / token 供替身断线、补刀。
  const remoteHome = path.join(root, 'remote-home');
  const bin = path.join(remoteHome, 'bin');
  fs.mkdirSync(path.join(remoteHome, 'proj dir'), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  const serveLog = path.join(root, 'remote-serve.log');
  fs.writeFileSync(path.join(bin, 'codeagent'), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "CodeAgent 1.2615.02.03"; exit 0; fi
export SERVE_FAKE_SESSION=1
export SERVE_FAKE_LOG="${posix(serveLog)}"
# 会话登记落盘：重连后新起的假 serve 认得原对话（模拟真 serve 按磁盘记录恢复）
export SERVE_FAKE_STORE="${posix(path.join(root, 'remote-serve-store.json'))}"
exec "${posix(process.execPath)}" "${posix(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))}" "$@"
`);
  return { cmd, argsLog, remoteHome, bin, serveLog };
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-remote-ssh-'));
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  const ctrl = path.join(root, 'ssh-ctrl');
  for (const dir of [home, data, out, ctrl, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'codeagent')]) fs.mkdirSync(dir, { recursive: true });
  const stand = writeStandIns(root);
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    AI_HUB_CODEAGENT_COMMAND: stand.cmd, AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'),
    AI_HUB_SSH_PATH: path.join(__dirname, 'fixtures', 'ssh-fake', 'ssh-fake.js'),
    // 要密码的服务器走伪终端：Electron 主程序放进伪终端不出输出，替身 ssh 改用跑本脚本的 node。
    AI_HUB_TEST_NODE: process.execPath,
    // 「帮我配免密」在隔离 HOME 里生成钥匙：用系统自带 OpenSSH 的 ssh-keygen（假 ssh 是 .js，旁边没有 ssh-keygen）。
    ...(fs.existsSync(KEYGEN) ? { AI_HUB_SSH_KEYGEN_PATH: KEYGEN } : {}),
    // 断线重连退避缩短到 1→2 秒、最多 3 次（默认 3→30 秒、6 次），验收不用等两分钟。
    AI_HUB_REMOTE_RECONNECT_MS: '1000,2000,3',
    FAKE_SSH_PATH: posix(stand.bin), FAKE_SSH_HOME: stand.remoteHome, FAKE_SSH_CTRL: ctrl, FAKE_SSH_LOG: path.join(root, 'ssh.log'), FAKE_SSH_SERVE_LOG: stand.serveLog,
    [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  if (WSL) {
    delete env.AI_HUB_SSH_PATH;
    delete env.AI_HUB_SSH_KEYGEN_PATH;
    env.AI_HUB_SSH_HOME = path.join(root, 'ssh-home');
    const up = wslPs1('20261212-wsl-ssh-up.ps1');
    if (!/HUBH_SSH_UP ok/.test(up.stdout || '')) throw new Error('WSL 测试服务器没起来：' + String(up.stdout || up.stderr).slice(-400));
    wslPs1('20261212-wsl-ssh-reset.ps1', ['-All']);
  }
  const report = { startedAt: new Date().toISOString(), root, results: [], shots: [], notes: [] };
  let hub, cdp;
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) { try { last = await cdp.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(250); }
    throw new Error("Timed out: " + label + " last=" + String(JSON.stringify(last)).slice(0, 200));
  };
  const untilFn = async (fn, label, timeout = 30000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (await fn()) return true; await sleep(250); }
    throw new Error('Timed out: ' + label);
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
  async function typeInto(selector, text) {
    await dismissInstallGuide();
    await click(selector);
    await cdp.eval(`(()=>{const i=document.querySelector(${JSON.stringify(selector)});i.select();})()`);
    await cdp.send('Input.insertText', { text });
    await sleep(150);
  }
  async function key(keyName, code, vk) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: keyName, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    if (keyName === 'Enter') await cdp.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  }
  const INPUT = '.terminal-panel.active .floating-input-box, .floating-input-box';
  async function sendText(text) { await click(INPUT); await sleep(150); await cdp.send('Input.insertText', { text }); await sleep(200); await key('Enter', 'Enter', 13); }
  const getSession = sid => cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');return (Array.isArray(l)?l:l.sessions||[]).find(s=>s.id===${JSON.stringify(sid)})||null;})()`);
  const pageHas = (text, timeout = 30000) => until(`document.body.innerText.includes(${JSON.stringify(text)})`, '页面出现 ' + text, timeout);
  async function shot(name) {
    await sleep(400);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, STAMP + name + SHOT_SUFFIX + '.png');
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.shots.push(file);
    return file;
  }
  const record = (item, ok, detail = {}) => { report.results.push({ item, ok, ...detail }); console.log(`[${item}] ${ok ? '通过' : '不通过'} ${JSON.stringify(detail).slice(0, 300)}`); };
  const sshRecords = () => fs.readdirSync(ctrl).filter(n => /^remote-\d+\.json$/.test(n)).map(n => { try { return JSON.parse(fs.readFileSync(path.join(ctrl, n), 'utf8')); } catch { return null; } }).filter(Boolean);
  const liveSsh = () => sshRecords().filter(r => alive(r.ssh));
  const servePids = () => (fs.existsSync(stand.serveLog) ? fs.readFileSync(stand.serveLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  const dropCurrent = () => { const live = liveSsh(); for (const r of live) fs.writeFileSync(path.join(ctrl, `drop-${r.ssh}`), ''); return live.map(r => r.ssh); };

  async function openLauncherCodeAgent() {
    await cdp.eval('window.WorkspaceController?.openNewSessionModal?.({})');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 20000);
    await sleep(800);
    await click('.new-session-option[data-kind="codeagent"]');
    await until(`document.querySelector('.new-session-option[data-kind="codeagent"]')?.getAttribute('aria-pressed')==='true'`, 'codeagent pressed');
    await sleep(600);
    await dismissInstallGuide();
  }
  // 隔离环境里别的 CLI 都没装：偶尔会弹「安装 Codex」等安装引导盖住启动中心（与远程无关），像用户一样点它的关闭按钮。
  async function dismissInstallGuide() {
    const closed = await cdp.eval(`(()=>{const btns=[...document.querySelectorAll('button')].filter(b=>b.getBoundingClientRect().width>0&&(/关闭/.test(b.getAttribute('aria-label')||'')||b.textContent.trim()==='×'));
      for(const b of btns){let n=b;for(let i=0;i<8&&n;i++,n=n.parentElement){if(/^安装 /m.test(n.innerText||'')&&/一键安装|重新检测/.test(n.innerText||'')){b.click();return true;}}}return false;})()`).catch(() => false);
    if (closed) { report.notes.push('关掉了一个安装引导弹窗'); await sleep(600); }
  }
  const runModeValue = () => cdp.eval(`document.getElementById('new-session-run-mode')?.value`);
  const sessionIds = () => cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');return (Array.isArray(l)?l:l.sessions||[]).map(s=>s.id);})()`);
  const remoteText = name => cdp.eval(`(document.querySelector('[data-remote="${name}"]')?.textContent||'')`);
  const remoteVisible = name => `(()=>{const e=document.querySelector('[data-remote="${name}"]');return !!e&&e.getBoundingClientRect().width>0;})()`;
  const stepStates = () => cdp.eval(`Object.fromEntries([...document.querySelectorAll('#new-session-remote-panel .session-remote-step')].map(li=>[li.dataset.step,li.dataset.state]))`);
  const allStepsPassed = `(()=>{const l=[...document.querySelectorAll('#new-session-remote-panel .session-remote-step')];return l.length===5&&l.every(li=>li.dataset.state==='ok'||li.dataset.state==='warn')&&!document.querySelector('[data-remote="check"]').disabled;})()`;
  // 「运行在」是原生下拉：无头下拉开不了系统弹层，按用户选中某项的效果设值并发 change（和真人选完一样走 change 事件）。
  async function pickWhere(match) {
    await until(remoteVisible('where'), '「运行在」一行可见', 20000);
    const picked = await cdp.eval(`(()=>{const s=document.querySelector('[data-remote="where"]');const o=[...s.options].find(o=>${match});if(!o)return null;s.value=o.value;s.dispatchEvent(new Event('change',{bubbles:true}));return o.textContent;})()`);
    if (!picked) throw new Error('「运行在」下拉里没有要选的项：' + await cdp.eval(`[...document.querySelector('[data-remote="where"]').options].map(o=>o.value+'='+o.textContent).join(' | ')`));
    await sleep(300);
    return picked;
  }
  async function submitAndWait() {
    const before = await sessionIds();
    await click('#new-session-submit');
    const sid = await until(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(s=>!${JSON.stringify(before)}.includes(s.id));return s?s.id:null;})()`, 'session created', 60000);
    await until(`!![...document.querySelectorAll('.floating-input-box')].find(x=>x.getBoundingClientRect().width>0)`, 'input box', 60000);
    await sleep(1500);
    return sid;
  }
  // 第一次：「添加服务器…」→ 要密码的服务器 → 认证失败出密码框 →「帮我配免密」→ 逐项打勾 → 创建。
  async function createRemoteSessionAdd() {
    await openLauncherCodeAgent();
    await until(remoteVisible('where'), '「运行在」一行可见', 20000);
    const localShot = await shot('启动中心-选本机-1440x900');
    const localView = await cdp.eval(`({where:document.querySelector('[data-remote="where"]')?.value, panelHidden:!!document.getElementById('new-session-remote-panel')?.hidden,
      remoteOption:!!document.querySelector('#new-session-run-mode option[value="remote"]'), dirRowShown:!document.querySelector('[data-f1-row="dir"]')?.hidden,
      whereRowAfterDir:(()=>{const rows=[...document.querySelectorAll('[data-f1-row]')].map(r=>r.dataset.f1Row);return rows.indexOf('where')===rows.indexOf('dir')+1;})()})`);
    record('0-默认本机、运行方式没有远程一档、「运行在」紧挨工作目录', localView.where === 'local' && localView.panelHidden && !localView.remoteOption && localView.dirRowShown && localView.whereRowAfterDir,
      { ...localView, file: localShot });
    await pickWhere(`o.value==='add'`);
    await until(`!document.getElementById('new-session-remote-panel')?.hidden`, '远程填写区');
    const addView = await cdp.eval(`({target:${remoteVisible('target')}, runModeHidden:!(document.getElementById('new-session-run-mode-field')?.getBoundingClientRect().width>0),
      dirRowHidden:!!document.querySelector('[data-f1-row="dir"]')?.hidden,
      model:(document.getElementById('new-session-model-remote')?.getBoundingClientRect().width>0)&&document.getElementById('new-session-model-remote').textContent})`);
    await typeInto('[data-remote="target"]', PW_TARGET);
    await typeInto('[data-remote="dir"]', PW_DIR);
    await click('[data-remote="check"]');
    const pressedText = await remoteText('check');
    await until(`document.querySelector('[data-remote="steps"] [data-step="login"]')?.dataset.state==='fail'`, '登录一步打叉', 30000);
    await until(remoteVisible('password'), '就地出密码框', 5000);
    const deniedShot = await shot('启动中心-添加服务器-认证失败出密码框-1440x900');
    const setupNote = await remoteText('setup-note');
    const states1 = await stepStates();
    record('1-添加服务器→检查失败（认证）→就地出密码框', /检查中/.test(pressedText) && states1.login === 'fail' && /不会保存/.test(setupNote)
      && addView.target && addView.runModeHidden && addView.dirRowHidden && addView.model === '用服务器默认模型',
      { pressedText, states: states1, setupNote, addView, file: deniedShot });
    // 配免密：输密码点按钮，立刻变「配置中…」，之后自动重新检查。
    await typeInto('[data-remote="password"]', PASSWORD);
    await click('[data-remote="setup-key"]');
    const setupPressed = await remoteText('setup-key');
    const pwCleared = await cdp.eval(`document.querySelector('[data-remote="password"]').value===''`);
    let setupOk = false, setupDetail = '';
    try {
      await until(`${allStepsPassed} || (!document.querySelector('[data-remote="setup-key"]').disabled && /失败|不对|不支持|超时|没找到|不允许|验证码/.test(document.querySelector('[data-remote="setup-status"]')?.textContent||''))`, '配免密终态', 90000);
      setupOk = await cdp.eval(allStepsPassed);
      setupDetail = await remoteText('setup-status');
    } catch (error) { setupDetail = error.message; }
    const keyInstalled = WSL ? setupOk : fs.existsSync(path.join(stand.remoteHome, '.ssh', 'authorized_keys'));
    record('2-帮我配免密→自动重新检查', setupOk && /配置中/.test(setupPressed) && pwCleared && keyInstalled,
      { setupPressed, pwCleared, keyInstalled, setupDetail: setupDetail.slice(0, 200), states: await stepStates() });
    if (!setupOk) {
      // 后端一键配免密没走通时：改用免密的那台继续后面的流程（上一步已记为不通过，见报告）。
      report.notes.push('配免密没走通，改用 me@good.test 继续：' + setupDetail.slice(0, 200));
      await typeInto('[data-remote="target"]', 'me@good.test');
      await click('[data-remote="check"]');
      await until(allStepsPassed, '逐项打勾', 30000);
    }
    await until(`/已连通/.test(document.querySelector('[data-remote="status"]').textContent)`, '连通', 30000);
    await sleep(800);
    const okText = await remoteText('status');
    const installedDetail = await cdp.eval(`document.querySelector('[data-remote="steps"] [data-step="installed"]')?.textContent||''`);
    const dirValue = await cdp.eval(`document.querySelector('[data-remote="dir"]').value`);
    const target = setupOk ? PW_TARGET : 'me@good.test';
    const okShot = await shot('启动中心-选服务器-逐项打勾-1440x900');
    const passView = await cdp.eval(`({where:document.querySelector('[data-remote="where"]').value, label:document.querySelector('[data-remote="where"]').selectedOptions[0]?.textContent, passwordShown:${remoteVisible('password')}})`);
    record('3-检查通过逐项打勾并记进最近', /已连通/.test(okText) && /1\.26\d\d/.test(installedDetail) && (WSL ? /\/proj$/ : /\/proj dir$/).test(dirValue) && /^h\d+$/.test(passView.where) && !passView.passwordShown,
      { okText, installedDetail, dirValue, states: await stepStates(), passView, file: okShot });
    const sid = await submitAndWait();
    return { sid, dirValue, target };
  }
  // 再次：重开启动中心，「运行在」下拉里直接选上次那台（选中即自动检查），通过后创建。
  async function createRemoteSessionRecent(target, { beforeSubmit } = {}) {
    await openLauncherCodeAgent();
    const label = await pickWhere(`/^h\\d+$/.test(o.value)&&o.textContent.includes(${JSON.stringify(target)})`);
    await until(allStepsPassed, '选中即自动检查并打勾', 30000);
    const dirValue = await cdp.eval(`document.querySelector('[data-remote="dir"]').value`);
    if (beforeSubmit) await beforeSubmit();
    const sid = await submitAndWait();
    return { sid, dirValue, label };
  }

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'codeagent-remote-ssh', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Runtime.evaluate', { expression: "localStorage.setItem('hub.launch.f1.advOpen','1')" }); // 本用例要点高级区控件：先展开「高级设置」（12-16 精简后默认收起）
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
    await until('!!window.WorkspaceController', 'hub ready', 60000);
    await sleep(2000);

    // 崩溃对照（REMOTE_E2E_LOCAL_CONTROL=1）：不碰远程，只做「本机 Lite 会话 + 后台终端 → 关会话 → 4 秒后再开一个」两轮，看 Hub 会不会原生崩溃。
    if (process.env.REMOTE_E2E_LOCAL_CONTROL === '1') {
      for (const round of [1, 2]) {
        await cdp.eval('window.WorkspaceController?.openNewSessionModal?.({})');
        await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 20000);
        await sleep(800);
        await click('.new-session-option[data-kind="codeagent"]');
        await until('document.getElementById("new-session-run-mode")?.value === "serve"', 'default Card mode');
        await sleep(600);
        const ids = await cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');return (Array.isArray(l)?l:l.sessions||[]).map(s=>s.id);})()`);
        await click('#new-session-submit');
        const lsid = await until(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(s=>!${JSON.stringify(ids)}.includes(s.id));return s?s.id:null;})()`, 'lite created', 60000);
        await sleep(2000);
        await sendText('本机你好' + round);
        await pageHas('收到：本机你好' + round, 40000);
        const argsBefore = fs.existsSync(stand.argsLog) ? fs.readFileSync(stand.argsLog, 'utf8').split('\n').filter(l => /--server-url/.test(l)).length : 0;
        await click('#btn-backstage');
        await untilFn(() => fs.existsSync(stand.argsLog) && fs.readFileSync(stand.argsLog, 'utf8').split('\n').filter(l => /--server-url/.test(l)).length > argsBefore, '后台终端启动', 30000);
        await sleep(1500);
        await click('#btn-backstage');
        await sleep(800);
        await cdp.eval(`require('electron').ipcRenderer.invoke('close-session', ${JSON.stringify(lsid)})`);
        await sleep(4000);
        await cdp.eval('window.WorkspaceController?.openNewSessionModal?.({})');
        await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher again', 20000);
        await sleep(20000);
        const alive = await cdp.eval('1+1').then(v => v === 2).catch(() => false);
        record(`C${round}-本机会话+后台终端→关会话→4 秒后再开`, alive, { file: await shot(`C${round}-对照-1440x900`) });
        await key('Escape', 'Escape', 27);
        await sleep(500);
      }
      return;
    }

    const { sid, dirValue, target } = await createRemoteSessionAdd();
    const info = await getSession(sid);
    record('3b-创建远程会话（不带密码）', info?.codeagentRunMode === 'serve' && info?.codeagentRemote?.target === target && info.codeagentRemote.dir === dirValue
      && !JSON.stringify(info.codeagentRemote).includes(PASSWORD),
      { runMode: info?.codeagentRunMode, remote: info?.codeagentRemote });

    // 卡片收发一轮
    await sendText('你好远程');
    await pageHas('收到：你好远程', 40000);
    record('4-卡片收发一轮', true, { file: await shot('4-卡片收发一轮-1440x900') });
    if (WSL) {
      await cdp.eval(`require('electron').ipcRenderer.invoke('close-session', ${JSON.stringify(sid)})`);
      let left = '';
      for (let i = 0; i < 40 && left !== '0'; i += 1) { await sleep(500); left = wslServeCount(); }
      record('W-关会话后服务器上不留 serve 进程', left === '0', { left });
      const keyDir = path.join(env.AI_HUB_SSH_HOME, '.ssh');
      record('W-钥匙与已知主机只在隔离目录', fs.existsSync(path.join(keyDir, 'id_ed25519')) && fs.existsSync(path.join(keyDir, 'known_hosts')), { keyDir });
      return;
    }

    // 二分（REMOTE_E2E_SKIP_BACKSTAGE=1）：不开「后台」终端，看 9b 崩溃是否还在。
    if (process.env.REMOTE_E2E_SKIP_BACKSTAGE !== '1') {
    // 「后台」：本机 CodeAgent 以 --server-url 连本地转发口、--server-dir 是远端目录
    await click('#btn-backstage');
    await untilFn(() => fs.existsSync(stand.argsLog) && /--server-url/.test(fs.readFileSync(stand.argsLog, 'utf8')), '后台终端启动', 30000);
    const termArgs = fs.readFileSync(stand.argsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(a => a.includes('--server-url'));
    const f5 = await shot('5-后台终端-1440x900');
    record('5-后台接终端', /^http:\/\/127\.0\.0\.1:\d+$/.test(termArgs[termArgs.indexOf('--server-url') + 1]) && termArgs[termArgs.indexOf('--server-dir') + 1] === dirValue,
      { serverUrl: termArgs[termArgs.indexOf('--server-url') + 1], serverDir: termArgs[termArgs.indexOf('--server-dir') + 1], file: f5 });
    await click('#btn-backstage');
    await sleep(800);
    }

    // 断线一次：自动重连，再问一轮
    const firstSsh = dropCurrent();
    await untilFn(() => liveSsh().some(r => !firstSsh.includes(r.ssh)), '自动重连出新 ssh', 40000);
    await sleep(3000);
    await sendText('重连后再问');
    await pageHas('收到：重连后再问', 60000);
    record('6-断线自动重连后继续', true, { droppedSsh: firstSsh, file: await shot('6-断线自动重连后继续-1440x900') });

    // 生成中断线：一轮正在跑（假 serve「沉默」剧本挂着不结束）时断开 → 自动重连 → 这一轮收起、不卡「工作中」→ 接着问能答
    await sendText('沉默一下');
    await untilFn(async () => (await getSession(sid))?.status === 'running', '这一轮在跑', 30000);
    const midSsh = dropCurrent();
    await pageHas('正在重连（第 1/3 次', 20000).catch(() => {});
    const f6r = await shot('6r-生成中断线正在重连-1440x900');
    await untilFn(() => liveSsh().some(r => !midSsh.includes(r.ssh)), '生成中断线后自动重连出新 ssh', 40000);
    await untilFn(async () => { const s = await getSession(sid); return s?.status !== 'running' && s?.nativeRuntime?.connection === 'connected'; }, '这一轮收起、重新接上', 60000);
    await sleep(1500);
    await sendText('生成中断后再问');
    await pageHas('收到：生成中断后再问', 60000);
    record('6b-生成中断线→自动重连→接着答', true, { files: [f6r, await shot('6b-生成中断线后接着答-1440x900')] });

    // 再断且网络一直不通：卡片显示「正在重连（第 N 次）」，重拨用尽进终态 +「核对连接」
    fs.writeFileSync(path.join(ctrl, 'drop-all'), '');
    dropCurrent();
    await pageHas('正在重连（第 1/3 次', 20000);
    record('7a-断线期间显示正在重连', true, { file: await shot('7a-正在重连-1440x900') });
    await until(`[...document.querySelectorAll('.composer-status-action')].some(b=>b.getBoundingClientRect().width>0&&/核对连接|重连/.test(b.textContent))`, '断开终态按钮', 60000);
    const statusText = await cdp.eval(`[...document.querySelectorAll('.composer-status, .composer-status-text, .native-dismissible-notice, .codex-native-error')].map(x=>x.innerText).join(' | ').slice(0,300)`);
    const workingNow = (await getSession(sid))?.status;
    const f7 = await shot('7-再断终态-1440x900');
    record('7-再断进终态不留工作中', workingNow !== 'running' && /远程连接已断开|连接已断开/.test(await cdp.eval('document.body.innerText')), { status: workingNow, statusText, file: f7 });

    // 网络恢复后点「核对连接」：重建会话、重新拨 ssh、接回原对话
    fs.rmSync(path.join(ctrl, 'drop-all'), { force: true });
    await click('.composer-status-action');
    await until(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(s=>s.id===${JSON.stringify(sid)});return s&&s.nativeRuntime&&s.nativeRuntime.connection==='connected';})()`, '重新接上', 60000);
    await sleep(1500);
    await sendText('核对后再问');
    await pageHas('收到：核对后再问', 60000);
    record('8-核对连接后继续', true, { file: await shot('8-核对连接后继续-1440x900') });

    // 关闭会话：ssh 与远端 serve 都退出
    const pidsBeforeClose = servePids().map(r => r.pid);
    await cdp.eval(`require('electron').ipcRenderer.invoke('close-session', ${JSON.stringify(sid)})`);
    const closedOk = await untilFn(() => liveSsh().length === 0 && pidsBeforeClose.every(pid => !alive(pid)), '关闭后进程退出', 30000).then(() => true).catch(() => false);
    record('9-关闭后 ssh 与远端 serve 都退出', closedOk, { servePids: pidsBeforeClose.map(pid => [pid, alive(pid)]), liveSsh: liveSsh().map(r => r.ssh) });

    // 首连就失败（检查通过后网络断了）→ 终态 +「核对连接」→ 网络恢复后点它 → 仍是远程会话（不落本机），再问一轮
    const first = await createRemoteSessionRecent(target, { beforeSubmit: async () => fs.writeFileSync(path.join(ctrl, 'drop-all'), '') });
    record('9c-重开下拉直接选上次的服务器', /proj dir/.test(first.dirValue), { label: first.label, dirValue: first.dirValue });
    await until(`[...document.querySelectorAll('.composer-status-action')].some(b=>b.getBoundingClientRect().width>0&&/核对连接|重连/.test(b.textContent))`, '首连失败终态按钮', 90000);
    const f9a = await shot('9a-首连失败终态-1440x900');
    fs.rmSync(path.join(ctrl, 'drop-all'), { force: true });
    await click('.composer-status-action');
    await until(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(s=>s.id===${JSON.stringify(first.sid)});return s&&s.nativeRuntime&&s.nativeRuntime.connection==='connected';})()`, '首连失败后核对连接接上', 90000);
    const firstInfo = await getSession(first.sid);
    await sleep(1500);
    await sendText('首连失败后再问');
    await pageHas('收到：首连失败后再问', 60000);
    record('9b-首连失败→核对连接→仍是远程', firstInfo?.codeagentRemote?.target === target && firstInfo?.codeagentRunMode === 'serve' && liveSsh().length > 0,
      { remote: firstInfo?.codeagentRemote, runMode: firstInfo?.codeagentRunMode, liveSsh: liveSsh().length, files: [f9a, await shot('9b-首连失败后核对连接仍远程-1440x900')] });
    await cdp.eval(`require('electron').ipcRenderer.invoke('close-session', ${JSON.stringify(first.sid)})`);
    await untilFn(() => liveSsh().length === 0, '首连会话关闭后 ssh 退出', 30000).catch(() => {});

    // 周边：重开启动中心，默认「本机」、运行方式不是远程；本机 Lite 照常收发
    await openLauncherCodeAgent();
    const mode = await runModeValue();
    const panelHidden = await cdp.eval(`!!document.getElementById('new-session-remote-panel')?.hidden`);
    const whereValue = await cdp.eval(`document.querySelector('[data-remote="where"]')?.value`);
    record('10-重开默认本机、运行方式不变', mode !== 'remote' && panelHidden && whereValue === 'local', { mode, whereValue, panelHidden, file: await shot('10-重开启动中心-1440x900') });
    await cdp.eval(`document.querySelector('.modal-close, #new-session-cancel')?.click?.()`).catch(() => {});
    await key('Escape', 'Escape', 27);
    await sleep(500);
    // 和用户一样重开启动中心、点 CodeAgent（等它真被选中，免得建成上次选的别的种类）。
    await openLauncherCodeAgent();
    await until('document.getElementById("new-session-run-mode")?.value === "serve"', 'default Card mode');
    const before = await cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');return (Array.isArray(l)?l:l.sessions||[]).map(s=>s.id);})()`);
    await click('#new-session-submit');
    const liteSid = await until(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(s=>!${JSON.stringify(before)}.includes(s.id));return s?s.id:null;})()`, 'lite created', 60000);
    await sleep(2000);
    await sendText('本机你好');
    await pageHas('收到：本机你好', 40000);
    const liteInfo = await getSession(liteSid);
    record('11-本机 Lite 照常收发', !liteInfo?.codeagentRemote, { remote: liteInfo?.codeagentRemote || null, file: await shot('11-本机Lite照常-1440x900') });
  } catch (error) {
    report.notes.push('中断：' + error.message);
    console.error(error);
    try { if (cdp) await shot('失败现场'); } catch { /* 无 */ }
  } finally {
    // Hub 主进程日志尾部留档（定位断线 / 重连问题用）。
    try { if (hub?.log) fs.writeFileSync(path.join(out, STAMP + 'hub-log.txt'), hub.log().join('\n')); } catch { /* 无 */ }
    try { if (hub) await gracefulQuit(hub); } catch (e) { report.notes.push('gracefulQuit: ' + e.message); }
    // 用例结束：按假 serve 自己登记的 pid 收尾（不按命令行匹配）。
    for (const r of servePids()) for (const pid of [r.pid, r.child]) { if (pid && alive(pid)) { report.notes.push('收尾残留 pid ' + pid); try { process.kill(pid); } catch { /* 已退出 */ } } }
    report.finishedAt = new Date().toISOString();
    const file = path.join(out, STAMP + 'report.json');
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    const failed = report.results.filter(r => !r.ok).length;
    console.log(`结果：${report.results.length - failed}/${report.results.length} 通过；报告 ${file}`);
    process.exitCode = failed || report.notes.some(n => n.startsWith('中断')) ? 1 : 0;
  }
}

main();
