'use strict';

// One framebuffer per real PTY, never a replay of the session's history ring.
// Call trackPty immediately after spawn, before its first data event. All three
// channel families can then use readSession without retaining an old process's
// startup/lock prompt. xterm owns streaming ANSI/UTF-8, wrapping and alt-screen.
const screens = new WeakMap();
const DEFAULT_TAIL_LINES = 12;

function size(value, fallback) {
  return Number.isFinite(Number(value)) && Number(value) > 0 ? Math.floor(Number(value)) : fallback;
}

function tailLines(text, count = DEFAULT_TAIL_LINES) {
  const lines = String(text || '').replace(/\r/g, '').replace(/\s+$/, '').split('\n');
  return lines.slice(-size(count, DEFAULT_TAIL_LINES)).join('\n');
}

class ChannelScreen {
  constructor({ cols = 120, rows = 30 } = {}) {
    const { Terminal } = require('@xterm/headless');
    this.terminal = new Terminal({ cols: size(cols, 120), rows: size(rows, 30), scrollback: 0, allowProposedApi: true });
    this.retries = new Map();
    this.pending = Promise.resolve();
    this.waiting = new Set(); // 还没写完的回调：dispose 时一并结算，flush() 不会挂死
    this.disposed = false;
  }

  write(data) {
    if (this.disposed || !data) return;
    this.pending = new Promise(resolve => {
      const done = () => { this.waiting.delete(done); resolve(); };
      this.waiting.add(done);
      this.terminal.write(data, done);
    });
  }

  resize(cols, rows) {
    if (this.disposed) return;
    cols = size(cols, this.terminal.cols); rows = size(rows, this.terminal.rows);
    if (cols !== this.terminal.cols || rows !== this.terminal.rows) this.terminal.resize(cols, rows);
  }

  text({ lastLines = null } = {}) {
    if (this.disposed) return '';
    const buffer = this.terminal.buffer.active;
    const lines = [];
    // baseY is the live viewport. A user's scroll position is not readiness.
    for (let row = buffer.baseY; row < buffer.baseY + this.terminal.rows; row++) {
      lines.push(buffer.getLine(row)?.translateToString(true) || '');
    }
    const text = lines.join('\n').trimEnd();
    return lastLines == null ? text : tailLines(text, lastLines);
  }

  consumeRetry(key, maxRetries = 3) {
    if (this.disposed) return false;
    key = String(key);
    const count = this.retries.get(key) || 0;
    if (count >= maxRetries) return false;
    this.retries.set(key, count + 1);
    return true;
  }

  retryCount(key = 'r') { return this.retries.get(String(key)) || 0; }
  async flush() { await this.pending; }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.dataSubscription?.dispose(); this.exitSubscription?.dispose();
    this.terminal.dispose();
    for (const done of [...this.waiting]) done();
  }
}

function trackPty(handle, options = {}) {
  if (!handle || typeof handle !== 'object') return null;
  let screen = screens.get(handle);
  if (screen) return screen;
  screen = new ChannelScreen({ cols: handle.cols || options.cols, rows: handle.rows || options.rows });
  screens.set(handle, screen);
  screen.dataSubscription = handle.onData?.(data => {
    screen.resize(handle.cols, handle.rows);
    screen.write(data);
  });
  screen.exitSubscription = handle.onExit?.(() => screen.dispose());
  return screen;
}

function readPty(handle, options = {}) {
  const screen = screens.get(handle);
  if (!screen) return ''; // Never treat a historical ring tail as a current screen.
  screen.resize(handle.cols, handle.rows);
  return screen.text(options);
}

function readSession(session, { lastLines = DEFAULT_TAIL_LINES } = {}) {
  const handle = session?.attachedPty || session?.pty;
  return handle ? readPty(handle, { lastLines }) : '';
}

function consumeRetry(handle, key, maxRetries = 3) {
  return screens.get(handle)?.consumeRetry(key, maxRetries) || false;
}
function retryCount(handle, key = 'r') { return screens.get(handle)?.retryCount(key) || 0; }
function hasPty(handle) { return screens.has(handle); }
function disposePty(handle) { screens.get(handle)?.dispose(); }
async function flush(handle) { await screens.get(handle)?.flush(); }
// 光标位置（1 起算），给交接中无人应答的 ESC[6n 代答用；没有这块屏返回 null。
function cursorOf(handle) {
  const t = screens.get(handle)?.terminal;
  if (!t) return null;
  const b = t.buffer.active;
  return { row: b.cursorY + 1, col: b.cursorX + 1 };
}

module.exports = { ChannelScreen, trackPty, readPty, readSession, tailLines, consumeRetry, retryCount, hasPty, disposePty, flush, cursorOf };
