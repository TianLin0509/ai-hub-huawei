'use strict';
// OneBox 在线表格与云文档内置 MCP 进程（core/onebox-mcp/mcp.js）。
// JSON-RPC 2.0 over stdio，由 HUB-H 以独立 Node 子进程运行；
// 只通过本机回环接口回调 HUB-H 主进程（地址在环境变量指向的 endpoint.json，通行证在环境变量里，均不进入工具输出），
// 本脚本不直接联网、不接触任何 Cookie/令牌、不执行本地命令。
const readline = require('node:readline');
const fs = require('node:fs');

const CALL_TIMEOUT_MS = 100000;
const CAP_TIMEOUT_MS = 3000;
const logFatal = error => {
  try { process.stderr.write(`[onebox-mcp] ${String(error?.message || error).slice(0, 200)}\n`); } catch { /* 无处可写 */ }
};

const tools = [
  {
    name: 'onebox_read',
    description: '免浏览器秒级只读公司 OneBox / WPS 在线表格（xls/xlsx）、在线文档（doc/docx）与在线幻灯片（ppt/pptx）。'
      + '复用 HUB-H 主进程内存态免密登录（SPES5 / W3 登录中心），不需要填写明文密码。'
      + '仅接受公司 OneBox 域下的 https:// 文档链接（/v/<文档编号>），支持指定工作表 sheet 与单元格范围 range（如 "A1:H50"，默认上限 5000 格、总返回 <= 200 KB）。'
      + '返回 needsLogin 时请提示用户在 HUB-H 右上角登录 W3 或开启 xGate 免密，不要循环重试。',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整的公司 OneBox 在线文档链接（https://onebox.<公司域名>/v/<文档编号>）' },
        sheet: { type: 'string', description: '可选：在线表格的目标工作表名称（不填则读取当前活动表）' },
        range: { type: 'string', description: '可选：在线表格单元格范围，如 "A1:H50" 或 "B3"（不填则自动读取已用区域并按安全上限截断）' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'onebox_sheet_write',
    description: '免浏览器写入公司 OneBox / WPS 在线表格（仅限 xls/xlsx，严禁写入 doc/ppt，也不提供任何删除文件、清空工作簿或修改分享权限操作）。'
      + '支持三种受控写入：write_range（从 startCell 起覆盖写入二维数组 rows）、append_rows（在表尾追加二维行数据 rows）、create_sheet（新建名为 sheet 的工作表）。'
      + '默认对以 =/+/-/@ 开头的文本自动加前导单引号转义防公式注入（需写公式时显式传 allowFormula: true）；单次写入硬上限 <= 2000 个单元格。',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整的公司 OneBox 在线表格链接（https://onebox.<公司域名>/v/<文档编号>）' },
        op: { type: 'string', enum: ['write_range', 'append_rows', 'create_sheet'], description: '写入操作类型' },
        sheet: { type: 'string', description: '目标工作表名称（create_sheet 时必填；其余操作不填则使用活动表）' },
        startCell: { type: 'string', description: '起始单元格地址，默认 "A1"（append_rows 时以其列作为起始列）' },
        rows: {
          type: 'array',
          description: '二维数组行数据（write_range 与 append_rows 时必填，总单元格数 <= 2000）',
          items: {
            type: 'array',
            items: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] },
          },
        },
        allowFormula: { type: 'boolean', description: '可选：是否允许以 =/+/-/@ 开头的公式直接写入（默认 false，自动按纯文本转义防公式注入）' },
      },
      required: ['url', 'op'],
      additionalProperties: false,
    },
  },
  {
    name: 'onebox_space_list',
    description: '只读列出或搜索当前用户在公司 OneBox 云空间中有权限访问的文件与目录元数据（文件名、类型、更新时间、链接，单次最多 50 条）。'
      + '只读检索，绝不提供删除、移动或修改权限能力。',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '可选：按文件名关键词检索（填写时优先执行搜索）' },
        path: { type: 'string', description: '可选：云空间目录路径，如 "/项目资料/周报"（不填且无 query 时列出根目录）' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数上限（默认 50，最大 50）' },
      },
      additionalProperties: false,
    },
  },
];

async function callHub(params, timeoutMs = CALL_TIMEOUT_MS) {
  const endpoint = JSON.parse(fs.readFileSync(process.env.HUB_ONEBOX_MCP_ENDPOINT, 'utf8'));
  const response = await fetch(endpoint.url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + (process.env.HUB_ONEBOX_MCP_PASS || ''),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 403) throw new Error('Hub 拒绝了这次调用（Hub 可能已重启或会话已失效）：请重开会话后再试');
  return response.json();
}

async function queryWriteEnabled() {
  if (!process.env.HUB_ONEBOX_MCP_ENDPOINT) return false;
  try {
    const data = await callHub({ name: '__capabilities', arguments: {} }, CAP_TIMEOUT_MS);
    return data?.ok === true && data?.result?.writeEnabled === true;
  } catch {
    return false;
  }
}

function formatSuccess(toolName, result) {
  if (toolName === 'onebox_read') {
    if (result.docType === 'xls') {
      const meta = {
        ok: true,
        docType: 'xls',
        title: result.title || '',
        url: result.url,
        sheet: result.sheet,
        sheets: result.sheets || [],
        range: result.range,
        rowCount: result.rowCount,
        colCount: result.colCount,
        truncated: !!result.truncated,
        lazy: !!result.lazy,
        via: result.via || '',
        tookMs: result.tookMs || 0,
        rows: result.rows || [],
      };
      return JSON.stringify(meta);
    }
    if (result.docType === 'doc') {
      const st = result.stats || {};
      const head = `文档标题：${result.title || '（无）'}\n地址：${result.url}\n统计：共 ${st.charCount ?? result.totalChars ?? 0} 字（词数 ${st.wordCount ?? 0}，段落 ${st.paragraphCount ?? 0}）${result.truncated ? ' [已按 200 KB 上限截断]' : ''}\n\n`;
      return head + (result.text || '');
    }
    if (result.docType === 'ppt') {
      const head = `幻灯片标题：${result.title || '（无）'}\n地址：${result.url}\n页数：${result.slideCount ?? 0}${result.truncated ? ' [已截断]' : ''}\n\n`;
      return head + (result.outline || JSON.stringify({ slides: result.slides || [], fonts: result.fonts || [], curDataVer: result.curDataVer }, null, 2));
    }
  }
  return JSON.stringify(result, null, 2);
}

async function handle(request) {
  if (request.method === 'initialize') {
    return {
      protocolVersion: request.params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'onebox-mcp', version: '0.1.0' },
    };
  }
  if (request.method === 'ping') return {};
  if (request.method === 'tools/list') {
    const writeOn = await queryWriteEnabled();
    return { tools: writeOn ? tools : tools.filter(t => t.name !== 'onebox_sheet_write') };
  }
  if (request.method === 'tools/call') {
    const toolName = request.params?.name;
    if (!tools.some(t => t.name === toolName)) throw new Error('未知工具');
    let data;
    try {
      data = await callHub({ name: toolName, arguments: request.params.arguments || {} });
    } catch (error) {
      const why = error?.name === 'TimeoutError'
        ? '等待 Hub 响应超时（超过 100 秒）'
        : (error?.code === 'ENOENT' ? 'HUB-H 未在运行或 OneBox MCP 服务未启动' : String(error?.message || error));
      return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'hub-unreachable', message: why }) }], isError: true };
    }
    const result = data?.ok ? data.result : { ok: false, code: 'error', message: data?.error || '未知错误' };
    if (result?.ok) {
      return { content: [{ type: 'text', text: formatSuccess(toolName, result) }] };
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
