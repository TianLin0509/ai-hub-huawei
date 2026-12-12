'use strict';

// 输入框下方的草稿提示（2026-12-04）：原来存不下就挂红字「草稿未保存，请先复制保留：当前会话不支持草稿持久化」，
// 既吓人又不给出路。现在只在草稿库真的没存下时出现，灰色一句人话说清「字还在、照常能发」，旁边一个「复制」按钮一键留底。

function isDraftConflict(error) {
  return error?.code === 'NATIVE_DRAFT_CONFLICT'
    || /另一份已保存草稿|与已保存版本不同|其他窗口修改/.test(String(error?.message || ''));
}

function draftProblemText(error) {
  return isDraftConflict(error)
    ? '另一个窗口也改过草稿。本框的字可复制或发送，清空后可取回另一份。'
    : '草稿保存失败。框里的字还在，照常能发送，关闭前请先复制。';
}

// 提示挂在哪：输入栏高度是锁死的（实测 164px），另起一行会把底栏挤出可见区，挤进输入行又会压窄输入框。
// 所以放进底栏中间那段空白（.composer-rail 的 spacer 位置），不加高度、不挤输入框；没有底栏时挂在输入框父容器末尾。
function noteSlot(inputBox) {
  const parent = inputBox?.parentElement;
  if (!parent) return null;
  const rail = parent.classList?.contains('fi-composer-row') ? parent.parentElement?.querySelector('.composer-rail') : null;
  if (rail) {
    const spacer = rail.querySelector('.composer-rail-spacer');
    return { find: () => rail.querySelector('.native-draft-error'), put: note => (spacer ? spacer.after(note) : rail.append(note)) };
  }
  return { find: () => parent.querySelector('.native-draft-error'), put: note => parent.append(note) };
}

// error 为空时隐藏提示；有错时显示说明与「复制」按钮。getText 取框里当前的字，copy 写剪贴板。
function paintDraftNote({ document, inputBox, error, getText, copy, retry, empty = false, reading = false, recovering = '', retryFailed = false, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const slot = noteSlot(inputBox);
  let note = slot?.find() || null;
  if (!error && !recovering) { if (note) note.hidden = true; return note; }
  if (!slot) return null;
  if (!note) {
    note = document.createElement('div');
    note.className = 'native-draft-error';
    note.setAttribute('role', 'status');
    const text = document.createElement('span');
    text.className = 'native-draft-error-text';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'native-draft-copy';
    button.textContent = '复制';
    let resetTimer = null;
    button.addEventListener('click', () => {
      const value = String(getText() || '');
      // 框里没字就不碰剪贴板，免得把用户剪贴板里原有的东西清掉。
      if (!value) button.textContent = '框里没有字';
      else {
        try { copy(value); button.textContent = '已复制'; }
        catch { button.textContent = '复制失败，请手动选中复制'; }
      }
      if (resetTimer) clearTimer(resetTimer);
      resetTimer = setTimer(() => { resetTimer = null; button.textContent = '复制'; }, 2000);
    });
    if (retry) note._copyButton = button;
    note.append(text, button);
    slot.put(note);
  }
  if (note._copyButton) {
    if (empty) note._copyButton.remove();
    else if (!note._copyButton.parentElement) note.querySelector('.native-draft-error-text').after(note._copyButton);
  }
  const conflict = isDraftConflict(error);
  const progress = recovering === 'restore' ? '正在取回…' : recovering === 'read' ? '正在读取…' : '正在保存…';
  const message = conflict && empty ? '另一窗口的草稿还在，可取回到这里。'
    : error?.code === 'NATIVE_DRAFT_QUOTA' ? '草稿库已满，请先复制，再清理不用的草稿。'
    : reading ? '草稿读取失败，请重试。'
    : empty ? '草稿同步失败，请重试。' : draftProblemText(error);
  const label = recovering ? progress : retryFailed ? '重试失败。' + message : message;
  let action = note.querySelector('.native-draft-retry');
  if (retry && (!conflict || empty)) {
    if (!action) {
      action = document.createElement('button');
      action.type = 'button';
      action.className = 'native-draft-retry';
      note.append(action);
    }
    action.disabled = !!recovering;
    action.textContent = recovering ? progress : conflict ? '取回草稿' : reading ? '重试读取' : '重试保存';
    action.onclick = () => {
      // 输入法组字时，画面可能比最近的 input 事件多出内容。
      if (action.disabled) return;
      if ((conflict || (reading && empty)) && getText()) {
        note.querySelector('.native-draft-error-text').textContent = '输入框里还有字，请先保留并清空再取回。';
        return;
      }
      retry();
    };
  } else action?.remove();
  note.querySelector('.native-draft-error-text').textContent = label;
  note.title = label + (error?.message ? '\n（' + error.message + '）' : '');
  note.hidden = false;
  return note;
}

module.exports = { isDraftConflict, draftProblemText, paintDraftNote };
