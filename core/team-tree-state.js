'use strict';
// 多级负责人树的五种状态：侧栏与 hub tree show 共用这一套口径。
//   stuck 卡住    额度用完、出错、超过约定时间没输出（由调用方给 extras.stuck）
//   decision 决策 等用户输入 / 授权 / 回答，或有待用户拍板的事（待批招人计划等）
//   work 工作     在跑、等后台任务、定时续跑
//   wait 等待     自己空闲或休眠，但有在干活的下级或在途作业
//   done 完结     已交付验收、离队休眠，或空闲且没有下级、没有待办
// 映射以 core/session-sidebar-state.js sidebarItemClassification 的 state 为准；拿不准的一律归 work，宁可漏报也不误报卡住。
const STATES = Object.freeze(['stuck', 'decision', 'work', 'wait', 'done']);
const { isBackgroundPurpose } = require('./session-background-purpose');
// 惰性取：会话目录引了 ai-kinds，避免本模块被纯前端打包时连带。
const directory = () => require('./hub-session-directory');
const RANK = Object.freeze({ stuck: 0, decision: 1, work: 2, wait: 3, done: 4 });
const LABELS = Object.freeze({ stuck: '卡住', decision: '决策', work: '工作', wait: '等待', done: '完结' });

// 侧栏细分 state → 五态的基础映射（不看下级）。null 表示「要看下级和待办再定」。
const BASE = Object.freeze({
  quota: 'stuck', error: 'stuck',
  wait: 'decision',
  run: 'work', bg: 'work', timer: 'work', unknown: 'work',
  idle: null, dorm: null, unread: null,
});

// classification：sidebarItemClassification 的返回（只用 .state），也可直接传字符串。
// extras：{ stuck, decision, childBusy: 有下级在工作/等待/卡住/决策, inflight: 有在途作业或排队待办, delivered: 已交卷或已离队 }
function state5(classification, extras = {}) {
  const raw = typeof classification === 'string' ? classification : classification?.state;
  const state = String(raw || '');
  if (extras.stuck) return 'stuck';
  const base = Object.hasOwn(BASE, state) ? BASE[state] : 'work';
  if (base === 'stuck' || base === 'decision') return base;
  if (extras.decision) return 'decision';
  if (state === 'rate') return 'wait';
  if (base === 'work') return 'work';
  if (extras.delivered && !extras.childBusy) return 'done';
  if (extras.childBusy || extras.inflight) return 'wait';
  return 'done';
}

// 最要紧的状态：stuck > decision > work > wait > done。空列表返回 null。
function worst(states) {
  let best = null;
  for (const s of states || []) if (RANK[s] !== undefined && (best === null || RANK[s] < RANK[best])) best = s;
  return best;
}

// 汇总一组节点（通常是某会话的全部下级）的五态计数，另附 top（最要紧的一种）。
function rollup(nodes) {
  const out = { stuck: 0, decision: 0, working: 0, waiting: 0, done: 0 };
  const key = { stuck: 'stuck', decision: 'decision', work: 'working', wait: 'waiting', done: 'done' };
  const seen = [];
  for (const n of nodes || []) {
    const s = typeof n === 'string' ? n : n?.state5;
    if (!key[s]) continue;
    out[key[s]]++; seen.push(s);
  }
  return { ...out, top: worst(seen) };
}

// 折叠行角标只报卡住和决策。
function badgeText(r) {
  const parts = [];
  if (r?.stuck) parts.push(`卡住 ${r.stuck}`);
  if (r?.decision) parts.push(`决策 ${r.decision}`);
  return parts.join(' · ');
}

// Hub 内部会话（自动标题、进展卡后台等）不进负责人树，也不能被挂接。
const INTERNAL_PURPOSE_RE = /^(hub-|memory-dream|daily-|auto-title$|progress-ghost$)/;

// 名单复用 hub 命令的会话目录与后台用途，不另抄一份。
function specialSessionReason(session) {
  const purpose = String(session?.purpose || '');
  if (purpose && INTERNAL_PURPOSE_RE.test(purpose)) return { code: 'special', reason: 'Hub 内部会话不进负责人树' };
  if (purpose && (directory().SPECIAL.has(purpose) || isBackgroundPurpose(purpose) || purpose === 'teammate-visitor')) return { code: 'special', reason: '助理、论坛、后台任务、队友来访这类会话不进负责人树' };
  if (session?.meetingId) return { code: 'special', reason: '群聊成员会话不进负责人树' };
  if (session?.autonomous === true || session?.hiddenFromSidebar === true) return { code: 'special', reason: '无人值守的后台会话不进负责人树' };
  return null;
}

const isSpecialTreeSession = session => !!specialSessionReason(session);

module.exports = { STATES, RANK, LABELS, BASE, state5, worst, rollup, badgeText, INTERNAL_PURPOSE_RE, specialSessionReason, isSpecialTreeSession };
