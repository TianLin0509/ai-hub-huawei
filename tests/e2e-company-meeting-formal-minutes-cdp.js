'use strict';
// 会议页「会议纪要」按钮（2026-12-21）+ 沿用助手对话夹具。原注释：会议页右栏「助手对话」+ 渲染端鲁棒性（2026-11-24 用户截图：整页被顶走、翻不回去；问了没回应看不出卡在哪）。
// 真实隐藏 Hub 渲染端 + 鼠标键盘；会议数据、AI、推送全部是 IPC 夹具，不调真实模型。
// 用法：node tests/e2e-company-meeting-chat-cdp.js [输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict'), { execFileSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..'), out = path.resolve(process.argv[2] || 'artifacts/meeting-formal-minutes-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const fixtureSource = fs.readFileSync(path.join(__dirname, 'e2e-company-meeting-flow-cdp.js'), 'utf8');
const fixtureStart = fixtureSource.indexOf('function installFixture() {'), fixtureEnd = fixtureSource.indexOf('\n(async () => {', fixtureStart);
assert.ok(fixtureStart >= 0 && fixtureEnd > fixtureStart, 'meeting-flow fixture extraction boundary');
const fixtureFunction = fixtureSource.slice(fixtureStart, fixtureEnd).trim();

const ANSWER = "# 会议纪要：无线算法周会：高负载吞吐下降排查\n\n| 项目 | 内容 |\n| --- | --- |\n| 会议主题 | 无线算法周会：高负载吞吐下降排查 |\n| 会议时间 | 2026-12-18 14:00–14:35 |\n| 与会人 | 周涛、刘洋、陈晨、王磊、李娜、张伟 |\n| 记录人 | 会议助手整理 |\n\n## 一、会议结论\n1. 高负载用例（32用户、3小区）吞吐由基线120兆降至约110兆，降幅约8%，低负载基本持平；后续只查高负载。\n2. 仿真前不改其他参数；调度器改动推迟至下个迭代，本迭代聚焦问题定位，测试同步按此范围执行。\n3. 固定秩四对比仿真只比较切换与吞吐，先看能否恢复基线，再评估欧拉步长。\n4. 欧拉步长最终统一为0.4（原定回退0.5）；仿真中涉及欧拉均用0.4，秩四仿真不配欧拉步长。\n5. 下周一部门汇报由王磊主讲，PPT初稿周五前发群，各人材料周五前给王磊，仿真结论纳入PPT。\n\n## 二、议题纪要\n\n### 议题 1：高负载吞吐下降排查\n1. 刘洋重复跑两次，结果接近，确认高负载下降可稳定复现。\n2. 切换统计约3次/秒增至6次/秒，秩二和秩四均明显增加；张伟说明统计口径为每秒，不是总量。\n3. 当前两条并列假设：CQ上报与实际信道不匹配；调度器PI权重在高负载下放大波动。两者均未验证。\n4. 分工：张伟负责固定秩四仿真配置并周三前发结论；李娜周四前整理CQ不匹配日志样本；王磊查PI权重高负载表现（期限待定）；刘洋复核SI/CQ曲线（期限待定）。\n\n### 议题 2：欧拉步长调整\n1. 步长由0.5调至0.3后，低负载更稳、高负载偏保守；李娜判断与本次下降可能部分重叠，但主因应不是，属口头判断，尚无数据。\n2. 调整依据：0.5在高负载可能过激，0.4为折中；该判断目前仅口头理由，尚无低/高负载对比数据验证。\n\n### 议题 3：下周一部门汇报安排\n1. 汇报材料清单：李娜负责链路相关材料，张伟提供仿真结论，刘洋提供测试数据，陈晨提供工具相关说明，均周五前交王磊。\n2. 王磊周五前将PPT初稿发群并汇总材料；部门汇报前再碰材料，具体时间、形式待定。\n\n### 其他\n- 后续高负载对比统一使用32用户、3小区配置。\n- “欧拉/欧亚”转写词库问题由陈晨反馈维护人，不设期限。\n- 实网数据获取先挂起，需向运维确认可行性，询问人未定。\n\n## 三、遗留问题及后续动作\n\n| 序号 | 事项 | 责任人 | 计划完成时间 |\n| --- | --- | --- | --- |\n| 1 | 完成固定秩四对比仿真（只比较切换与吞吐，不配欧拉步长），出结论并将仿真结论发王磊、纳入PPT | 张伟 | 周三前出结论；周五前交材料 |\n| 2 | 按欧拉步长0.4做回归，复现110兆目标；观察切换与吞吐关系，复现后补一组数据；复核SI/CQ曲线；周五前将测试数据交王磊 | 刘洋 | 下周二前回归；周五前测试数据；补数待定 |\n| 3 | 整理CQ不匹配日志样本，量化上报与实际信道差异 | 李娜 | 周四前 |\n| 4 | 提交链路相关汇报材料并自查链路内容 | 李娜 | 周五前 |\n| 5 | 查PI权重在高负载下的表现 | 王磊 | 待定 |\n| 6 | 制作PPT初稿并发群，汇总汇报材料，下周一主讲部门汇报 | 王磊 | 周五前初稿；下周一主讲 |\n| 7 | 反馈“欧拉/欧亚”转写词库问题给维护人 | 陈晨 | 待定 |\n| 8 | 提交工具相关汇报材料 | 陈晨 | 周五前 |\n| 9 | 确认实网数据能否获取并明确询问运维的人 | 待定 | 待定 |\n| 10 | 部门汇报前组织材料碰头 | 待定 | 待定 |\n\n## 四、待确认事项\n1. 吞吐下降主因是调度PI权重还是链路自适应/CQ不匹配，需等固定秩四仿真结论判断。\n2. 欧拉步长0.4目前只有口头理由，是否需要低/高负载对比数据验证“不过激也不过度保守”。\n3. 实网数据能否获取、由谁向运维询问尚未明确。\n4. 调度器改动推迟后，本迭代测试范围具体包含哪些内容尚未明确。\n5. “链路自适应更保守”及欧拉保守与下降“部分重叠”如何量化验证、是否合并验证尚未明确。";

