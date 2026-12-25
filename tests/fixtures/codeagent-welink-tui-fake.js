'use strict';
// CodeAgent 后台终端替身：只会空闲输入框、/welink 菜单、已连接三屏；记下收到的每个键，供检查「没有多按」。
const fs = require('node:fs');
const IDLE = ' │ > Anything I can assist you with? (Ctrl+J)          │\r\n │ Bypass (Cycle shift+tab) | GLM-5.2   @  ▷                  │';
const MENU = ' ┃  /welink\r\n ┃  1分钟前\r\n\r\n  Connect to Welink\r\n\r\n  > Scan QR code to create a new bot automatically (recommended)\r\n    Enter existing App ID and App Secret\r\n\r\n Navigate | Select 1/2 | Confirm enter | Back esc';
const NEWS = 'CodeAgent桌面端 已支持本地历史会话同步、任务状态通知'; // 真机欢迎页一直在动的就是这一行
function run(logFile, linkedFlag) {
  const log = row => fs.appendFileSync(logFile, JSON.stringify(row) + '\n');
  const draw = text => process.stdout.write('\x1b[2J\x1b[H' + text);
  let page = 'idle', line = '', linked = false;
  log({ pid: process.pid });
  const born = Date.now(), boxAt = Number(process.env.WELINK_FAKE_BOX_MS) || 3700; // 绿区真机 2026-12-25：先吐几个字节、静默约 3 秒，输入框 3.4～4.7 秒才出现，之前收到的键全丢；之后一直有动画
  process.stdin.setRawMode?.(true);
  process.stdin.on('data', chunk => {
    // 终端自动应答（光标位置、焦点等）不算按键
    const text = chunk.toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z~]/g, '');
    if (text && page === 'idle' && Date.now() - born < boxAt) { log({ dropped: text }); return; }
    if (text) log({ key: text });
    for (const ch of text) {
      if (page === 'menu') { if (ch === '\r' || ch === ' ') log({ confirmed: ch }); continue; }
      if (ch === '\r') { if (line.trim() === '/welink') { page = 'menu'; log({ page }); draw(MENU); } line = ''; }
      else if (ch === '\x15') line = '';
      else if (ch >= ' ') line += ch;
    }
    if (page === 'idle') draw(line ? ' │ > ' + line + ' │\r\n │ Bypass (Cycle shift+tab) | GLM-5.2   @  ▷                  │' : IDLE);
  });
  setInterval(() => { if (!linked && page === 'menu' && fs.existsSync(linkedFlag)) { linked = true; draw('  WeLink 已连接\r\n\r\n' + IDLE); } }, 300);
  process.stdout.write('\x1b[?25l');
  setTimeout(() => { draw(IDLE); let n = 0; setInterval(() => process.stdout.write('\x1b7\x1b[22;1H\x1b[2K ★ 公告 ｜  ' + NEWS.slice(n % 20) + NEWS.slice(0, n++ % 20) + '  Details(Alt+S) Close(Alt+X)\x1b8'), 80); }, Math.max(0, boxAt - (Date.now() - born)));
}
module.exports = { run };
