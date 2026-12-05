'use strict';
// 群聊输入区头部的「字数」「草稿」标签什么时候出现（#198「AI 群聊刚开始输入时会跳动」）。
// 以前输入第一个字，头部就冒出「字数 1」「草稿 已保存」，字数还随每个键变宽，整行跟着打字一跳一跳。
// 群聊里字数只在超长、需要提醒时出现；草稿本来就自动保存，不再用标签提示。普通会议输入区照旧。
function showCharCount({ groupChat = false, charCount = 0, threshold = 1200 } = {}) {
  return charCount > 0 && (!groupChat || charCount > threshold);
}
function showDraftSaved({ groupChat = false, hasDraft = false } = {}) {
  return !groupChat && !!hasDraft;
}
module.exports = { showCharCount, showDraftSaved };
