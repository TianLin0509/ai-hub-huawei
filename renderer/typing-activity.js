'use strict';
// 用户正在输入框里打字：流式卡片的重画和按键抢同一条渲染主线程。
// 打字期间（最后一次按键后 TYPING_QUIET_MS 内）群聊成员卡降到每 TYPING_REFRESH_MS 重画一次，
// 停手 1 秒后恢复原来的节奏。只认真实输入框（单会话 .floating-input-box、群聊 #mr-input-box）。
// While the user types in a composer, streaming cards repaint at most every TYPING_REFRESH_MS.

const TYPING_QUIET_MS = 1000;
const TYPING_REFRESH_MS = 400;
let lastTypingAt = 0;

const clock = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

function noteTyping(now = clock()) { lastTypingAt = now; }
function isTyping(now = clock()) { return lastTypingAt > 0 && now - lastTypingAt < TYPING_QUIET_MS; }
function msSinceTyping(now = clock()) { return lastTypingAt > 0 ? now - lastTypingAt : Infinity; }

function isComposer(target) {
  return !!target?.closest?.('.floating-input-box, #mr-input-box');
}

const installed = new WeakSet();
function install(doc = document) {
  if (!doc || installed.has(doc)) return () => {};
  installed.add(doc);
  // Enter 是发送：清掉打字状态，发出去后成员卡立即按原节奏刷新。
  const onKey = (event) => {
    if (!isComposer(event.target)) return;
    if (event.key === 'Enter' || event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') { lastTypingAt = 0; return; }
    noteTyping();
  };
  doc.addEventListener('keydown', onKey, true);
  doc.addEventListener('beforeinput', onKey, true);
  return () => { installed.delete(doc); doc.removeEventListener('keydown', onKey, true); doc.removeEventListener('beforeinput', onKey, true); };
}

// 只供单测复位。
function _reset() { lastTypingAt = 0; }

module.exports = { TYPING_QUIET_MS, TYPING_REFRESH_MS, noteTyping, isTyping, msSinceTyping, isComposer, install, _reset };
