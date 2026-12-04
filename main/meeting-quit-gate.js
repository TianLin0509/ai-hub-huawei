'use strict';
// 会议录制中退出（Issue #148）：会议页停录、存完后调 hub:quit-after-meeting 再次退出。这条请求等同托盘「退出」，
// 会跳过「会话正在回答」的确认，所以只放行两种情况：
// - 来源是主窗口的主页面（不是子 frame、不是别的窗口）；
// - 「这次退出刚被会议页拦下」：主进程发 hub:quit-blocked 时 arm()，页面请求时 take() 消费，用一次就失效（10 分钟过期）。
// 会议页发起的退出又没成（别处有未保存内容等）：rearmIfUsed() 再放行一次，让弹窗里的「再试一次退出」能用。
const TTL_MS = 10 * 60 * 1000;

function createMeetingQuitGate({ now = () => Date.now(), ttlMs = TTL_MS } = {}) {
  let armedAt = 0, used = false;
  return {
    arm() { armedAt = now(); },
    disarm() { armedAt = 0; },
    rearmIfUsed() { if (used) { used = false; armedAt = now(); } },
    take() { if (!armedAt || now() - armedAt > ttlMs) return false; armedAt = 0; used = true; return true; },
  };
}

function isMainFrame(event, contents) {
  return !!contents && event?.sender === contents && !!event.senderFrame && event.senderFrame === contents.mainFrame;
}
// 会议页确认框点了取消 / 先不退出：撤销放行（只认主窗口主页面）。
function handleQuitCancelled(event, { mainWindow, gate }) {
  const contents = mainWindow && !mainWindow.isDestroyed?.() ? mainWindow.webContents : null;
  if (!isMainFrame(event, contents)) return { ok: false };
  gate.disarm(); return { ok: true };
}
function handleQuitAfterMeeting(event, { mainWindow, gate, quit }) {
  const contents = mainWindow && !mainWindow.isDestroyed?.() ? mainWindow.webContents : null;
  // final：再发同一个请求也不会过，页面只给「关闭」、请用户从托盘重新退出（不给必被拒的「再试一次退出」）。
  if (!isMainFrame(event, contents)) return { ok: false, final: true, error: '只接受主窗口的退出请求' };
  if (!gate.take()) return { ok: false, final: true, error: '这次退出的放行已失效（没有被会议拦下或已超过 10 分钟），请从托盘或窗口再点一次退出' };
  quit();
  return { ok: true };
}

module.exports = { createMeetingQuitGate, handleQuitAfterMeeting, handleQuitCancelled, TTL_MS };
