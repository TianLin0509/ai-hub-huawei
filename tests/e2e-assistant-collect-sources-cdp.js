'use strict';
// RSI 第二轮 R1 真实界面：隔离 Hub + welink-cli 替身（合成会议与会话），按提问同事的路径走一遍：
// 打开助理 → 取一次数 → 「今天」栏会议 Tab → 设置「收集与忽略」关掉「收集会议」「收集 WeLink 群聊」→ 再取数，
// 核对设置落盘、不再发会议/日程/群消息查询、「今天」栏写「已关」并能一键打开。
// 用法：node tests/e2e-assistant-collect-sources-cdp.js <before|after> [截图输出目录] [被测仓库目录，默认本仓库]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const mode = process.argv[2] === 'before' ? 'before' : 'after';
const out = path.resolve(process.argv[3] || 'artifacts/assistant-collect-sources-cdp');
const repo = path.resolve(process.argv[4] || path.join(__dirname, '..'));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-assistant-sources-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const log = path.join(root, 'welink-commands.jsonl');
  const result = { mode, passed: false, repo, testRoot: root, checks: [], fixture: 'isolated Hub, real renderer and settings IPC, welink-cli stand-in with synthetic meetings and conversations' };
  let hub, c;
  const stop = async () => { if (hub) { result.teardown = await gracefulQuit(hub); hub = null; } if (c) { await c.close(); c = null; } };
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(out, `20261211-r2-R1-${mode}-${name}.png`); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); result.checks.push('screenshot ' + file); };
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const rawFile = path.join(dataDir, 'company-assistant', `raw-${day}.json`);
  const settingsFile = path.join(dataDir, 'company-assistant', 'settings.json');
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'assistant-sources-' + mode, extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_LOG: log, WELINK_STANDIN_PAD: '0',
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
    const commands = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)) : [];
    const readRaw = () => JSON.parse(fs.readFileSync(rawFile, 'utf8'));
    const waitRound = async after => { for (const end = Date.now() + 300000; Date.now() < end;) { if (fs.existsSync(rawFile) && readRaw().at > after && !(await c.eval('!!document.querySelector(\'[data-ca="refresh"][disabled]\')'))) return readRaw(); await _waitMs(400); } throw Error('collection round did not finish'); };

    await click('#btn-company-assistant');
    await until(`!!document.querySelector('.ca-today [data-ca="refresh"]')`);
    await click('.ca-today [data-ca="refresh"]');
    const first = await waitRound(0);
    assert.ok((first.meetings || []).length > 0, 'default: meetings collected');
    assert.ok(Object.keys(first.messages || {}).some(id => id.startsWith('g-')), 'default: group messages collected');
    result.checks.push(`default (no switch in settings.json): ${first.meetings.length} meetings, groups ${Object.keys(first.messages).filter(id => id.startsWith('g-')).join(',')} collected`);
    // 真实用户多半已有当天简报（复审 P1-1）：按规则版简报写一份，重开页面，「会议」Tab 要挂角标。
    const B = require(path.join(repo, 'core/company-assistant/brief.js'));
    const briefFile = path.join(dataDir, 'company-assistant', `brief-${day}.json`);
    fs.writeFileSync(briefFile, JSON.stringify(B.fallbackBrief(first, { day, now: Date.now() })));
    await c.send('Page.reload'); await _waitMs(1500);
    await click('#btn-company-assistant');
    await until(`!!document.querySelector('[data-ca="d5tab:mtg"] i')`, 60000);
    result.meetingBadgeBefore = await c.eval(`document.querySelector('[data-ca="d5tab:mtg"] i').textContent`);
    await shot('0-overview-with-brief');
    await until(`!!document.querySelector('[data-ca="d5tab:mtg"]')`, 60000);
    await click('[data-ca="d5tab:mtg"]');
    await _waitMs(600);
    await shot('1-today-meetings');
    await click('[data-ca="settings"]');
    await click('.ca-tabs [data-ca="settings-tab:ignore"]');
    await until(`!!document.querySelector('.ca-tab-body[data-tab="ignore"]')`);
    await _waitMs(400);
    await shot('2-settings');
    if (mode === 'before') {
      result.hasSwitches = await c.eval(`!!document.querySelector('[data-f="collectMeetings"]')`);
      result.checks.push('before: settings tab has switches = ' + result.hasSwitches);
      result.passed = true;
      return;
    }

    // 关两个开关：勾一下就保存，状态行写「已关」，落盘
    await click('[data-f="collectMeetings"]');
    await until(`document.querySelector('[data-slot="collect-msg"]').textContent.includes('已关会议收集')`);
    await click('[data-f="collectGroups"]');
    await until(`document.querySelector('[data-slot="collect-msg"]').textContent.includes('已关群聊收集')`);
    const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.equal(saved.collectMeetings, false); assert.equal(saved.collectGroups, false);
    result.noVerticalScroll1440 = await c.eval(`(()=>{const p=document.querySelector('.ca-tab-body');return p.scrollHeight<=p.clientHeight+2})()`);
    await shot('3-settings-off');
    result.checks.push('switches saved on click via real IPC: collectMeetings=false, collectGroups=false');

    await click('[data-ca="close-panel"]');
    // 不刷新、不重新整理：总览和「会议」角标立即不再显示旧会议（复审 P1-1）
    await click('[data-ca="d5tab:all"]');
    await until(`!document.querySelector('[data-ca="d5tab:mtg"] i')`, 10000);
    assert.ok(fs.existsSync(briefFile) && JSON.parse(fs.readFileSync(briefFile, 'utf8')).sections.find(x => x.key === 'meetings').items.length > 0, 'brief on disk untouched');
    await _waitMs(500);
    await shot('3b-overview-off-no-refresh');
    result.checks.push(`immediate effect without refresh: meeting badge ${result.meetingBadgeBefore} -> none; brief file on disk unchanged`);
    const mark = commands().length;
    await click('.ca-today [data-ca="refresh"]');
    const second = await waitRound(first.at);
    const after = commands().slice(mark);
    const meetingCmds = after.filter(a => a[0] === 'meeting' || a[0] === 'calendar');
    const groupCmds = after.filter(a => a[1] === 'query-history-message' && a.includes('--group-id'));
    assert.equal(meetingCmds.length, 0, 'no meeting/calendar commands: ' + JSON.stringify(meetingCmds));
    assert.equal(groupCmds.length, 0, 'no group history commands: ' + JSON.stringify(groupCmds));
    assert.deepEqual(second.meetings, []);
    assert.equal(second.meetingCoverage?.status, 'off');
    assert.ok(!Object.keys(second.messages || {}).some(id => id.startsWith('g-')), 'no group messages in snapshot');
    assert.ok(Object.keys(second.messages || {}).some(id => !id.startsWith('g-')), 'private chats still collected');
    result.checks.push(`after switching off: ${after.length} WeLink commands, 0 meeting/calendar, 0 group history; private chats ${Object.keys(second.messages).join(',')}`);
    await click('[data-ca="d5tab:mtg"]');
    await until(`!!document.querySelector('[data-slot="source-off-meetings"]')`);
    await shot('4-today-meetings-off');
    await click('[data-ca="d5tab:msg"]');
    await until(`!!document.querySelector('[data-slot="source-off-groups"]')`);
    await shot('5-today-messages-off');
    result.checks.push('today panel shows 已关 lines with one-click 打开 buttons in 会议 and 消息 tabs');

    // 一键打开会议收集：点下立刻「打开中…」，结束后开关落盘为开、已关行消失、会议回来
    await click('[data-ca="d5tab:mtg"]');
    await click('[data-ca="collect-on:meetings"]');
    const busySeen = await c.eval(`(()=>{const b=document.querySelector('[data-ca="collect-on:meetings"]');return !b||b.disabled&&b.textContent.includes('打开中')})()`);
    result.busyFeedback = busySeen;
    await until(`!document.querySelector('[data-slot="source-off-meetings"]')`, 300000);
    const third = await waitRound(second.at);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).collectMeetings, true);
    assert.ok(third.meetings.length > 0, 'meetings are back after one-click enable');
    await _waitMs(800);
    await shot('6-today-meetings-back');
    result.checks.push(`one-click enable: busy feedback=${busySeen}; collectMeetings=true; ${third.meetings.length} meetings back`);
    assert.ok(commands().every(a => !(a[0] === 'auth' && a[1] === 'login') && !/^send-/.test(a[1] || '')), 'no login or send commands');
    result.passed = true;
  } catch (error) {
    result.error = error.stack; process.exitCode = 1;
    if (c) try { await shot('failure'); } catch {}
  }
  finally { await stop(); fs.writeFileSync(path.join(out, `20261211-r2-R1-${mode}-result.json`), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result)); }
})();
