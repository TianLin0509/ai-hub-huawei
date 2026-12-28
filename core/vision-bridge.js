'use strict';
// 普通会话不再提前请其他模型转述。部门网关仍执行原来的内网地址限制。
const net = require('node:net');
function corpDomain() {
  try { return String(require('./company-domain').DEFAULT_DOMAIN || '').toLowerCase(); } catch { return ''; }
}
function privateIPv4(host) {
  if (!net.isIPv4(host)) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}
function intranetUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  const corp = corpDomain();
  return (!!corp && (host === corp || host.endsWith('.' + corp))) || privateIPv4(host);
}
module.exports = { intranetUrl };
