'use strict';
// 助理页「待办」Tab 门户组的读取状态（2026-12-10 B10 返工）：隔离 Hub、隐藏窗口、1440×900；门户是本机替身站点，
//   S1 缺域名：组里就地给输入框，填好点「保存并继续」→ 读取中（已用 N 秒）→ 读取成功，门户待办出现；
//   S2 读取失败：替身站点关掉，点「刷新」→ 组里一行人话原因 + 下一步 +「重试」等按钮；
//   S3 点「重试」：立刻变成「正在读取门户… 已用 N 秒」，站点恢复后落到成功（失败行消失、出现提示）。
// 说明：公司版内置主域名兜底，真实环境几乎不会缺域名；S1 的「缺域名」状态是预先写进隔离数据目录的上一次读取结果。
// 用法：node tests/e2e-20261210-portal-status-cdp.js [截图输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/portal-status-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const two = n => String(n).padStart(2, '0');
const ts = d => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:00`;

// 门户替身：根地址立刻跳首页；接口按门户的格式回 2 条待办、1 条申请、1 篇讲话。
function fakePortal(port) {
  const now = new Date();
  const task = (id, desc, daysAgo) => ({ taskUUID: id, taskDesc: desc, time: ts(new Date(now.getTime() - daysAgo * 86400000)), taskURL: 'http://flow.corp.example/t/' + id, applicant: '同事甲 00123456', handler: '审批人 00654321', quickApprove: '0' });
  const json = (res, body) => { res.writeHead(200, { 'content-type': 'application/json;charset=UTF-8' }); res.end(JSON.stringify(body)); };
  const srv = http.createServer((req, res) => {
    const u = decodeURIComponent(decodeURIComponent(req.url));
    if (u.startsWith('/next/service/rest/my/w3account')) return json(res, { uid: 'u1', email: 'someone@corp.example', employeeNumber: '00123456', profile: { lname: '某人', userName: 'Some One', departmentCode: '012345', areaCode: 'Shanghai', isManager: 0 } });
    if (u.startsWith('/service/rest/task/getappinfocount')) return json(res, { todoCount: 2, serverTime: ts(now), todoData: [{ appName: '考勤', appNum: '1' }, { appName: '绩效', appNum: '1' }] });
    if (u.startsWith('/service/rest/task/appinfo')) return json(res, [{ appName: '工时', appNum: '1' }]);
    if (u.startsWith('/service/rest/task/tasklists/考勤')) return json(res, { count: 1, data: [task('a1', '考勤异常，请确认', 2)] });
    if (u.startsWith('/service/rest/task/tasklists/绩效')) return json(res, { count: 1, data: [task('p1', '请完成中期辅导', 41)] });
    if (u.startsWith('/service/rest/task/applists/工时')) return json(res, { count: 1, data: [task('b1', '本周工时', 6)] });
    if (u.startsWith('/next/proxyw3/p/plinkunitask/w3/tasks/find/count')) return json(res, { data: { count: 0 } });
    if (u.startsWith('/service/rest/info/common/docs')) return json(res, { policy: [{ documents: [{ title: '讲话一', code: '电邮讲话【2026】001号', deptname: '总裁办', publishdate: ts(now), url: 'http://w3.corp.example/doc?did=1', docAbstract: '摘要' }] }] });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (u.startsWith('/next/indexa.html')) return res.end('<!doctype html><meta charset="utf-8"><title>Workplace</title><body><div>设为首页 | 我的收藏 | WeLink二维码 | 找人</div><h1>待办</h1></body>');
    res.end('<!doctype html><meta charset="utf-8"><script>location.replace("/next/indexa.html")</script>');
  });
  const sockets = new Set();
  srv.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return {
    up: () => new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(port, '127.0.0.1', () => resolve()); }),
    down: () => new Promise(resolve => { for (const s of sockets) s.destroy(); srv.close(() => resolve()); }),
  };
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-portal-status-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'company-w3'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false, attendance: false, w3: true }));
  // 上一次读取：没找到公司域名（见文件头说明）
  const at0 = new Date(Date.now() - 5 * 60000).toISOString();
  fs.writeFileSync(path.join(dataDir, 'company-w3', 'state.json'), JSON.stringify({ lastAttemptAt: at0, lastResult: { at: at0, reason: 'auto', ok: false, needsDomain: true, kind: 'domain', error: '没能自动找到公司域名：在设置里填一下你的公司邮箱就行' }, log: [] }));
  const state = path.join(root, 'welink-state'); fs.writeFileSync(state, 'ok');
  const port = await freePort();
  const portal = fakePortal(port);
  await portal.up();
  const result = { passed: false, testRoot: root, checks: [], shots: [], fixture: '隔离 Hub、真实渲染与 IPC；门户为本机替身站点，经真实后台无头 Edge 取数；welink-cli 替身' };
  let hub, c;
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, name); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'portal-status', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_COMPANY_W3: '1', CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_W3_URL: `http://127.0.0.1:${port}/`,
      CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', CLAUDE_HUB_E2E_FAKE_HOME: '1',
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_STATE: state, WELINK_STANDIN_PAD: '0',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* 页面还没好 */ } await _waitMs(250); } throw Error('Timeout: ' + expr); };
    const clickEl = async selector => {
      await until(`!!document.querySelector(${JSON.stringify(selector)})`);
      const pt = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...pt });
    };
    const fits = () => c.eval(`(()=>{const b=document.querySelector('.ca-d5-body');return b?{fit:b.scrollHeight<=b.clientHeight+1,over:b.scrollHeight-b.clientHeight}:null})()`);
    const line = () => c.eval(`(()=>{const l=document.querySelector('[data-section="portal"] .ca-w3-line');return l?{state:l.dataset.w3State,kind:l.dataset.failKind||'',text:l.innerText.replace(/\\s+/g,' ').trim(),btns:[...l.querySelectorAll('button')].map(b=>b.textContent.trim())}:null})()`);
    await until(`typeof ipcRenderer !== 'undefined' && !!document.getElementById('btn-company-assistant')`, 90000);
    await _waitMs(1500);
    await c.eval(`document.getElementById('btn-company-assistant').click()`);
    await until(`!!document.querySelector('.ca-d5-tabs')`, 300000);
    await until(`document.querySelectorAll('.ca-d5-card').length>=2`, 120000);
    await c.eval(`document.querySelector('.ca-d5-tabs [data-ca="d5tab:todo"]').click()`);

    // S1 缺域名 → 就地填 → 读取成功
    await until(`!!document.querySelector('[data-section="portal"] [data-w3-domain]')`, 20000);
    const s1 = await line();
    result.s1Before = s1;
    assert.equal(s1.kind, 'domain'); assert.match(s1.text, /没找到公司域名/); assert.ok(s1.btns.includes('保存并继续'));
    // 总览不放状态行
    result.checks.push(`S1 缺域名：门户组显示「${s1.text.slice(0, 40)}…」，就地有输入框和「保存并继续」`);
    let f = await fits(); assert.ok(f.fit, '待办 Tab 出现纵向滚动：' + JSON.stringify(f));
    await shot('20261210-portal-s1-1-缺域名就地填.png');
    // S1a 填错的值就地拦下（审查 #42）：不调后台、不重读、草稿保留
    for (const [bad, re] of [['abc', /格式不对，例如 corp\.com/], ['w3.corp.example', /不用带「w3\.」/], ['someone' + '@' + 'qq.com', /公共邮箱/]]) {
      await c.eval(`(()=>{const b=document.querySelector('[data-section="portal"] [data-w3-domain]');b.value='';b.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await clickEl('[data-section="portal"] [data-w3-domain]');
      await c.send('Input.insertText', { text: bad });
      await _waitMs(200);
      await clickEl('[data-section="portal"] [data-ca="w3p:save-domain"]');
      await until(`!!document.querySelector('[data-section="portal"] [data-w3-domain-err]')`, 3000);
      await _waitMs(1200);
      const e = await c.eval(`(()=>{const s=document.querySelector('[data-section="portal"]');return {err:s.querySelector('[data-w3-domain-err]')?.textContent||'',val:s.querySelector('[data-w3-domain]')?.value||'',state:s.querySelector('.ca-w3-line')?.dataset.w3State||''}})()`);
      assert.match(e.err, re, bad); assert.equal(e.val, bad, '草稿保留'); assert.equal(e.state, 'fail', '没有发起重读');
      assert.ok(!fs.existsSync(path.join(dataDir, 'company-w3', 'settings.json')) || !JSON.parse(fs.readFileSync(path.join(dataDir, 'company-w3', 'settings.json'), 'utf8')).domain, '没存进后台');
      result.checks.push(`S1a 填「${bad}」点保存：就地提示「${e.err}」，输入框仍是「${e.val}」，没有发起读取，后台没存`);
      if (bad === 'abc') await shot('20261210-portal-s1-0-填错就地提示.png');
    }
    await c.eval(`(()=>{const b=document.querySelector('[data-section="portal"] [data-w3-domain]');b.value='';b.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await clickEl('[data-section="portal"] [data-w3-domain]');
    await c.send('Input.insertText', { text: 'someone@corp.example' });
    await _waitMs(300);
    const t0 = Date.now();
    await clickEl('[data-section="portal"] [data-ca="w3p:save-domain"]');
    await until(`document.querySelector('[data-section="portal"] .ca-w3-line')?.dataset.w3State==='busy'`, 3000);
    result.checks.push(`S1 点「保存并继续」后 ${Date.now() - t0} ms 内出现「正在读取门户…」`);
    await shot('20261210-portal-s1-2-读取中.png');
    await until(`document.querySelectorAll('[data-section="portal"] [data-ca^="source:w3:"]').length>0 && !document.querySelector('[data-section="portal"] .ca-w3-line')`, 150000);
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'company-w3', 'settings.json'), 'utf8'));
    result.savedDomain = saved.domain;
    assert.equal(saved.domain, 'corp.example');
    const rows1 = await c.eval(`[...document.querySelectorAll('[data-section="portal"] [data-ca^="source:w3:"]')].map(r=>r.textContent.replace(/\\s+/g,' ').trim().slice(0,40))`);
    result.checks.push(`S1 读取成功（用时约 ${Math.round((Date.now() - t0) / 1000)} 秒）：域名存成 ${saved.domain}，门户组出现 ${rows1.length} 行：${rows1.join(' / ')}`);
    f = await fits(); assert.ok(f.fit, '待办 Tab 出现纵向滚动：' + JSON.stringify(f));
    await shot('20261210-portal-s1-3-读取成功.png');

    // S2 站点关掉 → 刷新 → 失败显示原因和下一步
    await portal.down();
    await clickEl('[data-section="portal"] [data-ca="w3p:sync"]');
    await until(`document.querySelector('[data-section="portal"] .ca-w3-line')?.dataset.w3State==='busy'`, 3000);
    // 站点关着时 Edge 要等一会儿才认定打不开：这段时间「已用 N 秒」应当在走
    await _waitMs(3200);
    const busy2 = await line();
    assert.equal(busy2?.state, 'busy', '3 秒后应仍在读取：' + JSON.stringify(busy2));
    assert.match(busy2.text, /正在读取门户.*已用 [3-9]\d* 秒/);
    result.checks.push('S2 读取中：「' + busy2.text + '」（秒数每秒在走）');
    await shot('20261210-portal-s2-1-读取中已用秒数.png');
    await until(`document.querySelector('[data-section="portal"] .ca-w3-line')?.dataset.w3State==='fail'`, 200000);
    const s2 = await line();
    result.s2 = s2;
    assert.ok(s2.btns.includes('重试'), '失败行没有「重试」：' + s2.btns.join('、'));
    assert.match(s2.text, /下一步：/);
    const rowsKept = await c.eval(`document.querySelectorAll('[data-section="portal"] [data-ca^="source:w3:"]').length`);
    result.checks.push(`S2 读取失败（${s2.kind}）：「${s2.text.slice(0, 70)}…」，按钮：${s2.btns.join('、')}；上次读到的 ${rowsKept} 行照常保留`);
    f = await fits(); assert.ok(f.fit, '待办 Tab 出现纵向滚动：' + JSON.stringify(f));
    await shot('20261210-portal-s2-2-失败显示原因.png');
    // 总览「今天」组只有一行摘要，不放失败行
    await c.eval(`document.querySelector('.ca-d5-tabs [data-ca="d5tab:all"]').click()`); await _waitMs(500);
    const ovLine = await c.eval(`!!document.querySelector('.ca-d5-body .ca-w3-line')`);
    assert.equal(ovLine, false, '总览里出现了门户状态行');
    result.checks.push('总览不放门户状态行');
    await c.eval(`document.querySelector('.ca-d5-tabs [data-ca="d5tab:todo"]').click()`); await _waitMs(400);

    // S3 点重试 → 进度 → 终态（站点恢复后成功）
    await portal.up();
    const t1 = Date.now();
    await clickEl('[data-section="portal"] [data-ca="w3p:sync"]');
    await until(`document.querySelector('[data-section="portal"] .ca-w3-line')?.dataset.w3State==='busy'`, 3000);
    result.checks.push(`S3 点「重试」后 ${Date.now() - t1} ms 内变成「正在读取门户…」`);
    await shot('20261210-portal-s3-1-重试读取中.png');
    // 替身站点很快（一两秒就读完）：还在读时核对秒数在走，已经读完就直接看终态。
    await _waitMs(1300);
    const busy3 = await line();
    if (busy3?.state === 'busy') { assert.match(busy3.text, /已用 [1-9]\d* 秒/); result.checks.push('S3 读取中「已用 N 秒」在走：' + busy3.text.slice(-8)); }
    await until(`!document.querySelector('[data-section="portal"] .ca-w3-line')`, 150000);
    const st = await c.eval(`ipcRenderer.invoke('company-w3:status').then(s=>({ok:s.lastResult&&s.lastResult.ok,todo:s.todo.length}))`);
    assert.equal(st.ok, true);
    result.checks.push(`S3 终态：读取成功（用时约 ${Math.round((Date.now() - t1) / 1000)} 秒，待办 ${st.todo} 条），失败行消失，组标题旁回到「刷新」`);
    await shot('20261210-portal-s3-2-重试成功.png');
    result.passed = true;
  } catch (error) {
    result.error = error.stack || String(error); if (error.logTail) result.logTail = error.logTail; try { result.portalAtError = await c.eval(`document.querySelector('[data-section="portal"]')?.innerText || '(没有门户组)'`); result.w3AtError = await c.eval(`ipcRenderer.invoke('company-w3:status').then(s=>s.lastResult)`); } catch { /* 页面已断 */ }
    try { result.lastLine = await c.eval(`document.querySelector('[data-section="portal"]')?.innerText||''`); await shot('20261210-portal-失败现场.png'); } catch { /* 截不到也照样报告 */ }
  } finally {
    try { await c?.close?.(); } catch { /* 已断开 */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    await portal.down().catch(() => {});
    fs.writeFileSync(path.join(out, '20261210-portal-status-result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks, error: result.error ? String(result.error).split('\n').slice(0, 3).join(' | ') : '' }, null, 1));
    process.exitCode = result.passed ? 0 : 1;
  }
})();
