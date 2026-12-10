'use strict';
// 助理提醒与待办真实界面（2026-12-10，#894 #517）：隔离 Hub + welink-cli 替身。
// 1) 今天有 4 条提醒（2 条到点的桌宠定时提醒 + 2 条系统提醒：关注词、会议太满）→ 今天栏「待办」Tab 4 条全部列出，每条都有关闭按钮，逐条点掉后都消失。
// 2) 在「待办」Tab 新建一条待办 → 正常退出 Hub → 用同一数据目录重启 → 待办还在。
// 用法：node tests/e2e-assistant-remind-todo-cdp.js [截图输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/assistant-remind-todo-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const TODO = '整理项目周会纪要（重启后还在）';

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-remind-todo-')), dataDir = path.join(root, 'data');
  const caDir = path.join(dataDir, 'company-assistant');
  fs.mkdirSync(caDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const state = path.join(root, 'welink-state'); fs.writeFileSync(state, 'ok');
  const now = Date.now();
  // 两条已到点、已弹出的桌宠定时提醒（未确认）
  const pet = [1, 2].map(i => ({ id: 'pet-reminder:e2e-' + i, title: ['交周报', '给同事乙回电话'][i - 1], detail: '', at: now - 120000 + i * 1000, sticky: true, state: 'pending', createdAt: now - 3600000, deliveredAt: now - 60000 + i * 1000, missed: false }));
  fs.writeFileSync(path.join(caDir, 'pet-reminders.json'), JSON.stringify({ version: 1, items: pet, daily: [] }));
  // 两条系统提醒（没有桌宠提醒 id）：关注词、会议太满
  const sys = [
    { id: 'kw:e2e:1', kind: 'keyword', title: '关注词「评审」：同事甲 在 项目群', text: '明天方案评审', at: now - 30000 },
    { id: 'overbooked:e2e', kind: 'overbooked', title: '今天的会议/日程记录有重叠或连续安排', text: '「项目周会」和「方案评审」时间重叠', at: now - 20000 },
  ];
  fs.writeFileSync(path.join(caDir, 'state.json'), JSON.stringify({ notices: sys, sent: Object.fromEntries(sys.map(n => [n.id, n.at])), sentTimes: [] }));
  const result = { passed: false, testRoot: root, checks: [], shots: [], fixture: '隔离 Hub、真实渲染与 IPC；提醒预置在数据目录（2 条桌宠定时提醒 + 2 条系统提醒），待办经界面新建，重启后核对' };
  const env = {
    AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
    CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_E2E_FAKE_HOME: '1', CLAUDE_HUB_E2E_OPEN_LOG: path.join(root, 'opened.txt'),
    CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_STATE: state, WELINK_STANDIN_PAD: '0',
    CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
  };
  let hub, c;
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, name); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
  const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(250); } throw Error('Timeout: ' + expr); };
  const start = async label => {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label, extraEnv: env });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`!!document.querySelector('#btn-company-assistant')`, 90000);
    await c.eval(`document.querySelector('#btn-company-assistant').click()`);
    await until(`!!document.querySelector('.ca-d5-tabs')`, 300000);
    await _waitMs(1500);
    await c.eval(`document.querySelector('.ca-d5-tabs [data-ca="d5tab:todo"]').click()`); await _waitMs(500);
  };
  // 「待办」Tab 每节按屏高只露前几条，其余收在「还有 N 条 ›」：点开这一节（标题以 title 开头）。
  const expand = title => c.eval(`(()=>{const s=[...document.querySelectorAll('.ca-d5-body section.sec')].find(x=>(x.querySelector('h3')?.textContent||'').startsWith(${JSON.stringify(title)}));const b=s&&s.querySelector('.ca-d5-more');if(b&&b.textContent.startsWith('还有')){b.click();return true}return false})()`).then(r => _waitMs(r ? 500 : 0));
  const rowIds = () => c.eval(`[...document.querySelectorAll('.ca-d5-body .ca-d5-row')].map(r=>r.dataset.row)`);
  try {
    await start('remind-todo-1');
    const ids = [...pet.map(p => p.id), ...sys.map(n => n.id)];
    await until(`[...document.querySelectorAll('.ca-d5-body section.sec h3')].some(h=>h.textContent.startsWith('提醒'))`, 60000);
    await expand('提醒');
    await until(`${JSON.stringify(ids)}.every(id=>document.querySelector('.ca-d5-body .ca-d5-row[data-row="'+CSS.escape(id)+'"]'))`, 60000);
    result.checks.push('4 条提醒（2 条桌宠定时 + 2 条系统）在「待办」Tab 全部列出');
    // 每条都有关闭按钮：桌宠的「完成 / 10 分钟后」，系统的「知道了」
    const btns = await c.eval(`${JSON.stringify(ids)}.map(id=>{const r=document.querySelector('.ca-d5-row[data-row="'+CSS.escape(id)+'"]');return [...r.querySelectorAll('button[data-ca]')].map(b=>b.dataset.ca+'='+b.textContent.trim())})`);
    result.buttons = btns;
    pet.forEach((p, i) => assert.ok(btns[i].some(b => b.startsWith('rem-done:' + p.id)), '桌宠提醒要有「完成」：' + p.id));
    sys.forEach((n, i) => assert.ok(btns[2 + i].some(b => b === 'notice-off:' + n.id + '=知道了'), '系统提醒要有「知道了」：' + n.id));
    result.checks.push('每条都有关闭按钮：桌宠提醒「完成 / 10 分钟后」，系统提醒「知道了」');
    await shot('20261210-remind-1-四条提醒都在.png');
    // 逐条点掉
    for (const [i, id] of ids.entries()) {
      const ca = i < 2 ? 'rem-done:' + id : 'notice-off:' + id;
      await c.eval(`document.querySelector('[data-ca="${ca}"]').click()`);
      await until(`!document.querySelector('.ca-d5-row[data-row="'+CSS.escape(${JSON.stringify(id)})+'"]')`, 15000);
      if (i === 2) await shot('20261210-remind-2-点掉三条后.png');
    }
    result.checks.push('4 条逐条点掉后都从今天栏消失');
    await shot('20261210-remind-3-全部点掉.png');
    // 新建待办
    await until(`!!document.querySelector('[data-slot="todo-input"]')`);
    await c.eval(`document.querySelector('[data-slot="todo-input"]').focus()`);
    await c.send('Input.insertText', { text: TODO });
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    for (const end = Date.now() + 15000; Date.now() < end && !(await c.eval(`[...document.querySelectorAll('.ca-d5-body .ca-d5-row')].some(r=>r.textContent.includes(${JSON.stringify(TODO)}))`));) { await expand('我的待办'); await _waitMs(500); }
    await until(`[...document.querySelectorAll('.ca-d5-body .ca-d5-row')].some(r=>r.textContent.includes(${JSON.stringify(TODO)}))`, 5000);
    result.checks.push('「待办」Tab 回车新建一条待办');
    await shot('20261210-remind-4-新建待办.png');
    await gracefulQuit(hub); hub = null; await _waitMs(1500);
    // 同一数据目录重启
    await start('remind-todo-2');
    for (const end = Date.now() + 60000; Date.now() < end && !(await c.eval(`[...document.querySelectorAll('.ca-d5-body .ca-d5-row')].some(r=>r.textContent.includes(${JSON.stringify(TODO)}))`));) { await expand('我的待办'); await _waitMs(500); }
    await until(`[...document.querySelectorAll('.ca-d5-body .ca-d5-row')].some(r=>r.textContent.includes(${JSON.stringify(TODO)}))`, 5000);
    result.checks.push('退出并用同一数据目录重启后，待办还在');
    result.afterRestart = await rowIds();
    assert.ok(!result.afterRestart.some(id => ids.includes(id)), '点掉的提醒重启后不再出现');
    result.checks.push('点掉的 4 条提醒重启后也没回来');
    await shot('20261210-remind-5-重启后待办还在.png');
    result.passed = true;
  } catch (error) {
    result.error = String(error.stack || error);
    try { if (c) await shot('20261210-remind-失败现场.png'); } catch { /* 截不到图 */ }
  } finally {
    try { c?.close?.(); } catch { /* 已断开 */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(out, '20261210-remind-result.json'), JSON.stringify(result, null, 1));
    console.log(JSON.stringify(result, null, 1));
    process.exit(result.passed ? 0 : 1);
  }
})();
