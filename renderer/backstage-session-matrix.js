'use strict';

// 三类会话的「后台」行为矩阵（设计 v2 §2.3，硬约束）。renderer.js 的后台按钮、「⋯」菜单与旧试点终端同步都从这里取结论，
// 单测（tests/unit-backstage-session-matrix.test.js）对同一份函数断言：
//   纯 PTY                ：点「后台」= 现状（切到终端视图）；「⋯」只有显示方式；不接旧试点终端。
//   新结构化               ：点「后台」= 纯视图读记录（不交接、不起进程）；「⋯」多「打开真实终端 / 收起真实终端」；

const { backstageClickAction, realTerminalMenuItems, isStructuredSession } = require('./channel-status.js');
const { groupTurnTerminalBlock } = require('../core/session-channel-wiring');

function sessionChannelClass(session) {
  if (!session) return null;
  if (isStructuredSession(session)) return 'structured';
  if (session.codeagentRunMode === 'serve' || session.cardRunMode === 'card') return 'legacy-pilot';
  return 'pty';
}

function legacyTerminalTargets(session, showing) {
  if (!session || !showing || isStructuredSession(session)) return { cardRelay: false, serveTerminal: false };
  // 多次断线后自动改回终端的卡片会话（cardFallback）：按纯终端处理，不接旧试点的卡片接力。
  return { cardRelay: session.cardRunMode === 'card' && session.cardFallback !== true, serveTerminal: session.codeagentRunMode === 'serve' };
}

// 后台按钮的文字与提示。label 为空 = 保持「后台」原文（纯 PTY 与旧试点不变）。
function backstagePlan(session, channelStatus, { inBackstage = false } = {}) {
  if (!isStructuredSession(session)) {
    return { action: 'toggle', title: inBackstage ? '返回卡片视图' : '查看后台输出', pressed: inBackstage, label: '' };
  }
  return backstageClickAction(channelStatus, { inBackstage });
}

// 「⋯」里的真实终端条目：只有结构化会话有。
// 群聊成员一轮回答进行中：会打开终端的条目置灰，悬停说明「本轮回答完后可打开」（取消登记等其余条目不变）。
const OPENS_TERMINAL = new Set(['pty', 'pty-now', 'force']);
function terminalMenuItems(session, channelStatus) {
  if (!isStructuredSession(session)) return [];
  const items = realTerminalMenuItems(channelStatus);
  const blocked = groupTurnTerminalBlock(session);
  return blocked ? items.map(item => (OPENS_TERMINAL.has(item.to) ? { ...item, disabled: true, desc: blocked, info: blocked } : item)) : items;
}

module.exports = { sessionChannelClass, legacyTerminalTargets, backstagePlan, terminalMenuItems };
