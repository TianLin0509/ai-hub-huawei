'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AcpSession, readStoredAcpSubmission } = require('../core/acp-session');
const { KEEP, SLACK } = require('../core/native-history-cap');
class Client extends EventEmitter {
  async start() { return { agentCapabilities: { loadSession: true } }; }
  async request(method, { sessionId }) {
    if (method === 'session/new' || method === 'session/load') return { sessionId: sessionId || 'native' };
    assert.equal(method, 'session/prompt');
    this.prompts = (this.prompts || 0) + 1;
    for (const update of [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } },
      { sessionUpdate: 'usage_update', used: 44, size: 100 },
    ]) this.emit('notification', { method:'session/update', params:{ sessionId, update } });
    return { stopReason:'end_turn' };
  }
  close() {}
  fail(e) { throw e; }
}
function turn(i) {
  return { id:'t' + i, status:'completed', answerText:'answer ' + i, items:[
    { id:'u' + i, type:'userMessage', clientId:'old-' + i, content:[{ type:'text', text:'hello' }] },
    { id:'x' + i, type:'acpTool', result:'tool ' + i },
    { id:'a' + i, type:'agentMessage', text:'answer ' + i },
  ] };
}
function options(t, kind = 'opencode') {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-acp-window-'));
  t.after(() => {
    for (const name of fs.readdirSync(storeDir)) fs.unlinkSync(path.join(storeDir, name));
    fs.rmdirSync(storeDir);
  });
  return { id:'hub-id', kind, cwd:os.tmpdir(), storeDir, profileId:kind, clientFactory:() => new Client() };
}
test('ACP resume hydrates the same window, keeps an unfinished old turn, and can read older tools and submissions', async t => {
  const cfg = options(t);
  const n = KEEP + SLACK + 7;
  const turns = Array.from({ length:n }, (_, i) => turn(i));
  turns[1].status = 'inProgress';
  const seed = new AcpSession({ ...cfg, forkHistory:turns });
  await seed.start();
  seed.kill();
  const s = new AcpSession(cfg);
  try {
    await s.start();
    assert.equal(s.threadId, 'native');
    assert.equal(s.trimmedTurns, n - KEEP);
    assert.equal(s.history.size, KEEP);
    assert.ok(s.history.has('t1'));
    assert.notEqual(s.runtime.submission.status, 'unknown', '更晚的消息已完成，旧的未完成记录不能变成当前故障');
    assert.equal(s.runtime.submission.priorUnknown[0].status, 'unknown');
    assert.equal(s.runtime.submission.priorUnknown[0].id, 'old-1');
    await assert.rejects(s.send('hello', { clientSubmissionId: 'old-1' }), /不会自动重发/);
    assert.equal(s.historyStore().turns.size, n);
    assert.equal(s.historyStore().items.size, KEEP * 3);
    assert.equal(s.readToolResult({ threadId:'native', turnId:'t0', itemId:'x0' }), 'tool 0');
    assert.deepEqual(s.fullHistory().map(item => item.id), turns.map(item => item.id));
    const old = await readStoredAcpSubmission(cfg, 'old-0');
    assert.equal(old.turnId, 't0');
    assert.equal(old.outcome.answerText, 'answer 0');
  } finally { s.kill(); }
});
test('会话警告：旧存档只有历史时，末尾真中断要保留警告与防重', async t => {
  const cfg = options(t);
  const seed = new AcpSession({ ...cfg, forkHistory: [turn(0), { ...turn(1), status: 'inProgress' }] });
  await seed.start();
  seed.kill();
  const session = new AcpSession(cfg);
  try {
    await session.start();
    assert.equal(session.runtime.submission.status, 'unknown');
    assert.equal(session.runtime.submission.id, 'old-1');
    await assert.rejects(session.send('hello', { clientSubmissionId: 'old-1' }), /不会自动重发/);
  } finally { session.kill(); }
});
for (const kind of ['opencode', 'pi', 'qwen', 'kimi', 'hermes']) {
  test(kind + ' keeps durable send, acknowledgement, usage, completion and replay with a single changed turn', async t => {
    const cfg = options(t, kind);
    const s = new AcpSession({ ...cfg, forkHistory:[turn(0), turn(1)] });
    let receipt;
    try {
      await s.start();
      const store = s.historyStore(), sync = store.sync.bind(store), sizes = [];
      store.sync = snapshot => { sizes.push(snapshot.turns.length); sync(snapshot); };
      receipt = await s.send('one', { clientSubmissionId:'first-id' });
      await s.idle(1000);
      // 上下文用量随流式批次写入，不再单独同步一次；落没落盘看下面重开后的 contextUsage。
      assert.deepEqual([...sizes], [0, 1, 1, 1, 0]);
      assert.equal(s.client.prompts, 1);
    } finally { s.kill(); }
    const again = new AcpSession(cfg);
    try {
      await again.start();
      assert.equal(again.history.size, 3);
      assert.deepEqual(again.history.get('t0'), turn(0));
      const last = again.history.get(receipt.turnId);
      assert.equal(last.status, 'completed');
      assert.equal(last.answerText, 'answer');
      assert.deepEqual(last.contextUsage, { used:44, size:100 });
      assert.equal(again.receipts.get('first-id').result.turnId, receipt.turnId);
      await again.send('one', { clientSubmissionId:'first-id' });
      assert.equal(again.client.prompts, undefined);
    } finally { again.kill(); }
  });
}
test('DSH keeps the native id, unfinished old turn and its submission across windowed restart', async t => {
  const { DshCardSession } = require('../core/dsh-card-session');
  const cfg = options(t, 'deepseek-acp');
  const turns = Array.from({ length: KEEP + SLACK + 5 }, (_, i) => turn(i));
  turns[1].status = 'inProgress';
  const seed = new AcpSession({ ...cfg, forkHistory:turns });
  await seed.start();
  seed.kill();
  const card = new DshCardSession({ ...cfg, host: { launch: {} }, managedByChannel:true });
  card.options.clientFactory = () => new Client();
  try {
    await card.start();
    assert.equal(card.threadId, 'native');
    assert.equal(card.history.size, KEEP);
    assert.equal(card.historyStore().items.size, KEEP * 3);
    assert.equal(card.history.get('t1').status, 'inProgress');
    card.abortInFlight();
    const outcome = await card.readOutcome('t1');
    assert.equal(outcome.status, 'interrupted');
    assert.equal(outcome.clientSubmissionId, 'old-1');
    assert.equal(card.readToolResult({threadId:'native', turnId:'t0', itemId:'x0'}), 'tool 0');
    assert.equal(card.fullHistory().length, turns.length);
  } finally { AcpSession.prototype.kill.call(card); }
});
