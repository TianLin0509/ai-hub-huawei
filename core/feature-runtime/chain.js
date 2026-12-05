'use strict';
// 兜底链：按 resolveRuntime 给的顺序依次跑各方式，失败分类后决定降级还是停下。
//   可降级的失败（超时、限流、代理不可用、流中断、协议错误、步数超限、只读越权）→ 换下一档，给一行「已改用 X，原因：Y」；
//   登录失效 / 取消 / 动作超限 → 直停；
//   已经执行过动作（actions 非空）→ 直停并带回已做清单，不重问（防重复建会话、设提醒）；
//   用户手动指定的档 → 不自动换，只提示；字幕这类 noFallback 功能 → 不降级。
// 降级成功后记住 30 分钟（resolve.noteDowngrade），界面「改回」调 revert(feature)。
const catalog = require('./catalog');
const failure = require('./failure');
const resolver = require('./resolve');

const label = m => catalog.MODE_LABELS[m] || m;

// 降级提示出口：runFeature 自己的降级和各功能适配层（noteFallback）都发到这里，主进程转给界面显示「已改用 X，原因 Y」+「改回」。
const listeners = new Set();
function onNotice(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function noteFallback(note = {}) {
  const n = { ...note, at: Date.now() };
  if (!n.text && n.to) n.text = `已改用${label(n.to)}，原因：${n.reason || '接口调用失败'}`;
  for (const fn of listeners) { try { fn(n); } catch { /* 界面已关 */ } }
  return n;
}

function normalize(out) {
  if (typeof out === 'string') return { ok: true, text: out };
  if (!out || typeof out !== 'object') return { ok: false, failure: failure.make('other', { detail: '没有返回结果' }) };
  if (out.ok === false || out.failure || out.error) return { ...out, ok: false, failure: failure.classify(out.failure || out.error || 'failed') };
  return { ...out, ok: true };
}

async function runFeature({ feature, runners = {}, onNotice, prefer, dataDir, signal, resolved } = {}) {
  const f = catalog.featureOf(feature);
  const r = resolved || resolver.resolveRuntime(f.id, { prefer, dataDir });
  const notices = [];
  const notify = n => { notices.push(n); try { onNotice?.(n); } catch { /* 回调出错不影响主流程 */ } noteFallback({ ...n, to: n.mode }); };
  const order = [r.mode, ...r.chain].filter(m => m && typeof runners[m] === 'function');
  if (!order.length) {
    const why = r.reason || '这个功能当前没有可用的方式';
    return { ok: false, mode: r.mode, failure: failure.make('proxy', { detail: why }), notices, resolved: r };
  }
  let firstReason = '';
  // 代理级失败（连不上、限流、超时）时，同一代理的另一档接口（接口 ↔ 接口 + 工具）必然同样失败：直接跳过，免得连出两条提示。
  const PROXY_LEVEL = new Set(['proxy', 'rate', 'timeout']);
  for (let i = 0; i < order.length; i++) {
    const mode = order[i];
    let out;
    try { out = normalize(await runners[mode]({ feature: f.id, mode, source: r.source, model: r.model, signal })); }
    catch (e) { out = { ok: false, failure: failure.classify(e, { source: r.source }) }; }
    if (out.ok) {
      if (i > 0) resolver.noteDowngrade(f.id, mode, order[0], firstReason);
      return { ...out, mode, notices, resolved: r };
    }
    const fail = { ...out.failure };
    const actions = Array.isArray(out.actions) ? out.actions : [];
    if (actions.length) fail.fallback = false;
    if (catalog.PROXY_MODES.includes(mode) && PROXY_LEVEL.has(fail.kind))
      for (let j = order.length - 1; j > i; j--) if (catalog.PROXY_MODES.includes(order[j])) order.splice(j, 1);
    const next = order[i + 1];
    const stop = !fail.fallback || r.manual || f.noFallback || !next || signal?.aborted;
    if (stop) {
      if (r.manual && fail.fallback && order.length === 1)
        notify({ feature: f.id, mode, from: mode, kind: fail.kind, reason: fail.message, manual: true,
          text: `${label(mode)}失败：${fail.message}（这一项手动指定了方式，没有自动改用其他方式）` });
      return { ok: false, mode, failure: fail, actions, notices, resolved: r };
    }
    if (!firstReason) firstReason = fail.message;
    notify({ feature: f.id, mode: next, from: mode, kind: fail.kind, reason: fail.message, revert: true,
      text: `已改用${label(next)}，原因：${fail.message}` });
  }
  return { ok: false, mode: order.at(-1), failure: failure.make('other'), notices, resolved: r };
}

module.exports = { runFeature, onNotice, noteFallback };
