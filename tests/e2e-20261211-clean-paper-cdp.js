'use strict';
// 卡片视图「清爽 · 纸面」真实界面验收（2026-12-11）：隔离 Hub（隐藏窗口、独立数据目录、不碰生产 Hub），
// 真 PowerShell 会话在渲染端标成 CodeAgent 结构化会话，回合由夹具注入（不登录、不调模型）。
//   node tests/e2e-20261211-clean-paper-cdp.js <输出目录> [--style clean|classic] [--sizes 1440x900,1280x800] [--no-clicks]
// 产出：每个尺寸 6 个状态（进行中、完成、等授权、出错、疑似卡住、空会话）各一张；清爽下另截 ≡ 菜单、更多、指令面板，
// 并逐项点通 ≡ 菜单全部入口、「更多」全部功能、Ctrl+K 全部指令，结果写进 <输出目录>/20261211-clean-paper-结果.json。
// --style classic 用来和改动前的版本截同一组经典截图做像素对比（脚本只用页面里已有的全局函数，旧版本也能跑）。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const repo = path.resolve(opt('--repo', path.resolve(__dirname, '..')));
const out = path.resolve(args[0] && !args[0].startsWith('--') ? args[0] : 'artifacts/clean-paper-shots');
const STYLE = opt('--style', 'clean');
const SIZES = opt('--sizes', '1440x900,1280x800').split(',').map(s => s.split('x').map(Number));
const CLICKS = !args.includes('--no-clicks') && STYLE === 'clean';
const STATES = ['running', 'done', 'auth', 'error', 'stuck', 'empty'];
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