// 在 installFixture 之上：「会议纪要」按钮的 IPC 夹具——收到 formal-minutes 先排队，1.5 秒后给出一份真实模型生成过的纪要（DeepSeek-Flash 对模拟周会的输出）。
function installMinutesFixture(answer) {
  const original = ipcRenderer.invoke.bind(ipcRenderer), f = window.m3Fixture;
  f.asr = { ready: true }; f.clipboard = [];
  require('electron').clipboard.write = data => { f.clipboard.push(data); };
  ipcRenderer.invoke = async (channel, args = {}) => {
    const m = f.current;
    if (channel === 'company-assistant:meeting-control' && args.op === 'formal-minutes') {
      f.calls.push({ channel, args: { ...args } });
      const q = { id: 'fm-1', kind: 'minutes', label: '整理会议纪要', q: '（模板全文，界面不显示）', state: 'running', phase: 'thinking', speed: 'deep', mode: 'fresh', queuedAt: Date.now(), startedAt: Date.now(), live: { phase: 'thinking', queueAhead: 0 } };
      m.answers.push(q);
      setTimeout(() => { Object.assign(q, { state: 'done', phase: 'done', answer, savedFile: '会议纪要-正式版.md', durationMs: 31600, at: Date.now() }); delete q.live; m.rev = (m.rev || 0) + 1; }, 1500);
      return original('company-assistant:meeting-status', { id: args.id });
    }
    return original(channel, args);
  };
}

