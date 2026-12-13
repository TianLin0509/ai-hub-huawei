'use strict';
// 功能目录：每个后台功能能用哪几种方式、默认兜底链、排队优先级、超时。
// 方式：
//   interface 纯接口（本机公司模型代理 / 部门 API 网关，一次请求，零工具）
//   toolloop  接口 + Hub 自写工具循环（固定工具在 Hub 进程内执行）
//   card      卡片（共享 CodeAgent serve）
//   pty       终端（CodeAgent 终端会话）
//   print     一问一答（CodeAgent -p，答完退出）
// settingId 对应「设置 → 功能使用的 Agent」里的行（core/feature-agent-choice.js FEATURES）；一行可挂多个运行时功能，
// 「方式」按运行时功能分别存（featureModes[id]），界面在该行下逐个列出。
const MODES = ['interface', 'toolloop', 'card', 'pty', 'print'];
const MODE_LABELS = { interface: '接口', toolloop: '接口 + 工具', card: '卡片', pty: '终端', print: '一问一答' };
// 走模型代理的两种方式（其余三种是原来的 CodeAgent 路径，由功能自己的旧代码执行）。
const PROXY_MODES = ['interface', 'toolloop'];

// 排队优先级：数字小的先拿名额。字幕最高，批量最低。
const PRIORITY = { caption: 0, interactive: 1, normal: 2, batch: 3 };

// modes：可选集合（顺序即默认兜底链）；noFallback：失败不降级（字幕）。
const FEATURES = [
  { id: 'caption', label: '会议英译中字幕', settingId: 'meeting', modes: ['interface'], noFallback: true, priority: 'caption', timeoutMs: 6000 },
  { id: 'replyReview', label: '待回复复核', settingId: 'assistant', modes: ['interface', 'print', 'card'], priority: 'normal' },
  { id: 'text', label: '公司 AI 文本任务（草稿 / 晴雨表 / 人物卡 / 网页文字）', settingId: 'text', modes: ['interface', 'print', 'card'], priority: 'normal' },
  { id: 'forum', label: '论坛热帖汇总', settingId: 'forum', modes: ['interface', 'print', 'card'], priority: 'normal' },
  { id: 'help', label: '问问 Hub', settingId: 'help', modes: ['interface', 'print'], priority: 'interactive' },
  { id: 'progress', label: '进展卡摘要', settingId: 'progress', modes: ['interface', 'print'], priority: 'normal' },
  { id: 'crewAnswer', label: '团队来信作答', settingId: 'crew', modes: ['interface', 'print'], priority: 'normal' },
  { id: 'distill', label: '蒸馏自己', settingId: 'distill', modes: ['interface', 'print'], priority: 'normal' },
  { id: 'pptMap', label: 'PPT 库地图', settingId: 'pptMap', modes: ['interface', 'print'], priority: 'batch' },
  // 会中「问一下」（2026-12-12 与会议理解对齐）：卡片 → 终端 → 接口；只有部门 API 的人由 meeting.js 判定走接口。
  { id: 'meetingAsk', label: '会中「问一下」', settingId: 'meeting', modes: ['card', 'pty', 'interface'], priority: 'interactive', timeoutMs: 60000 },
  // 分身：没挂资料走 interface；挂了资料调用方用 prefer:'toolloop'（只读两工具）。
  { id: 'avatar', label: '数字分身', settingId: 'avatar', modes: ['interface', 'toolloop', 'card', 'pty'], priority: 'interactive', readOnly: true },
  { id: 'brief', label: '每日简报', settingId: 'assistant', modes: ['interface', 'toolloop', 'card', 'pty'], priority: 'normal' },
  { id: 'desk', label: '电脑助理', settingId: 'assistant', modes: ['toolloop', 'card', 'pty'], priority: 'interactive' },
  { id: 'phone', label: '手机助理', settingId: 'assistant', modes: ['toolloop', 'card', 'pty'], priority: 'interactive' },
  // 会议理解（2026-12-12）：卡片在前；没有 CodeAgent、只有部门 API 的人由 meeting.js 改走接口（interfacePlan），不按这条链。
  { id: 'meetingUnderstand', label: '会议理解', settingId: 'meeting', modes: ['card', 'pty', 'interface'], priority: 'normal' },
  { id: 'pptFind', label: 'PPT 找页', settingId: 'ppt', modes: ['toolloop', 'card', 'pty'], priority: 'interactive' },
  { id: 'pptMake', label: 'PPT 做页', settingId: 'pptMake', modes: ['toolloop', 'card', 'pty'], priority: 'interactive' },
  { id: 'teamFocus', label: '团队关注分析', settingId: null, modes: ['interface', 'card', 'pty'], priority: 'normal' },
  { id: 'vision', label: '读图转述', settingId: null, modes: ['interface'], noFallback: true, priority: 'interactive', timeoutMs: 90000 },
];
// 设置页「方式」选「自动」时的说明：一行挂了几个功能、各走各的链，通用说法讲不清的，在这里写这一行的实际做法。
const AUTO_NOTES = {
  meeting: '自动：有 CodeAgent 时会议理解和「问一下」用卡片会话（和其他卡片会话共用一个后台进程），后台进程起不来时改用终端；没有 CodeAgent、只有部门 API key 时用接口。英译中字幕始终走接口',
};
const DEFAULT_TIMEOUT = { caption: 6000, interactive: 90000, normal: 120000, batch: 120000 };

function featureOf(id) {
  const row = FEATURES.find(f => f.id === id);
  if (!row) throw new Error(`未知功能：${id}`);
  return row;
}
const timeoutOf = f => f.timeoutMs || DEFAULT_TIMEOUT[f.priority] || 120000;
// 某设置行下挂的运行时功能（界面逐个列「方式」）。
const featuresOfSetting = settingId => FEATURES.filter(f => f.settingId === settingId);

module.exports = { MODES, MODE_LABELS, PROXY_MODES, PRIORITY, FEATURES, AUTO_NOTES, featureOf, timeoutOf, featuresOfSetting };
