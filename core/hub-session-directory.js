'use strict';
// Hub 会话目录：公司助理的会话工具（core/company-assistant/hub-tools.js）和 hub 命令（core/hub-cli/service.js）共用的一份
// 「哪些会话能被列出、读、发话」与状态口径（2026-11-28 从 hub-tools.js 抽出，行为不变）。
// 特殊会话名单只有这一份（助理自己、论坛摘要、前台与拍图助理等）：这些会话不出现在列表里，不能被读，也不能被发话；
// 群聊成员同样不管。
const { isCodeAgentKind } = require('./ai-kinds');

const SPECIAL = new Set(['company-assistant', 'company-forum', 'hub-assistant', 'hub-photo-assistant']);
const BRIDGE_PURPOSES = new Set();
const LABELS = { stuck: '卡住了，在等你确认或选择', running: '运行中', reply: '答完了，在等你回复', idle: '空闲', closed: '没打开（发话时自动恢复）' };
const baseKind = k => String(k || '').replace(/-resume$/, '');
const short = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
const idOf = s => (s && (s.id || s.hubId)) || '';

// 会话状态（Hub 侧栏同一套事实：CLI hook 上报的运行与等待）。
function rowOf(s, open, { isAgentTurnActive } = {}) {
  const id = idOf(s);
  const busy = open && (!!isAgentTurnActive?.(id) || s.status === 'running');
  const needs = open && (s.needsUserInput === true || s.attentionState === 'needs-input');
  const state = !open ? 'closed' : needs && busy ? 'stuck' : busy ? 'running' : needs ? 'reply' : 'idle';
  return { id, title: String(s.title || s.name || '未命名会话').slice(0, 100), kind: baseKind(s.kind), cwd: s.cwd || '', open, state, label: LABELS[state],
    waitingText: state === 'stuck' ? short(s.waitingText || '', 300) : '', lastActiveAt: Number(s.lastOutputAt) || Number(s.updatedAt) || Number(s.createdAt) || null };
}

// 能被列出、读、发话的会话：特殊会话与群聊成员除外。调用方再按各自身份加条件（助理排除自己的问答会话等）。
function manageableBase(s) { return !!s && !!idOf(s) && !SPECIAL.has(s.purpose) && !s.meetingId; }
function isBridge(s) { return !!s && BRIDGE_PURPOSES.has(s.purpose); }

// 打开的在前，没打开的按最近活动取前 closed 个。
function listRows({ getAllSessions, listKnownSessions, isAgentTurnActive, manageable = manageableBase, closed = 20 } = {}) {
  const live = (getAllSessions?.() || []).filter(s => manageable(s)).map(s => rowOf(s, true, { isAgentTurnActive }));
  const seen = new Set(live.map(r => r.id));
  const old = (listKnownSessions?.() || []).filter(s => manageable(s) && !seen.has(idOf(s))).map(s => rowOf(s, false))
    .sort((x, y) => (y.lastActiveAt || 0) - (x.lastActiveAt || 0)).slice(0, closed);
  return [...live, ...old];
}

module.exports = { SPECIAL, BRIDGE_PURPOSES, LABELS, baseKind, short, idOf, rowOf, manageableBase, isBridge, listRows, isCodeAgentKind };
