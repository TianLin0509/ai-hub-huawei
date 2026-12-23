'use strict';
// 同一个对象（如一个群）同时只跑一次刷新；跑的过程中又来的更新合并成下一次，跑完马上接着跑。
// 不设最小间隔：主进程空闲时和逐条刷新一样快，忙时不再越积越多。
// run 抛错或返回 false 表示这一批没刷成：连同新来的隔 retryMs 再试，连续失败 retries 次后放弃这一批（下次更新会再取最新）。
function createLatestOnly(run, { onError = error => console.error('[latest-only]', error), retries = 3, retryMs = 300 } = {}) {
  const active = new Map();
  return function request(key, item) {
    const current = active.get(key);
    if (current) { current.items.add(item); return current.done; }
    const state = { items: new Set([item]), done: null };
    active.set(key, state);
    state.done = (async () => {
      let failed = 0;
      while (state.items.size) {
        const items = state.items; state.items = new Set();
        let ok = true;
        try { ok = await run(key, items) !== false; } catch (error) { ok = false; onError(error); }
        if (ok) { failed = 0; continue; }
        if (++failed > retries) { failed = 0; continue; }
        for (const item of items) state.items.add(item);
        await new Promise(resolve => setTimeout(resolve, retryMs));
      }
      active.delete(key);
    })();
    return state.done;
  };
}
module.exports = { createLatestOnly };
