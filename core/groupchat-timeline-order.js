'use strict';

// 群聊消息区的「本地附加项」按时间归位（Issue #124：部分提示一直卡在最下方）。
//
// 权威历史（state.messages）由服务端按写入顺序给出；渲染层另外还有两类本地项：
//   1. 本地 pending 提问：按下发送就画，等服务端认领。串行/交付类发送不带认领编号，
//      认领不上时会一直留到本轮结束 —— 原来固定拼在列表末尾，本轮的回复全跑到它上面。
//   2. 已结束（出错、中断、缺席…）成员的说明占位：本轮没结束前一直画，原来固定画在最下方，
//      之后到达的回复和系统提示都压在它上面。
// 这里只决定它们插在哪，不决定出不出现、写什么。
//
// 规则：
//   - 权威消息的「出现时刻」取 createdAt 的前缀最大值（老消息缺 createdAt 就沿用前一条），
//     这样乱序恢复的旧消息不会把附加项拽回很早的位置。
//   - 附加项插在所有「出现时刻 <= 它的时刻」的消息之后。
//   - turnFloor：附加项不能排到更早轮次的消息前面（排队中的下一轮提问仍在上一轮回复之后）。
//   - 时刻未知的附加项保持旧行为：排在末尾。
//   - 多个附加项之间按时刻稳定排序。

function _time(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function _turn(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * @param {Array<object>} messages 权威消息（已按服务端顺序）
 * @param {Array<{item:any, at?:number, turnFloor?:number}>} extras 本地附加项
 * @returns {Array<any>} 合并后的列表（消息原样 + extras 的 item）
 */
function placeExtrasByTime(messages, extras) {
  const list = Array.isArray(messages) ? messages : [];
  const extraList = (Array.isArray(extras) ? extras : []).filter(Boolean);
  if (!extraList.length) return list.slice();
  const appearAt = [];
  let running = -Infinity;
  for (const message of list) {
    const t = _time(message && message.createdAt);
    if (t !== null && t > running) running = t;
    appearAt.push(running);
  }
  // 每个附加项算出「插在第几条消息之后」（0 = 最前，list.length = 末尾）。
  const placed = extraList.map((extra, order) => {
    const at = _time(extra.at);
    let pos = list.length;
    if (at !== null) {
      pos = 0;
      while (pos < list.length && appearAt[pos] <= at) pos += 1;
      const floor = _turn(extra.turnFloor);
      if (floor !== null) {
        for (let i = list.length - 1; i >= pos; i -= 1) {
          const tn = _turn(list[i] && list[i].turnNum);
          if (tn !== null && tn < floor) { pos = i + 1; break; }
        }
      }
    }
    return { item: extra.item, pos, at: at === null ? Infinity : at, order };
  });
  placed.sort((a, b) => a.pos - b.pos || a.at - b.at || a.order - b.order);
  const out = [];
  let k = 0;
  for (let i = 0; i <= list.length; i += 1) {
    while (k < placed.length && placed[k].pos === i) out.push(placed[k++].item);
    if (i < list.length) out.push(list[i]);
  }
  return out;
}

module.exports = { placeExtrasByTime };
