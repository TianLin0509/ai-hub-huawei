'use strict';
// #132 返工（真 Hub + CDP，隔离数据）：CodeAgent 临时 serve 起来即退出（先打原因、再打一长串调用栈，照 323 候选包真机输出）时，
// 启动中心选 CodeAgent 要在看得见的提示行里显示原因（含「Unknown serve option」）和「重新读取」，不只藏在折叠的「配置说明」里。
// 用法：node tests/e2e-codeagent-catalog-failure-visible-132-cdp.js <输出目录> [--shot=<文件名前缀>]
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const OUT = path.resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : path.join(REPO, 'artifacts', 'codeagent-catalog-failure-132'));
const SHOT = (process.argv.find(a => a.startsWith('--shot=')) || '').slice(7) || 'catalog-failure';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function main() {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-132-catalog-'));
  const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal');
  for (const dir of [DATA, WORK, PERSONAL, OUT]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(PERSONAL, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'a00000001', expiresAt: Date.now() + 72 * 3600e3 } }));
  fs.writeFileSync(path.join(PERSONAL, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-Auto' }));
  const command = path.join(ROOT, 'codeagent.cmd'), router = path.join(ROOT, 'codeagent-router.cjs');
  // 照真机：包装给每条命令都多带了一个 CodeAgent 不认识的参数，serve 和交互式读菜单都起来即退出；只有查版本交给现成的假 CodeAgent。
  fs.writeFileSync(router, `if (!process.argv.some(a => a === '--version' || a === '-v')) {
  const stack = Array.from({ length: 13 }, (_, i) => '    at f' + i + ' (C:/Agent/bin/app/cli.js:17297:' + (7000 + i) + ')');
  process.stderr.write(['Fatal startup error:', 'Unknown serve option: --rsi-break-132', ...stack, '', ''].join('\\r\\n'));
  process.exit(1);
}
require(${JSON.stringify(path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent-fake.js'))});`);
  fs.writeFileSync(command, `@echo off\r\n"${process.execPath}" "${router}" %*\r\n`);
  const report = { checks: [], shots: [], root: ROOT };
  const check = (label, condition = true) => { assert(condition, label); report.checks.push(label); console.log('PASS ' + label); };
  let hub, c;
  const until = async (expression, label, timeout = 45000) => {
    const end = Date.now() + timeout; let last;
    while (Date.now() < end) { try { last = await c.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(150); }
    throw new Error(`Timeout ${label}: ${JSON.stringify(last)}`);
  };
  const invoke = (name, payload) => c.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(name)},${JSON.stringify(payload)})`);
  async function click(selector) {
    const xy = await until(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();if(!r.width||!r.height)return null;const x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);return h&&(h===e||e.contains(h))?{x,y}:null})()`, 'clickable ' + selector);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...xy });
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...xy, button: 'left', clickCount: 1 });
  }
  async function shot(name) {
    await sleep(400);
    const image = await c.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, `${name}.png`);
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.shots.push(file);
  }
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'catalog-failure-132', windowMode: 'hidden', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: command, AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, AI_HUB_CODEAGENT_SERVE: '1',
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0',
      CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof sessions !== 'undefined' && typeof selectSession === 'function'`, 'renderer ready', 60000);
    report.probe = await invoke('codeagent-pool:probe', { id: 'personal' }).catch(e => String(e));
    await click('#btn-new');
    await until('getComputedStyle(document.getElementById("new-session-menu")).display !== "none"', 'launch center');
    await until(`!!document.querySelector('.new-session-option[data-kind="codeagent"]')`, 'codeagent option', 30000);
    await sleep(1500);   // 选项列表还在按安装状态重排，等它稳定再点
    await click('.new-session-option[data-kind="codeagent"]');
    await until(`(()=>{const e=document.querySelector('.new-session-option[data-kind="codeagent"]');if(!/selected|active/.test(e.className)&&e.getAttribute('aria-selected')!=='true')e.click();return !document.getElementById('new-session-tuning-details').hidden||document.getElementById('new-session-tuning-note').textContent;})()`, 'codeagent selected', 15000);
    await until(`document.getElementById('new-session-tuning-note')?.textContent.includes('本次读取失败')`, 'failure recorded in tuning note', 30000);
    await sleep(500);
    const view = await c.eval(`(()=>{const w=document.getElementById('new-session-tuning-warning'),d=document.getElementById('new-session-tuning-details');
      const vis=e=>!!e&&!e.hidden&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';
      const btn=w&&[...w.querySelectorAll('button')].find(b=>b.textContent.includes('重新读取'));
      return {warning:w?w.textContent:'',warningVisible:vis(w),detailsOpen:!!(d&&d.open),noteText:document.getElementById('new-session-tuning-note')?.textContent||'',retryVisible:vis(btn)};})()`);
    report.view = view;
    await shot(SHOT);
    check('看得见的提示行显示读取失败原因（含 Unknown serve option）', view.warningVisible && /Unknown serve option/.test(view.warning));
    check('原因旁有可点的「重新读取」', view.retryVisible);
    check('原因不是调用栈', !/\bat f\d+ \(/.test(view.warning));
    report.passed = true;
  } catch (error) {
    report.error = error.stack;
    if (c) await shot(SHOT + '-failure').catch(() => {});
    process.exitCode = 1;
  } finally {
    if (c) await c.close().catch(() => {});
    if (hub) { try { report.teardown = await gracefulQuit(hub); } catch (error) { report.teardownError = error.stack; } }
    fs.writeFileSync(path.join(OUT, SHOT + '-report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ passed: !!report.passed, checks: report.checks, view: report.view, error: report.error && report.error.split('\n')[0] }, null, 2));
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
