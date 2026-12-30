'use strict';
// 「年度徽章」页签整机验收：隔离实例 + 示例档案 + 假 WeLink 命令行，不登录、不联网、不调模型。
// 走一遍：左栏入口 → 封面 → 本机统计 → 徽章墙 → 点开一位 → 分享图 → 我的画像 → 找人单独分析 → 切页收起 → 助理页按钮回来。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..'), out = path.resolve(process.argv[2] || 'artifacts/annual-badges-tab');
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-badges-tab-')), dataDir = path.join(root, 'data'), dir = path.join(dataDir, 'company-assistant');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const { settings } = require('./fixtures/annual-badges').fixture(dir);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings));
  const result = { passed: false, checks: [] };
  let hub, c;
  const ok = (name, v = true) => { assert.ok(v, name); result.checks.push(name); };
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'annual-badges-tab', extraEnv: {
      APPDATA: path.join(root, 'appdata'), // 桌面端 WeLink 的登录文件在这下面，隔离测试不读真的
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_BADGE_SEASON: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_LOG: path.join(root, 'welink.jsonl'), WELINK_STANDIN_PAD: '0', WELINK_STANDIN_GROUPS: '22',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }) } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(150); } throw Error('Timeout: ' + expr); };
    const click = async s => {
      await until(`!!document.querySelector(${JSON.stringify(s)})`);
      const p = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(s)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...p });
    };
    const text = s => c.eval(`document.querySelector(${JSON.stringify(s)})?.innerText||''`);
    const shot = async n => { await _waitMs(500); const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, `20261222-${n}.png`), Buffer.from(s.data, 'base64')); };
    const { railClick } = require('./helpers/rail-nav');
    const open = "document.body.classList.contains('annual-badges-page-open')";
    await until("document.getElementById('btn-annual-badges')&&!document.getElementById('btn-annual-badges').hidden", 60000);
    await railClick(c, click, 'btn-annual-badges'); await until("!!document.querySelector('.abr-stage')", 60000); ok('没开过助理页，左栏入口点开直接出年度报告，不用先过封面');
    await until("document.getElementById('btn-annual-badges').classList.contains('cw-current')"); ok('左栏高亮当前页');
    ok('独立限定入口看得见，名称与限定标不截断', await c.eval("(()=>{if(document.documentElement.dataset.railGroups&&document.documentElement.dataset.cardStyle!=='clean'&&document.querySelector('#rail-cats .rail-cat')){const t=document.querySelector('#rail-cats [data-key=\"annual-badges\"]'),n=t?.querySelector('.rail-cat-name'),tag=t?.querySelector('.rail-cat-tag'),r=t?.getBoundingClientRect();return !!t&&t.classList.contains('on')&&r.width>0&&n.scrollWidth<=n.clientWidth+1&&!!tag&&/限定|分析中|写信中|\\d+\\/\\d+/.test(tag.textContent)}const b=document.getElementById('btn-annual-badges'),i=b.querySelector('svg').getBoundingClientRect(),l=b.querySelector('.btn-label'),r=b.getBoundingClientRect(),t=l.getBoundingClientRect();return i.width>=15&&i.height>=18&&l.scrollWidth<=l.clientWidth+1&&t.bottom<=r.bottom+1})()"));
    ok('不用 Agent 直接出年度报告', /年轮/.test(await text('.abr-stage')));
    const pages = await c.eval("document.querySelectorAll('.abr-bars button').length"); ok('报告至少八页', pages >= 8); await shot('1b年度报告');
    { // 点画面右半边、左半边，滚轮，各翻一页
      const at = k => until(`/^${k} \\//.test(document.querySelector('.abr-ctl span').textContent)`), r = await c.eval("(()=>{const r=document.querySelector('.abr-stage').getBoundingClientRect();return{x:r.x,y:r.y,w:r.width,h:r.height}})()"), hit = async k => { for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, x: r.x + r.w * k, y: r.y + r.h * .12 }); };
      await hit(.9); await at(2); await hit(.1); await at(1); ok('点画面右边下一页、左边上一页');
      // 隐藏窗口里真滚轮一下要几百毫秒才处理完，发不出「一划几十下」，所以真滚轮一下一下发，连着的那一划在页面里一口气发
      const wheel = async d => { await _waitMs(900); await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: r.x + r.w / 2, y: r.y + r.h / 2, deltaX: 0, deltaY: d }); };
      await wheel(120); await at(2); ok('滚轮往下翻到下一页'); await _waitMs(900);
      await c.eval("(()=>{const s=document.querySelector('.abr-stage');for(let i=0;i<20;i++)(document.querySelector('.abr-stage')||s).dispatchEvent(new WheelEvent('wheel',{deltaY:40,bubbles:true,cancelable:true}))})()"); await at(3); await _waitMs(900); ok('触控板一划只翻一页', /^3 \//.test(await text('.abr-ctl span')));
      await wheel(-120); await at(2); await wheel(-120); await at(1); ok('滚轮往上翻回来');
    }
    for (let i = 1; i < pages; i++) { await click('.abr-ctl [aria-label="下一页"]'); await until(`/^${i + 1} \\//.test(document.querySelector('.abr-ctl span').textContent)`); }
    ok('翻到最后一页是总结', /看十枚徽章/.test(await text('.abr-stage'))); await shot('1c年度总结');
    await click('[data-ab="share-slide"]'); await until("document.querySelector('[data-ab-canvas]')?.height===1440", 20000);
    { const url = await c.eval("document.querySelector('[data-ab-canvas]').toDataURL()"); ok('竖版分享图画得出来、能导出', url.length > 100000); ok('年度报告分享图默认不带姓名', await c.eval("document.querySelector('[data-ab-opt=\"name\"]').checked===false")); fs.writeFileSync(path.join(out, '20261223-年度总结分享图.png'), Buffer.from(url.slice(22), 'base64')); }
    await click('[data-ab="share-close"]'); await click('[data-tab="top"]'); await until("document.querySelectorAll('.ab-card').length===10", 60000);
    ok('十枚徽章互不重复', new Set(await c.eval("[...document.querySelectorAll('.ab-card b')].map(e=>e.textContent)")).size === 10); ok('本机统计出十位');
    ok('一屏放下，不出滚动条', await c.eval("(()=>{const m=document.querySelector('.ab-main');return m.scrollHeight<=m.clientHeight+2&&[...document.querySelectorAll('.ab-card')].every(e=>e.getBoundingClientRect().bottom<=innerHeight)})()"));
    await shot('2徽章墙');
    const modelDialog = 'dialog[data-ab-modal="pick"][open]';
    const closeModel = async (button, expected) => {
      await click(button); await until(`!!document.querySelector('${modelDialog}')`);
      const consent = await text(modelDialog);
      ok(expected + '先说明内容、耗时与脱敏范围', consent.includes(expected) && /1\.5 万字/.test(consent) && /密码、口令/.test(consent) && /分钟|秒/.test(consent));
      await click(modelDialog + ' [data-ab="modal-cancel"]');
      await until(`!document.querySelector('${modelDialog}')`);
    };
    await closeModel('[data-ab-right] > [data-ab="start-top"]', '十佳故事与画像');
    await click('[data-ab="menu"]'); await click('[data-ab="clear"]');
    await click('dialog[data-ab-modal="confirm"] [data-ab="modal-cancel"]');
    ok('取消删除保留十枚徽章', await c.eval("document.querySelectorAll('.ab-card').length===10"));
    await click('.ab-card[data-i="1"]'); await until("!!document.querySelector('.ab-person')"); ok('点开一位', /云朵卷/.test(await text('.ab-person')));
    await click('[data-ab="next"]'); await until("document.querySelector('.ab-step span').textContent.trim()==='3 / 10'"); ok('翻到下一位');
    await click('[data-ab="share-person"]'); await until("document.querySelector('[data-ab-canvas]')?.height===1460"); await _waitMs(600);
    const png = "document.querySelector('[data-ab-canvas]').toDataURL()", bare = await c.eval(png);
    const nameOff = "document.querySelector('[data-ab-opt=\"name\"]').checked===false"; ok('单人徽章分享图默认不带姓名', await c.eval(nameOff));
    await shot('3分享');
    await click('[data-ab-opt="name"]'); await _waitMs(800); ok('勾上姓名后图片才变', await c.eval(png) !== bare);
    fs.writeFileSync(path.join(out, '20261222-分享图.png'), Buffer.from(bare.slice(22), 'base64'));
    await click('[data-ab="share-close"]'); await click('[data-tab="self"]'); await until("!!document.querySelector('.ab-local .ab-why')"); ok('没有 Agent 也有沟通人格画像'); await shot('3b画像');
    await closeModel('.ab-more [data-ab="start-top"]', '十佳故事与画像');
    await click('[data-tab="person"]'); await click('[data-ab-query]'); await c.send('Input.insertText', { text: '星辰' }); await click('[data-ab="search"]');
    await until("!!document.querySelector('.ab-hit')", 30000); ok('按姓名找到人', /星辰花/.test(await text('.ab-hit'))); await shot('4找人');
    ok('点之前就写明会做什么', /只在本机统计|未读会变已读/.test(await text('.ab-side'))); await click('.ab-hit'); await until("!document.querySelector('.ab-hit')&&!!document.querySelector('.ab-body .ab-run,.ab-body .ab-person,.ab-body .ab-failed')"); ok('点一位就开始，不再先选看多久'); await shot('4b单人');
    await railClick(c, click, 'btn-home'); await until('!' + open); ok('点主页自动收起');
    await railClick(c, click, 'btn-company-assistant'); await until("!!document.querySelector('[data-ca=annual-badges]')", 45000); await click('[data-ca=annual-badges]'); await until(open); ok('助理页按钮进新页');
    await until("document.querySelectorAll('.ab-card,.ab-side').length>0"); ok('结果还在');
    await c.eval("require('electron').ipcRenderer.emit('escape-home')"); await until('!' + open); ok('快捷键、指令面板回主页时收起');
    await railClick(c, click, 'btn-annual-badges'); await until(open);
    await railClick(c, click, 'btn-company-meeting'); await until('!' + open); ok('打开会议页时自动收起');
    await railClick(c, click, 'btn-annual-badges'); await until(open);
    ok('页面压在最上面', await c.eval("(()=>{const r=document.querySelector('.ab-main').getBoundingClientRect();return[.2,.5,.8].every(k=>!!document.elementFromPoint(r.x+r.width*k,r.y+r.height*.9)?.closest('#annual-badges-page'))&&getComputedStyle(document.getElementById('annual-badges-page')).zIndex==='880'})()"));
    await click('[data-tab="top"]'); await click('[data-ab="menu"]'); ok('「更多」里不再有收起入口', !(await c.eval("!!document.querySelector('[data-ab=hide-nav]')")));
    result.passed = true;
  } catch (e) { result.error = e.stack; result.startup = e.logTail; process.exitCode = 1; try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, '20261222-失败.png'), Buffer.from(s.data, 'base64')); } catch { /* 窗口没起来 */ } }
  finally {
    if (hub) result.teardown = await gracefulQuit(hub); if (c) await c.close();
    fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result));
  }
})();
