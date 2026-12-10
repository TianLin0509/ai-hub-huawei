'use strict';

// 群聊长历史只画最近几轮（负责人 #1227；同事反馈 #713/#758/#759「群聊记录很长时前台卡顿」）。
// 整面重画（打开、切群、结束归位）的耗时只和窗口里的轮数有关，不再和历史总长度成正比。
// 窗口按群记：整面重画沿用当前窗口；切群、重新打开回到默认轮数；
// 搜索、问题目录、全局搜索要定位到窗口外的旧轮时，先把窗口扩到那一轮再滚过去。

const DEFAULT_TURNS = 6;   // 默认最多画几轮
const MIN_TURNS = 2;       // 默认至少画几轮
const PAGE_TURNS = 6;      // 「加载更早」一次加几轮
// 默认窗口按内容量算约 2 屏（负责人 #1227 给的两种口径之一）：1440×900 下正文约 45 字一行、24px 一行，
// 两屏约 75 行 ≈ 3400 字；markdown 的标题、表格、代码块比纯文字占地方，按 4000 字记。
const SCREEN_CHAR_BUDGET = 4000;

function turnOf(item) {
  const raw = item && item.turnNum;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function distinctTurns(items) {
  const set = new Set();
  for (const item of items || []) { const n = turnOf(item); if (n !== null) set.add(n); }
  return [...set].sort((a, b) => a - b);
}

// 按轮切时间线：只留最近 keepTurns 轮（从窗口第一轮第一次出现处切开，之后的原样保留）。
function sliceTimeline(items, keepTurns) {
  const list = Array.isArray(items) ? items : [];
  const turns = distinctTurns(list);
  if (!(keepTurns > 0) || turns.length <= keepTurns) {
    return { items: list, hiddenTurns: 0, totalTurns: turns.length, firstTurn: turns[0] ?? null };
  }
  const minTurn = turns[turns.length - keepTurns];
  let cut = list.findIndex(item => { const n = turnOf(item); return n !== null && n >= minTurn; });
  if (cut < 0) cut = 0;
  return { items: list.slice(cut), hiddenTurns: turns.length - keepTurns, totalTurns: turns.length, firstTurn: minTurn };
}

// 先按当前视角过滤（负责人群「只看负责人」等），再按轮切窗口：窗口里数的、「加载更早 X 轮」报的，都是看得见的轮（m16 审查 P1-4）。
// 反过来先切再滤，最近几轮全是看不见的消息时窗口会只剩一两条甚至空白，隐藏轮数也算错。
// keepTurns 可传函数：按过滤后的时间线现算（默认窗口按内容量估 2 屏）。
function windowTimeline(items, isVisible, keepTurns) {
  const visible = (Array.isArray(items) ? items : []).filter(item => !isVisible || isVisible(item));
  const keep = typeof keepTurns === 'function' ? keepTurns(visible) : keepTurns;
  return { ...sliceTimeline(visible, keep), all: visible };
}

// 分批往顶部补画旧轮。batched 时每批都按「现在还差几轮」现算，直到补完：
// 中途有新一轮结算时整面重画会把窗口往新端推 1 轮，按开头算死的总数循环会少补 1 轮（m16 复审 P2-R1，真机 606/609 条漏第 1 轮）。
// need() 现算还差几轮；prepend(n) 补 n 轮、返回实际补了几轮；between(added, total) 批间让出一帧；alive() 为假（切走了）就停。
async function runBatches({ need, batched, step = 8, prepend, between = async () => {}, alive = () => true }) {
  const total = need();
  if (!total) return 0;
  if (!batched) return alive() ? prepend(total) || 0 : 0;
  let added = 0;
  while (alive()) {
    const left = need();
    if (!left) break;
    const got = prepend(Math.min(step, left));
    if (!got) break;
    added += got;
    if (need()) await between(added, Math.max(total, added + need()));
  }
  return added;
}

function itemChars(item) {
  if (!item) return 0;
  if (typeof item.content === 'string') return item.content.length;
  if (typeof item._gcPrerenderedHtml === 'string') return Math.round(item._gcPrerenderedHtml.length / 4);
  return 0;
}

// 默认窗口：从最新一轮往前数，攒够约 2 屏内容就停；至少 MIN_TURNS 轮、至多 DEFAULT_TURNS 轮。
function adaptiveTurns(items, { minTurns = MIN_TURNS, maxTurns = DEFAULT_TURNS, charBudget = SCREEN_CHAR_BUDGET } = {}) {
  const perTurn = new Map();
  for (const item of items || []) { const n = turnOf(item); if (n !== null) perTurn.set(n, (perTurn.get(n) || 0) + itemChars(item)); }
  const turns = [...perTurn.keys()].sort((a, b) => b - a);
  let chars = 0, keep = 0;
  for (const n of turns) {
    if (keep >= maxTurns || (keep >= minTurns && chars >= charBudget)) break;
    chars += perTurn.get(n); keep++;
  }
  return Math.max(Math.min(minTurns, turns.length), keep);
}

// 要让第 turnNum 轮进窗口，窗口至少要多少轮。
function turnsToInclude(items, turnNum) {
  const target = Number(turnNum);
  if (!Number.isFinite(target)) return 0;
  return distinctTurns(items).filter(n => n >= target).length;
}

// 窗口按群记：没记的群用默认窗口（adaptiveTurns 现算）；shown 是这次实际画了几轮，加载更早在它基础上加。
function createHistoryWindow({ pageTurns = PAGE_TURNS } = {}) {
  const states = new Map();
  const turnsFor = (id, items) => states.get(id) ?? adaptiveTurns(items);
  return {
    turnsFor,
    isDefault: id => !states.has(id),
    reset(id) { states.delete(id); },
    grow(id, shown, by = pageTurns) { states.set(id, Math.max(states.get(id) ?? 0, shown) + by); return states.get(id); },
    // 只扩不缩：已经加载出来的更早轮次，定位到更新的旧轮时不收回去。
    include(id, shown, needed) { const cur = Math.max(states.get(id) ?? 0, shown); states.set(id, Math.max(cur, needed)); return states.get(id); },
    showAll(id) { states.set(id, Infinity); },
    pageTurns,
  };
}

module.exports = { createHistoryWindow, sliceTimeline, windowTimeline, runBatches, turnsToInclude, distinctTurns, adaptiveTurns, DEFAULT_TURNS, MIN_TURNS, PAGE_TURNS, SCREEN_CHAR_BUDGET };
