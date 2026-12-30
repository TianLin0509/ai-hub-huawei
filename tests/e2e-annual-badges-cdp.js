'use strict';
// Isolated desktop, synthetic local archive, real assistant and IPC.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/annual-badges-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-annual-badges-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const dir = path.join(dataDir, 'company-assistant');
  const {settings} = require('./fixtures/annual-badges').fixture(dir);
  fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify(settings));
  const log = path.join(root, 'welink-commands.jsonl');
  const result = { passed: false, testRoot: root, checks: [], fixture: 'isolated Hub, real renderer and settings IPC, welink-cli stand-in with synthetic conversations' };
  let hub, c;
  const stop = async () => { if (hub) { result.teardown = await gracefulQuit(hub); hub = null; } if (c) { await c.close(); c = null; } };
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name), Buffer.from(s.data, 'base64')); result.checks.push('screenshot ' + name); };
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'annual-badges', extraEnv: {
      APPDATA: path.join(root, 'appdata'), // 桌面端 WeLink 的登录文件在这下面，隔离测试不读真的
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_LOG: log, WELINK_STANDIN_PAD: '0', WELINK_STANDIN_GROUPS: '22',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(150); } throw Error('Timeout: ' + expr); };
    const click = async selector => {
      await until(`!!document.querySelector(${JSON.stringify(selector)})`);
      const point = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    };

    const { railClick } = require('./helpers/rail-nav');
    await railClick(c, click, 'btn-company-assistant');
    await until("!!document.querySelector('[data-ca=annual-badges]')");
    await until("require('electron').ipcRenderer.invoke('company-assistant:status').then(x=>x.archive?.available===true)", 45000);
    await shot('20261218-badges-entry.png');
    await c.eval('delete window.__annualBadgesShow'); // 本脚本只验旧弹窗；新页签见 e2e-annual-badges-tab-cdp.js
    await click('[data-ca=annual-badges]');
    const ui = s => "document.getElementById('annual-badges-host')?.shadowRoot?.querySelector("+JSON.stringify(s)+")";
    const press = async s => {
      await until('!!'+ui(s));
      const point = await c.eval("(()=>{const r="+ui(s)+".getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()");
      for (const type of ['mousePressed','mouseReleased']) await c.send('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...point});
    };
    await until('!!'+ui('#start'));
    assert.match(await c.eval(ui('#stage')+'.innerText'), /CodeAgent.*分钟/);
    assert.ok(await c.eval(ui('#badges')+'.scrollHeight <= '+ui('#badges')+'.clientHeight'));
    await shot('20261218-badges-consent.png');
    await press('#start');
    await until('!!'+ui('#progress'));
    await press('#exit');
    await until("!document.getElementById('annual-badges-host')");
    await click('[data-ca=annual-badges]');
    await press('#local');
    await until('!!'+ui('[data-i="9"]'));
    assert.match(await c.eval(ui('.ranking')+'.innerText'),/14,010/);
    await shot('20261218-badges-peers.png');
    await press('[data-i="1"]');
    await press('[data-detail]');
    await until(ui('#popup')+".innerText.includes('薄荷熊')");
    await press('#cancel');
    await press('#myself');
    await until('!!'+ui('#evidence'));
    await shot('20261218-badges-self.png');
    await press('#evidence');
    await until(ui('#popup')+".innerText.includes('统计') || "+ui('#popup')+".innerText.includes('工作请求')");
    await press('#cancel');
    await press('#share');
    await until('!!'+ui('[data-person="0"]'));
    const canvas = ui('#poster')+'.toDataURL()';
    const masked = await c.eval(canvas);
    await shot('20261218-badges-share.png');
    await press('[data-person="0"]');
    assert.ok(await c.eval(canvas)===masked);
    await press('#yes');
    assert.ok(await c.eval(canvas)!==masked);
    await press('#cancel');
    await until('!'+ui('#poster'));
    await press('#share');
    assert.ok(await c.eval(canvas)===masked);
    await press('#cancel');
    await press('#scope');
    await until(ui('#popup')+".innerText.includes('北京时间')");
    await press('#cancel');
    await press('#clear');
    await press('#remove');
    await until("!document.getElementById('annual-badges-host')");
    assert.ok(fs.existsSync(path.join(dir,'archive')));
    // 展示长短不一的模型结果，使用虚构回复，不触发任何真实登录或网络调用。
    const fake = {
      first:'2026-01-01',last:'2026-12-18',eligible:10,tokens:4216,
      people:Array.from({length:10},(_,i)=>({i,tag:'默契核对搭档',story:'你抛出一个问号，对方递来一张表格。两个人一来一回，把今天的难题变成明天的清单。',name:'纸飞机',n:100-i,m:50,r:50-i,d:3})),
      work:{peers:10,count:25,goal:15,action:22,timed:14,missing:8},
      self:{heading:'我习惯把讨论变成行动',obs:'对方提出需求时，我常先问清要解决的问题，再说我接下来做什么。',strength:'我能把各自要做的事情说清楚',basis:'抽到的对话里，我经常在讨论后补一句自己要跟进的事。',better:'把反馈时间也写进下一步',advice:'我明天下午三点前整理出第一版，发你确认。'},
    };
    await c.eval(`(()=>{require(${JSON.stringify(path.join(repo,'renderer/annual-badges.js'))}).openBadges({
      document,ipcRenderer:{on(){},removeListener(){},invoke:async(_,req)=>({ok:true,ticket:'fixture',result:${JSON.stringify(fake)}})}
    });return true})()`);
    await press('#start');
    await until('!!'+ui('[data-i="9"]'));
    assert.match(await c.eval(ui('.prize')+'.innerText'),/问号/);
    await shot('20261218-badges-ai-peers.png');
    await press('#myself');
    assert.match(await c.eval(ui('.work')+'.innerText'),/第一版/);
    assert.ok(await c.eval(ui('.frame')+'.scrollHeight <= '+ui('.frame')+'.clientHeight + 2'));
    await shot('20261218-badges-ai-self.png');
    await press('#exit');
    result.passed=true;
  } catch(error) {
    result.error=error.stack;
    if (error.logTail) result.startup=error.logTail;
    process.exitCode=1;
    if(c)try { await shot('20261218-badges-failure.png'); }catch{}
  } finally {
    await stop();
    fs.writeFileSync(path.join(out,'20261218-annual-badges.json'),JSON.stringify(result,null,2));
    console.log(JSON.stringify(result));
  }
})();
