'use strict';
// 用户点停止时，结构化 Claude 撤回的「排队的话 / 没被引擎读到的插话」原文（nativeRuntime.returnedToInput）：
// 按发出顺序拼回输入框；输入框里已有正在写的内容就接在后面，不覆盖。同一次停止（同一个 at）只放回一次。

// 新快照里有这次停止撤回的原文、且和旧快照不是同一次时，返回 { key, text, count }；否则 null。
function pickStopReturned(oldRuntime, nextRuntime) {
  const returned = nextRuntime?.returnedToInput;
  if (!returned?.at || returned.at === oldRuntime?.returnedToInput?.at) return null;
  const texts = Array.isArray(returned.texts) ? returned.texts.filter(t => typeof t === 'string' && t.trim()) : [];
  if (!texts.length) return null;
  return { key: 'stop-returned:' + returned.at, text: texts.join('\n\n'), count: texts.length };
}

// 输入框已有内容时接在后面（空行隔开）。去重只按停止的 key（claimOnce），不按子串判重：草稿里恰好含这句话也照样放回。
function mergeComposerText(existing, text) {
  const cur = String(existing || '');
  return cur.trim() ? `${cur}\n\n${text}` : text;
}

// 同一次停止只放回一次（同一快照可能被多次推送）。返回 true 表示这次该放回。
function claimOnce(seen, sessionId, key) {
  let keys = seen.get(sessionId);
  if (!keys) { keys = new Set(); seen.set(sessionId, keys); }
  if (keys.has(key)) return false;
  keys.add(key);
  if (keys.size > 50) keys.delete(keys.values().next().value);
  return true;
}

module.exports = { pickStopReturned, mergeComposerText, claimOnce };
