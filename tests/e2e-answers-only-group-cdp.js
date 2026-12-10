'use strict';
// 「只看回答」覆盖群聊卡片（2026-12-09）。真实隔离 Hub（隔离数据目录 + 空 HOME + 隐藏窗口）+ 群聊渲染调试入口，不调用模型。
//   node tests/e2e-answers-only-group-cdp.js [输出目录]
// ① 群聊输入框工具条有「只看回答」，和单会话那颗同一个开关；
// ② 正常模式：思考、进展、工具都在；📌 回答与已结束回合的最后一句话按回答显示；
// ③ 只看回答：我的提问、正式回答、📌 回答、最后一句话、正在发言的卡都在；思考、普通进展、工具、交付清单、程序提示、纯进展卡都藏；
// ④ 再点恢复；单会话那颗按钮同步显示按下/松开。
for (const k of ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_HUB_PORT', 'CLAUDE_HUB_TOKEN', 'CLAUDE_HUB_SESSION_ID']) delete process.env[k];
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const pause = ms => new Promise(r => setTimeout(r, ms)), j = JSON.stringify;

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-answers-only-group-'));
  const home = path.join(root, 'home');
  for (const dir of [home, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    CLAUDE_HUB_E2E: '1', USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const out = path.resolve(process.argv[2] || 'artifacts/answers-only-group/' + Date.now()); fs.mkdirSync(out, { recursive: true });
  const port = await new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  let hub, c; const evidence = { out, checks: [], passed: false };
  const until = async (expr, label, ms = 45000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await c.eval(expr)) return; } catch {} await pause(150); } throw Error('timeout: ' + label); };
  const center = async selector => c.eval(`(()=>{const e=document.querySelector(${j(selector)});if(!e)throw Error('missing '+${j(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  const click = async selector => { await center(selector); await pause(300); const p = await center(selector); await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p }); for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...p }); await pause(300); };
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(s.data, 'base64')); };
  const state = () => c.eval(`(()=>{
    const box=document.querySelector('.mr-gc-messages');const vis=e=>!!e&&e.getClientRects().length>0&&getComputedStyle(e).display!=='none';
    const card=id=>box&&box.querySelector('.mr-gc-msg[data-gc-msg-id="'+id+'"]');
    const shownText=id=>{const e=card(id);return vis(e)?e.innerText:''};
    const a1=shownText('a1-m1'),a2=shownText('a1-m2'),pend=shownText('pending-g-codex');
    return {
      rootOn:document.documentElement.classList.contains('hub-answers-only'),
      groupBtn:(b=>b?{text:b.textContent,pressed:b.getAttribute('aria-pressed'),afterTools:!!b.previousElementSibling?.matches('[data-group-menu="tools"]')&&vis(b),look:(cs=>cs.backgroundColor+'|'+cs.color+'|'+cs.borderColor)(getComputedStyle(b))}:null)(document.querySelector('.mr-composer-answers-only')),
      mainBtnPressed:window.__answersOnlyView?.button?.getAttribute('aria-pressed'),
      question:vis(card('u1')),dispatch:vis(card('u1-dispatch')),sysnote:vis(box&&box.querySelector('.mr-gc-sysnote')),
      a1Final:/最终结论：方案 B 更稳/.test(a1),a1Pin:/📌 中途汇报：第一关已过/.test(a1),a1PinThird:/第三行细节/.test(a1),
      a1Thought:/Thinking about the plan/.test(a1),a1Spoken:/普通进展：正在读文件/.test(a1),
      a1Tools:vis(card('a1-m1')?.querySelector('.conversation-header-activity')),a1Delivery:vis(card('a1-m1')?.querySelector('.turn-delivery-summary')),
      a2Last:/没有标成结果的最后一句回答/.test(a2),a2Early:/早先的普通进展/.test(a2),
      progressCard:vis(card('p1-m1')),pinProgressCard:vis(card('p2-m2')),
      pendingCard:vis(card('pending-g-codex')),pendingThought:/Pending thinking/.test(pend),pendingPin:/📌 正在发言中的回答/.test(pend),
      // 复审一轮的出错样例
      deliveryGoal:vis(card('u-delivery-0')),serialGoal:vis(card('u-serial-0')),orchRelay:vis(card('u-orch')),
      suppRunning:vis(card('supp-running')),suppRunningAnswer:!!card('supp-running')?.querySelector('.is-answer'),
      progWithDisp:vis(card('prog-with-disp')),progWithDispAnswer:!!card('prog-with-disp')?.querySelector('.is-answer'),
      interrupted:vis(card('err-comm')),interruptedAnswer:!!card('err-comm')?.querySelector('.is-answer'),
      pinNoDisp:vis(card('prog-pin-nodisp')),actOnly:vis(card('act-only-msg')),
      groupBtnBg:(b=>b?getComputedStyle(b).backgroundColor:'')(document.querySelector('.mr-composer-answers-only')),awaitingFinal:vis(card('awaiting-final')),
      wsTrail:/空白尾行前的真回答/.test(shownText('ws-trail')),noupTrail:/标记尾行前的真回答/.test(shownText('noupdate-trail')),compactTrail:/续接标记前的真回答/.test(shownText('compact-trail')),
    }})()`);
  // 窄窗口：群聊输入框底栏不压到发送按钮（与按钮不显示时的基线比较）。
  const layout = () => c.eval(`(()=>{const rail=document.getElementById('mr-input-tuning');const send=document.getElementById('mr-send-btn')||document.querySelector('#meeting-room-panel .mr-input-send, #meeting-room-panel [class*="send"]');
    const btn=document.querySelector('.mr-composer-answers-only');if(!rail||!btn)return null;
    const kids=[...rail.children].filter(e=>e.getClientRects().length);const right=Math.max(...kids.map(e=>e.getBoundingClientRect().right));
    const b=btn.getBoundingClientRect();return {railRight:right,btnRight:b.right,btnWidth:b.width,sendLeft:send?send.getBoundingClientRect().left:null,railClientRight:rail.getBoundingClientRect().right}})()`);
  try {
    hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port, windowMode: 'hidden', label: 'answers-only-group', extraEnv: env });
    c = await connectFirstPage(hub, t => t.type === 'page' && /renderer[\\/]index\.html/.test(t.url || ''));
    await c.send('Runtime.enable'); await c.send('Page.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const READY = '(window.__hubMeetingRoomReady?.() || (window.__hubEnsureMeetingRoom?.().catch(()=>{}), false)) && window.MeetingRoom.debugRenderGroupChatState && typeof meetings!=="undefined" && typeof sessions!=="undefined" && window.__hubE2E && typeof window.__hubE2E.selectMeeting==="function"';
    await until(READY, 'renderer');
    await pause(3000); await until(READY, "renderer settled");
    const ok = await c.eval(`(async()=>{
      const now=Date.now();const sids=['g-claude','g-gemini','g-codex'];
      [['claude','Claude 成员'],['gemini','Gemini 成员'],['codex','Codex 成员']].forEach(([kind,title],i)=>sessions.set(sids[i],{id:sids[i],kind,title,status:'active',createdAt:now,lastMessageTime:now}));
      const meeting={id:'e2e-answers-only-group',title:'只看回答群聊验收',scene:'general',groupChat:true,groupMode:'fanout',answerSource:'transcript',
        subSessions:sids,slotSpecs:[{kind:'claude',memberId:'m1'},{kind:'gemini',memberId:'m2'},{kind:'codex',memberId:'m3'}],participants:[0,1,2],focusedSub:sids[0],createdAt:now,updatedAt:now,lastMessageTime:now};
      meetings[meeting.id]=meeting;await window.__hubE2E.selectMeeting(meeting.id);await new Promise(r=>setTimeout(r,800));
      const t=k=>now-60000+k*1000;
      const state={currentMode:'group',currentTurn:1,messages:[
        {id:'u1',turnNum:1,role:'user',speaker:'你',content:'两个方案哪个更稳？',createdAt:t(0)},
        {id:'p1-m1',turnNum:1,role:'assistant',sid:sids[0],speaker:'Claude 成员',content:'正在对比两个方案的风险',status:'progress_update',phase:'commentary',createdAt:t(1)},
        {id:'p2-m2',turnNum:1,role:'assistant',sid:sids[1],speaker:'Gemini 成员',content:'📌 先说结论：倾向方案 B',status:'progress_update',phase:'commentary',createdAt:t(2),
          displayMessages:[{id:'p2x',phase:'commentary',text:'📌 先说结论：倾向方案 B',ts:t(2)}]},
        {id:'a1-m1',turnNum:1,role:'assistant',sid:sids[0],speaker:'Claude 成员',content:'最终结论：方案 B 更稳',status:'completed',createdAt:t(3),displayMessages:[
          {id:'x1',phase:'commentary',fromThinking:true,text:'Thinking about the plan',ts:t(3)},
          {id:'x2',phase:'commentary',text:'📌 中途汇报：第一关已过\\n第二行\\n第三行细节',ts:t(4)},
          {id:'x3',phase:'commentary',text:'普通进展：正在读文件',ts:t(5)},
          {id:'x4',phase:'activity',text:'',toolCalls:[{id:'tc1',name:'Read',input:{file_path:'a.js'},status:'completed'}],ts:t(6)},
          {id:'x5',phase:'final_answer',text:'最终结论：方案 B 更稳',ts:t(7)}]},
        {id:'a1-m2',turnNum:1,role:'assistant',sid:sids[1],speaker:'Gemini 成员',content:'没有标成结果的最后一句回答',status:'completed',createdAt:t(8),displayMessages:[
          {id:'y1',phase:'commentary',text:'早先的普通进展',ts:t(8)},
          {id:'y2',phase:'commentary',fromThinking:true,text:'gemini thinking',ts:t(9)},
          {id:'y3',phase:'commentary',text:'没有标成结果的最后一句回答',ts:t(10)}]},
        {id:'s1',systemNote:true,noteKind:'info',content:'Hub 已自动补按回车',createdAt:t(11)},
        {id:'u-delivery-0',turnNum:2,role:'user',speaker:'你',content:'做一个登录页',dispatch:{kind:'delivery',stepIndex:0,attempt:1,goal:'做一个登录页',stageName:'开题'},createdAt:t(14)},
        {id:'u-serial-0',turnNum:3,role:'user',speaker:'你',content:'按顺序评审这份方案',dispatch:{kind:'serial',stepIndex:0,attempt:1,toLabels:['Claude 成员']},createdAt:t(15)},
        {id:'u-orch',turnNum:4,role:'user',speaker:'负责人',content:'请 Codex 成员核对数据',dispatch:{kind:'orchestration',stepIndex:0,attempt:1,toLabels:['Codex 成员']},createdAt:t(16)},
        {id:'supp-running',turnNum:4,role:'assistant',sid:sids[1],speaker:'Gemini 成员',content:'',supplementReply:true,status:'running',createdAt:t(17),
          displayMessages:[{id:'sr1',phase:'commentary',text:'补充回复进行中的普通进展',ts:t(17)}]},
        {id:'prog-with-disp',turnNum:4,role:'assistant',sid:sids[0],speaker:'Claude 成员',content:'带过程的纯进展',status:'progress_update',createdAt:t(18),
          displayMessages:[{id:'pw1',phase:'commentary',text:'带过程的纯进展',ts:t(18)}]},
        {id:'err-comm',turnNum:4,role:'assistant',sid:sids[2],speaker:'Codex 成员',content:'中断前的半截进展',status:'interrupted',createdAt:t(19),
          displayMessages:[{id:'ec1',phase:'commentary',text:'中断前的半截进展',ts:t(19)}]},
        {id:'prog-pin-nodisp',turnNum:4,role:'assistant',sid:sids[1],speaker:'Gemini 成员',content:'📌 阶段结论：建议走方案 B',status:'progress_update',phase:'commentary',createdAt:t(20)},
        {id:'act-only-msg',turnNum:4,role:'assistant',sid:sids[0],speaker:'Claude 成员',content:'',status:'completed',createdAt:t(21),
          displayMessages:[{id:'ao1',phase:'activity',text:'',toolCalls:[{id:'tc2',name:'Bash',input:{command:'ls'},status:'completed'}],ts:t(21)}]},
        {id:'awaiting-final',turnNum:4,role:'assistant',sid:sids[0],speaker:'Claude 成员',content:'',status:'awaiting_final_text',createdAt:t(26),
          displayMessages:[{id:'af1',phase:'commentary',text:'正在等最终文本的进展',ts:t(26)}]},
        {id:'ws-trail',turnNum:4,role:'assistant',sid:sids[1],speaker:'Gemini 成员',content:'空白尾行前的真回答',status:'completed',createdAt:t(22),
          displayMessages:[{id:'wt1',phase:'commentary',text:'空白尾行前的真回答',ts:t(22)},{id:'wt2',phase:'commentary',text:'   \\n  ',ts:t(23)}]},
        {id:'noupdate-trail',turnNum:4,role:'assistant',sid:sids[2],speaker:'Codex 成员',content:'标记尾行前的真回答',status:'completed',createdAt:t(24),
          displayMessages:[{id:'nt1',phase:'commentary',text:'标记尾行前的真回答',ts:t(24)},{id:'nt2',phase:'commentary',text:'[[hub:no-update]]',ts:t(25)}]},
        {id:'compact-trail',turnNum:4,role:'assistant',sid:sids[1],speaker:'Gemini 成员',content:'续接标记前的真回答',status:'completed',createdAt:t(27),
          displayMessages:[{id:'ct1',phase:'commentary',text:'续接标记前的真回答',ts:t(27)},{id:'ct2',phase:'commentary',text:'[[hub:compact-continue]]',ts:t(28)}]},
      ],turns:[{n:1,mode:'group',userInput:'两个方案哪个更稳？',by:{},byStatus:{},timestamp:t(0)}],
      _partialBy:{[sids[2]]:{text:'📌 正在发言中的回答',status:'streaming',displayMessages:[
        {id:'z1',phase:'commentary',fromThinking:true,text:'Pending thinking',ts:t(12)},
        {id:'z2',phase:'commentary',text:'📌 正在发言中的回答',ts:t(13)}]}}};
      const r=window.MeetingRoom.debugRenderGroupChatState(meeting.id,state);return !!(r&&r.ok);})()`);
    check(ok, '群聊隔离样例渲染成功');
    await until('!!document.querySelector(".mr-composer-answers-only")', 'group answers-only button', 15000);
    let s = await state();
    check(s.groupBtn && s.groupBtn.text === '只看回答' && s.groupBtn.pressed === 'false' && s.groupBtn.afterTools, '群聊输入框「工具」右边紧挨着「只看回答」，默认未按下', s);
    check(s.a1Thought && s.a1Spoken && s.a1Tools && s.a1Final && s.a1Pin, '正常模式：思考、进展、工具、回答都在', s);
    check(s.progressCard && s.sysnote, '正常模式：纯进展卡与程序提示都在', s);
    const normalLook = s.groupBtn.look;
    await shot('01-group-normal');

    await click('.mr-composer-answers-only');
    s = await state();
    check(s.rootOn && s.groupBtn.pressed === 'true' && s.mainBtnPressed === 'true', '点群聊「只看回答」：进入只看回答，单会话那颗也同步按下', s);
    check(s.groupBtn.look !== normalLook, '群聊「只看回答」按下后有高亮（底色或文字色变化）', { normalLook, pressedLook: s.groupBtn.look });
    check(s.question, '只看回答：我的提问还在', s);
    check(s.a1Final && s.a1Pin && s.a1PinThird, '只看回答：正式回答与多行 📌 回答完整在', s);
    check(!s.a1Thought && !s.a1Spoken && !s.a1Tools && !s.a1Delivery, '只看回答：思考、普通进展、工具、交付清单都藏起', s);
    check(s.a2Last && !s.a2Early, '只看回答：没标结果的已结束回合，最后一句话作为回答留着，早先进展藏起', s);
    check(!s.progressCard && s.pinProgressCard, '只看回答：纯进展卡藏起，带 📌 的进展卡留着', s);
    check(!s.sysnote, '只看回答：程序提示细线藏起', s);
    check(s.pendingCard && s.pendingPin && !s.pendingThought, '只看回答：正在发言的卡在，📌 在、思考藏', s);
    check(s.deliveryGoal && s.serialGoal && !s.orchRelay, '只看回答：交付/串行工作流的目标卡留着，负责人派活中转卡藏起', s);
    check(s.suppRunning && !s.suppRunningAnswer, '只看回答：运行中的补充回复卡在，但进展不被当回答', s);
    check(!s.progWithDisp && !s.progWithDispAnswer, '只看回答：带过程的纯进展卡藏起、不被当回答', s);
    check(!s.interrupted && !s.interruptedAnswer, '只看回答：中断卡的半截进展不被当回答', s);
    check(s.pinNoDisp, '只看回答：没有过程记录的 📌 进展卡留着', s);
    check(!s.actOnly, '只看回答：只做了工具的卡整张藏起，不留空白框', s);
    check(s.groupBtnBg && !/rgba\(0, 0, 0, 0\)|transparent/.test(s.groupBtnBg), '只看回答：按钮按下后有高亮底色（不是透明）', s);
    check(s.awaitingFinal, '只看回答：等待最终文本的卡不当空卡藏掉', s);
    check(s.wsTrail && s.noupTrail && s.compactTrail, '只看回答：末尾空白、无新进展或压缩续接标记都不抢走真回答', s);
    await shot('02-group-answers-only');
    // 窄窗口：先看按钮不显示时的基线，再看显示时，加了按钮不能让底栏多压到发送按钮上。
    evidence.layout = {};
    for (const width of [1100, 900, 760]) {
      await c.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await pause(800);
      await c.eval(`document.querySelector('.mr-composer-answers-only').style.display='none'`); await pause(400);
      const base = await layout();
      await c.eval(`document.querySelector('.mr-composer-answers-only').style.display=''`); await pause(400);
      const withBtn = await layout();
      const baseFits = base && base.sendLeft != null && base.railRight <= base.sendLeft;
      evidence.layout[width] = { base, withBtn, baseFits };
      if (width <= 1000) check(withBtn && withBtn.btnWidth <= 34, `${width} 宽：按钮收成一个字（宽度 ≤34px）`, { base, withBtn });
      if (baseFits) check(withBtn.railRight <= withBtn.sendLeft, `${width} 宽：原本放得下的底栏，加按钮后仍不压到发送按钮`, { base, withBtn });
      else check(withBtn && withBtn.railRight - base.railRight <= (width <= 1000 ? 40 : 80), `${width} 宽：原本就挤的底栏，加按钮只多占一个按钮宽`, { base, withBtn });
      await shot(`02b-group-${width}`);
      if (width === 760) {
        // 很窄时外面那颗收起，「工具」菜单里那颗同一个开关可用。
        const before = await c.eval(`document.documentElement.classList.contains('hub-answers-only')`);
        await click('[data-group-menu="tools"]');
        await click('.mr-composer-answers-only-menu');
        const after = await c.eval(`({on:document.documentElement.classList.contains('hub-answers-only'),outer:getComputedStyle(document.querySelector('.mr-composer-answers-only')).display})`);
        check(after.outer === 'none' && after.on === !before, '760 宽：外面按钮收起，「工具」菜单里的「只看回答」同样能切换', { before, after });
        await shot('02c-group-760-menu');
        await click('.mr-composer-answers-only-menu');
        await c.eval(`document.querySelector('#mr-composer-menu-tools header button')?.click()`);
      }
    }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await pause(800);

    await click('.mr-composer-answers-only');
    s = await state();
    check(!s.rootOn && s.a1Thought && s.a1Spoken && s.progressCard && s.groupBtn.pressed === 'false' && s.mainBtnPressed === 'false', '再点恢复完整显示，两颗按钮同步松开', s);
    await shot('03-group-restored');
    evidence.passed = true;
  } catch (error) { evidence.error = error.stack; process.exitCode = 1; }
  finally {
    if (c) { try { await shot('last'); } catch (_) {} await c.close(); }
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(out, 'evidence.json'), j(evidence, null, 2));
    console.log(j({ out, passed: evidence.passed, checks: evidence.checks, error: evidence.error }, null, 2));
  }
  function check(okv, label, detail) { assert.ok(okv, label + (detail ? ' ' + j(detail) : '')); evidence.checks.push(label); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
