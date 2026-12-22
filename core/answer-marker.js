'use strict';

// 「📌 开头 = 写给用户的回答」（2026-12-09）：常见的回复约定是每轮回复第一行以「📌 **」起头，
// 所以 Agent 回合中途对用户说的 📌 段落就是给用户看的回答，不能当成进展被灰框截断、折叠。
// 只认第一个非空行开头的 📌（前面只允许空格、标题井号、加粗或斜体符号）；
// 代码、列表、引用、分隔线里的 📌 是在引用规则原文，不算。思考记录是否排除由调用方按协议字段决定。
const PIN = '\u{1F4CC}';
const LEAD = /^\s*(?:#{1,6}[ \t]+)?(?:[*_]{1,3}(?=\S))?/; // 星号后紧跟空格是列表项，不算

function isPinnedAnswer(text) {
  if (typeof text !== 'string' || !text) return false;
  return text.slice(0, 400).replace(LEAD, '').startsWith(PIN);
}

// 回复提醒分档用：开头若干个非空行里是否出现以 📌 起头的一行（容忍引用、标题、加粗、列表前缀）。
// 与 isPinnedAnswer 共用 PIN 标记；isPinnedAnswer 本身仍严格用于卡片正文/过程段分流。
const LEAD_LOOSE = /^[\s>#*_\-]*/;
function hasPinnedLead(text, { scanLines = 5 } = {}) {
  if (typeof text !== 'string' || !text) return false;
  if (isPinnedAnswer(text)) return true;
  const limit = Math.max(1, Number(scanLines) || 5);
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter(line => line.trim()).slice(0, limit);
  return lines.some(line => line.replace(LEAD_LOOSE, '').startsWith(PIN));
}

module.exports = { isPinnedAnswer, hasPinnedLead, PIN };
