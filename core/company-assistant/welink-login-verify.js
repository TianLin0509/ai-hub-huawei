'use strict';
// 扫码后的核对结果与失败原因（2026-12-24，内源 #3089）。
// 以前扫码成功、真实查询却没过时，面板只写「登录命令已结束，但没查到已登录：<命令最后一行>」，看不出为什么。
// 现在分两种：明确没登上（缺签名、令牌被拒、桌面端没开）说原因和下一步；没查通（超时、断网、限流、业务报错）不算失败，稍后自动再查。
// 命令原文只进日志和一键反馈，面板上不显示。
const W = require('./welink');
const Cooldown = require('./welink-cooldown');

// 自动再查：隔 1、2、5 分钟各一次，最多 3 次，和「登录失效」放慢重试同一套间隔；按后台请求排队，限流、失效暂停期间不硬闯。
// 3 次还没核对上就停，界面留「检查」按钮；登录守护原有的 5 分钟一次核对照旧，哪边先查通都会变成已连接。
const VERIFY_RETRY_MS = Cooldown.LOST_LADDER_MS;
const SIGN_MISSING = /missing\s+required\s+fields\s*\(\s*sign|invalid\s+sign\s+data|sign\/nonce\/timestamp/i;
// 连接超时、断开：没试出结果，不等于桌面端没开。
const CONNECT_LOST = /time[d\s-]*out|WebSocket\s+(?:Connect|Failed|closed)/i;
const RETRY_NEXT = '点「重新获取二维码」再扫一次，扫完记得在手机上点确认；连续不行，点「一键反馈」，会带上错误记录。';

const CAUSES = Object.freeze({
  sign: { id: 'verify-sign', title: '扫码成功了，但没拿到登录签名', next: '多半是你的 WeLink 正登录在另一台电脑上（同一时间只能登一台）。先在这台电脑的 WeLink 桌面端登录本人账号，再点「重新获取二维码」。' },
  rejected: { id: 'verify-rejected', title: '扫码成功了，但 WeLink 服务器没认可这次登录', next: RETRY_NEXT },
  notEffective: { id: 'not-effective', title: '扫码完成了，但登录没有生效', next: RETRY_NEXT },
  unrecognized: { id: 'unrecognized', title: 'WeLink 登录工具报错了，原因没认出来', next: '点「重新获取二维码」再试一次；仍不行，点「一键反馈」，会带上错误记录。' },
  cliStart: { id: 'cli-start', title: 'WeLink 登录工具（welink-cli）打不开', next: '可能正在升级，或被安全软件拦住了。等一分钟再点「重新获取二维码」；仍不行，到助理设置里重新安装或重新选择 welink-cli。' },
});

const KEY = '(?:(?:user|employee|account|staff|login)[ _-]+(?:id|name|account|no|number)|[\\w-]*(?:uid|account|user|employee|token|ticket|secret|password|passwd|sign|nonce|auth|cookie|session)[\\w-]*|工号|账号|姓名|令牌|密码)';
// 给日志和一键反馈的原文：抹掉令牌、签名（scrubLine），再抹掉账号、邮箱和用户目录名。
function safeLine(text) {
  return W.scrubLine(String(text || '').replace(/\b((?:Set-)?Cookie\s*[:=：]).*/gi, '$1 ***'))
    .replace(/\beyJ[\w-]+(?:\.[\w-]*)*/g, '***') // 裸 JWT
    .replace(/([\\/]+Users[\\/]+)(?:[^\\/"'\r\n:]+(?=[\\/])|[^\\/\s"']+)/gi, '$1***')
    .replace(/[^\s@"'<>=:：]+@[^\s@"'<>]+/g, '***')
    // 字段名里带这些词的一律抹值（userAccount=、access_token：、--token xxx、Authorization: Bearer xxx）。
    .replace(new RegExp(`(--?${KEY})(\\s+)(?!-)("[^"]*"|'[^']*'|[^\\s"',}]+)`, 'gi'), '$1$2***')
    .replace(new RegExp(`(${KEY}["']?\\s*[:=：]\\s*)("[^"]*"|'[^']*'|(?:(?:Bearer|Basic)\\s+)?[^\\s"',，}]+)`, 'gi'), '$1***')
    .replace(/(?<![A-Za-z0-9])[A-Za-z]{0,3}\d{6,}(?![A-Za-z0-9])/g, '***')
    .slice(0, 200);
}
// 本机登录信息损坏（登录状态、真实查询都可能报）：等多久都不会好，要清掉重扫。
function damagedCause(text) { const c = W.loginDiagnosis(text); return c?.id === 'credentials' ? { ...c, line: safeLine(c.line) } : null; }
// 命令输出里最后一行有内容的（跳过二维码边框）。
const lastLine = text => String(text || '').split(/\r\n|\n|\r/).map(l => l.trim()).filter(l => l && !/^[+|█▀▄]/.test(l)).pop() || '';
const causeOf = (kind, raw = '') => ({ ...CAUSES[kind], action: 'login', line: safeLine(raw) });

// 真实查询没成功：是明确没登上就给原因，没试出结果返回 null。
function queryCause(result) {
  const text = `${result?.stdout || ''}\n${result?.stderr || ''}`;
  if (SIGN_MISSING.test(text)) return causeOf('sign', result.stderr ? lastLine(result.stderr) : '');
  // 桌面端没开、版本太旧、本机登录信息损坏要本人动手；「一时没回应」、连接断了算没试出结果。退出码 0 的正文可能是聊天内容，不拿来认原因。
  const pc = Number(result?.code || 0) !== 0 ? W.loginDiagnosis(text) : null;
  if (pc && ['pc', 'pc-version', 'credentials'].includes(pc.id) && !CONNECT_LOST.test(pc.line)) return { ...pc, line: safeLine(pc.line) };
  if (W.authFailed(text)) return causeOf('rejected', result.stderr ? lastLine(result.stderr) : '');
  return null;
}
// 登录命令没跑起来或中途出错。自己写的中文说明（超时、没装等）照旧显示，返回 null。
function errorCause(error) {
  if (/^spawn/.test(String(error?.syscall || '')) || W.SPAWN_RETRY.has(error?.code)) return causeOf('cliStart', error?.message);
  return /[\u4e00-\u9fff]/.test(String(error?.message || '')) ? null : causeOf('unrecognized', error?.message);
}

module.exports = { VERIFY_RETRY_MS, causeOf, queryCause, damagedCause, errorCause, safeLine, lastLine };
