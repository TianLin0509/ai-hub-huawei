'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRounds } = require('../renderer/teammates-rounds');
const { createNotebook } = require('../renderer/teammates-weekly');
const week = '2026-12-07';

function memoryStore() {
  const data = new Map();
  return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
}
const targets = Array.from({ length: 7 }, (_, n) => ({ mateId: 'm' + n, avatarId: 'a' + n }));
const receipt = (mateId, state = 'queued') => ({ mateId, ok: true, state, mid: 'q-' + mateId, conv: 'c-' + mateId });

test('勾选七人时分成 5 和 2，去重、顺序等待、逐人匹配与进度均正确', async () => {
  const batches = [], updates = [];
  let active = false;
  const rounds = createRounds(memoryStore(), 'owner', async (action, payload) => {
    assert.equal(action, 'multi-ask');
    assert.equal(active, false);
    active = true;
    assert.equal(payload.text, '进度如何？');
    batches.push(payload.targets);
    await Promise.resolve();
    active = false;
    return { ok: true, results: payload.targets.map(t => receipt(t.mateId)).reverse() };
  });
  await rounds.send(week, [...targets, { mateId: 'm2', avatarId: 'other' }], '进度如何？', (...args) => updates.push(args));
  assert.deepEqual(batches, [targets.slice(0, 5), targets.slice(5)]);
  assert.deepEqual(updates, [[5, 7], [7, 7]]);
  for (const t of targets) {
    const row = rounds.read(week, t.mateId);
    assert.equal(row.mid, 'q-' + t.mateId);
    assert.equal(row.state, 'waiting');
    assert.equal(row.detail, '排队中');
  }
});

test('只用同周、同一条外发提问的回复，不读取别的对话，不改周报草稿和未读状态', async () => {
  const storage = memoryStore();
  const book = createNotebook(storage, 'owner');
  const draft = book.save(week, 'm0', { source: 'edited', progress: '人工稿' });
  const calls = [];
  const call = async (op, payload) => {
    calls.push([op, payload]);
    if (op === 'multi-ask') return { ok: true, results: [receipt('m0', 'delivered'), receipt('m1')] };
    return { turns: [
      { mid: 'q-m0', dir: 'in', a: '同号来访' },
      { mid: 'q-m0', dir: 'out', state: 'replied', a: '进展\n原文 ', aAt: 100, process: '不应缓存', q: '提问原文' },
      { mid: 'other', dir: 'out', state: 'replied', a: '另一轮回复', aAt: 200 },
    ] };
  };
  await createRounds(storage, 'owner', call).send(week, targets.slice(0, 2), '询问进展');
  const rounds = createRounds(storage, 'owner', call);
  assert.equal(rounds.read(week, 'm0').detail, '已送达');
  assert.equal(createRounds(storage, 'other', call).read(week, 'm0'), null);
  await rounds.refresh('2026-12-14', ['m0']);
  await rounds.refresh(week, ['m0', 'm0', 'm1', 'm3']);
  await rounds.refresh(week, ['m0', 'm1']);
  assert.deepEqual(calls.slice(1), [
    ['conv-turns', { mateId: 'm0', conv: 'c-m0' }], ['conv-turns', { mateId: 'm1', conv: 'c-m1' }],
  ]);
  assert.deepEqual(rounds.read(week, 'm0'), {
    state: 'replied', answer: '进展\n原文 ', at: 100, detail: '已回复', error: '', mid: 'q-m0', conv: 'c-m0',
  });
  assert.equal(rounds.read(week, 'm1').state, 'unknown');
  assert.equal(rounds.read(week, 'm1').answer, '');
  assert.deepEqual(book.read(week, 'm0'), draft);
});

test('拒绝、额度耗尽、缺回执和快速回复分开，失败不重发', async () => {
  const actions = [];
  const rounds = createRounds(memoryStore(), 'owner', async op => {
    actions.push(op);
    if (op === 'multi-ask') return { results: [
      { mateId: 'm0', state: 'limit', ok: false }, { mateId: 'm1', state: 'dnd', ok: false },
      { mateId: 'm2', state: 'disabled', error: '对方关闭了接待' }, receipt('m3', 'replied'),
    ] };
    return { turns: [{ mid: 'q-m3', a: '回答', aAt: 111 }] };
  });
  await rounds.send(week, targets.slice(0, 5), '询问进展');
  await rounds.refresh(week, targets.map(t => t.mateId));
  assert.deepEqual(actions, ['multi-ask', 'conv-turns']);
  assert.match(rounds.read(week, 'm0').error, /次数已满/);
  assert.match(rounds.read(week, 'm1').error, /勿扰/);
  assert.equal(rounds.read(week, 'm2').error, '对方关闭了接待');
  assert.equal(rounds.read(week, 'm3').answer, '回答');
  assert.equal(rounds.read(week, 'm4').state, 'unknown');
});

