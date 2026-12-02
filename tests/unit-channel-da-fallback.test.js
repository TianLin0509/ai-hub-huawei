'use strict';
// 交接中新开终端的 ConPTY DA1 查询（ESC[c）没人答 → 主进程代答；renderer 迟到的回答不重复写入。
const assert = require('assert');
const da = require('../core/channel/da-fallback');

function fakeTimers() {
  const timers = [];
  return { setTimer: (fn, ms) => { const t = { fn, ms, unref() {} }; timers.push(t); return t; }, fire: () => { while (timers.length) timers.shift().fn(); } };
}

// D1：实测形态——查询 1、renderer 不答 → 代答一次标准 DA1
{
  const writes = []; const pty = { write: d => writes.push(d) }; const t = fakeTimers();
  da.onPtyOutput(pty, '\x1b[1t\x1b[c\x1b[?1004h\x1b[?9001h', { setTimer: t.setTimer });
  assert.deepStrictEqual(writes, [], '先等 renderer');
  t.fire();
  assert.deepStrictEqual(writes, ['\x1b[?1;2c']);
  assert.strictEqual(da.acceptReply(pty, '\x1b[?1;2c'), false, '代答后 renderer 迟到的回答丢掉');
  assert.strictEqual(da.acceptReply(pty, '\x1b[?1;2c'), true, '多出来的才放（没有可抵消的代答）');
  console.log('PASS D1 unanswered DA1 answered once by main');
}
// D2：renderer 及时回答 → 主进程不代答，回答照放
{
  const writes = []; const pty = { write: d => writes.push(d) }; const t = fakeTimers();
  da.onPtyOutput(pty, '\x1b[c', { setTimer: t.setTimer });
  assert.strictEqual(da.acceptReply(pty, '\x1b[?1;2c'), true);
  t.fire();
  assert.deepStrictEqual(writes, [], '已有回答不再代答');
  console.log('PASS D2 timely renderer reply wins');
}
// D3：别的协议应答 / 普通按键不受影响；没有 DA1 查询的输出不建状态
{
  const pty = { write() {} };
  da.onPtyOutput(pty, 'PS D:\\work> \x1b[6n');
  assert.strictEqual(pty.hubDa.pend6n, 1, '只记光标查询，不起 DA1 代答'); assert.strictEqual(pty.hubDa.pending, 0);
  assert.strictEqual(da.acceptReply(pty, '\x1b[12;5R'), true);
  const p2 = { write() {} }; const t = fakeTimers();
  da.onPtyOutput(p2, '\x1b[c', { setTimer: t.setTimer }); t.fire();
  assert.strictEqual(da.acceptReply(p2, '\x1b[12;5R'), true, 'DSR 不当 DA1 抵消');
  assert.strictEqual(da.acceptReply(p2, 'abc'), true);
  console.log('PASS D3 other replies untouched');
}
// D5：代答后 renderer 迟到的 DA1 与 DSR / 焦点拼在同一块——只剔 DA1，其余照写
{
  const pty = { write() {} }; const t = fakeTimers();
  da.onPtyOutput(pty, '\x1b[c\x1b[6n', { setTimer: t.setTimer }); t.fire();
  const f = da.filterReply(pty, '\x1b[?1;2c\x1b[3;1R\x1b[I');
  assert.strictEqual(f.data, '\x1b[3;1R\x1b[I', '只剔已代答的 DA1');
  assert.strictEqual(f.unmatched, true, '焦点进出不是查询的回答：整块不旁路闸门');
  const pty2 = { write() {} }; const t2 = fakeTimers();
  da.onPtyOutput(pty2, '\x1b[c\x1b[6n', { setTimer: t2.setTimer, cursor: async () => null }); t2.fire();
  const f2 = da.filterReply(pty2, '\x1b[?1;2c\x1b[3;1R');
  assert.strictEqual(f2.data, '\x1b[3;1R'); assert.strictEqual(f2.unmatched, false, '有对应 ESC[6n 的光标回答是协议应答');
  // DA2 / OSC 颜色也要对上查询
  const p3 = { write() {} };
  da.onPtyOutput(p3, '\x1b[>c\x1b]10;?\x1b\\', { setTimer: () => null });
  assert.strictEqual(da.filterReply(p3, '\x1b[>0;10;1c').unmatched, false);
  assert.strictEqual(da.filterReply(p3, '\x1b]10;rgb:0000/0000/0000\x1b\\').unmatched, false);
  assert.strictEqual(da.filterReply(p3, '\x1b]11;rgb:ffff/ffff/ffff\x1b\\').unmatched, true, '没问过 11 号颜色');
  console.log('PASS D5 mixed late reply: only DA1 stripped; replies must match queries');
}
// D6（P2-1）：没有 ESC[6n 查询时的「光标位置回答」与 Ctrl/Shift+F3 同形——标 strayCpr
{
  const pty = { write() {} };
  da.onPtyOutput(pty, '\x1b[6n');
  assert.strictEqual(da.filterReply(pty, '\x1b[5;9R').strayCpr, false, '第一份对上查询');
  assert.strictEqual(da.filterReply(pty, '\x1b[1;5R').strayCpr, true, '多出来的当按键');
  assert.strictEqual(da.filterReply({ write() {} }, '\x1b[1;2R').strayCpr, true, '从没问过光标');
  console.log('PASS D6 cursor reply only inside a DSR window');
}
// D8：查询被拆在两块输出里也认得出，且同一个查询不重复计
{
  const pty = { write() {} };
  da.onPtyOutput(pty, 'banner\x1b', { setTimer: () => null });
  da.onPtyOutput(pty, '[cPS> \x1b[6', { setTimer: () => null });
  da.onPtyOutput(pty, 'n', { setTimer: () => null });
  da.onPtyOutput(pty, 'more text', { setTimer: () => null });
  assert.strictEqual(pty.hubDa.pending, 1, 'ESC | [c 拆开的 DA1 认出一次');
  assert.strictEqual(pty.hubDa.pend6n, 1, 'ESC[6 | n 拆开的 DSR 认出一次');
  console.log('PASS D8 queries split across chunks');
}
// D7（实测：DA1 代答后仍卡，计数 n6=1、r=0）：PSReadLine 的光标位置查询也代答，位置取主进程这块屏的光标
(async () => {
  const writes = []; const pty = { write: d => writes.push(d) }; const t = fakeTimers();
  da.onPtyOutput(pty, 'PS D:\\w> \x1b[6n', { setTimer: t.setTimer, cursor: async () => ({ row: 3, col: 12 }) });
  t.fire(); await new Promise(r => setImmediate(r));
  assert.deepStrictEqual(writes, ['\x1b[3;12R']);
  assert.strictEqual(da.filterReply(pty, '\x1b[3;12R').data, '', 'renderer 迟到的光标回答剔掉');
  assert.strictEqual(da.filterReply(pty, '\x1b[1;5R').strayCpr, true, '再来的是 Ctrl+F3');
  // 读不到屏（没有这块屏）就不乱答
  const w2 = []; const p2 = { write: d => w2.push(d) }; const t2 = fakeTimers();
  da.onPtyOutput(p2, '\x1b[6n', { setTimer: t2.setTimer, cursor: async () => null }); t2.fire(); await new Promise(r => setImmediate(r));
  assert.deepStrictEqual(w2, []);
  console.log('PASS D7 unanswered DSR answered from the main-process screen cursor');
  console.log('ALL PASS unit-channel-da-fallback');
})().catch(e => { console.error(e); process.exit(1); });
