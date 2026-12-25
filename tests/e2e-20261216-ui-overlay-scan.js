'use strict';
// 界面浮层与文字重叠全量扫描（2026-12-16）：隔离 Hub（隐藏窗口、独立数据目录、不碰生产 Hub、外网全拦），
// 逐页打开主要页面，逐个触发浮层（点「⋯」、下拉、展开、悬停提示），每一步跑 tests/helpers/ui-overlay-checks.js 的四类检查：
// 文字重叠、浮层透字、超出窗口、截断无省略号。有问题的状态截一张带编号红框的图。
//   node tests/e2e-20261216-ui-overlay-scan.js <输出目录> [--sizes 1440x900,1280x720] [--themes light,dark] [--styles clean,classic]
//        [--pages card,home,...] [--smoke] [--max-triggers 12] [--repo <被测仓库>]
// --smoke：发版冒烟用，只跑最常用几页（主页、会话卡片含「工具 N 条」浮层、设置）、1440×900 浅色 + 深色，目标 2 分钟内；有 P1 退出码 1。
// 产出：<输出目录>/20261216-ui-overlay-清单.json（全部问题，含位置、截图名、严重程度）与 -清单.md，及截图。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { CHECKS_SOURCE, MARK_SOURCE } = require('./helpers/ui-overlay-checks');

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const SMOKE = args.includes('--smoke');
const repo = path.resolve(opt('--repo', path.resolve(__dirname, '..')));
const out = path.resolve(args[0] && !args[0].startsWith('--') ? args[0] : (process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), 'hub-ui-overlay-scan')));
const STYLES = opt('--styles', opt('--style', 'clean,classic')).split(',');
const STYLE = STYLES[0];
const SIZES = opt('--sizes', SMOKE ? '1440x900' : '1440x900,1280x720').split(',').map(s => s.split('x').map(Number));
const THEMES = opt('--themes', 'light,dark').split(',');
const MAX_TRIGGERS = Number(opt('--max-triggers', SMOKE ? 4 : 14)); // 冒烟 4 个：实测 6 个时 133 秒，超出 2 分钟预算
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

// ---------- 夹具：会话与回合（渲染端执行） ----------
const SEED = String.raw`(async()=>{
  if(window.__uiSeed)return window.__uiSeed;
  const ids={};
  for(const t of ['设定助理称呼','各区域数据周对比','本周进展周报素材']){const r=await ipcRenderer.invoke('create-session',{kind:'powershell',opts:{title:t}});ids[t]=r?.id||r?.session?.id||r?.sessionId;}
  const orig=ipcRenderer.invoke.bind(ipcRenderer);
  ipcRenderer.invoke=async(ch,a)=>{if(ch==='claude-native:respond'||ch==='codex:native-action')return {ok:true};return orig(ch,a);};
  window.__uiSeed=ids;return ids;
})()`;
// 截图那一轮：「工具 3 条 · 1 项失败」，其中一项是写记忆失败。
const CARD = String.raw`(async()=>{
  // 先回主页：用户只能从侧栏点开会话，独立页面（Token 页等）开着时侧栏被盖住，不存在「页面开着又点开会话」这条路
  escapeToHome();await new Promise(r=>setTimeout(r,200));
  const ids=window.__uiSeed, sid=ids['设定助理称呼'], T=Date.now()-60000, now=Date.now();
  const tool=(id,name,input,status,at,result,isError)=>({id,name,input,status,startedAt:at,completedAt:at+900,result,isError});
  const q={id:'u-1',role:'user',text:'你是一个自称“小肥鱼”的小助理。',ts:T-5000,clientSubmissionId:'sub-1',userMessageId:'u-1'};
  const a={id:'a-1',role:'assistant',ts:T,userMessageId:'u-1',stopReason:'completed',durationMs:12000,thinking:'Save the nickname to memory.',usage:{input_tokens:3200,output_tokens:420},
    text:'📌 **收到，我是小肥鱼，你的小助理。**\n\n这条设定我已经记到长期记忆里了，以后每个会话都会沿用。有活儿直接说，代码、文件、命令都能上手。\n\n**白话解读：** 就是先自我介绍一句，顺手把「小肥鱼」这个称呼存进了记忆，下次不用你再提。\n\n第二段正文用来检查浮层下面的文字：浮层打开时这里不应该有两层字叠在一起。',
    toolCalls:[tool('t1','Read',{file_path:'D:/work/.claude/CLAUDE.md'},'completed',T+1000,'# 我的约定\n- 中文回复'),
      tool('t2','Edit',{file_path:'D:/work/.claude/memory/MEMORY.md'},'failed',T+3000,'<tool_use_error>File has not been read yet. Read it first before writing to it.</tool_use_error>',true),
      tool('t3','Write',{file_path:'D:/work/.claude/memory/nickname.md',content:'小肥鱼'},'completed',T+6000,'File created successfully')]};
  const s=sessions.get(sid);
  Object.assign(s,{kind:'codeagent',channelPrimary:'structured',runtimeBackend:'acp',codeagentRunMode:'serve',nativeRuntime:{state:'idle',connection:'connected',epoch:3,revision:now,requests:[]},title:'设定助理称呼',lastOutputAt:now,currentCardActivity:null,liveToolActivities:[]});
  await selectSession(sid);
  applyViewMode('card');
  const ov=document.getElementById('msg-overlay');ov.querySelectorAll('.turn-card').forEach(n=>n.remove());if(window._sessionTurns)window._sessionTurns.clear();
  ov.querySelector(':scope > .msg-overlay-placeholder')?.remove();
  for(const t of [q,a])window._mountSessionTurnCard(sid,t,{kind:s.kind});
  try{updateFloatingBarState();}catch(e){}
  ipcRenderer.emit('channel-submission-settled',{},{sessionId:sid,clientSubmissionId:'sub-1',outcome:'delivered',result:{ok:true}});
  ov.scrollTop=0;
  return sid;
})()`;

