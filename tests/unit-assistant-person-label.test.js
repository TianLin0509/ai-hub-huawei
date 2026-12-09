'use strict';
// 反馈 B（2026-12-09，WeLink W12）：助理里显示「首字母+工号」的账号，改成和 WeLink 一样「人名 工号」；只在本机显示。
const test = require('node:test');
const assert = require('node:assert/strict');
const { personLabel } = require('../core/company-assistant/identity');

test('personLabel：查到人名写「人名 工号」，工号保留前导零；没查到照旧写账号；本人写「我」', () => {
  assert.equal(personLabel({ account: 'a00100001', sender: '张三', senderName: '张三' }), '张三 00100001');
  assert.equal(personLabel({ account: 'b00200002', sender: '李四' }), '李四 00200002');
  assert.equal(personLabel({ account: '00100001', sender: '张三' }), '张三 00100001');
  // 旧快照里同名拼过「（账号）」或名字后已带工号的，不重复写。
  assert.equal(personLabel({ account: 'a00100001', sender: '张三（a00100001）' }), '张三 00100001');
  assert.equal(personLabel({ account: 'a00100001', sender: '张三 00100001' }), '张三 00100001');
  // 没查到人名：sender 就是账号，照旧显示账号。
  assert.equal(personLabel({ account: 'a00100001', sender: 'a00100001' }), 'a00100001');
  assert.equal(personLabel({ account: 'bot', sender: 'WeLink 小助手' }), 'WeLink 小助手');
  assert.equal(personLabel({ mine: true, account: 'b00200002', sender: '我' }), '我');
});

test('每日简报规则清单与出处标题都用「人名 工号」', () => {
  const B = require('../core/company-assistant/brief');
  const D = require('../core/company-assistant/data');
  const snapshot = {
    conversations: [{ id: 'a00100001', group: false, name: '张三' }],
    messages: { a00100001: [{ sourceId: 'msg:a00100001:1', conv: 'a00100001', convName: '张三', group: false, account: 'a00100001', sender: '张三', at: 1_700_000_000_000, text: '方案今天能给吗' }] },
  };
  const md = B.briefInputFile(snapshot, { day: '2026-12-09', now: 1_700_000_010_000 });
  assert.ok(md.includes('张三 00100001'), md.slice(0, 400));
  const idx = D.sourceIndex ? D.sourceIndex(snapshot) : null;
  if (idx) assert.match(idx.get('msg:a00100001:1').label, /私聊 · 张三 00100001/);
});
