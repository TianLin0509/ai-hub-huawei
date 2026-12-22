'use strict';

// 卡片 Ctrl+F 搜整个会话的界面侧：检索交给主进程读会话记录（search-session-transcript），
// 命中在还没加载的更早部分时，卡片从已加载处一段段往前补到命中那张卡（再多带几条上下文），然后交回给查找条定位。
// 卡片窗口是「从最新一路连续到某处」，所以命中越早要补的卡越多：分段补（每段至少 REVEAL_STEP 条记录、随后翻倍），
// 每段完成报一次进度，段与段之间可取消（正在补的那段照常补完再停：中途作废会让已登记未上屏的卡丢失），不会整段卡住界面。
// 「已加载到哪」按页面上最早那张卡的回合 id 让主进程换算成离最新一条的位置，
// 不按分页条数猜：分页数的是原始记录条数，合并显示后卡片数会更少。
const REVEAL_CONTEXT_TURNS = 6;
const REVEAL_STEP = 200;
const REVEAL_MAX_ROUNDS = 200;
const BUSY_WAIT_MS = 100, BUSY_WAIT_MAX_MS = 60_000;

function createCardHistorySearch({ activeCardSession, pager, container, invoke, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  function sessionCards(root, sessionId) {
    if (!root) return [];
    return [...root.querySelectorAll(':scope > .turn-card[data-turn-id]')]
      .filter(card => card.dataset.optimistic !== 'true' && (!card.dataset.sessionId || card.dataset.sessionId === String(sessionId)));
  }
  function hasOlder() {
    const session = activeCardSession();
    return !!(session && pager.get(session.id).more);
  }
  function isMounted(hit) {
    const session = activeCardSession();
    if (!session || !hit) return false;
    return sessionCards(container(), session.id).some(card => card.dataset.turnId === String(hit.id));
  }
  async function search(query) {
    const session = activeCardSession();
    if (!session) return null;
    const cards = sessionCards(container(), session.id);
    return invoke('search-session-transcript', {
      hubSessionId: session.id,
      ccSessionId: session.ccSessionId || null,
      transcriptPath: session.transcriptPath || null,
      kind: session.kind || null,
      query,
      oldestLoadedId: cards[0]?.dataset.turnId || null,
      loadedCount: cards.length,
    });
  }
  function cardFor(root, sessionId, hit) {
    return sessionCards(root, sessionId).find(card => card.dataset.turnId === String(hit.id)) || null;
  }
  // 加载到命中那张卡出现为止。目标条数按命中位置估（fromEnd + 上下文），每段最多多补 REVEAL_STEP 条；
  // 到了目标还没出现（合并显示让卡片比记录少）就接着按段补。没进展、到头、切走会话、被取消就停。
  // onProgress({ cards }) 每段完成后报一次；token.cancelled 置真即取消（在段与段之间生效）。
  async function reveal(hit, { onProgress = () => {}, token = { cancelled: false } } = {}) {
    const session = activeCardSession();
    const root = container();
    if (!session || !root || !hit) return null;
    for (let waited = 0; pager.get(session.id).busy && waited < BUSY_WAIT_MAX_MS && !token.cancelled; waited += BUSY_WAIT_MS) await sleep(BUSY_WAIT_MS);
    let card = cardFor(root, session.id, hit);
    const target = Number(hit.fromEnd) + 1 + REVEAL_CONTEXT_TURNS;
    for (let round = 0; !card && round < REVEAL_MAX_ROUNDS && !token.cancelled; round += 1) {
      const state = pager.get(session.id);
      if (!state.more) break;
      const before = state.limit;
      // 每段至少 REVEAL_STEP 条、之后按已加载量翻倍：补一段的耗时随页面上卡片数增长，段数少一些总时间更短。
      const step = Math.max(REVEAL_STEP, before);
      const goal = before < target ? target : before + step;
      await pager.more(session.id, root, { limitTo: Math.min(goal, before + step) });
      if (token.cancelled || activeCardSession()?.id !== session.id) return null;
      card = cardFor(root, session.id, hit);
      onProgress({ cards: sessionCards(root, session.id).length });
      if (!card && pager.get(session.id).limit <= before) break;
    }
    return token.cancelled ? null : card;
  }
  function cancel(token) { if (token) token.cancelled = true; }
  const currentId = () => activeCardSession()?.id ?? null;
  return { hasOlder, isMounted, search, reveal, cancel, currentId };
}

module.exports = { createCardHistorySearch, REVEAL_CONTEXT_TURNS, REVEAL_STEP, REVEAL_MAX_ROUNDS };
