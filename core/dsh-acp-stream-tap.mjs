// Read-only stream tap for the structured-channel DSH ACP host.
// DSH ACP only publishes committed session events (one whole agent_message_chunk
// per assistant message), so the card cannot show text as it is generated.
// This extension copies the native assistant stream frames of root agents to a
// JSONL file; the Hub routes them by session id and shows them as live text until
// the committed ACP message replaces it. It never touches stdin, tools or decisions.
import fs from 'node:fs';
export const name = 'hub-dsh-acp-stream-tap';
export const inject = ['agents'];
const MAX_BYTES = 64 * 1024 * 1024;
export function apply(ctx) {
  const file = process.env.AI_HUB_DSH_STREAM_LOG;
  if (!file) return;
  let written = 0;
  const append = row => {
    if (written > MAX_BYTES) return;
    const line = JSON.stringify(row) + '\n';
    written += line.length;
    try { fs.appendFileSync(file, line); } catch { /* live text is best effort; the committed ACP message stays authoritative */ }
  };
  ctx.on('hub/dsh-regenerating', ({agent,attemptId}) => {
    if (agent && agent.session?.header?.origin !== 'subagent')
      append({ type:'stream',sessionId:String(agent.id),at:Date.now(),frame:{type:'regenerating',attemptId} });
  }, {global:true});
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (!agent || agent.session?.header?.origin === 'subagent') return;
    if (!frame || (frame.chunk && !['text-delta', 'reasoning-delta'].includes(frame.chunk.type))) return;
    append({ type: 'stream', sessionId: String(agent.id), at: Date.now(), frame });
  });
}
