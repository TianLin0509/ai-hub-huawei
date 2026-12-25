'use strict';
// 渲染后的整屏文字：CodeAgent 是整屏重绘的全屏界面，字节流去掉转义后文字会错位拼接，
// 所以把会话终端输出的最后一段交给无界面 xterm 回放，只取当前这一屏（与 core/hub-phone/session-chat.js 同一做法）。
// 只回放末尾 tailBytes（默认 64 KB）：全量回放多 MB 缓冲会卡主进程（审查 2026-11-27）；CodeAgent 隔几秒就整屏重画，
// 末尾一段足够盖住最近一整屏。结果只在内存里用来判断状态，不落盘、不打日志（填 AppKey 页上会显示用户输入的凭据）。
const TAIL_BYTES = 64 * 1024;

async function renderScreenLines({ text, cols, rows, tailBytes = TAIL_BYTES } = {}) {
  if (typeof text !== 'string' || !text) return [];
  const { Terminal } = require('@xterm/headless');
  const term = new Terminal({ cols: Math.max(40, Math.min(300, cols || 120)), rows: Math.max(10, Math.min(80, rows || 30)), scrollback: 0, allowProposedApi: true,
    ...(process.platform === 'win32' ? { windowsPty: { backend: 'conpty', buildNumber: parseInt(require('node:os').release().split('.').pop(), 10) || 0 } } : {}) });
  try {
    await new Promise(resolve => term.write(text.slice(-Math.max(1024, tailBytes)), resolve));
    const b = term.buffer.active, lines = [];
    for (let i = 0; i < term.rows; i += 1) lines.push(b.getLine(b.baseY + i)?.translateToString(true) || '');
    return lines;
  } finally { term.dispose(); }
}

// 一直跟着输出走的一屏（后台终端开着才有）。欢迎页的动画约每秒 4 KB，只回放末尾一段，过几分钟就看不到早先画的输入框了。
function createLiveScreen({ cols, rows } = {}) {
  const { Terminal } = require('@xterm/headless');
  const size = (c, r) => [Math.max(10, c || 120), Math.max(5, r || 30)], [c0, r0] = size(cols, rows);
  const term = new Terminal({ cols: c0, rows: r0, scrollback: 0, allowProposedApi: true,
    ...(process.platform === 'win32' ? { windowsPty: { backend: 'conpty', buildNumber: parseInt(require('node:os').release().split('.').pop(), 10) || 0 } } : {}) });
  let disposed = false;
  return {
    write: data => { if (!disposed) term.write(data); },
    resize: (c, r) => { if (!disposed) term.resize(...size(c, r)); },
    async lines() {
      if (disposed) return [];
      await new Promise(resolve => term.write(new Uint8Array(0), resolve)); // 等前面写进去的都画完
      const b = term.buffer.active;
      return Array.from({ length: term.rows }, (_, i) => b.getLine(b.baseY + i)?.translateToString(true) || '');
    },
    // 输入框第一个字的颜色，和光标是不是停在它上面：灰色占位、推荐输入与用户打的字靠这两样分开。at 是输入框所在行。
    ink(at) {
      if (disposed) return null;
      const b = term.buffer.active, line = b.getLine(b.baseY + at), start = String(line?.translateToString(true) || '').indexOf('>') + 2;
      const cell = start > 1 ? line.getCell(start) : null;
      if (!cell || !cell.getChars().trim()) return null; // 空格没有颜色可言，不能当成占位的颜色
      return { styled: !!(cell.isDim() || cell.isItalic() || cell.getFgColorMode()), style: [cell.isDim() ? 1 : 0, cell.isItalic() ? 1 : 0, cell.getFgColorMode(), cell.getFgColor()].join('|'), dim: !!cell.isDim(), atStart: b.cursorY === at && b.cursorX === start };
    },
    dispose: () => { disposed = true; term.dispose(); },
  };
}

module.exports = { renderScreenLines, createLiveScreen, TAIL_BYTES };