// 长内容回合（分诊 #2645「内容超过对话框」、#2636「问题目录挡住输出」）：5 个问题让问题目录出现，回答里有长路径、长代码行、宽表格、长链接。
const CARD_LONG = String.raw`(async()=>{
  const ids=window.__uiSeed, sid=ids['各区域数据周对比'], T=Date.now()-600000, now=Date.now();
  const long='D:/工作/2026年项目汇报/各区域周数据/第49周/原始导出/区域对比_含阈值标注_最终版_确认后请勿改动_v12_2026-12-16.xlsx';
  const fence=String.fromCharCode(96).repeat(3);
  const turns=[];
  const qs=['统计这份 Excel 里各区域的数据，按周对比','把超过阈值的区域单独列出来','给每个区域写一句结论','生成一个能直接贴进周报的表格','顺便检查一下命令行脚本为什么报错'];
  qs.forEach((q,i)=>{
    turns.push({id:'u-'+i,role:'user',text:q,ts:T+i*60000,clientSubmissionId:'sub-'+i,userMessageId:'u-'+i});
    turns.push({id:'a-'+i,role:'assistant',ts:T+i*60000+5000,userMessageId:'u-'+i,stopReason:'completed',durationMs:20000,usage:{input_tokens:2000,output_tokens:300},
      text:'**第 '+(i+1)+' 步完成。**\n\n文件：'+long+'\n\n| 区域 | 第 46 周 | 第 47 周 | 第 48 周 | 第 49 周 | 环比 | 阈值 | 是否超标 | 负责人 | 备注说明 |\n|---|---|---|---|---|---|---|---|---|---|\n| 华东区域（含上海、杭州、南京三地合并口径） | 1,204 | 1,318 | 1,290 | 1,412 | +9.5% | 1,350 | 是 | 王工 | 第 49 周新增两个站点，口径已统一 |\n| 华南 | 998 | 1,020 | 1,011 | 1,005 | -0.6% | 1,100 | 否 | 李工 | 无 |\n\n'+fence+'\npython scripts/compare_regions.py --input "'+long+'" --threshold 1350 --output D:/工作/2026年项目汇报/输出/region_compare_week49_final.csv --verbose\n'+fence+'\n\n参考链接：https://example.com/very/long/path/that/keeps/going/without/any/break/points/region-compare-week-49-final-report-download?id=1234567890abcdef',
      toolCalls:[{id:'t'+i,name:'Bash',input:{command:'python scripts/compare_regions.py --input "'+long+'"'},status:i===4?'failed':'completed',startedAt:T+i*60000+1000,completedAt:T+i*60000+3000,result:i===4?'Traceback (most recent call last):\n  File "compare_regions.py", line 12\nKeyError: 第49周\nExit code 1':'ok',isError:i===4}]});
  });
  const s=sessions.get(sid);
  Object.assign(s,{kind:'codeagent',channelPrimary:'structured',runtimeBackend:'acp',codeagentRunMode:'serve',nativeRuntime:{state:'idle',connection:'connected',epoch:3,revision:now,requests:[]},title:'各区域数据周对比',lastOutputAt:now,currentCardActivity:null,liveToolActivities:[]});
  await selectSession(sid);
  applyViewMode('card');
  const ov=document.getElementById('msg-overlay');ov.querySelectorAll('.turn-card').forEach(n=>n.remove());if(window._sessionTurns)window._sessionTurns.clear();
  ov.querySelector(':scope > .msg-overlay-placeholder')?.remove();
  for(const t of turns)window._mountSessionTurnCard(sid,t,{kind:s.kind});
  try{updateFloatingBarState();}catch(e){}
  for(const t of turns)if(t.role==='user')ipcRenderer.emit('channel-submission-settled',{},{sessionId:sid,clientSubmissionId:t.clientSubmissionId,outcome:'delivered',result:{ok:true}});
  await new Promise(r=>setTimeout(r,400));
  ov.scrollTop=ov.scrollHeight*0.45;
  return sid;
})()`;
// 输入框粘贴长文（分诊 #2667）：输入框长高后不应压住状态行或盖住对话
const COMPOSER_LONG = `(async()=>{
  await ${CARD};
  const box=document.querySelector('.floating-input-bar.visible textarea, .floating-input-bar.visible [contenteditable=true], .floating-input-bar.visible .floating-input-box');
  if(!box)return 'no-box';
  const text=Array.from({length:14},(_,i)=>'第 '+(i+1)+' 行：粘贴进来的会议纪要原文，用来检查输入框长高以后会不会压住状态行或上面的对话。').join('\\n');
  box.focus();
  if(box.tagName==='TEXTAREA'){box.value=text;box.dispatchEvent(new Event('input',{bubbles:true}));}
  else{box.textContent=text;box.dispatchEvent(new InputEvent('input',{bubbles:true}));}
  await new Promise(r=>setTimeout(r,400));
  return box.tagName;
})()`;
const HOME = `(async()=>{escapeToHome();await new Promise(r=>setTimeout(r,500));return 'home';})()`;
const GROUP = `(async()=>{
  escapeToHome();
  if(!window.__uiMeeting){
    try{const m=await ipcRenderer.invoke('create-meeting',{title:'项目周会群聊',slots:[]});window.__uiMeeting=m&&(m.id||(m.meeting&&m.meeting.id)||m.meetingId)||null;}catch(e){window.__uiMeetingErr=String(e.message||e);}
    await new Promise(r=>setTimeout(r,800));
  }
  const id=window.__uiMeeting||Object.keys(meetings||{})[0];
  if(!id)throw Error('没有群聊：'+(window.__uiMeetingErr||''));
  await selectMeeting(id);
  await new Promise(r=>setTimeout(r,600));
  return id;
})()`;
const page = (expr, settle = 600) => `(async()=>{escapeToHome();await new Promise(r=>setTimeout(r,200));const r=await (async()=>{${expr}})();await new Promise(r=>setTimeout(r,${settle}));return r===undefined?'ok':r;})()`;

