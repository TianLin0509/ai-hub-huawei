'use strict';

// 三类会话的「后台」行为矩阵（2026-12-21 新口径，替代设计 v2 §2.3 约束）。renderer.js 的后台按钮、右键菜单与旧试点终端同步都从这里取结论，
// 单测（tests/unit-backstage-session-matrix.test.js）对同一份函数断言：
//   纯 PTY                ：点「后台」= 现状（切到真实终端视图）；右键菜单只有显示方式；不接旧试点终端。
//   新结构化               ：点「后台」= 默认立即打开真实终端（open-pty，群聊回答中受保护返回 blocked），按钮文案保持「后台」不变；
//                           「工作记录」保留在「后台」右键菜单（「查看工作记录」）；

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

// 后台按钮的动作、文字与提示。label 恒为空 = 按钮文案保持「后台」不变。
function backstagePlan(session, channelStatus, { inBackstage = false } = {}) {
  if (!isStructuredSession(session)) {
    return { action: 'toggle', title: inBackstage ? '返回卡片视图' : '查看后台输出', pressed: inBackstage, label: '' };
  }
  const plan = backstageClickAction(channelStatus, { inBackstage });
  if (plan.action === 'open-pty') {
    const blocked = groupTurnTerminalBlock(session);
    if (blocked) return { ...plan, action: 'blocked', blocked, title: blocked };
    // 群聊成员答了超过 10 分钟不再拦（可能卡住），但左键仍不打断：登记为答完再开；真卡住时右键「立即打开真实终端」。
    if (session.meetingId && session.runtimeBackend === 'claude-stream-json' && ['starting', 'running', 'waiting'].includes(session.nativeRuntime?.state)) return { ...plan, to: 'pty' };
  }
  return plan;
}

// 「后台」右键菜单里的真实终端条目：只有结构化会话有。
// 群聊成员一轮回答进行中：会打开终端的条目置灰，悬停说明「本轮回答完后可打开」（取消登记等其余条目不变）。
const OPENS_TERMINAL = new Set(['pty', 'pty-now', 'force']);
function terminalMenuItems(session, channelStatus) {
  if (!isStructuredSession(session)) return [];
  const items = realTerminalMenuItems(channelStatus);
  const blocked = groupTurnTerminalBlock(session);
  return blocked ? items.map(item => (OPENS_TERMINAL.has(item.to) ? { ...item, disabled: true, desc: blocked, info: blocked } : item)) : items;
}

module.exports = { sessionChannelClass, legacyTerminalTargets, backstagePlan, terminalMenuItems };
