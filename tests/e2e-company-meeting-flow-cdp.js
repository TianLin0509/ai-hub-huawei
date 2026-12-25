'use strict';
// Real isolated Hub renderer and mouse input; meeting data / AI / external actions are explicit IPC fixtures.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage, snapshotPageTargets } = require('./helpers/cdp-client');
const { railClick } = require('./helpers/rail-nav');
const { performance } = require('node:perf_hooks');
const WAIT_MS = 60000;
const out = path.resolve(process.argv[2] || 'artifacts/meeting-flow-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

function checkObservationResponse(response) {
  if (response?.exceptionDetails) {
    const exception = response.exceptionDetails.exception;
    throw new Error('meeting observation failed: ' + (exception?.description || exception?.value || response.exceptionDetails.text || 'renderer exception'));
  }
}

function snapshotHubChild(hub) {
  const state = { pid: hub.pid, at: Date.now() };
  for (const key of ['isAlive','exitCode','exitSignal']) {
    try { state[key] = typeof hub[key] === 'function' ? hub[key]() : null; }
    catch (error) { state[key + 'Error'] = error.message; }
  }
  return state;
}

async function recordFailureTargets(result, hub) {
  if (!hub || result.hubAtFailure) return;
  result.hubAtFailure = snapshotHubChild(hub);
  try { result.pageTargetsAtFailure = await snapshotPageTargets(hub); }
  catch (error) { result.failureTargetQueryError = error.message; }
}

function createMeetingDiagnosticLog(file, result) {
  const { StringDecoder } = require('node:string_decoder'), decoder = new StringDecoder('utf8');
  const events = []; let pendingLine = '';
  const fail = error => { result.diagnosticLogError ||= String(error.message || error); };
  try { fs.writeFileSync(file, ''); } catch (error) { fail(error); }
  const write = chunk => { if (!result.diagnosticLogError) try { fs.appendFileSync(file, chunk); } catch (error) { fail(error); } };
  const parse = line => {
    const marker = '[meeting-e2e-observe] ', at = line.indexOf(marker); if (at < 0) return;
    try {
      const event = JSON.parse(line.slice(at + marker.length));
      if (!event || typeof event !== 'object' || typeof event.kind !== 'string') throw new Error('invalid observation shape');
      events.push(event);
    }
    catch (error) { result.malformedObservationCount = (result.malformedObservationCount || 0) + 1; result.lastMalformedObservation = line.slice(0, 500); }
  };
  const consume = text => {
    pendingLine += text; let end;
    while ((end = pendingLine.indexOf('\n')) >= 0) { parse(pendingLine.slice(0, end).replace(/\r$/, '')); pendingLine = pendingLine.slice(end + 1); }
  };
  return { events,
    stdout(chunk) { write(chunk); consume(decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))); },
    stderr(chunk) { write(chunk); },
    finish() { consume(decoder.end()); if (pendingLine) { parse(pendingLine); pendingLine = ''; } },
  };
}

