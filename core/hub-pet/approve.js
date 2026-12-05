'use strict';
// 在桌宠卡片上直接「允许一次 / 拒绝」（2026-12-05 桌宠第二轮）。
// 只做原生 Claude 会话的工具审批：这类请求在主进程里有结构化的请求号，回应走和会话卡片同一个 native.respond，
// 主进程在点击当下重新核对请求还在、还是同一条，过期就不回应。
// 不做的：计划审批（ExitPlanMode，要看完整计划）、提问（AskUserQuestion，要选答案）、表单（elicitation）、
// Codex 与终端会话（终端要往终端里打字，误按风险高）。「允许」只允许这一次，不带「本会话都允许」的规则。

const APPROVAL_METHOD = 'claude/requestApproval';
const SKIP_TOOLS = new Set(['ExitPlanMode', 'AskUserQuestion']);

function clip(text, n) { return String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, n); }
// 路径只留最后三级（看得出是不是 .ssh、.git 这类敏感目录），过长从左边省略。
function tailPath(p, n = 80) {
  const parts = String(p || '').split(/[\\/]+/).filter(Boolean);
  const tail = parts.slice(-3).join('/');
  const s = (parts.length > 3 ? '…/' : '') + tail;
  return s.length > n ? '…' + s.slice(-(n - 1)) : s;
}
// 卡片上能完整显示的命令长度（按半角计，汉字算 2）：正文 3 行、约 235px 宽、12.5px 字，扣掉「它要运行：」约放得下 80。
// 超过就不给按钮，只留「去 Hub 看」（复审 P1：看不全不让批）；渲染端量到真被截断时也会收起按钮，两道保险。
const SHOW_MAX = 80;
function width(s) { let n = 0; for (const ch of String(s)) n += /[\u2e80-\uffff]/.test(ch) ? 2 : 1; return n; }
// 有破坏性或外发风险的操作不在桌宠上批（业界同类浮窗的通行护栏）：卡片照样说清它要做什么，但只留「去 Hub 看」。
const RISKY_COMMANDS = [
  [/\brm\s+(?:-[a-z]*\s+)*-[a-z]*[rf]/i, '删除文件'],
  [/\b(?:Remove-Item|rmdir|rd|del|erase)\b[^|;&]*(?:-Recurse|-Force|\/s\b|\/q\b)/i, '删除文件'],
  [/\bgit\s+push\b[^|;&]*(?:--force|\s-f\b|--delete|\s:\S)/i, '强推或删远端分支'],
  [/\bgit\s+(?:reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s|restore\s|branch\s+-D|stash\s+(?:drop|clear)|filter-branch|push\s+--mirror)/i, '丢弃改动'],
  [/\b(?:curl|wget|iwr|Invoke-WebRequest|irm|Invoke-RestMethod)\b[^;&]*\|\s*(?:sh|bash|zsh|iex|Invoke-Expression|python|node|pwsh|powershell)\b/i, '下载后直接执行'],
  [/\b(?:Invoke-Expression|iex)\b/i, '执行动态脚本'],
  [/\b(?:format|mkfs\S*|diskpart|dd\s+if=|shutdown|Stop-Computer|Restart-Computer|reg\s+delete|Remove-ItemProperty|bcdedit|cipher\s+\/w)\b/i, '系统级操作'],
  [/\b(?:sudo|runas)\b/i, '提权'],
  [/\b(?:npm|pnpm|yarn)\s+publish\b|\bgh\s+(?:release|repo)\s+(?:create|delete)\b|\bdocker\s+push\b|\bscp\b|\brsync\b[^|;&]*\S+:\S*/i, '对外发布或外发文件'],
  [/\bchmod\s+(?:-R\s+)?[0-7]*777\b|\bchown\s+-R\b|\bicacls\b[^|;&]*\/grant/i, '改权限'],
];
const RISKY_PATH = /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.git|\.claude|\.codex)(?:[\\/]|$)|(?:^|[\\/])\.env(?:\.[\w-]+)?$|(?:^|[\\/])(?:id_rsa|id_ed25519|authorized_keys|known_hosts|\.npmrc|\.netrc|\.gitconfig|\.bashrc|\.zshrc|\.profile)$|(?:^|[\\/])Windows[\\/]System32(?:[\\/]|$)/i;
function riskOf(tool, input) {
  if (tool === 'Bash' || tool === 'PowerShell') {
    const command = String(input.command || '');
    for (const [re, why] of RISKY_COMMANDS) if (re.test(command)) return why;
    return '';
  }
  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(tool)) {
    const p = String(input.file_path || input.notebook_path || input.path || '');
    return RISKY_PATH.test(p) ? '改动敏感配置或密钥文件' : '';
  }
  return '';
}

function toolOf(request) { return String((request && request.params && request.params.toolName) || (request && request.raw && request.raw.tool_name) || ''); }
function canApprove(request) {
  return !!(request && request.id != null && String(request.id).trim() && request.method === APPROVAL_METHOD && !SKIP_TOOLS.has(toolOf(request)));
}

