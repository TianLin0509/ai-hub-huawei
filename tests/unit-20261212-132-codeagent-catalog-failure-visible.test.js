'use strict';
// #132 返工（323 候选包真机）：启动中心选 CodeAgent、读模型清单失败时，原因只在折叠的「配置说明」里，用户看不到。
// 读取失败时要给一句看得见的原因（配「重新读取」），正在读、读成功时不出。
const test = require('node:test');
const assert = require('node:assert/strict');
const cards = require('../renderer/launch-model-cards');

test('读取失败：给出看得见的原因，带上失败原文', () => {
  const text = cards.codeagentCatalogFailure({ selectedKind: 'codeagent', catalog: { state: 'failed', error: 'CodeAgent serve 启动后退出了（退出码 1）：Unknown serve option', at: null } });
  assert.match(text, /模型清单/);
  assert.match(text, /Unknown serve option/);
});

test('读取失败但有旧清单：说明先用的是几点读到的', () => {
  const at = new Date(2026, 11, 12, 10, 20).getTime();
  const text = cards.codeagentCatalogFailure({ selectedKind: 'codeagent', catalog: { state: 'failed', error: 'x', at } });
  assert.match(text, /10:20/);
});

test('正在读、读成功、不是 CodeAgent：不出提示', () => {
  assert.equal(cards.codeagentCatalogFailure({ selectedKind: 'codeagent', catalog: { state: 'loading' } }), '');
  assert.equal(cards.codeagentCatalogFailure({ selectedKind: 'codeagent', catalog: { state: 'ready' } }), '');
  assert.equal(cards.codeagentCatalogFailure({ selectedKind: 'codeagent', catalog: null }), '');
  assert.equal(cards.codeagentCatalogFailure({ selectedKind: 'claude', catalog: { state: 'failed', error: 'x' } }), '');
});

test('复审 P2-3：「重新读取」读取途中再点不重复读；读取出错也落终态、不留未处理的异常', async () => {
  let probes = 0, repaints = 0, reloads = 0;
  const retry = cards.createCatalogRetry({
    probe: async () => { probes += 1; await new Promise(r => setTimeout(r, 30)); throw new Error('probe boom'); },
    reload: async () => { reloads += 1; },
    repaint: () => { repaints += 1; },
  });
  const unhandled = [];
  const onUnhandled = e => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  const a = retry.run(['personal']);
  assert.equal(retry.running(), true, '读取途中标记为正在读');
  const b = retry.run(['personal']);
  await Promise.all([a, b]);
  await new Promise(r => setTimeout(r, 20));
  process.off('unhandledRejection', onUnhandled);
  assert.equal(probes, 1, '途中再点不重复读');
  assert.equal(reloads, 1);
  assert.ok(repaints >= 2, '开始和结束都重画');
  assert.equal(retry.running(), false, '读完恢复可点');
  assert.deepEqual(unhandled, []);
});
