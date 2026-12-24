'use strict';

const {
  ATTENTION_REPLY_READY,
  attentionStateOf,
} = require('../core/session-attention-state.js');
const {
  RUNTIME_COMPLETED,
  getSessionRuntimeTruth,
} = require('../core/session-runtime-truth.js');
const { replyAttention } = require('../core/reply-attention.js');

// 公司助理的简报会话（每天的简报、回复复核）：回答是给程序读的 JSON，助理自己会推「今日简报」提醒，
// 这里不再按「回答已完成」弹系统通知和桌宠消息，否则同事每天会收到一段 JSON（Issue #121）。
const { TITLES: ASSISTANT_TITLES } = require('../core/company-assistant/session-titles.js');
function isAssistantBriefSession(session) {
  return session.purpose === 'company-assistant' && String(session.title || '').trim() === ASSISTANT_TITLES.brief;
}

function isDesktopNotificationReady(session, { now = Date.now() } = {}) {
  if (!session || typeof session !== 'object' || !session.id) return false;
  if (session.meetingId || session.meetingLane || session.hiddenFromSidebar || session.purpose === 'xresearch-research') return false;
  if (isAssistantBriefSession(session)) return false;
  if (String(session.status || '').toLowerCase() === 'dormant') return false;
  if (attentionStateOf(session) !== ATTENTION_REPLY_READY) return false;
  if (Math.max(0, Number(session.unreadCount) || 0) < 1) return false;
  const truth = getSessionRuntimeTruth(session, { now });
  if (truth.state !== RUNTIME_COMPLETED) return false;
  // 回复三档里的「过程中（quiet）」静音不弹桌面卡片与桌宠；未用过 📌 的老会话返回 null 照常提醒。
  if (replyAttention(session, { now, truth }) === 'quiet') return false;
  return true;
}

function notificationTime(session) {
  if (require('../core/native-agent-runtime').isNativeAgent(session)) return Number(session.nativeRuntime?.completedAt) || 0;
  return Math.max(
    Number(session && session.lastCompletedAt) || 0,
    Number(session && session.lastMessageTime) || 0,
    Number(session && session.createdAt) || 0,
  );
}

const { assistantContextPlainText } = require('../core/assistant-context-display.js');

function notificationPayload(session, readyCount, newCount, { now = Date.now() } = {}) {
  // 助理前台的旧预览可能还是 Hub 资料信封（JSON），弹窗和桌宠只显示原话（2026-11-20）。
  const body = String(assistantContextPlainText(String(
    session.replyReadyText
    || session.lastOutputPreview
    || '本轮回答已经完成，点击回到会话查看。',
  ))).trim().slice(0, 240);
  const level = replyAttention(session, { now });
  const baseTitle = String(session.title || 'AI 会话').trim();
  const title = (level === 'decide' ? `【等你定】${baseTitle}` : baseTitle).slice(0, 100);
  return {
    sessionId: String(session.id),
    title,
    body,
    kind: String(session.kind || '').replace(/-resume$/i, '').slice(0, 32),
    // 等你定回复显式走 2 级普通提醒（绝不升 1 级紧急），用户开了静音（notifyMode === 'off'）一律静音不破例。
    ...(level === 'decide' ? { noticeLevel: 2, replyTier: 'decide' } : {}),
    completedAt: notificationTime(session) || Date.now(),
    readyCount: Math.max(1, Number(readyCount) || 1),
    newCount: Math.max(1, Number(newCount) || 1),
  };
}

// isCovered(sessionId)：这个会话已有更具体的提醒（顶部交卷/请拍板简述条，renderer/brief-bar.js）时，这一轮不再弹回执，避免同一件事提醒两遍。
// isViewing(sessionId)：Hub 在前台、用户正看着这个会话时，回答就在眼前，这一轮不弹桌面小卡；
// 同一次扫描里别的会话照常弹，侧栏未读红点不经过这里、不受影响。
function createSessionReadyNotifier({ ipcRenderer, getSessions, isCovered = () => false, isViewing = () => false } = {}) {
  if (!ipcRenderer || typeof ipcRenderer.send !== 'function') throw new Error('ipcRenderer.send is required');
  if (typeof getSessions !== 'function') throw new Error('getSessions is required');
  let armed = false;
  const notifiedNativeTurns = new Set();
  const nativeKey = session => require('../core/native-agent-runtime').isNativeAgent(session)
    ? JSON.stringify([session.id,session.nativeRuntime?.threadId || session.nativeRuntime?.providerSessionId,session.nativeRuntime?.turnId]) : null;
  const rememberNative = session => {
    const key=nativeKey(session);if(key)notifiedNativeTurns.add(key);
    while(notifiedNativeTurns.size>2048)notifiedNativeTurns.delete(notifiedNativeTurns.values().next().value);
  };
  let eligibleIds = new Set();
  let notificationCount = 0;
  let lastPayload = null;

  function eligibleSessions() {
    const source = getSessions();
    const values = source && typeof source.values === 'function'
      ? Array.from(source.values())
      : Array.from(source || []);
    return values.filter(s => isDesktopNotificationReady(s)).sort((a, b) => notificationTime(a) - notificationTime(b));
  }

  function prime() {
    const eligible = eligibleSessions();
    eligibleIds = new Set(eligible.map(session => String(session.id)));
    eligible.forEach(rememberNative);
    armed = true;
    return { armed, readyCount: eligible.length, notified: false };
  }

  function scan() {
    if (!armed) return { armed: false, readyCount: 0, notified: false };
    const eligible = eligibleSessions();
    const nextIds = new Set(eligible.map(session => String(session.id)));
    const entered = eligible.filter(session => nativeKey(session)
      ? !notifiedNativeTurns.has(nativeKey(session)) : !eligibleIds.has(String(session.id)));
    entered.forEach(rememberNative);
    eligibleIds = nextIds;
    let fresh = entered;
    try { fresh = entered.filter(session => !isCovered(String(session.id))); } catch {}
    const unviewed = fresh.filter(session => { try { return !isViewing(String(session.id)); } catch { return true; } });
    const viewing = fresh.length - unviewed.length;
    fresh = unviewed;
    if (fresh.length === 0) return { armed, readyCount: eligible.length, notified: false, covered: entered.length - viewing, viewing };

    // 同批有多条未读完成时优先播报「等你定」，其余按最新完成时间。
    const decideFresh = fresh.filter(s => replyAttention(s) === 'decide');
    const latest = decideFresh.length ? decideFresh[decideFresh.length - 1] : fresh[fresh.length - 1];
    const payload = notificationPayload(latest, eligible.length, fresh.length);
    ipcRenderer.send('desktop-notification:show', payload);
    notificationCount += 1;
    lastPayload = payload;
    return { armed, readyCount: eligible.length, newCount: fresh.length, notified: true, payload };
  }

  return {
    getState: () => ({
      armed,
      eligibleIds: Array.from(eligibleIds),
      notificationCount,
      lastPayload: lastPayload ? { ...lastPayload } : null,
    }),
    prime,
    scan,
  };
}

module.exports = {
  createSessionReadyNotifier,
  isDesktopNotificationReady,
  notificationPayload,
  notificationTime,
};
