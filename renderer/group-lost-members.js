'use strict';
// 群名单里还有编号、会话却找不到的成员（旧版本丢过会话的群）。名单不自动清理：从备份找回会话后还能对上位置。
const idsOf = meeting => (Array.isArray(meeting?.subSessions) ? meeting.subSessions : []);
const present = (meeting, sessions) => idsOf(meeting).filter(id => sessions?.has(id));

// 人数按会话还在的成员算；勾选里指向丢失位置的不计。
function memberCounts(meeting, sessions) {
  const ids = idsOf(meeting), total = present(meeting, sessions).length;
  if (!Array.isArray(meeting?.participants)) return { total, selected: total };
  return { total, selected: new Set(meeting.participants.filter(i => sessions?.has(ids[i]))).size };
}

// seen：本次运行里见过的成员。重启、迁移会话时它会短暂离开列表，不算丢失。
function lostSlots(meeting, sessions, seen = new Set()) {
  return idsOf(meeting).map((sid, slotIndex) => {
    if (sessions?.has(sid) || seen.has(sid)) return null;
    const spec = meeting.slotSpecs?.[slotIndex] || {};
    return { lost: true, sid, slotIndex, memberId: String(spec.memberId || `m${slotIndex + 1}`), kind: String(spec.kind || '').replace(/-resume$/, '') };
  }).filter(Boolean);
}

module.exports = { present, memberCounts, lostSlots };
