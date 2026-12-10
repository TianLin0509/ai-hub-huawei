'use strict';

// Coalesce repeated room clicks. The existing session resume path owns per-agent
// deduplication and runtime transitions; this controller only coordinates opening.
// 用户自己休眠、关掉，或「释放内存」休眠的成员：群醒着时打开群不替用户叫起来（与主进程 tier-member-wake 同口径）。
const USER_SLEEP_REASONS = new Set(['user-close', 'user-suspend', 'memory-release']);

// 小队群打开时只叫醒负责人（负责人 #1363 F，Issue #97）：用户只和负责人说话，成员等负责人派活时由小队自己唤醒；
// 打开群就把全部成员叫起来，它们没活干、过一阵又被空闲回收，看着就是「出现又消失」。
// squadConfig 来自主进程 squad:view（renderer/squad-ui.js）：没开小队返回 null（照旧全部唤醒）。
function squadWakeTargets(meeting, squadConfig) {
  if (!meeting || !squadConfig || squadConfig.enabled !== true) return null;
  const subs = meeting.subSessions || [];
  const specs = meeting.slotSpecs || [];
  const index = subs.findIndex((_sid, i) => (specs[i]?.memberId || `m${i + 1}`) === squadConfig.leaderMemberId);
  return index >= 0 ? [subs[index]] : [subs[0]].filter(Boolean);
}

function createMeetingMemberWake({ getSession, resumeSession }) {
  const pending = new Map();
  return function wakeMembers(meeting, { skipUserSuspended = false, onlyIds = null } = {}) {
    if (pending.has(meeting.id)) return pending.get(meeting.id);
    const only = Array.isArray(onlyIds) ? new Set(onlyIds) : null;
    const ids = [...new Set(meeting.subSessions || [])]
      .filter(id => (!only || only.has(id)) && getSession(id)?.status === 'dormant'
        && !(skipUserSuspended && USER_SLEEP_REASONS.has(String(getSession(id)?.suspendReason || ''))));
    const task = Promise.allSettled(ids.map(async id => {
      const label = getSession(id)?.title || id;
      // 唤醒途中成员被删了（删成员、关群聊）：主进程拒绝再拉起，这不是失败，不汇总进「唤醒失败」。
      const deleted = error => !getSession(id) || error?.code === 'session-deleted' || /会话已删除/.test(String(error?.message || ''));
      try {
        const resumed = await resumeSession(id);
        if (!resumed && deleted(null)) return;
        if (!resumed || resumed.error || resumed.ok === false) {
          throw new Error(resumed?.error || '未返回唤醒结果');
        }
      } catch (error) {
        if (deleted(error)) return;
        throw new Error(`${label}：${error.message || error}`);
      }
    })).then(results => {
      const failures = results.filter(result => result.status === 'rejected');
      if (failures.length) throw new Error(failures.map(result => result.reason.message).join('\n'));
    }).finally(() => pending.delete(meeting.id));
    pending.set(meeting.id, task);
    return task;
  };
}
module.exports = { createMeetingMemberWake, USER_SLEEP_REASONS, squadWakeTargets };
