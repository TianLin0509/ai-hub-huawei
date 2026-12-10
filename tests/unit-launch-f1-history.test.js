'use strict';
// 启动中心 F1「最近配置 / 快速启动」记录（renderer/launch-f1-history.js）。
const test = require('node:test');
const assert = require('node:assert/strict');
const history = require('../renderer/launch-f1-history');

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k), map };
}
const rec = (over = {}) => ({ kind: 'claude', kindLabel: 'Claude Code', model: 'm1', modelLabel: 'GLM-5.2', permission: 'default', permissionLabel: '编辑前确认',
  runMode: 'serve', mcpProfile: 'none', mcpLabel: 'MCP 不加载', workspaceMode: 'existing', workspace: { path: 'D:\\AIWork\\proj', tier: 'category' }, ...over });

test('新记录排最前；同一组配置只留最新一条', () => {
  const s = memoryStorage();
  history.add(s, rec({ at: 1 }));
  history.add(s, rec({ model: 'm2', at: 2 }));
  history.add(s, rec({ at: 3 }));
  const list = history.list(s);
  assert.equal(list.length, 2);
  assert.equal(list[0].model, 'm1');
  assert.equal(list[0].at, 3);
  assert.equal(history.last(s).model, 'm1');
});

test('最多 50 条，超出丢最旧的', () => {
  const s = memoryStorage();
  for (let i = 0; i < 60; i++) history.add(s, rec({ model: 'm' + i, at: i }));
  const list = history.list(s);
  assert.equal(list.length, history.LIMIT);
  assert.equal(list[0].model, 'm59');
  assert.equal(list[49].model, 'm10');
});

test('不同工作目录、权限、运行方式、MCP、负责人各算一组', () => {
  const s = memoryStorage();
  history.add(s, rec());
  history.add(s, rec({ workspace: { path: 'D:\\AIWork\\other' } }));
  history.add(s, rec({ permission: 'acceptEdits' }));
  history.add(s, rec({ runMode: 'pty' }));
  history.add(s, rec({ mcpProfile: 'full' }));
  history.add(s, rec({ leadSid: 'lead-1' }));
  assert.equal(history.list(s).length, 6);
  // 路径大小写不同仍是同一个目录
  history.add(s, rec({ workspace: { path: 'd:\\aiwork\\PROJ' } }));
  assert.equal(history.list(s).length, 6);
});

test('只存白名单字段：不存账号、key、远程地址；远程运行方式不记', () => {
  const s = memoryStorage();
  history.add(s, rec({ apiKey: 'sk-secret', codeagentRemote: { host: 'x' }, account: 'acct-1', runMode: 'remote' }));
  const raw = s.map.get(history.STORAGE_KEY);
  assert.ok(!raw.includes('sk-secret'));
  assert.ok(!raw.includes('acct-1'));
  assert.ok(!raw.includes('"host"'));
  assert.equal(history.last(s).runMode, undefined);
});

test('坏数据不报错：非数组、缺 kind、JSON 损坏都返回空或跳过', () => {
  assert.deepEqual(history.list(memoryStorage({ [history.STORAGE_KEY]: '{bad' })), []);
  assert.deepEqual(history.list(memoryStorage({ [history.STORAGE_KEY]: '{"a":1}' })), []);
  const s = memoryStorage({ [history.STORAGE_KEY]: JSON.stringify([{ model: 'x' }, rec()]) });
  assert.equal(history.list(s).length, 1);
  assert.equal(history.add(s, null).length, 1);
  assert.deepEqual(history.list(null), []);
});

test('存储写满时不抛错', () => {
  const s = { getItem: () => null, setItem: () => { throw new Error('QuotaExceeded'); }, removeItem: () => {} };
  assert.doesNotThrow(() => history.add(s, rec()));
});

test('摘要文字：一行摘要与悬停完整配置', () => {
  const r = history.clean(rec({ at: new Date(2026, 11, 9, 22, 41).getTime() }));
  assert.equal(history.describe(r), 'Claude Code · GLM-5.2 · proj · 卡片视图 · 编辑前确认 · MCP 不加载');
  const full = history.describe(r, { full: true });
  assert.match(full, /Agent：Claude Code/);
  assert.match(full, /工作目录：D:\\AIWork\\proj/);
  assert.match(full, /时间：12-09 22:41/);
  assert.equal(history.chipText(r), 'GLM-5.2 · proj · 编辑前确认');
  assert.equal(history.folderName({ workspaceMode: 'scratch' }), '临时目录');
  assert.equal(history.folderName({ workspaceMode: 'default' }), '默认工作目录');
});

test('clear 清空', () => {
  const s = memoryStorage();
  history.add(s, rec());
  history.clear(s);
  assert.equal(history.last(s), null);
});
