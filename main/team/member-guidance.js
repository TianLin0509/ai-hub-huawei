'use strict';

function delegationGuidance() {
  // 成员可能是 CodeAgent、Claude Code、Codex 或 DSH（R58b），这段说明对各后端通用。Shared by every member backend.
  return '需要额外人手向负责人说明，由负责人用 hub-team propose 创建成员，让用户在左侧栏看到、点开和追问。Task、subagent（子任务）工具只用于自己做事，不算用户要求的侧栏团队。多行消息用 --message-file，计划用 --plan-file，避免 .cmd 截断换行；PowerShell 调用命令路径前加 &。';
}

// 开工时直接交给成员，不依赖负责人再次转述。
const RECEIPT_FORMAT = [
  '交付或汇报的回执格式：',
  '1. 第一句先回答负责人的问题，再讲结果或功能能否使用；',
  '2. 对照验收标准说明达到与否；',
  '3. 给出证据位置（命令与输出摘要、文件路径）；',
  '4. 说明未完成项与风险。',
];
// 按后端分文案（R58b 之后）：CodeAgent、Claude Code 成员由启动叠加文件里的同步 hook 硬拦（core/workspace-guard.js GUARDED_KINDS、
// main/team/member-guard.js）；Codex、DSH 没有这道 hook，只靠这段开工说明约束，文案不能说「Hub 会拦下」。
// Per backend: hook-guarded kinds are told Hub refuses; the others are told it is on them.
const DANGER_LIST = '① git push（含推内源）、合入或改写主干（master/main 等）；' +
  '② 关闭/重启/kill 生产 Hub，或按进程名、命令行子串成批杀进程；③ 删除任务目录（工作目录、你开的 worktree、临时目录）以外的文件；' +
  '④ 改 Hub 数据目录的配置与状态；⑤ 读取或使用部门 API key 等按量计费的 API 密钥。';
function guardGuidance(access, kind = 'codeagent') {
  const hard = require('../../core/workspace-guard').supports(kind);
  const lines = [hard
    ? '权限边界：以下 5 类动作 Hub 会直接拦下并报告负责人：' + DANGER_LIST + '被拦时不换命令或通道绕过，等负责人放行或改做法。'
    : '权限边界：以下 5 类动作不要自己做，先用 send --to lead 说明要做什么、为什么，等负责人回复：' + DANGER_LIST
      + '你这个后端 Hub 不会替你拦，全靠你自己守住；拿不准算不算就先问。'];
  if (access === 'read') lines.push(hard
    ? '你是只读成员（Hub 拒绝写文件，临时目录除外）：只读代码、跑只读检查，结论写进回执；不改文件、不提交。'
    : '你是只读成员：只读代码、跑只读检查，结论写进回执；除临时目录外不写文件、不提交。');
  return [...lines, ''];
}

// 编码工作台的小队和单次复核分开。只给成员能执行的命令，不让“只读”同时收到招人的要求。
function codingMemberRules({ cmd, canHire, deliver, limit, read }) {
  const lines = [
    '小队协作',
    '- 普通告知无需回执。任务、变更或阻塞解除只确认一次。不要只发开工进度。要联系同事，先请负责人开放。',
    '- 结论附证据路径。卡住、失败或需决定时用 hub team send --to lead --wake --message "原因和需要的帮助"。普通留言满 8 条或最早满 20 分钟，在负责人空闲时合并送达。',
    deliver
      ? '- 做完并核实后才用 hub team send --to lead --deliver --message "结论和证据" 交卷一次。负责人处理后成员可休眠，返工会被唤醒。'
      : '- 做完用 hub team send --to lead --message "结论和证据" 汇报。',
    `- 查状态用 hub team status，读长消息用 hub team read --id 短号。超过约 ${limit} 字的正文自动保存。多行用 --message-file 代替 --message。`,
    `- PowerShell 找不到 hub 时，将 hub team 换成 & "${cmd}"。结果不明先查状态，不重复投递。`,
    read ? '- 只读成员不另开会话。汇报优先直接用 --message，勿为交卷改项目文件。' : '',
    canHire
      ? '- 通常由负责人用 hub-team propose 创建成员。确需并行时你也可按 hub driver 提案，再用 hub team send --to m编号 派活并验收。'
      : '- 需要额外人手就向负责人说明，由负责人用 hub-team propose 创建成员。你不能再招 Hub 成员。',
    '- 工具内部的子任务不算侧栏成员。已审过同一提交时引用原结论。',
    ...RECEIPT_FORMAT,
  ];
  return lines.filter(Boolean);
}

module.exports = { delegationGuidance, guardGuidance, RECEIPT_FORMAT, codingMemberRules };
