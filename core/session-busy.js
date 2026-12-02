'use strict';
// 哪些 Agent 会话此刻正在回答（Issue #24，2026-12-01）。「立即重启 / 立即安装」和关窗口退出前都要先看一眼：
// Hub 一退出，挂在它下面的 CLI 跟着结束，正在写的那一轮就断在半路。
//
// 会话状态为 running、或还有一条提交在途。等用户授权、回答问题（waiting）不算——那一轮在等人，等它「答完」会永远等不到。
// 覆盖所有 AI 会话（CodeAgent、Claude 家族、Codex、DSH 等）；普通终端（PowerShell）不算。
const { isAiKind } = require('./ai-kinds');
const { sessionRuntimeIsActive } = require('./session-runtime-truth');

const baseKind = kind => String(kind || '').replace(/-resume$/, '');
const short = (text, n) => { const s = String(text || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

function sessionIsAnswering(session, { isAgentTurnActive, hasPendingPrompt, isBusy } = {}) {
  if (!session || !session.id || session.status === 'dormant' || !isAiKind(baseKind(session.kind))) return false;
  try {
    if (typeof isBusy === 'function') return !!isBusy(session.id, session);
    return !!isAgentTurnActive?.(session.id) || sessionRuntimeIsActive(session) || session.status === 'running' || !!hasPendingPrompt?.(session.id);
  } catch { return false; }
}

// 返回 [{ sessionId, kind, title }]，按会话顺序。
function answeringSessions({ listSessionIds = () => [], getSession = () => null, isAgentTurnActive, hasPendingPrompt, isBusy } = {}) {
  const out = [], seen = new Set();
  let ids = [];
  try { ids = [...(listSessionIds() || [])]; } catch { ids = []; }
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    let session = null;
    try { session = getSession(id); } catch { session = null; }
    if (session && !session.id) session = { ...session, id };
    if (sessionIsAnswering(session, { isAgentTurnActive, hasPendingPrompt, isBusy })) {
      out.push({ sessionId: id, kind: baseKind(session.kind), title: short(session.title, 40) || null });
    }
  }
  return out;
}

module.exports = { answeringSessions, sessionIsAnswering };
