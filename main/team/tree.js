'use strict';
// 三三制多级负责人树（2026-12-10 移植）。
// 关系仍以 team 文件为准：A 的子会话 = A 队里在队的成员；中层 B 既有自己的 <B>.json（它是负责人），又是 A 队的一个成员。
// 本模块只读这份关系、做纯计算，不落盘：上级、下级、层数（顶层 = 1）、子树高度（单个会话 = 1）、能不能挂。
// 规则：无环；depth(新上级) + height(被挂会话的子树) ≤ 3；一个会话同时只有一个上级（再挂 = 移动）；直属超过 4 个只提醒不拦。
const MAX_LEVELS = 3;
const WIDE_WARN = 4;
// 在队：还挂在这棵树上的成员。已离队、建失败、中断的不算；排队中还没有会话编号，自然也不在树上。
const LIVE = new Set(['active', 'creating']);
const isLive = m => !!(m && m.sid && LIVE.has(m.status));
// 已脱离原队（不再归原上级、恢复后也不吸回去）：被移走、移到顶层、自己被删除、负责人被删除（2026-12-11 复核 r4 P1-1）。
// 交卷离队（delivered）和负责人请离（lead）不算：那两种仍按原队找回。renderer/team-ui.js 与 core/hub-cli/close.js 各有一份同样的清单，单测比对。
const LEFT_REASONS = Object.freeze(['detached', 'moved', 'deleted', 'lead-deleted']);
// 其中回到顶层、没有上级的（不含 moved：被移走的有新上级）。
const TOP_REASONS = Object.freeze(['detached', 'deleted', 'lead-deleted']);

function createTree(teamsOf) {
  const teams = () => { try { return [...(teamsOf() || [])]; } catch { return []; } };
  function index() {
    const leadOf = new Map(), kids = new Map(), leads = new Set(), pending = new Set();
    const at = m => Number(m.joinedAt) || Number(m.recalledAt) || Number(m.queuedAt) || 0;
    for (const t of teams()) {
      if (!t?.leadSid) continue;
      leads.add(t.leadSid);
      // 招人建会话中（creating、还没会话编号）：下级马上就有，按至少带一层下级算高度，并发挂接时不突破 3 级。
      if ((t.members || []).some(m => m && m.status === 'creating' && !m.sid)) pending.add(t.leadSid);
      for (const m of t.members || []) {
        if (!isLive(m) || m.sid === t.leadSid) continue;
        // 同一会话同时在两队在队（旧数据或落盘一半）：以最近一次挂接为现任上级（与 teamOfMember 同口径），树里不出现双亲。
        // 以挂接序号 moveSeq 为准（复审 r2 #1），旧数据没有的按 0 再比挂接时间。
        const seq = Number(m.moveSeq) || 0, had = leadOf.get(m.sid);
        if (had && (had.seq > seq || (had.seq === seq && had.at >= at(m)))) continue;
        leadOf.set(m.sid, { leadSid: t.leadSid, memberId: m.memberId, at: at(m), seq });
      }
    }
    for (const [sid, up] of leadOf) { if (!kids.has(up.leadSid)) kids.set(up.leadSid, []); kids.get(up.leadSid).push(sid); }
    return { leadOf, kids, leads, pending };
  }
  const parentOf = (sid, ix = index()) => ix.leadOf.get(sid)?.leadSid || null;
  const childrenOf = (sid, ix = index()) => (ix.kids.get(sid) || []).slice();
  // 顶层 = 1。数据坏成环时最多走 16 步，按已走层数返回，不死循环。
  function depthOf(sid, ix = index()) {
    let d = 1;
    for (let cur = parentOf(sid, ix), seen = new Set([sid]); cur && !seen.has(cur) && d < 16; cur = parentOf(cur, ix)) { seen.add(cur); d++; }
    return d;
  }
  function heightOf(sid, ix = index(), seen = new Set()) {
    if (seen.has(sid)) return 1;
    seen.add(sid);
    let h = 0;
    for (const k of childrenOf(sid, ix)) h = Math.max(h, heightOf(k, ix, seen));
    return Math.max(h + 1, ix.pending?.has(sid) ? 2 : 1);
  }
  // 子树里的全部会话（含自己）。
  function subtree(sid, ix = index()) {
    const out = new Set(), stack = [sid];
    while (stack.length) { const cur = stack.pop(); if (out.has(cur)) continue; out.add(cur); stack.push(...childrenOf(cur, ix)); }
    return out;
  }
  function rootOf(sid, ix = index()) {
    let cur = sid;
    for (let i = 0, seen = new Set(); parentOf(cur, ix) && !seen.has(cur) && i < 16; i++) { seen.add(cur); cur = parentOf(cur, ix); }
    return cur;
  }
  // 能不能把 sid 挂到 parentSid 下面：返回 null 表示可以，否则返回一句人话原因（code 供界面分类）。
  function checkAttach(parentSid, sid, ix = index()) {
    if (!parentSid || !sid) return { code: 'bad-id', reason: '会话编号无效' };
    if (parentSid === sid) return { code: 'self', reason: '不能挂到自己下面' };
    if (subtree(sid, ix).has(parentSid)) return { code: 'cycle', reason: '会成环：目标会话在它自己的下级里' };
    const depth = depthOf(parentSid, ix), height = heightOf(sid, ix);
    if (depth + height > MAX_LEVELS) return { code: 'depth', reason: `超过 ${MAX_LEVELS} 级：目标在第 ${depth} 级，被挂会话连同下级共 ${height} 级` };
    return null;
  }
  return { index, parentOf, childrenOf, depthOf, heightOf, subtree, rootOf, checkAttach, isLeadSid: (sid, ix = index()) => ix.leads.has(sid) };
}

module.exports = { createTree, MAX_LEVELS, WIDE_WARN, isLive, LEFT_REASONS, TOP_REASONS };
