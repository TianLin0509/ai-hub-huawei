'use strict';
// 一键反馈前先查版本 · 真实内源实测（2026-12-16，在公司网络的测试机上跑）：隔离 Hub，不改版本索引地址，读真实的匿名 Pages 索引。
//   - 本机版本 < 内源最新：点一键反馈必须先弹提示；HUB_E2E_REAL_UPGRADE=1 时真的点「先升级」，等更新窗走到「有新版 / 下载中 / 已下好」；
//   - 本机版本 ≥ 内源最新：直接打开反馈窗，不弹提示；
//   - 查不到：直接打开反馈窗。
// 用法：node tests/e2e-20261216-feedback-version-gate-real.js [--real-upgrade] [--pretend-version 5.6.330]
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REAL_UPGRADE = process.env.HUB_E2E_REAL_UPGRADE === '1' || process.argv.includes('--real-upgrade');
// --pretend-version 5.6.330：测「旧版本」时临时把本树 package.json 与 community-edition.json 的版本号改掉（跑完原样写回），不动依赖锁文件。
const PRETEND = (() => { const i = process.argv.indexOf('--pretend-version'); const v = i >= 0 ? String(process.argv[i + 1] || '') : ''; return /^\d+\.\d+\.\d+$/.test(v) ? v : ''; })();
const VERSION_FILES = ['package.json', 'community-edition.json'].map(f => path.join(__dirname, '..', f)).filter(f => fs.existsSync(f));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), 'hub-feedback-version-gate-real'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-feedback-vgate-real-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const originals = VERSION_FILES.map(f => [f, fs.readFileSync(f, 'utf8')]);
  if (PRETEND) for (const [f, text] of originals) fs.writeFileSync(f, text.replace(/"version":\s*"[^"]+"/, `"version": "${PRETEND}"`));
  const report = { version: PRETEND || require('../package.json').version, pretend: !!PRETEND, realUpgrade: REAL_UPGRADE, steps: [], screenshots: [] };
  let hub, cdp;
  const rect = sel => cdp.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const r=e.getBoundingClientRect();return r.width&&r.height?{x:r.x+r.width/2,y:r.y+r.height/2}:null;})()`);
  async function press(point) {
    assert.ok(point, 'click target visible');
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async function until(expression, timeout) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { try { if (await cdp.eval(expression)) return true; } catch {} await sleep(100); }
    return false;
  }
  async function shot(name) {
    const s = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, `20261216-feedback-version-gate-real-${name}.png`);
    fs.writeFileSync(file, Buffer.from(s.data, 'base64'));
    report.screenshots.push(file);
  }
  const gateOpen = '!!document.querySelector(".hf-vgate")?.open';
  const feedbackOpen = '!!document.querySelector(".hub-feedback-dialog")?.open';
  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'feedback-version-gate-real' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    assert.ok(await until('!!document.getElementById("options-feedback") && !!window.__hubFeedback', 60000), 'feedback menu entry');
    await cdp.eval(`(()=>{const ipc=require('electron').ipcRenderer;const invoke=ipc.invoke.bind(ipc);window.__t={send:0,check:0};
      ipc.invoke=(ch,...a)=>{if(/^hub-feedback:(send|welink-send|welink-copy-open|issue-submit|issue-copy-open)$/.test(ch)){window.__t.send++;return Promise.reject(Error('Test forbids outbound feedback'));}
        if(ch==='app-update:check')window.__t.check++;
        return invoke(ch,...a);};return true})()`);

    const started = Date.now();
    await require('./helpers/settings-navigator').openSettingsAt(cdp, async s => press(await rect(s)), 'help');
    await press(await rect('[data-setting-action="options-feedback"]'));
    assert.ok(await until(`${gateOpen} || ${feedbackOpen}`, 10000), 'either the prompt or the feedback dialog shows within 10 s');
    report.firstVisibleMs = Date.now() - started;
    const r = await cdp.eval(`require('electron').ipcRenderer.invoke('hub-feedback:version-check')`);
    report.check = r;
    const gate = await cdp.eval(gateOpen);
    report.steps.push({ step: 'open', status: r && r.status, gateShown: gate });
    await sleep(400);
    await shot(gate ? 'prompt-1440' : 'feedback-1440');
    if (r.status === 'outdated') {
      assert.ok(gate, 'outdated → prompt shown');
      assert.equal(await cdp.eval(feedbackOpen), false, 'outdated → feedback not opened yet');
      if (REAL_UPGRADE) {
        await press(await rect('.hf-vgate [data-hf-vg="upgrade"]'));
        const phases = [];
        const end = Date.now() + 180000;
        let last = '';
        while (Date.now() < end) {
          const st = await cdp.eval('JSON.stringify((({phase,progress,error,latest})=>({phase,progress,error,latest:latest&&latest.version}))(window.__appUpdate.state()||{}))').catch(() => '{}');
          const s = JSON.parse(st || '{}');
          if (s.phase !== last) { phases.push({ at: Date.now() - started, ...s }); last = s.phase; }
          if (['ready', 'downloaded', 'error'].includes(s.phase)) break;
          await sleep(1000);
        }
        report.upgradePhases = phases;
        report.checkCalls = await cdp.eval('window.__t.check');
        await shot('after-upgrade-1440');
        assert.equal(report.checkCalls, 1, 'one manual check');
        assert.ok(phases.some(p => ['available', 'downloading', 'ready', 'downloaded'].includes(p.phase)), 'update found and download started: ' + JSON.stringify(phases));
        assert.equal(await cdp.eval(feedbackOpen), false);
      }
    } else {
      assert.ok(!gate, `${r.status} → no prompt`);
      assert.ok(await cdp.eval(feedbackOpen), `${r.status} → feedback opened directly`);
    }
    assert.equal(await cdp.eval('window.__t.send'), 0);
    report.ok = true;
  } finally {
    if (hub) await gracefulQuit(hub).catch(() => {});
    if (PRETEND) for (const [f, text] of originals) fs.writeFileSync(f, text);
    if (cdp) await cdp.close().catch(() => {});
    fs.writeFileSync(path.join(out, '20261216-feedback-version-gate-real-result.json'), JSON.stringify(report, null, 2) + '\n');
  }
  console.log(JSON.stringify({ ok: report.ok, check: report.check, firstVisibleMs: report.firstVisibleMs, upgradePhases: report.upgradePhases }));
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