// 页面里执行的夹具（字符串，避免依赖本文件之外的代码）：建会话、按状态注入回合。
const SEED = String.raw`(async()=>{
  const titles=['例会纪要整理成汇报 PPT','本周项目进展周报素材','各区域数据周对比','季度规划材料','新会话','会议室预订规则确认','待回复消息摘要','加班时长统计口径'];
  const ids={};
  for(const t of titles.slice().reverse()){const r=await ipcRenderer.invoke('create-session',{kind:'powershell',opts:{title:t}});ids[t]=r?.id||r?.session?.id||r?.sessionId;}
  window.__cpIds=ids;
  const orig=ipcRenderer.invoke.bind(ipcRenderer);
  ipcRenderer.invoke=async(ch,a)=>{if(ch==='claude-native:respond'||ch==='codex:native-action'){(window.__responds=window.__responds||[]).push([ch,a]);return {ok:true};}return orig(ch,a);};
  const T0=new Date();T0.setHours(10,12,0,0);
  window.__cpState=async(state)=>{
    const T=T0.getTime(), now=Date.now();
    const sidOf={running:'例会纪要整理成汇报 PPT',auth:'例会纪要整理成汇报 PPT',done:'例会纪要整理成汇报 PPT',error:'各区域数据周对比',stuck:'本周项目进展周报素材',empty:'新会话'};
    const sid=ids[sidOf[state]];
    const tool=(id,name,input,status,at)=>({id,name,input,status,startedAt:at,completedAt:status==='completed'?at+900:undefined,result:status==='completed'?'ok':undefined});
    const q1={id:'u-1',role:'user',text:'先读一下上周例会纪要，列出需要汇报的 5 条要点。',ts:T-600000,clientSubmissionId:'sub-1',userMessageId:'u-1'};
    const a1={id:'a-1',role:'assistant',ts:T-595000,userMessageId:'u-1',stopReason:'completed',durationMs:38000,thinking:'Read the minutes first, then group items into progress, risks and plans.',
      text:'**纪要里需要汇报的要点共 5 条，已按「进展、风险、安排」归类。**\n\n1. 新流程试点已覆盖 2 个部门，第 3 个部门 12 月 18 日前完成。\n2. 问题单周均 41 张，较上周下降 6 张。\n3. 第 3 个部门试点推迟，原因是配套工具未就绪。\n4. 新同事上手手册由王工负责，月底前完成。\n5. 会议室放号改为每天 9:00；下周例会改到周四 15:00。',
      usage:{input_tokens:3200,output_tokens:420},toolCalls:[tool('t0','Write',{file_path:'D:/工作/汇报/纪要要点-1204.md',content:'x'},'completed',T-590000)]};
    const q2={id:'u-2',role:'user',text:'把这 5 条要点整理成三页汇报 PPT，沿用部门模板，每页不超过 4 行字。',ts:T-140000,clientSubmissionId:'sub-2',userMessageId:'u-2'};
    const steps=[tool('t1','Read',{file_path:'D:/工作/汇报/纪要要点-1204.md'},'completed',T-130000),tool('t2','Glob',{pattern:'D:/工作/模板/*.pptx'},'completed',T-120000)];
    let turns=[],rt={state:'idle',connection:'connected',epoch:3,revision:now,requests:[]};
    if(state==='running'){turns=[q1,a1,q2,{id:'a-2',role:'assistant',ts:T-135000,userMessageId:'u-2',liveStream:'tool_use',thinking:'Plan three slides.',text:'',toolCalls:[...steps,tool('t3','Bash',{command:'python make_outline.py'},'running',now-5000)]}];rt={...rt,state:'running',turnId:'u-2',startedAt:now-130000};}
    if(state==='auth'){turns=[q1,a1,q2,{id:'a-2',role:'assistant',ts:T-135000,userMessageId:'u-2',liveStream:'tool_use',text:'',toolCalls:[...steps,tool('t3','Write',{file_path:'D:/工作/汇报/例会汇报-1211.pptx'},'running',now-3000)]}];
      rt={...rt,state:'waiting',turnId:'u-2',startedAt:now-140000,requests:[{id:'ca-1',epoch:3,method:'session/request_permission',params:{toolCall:{title:'写入文件 D:\\工作\\汇报\\例会汇报-1211.pptx',kind:'edit'},options:[{optionId:'once',kind:'allow_once',name:'允许一次'},{optionId:'always',kind:'allow_always',name:'本会话都允许'},{optionId:'reject',kind:'reject_once',name:'拒绝'}]}}]};}
    if(state==='done'){turns=[q1,a1,q2,{id:'a-2',role:'assistant',ts:T-135000,userMessageId:'u-2',stopReason:'completed',durationMs:68000,thinking:'Plan three slides.',usage:{input_tokens:5200,output_tokens:640},
      text:'**三页汇报 PPT 已生成，沿用部门模板。**\n\n每页 3–4 行，数字已与纪要核对：\n\n1. **本周进展**：新流程试点覆盖 2 个部门；问题单周均 41 张，较上周下降 6 张。\n2. **风险与负责人**：第 3 个部门试点推迟到 12 月 18 日；上手手册由王工负责。\n3. **下周安排**：会议室放号改为每天 9:00；例会改到周四 15:00。',
      toolCalls:[...steps,tool('t3','Write',{file_path:'D:/工作/汇报/例会汇报-1211.pptx',content:'x'},'completed',T-80000)]}];}
    if(state==='error'){turns=[{id:'u-1',role:'user',text:'统计这份 Excel 里各区域的数据，按周对比，标出超过阈值的区域。',ts:T-41000,clientSubmissionId:'sub-1',userMessageId:'u-1'},
      {id:'a-1',role:'assistant',ts:T-40000,userMessageId:'u-1',stopReason:'error',nativeOutcome:'failed',text:'API Error: 429 {"error":{"message":"请求过于频繁，请稍后重试"}}',toolCalls:[tool('t1','Read',{file_path:'D:/工作/周数据-W49.xlsx'},'completed',T-39000)]}];}
    if(state==='stuck'){turns=[{id:'u-1',role:'user',text:'汇总本周三个项目群的进展消息，整理成周报素材。',ts:T-400000,clientSubmissionId:'sub-1',userMessageId:'u-1'},
      {id:'a-1',role:'assistant',ts:T-395000,userMessageId:'u-1',liveStream:'tool_use',text:'项目 A 已整理完成，正在读取项目 B 的讨论串。',toolCalls:[tool('t1','chat_list',{group:'项目A'},'completed',T-390000),tool('t2','chat_get_thread',{group:'项目B'},'completed',T-300000)]}];
      rt={...rt,state:'running',turnId:'u-1',startedAt:now-400000};}
    const s=sessions.get(sid);
    Object.assign(s,{kind:'codeagent',channelPrimary:'structured',runtimeBackend:'acp',codeagentRunMode:'serve',nativeRuntime:rt,title:sidOf[state],lastOutputAt:state==='stuck'?now-95000:now,currentCardActivity:null,liveToolActivities:[],...(sidOf[state]==='例会纪要整理成汇报 PPT'?{contextPct:18,contextUsed:23000}:{contextPct:null,contextUsed:0})});
    await selectSession(sid);
    applyViewMode('card');
    const ov=document.getElementById('msg-overlay');ov.querySelectorAll('.turn-card').forEach(n=>n.remove());if(window._sessionTurns)window._sessionTurns.clear();
    ov.querySelector(':scope > .msg-overlay-placeholder')?.remove();
    for(const t of turns)window._mountSessionTurnCard(sid,t,{kind:s.kind});
    try{updateFloatingBarState();_updateStreamingIndicator(sid);}catch(e){}
    for(const t of turns)if(t.role==='user')ipcRenderer.emit('channel-submission-settled',{},{sessionId:sid,clientSubmissionId:t.clientSubmissionId,outcome:'delivered',result:{ok:true}});
    ov.scrollTop=(state==='error'||state==='stuck'||state==='empty')?0:1e9;
    document.querySelectorAll('[class*=level-up],[class*=levelup],.hub-toast').forEach(n=>n.remove());
    return sid;
  };
  return Object.keys(ids).length;
})()`;

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-clean-paper-')), dataDir = path.join(root, 'data'), work = path.join(root, 'work');
  for (const p of [dataDir, work]) fs.mkdirSync(p, { recursive: true });
  const result = { passed: false, style: STYLE, repo, sizes: SIZES.map(s => s.join('x')), screenshots: [], checks: [], clicks: {}, fixture: '隔离 Hub（隐藏窗口）+ 真 PowerShell 会话在渲染端标成 CodeAgent 结构化会话；回合与运行状态由夹具注入；不登录、不调模型' };
  const record = () => fs.writeFileSync(path.join(out, `20261211-clean-paper-结果-${STYLE}.json`), JSON.stringify(result, null, 2));
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'clean-paper', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: work, CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'),
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', AI_HUB_CARD_STYLE: STYLE,
      ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub, null, { commandTimeoutMs: 60000 });
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    const until = async (expr, label, ms = 40000) => { for (const end = Date.now() + ms; Date.now() < end;) { try { if (await c.eval(expr)) return; } catch { /* 页面还没好 */ } await _waitMs(200); } throw Error('timeout: ' + label); };
    await until(`document.readyState==='complete' && typeof window._mountSessionTurnCard==='function' && typeof selectSession==='function'`, 'renderer ready');
    await _waitMs(1500);
    await c.eval(SEED);
    if (STYLE === 'clean') {
      await until(`document.documentElement.dataset.cardStyle==='clean'`, '清爽视图生效');
      result.checks.push('AI_HUB_CARD_STYLE=clean：隔离实例按清爽启动（默认值判定走「forced」）');
    }
    const shot = async name => { await _waitMs(700); const s = await c.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(out, `20261211-${STYLE}-${name}.png`); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); result.screenshots.push(path.basename(file)); record(); return file; };
    for (const [w, h] of SIZES) {
      await c.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      await _waitMs(400);
      for (const st of STATES) { await c.eval(`window.__cpState(${JSON.stringify(st)})`); await shot(`${w}x${h}-${st}`); }
    }
    if (STYLE !== 'clean') { result.passed = true; record(); console.log(JSON.stringify({ passed: true, shots: result.screenshots.length })); return; }

    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await c.eval(`window.__cpState('done')`); await _waitMs(500);
    // 三层轻提示：疑似卡住时状态行有「点这里看后台」、更多上亮小点；授权在对话流 / 输入框上方，不是需手动关闭的提示条
    await c.eval(`window.__cpState('stuck')`); await _waitMs(1500);
    const stuck = await c.eval(`({line:document.querySelector('.floating-input-bar.visible .composer-status')?.textContent.replace(/\\s+/g,' ').trim()||'',dot:document.querySelector('.floating-input-bar.visible')?.classList.contains('cp-stuck')})`);
    result.stuck = stuck; record();
    if (!/点这里看后台/.test(stuck.line) || !stuck.dot) throw Error('疑似卡住第 2 层提示缺失：' + JSON.stringify(stuck));
    result.checks.push(`疑似卡住：状态行「${stuck.line}」，「更多」小圆点 ${stuck.dot}`);

    // 返工 r2：授权放进对话流（所属那一轮里的浅橙卡），状态行写「等待确认 · 对话中有 N 项授权待处理」，按钮就是原按钮
    await c.eval(`window.__cpState('auth')`); await _waitMs(1500);
    const auth = await c.eval(`(()=>{const bar=document.querySelector('.floating-input-bar.visible');const card=[...document.querySelectorAll('#msg-overlay > .turn-card.assistant')].pop()?.querySelector('.cp-auth');
      const quiet=bar?.querySelector('.native-quiet-request');
      return {inLastTurn:!!card,title:card?.querySelector('.cp-auth-h')?.textContent.trim()||'',path:card?.querySelector('.cp-auth-p')?.textContent||'',buttons:[...(card?.querySelectorAll('.cp-auth-b')||[])].map(b=>b.textContent),
        quietShown:!!quiet&&quiet.getClientRects().length>0,status:bar?.querySelector('.composer-status')?.innerText.replace(/\s+/g,' ').trim()||''};})()`);
    result.authInFlow = auth; record();
    if (!auth.inLastTurn || !/需要授权 · 写入文件/.test(auth.title) || auth.quietShown || !/等待确认 · 对话中有 1 项授权待处理/.test(auth.status)
      || JSON.stringify(auth.buttons) !== JSON.stringify(['允许一次', '本会话都允许', '拒绝'])) throw Error('授权没有放进对话流：' + JSON.stringify(auth));
    await c.eval(`document.querySelector('#msg-overlay .cp-auth .cp-auth-b.pri').click()`); await _waitMs(600);
    const replied = await c.eval(`(window.__responds||[]).some(r=>r[0]==='codex:native-action'&&r[1].requestId==='ca-1'&&r[1].result?.outcome?.optionId==='once')`);
    if (!replied) throw Error('对话流里的「允许一次」没有走原授权回复');
    result.checks.push(`授权在对话流：「${auth.title}」路径「${auth.path}」按钮 ${auth.buttons.join(' / ')}；输入框上方原一行已收起；状态行「${auth.status}」；点「允许一次」走 codex:native-action 回复 optionId=once`);
    // 返工 r2：顶栏上下文占用条（取输入框上下文环的已用百分比；拿不到数据的会话不显示）
    await c.eval(`window.__cpState('done')`); await _waitMs(1500);
    const ctx = await c.eval(`(()=>{const c=document.getElementById('cp-ctx');const r=c.getBoundingClientRect(),t=document.getElementById('btn-toolbar-style').getBoundingClientRect();return {shown:!c.hidden&&c.getClientRects().length>0,text:c.innerText.replace(/\s+/g,' ').trim(),leftOfToggle:r.right<=t.left}})()`);
    await c.eval(`window.__cpState('error')`); await _waitMs(1200);
    const ctxNoData = await c.eval(`document.getElementById('cp-ctx').hidden`);
    result.contextMeter = { ...ctx, hiddenWithoutData: ctxNoData }; record();
    if (!ctx.shown || !/上下文\s*18%/.test(ctx.text) || !ctx.leftOfToggle || !ctxNoData) throw Error('上下文占用条不对：' + JSON.stringify(result.contextMeter));
    result.checks.push(`上下文占用条：「${ctx.text}」在切换开关左侧；没有上下文数据的会话不显示`);
    // 返工 r2：工具行长提示收成状态行末尾小点，点开看全文与原按钮
    await c.eval(`window.__cpState('done')`); await _waitMs(1200);
    // 草稿没存下的提示按真实模块画出来（renderer/draft-status-note.js，与真实失败时同一路径）
    await c.eval(`(()=>{const bar=document.querySelector('.floating-input-bar.visible');if(bar.querySelector('.native-draft-error:not([hidden])'))return;
      require('../renderer/draft-status-note.js').paintDraftNote({document,inputBox:bar.querySelector('.floating-input-box'),error:{message:'测试：草稿库写入失败'},getText:()=>'测试草稿',copy:()=>{window.__noteCopied=true;}});})()`);
    await _waitMs(1200);
    const note = await c.eval(`(async()=>{const bar=document.querySelector('.floating-input-bar.visible');const raw=bar.querySelector('.native-draft-error');
      const dot=bar.querySelector('.composer-status .cp-note-dot');const rawShown=!!raw&&raw.getClientRects().length>0;
      if(dot)dot.click();await new Promise(r=>setTimeout(r,300));const pop=document.querySelector('#cp-pop.cp-pop-notes');
      const copyBtn=pop?.querySelector('[data-cp-note]');if(copyBtn)copyBtn.click();await new Promise(r=>setTimeout(r,300));
      const out={hasRawNote:!!raw&&!raw.hidden,rawShownInToolbar:rawShown,dot:!!dot,dotTitle:dot?.title||'',popText:pop?.innerText.replace(/\s+/g,' ').trim()||'',copied:!!window.__noteCopied};
      document.body.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));return out;})()`);
    result.notes = note; record();
    if (!note.hasRawNote || note.rawShownInToolbar || !note.dot || !note.popText || !note.copied) throw Error('长提示没有收成小点：' + JSON.stringify(note));
    result.checks.push(`工具行长提示：不占工具栏，收成状态行小点；悬停「${note.dotTitle.slice(0, 30)}…」，点开「${note.popText.slice(0, 40)}…」，弹层里「复制」走原按钮 ${note.copied}`);
    // 返工 r2：会话栏页签行收进「⋯」
    const side = await c.eval(`(async()=>{const seg=document.querySelector('#session-sidebar .sidebar-seg');const segShown=!!seg&&seg.getClientRects().length>0;
      document.getElementById('cp-side-more').click();await new Promise(r=>setTimeout(r,300));
      const items=[...document.querySelectorAll('#cp-pop [data-cp-side]')].map(b=>b.dataset.cpSide+'='+b.innerText.trim());
      const groups=[...document.querySelectorAll('#session-list .sidebar-time-bucket')].map(n=>n.textContent.trim());
      return {segShown,items,groups};})()`);
    await shot('1440x900-x-side');
    await c.eval(`document.body.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}))`);
    result.sidebarMenu = side; record();
    if (side.segShown || !side.items.some(x => x.startsWith('tab:session')) || !side.items.some(x => x.startsWith('tab:assistant')) || !side.items.some(x => x.startsWith('mode:time')) || !side.items.some(x => x.startsWith('mode:folder')) || !side.groups.length)
      throw Error('会话栏页签没收进 ⋯：' + JSON.stringify(side));
    result.checks.push(`会话栏页签行收进「⋯」：${side.items.join('、')}；分组 ${side.groups.join(' / ')}`);

    // 返工 r3（审查 B1）：清爽下切到终端视图、回主页，卡片层不再盖住它们
    await c.eval(`window.__cpState('done')`); await _waitMs(800);
    const b1 = await c.eval(`(async()=>{const ov=document.getElementById('msg-overlay');const out={};
      applyViewMode('pty');await new Promise(r=>setTimeout(r,600));
      out.ptyHidden=ov.classList.contains('hidden');out.ptyDisplay=getComputedStyle(ov).display;
      const term=document.querySelector('#terminal-panel .xterm, #terminal-panel .terminal-host, #terminal-panel [class*=xterm]');
      out.ptyTopElement=(()=>{if(!term)return 'no-term';const r=term.getBoundingClientRect();const e=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return e?(e.closest('#msg-overlay')?'msg-overlay':'terminal'):'none';})();
      applyViewMode('card');await new Promise(r=>setTimeout(r,400));
      if(typeof escapeToHome==='function')escapeToHome();await new Promise(r=>setTimeout(r,800));
      out.homeHidden=ov.classList.contains('hidden');out.homeDisplay=getComputedStyle(ov).display;
      const home=document.getElementById('empty-state');const hr=home&&home.getBoundingClientRect();
      const he=hr&&hr.width?document.elementFromPoint(hr.x+hr.width/2,hr.y+Math.min(200,hr.height/2)):null;
      out.homeTop=he?(he.closest('#msg-overlay')?'msg-overlay':'home'):'none';
      return out;})()`);
    await shot('1440x900-x-home');
    result.b1 = b1; record();
    if (b1.ptyDisplay !== 'none' || b1.homeDisplay !== 'none' || b1.ptyTopElement === 'msg-overlay' || b1.homeTop === 'msg-overlay') throw Error('B1 卡片层仍盖住终端或主页：' + JSON.stringify(b1));
    result.checks.push(`B1 终端视图与主页：卡片层 display=${b1.ptyDisplay}/${b1.homeDisplay}，终端中点下方是「${b1.ptyTopElement}」，主页中点下方是「${b1.homeTop}」`);

    // 返工 r3（审查 B3）：左右分屏后单屏按钮在、能回单屏；输入框与发送键不出右边界
    await c.eval(`window.__cpState('done')`); await _waitMs(800);
    const b3 = await c.eval(`(async()=>{const out={};const two=document.querySelector('.session-layout-button[data-session-layout="two"]');const single=document.querySelector('.session-layout-button[data-session-layout="single"]');
      out.singleVisible=!!single&&single.getClientRects().length>0;
      if(two)two.click();await new Promise(r=>setTimeout(r,1200));
      out.splitOn=document.querySelectorAll('.msg-overlay:not(.hidden), .floating-input-bar.visible').length;
      out.overflow=[...document.querySelectorAll('.floating-input-bar.visible')].map(b=>{const send=b.querySelector('.floating-input-send, .floating-input-stop');const rb=b.getBoundingClientRect();const rs=send&&send.getBoundingClientRect();return rs?Math.round(rs.right-rb.right):null;});
      out.singleVisibleInSplit=!!single&&single.getClientRects().length>0;
      out.tocHiddenInSplit=document.getElementById('cp-toc')?.hidden!==false;
      return out;})()`);
    await shot('1440x900-x-split');
    const back = await c.eval(`(async()=>{const single=document.querySelector('.session-layout-button[data-session-layout="single"]');if(single)single.click();await new Promise(r=>setTimeout(r,1000));
      return document.querySelector('.session-layout-button[data-session-layout="single"]')?.getAttribute('aria-pressed')||document.querySelector('.session-layout-button.active, .session-layout-button[aria-pressed=true]')?.dataset.sessionLayout||'';})()`);
    result.b3 = { ...b3, backToSingle: back }; record();
    if (!b3.singleVisible || !b3.singleVisibleInSplit || !b3.tocHiddenInSplit || b3.overflow.some(x => x == null || x > 0)) throw Error('B3 分屏不对：' + JSON.stringify(result.b3));
    result.checks.push(`B3 左右分屏：单屏按钮分屏前后都在（回单屏点击后状态 ${back}），各输入框发送键离右边界 ${b3.overflow.join(' / ')} px（≤0 即没出界）`);
    await c.eval(`window.__cpState('done')`); await _waitMs(800);

    // 返工 r3（审查 B6）：Ctrl+B 收起会话栏；只看回答收起文件卡；精简首页（新人一道题选「干活」）下 ≡ 入口不少
    const b6 = await c.eval(`(async()=>{const out={};const side=document.getElementById('session-sidebar');
      // 隐藏窗口里不出帧，宽度过渡停在起点：量的时候关掉过渡，只看目标宽度
      side.style.transition='none';
      toggleSidebar();await new Promise(r=>setTimeout(r,600));
      out.collapsedWidth=Math.round(parseFloat(getComputedStyle(side).width));out.collapsedClass=document.getElementById('app-container').classList.contains('sidebar-collapsed');
      toggleSidebar();await new Promise(r=>setTimeout(r,600));
      out.reopenedWidth=Math.round(parseFloat(getComputedStyle(side).width));side.style.transition='';
      document.documentElement.classList.add('hub-answers-only');await new Promise(r=>setTimeout(r,300));
      out.filesShownAnswersOnly=[...document.querySelectorAll('#msg-overlay .turn-files')].filter(n=>n.getClientRects().length).length;
      document.documentElement.classList.remove('hub-answers-only');
      const full=window.__hubCardViewStyle.functionEntries().length;
      document.documentElement.setAttribute('data-hub-layout','agent');
      const agent=window.__hubCardViewStyle.functionEntries().length;
      document.documentElement.removeAttribute('data-hub-layout');
      out.funcFull=full;out.funcAgentLayout=agent;return out;})()`);
    result.b6 = b6; record();
    if (b6.collapsedWidth > 2 || b6.reopenedWidth < 200 || b6.filesShownAnswersOnly || b6.funcAgentLayout < b6.funcFull) throw Error('B6 回归：' + JSON.stringify(b6));
    result.checks.push(`B6 Ctrl+B（同一个 toggleSidebar）：会话栏收起宽 ${b6.collapsedWidth}px、再按展开 ${b6.reopenedWidth}px；只看回答时可见文件卡 ${b6.filesShownAnswersOnly} 张；≡ 入口：完整首页 ${b6.funcFull} 个、精简首页 ${b6.funcAgentLayout} 个`);
    // 经典工具行里看得见的每个控件，清爽下要么常显、要么在「更多」里
    const parity = await c.eval(`(async()=>{const bar=()=>document.querySelector('.floating-input-bar.visible');
      window.__hubCardViewStyle.set('classic');await new Promise(r=>setTimeout(r,500));
      const scan=b=>[...b.querySelectorAll('.composer-tuning-controls > button, .composer-tuning-controls > .composer-chip, .composer-session-actions button, .composer-rail > button')].filter(n=>n.getClientRects().length&&!n.hidden).map(n=>n.className.toString().split(' ').filter(c=>c&&c!=='composer-chip'&&c!=='btn-zoom'&&c!=='composer-chip-icon')[0]).filter(Boolean);
      const classic=[...new Set(scan(bar()))];
      window.__hubCardViewStyle.set('clean');await new Promise(r=>setTimeout(r,800));
      const b=bar();const shownClean=[...new Set(scan(b))];
      const more=window.__hubCardViewStyle.moreEntries().map(e=>{const el=b.querySelector(e.selector);return el?el.className.toString().split(' ').filter(c=>c&&c!=='composer-chip'&&c!=='btn-zoom'&&c!=='composer-chip-icon')[0]:''});
      const missing=classic.filter(c=>!shownClean.includes(c)&&!more.includes(c));
      return {classic,shownClean,more,missing};})()`);
    result.composerParity = parity; record();
    if (parity.missing.length) throw Error('经典工具行控件在清爽下找不到：' + parity.missing.join(','));
    result.checks.push(`工具行对齐：经典可见 ${parity.classic.length} 个控件，清爽常显 ${parity.shownClean.length} 个、「更多」${parity.more.length} 项，缺失 0`);

    // ≡ 全部功能：截图 + 逐项点通
    await c.eval(`window.__cpState('done')`); await _waitMs(400);
    await c.eval(`document.getElementById('cp-menu-btn').click()`); await _waitMs(400);
    await shot('1440x900-x-func');
    const funcIds = await c.eval(`[...document.querySelectorAll('#cp-pop [data-cp-fn]')].map(b=>[b.dataset.cpFn,b.textContent.trim()])`);
    await c.eval(`document.body.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}))`);
    const fingerprint = `(()=>{const vis=n=>!!n&&n.getClientRects().length>0&&getComputedStyle(n).visibility!=='hidden';
      const pops=[...document.querySelectorAll('[role=dialog],[role=menu],.modal,.modal-overlay,[class*=popover],[class*=panel],[class*=page],[class*=drawer],[class*=overlay]')].filter(n=>vis(n)&&n.getBoundingClientRect().width>120&&!n.closest('#msg-overlay')).map(n=>n.id||n.className.toString().split(' ')[0]).slice(0,40).join('|');
      return [document.querySelector('#scene-rail [aria-current=page], #scene-rail .active')?.id||'',document.getElementById('terminal-panel')?.className||'',document.body.className,document.documentElement.dataset.hubView||'',pops,location.hash].join('#');})()`;
    const moreFpSrc = () => `(()=>{const vis=n=>!!n&&n.getClientRects().length>0;return [...document.querySelectorAll('body *')].filter(n=>vis(n)&&/popover|menu|panel|picker|dialog|aside|backstage|terminal|ask|pop/i.test(n.className.toString())&&!n.closest('#msg-overlay')).length+'#'+(document.querySelector('.floating-input-bar.visible .composer-answers-only-btn')?.className||'')+'#'+(typeof currentView==='string'?currentView:'')+'#'+document.querySelectorAll('.floating-input-bar.visible [aria-expanded=true]').length+'#'+document.body.className+'#'+(document.querySelector('.floating-input-bar.visible')?.className||'')+'#'+(document.getElementById('msg-overlay')?.className||'')})()`;
    const reset = async () => {
      await c.eval(`(()=>{document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));document.body.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));document.body.classList.remove('cp-footer-peek');})()`);
      await _waitMs(250);
      // 关掉点出来的弹窗（取消 / 关闭 / ×），再回到演示会话
      await c.eval(`(async()=>{for(let k=0;k<3;k++){const dlg=[...document.querySelectorAll('[role=dialog],.modal,.modal-overlay,[class*=modal],[class*=dialog]')].filter(n=>n.getClientRects().length&&!n.closest('#msg-overlay'));
        for(const d of dlg){const b=[...d.querySelectorAll('button,[role=button]')].find(x=>x.getClientRects().length&&/^(取消|关闭|×|✕|知道了|稍后)$/.test((x.textContent||'').trim()||x.getAttribute('aria-label')||''));if(b)b.click();}
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await new Promise(r=>setTimeout(r,150));}
        await window.__cpState('done');})()`);
      await _waitMs(500);
    };
    const fullFp = () => c.eval(`[${fingerprint},${moreFpSrc()},String(activeSessionId),(document.querySelector('.floating-input-bar.visible .floating-input-box')?.textContent||'')].join('##')`);
    const tryClick = async (openExpr, clickExpr, label) => {
      await reset();
      const before = await fullFp();
      await c.eval(openExpr); await _waitMs(300);
      const ok = await c.eval(clickExpr);
      await _waitMs(900);
      const after = await fullFp();
      const changed = before !== after;
      return { label, clicked: !!ok, changed };
    };
    result.clicks.func = [];
    for (const [id, label] of funcIds) {
      const r = await tryClick(`document.getElementById('cp-menu-btn').click()`, `(()=>{const b=document.querySelector('#cp-pop [data-cp-fn="${id}"]');if(!b)return false;b.click();return true;})()`, label);
      result.clicks.func.push({ id, ...r }); record();
    }
    // 「更多」
    await reset();
    await c.eval(`document.querySelector('.floating-input-bar.visible .cp-more-btn').click()`); await _waitMs(400);
    await shot('1440x900-x-more');
    const moreIds = await c.eval(`[...document.querySelectorAll('#cp-pop [data-cp-more]')].map(b=>[b.dataset.cpMore,b.querySelector('span').textContent.trim()])`);
    const moreFp = moreFpSrc();
    result.clicks.more = [];
    for (const [id, label] of moreIds) {
      await reset();
      await c.eval(`document.querySelector('.floating-input-bar.visible')?.classList.remove('cp-tools-open')`);
      const before = await c.eval(moreFp);
      await c.eval(`document.querySelector('.floating-input-bar.visible .cp-more-btn').click()`); await _waitMs(300);
      const ok = await c.eval(`(()=>{const b=document.querySelector('#cp-pop [data-cp-more="${id}"]');if(!b)return false;b.click();return true;})()`);
      await _waitMs(900);
      const after = await c.eval(moreFp);
      result.clicks.more.push({ id, label, clicked: !!ok, changed: before !== after }); record();
      // 只看回答、收起输入框这类开关：点回来复原
      if (id === 'answers-only' || id === 'collapse') await c.eval(`(()=>{const b=document.querySelector('.floating-input-bar.visible ${id === 'answers-only' ? '.composer-answers-only-btn' : '.composer-expand, .composer-collapse'}');if(b)b.click();})()`);
      if (id === 'backstage') await c.eval(`try{applyViewMode('card')}catch{}`);
    }
    // Ctrl+K
    await reset();
    await c.eval(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true}))`); await _waitMs(400);
    await shot('1440x900-x-palette');
    const pal = await c.eval(`[...document.querySelectorAll('#cp-pal .cp-pal-i')].map((b,i)=>[i,b.previousElementSibling&&b.previousElementSibling.classList.contains('cp-pal-g')?b.previousElementSibling.textContent:'',b.querySelector('.cp-pal-t').textContent])`);
    await c.eval(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true}))`);
    result.paletteItems = pal.map(p => p[2]); record();
    result.clicks.palette = [];
    for (const [i, , label] of pal) {
      if (/^切换到经典视图$/.test(label)) continue; // 单独验
      const r = await tryClick(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true}))`,
        `(()=>{const b=document.querySelectorAll('#cp-pal .cp-pal-i')[${i}];if(!b)return false;b.click();return true;})()`, label);
      // 会话切换：看当前会话变没变
      result.clicks.palette.push(r); record();
      await c.eval(`try{applyViewMode('card')}catch{}`);
    }
    // 切换开关：清爽 → 经典 → 清爽，即时生效、记下选择
    await reset();
    const sw = await c.eval(`(async()=>{const pick=s=>document.querySelector('#cp-view-toggle [data-card-style-pick="'+s+'"]').click();pick('classic');await new Promise(r=>setTimeout(r,400));
      const a=[document.documentElement.dataset.cardStyle||'classic',getComputedStyle(document.getElementById('scene-rail')).display,JSON.parse(localStorage.getItem('hub.cardViewStyle.v1')).style];
      pick('clean');await new Promise(r=>setTimeout(r,400));
      const b=[document.documentElement.dataset.cardStyle,getComputedStyle(document.getElementById('scene-rail')).display,JSON.parse(localStorage.getItem('hub.cardViewStyle.v1')).style];return {toClassic:a,toClean:b};})()`);
    result.toggle = sw; record();
    const residue = await c.eval(`(async()=>{window.__hubCardViewStyle.set('classic');await new Promise(r=>setTimeout(r,500));
      const left=window.__hubCardViewStyle.residue();
      window.__hubCardViewStyle.set('clean');await new Promise(r=>setTimeout(r,500));return left;})()`);
    result.classicResidue = residue; record();
    if (residue.length) throw Error('B2 切回经典后有清爽残留：' + residue.join(','));
    result.checks.push('B2 切回经典：清爽注入的节点、类、属性 0 残留（只留标题栏开关）');
    if (sw.toClassic[0] !== 'classic' || sw.toClassic[1] === 'none' || sw.toClassic[2] !== 'classic' || sw.toClean[0] !== 'clean' || sw.toClean[1] !== 'none' || sw.toClean[2] !== 'clean') throw Error('切换开关不对：' + JSON.stringify(sw));
    result.checks.push('切换开关：清爽→经典→清爽即时生效（功能竖栏随之出现/收起），选择写进本机记录');
    const bad = [...result.clicks.func, ...result.clicks.more, ...result.clicks.palette].filter(r => !r.clicked);
    result.notClicked = bad; record();
    if (bad.length) throw Error('有入口点不到：' + JSON.stringify(bad));
    result.passed = true; record();
    console.log(JSON.stringify({ passed: true, shots: result.screenshots.length, func: result.clicks.func.length, more: result.clicks.more.length, palette: result.clicks.palette.length,
      unchanged: [...result.clicks.func, ...result.clicks.more, ...result.clicks.palette].filter(r => !r.changed).map(r => r.label || r.id) }, null, 1));
  } catch (error) {
    result.error = String(error && error.stack || error); record();
    try { if (c) { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, `20261211-${STYLE}-失败现场.png`), Buffer.from(s.data, 'base64')); } } catch { /* 截不到 */ }
    console.error(result.error);
    process.exitCode = 1;
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* 已退出 */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 句柄未释放，留给系统临时目录清理 */ }
  }
})();
