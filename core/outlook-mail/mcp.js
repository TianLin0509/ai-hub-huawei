'use strict';
// 普通会话的「本机 Outlook 邮件」MCP（stdio JSON-RPC）：只列 2 个只读邮件工具，调用原样转给 Hub 本机接口（hub-tools.js），
// Hub 那边核对会话身份、走授权确认、再临时起无窗口 PowerShell 读 Outlook。本进程不碰 Outlook，也不执行任何命令。
// 只有检测到经典版 Outlook 时 Hub 才会给会话挂这个进程（见 core/company-assistant/hub-tools.js outlookSessionPlan）。
const fs = require('node:fs');
const { OUTLOOK_TOOLS, OUTLOOK_TOOL_NAMES } = require('./tool-defs');

async function post(name, args) {
  const endpoint = JSON.parse(fs.readFileSync(process.env.HUB_COMPANY_TOOLS_ENDPOINT, 'utf8'));
  const response = await fetch(endpoint.url, { method: 'POST', headers: { Authorization: 'Bearer ' + endpoint.token,
    'Content-Type': 'application/json', 'X-Hub-Company-Assistant-Session': process.env.HUB_OUTLOOK_SESSION_ID || '' },
  // 首次查询要等用户点授权确认，给足时间。
  body: JSON.stringify({ name, arguments: args }), signal: AbortSignal.timeout(150000) });
  return response.json();
}
async function handle(request, invoke = post) {
  if (request.method === 'initialize') return { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'outlook-mail', version: '1.0.0' } };
  if (request.method === 'ping') return {};
  if (request.method === 'tools/list') return { tools: OUTLOOK_TOOLS };
  if (request.method !== 'tools/call') throw new Error('未知方法');
  try {
    const name = request.params?.name;
    if (!OUTLOOK_TOOL_NAMES.includes(name)) throw new Error('未知工具');
    const args = request.params.arguments || {};
    if (typeof args !== 'object' || Array.isArray(args)) throw new Error('参数格式不对');
    let data;
    try { data = await invoke(name, args); } catch { throw new Error('Hub 本机接口没连上（Hub 可能刚重启），请稍后重试'); }
    const result = data.ok ? data.result : { error: data.error };
    const text = typeof result?.text === 'string' ? result.text + (result.note ? '\n\n' + result.note : '') : JSON.stringify(result);
    return { content: [{ type: 'text', text }], isError: !data.ok };
  } catch (error) {
    return { content: [{ type: 'text', text: JSON.stringify({ error: error.message }) }], isError: true };
  }
}
if (require.main === module) {
  const lines = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', async line => {
    let request;
    try {
      request = JSON.parse(line); if (request.id == null) return;
      const result = await handle(request);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
    } catch (error) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request?.id ?? null, error: { code: -32000, message: error.message } }) + '\n'); }
  });
}
module.exports = { handle };
