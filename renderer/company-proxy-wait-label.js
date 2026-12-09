'use strict';
// 新建公司模型会话时按钮上的等待文字（2026-12-09，「绝不没有响应」）：说清在做哪步、已等几秒；
// 超过平时时长（20 秒）就说还最多等多久，不让用户对着一句不动的「准备中」猜是不是卡死了。
// 主进程最多等 90 秒（main/company-proxy-service.js READY_WAIT_MS），等满还没好会落成一张带「等它就绪后重试」的卡。
const MAX_WAIT_S = 90;

function phaseOf(status) {
  if (status?.state === 'starting') return '启动模型通道';
  if (/首次签名初始化/.test(String(status?.message || '')) || status?.code === 'INITIALIZING') return '首次签名初始化';
  return '等模型通道就绪';
}

function waitLabel(status, elapsedMs) {
  const s = Math.max(0, Math.floor((Number(elapsedMs) || 0) / 1000));
  const tail = s > 20 ? `比平时慢，最多再等约 ${Math.max(0, MAX_WAIT_S - s)} 秒` : '通常 10–20 秒';
  return `公司模型准备中：${phaseOf(status)} · 已等 ${s} 秒（${tail}）`;
}

module.exports = { waitLabel };