(async () => {
  fs.mkdirSync(out, { recursive: true }); let hub, c;
  const shotsDir = process.env.MEETING_CHAT_SHOTS || out; fs.mkdirSync(shotsDir, { recursive: true });
  const result = { passed: false, checks: [], screenshots: [], evidence: 'real hidden Hub renderer + synthetic meeting/AI IPC + locally emitted push events; no real model',
    head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim() };
  const record = () => fs.writeFileSync(path.join(out, 'meeting-formal-minutes-cdp.json'), JSON.stringify(result, null, 2));
  const windowAudit = () => JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(__dirname, 'helpers/reskin-window-audit.ps1'), '-RootProcessId', String(hub.pid)], { windowsHide: true, encoding: 'utf8', timeout: 30000 }));
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-chat-ui-')), dataDir = path.join(root, 'data'), work = path.join(root, 'work'), welink = path.join(root, 'welink-disabled.js');
    for (const p of [dataDir, work, path.join(root, 'personal'), path.join(root, 'scan')]) fs.mkdirSync(p);
    fs.writeFileSync(path.join(work, '.aiwork-root'), ''); fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false }));
    fs.writeFileSync(welink, 'process.stdout.write(JSON.stringify({authenticated:false,loggedIn:false}));');
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'meeting formal minutes UI', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: work, AI_HUB_CODEAGENT_COMMAND: path.join(root, 'missing-cli.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, errorCode: 'offline_test', error: 'offline fixture' }, foreign: { ok: false, errorCode: 'offline_test', error: 'offline fixture' } }),
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: welink,
    } });
    result.hubPid = hub.pid; record();
    c = await connectFirstPage(hub); result.windowAudits = [windowAudit()]; assert.deepEqual(result.windowAudits[0].visible, [], 'no visible windows');
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    const q = s => `document.querySelector(${JSON.stringify(s)})`;
    const until = async (expr, label, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(100); } throw Error('timeout ' + label + ': ' + await c.eval(`${q('[data-m="message"]')}?.textContent`)); };
    const click = async selector => {
      await until(`(()=>{const e=${q(selector)};return !!e&&!e.disabled&&e.getBoundingClientRect().width>0;})()`, selector);
      // 像用户一样只滚它所在的列表（不用 scrollIntoView，免得掩盖外层被滚走的问题）。
      await c.eval(`(()=>{const e=${q(selector)},l=e.closest('.meeting-chat-list,.meeting-flow,.meeting-summary-scroll');if(!l)return;const r=e.getBoundingClientRect(),b=l.getBoundingClientRect();if(r.top<b.top||r.bottom>b.bottom)l.scrollTop+=r.top-b.top-40;})()`);
      const point = await c.eval(`(()=>{const e=${q(selector)},r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=document.elementFromPoint(x,y);if(!(e===h||e.contains(h)))throw Error('covered '+${JSON.stringify(selector)});return{x,y};})()`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    };
    const size = (width, height, scale = 1) => c.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
    const shot = async name => { await _waitMs(200); const image = await c.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(shotsDir, '20261221-formal-minutes-' + name + '.png'); fs.writeFileSync(file, Buffer.from(image.data, 'base64')); result.screenshots.push(file); record(); };
    // 所有不该滚的外层：会议页内外层容器 + 会议页根到 body。
    const outerScroll = () => c.eval(`(()=>{const r=document.querySelector('.company-meeting'),list=[...r.querySelectorAll('.meeting-columns,.meeting-evidence-pane,.meeting-understanding,.meeting-aside-panel')];for(let n=r;n&&n.tagName!=='HTML';n=n.parentElement)list.push(n);return list.filter(n=>n.scrollTop||n.scrollLeft).map(n=>n.className||n.tagName);})()`);
    const flowHeight = () => c.eval(`${q('[data-m="timeline"]')}.getBoundingClientRect().height`);
    const assertLayout = async label => {
      assert.deepEqual(await outerScroll(), [], label + ': outer containers scrolled');
      assert.deepEqual(await c.eval(`['.meeting-chat-list','.meeting-summary-scroll','.meeting-flow'].filter(s=>{const e=document.querySelector(s);return e&&e.clientWidth&&e.scrollWidth>e.clientWidth+2;})`), [], label + ': horizontal overflow');
      const h = await flowHeight(); assert.ok(h >= 159.5, label + ': timeline squeezed to ' + h);
      const v = await c.eval(`innerHeight>=document.querySelector('.company-meeting').getBoundingClientRect().bottom-1`); assert.ok(v, label + ': page taller than window');
      (result.layout ||= []).push({ label, timelineHeight: Math.round(h) });
    };

    await size(1440, 900);
    await until(`!!${q('#btn-company-meeting')}`, 'meeting nav');
    await c.eval('(' + fixtureFunction + ')()'); await c.eval('(' + installMinutesFixture.toString() + ')(' + JSON.stringify(ANSWER) + ')');
    await click('#btn-company-meeting'); await until(`${q('[data-m="source"]')}?.options.length===1`, 'fixture source');
    await c.eval(`${q('[data-m="system"]')}.checked=false;${q('[data-m="mic"]')}.checked=false;`);
    await click('[data-act="start"]'); await until(`${q('.company-meeting')}?.dataset.phase==='live'`, 'recording');
    if (await c.eval(`${q('[data-act-local="dismiss"]')}?.offsetWidth>0`)) await click('[data-act-local="dismiss"]');
    // 1. 按钮在纪要标题行、可见可点、标题行不换行溢出
    await until(`!!${q('[data-act="formal-minutes"]')}&&!${q('[data-act="formal-minutes"]')}.disabled`, 'minutes button enabled');
    const head = await c.eval(`(()=>{const h=document.querySelector('.meeting-summary-heading'),b=h.querySelector('[data-act="formal-minutes"]'),r=b.getBoundingClientRect(),hr=h.getBoundingClientRect();return{text:b.textContent.trim(),textShown:b.querySelector('span').offsetWidth>20,inside:r.right<=hr.right+1&&r.left>=hr.left-1,overflow:h.scrollWidth>h.clientWidth+1,h:Math.round(hr.height)}})()`);
    result.heading = head; assert.equal(head.text, '会议纪要'); assert.ok(head.textShown, 'button shows its text, not only an icon'); assert.ok(head.inside && !head.overflow, 'button fits heading ' + JSON.stringify(head));
    await shot('heading'); result.checks.push('「会议纪要」按钮在纪要标题行，1440 宽不溢出');
    // 2. 点了：发 formal-minutes、切到助手对话、卡片显示短标题，整理中有进度
    await click('[data-act="formal-minutes"]');
    await until(`m3Fixture.calls.some(x=>x.args.op==='formal-minutes')`, 'formal-minutes sent');
    await until(`${q('[data-aside-panel="chat"]')}&&!${q('[data-aside-panel="chat"]')}.hidden`, 'chat tab shown');
    await until(`!!${q('[data-answer="fm-1"]')}`, 'minutes card');
    assert.equal(await c.eval(`${q('[data-answer="fm-1"] .meeting-chat-q p')}.textContent`), '整理会议纪要');
    result.checks.push('点击后切到助手对话，卡片标题是「整理会议纪要」而不是模板全文');
    // 3. 完成：表格渲染、保存位置、三个按钮；复制带 HTML
    await until(`${q('[data-answer="fm-1"]')}?.dataset.phase==='done'`, 'minutes done', 30000);
    const card = await c.eval(`(()=>{const e=document.querySelector('[data-answer="fm-1"]');return{tables:e.querySelectorAll('.meeting-answer-body table').length,h2:[...e.querySelectorAll('.meeting-answer-body h2')].map(x=>x.textContent.trim()),saved:e.querySelector('.meeting-chat-hint')?.textContent||'',tools:[...e.querySelectorAll('.meeting-question-tools button')].map(b=>b.textContent.trim())}})()`);
    result.card = card;
    assert.ok(card.tables >= 2, 'header and action tables render as tables: ' + card.tables);
    assert.deepEqual(card.h2, ['一、会议结论', '二、议题纪要', '三、遗留问题及后续动作', '四、待确认事项']);
    assert.match(card.saved, /会议纪要-正式版\.md/); assert.deepEqual(card.tools.slice(0, 3), ['复制（可贴进邮件）', '打开文件夹', '重新整理']);
    await c.eval(`document.querySelector('[data-answer="fm-1"] .meeting-answer-body').scrollIntoView({block:'start'})`); await shot('minutes-done'); await c.eval(`document.querySelector('[data-answer="fm-1"] .meeting-question-tools').scrollIntoView({block:'end'})`); await shot('minutes-actions');
    await click('[data-answer="fm-1"] [data-copy-answer]');
    await until(`m3Fixture.clipboard.length===1`, 'clipboard write');
    const clip = await c.eval(`m3Fixture.clipboard[0]`);
    assert.match(clip.html, /<table/); assert.match(clip.text, /遗留问题及后续动作/);
    result.clipboard = { htmlChars: clip.html.length, textChars: clip.text.length };
    result.checks.push('完成后表格正常渲染、写明保存位置；复制同时带 HTML（表格）和纯文本');
    await assertLayout('after minutes');
    result.windowAudits.push(windowAudit()); assert.deepEqual(result.windowAudits.at(-1).visible, [], 'no visible windows at end');
    result.passed = true;
  } catch (error) {
    result.error = error.stack; process.exitCode = 1;
    if (c) try { const image = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, 'failure.png'), Buffer.from(image.data, 'base64')); } catch {}
  } finally {
    if (c) await c.eval('clearInterval(window.m3DrawTimer);clearInterval(window.m1Append)').catch(() => {});
    try { if (hub) result.teardown = await gracefulQuit(hub); } catch (error) { result.teardownError = error.message; }
    if (c) await c.close().catch(() => {});
    record(); console.log(JSON.stringify({ passed: result.passed, checks: result.checks.length, out, error: result.error || null, teardownError: result.teardownError || null }));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
