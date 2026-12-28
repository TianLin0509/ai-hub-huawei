'use strict';

// 发送链路上的内部代码（主进程 error 字段）→ 给用户看的话。不认识的英文代码一律用兜底句，不把代码露给用户（2026-12-15）。
const REASON_CODES = {
  dropped: '你选择了不发这条',
  cancelled: '已撤回，未发送',
  'session-closed': '会话已关闭',
  'no-session': '会话已关闭',
  'deliver-timeout': '发送后长时间没有回音',
  timeout: '等待超时',
  'slash-blocked': '这条命令在这里不能执行',
  'channel-failed': '需要到后台继续，请点「后台」',
  'outbox-write-failed': '待发消息写不进磁盘',
  'native-send-failed': '会话没有接收这条消息',
  'native-recovery-failed': '后台连接恢复失败',
  'send-threw': '发送时出错',
  'flush-threw': '发送时出错',
  'cli-exited': 'CLI 已退出',
  'structured-dead': '后台连接已断开',
  rejected: '会话暂时不能接收消息',
};

// 原因常自带句号；拼下一句前去掉句末标点，保留正文里的路径和小数。
function reasonText(value, fallback = '发送通道异常') {
  const text = String(value || '').trim().replace(/[。.!！?？；;，,\s]+$/u, '');
  if (!text) return fallback;
  const code = REASON_CODES[text] || REASON_CODES[text.toLowerCase()];
  if (code) return code;
  // 单个英文标识符就是内部代码（dropped、ECONNRESET、deliver-timeout 之类）：不直接给用户看。带路径、版本号的正文照原样保留。
  if (/^[A-Za-z][A-Za-z0-9_-]*$/.test(text)) return fallback;
  return text;
}

module.exports = { reasonText, REASON_CODES };
