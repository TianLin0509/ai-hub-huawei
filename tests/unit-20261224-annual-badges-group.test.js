'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { identify } = require('../core/company-assistant/welink-export-import');
test('同名群与私聊，标题工号可消歧，文件名群号和群内容冲突均不可放行', () => {
  const id = 'a00123456', group = '888800001111', target = { id, name: '橙子', group: false };
  const index = { convs: { [id]: target, [group]: { name: target.name, group: true } } };
  const rows = [1, 2, 3].map(i => ({ name: '橙子', account: id, text: '句子' + i, at: 1000 * i }));
  const pick = (fileName, verified, archived) => identify({ rows, fileName, target, index, isMine: () => false, verified, archived });
  assert.equal(pick('橙子.txt', true), target);
  assert.equal(pick('橙子.txt', false), null);
  assert.equal(pick('橙子(' + group + ').txt', true), null);
  assert.equal(pick('橙子.txt', true, k => k === group ? rows.map(r => ({ a: id, t: r.text, at: r.at })) : []), null);
});
