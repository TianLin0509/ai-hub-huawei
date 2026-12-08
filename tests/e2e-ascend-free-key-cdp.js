'use strict';
// 一键领取网关免费 key（2026-12-08）真实用户路径，隔离 Hub（隐藏窗口、独立数据目录与 CDP 端口）：
//   全新用户 → 账号页「连接与安装」→「用 W3 一键领免费 key」→ 立刻出现「正在…（已用 N 秒）」且秒数在走
//   → 有终态：公司内网里是「已连通，选一个默认模型」；连不上网关的环境是一句原因 +「重试」「打开网站」，且没有存下任何 key。
//   node tests/e2e-ascend-free-key-cdp.js        （产物：HUB_E2E_ARTIFACT_DIR 或 artifacts/ascend-free-key）
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/ascend-free-key');
const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const EXPECT = process.env.E2E_EXPECT === 'ok' ? 'ok' : 'fail';
const report = { ok: false, expect: EXPECT, checks: [], screenshots: [], ticks: [] };

function freePort() {
  return new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => {
    const port = server.address().port; server.close(() => resolve(port));
  }); });
}

async function main() {
  delete process.env.ELECTRON_RUN_AS_NODE;
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-free-key-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data');
  for (const dir of [home, data, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local')]) fs.mkdirSync(dir, { recursive: true });
  // 成功路径要借本机 Edge 的 W3 登录态：只在 E2E_EXPECT=ok 时保留真实 LOCALAPPDATA。
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    ...(EXPECT === 'ok' ? {} : { LOCALAPPDATA: path.join(home, 'AppData/Local') }),
    AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0' };
  let hub, cdp;
  const check = (name, value) => { report.checks.push({ name, ok: !!value }); assert.ok(value, name); };
  async function until(expression, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await cdp.eval(expression).catch(() => false)) return; await sleep(200); }
    throw new Error('Timeout: ' + label);
  }
  async function click(selector) {
    const point = await cdp.eval(`(() => {const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async function shot(name) {
    await sleep(250);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, `${stamp}-free-key-${name}-m1.png`);
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.screenshots.push(file);
  }
  const box = '#api-gateway-start';
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'free-key', windowMode: 'hidden', extraEnv: env,
      ...(process.env.HUB_E2E_EXE ? { executablePath: process.env.HUB_E2E_EXE } : {}) });
    for (const end = Date.now() + 90000; !cdp;) {
      try { cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url)); }
      catch (error) { if (Date.now() > end) throw error; await sleep(1000); }
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.eval('window.__e2eSetupAsked = 0');
    await until('(()=>{const s=document.getElementById("community-setup");if(s&&s.getClientRects().length>0)return true;const t=Date.now();if(typeof window.__hubAccountsOpenSetup==="function"&&t-(window.__e2eSetupAsked||0)>2000){window.__e2eSetupAsked=t;window.__hubAccountsOpenSetup();}return false})()', 'accounts setup tab', 40000);
    await until(`!!document.querySelector("${box}") && document.querySelector("${box}").innerHTML.length > 0`, 'welcome gateway block', 40000);

    // 1. 全新用户：入口就在眼前（卡片里的大按钮，或有 CodeAgent 时那一行里的链接）。
    await until(`!!document.querySelector('${box} [data-gw="claim"]')`, 'claim entry');
    await shot('01-entry');
    const t0 = Date.now();
    await click(`${box} [data-gw="claim"]`);
    // 2. 点下立刻有反馈：1 秒内出现「正在…（已用 N 秒…）」，之后秒数在走。
    await until(`!!document.querySelector('${box} [data-gw-claim-line]')`, 'busy line', 1500);
    report.firstFeedbackMs = Date.now() - t0;
    check('点下 1.5 秒内出现进度行', report.firstFeedbackMs <= 1500);
    const read = () => cdp.eval(`(document.querySelector('${box} [data-gw-claim-line]')||{}).textContent||''`);
    const a = await read(); await sleep(2600); const b = await read();
    report.ticks.push(a, b);
    check('进度行写明已用时间和预计时长', /已用 \d+ 秒/.test(a) && /通常/.test(a));
    check('已用秒数在走（不是静止的「正在…」）', !b || a !== b);
    await shot('02-busy');
    // 3. 必有终态。
    await until(`!document.querySelector('${box} [data-gw-claim-line]')`, 'claim finished', 150000);
    report.finishedMs = Date.now() - t0;
    const gw = await cdp.eval(`require('electron').ipcRenderer.invoke('api-gateway:get').then(r => ({ keySet: !!(r && r.gateway && r.gateway.keySet), models: (r && r.gateway && r.gateway.models) || [] }))`);
    report.gateway = gw;
    if (EXPECT === 'ok') {
      await until(`/已连通/.test(document.querySelector('${box}').textContent)`, 'connected card', 5000);
      check('领到后已保存 key 并拉到模型表', gw.keySet && gw.models.length > 0);
      check('提示已自动签到或今天已签到', /签到/.test(await cdp.eval(`document.querySelector('${box}').textContent`)));
    } else {
      const text = await cdp.eval(`(document.querySelector('${box} .api-gw-err')||{}).textContent||''`);
      report.errorText = text;
      check('失败时给一句原因', text.length > 8);
      check('失败时有「重试」和「打开网站」', await cdp.eval(`!!document.querySelector('${box} .api-gw-err [data-gw="claim"]') && !!document.querySelector('${box} .api-gw-err [data-gw="site"]')`));
      check('失败时没有存下任何 key', !gw.keySet);
    }
    await shot('03-final');
    report.ok = true;
  } catch (error) { report.error = String(error && error.stack || error).slice(0, 800); }
  finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* 已退出 */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 句柄未放完就留给系统清 */ }
    const file = path.join(out, `${stamp}-free-key-report-m1.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ok: report.ok, expect: EXPECT, checks: report.checks, firstFeedbackMs: report.firstFeedbackMs, finishedMs: report.finishedMs, errorText: report.errorText, error: report.error, report: file }, null, 1));
    process.exit(report.ok ? 0 : 1);
  }
}
main();
