'use strict';
// 会话「最近真实活动」与「此刻在干什么」的统一口径（m22，2026-11-30）。给组队巡检、team status、hub CLI 用。
// PTY 会话：最近活动 = 最近一次终端字节（getGroupChatLastActivity），行为与以前一致。
//   另给出此刻的工具、等你审批/回答、交接阶段，让「在跑工具」和「真卡住」分得开。

const { activeTools } = require('./tool-activity');

function controllerState(manager, sessionId) {
  try {
    const controller = typeof manager?.getChannelController === 'function' ? manager.getChannelController() : manager?._channelController;
    return controller?.getState?.(sessionId) || null;
  } catch { return null; }
}

function lastActivityAt(manager, sessionId) {
  const pty = typeof manager?.getGroupChatLastActivity === 'function' ? Number(manager.getGroupChatLastActivity(sessionId)) || 0 : 0;
  const st = controllerState(manager, sessionId);
  return Math.max(pty, Number(st?.lastOutputAt) || 0);
}

// {structured, channel, phase, lastOutputAt, tools:[{name,startedAt}], waiting, waitingText, deferredTo, outboxPending}
function describe(manager, sessionId, now = Date.now()) {
  const entry = manager?.sessions?.get?.(sessionId);
  const info = entry?.info || null;
  const st = controllerState(manager, sessionId);
  const structured = !!info?.runtimeBackend;
  const tools = structured ? activeTools(manager, sessionId) : [];
  const runtime = info?.nativeRuntime || null;
  const waiting = structured ? runtime?.state === 'waiting' || info?.needsUserInput === true : false;
  const request = Array.isArray(runtime?.requests) ? runtime.requests[0] : null;
  const waitingText = waiting ? String(runtime?.reason || request?.params?.toolName || '等你确认').slice(0, 80) : '';
  return {
    structured,
    channel: st?.channel || info?.channel || (structured ? 'structured' : 'pty'),
    phase: st?.phase || null,
    lastOutputAt: lastActivityAt(manager, sessionId),
    tools, waiting, waitingText,
    deferredTo: st?.deferredTo || null,
    outboxPending: Number(st?.outboxPending) || 0,
    now,
  };
}

// 给人看的一句话：交接中 / 等你审批 / 正在执行 Bash 3 分钟 / 空
function activityText(d, now = Date.now()) {
  if (!d) return '';
  if (d.phase === 'handing-off') return '正在切换通道';
  if (d.waiting) return '等你确认：' + d.waitingText;
  if (d.tools && d.tools.length) {
    const t = d.tools[0];
    const min = t.startedAt ? Math.floor((now - t.startedAt) / 60000) : 0;
    return `正在执行 ${t.name}${d.tools.length > 1 ? ` 等 ${d.tools.length} 个工具` : ''}${min >= 1 ? ` · ${min} 分钟` : ''}`;
  }
  return '';
}

module.exports = { lastActivityAt, describe, activityText };
