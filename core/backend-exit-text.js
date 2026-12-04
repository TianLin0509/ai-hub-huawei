'use strict';
// 结构化会话的后端进程中途退出时，Hub 写进这一轮卡片的那一行（2026-12-05）。
// 以「API Error（这一轮没有完成）: 」开头，卡片的报错提示（renderer/turn-error-help.js）据此给人话标题和「重启会话并重发」按钮。
const TURN_ERROR_PREFIX = 'API Error（这一轮没有完成）: ';
function backendExitedText(label, detail) {
  return TURN_ERROR_PREFIX + (label || '后端') + ' 后端已退出，这一轮没有完成'
    + (detail ? ' · 原文：' + String(detail).replace(/\s+/g, ' ').slice(0, 300) : '');
}
module.exports = { backendExitedText, TURN_ERROR_PREFIX };
