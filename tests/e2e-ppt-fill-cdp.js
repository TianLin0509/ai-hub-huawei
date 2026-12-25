'use strict';
// 做页 Tab「按模板填」端到端（2026-12-12）：真实隔离 Hub 窗口（隐藏）+ CDP 鼠标键盘；全新用户，没有 PPT Doctor、没有模型。
// 夹具部分：选文件对话框（直接给合成模板路径）、模型写方案这一段的进度回包与结果（结果文件由本脚本用真实写回逻辑生成）、打开与打开所在文件夹。
// 截图四个状态（1440×900）：入口与选页、进度、结果卡片（含填写报告）、失败与重试。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { buildFixture } = require('./helpers/ppt-fill-fixture');
const F = require('../core/company-assistant/ppt-fill');
const { buildSlideScene } = require('../core/company-assistant/ppt-slide-preview');
const j = JSON.stringify, sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const port = () => new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)); }); });
const out = process.env.PPT_UI_OUT || path.resolve(__dirname, '../artifacts', `ppt-fill-${Date.now()}`);
// 发版冒烟会注入 HUB_TEST_TIMEOUT_SCALE（机器忙时放宽等待），判定条件不变
const SCALE = Math.min(5, Math.max(1, Number(process.env.HUB_TEST_TIMEOUT_SCALE) || 1));

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-fill-e2e-')), dataDir = path.join(root, 'data'), home = path.join(root, 'home');
  for (const dir of [dataDir, out, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'empty')]) fs.mkdirSync(dir, { recursive: true });
  const isolate = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    AI_HUB_CODEAGENT_COMMAND: path.join(__dirname, 'fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'empty'),
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
  };
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
  const welinkStub = path.join(root, 'welink-disabled.js');
  fs.writeFileSync(welinkStub, 'process.stdout.write(JSON.stringify({ authenticated: false, loggedIn: false }));');
  // 合成模板与「模型交了方案之后」的结果文件（真实写回逻辑生成）
  const tpl = path.join(root, '示例模板.pptx');
  fs.writeFileSync(tpl, buildFixture());
  const rows = Array.from({ length: 5 }, (_, i) => [String(i + 1), `新填项目${'甲乙丙丁戊'[i]}`, `${'赵钱孙李周'[i]}工`, `已填写进展${i + 1}`]);
  const filled = F.writeFilled({ source: tpl, out: path.join(root, F.outputName(tpl)), pages: [2], plan: F.normalizePlan({ 2: { S1: ['本季度项目一览'], T1: { rows } }, 未放下: ['第六条材料'] }) });
  const scene = buildSlideScene(filled.path, 2);
  const doneJob = { id: 'e2e-fill', kind: 'fill', state: 'done', path: filled.path, pages: filled.report.slidesAfter, previewPage: 2, rev: 1, fillReport: filled.report, fillLines: F.reportLines(filled.report), startedAt: Date.now() };

  const result = { provenance: '真实隔离Hub/CDP鼠标键盘，全新数据目录（无Doctor、无模型）；选页缩略图与开始填写通道为真实主进程；模型写方案阶段的进度回包、选文件对话框、打开与所在文件夹为夹具，结果文件由真实写回逻辑生成', root, checks: [], shots: [] };
  let hub, c;
  const wait = async (expr, label, timeout = 30000) => { const end = Date.now() + timeout * SCALE; while (Date.now() < end) { if (await c.eval(expr)) return; await sleep(200); } throw new Error('timeout: ' + label); };
  // 点击前等它真能点：在、没禁用、有尺寸、这个点上最上层就是它（没被遮罩挡住）
  const click = async selector => { await wait(`(()=>{const e=document.querySelector(${j(selector)});if(!e||e.disabled)return false;const b=e.getBoundingClientRect();if(!b.width||!b.height)return false;const h=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);return h===e||e.contains(h)})()`, '可点击 ' + selector); const r = await c.eval(`(()=>{const e=document.querySelector(${j(selector)});const b=e.getBoundingClientRect();return{x:b.x+b.width/2,y:b.y+b.height/2}})()`); await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...r, button: 'left', clickCount: 1 }); await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...r, button: 'left', clickCount: 1 }); };
  const text = selector => c.eval(`document.querySelector(${j(selector)})?.textContent||''`);
  const shot = async name => { const image = await c.send('Page.captureScreenshot', { format: 'png' }); const target = path.join(out, `ppt-fill-${name}.png`); fs.writeFileSync(target, Buffer.from(image.data, 'base64')); result.shots.push(target); };
  // 一屏：弹窗卡片不出现纵向滚动，按钮都在窗口内
  const oneScreen = async label => {
    const m = await c.eval(`(()=>{const card=document.querySelector('.pptf-card');const b=card.getBoundingClientRect();const btns=[...card.querySelectorAll('button')].map(x=>x.getBoundingClientRect().bottom);return{w:innerWidth,h:innerHeight,over:card.scrollHeight-card.clientHeight,bottom:b.bottom,btn:Math.max(...btns)}})()`);
    assert.deepEqual([m.w, m.h], [1440, 900]);
    assert.ok(m.over <= 1, `${label}：弹窗内容超出 ${m.over}px，出现滚动`);
    assert.ok(m.bottom <= 900 && m.btn <= 900, `${label}：有按钮落在一屏之外`);
  };
  try {
    hub = await launchIsolatedHub({ dataDir, port: await port(), windowMode: 'hidden', label: 'ppt-fill', extraEnv: { ...isolate, CLAUDE_HUB_COMPANY_ASSISTANT: '1', HUB_SESSION_SEARCH_CLAUDE_ROOTS: path.join(root, 'none'), CLAUDE_HUB_WELINK_CLI: welinkStub, PPTX_FINDER_DATA_DIR: path.join(root, 'pptx-finder') } });
    c = await connectFirstPage(hub); await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('!!document.getElementById("btn-company-ppt")', 'PPT nav'); await require('./helpers/rail-nav').railClick(c, click, 'btn-company-ppt');
    await wait('!!document.querySelector("[data-ppt-tab=make]")', 'make tab'); await click('[data-ppt-tab="make"]');
    await wait('!!document.querySelector("[data-pptk=fill-open]")', 'fill entry');
    const cat = await c.eval('(()=>{const s=document.querySelector("[data-pptk-cat]").getBoundingClientRect(),b=document.querySelector("[data-pptk=fill-open]").getBoundingClientRect(),l=document.querySelector(".pptk-left").getBoundingClientRect();return{cw:s.width,bw:b.width,br:b.right,lr:l.right}})()');
    assert.ok(cat.cw >= 80 && cat.br <= cat.lr + 1, '分类下拉框没被挤扁、入口按钮不越出左栏：' + j(cat));
    await shot('00-left');
    // 夹具：选文件对话框直接给合成模板（主进程照常读页码）；模型阶段的回包按脚本推进
    await c.eval(`(()=>{const invoke=ipcRenderer.invoke.bind(ipcRenderer);window.__fill={starts:0,polls:0,mode:'ok',opened:[],real:invoke};
      ipcRenderer.invoke=(ch,a)=>{const f=window.__fill;
        if(ch==='company-assistant:ppt-make-fill-pick')return invoke(ch,{filePath:${j(tpl)}});
        if(ch==='company-assistant:ppt-make-fill-start'){f.starts++;f.polls=0;f.args=a;return new Promise(r=>setTimeout(()=>r({ok:true,job:{id:'e2e-fill',kind:'fill',state:'waiting_agent',startedAt:Date.now()}}),400))}
        if(ch==='company-assistant:ppt-make-status'&&a.jobId==='e2e-fill'){f.polls++;
          if(f.hold)return Promise.resolve({ok:true,job:{id:'e2e-fill',kind:'fill',state:f.hold,waiting:f.hold==='revising'?'已生成一版，有 2 处比模板原文长，助理正在缩写…':'已送进公司模型，等它开始写',fillTooLong:2}});
          if(f.mode==='fail')return Promise.resolve({ok:true,job:{id:'e2e-fill',kind:'fill',state:'error',error:'助理这一轮没有交填写方案，点「重试」再填一次'}});
          return Promise.resolve({ok:true,job:${j(doneJob)}})}
        if(ch==='company-assistant:ppt-make-preview'&&a.jobId==='e2e-fill')return Promise.resolve({ok:true,scene:${j(scene)},page:2,totalPages:${doneJob.pages}});
        if(ch==='company-assistant:ppt-make-open'||ch==='company-assistant:ppt-make-folder'){f.opened.push(ch);return Promise.resolve({ok:true})}
        return invoke(ch,a)}})()`);

    // 1) 入口：点「按模板填」→ 选页弹窗（真实页码与缩略图）
    await click('[data-pptk="fill-open"]');
    await wait('document.querySelectorAll(".pptf-page").length===4', 'page grid');
    await wait('document.querySelectorAll(".pptf-thumb svg").length===4', 'thumbnails', 30000);
    // 页卡是 16:9 缩略图加两行字：不能被通用按钮样式压成 32px 高的一行（首轮端到端实测出过，点第 2 页点中了第 3 页）
    const cards = await c.eval('[...document.querySelectorAll(".pptf-page")].map(e=>{const b=e.getBoundingClientRect(),t=e.querySelector(".pptf-thumb").getBoundingClientRect();return{h:b.height,th:t.height,tw:t.width,x:b.x}})');
    assert.ok(cards.every(k => k.th > 40 && Math.abs(k.tw / k.th - 16 / 9) < 0.1 && k.h > k.th + 20), '页卡缩略图 16:9、下面有字：' + j(cards));
    assert.ok(cards.every((k, i) => !i || k.x > cards[i - 1].x + 40), '四张页卡横排不重叠');
    assert.match(await text('.pptf-card header b'), /按模板填 · 示例模板\.pptx/);
    assert.equal(await c.eval('document.querySelector("[data-pptf-act=go]").disabled'), true, '没勾页、没材料时不能开始');
    await click('[data-pptf-act="toggle"][data-page="2"]');
    await wait('document.querySelector("[data-pptf-act=toggle][data-page=\'2\']").classList.contains("on")', 'page 2 chosen');
    await click('[data-pptf-material]');
    await c.send('Input.insertText', { text: '甲项目已上线\n乙项目联调中\n丙项目方案评审\n丁项目立项\n戊项目验收中\n第六条材料' });
    await wait('!document.querySelector("[data-pptf-act=go]").disabled', 'go enabled');
    assert.match(await text('.pptf-picked'), /要填：第 2 页/);
    await oneScreen('选页');
    await shot('01-entry');
    result.checks.push('入口：做页左栏「按模板填」→ 选文件后显示 4 页真实缩略图，勾第 2 页、贴材料后「开始填写」才可点，1440×900 无纵向滚动');

    // 2) 进度：点下立即变「填写中…」→ 步骤与已用秒数
    await c.eval('window.__fill.hold="waiting_agent"');
    await click('[data-pptf-act="go"]');
    assert.match(await c.eval('document.querySelector(".pptf-steps")?.textContent||document.querySelector("[data-pptf-act=go]")?.textContent||""'), /读模板|填写中/, '点下立即有变化');
    await wait('/写内容/.test(document.querySelector(".pptf-steps li.on")?.textContent||"")', 'step write');
    await sleep(2200);
    assert.match(await text('[data-pptf-time]'), /已用 [1-9]\d* 秒/);
    assert.deepEqual(await c.eval('window.__fill.args'), { filePath: fs.realpathSync(tpl), pages: [2], material: '甲项目已上线\n乙项目联调中\n丙项目方案评审\n丁项目立项\n戊项目验收中\n第六条材料', keepFont: false });
    await oneScreen('进度');
    await shot('02-progress');
    await c.eval('window.__fill.hold="revising"');
    await wait('/检查/.test(document.querySelector(".pptf-steps li.on")?.textContent||"")', 'step check');
    assert.match(await text('[data-pptf-now]'), /2 处比模板原文长/);
    await shot('02b-check');
    result.checks.push('进度：点「开始填写」立即进入步骤条（读模板 → 写内容 → 检查 → 生成文件），显示当前步骤说明和已用秒数；有「放到后台」「停止」');

    // 3) 结果卡片：完成 → 预览、文件名、打开 / 打开所在文件夹 / 填写报告
    await c.eval('window.__fill.hold=""');
    await wait('!!document.querySelector(".pptf-done")', 'done card', 15000);
    await wait('!!document.querySelector(".pptf-result-pv svg")', 'result preview');
    assert.match(await text('.pptf-file b'), /^示例模板-已填写-\d{4}-\d{4}\.pptx$/);
    await click('[data-pptf-act="report"]');
    await wait('!!document.querySelector(".pptf-report li")', 'report');
    const report = await text('.pptf-report');
    assert.match(report, /其余 3 页与原稿逐字节一致/); assert.match(report, /续页/); assert.match(report, /没放下/);
    assert.doesNotMatch(report, /[{}]|fillReport|leftExample/, '报告里没有 JSON 或字段名');
    await click('[data-pptf-act="open"]'); await click('[data-pptf-act="folder"]');
    await wait('window.__fill.opened.length===2', 'open + folder');
    await oneScreen('结果');
    await shot('03-result');
    result.checks.push(`结果卡片：被填页预览、新文件名、打开 / 打开所在文件夹 / 填写报告（${report.length} 字，人话，无字段名）`);

    // 4) 失败与重试：再填一份 → 失败落到一句人话 + 重试；点重试重新进入进度
    await click('[data-pptf-act="again"]');
    await wait('!!document.querySelector(".pptf-pick")', 'back to pick');
    await c.eval('window.__fill.mode="fail"');
    assert.ok(await c.eval('document.querySelector("[data-pptf-act=toggle][data-page=\'2\']").classList.contains("on") && /甲项目/.test(document.querySelector("[data-pptf-material]").value)'), '再填一份保留上次的页和材料');
    await click('[data-pptf-act="go"]');
    await wait('!!document.querySelector(".pptf-err")', 'error state');
    assert.match(await text('.pptf-err'), /没有交填写方案.*重试/);
    assert.ok(await c.eval('!!document.querySelector("[data-pptf-act=retry]") && !!document.querySelector("[data-pptf-act=back]")'));
    await oneScreen('失败');
    await shot('04-error');
    const before = await c.eval('window.__fill.starts');
    await c.eval('window.__fill.mode="ok"; window.__fill.hold="waiting_agent"');
    await click('[data-pptf-act="retry"]');
    await wait(`window.__fill.starts===${before + 1} && !!document.querySelector(".pptf-steps li.on")`, 'retry restarts');
    await shot('04b-retry');
    result.checks.push('失败：落到一句人话原因 +「重试」「返回修改」「关闭」；点「重试」用同样的页和材料重新开始');
    await c.eval('window.__fill.hold=""');
    await wait('!!document.querySelector(".pptf-done")', 'done again', 15000);
    await click('.pptf-card .pptk-x');

    const real = await c.eval(`window.__fill.real('company-assistant:ppt-make-fill-start',{filePath:${j(tpl)},pages:[3],material:'真实通道冒烟'})`);
    assert.equal(real.ok, true); assert.equal(real.job.kind, 'fill'); assert.deepEqual(real.job.fill.pages, [3]);
    await c.eval(`window.__fill.real('company-assistant:ppt-make-stop',{jobId:${j(real.job.id)}})`);
    const bad = await c.eval(`window.__fill.real('company-assistant:ppt-make-fill-start',{filePath:${j(tpl)},pages:[9],material:'x'})`);
    assert.equal(bad.ok, false); assert.match(bad.error, /只有 4 页/);
    result.checks.push('真实通道：开始填写在主进程建出按模板填任务（页码越界时说人话），停止可用');

    // 6) 放到后台后填完：弹窗关着时完成，再点入口先看到刚完成的那份（不停在旧画面）
    await click('[data-pptk="fill-open"]');
    await wait('!!document.querySelector(".pptf-pick, .pptf-done")', 'reopen');
    if (await c.eval('!!document.querySelector("[data-pptf-act=again]")')) { await click('[data-pptf-act="again"]'); await wait('!!document.querySelector(".pptf-pick")', 'pick again'); }
    await c.eval('window.__fill.hold="waiting_agent"');
    await click('[data-pptf-act="go"]');
    await wait('/写内容/.test(document.querySelector(".pptf-steps li.on")?.textContent||"")', 'bg running');
    await click('[data-pptf-act="hide"]');
    await wait('document.querySelector("[data-pptf]").hidden', 'hidden');
    await c.eval('window.__fill.hold=""');
    await wait('/按模板填好了/.test(document.querySelector("[data-ppt-notice]")?.textContent||"") || !/填写中/.test(document.querySelector("[data-pptk=fill-open]")?.textContent||"")', 'bg finished', 15000);
    await click('[data-pptk="fill-open"]');
    await wait('!!document.querySelector(".pptf-done .pptf-file b")', 'shows finished job first');
    result.checks.push('后台完成：进度弹窗放到后台后任务完成，再点「按模板填」直接显示刚完成的结果卡片');
    await click('.pptf-card .pptk-x');

    // 7) 找页页面：助理读过外部内容后要按模板填，页面上出现「执行 / 不执行」确认卡（不再无声等 5 分钟）
    await c.eval(`(()=>{const f=window.__fill;f.pa={id:'act-1',text:'按模板填：读「示例模板.pptx」第 2 页，在原稿旁另存一份填好的新文件',reason:'这一问读过消息、邮件等外部材料，动作要你确认'};f.confirm=null;f.chatState='running';
      const prev=ipcRenderer.invoke;ipcRenderer.invoke=async(ch,a)=>{
        const fake=r=>{if(r&&r.ppt)r.ppt={...r.ppt,available:true,pages:12,error:'',state:'ready'};return r};
        if(ch==='company-assistant:ppt-status')return fake(await prev(ch,a));
        if(ch==='company-assistant:ppt-page-state'){const r=fake(await prev(ch,{}));if(a&&a.chatId==='e2e-chat')r.chat={id:'e2e-chat',state:f.chatState,runtime:'toolloop',answeringAt:Date.now(),toolStep:'按模板填',pendingAction:f.pa,pptResults:[]};return r}
        if(ch==='company-assistant:ppt-search')return{ok:true,candidates:[]};
        if(ch==='company-assistant:ppt-ask')return{ok:true,item:{id:'e2e-chat'}};
        if(ch==='company-assistant:confirm-action'){f.confirm=a;f.pa=null;return{ok:true}}
        return prev(ch,a)}})()`);
    await click('[data-ppt-tab="find"]');
    await c.eval('document.querySelector(\'[data-ppt="refresh"]\').click()');
    // 等替身状态真正落到页面（素材索引可用、12 页）再搜。原来固定等 0.5 秒：真实 ppt-status 一慢，搜索就撞上旧状态，
    // 只给「还没有素材索引」提示、不发 AI 检索，确认卡永远不出（12-14 绿区 334/335 实测，失败截图右上角随后才变成 12 页）。
    await wait('(()=>{const s=document.querySelector("[data-ppt-status]");return !!s&&(s.dataset.state==="ready"||/12\\s*页/.test(s.textContent||""))})()', 'stub status applied', 20000);
    await c.eval(`(()=>{const q=document.querySelector('[data-ppt-query]');q.value=${j('按 D:\\资料\\示例模板.pptx 第 2 页填')};})()`);
    await click('[data-ppt-search]');
    await wait('!!document.querySelector(".pptw-ai-confirm [data-ppt=action-ok]")', 'confirm card', 15000);
    assert.match(await text('.pptw-ai-confirm'), /助理要执行：按模板填：读「示例模板\.pptx」第 2 页/);
    await shot('05-find-confirm');
    await click('.pptw-ai-confirm [data-ppt="action-ok"]');
    await wait('!!window.__fill.confirm', 'confirm sent');
    assert.deepEqual(await c.eval('window.__fill.confirm'), { chatId: 'e2e-chat', actionId: 'act-1', ok: true });
    await wait('!document.querySelector(".pptw-ai-confirm")', 'card gone');
    await c.eval('window.__fill.chatState="done"');
    result.checks.push('找页确认卡：读过外部内容后发起按模板填，找页页面显示「助理要执行：…」和「执行 / 不执行」，点「执行」走与助理页同一个确认通道，卡片随即消失');
    result.ok = true;
  } catch (error) {
    result.ok = false; result.error = error.stack || error.message;
    try { await shot('99-failure'); } catch { /* 截不了就算了 */ }
  } finally {
    try { await c?.close?.(); } catch { /* 连接已断 */ }
    if (hub) await gracefulQuit(hub).catch(error => { result.quitError = String(error.message || error); result.ok = false; });
    fs.writeFileSync(path.join(out, 'ppt-fill-e2e-result.json'), JSON.stringify(result, null, 1));
    console.log(JSON.stringify({ ok: result.ok, checks: result.checks.length, shots: result.shots.map(s => path.basename(s)), error: result.error ? String(result.error).slice(0, 600) : undefined }));
    process.exitCode = result.ok ? 0 : 1;
  }
}
main();
