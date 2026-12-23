'use strict';
// 会话栏快捷启动的三个位置（2026-12-22）：默认 CodeAgent、DSH、Claude Code；按最近 14 天的启动次数排前三，
// 每天最多换一次、只在打开 Hub 时换（免得刚记住位置就变）；用户固定的位置不动。纯函数 + localStorage。
const STORAGE_KEY = 'hub.quickLaunch.v1';
const DEFAULTS = Object.freeze(['codeagent', 'deepseek', 'claude']);
const SLOTS = DEFAULTS.length;
const WINDOW_MS = 14 * 86400000;
const LOG_LIMIT = 400;

// 启动记录里 DSH 写作 deepseek-acp，启动中心的按钮叫 deepseek；恢复的会话带 -resume。
const normalizeKind = kind => { const k = String(kind || '').replace(/-resume$/, ''); return k === 'deepseek-acp' ? 'deepseek' : k; };
const dayOf = now => { const d = new Date(now); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };

function read(storage) {
  let raw = null;
  try { raw = JSON.parse(storage?.getItem(STORAGE_KEY) || 'null'); } catch { /* 坏了按默认 */ }
  const okKind = k => (typeof k === 'string' && /^[a-z][a-z0-9-]{1,30}$/.test(k) ? k : null);
  const row = v => Array.from({ length: SLOTS }, (_, i) => okKind(Array.isArray(v) ? v[i] : null));
  return {
    pins: row(raw?.pins), order: row(raw?.order), day: typeof raw?.day === 'string' ? raw.day : '',
    log: (Array.isArray(raw?.log) ? raw.log : []).filter(x => Array.isArray(x) && okKind(x[0]) && Number.isFinite(x[1])).slice(-LOG_LIMIT),
  };
}
function write(storage, data) { try { storage?.setItem(STORAGE_KEY, JSON.stringify(data)); } catch { /* 存不下只影响排序 */ } return data; }

// 固定的先占位；其余位置按次数补，次数一样时原来在的优先、再按默认顺序。已经在前三的尽量留在原位置。
function arrange({ pins, order, log }, { now = Date.now(), allowed = () => true } = {}) {
  const count = new Map();
  for (const [kind, at] of log) if (now - at < WINDOW_MS && at <= now + 60000) count.set(kind, (count.get(kind) || 0) + 1);
  const base = [...order.filter(Boolean), ...DEFAULTS];
  const pinned = pins.map(k => (k && allowed(k) ? k : null));
  const pool = [...new Set([...base, ...count.keys()])].filter(k => allowed(k) && !pinned.includes(k));
  const at = k => { const i = base.indexOf(k); return i < 0 ? 99 : i; };
  pool.sort((a, b) => (count.get(b) || 0) - (count.get(a) || 0) || at(a) - at(b));
  const free = pinned.filter(k => !k).length, winners = pool.slice(0, free);
  const result = pinned.slice();
  const seats = order.some(Boolean) ? order : DEFAULTS;
  seats.forEach((k, i) => { if (!result[i] && winners.includes(k)) { result[i] = k; winners.splice(winners.indexOf(k), 1); } });
  for (let i = 0; i < SLOTS; i += 1) if (!result[i]) result[i] = winners.shift() || null;
  return result;
}

// 打开 Hub 时调用：换了一天才重排，否则原样返回。
function slotsAtStartup(storage, { now = Date.now(), allowed = () => true } = {}) {
  const data = read(storage);
  const usable = data.order.every(k => k && allowed(k));
  if (data.day === dayOf(now) && usable) return data.order.slice();
  data.order = arrange(data, { now, allowed }); data.day = dayOf(now);
  write(storage, data);
  return data.order.slice();
}
// 发行版的允许清单里 DSH 登记成 deepseek-acp，启动中心的按钮叫 deepseek：两个名字有一个允许就算允许。
const editionAllows = (kind, kindAllowed = require('../core/distribution').kindAllowed) => kindAllowed(kind) || (kind === 'deepseek' && kindAllowed('deepseek-acp'));
function record(storage, kind, now = Date.now()) {
  const k = normalizeKind(kind);
  if (!k || k === 'powershell') return;
  const data = read(storage);
  data.log = [...data.log.filter(x => now - x[1] < WINDOW_MS), [k, now]].slice(-LOG_LIMIT);
  write(storage, data);
}
const pins = storage => read(storage).pins;
// 固定 / 换成别的（换了就算固定）：同一个 Agent 不占两个位置，原来在别处的和这个位置对调。
function pin(storage, slot, kind) {
  const data = read(storage), other = data.order.indexOf(kind), old = data.order[slot];
  if (other >= 0 && other !== slot) { data.order[other] = old; data.pins[other] = data.pins[other] ? old : null; }
  data.order[slot] = kind; data.pins[slot] = kind;
  write(storage, data);
  return data.order.slice();
}
function unpin(storage, slot) { const data = read(storage); data.pins[slot] = null; write(storage, data); return data.order.slice(); }
// 恢复自动排列：取消全部固定并立即按次数重排（用户自己点的，不等第二天）。
function resetAuto(storage, { now = Date.now(), allowed = () => true } = {}) {
  const data = read(storage);
  data.pins = [null, null, null]; data.order = [null, null, null]; // 手动换上的不因为「原来就在」留下来
  data.order = arrange(data, { now, allowed }); data.day = dayOf(now);
  write(storage, data);
  return data.order.slice();
}
module.exports = { editionAllows, STORAGE_KEY, DEFAULTS, SLOTS, normalizeKind, read, arrange, slotsAtStartup, record, pins, pin, unpin, resetAuto };
