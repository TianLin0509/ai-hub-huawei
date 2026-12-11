'use strict';

// 分支会话的卡片视图必须能看到分支之前的对话。
//
// 各家 CLI 的 fork 语义完全不同（2026-08-28 对 ~/.codex/sessions 与
// ~/.claude/projects 下真实 fork 产物实测）：
//   * Claude `--resume <id> --fork-session`：新 jsonl **整份复制**父会话历史，
//     只把 sessionId 改写成新的 → 卡片视图天然继承。
//   * Codex `codex fork <sid>`：新 rollout 里 **一条父历史都没有**。四个真实
//     fork 文件里「首个 task_started 之前的 response_item/message」全是 0 条，
//     父对话只活在内存与父 rollout 里 → 卡片视图从分支那一刻开始，之前的全丢。
//
// 所以继承必须由 Hub 自己补：沿 branchSourceSessionId 往上找祖先 transcript，
// 取 fork 时间点之前的 turn 拼到前面。对 Claude 也照跑一遍是安全的——去重按
// 「id + 签名」或「时间戳 + 签名」一条抵一条，会把已经复制过来的部分滤掉，不会出现双份。

const MAX_BRANCH_DEPTH = 6;
const SIGNATURE_TEXT_CHARS = 400;

function normalizeText(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

// role + 正文前缀。父子两侧的同一条消息可能带不同的 id（Codex 用 rollout 行号做
// id，有的 Claude 版本 fork 会重写 uuid），所以签名不含 id；去重时配上 id 或时间戳
// 才算同一条（见 mergeInheritedTurns），单靠签名会吞掉重复的短轮次（Issue #984）。
function turnSignature(turn) {
  const role = String((turn && turn.role) || '');
  return `${role}|${normalizeText(turn && turn.text).slice(0, SIGNATURE_TEXT_CHARS)}`;
}

function finiteTs(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

function earliestTurnTs(turns) {
  let earliest = 0;
  for (const turn of Array.isArray(turns) ? turns : []) {
    const ts = finiteTs(turn && turn.ts);
    if (!ts) continue;
    if (!earliest || ts < earliest) earliest = ts;
  }
  return earliest;
}

// fork 发生的时刻。父会话在分支之后可能继续往前跑，那部分不属于这条分支，必须切掉。
// 优先级：活会话的 createdAt（Hub 建会话紧接着就 spawn fork）→ provider 自己写的
// fork 时间戳 → 子会话最早一条 turn。落盘的会话记录没有 createdAt 字段（实测
// sessions/*.json 只有 lastMessageTime/updatedAt/savedAt），所以后两档不是可选项。
function resolveForkTimestamp({ session, childTurns, providerForkAt } = {}) {
  const candidates = [
    finiteTs(session && session.createdAt),
    finiteTs(providerForkAt),
    earliestTurnTs(childTurns),
  ].filter(Boolean);
  if (!candidates.length) return 0;
  return Math.min(...candidates);
}

// 把祖先 turn 标记出来并前置。已经出现在子 transcript 里的（Claude 复制过来的那批）
// 按「id + 签名」、id 被重写时按「时间戳 + 签名」一条抵一条滤掉；fork 之后父会话
// 自己继续产生的那批按时间戳滤掉。
function mergeInheritedTurns(inheritedTurns, childTurns, { forkAt = 0, sourceSessionId = null } = {}) {
  const cut = finiteTs(forkAt);
  const before = (Array.isArray(inheritedTurns) ? inheritedTurns : [])
    .filter(turn => turn && turn.role && !(cut && finiteTs(turn.ts) && finiteTs(turn.ts) > cut));
  const child = markCopiedPrefix(Array.isArray(childTurns) ? childTurns : [], inheritedTurns, sourceSessionId);
  // A parent turn is skipped only when the child file holds that very record: same id +
  // signature, or — when the fork rewrote the ids — same timestamp + signature (same rule as
  // claude-transcript-lineage.js). Each child record offsets at most one parent turn, so a
  // parent's repeated short turns ("继续" twice) and ones the child says again later stay
  // (Issue #984). Records without a timestamp never match by time.
  const used = new Uint8Array(child.length);
  const byId = new Map(), byTs = new Map();
  const bucket = (map, key, index) => { const list = map.get(key); if (list) list.push(index); else map.set(key, [index]); };
  const take = (map, key) => {
    const list = map.get(key);
    while (list && list.length) { const index = list.pop(); if (!used[index]) { used[index] = 1; return true; } }
    return false;
  };
  child.forEach((turn, index) => {
    if (!turn) return;
    const signature = turnSignature(turn);
    if (turn.id != null) bucket(byId, `${turn.id}|${signature}`, index);
    const ts = finiteTs(turn.ts);
    if (ts > 0) bucket(byTs, `${ts}|${signature}`, index);
  });
  const prefix = [];
  for (const turn of before) {
    if (!normalizeText(turn.text)) continue;
    const signature = turnSignature(turn);
    if (turn.id != null && take(byId, `${turn.id}|${signature}`)) continue;
    const ts = finiteTs(turn.ts);
    if (ts > 0 && take(byTs, `${ts}|${signature}`)) continue;
    prefix.push({
      ...turn,
      // id 必须换掉：子会话自己的卡片可能用同一套 id 空间（Codex 的 id 由 rollout
      // 行号推出来），不加前缀会被 mountSessionTurnCard 当成同一张卡去重掉。
      id: `branch-inherited:${String(turn.id || prefix.length)}`,
      inherited: true,
      inheritedFrom: sourceSessionId || (turn.inheritedFrom || null),
    });
  }
  return prefix.concat(child);
}

// Claude 的分支文件开头就是整份复制来的父历史（记录 uuid 原样保留，只改 sessionId）。
// 它们也是「分支前」的对话，要和 Codex 分支一样打上标记。只认子会话开头那一段：
// 与父会话同 id、同正文的条目；分支里后来说的同样一句话（如「继续」）id 不同，不算。
// 这里不能按 forkAt 截父会话：落盘记录没有 createdAt，forkAt 会退到子会话最早一条，
// 也就是复制段的第一条。id 保留子文件里的原值：工具输出按需读取认的是这份文件。
function markCopiedPrefix(child, parentTurns, sourceSessionId) {
  const parent = new Set((Array.isArray(parentTurns) ? parentTurns : [])
    .filter(turn => turn && turn.id != null && turn.role)
    .map(turn => `${turn.id}|${turnSignature(turn)}`));
  let copied = 0;
  while (copied < child.length && child[copied] && child[copied].id != null
    && parent.has(`${child[copied].id}|${turnSignature(child[copied])}`)) copied += 1;
  if (!copied) return child;
  return child.map((turn, index) => index < copied && !turn.inherited
    ? { ...turn, inherited: true, inheritedFrom: sourceSessionId || null } : turn);
}

function applyTailLimit(turns, limit, fromTail) {
  const list = Array.isArray(turns) ? turns : [];
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit >= list.length) return list;
  return fromTail === false ? list.slice(0, limit) : list.slice(list.length - limit);
}

module.exports = {
  MAX_BRANCH_DEPTH,
  applyTailLimit,
  earliestTurnTs,
  mergeInheritedTurns,
  resolveForkTimestamp,
  turnSignature,
};