// ---------- 页面清单 ----------
// open：渲染端表达式，打开页面（可返回 Promise）；triggers：额外的浮层触发器选择器（点开）；hovers：悬停触发器选择器（等 hub-tip 浮出）。
// smoke：发版冒烟只跑带 smoke 的页面。
const TOOLBAR_TRIGGERS = ['#btn-toolbar-more', '#btn-toolbar-style', '#btn-backstage-menu', '#btn-options', '#btn-theme', '#rail-me', '#cp-menu-btn', '#cp-alert', '#btn-new-more', '#cp-side-more', '.rail-usage-button'];
const PAGES = [
  { id: 'home', name: '主页', smoke: true, open: HOME, triggers: TOOLBAR_TRIGGERS, hovers: ['#btn-home', '#rail-cats [data-key="office"]', '#btn-new', '#btn-toolbar-style'] },
  { id: 'card', name: '会话卡片', smoke: true, open: CARD,
    must: [{ sel: '#msg-overlay .turn-card.assistant .chat-process > summary', open: `!!document.querySelector('#msg-overlay .turn-card.assistant .chat-process[open]')` }],
    triggers: ['#msg-overlay .turn-card.assistant .chat-process > summary', '#msg-overlay .turn-foot-tools', '#msg-overlay .chat-progress-timeline', '.floating-input-bar.visible .cp-more-btn', '.floating-input-bar.visible .composer-tools-button', '.floating-input-bar.visible .composer-scene-button'],
    hovers: ['#msg-overlay .turn-card.assistant [class*=copy]', '.floating-input-bar.visible .floating-input-send'] },
  { id: 'card-long', name: '会话卡片（长内容 + 问题目录）', open: CARD_LONG,
    triggers: ['#msg-overlay .turn-card.assistant:last-of-type .chat-process > summary'], hovers: ['.card-question-nav', '.card-question-nav-item'] },
  { id: 'composer', name: '输入框粘贴长文', open: COMPOSER_LONG, triggers: [] },
  { id: 'immersive', name: '会话全屏', open: `(async()=>{await ${CARD};document.getElementById('btn-session-immersive')?.click();await new Promise(r=>setTimeout(r,500));return 'ok';})()`, close: `document.body.classList.contains('session-immersive-active')&&document.getElementById('btn-session-immersive')?.click()`, triggers: ['#msg-overlay .turn-card.assistant .chat-process > summary'] },
  { id: 'split', name: '左右分屏 + 工具浮层', styles: ['clean'], open: `(async()=>{await ${CARD};document.querySelector('.session-layout-button[data-session-layout="two"]')?.click();await new Promise(r=>setTimeout(r,1200));return 'ok';})()`,
    close: `document.querySelector('.session-layout-button[data-session-layout="single"]')?.click()`,
    must: [{ sel: '#msg-overlay .turn-card.assistant .chat-process > summary', open: `!!document.querySelector('#msg-overlay .turn-card.assistant .chat-process[open]')` }], triggers: [] },
  // 「工具 N 条」贴着会话区底部：浮层应向上展开或限高，不被会话区切掉
  { id: 'card-bottom', name: '工具浮层靠会话区底部', styles: ['clean'], open: `(async()=>{await ${CARD_LONG};const ov=document.getElementById('msg-overlay');const heads=[...ov.querySelectorAll('.turn-card.assistant .chat-process > summary')];const t=heads[2];if(!t)return 'no';const o=ov.getBoundingClientRect();ov.scrollTop+=t.getBoundingClientRect().top-(o.bottom-70);await new Promise(r=>setTimeout(r,300));t.closest('.turn-card').dataset.uiscanBottom='1';return 'ok';})()`,
    must: [{ sel: '#msg-overlay .turn-card[data-uiscan-bottom] .chat-process > summary', open: `!!document.querySelector('#msg-overlay .turn-card[data-uiscan-bottom] .chat-process[open]')` }], triggers: [] },
  { id: 'group', name: '群聊', open: GROUP, triggers: [] },
  { id: 'launch', name: '启动中心', open: page(`launchCenter.open('session');`), triggers: ['#new-session-menu [aria-haspopup]', '#new-session-menu .launch-select'] },
  { id: 'settings', name: '设置', smoke: true, open: page(`openConfigModal();`), triggers: [] },
  { id: 'filelib', name: '文件库', open: page(`window.__fileLibrary&&window.__fileLibrary.open();`), triggers: [] },
  { id: 'ppt', name: 'PPT', open: page(`if(typeof companyPptPage!=='undefined'&&companyPptPage)companyPptPage.open();else document.getElementById('btn-company-ppt')?.click();`), triggers: [] },
  { id: 'forum', name: '帖子', open: page(`document.getElementById('btn-company-forum')?.click();`), triggers: [] },
  { id: 'community', name: '社区', open: page(`document.getElementById('btn-community')?.click();`), triggers: [] },
  { id: 'accounts', name: '账号', open: page(`document.getElementById('btn-rail-accounts')?.click();`), triggers: [], homeKey: '#codeagent-accounts-page' },
  { id: 'ctxmenu', name: '会话右键菜单', open: page(`await ${CARD};const row=document.querySelector('#session-list .session-item');if(row){const r=row.getBoundingClientRect();row.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:r.left+40,clientY:r.top+10}));}`, 500), triggers: [], noClose: true },
];

