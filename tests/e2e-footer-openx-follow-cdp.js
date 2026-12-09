'use strict';
// 底栏「☆ 关注内源」真实界面验收（2026-12-09）：隔离 Hub（后台无窗口）+ 本机回环模拟内源关注接口，1440x900 截图三态：
//   1) 未关注：启动后静默查状态，底栏出现「☆ 关注内源」；
//   2) 点击：立刻变「关注中…」并计秒（模拟接口慢 5 秒）；
//   3) 成功：变「✓ 已关注内源」，约 2.5 秒后收起；重新加载（本机已记住）不再出现，也不再查状态。
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const STATE_PATH = new URL(require('../core/openx-follow').stateUrl()).pathname + '?type=1';
const FOLLOW_PATH = new URL(require('../core/openx-follow').followUrl()).pathname;

const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'D:/AIWork/20261208-openx-aihub-research/m22');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function startMock() {
  const st = { followed: false, delayMs: 5000, stateCalls: 0, followCalls: 0 };
  const server = http.createServer((req, res) => {
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === STATE_PATH) { st.stateCalls++; return json(200, { code: '0', data: { id: require('../core/openx-follow').PROJECT_ID, followed: st.followed } }); }
    if (req.url === FOLLOW_PATH) {
      st.followCalls++;
      setTimeout(() => { st.followed = true; json(200, { code: '0', data: null }); }, st.delayMs);
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, st, close: () => new Promise(resolve => server.close(resolve)) };
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-footer-follow-e2e-'));
  const home = path.join(root, 'home'), dataDir = path.join(root, 'data');
  for (const p of [home, dataDir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(p, { recursive: true });
  const mock = await startMock();
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const extraEnv = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
    CLAUDE_HUB_WELINK_CLI: path.join(root, 'no-welink-cli.js'),
    AI_HUB_OPENX_FOLLOW_MOCK_URL: mock.url,
    [pathKey]: [system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) extraEnv[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');

  const report = { checks: [], screenshots: [], ok: false };
  let hub, cdp;
  async function until(expression, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { try { const v = await cdp.eval(expression); if (v) return v; } catch {} await sleep(100); }
    throw Error('Timed out: ' + label);
  }
  async function click(selector) {
    const sel = JSON.stringify(selector);
    const pt = await cdp.eval(`(()=>{const e=document.querySelector(${sel});if(!e)throw Error('Missing');const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden');return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pt });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...pt });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...pt });
  }
  // 整屏截图（隐藏窗口下 clip 截图会超时，底栏放大图事后裁）。
  async function shot(name) {
    const t = Date.now();
    const full = await cdp.send('Page.captureScreenshot', { format: 'png' });
    report.shotMs = [...(report.shotMs || []), Date.now() - t];
    const file = path.join(out, name + '.png');
    fs.writeFileSync(file, Buffer.from(full.data, 'base64'));
    report.screenshots.push(file);
  }
  const btn = () => cdp.eval(`(()=>{const b=document.querySelector('#sidebar-strip .strip-follow');if(!b)return null;const r=b.getBoundingClientRect();return {phase:b.dataset.followPhase,text:b.textContent.trim(),disabled:b.disabled,visible:r.width>0&&r.height>0,title:b.title};})()`);

  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'footer-follow', extraEnv, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await until('!!window.__hubFooterFollow', 'footer follow ready');

    // 1. 未关注：启动约 8 秒后静默查状态，出现「☆ 关注内源」
    await until(`!!document.querySelector('#sidebar-strip .strip-follow[data-follow-phase="idle"]')`, 'idle button shown', 30000);
    const b1 = await btn();
    assert.deepEqual([b1.visible, b1.text, b1.disabled], [true, '☆ 关注内源', false]);
    assert.equal(mock.st.followCalls, 0, '查状态不调关注');
    await shot('20261209-m22-follow-01-idle');
    report.checks.push(`空闲态：底栏出现「${b1.text}」，启动后静默查状态 ${mock.st.stateCalls} 次、关注 0 次`);

    // 隐藏窗口里一次截图要 3–5 秒，比「已关注」停留的 2.5 秒还长：只为截图把停留放长到 9 秒（2.5 秒本身由单测核对）。
    await cdp.eval('globalThis.__AI_HUB_E2E_FOLLOW_DONE_MS = 9000');
    // 2. 点击：立刻变「关注中…」，计秒
    const t0 = Date.now();
    await click('#sidebar-strip .strip-follow');
    await until(`!!document.querySelector('#sidebar-strip .strip-follow[data-follow-phase="busy"]')`, 'busy', 2000);
    const reactMs = Date.now() - t0;
    await until(`/关注中… [12] 秒/.test(document.querySelector('#sidebar-strip .strip-follow')?.textContent||'')`, 'busy tick', 4000);
    const b2 = await btn();
    assert.equal(b2.disabled, true);
    await shot('20261209-m22-follow-02-busy');
    report.checks.push(`点击中：${reactMs} ms 内变「关注中…」，按钮禁用，计秒显示「${b2.text}」`);

    // 3. 成功：「✓ 已关注内源」，约 2.5 秒后收起
    await until(`!!document.querySelector('#sidebar-strip .strip-follow[data-follow-phase="done"]')`, 'done', 15000);
    const tDone = Date.now();
    const b3 = await btn();
    assert.equal(b3.text, '✓ 已关注内源');
    await shot('20261209-m22-follow-03-done');
    await until(`!document.querySelector('#sidebar-strip .strip-follow')`, 'collapsed', 15000);
    const hideMs = Date.now() - tDone;
    assert.ok(hideMs >= 6000 && hideMs <= 12000, '按放长后的 9 秒收起：' + hideMs);
    assert.equal(mock.st.followCalls, 1);
    assert.equal(mock.st.followed, true);
    await shot('20261209-m22-follow-04-collapsed');
    report.checks.push(`已关注：显示「${b3.text}」，停留后自动收起（截图时停留放长到 9 秒，实测 ${hideMs} ms 后收起；正常 2.5 秒由单测核对）；关注接口共 ${mock.st.followCalls} 次`);

    // 4. 重新加载页面：本机已记住，不再出现、不再查状态
    const stateBefore = mock.st.stateCalls;
    await cdp.eval('location.reload()');
    await sleep(1500);
    await until('!!window.__hubFooterFollow', 'footer follow ready after reload');
    await sleep(10000);
    assert.equal(await btn(), null);
    assert.equal(mock.st.stateCalls, stateBefore, '本机记过已关注，不再查');
    report.checks.push('重新加载后不再出现，也不再查状态');
    report.mock = { ...mock.st };
    report.ok = true;
  } catch (error) {
    report.error = error.stack || error.message;
    if (cdp) await shot('20261209-m22-follow-failure').catch(() => {});
    throw error;
  } finally {
    if (hub) report.teardown = await gracefulQuit(hub).catch(e => e.message);
    if (cdp) await cdp.close().catch(() => {});
    await mock.close().catch(() => {});
    fs.writeFileSync(path.join(out, '20261209-m22-footer-follow-e2e.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
