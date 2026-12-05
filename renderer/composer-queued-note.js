'use strict';

// 终端忙时连发：没有卡片气泡可挂「排队中」标签的视图（纯终端、分屏里的终端侧），在输入框底栏空白处挂一行灰字，
//   几秒后自动收起（2026-12-04 提示盘点 T39 的兜底）。放法与草稿提示相同：不加高、不挤输入框。
const HIDE_MS = 8000;

function queuedNoteSlot(inputBox) {
  const parent = inputBox?.parentElement;
  if (!parent) return null;
  const rail = parent.classList?.contains('fi-composer-row') ? parent.parentElement?.querySelector('.composer-rail') : null;
  if (rail) {
    const spacer = rail.querySelector('.composer-rail-spacer');
    return { find: () => rail.querySelector('.composer-queued-note'), put: note => (spacer ? spacer.after(note) : rail.append(note)) };
  }
  return { find: () => parent.querySelector('.composer-queued-note'), put: note => parent.append(note) };
}

function findQueuedNote(inputBox) {
  return queuedNoteSlot(inputBox)?.find() || null;
}

// 同一个位置也给「发送拦截改排队」的常驻灰字用（renderer/composer-deferred-send.js）。
function ensureQueuedNote({ document, inputBox }) {
  const slot = queuedNoteSlot(inputBox);
  if (!slot) return null;
  let note = slot.find();
  if (!note) {
    note = document.createElement('div');
    note.className = 'composer-queued-note';
    note.setAttribute('role', 'status');
    slot.put(note);
  }
  return note;
}

function showQueuedNote({ document, inputBox, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const note = ensureQueuedNote({ document, inputBox });
  if (!note) return null;
  // 这一格正挂着常驻的排队说明（带取消按钮）：不拿几秒就收起的提示盖掉它。
  if (note.classList?.contains('is-deferred') && !note.hidden) return note;
  note.textContent = '排队中 · 上一条结束后执行';
  note.title = '这条已排在终端里，上一条结束后执行；没执行的话会放回输入框提醒你';
  note.hidden = false;
  if (note._hideTimer) clearTimer(note._hideTimer);
  note._hideTimer = setTimer(() => { note._hideTimer = null; note.hidden = true; }, HIDE_MS);
  return note;
}

module.exports = { showQueuedNote, ensureQueuedNote, findQueuedNote, HIDE_MS };
