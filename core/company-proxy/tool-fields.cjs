'use strict';
// 发往上游前的工具字段收口（2026-12-10）：没有可用工具时，整组工具字段都不发。
// 起因：Codex 上下文压缩、Claude Code 起标题这类「不带工具」的请求会带上 tools: []，部门 API 网关（New API 后接
// vLLM / DeepSeek 等）回 400「`tools` must not be an empty array」；只剩 tool_choice / parallel_tool_calls 而没有 tools，
// vLLM 同样回 400。以前在各个协议转换口各删一份，漏一处就复发；现在所有出口（网关 chat、网关 /v1/messages 直通、
// 公司上游、Codex 自有接口的 chat 协议转换）都只调这一个函数。
// keepControls：公司上游的 Codex 合同要求固定带 tool_choice / parallel_tool_calls，只删 tools。
// 有工具时原样返回同一个对象；否则返回去掉这些字段的浅拷贝，不改调用方手里的请求。
function withoutEmptyTools(body, { keepControls = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  if (Array.isArray(body.tools) && body.tools.length) return body;
  const hasTools = Object.prototype.hasOwnProperty.call(body, 'tools');
  const hasControls = !keepControls && ('tool_choice' in body || 'parallel_tool_calls' in body);
  if (!hasTools && !hasControls) return body;
  const out = { ...body };
  delete out.tools;
  if (!keepControls) { delete out.tool_choice; delete out.parallel_tool_calls; }
  return out;
}
module.exports = { withoutEmptyTools };
