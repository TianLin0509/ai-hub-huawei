'use strict';
//   1) 左侧导航没有「门户」，页面上也没有门户页；
//   2) 门户待办开着、本机有门户快照（经真实 CompanyW3 取数链路写入，站点替身）→ 助理页总览「待办」里能看到门户待办；
//   3) 原来的提示按钮（门户待办通知 / 桌宠卡片「看待办」，page:w3 与新的 page:assistant）都跳到助理页；
//   4) 助理页里点门户待办，改在浏览器打开门户首页（这里拦下打开动作只记网址，不真弹浏览器）。
// 用法：node tests/e2e-20261210-remove-portal-cdp.js [截图输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/remove-portal-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const two = n => String(n).padStart(2, '0');
const ts = d => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:00`;

async function seedPortal(dataDir) {
  const { CompanyW3 } = require('../core/company-w3/service');
  const now = new Date();
  const item = (id, desc, daysAgo) => ({ taskUUID: id, taskDesc: desc, time: ts(new Date(now.getTime() - daysAgo * 86400000)), taskURL: 'http://flow.corp.example/t/' + id, applicant: '同事甲 00123456', handler: '审批人 00654321', quickApprove: '0' });
  const group = list => Object.entries(list.reduce((m, x) => { (m[x.app] = m[x.app] || []).push(x.it); return m; }, {})).map(([app, items]) => ({ app, count: items.length, listed: items.length, items }));
  const value = { login: true, me: { uid: 'u1', email: 'someone@corp.example', name: '某人', deptCode: '012345', area: 'Shanghai' },
    todo: { count: 3, apps: group([{ app: '考勤', it: item('a1', '考勤异常，请确认', 2) }, { app: '绩效', it: item('p1', '请完成中期辅导', 41) }, { app: '采购', it: item('w1', '承诺书签署', 0) }]) },
    apply: { apps: group([{ app: '工时', it: item('b1', '本周工时', 6) }]) }, task: { count: 0 },
    docs: { policy: [{ documents: [{ title: '讲话一', code: '电邮讲话【2026】001号', deptname: '总裁办', publishdate: ts(now), url: 'http://w3.corp.example/doc?did=1', docAbstract: '摘要' }] }] } };
  const svc = new CompanyW3({ dataDir, noTimer: true, edgeRun: async () => ({ ok: true, tookMs: 1000, value }) });
  svc.setSettings({ domain: 'corp.example' });
  const r = await svc.sync({ reason: 'manual' });
  assert.equal(r.ok, true, '门户快照没写成：' + JSON.stringify(r));
  return { todo: 3, briefLines: svc.briefLines() };
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rm-portal-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false, attendance: false, w3: true }));
  const state = path.join(root, 'welink-state'); fs.writeFileSync(state, 'ok');
  const result = { passed: false, testRoot: root, checks: [], shots: [], fixture: '隔离 Hub、真实渲染与 IPC；门户快照经真实 CompanyW3 取数链路写入（站点替身）；welink-cli 替身' };
  let hub, c;
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, name); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
  try {
    result.seed = await seedPortal(dataDir);
    result.checks.push(`模拟门户快照：${result.seed.todo} 条待办；简报尾栏 ${result.seed.briefLines.length} 行`);
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'rm-portal', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_COMPANY_W3: '1', CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0',
      CLAUDE_HUB_E2E_FAKE_HOME: '1', CLAUDE_HUB_E2E_OPEN_LOG: path.join(root, 'opened.txt'),
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_STATE: state, WELINK_STANDIN_PAD: '0',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { try { if (await c.eval(expr)) return; } catch { /* 页面还没好 */ } await _waitMs(250); } throw Error('Timeout: ' + expr); };
    await until(`typeof ipcRenderer !== 'undefined' && !!document.getElementById('btn-company-assistant')`, 90000);
    await _waitMs(2500);   // 各页面脚本异步插入左栏按钮，等它们都插完再数
    // 拦下「在浏览器打开」，只记网址（不弹真浏览器）
    await c.eval(`(()=>{window.__opened=[];const inv=ipcRenderer.invoke.bind(ipcRenderer);ipcRenderer.invoke=(ch,...a)=>{if(ch==='open-external-url'){window.__opened.push(a[0]);return Promise.resolve({success:true});}return inv(ch,...a);};})()`);

    // 1) 左栏没有门户
    const rail = await c.eval(`(()=>{const r=document.getElementById('scene-rail');const labels=[...r.querySelectorAll('button')].filter(b=>b.offsetParent!==null).map(b=>(b.querySelector('.btn-label')?.textContent||b.getAttribute('aria-label')||'').trim()).filter(Boolean);return{labels,w3Btn:!!document.getElementById('btn-company-w3'),w3Page:!!document.getElementById('company-w3-page')}})()`);
    result.rail = rail;
    assert.equal(rail.w3Btn, false, '左栏还有 #btn-company-w3');
    assert.equal(rail.w3Page, false, '页面上还有门户页');
    assert.ok(!rail.labels.includes('门户'), '左栏还有「门户」：' + rail.labels.join('、'));
    const of = await c.eval(`ipcRenderer.invoke('optional-features:list').then(l=>{const x=l.find(f=>f.id==='w3');return x&&{name:x.name,on:x.on,cost:x.cost}})`);
    result.optionalW3 = of;
    assert.ok(of && of.on, '门户待办开关应保留且开着');
    assert.match(of.cost, /在助理页总览的「待办」里查看/);
    result.checks.push('左栏可见入口：' + rail.labels.join('、') + '（没有「门户」，DOM 里也没有门户按钮和门户页）');
    result.checks.push('可选功能「门户待办」仍在、开着，开销说明写「在助理页总览的「待办」里查看」');
    await shot('20261210-remove-portal-1-左栏无门户.png');

    // 2) 助理页总览「待办」里有门户待办
    await c.eval(`document.getElementById('btn-company-assistant').click()`);
    await until(`!!document.querySelector('.ca-d5-tabs')`, 300000);
    await until(`document.querySelectorAll('.ca-d5-card').length>=2`, 120000);
    await _waitMs(1500);
    // 总览（按紧迫度分组，门户待办归在「今天」组，排在后面时收在「还有 N 项」里）：展开后应看得到「N 条门户待办」
    const tabCounts = await c.eval(`[...document.querySelectorAll('.ca-d5-tabs button')].map(b=>b.textContent.trim())`);
    result.tabCounts = tabCounts;
    if (await c.eval(`!!document.querySelector('.ca-d5-body [data-ca^="d5exp:"]')`)) { await c.eval(`document.querySelector('.ca-d5-body [data-ca^="d5exp:"]').click()`); await _waitMs(600); }
    const ov = await c.eval(`(()=>{const body=document.querySelector('.ca-d5-body');const hit=[...body.querySelectorAll('.ca-d5-row, .ca-d5-col, button')].find(e=>/门户待办/.test(e.textContent));const card=hit?.closest('.ca-d5-card, section');return{hit:hit?hit.textContent.replace(/\\s+/g,' ').trim().slice(0,80):'',group:card?.querySelector('h3, header, .ca-d5-gh')?.textContent.replace(/\\s+/g,' ').trim().slice(0,30)||''}})()`);
    result.overviewPortal = ov;
    assert.ok(ov.hit, '总览里没看到门户待办');
    result.checks.push(`助理页总览「${ov.group}」组里看得到门户待办：${ov.hit}`);
    await shot('20261210-remove-portal-2-助理总览含门户待办.png');
    // 待办 Tab：逐条列出门户待办
    await c.eval(`document.querySelector('.ca-d5-tabs [data-ca="d5tab:todo"]').click()`); await _waitMs(500);
    await until(`document.querySelectorAll('.ca-d5-body [data-ca^="source:w3:"]').length>0`, 15000);
    const inTodo = await c.eval(`(()=>{const rows=[...document.querySelectorAll('.ca-d5-body [data-ca^="source:w3:"]')];return{n:rows.length,group:rows[0].closest('.ca-d5-card')?.querySelector('h3')?.textContent.trim()||'',texts:rows.map(r=>r.textContent.replace(/\\s+/g,' ').trim().slice(0,50))}})()`);
    result.todoTabPortal = inTodo;
    result.checks.push(`助理页「待办」Tab 的「${inTodo.group}」组里门户待办 ${inTodo.n} 行：${inTodo.texts.join(' / ')}`);
    await shot('20261210-remove-portal-3-待办Tab含门户待办.png');

    // 4) 助理页里点门户待办 → 浏览器打开门户首页
    await c.eval(`document.querySelector('.ca-d5-body [data-ca^="source:w3:"]').click()`);
    await until(`window.__opened.length>0`, 10000);
    const opened = await c.eval(`window.__opened.slice()`);
    result.opened = opened;
    assert.match(opened[0], /^https?:\/\/[^/]*corp\.example/);
    result.checks.push('助理页点门户待办 → 在浏览器打开门户首页：' + opened[0]);

    // 3) 原提示按钮（通知 / 桌宠卡片）→ 助理页
    for (const page of ['w3', 'assistant']) {
      await c.eval(`document.getElementById('btn-home').click()`); await _waitMs(800);
      const before = await c.eval(`document.body.classList.contains('company-assistant-page-open')`);
      assert.equal(before, false, '回主页后助理页应关上');
      await c.eval(`ipcRenderer.emit('hub-pet:open-page', {}, { page: ${JSON.stringify(page)} })`);
      await until(`document.body.classList.contains('company-assistant-page-open')`, 15000);
      result.checks.push(`提示按钮 page:${page}（${page === 'w3' ? '旧通知、桌宠卡片里留下的「看待办」' : '新版门户待办提醒'}）→ 打开助理页`);
    }
    const notice = require('../core/company-w3/model').noticesFor({ todo: [{ id: 'x', app: '考勤', title: 't', time: ts(new Date()) }], apply: [], docs: {}, added: { todo: [{ id: 'x', app: '考勤', title: 't', time: ts(new Date()) }], apply: [], docs: [] }, done: { todo: [] }, first: true }, Date.now())[0];
    result.noticePage = notice?.page;
    assert.equal(notice?.page, 'assistant');
    result.checks.push(`门户待办提醒的「${notice.cta}」按钮指向 page:${notice.page}`);
    await shot('20261210-remove-portal-4-看待办跳助理页.png');
    result.passed = true;
  } catch (error) {
    result.error = error.stack || String(error); if (error.logTail) result.logTail = error.logTail;
    try { await shot('20261210-remove-portal-失败现场.png'); } catch { /* 截不到也照样报告 */ }
  } finally {
    try { await c?.close?.(); } catch { /* 已断开 */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(out, '20261210-remove-portal-result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks, error: result.error ? String(result.error).split('\n').slice(0, 3).join(' | ') : '' }, null, 1));
    process.exitCode = result.passed ? 0 : 1;
  }
})();
