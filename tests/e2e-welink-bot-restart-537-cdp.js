'use strict';
// #537 每次 Hub 重启后 WeLink 私聊助手都断：真实主进程 + 真实界面，WeLink 接口与网关换成本机假服务。
// 第 1 次启动扫码绑定并接通 → 退出 → 第 2 次启动（同一数据目录）不点任何东西应自动接通；
// 再把凭据弄坏重启，状态行显示原因和「立即重连」，恢复凭据后点一下就接通。
// 用法：node tests/e2e-welink-bot-restart-537-cdp.js [输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const assert = require('node:assert/strict');
const { WebSocketServer } = require('ws');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/welink-bot-restart-537');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const LIVE = 'document.querySelector(\'[data-slot="phone-live"]\')?.innerText||\'\'';

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-welink-537-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const result = { passed: false, testRoot: root, checks: [], fixture: 'isolated Hub x3 launches on one data dir, fake WeLink API + gateway on 127.0.0.1' };
  let confirm = false, connections = 0;
  const api = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && req.url.endsWith('/im-register/qrcode')) return res.end(JSON.stringify({ code: '200', data: { qrcode: 'Q1', accessToken: 'T1', pcUrl: 'welink://test?q=Q1', weUrl: 'h5://test/index.html?qrcode=Q1#/createAssistant' } }));
    if (req.url.includes('/qrcode-detail/')) return res.end(JSON.stringify({ code: '200', data: confirm ? { status: 2, ak: 'AK-test', sk: 'SK-test', name: '助手' } : { status: 0 } }));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(r => api.listen(0, '127.0.0.1', r));
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: p => [...p][0] });
  await new Promise(r => wss.on('listening', r));
  wss.on('connection', ws => { connections += 1; ws.on('message', raw => { const m = JSON.parse(String(raw)); if (m.type === 'register') ws.send(JSON.stringify({ type: 'register_ok' })); }); });
  let hub, c;
  const stop = async () => { if (c) { await c.close().catch(() => {}); c = null; } if (hub) { await gracefulQuit(hub); hub = null; } };
  const check = (name, ok, detail = '') => { result.checks.push({ name, ok: !!ok, detail }); assert.ok(ok, name + ' ' + detail); };
  const launch = async label => {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label, extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_LOG: path.join(root, 'welink-commands.jsonl'),
      ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
      CLAUDE_HUB_WELINK_BOT_BASE: 'http://127.0.0.1:' + api.address().port, CLAUDE_HUB_WELINK_BOT_WS: 'ws://127.0.0.1:' + wss.address().port + '/gw',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  };
  const until = async (expr, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(150); } throw Error('Timeout: ' + expr); };
  const click = async selector => {
    await until('!!document.querySelector(' + JSON.stringify(selector) + ')');
    const point = await c.eval('(()=>{const e=document.querySelector(' + JSON.stringify(selector) + ');e.scrollIntoView({block:"nearest"});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()');
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
  };
  const shot = async name => { const r = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name), Buffer.from(r.data, 'base64')); };
  const openPhone = async () => { await click('#btn-company-assistant'); await click('[data-ca="settings"]'); await click('.ca-tabs [data-ca="settings-tab:phone"]'); };
  const live = () => c.eval(LIVE);
  const liveHas = s => '(' + LIVE + ').includes(' + JSON.stringify(s) + ')';
  const credFile = path.join(dataDir, 'company-assistant', 'welink-bot.bin');
  try {
    await launch('welink-537-a');
    await openPhone();
    await c.eval('document.querySelector(".ca-bot-box").open=true');
    await click('[data-x="bot-register"]');
    await until('!!document.querySelector(".ca-bot-qr")');
    confirm = true;
    await until(liveHas('已接通'), 30000);
    check('第 1 次启动：扫码后接通', true);
    await shot('20261207-r6y2-537-1-bound.png');
    await stop();

    const before = connections;
    await launch('welink-537-b');
    await openPhone();
    try { await until(liveHas('已接通'), 30000); } catch { /* 下面断言给出状态行原文 */ }
    const text2 = await live();
    await shot('20261207-r6y2-537-2-after-restart.png');
    check('重启后不点任何东西自动接通（#537）', text2.includes('已接通') && connections > before, JSON.stringify({ text2, connections, before }));
    await stop();

    const good = fs.readFileSync(credFile);
    fs.writeFileSync(credFile, 'garbage');
    await launch('welink-537-c');
    await openPhone();
    await until('!!document.querySelector(\'[data-x="bot-reconnect"]\')', 30000);
    const text3 = await live();
    check('凭据读不出来：状态行写清原因并给「立即重连」', /凭据读不出来/.test(text3) && text3.includes('立即重连'), text3);
    await shot('20261207-r6y2-537-3-error-reconnect.png');
    fs.writeFileSync(credFile, good);
    await click('[data-x="bot-reconnect"]');
    const pressed = await c.eval('document.querySelector(\'[data-x="bot-reconnect"]\')?.innerText||"(已刷新)"');
    await until(liveHas('已接通'), 15000);
    check('点「立即重连」：立刻有反馈并接通', true, 'pressed=' + pressed);
    await shot('20261207-r6y2-537-4-reconnected.png');
    result.passed = true;
  } catch (e) { result.error = e.stack || String(e); try { result.live = await live(); await shot('20261207-r6y2-537-fail.png'); } catch { /* */ } }
  finally {
    await stop(); api.close(); wss.close();
    fs.writeFileSync(path.join(out, '20261207-r6y2-537-result.json'), JSON.stringify(result, null, 1));
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks.map(x => (x.ok ? 'ok ' : 'FAIL ') + x.name + (x.ok ? '' : ' ' + x.detail)), error: result.error?.split('\n')[0], live: result.live, out }));
    process.exit(result.passed ? 0 : 1);
  }
})();
