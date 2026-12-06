'use strict';
// 卡片重画的两个降载工具（2026-12-06 压测：一轮几百次工具调用时，每个工具 hook 都把整张卡重画一遍，
// 每次都把几百条进展重新过 Markdown + DOMPurify，界面进程忙到假死，最后被 Hub 判定挂死而重载）。
//
// createTextRenderCache(render)：按文字缓存渲染结果。渲染只取决于文字本身时用；条数和总字数都有上限，最久没用的先丢，
//   太长的文字不进缓存。
// createRerenderCoalescer(rerender)：同一个键（卡片）的重画合并。空闲时第一下立即画（和原来一样同步）；
//   之后同一张卡的重画至少间隔 max(最短间隔, 上次重画耗时 × 倍数)（最长 1.5 秒），期间到的请求合成一次在间隔结束时画，
//   所以重画最多占界面进程约 1/(倍数+1) 的时间，卡片再大也留出响应点击的余量。
//   回合结束、切会话时 flush（立即画完排队的），新回合开始、回合已完成时 cancel（丢掉排队的旧卡重画）。

// 注意：缓存假定同一段文字的渲染结果不变。改了 Markdown 解析或 DOMPurify 净化配置（含增删 hook），要调用 clear() 清空缓存。
function createTextRenderCache(render, { maxEntries = 3000, maxChars = 4 * 1024 * 1024, maxTextChars = 256 * 1024 } = {}) {
  const cache = new Map();
  let chars = 0;
  function cached(text) {
    const key = typeof text === 'string' ? text : String(text ?? '');
    const hit = cache.get(key);
    if (hit !== undefined) { cache.delete(key); cache.set(key, hit); return hit; }
    const html = render(key);
    // 单条超过总上限的 1/4 不进缓存（只跳过，不为了它清掉整张表）。
    if (key.length <= maxTextChars && typeof html === 'string' && key.length + html.length <= maxChars / 4) {
      cache.set(key, html); chars += key.length + html.length;
      for (const [oldKey, oldHtml] of cache) {
        if (cache.size <= maxEntries && chars <= maxChars) break;
        cache.delete(oldKey); chars -= oldKey.length + oldHtml.length;
      }
    }
    return html;
  }
  cached.stats = () => ({ entries: cache.size, chars });
  cached.clear = () => { cache.clear(); chars = 0; };
  return cached;
}

function createRerenderCoalescer(rerender, { minGapMs = 120, costFactor = 4, maxGapMs = 1500, maxKeys = 64,
  now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const entries = new Map();
  const run = (key, entry) => {
    entry.timer = null;
    const started = now();
    try { rerender(key); } finally { entry.doneAt = now(); entry.costMs = entry.doneAt - started; }
  };
  // group：卡片所属的会话，用于按会话 flush / cancel（结束、新回合、切会话）。
  function schedule(key, { group = null } = {}) {
    let entry = entries.get(key);
    if (!entry) {
      if (entries.size >= maxKeys) for (const [k, e] of entries) if (!e.timer) entries.delete(k);
      entry = { timer: null, costMs: 0, doneAt: -Infinity, group };
      entries.set(key, entry);
    }
    if (group != null) entry.group = group;
    if (entry.timer) return 'merged';
    const wait = entry.doneAt + Math.min(maxGapMs, Math.max(minGapMs, entry.costMs * costFactor)) - now();
    if (wait <= 0) { run(key, entry); return 'now'; }
    entry.timer = setTimer(() => run(key, entry), wait);
    return 'scheduled';
  }
  const matching = (keyOrGroup, byGroup) => [...entries].filter(([k, e]) => e.timer && (byGroup ? e.group === keyOrGroup : k === keyOrGroup));
  // 排着队的立即画（回合结束要立刻显示最后一条工具的终态；切回会话不先闪旧内容）。
  // 它跑在结束收尾、选会话这些路径里：重画出错只记日志，不打断调用方。
  const runSafely = (k, e) => { try { run(k, e); } catch (error) { try { console.warn('[card-rerender] 排队的卡片重画出错，已跳过：', error && error.message || error); } catch { /* 无控制台 */ } } };
  function flush(key) { let n = 0; for (const [k, e] of matching(key, false)) { clearTimer(e.timer); runSafely(k, e); n++; } return n; }
  function flushGroup(group) { let n = 0; for (const [k, e] of matching(group, true)) { clearTimer(e.timer); runSafely(k, e); n++; } return n; }
  // 排着队的丢掉（回合已完成由完成路径整卡画过；新回合开始时旧卡不该再被反刷）。
  function cancel(key) { let n = 0; for (const [, e] of matching(key, false)) { clearTimer(e.timer); e.timer = null; n++; } return n; }
  function cancelGroup(group) { let n = 0; for (const [, e] of matching(group, true)) { clearTimer(e.timer); e.timer = null; n++; } return n; }
  function pending(key) { return !!entries.get(key)?.timer; }
  return Object.assign(schedule, { schedule, flush, flushGroup, cancel, cancelGroup, pending });
}

module.exports = { createTextRenderCache, createRerenderCoalescer };
