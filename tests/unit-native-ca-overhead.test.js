'use strict';
// CodeAgent 卡片客户端（core/codeagent-serve-client.js）长对话资源开销：已答完的轮次不再在内存里留正文副本。
// 不连真 serve、不用账号和模型：直接把按真机格式拼出的事件喂给 handleEvent。
// 量化对比：CA_OVERHEAD_BENCH=1 node --expose-gc tests/unit-native-ca-overhead.test.js
const assert = require('node:assert/strict');
const os = require('node:os');
const test = require('node:test');
const { CodeAgentServeClient } = require('../core/codeagent-serve-client');

const SID = 'ses_overhead_main';
const tick = () => new Promise(resolve => setImmediate(resolve));

function makeClient(options = {}) {
  const client = new CodeAgentServeClient({ host: { port: 1, token: 't' }, cwd: os.tmpdir(), liteParity: { subtasks: true, toolDisplay: true }, ...options });
  client.sessionId = SID;
  client._subscribe = async () => {};
  client.call = async () => ({ status: 200, json: {}, text: '' });
  const updates = [];
  client.on('notification', n => updates.push(n.params.update));
  client.on('error', () => {});
  return { client, updates };
}
const ev = (client, type, properties) => client.handleEvent({ type, properties: { sessionID: SID, ...properties } }, client.round);
async function startTurn(client, text) {
  const done = client._prompt({ sessionId: SID, prompt: [{ type: 'text', text }] });
  await tick();
  return done;
}
const textOf = (updates, kind) => updates.filter(u => u.sessionUpdate === kind).map(u => u.content.text).join('');

// 一轮同负载：用户消息、思考 + 正文按小段增量送达（每 50 段补一次全文快照）、3 个工具（进行中→完成，带 2 KB 输出）、空闲。
function playTurn(client, n, { deltas = 400, piece = 'x'.repeat(48) + '\n', tools = 3, beforeIdle } = {}) {
  const user = `msg_u${n}`, asst = `msg_a${n}`;
  ev(client, 'session.status', { status: { type: 'busy' } });
  ev(client, 'message.updated', { info: { id: user, role: 'user', sessionID: SID } });
  ev(client, 'message.updated', { info: { id: asst, role: 'assistant', parentID: user, sessionID: SID } });
  for (const [field, type, pid] of [['thinking', 'reasoning', `prt_${n}_0`], ['text', 'text', `prt_${n}_1`]]) {
    let full = '';
    for (let i = 0; i < deltas; i++) {
      const delta = `${n}:${i}:${piece}`;
      full += delta;
      ev(client, 'message.part.delta', { messageID: asst, partID: pid, field, delta });
      if (i % 50 === 49) ev(client, 'message.part.updated', { part: { id: pid, messageID: asst, sessionID: SID, type, text: full } });
    }
  }
  for (let t = 0; t < tools; t++) {
    const callID = `call_${n}_${t}`;
    const base = { id: `prt_${n}_t${t}`, messageID: asst, sessionID: SID, type: 'tool', tool: 'bash', callID };
    ev(client, 'message.part.updated', { part: { ...base, state: { status: 'running', input: { command: `echo ${t}` } } } });
    ev(client, 'message.part.updated', { part: { ...base, state: { status: 'completed', input: { command: `echo ${t}` }, output: 'o'.repeat(2048) } } });
  }
  beforeIdle?.();
  ev(client, 'session.idle', {});
}

