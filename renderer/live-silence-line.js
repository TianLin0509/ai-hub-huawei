'use strict';
// 卡片「绝不沉默」兜底行（结构化会话）：长时间只显示「工作中」看不出在干什么，让人不安。
// 回合在跑，但卡片超过 15 秒没有新的可见内容：在「工作中」下面补一行
//   Claude 正在工作 · 已 18 分钟 · 最近一步：读 session-manager.js（12 秒前）
// 最近一个工具还在跑（长命令、长测试，CLI 这期间不发流事件）不判卡住，写「正在跑 xxx · 已 N 分钟」；
// 只有没有在跑的工具、且超过门限（结构化卡片随状态行 90 秒，其余 3 分钟）没有任何输出，才说「可能卡住」并给「看后台」「停止」；
// 在跑的工具不算没输出（跑 5 分钟的命令不误报）。工具在跑但 30 分钟没有任何输出，也说可能卡住。
// 「最近一步」与「在跑的工具」只认本轮开始之后的：旧回合留下的 running 工具（中断、结果丢失）不算。
// 纯函数：只读传进来的回合与时间，不改状态、不发请求。
const path = require('path');
const { normalizeToolActivity } = require('../core/turn-presentation.js');

const QUIET_MS = 15 * 1000;
// 「可能卡住」门限：非结构化卡片保持 3 分钟（开关全关零影响）；结构化卡片由调用方传状态行结论 stale
// （renderer/channel-status.js，90 秒、同一时间来源），两处不会一处说卡住、一处没说。
const STUCK_MS = 3 * 60 * 1000;
const LONG_TOOL_MS = 30 * 60 * 1000;
// 工具开始时间与本轮开始时间都由 Hub 主进程打点；留 2 秒余量，防同一时刻的先后差。
const TURN_SLACK_MS = 2000;
// 测试钩子：真机验收用缩短的阈值（window.__HUB_SILENCE_MS = { quiet, stuck, longTool }），正常运行不设。
function thresholds() {
  const o = (typeof globalThis !== 'undefined' && globalThis.__HUB_SILENCE_MS) || null;
  const pick = (k, d) => (Number(o && o[k]) > 0 ? Number(o[k]) : d);
  return { quiet: pick('quiet', QUIET_MS), stuck: pick('stuck', STUCK_MS), longTool: pick('longTool', LONG_TOOL_MS) };
}
const VERB = { read: '读', search: '搜', edit: '改', delete: '删', move: '移动', execute: '跑', fetch: '取', think: '计划' };

function spanText(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return s + ' 秒';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' 分钟';
  return Math.floor(m / 60) + ' 小时' + (m % 60 ? ' ' + (m % 60) + ' 分' : '');
}

// 最近一步：本轮最后一个（非子 Agent 内部的优先）工具调用；本轮有在跑的工具时取在跑的那个。
// since（本轮开始时间）> 0 时只认本轮的工具：开始时间（工具自己的，没有就取所在助手卡的时间）早于本轮的不算；
// 说不清时间的也不算，宁可不写「最近一步」，也不让旧回合的 running 工具把新一轮挂成「正在跑 … · 已 N 小时」。
function isRunningTool(tool) {
  const status = normalizeToolActivity(tool).status;
  return status === 'running' || status === 'pending';
}
// 本轮的工具（按卡片顺序）；since 为 0 时不过滤。
function roundTools(turns, since = 0) {
  const list = Array.isArray(turns) ? turns : [];
  const floor = Number(since) > 0 ? Number(since) - TURN_SLACK_MS : 0;
  const out = [];
  for (const turn of list) {
    if (!turn || turn.role !== 'assistant') continue;
    for (const tool of turn.toolCalls || []) {
      if (!tool) continue;
      const startedAt = Number(tool.startedAt) || Number(turn.ts) || 0;
      if (floor && startedAt < floor) continue;
      out.push({ tool, startedAt });
    }
  }
  return out;
}
function lastStep(turns, since = 0) {
  const tools = roundTools(turns, since);
  if (!tools.length) return null;
  // 本轮只要还有任何一个工具在跑（不止最后一个：并行调用、子 Agent 里的长命令），就按它写「正在跑」、不判卡住。
  const running = tools.filter(x => isRunningTool(x.tool));
  const pool = running.length ? running : tools;
  const own = pool.filter(x => !x.tool.parentToolUseId);
  return describeStep((own.length ? own : pool).at(-1));
}
function describeStep({ tool, startedAt }) {
  const a = normalizeToolActivity(tool);
  let detail = String(a.detail || '').split('\n')[0].trim();
  if (detail.startsWith('{') || detail === a.name) detail = '';
  if (detail && ['read', 'edit', 'delete', 'move'].includes(a.kind) && !/\s/.test(detail)) detail = path.basename(detail.replace(/\\/g, '/'));
  if (detail && a.kind === 'execute') detail = detail.replace(/^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*)+/i, '') || detail;
  if (detail.length > 40) detail = detail.slice(0, 39) + '…';
  const verb = VERB[a.kind];
  const text = verb ? verb + (detail ? ' ' + detail : '') : a.name + (detail ? ' ' + detail : '');
  const running = a.status === 'running' || a.status === 'pending';
  return { text, running, startedAt, at: Number(tool.completedAt) || startedAt };
}

