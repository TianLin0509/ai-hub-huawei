'use strict';
// 卡片模式真实界面验收，使用隔离真实 Electron 和模拟 CodeAgent。
// 用法：node tests/e2e-codeagent-lite-cdp.js（截图写到 HUB_E2E_ARTIFACT_DIR 或 artifacts/codeagent-lite）
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/codeagent-lite');
const SCROLLERS = root => `(()=>{const r=document.querySelector(${JSON.stringify(root)});if(!r)return ['missing ${root}'];return [r,...r.querySelectorAll('*')].filter(e=>{const s=getComputedStyle(e);const b=e.getBoundingClientRect();return /(auto|scroll)/.test(s.overflowY)&&b.width>0&&b.height>0&&s.visibility!=='hidden'&&e.scrollHeight>e.clientHeight+2;}).map(e=>(e.id?'#'+e.id:(e.className||e.tagName))+' '+e.scrollHeight+'/'+e.clientHeight);})()`;
const PAGE_SCROLL = '(()=>{const d=document.scrollingElement||document.documentElement;return {scrollHeight:d.scrollHeight,clientHeight:d.clientHeight};})()';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub codeagent lite '));
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  for (const dir of [home, data, out, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'codeagent')]) fs.mkdirSync(dir, { recursive: true });
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    // CodeAgent 用测试替身：启动中心与功能选型按「已安装」显示，本用例不真的起会话。
    AI_HUB_CODEAGENT_COMMAND: path.join(__dirname, 'fixtures', 'codeagent-standin', 'codeagent.cmd'),
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'),
    [pathKey]: [system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const report = { checks: [], measures: {}, shots: [] };
  let hub, cdp;
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { try { if (await cdp.eval(expression)) return; } catch {} await sleep(200); }
    throw new Error('Timed out: ' + label);
  };
  async function click(selector) {
    const point = await cdp.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden '+${JSON.stringify(selector)});return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  const choose = (selector, value) => cdp.eval(`(()=>{const s=document.querySelector(${JSON.stringify(selector)});s.value=${JSON.stringify(String(value))};s.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);
  async function shot(name) {
    await sleep(300);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, name + '.png');
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.shots.push(file);
  }
  async function noScroll(label, rootSel) {
    const list = await cdp.eval(SCROLLERS(rootSel));
    const page = await cdp.eval(PAGE_SCROLL);
    report.measures[label] = { scrollers: list, page };
    assert.deepEqual(list, [], `${label} 出现纵向滚动：${list.join(', ')}`);
    assert.ok(page.scrollHeight <= page.clientHeight, `${label} 整页出现纵向滚动 ${page.scrollHeight}/${page.clientHeight}`);
  }
  const viewport = (width, height) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const pressed = kind => cdp.eval(`document.querySelector('.new-session-option[data-kind="${kind}"]')?.getAttribute('aria-pressed')==='true'`);
  const visible = id => cdp.eval(`(()=>{const e=document.getElementById(${JSON.stringify(id)});if(!e)return false;return !e.hidden&&!e.closest('[hidden]')&&e.getBoundingClientRect().height>0;})()`);
  async function openLauncher() {
    await cdp.eval('window.WorkspaceController?.openNewSessionModal?.({})');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 20000);
    await sleep(800);
  }
  async function openSettingsTab(tab) {
    await click('#btn-options');
    await until('document.getElementById("options-settings")?.getBoundingClientRect().width > 0', 'options menu');
    await click('#options-settings');
    await until('!document.getElementById("config-modal").classList.contains("hidden")', 'settings open');
    await sleep(500);
    await click(`#cfg-tabs [data-cfg-tab-btn="${tab}"]`);
    await sleep(600);
  }

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'codeagent-lite', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await viewport(1440, 900);
    await until('!!window.WorkspaceController?.openNewSessionModal', 'renderer ready', 60000);
    await sleep(1500);

    // 全新配置打开启动中心，只有一个 CodeAgent 入口，默认卡片模式。
    await openLauncher();
    const order = await cdp.eval('[...document.querySelectorAll(".session-kind-grid .new-session-option")].map(b=>b.dataset.kind)');
    report.measures.kindOrder = order;
    assert.equal(order.filter(kind => kind === 'codeagent').length, 1);
    assert.ok(!order.includes('codeagent-lite'));
    assert.equal(await pressed('codeagent'), true);
    assert.equal(await visible('new-session-run-mode-field'), true);
    const mode = () => cdp.eval('document.getElementById("new-session-run-mode").value');
    const config = () => cdp.eval('require("electron").ipcRenderer.invoke("get-hub-config").then(c=>({mode:c.codeagentRunMode,explicit:c.codeagentRunModeExplicit}))');
    assert.equal(await mode(), 'serve');
    assert.deepEqual(await config(), { mode: 'serve', explicit: false });
    await noScroll('launcher-card-1440x900', '#new-session-menu');
    await shot('m1-after-1440x900');
    report.checks.push('全新配置只显示一个 CodeAgent 入口，默认卡片模式，1440×900 无纵向滚动');

    // 3. 点创建：截获参数（不真的起会话）
    await cdp.eval(`(()=>{const ipc=require('electron').ipcRenderer;if(ipc.__liteOrig)return;ipc.__liteOrig=ipc.invoke;ipc.invoke=function(ch,...a){if(ch==='create-session'){window.__liteCreate=JSON.parse(JSON.stringify(a[0]));return Promise.reject(new Error('E2E 截获：不真的创建'));}return ipc.__liteOrig.call(this,ch,...a);};})()`);
    await click('#new-session-submit');
    await until('!!window.__liteCreate', 'create payload', 30000);
    const payload = await cdp.eval('window.__liteCreate');
    report.measures.createPayload = { kind: payload.kind, codeagentRunMode: payload.opts.codeagentRunMode, hasEffort: 'effort' in payload.opts, permissionMode: payload.opts.permissionMode || null };
    assert.equal(payload.kind, 'codeagent');
    assert.equal(payload.opts.codeagentRunMode, 'serve');
    assert.equal('effort' in payload.opts, true);
    report.checks.push(`创建参数：kind=${payload.kind}、codeagentRunMode=${payload.opts.codeagentRunMode}、保留思考强度、权限 ${payload.opts.permissionMode || '默认'}`);
    await cdp.eval('(()=>{const ipc=require("electron").ipcRenderer;if(ipc.__liteOrig){ipc.invoke=ipc.__liteOrig;delete ipc.__liteOrig;}})()');
    await cdp.eval('window.WorkspaceController?.closeNewSessionModal?.() || document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
    await sleep(600);

    // 模拟真实下拉选择，验证保存后重开面板仍是终端模式。
    await openLauncher();
    await choose('#new-session-run-mode', 'pty');
    await until('!document.getElementById("new-session-run-mode").disabled', 'save terminal mode');
    assert.deepEqual(await config(), { mode: 'pty', explicit: true });
    await cdp.eval('window.WorkspaceController.closeNewSessionModal()');
    await openLauncher();
    assert.equal(await mode(), 'pty');
    assert.equal(await cdp.eval('window.WorkspaceController.tuningOpts().codeagentRunMode'), 'pty');
    await shot('m1-terminal-1440x900');
    await choose('#new-session-run-mode', 'serve');
    await until('!document.getElementById("new-session-run-mode").disabled', 'save card mode');
    assert.deepEqual(await config(), { mode: 'serve', explicit: true });
    assert.equal(await cdp.eval('window.WorkspaceController.tuningOpts().explicitCodeagentLite'), true);
    await cdp.eval('window.WorkspaceController.closeNewSessionModal()');
    await openLauncher();
    assert.equal(await mode(), 'serve');
    assert.equal(await cdp.eval('window.WorkspaceController.tuningOpts().explicitCodeagentLite'), undefined);
    report.checks.push('手动选终端后保存，重开仍用终端，并能切回卡片');
    await cdp.eval('window.WorkspaceController.closeNewSessionModal()');

    // 5. 设置「功能使用的 Agent」：助理下拉有 Lite 并能选上
    await openSettingsTab('agents');
    await until('!!document.querySelector("#cfg-feature-agents [data-fa-row=\\"assistant\\"] [data-fa-backend]")', 'feature agent rows', 30000);
    const options = await cdp.eval('[...document.querySelector("#cfg-feature-agents [data-fa-row=\\"assistant\\"] [data-fa-backend]").options].map(o=>({v:o.value,t:o.textContent,d:o.disabled}))');
    report.measures.assistantOptions = options;
    const liteOption = options.find(o => o.v === 'codeagent-lite');
    assert.ok(liteOption && !liteOption.d, '助理下拉有可选的 卡片模式');
    assert.match(liteOption.t, /卡片模式/);
    await choose('#cfg-feature-agents [data-fa-row="assistant"] [data-fa-backend]', 'codeagent-lite');
    await until('document.querySelector("#cfg-feature-agents [data-fa-row=\\"assistant\\"] [data-fa-backend]")?.value==="codeagent-lite"', 'assistant saved lite', 20000);
    const saved = await cdp.eval('require("electron").ipcRenderer.invoke("feature-agents:get").then(s=>s.features.find(f=>f.id==="assistant").choice)');
    assert.equal(saved?.kind, 'codeagent-lite');
    await noScroll('settings-agents-1440x900', '#config-modal');
    await shot('20261123-codeagent-lite-4-设置功能使用的Agent-助理选Lite-1440x900');
    report.checks.push('设置「功能使用的 Agent」：助理下拉有「卡片模式」，选中后主进程保存为 codeagent-lite；1440×900 无纵向滚动');
    await viewport(1024, 640);
    await sleep(500);
    report.measures['settings-agents-1024x640'] = { scrollers: await cdp.eval(SCROLLERS('#config-modal')) };
    await shot('20261123-codeagent-lite-4b-设置功能使用的Agent-1024x640');
    await viewport(1440, 900);
    await sleep(300);
    await cdp.eval('document.getElementById("config-cancel")?.click() || document.getElementById("config-close")?.click()');
    await sleep(600);

    // 6. 助理页 ⚙ Agent 弹窗
    const opened = await cdp.eval('(()=>{const b=document.getElementById("btn-company-assistant");if(b){b.click();return true;}return false;})()');
    if (opened) {
      await sleep(1200);
      // 新数据目录里助理是「可选功能 · 未开启」：按用户路径先点「开启助理」。
      await cdp.eval('(()=>{const b=[...document.querySelectorAll("#company-assistant-page button, .optional-feature-gate button, button")].find(x=>x.offsetParent&&x.textContent.trim()==="开启助理");if(b)b.click();return !!b;})()');
      await until('(()=>{const e=document.querySelector("#company-assistant-page [data-feature-agent=\\"assistant\\"]");if(!e)return false;const r=e.getBoundingClientRect();const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return r.width>0&&(hit===e||e.contains(hit));})()', 'assistant entry clickable', 30000);
      await sleep(600);
      const entryLabel = await cdp.eval('document.querySelector("#company-assistant-page [data-feature-agent=\\"assistant\\"]").textContent');
      report.measures.assistantEntry = entryLabel;
      assert.match(entryLabel, /卡片模式|接口/); // interface-first: entry shows the actual route
      await click('#company-assistant-page [data-feature-agent="assistant"]');
      await until('!!document.querySelector(".fa-popup [data-fa-row=\\"assistant\\"] [data-fa-backend]")', 'popup rows', 20000);
      await sleep(500);
      assert.equal(await cdp.eval('document.querySelector(".fa-popup [data-fa-row=\\"assistant\\"] [data-fa-backend]").value'), 'codeagent-lite');
      const popupFits = await cdp.eval('(()=>{const p=document.querySelector(".fa-popup").getBoundingClientRect();return p.bottom<=innerHeight&&p.right<=innerWidth;})()');
      assert.ok(popupFits, '弹窗完整显示在窗口内');
      await shot('20261123-codeagent-lite-5-助理页Agent弹窗-就地切换-1440x900');
      // 就地切回默认，确认能改
      await click('.fa-popup [data-fa-row="assistant"] [data-fa-reset]');
      await until('document.querySelector(".fa-popup [data-fa-row=\\"assistant\\"] [data-fa-backend]")?.value===""', 'popup reset', 20000);
      report.checks.push(`助理页入口显示「${entryLabel.trim()}」；⚙ 弹窗当前为 卡片模式，点「恢复默认」就地切回原 CodeAgent`);
    } else report.checks.push('本发行版没有助理页入口，跳过弹窗验收');
    report.ok = true;
  } catch (error) {
    report.ok = false; report.error = error.stack || error.message;
    try { await shot('20261123-codeagent-lite-error'); } catch { /* 截不到就算了 */ }
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* 隔离实例 */ }
    fs.writeFileSync(path.join(out, '20261123-codeagent-lite-e2e-report.json'), JSON.stringify(report, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录 */ }
  }
  console.log(JSON.stringify({ ok: report.ok, checks: report.checks.length, error: report.error ? String(report.error).split('\n')[0] : undefined, out }));
  if (!report.ok) process.exitCode = 1;
}
main();
