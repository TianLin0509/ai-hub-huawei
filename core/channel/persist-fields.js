'use strict';
// 免得两处各写各的、漏一处就在重开后丢字段（设计 v2 §3.1 持久化、v2.1 R4-2）。
// 旧会话（没开过结构化）没有这些字段，落盘结果与改动前完全一样。

const CHANNEL_FIELDS = Object.freeze(['channelPrimary', 'channel', 'channelFence', 'channelManual', 'channelEpoch', 'channelHandoff']);
const CHANNELS = ['structured', 'pty', 'pty-attached'];
const posInt = v => (Number.isSafeInteger(v) && v > 0 ? v : null);

function handoffOf(h) {
  if (!h || typeof h !== 'object') return null;
  const pids = Array.isArray(h.pids) ? h.pids.map(Number).filter(n => Number.isSafeInteger(n) && n > 0).slice(0, 64) : null;
  return {
    phase: String(h.phase || ''), from: h.from || null, to: h.to || null,
    epoch: Number(h.epoch) || 0, fence: Number(h.fence) || 0,
    pending: Array.isArray(h.pending) ? h.pending.slice(0, 200).map(String) : [],
    unknownTool: h.unknownTool && typeof h.unknownTool === 'object' ? h.unknownTool : null,
    pids, sharedHostPid: posInt(Number(h.sharedHostPid)), force: h.force === true ? true : undefined,
    at: Number(h.at) || null,
  };
}

/** 落盘用：只在会话带有结构化字段时才写出（旧会话一个键都不加）。 */
function persistChannelFields(data = {}) {
  const primary = data.channelPrimary === 'structured' ? 'structured' : (data.channelPrimary === 'pty' ? 'pty' : null);
  if (!primary) return {};
  return {
    channelPrimary: primary,
    channel: CHANNELS.includes(data.channel) ? data.channel : null,
    channelFence: posInt(data.channelFence),
    channelManual: data.channelManual === true ? true : null,
    channelEpoch: posInt(data.channelEpoch),
    channelHandoff: handoffOf(data.channelHandoff),
  };
}

module.exports = { CHANNEL_FIELDS, persistChannelFields };