test('多轮：收尾即释放本轮的正文副本，本轮正文、思考、工具卡照常', async () => {
  const { client, updates } = makeClient();
  for (let n = 0; n < 3; n++) {
    const done = startTurn(client, `问题 ${n}`);
    await tick();
    playTurn(client, n, { deltas: 120, beforeIdle() {
      assert.deepEqual([...client.parts.keys()].sort(), [`msg_a${n}:0:thinking`, `msg_a${n}:1:text`]);
    } });
    assert.equal((await done).stopReason, 'end_turn');
    assert.equal(client.parts.size, 0);
    assert.equal(client.deltaReady.size, 0);
    assert.equal(client.activeTools.size, 0);
  }
  const expect = n => Array.from({ length: 120 }, (_, i) => `${n}:${i}:${'x'.repeat(48)}\n`).join('');
  assert.equal(textOf(updates, 'agent_message_chunk'), expect(0) + expect(1) + expect(2), '每轮正文各出一次，不重不漏');
  assert.equal(textOf(updates, 'agent_thought_chunk'), expect(0) + expect(1) + expect(2));
  assert.equal(updates.filter(u => u.sessionUpdate === 'tool_call').length, 9);
  assert.equal(updates.filter(u => u.sessionUpdate === 'tool_call_update').length, 9);
});

test('多轮去重：serve 重推上一轮回答，不进本轮正文', async () => {
  const { client, updates } = makeClient();
  let done = startTurn(client, '第一问'); await tick();
  playTurn(client, 0, { deltas: 10, tools: 0 });
  await done;
  const before = textOf(updates, 'agent_message_chunk');
  done = startTurn(client, '第二问'); await tick();
  ev(client, 'session.status', { status: { type: 'busy' } });
  // 上一轮回答的全文快照、增量被重推：按已见过的消息丢弃。
  ev(client, 'message.part.updated', { part: { id: 'prt_0_1', messageID: 'msg_a0', sessionID: SID, type: 'text', text: 'OLD-REPLAY' } });
  ev(client, 'message.part.delta', { messageID: 'msg_a0', partID: 'prt_0_1', field: 'text', delta: 'OLD-DELTA' });
  ev(client, 'message.updated', { info: { id: 'msg_a1', role: 'assistant', parentID: 'msg_u1', sessionID: SID } });
  ev(client, 'message.part.delta', { messageID: 'msg_a1', partID: 'prt_1_1', field: 'text', delta: '新回答' });
  ev(client, 'session.idle', {});
  await done;
  assert.equal(textOf(updates, 'agent_message_chunk'), before + '新回答');
});

test('重连：断线后的增量等全文快照接上再续，不重复不丢', async () => {
  const { client, updates } = makeClient();
  const done = startTurn(client, '长任务'); await tick();
  ev(client, 'session.status', { status: { type: 'busy' } });
  ev(client, 'message.updated', { info: { id: 'msg_a', role: 'assistant', parentID: 'msg_u', sessionID: SID } });
  ev(client, 'message.part.delta', { messageID: 'msg_a', partID: 'prt_1', field: 'text', delta: 'AAA' });
  const fake = { destroy() {} };
  client.sse = fake;
  client.transportLost(fake, new Error('断开'));
  ev(client, 'message.part.delta', { messageID: 'msg_a', partID: 'prt_1', field: 'text', delta: 'CCC' }); // 没有位置，丢弃
  ev(client, 'message.part.updated', { part: { id: 'prt_1', messageID: 'msg_a', sessionID: SID, type: 'text', text: 'AAABBBCCC' } });
  ev(client, 'message.part.delta', { messageID: 'msg_a', partID: 'prt_1', field: 'text', delta: 'DDD' });
  ev(client, 'session.idle', {});
  await done;
  assert.equal(textOf(updates, 'agent_message_chunk'), 'AAABBBCCCDDD');
  clearTimeout(client.pending?.recoveryTimer);
});

test('按会话记录收尾：只用本轮的正文续接，上一轮释放后不会被拿来拼', async () => {
  const { client, updates } = makeClient();
  let done = startTurn(client, '一'); await tick();
  ev(client, 'session.status', { status: { type: 'busy' } });
  ev(client, 'message.part.delta', { messageID: 'msg_a0', partID: 'prt_0', field: 'text', delta: '同样开头' });
  ev(client, 'session.idle', {});
  await done;
  done = startTurn(client, '二'); await tick();
  ev(client, 'session.status', { status: { type: 'busy' } });
  ev(client, 'message.part.delta', { messageID: 'msg_a1', partID: 'prt_1', field: 'text', delta: '同样' });
  client.settleFromTranscript(client.pending, { status: 'completed', id: 'x', blocks: ['同样开头之后'], answerText: '同样开头之后', stopReason: 'end_turn' });
  const result = await done;
  assert.equal(result.answerText, '同样开头之后');
  assert.equal(textOf(updates, 'agent_message_chunk'), '同样开头' + '同样' + '开头之后');
});

