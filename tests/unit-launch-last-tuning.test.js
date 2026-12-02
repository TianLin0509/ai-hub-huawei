'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const lastTuning = require('../renderer/launch-last-tuning');

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
    map,
  };
}

test('按 AI 类型分别记住、读回模型那一组', () => {
  const storage = memoryStorage();
  lastTuning.remember(storage, 'claude', { model: 'opus', effort: 'high', mcpProfile: 'lean', fastMode: true, modelTouchedByUser: true });
  lastTuning.remember(storage, 'codex', { model: 'gpt-5.5', effort: 'xhigh', codexSpeedTier: 'fast' });
  const all = lastTuning.recallAll(storage);
  assert.deepEqual(all.claude, { model: 'opus', effort: 'high', mcpProfile: 'lean', fastMode: true, modelTouchedByUser: true });
  assert.deepEqual(all.codex, { model: 'gpt-5.5', effort: 'xhigh', codexSpeedTier: 'fast' });
});

test('只存白名单字段与字符串/布尔值，CodeAgent 路由字段一起存', () => {
  const storage = memoryStorage();
  lastTuning.remember(storage, 'codeagent', { model: 'GLM', evil: 'x', effort: { a: 1 }, codeagentModelProvider: 'p1', codeagentModelMenuLabel: 'GLM (p1)' });
  assert.deepEqual(lastTuning.recallAll(storage).codeagent, { model: 'GLM', codeagentModelProvider: 'p1', codeagentModelMenuLabel: 'GLM (p1)' });
});

test('写坏的记录当没记过，不抛错', () => {
  assert.deepEqual(lastTuning.recallAll(memoryStorage({ [lastTuning.STORAGE_KEY]: '{bad' })), {});
  assert.deepEqual(lastTuning.recallAll(memoryStorage({ [lastTuning.STORAGE_KEY]: '[1,2]' })), {});
  assert.deepEqual(lastTuning.recallAll(null), {});
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() {} };
  assert.doesNotThrow(() => lastTuning.remember(throwing, 'claude', { model: 'x' }));
});

test('forget 只清这个类型；清空后删掉整条记录', () => {
  const storage = memoryStorage();
  lastTuning.remember(storage, 'claude', { model: 'opus' });
  lastTuning.remember(storage, 'codex', { model: 'gpt' });
  lastTuning.forget(storage, 'claude');
  assert.deepEqual(Object.keys(lastTuning.recallAll(storage)), ['codex']);
  lastTuning.forget(storage, 'codex');
  assert.equal(storage.getItem(lastTuning.STORAGE_KEY), null);
});
