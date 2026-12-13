'use strict';
// 提醒定级（少打扰第三步）的真实界面：隔离、隐藏窗口的 Hub，提醒走真实的提醒总线 → 主进程分流 → 助理页 / 右下角小卡 / 桌宠。
// 路径：
//   1. 回执选「右下角小卡」：发一条「等你回复」→ 弹小卡、窗口里出轻提示、助理按钮亮未读点；
//      发「下班小结」「公司发文上新」「节假日倒计时」→ 不弹小卡、不出轻提示，只亮未读点；
//   2. 打开助理页「待办」分类：这三条都列在今天栏里；
//   3. 打开 Hub 配置：有「这类也弹出来」勾选框，默认不勾；勾上后再发一条下班小结 → 弹小卡；取消后不弹；
//   4. 打开桌宠：下班小结只亮小圆点，「等你回复」照常开口。
// 小卡不真显示：把主进程的 showInactive 换成计数（只影响这个隔离实例）。
// 用法：node tests/e2e-notice-level-cdp.js [截图输出目录] [--executable <已安装的 AI Hub Community.exe>]
// 给了 --executable 就对装好的程序跑（发版前的真安装包实测用），没给跑源码。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const exeIdx = argv.indexOf('--executable');
const exe = exeIdx >= 0 ? path.resolve(argv[exeIdx + 1]) : '';
const out = path.resolve(argv.find((a, i) => !a.startsWith('--') && (exeIdx < 0 || i !== exeIdx + 1)) || 'artifacts/notice-level-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-notice-level-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const state = path.join(root, 'welink-state'); fs.writeFileSync(state, 'ok');
  const result = { passed: false, target: exe ? '安装包：' + exe : '源码：' + repo, checks: [], shots: [], fixture: '隔离 Hub、真实提醒总线与设置界面；提醒内容是测试合成的；小卡只计数不显示' };
  let hub, c, main;
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, name); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
  try {
    const inspect = await freePort();
    hub = await launchIsolatedHub({ ...(exe ? { executablePath: exe, entryPath: path.join(path.dirname(exe), 'resources', 'app.asar'), cwd: path.dirname(exe) } : { entryPath: repo, cwd: repo }), dataDir, port: await freePort(), windowMode: 'hidden', label: 'notice-level', extraArgs: [`--inspect=127.0.0.1:${inspect}`], extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', CLAUDE_HUB_E2E_FAKE_HOME: '1',
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_STATE: state, WELINK_STANDIN_PAD: '0', WELINK_STANDIN_JOIN: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr).catch(() => false)) return; await _waitMs(250); } throw Error('Timeout: ' + expr); };
    await until('typeof ipcRenderer !== "undefined" && typeof sessions !== "undefined"', 60000);
    await until(`!!document.getElementById('btn-company-assistant')`, 60000);
    await _waitMs(2000);   // 等首屏装完，免得页面还在换内容时取值
    // 页面刚好在换上下文时取值会报「Promise was collected」：稍等重试，别的错误照抛
    const ev = async (expr) => { for (let i = 0; ; i += 1) { try { return await c.eval(expr); } catch (error) { if (i >= 5 || !/collected|context|navigat/i.test(error.message)) throw error; await _waitMs(600); } } };
    const step = name => { result.step = name; };
    const targets = await (await fetch(`http://127.0.0.1:${inspect}/json/list`)).json();
    main = await connectCDP(targets[0].webSocketDebuggerUrl);
    await main.eval(`globalThis.__cardShows = 0;
      const bw = process.mainModule.require('electron').BrowserWindow;
      bw.prototype.showInactive = function() { globalThis.__cardShows++; };
      process.env.CLAUDE_HUB_E2E_SHOW_NOTIFICATION = '1'; true`);
    const shows = () => main.eval('globalThis.__cardShows');
    const dbg = req => ev(`ipcRenderer.invoke('hub-pet:debug', ${JSON.stringify(req)})`);
    const petSettings = () => ev(`ipcRenderer.invoke('hub-pet:get-settings').then(x => x.settings)`);
    const setPet = patch => ev(`ipcRenderer.invoke('hub-pet:set-settings', ${JSON.stringify(patch)})`);
    await until(`ipcRenderer.invoke('hub-pet:debug', { op: 'state' }).then(x => !!x)`);
    // 窗口里的轻提示：记下所有新出现、带着提醒标题的节点（助理页没打开时，今天栏不会重画，出现的只能是轻提示）
    await c.eval(`(() => { window.__seenTitles = [];
      new MutationObserver(list => { for (const m of list) for (const n of m.addedNodes) { const t = (n.textContent || '').trim(); if (/^E2E/.test(t) && t.length < 60) window.__seenTitles.push(t); } })
        .observe(document.body, { childList: true, subtree: true, characterData: true });
      const el = document.body; const mo = new MutationObserver(list => { for (const m of list) { const t = (m.target.textContent || '').trim(); if (/^E2E/.test(t) && t.length < 60) window.__seenTitles.push(t); } });
      mo.observe(el, { characterData: true, subtree: true, childList: true }); })()`);
    const toasted = title => c.eval(`window.__seenTitles.some(t => t.includes(${JSON.stringify(title)}))`);
    const unread = () => c.eval(`!!document.getElementById('btn-company-assistant')?.classList.contains('has-unread')`);
    const clearUnread = () => c.eval(`document.getElementById('btn-company-assistant')?.classList.remove('has-unread')`);
    const publish = async notice => { assert.equal(await dbg({ op: 'notice', notice }), true, '提醒总线收下：' + notice.id); await _waitMs(600); };

    step('准备设置');
    await setPet({ enabled: false, notifyMode: 'popup' });
    const s0 = await petSettings();
    assert.equal(s0.notifyMinor, false, '默认不弹「想看再看」的提醒');
    result.checks.push('默认设置：简报、小结这类不弹（notifyMinor=false）');

    // 1. 二级照常弹；三级只亮未读点
    step('1 分流');
    const base = await shows();
    await publish({ id: 'await:e2e:k1', kind: 'awaiting-reply', title: 'E2E 有人等你回复 5 小时', text: '材料能帮我看一下吗' });
    assert.equal(await shows(), base + 1, '「等你回复」弹右下角小卡');
    assert.equal(await toasted('E2E 有人等你回复'), true, '「等你回复」在窗口里出轻提示');
    assert.equal(await unread(), true);
    result.checks.push('「等你回复」：弹小卡、出轻提示、亮未读点');
    await clearUnread();
    const quiet = [
      { id: 'summary:e2e-1', kind: 'day-summary', title: 'E2E 下班前小结', text: '今天 3 件事' },
      { id: 'docs:e2e-1', kind: 'docs', notify: true, page: 'forum', cta: '打开帖子', title: 'E2E 公司发文上新 2 条', text: '【通知】甲 <b id="e2e-raw-html">乙</b>\n【通知】丙' },
      { id: 'attendance-holiday:e2e:3', kind: 'attendance', notify: true, page: 'attendance', title: 'E2E 离假期还有 3 天', text: '周四开始放' },
    ];
    for (const n of quiet) {
      await publish(n);
      assert.equal(await shows(), base + 1, `${n.title}：不弹小卡`);
      assert.equal(await toasted(n.title), false, `${n.title}：不出轻提示`);
      assert.equal(await unread(), true, `${n.title}：亮未读点`);
      await clearUnread();
    }
    result.checks.push('下班小结、公司发文上新、节假日倒计时：不弹小卡、不出轻提示，只亮未读点');
    // 缺卡这类要紧的考勤提醒不受影响
    await publish({ id: 'attendance-missing:e2e', kind: 'attendance', notify: true, page: 'attendance', title: 'E2E 昨天少一次打卡', text: '记得补卡' });
    assert.equal(await shows(), base + 2, '缺卡照常弹');
    result.checks.push('缺卡提醒：照常弹');

    // 2. 助理页今天栏里找得到
    step('2 助理页');
    await c.eval(`document.getElementById('btn-company-assistant').click()`);
    await until(`!!document.querySelector('.ca-d5-tabs')`, 300000);
    await c.eval(`document.querySelector('.ca-d5-tabs [data-ca="d5tab:todo"]').click()`); await _waitMs(600);
    for (const n of quiet) await until(`[...document.querySelectorAll('.ca-d5-row')].some(r => r.dataset.row === ${JSON.stringify(n.id)} && r.textContent.includes(${JSON.stringify(n.title)}))`, 20000);
    assert.equal(await unread(), false, '打开助理页后未读点消掉');
    assert.equal(await c.eval(`!!document.getElementById('e2e-raw-html')`), false, '提醒里的尖括号按文字显示，不当成网页标签');
    const fit = await c.eval(`(()=>{const b=document.querySelector('.ca-d5-body');return b?b.scrollHeight<=b.clientHeight+1:false})()`);
    assert.equal(fit, true, '今天栏仍一屏放下');
    await shot('01-助理页待办里留着三条.png');
    result.checks.push('助理页「待办」分类：三条都列着，今天栏一屏放下');

    // 3. 设置里的勾选框
    step('3 设置');
    await c.eval(`ipcRenderer.emit('desktop-notification:open-settings', {}, {})`);
    await until(`!!document.getElementById('cfg-notify-mode')?.offsetParent && !!document.getElementById('cfg-notify-minor')`, 30000);
    assert.equal(await c.eval(`document.getElementById('cfg-notify-minor').checked`), false, '勾选框默认不勾');
    const box = await c.eval(`(()=>{const el=document.getElementById('cfg-notify-minor').closest('label')||document.getElementById('cfg-notify-minor');const r=el.getBoundingClientRect();return {w:Math.round(r.width),h:Math.round(r.height),inView:r.bottom<=innerHeight&&r.right<=innerWidth,text:(el.textContent||'').trim()}})()`);
    assert.ok(box.inView && box.w > 0, '勾选框在视野内：' + JSON.stringify(box));
    const lay = await c.eval(`(()=>{const i=document.getElementById('cfg-notify-minor').getBoundingClientRect();const t=document.querySelector('#cfg-notify-minor-row span').getBoundingClientRect();return {gap:Math.round(t.left-i.right),dy:Math.round(Math.abs((i.top+i.bottom)/2-(t.top+t.bottom)/2)),boxW:Math.round(i.width)}})()`);
    assert.ok(lay.boxW <= 24 && lay.gap >= 0 && lay.gap <= 16 && lay.dy <= 6, '勾选框紧挨在文字左边、同一行：' + JSON.stringify(lay));
    await shot('02-设置里的勾选框.png');
    const toggle = async on => {
      await c.eval(`(()=>{const el=document.getElementById('cfg-notify-minor');el.checked=${on};el.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      await until(`ipcRenderer.invoke('hub-pet:get-settings').then(x => x.settings.notifyMinor === ${on})`, 10000);
    };
    await toggle(true);
    const before = await shows();
    await publish({ id: 'summary:e2e-2', kind: 'day-summary', title: 'E2E 下班前小结（勾上后）', text: '今天 3 件事' });
    assert.equal(await shows(), before + 1, '勾上后下班小结照旧弹小卡');
    await toggle(false);
    await publish({ id: 'summary:e2e-3', kind: 'day-summary', title: 'E2E 下班前小结（取消后）', text: '今天 3 件事' });
    assert.equal(await shows(), before + 1, '取消后又不弹');
    // 重新打开设置：记住的是「不勾」
    await c.eval(`ipcRenderer.emit('desktop-notification:open-settings', {}, {})`); await _waitMs(500);
    assert.equal(await c.eval(`document.getElementById('cfg-notify-minor').checked`), false);
    result.checks.push(`设置「${box.text.slice(0, 24)}…」：默认不勾；勾上后下班小结弹小卡，取消后不弹，重开设置记住了`);

    // 3b. 助理设置的桌宠分页里也有同一个开关（和 Hub 配置里的勾选框是同一项设置）
    step('3b 桌宠分页');
    await c.eval(`document.getElementById('config-close')?.click()`); await _waitMs(400);
    await c.eval(`window.dispatchEvent(new CustomEvent('hub-pet:open-assistant', { detail: { settingsTab: 'pet' } }))`);
    // 助理页正在首次取数时，打开设置要等它那一轮结束（机器忙时可能一两分钟）
    await until(`!!document.querySelector('.pet-tab [data-pet="notifyMinor"]')`, 240000);
    await _waitMs(500);
    const tab = await c.eval(`(()=>{const b=document.querySelector('.pet-tab [data-pet="notifyMinor"]');const r=b.getBoundingClientRect();const seg=b.parentElement.querySelector('.pet-tab-seg').getBoundingClientRect();const t=document.querySelector('.pet-tab');
      return {text:b.textContent.trim(),on:b.classList.contains('on'),inView:r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth,sameRow:Math.abs(r.top-seg.top)<12,noOverlap:r.right<=seg.left+1||seg.right<=r.left+1,scroll:t.scrollHeight-t.clientHeight}})()`);
    assert.equal(tab.on, false, '桌宠分页的开关默认不亮');
    assert.ok(tab.inView && tab.sameRow && tab.noOverlap, '开关和回执选项排在同一行、不重叠：' + JSON.stringify(tab));
    await shot('03-桌宠分页里的开关.png');
    await c.eval(`document.querySelector('.pet-tab [data-pet="notifyMinor"]').click()`);
    await until(`ipcRenderer.invoke('hub-pet:get-settings').then(x => x.settings.notifyMinor === true)`, 10000);
    await until(`document.querySelector('.pet-tab [data-pet="notifyMinor"]')?.classList.contains('on')`, 10000);
    await c.eval(`document.querySelector('.pet-tab [data-pet="notifyMinor"]').click()`);
    await until(`ipcRenderer.invoke('hub-pet:get-settings').then(x => x.settings.notifyMinor === false)`, 10000);
    await until(`!document.querySelector('.pet-tab [data-pet="notifyMinor"]')?.classList.contains('on')`, 10000);
    result.checks.push(`助理设置的桌宠分页：「${tab.text}」开关和回执选项同一行，点亮、点灭都立刻存下`);

    // 4. 桌宠：三级只亮小圆点，二级照常开口
    step('4 桌宠');
    await setPet({ enabled: true, notifyMode: 'pet' });
    await until(`ipcRenderer.invoke('hub-pet:debug', { op: 'state' }).then(x => !!x.bounds)`, 30000);
    const noon = new Date(); noon.setHours(12, 0, 0, 0);
    await dbg({ op: 'override', nowShift: noon.getTime() - Date.now(), idleSec: 0, running: 0, fullscreen: false, meeting: false });
    const pet = () => c.eval(`ipcRenderer.invoke('hub-pet:debug', { op: 'state' }).then(x => ({ bubble: x.lastSent && x.lastSent.bubble ? x.lastSent.bubble.title : null, dots: x.lastSent ? x.lastSent.dots : null }))`);
    const p0 = await pet();
    await publish({ id: 'summary:e2e-4', kind: 'day-summary', title: 'E2E 下班前小结（桌宠）', text: '今天 3 件事' });
    const p1 = await pet();
    assert.notEqual(p1.bubble, 'E2E 下班前小结（桌宠）', '桌宠不为下班小结开口');
    assert.equal(p1.dots, (p0.dots || 0) + 1, '收进小圆点');
    await publish({ id: 'await:e2e:k2', kind: 'awaiting-reply', title: 'E2E 又有人等你回复', text: '在吗' });
    const p2 = await pet();
    assert.equal(p2.bubble, 'E2E 又有人等你回复', '「等你回复」桌宠照常开口');
    result.checks.push('桌宠：下班小结只亮小圆点，「等你回复」照常开口');

    const visible = await main.eval(`process.mainModule.require('electron').BrowserWindow.getAllWindows().filter(w => w.isVisible()).length`);
    assert.equal(visible, 0, '隔离验证不显示任何窗口');
    result.passed = true;
  } catch (error) {
    result.error = String(error && error.stack || error);
    try { if (c) await shot('99-失败时.png'); } catch { /* 截不到就算了 */ }
    process.exitCode = 1;
  } finally {
    await c?.eval(`ipcRenderer.invoke('hub-pet:set-settings', { enabled: false })`).catch(() => {});
    try { main?.close(); } catch { /* 已断开 */ }
    try { c?.close(); } catch { /* 已断开 */ }
    try { if (hub) await gracefulQuit(hub); } catch (error) { result.teardownError = error.message; }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* 临时目录稍后由系统清理 */ }
    fs.writeFileSync(path.join(out, 'notice-level-e2e.json'), JSON.stringify(result, null, 1));
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks, step: result.step, error: result.error }, null, 1));
  }
})();