function installFixture() {
  const original = ipcRenderer.invoke.bind(ipcRenderer);
  const canvas = document.createElement('canvas'); canvas.width = 960; canvas.height = 540;
  const ctx = canvas.getContext('2d');
  const draw = () => { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 960, 540); ctx.fillStyle = '#e5484d'; ctx.fillRect(40, 40, 5, 38); ctx.fillStyle = '#233044'; ctx.font = '28px Microsoft YaHei'; ctx.fillText('算法比较 · 界面验收夹具', 60, 70); ctx.fillStyle = '#3478f6'; ctx.fillRect(80, 160, 490, 52); ctx.fillRect(80, 250, 350, 52); ctx.fillStyle = '#cbd5e5'; ctx.fillRect(80, 340, 260, 52); ctx.font = '22px Microsoft YaHei'; ctx.fillStyle = '#64748b'; ctx.fillText('示意数据，非模型测量', 80, 470); };
  draw(); window.m3DrawTimer = setInterval(draw, 250);
  const image = canvas.toDataURL('image/jpeg').split(',')[1];
  navigator.mediaDevices.getUserMedia = async () => { window.m3Fixture.captureRequests++; return canvas.captureStream(5); };
  const make = id => ({ id, title: id === 'fixture-live' ? '界面验收夹具 · 算法评审' : '历史会议夹具', sourceName: '合成共享画面', startedAt: Date.now() - 120000, state: 'recording', capturedMs: 120000, transcribedMs: 110000, understoodMs: 100000, cursor: 8, revision: 1, speed: 'normal', autoUnderstand: true, autoIntervalMin: 3, audio: [], sessionId: 'understanding-fixture', questionSessionId: 'question-fixture', agent: { state: 'ready' }, questionAgent: { state: 'ready' },
    summary: '## 议题\n- [T1] 算法取舍 [事件 2]\n- [T2] 补测与分工 [事件 5]\n## 决定\n- [D1] 算法 A 暂不采用，继续对照方案 B。 [事件 2]\n## 待确认\n- [Q1] 不同信道种子的稳定性还需要验证。 [事件 5]\n## 行动项\n- [A1] 王工｜补测方案 B｜周三 [事件 5]', minutesProtocol: 2, glossaryHints: ['欧拉=OLLA', 'CQ=CQI'],
    speakers: { next: 3, list: [{ id: 1, track: 'system', name: '', n: 2, centroid: [], gender: 'm', genderNo: 1 }, { id: 2, track: 'system', name: '王工', n: 1, centroid: [], gender: 'm', genderNo: 2 }] },
    events: [{seq:1,kind:'slide',at:1000},{seq:2,kind:'transcript',at:4000,track:'system',speaker:1,text:'算法 A 暂不采用，先比较方案 B。'},{seq:3,kind:'transcript',at:8000,track:'mic',text:'下一步用相同信道种子对照。'},{seq:4,kind:'slide',at:13000},{seq:5,kind:'mark',at:17000,text:'王工补测方案 B，周三给出结果。'},{seq:6,kind:'transcript',at:22000,track:'system',speaker:2,text:'检查重传率、时延和吞吐。'}],
    answers: [], recording: { bytes:0, savedThrough:0, segments:[], gaps:[], full:null } });
  const fixture = window.m3Fixture = { meetings: {}, calls: [], current: null, image, parts: new Map(), failPpt: false, failSave: false, asr: { ready: false }, captureRequests: 0 };
  fixture.meetings['fixture-old'] = { ...make('fixture-old'), state: 'ended', summary: '## 历史结论\n之前已经结束。 [事件 2]' };
  ipcRenderer.invoke = async (channel, args = {}) => {
    if (!channel.startsWith('company-assistant:meeting-') && !['company-assistant:ppt-lookup-frame','company-assistant:ppt-open'].includes(channel)) return original(channel, args);
    fixture.calls.push({ channel, args: { ...args, data: args.data ? '<omitted>' : undefined } });
    const op = channel.slice('company-assistant:'.length);
    if (op === 'meeting-sources') return { ok:true, sources:[{id:'fixture-screen',name:'合成共享画面',thumbnail:'data:image/jpeg;base64,'+image}] };
    if (op === 'meeting-status') return { ok:true, meeting:args.id ? fixture.meetings[args.id] : null, meetings:Object.values(fixture.meetings), asr:fixture.asr, models:[{id:'fixture-fast',label:'快速模型夹具'},{id:'fixture-normal',label:'标准模型夹具'}], defaultFastModel:'fixture-fast' };
    if (op === 'meeting-asr-install') { fixture.asr = { ready:false, phase:'下载识别模型（测试夹具）' }; return {ok:true,asr:fixture.asr}; }
    if (op === 'meeting-start') { const m = make('fixture-live'); fixture.current = m; fixture.meetings[m.id] = m; return {ok:true,meeting:m}; }
    const m = fixture.meetings[args.id];
    if (op === 'meeting-capture') {
      if (fixture.failSave) throw Error('保存失败夹具');
      if (args.kind === 'recording-start') { const part = {key:args.key,at:args.at,end:args.at,status:'writing',bytes:0,chunks:[],full:args.full,mime:args.mime}; fixture.parts.set(args.key,part); if(args.full)m.recording.full=part;else m.recording.segments.push(part); }
      else if (args.kind === 'recording-chunk') { const p=fixture.parts.get(args.key), buf=typeof args.data==='string'?Buffer.from(args.data,'base64'):ArrayBuffer.isView(args.data)?Buffer.from(args.data.buffer,args.data.byteOffset,args.data.byteLength):Buffer.from(args.data); p.chunks.push(buf);p.bytes+=buf.length;m.recording.bytes+=buf.length;m.recording.savedThrough=args.at;p.end=args.at; }
      else if (args.kind === 'recording-finish') { const p=fixture.parts.get(args.key);p.end=args.at;p.status='ready';p.url=URL.createObjectURL(new Blob(p.chunks,{type:p.mime})); }
      else if (['mark','slide'].includes(args.kind)) m.events.push({ ...args, seq:Math.max(...m.events.map(e=>e.seq))+1 });
      return {ok:true,meeting:m};
    }
    if (op === 'meeting-control') {
      if (fixture.failControl === args.op) throw Error('改不了（测试夹具）');
      if (args.op === 'pause') m.state='paused';
      if (args.op === 'resume') m.state='recording';
      if (args.op === 'stop') { m.state='ended';m.job=null;m.questionJob=null; }
      if (args.op === 'speed') m.speed=args.value;
      if (args.op === 'fast-model') m.fastModel=args.value;
      if (args.op === 'interval') {m.autoIntervalMin=args.value;m.autoUnderstand=!!args.value;}
      if (args.op === 'understand') {m.job={kind:'understand',state:'running',sentAt:Date.now()};}
      if (args.op === 'ask') {m.answers.push({id:'question-'+m.answers.length,q:args.value,state:'running',queuedAt:Date.now()});m.questionJob={kind:'question',state:'running',sentAt:Date.now()};}
      if (args.op === 'retry-question') {const q=m.answers.find(q=>q.id===args.value);q.state='done';q.answer='王工负责补测方案 B。 [事件 5]';q.error='';m.questionJob=null;}
      return {ok:true,meeting:m};
    }
    if (op === 'meeting-health') return fixture.meetingHealth ? { ...fixture.meetingHealth, at: Date.now() } : {ok:true};
    if (op === 'meeting-asset') return {ok:true,data:image,path:'D:/fixture/meeting-slide.jpg'};
    if (op === 'meeting-frames') return {ok:true,frames:[{at:args.timesMs[0],data:image,path:'D:/fixture/extracted.jpg'}]};
    if (op === 'meeting-playback') {const segment=m.recording.full;if(segment?.status!=='ready')throw Error('没有可播放录像');return {ok:true,segment,spans:[{at:segment.at,mediaAt:0}],url:segment.url,offsetMs:100};}
    if (op === 'ppt-lookup-frame') {if(fixture.failPpt)throw Error('Doctor不可用夹具');return {ok:true,candidates:[{id:'fixture-ppt',ref:{name:'算法评审.pptx',page:3},snippet:'候选原稿，请核对画面'}]};}
    if (op === 'ppt-open') return {ok:true,pageFocused:false};
    return {ok:true};
  };
  window.m3Observe = (kind, step, context = {}) => {
    if (step) { window.m3ObserveStep = step; window.m3ObserveContext = context; }
    const rendererNow = performance.now(), payload = { kind, step: window.m3ObserveStep || 'fixture-installed',
      ...window.m3ObserveContext, rendererNow, visibility: document.visibilityState, focus: document.hasFocus() };
    const telemetry = window.m3Telemetry;
    if (kind === 'heartbeat' && telemetry) {
      if (!telemetry.resources || rendererNow - telemetry.resources.sampleAt >= 1000) {
        const resources = { sampleAt: rendererNow, cpuStatus: 'unsupported', memoryStatus: 'unsupported' };
        for (const [name, method, fields, required] of [
          ['cpu', 'getCPUUsage', ['percentCPUUsage','idleWakeupsPerSecond'], 'percentCPUUsage'],
          ['memory', 'memoryUsage', ['rss','heapTotal','heapUsed','external','arrayBuffers'], 'rss'],
        ]) {
          if (typeof process[method] !== 'function') continue;
          try {
            const sample = process[method]();
            if (!Number.isFinite(sample?.[required])) throw new Error('invalid '+name+' sample');
            resources[name] = Object.fromEntries(fields.filter(key => Number.isFinite(sample[key])).map(key => [key, sample[key]]));
            resources[name+'Status'] = 'ok';
          } catch (error) { resources[name+'Status'] = 'error'; resources[name+'Error'] = String(error.message || error).slice(0,160); }
        }
        telemetry.resources = resources;
      }
      payload.resources = telemetry.resources;
      payload.longTaskObserver = telemetry.observer;
      payload.longTasks = telemetry.longTasks.splice(0);
      payload.longTaskDropped = telemetry.dropped;
    }
    ipcRenderer.send('meeting-e2e-observe', payload);
  };
  if (process.env.CLAUDE_HUB_E2E_MEETING_DIAGNOSTICS === '1') {
    const telemetry = window.m3Telemetry = { resources: null, longTasks: [], dropped: 0, observer: { status: 'unsupported' } };
    try {
      const Observer = window.PerformanceObserver;
      if (typeof Observer === 'function' && Observer.supportedEntryTypes?.includes('longtask')) {
        window.m3LongTaskObserver = new Observer(list => {
          try {
            for (const entry of list.getEntries()) {
              if (!Number.isFinite(entry.startTime) || !Number.isFinite(entry.duration)) continue;
              if (telemetry.longTasks.length === 8) { telemetry.longTasks.shift(); telemetry.dropped++; }
              telemetry.longTasks.push({ startTime: entry.startTime, duration: entry.duration });
            }
          } catch (error) { telemetry.observer = { status: 'error', error: String(error.message || error).slice(0,160) }; }
        });
        window.m3LongTaskObserver.observe({ type: 'longtask', buffered: false });
        telemetry.observer = { status: 'active' };
      }
    } catch (error) { telemetry.observer = { status: 'error', error: String(error.message || error).slice(0,160) }; }
    window.m3HeartbeatTimer = setInterval(() => window.m3Observe('heartbeat'), 500);
    window.m3Observe('heartbeat', 'fixture-installed');
  }
}

