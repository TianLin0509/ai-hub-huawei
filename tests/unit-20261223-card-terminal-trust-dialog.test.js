'use strict';
// 卡片会话「后台」终端打字没反应（2026-12-23 绿区真机 12 轮里 1 轮）：TUI 向 serve 取风险信息失败后弹出目录信任框，
// 只认方向键和回车，打的字全被吞。用第 12 轮真实最后一屏（路径打码）核对代点规则；旧代码没有 watchCardTrustDialog，这些用例直接失败。
const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { watchCardTrustDialog, detectCardTrustMenu } = require('../core/claude-trust-dialog');
const { hasPtyTakeoverInput } = require('../core/pty-user-input');

const GREEN_SCREEN = [
  '   Accessing workspace:                                                             ✕',
  '     ~\\AppData\\Local\\Temp\\termdeaf-xxxx\\work\\r12',
  '     Quick safety check: Is this a project you created or one you trust? If not,',
  "     review what's in this folder first.",
  '     CodeAgent will load .cac contents (skill, mcp, hook, command, etc.) and be able',
  '     to read, edit, and execute files here.',
  '     ⚠ This folder runs commands to mint HTTP headers (headersHelper), declared in .',
  '     mcp.json.',
  '     These will apply without asking. Only proceed if you trust this configuration.',
  '     Failed to load risks: HTTP 502: serve 连接失败：read ECONNRESET',
  '     > Yes, I trust this folder',
  '       No, exit',
  '    ──────────────────────────────────────────────────────────────────────────────────',
  '    Select option ↑ ↓ | Scroll risks Ctrl+↑ ↓ | Confirm Enter | No, exit Esc',
];
const IDLE = [' │ > Anything I can assist you with? │', ' ? for shortcuts'];
const wait = ms => new Promise(r => setTimeout(r, ms));

// screens：依次返回的屏幕；按过键后切到 afterPress
function harness({ screens, afterPress = IDLE, canPress = () => true }) {
  const pty = new EventEmitter();
  pty.written = [];
  pty.onData = fn => { pty.on('data', fn); return { dispose: () => pty.off('data', fn) }; };
  pty.write = d => pty.written.push(d);
  const events = [];
  let i = 0;
  const screen = { write() {}, dispose() {}, lines: async () => (pty.written.includes('\r') ? afterPress : screens[Math.min(i++, screens.length - 1)]) };
  const stop = watchCardTrustDialog(pty, { createScreen: () => screen, canPress: () => canPress(), settleMs: 5, pollMs: 2, verifyMs: 5,
    onAttempted: () => events.push('attempted'), onAccepted: () => events.push('accepted'), onNeedsUser: r => events.push('needs-user:' + r), onResolved: () => events.push('resolved') });
  return { pty, events, stop };
}

test('第 12 轮真实信任框（光标已在「信任」）：只按一次回车，复查框已消失', async () => {
  const h = harness({ screens: [GREEN_SCREEN] });
  h.pty.emit('data', 'x'); await wait(120);
  assert.deepEqual(h.pty.written, ['\r']);
  assert.deepEqual(h.events, ['attempted', 'accepted']);
  h.pty.emit('data', 'x'); await wait(40);
  assert.deepEqual(h.pty.written, ['\r'], '每个终端只尝试一次');
});

test('光标在「No, exit」：先上移再回车，绝不直接回车', async () => {
  const lines = GREEN_SCREEN.map(l => l.replace('> Yes, I trust this folder', '  Yes, I trust this folder').replace('       No, exit', '     > No, exit'));
  assert.deepEqual(detectCardTrustMenu(lines).keys, ['\x1b[A', '\r']);
  const h = harness({ screens: [lines] });
  h.pty.emit('data', 'x'); await wait(250);
  assert.deepEqual(h.pty.written, ['\x1b[A', '\r']);
});

test('反例：终端没带 --skip-safe-check（canPress 拒绝）一个键都不按，提示一次；用户自己处理掉后撤提示', async () => {
  let screen = GREEN_SCREEN;
  const pty = new EventEmitter(); pty.written = []; pty.onData = fn => { pty.on('data', fn); return { dispose: () => pty.off('data', fn) }; }; pty.write = d => pty.written.push(d);
  const events = [];
  watchCardTrustDialog(pty, { createScreen: () => ({ write() {}, dispose() {}, lines: async () => screen }), canPress: () => 'no-skip-safe-check', settleMs: 5, pollMs: 2,
    onNeedsUser: r => events.push('needs-user:' + r), onResolved: () => events.push('resolved') });
  pty.emit('data', 'x'); await wait(60);
  assert.deepEqual(pty.written, []);
  assert.deepEqual(events, ['needs-user:no-skip-safe-check']);
  screen = IDLE; pty.emit('data', 'x'); await wait(40);
  assert.deepEqual(events, ['needs-user:no-skip-safe-check', 'resolved']);
});