test('失败兜底：本轮报错照常拒绝，下一轮正常且不带旧正文', async () => {
  const { client, updates } = makeClient();
  let done = startTurn(client, '会失败'); await tick();
  ev(client, 'session.status', { status: { type: 'busy' } });
  ev(client, 'message.part.delta', { messageID: 'msg_e', partID: 'prt_0', field: 'text', delta: '半截' });
  ev(client, 'session.error', { error: { name: 'APIError', message: '模型接口报错' } });
  ev(client, 'session.idle', {});
  await assert.rejects(done, /模型接口报错/);
  done = startTurn(client, '再来'); await tick();
  assert.equal(client.parts.size, 0);
  playTurn(client, 7, { deltas: 3, tools: 1 });
  assert.equal((await done).stopReason, 'end_turn');
  assert.ok(textOf(updates, 'agent_message_chunk').startsWith('半截7:0:'));
});

test('子任务：子会话事件仍归到父卡片进度，不进正文', async () => {
  const { client, updates } = makeClient();
  const subtasks = [];
  client.on('subtasks', list => subtasks.push(list));
  const done = startTurn(client, '派子任务'); await tick();
  ev(client, 'session.status', { status: { type: 'busy' } });
  ev(client, 'message.part.updated', { part: { id: 'prt_t', messageID: 'msg_a', sessionID: SID, type: 'tool', tool: 'task', callID: 'call_t',
    state: { status: 'running', input: { description: '查资料' }, metadata: { sessionId: 'ses_child' } } } });
  client.handleEvent({ type: 'message.part.delta', properties: { sessionID: 'ses_child', messageID: 'msg_c', partID: 'p', field: 'text', delta: '子正文' } }, client.round);
  ev(client, 'session.idle', {});
  await done;
  assert.ok(!textOf(updates, 'agent_message_chunk').includes('子正文'));
  assert.equal(subtasks.at(-1)[0].id, 'ses_child');
  assert.equal(subtasks.at(-1)[0].done, true);
});

if (process.env.CA_OVERHEAD_BENCH === '1') {
  test('量化：长对话同负载内存与耗时', async () => {
    const turns = Number(process.env.CA_OVERHEAD_TURNS || 300);
    const { client } = makeClient();
    client.removeAllListeners('notification');
    global.gc?.(); global.gc?.();
    const heap0 = process.memoryUsage().heapUsed;
    const t0 = process.hrtime.bigint();
    let settleNs = 0n;
    for (let n = 0; n < turns; n++) {
      const done = startTurn(client, `问题 ${n}`);
      await tick();
      playTurn(client, n);
      await done;
      // 每 50 轮测一次「按会话记录收尾」时遍历正文副本的开销（断线兜底路径）。
      if (n % 50 === 49) {
        const d = startTurn(client, `兜底 ${n}`); await tick();
        ev(client, 'session.status', { status: { type: 'busy' } });
        const s0 = process.hrtime.bigint();
        client.settleFromTranscript(client.pending, { status: 'completed', id: `t${n}`, blocks: ['终', '态'], answerText: '终态', stopReason: 'end_turn' });
        settleNs += process.hrtime.bigint() - s0;
        await d;
      }
    }
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    global.gc?.(); global.gc?.();
    const heap1 = process.memoryUsage().heapUsed;
    const retained = [...client.parts.values()].reduce((sum, text) => sum + text.length, 0);
    console.log(JSON.stringify({ turns, partsKeys: client.parts.size, partsChars: retained, deltaReady: client.deltaReady.size,
      heapGrowthMB: +((heap1 - heap0) / 1048576).toFixed(2), totalMs: +ms.toFixed(1), settleMs: +(Number(settleNs) / 1e6).toFixed(2) }));
  });
}
