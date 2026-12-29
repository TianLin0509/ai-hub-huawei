'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { compareResults, normalize } = require('../core/session-search-ranking');

test('按标题排序保留中文、数字、全角和同名会话的原顺序', () => {
  const titles = ['值班终端-自查 10', '值班终端-自查 2', '值班日报 12', '值班日报 １２',
    '日报 1', '日报 01', '  Hub  3  ', 'ＨＵＢ ３', '📌 归档', '', null];
  const rows = titles.map((title, i) => ({ title, sessionKey: 'session-' + (titles.length - i) }));
  for (const direction of ['asc', 'desc']) {
    const sign = direction === 'asc' ? 1 : -1;
    const original = rows.slice().sort((a, b) =>
      sign * normalize(a.title).localeCompare(normalize(b.title), 'zh-CN', { numeric: true })
      || a.sessionKey.localeCompare(b.sessionKey, 'en'));
    const result = rows.slice().sort((a, b) => compareResults(a, b, 'title', direction));
    assert.deepEqual(result, original);
    assert.equal(Math.sign(result.indexOf(rows[0]) - result.indexOf(rows[1])), sign);
  }
});

test('同一搜索模块按需创建一个标题比较器，跨页、换方向仍复用', () => {
  // 独立上下文计数，避免全局替换 Intl 或受其他用例的模块缓存影响。
  let created = 0;
  class CountedCollator extends Intl.Collator {
    constructor(...args) { super(...args); created++; }
  }
  const sandbox = { module: {}, Intl: { Collator: CountedCollator } };
  const file = require.resolve('../core/session-search-ranking');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  const compare = sandbox.module.exports.compareResults;
  const rows = Array.from({ length: 202 }, (_, i) => ({
    title: '值班日报 ' + (202 - i), sessionKey: 's' + i, lastConversationAt: i + 1,
  }));
  rows.sort((a, b) => compare(a, b, 'conversationTime', 'asc'));
  assert.equal(created, 0);
  for (const direction of ['asc', 'desc']) {
    for (let offset = 0; offset < rows.length; offset += 50) {
      rows.slice(offset, offset + 50).sort((a, b) => compare(a, b, 'title', direction));
    }
  }
  assert.equal(created, 1);
});
