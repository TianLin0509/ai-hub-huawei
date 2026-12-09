'use strict';
// 本地资料夹 · 只读 MCP 进程（core/local-docs/mcp.js，2026-12-09）。
// JSON-RPC 2.0 over stdio，由 Hub 以独立 Node 子进程拉起（只在用户启用了本地资料夹时才挂给会话）。
// 只通过本机回环接口回调 Hub 主进程（地址在 HUB_LOCAL_DOCS_ENDPOINT 指向的 endpoint.json，通行证在 HUB_LOCAL_DOCS_PASS），
// 本脚本不读用户文件、不联网、不执行命令；三个工具全部只读。
const readline = require('node:readline');
const fs = require('node:fs');

const CALL_TIMEOUT_MS = 100000;
const logFatal = error => { try { process.stderr.write(`[local-docs-mcp] ${String(error?.message || error).slice(0, 200)}\n`); } catch { /* 无处可写 */ } };
process.on('uncaughtException', logFatal);
process.on('unhandledRejection', logFatal);

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const tools = [
  {
    name: 'local_docs_list',
    description: '列出用户在 Hub「规则 › 本地资料夹」里启用的本机工作资料夹：资料夹编号、名称、已索引文档数、格式分布和最后更新时间。只读。',
    annotations: READ_ONLY,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'local_docs_search',
    description: '在用户本机工作资料夹（Word .docx、Excel .xlsx、PDF、PPT .pptx、Markdown、TXT、CSV）里毫秒级全文检索，中英文混合关键词，BM25 排序。'
      + '返回片段的出处精确到段落 / 工作表与行号 / 第几页。需要全文时用 local_docs_read 按 docId 继续读。只读。',
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词，如「跨站协同 HARQ」「参数总表 RSRP 门限」' },
        folderId: { type: 'string', description: '可选：只在某个资料夹里搜（编号或名称，见 local_docs_list）' },
        ext: { type: 'string', description: '可选：只搜某种格式，如 pdf、docx、xlsx、pptx、md，或 Word / Excel / PDF / PPT' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '返回条数，默认 8，最多 20' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'local_docs_read',
    description: '按 docId（或 folderId + relativePath）读取本地资料夹里一份已索引文档的正文，每块带出处标记；单次最多 12000 字，'
      + '返回 nextChunkIndex 时可带上它继续读。只能读已启用资料夹里的文件。只读。',
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        docId: { type: 'integer', description: 'local_docs_search 返回的 docId' },
        folderId: { type: 'string', description: '不给 docId 时：资料夹编号或名称' },
        relativePath: { type: 'string', description: '不给 docId 时：文档在资料夹里的相对路径' },
        chunkIndex: { type: 'integer', minimum: 0, description: '从第几块开始读，默认 0（可用检索结果里的 chunkIndex 直接跳到命中处）' },
        maxChars: { type: 'integer', minimum: 200, maximum: 12000, description: '本次最多返回字数，默认 12000' },
      },
      additionalProperties: false,
    },
  },
];

async function callHub(params) {
  const endpoint = JSON.parse(fs.readFileSync(process.env.HUB_LOCAL_DOCS_ENDPOINT, 'utf8'));
  const response = await fetch(endpoint.url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + (process.env.HUB_LOCAL_DOCS_PASS || ''), 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  if (response.status === 403) throw new Error('Hub 拒绝了这次调用（Hub 可能已重启或会话已失效）：请重开会话后再试');
  return response.json();
}

function formatSearch(r) {
  if (!r.hits.length) return `没有找到与「${r.query}」相关的内容（用时 ${r.tookMs} ms）。可换个说法，或用 local_docs_list 确认资料夹。`;
  const lines = [`「${r.query}」命中 ${r.count} 处，用时 ${r.tookMs} ms：`, ''];
  r.hits.forEach((h, i) => {
    lines.push(`${i + 1}. ${h.title}  [${h.locator}]`);
    lines.push(`   资料夹：${h.folderName} / ${h.relativePath}  · docId=${h.docId} chunkIndex=${h.chunkIndex}`);
    lines.push(`   ${h.snippet}`);
    lines.push('');
  });
  return lines.join('\n');
}

async function handle(request) {
  if (request.method === 'initialize') {
    return { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'local-docs', version: '0.1.0' } };
  }
  if (request.method === 'ping') return {};
  if (request.method === 'tools/list') return { tools };
  if (request.method === 'tools/call') {
    const toolName = request.params?.name;
    if (!tools.some(t => t.name === toolName)) throw new Error('未知工具');
    let data;
    try {
      data = await callHub({ name: toolName, arguments: request.params.arguments || {} });
    } catch (error) {
      const why = error?.name === 'TimeoutError' ? '等待 Hub 响应超时' : error?.code === 'ENOENT' ? 'Hub 未在运行，或本地资料夹已全部关闭' : String(error?.message || error);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'hub-unreachable', message: why }) }], isError: true };
    }
    const result = data?.ok ? data.result : { ok: false, code: 'error', message: data?.error || '未知错误' };
    if (!result?.ok) return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: true };
    if (toolName === 'local_docs_search') return { content: [{ type: 'text', text: formatSearch(result) }] };
    if (toolName === 'local_docs_read') {
      const head = `${result.title}（${result.folderName} / ${result.relativePath}）· 第 ${result.chunkIndex + 1}/${result.totalChunks} 块起`
        + (result.nextChunkIndex != null ? ` · 未读完，继续读请传 chunkIndex=${result.nextChunkIndex}` : ' · 已读到末尾');
      return { content: [{ type: 'text', text: head + '\n\n' + result.text }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
  throw new Error('未知方法');
}

if (require.main === module) {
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

module.exports = { tools, handle, formatSearch };
