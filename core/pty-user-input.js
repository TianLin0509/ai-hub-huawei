'use strict';

// 终端自动协议应答（焦点、光标位置、设备属性 DA1/DA2、DECRPM、DSR、SGR/X10 鼠标、OSC/DCS 颜色应答）：不是用户按键。
const PTY_PROTOCOL_REPLY_RE = /\x1b\[[IO]|\x1b\[(?!1;[2-8]R)\d+;\d+R|\x1b\[[?>][\d;$]*[a-zA-Z]|\x1b\[[\d;]*\$y|\x1b\[[\d;]*c|\x1b\[0n|\x1b\[<[\d;]+[Mm]|\x1b\[M[\s\S]{3}|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[\s\S]*?\x1b\\/g;
function hasRealPtyUserInput(data) {
  return typeof data === 'string' && data.length > 0 && data.replace(PTY_PROTOCOL_REPLY_RE, '').length > 0;
}

// 续跑单独识别鼠标接手，不改变启动回车对协议应答的过滤。一次写入可能含多条报文。
function hasPtyMouseAction(data) {
  if (typeof data !== 'string') return false;
  for (const [, sgr, x10] of data.matchAll(/\x1b\[<(\d+);\d+;\d+[Mm]|\x1b\[M([\s\S])[\s\S]{2}/g)) {
    // X10 的按钮字节有 32 的偏移。忽略修饰键，滚轮和无键移动只是在查看。
    const code = sgr != null ? Number(sgr) : x10.charCodeAt(0) - 32;
    if (code & 64) continue;
    if ((code & 32) && (code & 3) === 3) continue;
    return true; // 点按、松开或按住拖动
  }
  return false;
}

function hasPtyTakeoverInput(data) {
  return hasRealPtyUserInput(data) || hasPtyMouseAction(data);
}

module.exports = { PTY_PROTOCOL_REPLY_RE, hasRealPtyUserInput, hasPtyTakeoverInput };
