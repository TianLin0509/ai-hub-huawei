'use strict';
// 群聊成员终端冷启动、发送前在等输入框（最长 60 秒）时用户点停止：真实 sendToPty 当场按「已停止、没发出」返回，
// 不空等满 60 秒把整轮和下一问一起卡住；停止后不再报「在等终端就绪」，终端后来就绪了也不往里贴已停止的问题。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const detector = require('../core/group-chat-cli-ready-detector');
const watcher = require('../core/group-chat-watcher');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function coldSession(sid) {
  let ready = false;
  const writes = [];
  const sm = Object.assign(new EventEmitter(), {
    getSession: () => ({ id: sid, kind: 'claude', status: 'running' }),
    getNativeSession: () => null, getNativeCodex: () => null, getNativeClaude: () => null,
    getGroupChatReady: () => ready, setGroupChatReady: v => { ready = !!v; },
    // 终端一直没画出输入框（冷启动中）。
    getSessionBuffer: () => '',
    getGroupChatLastActivity: () => Date.now(),
    writeToSession: (_sid, data) => { writes.push(String(data)); },
    write: (_sid, data) => { writes.push(String(data)); },
  });
  return { sm, writes };
}

async function sendAndStop(t, stopAfterMs) {
  const sid = `cold-${stopAfterMs}`;
  const s = coldSession(sid);
  watcher.init({ sessionManager: s.sm, cliReadyDetector: detector });
  t.after(() => detector.cleanup(sid));
  let stopped = false, waitingNotices = 0;
  setTimeout(() => { stopped = true; }, stopAfterMs);
  const startedAt = Date.now();
  const send = watcher.sendToPty(sid, '冷启动时被停止的问题', 'claude', {
    shouldSubmit: () => !stopped,
    onWaitingReady: () => { waitingNotices += 1; },
  });
  const outcome = await Promise.race([send, sleep(stopAfterMs + 3000).then(() => 'still-waiting')]);
  return { outcome, elapsed: Date.now() - startedAt, waitingNotices: () => waitingNotices, writes: s.writes, send };
}

test('P1-5 等终端就绪 0.3 秒时点停止：当场按「已停止、没发出」返回，之后不再报在等终端就绪', { timeout: 20000 }, async t => {
  const r = await sendAndStop(t, 300);
  assert.notEqual(r.outcome, 'still-waiting', '停止后还在空等终端就绪（原先要等满 60 秒）');
  assert.equal(r.outcome.ok, false);
  assert.equal(r.outcome.stopped, true);
  assert.equal(r.outcome.notSent, true);
  assert.ok(r.elapsed < 2000, `停止后 ${r.elapsed}ms 才返回`);
  await sleep(1200);
  assert.equal(r.waitingNotices(), 0, '1 秒防闪提示在停止后不再触发');
  assert.equal(r.writes.length, 0, '没往终端写任何东西');
});

test('P1-5 已显示「在等终端就绪」后点停止：同样当场返回、没往终端写', { timeout: 20000 }, async t => {
  const r = await sendAndStop(t, 1500);
  assert.notEqual(r.outcome, 'still-waiting', '停止后还在空等终端就绪（原先要等满 60 秒）');
  assert.equal(r.outcome.stopped, true);
  assert.equal(r.outcome.notSent, true);
  assert.equal(r.waitingNotices(), 1, '停止前已提示过一次在等终端就绪');
  assert.equal(r.writes.length, 0);
});
