'use strict';
// 本机 Outlook 只读邮件工具的定义（普通会话的 outlook_mail MCP 与助理会话的 hub_sessions MCP 共用一份）。
// 轻量：只有数据，不加载检索服务。
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const OUTLOOK_TOOLS = Object.freeze([
  { name: 'outlook_mail_search', description: '只读检索本机经典版 Outlook 的全部历史邮件（主邮箱 + 已挂载的季度归档 PST）。按主题和发件人匹配（不搜正文），可限定时间段；返回最新的命中，每封带出处编号 [olm:…]、归档库名、日期、发件人、主题、附件数和正文开头。查几个月到几年前的邮件、某人发过的邮件用它；WeLink 近期邮件预览用 welink_mail。',
    annotations: { readOnlyHint: true },
    inputSchema: schema({ keyword: { type: 'string', maxLength: 120, description: '主题或发件人里的关键词，空格分隔表示都要出现' },
      sender: { type: 'string', maxLength: 60, description: '发件人姓名的一部分' },
      from: { type: 'string', description: '开始日期 YYYY-MM-DD（也可写 YYYY 或 YYYY-MM）' }, to: { type: 'string', description: '结束日期 YYYY-MM-DD（含当天）' },
      limit: { type: 'integer', minimum: 1, maximum: 20 } }) },
  { name: 'outlook_mail_read', description: '读 1–5 封邮件的正文、收件人和附件名（只读，不改已读状态）。ids 填 outlook_mail_search 返回的出处编号。',
    annotations: { readOnlyHint: true },
    inputSchema: schema({ ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 }, maxChars: { type: 'integer', minimum: 500, maximum: 12000 } }, ['ids']) },
]);
const OUTLOOK_TOOL_NAMES = Object.freeze(OUTLOOK_TOOLS.map(t => t.name));
module.exports = { OUTLOOK_TOOLS, OUTLOOK_TOOL_NAMES };
