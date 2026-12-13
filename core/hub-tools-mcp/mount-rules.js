'use strict';
// 会话附带 Hub 小工具「挂不挂」的判据（2026-12-10 包2#2 / 返工#7）：main.js 和单测用同一份，单测走的就是真实判据链。
// 每个判据只读内存状态或做 fs.existsSync 一类的轻量检查，不起进程、不开定时器；出错一律按「不挂」（少挂一个工具不影响会话本身）。
const safe = fn => { try { return fn() === true; } catch { return false; } };

// 隔离测试用环境变量强开某项（必须同时有隔离数据目录，生产实例改不了）。
function forcedOn(envKey, env = process.env) { return env[envKey] === '1' && !!env.CLAUDE_HUB_DATA_DIR; }

function centerStatus(center) { try { return center?.status?.() || null; } catch { return null; } }

// 登录中心因 Edge 安全管道不可用而停用（#1870）：此时读页、搜索会退回原来的登录方式（复制本机 Edge 登录态），工具照样要挂。
// 用户主动退出（暂停）的不算。
function centerPipeDown(status) {
  if (!status || status.paused === true) return false;
  return status.pipeUnsupported === true || (status.enabled === false && status.reason === 'pipe-unsupported');
}

// w3：登录中心已登录（含登上过、冷启动还没确认）、装了员工助手（自带单点登录），或登录中心管道不可用（走旧路）。
function w3Mount({ center = null, weclaw = null, env = process.env } = {}) {
  if (forcedOn('CLAUDE_HUB_W3_READER', env)) return true;
  const status = centerStatus(center);
  if (require('../w3-login/signed-in').w3SignedIn(status)) return true;
  if (centerPipeDown(status)) return true;
  return safe(() => !!weclaw?.installed?.());
}

// OneBox：w3 已登录、勾了表格写入、xGate 端口在、或 SPES5 免密端口确实探得到（没探完、探测缺失或出错都不挂）。
function oneboxMount({ center = null, writeOn = false, spesGate = null, env = process.env } = {}) {
  if (forcedOn('CLAUDE_HUB_ONEBOX_MCP', env)) return true;
  const status = centerStatus(center);
  let spes = false;
  try { spes = spesGate ? spesGate.peek() === true : false; } catch { spes = false; }
  return require('../onebox-mcp/spes-gate').oneboxMountable({ w3SignedIn: require('../w3-login/signed-in').w3SignedIn(status),
    writeOn: writeOn === true, xgate: status?.xgate || '', spes });
}

// 本机 Outlook 邮件不另设条件：装了经典版 Outlook 由邮件门面判断，挂不挂看用户勾选（包2 第二版，取代第一版的「助理开着 / 可选功能」条件）。
module.exports = { forcedOn, w3Mount, oneboxMount };