// 可见内容签名：回合数 + 最新助手卡的工具数、各工具状态、正文与进展行长度。变了就算「有新可见内容」。
function visibleSignature(turns) {
  const list = Array.isArray(turns) ? turns : [];
  const last = [...list].reverse().find(t => t && t.role === 'assistant');
  if (!last) return String(list.length);
  // 末条进展 / 正文的长度也进签名：流式输出在同一条里增长时算有新可见内容，重置 15 秒计时。
  const lastMsg = (last.displayMessages || []).at(-1);
  return [list.length, last.id, (last.toolCalls || []).map(t => t && (t.status || '')).join(''),
    String(last.text || '').length, (last.displayMessages || []).length, String(lastMsg && lastMsg.text || '').length,
    String(last.thinking || '').length].join('|');
}

// now：当前时间；startedAt：本轮开始；lastVisibleAt：卡片最近一次出现新可见内容；lastEventAt：最近一次收到流事件。
// stale：状态行（channelUi.statusFor）的「没有输出」结论；给了就以它为准，两处不会一处说卡住、一处没说。
function silenceLine({ now = Date.now(), startedAt = 0, lastVisibleAt = 0, lastEventAt = 0, turns = [], label = 'Claude', stale } = {}) {
  const { quiet, stuck, longTool } = thresholds();
  // 夹到不早于本轮开始：上一轮留下的旧时间不能让新一轮刚开始就报「正在工作 · 已静止 N 分钟」或「可能卡住」。
  const floor = Number(startedAt) > 0 ? Number(startedAt) : 0;
  const visibleAt = Math.max(Number(lastVisibleAt) || 0, floor) || now;
  if (now - visibleAt < quiet) return null;
  const elapsed = startedAt > 0 ? ' · 已 ' + spanText(now - startedAt) : '';
  const step = lastStep(turns, floor);
  const eventAt = Math.max(Number(lastEventAt) || 0, visibleAt);
  if (step && step.running) {
    const toolFor = step.startedAt > 0 && now >= step.startedAt ? ' · 已 ' + spanText(now - step.startedAt) : '';
    // 长命令期间 CLI 本来就不发流事件；但 30 分钟一点动静都没有，也提示可能卡住，给「看后台」「停止」。
    if (now - eventAt >= longTool) return { stuck: true, text: `可能卡住：${label} 正在${step.text}${toolFor}，${spanText(now - eventAt)}没有任何输出` };
    return { stuck: false, text: `${label} 正在${step.text}${toolFor}` };
  }
  if (typeof stale === 'boolean' ? stale : now - eventAt >= stuck) {
    return { stuck: true, text: `可能卡住：${spanText(now - eventAt)}没有收到 ${label} 的任何输出${elapsed}` };
  }
  const stepText = step ? ` · 最近一步：${step.text}${step.at > 0 && now >= step.at ? `（${spanText(now - step.at)}前）` : ''}` : '';
  return { stuck: false, text: `${label} 正在工作${elapsed}${stepText}` };
}

module.exports = { silenceLine, lastStep, visibleSignature, spanText, QUIET_MS, STUCK_MS, LONG_TOOL_MS };
