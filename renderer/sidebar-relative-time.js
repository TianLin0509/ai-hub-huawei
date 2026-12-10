'use strict';

// Compact sidebar labels; full timestamps remain available in the row tooltip.
// The company shell (data-hw-shell) uses Chinese words in the body font instead of the monospace "NOW / 5M".
const chineseShell = () => typeof document !== 'undefined' && !!document.documentElement?.dataset?.hwShell;
const DAY = 86400000;
const dayStart = at => { const d = new Date(at); d.setHours(0, 0, 0, 0); return d.getTime(); };
function sidebarRelativeTime(ts, now = Date.now(), { chinese = chineseShell() } = {}) {
  if (!Number.isFinite(Number(ts)) || Number(ts) <= 0) return '—';
  const minutes = Math.max(0, Math.floor((now - Number(ts)) / 60000));
  if (chinese) {
    // 2026-12-10 侧栏 Opus B「单行精致」：中文短词「刚刚 / 12 分 / 3 小时 / 昨天 / 4 天 / 12/3」，完整时间在悬停里。
    // 「昨天」「N 天」按日历日算（凌晨 1 点看昨晚 11 点的会话写「昨天」，不写「2 小时」之外的歧义词）。
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return `${minutes} 分`;
    const days = Math.round((dayStart(now) - dayStart(Number(ts))) / DAY);
    if (days <= 0) return `${Math.floor(minutes / 60)} 小时`;
    if (days === 1) return '昨天';
    if (days < 7) return `${days} 天`;
    const d = new Date(Number(ts));
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }
  if (minutes < 1) return 'NOW';
  if (minutes < 60) return `${minutes}M`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}H`;
  return `${Math.floor(minutes / 1440)}D`;
}

module.exports = { sidebarRelativeTime };
