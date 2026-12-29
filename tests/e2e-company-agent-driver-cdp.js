'use strict';

// Exercise the launch-center controls with real input events. Never send an example or install a tool.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { clickOnce } = require('./helpers/cdp-click-once');
const { examples } = require('../renderer/coding-launch-examples');
const pause = ms => new Promise(r => setTimeout(r, ms));
function port() {
  return new Promise((resolve, reject) => {
    const server = net.createServer().on('error', reject);
    server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)); });
  });
}
async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-launch-'));
  const repo = path.resolve(__dirname, '..');
  const out = process.argv[2] ? path.resolve(process.argv[2]) : null;
  if (out) fs.mkdirSync(out, { recursive: true });
  for (const d of ['work', 'data', 'pool', 'personal', 'claude', 'codex']) fs.mkdirSync(path.join(root, d));
  fs.writeFileSync(path.join(root, 'work', '.aiwork-root'), '');
  let hub, c;
  const passed = [];
  const ev = js => c.eval(js);
  const wait = async (f, what) => {
    const end = Date.now() + 15000;
    do {
      const current = await f();
      if (current) return current;
      await pause(120);
    } while (Date.now() < end);
    throw Error('等待超时 ' + what);
  };
  const loc = sel => ev('(()=>{const b=document.querySelector(' + JSON.stringify(sel) + ');' +
    'if(!b || b.disabled || b.hidden || !b.offsetHeight)return null;' +
    'b.scrollIntoView({block:"nearest",behavior:"instant"});const r=b.getBoundingClientRect();' +
    'const x=r.x+r.width/2,y=r.y+r.height/2;return b.contains(document.elementFromPoint(x,y))?{x,y}:null;})()');
  const click = async sel => {
    await clickOnce(c, sel, wait);
    await pause(120);
  };
  async function capture(suffix) {
    if (!out) return;
    const shot = await c.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, '20261229-company-driver-' + suffix + '-codex.png'), Buffer.from(shot.data, 'base64'));
  }
  try {
    const extraEnv = { QINGZHOU_NO_OS_PROXY: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'work'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'),
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'pool'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/help-ask-fake/codeagent.cmd'), CODEX_HOME: path.join(root, 'codex'),
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0' };
    hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port: await port(), label: 'company-driver',
      windowMode: 'hidden', extraEnv, ...(process.env.HUB_DRIVER_TEST_ENTRY ? { entryPath: path.resolve(process.env.HUB_DRIVER_TEST_ENTRY) } : {}) });
    c = await connectFirstPage(hub, null, { commandTimeoutMs: 60000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait(() => ev('!!window.WorkspaceController?.launchSnapshot && !!window.LaunchCenter'), '启动中心就绪');
    await pause(1800);
    const zoom = await ev('require("electron").webFrame.getZoomFactor()');
    const exampleButton = '#lc-f1-examples', pop = '#lc-f1-pop-examples';
    const field = 'document.getElementById("lc-f1-prompt")';
    const read = () => ev(field + '.value');
    for (const [i, kind] of ['codeagent', 'deepseek-acp', 'claude', 'codex', 'powershell'].entries()) {
      await ev('window.LaunchCenter.open("session",{kind:' + JSON.stringify(kind) + '});true');
      await wait(() => ev('window.WorkspaceController.launchSnapshot()?.kind===' + JSON.stringify(kind)), kind);
      await pause(700);
      if (kind === 'powershell') {
        assert.ok(await ev('document.getElementById("lc-f1-examples").hidden'));
        assert.equal(await read(), '');
        passed.push(kind + ':hidden');
        break;
      }
      const source = await ev('window.WorkspaceController.launchSnapshot().companyPick?.source || ""');
      console.log('source', kind, source);
      const before = await ev('document.getElementById("lc-f1-adv-toggle").getAttribute("aria-expanded")');
      const separate = await ev(`(()=>{const e=document.querySelector('#lc-f1-status');
        if (e.hidden) return true;
        const title=document.querySelector('.lc-f1-titlebar').getBoundingClientRect();
        const r=e.getBoundingClientRect(), t=e.querySelector('.lc-f1-status-text').getBoundingClientRect();
        return title.bottom<=r.top+1 && t.top>=r.top-1 && t.bottom<=r.bottom+1 && e.scrollWidth<=e.clientWidth+1;})()`);
      assert.ok(separate, '连接提示不可覆盖标题或协作示例');
      if (await ev('!!document.querySelector("#lc-f1-status:not([hidden]) details")')) {
        await capture('04-source-' + kind);
        await click('#lc-f1-status summary');
        assert.ok(await ev('document.querySelector("#lc-f1-status details").open'));
        await click('#lc-f1-status summary');
      }
      const accountLine = await ev('document.getElementById("lc-f1-sum").textContent');
      if (accountLine.includes('自动挑号')) {
        assert.match(accountLine, /自动挑号（\d+ 个可用号）$/, '概览只显示完整的可用号数量');
        passed.push(kind + ':auto-account-summary');
      }
      if (!i) {
        await capture('01-launch');
        const labels = await ev(`[...document.querySelectorAll('#lc-f1-kinds .lc-f1-row-text small')]
          .filter(el => el.offsetWidth && ['DSH','Claude Code','Codex CLI','CodeAgent','Hermes'].includes(el.previousElementSibling.textContent))
          .map(el=>[el.previousElementSibling.textContent, el.scrollWidth-el.clientWidth])`);
        assert.ok(labels.some(([name])=>name==='DSH'), '启动列表缺少 DSH');
        assert.deepEqual(labels.filter(([,extra])=>extra>1), [], '默认字号下编码工具副标题不能截断');
      }
      await click(exampleButton);
      await wait(() => loc(pop + ' button'), '示例打开');
      assert.ok(await ev('(()=>{const p=document.querySelector("#lc-f1-pop-examples"),r=p.getBoundingClientRect();' +
        'return p.scrollWidth<=p.clientWidth+1 && r.left>=0 && r.right<=innerWidth+1 && r.bottom<=innerHeight+1})()'));
      const ex = examples[i % 2];
      if (!i) await capture('02-examples');
      await click(pop + ' button[data-example="' + ex.key + '"]');
      assert.equal(await read(), ex.text);
      assert.ok(await ev(field + '.offsetHeight>0 && !document.querySelector("#lc-f1-pop-examples").offsetHeight'));
      assert.equal(await ev('document.getElementById("lc-f1-adv-toggle").getAttribute("aria-expanded")'), before);
      assert.ok(await ev(`(()=>{const g=document.querySelector('#lc-f1-main').getBoundingClientRect();
        const p=document.querySelector('#lc-f1-prompt');
        const r=p.getBoundingClientRect(), d=document.querySelector('#lc-f1-dir').getBoundingClientRect();
        return !p.closest('#lc-f1-adv') && r.top>=d.bottom-1 && d.top>=g.top-1 && r.bottom<=g.bottom+1;})()`),
        '示例与工作目录保持在主区');
      if (!i) await capture('03-draft');
      await click(exampleButton);
      assert.ok(await ev('document.querySelectorAll("#lc-f1-pop-examples button:disabled").length === 2'));
      assert.equal(await read(), ex.text, '草稿未被覆盖');
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await pause(150);
      assert.ok(await loc(exampleButton), 'Esc 只关闭示例');
      assert.equal(await read(), ex.text);
      passed.push(kind + ':' + ex.key);
      await ev('window.LaunchCenter.close();true');
    }
    console.log(JSON.stringify({ ok: true, width: 1440, zoom, passed }));
  } catch (error) {
    if (c) try { await capture('failure'); } catch (shot) { console.error('capture failed', shot.message); }
    console.error(JSON.stringify({ ok: false, passed, reason: error.message.slice(0, 180) }));
    process.exitCode = 1;
  } finally {
    c?.close();
    if (hub) await gracefulQuit(hub);
    if (!hub?.isAlive()) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
run().catch(error => { console.error(error.message); process.exitCode = 1; });