test('审查 P1-1 反例：别的选择框、模型回答里引用信任框、残留旧框下方已有输入框，都不按', async () => {
  const bypass = ['WARNING: CodeAgent running in Bypass Permissions mode', '❯ 1. No, exit', '  2. Yes, I accept', 'Enter to confirm · Esc to cancel'];
  const picker = ['Select model', '> GLM-5.2-WX-Auto', '  deepseek-v4.1-flash-1017', 'Select option ↑ ↓ | Confirm Enter | Cancel Esc'];
  const quoted = [...GREEN_SCREEN.map(l => l.replace('> Yes', '  Yes')), '', ' │ > 帮我看看上面这个框 │'];
  const quotedCursor = [...GREEN_SCREEN, '', ' │ > 帮我看看上面这个框 │'];
  const askOnly = ['  > Do you trust this folder?', ' │ > 草稿 │'];
  const pickerUnderTrust = [...GREEN_SCREEN.slice(0, 10), '  Yes, I trust this folder', '  No, exit', 'Select model', '> GLM-5.2-WX-Auto', '  deepseek-v4.1-flash-1017'];
  for (const screen of [bypass, picker, quotedCursor, askOnly, pickerUnderTrust, IDLE]) {
    assert.equal(detectCardTrustMenu(screen), null, screen.join(' / ').slice(0, 80));
    const h = harness({ screens: [screen] });
    h.pty.emit('data', 'x'); await wait(40);
    assert.deepEqual(h.pty.written, [], screen.join(' / ').slice(0, 80));
    h.stop();
  }
  // 引用了信任框且没有光标：最多提示一句，绝不按键
  const q = harness({ screens: [quoted] }); q.pty.emit('data', 'x'); await wait(40);
  assert.deepEqual(q.pty.written, []); q.stop();
});

test('审查 P1-2：每次写键前重查；上移后用户接管，排队的回车不再发', async () => {
  const lines = GREEN_SCREEN.map(l => l.replace('> Yes, I trust this folder', '  Yes, I trust this folder').replace('       No, exit', '     > No, exit'));
  let allowed = true;
  const h = harness({ screens: [lines], canPress: () => (allowed ? true : 'user-typed') });
  h.pty.on('write-hook', () => {});
  const realWrite = h.pty.write; h.pty.write = d => { realWrite(d); if (d === '\x1b[A') allowed = false; };
  h.pty.emit('data', 'x'); await wait(250);
  assert.deepEqual(h.pty.written, ['\x1b[A']);
  assert.deepEqual(h.events, ['needs-user:user-typed']);
});

test('认不准光标行：不按键，提示；点了框还在：提示，不再补按', async () => {
  const noCursor = GREEN_SCREEN.map(l => l.replace('> Yes', '  Yes'));
  const a = harness({ screens: [noCursor] });
  a.pty.emit('data', 'x'); await wait(60);
  assert.deepEqual(a.pty.written, []);
  assert.deepEqual(a.events, ['needs-user:unlocated']);
  const b = harness({ screens: [GREEN_SCREEN], afterPress: GREEN_SCREEN });
  b.pty.emit('data', 'x'); await wait(250);
  assert.deepEqual(b.pty.written, ['\r']);
  assert.deepEqual(b.events, ['attempted', 'needs-user:still-shown']);
});

test('用户接管判定沿用 pty-user-input：终端自动应答、鼠标移动不算；按键、鼠标点按算；Shift+F3 不被当成光标位置应答', () => {
  for (const reply of ['\x1b[?1;2c', '\x1b[>0;10;1c', '\x1b[12;40R', '\x1b[I', '\x1b[O', '\x1b]11;rgb:0000/0000/0000\x07', '\x1b[?2026;2$y', '\x1b[<35;10;5M']) assert.equal(hasPtyTakeoverInput(reply), false, JSON.stringify(reply));
  for (const key of ['\x1b[A', '\r', 'a', '第1轮', '\x7f', '\x1b[1;2R', '\x1b[<0;10;5M']) assert.equal(hasPtyTakeoverInput(key), true, JSON.stringify(key));
});

test('第二轮审查：历史引用下方已有输入框、或下方开着别的菜单——不按也不提示「选 Yes」', async () => {
  const quotedWithInput = [...GREEN_SCREEN, '', ' │ > 帮我看看上面这个框 │'];
  const quotedWithPicker = [...GREEN_SCREEN.map(l => l.replace('> Yes', '  Yes')), 'Select model', '> GLM-5.2-WX-Auto'];
  for (const screen of [quotedWithInput, quotedWithPicker]) {
    const h = harness({ screens: [screen] });
    h.pty.emit('data', 'x'); await wait(60);
    assert.deepEqual(h.pty.written, []);
    assert.deepEqual(h.events, [], '不提示');
    h.stop();
  }
});

test('第二轮审查：提示过后过了 90 秒监听期，用户再自己处理掉，提示照样撤掉', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] }); // 假时钟：机器忙时真等 80 毫秒不够它走完，会偶发失败
  const pass = async ms => { for (let i = 0; i < ms; i += 1) { t.mock.timers.tick(1); await new Promise(r => setImmediate(r)); } };
  let screen = GREEN_SCREEN;
  const pty = new EventEmitter(); pty.onData = fn => { pty.on('data', fn); return { dispose: () => pty.off('data', fn) }; }; pty.write = () => {};
  const events = [];
  watchCardTrustDialog(pty, { createScreen: () => ({ write() {}, dispose() {}, lines: async () => screen }), canPress: () => 'user-typed', settleMs: 5, pollMs: 2, timeoutMs: 30,
    onNeedsUser: r => events.push('needs-user:' + r), onResolved: () => events.push('resolved') });
  pty.emit('data', 'x'); await pass(80);
  assert.deepEqual(events, ['needs-user:user-typed']);
  screen = IDLE; pty.emit('data', 'x'); await pass(40);
  assert.deepEqual(events, ['needs-user:user-typed', 'resolved']);
});