(async () => {
  fs.mkdirSync(out,{recursive:true}); let hub,c,diagnosticLog,callContext={};
  const result = {passed:false,evidence:'real isolated Hub UI with synthetic meeting/AI IPC fixtures; no model calls',checks:[]};
  const record = () => fs.writeFileSync(path.join(out,'meeting-flow-cdp.json'),JSON.stringify(result,null,2));
  try {
    const cpuRate = process.env.HUB_E2E_CPU_RATE ?? '1';
    if (!['1','4','6'].includes(cpuRate)) throw new Error('HUB_E2E_CPU_RATE must be 1, 4 or 6');
    result.cpuRate = Number(cpuRate);
    const testRoot=fs.mkdtempSync(path.join(os.tmpdir(),'meeting-flow-ui-')),dataDir=path.join(testRoot,'data'),welinkStub=path.join(testRoot,'welink-disabled.js');
    fs.mkdirSync(dataDir);fs.writeFileSync(path.join(dataDir,'optional-features.json'),JSON.stringify({assistant:false,forum:false}));
    fs.writeFileSync(welinkStub,'process.stdout.write(JSON.stringify({ authenticated:false, loggedIn:false }));');
    hub=await launchIsolatedHub({dataDir,port:await freePort(),windowMode:'hidden',label:'meeting C fixture',extraEnv:{CLAUDE_HUB_COMPANY_ASSISTANT:'1',CLAUDE_HUB_ASSISTANT_TIMER:'0',CLAUDE_HUB_FORUM_TIMER:'0',CLAUDE_HUB_WELINK_CLI:welinkStub,CLAUDE_HUB_E2E_MEETING_DIAGNOSTICS:'1'}});
    diagnosticLog=createMeetingDiagnosticLog(path.join(out,'hub-diagnostics.log'),result);
    diagnosticLog.stdout(Buffer.from(hub.log().join('\n')+'\n'));
    hub.child.stdout?.on('data',diagnosticLog.stdout);hub.child.stderr?.on('data',diagnosticLog.stderr);
    result.hubPid=hub.pid;record();c=await connectFirstPage(hub,null,{commandTimeoutMs:WAIT_MS});
    result.connectedTarget=c.targetSnapshot;
    // Keep a bounded runner budget without retrying an evaluation that may
    // already have changed the UI. Preserve the original failure through cleanup.
    const send=c.send.bind(c);
    let observing=false,stepId=0;
    const observe=async(kind,call,deadline)=>{
      const remaining=Math.ceil(deadline-performance.now());
      if(remaining<=0)throw Error('diagnostic budget exhausted: '+kind+' '+call.step);
      const started=performance.now(),phase=kind==='step-before'?'before':'after';
      try{
        const context={shot:call.shot,selector:call.selector};
        const response=await send('Runtime.evaluate',{expression:`window.m3Observe(${JSON.stringify(kind)},${JSON.stringify(call.step)},${JSON.stringify(context)})`,awaitPromise:false,returnByValue:true},{timeoutMs:Math.min(5000,remaining)});
        checkObservationResponse(response);
      }finally{(call.observeRttMs ||= {})[phase]=Math.round(performance.now()-started);}
    };
    c.send=async(method,params={},options={})=>{
      const label=callContext.shot?` shot=${callContext.shot}`:callContext.selector?` selector=${callContext.selector}`:'';
      const started=performance.now(),deadline=started+(options.timeoutMs ?? WAIT_MS),call={step:`${++stepId}:${method}${label}`,method,completedChecks:result.checks.length,shot:callContext.shot,selector:callContext.selector,
        expression:typeof params.expression==='string'?params.expression.slice(0,300):undefined};
      result.lastCdpCall=call;
      let operationStarted=false;
      try{
        call.phase='before';if(observing)await observe('step-before',call,deadline);
        const remaining=Math.ceil(deadline-performance.now());
        if(remaining<=0)throw Error('CDP operation budget exhausted before '+method);
        call.phase='operation';operationStarted=true;
        return await send(method,params,{...options,timeoutMs:remaining});
      }
      catch(error){result.failedCdpCall ||= {...call,elapsedMs:Math.round(performance.now()-started),
        requestId:error.requestId,timeoutMs:error.timeoutMs,error:error.message};throw error;}
      finally{
        if(observing&&operationStarted){
          try{await observe('step-after',call,deadline);}
          catch(error){(result.diagnosticErrors ||= []).push({step:call.step,phase:'after',error:error.message});}
        }
        call.elapsedMs=Math.round(performance.now()-started);
        if(method==='Page.captureScreenshot'){
          const screenshots=result.screenshotDiagnostics ||= [];
          if(screenshots.length===32){screenshots.shift();result.screenshotDiagnosticsDropped=(result.screenshotDiagnosticsDropped||0)+1;}
          screenshots.push({...call,observeRttMs:{...call.observeRttMs}});
        }
      }
    };
    await c.send('Inspector.enable');
    await c.send('Emulation.setCPUThrottlingRate',{rate:result.cpuRate});
    const until=async(expr,label)=>{
      const end=performance.now()+WAIT_MS;
      while(performance.now()<end){
        if(await c.eval(expr,{timeoutMs:Math.max(1,Math.ceil(end-performance.now()))}))return;
        await _waitMs(Math.min(200,Math.max(0,end-performance.now())));
      }
      throw Error('timeout '+label);
    };
    const click=async(selector)=>{const previous=callContext;callContext={...previous,selector};try{const p=await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e||e.disabled)throw Error('missing/disabled '+${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('hidden '+${JSON.stringify(selector)});return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);for(const type of ['mousePressed','mouseReleased'])await c.send('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...p});}finally{callContext=previous;}};
    const shot=async(name)=>{const previous=callContext;callContext={...previous,shot:name};try{await _waitMs(200);const r=await c.send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(out,name+'.png'),Buffer.from(r.data,'base64'));}finally{callContext=previous;}};
    const noOverflow=async()=>assert.deepEqual(await c.eval(`['.company-meeting','.meeting-columns','.meeting-evidence-pane','.meeting-understanding','.meeting-flow'].filter(s=>{const e=document.querySelector(s);return e.clientWidth&&e.scrollWidth>e.clientWidth+2})`),[],'no horizontal overflow');
    await c.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    result.systemReducedMotion = await c.eval(`matchMedia('(prefers-reduced-motion: reduce)').matches`);
    await c.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
    await until('!!document.getElementById("btn-company-meeting")','nav');await c.eval('('+installFixture.toString()+')()');observing=true;await railClick(c,async s=>{await until(`document.querySelector(${JSON.stringify(s)})?.getBoundingClientRect().width>0`,'rail entry '+s);await click(s);},'btn-company-meeting');
    await until('document.querySelector("[data-m=source]")?.options.length===1','setup');await noOverflow();await shot('01-idle');
    assert.match(await c.eval(`document.querySelector('[data-m=setup-asr]').textContent`), /未安装（约 .*MB）/);
    await c.eval(`document.querySelector('[data-m=system]').checked=false;document.querySelector('[data-m=mic]').checked=false;`);
    await click('[data-act=start]');await until(`!document.querySelector('[data-m=record-only-confirm]').hidden`,'record-only confirmation');
    assert.equal(await c.eval('m3Fixture.captureRequests'),0,'confirmation precedes screen/audio capture');
    assert.equal(await c.eval(`m3Fixture.calls.filter(x=>x.channel==='company-assistant:meeting-start').length`),0,'confirmation precedes meeting creation');
    await shot('09-asr-confirm');await click('[data-act=cancel-record-only]');
    await until(`document.querySelector('[data-m=record-only-confirm]').hidden && !document.querySelector('[data-act=start]').disabled`,'cancel recording');
    assert.equal(await c.eval('m3Fixture.captureRequests'),0,'cancel never captures');
    await click('[data-act=start]');await until(`!document.querySelector('[data-m=record-only-confirm]').hidden`,'confirm again');
    await click('[data-act=start-without-asr]');await until('document.querySelector(".company-meeting").dataset.phase==="live"','live');
    result.checks.push('missing ASR is visible before start; explicit confirmation/cancel precedes capture');
    await click('[data-act-local=dismiss]');await until('document.querySelectorAll("[data-topic]").length===2','topics');await noOverflow();await shot('02-live');
    assert.ok(await c.eval(`document.querySelector('.company-meeting').dataset.recording==='true'`));
    result.checks.push('idle/live states and grounded topic links at 1440px');
    // 会议第 1 期（2026-12-12）：会中两栏、议题标签在右栏上方；预览默认静态、「看实时」切换；体检圆点 + 面板。
    const layout=await c.eval(`(()=>{const r=document.querySelector('.company-meeting'),pane=document.querySelector('.meeting-topic-pane').getBoundingClientRect(),notes=document.querySelector('.meeting-understanding').getBoundingClientRect(),evid=document.querySelector('.meeting-evidence-pane').getBoundingClientRect();return {navKind:r.dataset.navKind,topicsAboveNotes:pane.bottom<=notes.top+1&&Math.abs(pane.left-notes.left)<2,evidLeft:evid.left<pane.left,still:document.querySelector('.meeting-stage').dataset.still,toggle:document.querySelector('[data-act-local=live-toggle]').textContent,toggleShown:document.querySelector('[data-act-local=live-toggle]').getBoundingClientRect().width>0,liveSrc:!!document.querySelector('[data-m=live]').srcObject};})()`);
    assert.deepEqual(layout,{navKind:'topics',topicsAboveNotes:true,evidLeft:true,still:'true',toggle:'看实时',toggleShown:true,liveSrc:false},'two-column live layout and static preview: '+JSON.stringify(layout));
    await click('[data-act-local=live-toggle]');
    assert.equal(await c.eval(`document.querySelector('[data-act-local=live-toggle]').getAttribute('aria-pressed')`),'true','live toggle pressed');
    result.liveToggle=await c.eval(`({focus:document.hasFocus(),still:document.querySelector('.meeting-stage').dataset.still||'',label:document.querySelector('.meeting-stage').dataset.liveStatus})`);
    await click('[data-act-local=live-toggle]');await until(`document.querySelector('.meeting-stage').dataset.still==='true'&&!document.querySelector('[data-m=live]').srcObject`,'back to static preview');
    assert.ok(await c.eval(`document.querySelector('[data-m=health-dot]').hidden`),'no health data: dot hidden');
    await c.eval(`m3Fixture.meetingHealth={level:'ok',reason:'内存和 CPU 都宽裕',system:{memTotalGb:16,memUsedPct:62,memFreeGb:6.1,cpuPct:28},meeting:{memMb:860,cpuCores:0.55},parts:[{key:'hub-main',label:'Hub 主进程',memMb:120,cpuCores:0.12,note:''},{key:'hub-ui',label:'界面',memMb:180,cpuCores:0.1,note:''},{key:'gpu',label:'显卡进程',memMb:90,cpuCores:0.08,note:''},{key:'asr',label:'本地转写',memMb:310,cpuCores:0.2,note:''},{key:'companion',label:'会议伴侣',memMb:160,cpuCores:0.05,note:'共享后台进程，含本场 2 个会话'}],peak:{at:Date.now()-60000,memMb:920,sysMemUsedPct:64,topKey:'asr',topLabel:'本地转写'},summary:'本场最高多占 0.9 GB，主要来自本地转写'}`);
    await until(`!document.querySelector('[data-m=health-dot]').hidden&&document.querySelector('[data-m=health-dot]').dataset.level==='ok'`,'health dot ok');
    assert.match(await c.eval(`document.querySelector('[data-m=health-dot]').title`),/内存和 CPU 都宽裕/,'hover shows reason');
    assert.ok(await c.eval(`getComputedStyle(document.querySelector('.meeting-footer .meeting-agent-state')).display==='none'`),'companion state moves into the health panel');
    await noOverflow();await shot('m4-01-live-health-green');
    await click('[data-act-local=health]');await until(`!document.querySelector('[data-m=health-panel]').hidden`,'health panel');
    const panel=await c.eval(`(()=>{const p=document.querySelector('[data-m=health-panel]'),r=p.getBoundingClientRect();return {text:p.innerText,fits:p.scrollHeight<=p.clientHeight+1&&r.top>=0&&r.bottom<=innerHeight};})()`);
    assert.ok(panel.fits,'health panel fits on screen');for(const t of ['会议伴侣','整机内存','剩余 6.1 GB','这场会多背了','860 MB','本地转写','本场峰值','多占 920 MB','主要来自本地转写'])assert.ok(panel.text.includes(t),'health panel shows '+t+': '+panel.text);
    assert.ok(!panel.text.includes('设置 › 模型与账号 › 会议功能'),'no next step at ok');assert.ok(!panel.text.includes('本场最高多占'),'peak and summary merged into one line');await shot('m4-03-health-panel');
    await c.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await c.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await until(`document.querySelector('[data-m=health-panel]').hidden`,'health panel closes on Escape');
    await c.eval(`Object.assign(m3Fixture.meetingHealth,{level:'warn',reason:'内存紧：剩余 2.1 GB，会议伴侣占 1.4 GB',system:{memTotalGb:16,memUsedPct:87,memFreeGb:2.1,cpuPct:64},parts:m3Fixture.meetingHealth.parts.map(p=>p.key==='companion'?{...p,memMb:1400}:p)})`);
    await until(`document.querySelector('[data-m=health-dot]').dataset.level==='warn'`,'health dot warn');await shot('m4-02-live-health-yellow');
    await click('[data-act-local=health]');await until(`document.querySelector('[data-m=health-panel]').innerText.includes('设置 › 模型与账号 › 会议功能')`,'warn next step');await shot('m4-03b-health-panel-warn');
    await click('[data-act-local=health]');await until(`document.querySelector('[data-m=health-panel]').hidden`,'health panel toggles closed');
    result.checks.push('two-column live layout with topic chips above the minutes; static preview by default with 看实时 toggle; health dot (hidden without data, ok/warn colours, reason tooltip, panel with companion state, parts, peak, next step)');
    await until('!!document.querySelector(".company-meeting .ca-link[data-event]")','summary citations');
    const cite=await c.eval(`(()=>{const root=document.querySelector('.company-meeting'),b=root.querySelector('.ca-link[data-event="2"]');const w=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);const raw=[];for(let n;(n=w.nextNode());)if(/\\[事件\\s*\\d+\\]/.test(n.textContent))raw.push((n.parentElement.className||n.parentElement.tagName)+'|'+(n.parentElement.closest('[data-m]')?.dataset.m||'')+'|'+n.textContent.slice(0,60));return {text:b?.textContent,tip:b?.title||b?.dataset.hubTip,raw:raw.length,where:raw}})()`);
    assert.equal(cite.text,'事件 2','citation reads as a capsule without brackets');assert.match(cite.tip,/^跳到 \d{2}:\d{2}$/,'hover shows the time point');assert.equal(cite.raw,0,'no raw [事件 N] text left in the meeting page: '+JSON.stringify(cite.where));
    result.checks.push('summary citations render as 事件 N capsules with time tooltips');
    const activity = async (job, questionJob, expected, label, reducedMotion = false) => {
      const revision = await c.eval(`(()=>{const m=m3Fixture.current;m.job=${JSON.stringify(job)};m.questionJob=${JSON.stringify(questionJob)};return ++m.revision;})()`);
      await until(`document.querySelector('[data-m=understanding-status]').textContent.startsWith('第 ${revision} 版')`,label+' refresh');
      const actual = await c.eval(`({thinking:document.querySelector('.company-meeting').dataset.thinking,animation:getComputedStyle(document.querySelector('[data-m=understanding-status]'),'::after').animationName})`);
      assert.equal(actual.thinking,String(expected),label);
      assert.equal(actual.animation,expected&&!reducedMotion?'meeting-ai-flow':'none',label+' animation');
      (result.activity ||= []).push({label,...actual});
    };
    const prime={kind:'prime',state:'running'}, understanding={kind:'understand',state:'running'}, question={kind:'question',state:'running'};
    await activity(prime,null,false,'understanding session prewarm');
    await activity(null,prime,false,'question session prewarm');
    await activity(prime,prime,false,'both sessions prewarm');await shot('08-prime');
    await activity(understanding,prime,true,'understanding alongside question prewarm');
    await activity(prime,question,false,'question stays in its own lane alongside understanding prewarm');
    await c.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
    await activity(understanding,null,true,'real task with reduced motion',true);
    await c.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
    await activity({...understanding,state:'error'},{...question,state:'error'},false,'failed tasks');
    await activity(null,null,false,'idle tasks');
    assert.ok(await c.eval(`!!document.querySelector('.meeting-summary-heading [data-act=export]')`),'live export stays in minutes');
    await click('[data-act=export]');await until('m3Fixture.calls.filter(x=>x.channel==="company-assistant:meeting-export").length===1','live export');
    result.checks.push('prewarm stays static; only real minutes work animates the minutes lane; separate questions do not animate minutes; errors stop animation; live export retained');
    await click('[data-m=more] > summary');await shot('03-more');
    // 「…」保留精简操作项（398 起含「打开桌宠」与「会议设置」，一屏放下不滚动）。
    const more=await c.eval(`(()=>{const p=document.querySelector('.meeting-more-panel');const petBtn=p.querySelector('[data-act-local="pet-on"]');const petOn=!!petBtn&&petBtn.getBoundingClientRect().width>0;return {fits:p.scrollHeight<=p.clientHeight+1&&p.getBoundingClientRect().bottom<=innerHeight,petOn,items:[...p.querySelectorAll('select,button')].filter(e=>e.getBoundingClientRect().width>0).map(e=>e.dataset.m||e.dataset.act||e.dataset.actLocal)};})()`);
    const expectedMore=more.petOn?['history','open-folder','pet-on','meeting-settings','sources','toggle-transcript']:['history','open-folder','meeting-settings','sources','toggle-transcript'];
    assert.ok(more.fits,'more panel fits without scrolling');assert.deepEqual(more.items,expectedMore,'more panel keeps expected compact items');
    await click('[data-m=more] > summary');
    await click('[data-aside-tab=room]');await until(`!document.querySelector('[data-aside-panel=room]').hidden`,'本场 tab');await noOverflow();await shot('m4-04-room-tab');
    // 男女标注：未改名的按声音推测为「发言人男1」并带悬停说明；用户改过名的（王工）用用户名、不带说明。
    assert.ok(await c.eval(`(()=>{const b=[...document.querySelectorAll('.meeting-event b')].find(x=>x.textContent==='发言人男1');return !!b&&/按声音高低推测/.test(b.title)&&![...document.querySelectorAll('.meeting-event b')].some(x=>x.textContent==='王工'&&x.title);})()`),'gender label and hint in timeline');
    assert.ok(await c.eval(`(()=>{const box=document.querySelector('[data-m=speakers]'),hints=box.querySelectorAll('.meeting-speaker-hint');return !box.hidden&&hints.length===1&&box.querySelector('input[data-speaker="1"]').placeholder==='发言人男1'&&/可点名字改/.test(hints[0].title);})()`),'gender hint in speaker panel');
    assert.ok(await c.eval(`(()=>{const h=document.querySelector('[data-m=glossary-hints]');return !h.hidden&&h.textContent.includes('欧拉=OLLA')&&!!document.querySelector('[data-aside-panel=room] [data-act-local=open-agent]');})()`),'glossary hints and session entries live in 本场');
    await click('[data-aside-tab=minutes]');
    // 设置页「会议」分组：理解间隔、快速档模型、截图区域、本地转写，作用于当前会议；一屏不滚动。
    await c.eval('void window.__hubOpenConfigModal()');await until(`!document.getElementById('config-modal').classList.contains('hidden')&&!!document.querySelector('#cfg-meeting-section [data-m=interval]')`,'settings meeting group mounted');
    await c.eval(`window.__hubSettingsTabs.activate('meeting')`);await until(`document.querySelector('[data-cfg-tab-btn=meeting]').getAttribute('aria-selected')==='true'`,'meeting settings tab');
    const settings=await c.eval(`(()=>{const b=document.querySelector('#config-modal .config-modal-body');const sec=document.getElementById('cfg-meeting-section').getBoundingClientRect(),box=b.getBoundingClientRect();return {fits:b.scrollHeight<=b.clientHeight+1&&sec.bottom<=box.bottom+1&&[...document.querySelectorAll('#cfg-meeting-section .meeting-settings-col')].every(c=>c.scrollHeight<=c.clientHeight+1&&c.getBoundingClientRect().bottom<=box.bottom+1),current:document.querySelector('#cfg-meeting-section [data-m=settings-meeting]').textContent,crop:document.querySelectorAll('#cfg-meeting-section [data-crop]').length,install:!!document.querySelector('#cfg-meeting-section [data-act=install]')};})()`);
    assert.deepEqual(settings,{fits:true,current:'仅此会议：界面验收夹具 · 算法评审',crop:4,install:true},'meeting settings group: '+JSON.stringify(settings));
    const tabsRow=await c.eval(`(()=>{const tops=[...document.querySelectorAll('#cfg-tabs [data-cfg-tab-btn]')].filter(b=>!b.hidden).map(b=>Math.round(b.getBoundingClientRect().top));const v=document.getElementById('config-main-view');const m=document.querySelector('[data-cfg-tab-btn=meeting]');return {tabs:tops.length,meeting:!!m&&!m.hidden,rows:new Set(tops).size,mainScroll:v.scrollHeight-v.clientHeight};})()`);
    // 328 起设置按组分页：只渲染当前组「模型与账号」的子页（接入与默认模型、日常功能、PPT 功能、会议功能）
    assert.ok(tabsRow.tabs>=4&&tabsRow.meeting&&tabsRow.rows===1&&tabsRow.mainScroll<=1,'settings tabs on one row and #config-main-view does not scroll: '+JSON.stringify(tabsRow));
    assert.match(await c.eval(`document.querySelector('#cfg-meeting-section .config-section-label').textContent`),/不需要点保存/,'meeting group says changes apply without Save');
    await shot('m4-05-settings-meeting');
    const setSelect=(name,value)=>c.eval(`(()=>{const e=document.querySelector('#cfg-meeting-section [data-m=${name}]');e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    for(const [name,value] of [['interval','5'],['fast-model','fixture-fast']])await setSelect(name,value);
    await until('m3Fixture.current.autoIntervalMin===5 && m3Fixture.current.fastModel==="fixture-fast"','settings controls act on the current meeting');
    await until(`(()=>{const b=document.querySelector('#cfg-meeting-section [data-m=settings-status]');return !b.hidden&&b.textContent.includes('已生效')&&!b.dataset.tone;})()`,'settings status says applied');
    await c.eval(`m3Fixture.failControl='interval'`);await setSelect('interval','10');
    await until(`(()=>{const b=document.querySelector('#cfg-meeting-section [data-m=settings-status]');return b.dataset.tone==='error'&&b.textContent.includes('改不了')&&document.querySelector('#cfg-meeting-section [data-m=interval]').value==='5';})()`,'failed change is reported in place and rolled back');
    assert.equal(await c.eval('m3Fixture.current.autoIntervalMin'),5,'failed change leaves the meeting unchanged');
    await c.eval(`delete m3Fixture.failControl`);await shot('m4-05b-settings-meeting-error');
    await c.eval(`window.m3PrevTheme=document.documentElement.dataset.theme||'';document.documentElement.dataset.theme='dark'`);await _waitMs(300);
    assert.ok(await c.eval(`(()=>{const e=document.querySelector('#cfg-meeting-section [data-m=interval]'),bg=getComputedStyle(e).backgroundColor.match(/[0-9]+/g).map(Number);return bg[0]+bg[1]+bg[2]<3*128;})()`),'dark theme: meeting settings select uses a dark background');
    await shot('m4-05c-settings-meeting-dark');
    await c.eval(`if(window.m3PrevTheme)document.documentElement.dataset.theme=window.m3PrevTheme;else delete document.documentElement.dataset.theme`);
    await click('#config-close');await until(`document.getElementById('config-modal').classList.contains('hidden')`,'settings closed');
    await click('[data-m=more] > summary');await until(`document.querySelector('[data-m=more]').open`,'more reopened');
    await click('[data-act-local=toggle-transcript]');assert.ok(await c.eval(`document.querySelector('.company-meeting').dataset.hideTranscripts==='true'`));
    await click('[data-act-local=toggle-transcript]');await c.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await c.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    assert.ok(await c.eval(`!document.querySelector('[data-m=more]').open`));
    await click('[data-speed=fast]');await until('m3Fixture.current.speed==="fast"','speed');await click('[data-speed=normal]');await click('[data-speed=deep]');
    await click('[data-act=understand]');await until('document.querySelector(".company-meeting").dataset.thinking==="true"','thinking');
    await click('[data-aside-tab=chat]');
    await click('[data-m=quick-menu] > summary');await until(`document.querySelector('[data-m=quick-menu]').open`,'quick menu open');await click('.meeting-chat-speed > span');await until(`!document.querySelector('[data-m=quick-menu]').open`,'quick menu closes on outside click');
    await click('[data-m=quick-menu] > summary');await until(`document.querySelector('[data-m=quick-menu]').open`,'quick menu reopen');await c.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await c.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await until(`!document.querySelector('[data-m=quick-menu]').open`,'quick menu closes on Escape');
    await c.eval(`document.querySelector('[data-m=question]').value='下一步谁负责？'`);await click('[data-act=ask]');await until('!!document.querySelector("[data-m=chat-list] [data-answer]")','question in chat tab');await shot('04-thinking');
    assert.equal(await c.eval('document.querySelectorAll("[data-m=timeline] [data-answer]").length'),0,'questions stay out of the timeline');
    assert.ok(await c.eval('m3Fixture.current.job.kind==="understand" && m3Fixture.current.questionJob.kind==="question"'));
    await c.eval(`m3Fixture.current.answers[0].state='error';m3Fixture.current.answers[0].error='回答失败夹具';m3Fixture.current.questionJob.state='error';`);
    await until('!!document.querySelector("[data-retry-question]")','retry');await click('[data-retry-question]');await until('document.querySelector("[data-answer]").textContent.includes("王工")','retried answer');
    result.checks.push('More controls, speaker gender label and hint, Escape, transcript visibility, three speeds, parallel question UI and retry');
    await c.eval(`(()=>{m3Fixture.current.events.push(...Array.from({length:45},(_,n)=>({seq:200+n,kind:'transcript',at:30000+n*1000,track:'system',text:'回看位置验收 '+n})));m3Fixture.current.job=null;})()`);
    await until('document.querySelectorAll(".meeting-flow-event").length>45','long stream');
    await c.eval(`document.querySelector('[data-m=timeline]').scrollTop=100;window.m3Anchor=document.querySelector('[data-flow-key="event-200"]');window.m3AnchorTop=m3Anchor.getBoundingClientRect().top;`);
    await c.eval(`m3Fixture.current.events.push({seq:300,kind:'transcript',at:99000,track:'mic',text:'新增一句，不打断回看'});`);
    await until('!!document.querySelector("[data-flow-key=event-300]")','append');
    result.scroll = await c.eval(`({before:m3AnchorTop,after:m3Anchor.getBoundingClientRect().top,scrollTop:document.querySelector('[data-m=timeline]').scrollTop,scrollHeight:document.querySelector('[data-m=timeline]').scrollHeight,clientHeight:document.querySelector('[data-m=timeline]').clientHeight})`);
    assert.ok(Math.abs(result.scroll.after-result.scroll.before)<2,'preserve reading position: '+JSON.stringify(result.scroll));
    await click('[data-act-local=latest]');
    await c.eval('m3Fixture.current.events=m3Fixture.current.events.filter(e=>e.seq<200)');
    await until('document.querySelectorAll(".meeting-flow-event").length<20','remove scroll stress fixture');
    await click('[data-aside-tab=minutes]');
    await click('[data-act=pause]');await until('document.querySelector(".company-meeting").dataset.recording==="false"','pause animation');await shot('05-paused');
    await click('[data-act=pause]');await until('document.querySelector(".company-meeting").dataset.recording==="true"','resume animation');
    await c.eval(`Object.assign(m3Fixture.meetingHealth,{level:'warn',system:{memTotalGb:16,memUsedPct:null,memFreeGb:null,cpuPct:null},meeting:{memMb:null,cpuCores:null},parts:m3Fixture.meetingHealth.parts.map(p=>({...p,memMb:null,cpuCores:null}))})`);
    await click('[data-act=stop]');await until('document.querySelector(".company-meeting").dataset.phase==="review"','review');await click('[data-act-local=dismiss]');
    if(await c.eval(`document.querySelector('.meeting-viewer').classList.contains('is-expanded')`))await click('[data-act-local=expand-viewer]');
    await shot('06-review');await noOverflow();
    assert.ok(await c.eval(`(()=>{const v=document.querySelector('.meeting-footer [data-act=delete-video]'),m=document.querySelector('.meeting-footer [data-act=delete-meeting]');return v.getBoundingClientRect().width>0&&m.getBoundingClientRect().width>0&&!m.disabled&&m.getBoundingClientRect().bottom<=innerHeight;})()`),'delete actions sit at the bottom of the review page');
    await shot('m4-06-review-footer');
    await until(`!document.querySelector('[data-m=health-dot]').hidden`,'review health dot');await click('[data-act-local=health]');await until(`!document.querySelector('[data-m=health-panel]').hidden`,'review health panel');
    const ended=await c.eval(`document.querySelector('[data-m=health-panel]').innerText`);
    assert.ok(ended.includes('本场峰值小结')&&ended.includes('多占 920 MB')&&ended.includes('会议已结束')&&!ended.includes('—')&&!ended.includes('每 10 秒'),'review health panel shows the peak summary only: '+ended);
    await shot('m4-07-review-health-panel');await click('[data-act-local=health]');await until(`document.querySelector('[data-m=health-panel]').hidden`,'review health panel closed');
    await c.eval(`m3Fixture.current.events.push({seq:901,kind:'audio',asr:'pending'},{seq:902,kind:'audio',asr:'error'});m3Fixture.current.finalRequested=true;`);
    await until(`document.querySelector('[data-m=review-hero]').textContent.includes('还有 2 段语音')`,'pending speech');
    assert.ok(!await c.eval(`document.querySelector('[data-m=review-hero]').textContent.includes('纪要已生成')`),'draft cannot mask pending transcription');
    await shot('10-asr-waiting-1440');await c.send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});await noOverflow();await shot('11-asr-waiting-1280');
    await c.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await click('[data-m=review-hero] [data-act=install]');await until(`document.querySelector('[data-m=review-hero]').textContent.includes('下载识别模型')`,'installation progress');
    assert.ok(await c.eval(`document.querySelector('[data-m=review-hero] [data-act=install]').disabled`));
    await c.eval(`m3Fixture.asr={ready:true};`);await until(`!!document.querySelector('[data-m=review-hero] [data-act=retry-asr]')`,'ASR retry after install');
    await c.eval(`m3Fixture.current.events=m3Fixture.current.events.filter(e=>e.seq<900);`);
    await until(`document.querySelector('[data-m=review-hero]').textContent.includes('纪要整理中')`,'await final minutes');
    await c.eval(`m3Fixture.current.finalRequested=false;`);await until(`document.querySelector('[data-m=review-hero]').textContent.includes('纪要已生成')`,'final minutes');
    result.checks.push('pending/error audio stays visible despite draft; install progress, failed-chunk retry and final-minutes transition');
    assert.ok(await c.eval(`document.querySelector('.company-meeting').dataset.thinking==='false'`));
    assert.ok(await c.eval(`(()=>{const e=document.querySelector('.meeting-topbar [data-act=export]');return e&&e.classList.contains('primary')&&e.innerText.trim()==='导出纪要'&&e.getBoundingClientRect().width>80&&!e.disabled&&document.querySelectorAll('[data-act=export]').length===1;})()`),'review export is one visible text primary action in topbar');
    await click('[data-act=open-full]');await click('.meeting-topbar [data-act=export]');
    await until('m3Fixture.calls.filter(x=>x.channel==="company-assistant:meeting-export").length===2','review export');
    await click('[data-topic="2"]');await until('document.querySelector("[data-m=viewer-label]").textContent.includes("00:04")','topic evidence');
    await click('[data-find-ppt="1"]');await until('!!document.querySelector("[data-ppt-open]")','PPT lookup');await noOverflow();await shot('07-evidence');
    assert.ok(await c.eval(`document.querySelector('.meeting-slide').getBoundingClientRect().height>=140`),'evidence remains readable with candidate list');
    await c.send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});await noOverflow();
    await c.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await click('[data-m=more] > summary');await c.eval(`(()=>{const e=document.querySelector('[data-m=history]');e.value='fixture-old';e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await until('document.querySelector("[data-m=session-title]").textContent==="历史会议夹具"','history');assert.equal(await c.eval('document.querySelectorAll("[data-answer]").length'),0);
    await click('[data-act=new]');await until('document.querySelector(".company-meeting").dataset.phase==="idle"','new meeting');
    result.checks.push('scroll anchoring, answer expansion, recording/AI animation lifetimes, full recording/export, topic evidence, history and new meeting');
    result.calls=await c.eval('m3Fixture.calls.filter(c=>!c.channel.endsWith("meeting-status")&&!c.channel.endsWith("meeting-capture"))');
    result.passed=true;
  } catch(e) {
    result.error=e.stack;result.failureContext=result.lastCdpCall;
    if(e.logTail)result.launchLog=e.logTail;if(e.termination)result.launchTermination=e.termination;process.exitCode=1;
    await recordFailureTargets(result,hub);
    if(c){const previous=callContext;callContext={shot:'failure'};try{const shot=await c.send('Page.captureScreenshot',{format:'png'},{timeoutMs:5000});fs.writeFileSync(path.join(out,'failure.png'),Buffer.from(shot.data,'base64'));}catch(error){result.failureScreenshotError=error.message;}finally{callContext=previous;}}
  }
  finally {
    if(!result.passed||result.diagnosticLogError||result.diagnosticErrors?.length||result.malformedObservationCount)await recordFailureTargets(result,hub);
    if(c)await c.eval('clearInterval(window.m3DrawTimer);clearInterval(window.m3HeartbeatTimer);window.m3LongTaskObserver?.disconnect()',{timeoutMs:5000}).catch(error=>{result.cleanupEvalError=error.message;});
    try{if(hub)result.teardown=await gracefulQuit(hub,{captureDiagnostics:true});}catch(e){
      result.teardownError=e.message;result.teardownCdpOwnershipDiagnostics=e.cdpOwnershipDiagnostics;result.teardownChildState=e.childState;
      result.passed=false;process.exitCode=1;
      await recordFailureTargets(result,hub);
    }
    if(hub){
      diagnosticLog?.finish();
      const events=diagnosticLog?.events || [];
      try{fs.writeFileSync(path.join(out,'hub.log'),hub.log().join('\n'));fs.writeFileSync(path.join(out,'meeting-observations.json'),JSON.stringify(events,null,2));}
      catch(error){result.diagnosticLogError ||= error.message;}
      if(!result.passed)result.hubLogTail=hub.log().slice(-15);
      result.observationCount=events.length;result.lastHeartbeat=events.filter(e=>e.kind==='heartbeat').at(-1);
      result.mainEvents=events.filter(e=>!['heartbeat','step-before','step-after'].includes(e.kind));
      result.lastObservations=events.slice(-12);
    }
    if(result.diagnosticLogError||result.diagnosticErrors?.length||result.malformedObservationCount){result.passed=false;process.exitCode=1;}
    if(!result.passed&&hub){
      try{result.failureHubLog=fs.readFileSync(path.join(out,'hub-diagnostics.log'),'utf8');result.failureHubLogSource='hub-diagnostics.log';}
      catch(error){result.failureHubLogReadError=error.message;result.failureHubLog=hub.log().join('\n');result.failureHubLogSource='hub.log bounded fallback';}
    }
    if(c)await c.close();try{record();}catch(error){result.diagnosticLogError ||= error.message;result.passed=false;process.exitCode=1;}
    if(!result.passed&&result.failureHubLog!==undefined){console.log('[meeting-e2e-full-hub-log-begin] '+result.failureHubLogSource);console.log(result.failureHubLog);console.log('[meeting-e2e-full-hub-log-end]');}
    console.log(JSON.stringify({passed:result.passed,checks:result.checks,error:result.error,cpuRate:result.cpuRate,
      failedCdpCall:result.failedCdpCall,failureContext:result.failureContext,teardown:result.teardown,teardownError:result.teardownError,hubLogTail:result.hubLogTail,
      connectedTarget:result.connectedTarget,hubAtFailure:result.hubAtFailure,pageTargetsAtFailure:result.pageTargetsAtFailure,failureTargetQueryError:result.failureTargetQueryError,
      teardownCdpOwnershipDiagnostics:result.teardownCdpOwnershipDiagnostics,teardownChildState:result.teardownChildState,cleanupEvalError:result.cleanupEvalError,failureScreenshotError:result.failureScreenshotError,
      failureHubLogSource:result.failureHubLogSource,failureHubLogReadError:result.failureHubLogReadError,
      screenshotDiagnostics:result.screenshotDiagnostics,screenshotDiagnosticsDropped:result.screenshotDiagnosticsDropped,
      observationCount:result.observationCount,lastHeartbeat:result.lastHeartbeat,mainEvents:result.mainEvents,lastObservations:result.lastObservations,diagnosticErrors:result.diagnosticErrors,
      diagnosticLogError:result.diagnosticLogError,malformedObservationCount:result.malformedObservationCount,lastMalformedObservation:result.lastMalformedObservation}));
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
