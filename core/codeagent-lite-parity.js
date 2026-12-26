'use strict';
// CodeAgent-Lite（serve 卡片模式）体验补齐的退路开关。config.json → runtime.liteParity = { <开关>: false } 即退回旧行为，
// 只有严格 false 才算关；没写、写错都按开（新行为）。只影响 Lite 会话，PTY 用户行为不变。
// Rollback switches for the CodeAgent-Lite parity fixes; only an explicit false disables one.
const SWITCHES = Object.freeze({
  quietResume: 'Hub 重启后按会话记录静默收尾上次没结束的一轮，不报「结果不明」',
  activityTimeout: '有事件流活动就不判「结果不明」，只有真正失联才判',
  continueQueue: '「已核对，继续」一并发出被暂停的排队消息',
  silenceHint: '15 秒无可见内容显示「正在工作」，3 分钟没有进度再提示「可能卡住」',
  queueOrder: '排队消息显示「排队中 · 第 N 条」，可撤回到输入框',
  escStop: '输入框 Esc 在会话忙时停止本轮',
  abortOnClose: '关闭 Lite 会话时先让后台停下本轮',
  toolDisplay: '工具按类型显示：改动 diff、改动文件标签、待办清单',
  subtasks: '子任务（子 Agent）归到父卡片显示进度',
  slashRoute: '斜杠命令分流：/compact /context /effort /help 在卡片里办，终端专用命令自动开后台终端代输入，拼错拦下',
  effort: '思考强度按会话所选档位传给 serve（thinking_config）',
  contextUsage: '每轮结束读 serve 的上下文用量，卡片状态行显示百分比',
  tuiDisposeGuard: '后台终端（CodeAgent TUI）经本机转发口连 serve，拦下它拆实例的请求，卡片事件流不被切断',
});

function normalizeLiteParity(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const key of Object.keys(SWITCHES)) out[key] = src[key] !== false;
  return out;
}
function liteParityOn(flags, key) { return !flags || flags[key] !== false; }

module.exports = { SWITCHES, normalizeLiteParity, liteParityOn };
