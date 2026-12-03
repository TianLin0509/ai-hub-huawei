'use strict';
// 群聊成员流式片段排队：同一成员一帧内多个片段只画最后一个；打字时每位成员最多每 refreshMs 画一次。
// 排队期间又来新片段时，把排队项的整面重画计数刷新到当前值：之后若补丁失败，兜底整面重画照常进行
// （否则排队期间发生过整面重画、例如双栏并列另一成员刷新，兜底会被丢掉，画面停在旧内容）。
// Coalesces per-member streaming patches; a newer chunk refreshes the queued job's render epoch.

function createGcPatchScheduler({ raf, setTimer, isTyping, refreshMs, getEpoch, flush }) {
  const pending = new Map();
  function schedule(meetingId, sid) {
    const key = meetingId + '|' + sid;
    const existing = pending.get(key);
    if (existing) { existing.epoch = getEpoch(); return; }
    const job = { epoch: getEpoch() };
    const run = () => { pending.delete(key); flush(meetingId, sid, job.epoch); };
    pending.set(key, job);
    if (isTyping()) setTimer(() => raf(run), refreshMs);
    else raf(run);
  }
  return { schedule, size: () => pending.size };
}

module.exports = { createGcPatchScheduler };
