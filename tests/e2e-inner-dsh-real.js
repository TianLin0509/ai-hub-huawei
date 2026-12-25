'use strict';
// 真机整机用例：这台电脑只装了用户自己的 DSH（客户端 / 压缩包 / 源码），全新数据目录的隔离 Hub 打开就认出来，
// 点启动窗口里的 DSH 新建会话，发一条消息收到回复。模型走绿区电脑上原本登录着的公司账号（指向原目录，不复制；tests/helpers/codeagent-login-dir.js）。
//   node tests/e2e-inner-dsh-real.js --live --codeagent-config <用户目录>\.cac --on-test-machine [--exe <打包版 exe>] [--node-dir <Node 24 目录>] [--out <产物目录>] [--label <名字>]
// 只报告各阶段结果；认出并收到回复退出 0，否则退出 1。装、卸 DSH 由调用方做。
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : ''; };
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
async function wait(fn, label, ms = 30000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) { const value = await fn(); if (value) return value; }
  throw Error('等超时：' + label);
}

async function main() {
  if (!process.argv.includes('--live')) throw Error('要在获准的测试机上加 --live');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-dsh-live-')), dataDir = path.join(root, 'data'), work = path.join(root, 'work');
  for (const dir of [dataDir, work]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ acp: { companyApi: { backend: 'proxy', model: 'deepseek-v4.1-flash-1017' } } }));
  const out = arg('--out') || path.join(root, 'out'); fs.mkdirSync(out, { recursive: true });
  const result = { label: arg('--label'), step: '启动' };
  const nodeDir = arg('--node-dir');
  let hub, cdp;
  const shot = async name => { try { const r = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 45 }); fs.writeFileSync(path.join(out, `${result.label || 'run'}-${name}.jpg`), Buffer.from(r.data, 'base64')); } catch { /* 截图失败不影响结论 */ } };
  try {
    const t0 = Date.now();
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), windowMode: 'hidden', label: 'inner-dsh', ...(arg('--exe') ? { executablePath: arg('--exe') } : {}),
      extraEnv: { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_PREWARM: '0', ...codeAgentLogin.hubEnv(dataDir), CLAUDE_HUB_COMPANY_ASSISTANT: '0', AI_HUB_E2E_REAL_DSH: '1',
        CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'), AI_HUB_CLI_TOOLS_DIR: path.join(root, 'tools'),
        ...(nodeDir ? { PATH: nodeDir + path.delimiter + (process.env.PATH || process.env.Path) } : {}) } });
    cdp = await wait(() => connectFirstPage(hub, t => /index\.html/.test(t.url)).catch(() => null), '主窗口', 90000);
    const ev = expr => cdp.eval(expr, { timeoutMs: 120000 });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait(() => ev('!!window.WorkspaceController && !!window.LaunchF1'), '界面就绪', 60000);
    result.windowMs = Date.now() - t0;
    result.step = '识别';
    const located = await wait(() => ev(`require('electron').ipcRenderer.invoke('harness:peek-all').then(r=>{const d=(r?.value||r)?.dsh;return d&&d.verdict?{verdict:d.verdict,reason:d.reason,version:d.chosen?.version,ms:d.durationMs}:null})`), 'DSH 识别结论', 45000);
    result.located = located;
    await ev(`window.WorkspaceController.openNewSessionModal({kind:'deepseek-acp'})`);
    await wait(() => ev(`document.querySelector('.new-session-option[data-kind="deepseek"]')?.dataset.harness`), '启动窗口 DSH 状态', 30000);
    result.cardInstalled = await ev(`document.querySelector('.new-session-option[data-kind="deepseek"]').dataset.installed`);
    await wait(() => ev(`/可用|未安装/.test(document.getElementById('lc-f1-status')?.innerText||'')`), '状态行', 60000).catch(() => {});
    result.status = await ev(`document.getElementById('lc-f1-status')?.innerText||''`);
    result.head = await ev(`document.querySelector('#lc-f1-title small')?.innerText||''`);
    await shot('launch');
    if (located.verdict !== 'ok') return;
    result.step = '新建会话';
    await ev('window.__prior=new Set(sessions.keys());true');
    await wait(() => ev(`(()=>{const b=document.getElementById('new-session-submit');return !!b&&!b.disabled})()`), '创建按钮可点', 60000);
    const t1 = Date.now();
    await ev(`document.getElementById('new-session-submit').click();true`);
    const sid = JSON.stringify(await wait(() => ev('[...sessions.keys()].find(id=>!window.__prior.has(id))'), '会话出现', 70000));
    await ev(`selectSession(${sid});true`);
    result.session = await wait(() => ev(`(()=>{const s=sessions.get(${sid});return s&&{kind:s.kind,backend:s.runtimeBackend,model:s.currentModel?.id}})()`), '会话信息');
    result.step = '发消息';
    const text = '计算 137 乘以 23。只回答数字，不调用工具、不读写文件。';
    result.sent = await wait(() => ev(`require('electron').ipcRenderer.invoke('session:send-prompt',{sessionId:${sid},text:${JSON.stringify(text)}}).then(r=>!!r&&r.ok!==false).catch(()=>false)`), '消息送出', 60000);
    result.step = '等回复';
    result.reply = await wait(() => ev(`/(?:^|[^0-9])3,?151(?:[^0-9]|$)/.test(document.querySelector('#msg-overlay')?.innerText||'')`), '回复', 150000);
    result.replyMs = Date.now() - t1; result.step = '完成';
    await shot('reply');
  } catch (error) {
    result.error = String(error.message).slice(0, 300); await shot('error');
    result.screen = String(await cdp?.eval(`(document.querySelector('#msg-overlay')?.innerText||document.body.innerText).slice(-700)`).catch(() => '') || '');
  } finally {
    let quitOk = true;
    try { if (hub) { await gracefulQuit(hub); if (hub.isAlive && hub.isAlive()) throw Error('还活着'); } } catch { quitOk = false; }
    const done = codeAgentLogin.finish({ dataDir, quitOk });
    result.quitOk = quitOk; result.accountUntouched = done.settingsUnchanged; result.dshHomeCreated = fs.existsSync(path.join(os.homedir(), '.dsh'));
    console.log('INNER_DSH ' + JSON.stringify(result));
    process.exitCode = result.reply && quitOk && done.settingsUnchanged ? 0 : 1;
  }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
