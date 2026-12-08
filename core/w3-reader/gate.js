'use strict';
// w3 只读取数开不开（2026-12-08）：公司版默认开（只在 Agent 调用时才取数、不跑定时任务；每个挂了它的会话会多一个以 Node 方式运行的小 MCP 进程，Hub 主进程内多一个只听本机的 HTTP 接口）；
// 发行目标可用 target.json 的 features.w3Reader=false 关掉，单机可设 CLAUDE_HUB_W3_READER=0 关掉。
// 隔离测试可用 CLAUDE_HUB_W3_READER=1 打开（必须同时有隔离数据目录，生产实例改不了）。
function w3ReaderEnabled(env = process.env, distribution = require('../distribution')) {
  if (env.CLAUDE_HUB_W3_READER === '0') return false;
  if (env.CLAUDE_HUB_W3_READER === '1' && env.CLAUDE_HUB_DATA_DIR) return true;
  return distribution.target === 'company' && distribution.featureEnabled('w3Reader');
}
module.exports = { w3ReaderEnabled };
