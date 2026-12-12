'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createNativeDraftController } = require('../renderer/native-draft-controller');

test('保存过程中重复通知只写一次，回包仅带版本号也保留原文', async () => {
  let ack;
  const writes = [];
  const c = createNativeDraftController({ sessionId: 'draft', invoke: (ch, request) => {
    if (ch.endsWith(':read')) return { ok: true, record: { revision: 1, text: 'old' } };
    writes.push(request);
    return new Promise(resolve => { ack = resolve; });
  } });
  await c.ready;
  c.change('新内容');
  await Promise.resolve();
  c.change('新内容');
  ack({ ok: true, record: { revision: 2 } });
  await c.flush();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].revisionOnly, true);
  assert.deepEqual(c.state.current, { revision: 2, text: '新内容' });
});

test('写失败后重新挂载，保留本框新字，手动重试只写最新一份', async () => {
  let broken = true, restored;
  const writes = [];
  const c = createNativeDraftController({ sessionId: 'draft', invoke: (ch, req) => {
    if (ch.endsWith(':read')) return { ok: true, record: { revision: 0, text: null } };
    writes.push(req.text);
    return broken ? { ok: false, error: '写入失败' } : { ok: true, record: { revision: 1 } };
  } });
  await c.ready;
  c.change('第一段'); await assert.rejects(c.flush());
  c.attach({ onRestore: text => { restored = text; } });
  assert.equal(restored, '第一段');
  broken = false;
  c.retry(); c.retry(); await c.flush();
  assert.deepEqual(writes, ['第一段','第一段']);
  assert.equal(c.state.failure, null);
});

test('取回期间输入新字，双方都不覆盖，清空再取回不写盘', async () => {
  let reads = 0, resolveRead, restored;
  const saved = { ok: true, record: { revision: 7, text: '另一个窗口' } };
  const c = createNativeDraftController({ sessionId: 'draft', initialText: '本框',
    onRestore: text => { restored = text; },
    invoke: ch => {
      assert.equal(ch, 'native-draft:read');
      if (++reads === 2) return new Promise(resolve => { resolveRead = resolve; });
      return saved;
    }
  });
  await c.ready;
  assert.equal(c.state.failure.code, 'NATIVE_DRAFT_CONFLICT');
  c.retry(); assert.equal(reads, 1);
  c.change(''); c.retry(); c.change('取回期间输入');
  resolveRead(saved); await c.ready;
  assert.equal(c.state.failure.code, 'NATIVE_DRAFT_CONFLICT');
  assert.equal(restored, undefined);
  assert.equal(c.state.pending, '取回期间输入');
  c.change(''); c.retry(); await c.ready; await c.flush();
  assert.equal(restored, '另一个窗口');
  assert.equal(reads, 3);
});

test('失焦没有新字不触发重试，数据库暂忙后继续编辑只存最新文字', async () => {
  const writes = [];
  const c = createNativeDraftController({ sessionId: 'draft', invoke: (ch, req) => {
    if (ch.endsWith(':read')) return { ok: true, record: { revision: 0, text: null } };
    writes.push(req.text);
    return writes.length === 1 ? { ok: false, code: 'SQLITE_BUSY' } : { ok: true, record: { revision: 1 } };
  } });
  await c.ready;
  c.change('草稿'); await assert.rejects(c.flush());
  c.change('草稿'); await assert.rejects(c.flush());
  c.change('草稿续写'); await c.flush();
  assert.deepEqual(writes, ['草稿', '草稿续写']);
});

test('读盘未完成，空框重挂时同值通知不产生假冲突', async () => {
  let resolve, text;
  const c = createNativeDraftController({sessionId:'draft', invoke: () => new Promise(r => {resolve=r;})});
  c.change('');
  c.attach({onRestore: t => {text=t;}});
  resolve({ok:true, record:{revision:4, text:'旧稿'}});
  await c.ready;
  assert.equal(text, '旧稿');
  assert.equal(c.state.failure, null);
});

test('首读失败带导入稿，重挂与再次失败都保留原文，成功后结束重试状态', async () => {
  let restored, state, fail = true;
  const c = createNativeDraftController({sessionId:'draft', initialText:'导入', invoke: async () =>
    fail ? {ok:false, error:'磁盘忙'} : {ok:true, record:{revision:4, text:'导入'}}});
  await c.ready;
  c.attach({onRestore: t=>{restored=t;}, onStatus: (_,s)=>{state=s;}});
  assert.equal(restored, '导入');
  c.retry();
  assert.equal(state.recovering, 'read');
  await c.ready;
  assert.equal(state.retryFailed, true);
  assert.equal(state.recovering, '');
  fail = false;
  c.retry();
  await c.ready;
  assert.equal(state.retryFailed, false);
  assert.equal(state.recovering, '');
});

test('重挂后同步改变空框状态，底栏就绪后只呈现最新值，旧式冲突同样保护', async () => {
  let empty;
  const c = createNativeDraftController({sessionId:'draft', invoke: async ch => ch.endsWith(':read')
    ? {ok:true, record:{revision:1, text:'稿'}} : {ok:false, error:'其他窗口修改'}});
  await c.ready;
  c.change('新稿'); await assert.rejects(c.flush());
  c.attach({onStatus: (_,s)=>{empty=s.empty;}});
  assert.equal(empty,false);
  c.change('');
  c.refreshNote();
  assert.equal(empty,true);
  assert.equal(c.state.failure.code,'NATIVE_DRAFT_CONFLICT');
  await c.flush();
});
