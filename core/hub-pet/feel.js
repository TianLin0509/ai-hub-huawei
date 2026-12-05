'use strict';
// 桌宠「手感」主进程侧的纯函数（2026-12-05）：连点彩蛋的计数与冷却、静音挂件的说明文字。

const COMBO_WINDOW_MS = 2000;   // 2 秒内
const COMBO_NEED = 4;           // 连点 4 次
const COMBO_COOLDOWN_MS = 30000; // 同一彩蛋 30 秒内不重复

// track：{ taps: [时刻…], firedAt }；返回新的 track 和这一下是否触发彩蛋。触发后清空计数，冷却期内的点击照常算单击。
// 所有点击（含被判成双击的第二下）都计数，真实快点 4 下就触发；只排除夹着「孤立双击」的节奏——某个短间隔（< doubleMs）
// 前后都是停顿，说明那是一次正经双击（开或关待办），比如「双击、停一下、再双击」（v3 复审 P2-1：原来跳过所有双击，快点要 7 下）。
function comboTap(track, t, { windowMs = COMBO_WINDOW_MS, need = COMBO_NEED, cooldownMs = COMBO_COOLDOWN_MS, doubleMs = 400 } = {}) {
  const prev = track && typeof track === 'object' ? track : {};
  const firedAt = Number(prev.firedAt) || 0;
  const taps = (Array.isArray(prev.taps) ? prev.taps : []).filter(x => t - x < windowMs && x <= t).concat(t).slice(-need);
  const gaps = taps.slice(1).map((x, i) => x - taps[i]);
  const isolatedDouble = gaps.some((g, i) => g < doubleMs && (i === 0 || gaps[i - 1] >= doubleMs) && (i === gaps.length - 1 || gaps[i + 1] >= doubleMs) && gaps.some(x => x >= doubleMs));
  if (taps.length >= need && !isolatedDouble && (!firedAt || t - firedAt >= cooldownMs)) return { track: { taps: [], firedAt: t }, fire: true };
  return { track: { taps, firedAt }, fire: false };
}

function localDateKey(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
const hhmm = ms => { const d = new Date(ms); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };

// 静音挂件：安静一小时、今天别说话、安静档任一开着就挂；title 写清是哪种（几种同时开着就都写上）。都没开返回 null。
function muteInfo(s, t) {
  const st = s && typeof s === 'object' ? s : {};
  const parts = [];
  let kind = '';
  if (Number(st.quietUntil) > t) { parts.push('安静到 ' + hhmm(Number(st.quietUntil))); kind = kind || 'hour'; }
  if (st.silentDate && st.silentDate === localDateKey(t)) { parts.push('今天别说话'); kind = kind || 'today'; }
  if (st.mode === 'quiet') { parts.push('安静档'); kind = kind || 'quiet'; }
  if (!parts.length) return null;
  return { kind, title: parts.join(' · ') + '（点我可关掉）' };
}

// 静音挂件下一次该变的时刻（毫秒时间戳）：安静一小时到点、「今天别说话」过了午夜；都不会自己变时返回 null（安静档要用户手动关）。
function muteExpiry(s, t) {
  const st = s && typeof s === 'object' ? s : {};
  const due = [];
  if (Number(st.quietUntil) > t) due.push(Number(st.quietUntil));
  if (st.silentDate && st.silentDate === localDateKey(t)) { const d = new Date(t); due.push(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()); }
  return due.length ? Math.min(...due) : null;
}

// ---------- 专注 25 分钟（2026-12-05） ----------
const FOCUS_MS = 25 * 60000;
const FOCUS_LATE_MS = 10 * 60000;   // 到点后 10 分钟内（睡眠唤醒、定时器晚到）还算「刚完成」，再晚就不提醒了
// 正在专注时给渲染端的胶囊：结束时刻、剩几分钟（向上取整，每分钟刷新一次就够）、悬停文字。没在专注返回 null。
function focusInfo(s, t) {
  const until = Number(s && s.focusUntil) || 0;
  if (until <= t) return null;
  const left = Math.max(1, Math.ceil((until - t) / 60000));
  return { until, left, title: '专注到 ' + hhmm(until) + '（点我打开菜单）' };
}
// 菜单开关的文字（菜单宽度只放得下约 10 个字，写「剩 N 分」不被截成省略号）。
function focusLabel(s, t) {
  const f = focusInfo(s, t);
  return f ? '结束专注（剩 ' + f.left + ' 分）' : '专注 25 分钟';
}
// 到点了该不该提醒：只在刚过点不久时提醒；Hub 关着期间过期的（重启时发现）不再提醒。
const focusDueFresh = (until, t) => until > 0 && t >= until && t - until < FOCUS_LATE_MS;

module.exports = { COMBO_COOLDOWN_MS, COMBO_NEED, COMBO_WINDOW_MS, FOCUS_LATE_MS, FOCUS_MS, comboTap, focusDueFresh, focusInfo, focusLabel, muteExpiry, muteInfo };
