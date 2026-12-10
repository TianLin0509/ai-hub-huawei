'use strict';

// 界面进程崩溃 / 卡死被救援后自动重新载入时，回到原来打开的群或会话（负责人 #1362，Issue #713 / #82）。
// 原来重新载入一律落到主页，用户正在看的群凭空消失，就像「突然一黑回主页」。
// 规则：页面每秒的心跳里带着当前打开的群 / 会话；出事时按它恢复。
// 同一个群（或会话）10 分钟内第 2 次出事，就不再自动打开（多半是打开它本身就会卡死，再开会循环），回到主页并说明是哪个群。

const REPEAT_WINDOW_MS = 10 * 60 * 1000;

function createCrashRestorePlanner({ windowMs = REPEAT_WINDOW_MS, now = () => Date.now() } = {}) {
  const history = new Map();
  return {
    /** view：{ meetingId, sessionId }（最后一次心跳带来的）。返回这次重新载入该恢复什么、或者为什么不恢复。 */
    plan(view) {
      const meetingId = view && view.meetingId ? String(view.meetingId) : null;
      const sessionId = !meetingId && view && view.sessionId ? String(view.sessionId) : null;
      const key = meetingId ? `m:${meetingId}` : sessionId ? `s:${sessionId}` : null;
      if (!key) return { meetingId: null, sessionId: null, blocked: false };
      const t = now();
      const recent = (history.get(key) || []).filter(at => t - at < windowMs);
      recent.push(t);
      history.set(key, recent);
      return { meetingId, sessionId, blocked: recent.length >= 2 };
    },
  };
}

// 恢复载荷只走主进程的一次性 IPC，不走页面地址：地址参数能被页面里的相对链接伪造，触发整页重载、
// 假的「崩溃了」提示和强切会话（m16 审查 P1-3）。主进程重新载入前放进去，新页面开机取一次就清空。
function createRecoveryMailbox() {
  let pending = null;
  return {
    put(reason, plan) { pending = { reason: String(reason || 'crashed'), restore: plan && (plan.meetingId || plan.sessionId) ? { ...plan } : null }; },
    take() { const p = pending; pending = null; return p; },
  };
}

/** 界面开机拿到载荷后：要打开什么、提示写什么。exists(kind, id) 判断群 / 会话还在不在，nameOf(kind, id) 给名字。 */
function recoveryNotice(payload, { exists = () => false, nameOf = () => '' } = {}) {
  if (!payload || !payload.reason) return null;
  const stall = payload.reason === 'stall';
  const what = stall ? '卡住了' : '崩溃了';
  const r = payload.restore || null;
  const kind = r && r.meetingId ? 'meeting' : r && r.sessionId ? 'session' : null;
  const id = kind === 'meeting' ? r.meetingId : kind === 'session' ? r.sessionId : null;
  const label = kind === 'meeting' ? '群' : '会话';
  if (kind && r.blocked) {
    const name = nameOf(kind, id) || `刚才打开的${label}`;
    return { open: null, tone: 'warning',
      text: `「${name}」10 分钟内连续两次让界面${stall ? '卡住' : '崩溃'}，这次没有自动打开它，先回到主页；在跑的会话不受影响。` };
  }
  // 原来的群 / 会话已经不在了（被删）：不说「已恢复到原来的页面」（m16 审查 P2）
  if (kind && !exists(kind, id)) {
    return { open: null, tone: 'info', text: `界面刚才${what}，已自动重新载入；原来打开的${label}已不存在，先回到主页。` };
  }
  return { open: kind ? { [kind === 'meeting' ? 'meetingId' : 'sessionId']: id } : null, tone: 'info',
    text: `界面刚才${what}，已自动恢复${kind ? '到原来的页面' : ''}；在跑的会话不受影响。` };
}

module.exports = { createCrashRestorePlanner, createRecoveryMailbox, recoveryNotice, REPEAT_WINDOW_MS };
