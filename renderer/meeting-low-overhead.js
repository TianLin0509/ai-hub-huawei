'use strict';
// 会议页「低开销」录制开关的默认值与记忆（2026-11-30）。
// 记住上次的选择，连同当时全局「低开销模式」（设置 › 资源与后台）开没开：
//   - 全局开关和上次选的时候一样 → 沿用上次的选择（全局开着时手动取消勾选，下次仍不勾）；
//   - 全局开关变过（或从没选过）→ 跟全局走：全局开就勾上，关就不勾。
const KEY = 'hub.meeting.lowOverhead';
const HINT = '画面 720p、每秒 5 帧，适合看幻灯片的会；声音和转写不受影响';

function initialLowOverhead(stored, globalOn) {
  const global = globalOn === true;
  return stored && typeof stored === 'object' && typeof stored.on === 'boolean' && stored.global === global ? stored.on : global;
}
function readChoice(storage) {
  try { const v = JSON.parse(storage?.getItem(KEY) || 'null'); return v && typeof v === 'object' ? v : null; } catch { return null; }
}
function saveChoice(storage, on, globalOn) {
  try { storage?.setItem(KEY, JSON.stringify({ on: !!on, global: globalOn === true })); } catch { /* 存不下只是下次不记得，不影响录制 */ }
}
module.exports = { KEY, HINT, initialLowOverhead, readChoice, saveChoice };