test('第一批超时标明先核对对话，继续下一批，迟到的回执不触发重发', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { promise, resolve } = Promise.withResolvers();
  let sends = 0;
  const rounds = createRounds(memoryStore(), 'owner', async (_, { targets }) => {
    sends++;
    return sends === 1 ? promise : { results: targets.map(t => receipt(t.mateId)) };
  });
  const done = rounds.send(week, targets, '询问进展');
  t.mock.timers.tick(15000);
  await done;
  assert.equal(rounds.read(week, 'm0').state, 'unknown');
  assert.match(rounds.read(week, 'm0').error, /超时.*核对对话/);
  resolve({ results: [receipt('m0')] });
  await new Promise(setImmediate);
  assert.equal(rounds.read(week, 'm0').mid, 'q-m0');
  assert.equal(rounds.read(week, 'm0').state, 'waiting');
  assert.equal(rounds.read(week, 'm6').state, 'waiting');
  assert.equal(sends, 2);
});

test('超时后收到原批回执，补收对应回答，跳过已重新提问的成员', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = Promise.withResolvers(), updates = [], sent = [];
  const rounds = createRounds(memoryStore(), 'owner', (op, payload) => {
    if (op === 'conv-turns') {
      assert.equal(payload.conv, 'c-m1');
      return { turns: [{ mid: 'q-m1', dir: 'out', a: '来自原提问的答复' }] };
    }
    sent.push(payload.text);
    if (sent.length === 1) return late.promise;
    return { results: [{ ...receipt('m0'), mid: 'new' }] };
  }, (...args) => updates.push(args));
  const first = rounds.send(week, targets.slice(0, 2), '第一轮');
  t.mock.timers.tick(15000);
  await first;
  await rounds.send(week, targets.slice(0, 1), '仅追问甲');
  late.resolve({ results: [receipt('m0', 'replied'), receipt('m1', 'replied')] });
  await new Promise(setImmediate);
  assert.equal(rounds.read(week, 'm0').mid, 'new');
  assert.equal(rounds.read(week, 'm1').answer, '来自原提问的答复');
  assert.deepEqual(updates, [[week]]);
  assert.deepEqual(sent, ['第一轮', '仅追问甲']);
});

test('先发的回执或先前发起的刷新晚到，不覆盖新一轮提问', async () => {
  const first = Promise.withResolvers(), pending = Promise.withResolvers();
  let sent = 0;
  const rounds = createRounds(memoryStore(), 'owner', async op => {
    if (op === 'conv-turns') return pending.promise;
    if (++sent === 1) return first.promise;
    return { results: [{ ...receipt('m0'), mid: 'q' + sent }] };
  });
  const one = targets.slice(0, 1);
  const a = rounds.send(week, one, '第一次');
  await rounds.send(week, one, '第二次');
  first.resolve({ results: [{ ...receipt('m0'), mid: 'q1' }] });
  await a;
  assert.equal(rounds.read(week, 'm0').mid, 'q2');
  const b = rounds.refresh(week, ['m0']);
  await rounds.send(week, one, '第三次');
  pending.resolve({ turns: [{ mid: 'q2', a: '旧回复' }] });
  await b;
  assert.equal(rounds.read(week, 'm0').mid, 'q3');
  assert.equal(rounds.read(week, 'm0').answer, '');
});

test('刷新异常可再次手动查，服务拒绝后不再查，非法请求和不可写存储不发出', async () => {
  const storage = memoryStore();
  const actions = [];
  const rounds = createRounds(storage, 'owner', async op => {
    actions.push(op);
    if (op === 'multi-ask') return { results: [receipt('m0')] };
    if (actions.length === 2) throw new Error('暂时不可用');
    return { turns: [{ mid: 'q-m0', state: 'failed', reason: '已停止作答' }] };
  });
  await assert.rejects(rounds.send(week, [], '提问'), /勾选/);
  await assert.rejects(rounds.send(week, targets, '  '), /提问内容/);
  await rounds.send(week, targets.slice(0, 1), '提问');
  await rounds.refresh(week, ['m0']);
  assert.match(rounds.read(week, 'm0').error, /暂时不可用/);
  await rounds.refresh(week, ['m0']);
  await rounds.refresh(week, ['m0']);
  assert.equal(rounds.read(week, 'm0').state, 'failed');
  assert.equal(rounds.read(week, 'm0').error, '已停止作答');
  storage.setItem = () => { throw new Error('空间不足'); };
  await assert.rejects(rounds.send(week, targets, '提问'), /空间不足/);
  assert.deepEqual(actions, ['multi-ask', 'conv-turns', 'conv-turns']);
});
