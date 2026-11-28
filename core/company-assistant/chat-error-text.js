'use strict';
// 助理这一问没答上时给用户看的原因（2026-11-29 实机反馈）：问完马上退出 Hub，重启后历史里写着
// 「没答上：Object has been destroyed」。这是 Electron 退出时窗口 / 页面已销毁的内部报错，用户看不懂，
// 而且被原样存进了 chat.json。这里把这类「Hub 关闭打断」的报错换成一句人话；写入前和读出时都过一遍，旧记录也能改过来。
const INTERRUPTED_TEXT = 'Hub 关闭时这一问还没答完，没有自动重发；需要的话点「重问」';
const DESTROYED_RE = /object has been destroyed|webcontents (?:was|has been|is) destroyed|render frame was disposed/i;

function friendlyChatError(message) {
  const s = String(message ?? '');
  return DESTROYED_RE.test(s) ? INTERRUPTED_TEXT : message;
}

// 一条对话记录：只改 error 字段，其余原样；没改动时返回原对象。
function friendlyChatItem(item) {
  if (!item || typeof item !== 'object' || !item.error) return item;
  const error = friendlyChatError(item.error);
  return error === item.error ? item : { ...item, error };
}

module.exports = { INTERRUPTED_TEXT, friendlyChatError, friendlyChatItem };
