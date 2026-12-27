'use strict';

// 主进程和界面沿用各自的活动来源，统一开始判断的时间。唤醒只延后提示，不代表消息已送达。
const SILENCE_MS = 180_000;
let resumedAt = 0;
function noteResume(at = Date.now()) { resumedAt = at; }
function lastResumeAt() { return resumedAt; }

// 休眠中到期的计时器可能先于系统唤醒通知执行。只给本轮一次宽限，随后到的同一次通知不再续期。
function timerResumeAt(turn, expectedAt, now = Date.now()) {
  if (!turn.inferredResumeAt && now - expectedAt > 30_000 && resumedAt < expectedAt) {
    turn.inferredResumeAt = now;
  }
  return turn.inferredResumeAt && resumedAt <= turn.inferredResumeAt + 30_000 ? turn.inferredResumeAt : resumedAt;
}

const NO_REPLY = '还没收到回复，任务可能仍在处理。请先查看记录，系统不会自动重发。';
const INTERRUPTED = '上次连接已断开，任务结果不明。请先查看记录，系统不会自动重发。';
const CHECK_SETTINGS = '设置是否生效还不能确认，请重新连接后再发送。';

// 历史存档和旧版本的错误可能带协议名。只改面向用户的说法，原始错误仍供诊断与防重判断。
function warningText(message, options) {
  const text = String(message || '');
  if (/原生配置正在确认/.test(text)) return '设置正在确认，请稍后再发送';
  if (/原生配置|配置结果不明/.test(text)) return CHECK_SETTINGS;
  if (/执行证据|消息结果待核对/.test(text)) return NO_REPLY;
  if (/轮次无终态|轮次尚无终态|核对原生会话|历史轮次|原生轮次/.test(text)) return INTERRUPTED;
  if (!/\bACP\b|原生会话|submission|priorUnknown|Harness/i.test(text)) return text;
  if (/保存|写入|存储/.test(text)) return '会话记录保存失败，请检查磁盘空间和目录权限。';
  if (/未连接|断开|连接失败|退出/.test(text)) return options?.reconnecting ? '后台连接已断开' : '后台连接已断开，请重新连接后查看记录。';
  if (/未发送|未发出/.test(text)) return '消息未发出，请检查连接和设置后再发送。';
  return '暂时无法确认操作结果，请查看会话记录。';
}

function isTurnNotice(message) {
  return /连接.*(?:断|恢复|接上|重连)|断线|中断|未在期限内|结果(?:不明|未知|待核对)|轮次无终态|没有确认开始处理|设置是否生效|原生配置|还没收到回复|停止请求尚未/.test(message || '');
}

module.exports = { SILENCE_MS, noteResume, lastResumeAt, timerResumeAt, NO_REPLY, INTERRUPTED, CHECK_SETTINGS, warningText, isTurnNotice };
