'use strict';

// 群聊顶栏 ✕ = 关闭群聊：成员休眠、收起面板，什么都不删（负责人 #1075；复核 0f43577fe P0-1/P0-2）。
// 按 suspend-meeting 的真实结果收尾：
//   全部休眠（meetingDormant）→ onClosed：清外层选中、收起面板、回主页（不留一片空白）；
//   有成员没休眠（blocked：还没开始对话、这一轮还在答等）→ 面板不关，列出哪几位、为什么，给「再试一次」；
//   调用失败 → 面板不关，写原因。
// 按钮点下立刻变灰、提示「正在关闭…」，结束后恢复。

function blockedText(result, nameOf = id => id) {
  const lines = (result?.blocked || []).map(item => `${nameOf(item.sessionId) || item.sessionId}：${item.message || item.error || '没能休眠'}`);
  const done = (result?.suspended || []).length;
  return `${lines.length} 位成员没能休眠（${lines.join('；')}）。`
    + (done ? `另外 ${done} 位已休眠。` : result?.untouched ? '其他成员都没动，群里照常可以发消息。' : '')
    + '群聊什么都没删。等它们这一轮说完、或先在群里点停止，再点「再试一次」。';
}

async function closeGroupChat({ meetingId, ipcRenderer, nameOf }) {
  let result;
  try { result = await ipcRenderer.invoke('suspend-meeting', meetingId); }
  catch (error) { return { status: 'failed', message: `关闭群聊没有完成：${error?.message || error}。群聊什么都没删，可以再点一次 ✕。` }; }
  if (result?.ok && result.meetingDormant) return { status: 'closed', result };
  if (result?.ok && (result.blocked || []).length) return { status: 'blocked', result, message: blockedText(result, nameOf) };
  return { status: 'failed', result, message: `关闭群聊没有完成：${result?.message || result?.error || '成员没能休眠'}。群聊什么都没删，可以再点一次 ✕。` };
}

// 群聊关掉或删掉后的界面收尾（负责人 #1153 第 1 项）：外层选中的群聊、群聊面板自己正显示的群聊，任一是它就清外层选中、收起面板、回主页。
// 两边可能不一致（例如外层已回主页、群聊面板还在右侧开着），原来只认外层选中，删掉后右侧面板还显示着被删的群。
function leaveMeetingView(meetingId, { outerActiveId = null, roomActiveId = null, clearOuter, closePanel, goHome }) {
  if (!meetingId || (outerActiveId !== meetingId && roomActiveId !== meetingId)) return false;
  clearOuter();
  closePanel();
  goHome();
  return true;
}

// 等这一帧画出来：requestAnimationFrame 之后再让一拍（那时这一帧已经提交），窗口在后台 rAF 不跑时最多等 100ms。
function nextPaint() {
  return new Promise(resolve => {
    let done = false;
    const go = () => { if (!done) { done = true; resolve(); } };
    const raf = globalThis.requestAnimationFrame;
    if (typeof raf === 'function') { raf(() => setTimeout(go, 0)); setTimeout(go, 100); } else setTimeout(go, 0);
  });
}

// 正在关闭的群聊：顶栏重画出新的 ✕ 时也保持变灰，同一个群聊不重复发。
const closingMeetings = new Set();

// button：顶栏 ✕；onClosed：全部休眠后的收尾（回主页）；showProblem(message, retry)：没关成的提示（带「再试一次」）。
// currentButton：顶栏重画后「再试一次」要操作的是新的 ✕ 按钮。
// showProgress / clearProgress：点下 ✕ 当场写「正在关闭群聊…」，结束时收掉（负责人 #1153 第 3 项）。
// 提示放在哪由调用方定（群聊面板顶部横幅，成员双屏时面板藏着就用角落提示）。这里点下后不做任何重活：
// 原来成员双屏时先同步切回总览、整面重画群聊，成员在答、记录长时要好几秒，画面和按钮都卡住不动（负责人 #1203，真机 GD2 3.4 秒）。
// 顺序：按钮变灰、出进度 → 等这一帧画出来 → 再发 suspend-meeting。
function bindCloseButton(button, { meetingId, ipcRenderer, nameOf, onClosed, showProblem, currentButton, showProgress, clearProgress }) {
  const idOf = () => (typeof meetingId === 'function' ? meetingId() : meetingId);
  if (closingMeetings.has(idOf())) { button.disabled = true; button.title = BUTTON_BUSY_TITLE; }
  const run = async () => {
    const id = idOf();
    if (closingMeetings.has(id)) return null;
    closingMeetings.add(id);
    const btn = (typeof currentButton === 'function' && currentButton()) || button;
    const oldTitle = btn.title === BUTTON_BUSY_TITLE ? '关闭群聊' : btn.title;
    btn.disabled = true;
    btn.title = BUTTON_BUSY_TITLE;
    try { showProgress?.(PROGRESS_TEXT); } catch { /* 进度只是提示 */ }
    try {
      await nextPaint();
      const outcome = await closeGroupChat({ meetingId: id, ipcRenderer, nameOf });
      try { clearProgress?.(); } catch { /* 进度只是提示 */ }
      if (outcome.status === 'closed') onClosed(outcome);
      else showProblem(outcome.message, run, outcome);
      return outcome;
    } catch (error) { try { clearProgress?.(); } catch { /* 进度只是提示 */ } throw error; }
    finally {
      closingMeetings.delete(id);
      for (const b of new Set([btn, (typeof currentButton === 'function' && currentButton()) || btn])) { b.disabled = false; b.title = oldTitle; }
    }
  };
  button.addEventListener('click', () => { void run(); });
  return run;
}
const BUTTON_BUSY_TITLE = '正在关闭群聊（成员休眠中）…';

const PROGRESS_TEXT = '正在关闭群聊…';
module.exports = { blockedText, closeGroupChat, bindCloseButton, leaveMeetingView, PROGRESS_TEXT };
