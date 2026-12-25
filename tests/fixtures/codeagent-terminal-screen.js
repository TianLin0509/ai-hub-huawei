'use strict';
// 后台终端替身的画面：按写进去的键算出输入框里有什么；回车后像真机一样回显「┃  /命令」。
function screenOf(written = []) {
  let line = ''; const echo = [];
  for (const data of written) { if (data === '\r') { if (line) echo.push(` ┃  ${line}`, ' ┃  1分钟前'); line = ''; } else if (data === '\x15') line = ''; else if (data[0] !== '\x1b') line += data; }
  return [...echo, ` │ > ${line || 'Anything I can assist you with? (Ctrl+J)'}`];
}
// 测试终端不真的画屏：读屏改走替身画面（真实的读屏另有整屏回放测试）。
const hooksFor = session => { session.terminalLines = async () => session.welinkHooks.readScreen(); return { arm() {}, closed() {}, status: () => null, readScreen: async () => session.terminal ? screenOf(session.terminal.written) : [] }; };
module.exports = { screenOf, hooksFor };
