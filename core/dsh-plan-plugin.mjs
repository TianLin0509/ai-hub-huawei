// Separate Node IPC keeps review responses out of the model's text and ACP stdio.
import { randomUUID } from 'node:crypto';
export const name = 'hub-dsh-plan';
export const inject = ['agents'];

export function apply(ctx) {
  if (typeof process.send !== 'function') return;
  ctx.inject(['planMode'], scope => install(scope, process));
}

export function install(ctx, channel) {
  const pending = new Map();
  const send = data => {
    if (!channel.connected) return;
    channel.send({ hub:'dsh-plan', ...data }, error => { if (error) disconnect(); });
  };
  function disconnect() {
    for (const finish of pending.values()) finish(null);
  }
  function message(m) {
    if (m?.hub !== 'dsh-plan') return;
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
