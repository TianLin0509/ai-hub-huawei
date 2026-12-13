'use strict';
// 只取已加载账本的每日合计。团队页和握手都不触发扫描，也不读账号名称。
const CAP = 'usage1';
const WINDOW = 62;
const supports = m => Array.isArray(m?.caps) && m.caps.includes(CAP);
const amount = n => Number.isSafeInteger(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER / WINDOW;
const blank = state => ({ state, syncedAt: 0, days: {}, partial: false });

function sumRows(rows) {
  if (!Array.isArray(rows)) return null;
  let total = 0;
  for (const row of rows) {
    if (!Array.isArray(row)) return null;
    for (let i = 3; i <= 6; i++) {
      if (!amount(row[i])) return null;
      total += row[i]; // 非缓存输入 + 缓存读取 + 缓存写入 + 输出，与本机账本一致。
    }
  }
  return amount(total) ? total : null;
}

// 日期由本机生成，不转发账号、模型、路径等原文。无记录和明确的 0 分开。
function totals(source, now, dayKey, fromLedger) {
  if (!source || !Number.isSafeInteger(source.syncedAt) || source.syncedAt <= 0 ||
      source.syncedAt > now + 5 * 60000 || !source.days || typeof source.days !== 'object' ||
      Array.isArray(source.days)) return null;
  const days = {};
  let partial = fromLedger ? source.errors > 0 : source.partial === true;
  const date = new Date(now), last = dayKey(source.syncedAt);
  for (let i = 0; i < WINDOW; i++, date.setDate(date.getDate() - 1)) {
    const key = dayKey(date.getTime());
    if (!Object.hasOwn(source.days, key) || key > last) continue;
    const count = fromLedger ? sumRows(source.days[key]) : source.days[key];
    if (amount(count)) days[key] = count;
    else partial = true;
  }
  return { syncedAt: source.syncedAt, days, partial };
}

// 数据只在双方启用后的已认证 hello 回包里传一次，后续按账本统计时间做增量。
// 队友对象仅作内存键。移除后再邀请的同编号队友不会继承上一次连接的数字。
function createUsageExchange({ tokenUsage, now, dayKey, enabled, notify }) {
  const cache = new Map(), pending = new Map();
  function reset() { cache.clear(); pending.clear(); }
  function forget(m) { pending.delete(m); cache.delete(m); }
  function put(m, row) {
    const old = cache.get(m);
    if (old?.state === row.state && old.syncedAt === row.syncedAt) return;
    cache.set(m, row);
    notify();
  }
  function query(m) {
    if (!supports(m)) return {};
    if (!enabled()) return { usageSince: null };
    const q = { usageSince: cache.get(m)?.syncedAt || 0 };
    pending.set(m, q);
    return q;
  }
  function answer(m, req) {
    if (!supports(req)) { forget(m); return {}; }
    if (!enabled()) return { usage: null };
    if (req.usageSince === null) {
      pending.delete(m);
      put(m, blank('off'));
      return {};
    }
    if (!Number.isSafeInteger(req.usageSince) || req.usageSince < 0) return {};
    const ledger = tokenUsage?.ledger;
    if (!ledger?.syncedAt) return { usage: { syncedAt: 0 } };
    if (ledger.syncedAt === req.usageSince) return { usage: { syncedAt: req.usageSince } };
    return { usage: totals(ledger, now(), dayKey, true) || { syncedAt: 0 } };
  }
  function accept(m, q, resp) {
    if (!supports(resp)) { forget(m); return; }
    // 迟到的回包不得覆盖撤销、移除或较新的握手。
    if (!enabled() || pending.get(m) !== q) return;
    pending.delete(m);
    const usage = resp.usage;
    if (usage === null) return put(m, blank('off'));
    if (usage?.syncedAt === 0) return put(m, blank('empty'));
    if (q.usageSince && usage?.syncedAt === q.usageSince) return;
    const at = now();
    if (Number.isSafeInteger(usage?.syncedAt) && usage.syncedAt > at + 5 * 60000) return put(m, blank('clock'));
    const data = totals(usage, at, dayKey, false);
    put(m, data ? { state: 'ready', ...data } : blank('pending'));
  }
  function snapshot(members) {
    const on = enabled(), at = now();
    const data = totals(tokenUsage?.ledger, at, dayKey, true);
    const running = !!tokenUsage?.running;
    const self = { ...blank('empty'), ...data, running,
      state: tokenUsage?.error ? 'error' : running ? 'running' : data ? 'ready' : 'empty' };
    const mates = {};
    for (const m of members) {
      const state = !on ? 'off' : m.rejectedMe ? 'removed' : m.unsupported || !supports(m) ? 'old' : '';
      const row = state ? blank(state) : cache.get(m) || blank('pending');
      // 断线时保留最后一份汇总和它的统计时间，只展示窗口内的日期。
      const visible = row.state === 'ready' && totals(row, at, dayKey, false);
      mates[m.id] = visible ? { state: 'ready', ...visible } : blank(row.state === 'ready' ? 'pending' : row.state);
    }
    return { enabled: on, self, mates };
  }
  return { query, answer, accept, forget, reset, snapshot };
}

module.exports = { CAP, createUsageExchange };
