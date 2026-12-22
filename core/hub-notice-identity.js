'use strict';
// 开头后面必须紧跟生成处的固定说明才算：用户自己打的「【Hub 通知】是什么意思」照常当提问。
const oneLine = value => String(value || '').replace(/\s+/g, ' ').trim();
const clip = value => { const v = oneLine(value); return v.length > 160 ? v.slice(0, 160) + '…' : v; };
const RULES = [
  // core/auto-resume/decide.js patrolResumeText
  [/^【Hub 续跑 · 原因：([^】\n]*)】你上一轮在没做完时停住了。/, m => `已自动续跑（${m[1]}）`],
  // core/orchestration/prompt.js noticeText
  // 结尾固定是给负责人的推进说明，用户手打的「【Hub 通知】」加一行列表不会有。
  [/^【Hub 通知】\r?\n- ([^\n]+)(?=[\s\S]*\n\r?\n(?:按负责人守则审查交付并推进|Hub 已暂停分配任务（))/, m => m[1]],
  // core/codeagent-serve-session.js followUpGuardDenials
  [/^【Hub 成员守卫】你刚才这一轮有操作被拦下：\r?\n(?:1\. )?([^\n]*)/, m => `有操作被拦下：${m[1]}`],
  // core/squad-protocol.js handbackPrompt
  [/^【Hub 交回 · 第 (\d+)\/\d+ 轮】\r?\n- (@[^\n]+)/, m => `第 ${m[1]} 轮交回：${m[2]}`],
  // core/hub-assistant/service.js CHECKPOINT_PROMPT
  [/^【交接记录】这是每天一次的交接记录/, () => '每日交接记录'],
];
function hubNotice(text) {
  const value = String(text || '').trimStart();
  for (const [re, summary] of RULES) { const m = value.match(re); if (m) return { kind: 'system', from: 'Hub', summary: clip(summary(m)) }; }
  return null;
}
module.exports = { hubNotice };
