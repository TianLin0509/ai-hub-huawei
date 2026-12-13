'use strict';
// 助理「等你回复」提醒 + 「AI 复核等你回复」开关的真实界面（2026-12-11，12-12 扩成可对安装包跑）：隔离 Hub + welink-cli 替身。
// 路径：打开助理 → 等今天栏 → 核对「等你回复」提醒真的发出（只提醒真在问的那条）→ 看复核状态行（默认开、只走接口、不起会话）
//      → 打开助理设置「提醒」→ 只有一个复核开关 → 改成关 → 保存 → 状态行说明「定时 AI 复核已关闭」，「立即复核」按钮还在、点了有反应
//      → 再打开设置改回开 → 保存 → 状态行恢复。
// 每一步核对并截图（1440×900）。助理时钟用隔离测试专用的入口调到当天工作时段（周末、夜里跑也能走到提醒），消息来源是替身，不是真 WeLink。
// 用法：node tests/e2e-assistant-ai-review-optional-cdp.js [截图输出目录] [--executable <已安装的 AI Hub Community.exe>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { TITLES } = require('../core/company-assistant/session-titles');
const repo = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const exeIdx = argv.indexOf('--executable');
const exe = exeIdx >= 0 ? path.resolve(argv[exeIdx + 1]) : '';
const out = path.resolve(argv.find((a, i) => !a.startsWith('--') && (exeIdx < 0 || i !== exeIdx + 1)) || 'artifacts/assistant-ai-review-optional-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
// 助理时钟：不早于现在（替身的消息时间按真实时间往前推，不能跑到「未来」），落在 09:30–19:00 之间。
function clockStart() {
  const d = new Date(), minute = d.getHours() * 60 + d.getMinutes();
  if (minute >= 570 && minute < 1140) return d;
  if (minute >= 1140) d.setDate(d.getDate() + 1);
  d.setHours(10, 0, 0, 0);
  return d;
}
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ai-review-opt-')), dataDir = path.join(root, 'data'), caDir = path.join(dataDir, 'company-assistant');
  fs.mkdirSync(caDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const start = clockStart();
  // 每天都当工作日（周末跑也会提醒）；每小时提醒名额用设置里的最大值（替身里还有会前提醒等，别把「等你回复」挤到下一小时）；
  // 记一笔「刚打开过助理页」，后台按在用的用户处理。
  fs.writeFileSync(path.join(caDir, 'settings.json'), JSON.stringify({ workdays: [0, 1, 2, 3, 4, 5, 6], maxPerHour: 5 }));
  fs.writeFileSync(path.join(caDir, 'state.json'), JSON.stringify({ pageOpenedAt: start.getTime() - 3600000 }));
  const state = path.join(root, 'welink-state'); fs.writeFileSync(state, 'ok');
  const result = { passed: false, target: exe ? '安装包：' + exe : '源码：' + repo, testRoot: root, assistantClock: start.toString(), checks: [], shots: [],
    fixture: '隔离 Hub、真实主进程 / 渲染 / IPC；welink-cli 替身（不是真 WeLink）；模型接口连不上' };
  let hub, c;
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, name); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
  try {
    hub = await launchIsolatedHub({ ...(exe ? { executablePath: exe, entryPath: path.join(path.dirname(exe), 'resources', 'app.asar'), cwd: path.dirname(exe) } : { entryPath: repo, cwd: repo }),
      dataDir, port: await freePort(), windowMode: 'hidden', label: 'ai-review-opt', extraEnv: {
        AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
        AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
        CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_E2E_FAKE_HOME: '1', CLAUDE_HUB_E2E_OPEN_LOG: path.join(root, 'opened.txt'),
        CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_STATE: state, WELINK_STANDIN_PAD: '0', WELINK_STANDIN_JOIN: '1',
        CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
        CLAUDE_HUB_E2E_ASSISTANT_CLOCK: `${start.toISOString()}|1|3000`,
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
    const line = () => c.eval(`(()=>{const e=document.querySelector('.ca-today-foot .ca-review-line');return e?{text:e.textContent.trim(),tip:e.getAttribute('title')||'',btn:!!document.querySelector('.ca-today-foot [data-ca="review-now"]')}:null})()`);
    const setReview = async value => {
      await click('[data-ca="settings"]');
      await until(`!!document.querySelector('.ca-settings select[data-f="aiReview"]')`);
      // 真实操作：改下拉的值并派发 change，再点保存
      await c.eval(`(()=>{const s=document.querySelector('.ca-settings select[data-f="aiReview"]');s.value=${JSON.stringify(value)};s.dispatchEvent(new Event('change',{bubbles:true}));return s.value})()`);
      return value;
    };

    // 刚启动时左栏的悬停说明可能挡住第一下点击：没切过去就再点一次
    for (let i = 0; i < 4; i += 1) {
      await click('#btn-company-assistant');
      try { await until(`!!document.querySelector('.ca-today-hd, .ca-today-vt, .ca-today-empty')`, i ? 30000 : 12000); break; } catch (e) { if (i === 3) throw e; }
    }
    await until(`!!document.querySelector('.ca-d5-tabs')`, 300000);
    await until(`!!document.querySelector('.ca-today-foot .ca-review-line')`, 120000);

    // 「等你回复」提醒这条路：替身里同事甲 5 小时前问「评审材料能先帮我看一下吗？」（真在问，超过默认 4 小时）→ 应提醒；
    // 同事丁 50 分钟前说「下午的对齐会挪到 4 点了」（陈述）→ 不提醒。提醒发出时助理会在本机记一笔（awaitLog），据此核对。
    let pushed = [];
    for (const end = Date.now() + 180000; Date.now() < end; await _waitMs(1500)) {
      pushed = (readJson(path.join(caDir, 'state.json'), {}).awaitLog || []);
      if (pushed.some(e => e && e.conv === 'colleague_a')) break;
    }
    assert.ok(pushed.some(e => e && e.conv === 'colleague_a'), '3 分钟内没有发出同事甲那条「等你回复」提醒');
    assert.equal(pushed.some(e => e && e.conv === 'colleague_d'), false, '陈述句不该单条提醒');
    result.awaitPushed = pushed.map(e => ({ id: e.id, conv: e.conv, group: e.group }));
    result.checks.push('「等你回复」提醒已发出：' + pushed.map(e => e.conv).join('、') + '（同事甲在问、已等 4 小时以上）；同事丁的陈述没有单条提醒');
    await _waitMs(1500);
    const listed = await c.eval(`(((document.querySelector('.ca-d5-body')||document.body).innerText.match(/\\d+ 人在等你回复[^\\n]*\\n[^\\n]*/)||[''])[0]).replace(/\\s+/g,' ')`);
    assert.ok(/同事甲/.test(listed), '助理页今天栏的「等你回复」一行里没有同事甲：' + listed);
    result.checks.push('助理页今天栏有这一行：「' + listed + '」');
    await shot('20261212-quiet-0-今天栏与等你回复.png');

    // 复核默认开、只走接口：这台隔离环境没有模型接口 → 状态行说明按规则判断；不为复核起任何会话
    try { await until(`/按规则判断|AI 复核 \\d\\d:\\d\\d/.test(document.querySelector('.ca-today-foot .ca-review-line')?.textContent||'')`, 60000); } catch { /* 时段还没到也可以，下面照实记 */ }
    const first = await line();
    assert.ok(first && first.text, '今天栏底部有复核状态行'); result.lineBefore = first;
    const st0 = readJson(path.join(caDir, 'state.json'), {});
    result.reviewState = { slot: st0.replyReviewSlot || '', skip: st0.replyReviewSkip || null, error: st0.replyReviewError || '', at: st0.replyReview?.at || null };
    const sessionsDir = path.join(dataDir, 'sessions');
    // 复核只走接口：复核原来在简报那条道上起会话（标题「公司助理 · 简报」），这类会话应该一个都没有。
    // 助理页开着时会预开一个电脑问答会话（标题「公司助理」，下一问不用等冷启动），那是问答用的，不算。
    const assistantSessions = () => (fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir).filter(f => f.endsWith('.json')).map(f => readJson(path.join(sessionsDir, f), {})) : [])
      .filter(s => String(s.title || '') === TITLES.brief);
    const sessions = assistantSessions();
    assert.equal(sessions.length, 0, '不该为复核起会话：' + sessions.map(s => s.title).join('、'));
    result.checks.push('默认：状态行「' + first.text + '」；没有为复核起会话');

    // 设置里有这个下拉，默认开；设置面板不出横向滚动
    await click('[data-ca="settings"]');
    await until(`!!document.querySelector('.ca-settings select[data-f="aiReview"]')`);
    const sel = await c.eval(`(()=>{const s=document.querySelector('.ca-settings select[data-f="aiReview"]'),p=document.querySelector('.ca-settings'),l=s.closest('label');return{value:s.value,options:[...s.options].map(o=>o.textContent.trim()),label:l.textContent.replace(/\\s+/g,' ').trim().slice(0,40),tip:l.getAttribute('title')||'',hscroll:p.scrollWidth>p.clientWidth+1}})()`);
    assert.equal(sel.value, 'on'); assert.deepEqual(sel.options, ['开（工作日定时）', '关（只手动复核）']); assert.match(sel.tip, /不依赖模型/); assert.equal(sel.hscroll, false, '设置面板出现横向滚动');
    result.select = sel; result.checks.push('设置「提醒」里有「AI 复核等你回复」下拉，默认开，面板无横向滚动');
    // 只留这一个复核开关：旧的「定时复核等你回复」勾选已并进来，「每日 AI 简报」勾选还在
    const boxes = await c.eval(`({old:!!document.querySelector('.ca-settings [data-f="replyReview"]'),brief:!!document.querySelector('.ca-settings input[data-f="dailyBrief"]')})`);
    assert.equal(boxes.old, false, '设置里还留着旧的「定时复核等你回复」勾选'); assert.equal(boxes.brief, true);
    result.checks.push('设置里只有一个复核开关（旧的「定时复核等你回复」勾选已并入），「每日 AI 简报」勾选还在');
    await c.eval(`document.querySelector('.ca-settings select[data-f="aiReview"]').scrollIntoView({block:'center'})`); await _waitMs(300);
    await shot('20261211-ai-review-1-设置.png');
    await click('[data-ca="close-panel"]');

    // 关掉：保存后状态行说明定时已关，「立即复核」还在
    await setReview('off');
    await click('.ca-settings [data-x="save"]');
    await until(`!document.querySelector('.ca-settings')`, 20000);
    await until(`/已关闭/.test(document.querySelector('.ca-today-foot .ca-review-line')?.textContent||'')`, 20000);
    const off = await line();
    assert.match(off.text, /定时 AI 复核已关闭|（定时复核已关闭）/); assert.equal(off.btn, true, '关着时「立即复核」应该还在'); assert.match(off.tip, /立即复核/);
    result.lineOff = off; result.checks.push('关掉后：状态行「' + off.text + '」，「立即复核」按钮还在');
    await shot('20261211-ai-review-2-关闭后.png');
    // 关着时手动点一次：要有看得见的结果（跑出结论、说明没有接口、或提示没有要复核的），不能没反应
    await click('.ca-today-foot [data-ca="review-now"]');
    await until(`(()=>{const t=document.querySelector('.ca-today-foot .ca-review-line')?.textContent||'';return t!==${JSON.stringify(off.text)}&&!/正在复核/.test(t)})()`, 60000);
    const manual = await line();
    assert.match(manual.text, /AI 复核 \d\d:\d\d|没有可用的模型接口|没调通/); assert.equal(manual.btn, true);
    result.lineManual = manual; result.checks.push('关着时手动点复核：状态行变成「' + manual.text + '」');
    await shot('20261211-ai-review-2b-关着时手动复核.png');

    // 再打开设置：下拉记住了「关」；改回开
    await click('[data-ca="settings"]');
    await until(`document.querySelector('.ca-settings select[data-f="aiReview"]')?.value==='off'`, 10000);
    result.checks.push('重新打开设置：下拉记住了「关」');
    await click('[data-ca="close-panel"]');
    await setReview('on');
    await click('.ca-settings [data-x="save"]');
    await until(`!document.querySelector('.ca-settings')`, 20000);
    await until(`!/已关闭/.test(document.querySelector('.ca-today-foot .ca-review-line')?.textContent||'')`, 20000);
    const on = await line();
    assert.ok(on && !/已关闭/.test(on.text)); result.lineOn = on;
    assert.equal(on.btn, true); result.checks.push('改回开：状态行「' + on.text + '」');
    await shot('20261211-ai-review-3-恢复后.png');
    const foot = await c.eval(`(()=>{const b=document.querySelector('.ca-d5-body');return b?b.scrollHeight<=b.clientHeight+1:null})()`);
    assert.equal(foot, true, '今天栏出现纵向滚动'); result.checks.push('今天栏仍一屏放下');
    assert.equal(assistantSessions().length, 0, '手动复核也不该起会话'); result.checks.push('全程没有为复核起会话（含关着时手动复核）');
    result.passed = true;
  } catch (error) {
    result.error = String(error && error.stack || error);
    try { if (c) await shot('20261211-ai-review-失败现场.png'); } catch { /* 截不了就算了 */ }
    try { result.stateAtFail = readJson(path.join(caDir, 'state.json'), null); result.hubLogTail = hub?.log?.().slice(-30); } catch { /* 取不到就算了 */ }
  } finally {
    try { if (c) c.close?.(); } catch { /* 已断开 */ }
    try { if (hub) await gracefulQuit(hub); } catch { /* 已退出 */ }
    fs.writeFileSync(path.join(out, '20261211-ai-review-result.json'), JSON.stringify(result, null, 1));
    console.log(JSON.stringify({ passed: result.passed, target: result.target, checks: result.checks, error: result.error }, null, 1));
    process.exit(result.passed ? 0 : 1);
  }
})();
