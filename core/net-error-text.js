'use strict';
// 网络错误码翻成人话（版本回退、一键反馈等界面共用）：用户看不懂 net::ERR_CONNECTION_CLOSED、ECONNRESET 这类原始码，
// 只需要知道「连不上」和下一步该做什么。原始码保留在日志与「复制详情」里，不进主文案。
const UNREACHABLE = /net::ERR_(CONNECTION_(CLOSED|RESET|REFUSED|FAILED|TIMED_OUT|ABORTED)|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|NETWORK_CHANGED|TIMED_OUT|NETWORK_ACCESS_DENIED)|\b(ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b|socket hang up|fetch failed/i;
const PROXY = /net::ERR_(PROXY_[A-Z_]+|TUNNEL_CONNECTION_FAILED)/i;
const CERT = /net::ERR_CERT_[A-Z_]+|\bCERT_[A-Z_]+\b|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT/i;
const DROPPED = /net::ERR_(HTTP2_PROTOCOL_ERROR|EMPTY_RESPONSE|INCOMPLETE_CHUNKED_ENCODING|CONTENT_LENGTH_MISMATCH)/i;

// 有可识别的网络错误码时返回一句人话，否则返回空串（调用方保留原文）。
function netErrorText(raw, { target = '内源' } = {}) {
  const text = String(raw || '');
  if (!text) return '';
  if (PROXY.test(text)) return `代理连接失败，连不上${target}；请检查代理设置或改用公司内网后重试`;
  if (CERT.test(text)) return `连接${target}时证书校验失败（可能被网络代理拦截），请连公司内网后重试`;
  if (DROPPED.test(text)) return `连接${target}中途被断开，请稍后重试`;
  if (UNREACHABLE.test(text)) return `无法连接${target}，请确认已连公司内网或 VPN`;
  return '';
}
// 整句替换：命中网络错误码就整句换成人话，否则原样返回。
function humanizeNetError(raw, options) {
  return netErrorText(raw, options) || String(raw || '');
}
module.exports = { netErrorText, humanizeNetError };