// 通用触发器：页面上看得见的「⋯ / 更多 / 下拉 / 菜单」按钮
const GENERIC_TRIGGERS = String.raw`(()=>{
  const vis=e=>{const r=e.getBoundingClientRect();if(r.width<4||r.height<4||r.bottom<0||r.top>innerHeight||r.right<0||r.left>innerWidth)return false;const s=getComputedStyle(e);return s.visibility!=='hidden'&&s.display!=='none'&&+s.opacity>0.05&&!e.closest('[hidden]')&&!e.closest('[data-uiscan-mark]');};
  const txt=e=>(e.textContent||'').replace(/\s+/g,'').trim();
  const out=[];
  for(const e of document.querySelectorAll('button,[role=button],summary,[aria-haspopup],.cp-menu-btn,.cp-more-btn,[data-menu]')){
    if(!vis(e)||e.disabled)continue;
    const t=txt(e), lbl=((e.getAttribute('title')||'')+' '+(e.getAttribute('aria-label')||'')).trim();
    const menuLike=e.hasAttribute('aria-haspopup')||e.hasAttribute('data-menu')||/^(⋯|…|···|\.\.\.|▾|⌄|▼|˅|更多|≡)$/.test(t)||/更多|菜单|选项|下拉|More|menu/i.test(lbl)||/(more|menu|dropdown|caret)/i.test(e.id+' '+(typeof e.className==='string'?e.className:''));
    if(!menuLike)continue;
    if(/删除|关闭会话|退出|Delete|Remove|清空/.test(t+lbl))continue;
    if(!e.id&&!e.dataset.uiscanId)e.dataset.uiscanId='t'+Math.random().toString(36).slice(2,8);
    out.push({sel:e.id?'#'+CSS.escape(e.id):'[data-uiscan-id="'+e.dataset.uiscanId+'"]',label:(t||lbl).slice(0,20)});
  }
  return out;
})()`;

