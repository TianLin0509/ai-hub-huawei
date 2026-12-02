'use strict';
// Account-level usage for native Claude sessions.
//
// The Hub used to read the 5h/7d figures out of the statusline cache, but the
// status line is a terminal-UI feature: measured against Claude Code 2.1.269 it
// never runs in the stream-json transport the Hub now uses, so that cache stops
// advancing once every Claude session is native. The engine answers the same
// numbers over its own `get_usage` control, which is also the figure `/usage`
// shows, so read them there instead of leaving a frozen ring on screen.

function toResetMs(value) {
  const at = Date.parse(String(value || ''));
  return Number.isFinite(at) ? at : 0;
}

function toWindow(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const raw = entry.utilization;
  if (raw === null || raw === undefined || typeof raw === 'boolean' || String(raw).trim() === '') return null;
  const pct = Number(raw);
  // A missing utilization is not "0% used": publishing that would wipe a real
  // reading out of the monotonic filter.
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  return { pct, resetsAt: toResetMs(entry.resets_at) };
}

function claudeAccountUsageFromControl(response, now = Date.now()) {
  const limits = response && response.rate_limits;
  if (!response || response.rate_limits_available === false || !limits || typeof limits !== 'object') return null;
  const usage5h = toWindow(limits.five_hour);
  const usage7d = toWindow(limits.seven_day);
  if (!usage5h && !usage7d) return null;
  return { usage5h, usage7d, observedAt: now,
    ...(typeof response.subscription_type === 'string' ? { subscriptionType: response.subscription_type } : {}) };
}

// The engine also volunteers the account quota on its stream as a
// `rate_limit_event` (measured on Claude Code 2.1.322): the same response
// headers the status line reads, so it costs no extra request. Utilization is
// a fraction here (0.26 = 26%) and resetsAt is in Unix seconds. The engine only
// sends it when the figures move, so it supplements, not replaces, get_usage.
function eventWindow(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const raw = entry.utilization;
  if (raw === null || raw === undefined || typeof raw === 'boolean' || String(raw).trim() === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  // 实测是 0–1 小数；引擎若改报百分数（>1），按百分数读，免得 26% 被放大成 100%。
  const pct = value > 1 ? value : value * 100;
  const resetsAt = Number(entry.resetsAt);
  return { pct: Math.min(100, Math.round(pct * 100) / 100),
    resetsAt: Number.isFinite(resetsAt) && resetsAt > 0 ? resetsAt * 1000 : 0 };
}

function claudeAccountUsageFromRateLimitEvent(info, now = Date.now()) {
  if (!info || typeof info !== 'object') return null;
  const windows = info.unifiedWindows && typeof info.unifiedWindows === 'object' ? info.unifiedWindows : null;
  // Older engines carry only the one window that is binding right now.
  const single = !windows && ['five_hour', 'seven_day'].includes(info.rateLimitType)
    ? { [info.rateLimitType]: { utilization: info.utilization, resetsAt: info.resetsAt } } : {};
  const source = windows || single;
  const usage5h = eventWindow(source.five_hour);
  const usage7d = eventWindow(source.seven_day);
  if (!usage5h && !usage7d) return null;
  return { usage5h, usage7d, observedAt: now };
}

module.exports = { claudeAccountUsageFromControl, claudeAccountUsageFromRateLimitEvent };
