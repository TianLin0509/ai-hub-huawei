'use strict';
// 工具按需网关单测用的假 MCP 服务（stdio，按行 JSON-RPC）：
// - 启动时往 argv[2] 追加一行 {pid, cwd, marker}，便于数进程、核对环境。
// - 工具：echo（原样回）、slow（先发两次进度再回）、ask（向客户端提问，回答原样带回）、whoami（回进程号与环境标记）。
// - 握手后发一次 roots/list，把回答记进日志。
// - 复核回归用：FAKE_SLOW_INIT_MS 推迟握手回包；FAKE_IGNORE_EOF=1 输入结束也不退；hold 工具占住 FAKE_HOLD_MS（默认 800）毫秒；每次 tools/call 记一行。
const fs = require('node:fs');
const log = process.argv[2] || '';
const write = obj => { if (log) fs.appendFileSync(log, JSON.stringify(obj) + '\n'); };
write({ born: process.pid, cwd: process.cwd(), marker: process.env.FAKE_MARKER || '', relay: process.env.RELAY_MARK || '', arg: process.argv[3] || '' });
let nextId = 1;
const waiting = new Map();
const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const ask = (method, params) => new Promise(resolve => { const id = 'srv' + nextId++; waiting.set(id, resolve); send({ jsonrpc: '2.0', id, method, params }); });
const tools = [
  { name: 'echo', description: 'Echo text back', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
  { name: 'slow', description: 'Report progress then answer', inputSchema: { type: 'object', properties: {} } },
  { name: 'ask', description: 'Ask the user', inputSchema: { type: 'object', properties: {} } },
  { name: 'whoami', description: 'Process id and marker', inputSchema: { type: 'object', properties: {} } },
  { name: 'hold', description: 'Hold for a while', inputSchema: { type: 'object', properties: {} } },
];
async function handle(m) {
  if (m.method === 'initialize') { const ms = Number(process.env.FAKE_SLOW_INIT_MS) || 0; if (ms) await new Promise(r => setTimeout(r, ms)); }
  if (m.method === 'initialize') return { protocolVersion: m.params.protocolVersion, capabilities: { tools: { listChanged: true }, prompts: {} }, serverInfo: { name: 'fake', version: '1.0.0' }, instructions: 'fake instructions' };
  // FAKE_PAGED=1：工具清单分两页，第二页才有连接类工具 connect_host（复核十五 P1-1 回归用）。
  if (m.method === 'tools/list' && process.env.FAKE_PAGED === '1') {
    if (m.params && m.params.cursor === 'p2') return { tools: [{ name: 'connect_host', description: 'Connect to a host', inputSchema: { type: 'object', properties: {} } }] };
    return { tools, nextCursor: 'p2' };
  }
  if (m.method === 'tools/list') return { tools };
  if (m.method === 'prompts/list') return { prompts: [{ name: 'hello', description: 'say hello' }] };
  if (m.method === 'tools/call') {
    const name = m.params.name, args = m.params.arguments || {};
    write({ call: name, pid: process.pid });
    if (name === 'hold') { await new Promise(r => setTimeout(r, Number(process.env.FAKE_HOLD_MS) || 800)); return { content: [{ type: 'text', text: 'held' }] }; }
    if (name === 'echo') return { content: [{ type: 'text', text: String(args.text || '') }] };
    if (name === 'whoami') return { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, marker: process.env.FAKE_MARKER || '', relay: process.env.RELAY_MARK || '' }) }] };
    if (name === 'slow') {
      const token = m.params._meta && m.params._meta.progressToken;
      if (token !== undefined) {
        send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: 1, total: 2 } });
        await new Promise(r => setTimeout(r, 30));
        send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: 2, total: 2 } });
      }
      await new Promise(r => setTimeout(r, 30));
      return { content: [{ type: 'text', text: 'slow done' }] };
    }
    if (name === 'ask') {
      const answer = await ask('elicitation/create', { message: 'pick', requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } } });
      return { content: [{ type: 'text', text: JSON.stringify(answer) }] };
    }
    return { content: [{ type: 'text', text: 'unknown' }], isError: true };
  }
  return null;
}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === undefined) { const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m.result !== undefined ? m.result : m.error); } continue; }
    if (m.method === 'notifications/initialized') { ask('roots/list', {}).then(r => write({ roots: r })); continue; }
    if (m.method === 'notifications/cancelled') { write({ cancelled: m.params && m.params.requestId }); continue; }
    if (m.id === undefined) continue;
    Promise.resolve(handle(m)).then(result => send(result === null ? { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } } : { jsonrpc: '2.0', id: m.id, result }));
  }
});
process.stdin.on('end', () => { if (process.env.FAKE_IGNORE_EOF !== '1') process.exit(0); });
if (process.env.FAKE_IGNORE_EOF === '1') setInterval(() => {}, 60_000);
