'use strict';
const {CodexNativeSession}=require('../../codex-native-session');
const {transcriptCursor,transcriptTail}=require('../../codex-channel-transcript');
const screen=require('../screen');
function remember(ctx,key,value) {
  const descriptor=Object.getOwnPropertyDescriptor(ctx,key);
  if(!descriptor || descriptor.writable || descriptor.set)ctx[key]=value;
}
function isPtyReady(text) {
  text=screen.tailLines(text);
  // Codex 0.171 can replace the shortcut/context hint with its configured
  // model/effort/speed/workspace footer. A live prompt plus that footer is
  // equally ready; do not wait for an optional hint to flash during startup.
  // Only the final two screen lines can be this footer, never historical text.
  const modelFooter = /^\s*›(?:\s|$)/m.test(text)
    && /^\s*\S[^\n]*\s(?:none|minimal|low|medium|high|xhigh|max|ultra)(?:\s+(?:fast|standard))?\s+·\s+\S/m.test(screen.tailLines(text, 2));
  return !prelude(text) && !/Resuming session|^\s*loading\s*$/im.test(text)
    && (modelFooter || /(?:context left|for shortcuts)/i.test(text));
}
function ptyCommand(args) {
  const quote=value=>"'"+String(value).replace(/'/g,process.platform==='win32'?"''":"'\\''")+"'";
  return 'codex '+args.map(quote).join(' ');
}
function launchEnvironment(...sources) {
  const env={};
  for(const source of sources)for(const [key,value] of Object.entries(source || {})){
    const existing=process.platform==='win32' ? Object.keys(env).find(name=>name.toLowerCase()===key.toLowerCase()) : null;
    env[existing || key]=value;
  }
  return env;
}

// Windows paths in a TOML basic string would need doubled backslashes through
// PowerShell quoting; a TOML literal string keeps them verbatim. Reject the few
// characters that could break out of either quoting layer.
function sqliteHomeValue(home) {
  home=String(home);
  if(process.platform!=='win32')return JSON.stringify(home);
  if(/['"`$\r\n]/.test(home))throw Error('Codex 历史库目录含有不支持的字符');
  return "'"+home+"'";
}
function nativeId(info={}) {
  return info.codexThreadId || info.codexSid || info.nativeRuntime?.threadId || info.threadId || info.resumeId || null;
}
function pids(pid) {return Number.isSafeInteger(pid) && pid>0 ? [pid] : [];}
function structuredHandle(ctx) {return ctx.structured || ctx.handle?.codexAttachedSession || ctx.handle;}
function needsFreshThread(ctx, source, historyPath, resumeId, {allowLegacy=false}={}) {
  // An old structured handle may outlive the PTY's new conversation. Its
  // unused-thread proof only applies to that exact requested identity.
  if((resumeId ?? null)!==(source?.threadId ?? null))return false;
  if(typeof source?.canStartFreshThread==='function')return source.canStartFreshThread(historyPath);
  // Returning from PTY must never infer emptiness from a lingering lazy flag.
  if(!allowLegacy)return false;
  const unused=source?.hasNoTurnEvidence?.() || ctx.options?.lazyStart || ctx.info?.nativeRuntime?.connection==='unstarted';
  // Legacy hosts cannot prove who allocated a future path. Once a path was
  // recorded, its disappearance may mean archived history, never a new thread.
  return !!unused && !historyPath;
}
function structuredPids(ctx) {const handle=ctx?.handle ? structuredHandle(ctx) : ctx;return pids(handle?.entry?.client?.proc?.pid || handle?.pid);}
function ptyPids(ctx) {
  const handle=ctx && Object.hasOwn(ctx,'pty') ? ctx.pty : ctx?.handle || ctx;
  return [...new Set([...pids(handle?.pid),...pids(handle?.handle?.pid)])];
}
function prelude(screenText) {
  screenText=screen.tailLines(screenText);
  if(/Update available/i.test(screenText) && /esc skip|Skip until next version/i.test(screenText)){
    return {keys:'\x1b',maxRetries:1,delayMs:100};
  }
  return /(?:🔒|conversation is open in another app|already has an active writer)/i.test(screenText)
    ? {keys:'r',maxRetries:3,delayMs:500} : null;
}
function hotAttachFailure(ctx,error) {
  const turnActive=remoteTurnActive(ctx);
  return Object.assign(error,{hotAttachFailed:true,
    turnActive,coldFallbackAllowed:!turnActive});
}
function unsupportedInStructured(command) {
  return /^\/(?:login|logout|feedback|quit|exit|resume|fork)(?:\s|$)/i.test(String(command).trim());
}
async function startStructured(ctx,{resumeId}={}) {
  const source=structuredHandle(ctx);
  const historyPath=ctx.transcriptPath || source?.options?.resumePath || ctx.options?.resumePath
    || ctx.info?.codexTranscriptPath || ctx.info?.transcriptPath;
  const newThread=needsFreshThread(ctx,source,historyPath,resumeId);
  if(newThread)resumeId=undefined;
  if(ctx.relaunchStructured){
    // The host reloads persisted metadata. An absent resumeId alone would let
    // that saved, never-materialized ID win again during cold rollback.
    const handle=await ctx.relaunchStructured({resumeId,...(newThread ? {newThread:true} : {}),transport:ctx.transport || 'ws'});
    remember(ctx,'handle',handle);remember(ctx,'structured',handle);return handle;
  }
  const options={...ctx.options,transport:ctx.transport || 'ws',resumeId:resumeId || null,forkId:null,picker:false,resumeLatest:false,
    ...(resumeId ? {resumeId,forkId:null,picker:false,resumeLatest:false,lazyStart:false} : {})};
  const handle=ctx.createStructured ? await ctx.createStructured(options) : new CodexNativeSession(options);
  try {await handle.start();remember(ctx,'structured',handle);return handle;}
  catch(error){
    const client=handle.entry?.client;
    client?.close();await client?.waitForExit();handle.detach?.();handle.backstage?.close();
    throw error;
  }
}
async function stopStructured(ctx) {
  const handle=structuredHandle(ctx);
  if(!handle)return;
  const client=handle.entry?.client;
  if(handle.entry?.refs>1)throw Error('共享 Codex 进程不能冷接，请先使用独占会话');
  if(ctx.stopCurrent)return ctx.stopCurrent({timeoutMs:8000});
  if(client && !client.closed && handle.threadId) {
    if(['running','waiting'].includes(handle.runtime?.state)) {
      await handle.interrupt();await handle.idle(8000);
    }
    // Unsubscribe is cleanup, never proof that the writer lock was released.
    try {await handle.requestNative(client,'thread/unsubscribe',{threadId:handle.threadId},3000);}
    catch(error){handle.emit?.('diagnostic','退订失败，将以进程退出释放会话：'+error.message);}
    finally {client.close();await client.waitForExit();handle.detach();handle.backstage?.close();}
  }else if(client){client.close();await client.waitForExit();handle.detach();handle.backstage?.close();}
}
async function startPty(ctx,{resumeId,attach=false}={}) {
  const launch=ctx.startPty || ctx.relaunchPty;
  if(typeof launch!=='function')throw Error('缺少 Codex PTY 启动入口');
  const source=structuredHandle(ctx);
  const historyPath=ctx.transcriptPath || source?.options?.resumePath || ctx.options?.resumePath || ctx.info?.codexTranscriptPath || ctx.info?.transcriptPath;
  const newThread=needsFreshThread(ctx,source,historyPath,resumeId,{allowLegacy:true});
  if(attach && newThread)throw Error('Codex 尚无原生历史，需要冷接新终端');
  if(!resumeId && !newThread)throw Error('Codex 原生会话 id 缺失，未创建替代会话');
  if(!attach && !newThread && historyPath && !require('../../codex-transcript-parser').isUsableCodexRolloutPath(historyPath,resumeId)){
    throw Error('Codex 原生历史缺失或身份不匹配，未恢复替代会话');
  }
  let remote;
  if(attach) {
    source?.setTerminalAttached(true);
    try {remote=source?.entry?.client.remoteAttachment();if(!remote)throw Error('Codex 热接连接不可用');}
    catch(error){source?.setTerminalAttached(false);throw hotAttachFailure(ctx,error);}
  }
  try {
    const model=source?.options?.turnParams?.model || ctx.options?.turnParams?.model || ctx.info?.currentModel?.id;
    const effort=source?.options?.turnParams?.effort || ctx.options?.turnParams?.effort || ctx.info?.effort;
    const resolvedEnv=ctx.options?.env || source?.options?.env || {};
    const sqliteHome=ctx.options?.sqliteHome || source?.options?.sqliteHome || resolvedEnv.CODEX_SQLITE_HOME;
    const tuning=attach ? [] : [...(model ? ['--model',model] : []),
      ...(effort ? ['-c','model_reasoning_effort='+JSON.stringify(effort)] : []),
      ...(sqliteHome ? ['-c','sqlite_home='+sqliteHomeValue(sqliteHome)] : []),
      // Cold terminals on Windows need the same unelevated sandbox as native threads.
      ...(process.platform==='win32' ? ['-c','windows.sandbox="unelevated"'] : [])];
    // --remote already chooses the remote server; --no-daemon conflicts with
    // it in Codex 0.171. Hub owns updates, so suppress the startup update menu.
    const args=['-c','check_for_update_on_startup=false',...tuning,
      ...(newThread ? [] : [...(remote?.args || []),'resume',resumeId])];
    const hookEnv=attach ? {CLAUDE_HUB_SESSION_ID:'',CODEX_THREAD_ID:'',CODEX_SESSION_ID:''} : {};
    const env=launchEnvironment(process.env,resolvedEnv,{...(sqliteHome ? {CODEX_SQLITE_HOME:sqliteHome} : {}),
      TERM:'xterm-256color'},hookEnv,remote?.env);
    if(process.platform==='win32')require('../../../main/codex-windows-command').ensureCodexOnSessionPath(env);
    const handle=await launch({resumeId:newThread ? undefined : resumeId,newThread,attach,args,command:ptyCommand(args),model,effort,
      env,remoteUrl:remote?.url || null});
    ctx.log?.('handoff-model',{model:model || null,effort:effort || null});
    if(attach)handle.codexAttachedSession=source;
    // A new terminal has its own framebuffer/retry budget; never inherit the
    // previous process's readiness or lock banner.
    screen.trackPty(handle);
    remember(ctx,'preludeAttempts',0);
    remember(ctx,'handle',handle);remember(ctx,'pty',handle);return handle;
  }catch(error){if(attach){source?.setTerminalAttached(false);throw hotAttachFailure(ctx,error);}throw error;}
}
async function stopPty(ctx,{interrupt=false}={}) {
  const tui=ctx.pty || ctx.handle;
  if(!tui || tui.entry){
    const source=structuredHandle(ctx);
    if(source?.terminalAttached){
      source.setTerminalAttached(false);
      if(source.entry && !source.entry.client.closed)await source.reconcile();
    }
    return;
  }
  const source=tui.codexAttachedSession || ctx.structured;
  const attached=!!tui.codexAttachedSession;
  // Keep terminal approvals in the initiating TUI. Seeing a
  // mirrored request on the native connection does not prove it can migrate.
  // The controller defers until that turn ends; only explicit immediate return
  // may interrupt the native turn before disposing of the console.
  if(attached && source?.runtime?.terminalApprovalPending && !interrupt){
    throw Object.assign(Error('终端里有一个待确认的审批，确认后自动交回'),{notSent:true,deferUntilTurnEnd:true});
  }
  if(attached && interrupt && remoteTurnActive({structured:source})){
    await source.interrupt();
    await source.idle(8000);
  }
  if(ctx.stopPty && (!attached || ptyPids(tui).length)){
    if(await ctx.stopPty(tui,{interrupt:false})===false)throw Error('Codex TUI 进程尚未退出');
  }else if(!attached && ctx.stopCurrent){
    await ctx.stopCurrent({timeoutMs:8000});
  }else if(!attached && ctx.sessionId){
    throw Error('缺少冷接移交退出入口，逻辑会话仍保留');
  }else {
    const roots=ptyPids(tui);
    const owned=tui.handle || tui;
    if(owned.onExit && owned.kill){
      // A ConPTY may not have published its PID yet. Its owned handle can
      // terminate the TUI; Ctrl-C would instead interrupt the remote AI turn.
      // The owned console handle also avoids a global taskkill /T enumeration.
      await new Promise((resolve,reject)=>{
        let subscription;
        const cleanup=()=>{clearTimeout(timer);subscription?.dispose();};
        const timer=setTimeout(()=>{cleanup();reject(Error('Codex TUI 尚未确认退出'));},8000);
        subscription=owned.onExit(()=>{cleanup();resolve();});
        try {owned.kill();}
        catch(error){cleanup();reject(error);}
      });
    }else if(roots.length && ctx.killTree){
      // Legacy hosts without a registered console handle own their cleanup.
      for(const pid of roots)if(await ctx.killTree(pid,{timeoutMs:8000})===false)throw Error('Codex TUI 进程尚未退出');
    }else throw Error('缺少 Codex PTY 进程树退出入口，终端仍保留');
  }
  // The callback must resolve only after the TUI process has exited.
  screen.disposePty(tui);
  remember(ctx,'pty',null);
  if(tui.codexAttachedSession && ctx.relaunchStructured && ctx.structured!==source){
    const restored=await ctx.relaunchStructured({restoreHandle:source,resumeId:source.threadId});
    if(restored!==source)throw Error('Codex 热接返回了不同结构化句柄');
    remember(ctx,'handle',restored);
  }
  source?.setTerminalAttached(false);
  if(source?.entry && !source.entry.client.closed)await source.reconcile();
}
async function ready(ctx,channel) {
  try {return await readyChannel(ctx,channel);}
  catch(error){
    if(channel==='pty-attached' || ctx.pty?.codexAttachedSession)throw hotAttachFailure(ctx,error);
    throw error;
  }
}
async function readyChannel(ctx,channel) {
  const attached=channel==='pty-attached' || !!ctx.pty?.codexAttachedSession;
  if(ctx.pty || channel==='pty' || channel==='pty-attached') {
    if(ctx.waitPtyReady){
      // The controller alone handles startup keys, including late overlays.
      // Never run a second retry loop alongside _readyWithPrelude.
      return ctx.waitPtyReady({timeoutMs:attached?10000:30000,isReady:isPtyReady,prelude:null});
    }
    if(!ctx.screenText)throw Error('缺少 Codex PTY 就绪确认入口');
    const deadline=Date.now()+(attached?10000:30000);
    while(Date.now()<deadline){
      if(isPtyReady(ctx.screenText()))return;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    throw Error('Codex TUI 尚未就绪');
  }
  const handle=structuredHandle(ctx);
  if(!handle)throw Error('Codex 结构化会话尚未启动');
  await handle.start();
  if(handle.runtime?.connection!=='connected')throw Error('Codex 结构化连接尚未就绪');
}
function remoteTurnActive(ctx) {return ['running','waiting','submitting'].includes(structuredHandle(ctx)?.runtime?.state);}
function terminalApprovalPending(ctx) {return !!structuredHandle(ctx)?.runtime?.terminalApprovalPending;}
async function waitRemoteTurnDone(ctx,{timeoutMs=1000}={}) {
  const handle=structuredHandle(ctx);
  const canReturn=()=>!remoteTurnActive(ctx) || handle?.runtime?.state==='waiting'
    || !!handle?.runtime?.requests?.length || handle?.runtime?.terminalApprovalPending;
  if(!handle || canReturn())return true;
  // Do not retain the controller's serial lock while a user must approve, or
  // forever while an AI turn runs. Native terminalTurnDraining guards ordinary
  // sends after the card is active; approvals are no longer gated by handoff.
  if(typeof handle.on!=='function')return handle.idle(timeoutMs).then(()=>true,()=>false);
  return new Promise(resolve=>{
    let timer;
    const finish=value=>{clearTimeout(timer);handle.off('state',check);resolve(value);};
    const check=()=>{if(canReturn())finish(true);};
    timer=setTimeout(()=>finish(false),timeoutMs);
    handle.on('state',check);check();
  });
}
module.exports={kind:'codex',hotAttach:true,nativeId,structuredPids,ptyPids,startStructured,stopStructured,
  startPty,stopPty,prelude,ready,transcriptCursor,transcriptTail,remoteTurnActive,terminalApprovalPending,waitRemoteTurnDone,unsupportedInStructured};
