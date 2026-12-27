'use strict';
// #3169 三种情形真实界面：答复＋工具＋短句、阶段汇报、正常单条；各走终端记录和卡片会话两种来源。隔离 Hub，不启动 CLI、不联网。
// 用法：VIEW=classic|clean HUB_E2E_TAG=名 [EXPECT=old] [HUB_ENTRY=旧代码目录] node 本文件 [截图目录]
const fs = require('fs'), os = require('os'), net = require('net'), path = require('path'), crypto = require('crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { projectSlugOf } = require('../core/codeagent-transcript-dirs');
const { patrolResumeText } = require('../core/auto-resume/decide');
const { noticeText } = require('../core/orchestration/prompt');
const inPage = name => `require(${JSON.stringify('./' + name)})`; // 在页面里执行，相对 renderer 目录
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const VIEW = process.env.VIEW || 'classic', tag = process.env.HUB_E2E_TAG || 'after';
const outDir = path.resolve(process.argv[2] || 'artifacts/20261225-short-tail');

const ANSWER = '**只有华东项目延期，其余两个项目按期。**\n\n' + '延期的是华东项目，原因是两个新接入模块的接口还没定稿，预计下周三补齐，其余两个项目按期。'.repeat(5) + '\n\n- 华东：接口下周三定稿\n- 华南、华北：按期';
const TAIL = '待办已全部更新完成。', FIRST = '先看三个项目的进度。', LATE = '后台任务已全部完成，无需再处理。';
const T = (name, id) => ({ tool: name, id });
// 每一轮：u 提问；其余是同一轮里 AI 的先后内容；n 是 Hub 自动提醒（续跑）。
const CASES = {
  concise: [['u', '三个项目哪个延期了？'], ['s', '只有华东项目延期，其余两个项目按期。接口日期调整，预计下周三补齐。'], ['u', patrolResumeText('后台任务已完成')], ['s', '任务 #5 保持未完成。']],
  update: [['u', '三个项目哪个延期了？'], ['s', '只有华东项目延期，其余两个项目按期。接口日期调整，预计下周三补齐。'], ['t', 'TaskUpdate'], ['s', '任务 #5 保持未完成。']],
  mixed: [['u', '三个项目哪个延期了？'], ['s', ANSWER], ['t', 'TaskUpdate'], ['s', '我再同步一下待办。'], ['t', 'TaskUpdate'], ['s', '任务 #5 保持未完成。']],
  notices: [['u', '三个项目哪个延期了？'], ['s', ANSWER], ['u', patrolResumeText('后台任务已完成')], ['s', '我再同步一下待办。'], ['u', patrolResumeText('后台任务已完成')], ['s', '任务 #5 保持未完成。']],
  tail: [['u', '三个项目哪个延期了？'], ['s', FIRST], ['t', 'Read'], ['s', ANSWER], ['t', 'TodoWrite'], ['s', TAIL]],
  stage: [['u', '三个项目哪个延期了？'], ['s', ANSWER], ['u', patrolResumeText('后台任务已完成')], ['s', LATE]],
  resume: [['u', '三个项目哪个延期了？'], ['t', 'Bash'], ['s', '已派到后台，跑完告诉你。'], ['back'], ['s', ANSWER], ['t', 'TodoWrite'], ['s', TAIL]],
  single: [['u', '三个项目哪个延期了？'], ['s', ANSWER]],
  reading_single: [['u', '三个项目哪个延期了？'], ['think', '对照三个项目的交付日期。'], ['s', ANSWER]],
};
function transcript(sid, cwd, rows) {
  const base = new Date('2026-12-24T02:12:00Z').getTime(); let n = 0;
  return rows.flatMap(([k, v], i) => {
    const row = (type, content, stop) => { n += 1; const uuid = crypto.randomUUID(); return j({ type, uuid, timestamp: new Date(base + n * 60000).toISOString(), sessionId: sid, cwd, message: { role: type, ...(type === 'assistant' ? { id: 'msg_' + uuid, model: 'GLM-5.2-WX', stop_reason: stop } : {}), content } }); };
    if (k === 'u') return [row('user', v)];
    if (k === 'think') return [row('assistant', [{ type: 'thinking', thinking: v }], null)];
    if (k === 'back') return [j({ ...JSON.parse(row('user', '<task-notification>\n<task-id>b1</task-id><status>completed</status>\n</task-notification>')), origin: { kind: 'task-notification' } })];
    if (k === 's') return [row('assistant', [{ type: 'text', text: v }], (rows[i + 1] || [])[0] === 't' ? 'tool_use' : 'end_turn')];
    const id = 'call_' + i;
    return [row('assistant', [{ type: 'tool_use', id, name: v, input: v === 'Read' ? { file_path: 'a.md' } : { todos: [] } }], 'tool_use'), row('user', [{ type: 'tool_result', tool_use_id: id, content: '好' }])];
  }).join('\n') + '\n';
}
// 卡片会话（serve）的数据：用被测目录里真正的 AcpSession.readTranscript 生成，不手写形状。
const ENTRY = path.resolve(process.env.HUB_ENTRY || path.join(__dirname, '..'));
function serveTurns(id, rows) {
  const { AcpSession } = require(path.join(ENTRY, 'core/acp-session'));
  const base = new Date('2026-12-24T02:12:00Z').getTime(), turns = []; let t = null, n = 0;
  for (const [k, v] of rows) {
    n += 1; const at = base + n * 60000;
    if (k === 'u') { t = { id: 'T' + n, status: 'completed', hubStartedAt: at, items: [{ id: 'u' + n, type: 'userMessage', text: v, content: [{ type: 'text', text: v }], hubStartedAt: at }] }; turns.push(t); }
    else t.items.push(k === 's' ? { id: 'a' + n, type: 'agentMessage', text: v, hubStartedAt: at } : { id: 'k' + n, type: 'acpTool', status: 'completed', tool: v, title: v, hubStartedAt: at });
    t.hubCompletedAt = at + 1000;
  }
  const s = Object.create(AcpSession.prototype);
  Object.assign(s, { options: { id, kind: 'codeagent' }, threadId: 't', trimmedTurns: 0, runtime: {}, completed: new Map(), items: new Map(), history: new Map(turns.map(x => [x.id, x])) });
  return s.readTranscript({});
}
const SESSIONS = {};
for (const k of Object.keys(CASES)) { SESSIONS[k] = ['终端-' + k, CASES[k]]; if (k !== 'resume' && k !== 'reading_single') SESSIONS['serve_' + k] = ['卡片-' + k, CASES[k]]; }

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-brief-fold-'));
  const data = path.join(root, 'data'), home = path.join(root, 'home'), cwd = path.join(root, 'work'), caDir = path.join(root, 'codeagent');
  for (const d of [data, home, cwd, caDir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  const now = Date.now(), ids = {};
  const rows = Object.entries(SESSIONS).map(([key, [title, turns]], i) => {
    const sid = crypto.randomUUID(), file = path.join(caDir, 'projects', projectSlugOf(cwd), sid + '.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, transcript(sid, cwd, turns));
    ids[key] = `ws-${key}-${now}`;
    return { hubId: ids[key], title, kind: 'codeagent', cwd, ccSessionId: sid, transcriptPath: file, codeagentConfigDir: caDir, lastMessageTime: now - i * 1000, updatedAt: now - i * 1000, savedAt: now, schemaVersion: 1 };
  });
  fs.writeFileSync(path.join(data, 'state.json'), j({ version: 1, cleanShutdown: true, meetings: [], immersiveByMeeting: {}, sessions: rows }));
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    AI_HUB_CODEAGENT_COMMAND: path.join(root, 'no-codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: caDir,
    [pathKey]: [path.dirname(process.execPath), path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: path.join(root, 'claude'), ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
    CLAUDE_PROXY: 'http://127.0.0.1:9', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const failures = [], errors = [], report = {};
  let hub = null, c = null;
  const check = (name, ok, detail) => { report[name] = { ok: !!ok, detail }; if (!ok) failures.push(name); console.log((ok ? 'PASS ' : 'FAIL ') + name + ' ' + String(j(detail)).slice(0, 500)); };
  const until = async (expr, what, ms = 45000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { try { last = await c.eval(expr); if (last) return last; } catch (e) { last = e.message; } await sleep(120); } throw Error('timeout ' + what + ' ' + String(last).slice(0, 200)); };
  const shot = async (name, bottom = false) => { if (bottom) await c.eval(`(()=>{const o=document.getElementById('msg-overlay');o.scrollTop=o.scrollHeight;return true})()`); await sleep(250); fs.writeFileSync(path.join(outDir, `20261225-${tag}-${VIEW}-${name}.png`), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); };
  const O = `document.getElementById('msg-overlay')`;
  const click = async sel => {
    const p = await c.eval(`(()=>{const e=[...document.querySelectorAll(${j(sel)})].find(x=>x.getClientRects().length);if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+Math.min(30,r.width/2),y:r.y+Math.min(12,r.height/2)};})()`);
    if (!p) throw Error('点不到 ' + sel);
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
    await sleep(200);
  };
  const open = async key => {
    const id = ids[key];
    await c.eval(`selectSession(${j(id)})`);
    await until(`activeSessionId===${j(id)}`, 'active');
    if (await c.eval(`currentView!=='card'`)) await c.eval(`applyViewMode('card')`);
    // 等的是这个会话自己的卡片：机器忙时上一个会话的卡片会多留一会儿。
    await until(`[...${O}.querySelectorAll(':scope > .turn-card.assistant')].some(k=>k.dataset.sessionId===${j(id)})&&![...${O}.querySelectorAll(':scope > .turn-card')].some(k=>k.dataset.sessionId&&k.dataset.sessionId!==${j(id)})`, 'cards ' + key);
    await sleep(900);
  };
  const last = `[...${O}.querySelectorAll(':scope > .turn-card.assistant')].at(-1)`;
  const fold = () => c.eval(`(()=>{const k=${last},d=k.querySelector('details.brief-detail'),s=d?.querySelector('summary');return{folded:!!d,open:!!d?.open,label:s?.querySelector('.brief-toggle')?.innerText.trim()||'',always:s?.querySelector('.brief-always')?.getClientRects().length?s.querySelector('.brief-always').textContent:'',
    height:k.offsetHeight,frames:k.querySelectorAll('.conversation-long-frame').length,byHeight:k.querySelectorAll('.body-fold-toggle').length,text:k.querySelector('.turn-body').innerText}})()`);
  const stage = () => c.eval(`(()=>{const o=${O},b=[...o.querySelectorAll('.stage-rollup')];const cards=[...o.querySelectorAll(':scope > .turn-card')];return{boxes:b.length,text:b[0]?.innerText||'',rolled:cards.filter(x=>x.classList.contains('stage-rolled')).length,
    shown:cards.filter(x=>x.getClientRects().length).map(x=>(x.classList.contains('assistant')?'A':x.dataset.noticeKind||'U')).join(''),height:cards.reduce((n,x)=>n+x.offsetHeight,0),
    nav:document.querySelectorAll('.card-question-nav .card-question-nav-item, #card-question-nav [data-question-index]').length,sub:o.dataset.cpSub||''}})()`);
  const search = async text => {
    await c.eval(`(()=>{for(const t of ['keydown'])document.dispatchEvent(new KeyboardEvent(t,{key:'f',code:'KeyF',ctrlKey:true,bubbles:true}));return true})()`);
    await until(`!!document.getElementById('terminal-search-input')?.getClientRects().length`, 'search bar', 5000);
    await c.eval(`(()=>{const i=document.getElementById('terminal-search-input');i.focus();i.select();return true})()`);
    await c.send('Input.insertText', { text });
    await sleep(900);
    const r = await c.eval(`(()=>{const o=${O},cur=CSS.highlights?.get('session-find-current');if(!cur)return{count:document.getElementById('terminal-search-count').textContent};let out={};for(const r of cur){const b=r.getBoundingClientRect(),v=o.getBoundingClientRect();out={text:r.toString(),visible:b.height>0&&b.top>=v.top&&b.bottom<=v.bottom}}return{...out,count:document.getElementById('terminal-search-count').textContent}})()`);
    await c.eval(`(()=>{document.getElementById('terminal-search-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return true})()`);
    return r;
  };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'brief-fold-' + tag, extraEnv: env, entryPath: path.resolve(process.env.HUB_ENTRY || path.join(__dirname, '..')), cwd: path.resolve(process.env.HUB_ENTRY || path.join(__dirname, '..')) });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 45000 });
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* framing */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof sessions!=='undefined' && typeof selectSession==='function'`, 'renderer ready');
    await sleep(1300);
    console.log('UI-state', await c.eval(`JSON.stringify({sessions:sessions.size,rows:document.querySelectorAll('.session-item').length,
      matches:${j(Object.values(ids))}.filter(id=>sessions.has(id)).length, first:!!document.querySelector('.session-item[data-session-id="${ids.concise}"]')})`));
    // 会话可能在精简侧栏的可见范围以外，按会话记录核齐，再逐个打开并核对卡片归属。
    await until(`${j(Object.values(ids))}.every(id=>sessions.has(id))`, 'all sessions');
    await until(`!!document.querySelector('[data-card-style-pick="${VIEW}"]')`, 'view toggle');
    await c.eval(`document.querySelector('[data-card-style-pick="${VIEW}"]').click()`); await sleep(600);
    // 不唤醒 CLI：唤醒请求一直等待，卡片照常从记录读。
    await c.eval(`(()=>{const inv=ipcRenderer.invoke.bind(ipcRenderer);ipcRenderer.invoke=(ch,...a)=>{if(ch==='resume-session')return new Promise(()=>{});if(ch==='resume-session:status')return Promise.resolve({canRetry:false});if(ch==='parse-session-transcript'&&window.__serve?.[a[0]?.hubSessionId])return inv(ch,...a).then(r=>({...r,turns:window.__serve[a[0].hubSessionId]}));return inv(ch,...a)};return true})()`);

    await c.eval(`window.__serve=${j(Object.fromEntries(Object.keys(CASES).filter(k => ids['serve_' + k]).map(k => [ids['serve_' + k], serveTurns(ids['serve_' + k], CASES[k])])))};true`);
    const mask = x => x.split(String(now)).join('N').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'UUID').replace(/data-copy-src="[^"]*"/g, '').split(root.replace(/\\/g, '/')).join('ROOT');
    const fixed = process.env.EXPECT !== 'old';
    for (const key of process.env.HUB_TOOLBAR_PROBE ? ['reading_single'] : Object.keys(SESSIONS)) {
      await open(key);
      const r = await c.eval(`(()=>{const o=${O},cards=[...o.querySelectorAll(':scope > .turn-card')];const vis=e=>!!e.getClientRects().length;const A=cards.filter(x=>x.classList.contains('assistant'));const seen=t=>A.reduce((n,k)=>n+[...k.querySelectorAll('.turn-body p,.turn-body li')].filter(p=>vis(p)&&p.textContent.includes(t)).length,0);return{cards:cards.length,shownA:A.filter(vis).length,answer:seen('只有华东项目延期'),tail:seen('任务 #5 保持未完成')+seen('待办已全部更新完成')+seen('后台任务已全部完成'),stage:o.querySelectorAll('.stage-rollup').length,process:A.map(k=>k.querySelectorAll('.chat-process').length).join(','),html:A.map(x=>x.outerHTML).join('\\n'),scroll:o.scrollWidth-o.clientWidth}})()`);
      const html = mask(r.html); delete r.html; r.hash = crypto.createHash('sha256').update(html).digest('hex').slice(0, 16); r.len = html.length;
      fs.writeFileSync(path.join(outDir, `20261225-${tag}-${VIEW}-${key}.html`), html);
      await shot(key, true);
      const single = key.endsWith('single'), want = single ? r.answer === 1 && r.tail === 0 && r.stage === 0 : fixed ? r.answer === 1 && r.tail === 1 : r.answer === 0 && r.tail === 1;
      check(key, want && r.scroll <= 0, r);
      if (key === 'reading_single') {
        const sizes = await c.eval(`(()=>{
          const o=${O},body=o.querySelector('.assistant .turn-body p');
          o.querySelectorAll('.assistant details').forEach(d=>d.open=true);
          const row=[...o.querySelectorAll('.assistant *')].find(e=>[...e.childNodes].some(n=>n.nodeType===3 && n.textContent.includes('对照三个项目')));
          const measure=e=>e && parseFloat(getComputedStyle(e).fontSize);
          const settings=${inPage('card-display-settings')};
          const samples=[undefined,22,16].map(cardFontSize=>{
            settings.applyCardDisplaySettings(document,{cardFontSize});
            return [measure(body),measure(row)];
          });
          return {samples,tag:row?.className,parent:row?.parentElement.className,grand:row?.parentElement.parentElement.className};
        })()`);
        const [a,b,d]=sizes.samples;
        check('阅读字号同步且保留默认层次', a[0]===(VIEW==='clean'?15:16) && a[1]===12 &&
          b[0]>a[0] && Math.abs(b[1]-16.5)<0.01 && j(a)===j(d), sizes);
      }
    }
    if (VIEW === 'clean') {
      // 只替换系统采样的输入。用实际底栏与会话事件驱动顶栏，避免测试定时器和页面争写 DOM。
      await c.eval(`(()=>{
        const original=systemResourceUsage, invoke=ipcRenderer.invoke;
        let sample;
        ipcRenderer.invoke=(ch,...args)=>ch==='get-system-resource-usage' && sample ? Promise.resolve(sample) : invoke(ch,...args);
        window.__setUsage=async pct=>{
          sample={cpuPct:10,memoryPct:pct,disk:{root:'C:',usagePct:pct}};
          await refreshSystemResourceUsage(true);
          window.__hubCardViewStyle.refresh();
        };
        window.__restoreUsage=()=>{
          ipcRenderer.invoke=invoke;
          systemResourceUsage=original;
          renderSidebarStrip();
          window.__hubCardViewStyle.refresh();
          delete window.__setUsage;
          delete window.__restoreUsage;
        };
        ipcRenderer.emit('status-event',{}, {sessionId:activeSessionId,contextUsed:200000,contextMax:200000,contextPct:100});
        return true;
      })()`);
      try {
        await until(`[...document.querySelectorAll('.floating-input-bar.visible .composer-context-budget:not([hidden]) .composer-ctx:not([hidden])')]
          .some(ring=>parseFloat(ring.style.getPropertyValue('--composer-ctx-pct'))===100)`, '输入区收到 100% 上下文用量', 8000);
        const measure = async pct => {
          const samples = await c.eval(`(async()=>{
            const wait=ms=>new Promise(r=>setTimeout(r,ms));
            await window.__setUsage(${pct});
            const bar=document.getElementById('app-toolbar'),a=document.getElementById('cp-alert'),c=document.getElementById('cp-ctx');
            const w=document.getElementById('toolbar-window-controls');
            const rows=e=>{const r=document.createRange();r.selectNodeContents(e);return r.getClientRects().length};
            const data=[];
            for(const delay of [150,270,300]){
              await wait(delay);
              const b=bar.getBoundingClientRect(),alert=a.getBoundingClientRect(),ctx=c.getBoundingClientRect(),win=w.getBoundingClientRect();
              data.push({px:innerWidth,hidden:a.hidden,alert:alert.height,ctx:ctx.height,
                rows:[rows(a.querySelector('span')),rows(c.querySelector('span'))],
                inside:(a.hidden||(alert.top>=b.top && alert.bottom<=b.bottom && alert.right<=ctx.left)) &&
                  ctx.top>=b.top && ctx.bottom<=b.bottom && ctx.right<=win.left && win.width>0 && win.right<=innerWidth,
                outside:Math.max(0,bar.scrollWidth-bar.clientWidth),text:a.textContent.trim(),used:c.textContent.trim()});
            }
            return data;
          })()`);
          const bad = samples.find(r=>r.hidden!==(pct<85) || r.alert!==(r.hidden?0:24) || r.ctx!==24 ||
            (!r.hidden && (r.rows[0]!==1 || !r.text.includes(pct+'%'))) || r.rows[1]!==1 || !r.used.includes('100%') ||
            !r.inside || r.outside);
          return {ok:!bad,detail:bad || samples.at(-1)};
        };
        let n = 0;
        for (const width of [1440,1280,1024,960,1440,960,1024,960,1440,960,1440,1280,1024,960,1440]) {
          // 隐藏窗口的下一次绘制可能在近一秒后。先于缩放登记，单独记录第一帧，
          // 不能把尚未发出 resize 事件的旧布局当作已经显示的画面，也不能放过第一帧的越界。
          await c.eval(`(()=>{
            window.__firstFrame=null;
            function capture(){
              if(innerWidth!==${width}) return;
              removeEventListener('resize',capture);
              requestAnimationFrame(()=>{
                const bar=document.getElementById('app-toolbar'), w=document.getElementById('toolbar-window-controls').getBoundingClientRect();
                window.__firstFrame={width:innerWidth,windowRight:w.right,controls:w.width,outside:bar.scrollWidth-bar.clientWidth};
              });
            }
            if(innerWidth===${width}) capture(); else addEventListener('resize',capture);
            return true;
          })()`);
          await c.send('Emulation.setDeviceMetricsOverride', {width,height:900,deviceScaleFactor:1,mobile:false});
          const frame=await until('window.__firstFrame', '缩放后首次绘制 '+width, 6500);
          check('窗口首帧 '+width+' 第'+(n+1)+'次', frame.width===width && frame.outside<=0 && frame.controls>0 && frame.windowRight<=width, frame);
          const geom=await measure(92);
          check('窄窗 '+width+' 第'+(++n)+'次', geom.ok && geom.detail.px===width, geom.detail);
          if (width===960 || n===11 || n===15) {
            const off=await measure(40), on=await measure(95);
            check('告警和上下文随真实控件刷新 '+width+' 第'+n+'次', off.ok && on.ok, [off.detail,on.detail]);
          }
        }
      } finally {
        await c.eval(`(()=>{window.__restoreUsage();return true})()`);
      }
    }
    check('界面没有报错', !errors.length, errors.slice(0, 3));
  } catch (e) {
    failures.push(e.message); console.log('FAIL ' + e.stack);
    if (c) console.log('UI-state', await c.eval(`JSON.stringify({ready:document.readyState,main:!!document.getElementById('app-toolbar'),
      sessions:typeof sessions==='undefined'?-1:sessions.size,rows:document.querySelectorAll('.session-item').length,
      active:typeof activeSessionId==='undefined'?'':activeSessionId, cards:document.querySelectorAll('#msg-overlay .turn-card').length})`).catch(()=>''),errors.map(t=>String(t).split('\n')[0]).slice(0,2));
  }
  finally {
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 占用时留给系统清理 */ }
    fs.writeFileSync(path.join(outDir, `20261225-${tag}-${VIEW}-结果.json`), JSON.stringify({ failures, report }, null, 2));
    console.log(failures.length ? 'FAILURES ' + failures.length : 'ALL PASS');
    process.exit(failures.length ? 1 : 0);
  }
})();
