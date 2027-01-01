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
  if (config.retryProvider) guardTransportRetry(ctx, config.retryProvider);
  const questions=await loadQuestions(config.dshEntry);
  ctx.inject(['planMode'], scope => {
    install(scope, process);
    if (questions?.apply) scope.plugin(questions,{mode:'timed', timeout:-1});
  });
}

export function guardTransportRetry(ctx, provider, sleep = delay) {
  const started = new WeakSet();
  const retries = new WeakMap();
  ctx.on('agent/assistant-stream', ({agent, frame}) => {
    if (frame.type === 'start') started.delete(agent);
    if (frame.chunk?.type === 'text-delta' && frame.chunk.text) started.add(agent);
  }, {global:true});
  async function check({agent, turn, step, config, provider: source, reason, failure = reason?.failure, signal}, next) {
    if ((source ?? config?.provider) !== provider || !['TRANSPORT','TIMEOUT'].includes(failure?.code)) return next();
    // A generic timeout can also mean the server is already processing the request.
    if (failure.code === 'TIMEOUT' && !/\b(?:UND_ERR_CONNECT_TIMEOUT|connect(?:ion)? (?:timeout|timed out|ETIMEDOUT))\b/i.test(failure.message)) return;
    // Some OpenAI-compatible servers report a 4xx using transport wording.
    if (started.has(agent) || signal?.aborted || (failure.status >= 400 && failure.status < 500)
        || /^\s*(?:HTTP\s+)?4\d\d\b/i.test(failure.message)) return;
    if (reason?.kind === 'aborted') return;
    const last = retries.get(agent);
    const count = last && last.turn === turn && last.step === step ? last.count : 0;
    if (count >= 3) return;
    retries.set(agent,{turn,step,count:count+1});
    // Match DSH's 500/1000/2000 ms backoff with 10% jitter. DSH reissues
    // the same model step; never submit the user prompt a second time.
    try {
      await sleep(500 * 2 ** count * (0.9 + 0.2 * Math.random()), undefined, {signal});
    } catch (error) {
      if (signal?.aborted) return;
      throw error;
    }
    if (!signal?.aborted && !started.has(agent)) return {kind:'retry'};
  }
  // DSH 0.2 reports errors only; 0.4 reports every completed attempt.
  for (const event of ['agent/request-error','agent/request-finish'])
    ctx.on(event, check, {global:true, prepend:true});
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
  function disconnect() {
    hints.clear();
    for (const {controller} of compactions.values()) controller.abort();
    compactions.clear();
    for (const finish of pending.values()) finish(null);
  }
  function message(m) {
    if (m?.hub !== 'dsh-plan') return;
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
