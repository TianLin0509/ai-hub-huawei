'use strict';
// 桌宠「今日小结」（2026-12-05，第二轮 G10）：工作日下班前举一张卡，说今天答完几轮、在桌宠上批了几次、勾掉几条待办、离下一级还差多少经验。
// 数据全部来自本机记录，不调模型。这里只放纯函数：什么时候该举、计数怎么按日期归零、卡片写什么。
const { localDateKey } = require('./state');

const WINDOW_FROM = 18 * 60;        // 18:00
const WINDOW_TO = 19 * 60 + 30;     // 19:30（不含）
const PRESENT_IDLE_SEC = 120;       // 键鼠 2 分钟内动过才算人在电脑前（和控制器一致）
const COUNT_KEYS = Object.freeze(['approve', 'todo']);

// 每天的计数 { date, approve, todo }：日期不是今天就当全是 0。
function countsFor(raw, t) {
  const today = localDateKey(t);
  const out = { date: today, approve: 0, todo: 0 };
  if (!raw || typeof raw !== 'object' || raw.date !== today) return out;
  for (const k of COUNT_KEYS) { const n = Math.floor(Number(raw[k])); if (Number.isFinite(n) && n > 0) out[k] = Math.min(n, 9999); }
  return out;
}
function bumpCount(raw, key, t, delta = 1) {
  const c = countsFor(raw, t);
  if (COUNT_KEYS.includes(key)) c[key] = Math.max(0, Math.min(9999, c[key] + (delta < 0 ? -1 : 1)));
  return c;
}
function normalizeCounts(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.date)) return null;
  const out = { date: raw.date, approve: 0, todo: 0 };
  for (const k of COUNT_KEYS) { const n = Math.floor(Number(raw[k])); if (Number.isFinite(n) && n > 0) out[k] = Math.min(n, 9999); }
  return out;
}

// 为什么现在不举（空串＝可以举）。ctx：{ idleSec, fullscreen, meeting, locked }；s：桌宠设置。
function recapBlock(s = {}, t, ctx = {}) {
  if (!Number.isFinite(t)) return 'not-time';
  const d = new Date(t), day = d.getDay(), min = d.getHours() * 60 + d.getMinutes();
  if (s.recapDate === localDateKey(t)) return 'done-today';
  if (day === 0 || day === 6) return 'weekend';
  if (min < WINDOW_FROM || min >= WINDOW_TO) return 'not-time';
  // 只在提醒时出现：平时躲着，小结不算提醒，不为它冒出来（复审 P1-2）。
  if (s.showMode === 'notice') return 'notice-only';
  if (s.mode === 'quiet') return 'quiet-mode';
  if (Number(s.quietUntil) > t) return 'quiet-hour';
  if (s.silentDate && s.silentDate === localDateKey(t)) return 'silent-today';
  if (Number(s.focusUntil) > t) return 'focus';
  if (ctx.meeting) return 'meeting';
  if (ctx.fullscreen) return 'fullscreen';
  if (ctx.locked) return 'locked';   // 锁屏时空闲时间可能还不到 2 分钟，不能当人在（复审 P1-2）
  if (!(Number(ctx.idleSec) < PRESENT_IDLE_SEC)) return 'away';
  return '';
}

const num = v => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
// data：{ turns, approve, todo, level, toNext }；拿不到或是 0 的那项不写。返回 { title, text, lines } 或 null（一项都没有）。
function recapCard(data = {}) {
  const turns = num(data.turns), approve = num(data.approve), todo = num(data.todo);
  const did = [turns ? `陪你答完 ${turns} 轮` : '', approve ? `帮你批了 ${approve} 次` : '', todo ? `勾掉 ${todo} 条待办` : ''].filter(Boolean);
  const lines = [];
  if (did.length) lines.push('今天' + did.join('、'));
  const level = num(data.level), toNext = num(data.toNext);
  if (level && toNext) lines.push(`再 ${toNext} 经验升到 Lv.${level + 1}`);
  if (!lines.length) return null;
  // work：今天至少有一项实际记录（答完、批准、勾掉）。自动举卡要求有；只有经验进度时只在手动看时给。
  return { title: did.length ? '今天辛苦了' : '今天的进度', text: lines.slice(0, 3).join('\n'), lines, work: did.length > 0 };
}

module.exports = { WINDOW_FROM, WINDOW_TO, bumpCount, countsFor, normalizeCounts, recapBlock, recapCard };
