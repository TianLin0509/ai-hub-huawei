'use strict';
// 远程 CodeAgent（SSH 试点）真实界面验收（2026-12-05）：隔离数据目录 + 空 HOME + 隐藏窗口的真实 AI Hub。
// 远端用替身：假 ssh（tests/fixtures/ssh-fake，本机开 -L 转发、Git Bash 执行远端命令）+ 假 serve（脚本会话）。
// 用户路径：启动中心选 CodeAgent → 运行方式点「远程（SSH，试点）」→ 填服务器与目录 → 「检查连接」（先演示认证失败，再连通）
//   → 创建会话 → 卡片收发一轮 → 点「后台」接终端 → 断线一次（自动重连，再问一轮）→ 再断且网络不通（「正在重连（第 N 次）」→ 重拨用尽进终态 +「核对连接」）
//   → 点「核对连接」重新接上再问一轮 → 关闭会话后 ssh 与远端 serve 都退出；周边：重开启动中心默认运行方式不变、本机 Lite 会话照常收发。
// 用法：node tests/e2e-codeagent-remote-ssh-cdp.js（截图与报告写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/codeagent-remote-ssh）
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/codeagent-remote-ssh');
const STAMP = process.env.REMOTE_E2E_STAMP || '20261205-m4-remote-';
const posix = p => p.split(path.sep).join('/');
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
    // 断线重连退避缩短到 1→2 秒、最多 3 次（默认 3→30 秒、6 次），验收不用等两分钟。
    AI_HUB_REMOTE_RECONNECT_MS: '1000,2000,3',
    FAKE_SSH_PATH: posix(stand.bin), FAKE_SSH_HOME: stand.remoteHome, FAKE_SSH_CTRL: ctrl, FAKE_SSH_LOG: path.join(root, 'ssh.log'), FAKE_SSH_SERVE_LOG: stand.serveLog,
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
    const file = path.join(out, STAMP + name + '.png');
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
  async function createRemoteSession({ beforeSubmit } = {}) {
    await openLauncherCodeAgent();
    // 运行方式是下拉（选项多时）或分段按钮：两种都按用户能看到的那个选。
    await until(`(()=>{const o=document.querySelector('#new-session-run-mode option[value="remote"]');return !!o&&!o.hidden;})()`, '远程选项');
    const seg = await cdp.eval(`!!document.querySelector('.lcc-seg[data-for="new-session-run-mode"]:not([hidden]) [data-lcc-value="remote"]')`);
    if (seg) await click('.lcc-seg[data-for="new-session-run-mode"] [data-lcc-value="remote"]');
    else await cdp.eval(`(()=>{const s=document.getElementById('new-session-run-mode');s.value='remote';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await until(`!document.getElementById('new-session-remote-panel')?.hidden`, '远程填写区');
    // 先演示一次认证失败（同事最常见的第一步问题）。
    await typeInto('[data-remote="target"]', 'me@denied.test');
    await typeInto('[data-remote="dir"]', '~/proj dir');
    await click('[data-remote="check"]');
    const pressedText = await cdp.eval(`document.querySelector('[data-remote="check"]').textContent`);
    await until(`/认证失败/.test(document.querySelector('[data-remote="status"]').textContent)`, '认证失败提示', 30000);
    const deniedHint = await cdp.eval(`document.querySelector('[data-remote="hint"]').textContent`);
    const f1 = await shot('1-检查连接-认证失败-1440x900');
    record('1-预检认证失败给人话与下一步', /ssh-keygen/.test(deniedHint) && /检查中/.test(pressedText), { pressedText, deniedHint: deniedHint.slice(0, 80), file: f1 });
    await typeInto('[data-remote="target"]', 'me@good.test');
    await click('[data-remote="check"]');
    await until(`/已连通/.test(document.querySelector('[data-remote="status"]').textContent)`, '连通', 30000);
    const okText = await cdp.eval(`document.querySelector('[data-remote="status"]').textContent`);
    const dirValue = await cdp.eval(`document.querySelector('[data-remote="dir"]').value`);
    const f2 = await shot('2-检查连接-已连通-1440x900');
    record('2-预检连通并解析目录', /1\.2615/.test(okText) && /\/proj dir$/.test(dirValue), { okText, dirValue, file: f2 });
    const before = await cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');return (Array.isArray(l)?l:l.sessions||[]).map(s=>s.id);})()`);
    if (beforeSubmit) await beforeSubmit();
    await click('#new-session-submit');
    const sid = await until(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(s=>!${JSON.stringify(before)}.includes(s.id));return s?s.id:null;})()`, 'session created', 60000);
    await until(`!![...document.querySelectorAll('.floating-input-box')].find(x=>x.getBoundingClientRect().width>0)`, 'input box', 60000);
    await sleep(1500);
    return { sid, dirValue };
  }

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'codeagent-remote-ssh', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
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

    const { sid, dirValue } = await createRemoteSession();
    const info = await getSession(sid);
    record('3-创建远程会话', info?.codeagentRunMode === 'serve' && info?.codeagentRemote?.target === 'me@good.test' && info.codeagentRemote.dir === dirValue,
      { runMode: info?.codeagentRunMode, remote: info?.codeagentRemote });

    // 卡片收发一轮
    await sendText('你好远程');
    await pageHas('收到：你好远程', 40000);
    record('4-卡片收发一轮', true, { file: await shot('4-卡片收发一轮-1440x900') });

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
    const first = await createRemoteSession({ beforeSubmit: async () => fs.writeFileSync(path.join(ctrl, 'drop-all'), '') });
    await until(`[...document.querySelectorAll('.composer-status-action')].some(b=>b.getBoundingClientRect().width>0&&/核对连接|重连/.test(b.textContent))`, '首连失败终态按钮', 90000);
    const f9a = await shot('9a-首连失败终态-1440x900');
    fs.rmSync(path.join(ctrl, 'drop-all'), { force: true });
    await click('.composer-status-action');
    await until(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(s=>s.id===${JSON.stringify(first.sid)});return s&&s.nativeRuntime&&s.nativeRuntime.connection==='connected';})()`, '首连失败后核对连接接上', 90000);
    const firstInfo = await getSession(first.sid);
    await sleep(1500);
    await sendText('首连失败后再问');
    await pageHas('收到：首连失败后再问', 60000);
    record('9b-首连失败→核对连接→仍是远程', firstInfo?.codeagentRemote?.target === 'me@good.test' && firstInfo?.codeagentRunMode === 'serve' && liveSsh().length > 0,
      { remote: firstInfo?.codeagentRemote, runMode: firstInfo?.codeagentRunMode, liveSsh: liveSsh().length, files: [f9a, await shot('9b-首连失败后核对连接仍远程-1440x900')] });
    await cdp.eval(`require('electron').ipcRenderer.invoke('close-session', ${JSON.stringify(first.sid)})`);
    await untilFn(() => liveSsh().length === 0, '首连会话关闭后 ssh 退出', 30000).catch(() => {});

    // 周边：重开启动中心，默认运行方式不是远程；本机 Lite 照常收发
    await openLauncherCodeAgent();
    const mode = await runModeValue();
    const panelHidden = await cdp.eval(`!!document.getElementById('new-session-remote-panel')?.hidden`);
    record('10-默认运行方式不变', mode !== 'remote' && panelHidden, { mode, panelHidden, file: await shot('10-重开启动中心-1440x900') });
    await cdp.eval(`document.querySelector('.modal-close, #new-session-cancel')?.click?.()`).catch(() => {});
    await key('Escape', 'Escape', 27);
    await sleep(500);
    await cdp.eval('window.WorkspaceController?.openNewSessionModal?.({})');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 20000);
    await sleep(800);
    await click('.new-session-option[data-kind="codeagent"]');
    await until('document.getElementById("new-session-run-mode")?.value === "serve"', 'default Card mode');
    await sleep(600);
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