const THEME_SET = theme => String.raw`(async()=>{
  const id=${JSON.stringify(theme === 'dark' ? 'dark' : 'codex')};
  try{themeController.applyTheme(id);}catch(e){document.documentElement.dataset.theme=id;}
  await new Promise(r=>setTimeout(r,200));
  return document.documentElement.dataset.theme;
})()`;

module.exports = { SEED, CARD };
if (require.main === module) (async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ui-overlay-')), dataDir = path.join(root, 'data'), work = path.join(root, 'work');
  for (const p of [dataDir, work]) fs.mkdirSync(p, { recursive: true });
  const t0 = Date.now();
  const result = { startedAt: new Date().toISOString(), repo, styles: STYLES, smoke: SMOKE, sizes: SIZES.map(s => s.join('x')), themes: THEMES, pages: [], issues: [], errors: [] };
  const record = () => {
    fs.writeFileSync(path.join(out, `20261216-ui-overlay-清单-${STYLES.join('+')}.json`), JSON.stringify(result, null, 2));
  };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'ui-overlay', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: work, CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'),
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    result.hubPid = hub.pid || (hub.child && hub.child.pid);
    c = await connectFirstPage(hub, null, { commandTimeoutMs: 60000 });
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    const until = async (expr, label, ms = 40000) => { for (const end = Date.now() + ms; Date.now() < end;) { try { if (await c.eval(expr)) return; } catch { /* 页面还没好 */ } await _waitMs(200); } throw Error('timeout: ' + label); };
    await until(`document.readyState==='complete' && typeof window._mountSessionTurnCard==='function' && typeof selectSession==='function'`, 'renderer ready');
    await _waitMs(1500);
    await c.eval(SEED);
    const evalSafe = async (expr, label, again = true) => { try { return await c.eval(expr); } catch (e) { if (again && /Promise was collected/.test(String(e.message || e))) return evalSafe(expr, label, false); // CDP 偶发回收等待中的 Promise（扫描 1/2 次复现），重跑一次
      result.errors.push(`${label}: ${String(e.message || e).slice(0, 300)}`); return undefined; } };
    const esc = async () => {
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    };
    const closeAll = async () => {
      await esc();
      await evalSafe(`document.body.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));document.body.dispatchEvent(new MouseEvent('click',{bubbles:true}))`, 'close');
      await _waitMs(150);
      // 兜底清理放在真实 Esc / 点外面之后（收不起的情况由 must 触发器单独判）
      await evalSafe(`document.querySelectorAll('#msg-overlay details[open].chat-process').forEach(d=>d.open=false)`, 'cleanup');
    };
    const clickAt = async (sel) => {
      // 等目标位置稳定（切主题、重画卡片时会挪动），连续两次量到同一位置再点，最多等 3 秒
      await evalSafe(`(async()=>{let last='';for(let i=0;i<12;i++){const e=document.querySelector(${JSON.stringify(sel)});if(!e)return;const r=e.getBoundingClientRect();const k=[r.left,r.top,r.width].map(Math.round).join(',');if(k===last)return;last=k;await new Promise(r=>setTimeout(r,250));}})()`, 'stable');
      const box = await evalSafe(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();if(r.width<2||r.height<2)return {hidden:true};const x=r.left+r.width/2,y=r.top+r.height/2;const hit=document.elementFromPoint(x,y);const d=n=>n?(n.tagName+(n.id?'#'+n.id:'')+'.'+[...n.classList].slice(0,3).join('.')):null;return {x,y,hits:!!hit&&(hit===e||e.contains(hit)||hit.contains(e)),by:d(hit),byParent:hit&&d(hit.closest('[id],[class*=modal],[class*=toast],[class*=overlay]'))};})()`, 'box');
      if (!box || box.hidden || !box.hits) return box;
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
      await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      return box;
    };
    const failMust = (ctx, msg) => { result.issues.push({ type: 'must', severity: 'P1', where: ctx.page, text: msg, rect: { x: 0, y: 0, w: 0, h: 0 }, detail: {}, page: ctx.page, pageName: ctx.pageName, state: ctx.state, size: ctx.size, theme: ctx.theme }); record(); };
    const seen = new Map();
    const SIG = `JSON.stringify([document.body.className,...['#empty-state','#msg-overlay','#meeting-room-panel','#new-session-menu','#config-modal','#filelib-page','#company-ppt-page','#company-forum-page','#community-page','#account-page','#codeagent-accounts-page'].map(q=>{const e=document.querySelector(q);return !!e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';})])`;
    let shotNo = 0;
    // 等进行中的过渡 / 动画结束（最多 800ms），免得把淡入到一半的提示卡当成透字
    const settle = () => evalSafe(`Promise.race([Promise.all(document.getAnimations().filter(a=>a.playState==='running'&&a.effect&&isFinite(a.effect.getComputedTiming().endTime)).map(a=>a.finished.catch(()=>{}))),new Promise(r=>setTimeout(r,800))]).then(()=>1)`, 'settle');
    const check = async (ctx) => {
      await settle();
      const res = await evalSafe(`(${CHECKS_SOURCE})({})`, `check ${ctx.page}/${ctx.state}`);
      if (!res) return;
      const fresh = [];
      for (const it of res.issues) {
        const key = [ctx.page, it.type, it.where, ctx.size, ctx.theme].join('|');
        if (seen.has(key)) continue;
        seen.set(key, true);
        fresh.push({ ...it, page: ctx.page, pageName: ctx.pageName, state: ctx.state, size: ctx.size, theme: ctx.theme });
      }
      if (!fresh.length) return;
      await evalSafe(`(${MARK_SOURCE})(${JSON.stringify(fresh)})`, 'mark');
      await _waitMs(120);
      const s = await c.send('Page.captureScreenshot', { format: 'png' });
      const file = `20261216-ui-overlay-${STYLES.join('+')}-${String(++shotNo).padStart(3, '0')}-${ctx.page}-${ctx.size}-${ctx.theme}.png`.replace(/[\/:*?"<>|]/g, '-');
      fs.writeFileSync(path.join(out, file), Buffer.from(s.data, 'base64'));
      await evalSafe(`document.querySelectorAll('[data-uiscan-mark]').forEach(n=>n.remove())`, 'unmark');
      fresh.forEach((it, i) => { it.shot = file; it.mark = i + 1; result.issues.push(it); });
      record();
    };
    // 自检：在页面上造出四类问题，检查器必须全部抓到，否则说明检查器失灵，整次扫描判失败（防「0 条」是漏报）
    const selftest = await evalSafe(`(async()=>{
      escapeToHome(); await new Promise(r=>setTimeout(r,300));
      const host=document.createElement('div');host.id='uiscan-selftest';
      host.innerHTML='<p style="position:fixed;left:300px;top:300px;margin:0;font-size:16px;z-index:9000">自检正文：浮层下面的文字</p>'
        +'<div class="uiscan-pop" style="position:fixed;left:290px;top:290px;width:260px;height:60px;z-index:9001;background:rgba(255,255,255,.35)">自检浮层：半透明底</div>'
        +'<div class="uiscan-menu" style="position:fixed;left:'+(innerWidth-80)+'px;top:500px;width:200px;z-index:9002;background:#fff">自检浮层：超出窗口右边</div>'
        +'<div style="position:fixed;left:300px;top:600px;width:80px;overflow:hidden;white-space:nowrap;z-index:9003;background:#fff">自检截断：这一行很长但是没有省略号</div>'
        +'<span style="position:fixed;left:700px;top:300px;z-index:9004">自检重叠甲甲甲甲</span><span style="position:fixed;left:705px;top:302px;z-index:9005">自检重叠乙乙乙乙</span>'
        +'<div style="position:fixed;left:300px;top:660px;width:500px;height:120px;overflow:auto;z-index:9006;background:#fff"><div style="position:relative;height:100px">'
        +'<div class="uiscan-pop" style="position:absolute;left:0;top:0;width:620px;z-index:9007;background:#fff">自检浮层：比所在会话区宽被容器裁掉</div>'
        +'<div style="position:absolute;left:0;top:40px;width:90px;overflow:hidden;white-space:nowrap">自检内层截断：外层能滚内层不能滚</div></div></div>';
      document.body.appendChild(host); await new Promise(r=>setTimeout(r,200));
      const res=(${CHECKS_SOURCE})({}); host.remove();
      const mine=res.issues.filter(i=>/自检/.test(i.text+JSON.stringify(i.detail)));
      const types=new Set(mine.map(i=>i.type));
      const cutPop=mine.some(i=>i.detail&&i.detail.kind==='overlay-cut-by-container'), innerClip=mine.some(i=>i.type==='clipped'&&/内层截断/.test(i.text));
      return {types:[...types],cutPop,innerClip,ok:['overlap','see-through','offscreen','clipped'].every(t=>types.has(t))&&cutPop&&innerClip};
    })()`, 'selftest');
    result.selftest = selftest; record();
    if (!selftest || !selftest.ok) throw Error('检查器自检没通过（四类问题没全抓到）：' + JSON.stringify(selftest));
    const pages = PAGES.filter(p => (!SMOKE || p.smoke) && (!opt('--pages') || opt('--pages').split(',').includes(p.id)));
    for (const style of STYLES) {
    await evalSafe(`window.__hubCardViewStyle&&window.__hubCardViewStyle.set(${JSON.stringify(style)})`, 'style');
    await _waitMs(400);
    for (const [w, h] of SIZES) {
      await c.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      // 冒烟控制在 2 分钟内：经典视图只扫浅色（深浅主题共用浮层样式；工具浮层的深色底由清爽视图那一轮覆盖）
      for (const theme of (SMOKE && style !== 'clean' && !opt('--themes')) ? THEMES.slice(0, 1) : THEMES) {
        const applied = await evalSafe(THEME_SET(theme), 'theme');
        await _waitMs(300);
        for (const p of pages) {
          if (p.styles && !p.styles.includes(style)) continue; // 只对某种视图有意义的场景（清爽的浮层位置）
          const ctx = { page: p.id, pageName: p.name, size: `${w}x${h}`, theme: `${theme}/${style}`, state: '打开' };
          const pr = { id: p.id, size: ctx.size, theme: ctx.theme, appliedTheme: applied, appliedStyle: await evalSafe(`document.documentElement.dataset.cardStyle||'classic'`, 'st'), triggers: [] };
          result.pages.push(pr);
          await closeAll();
          const nErr = result.errors.length;
          const opened = await evalSafe(p.open, `open ${p.id}`);
          pr.opened = opened !== undefined && result.errors.length === nErr;
          if (!pr.opened) failMust(ctx, '页面没打开：' + (result.errors[result.errors.length - 1] || '').slice(0, 160));
          await _waitMs(700);
          await check(ctx);
          const sig0 = await evalSafe(SIG, 'sig');
          // 必过触发器：必须看得见、点得到、点开后真的展开；真实 Esc 与点外面都要能收起
          for (const m of p.must || []) {
            const mctx = { ...ctx, state: `必过「${m.sel}」` };
            const b = await clickAt(m.sel);
            if (!b || b.hidden || !b.hits) { failMust(mctx, `触发器${!b ? '找不到' : b.hidden ? '看不见' : '被挡住点不到 ' + JSON.stringify(b)}`); continue; }
            await _waitMs(400);
            if (!(await evalSafe(m.open, 'must-open'))) {
              const diag = await evalSafe(`(()=>{const d=[...document.querySelectorAll('#msg-overlay .turn-card.assistant details.chat-process')];const e=document.elementFromPoint(${b.x},${b.y});return {n:d.length,open:d.map(x=>x.open),hit:e?(e.tagName+'.'+[...e.classList].join('.')):null,theme:document.documentElement.dataset.theme,box:${JSON.stringify(b)}};})()`, 'diag');
              failMust(mctx, '点了没展开 ' + JSON.stringify(diag)); continue;
            }
            await check({ ...mctx, state: `点开「${m.sel}」` });
            // 经典视图：行内展开，再点标题收起；清爽视图：浮层，Esc、点外面都要能收起（两种视图的预期不同，审查 r2）
            if (style !== 'clean') {
              const b2 = await clickAt(m.sel); await _waitMs(300);
              if (!b2 || !b2.hits) failMust(mctx, '第二次点标题点不到');
              else if (await evalSafe(m.open, 'must-close')) failMust(mctx, '再点标题收不起');
              await closeAll(); continue;
            }
            await esc(); await _waitMs(250);
            if (await evalSafe(m.open, 'must-esc')) failMust(mctx, '按 Esc 收不起');
            await evalSafe(`document.querySelectorAll('#msg-overlay details[open].chat-process').forEach(d=>d.open=false)`, 'cleanup');
            const b3 = await clickAt(m.sel); await _waitMs(300);
            if (!b3 || !b3.hits || !(await evalSafe(m.open, 'must-reopen'))) { failMust(mctx, '第二次点开没展开'); await closeAll(); continue; }
            await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: w - 60, y: Math.round(h * 0.5), button: 'left', clickCount: 1 });
            await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: w - 60, y: Math.round(h * 0.5), button: 'left', clickCount: 1 });
            await _waitMs(250);
            if (await evalSafe(m.open, 'must-out')) failMust(mctx, '点外面收不起');
            // 指令面板开着时 Esc 先关面板，工具浮层不抢（审查 r2 P1）
            const b4 = await clickAt(m.sel); await _waitMs(300);
            if (!b4 || !b4.hits || !(await evalSafe(m.open, 'must-reopen2'))) { failMust(mctx, '第三次点开没展开'); await closeAll(); continue; }
            await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75, modifiers: 2 });
            await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75, modifiers: 2 });
            await _waitMs(400);
            const palVisible = `(()=>{const e=document.querySelector('#cp-pal');return !!e&&e.getClientRects().length>0;})()`;
            if (!(await evalSafe(palVisible, 'palopen0'))) { failMust(mctx, 'Ctrl+K 没打开指令面板'); await closeAll(); continue; }
            await esc(); await _waitMs(250);
            if (await evalSafe(palVisible, 'palopen')) failMust(mctx, '指令面板开着时 Esc 被工具浮层抢走，面板关不掉');
            await closeAll();
          }
          const listed = [];
          for (const sel of p.triggers || []) listed.push({ sel, label: sel });
          const generic = (await evalSafe(GENERIC_TRIGGERS, 'generic')) || [];
          for (const g of generic) if (!listed.some(x => x.sel === g.sel)) listed.push(g);
          for (const tr of listed.slice(0, MAX_TRIGGERS)) {
            const box = await clickAt(tr.sel);
            if (!box || box.hidden || !box.hits) { pr.triggers.push({ ...tr, found: false, why: !box ? 'none' : box.hidden ? 'hidden' : 'covered' }); continue; }
            await _waitMs(400);
            pr.triggers.push({ ...tr, found: true });
            await check({ ...ctx, state: `点开「${tr.label}」` });
            await closeAll();
            // 点了以后跳走了才重新打开本页
            if (await evalSafe(SIG, 'sig') !== sig0) { await evalSafe(p.open, `reopen ${p.id}`); await _waitMs(300); }
          }
          // 独立页面开着时按 Ctrl+Alt+Home 回主页：页面必须收起，不能盖在主页上（12-16：Token 页原来不收，后面的会话卡片被它挡住）
          if (p.homeKey) {
            await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Home', code: 'Home', windowsVirtualKeyCode: 36, modifiers: 3 });
            await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Home', code: 'Home', windowsVirtualKeyCode: 36, modifiers: 3 });
            await _waitMs(500);
            if (await evalSafe(`(()=>{const e=document.querySelector(${JSON.stringify(p.homeKey)});return !!e&&!e.hidden&&e.getClientRects().length>0;})()`, 'homekey')) failMust({ ...ctx, state: 'Ctrl+Alt+Home 回主页' }, `按 Ctrl+Alt+Home 回主页后「${p.name}」页还盖在上面`);
            await evalSafe(p.open, `reopen ${p.id}`); await _waitMs(300);
          }
          for (const sel of p.hovers || []) {
            const box = await evalSafe(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`, 'hbox');
            if (!box) continue;
            await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
            await _waitMs(900);
            await check({ ...ctx, state: `悬停「${sel}」` });
            await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: h - 2 });
          }
          if (p.close) await evalSafe(p.close, `close ${p.id}`);
          await closeAll();
          record();
        }
      }
    }
    }
    result.seconds = Math.round((Date.now() - t0) / 1000);
    result.p1 = result.issues.filter(i => i.severity === 'P1').length;
    record();
    const md = ['# 界面浮层与文字重叠扫描清单', '', `- 被测：${repo}（视图 ${STYLES.join('、')}）；尺寸 ${result.sizes.join('、')}；主题 ${THEMES.join('、')}；用时 ${result.seconds} 秒`,
      `- 问题 ${result.issues.length} 条，其中 P1 ${result.p1} 条`, '', '| # | 严重 | 类型 | 页面 | 状态 | 尺寸/主题 | 位置 | 内容 | 截图(编号) |', '|---|---|---|---|---|---|---|---|---|',
      ...result.issues.map((it, i) => `| ${i + 1} | ${it.severity} | ${it.type} | ${it.pageName} | ${it.state} | ${it.size} ${it.theme} | \`${it.where}\` | ${String(it.text).replace(/\|/g, '/')} | ${it.shot} (${it.mark}) |`)];
    fs.writeFileSync(path.join(out, `20261216-ui-overlay-清单-${STYLES.join('+')}.md`), md.join('\n'));
    console.log(JSON.stringify({ issues: result.issues.length, p1: result.p1, seconds: result.seconds, errors: result.errors.length, out }));
    // 冒烟：有 P1、页面没打开、必过触发器失败、执行报错，都不过
    process.exitCode = SMOKE && (result.p1 || result.errors.length) ? 1 : 0;
  } catch (e) {
    result.errors.push(String(e.stack || e)); record();
    console.error(e); process.exitCode = 2;
  } finally {
    try { if (c) c.close(); } catch { /* ignore */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
})();
