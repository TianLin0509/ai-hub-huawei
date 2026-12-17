'use strict';
// 连接管理「添加来源」粘贴示例端到端（2026-12-10）：全新数据目录、隔离 Hub、无头 CDP，不连任何 AI 服务。
// 按真实点击路径：打开连接管理 → 默认收起只有一行提示 → 点「看示例」→ 点 curl 示例看识别结果 → 粘一段没有 Key 的文字看失败提示 →
// 失败提示里的「看示例」→ 深色主题 → 英文界面。每一步都核对 1440×900 不出纵向滚动、示例不发起任何保存请求。
// 产物：HUB_E2E_ARTIFACT_DIR（默认 artifacts/launch-f1-paste-examples/）下的截图与 report.json。
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/launch-f1-paste-examples');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub paste examples '));
  const home = path.join(root, 'home dir');
  const data = path.join(root, 'data');
  for (const dir of [home, data, out, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    [pathKey]: [system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  const report = { checks: [], root };
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok: !!ok, detail }); assert.ok(ok, `${name} ${detail}`); };
  let hub, cdp;
  const ev = expression => cdp.eval(expression);
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { try { if (await ev(expression)) return; } catch {} await sleep(200); }
    throw new Error('Timeout: ' + label);
  };
  async function click(selector) {
    const p = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...p });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...p });
    await sleep(250);
  }
  async function shot(name) {
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(image.data, 'base64'));
  }
  // 连接管理整块和启动中心外框都不出纵向滚动，且底边在 900 以内。
  const noScroll = `(()=>{const m=document.getElementById('new-session-menu'),c=document.getElementById('lc-f1-conn');return m.scrollHeight<=m.clientHeight+1&&c.scrollHeight<=c.clientHeight+1&&m.getBoundingClientRect().bottom<=900})()`;
  const html = () => ev(`document.getElementById('lc-f1-conn').innerHTML`);
  const text = () => ev(`document.getElementById('lc-f1-conn').innerText`);

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'paste-examples', windowMode: 'hidden', extraEnv: env });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.LaunchCenter && !!window.LaunchF1', 'F1 mounted', 60000);
    await ev(`document.querySelectorAll('dialog[open]').forEach(d=>{try{d.close()}catch{}});1`);
    // 记下示例期间是否有人调保存类 IPC（示例只演示，不该有）。
    await ev(`(()=>{const ipc=require('electron').ipcRenderer;window.__saves=[];const inv=ipc.invoke.bind(ipc);ipc.invoke=(ch,...a)=>{if(/api-gateway:save|api-sources:add|api-gateway:adopt|api-gateway:preview/.test(ch))window.__saves.push(ch);return inv(ch,...a)};return 1})()`);
    await ev(`window.LaunchCenter.open('session');1`);
    await until(`document.getElementById('new-session-menu').style.display==='flex'`, 'launch center open');
    await sleep(600);
    await click('#lc-f1-conn-link');
    await until(`window.LaunchF1.state().view==='conn' && !document.getElementById('lc-f1-conn').hidden && !!document.querySelector('[data-cn-ready="true"]')`, 'conn view');
    if (await ev(`!!document.querySelector('[data-cn="manual-entry"]')`)) await click('[data-cn="manual-entry"]');
    await sleep(1500);

    await shot('00-first');
    check('默认收起：只有一行提示和「看示例 ▾」', (await text()).includes('地址和钥匙') && (await text()).includes('看示例 ▾') && !(await ev("!!document.querySelector('[data-cn-ex]')")), (await text()).slice(0, 230));
    check('收起时一屏不滚动（浅色）', await ev(noScroll));
    await shot('01-默认收起-浅色');

    await click('[data-cn="examples"]');
    check('点「看示例」展开并显示部门通知的识别结果', (await text()).includes('它会识别出') && (await text()).includes('sk-…1234') && (await text()).includes('未写，需补充或选择网关'));
    check('展开后一屏不滚动（浅色）', await ev(noScroll));
    await shot('02-展开示例-部门通知-浅色');

    await click('[data-cn="ex-pick"][data-id="curl"]');
    const t3 = await text();
    check('点 curl 示例：地址、Key、模型都由识别函数现场得出', t3.includes('https://api.example.com/v1') && t3.includes('sk-…def0') && t3.includes('deepseek-chat'), t3.slice(-300));
    check('点 curl 示例后一屏不滚动（浅色）', await ev(noScroll));
    check('示例没有发起保存请求', (await ev('JSON.stringify(window.__saves)')) === '[]');
    await click('[data-cn="paste"]');
    check('示例没有往粘贴框里填内容', (await ev(`document.querySelector('[data-cn-paste]').value`)) === '');
    await shot('03-点中curl示例-浅色');

    // 识别失败：收起示例，粘一段没有 Key 的文字，按「预览识别结果」。
    await click('[data-cn="examples"]');
    await ev(`(()=>{const ta=document.querySelector('[data-cn-paste]');ta.focus();ta.value='这是部门群里转来的一句话，里面没有 Key';ta.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
    await click('[data-cn="preview"]');
    await sleep(300);
    const t4 = await text();
    check('识别失败：人话原因 + 重新粘贴 + 看示例', t4.includes('未识别到 API Key。请粘贴完整的 Key') && t4.includes('重新粘贴') && (await ev(`!!document.querySelector('[data-cn="examples"]')`)), t4.slice(-300));
    check('识别失败不发请求', (await ev('JSON.stringify(window.__saves)')) === '[]');
    check('识别失败一屏不滚动（浅色）', await ev(noScroll));
    await shot('04-识别失败提示-浅色');

    await click('[data-cn="examples"]');
    check('失败提示里点「看示例」就地展开', (await text()).includes('它会识别出'));
    check('失败 + 展开示例时一屏不滚动（浅色）', await ev(noScroll));
    await shot('05-识别失败后展开示例-浅色');

    await ev(`window.__origTheme=document.documentElement.dataset.theme||'';document.documentElement.dataset.theme='dark';1`);
    await sleep(400);
    check('深色：失败 + 展开示例时一屏不滚动', await ev(noScroll));
    await shot('06-识别失败后展开示例-深色');
    await click('[data-cn="ex-pick"][data-id="env"]');
    check('深色：点环境变量示例一屏不滚动', await ev(noScroll));
    await shot('07-点中环境变量示例-深色');

    // 英文界面：示例原文与提示都换成英文，识别结果不变。
    // 复审 P2-2：先在中文下点中部门通知，展开着切英文，不再点任何按钮，示例原文也要跟着换。
    await click('[data-cn="ex-pick"][data-id="notice"]');
    check('切语言前：部门通知示例为中文原文', (await text()).includes('各位好，部门 API 已开通'));
    await ev(`window.__hubI18n.i18n.setLanguage('en');1`);
    await sleep(600);
    const t8 = await text();
    check('英文界面：提示、示例原文与识别结果都是英文', t8.includes('See examples') || t8.includes('Hide examples'), t8.slice(0, 200));
    check('英文界面：部门通知示例原文为英文且识别结果一致', t8.includes('Hi all, the department API is ready') && t8.includes('sk-…1234') && t8.includes('glm-4.6'), t8.slice(-400));
    check('英文界面：一屏不滚动（深色）', await ev(noScroll));
    await shot('08-英文-点中部门通知示例-深色');
    await ev(`(()=>{const d=document.documentElement.dataset;if(window.__origTheme)d.theme=window.__origTheme;else delete d.theme;return 1})()`);
    await sleep(300);
    await shot('09-英文-点中部门通知示例-浅色');
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    if (hub) { report.teardown = await gracefulQuit(hub).catch(e => String(e)); }
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  }
  const failed = report.checks.filter(c => !c.ok);
  console.log(`paste-examples e2e: ${report.checks.length - failed.length}/${report.checks.length} passed; artifacts ${out}`);
  if (failed.length) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
