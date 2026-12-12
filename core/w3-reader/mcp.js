'use strict';
// w3 只读取数 MCP（2026-12-08，见 core/w3-reader/service.js）。JSON-RPC over stdio，Hub 以 Node 方式运行本脚本。
// 只转发给本机 Hub：本机接口地址在环境变量指向的文件里，本会话通行证在环境变量里，都不出现在工具输出；本身不联网、不开浏览器、不执行命令。
// 只支持 https:// 开头的公司网页地址（规则在 Hub 侧 core/w3-reader/policy.js 执行，这里不重复）。
const readline = require('node:readline');
const fs = require('node:fs');

const CALL_TIMEOUT_MS = 100000;
// 兜底：任何没接住的异常只写一行到 stderr，进程不带着堆栈崩掉（宿主会把 MCP 标成不可用）。
const logFatal = error => { try { process.stderr.write(`[w3-reader-mcp] ${String(error?.message || error).slice(0, 200)}\n`); } catch { /* 无处可写 */ } };
const tools = [{
  name: 'w3_read_page',
  description: '用本机 HUB-H 已有的 w3 登录，只读打开一个公司内网网页（w3 门户、3ms、心声、内部流程与 IT 系统页面、接口地址等），返回标题和正文文本。'
    + '只接受公司域名下 https:// 开头的地址，不读公网、IP、本机地址，也不读登录站、鉴权回调或带票据 / 令牌参数的地址；不点击、不提交、不执行你给的脚本。'
    + '装了员工助手时约 2–4 秒，否则借 w3 登录中心的无头 Edge，一般 10–30 秒。'
    + '返回 needsLogin 时，请用户在 HUB-H 右上角的 w3 胶囊点「登录 w3」（开通 xGate 免密可自动登录），不要反复重试。'
    + '只打开查看类页面：登出、审批、删除、提交一类的操作链接会被拒绝。'
    + '正文默认最多 12000 字，max_chars 最大 30000；没读完时结果给出 nextOffset，用 offset 翻页。'
    + '结果末尾附本页最多 30 条同公司站点的正文链接（文字 + 地址），可据此继续读下一页。',
  annotations: { readOnlyHint: true, openWorldHint: true },
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '完整的公司内网网页地址，如 https://w3.<公司域名>/next/indexa.html' },
      max_chars: { type: 'integer', minimum: 500, maximum: 30000, description: '正文最多返回多少字（默认 12000）' },
      offset: { type: 'integer', minimum: 0, description: '从正文第几个字开始返回（上一次结果里的 nextOffset，用于翻页）' },
    },
    required: ['url'],
    additionalProperties: false,
  },
}, {
  name: 'w3_search',
  description: '用本机 HUB-H 已有的 w3 登录（装有员工助手 weclaw CLI 时优先走极速路径，否则自动经 w3 登录中心直查官方内网检索接口），只读搜索公司内网信息（W3 门户与流程 SOP、3MS 社区/博客/文档、Wiki 知识库、公司官方术语与代号）。'
    + '返回结构化匹配清单（标题、公司内网地址、摘要、来源、日期）；拿到地址后可直接接着调用 w3_read_page 深读正文。'
    + '只返回公司域名下的安全只读地址，自动过滤非公司外链、登录站、带票据/令牌参数与操作链接。'
    + '返回 needsLogin 时，请用户在 HUB-H 右上角的 w3 胶囊点「登录 w3」（开通 xGate 免密可自动登录），不要反复重试。',
  annotations: { readOnlyHint: true, openWorldHint: true },
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 200, description: '检索关键词（1–200 字），如流程 SOP、报错信息、内部术语/代号或文档标题' },
      scope: { type: 'string', enum: ['all', '3ms', 'w3', 'wiki', 'term'], description: '检索范围：all（全内网聚合，默认）、3ms（3MS 社区与文档）、w3（W3 全站与流程 SOP）、wiki（Wiki 知识库）、term（公司官方术语与代号）' },
      limit: { type: 'integer', minimum: 1, maximum: 20, description: '最多返回条数（1–20，默认 8）' },
    },
    required: ['query'],
    additionalProperties: false,
  },
}];

