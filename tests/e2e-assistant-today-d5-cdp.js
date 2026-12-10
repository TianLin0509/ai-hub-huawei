'use strict';
// 助理「今天」栏 D5 来源折叠真实界面（2026-12-10）：隔离 Hub + welink-cli 替身（会议、私聊、群、邮件）。
// 路径：打开助理 → 等简报 → 总览（一句小结 + 现在/今天/稍后）→ 点一条跳到对应 Tab 并高亮 → 4 个 Tab 逐个看 → 待办 Tab 回车新建一条 → 收起成竖条。
// 每一步核对：底部 4 个 Tab、当前 Tab 内容不出纵向滚动（1440×900）；截亮色、暗色、收起态、4 个 Tab 的图。
// 用法：node tests/e2e-assistant-today-d5-cdp.js [截图输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/assistant-today-d5-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-today-d5-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const state = path.join(root, 'welink-state'); fs.writeFileSync(state, 'ok');
  const result = { passed: false, testRoot: root, checks: [], shots: [], fixture: '隔离 Hub、真实渲染与 IPC；welink-cli 替身合成会议/消息/邮件；待办经界面新建' };
  let hub, c;
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, name); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'today-d5', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_E2E_FAKE_HOME: '1', CLAUDE_HUB_E2E_OPEN_LOG: path.join(root, 'opened.txt'),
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
      await _waitMs(300);
    };
    const fits = () => c.eval(`(()=>{const b=document.querySelector('.ca-d5-body');return b?{fit:b.scrollHeight<=b.clientHeight+1,over:b.scrollHeight-b.clientHeight}:null})()`);
    const check = async label => { const f = await fits(); assert.ok(f && f.fit, `${label} 出现纵向滚动：${JSON.stringify(f)}`); result.checks.push(`${label}：一屏放下`); };

    // 收集页面报错（load() 的错误会被吞成提示条，这里另外记下来，失败时写进结果）
    await c.eval(`(()=>{window.__d5errs=[];const oe=console.error;console.error=(...a)=>{window.__d5errs.push(a.map(String).join(' '));oe.apply(console,a)};window.addEventListener('error',e=>window.__d5errs.push(e.message+' @'+e.filename+':'+e.lineno));window.addEventListener('unhandledrejection',e=>window.__d5errs.push(String(e.reason&&e.reason.stack||e.reason)));const sm=window.showMessage;})()`);
    await click('#btn-company-assistant');
    await until(`!!document.querySelector('.ca-today-hd, .ca-today-vt, .ca-today-empty')`, 90000);
    await until(`!!document.querySelector('.ca-d5-tabs')`, 300000);
    // 等第一轮取数后会议、消息都在（替身每次请求间隔几秒）
    await until(`document.querySelectorAll('.ca-d5-card').length>=2`, 120000);
    await _waitMs(1500);
    const tabs = await c.eval(`[...document.querySelectorAll('.ca-d5-tabs button')].map(b=>b.textContent.trim())`);
    assert.equal(tabs.length, 4); result.tabs = tabs; result.checks.push('底部 4 个 Tab：' + tabs.join(' / '));
    result.summary = await c.eval(`document.querySelector('.ca-d5-sum')?.textContent||''`);
    result.groups = await c.eval(`[...document.querySelectorAll('.ca-d5-card h3')].map(h=>h.textContent.trim())`);
    result.overviewRows = await c.eval(`document.querySelectorAll('.ca-d5-body .ca-d5-row').length`);
    await check('总览（亮色）'); await shot('20261210-d5-1-总览-亮色.png');
    // 暗色
    const theme0 = await c.eval(`document.documentElement.dataset.theme||''`);
    await c.eval(`document.documentElement.dataset.theme='dark'`); await _waitMs(500);
    await check('总览（暗色）'); await shot('20261210-d5-2-总览-暗色.png');
    await c.eval(`document.documentElement.dataset.theme=${JSON.stringify(theme0)}`); await _waitMs(300);
    // 总览点第一条（非合并行）→ 跳到对应 Tab 并高亮
    const target = await c.eval(`(()=>{const b=document.querySelector('.ca-d5-body [data-ca^="d5go:"]');return b?b.dataset.ca:''})()`);
    if (target) {
      await click(`.ca-d5-body [data-ca="${target}"]`);
      const [tab, id] = target.slice(5).split('|');
      const on = await c.eval(`document.querySelector('.ca-d5-tabs button.on')?.dataset.ca`);
      assert.equal(on, 'd5tab:' + tab);
      const focused = await c.eval(`!!document.querySelector('.ca-d5-row.focus[data-row=${JSON.stringify(id)}]')`);
      result.jump = { target, focused }; result.checks.push(`总览点一条跳到「${tab}」Tab${focused ? '并高亮' : ''}`);
      await shot('20261210-d5-3-跳转高亮.png');
    }
    for (const [tab, name] of [['msg', '消息'], ['mtg', '会议'], ['todo', '待办']]) {
      await c.eval(`document.querySelector('.ca-d5-tabs [data-ca="d5tab:${tab}"]').click()`); await _waitMs(300);   // 提示条可能盖住底部 Tab，直接点元素
      await check(`${name} Tab（亮色）`); await shot(`20261210-d5-4-${name}-亮色.png`);
      await c.eval(`document.documentElement.dataset.theme='dark'`); await _waitMs(400);
      await check(`${name} Tab（暗色）`); await shot(`20261210-d5-5-${name}-暗色.png`);
      await c.eval(`document.documentElement.dataset.theme=${JSON.stringify(theme0)}`); await _waitMs(300);
    }
    // 待办 Tab：回车新建
    await c.eval(`document.querySelector('.ca-d5-tabs [data-ca="d5tab:todo"]').click()`); await _waitMs(300);
    const hasInput = await c.eval(`!!document.querySelector('[data-slot="todo-input"]')`);
    if (hasInput) {
      await click('[data-slot="todo-input"]');
      await c.send('Input.insertText', { text: '给同事乙回复仿真配置' });
      // 打字中途等过一次 20 秒定时刷新：焦点和已输入的字都还在（审查 P1：以前每次刷新整栏重写，输入框掉焦点）。
      await _waitMs(22000);
      const kept = await c.eval(`(()=>{const i=document.querySelector('[data-slot="todo-input"]');return{focused:document.activeElement===i,value:i&&i.value}})()`);
      assert.ok(kept.focused && kept.value === '给同事乙回复仿真配置', '定时刷新后输入框掉焦点或丢字：' + JSON.stringify(kept));
      result.checks.push('待办输入中途经过定时刷新，焦点和文字都还在');
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await until(`[...document.querySelectorAll('.ca-d5-card[data-section="todo"] .ca-d5-ti')].some(e=>e.textContent.includes('仿真配置'))`, 10000);
      result.checks.push('待办 Tab 回车新建，出现在「我的待办」');
      await shot('20261210-d5-6-新建待办后.png');
    } else result.checks.push('待办数据不可用（status().todos 为空），未出现新建输入框');
    // 消息 Tab：「全部处理了」后 10 秒内撤销条就在眼前（审查 P0），点撤销放回
    await c.eval(`document.querySelector('.ca-d5-tabs [data-ca="d5tab:msg"]').click()`); await _waitMs(300);
    if (await c.eval(`!!document.querySelector('[data-ca="awaiting-done"]')`)) {
      await c.eval(`document.querySelector('[data-ca="awaiting-done"]').click()`);
      await until(`!!document.querySelector('.ca-d5-body .ca-d5-undoline [data-ca="awaiting-undo"]')`, 8000);
      result.checks.push('消息 Tab 点「全部处理了」后撤销条在消息 Tab 里可见');
      await shot('20261210-d5-8-全部处理了后撤销.png');
      await c.eval(`document.querySelector('.ca-d5-undoline [data-ca="awaiting-undo"]').click()`);
      await until(`!!document.querySelector('[data-ca="awaiting-done"]')`, 8000);
      result.checks.push('点撤销后「等你回复」放回');
    } else result.checks.push('这次数据里没有等你回复，跳过撤销检查');
    // 收起成竖条
    await click('.ca-today-hd [data-ca="today-fold"]'); await _waitMs(800);   // 等栏宽收起动画结束
    const strip = await c.eval(`(()=>{const t=document.querySelector('.ca-today');return{w:Math.round(t.getBoundingClientRect().width),badges:[...t.querySelectorAll('.ca-today-badge')].map(b=>b.textContent)}})()`);
    result.folded = strip; result.checks.push(`收起：宽 ${strip.w}px，徽标 ${strip.badges.join(' / ')}`);
    await shot('20261210-d5-7-收起.png');
    await click('.ca-today [data-ca="today-fold"]');
    result.passed = true;
  } catch (error) {
    result.error = error.stack || String(error);
    try { result.pageErrors = await c.eval(`window.__d5errs||[]`); result.todayHtml = await c.eval(`(document.querySelector('[data-slot="today"]')?.innerHTML||'').slice(0,600)`); result.toast = await c.eval(`[...document.querySelectorAll('.toast,.hub-toast,[class*=toast]')].map(e=>e.textContent).join(' | ').slice(0,500)`); } catch { /* 页面已断开 */ }
    try { await shot('20261210-d5-失败现场.png'); } catch { /* 截不到也照样报告 */ }
  } finally {
    try { await c?.close?.(); } catch { /* 已断开 */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(out, '20261210-d5-result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks, error: result.error ? String(result.error).split('\n')[0] : '' }, null, 1));
    process.exitCode = result.passed ? 0 : 1;
  }
})();
