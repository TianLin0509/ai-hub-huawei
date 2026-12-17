'use strict';
// 权限规则（--settings 的 permissions.deny / allow / ask）写法核对（2026-12-17）。
// 起因：CodeAgent / Claude Code 较严的版本遇到一条写法非法的规则，会报「Invalid permission rule … was skipped」并
// 「Files with errors are skipped entirely」——整份设置文件被丢掉，同文件里的上传拦截、PowerPoint 拦截全部失效。已出过两次：
//   12-11 规则中间带括号（Mismatched parentheses）；12-17 规则中间带「:*」（:* 只能在结尾表示前缀匹配，v5.6.349 起的 method:*post）。
// 较新的 Claude Code（2.1.322 实测）对中间的「:*」只告警、按 * 通配照用，所以宽松版本上测不出来。
// 这里只认这两类已知会让整份文件作废的写法；写设置的地方用 keepValid 先剔掉坏规则（告警一次），单测用 ruleProblem 逐条断言。
// 工具名允许「*」（mcp__srv__* 整台 MCP）、「.」「:」（MCP 服务名、提问工具名 ui.AskUserQuestion / codeagent:ask，
// 同 core/auto-dispatch-rules.js TOOL_NAME；Antigravity 审查 P1-2）。
const RULE = /^([A-Za-z0-9_.:*\-]+)(?:\((.*)\))?$/s;

// 返回问题说明；合法返回 ''。
function ruleProblem(rule) {
  const text = String(rule == null ? '' : rule);
  const m = RULE.exec(text);
  if (!m) return '不是「工具名」或「工具名(内容)」的写法';
  const body = m[2];
  if (body === undefined) return '';
  // 只认不配对的括号（12-11 原报错是 Mismatched parentheses）；成对的括号在文件路径里合法（「D:\Hub (2)」一类目录），
  // 剔掉会让成员卡片的读拦截变弱（Codex 审查 P1-1），351 也照写，保持不动。
  let depth = 0;
  for (const ch of body) { if (ch === '(') depth++; else if (ch === ')' && --depth < 0) break; }
  if (depth !== 0) return '内容里括号不配对';
  const at = body.indexOf(':*');
  if (at >= 0 && at !== body.length - 2) return '「:*」不在结尾';
  return '';
}

const warned = new Set();
function keepValid(rules, label = 'permissions') {
  const out = [];
  for (const rule of rules || []) {
    const why = ruleProblem(rule);
    if (!why) { out.push(rule); continue; }
    const key = label + '\0' + rule;
    if (!warned.has(key)) { warned.add(key); console.warn(`[permission-rule-lint] ${label}：剔除写法非法的规则（${why}）：${String(rule).slice(0, 160)}`); }
  }
  return out;
}

module.exports = { ruleProblem, keepValid };
