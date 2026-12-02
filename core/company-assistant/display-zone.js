'use strict';
// Issue #29：会议、待办、提醒等时间按电脑当前时区显示（出差到东一区就显示东一区时间）；存储一律是绝对时间（毫秒）。
// 电脑就在东八区时文字仍是「上海 UTC+08:00」，默认用户看到的不变。时区在进程启动时读一次：改了电脑时区后重启 Hub 跟上。
// 不依赖别的模块：独立运行的 MCP 进程（mcp.js、pet-mcp.js）也直接引用。
const SHANGHAI_ZONE = 'Asia/Shanghai';
const CHINA_ZONES = new Set([SHANGHAI_ZONE, 'Asia/Chongqing', 'Asia/Chungking', 'Asia/Harbin', 'PRC']);
function hostZone() {
  let zone = '';
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; new Intl.DateTimeFormat('en-CA', { timeZone: zone }); } catch { zone = ''; }
  return !zone || CHINA_ZONES.has(zone) ? SHANGHAI_ZONE : zone;
}
const DISPLAY_ZONE = hostZone();
const IN_SHANGHAI = DISPLAY_ZONE === SHANGHAI_ZONE;
// 给人和给模型看的时区称呼：东八区仍叫「上海」，其他时区叫「本机时区」。
const ZONE_WORD = IN_SHANGHAI ? '上海' : '本机时区';
module.exports = { SHANGHAI_ZONE, DISPLAY_ZONE, IN_SHANGHAI, ZONE_WORD, hostZone };
