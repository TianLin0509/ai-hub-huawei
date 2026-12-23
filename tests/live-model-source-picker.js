'use strict';
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// 隔离实例，手动实测入口：模型来源选择器选「CodeAgent · 本人」账号下的非默认模型（Claude / DeepSeek / Codex 会话走公司代理）。只记录各阶段结论。
// 用法：node tests/live-model-source-picker.js --live --codeagent-config <用户目录>\.cac --on-test-machine
// 选的是这三家会话的模型，不改 CodeAgent 自己的模型；原登录目录收尾核对设置文件没被改动、只删本次会话记录。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); });
});
async function wait(fn, ms = 30000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(550)) {
    const value = await fn();
    if (value) return value;
  }
  throw Error('timeout');
}
async function check(cdp, kind, result) {
  const ev = expr => cdp.eval(expr, { timeoutMs: 120000 });
  const click = async selector => {
    const button = 'document.querySelector(' + JSON.stringify(selector) + ')';
    await wait(() => ev('!!' + button + ' && !' + button + '.disabled'));
    await ev(button + '.click()');
  };
  const snap = 'window.WorkspaceController.launchSnapshot()';
  result.step = 'open';
  await ev('window.WorkspaceController.openNewSessionModal({kind:' + JSON.stringify(kind) + '})');
  await wait(() => ev(snap + '.modelCards && ' + snap + '.kind===' + JSON.stringify(kind)));
  const original = await ev(snap + '.model');
  await click('#new-session-menu .ms-link:not([hidden])');
  result.step = 'catalog';
  await wait(() => ev("!!document.querySelector('.ms-line,.ms-picker .ms-note button')"), 120000);
  if (!await ev("!!document.querySelector('.ms-line')")) {
    result.reason = await ev("document.querySelector('.ms-note span')?.textContent?.slice(0,60) || 'empty'");
    return;
  }
  result.total = await ev("Number(document.querySelector('.ms-caption small').textContent.match(/[0-9]+/)[0])");
  let i = -1;
  for (;;) {
    const models = await ev("[...document.querySelectorAll('.ms-line b')].map(e=>e.textContent)");
    i = models.findIndex(m => m !== original && /glm|deepseek|qwen|kimi/i.test(m) && !/vision|[-_]vl|embed|image|coder-small/i.test(m));
    if (i !== -1) { result.model = models[i]; break; }
    if (!await ev("!!document.querySelector('[data-ms=next]')")) return;
    await click('[data-ms=next]');
  }
  result.nonDefault = result.model !== original;
  const pick = '.ms-line:nth-child(' + (i + 1) + ') button';
  result.step = 'verify';
  await click(pick); await click('[data-ms=confirm]');
  await wait(() => ev("!!document.querySelector('.ms-picker .good,.ms-picker .warn')"), 120000);
  result.verified = await ev("!!document.querySelector('.ms-picker .good')");
  if (!result.verified) {
    result.reason = await ev("document.querySelector('.ms-picker .warn').textContent.slice(0,60)");
    return;
  }
  result.step = 'pick';
  await click(pick);
  await wait(() => ev("!document.querySelector('.ms-picker')"));
  result.picked = await ev(`(()=>{const s=${snap};return !!(s.companyPick?.personalOnly && s.companyPick.once && s.model===${JSON.stringify(result.model)})})()`);
  if (!result.picked) return;
  result.step = 'start';
  await ev('window.__priorSources=new Set(sessions.keys());true');
  await click('#new-session-submit');
  const id = await wait(() => ev("[...sessions.keys()].find(id=>!window.__priorSources.has(id))"), 70000);
  const sid = JSON.stringify(id);
  result.step = 'route';
  const route = await ev(`(()=>{const s=sessions.get(${sid});return {kind:s.kind,model:s.currentModel?.id,personal:s.companyProxyAccount==='personal',proxy:s.companyRoute==='proxy'&&!s.companyUpstream}})()`);
  result.route = route;
  if (route.kind !== kind || !route.proxy || !route.personal || route.model !== result.model) return;
  await ev('selectSession(' + sid + ');true');
  await sleep(10000);
  result.step = 'send';
  const q = '计算 137 乘以 23。只回答数字，不调用工具、不读写文件。';
  result.sent = await ev(`require('electron').ipcRenderer.invoke('session:send-prompt',{sessionId:${sid},text:${JSON.stringify(q)}}).then(r=>!!r&&r.ok!==false)`);
  if (!result.sent) return;
  result.step = 'reply';
  result.reply = await wait(() => ev(`(async()=>{const s=sessions.get(${sid});if(activeSessionId!==s.id||getSessionRuntimeTruth(s).state!=='completed')return false;
    const visible=document.querySelector('#msg-overlay')?.innerText||'';
    const raw=await require('electron').ipcRenderer.invoke('debug:get-session-buffer',${sid});
    return /(?:^|[^0-9])3151(?:[^0-9]|$)/.test(visible+' '+String(raw||'').split('137 乘以 23').pop())})()`), 120000);
  result.step = 'done';
}
async function main() {
  if (!process.argv.includes('--live')) throw Error('Pass --live on an authorized test machine');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-live-'));
  const dataDir = path.join(root, 'data'), work = path.join(root, 'work');
  for (const dir of [dataDir, work]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ acp: { companyApi: { backend: 'proxy' } } }));
  let hub;
  try {
    const roots = require('../core/cli-tools/registry').toolsRoots(process.env);
    const tools = roots.find(d => fs.existsSync(path.join(d, 'installed.json')));
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), windowMode: 'hidden', label: 'model-source',
      extraEnv: { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_PREWARM: '0',
        ...codeAgentLogin.hubEnv(dataDir), CLAUDE_HUB_COMPANY_ASSISTANT: '0',
        CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'),
        ...(tools ? { AI_HUB_CLI_TOOLS_DIR: tools } : {}) } });
    const cdp = await wait(() => connectFirstPage(hub, t => /index\.html/.test(t.url)).catch(() => null), 90000);
    await wait(() => cdp.eval('!!window.WorkspaceController && !!window.LaunchF1'));
    for (const kind of ['claude', 'deepseek-acp', 'codex']) {
      const result = { kind };
      try { await check(cdp, kind, result); }
      catch (e) { result.error = e.message === 'timeout' ? 'timeout' : 'check failed'; }
      console.log(JSON.stringify(result));
      if (!result.reply) process.exitCode = 1;
      await cdp.eval("document.querySelector('[data-ms=close]')?.click();true");
    }
  } finally {
    // 隔离 Hub 没确认退出：原登录目录只核对不删（quitOk:false）并判失败。
    let quitOk = true;
    try { if (hub) { await gracefulQuit(hub); if (hub.isAlive && hub.isAlive()) throw Error('still alive'); } } catch { quitOk = false; }
    const done = codeAgentLogin.finish({ dataDir, quitOk });
    console.log(JSON.stringify({ quitOk, codeAgentRecordsRemoved: done.removed.length, codeAgentSettingsUnchanged: done.settingsUnchanged }));
    if (!quitOk || !done.settingsUnchanged) process.exitCode = 1;
  }
}
if (require.main === module) main().catch(() => { console.error('Isolated app test failed'); process.exitCode = 1; });
