'use strict';
// 合并的 Hub 小工具 MCP 进程「hub_tools」（2026-12-10，见 core/hub-tools-mcp/merge.js）。JSON-RPC over stdio，Hub 以 Node 方式运行本脚本。
// 参数：之后每一个都是一个子工具模块的绝对路径（w3 只读取数、OneBox、Outlook 邮件、桌宠提醒等各自原来的 mcp.js）。
// 子模块在本进程里加载、只导出 handle，不各自读标准输入；工具定义、参数检查、回调 Hub 本机接口都是子模块原来的代码。
// 本身不联网、不执行命令；某个子模块加载失败只少它那几个工具，其余照常。
const readline = require('node:readline');

const logLine = text => { try { process.stderr.write(`[hub-tools-mcp] ${String(text).slice(0, 200)}\n`); } catch { /* 无处可写 */ } };
process.on('uncaughtException', error => logLine(String(error?.message ?? error)));
process.on('unhandledRejection', error => logLine(String(error?.message ?? error)));

function loadModules(paths) {
  const out = [];
  for (const file of paths) {
    try {
      const mod = require(file);
      if (mod && typeof mod.handle === 'function') out.push({ file, handle: mod.handle });
      else logLine('子模块没有导出 handle：' + file);
    } catch (error) { logLine('子模块加载失败：' + errorText(error)); }
  }
  return out;
}

// 单个子模块的时限：列工具 5 秒（超时只少它的工具）；调工具 180 秒（子模块自己的超时最长 150 秒，这里只兜它卡死）。
const LIST_TIMEOUT_MS = Number(process.env.HUB_TOOLS_LIST_TIMEOUT_MS) || 5000;
const CALL_TIMEOUT_MS = Number(process.env.HUB_TOOLS_CALL_TIMEOUT_MS) || 180000;
const errorText = error => String(error?.message ?? error);

// 调一个子模块：同步抛错、异步出错、超时都变成这一次的失败，不影响别的子模块。
function callModule(mod, request, timeoutMs) {
  let timer = null;
  const run = Promise.resolve().then(() => mod.handle(request));
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`子模块超过 ${Math.round(timeoutMs / 1000)} 秒没有响应`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([run, limit]).finally(() => clearTimeout(timer));
}

function createHub(modules, { listTimeoutMs = LIST_TIMEOUT_MS, callTimeoutMs = CALL_TIMEOUT_MS } = {}) {
  let owners = new Map(); // 工具名 → 子模块（每次列完整体换掉，列的过程中不影响正在进行的调用）
  async function list(params) {
    const results = await Promise.allSettled(modules.map(mod => callModule(mod, { method: 'tools/list', params: params || {} }, listTimeoutMs)));
    const tools = [];
    const next = new Map();
    results.forEach((result, i) => {
      if (result.status !== 'fulfilled') { logLine('列工具失败，跳过这个子模块：' + errorText(result.reason)); return; }
      for (const tool of Array.isArray(result.value?.tools) ? result.value.tools : []) {
        if (!tool?.name || next.has(tool.name)) continue;
        next.set(tool.name, modules[i]);
        tools.push(tool);
      }
    });
    owners = next;
    return { tools };
  }
  async function handle(request) {
    if (request.method === 'initialize') return { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'hub-tools', version: '1.0.0' } };
    if (request.method === 'ping') return {};
    if (request.method === 'tools/list') return list(request.params);
    if (request.method === 'tools/call') {
      const name = request.params?.name;
      if (!owners.has(name)) await list({});
      const owner = owners.get(name);
      if (!owner) throw new Error('未知工具');
      try { return await callModule(owner, request, callTimeoutMs); }
      catch (error) { return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'tool-failed', message: errorText(error) }) }], isError: true }; }
    }
    throw new Error('未知方法');
  }
  return { handle, owners: () => owners };
}

function serve(hub) {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', async line => {
    let request;
    try {
      request = JSON.parse(line);
      if (request.id == null) return;
      const result = await hub.handle(request);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
    } catch (error) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request?.id ?? null, error: { code: -32000, message: errorText(error) } }) + '\n');
    }
  });
}

if (require.main === module) serve(createHub(loadModules(process.argv.slice(2))));
module.exports = { createHub, loadModules };
