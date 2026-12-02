'use strict';
// 评审 N1 / N5：CodeAgent 挂接期间「终端独占写」（adapter.terminalWritesWhenAttached=true）。
// 硬断言：TUI 挂着期间 Hub 发出的结构化提交（host.deliver → serve prompt）次数恒为 0；
// 卡片 / 群聊 / 自动来源的话一律「排队 → 终端空闲且输入框为空 → typeIntoTerminal」，不丢、不重复、按先后顺序。
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, until, sleep } = require('./fixtures/channel-fake-adapters');

async function attached(extra = {}) {
  const h = harness('codeagent', { w: { terminalWrites: true, ...extra } });
  const r = await h.c.takeover('s', 'pty');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(h.c.getState('s').channel, 'pty-attached');
  return h;
}

test('挂接且空闲：卡片发话打进 TUI，结构化提交 0 次', async () => {
  const { w, c } = await attached();
  const r = await c.submit('s', '卡片里说的', 'user', { viewOrigin: 'card' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(w.typed, ['卡片里说的']);
  assert.equal(w.structuredSubmits.length, 0, '挂接期间结构化 submit 调用次数 = 0');
  assert.equal(c.getState('s').channel, 'pty-attached', '不先交回');
});

test('挂接期间各种来源混发：结构化提交恒为 0，全部按先后经 TUI 发出、各一次', async () => {
  const { w, c } = await attached({ typeStartsTurn: true });
  const results = await Promise.all([
    c.submit('s', '一', 'user', { viewOrigin: 'card' }),
    c.submit('s', '二', 'group', { channelWait: false }),
    c.submit('s', '三', 'auto'),
    c.submit('s', '四', 'user', { viewOrigin: 'terminal' }),
  ]);
  assert.ok(results.every(r => r.ok !== false), JSON.stringify(results));
  // 每打进一句就起一个回合；回合结束（remoteBusy 清掉）才放下一句。
  for (let i = 0; i < 8 && w.typed.length < 4; i++) {
    await until(() => w.remoteBusy, 1000);
    w.remoteBusy = false;
    await until(() => w.typed.length > i, 1500);
  }
  assert.deepEqual(w.typed, ['一', '二', '三', '四']);
  assert.equal(w.structuredSubmits.length, 0, '挂接期间结构化 submit 调用次数 = 0');
  assert.equal(c.getState('s').outboxPending, 0);
});

test('回合在跑（含回车后还没转忙）时排队，结束后才打进去', async () => {
  const { w, c } = await attached({ remoteBusy: true });
  const q = await c.submit('s', '等一下再发', 'user', { viewOrigin: 'card' });
  assert.equal(q.queued, true); assert.equal(q.holdReason, 'attached-turn');
  await sleep(80);
  assert.deepEqual(w.typed, [], '回合在跑：不打断');
  w.remoteBusy = false;
  assert.ok(await until(() => w.typed.length === 1), '回合结束后放行');
  assert.equal(w.structuredSubmits.length, 0);
});

test('TUI 输入框有草稿 / 菜单遮挡时不打进去（不串话），清空后再发', async () => {
  const { w, c } = await attached({ inputReady: false });
  const q = await c.submit('s', '别拼到草稿后面', 'user', { viewOrigin: 'card' });
  assert.equal(q.queued, true);
  await sleep(80);
  assert.deepEqual(w.typed, []);
  w.inputReady = true;
  assert.ok(await until(() => w.typed.length === 1));
  assert.deepEqual(w.typed, ['别拼到草稿后面']);
});

test('打进 TUI 时被拒（草稿刚出现）：本人的话留在待发箱，终端空闲后补上，只发一次', async () => {
  const { w, c, adapter } = await attached();
  let rejectOnce = true;
  const orig = adapter.typeIntoTerminal;
  adapter.typeIntoTerminal = async (...a) => { if (rejectOnce) { rejectOnce = false; return { ok: false, notSent: true, error: 'input-not-empty' }; } return orig(...a); };
  const r = await c.submit('s', '被拒一次', 'user', { viewOrigin: 'card' });
  assert.equal(r.queued, true, JSON.stringify(r));
  assert.ok(await until(() => w.typed.length === 1), '再次空闲时补上');
  assert.deepEqual(w.typed, ['被拒一次']);
  assert.equal(w.structuredSubmits.length, 0);
});

test('卡片里发 /login：挂接期间直接送进终端，不报「需要在终端里做」', async () => {
  const { w, c } = await attached();
  const r = await c.submit('s', '/login', 'user', { viewOrigin: 'card' });
  assert.notEqual(r.needsTerminal, true, JSON.stringify(r));
  assert.deepEqual(w.typed, ['/login']);
});

test('挂接期间结构化发送准备一律拒绝（不会经 serve 发）', async () => {
  const { c } = await attached();
  await assert.rejects(() => c.prepareStructuredSend('s', async () => 'prepared'), e => e.code === 'channel-busy');
});

test('评审 N5：回合在跑时点「交回」登记本轮结束后收回，不关 TUI、不误标结果不明', async () => {
  const { w, c } = await attached({ remoteBusy: true });
  const r = await c.takeover('s', 'structured');
  assert.equal(r.deferred, true, JSON.stringify(r));
  assert.equal(c.getState('s').channel, 'pty-attached');
  assert.ok(w.attachedPid, 'TUI 还在');
  w.remoteBusy = false;
  assert.ok(await until(() => c.getState('s').channel === 'structured' && c.getState('s').phase === 'active'), '本轮结束后收回');
  assert.equal(c.getState('s').returnUnsettled, false);
  const sent = await c.submit('s', '回到卡片后', 'user', { viewOrigin: 'card' });
  assert.equal(sent.ok, true);
  assert.deepEqual(w.structuredSubmits.map(x => x.text), ['回到卡片后'], '收回后才经结构化发');
});

test('评审 N5：立即收回时结构化侧回合在时限内没收尾 → 回到结构化但待发箱挡住，收尾后自动放行，不补发', async () => {
  const { w, c, adapter } = await attached();
  adapter.returnIdleTimeoutMs = 60;
  w.remoteBusy = true;
  const r = await c.takeover('s', 'structured', { immediate: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  const st = c.getState('s');
  assert.equal(st.channel, 'structured'); assert.equal(st.returnUnsettled, true);
  const q = await c.submit('s', '收尾前发的', 'group', { channelWait: false });
  assert.equal(q.queued, true); assert.equal(q.holdReason, 'return-unsettled');
  await sleep(80);
  assert.equal(w.structuredSubmits.length, 0, '收尾前不发');
  w.remoteBusy = false;
  assert.ok(await until(() => w.structuredSubmits.length === 1), '收尾后自动放行');
  assert.equal(c.getState('s').returnUnsettled, false);
  assert.equal(w.transcript.filter(t => t === '收尾前发的').length, 1);
});

test('收尾不明时点「打断并立即发送」：abort 本会话后放行（永不结束共享 serve）', async () => {
  const { w, c, adapter } = await attached();
  adapter.returnIdleTimeoutMs = 40;
  w.remoteBusy = true;
  await c.takeover('s', 'structured', { immediate: true });
  await c.submit('s', '急事', 'user', { viewOrigin: 'card' });
  const r = await c.sendQueuedNow('s');
  assert.equal(r.ok, true);
  assert.ok(await until(() => w.structuredSubmits.length === 1));
  assert.ok(w.aborts >= 1, '只 abort 本会话');
  assert.ok(!w.killed.includes(w.sharedHostPid), '共享 serve 从未被结束');
});

test('terminalWritesWhenAttached=false 的热挂接保持旧语义（空闲时经结构化发）', async () => {
  const h = harness('codeagent', { w: { terminalWrites: true } });
  h.adapter.terminalWritesWhenAttached = false;
  await h.c.takeover('s', 'pty');
  const r = await h.c.submit('s', '旧语义', 'user', { viewOrigin: 'card' });
  assert.equal(r.ok, true);
  assert.deepEqual(h.w.structuredSubmits.map(x => x.text), ['旧语义']);
  assert.deepEqual(h.w.typed, []);
});
