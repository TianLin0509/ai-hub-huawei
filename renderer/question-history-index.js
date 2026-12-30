'use strict';

// 问题目录列全整段会话：重启或切换长对话后卡片只挂最近几页，更早的提问从主进程的整段索引取（与 Ctrl+F 共用缓存），
// 不提前加载卡片；用户点到某条早期提问时，再把卡片分页加载到该条附近并定位。
// - 已加载与否按卡片 id 判断（目录里去重），不按「已加载 N 条」推算：回答合并与多行展示会让按条数推算漏段。
// - 早期提问只在换会话（或记录路径/会话编号变化）时重取一次：新提问总在最新那页里，流式期间不反复整段重读磁盘。
// - 先清 inflight 再通知重画：打开会话时记录路径常在第一次取索引途中补齐，先清 inflight 才能立刻按新 key 重取。
const { plainWindowsPath } = require('../core/plain-windows-path');

const REVEAL_CONTEXT_TURNS = 6;
const FAIL_BACKOFF_MS = 15_000;
const MAX_AUTO_RETRIES = 3;
const REVEAL_MAX_ATTEMPTS = 24;
const BUSY_WAIT_MS = 100;
const BUSY_WAIT_MAX_MS = 60_000;

function createQuestionHistoryIndex({
  activeCardSession,
  pager,
  container,
  invoke,
  onChange,
  now = Date.now,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  retryLater = (fn, ms) => setTimeout(fn, ms),
  clearRetry = handle => clearTimeout(handle),
}) {
  let cache = null; // { key, sid, questions } 或失败时 { key, sid, failedAt, questions: 上一份或 null }
  let inflight = null;
  let retryKey = null;
  let retries = 0;
  let retryHandle = null;

  const keyOf = session => [
    session.id || '',
    plainWindowsPath(session.transcriptPath || '') || '',
    session.ccSessionId || '',
    session.codexSid || '',
    session.acpSid || '',
    session.kimiSid || '',
  ].join('|');

  // 同一会话换了记录路径或会话编号（刚补上路径、换号分叉）：新索引回来前先沿用上一份，目录不闪回只剩已加载的几条。
  const previous = session => (cache && cache.sid === session.id && cache.questions) || null;

  function cancelRetry() {
    if (retryHandle !== null && retryHandle !== undefined) {
      try { clearRetry(retryHandle); } catch {}
      retryHandle = null;
    }
  }

  function fetch(session, key) {
    if (inflight) return;
    cancelRetry();
    let ok = false;
    inflight = Promise.resolve(invoke('session-question-index', {
      hubSessionId: session.id,
      ccSessionId: session.ccSessionId || null,
      transcriptPath: session.transcriptPath || null,
      kind: session.kind || null,
    })).then(result => {
      if (result && !result.error && Array.isArray(result.questions)) {
        cache = { key, sid: session.id, questions: result.questions };
        ok = true;
      } else {
        cache = { key, sid: session.id, failedAt: now(), questions: previous(session) };
      }
    }).catch(error => {
      cache = { key, sid: session.id, failedAt: now(), questions: previous(session) };
      console.warn('[question-index] failed:', error && error.message);
    }).finally(() => {
      // 先清 inflight 再通知重画：若取索引途中记录路径补齐导致 key 变化，重画内触发的 unloaded() 才不会被旧 inflight 挡住。
      inflight = null;
      if (retryKey !== key) { retryKey = key; retries = 0; }
      if (ok) {
        retries = 0;
      } else if (retries < MAX_AUTO_RETRIES) {
        retries += 1;
        retryHandle = retryLater(() => {
          retryHandle = null;
          onChange?.();
        }, FAIL_BACKOFF_MS + 50);
      }
      onChange?.();
    });
  }

  // 整段会话的提问（从早到晚）；还有更早的页没加载时才需要。目录按卡片 id 去掉已挂载的那些。
  function unloaded() {
    const session = activeCardSession();
    if (!session || !pager.get(session.id).more) return [];
    const key = keyOf(session);
    if (!cache || cache.key !== key || (cache.failedAt != null && now() - cache.failedAt > FAIL_BACKOFF_MS)) {
      fetch(session, key);
    }
    return previous(session) || [];
  }

  function cardOf(root, sessionId, question) {
    return [...root.querySelectorAll(':scope > .turn-card.user')].find(card => (
      card.dataset.turnId === String(question.id)
      && (!card.dataset.sessionId || card.dataset.sessionId === String(sessionId))
    )) || null;
  }

  // 把卡片分页加载到这条提问附近；返回它的卡片。卡片按显示行与原始回合比例加载，
  // 一次没出现时放宽目标条数继续补载（最多 REVEAL_MAX_ATTEMPTS 轮），无进展或切走会话立即停止。
  async function reveal(question) {
    const session = activeCardSession();
    const root = container();
    if (!session || !root || !question) return null;
    for (let waited = 0; pager.get(session.id).busy && waited < BUSY_WAIT_MAX_MS; waited += BUSY_WAIT_MS) {
      await sleep(BUSY_WAIT_MS);
    }
    if (activeCardSession()?.id !== session.id) return null;
    let want = Math.max(Number(question.fromEnd) || 0, 0) + 1 + REVEAL_CONTEXT_TURNS;
    for (let attempt = 0; attempt < REVEAL_MAX_ATTEMPTS; attempt += 1) {
      const found = cardOf(root, session.id, question);
      const state = pager.get(session.id);
      if (found || !state.more) return found;
      const before = state.limit;
      const limitTo = Math.max(want, before + 1);
      await pager.more(session.id, root, { limitTo });
      if (activeCardSession()?.id !== session.id) return null;
      const afterFound = cardOf(root, session.id, question);
      if (afterFound) return afterFound;
      const afterState = pager.get(session.id);
      if (!afterState.more || afterState.limit <= before) return null;
      want = Math.max(want * 2, afterState.limit + (pager.PAGE_CARDS || 24));
    }
    return cardOf(root, session.id, question);
  }

  function reset(sessionId) {
    if (sessionId && cache && cache.sid !== sessionId) return;
    cancelRetry();
    cache = null;
    retryKey = null;
    retries = 0;
  }

  return { unloaded, reveal, reset };
}

module.exports = {
  createQuestionHistoryIndex,
  REVEAL_CONTEXT_TURNS,
  FAIL_BACKOFF_MS,
  MAX_AUTO_RETRIES,
  REVEAL_MAX_ATTEMPTS,
};