// 卡片上说清「它要做什么」：命令原文、改哪个文件、访问哪个地址。full 给悬停看全文。
function describe(request) {
  const tool = toolOf(request);
  const raw = request && request.raw && request.raw.input;
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  // complete：卡片上的这句已经把要做的事说全了（命令没被截断、不是多行脚本），才给「允许一次」。
  let short, full, complete;
  if (tool === 'Bash' || tool === 'PowerShell') {
    full = String(input.command || '');
    const one = clip(full, 100000);
    complete = !!one && width(one) <= SHOW_MAX && full.trim().split('\n').length <= 2;
    short = '运行：' + (complete ? one : one.slice(0, 60) + '…（共 ' + one.length + ' 字）');
  } else if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(tool)) {
    full = String(input.file_path || input.notebook_path || input.path || '');
    complete = !!full;
    short = (tool === 'Write' ? '写入：' : '修改：') + tailPath(full);
  } else if (tool === 'WebFetch' || tool === 'WebSearch') {
    full = String(input.url || input.query || '');
    complete = !!full && width(clip(full, 100000)) <= SHOW_MAX;
    short = (tool === 'WebFetch' ? '访问：' : '搜索：') + clip(full, 100);
  } else if (tool === 'Read' || tool === 'Glob' || tool === 'Grep') {
    full = String(input.file_path || input.path || input.pattern || '');
    complete = !!full;
    short = '读取：' + (tool === 'Read' ? tailPath(full) : clip(full, 100));
  } else {
    // 其他工具（MCP 等）参数结构各异，卡片说不全：只说用什么工具，不给按钮。
    const first = Object.values(input).find(v => typeof v === 'string' && v.trim());
    full = String(first || '');
    complete = false;
    short = '使用 ' + clip(tool || '工具', 40) + (full ? '：' + clip(full, 80) : '');
  }
  return { tool: clip(tool, 40), short: clip(short, 170), full: String(full || '').slice(0, 600), complete, risk: riskOf(tool, input) };
}

// 会话当前排最前的工具审批（与会话卡片同序：先来的先批）。没有就 null。
// 能在桌宠上批的返回 { requestId, tool, short, full }；看不全或有风险的多带 blocked（一句原因），只说明、不给按钮。
function pendingApproval(requests) {
  const list = Array.isArray(requests) ? requests : [];
  const first = list.find(r => r && (r.method === APPROVAL_METHOD || r.method === 'claude/requestUserInput' || r.method === 'claude/elicitation'));
  // 排在最前的是提问 / 计划 / 表单时不给按钮：先批后面的会让顺序和会话卡片对不上。
  if (!canApprove(first)) return null;
  const d = describe(first);
  const id = String(first.id);
  const blocked = d.risk ? `有风险（${d.risk}），请到 Hub 里看清再批` : !d.complete ? '内容较长，请到 Hub 里看全再批'
    : id.length > 160 ? '请到 Hub 里处理' : '';
  // 轮次（epoch，断线重连会变）和提交号随卡片记下，点击时原样交给引擎核对：换了一轮或重连过的同名请求不会被误批（复审 P1-1）。
  return { requestId: id.slice(0, 160), epoch: Number(first.epoch) || 0, submissionId: first.submissionId == null ? null : String(first.submissionId),
    tool: d.tool, short: d.short, full: d.full, ...(blocked ? { blocked } : {}) };
}

// 回应内容：允许只允许这一次（不带规则，引擎按原输入执行）；拒绝不附言。
function decisionFor(action) {
  if (action === 'allow') return { behavior: 'allow' };
  if (action === 'deny') return { behavior: 'deny' };
  return null;
}

// 点击当下对原生会话回应：重新取排最前的那条，请求号对得上、不在拦截之列才回，带轮次与提交号（旧轮的引擎侧也会拒）。
// identity：举卡时记下的 { epoch, submissionId }。
async function respondNative(native, requestId, action, identity) {
  const decision = decisionFor(action);
  if (!decision) return { ok: false, error: '未知操作' };
  const STALE = { ok: false, error: '这条请求已经处理过了', stale: true };
  if (!native || native.cancellation || (native.runtime && native.runtime.cancellation)) return STALE;
  const requests = (native.runtime && native.runtime.requests) || [];
  const pending = pendingApproval(requests);
  if (!pending || pending.requestId !== String(requestId)) return STALE;
  if (pending.blocked) return { ok: false, error: pending.blocked };
  const request = requests.find(r => String(r.id) === pending.requestId);
  if (!request || !identity || pending.epoch !== Number(identity.epoch) || pending.submissionId !== (identity.submissionId == null ? null : String(identity.submissionId))) return STALE;
  try {
    await native.respond(request.id, decision, { epoch: identity.epoch, submissionId: identity.submissionId });
    return { ok: true };
  } catch (error) {
    const stale = !!(error && error.code === 'CLAUDE_STALE_REQUEST');
    return { ok: false, error: stale ? '这条请求已经处理过了' : String((error && error.message) || error).slice(0, 80), stale };
  }
}

module.exports = { APPROVAL_METHOD, canApprove, describe, pendingApproval, decisionFor, riskOf, respondNative };
