'use strict';
// 主区不留空白（2026-12-25）：规则页、进展页打开时会藏起会话区和群聊，自己收起时不恢复（收起它们的往往是另一个要接手的页）。
// 接手的若是盖在上面的页（技能、资源、团队……），等它也关掉，底下就什么都没有，只剩一片空白。
// 这里在每次点击、按 Esc 之后看一眼：两块主区都藏着、上面又没有任何页面，就把该在的那块放回来。
function createMainAreaGuard({ document, window, pageOnTop, meetingState }) {
  const off = el => !el || el.style.display === 'none';
  function restore() {
    const chat = document.getElementById('terminal-panel'), room = document.getElementById('meeting-room-panel');
    // 平时到这里就结束：只读两个行内样式，不触发重排。
    if (!chat || !off(chat) || !off(room)) return false;
    // 预览铺满时也会藏起会话区，那是用户自己要的；半窗预览旁边本来就该有会话。
    const preview = document.getElementById('preview-panel');
    if ((!off(preview) && !preview.classList.contains('preview-split')) || pageOnTop()) return false;
    const meeting = meetingState();
    if (!meeting) { chat.style.display = ''; return true; }
    // 正在打开的群聊还没画好，由它自己亮出来；抢在前面会露出上一个群的内容。
    if (meeting !== 'shown' || !room) return false;
    room.style.display = 'flex'; return true;
  }
  // 等这次点击的处理都做完再看；在 window 上捕获，页面自己拦下事件也不漏。
  const later = () => { window.setTimeout(restore, 0); };
  const onKey = event => { if (event.key === 'Escape') later(); };
  window.addEventListener('click', later, true);
  window.addEventListener('keydown', onKey, true);
  return { restore, dispose() { window.removeEventListener('click', later, true); window.removeEventListener('keydown', onKey, true); } };
}

module.exports = { createMainAreaGuard };
