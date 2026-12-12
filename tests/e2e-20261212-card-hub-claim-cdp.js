'use strict';
// C24（2026-12-12）卡片会话里跑 hub 命令的身份认领，真实界面验收：隔离数据目录 + 空 HOME + 隐藏窗口的真实 AI Hub，
// CodeAgent 用替身 serve（tests/fixtures/codeagent-serve-fake，SERVE_FAKE_SHELL=1：收到「RUN-SHELL: <命令>」就由 serve 进程
// 用 Git Bash 执行，进程形状同真机工具调用：Hub → cmd(serve 外层) → codeagent.cmd → serve → bash → hub(sh) → Hub 程序当 Node 跑 hub.js）。
// 用户路径：启动中心点 CodeAgent 卡片模式 → 创建会话 → 会话里执行 hub sessions --hub-session <本会话号>，应返回会话列表；
// 对照：不带会话号（只开一个结构化会话时 Hub 也能认出）。认领失败时 Hub 日志里的 [serve-claim] 诊断行写进报告。
// 用法：node tests/e2e-20261212-card-hub-claim-cdp.js（报告写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/card-hub-claim）
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/card-hub-claim');
const BASH = process.env.SERVE_FAKE_BASH || 'C:\\Program Files\\Git\\bin\\bash.exe';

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
  const js = path.join(dir, 'codeagent-standin-claim.js');
  fs.writeFileSync(js, `'use strict';
if (process.argv[2] === 'serve') {
  process.env.SERVE_FAKE_SESSION = '1';
  process.env.SERVE_FAKE_SHELL = '1';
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
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-card-claim-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'work');
  for (const dir of [home, data, work, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'codeagent')]) fs.mkdirSync(dir, { recursive: true });
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    AI_HUB_CODEAGENT_COMMAND: writeStandIn(root), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'),
    [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    SERVE_FAKE_BASH: BASH, SERVE_FAKE_PROMPT_LOG: path.join(root, 'prompts.jsonl'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const report = { startedAt: new Date().toISOString(), root, checks: {}, runs: [] };
  let hub, cdp;
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) { try { last = await cdp.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(250); }
    throw new Error('Timed out: ' + label + ' (' + String(last).slice(0, 200) + ')');
  };
  async function click(selector) {
    const point = await cdp.eval(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].filter(x=>x.getBoundingClientRect().width>0).pop();if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  const INPUT = '.terminal-panel.active .floating-input-box, .floating-input-box';
  const visibleInput = `[...document.querySelectorAll('.floating-input-box')].find(x=>x.getBoundingClientRect().width>0)`;
  async function sendText(text) {
    await click(INPUT); await sleep(150);
    await cdp.send('Input.insertText', { text }); await sleep(200);
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  }
  // 发一条 RUN-SHELL，等第 n 个 SHELL-END 出现，取这一段输出。
  async function runShell(command, n) {
    await sendText('RUN-SHELL: ' + command);
    const text = await until(`(()=>{const t=document.body.innerText;const all=[...t.matchAll(/SHELL-EXIT (-?\\d+) SHELL-OUT ([\\s\\S]*?) SHELL-END/g)];return all.length>=${n}?all[${n - 1}][0]:null;})()`, 'shell ' + n, 90000);
    const claimLog = (hub.log ? hub.log() : []).filter(l => /serve-claim/.test(l)).slice(-3).map(l => String(l).slice(0, 6000));
    report.runs.push({ command, text: text.slice(0, 2000), claimLog });
    return text;
  }

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'card-hub-claim', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController?.openNewSessionModal', 'renderer ready', 60000);
    await sleep(1500);
    const before = new Set(await cdp.eval('[...sessions.keys()]'));
    await cdp.eval('window.WorkspaceController?.openNewSessionModal?.({})');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 20000);
    await sleep(800);
    await until('!!document.querySelector(".new-session-option[data-kind=\\"codeagent\\"]")', 'codeagent tile');
    await click('.new-session-option[data-kind="codeagent"]');
    await sleep(600);
    await cdp.eval(`(()=>{const s=document.querySelector('#new-session-run-mode');if(s&&s.value!=='serve'){s.value='serve';s.dispatchEvent(new Event('change',{bubbles:true}));}return s?s.value:null;})()`);
    await sleep(400);
    await cdp.eval(`(()=>{const i=document.querySelector('#new-session-cwd, #new-session-menu input[name="cwd"], #new-session-menu .new-session-cwd input');if(i){i.value=${JSON.stringify(work)};i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new Event('change',{bubbles:true}));}return !!i;})()`);
    await click('#new-session-submit');
    await until(`!!(${visibleInput})`, 'input box', 60000);
    const sid = (await cdp.eval('[...sessions.keys()]')).find(id => !before.has(id));
    report.sid = sid;
    report.runMode = await cdp.eval(`(sessions.get(${JSON.stringify(sid)})||{}).codeagentRunMode||null`);
    await sleep(1500);

    const a = await runShell(`hub sessions --hub-session ${sid}`, 1);
    report.checks.withSid = /"sessions"/.test(a) && !/校验失败/.test(a); // 列表不含发起会话自己
    const b = await runShell('hub sessions', 2);
    report.checks.withoutSid = /"sessions"/.test(b) && !/校验失败/.test(b);
    // 真机 CodeAgent 的 Bash 工具把命令包在复合命令里（黄区 12-12 诊断：bash 先 fork 再 exec hub），这里用「; true」逼出同样的 fork。
    const c = await runShell(`hub sessions --hub-session ${sid}; true`, 3);
    report.checks.forkedWithSid = /"sessions"/.test(c) && !/校验失败/.test(c);
    report.checks.serve = report.runMode === 'serve';
    report.ok = Object.values(report.checks).every(Boolean);
  } catch (error) {
    report.ok = false; report.error = error.stack || error.message;
    try { report.bodyTail = String(await cdp.eval('document.body.innerText')).replace(/\s+/g, ' ').slice(-2500); } catch { /* 页面拿不到就算了 */ }
    try { report.prompts = fs.readFileSync(path.join(root, 'prompts.jsonl'), 'utf8').slice(-2000); } catch { report.prompts = null; }
  } finally {
    report.hubLogClaim = (hub && hub.log ? hub.log() : []).filter(l => /serve-claim|hub-identity|hub-cli/.test(l)).slice(-10).map(l => String(l).slice(0, 6000));
    try { if (hub) await gracefulQuit(hub); } catch (e) { report.quitError = e.message; }
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, '20261212-c24-card-hub-claim-report.json'), JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify({ ok: report.ok, checks: report.checks, sid: report.sid, runMode: report.runMode, runs: report.runs.map(r => r.text.slice(0, 300)), error: report.error ? String(report.error).split('\n')[0] : undefined }));
  if (!report.ok) process.exitCode = 1;
}
main();