async function callHub(params) {
  const endpoint = JSON.parse(fs.readFileSync(process.env.HUB_W3_READER_ENDPOINT, 'utf8'));
  const response = await fetch(endpoint.url, { method: 'POST',
    headers: { Authorization: 'Bearer ' + (process.env.HUB_W3_READER_PASS || ''), 'Content-Type': 'application/json' },
    body: JSON.stringify(params), signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  if (response.status === 403) throw new Error('Hub 拒绝了这次调用（Hub 可能已重启）：请重开会话后再试');
  return response.json();
}

function formatSearchResult(result) {
  const items = Array.isArray(result.items) ? result.items : [];
  const sec = Math.round((result.tookMs || 0) / 100) / 10;
  const totalNote = result.total > items.length ? `（总命中约 ${result.total} 条）` : '';
  const partialNote = result.partial ? '，部分子站超时已返回已命中来源' : '';
  const head = `检索词：${result.query || ''}\n范围：${result.scope || 'all'}，返回 ${items.length} 条${totalNote}，方式：${result.via}，用时 ${sec} 秒${partialNote}`;
  if (!items.length) return `${head}\n\n未检索到匹配结果，可尝试更换更短的关键词或切换 scope（all / 3ms / w3 / wiki / term）。`;
  const lines = items.map((it, i) => {
    const tag = `[${it.source || 'w3'}]`;
    const date = it.date ? ` (${it.date})` : '';
    const rows = [`${i + 1}. ${tag} ${it.title || '（无标题）'}${date}`];
    if (it.url) rows.push(`   地址：${it.url}`);
    if (it.snippet) rows.push(`   摘要：${it.snippet}`);
    return rows.join('\n');
  });
  return `${head}\n\n${lines.join('\n\n')}\n\n提示：需要深读全文时，可直接把上面的公司内网地址传给 w3_read_page。`;
}

async function handle(request) {
  if (request.method === 'initialize') return { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'w3-reader', version: '0.2.0' } };
  if (request.method === 'ping') return {};
  if (request.method === 'tools/list') return { tools };
  if (request.method === 'tools/call') {
    const toolName = request.params?.name;
    if (!tools.some(t => t.name === toolName)) throw new Error('未知工具');
    let data;
    try { data = await callHub({ name: toolName, arguments: request.params.arguments || {} }); }
    catch (error) {
      const why = error?.name === 'TimeoutError' ? '等 Hub 访问内网超时（超过 100 秒）' : (error?.code === 'ENOENT' ? 'HUB-H 没在运行或 w3 只读取数没启动' : String(error?.message || error));
      return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'hub-unreachable', message: why }) }], isError: true };
    }
    const result = data?.ok ? data.result : { ok: false, code: 'error', message: data?.error || '未知错误' };
    if (result?.ok) {
      if (toolName === 'w3_search') return { content: [{ type: 'text', text: formatSearchResult(result) }] };
      const span = result.truncated || result.offset ? `，正文共 ${result.totalChars} 字、本次第 ${result.offset + 1}–${result.offset + result.text.length} 字${result.nextOffset ? `，下一页 offset=${result.nextOffset}` : ''}` : '';
      const head = `标题：${result.title || '（无）'}\n地址：${result.url}\n通道：${result.via}，用时 ${Math.round((result.tookMs || 0) / 100) / 10} 秒${span}\n\n`;
      const links = (result.links || []).length ? '\n\n---\n本页链接（同公司站点）：\n' + result.links.map(l => `- ${l.text} ${l.href}`).join('\n') : '';
      return { content: [{ type: 'text', text: head + result.text + links }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: true };
  }
  throw new Error('未知方法');
}

// 单独运行时读标准输入；被合并进程（core/hub-tools-mcp/mcp.js）加载时只导出 handle。
if (require.main === module) {
  // 兜底只在单独运行时挂；被合并进程加载时由合并进程自己兜。
  process.on('uncaughtException', logFatal);
  process.on('unhandledRejection', logFatal);
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', async line => {
    let request;
    try {
      request = JSON.parse(line);
      if (request.id == null) return;
      const result = await handle(request);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
    } catch (error) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request?.id ?? null, error: { code: -32000, message: error.message } }) + '\n');
    }
  });
}
module.exports = { handle };
