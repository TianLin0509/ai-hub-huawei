'use strict';

// 会话说明（2026-12-04 提示降级）：主进程推来的 persistent 提示里，只是「告诉你一声」的那类
// （连接设置冲突说明、反代说明……）不再做成右上角常驻浮条，
// 改记到该会话状态行的 ⓘ 上：悬停看最近几条原文和时间，点开展开列表；来了新说明 ⓘ 高亮一次，不弹窗。
// 要用户动手的（带 action 按钮如「登录」「打开后台」、标了 requiresAction 或 noticeKind: 'blocking'、或 error 级别的报错）仍走常驻浮条；
// 模型降级、退回个人号（发出方标 noticeType: 'model-downgrade' / 'account-fallback' 或 keepVisible）也走常驻浮条，不静默降低模型。
// 判据只看字段，不按文案猜。

const { keepVisible } = require('../core/notice-gate');

const MAX_NOTES = 5;
const notesBySession = new Map();

function needsUserAction(payload) {
  return !!(payload && (payload.action || payload.requiresAction === true || payload.noticeKind === 'blocking' || payload.level === 'error'));
}

// 'toast'：非常驻，照旧轻提示；'sticky'：常驻浮条；'info'：进会话状态行的 ⓘ。
// 找不到会话（已关闭、还没同步到界面）时没有 ⓘ 可挂，仍用常驻浮条，免得说明丢掉。
function routeSessionNotice(payload, session) {
  if (!payload || payload.persistent !== true) return 'toast';
  if (needsUserAction(payload) || keepVisible(payload) || !session || !payload.sessionId) return 'sticky';
  return 'info';
}

// 同一会话按时间保留最近 MAX_NOTES 条；同样的原文再来只刷新时间，不重复记。
function addSessionInfoNote(sessionId, payload, now = Date.now()) {
  const message = String(payload && payload.message || '').trim();
  if (!sessionId || !message) return null;
  const list = (notesBySession.get(sessionId) || []).filter(note => note.message !== message);
  list.push({ message, level: payload.level === 'error' ? 'error' : 'warning', at: now });
  const kept = list.slice(-MAX_NOTES);
  notesBySession.set(sessionId, kept);
  return kept;
}

function getSessionInfoNotes(sessionId) {
  return notesBySession.get(sessionId) || [];
}

function clearSessionInfoNotes(sessionId) {
  notesBySession.delete(sessionId);
}

function formatNoteTime(at) {
  const d = new Date(at);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// 悬停文字：最新的在最上面，每条前面带时间。
function infoNotesTitle(notes) {
  return [`会话说明（最近 ${notes.length} 条，点 ⓘ 展开）`,
    ...[...notes].reverse().map(note => `${formatNoteTime(note.at)}  ${note.message}`)].join('\n');
}

// 状态行 ⓘ：没有说明时隐藏；有新说明（最新一条时间变了）时加 is-new 高亮一次（CSS 动画只播一遍）。
function paintInfoNotesButton(button, sessionId) {
  if (!button) return;
  const notes = getSessionInfoNotes(sessionId);
  button.hidden = !notes.length;
  if (!notes.length) { delete button.dataset.latestAt; return; }
  const title = infoNotesTitle(notes);
  if (button.title !== title) {
    button.title = title;
    button.setAttribute('aria-label', title);
  }
  const latest = String(notes[notes.length - 1].at);
  if (button.dataset.latestAt !== latest) {
    button.dataset.latestAt = latest;
    button.classList.remove('is-new');
    void button.offsetWidth; // 重新触发动画
    button.classList.add('is-new');
  }
}

// 点开 ⓘ 后的列表：最新在上，时间 + 原文（原文可能多行，按 pre-wrap 显示）。
function renderInfoNotesDetail(document, host, sessionId) {
  const notes = getSessionInfoNotes(sessionId);
  const rows = [...notes].reverse().map(note => {
    const row = document.createElement('div');
    row.className = 'composer-info-notes-row';
    row.dataset.level = note.level;
    const time = document.createElement('span');
    time.className = 'composer-info-notes-time';
    time.textContent = formatNoteTime(note.at);
    const text = document.createElement('span');
    text.className = 'composer-info-notes-text';
    text.textContent = note.message;
    row.append(time, text);
    return row;
  });
  host.replaceChildren(...rows);
  host.dataset.renderedKey = notesKey(notes);
  return rows.length;
}

function notesKey(notes) {
  return notes.length ? `${notes.length}:${notes[notes.length - 1].at}:${notes[notes.length - 1].message}` : '';
}

// 详情已展开时新说明到了：按内容变化重画列表（没变不动 DOM，免得每秒重画打断选中文字）。返回是否重画。
function refreshInfoNotesDetail(document, host, sessionId) {
  if (!host || host.hidden) return false;
  if (host.dataset.renderedKey === notesKey(getSessionInfoNotes(sessionId))) return false;
  renderInfoNotesDetail(document, host, sessionId);
  return true;
}

module.exports = {
  MAX_NOTES, needsUserAction, routeSessionNotice, addSessionInfoNote, getSessionInfoNotes, clearSessionInfoNotes,
  infoNotesTitle, paintInfoNotesButton, renderInfoNotesDetail, refreshInfoNotesDetail,
};
