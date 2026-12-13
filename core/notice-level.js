'use strict';
// 提醒定级（2026-12-11 少打扰第三步）。纯函数：一条提醒 → 1 / 2 / 3 级，弹不弹由各出口按级别决定。
//   1 级 现在要你动手：照常弹；Hub 在前台、回执选了「只留要紧的」时也照样提醒（桌宠专注时放行哪些由桌宠自己定，见 core/hub-pet/state.js）。
//   2 级 今天要知道：照常提醒；Hub 在前台时只在窗口里提示，回执选了「只留要紧的」时不弹。
//   3 级 想看再看：默认只留在助理页（未读点 + 今天栏），不弹右下角小卡、桌宠不开口；设置里可以改回也弹出来。
// 认的字段：kind（总线上的类别）、noticeKind（右下角小卡转述时带的原类别）、id / noticeId（同一类里再细分）、tone。
// 没登记的类别一律 2 级：新加的提醒默认照常提醒，要降级或升级再来这里登记。

// 1 级：自己设的到点提醒、会前提醒、登录失效、硬盘快满。答应的事、考勤按编号再分（见下）。
const LEVEL1_KINDS = new Set(['reminder', 'hub-reminder', 'welink-login', 'disk', 'meeting-prep']);
// 3 级：今日简报已生成、下班小结、公司发文上新。
const LEVEL3_KINDS = new Set(['brief', 'day-summary', 'docs']);

const idOf = n => String(n.id || n.noticeId || '');

function noticeLevel(n) {
  if (!n || typeof n !== 'object') return 2;
  // 转述时已经定过级的（主进程把总线提醒交给右下角小卡时带上），直接用
  if (n.noticeLevel === 1 || n.noticeLevel === 2 || n.noticeLevel === 3) return n.noticeLevel;
  // 出错、失败、红线：发出方已经标了「坏消息」，一律按要紧的算
  if (n.tone === 'bad') return 1;
  const kinds = [String(n.kind || ''), String(n.noticeKind || '')];
  const has = set => kinds.some(k => set.has(k));
  const id = idOf(n);
  if (kinds.includes('commitment-due')) return /:eve$/.test(id) ? 2 : 1;   // 明天到期只是提前打招呼；今天到期（或认不出编号）要紧
  if (kinds.includes('attendance')) {
    if (/^attendance-(holiday|care):/.test(id)) return 3;                  // 节假日倒计时、晚走关怀
    if (/^attendance-(full|workweekend):/.test(id)) return 2;              // 今天已满工时、明天补班
    return 1;                                                              // 缺卡要补；认不出编号的按原来的要紧算
  }
  if (has(LEVEL1_KINDS)) return 1;
  if (has(LEVEL3_KINDS)) return 3;
  return 2;
}

// 出错时的方向：宁可多弹一条，不丢提醒——定级出错按要紧算、不按安静算。
const isUrgentNotice = n => { try { return !!n && noticeLevel(n) === 1; } catch { return true; } };
// 这条提醒现在该不该安静（只留在助理页）：3 级，且用户没有在设置里选「这类也弹出来」。
// 设置读不到（还没就绪、已清理）时不安静、照常提醒；读到了但没有这一项（老用户）按默认不弹算。
const isQuietNotice = (n, settings) => {
  try { return !!n && !!settings && typeof settings === 'object' && settings.notifyMinor !== true && noticeLevel(n) === 3; } catch { return false; }
};

const LEVEL_NOTES = Object.freeze({
  1: '现在要你动手：到点提醒、会前提醒、答应的事今天到期、缺卡、登录失效、硬盘快满、出错',
  2: '今天要知道：等你回复、关注词、门户待办、会议排太满、团队来信、会话答完等',
  3: '想看再看：今日简报已生成、下班小结、公司发文上新、节假日倒计时、晚走关怀',
});

module.exports = { noticeLevel, isUrgentNotice, isQuietNotice, LEVEL1_KINDS, LEVEL3_KINDS, LEVEL_NOTES };
