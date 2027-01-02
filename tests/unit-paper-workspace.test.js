'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pageFor, homeChoice } = require('../renderer/paper-layout');

test('主页只在主动浏览会话时展开历史，主页状态优先于旧选中项', () => {
  for (const previous of [null, { type:'session' }, { type:'meeting' }]) {
    assert.equal(pageFor('主页', previous, false), 'home');
    assert.equal(pageFor('主页', previous, true), 'library');
  }
});
test('单聊、群聊常驻会话栏，不接管已有的专用页面', () => {
  assert.equal(pageFor(null, { type:'session' }), 'chat');
  assert.equal(pageFor('群聊', { type:'meeting' }), 'group');
  assert.equal(pageFor(null, { type:'meeting' }), 'group');
  for (const view of ['助理', '账号', '资源与回顾', 'AI 网页']) {
    for (const type of ['session', 'meeting']) assert.equal(pageFor(view, {type}), 'other');
  }
});
test('主页按使用顺序选可用的 AI，不把提问当成终端命令', () => {
  const last = { kind:'codeagent', model:'a', workspace:{path:'project'}, permission:'ask', at:2 };
  const rows = [{kind:'powershell'}, {kind:'codex', taskMode:'native'}, {kind:'other'}, last, {kind:'claude'}];
  assert.equal(homeChoice(rows, kind => kind !== 'other'), last);
  assert.deepEqual(homeChoice([], () => true), {kind:'codeagent'});
  assert.equal(homeChoice(rows, () => false).at, undefined);
});
test('首次使用时只选择菜单里可用的 AI，跳过终端和已禁用的工具', () => {
  assert.deepEqual(homeChoice([], k => k !== 'codeagent', ['powershell','codeagent','codex']), { kind: 'codex' });
});
