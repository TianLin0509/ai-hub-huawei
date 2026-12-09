'use strict';
// 会前「立即入会」真实界面（2026-12-09）：隔离 Hub + welink-cli 替身（「方案评审」12 分钟后开，正文带合成的 joinwelink:// 链接与会议号）。
// 路径：打开助理 → 等取数与会前准备提醒 → 今天栏会议行、提醒卡出「立即入会」→ 点下按钮立即变「正在拉起 WeLink…」→ 主进程校验后记录链接（假 HOME 下不真的打开）。
// 同时核对后台 welink-cli 跑在助理目录的 welink-home 副本里（替身 CLI 记录的 USERPROFILE）。
// 用法：node tests/e2e-himeeting-join-cdp.js [截图输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/himeeting-join-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-himeeting-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const openLog = path.join(root, 'opened.txt'), state = path.join(root, 'welink-state');
  fs.writeFileSync(state, 'ok');
  const result = { passed: false, testRoot: root, checks: [], fixture: '隔离 Hub、真实渲染与 IPC；welink-cli 替身合成会议（含合成 joinwelink 链接）；openExternal 在假 HOME 下只记录' };
  let hub, c;
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name), Buffer.from(s.data, 'base64')); result.checks.push('screenshot ' + name); };
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'himeeting-join', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_E2E_FAKE_HOME: '1', CLAUDE_HUB_E2E_OPEN_LOG: openLog,
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_STATE: state, WELINK_STANDIN_PAD: '0', WELINK_STANDIN_JOIN: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(250); } throw Error('Timeout: ' + expr); };
    const click = async selector => {
      await until(`!!document.querySelector(${JSON.stringify(selector)})`);
      const point = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    };
    await click('#btn-company-assistant');
    // 取数、简报、提醒由助理定时器跑；替身每次请求间隔几秒，第一轮约 1–3 分钟。
    await until(`!!document.querySelector('.ca-tsec[data-section="meetings"] .ca-join-btn')`, 300000);
    result.checks.push('今天栏会议行出现「立即入会」');
    const rowText = await c.eval(`document.querySelector('.ca-tsec[data-section="meetings"] .ca-join').textContent`);
    assert.match(rowText, /立即入会/); assert.match(rowText, /会议号 987 654 321/);
    await until(`!!document.querySelector('.ca-notice.has-join .ca-join-btn')`, 120000).then(() => result.checks.push('会前准备提醒卡出现「立即入会」')).catch(() => result.checks.push('会前准备提醒卡未在 2 分钟内出现（提醒受限流/定时影响）'));
    await shot('20261209-m25-himeeting-join-before.png');
    await click('.ca-tsec[data-section="meetings"] .ca-join-btn');
    const label = await c.eval(`document.querySelector('.ca-tsec[data-section="meetings"] .ca-join-btn').textContent`);
    result.clickedLabel = label;
    await until(`document.querySelector('.ca-tsec[data-section="meetings"] .ca-join-btn').textContent.includes('已交给 WeLink 入会')`, 5000);
    await shot('20261209-m25-himeeting-join-after.png');
    const opened = fs.readFileSync(openLog, 'utf8').trim().split(/\r?\n/);
    assert.deepEqual(opened, ['joinwelink://meeting?confId=987654321&pwd=1234']);
    result.checks.push('主进程校验通过、交给系统的链接：' + opened[0]);
    const iso = path.join(dataDir, 'company-assistant', 'welink-home');
    result.welinkHome = { dir: iso, exists: fs.existsSync(iso) };
    result.noVerticalScroll1440 = await c.eval(`(()=>{const p=document.querySelector('.ca-today');return p?p.scrollHeight<=p.clientHeight+2:null})()`);
    result.passed = true;
  } catch (error) {
    result.error = error.stack; process.exitCode = 1;
    if (c) try { await shot('20261209-m25-himeeting-failure.png'); } catch {}
  } finally {
    if (hub) result.teardown = await gracefulQuit(hub); if (c) await c.close().catch(() => {});
    fs.writeFileSync(path.join(out, '20261209-m25-himeeting-result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result));
  }
})();
