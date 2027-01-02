// Separate Node IPC keeps review responses out of the model's text and ACP stdio.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
export const name = 'hub-dsh-plan';
export const inject = ['agents'];

// Keep module lookup out of the long-lived Hub process. The optional
// question tool lives beside DSH, including inside the desktop archive.
export async function loadQuestions(entry) {
  if (!entry) return;
  try {
    const target=createRequire(entry).resolve('@deepseek-ai/dsh-tool-ask-user');
    return await import(pathToFileURL(target).href);
  } catch (error) {
    if (!['MODULE_NOT_FOUND','ERR_MODULE_NOT_FOUND','ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code))
      console.warn('DSH 提问工具不可用，将使用文字提问');
  }
}

export async function apply(ctx, config = {}) {
  if (typeof process.send !== 'function') return;
  if (config.retryProvider) guardTransportRetry(ctx, config.retryProvider, delay, config.retryAfterTextOnly,
    (agent,seconds,waiting) => {
      if (!process.connected || !agent?.id || agent.session?.header?.origin === 'subagent') return;
      process.send({hub:'dsh-plan',type:'rateLimit',sessionId:String(agent.id),seconds,waiting},
        error=>{ if (error) console.warn('DSH 限流提示未送达',error.code); });
    });
  // Never let an optional module's rejection dispose the retry hooks above.
  const questions=await loadQuestions(config.dshEntry).catch(() => {
    console.warn('DSH 提问工具不可用，将使用文字提问');
  });
  ctx.inject(['planMode'], scope => {
    install(scope, process);
    if (questions?.apply) scope.plugin(questions,{mode:'timed', timeout:-1});
  });
}

export function guardTransportRetry(ctx, provider, sleep = delay, afterTextOnly = false, notify) {
  const attempts = new WeakMap();
  const retries = new WeakMap();
  ctx.on('agent/assistant-stream', ({agent, frame}) => {
    if (frame.type === 'start') attempts.set(agent, {id:frame.attemptId, turn:frame.turn, step:frame.step});
    const attempt = attempts.get(agent);
    if (attempt && frame.chunk?.type === 'text-delta' && /\S/.test(frame.chunk.text || '')) attempt.hasText=true;
  }, {global:true});
  async function check({agent, turn, step, config, provider: source, reason, failure = reason?.failure, signal}, next) {
    if ((source ?? config?.provider) !== provider || !failure) return next();
    // The proxy handles its own HTTP policy. Direct providers use DSH's
    // retry classes and share a single per-step budget with disconnects.
    const http = !afterTextOnly && ['RATE_LIMIT','SERVER'].includes(failure.code);
    if (!http && !['TRANSPORT','TIMEOUT'].includes(failure.code)) return next();
    // Upstream proxies already retry before any content. Join only a
    // recovery series that started after visible text in this model step.
    const last = retries.get(agent);
    const count = last && last.turn === turn && last.step === step ? last.count : 0;
    const attempt = attempts.get(agent);
    const hasText = attempt?.hasText && (attempt.turn == null || attempt.turn === turn)
      && (attempt.step == null || attempt.step === step);
    if (afterTextOnly && !hasText && !count) return next();
    // A generic timeout can also mean the server is already processing the request.
    if (failure.code === 'TIMEOUT' && !/\b(?:UND_ERR_CONNECT_TIMEOUT|connect(?:ion)? (?:timeout|timed out|ETIMEDOUT))\b/i.test(failure.message)) return;
    // Some OpenAI-compatible servers report a 4xx using transport wording.
    const status = Number(failure.status ?? /^\s*(?:HTTP\s+)?([45]\d\d)\b/i.exec(failure.message)?.[1]);
    if (status >= 400 && status < 500 && !(http && status === 429)) return;
    if (((hasText || afterTextOnly) && failure.code === 'TIMEOUT') || signal?.aborted) return;
    if (reason?.kind === 'aborted' || (failure.code==='TRANSPORT' && /\b(?:timed? out|timeout)\b/i.test(failure.message))) return;
    const hint = failure.providerRetryAfterMs;
    const useHint = Number.isFinite(hint) && hint > 0;
    const limited = http && (failure.code === 'RATE_LIMIT' || status === 429) && useHint;
    if (limited && hint > 60000) {
      notify?.(agent, Math.ceil(hint / 1000), false);
      return;
    }
    if (count >= 3 || (!limited && useHint && hint > 10000)) return;
    retries.set(agent,{turn,step,count:count+1});
    if (hasText) ctx.emit?.('hub/dsh-regenerating',{agent,attemptId:attempt.id});
    // Match DSH's 500/1000/2000 ms backoff with 10% jitter. DSH reissues
    // the same model step; never submit the user prompt a second time.
    if (limited) notify?.(agent, Math.ceil(hint / 1000), true);
    try {
      await sleep(useHint ? hint : 500 * 2 ** count * (0.9 + 0.2 * Math.random()), undefined, {signal});
    } catch (error) {
      if (signal?.aborted) return;
      throw error;
    } finally {
      if (limited) notify?.(agent, 0, false);
    }
    if (!signal?.aborted) return {kind:'retry'};
  }
  // DSH 0.2 reports errors only; 0.4 reports every completed attempt.
  for (const event of ['agent/request-error','agent/request-finish'])
    ctx.on(event, check, {global:true, prepend:true});
}

function forkSource(ctx, sessionId) {
  const session = ctx?.sessions?.get(sessionId);
  if (!session || session.id !== sessionId || session.header?.origin === 'subagent'
      || typeof session.snapshotEvents !== 'function' || typeof ctx.sessions.flush !== 'function'
      || typeof session.data?.fork !== 'function') return;
  return session;
}

// The native journal also contains tool and automatic goal steps. The Hub
// turn index is not a position in that journal.
export async function forkNative(ctx, sessionId, messageId) {
  const source=forkSource(ctx,sessionId);
  const idle=()=>source && ctx.agents.get(sessionId)?.status==='idle' && ctx.sessions.get(sessionId)===source;
  if(!idle() || !messageId) throw new Error('unavailable');
  await ctx.sessions.flush(source);
  if(!idle()) throw new Error('busy');
  const events=source.snapshotEvents();
  const i=events.findIndex(e=>e.type==='assistant/message' && e.data?.message?.id===messageId);
  if(i<0) throw new Error('missing');
  let seq;
  for(let j=i+1;j<events.length;j++){
    const event=events[j];
    if(event.type==='turn/start'||event.type==='assistant/message') break;
    if(event.type==='turn/end'){seq=event.seq;break;}
  }
  if(!Number.isSafeInteger(seq)) throw new Error('incomplete');
  // Keep the same UUID format as ACP session/new so a child can branch again.
  const child=randomUUID();
  // sessions.fork creates an active child with parentSession, which ACP
  // refuses to resume. Only the detached journal fork is a usable capability.
  const data=await source.data.fork(child,{at:seq});
  try { await data.flush(); } finally { await data.close(); }
  return child;
}

export function install(ctx, channel) {
  // Deferred MCP indexes may omit descriptions. Keep one snapshot per root
  // session, never a host-wide prompt or a live view of the configuration.
  const hints=new Map();
  ctx.inject?.(['systemPrompt'], scope => {
    scope.systemPrompt.section({
      name:'hub:mcp-services',order:500,interpolate:false,
      text:({agent})=>{
        const session=agent?.session;
        if(!session || session.header?.origin==='subagent')return '';
        return hints.get(String(session.id))?.text || '';
      }
    });
  });
  let questionService;
  ctx.inject?.(['userQuestions'], scope => {
    questionService=scope.userQuestions;
    scope.effect(()=>()=>{questionService=undefined;});
  });
  const compactions = new Map();
  // Older runtimes may have plan mode but no manual compaction service.
  let compressor;
  ctx.inject?.(['compaction'], scope => {
    compressor=scope.compaction;
    scope.effect(()=>()=>{compressor=undefined;});
  });
  const pending = new Map();
  // Only an open root turn can receive steering. The token prevents a delayed
  // click from waking an idle agent or injecting into its next turn.
  const turns = new Map();
  // DSH restores inbox splices from its own journal before it drives the
  // agent. Hub retains these drafts separately and never replays them.
  ctx.on('agent/created', ({agent}) => {
    if (agent.session?.header?.origin === 'subagent') return;
    try {
      const inbox=agent.inbox;
      if (typeof inbox?.remove !== 'function') return;
      for (const m of [...(inbox.nextStep || []), ...(inbox.nextTurn || [])]) {
        if (typeof m.id !== 'string' || !m.id.startsWith('hub-steer:')) continue;
        try { inbox.remove(m.id); }
        catch { console.warn('DSH 未能清理一条遗留插话，请先核对对话'); }
      }
    } catch { console.warn('DSH 未能检查遗留插话，请先核对对话'); }
  }, {global:true});
  ctx.on('session/event', (session, event) => {
    const sessionId = String(session.id);
    if (session.header?.origin === 'subagent') return;
    // ACP stdout and Node IPC are independent. Carry only the identity of
    // the last ordered update, never the assistant's text, into the receipt.
    const run=runs.get(sessionId);
    if (run?.agent.session===session) {
      const message=event.data?.message;
      if (event.type==='assistant/message' && message?.id) {
        const count=message.content.filter(b=>b.type==='text' && b.text).length;
        if (count) run.tail={messageId:message.id,count};
      } else if (event.type==='tool/result' && message?.toolCallId) run.tail={toolCallId:message.toolCallId};
    }
    if (event.type === 'turn/start') {
      const agent = ctx.agents.get(sessionId);
      if (typeof agent?.steer !== 'function' || typeof agent.inbox?.remove !== 'function' || !Array.isArray(agent.inbox.nextTurn) || !Array.isArray(agent.inbox.nextStep)) return;
      const token = randomUUID();
      turns.set(sessionId,{agent, token, ids:new Set(), written:new Set()});
      send({type:'running', sessionId, token, at:Date.now()});
      return;
    }
    const turn = turns.get(sessionId);
    if (!turn) return;
    const {ids, token, agent} = turn;
    // Inbox claim can roll back. Even user/message precedes the model call.
    // Acknowledge only once a reply for that same step has been committed.
    if (event.type === 'step/start') {
      turn.step = event.data.step;
      turn.number = event.data.turn;
      turn.written.clear();
    }
    if (event.type === 'user/message' && ids.has(event.data.id)) {
      turn.written.add(event.data.id);
      // The native journal now supplies this message on every continuation,
      // even if the current model response is aborted. Never offer to resend.
      send({type:'recorded',sessionId,token,id:event.data.id});
    }
    if (event.type === 'assistant/message' && !event.data.interrupted &&
        turn.step !== undefined && event.data.turn === turn.number && event.data.step === turn.step) {
      for (const id of turn.written) {
        ids.delete(id);
        send({type:'read', sessionId, token, id});
      }
      turn.written.clear();
    }
    if (event.type === 'turn/end') {
      turns.delete(sessionId);
      // session/event runs inside append(). inbox.remove itself appends a
      // splice, so wait until the current synchronous append has returned.
      queueMicrotask(() => {
        try {
          for (const id of ids) agent.inbox.remove(id);
          send({type:'ended', sessionId, token});
        } catch {
          send({type:'cleanupFailed', sessionId, token});
        }
      });
    }
  }, {global:true});
  const send = data => {
    if (!channel.connected) return;
    channel.send({ hub:'dsh-plan', ...data }, error => { if (error) disconnect(); });
  };
  let forkContext;
  ctx.inject?.(['sessions'], scope=>{
    forkContext=scope;
    send({type:'forkReady'});
    scope.effect(()=>()=>{if(forkContext===scope)forkContext=undefined;});
  });
  // Built-in tools run outside the gateway. A successful intervening edit,
  // command, etc. makes the next external call a new sequence.
  ctx.on('tools/post-execute', (exec, result, next) => {
    const session=exec.agent?.session;
    if(session?.id && session.header?.origin!=='subagent' && exec.parent===undefined &&
       !result.isError && exec.name && !exec.name.startsWith('mcp__hubtools__')){
      send({type:'otherTool',sessionId:String(session.id)});
    }
    return next();
  }, {global:true});
  // The native driver owns continuation. Keep the card open until its last
  // round is idle, including the final answer after update_goal.
  const runs=new Map();
  let domain;
  ctx.inject?.(['commands','goals'], scope=>{
    domain=scope;
    send({type:'goalReady'});
    scope.effect(()=>()=>{domain=undefined;for (const run of runs.values()) goalError(run);});
  });
  function goalState(run,settled=false) {
    if (runs.get(run.sessionId)!==run || run.starting) return;
    const {agent,id,sessionId}=run;
    if (!domain || ctx.agents.get(sessionId)!==agent) return goalError(run);
    const goal=domain.goals.get(agent);
    const phase=goal?.phase==='active' && goal.activation!=='armed'?'paused':goal?.phase || 'none';
    if (phase!=='active' && agent.status!=='idle') return;
    if (phase==='active') run.armed=true;
    const children=run.armed && phase!=='active' && !settled && !run.stopping && !run.failed
      ? ctx.get?.('subagents') : null;
    // Both versions return true after joining work: recheck the parent.
    const wait=children?.waitForTreeWork ?? children?.waitForChildren;
    if (wait) {
      if (run.draining) return;
      run.draining=true;
      const seq=agent.session.seq;
      Promise.resolve().then(()=>wait.call(children,agent)).then(joined=>{
        run.draining=false;
        goalState(run,!joined && agent.session.seq===seq);
      }).catch(()=>goalError(run));
      return;
    }
    if (phase!=='active') runs.delete(sessionId);
    send({type:'goalState',sessionId,id,phase,reason:goal?.blockedReason?.code,tail:run.tail,failed:!!run.failed,objective:goal?.objective || ''});
  }
  function goalError(run) {
    if (runs.get(run.sessionId)!==run) return;
    runs.delete(run.sessionId);
    send({type:'goalState',sessionId:run.sessionId,id:run.id,phase:'error'});
  }
  function goalChanged({agent}) {
    const run=runs.get(String(agent.session.id));
    if (run?.agent===agent) setImmediate(()=>{try{goalState(run);}catch{goalError(run);}});
  }
  ctx.on('goal/changed',goalChanged,{global:true});
  ctx.on('goal/activation-changed',goalChanged,{global:true});
  ctx.on('agent/disposed',({agent})=>{
    const run=runs.get(String(agent.session.id));
    if (run?.agent===agent) goalError(run);
  },{global:true});
  ctx.on('agent/status',goalChanged,{global:true});
  ctx.on('agent/error',({agent})=>{
    const run=runs.get(String(agent.session.id));
    if (run?.agent!==agent || run.stopping) return;
    run.failed=true;
    setImmediate(()=>{if (runs.get(run.sessionId)===run) stopGoal(run);});
  },{global:true});
  function stopGoal(run,clear=false) {
    const {agent,sessionId}=run;
    run.stopping=true;
    run.clear ||= clear;
    run.controller.abort();
    if (!domain || ctx.agents.get(sessionId)!==agent) return goalError(run);
    try {
      const g=domain.goals.get(agent);
      if (g && g.phase==='active') domain.goals.pause(agent,{id:g.id,revision:g.revision});
      const paused=domain.goals.get(agent);
      if (run.clear && paused) domain.goals.clear(agent,{id:paused.id,revision:paused.revision});
      if (agent.status==='running') agent.cancel({kind:'user'});
      goalState(run);
    } catch { goalError(run); }
  }
  function inspectGoal({sessionId,id,cancelled}) {
    const agent=ctx.agents.get(sessionId);
    const run={sessionId,id,agent,controller:new AbortController()};
    try {
      const goal=domain && agent && agent.session.header?.origin!=='subagent' && domain.goals.get(agent);
      if (goal?.phase!=='active' || goal.activation!=='armed' || runs.has(sessionId)) {
        send({type:'goalState',sessionId,id,phase:'unchanged'});
        return;
      }
      runs.set(sessionId,run);
      if (cancelled) stopGoal(run);
      else goalState(run);
    } catch {
      if (runs.get(sessionId)===run) goalError(run);
      else send({type:'goalState',sessionId,id,phase:'error'});
    }
  }
  async function startGoal({sessionId,id,line}) {
    const agent=ctx.agents.get(sessionId);
    if (!domain || !agent || agent.session.header?.origin==='subagent' || runs.has(sessionId)
        || !/^\/goal(?:\s|$)/.test(line)) {
      send({type:'goalState',sessionId,id,phase:'error'});return;
    }
    const run={sessionId,id,agent,controller:new AbortController(),starting:true};
    runs.set(sessionId,run);
    try {
      const result=await domain.commands.execute(agent,line,[],run.controller.signal);
      run.starting=false;
      if (run.stopping) return stopGoal(run);
      if (result?.result?.kind!=='success') return goalError(run);
      goalState(run);
    } catch {
      run.starting=false;
      if (run.stopping) stopGoal(run);
      else goalError(run);
    }
  }
  function disconnect() {
    for (const run of runs.values()) stopGoal(run);
    runs.clear();
    hints.clear();
    for (const {controller} of compactions.values()) controller.abort();
    compactions.clear();
    for (const finish of pending.values()) finish(null);
  }
  function message(m) {
    if (m?.hub !== 'dsh-plan') return;
    if (m.type==='forkProbe' || m.type==='forkAt') {
      const {id,sessionId}=m;
      const reply=value=>send({type:'forkResult',id,sessionId,value});
      if(m.type==='forkProbe') reply(!!forkSource(forkContext,sessionId));
      else void forkNative(forkContext,sessionId,m.messageId).then(reply,()=>reply(false));
      return;
    }
    if (m.type==='goalSnapshot') {
      const agent=ctx.agents.get(m.sessionId);
      const goal=agent && domain?.goals.get(agent);
      if (goal) send({...m,phase:goal.phase==='active'?'paused':goal.phase,objective:goal.objective});
      return;
    }
    if (m.type==='goalInspect') { inspectGoal(m); return; }
    if (m.type==='goal') { void startGoal(m); return; }
    if (m.type==='goalStop') {
      const run=runs.get(m.sessionId);
      if (run?.id===m.id) stopGoal(run,m.clear===true);
      return;
    }
    if(m.type==='services'){
      const {sessionId,id,text}=m;
      if(!text){
        if(hints.get(sessionId)?.id===id)hints.delete(sessionId);
      }else{
        hints.set(sessionId,{id,text});
        send({type:'receipt',id,sessionId,ok:true});
      }
      return;
    }
    if (m.type === 'abortCompact') {
      const task=compactions.get(m.id);
      if (task && task.sessionId===m.sessionId) task.controller.abort();
      return;
    }
    if (m.type === 'compact') {
      const {id,sessionId}=m;
      const controller=new AbortController();
      compactions.set(id,{sessionId,controller});
      Promise.resolve().then(async()=>{
        const agent=ctx.agents.get(sessionId);
        if (!agent || agent.session.header?.origin==='subagent' || !compressor?.compactNow) return -1;
        const result=await compressor.compactNow(agent,controller.signal,id);
        return result===null ? 0 : result.shadowedSeqs.length;
      }).catch(()=>-1).then(count=>{
        if (compactions.delete(id)) send({type:'compacted',sessionId,id,count});
      });
      return;
    }
    if (m.type === 'steer') {
      const {id, sessionId, token, text} = m;
      const turn = turns.get(sessionId);
      if (turn && turn.token === token && turn.agent.status === 'running'
          && ctx.agents.get(sessionId) === turn.agent && typeof text === 'string' && text.trim()) {
        turn.ids.add(id);
        try {
          turn.agent.steer({id,role:'user',content:[{type:'text',text}],source:{kind:'user'}});
          // A cancelled turn may divert input to the next turn. Never allow
          // a second automatic delivery after returning a draft to the user.
          if (!turn.agent.inbox.nextTurn.some(item=>item.id===id)) return;
        } catch {
          // A failed append can leave a partially enqueued message.
        }
        try { turn.agent.inbox.remove(id); }
        catch {
          send({type:'cleanupFailed',sessionId,token});
          return;
        }
        turn.ids.delete(id);
      }
      send({type:'rejected',id,sessionId,token});
      return;
    }
    if (m.type === 'answer') return pending.get(m.id)?.(m);
    if (m.type !== 'set' || typeof m.active !== 'boolean') return;
    const { id, sessionId } = m;
    let ok = false;
    try {
      const agent = ctx.agents.get(sessionId);
      if (agent && agent.session.header?.origin !== 'subagent') {
        ctx.planMode.set(agent, m.active);
        ok = ctx.planMode.get(agent).active === m.active;
      }
    } catch { /* No task is submitted when the native service cannot switch. */ }
    send({type:'receipt', id, sessionId, ok});
  }
  channel.on('message', message);
  channel.once('disconnect', disconnect);
  channel.channel?.unref();
  ctx.on('user-questions/request', (request, next) => {
    const q = request.questions?.length === 1 && request.questions[0];
    const session = request.agent?.session;
    if (session && session.header?.origin !== 'subagent' && channel.connected &&
        request.questions?.length && request.questions.every(item => !item.intent)) {
      const id=randomUUID(), sessionId=String(session.id);
      return new Promise((resolve,reject) => {
        const abort=()=>finish(null);
        // Keep the original turn while this UI owns the native timed wait.
        // DSH suspends its countdown until the attached stream closes.
        const hold=new AbortController();
        function finish(m) {
          if (!pending.has(id) || (m && m.sessionId !== sessionId)) return;
          pending.delete(id);
          hold.abort();
          request.signal?.removeEventListener('abort',abort);
          if (!m) send({type:'cancelled',id,sessionId});
          if (!m?.answers || request.signal?.aborted)
            return reject(new Error('用户提问已取消'));
          resolve({answers:m.answers});
        }
        pending.set(id,finish);
        if (request.signal?.aborted) return abort();
        request.signal?.addEventListener('abort',abort,{once:true});
        if (request.wait?.timed) {
          const attach=async()=>{
            for await (const frame of questionService.attachWait(request.agent,request.wait.callId,hold.signal)) {
              if (hold.signal.aborted) return;
              // Draining the stream keeps the claim alive until the answer.
            }
            if (!hold.signal.aborted) abort();
          };
          attach().catch(abort);
        }
        send({type:'question',id,sessionId,questions:request.questions});
      });
    }
    if (!session || session.header?.origin === 'subagent' || q?.intent?.kind !== 'plan-review'
        || !channel.connected || !q.intent.approve || !q.detail) return next();
    const id = randomUUID(), sessionId = String(session.id);
    return new Promise((resolve, reject) => {
      const abort = () => { finish(null); send({type:'cancelled', id, sessionId}); };
      function finish(m) {
        if (m && m.sessionId !== sessionId) return;
        pending.delete(id);
        request.signal?.removeEventListener('abort', abort);
        if (!m || request.signal?.aborted || !['approve','discuss'].includes(m.decision))
          return reject(new Error('计划确认已取消'));
        const discuss = q.options?.find(option => option.label !== q.intent.approve)?.label;
        const answer = m.decision === 'approve' ? {selected:[q.intent.approve]}
          : {selected:discuss ? [discuss] : [], custom:String(m.feedback || '')};
        resolve({answers:[{id:q.id, ...answer}]});
      }
      if (request.signal?.aborted) return abort();
      pending.set(id, finish);
      request.signal?.addEventListener('abort', abort, {once:true});
      send({type:'review', id, sessionId, plan:q.detail});
    });
  });
  ctx.effect(() => () => {
    channel.off('message', message);
    channel.off('disconnect', disconnect);
    disconnect();
  });
}
