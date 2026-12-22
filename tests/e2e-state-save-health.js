'use strict';
// 专用隔离实例。把 state.json 的目标位置占住，复现真实原子替换失败。
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

async function run() {
  const root = path.resolve(__dirname, '../artifacts');
  fs.mkdirSync(root, { recursive: true });
  process.env.HUB_E2E_ROOT = root;
  const dir = fs.mkdtempSync(path.join(root, '20261222-storage-e2e-'));
  const dataDir = path.join(dir, 'data');
  const state = path.join(dataDir, 'state.json');
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const n = server.address().port;
      server.close(() => resolve(n));
    });
  });
  let hub, client, occupied = false;
  try {
    hub = await launchIsolatedHub({ dataDir, port, label: 'storage', windowMode: 'hidden',
      extraEnv: { CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), CODEX_HOME: path.join(dir, 'codex') } });
    console.log('isolated pid', hub.child.pid);
    client = await connectFirstPage(hub, t => t.type === 'page' && /renderer[\/]index\.html/.test(t.url), { waitMainMs: 90000, commandTimeoutMs: 120000 });
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const readyBy = Date.now() + 180000;
    while (!await client.eval("typeof selectSession === 'function' && document.readyState === 'complete'")) {
      if (Date.now() > readyBy) throw Error('主界面未就绪');
      await _waitMs(1000);
    }
    await _waitMs(5000);
    const notices = () => client.eval(`[...document.querySelectorAll('.hub-sticky-notice')].filter(n=>n.textContent.includes('连续两分钟')).length`);
    // 提示平时 15 秒自动收起。按真实悬停行为暂停计时，避免机器繁忙时截图还没返回就已消失。
    await client.eval(`(() => {
      const observer = new MutationObserver(() => {
        const item = document.querySelector('[data-notice-key="state-save-failed"]');
        if (!item) return;
        item.dispatchEvent(new MouseEvent('mouseenter'));
        observer.disconnect();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    })()`);
    fs.renameSync(state, state + '.original');
    fs.mkdirSync(state);
    occupied = true;
    const start = Date.now();
    await client.eval(`require('electron').ipcRenderer.send('persist-sessions', [{hubId:'storage-check', kind:'codeagent', title:'保存恢复验证', updatedAt:Date.now()}], [])`);
    console.log('persist requested');
    await _waitMs(15000);
    assert.equal(await notices(), 0);
    await _waitMs(110000);
    while (Date.now() - start < 190000 && !await notices()) await _waitMs(2000);
    console.log('notice after ms', Date.now() - start);
    assert.equal(await notices(), 1);
    const shot = await client.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(root, '20261222-state-save-m3.png'), Buffer.from(shot.data, 'base64'));
    const closePosition = () => client.eval(`(() => {
      const b = document.querySelector('[data-notice-key="state-save-failed"] .hub-sticky-notice-close');
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    // 错误提示悬停后会展开求助按钮，关闭键跟着移动。等展开后按真实坐标点。
    const initial = await closePosition();
    await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...initial });
    await _waitMs(800);
    const pos = await closePosition();
    console.log('close position', initial, pos);
    await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pos });
    for (const type of ['mousePressed', 'mouseReleased']) {
      await client.send('Input.dispatchMouseEvent', { type, ...pos, button: 'left', clickCount: 1 });
    }
    await _waitMs(1000);
    assert.equal(await notices(), 0);
    await _waitMs(31000);
    assert.equal(await notices(), 0);
    fs.rmdirSync(state);
    occupied = false;
    for (let i = 0; i < 45 && !fs.existsSync(state); i++) await _waitMs(1000);
    assert.ok(JSON.parse(fs.readFileSync(state)).sessions.some(s => s.hubId === 'storage-check'));
    console.log('PASS: no early notice, one alert, closed, no repeat, recovered');
  } catch (error) {
    console.error('storage check failed', error);
    throw error;
  } finally {
    if (occupied) fs.rmdirSync(state);
    client?.close();
    if (hub) await gracefulQuit(hub, { timeoutMs: 100000 });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
