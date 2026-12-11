'use strict';
// Issue #2 真实界面：隔离 Hub + welink-cli 替身（合成会话与消息），按提问人的路径走一遍：
// 打开助理 → 设置 → 「汇总忽略」页签 → 从最近会话勾选一个群 + 填名称关键字 → 保存 → 刷新数据，
// 核对设置落盘、被忽略的会话不再发 WeLink 查询、快照里没有它们的消息、「简报与提醒」页显示忽略摘要。
// 用法：node tests/e2e-assistant-ignore-conversations-cdp.js [截图输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/assistant-ignore-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-assistant-ignore-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const log = path.join(root, 'welink-commands.jsonl');
  const result = { passed: false, testRoot: root, checks: [], fixture: 'isolated Hub, real renderer and settings IPC, welink-cli stand-in with synthetic conversations' };
  let hub, c;
  const stop = async () => { if (hub) { result.teardown = await gracefulQuit(hub); hub = null; } if (c) { await c.close(); c = null; } };
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name), Buffer.from(s.data, 'base64')); result.checks.push('screenshot ' + name); };
  // 全新数据目录、没取过数据（返工 r1：首用路径从空状态开始，就在「汇总忽略」页签里点「刷新数据」，列表要就地出现）。
  // 替身 CLI 的会话：同事甲、项目群A、手机专用群、部门大群、同事丁 + 22 个群；每个 WeLink 请求间隔 3 秒，第一轮取数约 2 分钟。
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const rawFile = path.join(dataDir, 'company-assistant', `raw-${day}.json`);
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'assistant-ignore', extraEnv: {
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
    const settingsFile = path.join(dataDir, 'company-assistant', 'settings.json');
    const commands = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)) : [];
    const historyFor = (list, id) => list.filter(a => a[1] === 'query-history-message' && a.includes(id)).length;

    await click('#btn-company-assistant');
    await click('[data-ca="settings"]');
    // 全新数据目录：默认没有忽略任何会话
    await until(`!!document.querySelector('[data-slot="ignore-summary"]')`);
    assert.match(await c.eval(`document.querySelector('[data-slot="ignore-summary"]').textContent`), /无（默认全部会话都看）/);
    result.checks.push('fresh data dir: brief tab says nothing ignored by default');
    await click('.ca-tabs [data-ca="settings-tab:ignore"]');
    await until(`document.querySelector('.ca-tab-body[data-tab="ignore"]')?.textContent.includes('还没有最近会话可选')`);
    await shot('20261201-m6-issue2-ignore-tab-first-use.png');
    // 空状态里先填关键字（带 &，核对不会显示成转义符），再就地点「刷新数据」：取完数据后列表要自己出现，关键字草稿保留
    await click('[data-f="ignoreKeywords"]');
    await c.send('Input.insertText', { text: '值班，R&D' });
    await click('.ca-tab-body[data-tab="ignore"] [data-ca="refresh"]');
    await until(`[...document.querySelectorAll('.ca-ignore-name')].some(e=>e.textContent==='部门大群')`, 300000);
    assert.equal(await c.eval(`document.querySelector('[data-f="ignoreKeywords"]').value`), '值班，R&D', 'keyword draft kept across the in-place redraw');
    assert.equal(await c.eval(`document.querySelector('.ca-settings-head .ca-tab.on')?.textContent`), '收集与忽略', 'still on the same tab');
    for (const end = Date.now() + 120000; Date.now() < end && !(fs.existsSync(rawFile) && Object.keys(JSON.parse(fs.readFileSync(rawFile, 'utf8')).messages || {}).length);) await _waitMs(500);
    const first = JSON.parse(fs.readFileSync(rawFile, 'utf8'));
    assert.ok(first.messages['g-200']?.length, 'before: 部门大群 messages are collected');
    result.checks.push('first use: empty state → 刷新数据 in the tab → list appears in place, keyword draft kept; 部门大群 collected before ignoring');
    assert.ok(await c.eval(`!!document.querySelector('[data-ignore-page="1"]')`), 'more than one page of recent conversations → pager');
    await shot('20261201-m6-issue2-ignore-tab-empty.png');
    // 用筛选框找到「部门大群」再勾选
    await click('[data-f="ignore-search"]');
    await c.send('Input.insertText', { text: '部门' });
    await until(`document.querySelectorAll('[data-ignore-id]').length===1`);
    await click('[data-ignore-id="g-200"]');
    await until(`document.querySelector('[data-slot="ignore-count"]').textContent.includes('已勾选 1 个')`);
    const noScroll = await c.eval(`(()=>{const p=document.querySelector('[data-slot="panel"]');return p.scrollHeight<=p.clientHeight+2})()`);
    result.noVerticalScroll1440 = noScroll;
    await click('[data-x="ignore-save"]');
    await until(`document.querySelector('[data-slot="ignore-msg"]').textContent.includes('已保存')`);
    const savedMsg = await c.eval(`document.querySelector('[data-slot="ignore-msg"]').textContent`);
    assert.ok(savedMsg.includes('R&D') && !savedMsg.includes('&amp;') && savedMsg.includes('1 个群或联系人'), 'saved message is plain text from the returned settings: ' + savedMsg);
    await shot('20261201-m6-issue2-ignore-tab-saved.png');
    const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.deepEqual(saved.ignoreConversations.map(x => x.id), ['g-200']);
    assert.deepEqual(saved.ignoreKeywords, ['值班', 'R&D']);
    result.checks.push('saved via real IPC: ignoreConversations=[g-200], ignoreKeywords=[值班, R&D]; status text shows R&D unescaped');

    const mark = commands().length;
    await click('.ca-tabs [data-ca="settings-tab:welink"]');
    await click('[data-ca="refresh"]');
    for (const end = Date.now() + 300000; Date.now() < end;) { const n = commands().slice(mark); if (n.some(a => a[1] === 'query-recent-conversation') && fs.statSync(rawFile).mtimeMs > Date.now() - 60000 && JSON.parse(fs.readFileSync(rawFile, 'utf8')).at > first.at) break; await _waitMs(300); }
    await _waitMs(1500);
    const after = commands().slice(mark), second = JSON.parse(fs.readFileSync(rawFile, 'utf8'));
    assert.ok(second.at > first.at, 'a new collection round ran');
    assert.equal(historyFor(after, 'g-200'), 0, 'ignored group is no longer queried');
    const dutyIds = (second.conversations || []).filter(x => x.name.includes('值班')).map(x => x.id);
    assert.ok(dutyIds.length > 0);
    assert.ok(dutyIds.every(id => historyFor(after, id) === 0), 'keyword-matched groups are not queried');
    assert.equal(second.messages['g-200'], undefined);
    assert.ok(second.messages['g-100']?.length && second.messages.colleague_a?.length, 'other conversations still collected');
    assert.equal(second.scope.ignored, 1 + dutyIds.length);
    result.checks.push(`after: g-200 and ${dutyIds.length} 值班 groups not queried, not in snapshot; scope.ignored=${second.scope.ignored}; other conversations unaffected`);

    await click('.ca-tabs [data-ca="settings-tab:brief"]');
    await until(`document.querySelector('[data-slot="ignore-summary"]').textContent.includes('1 个群或联系人')`);
    assert.match(await c.eval(`document.querySelector('[data-slot="ignore-summary"]').textContent`), /值班、R&D/);
    await shot('20261201-m6-issue2-brief-summary.png');
    result.checks.push('brief tab shows the ignore summary and entry button');
    assert.ok(commands().every(a => !(a[0] === 'auth' && a[1] === 'login') && !/^send-/.test(a[1] || '')), 'no login or send commands');
    result.passed = true;
  } catch (error) {
    result.error = error.stack; process.exitCode = 1;
    if (c) try { await shot('20261201-m6-issue2-failure.png'); } catch {}
  }
  finally { await stop(); fs.writeFileSync(path.join(out, '20261201-m6-issue2-result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result)); }
})();
