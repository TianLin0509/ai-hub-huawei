'use strict';
// 会议录制自动停止（#2253：会开完、共享也停了，录制一直挂到第二天）。
// 两条规则，任一满足就停，停了不弹确认，事后在会议页顶部给「继续录制」：
// ① 'ended'：共享画面或声音来源已断开（会议窗口关了、停止共享），且断开之后连续 3 分钟没有声音；
// ② 'quiet'：兜底，录「整个屏幕」时会开完也不会断开——录制中连续 20 分钟没有人声（远超会中正常停顿）。
// 会中短暂安静、共享断了但还有人说话、用户自己点了暂停，都不停。
const AUTO_STOP_QUIET_MS = 3 * 60000;
const LONG_QUIET_MS = 20 * 60000;
// 「有声」：峰值超过 0.05（约 -26 dBFS，正常说话远高于它，开了降噪的底噪远低于它），
// 且 3 秒内至少 3 块（每块约 256 毫秒），单下的敲键盘、咔哒声不算，免得断开后一直拖着不停。
const SOUND_PEAK = 0.05, SOUND_CHUNKS = 3, SOUND_WINDOW_MS = 3000;
function createSoundClock({ peak = SOUND_PEAK, chunks = SOUND_CHUNKS, windowMs = SOUND_WINDOW_MS } = {}) {
  const hits = []; let last = null;
  return {
    feed(level, at) {
      if (!(level >= peak)) return;
      hits.push(at); while (hits.length && at - hits[0] > windowMs) hits.shift();
      if (hits.length >= chunks) last = at;
    },
    get lastSoundAt() { return last; },
  };
}
// endedAt：共享断开的时刻（没断开为 null）；lastSoundAt：最后一次有声；since：开录或继续录制的时刻（没给就不走兜底）。
// 返回 'ended' | 'quiet' | false。断开那条优先。
function shouldAutoStop({ now, endedAt, lastSoundAt, since = null, quietMs = AUTO_STOP_QUIET_MS, longQuietMs = LONG_QUIET_MS }) {
  const sound = lastSoundAt ?? -Infinity;
  if (endedAt != null && now - Math.max(endedAt, sound) >= quietMs) return 'ended';
  if (since != null && now - Math.max(since, sound) >= longQuietMs) return 'quiet';
  return false;
}
module.exports = { AUTO_STOP_QUIET_MS, LONG_QUIET_MS, SOUND_PEAK, createSoundClock, shouldAutoStop };
