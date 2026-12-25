'use strict';
// 原生会话提示的「告知」与「报错」分开（2026-12-07 弹窗统一瘦身）。
// 主进程仍经 nativeActionError 一个字段把提示送到界面（沿用已有的显示、收起、核对流程）；
// 这里统一生成「只是告知、不是失败」的几句话，并给界面一个判别：
//   info    —— 自动接上、思考强度不支持已改发、远程正在重连：界面用「提示」细条；
//   billing —— Token Plan 额度改道 / 等重置：界面用「额度」细条；
//   error   —— 其余都按真失败，用「出错了」红色细条。
// 新增告知类提示时在这里加生成函数和判别，不要在调用处手写同样的句子。

const RECONNECTED_NOTICE = '和 CodeAgent 的连接断了一下，已自动接上；这一轮还在后台进行，答完会自动显示在这里。';
const thinkingRejectedNotice = model => `当前模型 ${model || ''} 不接受思考强度设置，这条已按不带思考重新发出。`;
const remoteReconnectingNotice = ({ attempt, max, delayMs } = {}) =>
  `远程连接断开，正在重连（第 ${attempt}/${max} 次，${Math.round((delayMs || 0) / 1000)} 秒后拨号）…`;

// 卡片成员：deny 自检还没落定，这条消息先等着（最长约 3 分钟；没确认就改回终端发）。
const SELFCHECK_WAIT_NOTICE = '正在核对禁用规则（第一次用这版 CodeAgent 时要先确认卡片方式的禁用规则生效，最长约 3 分钟），这条消息核对完就发出。';

// 连着 WeLink 的后台终端不因换模型重开（一重开连接就断），告诉用户里面还是旧设置。
const WELINK_KEPT_NOTICE = '后台终端可能连着 WeLink，没有为这次改动重开，里面仍按原来的模型和权限运行；要在里面换模型，请在终端输入 /model。';
const PERMISSION_EXPIRED_NOTICE = '这条授权已失效，请查看会话进度。若任务已停下，发“继续”让它重新申请授权。';
const INFO = [
  message => message === PERMISSION_EXPIRED_NOTICE,
  message => message === RECONNECTED_NOTICE,
  message => message === WELINK_KEPT_NOTICE,
  message => message === SELFCHECK_WAIT_NOTICE,
  message => /^当前模型 .*不接受思考强度设置，这条已按不带思考重新发出。$/.test(message),
  message => /^远程连接断开，正在重连（第 \d+\/\d+ 次，\d+ 秒后拨号）…$/.test(message),
];

function noticeKind(message) {
  const text = String(message || '');
  if (!text) return '';
  if (INFO.some(test => test(text))) return 'info';
  if (/^Token Plan /.test(text)) return 'billing';
  return 'error';
}

module.exports = { WELINK_KEPT_NOTICE, PERMISSION_EXPIRED_NOTICE, RECONNECTED_NOTICE, SELFCHECK_WAIT_NOTICE, thinkingRejectedNotice, remoteReconnectingNotice, noticeKind };
