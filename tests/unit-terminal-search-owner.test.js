'use strict';
// 终端搜索高亮归属：A 会话搜索后切到 B，再关搜索或切到对话搜索，要清 A 的高亮、不动 B（Issue #1046）。
const test = require('node:test'), assert = require('node:assert/strict');
const { createTerminalSearch } = require('../renderer/terminal-search');

function setup() {
  const els = {};
  for (const id of ['terminal-search', 'terminal-search-input', 'terminal-search-count', 'terminal-search-prev', 'terminal-search-next', 'terminal-search-close']) {
    els[id] = { id, style: {}, value: '', textContent: '', placeholder: '', focus() {}, select() {}, addEventListener() {} };
  }
  const document = { defaultView: {}, getElementById: id => els[id] };
  const addon = found => ({ cleared: 0, found: 0, clearDecorations() { this.cleared += 1; }, findNext() { this.found += 1; return found; }, findPrevious() { this.found += 1; return found; } });
  const cache = new Map([
    ['A', { searchAddon: addon(true), terminal: { focus() {} } }],
    ['B', { searchAddon: addon(true), terminal: { focus() {} } }],
    ['N', { terminal: {} }], // 没有搜索插件、终端也没有 focus 的会话
  ]);
  const state = { active: 'A', root: null };
  const search = createTerminalSearch({ document, getActiveSessionId: () => state.active, getTerminalCache: () => cache, getTranscriptRoot: () => state.root });
  return { search, cache, state, input: els['terminal-search-input'], count: els['terminal-search-count'] };
}

test('A 搜索后切到 B 再关闭：清 A 的高亮，不动 B', () => {
  const { search, cache, state, input } = setup();
  input.value = 'foo'; search.run(1);
  state.active = 'B'; search.close();
  assert.equal(cache.get('A').searchAddon.cleared, 1);
  assert.equal(cache.get('B').searchAddon.cleared, 0);
});

test('A 搜索后切到对话搜索：清 A 的高亮，不动 B', () => {
  const { search, cache, state, input } = setup();
  input.value = 'foo'; search.run(1);
  state.active = 'B'; state.root = {}; input.value = '';
  search.run(1, false);
  assert.equal(cache.get('A').searchAddon.cleared, 1);
  assert.equal(cache.get('B').searchAddon.cleared, 0);
});

test('A 搜索后在 B 发起新搜索：先清 A；B 没有搜索插件时关闭也能清 A', () => {
  const s1 = setup();
  s1.input.value = 'foo'; s1.search.run(1);
  s1.state.active = 'B'; s1.search.run(1);
  assert.equal(s1.cache.get('A').searchAddon.cleared, 1);
  assert.equal(s1.cache.get('B').searchAddon.found, 1);

  const s2 = setup();
  s2.input.value = 'foo'; s2.search.run(1);
  s2.state.active = 'N';
  assert.doesNotThrow(() => s2.search.close());
  assert.equal(s2.cache.get('A').searchAddon.cleared, 1);
});

test('no match 计数在切到无插件会话或关闭后清空', () => {
  const { search, cache, state, input, count } = setup();
  cache.get('A').searchAddon.findNext = () => false;
  input.value = 'zzz'; search.run(1);
  assert.equal(count.textContent, 'no match');
  state.active = 'N'; search.run(1);
  assert.equal(count.textContent, '');
  state.active = 'A'; search.run(1);
  assert.equal(count.textContent, 'no match');
  search.close();
  assert.equal(count.textContent, '');
});

test('同一会话里关闭照旧清掉自己的高亮', () => {
  const { search, cache, input } = setup();
  input.value = 'foo'; search.run(1);
  search.close();
  assert.equal(cache.get('A').searchAddon.cleared, 1);
});
