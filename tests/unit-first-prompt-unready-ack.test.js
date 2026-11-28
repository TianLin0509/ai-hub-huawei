'use strict';
// 2026-11-29 黄区 A/B（151 原包，原生 PTY，10 次里 1 次、冒烟 1 次里 1 次）：新 Hub 的第一个会话新建后立刻发首句，
// Hub 等 20 秒没认出 CLI 就绪就「照发」；CLI 还在启动，粘贴被吞，输入框空着、画面在动，被当成已送达，
// 首句没进 CodeAgent 的记录，240 秒没回答。修法：照发的首句只认 CLI 亲口回报的开工；没回报就按「没发出」退回。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const IDLE = '\x1b[2J\x1b[H │ > Anything I can assist you with? │\r\n │ Bypass (Cycle shift+tab) | GLM │\r\n';

function harness({ ackOn = null, spinner = false } = {}) {
  const writes = [];
  let activity = 0, entered = false, frame = 0;
  // spinner：按过回车后画面出现会动的「Running…」（CLI 启动时的连接动画也长这样），输入框是空的——以前会被当成已送达的间接证据。
  const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧';
  const buffer = () => IDLE + (spinner && entered ? `\r\n ${SPIN[frame++ % SPIN.length]} Running… (esc to interrupt)\r\n` + IDLE : '');
  const entry = { pty: {}, info: { id: 's1', kind: 'codeagent', agentRuntime: 'pty', status: 'idle', createdAt: Date.now() } };
  const sessionManager = Object.assign(new EventEmitter(), {
    sessions: new Map([['s1', entry]]),
    getSession: () => ({ ...entry.info }),
    getSessionBuffer: () => buffer(),
    getSessionBufferSnapshot: async () => ({ text: buffer(), cols: 120, rows: 30, seq: 0, operations: [] }),
    getGroupChatReady: () => false, setGroupChatReady() {},
    getGroupChatLastActivity: () => activity,
    writeToSession: (_id, data) => {
      writes.push(data); activity += 1; if (data === '\r') entered = true;
      if (ackOn && data === '\r') setTimeout(() => sessionManager.emit('agent-turn-started', { sessionId: 's1', signalSource: 'hook', observedAt: Date.now() }), ackOn);
    },
  });
  sessionManager.write = sessionManager.writeToSession;
  const watcher = require('../core/group-chat-watcher');
  watcher.init({ sessionManager, transcriptTap: null, firstPromptReadyMs: 30, agentTurnStartAckMs: 40, agentTurnStartRecoveryMs: 40,
    cliReadyDetector: { isReady: () => false, isChoiceDialogVisible: () => false } });
  return { watcher, writes };
}

// 复核 P1：正文已写入、回车已按过，只是 hook 没回报——不能断言「没发出」（会摘掉回执，迟到的 hook 再也纠正不了，用户再发就成两条）。
// 报「结果待确认」（stuck）：不是 notSent，回执保留，由「可能没提交」提示让用户先核对终端。
test('first prompt sent before ready and not acknowledged → unconfirmed (stuck), not silently delivered and not declared unsent', { timeout: 30000 }, async () => {
  const { watcher, writes } = harness();
  const result = await watcher.sendToPty('s1', '请只回复 好的', 'codeagent', { requireReady: false }).catch(error => ({ thrown: error }));
  assert.equal(result.thrown, undefined, String(result.thrown));
  assert.equal(result.sendStatus, 'stuck', JSON.stringify(result));
  assert.notEqual(result.notSent, true, 'the text was written and Enter pressed: never claim it was not sent');
  assert.ok(writes.includes('\r'));
});

test('the receipt of an unconfirmed first prompt stays open, so a late hook still confirms it', () => {
  const { PromptSubmissionReceipts } = require('../core/prompt-submission-receipts');
  const receipts = new PromptSubmissionReceipts(() => {});
  const text = '请只回复 好的';
  const receipt = receipts.begin('s1', 'c1', text, 1000);
  receipts.finish(receipt, { ok: true, sendStatus: 'stuck' });
  assert.equal(receipt.status, 'unconfirmed');
  assert.ok((receipts.unresolved.get('s1') || []).includes(receipt), 'still waiting for a late confirmation');
  assert.equal(receipts.observe({ sessionId: 's1', signalSource: 'claude-user-prompt-submit', text, submittedAt: 5000 }), true);
  assert.equal(receipt.status, 'confirmed', 'the late hook confirms the same message instead of leaving the user to send it twice');
});

test('first prompt sent before ready but the CLI then reports the turn start → delivered normally', { timeout: 30000 }, async () => {
  const { watcher } = harness({ ackOn: 10 });
  const result = await watcher.sendToPty('s1', '请只回复 好的', 'codeagent', { requireReady: false });
  assert.equal(result.notSent, undefined);
  assert.notEqual(result.error, 'first-prompt-not-received');
  assert.equal(result.ok !== false, true, JSON.stringify(result));
});

test('a moving "Running…" screen after an unready first prompt is not taken as delivery', { timeout: 30000 }, async () => {
  const { watcher } = harness({ spinner: true });
  const result = await watcher.sendToPty('s1', '请只回复 好的', 'codeagent', { requireReady: false });
  assert.equal(result.sendStatus, 'stuck', JSON.stringify(result));
  assert.notEqual(result.notSent, true);
});
