'use strict';
// 清爽版底栏与磁盘分析、公共黑板刷新时的表情选择。只分析随机隔离目录，不调用任何清理操作。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const port = () => new Promise((resolve, reject) => {
  const server = net.createServer().on('error', reject);
  server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)); });
});

async function main() {
  const cwd = path.resolve(__dirname, '..'), root = fs.mkdtempSync(path.join(os.tmpdir(), 'feedback-panels-'));
  const [dataDir, home, testRoot] = ['data', 'home', 'files'].map(n => path.join(root, n));
  for (const dir of [dataDir, home, testRoot]) fs.mkdirSync(dir);
  const sample = path.join(testRoot, 'sample.txt');
  fs.writeFileSync(sample, Buffer.alloc(1048576, 49));
  const cli = path.join(home, 'welink-cli-standin.js'), state = path.join(home, 'standin-state.txt');
  fs.copyFileSync(path.join(cwd, 'tests/fixtures/welink-cli-standin.js'), cli);
  fs.writeFileSync(state, 'expired');
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
  let hub, c;
  const check = (name, ok, detail) => {
    console.log(ok ? 'PASS' : 'FAIL', name, j(detail));
    if (!ok) process.exitCode = 1;
  };
  const until = async (expr, label, ms = 18000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await c.eval(expr)) return; await sleep(145); }
    throw Error('等待超时 ' + label);
  };
  async function click(sel) {
    const el = `[...document.querySelectorAll(${j(sel)})].find(e=>!e.disabled&&e.getClientRects().length)`;
    await until(`!!(${el})`, sel);
    const p = await c.eval(`(()=>{const e=${el};e.scrollIntoView({block:'nearest',behavior:'instant'});const r=e.getBoundingClientRect();
      return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { ...p, type, button: 'left', clickCount: 1 });
    await sleep(190);
  }
  const box = sel => c.eval(`(()=>{const e=document.querySelector(${j(sel)}),b=e.getBoundingClientRect();
    return {inside:!e.hidden&&b.width>0&&b.height>0&&b.top>=0&&b.bottom<=innerHeight&&b.left>=0&&b.right<=innerWidth,
      top:Math.round(b.top),bottom:Math.round(b.bottom),items:e.querySelectorAll('.dr-usage-item').length}})()`);
  try {
    hub = await launchIsolatedHub({ entryPath: cwd, cwd, dataDir, port: await port(), windowMode: 'hidden', label: 'feedback-panels',
      extraEnv: { HOME: home, USERPROFILE: home, APPDATA: path.join(home,'AppData','Roaming'), LOCALAPPDATA: path.join(home,'AppData','Local'),
        CLAUDE_CONFIG_DIR: path.join(home,'.claude'), CODEX_HOME: path.join(home,'.codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        HUB_DISK_RELEASE_TEST_ROOT: testRoot, CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
        CLAUDE_HUB_ATTENDANCE_TIMER: '0', CLAUDE_HUB_WELINK_CLI: cli, WELINK_STANDIN_STATE: state } });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 45000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await until(`!!document.querySelector('#sidebar-strip .strip-disk') && !!document.querySelector('[data-card-style-pick="clean"]')`, '底栏和视图按钮', 45000);
    await sleep(1200);
    for (const style of ['classic', 'clean']) {
      try {
        await c.eval(`document.querySelector('[data-card-style-pick="${style}"]').click();true`);
        await sleep(500);
        if (style === 'clean') {
          await click('#cp-menu-btn');
          await click('[data-cp-fn="status"]');
        }
        await click('#sidebar-strip .strip-disk');
        await click('#disk-release-panel [data-dr-tab="usage"]');
        const done = `!!document.querySelector('#disk-release-panel .dr-usage-item')`;
        await until(done, '目录分析结果');
        const first = await box('#disk-release-panel');
        check(style + ' 分析后面板可见', first.inside && first.items === 1, first);
        if (first.inside) {
          await click('#disk-release-panel .dr-footer [data-dr-rescan]');
          await until(done, '重新分析');
          const again = await box('#disk-release-panel');
          check(style + ' 重新分析可见且样本未变', again.inside && fs.statSync(sample).size === 1048576, again);
        }
      } catch (e) { check(style + ' 磁盘面板', false, e.message); }
      finally { await c.eval(`document.querySelector('#disk-release-panel [data-dr-close]')?.click();true`); }
    }
    await c.eval(`document.querySelector('[data-card-style-pick="classic"]').click();true`);
    await sleep(500);
    await until('!!document.getElementById("btn-welink-blackboard")','黑板入口');
    await c.eval(`document.getElementById('btn-welink-blackboard').click();true`);
    await click('#welink-blackboard-page [data-wbb-tab="stickers"]');
    await until('!!document.querySelector("[data-wbst-set]")','角色套装');
    await sleep(900);
    // 原生选择器展开时必须保留同一个 select。黑板仅接收状态变更事件，快照仍走主进程。
    await c.eval(`(()=>{
      const original=ipcRenderer.invoke.bind(ipcRenderer);window.__reloads=0;
      ipcRenderer.invoke=async(ch,...args)=>{const r=await original(ch,...args);if(ch==='welink-blackboard:snapshot')window.__reloads++;return r};
      window.__picker=document.querySelector('[data-wbst-set]');window.__picker.focus();
      ipcRenderer.emit('welink-blackboard:changed',{}, {headline:'状态已更新',dot:'warn'});return true;
    })()`);
    await until('window.__reloads>0','变更后已读取快照');
    await sleep(200);
    const info = await c.eval(`({same:window.__picker===document.querySelector('[data-wbst-set]'),focus:document.activeElement===window.__picker,
      count:window.__reloads,options:window.__picker.options.length})`);
    check('黑板状态更新仍可选择', info.same && info.focus && info.options>1, info);
    if (info.same && info.focus) {
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
      await sleep(250);
      check('刷新后键盘选择生效', await c.eval(`document.querySelector('[data-wbst-set]').selectedIndex>0`), 'ArrowDown');
    }
  } finally {
    c?.close?.(); if (hub) await gracefulQuit(hub);
    if (path.dirname(root) === os.tmpdir() && path.basename(root).startsWith('feedback-panels-')) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
main().catch(e => { console.error('FAIL', e.stack); process.exitCode = 1; });
