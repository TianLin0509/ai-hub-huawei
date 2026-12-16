'use strict';
// 工具失败说人话（2026-12-16）：回答头部「工具 N 条 · M 项失败」点开后，浮层顶部先列出哪一步失败、对哪个文件或命令、为什么。
// 只读工具记录（normalizeToolActivity 之后的 activity），不改原记录；原始报错仍在下面的工具明细里「预览」。

const VERBS = {
  Read: '读取文件', Write: '写入文件', Edit: '修改文件', MultiEdit: '修改文件', NotebookEdit: '修改笔记本',
  Bash: '执行命令', PowerShell: '执行命令', commandExecution: '执行命令', shell: '执行命令',
  Glob: '查找文件', Grep: '搜索内容', LS: '列出目录', WebFetch: '打开网页', WebSearch: '联网搜索',
  fileChange: '修改文件', Task: '子任务', Agent: '子任务',
};

// [匹配, 人话]；顺序即优先级，越具体越靠前
const REASONS = [
  [/has not been read yet|read it first before writing|must (?:first )?read/i, '改文件前没有先读取它，工具按规则拒绝了这次修改（AI 通常会先读再改，接着重试）'],
  [/string to replace not found|old_string[^\n]*not found|no match(?:es)? found for/i, '要替换的原文在文件里没找到，文件内容可能已经变了'],
  [/found \d+ matches of the string to replace|old_string[^\n]*not unique/i, '要替换的原文在文件里出现了多次，没法确定改哪一处'],
  [/file has been (?:modified|changed) since (?:it was )?read/i, '读取之后文件又被改过，为防覆盖别人的修改没有写入'],
  [/does not exist|ENOENT|no such file|cannot find (?:the )?(?:file|path)|找不到(?:指定的)?(?:文件|路径)/i, '找不到这个文件或目录'],
  [/EACCES|EPERM|permission denied|access is denied|拒绝访问/i, '没有权限访问这个文件或目录'],
  [/EBUSY|being used by another process|resource busy|另一个程序正在使用/i, '文件正被别的程序占用'],
  [/is not recognized as|command not found|不是内部或外部命令/i, '命令不存在，可能没安装或名字写错'],
  [/user (?:rejected|denied|declined)|doesn't want to proceed|用户拒绝/i, '你没有同意执行这一步'],
  [/\btimed out\b|\btime-?out (?:error|exceeded|after)|ETIMEDOUT|操作超时|等待超时|已超时/i, '等待超时'],
  [/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|network error|socket hang up/i, '网络连不上'],
  [/(?:HTTP|status)(?: code)?[\s:=]*429\b|rate.?limit|too many requests/i, '请求太频繁，被限流了'],
  [/(?:HTTP|status)(?: code)?[\s:=]*401\b|unauthori[sz]ed|invalid api key|not logged in/i, '没登录或凭证失效'],
  [/(?:exit(?:ed)? (?:with )?code|exit code)[:\s]+(-?\d+)/i, m => `命令执行出错（退出码 ${m[1]}）`],
];

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function subjectOf(activity) {
  const input = activity && activity.input && typeof activity.input === 'object' ? activity.input : {};
  for (const key of ['file_path', 'path', 'notebook_path', 'command', 'pattern', 'url', 'query', 'description']) {
    const v = input[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  const detail = activity && typeof activity.detail === 'string' ? activity.detail.trim() : '';
  return detail && detail !== activity.name ? detail : '';
}

// 报错原文里第一句有信息量的话（去掉 <tool_use_error> 之类的标签与空行）
function firstLine(result) {
  const text = String(result || '').replace(/<\/?[a-z_]+>/gi, ' ').replace(/\r/g, '');
  const line = text.split('\n').map(s => s.trim()).find(s => s && !/^(error|错误)[:：]?$/i.test(s)) || '';
  return clip(line.replace(/\s+/g, ' '), 140);
}

// 返回 { action: '修改文件', subject: 'C:/…/MEMORY.md', short: 'MEMORY.md', reason: '人话', raw: '原文首句' }
function failureReason(activity, hint = '') {
  const a = activity || {};
  const name = String(a.name || '工具');
  const action = VERBS[name] || (/^mcp__/.test(name) ? name.replace(/^mcp__.+?__/, '').replace(/_/g, ' ') : name);
  const subject = subjectOf(a);
  const short = subject && /[\\/]/.test(subject) && !/\s/.test(subject) ? subject.split(/[\\/]/).filter(Boolean).pop() : clip(subject, 60);
  const raw = firstLine(a.result);
  let reason = hint;
  if (!reason) {
    // 命令类的长日志：报错一般在末尾，只看最后 1500 字，免得前面通过用例名里的 ENOENT / timed out 被当成原因（审查 r3 P2）
    const all = String(a.result || '');
    const text = VERBS[name] === '执行命令' ? all.slice(-1500) : all.slice(0, 4000);
    for (const [re, say] of REASONS) {
      const m = re.exec(text);
      if (m) { reason = typeof say === 'function' ? say(m) : say; break; }
    }
  }
  // 认不出原因但有非零退出码：说退出码（审查 r2 P2）
  if (!reason && a.exitCode !== null && a.exitCode !== undefined && Number(a.exitCode) !== 0) reason = `命令执行出错（退出码 ${a.exitCode}）${raw ? `：${raw}` : ''}`;
  if (!reason) reason = raw ? `工具报错：${raw}` : '工具没有返回原因';
  return { action, subject, short, reason, raw };
}

// 浮层顶部的失败清单；failures: [{ activity, hint }]
function renderFailureList(failures, escapeHtml) {
  if (!Array.isArray(failures) || !failures.length) return '';
  const items = failures.map(({ activity, hint }) => {
    const f = failureReason(activity, hint);
    const target = f.short ? ` <span class="cpf-target" title="${escapeHtml(f.subject)}">${escapeHtml(f.short)}</span>` : '';
    const raw = f.raw && !f.reason.includes(f.raw) ? ` title="${escapeHtml(f.raw)}"` : '';
    return `<li class="cpf-item"><span class="cpf-icon" aria-hidden="true">✗</span><span class="cpf-what">${escapeHtml(f.action)}${target}</span><span class="cpf-why"${raw}>${escapeHtml(f.reason)}</span></li>`;
  }).join('');
  return `<div class="chat-process-failures" role="group" aria-label="失败的步骤"><div class="cpf-head">没做成 ${failures.length} 项</div><ul class="cpf-list">${items}</ul></div>`;
}

module.exports = { failureReason, renderFailureList };
