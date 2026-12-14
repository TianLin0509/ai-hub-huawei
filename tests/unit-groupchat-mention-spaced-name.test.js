'use strict';
// 群聊照卡片名字打「@成员 1」（带空格）认不出、会按头像发：点名规则不改，输入框就地提示换成「@成员1」或从 @ 菜单选。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spacedMemberMention, parseGroupTargets } = require('../core/group-mentions');

test('认出带空格的「@成员 N」，给出能认出的写法', () => {
  assert.deepEqual(spacedMemberMention('@成员 1 请只回答一个数字'), { position: 1, suggestion: '@成员1' });
  assert.deepEqual(spacedMemberMention('请 @成员　2 看一下'), { position: 2, suggestion: '@成员2' }, '全角空格');
  assert.deepEqual(spacedMemberMention('@成员 12帮我看下'), { position: 12, suggestion: '@成员12' });
  assert.deepEqual(spacedMemberMention('@成员\t3 看一下'), { position: 3, suggestion: '@成员3' }, 'Tab');
  assert.deepEqual(spacedMemberMention('@成员\u00a04 看一下'), { position: 4, suggestion: '@成员4' }, '不换行空格');
  assert.deepEqual(spacedMemberMention('@成员 99 看一下'), { position: 99, suggestion: '@成员99' }, '上限 99');
});

test('不提示：不带空格、前导零、小数、邮箱里的、引用块和代码里的', () => {
  for (const text of ['@成员1 看一下', '@成员 01 看一下', '@成员 2.5 倍', 'foo@成员 2', '> @成员 2 看一下', '　> @成员 2',
    '@成员 100 看一下', '@成员 2abc', '@成员 2_foo', '@成员 2-test', '@成员 2.js', '@成员 2-3',
    '`@成员 2` 这种写法行不行', '```\n@成员 2\n```', '~~~\n@成员 2\n~~~', '没有点名']) {
    assert.equal(spacedMemberMention(text), null, text);
  }
});

test('点名规则与 v5.6.333 相同：「@成员 1」仍按头像发，「@成员1」点名', () => {
  const members = [
    { sid: 'a', index: 0, memberId: 'm1', displayName: '成员 1 · 群聊', kind: 'codeagent', aliases: ['m1'] },
    { sid: 'b', index: 1, memberId: 'm2', displayName: '成员 2 · 群聊', kind: 'codeagent', aliases: ['m2'] },
  ];
  assert.deepEqual(parseGroupTargets('@成员 2 看一下', members, [0], true).mentions, []);
  assert.deepEqual(parseGroupTargets('@成员2 看一下', members, [0], true).mentions, ['m2']);
});

test('输入框提示与 @ 菜单说明', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8');
  assert.match(src, /spacedMemberMention\(raw\)/);
  assert.match(src, /带空格不生效，写 \$\{spaced\.suggestion\} 或从 @ 菜单选/);
  assert.match(src, /没有点到人，从 @ 菜单选成员/, '没有这位成员时只推荐 @ 菜单');
  assert.match(src, /hint: isGroupChat \? \(specialMode \? '点名成员' : '点名 TA'\) : '单独问'/);
  assert.doesNotMatch(src, /只发给 TA/, '不作「只发给」的承诺：@ 里混着认不出的名字时主进程按已选头像发（336 复审 P1）');
  assert.match(src, /hint: specialMode \? '全体成员' : '按已选头像发送'/);
  assert.match(src, /meeting\.scene === 'dev' \|\| SquadUI\.enabled\(meeting\)\)\);/, '小队模式也用中性提示');
  assert.doesNotMatch(src, /hint: [^\n]*'(?:group target|private ask)/);
});

test('新增的中文提示在英文界面有译文（336 复审 P2）', () => {
  const i18n = require('../core/i18n');
  i18n.loadDictionaries();
  const before = i18n.getLanguage();
  i18n.setLanguage('en');
  try {
    for (const zh of ['点名 TA', '点名成员', '全体成员', '按已选头像发送', '单独问', '单独问 · 别名']) {
      const en = i18n.translate(zh);
      assert.ok(en && en !== zh && !i18n.hasCjk(en), zh + ' → ' + en);
    }
    const spaced = i18n.translate('「@成员 1」带空格不生效，写 @成员1 或从 @ 菜单选');
    assert.match(spaced, /with a space/);
    const none = i18n.translate('「@成员 3」没有点到人，从 @ 菜单选成员');
    assert.match(none, /matches no member/);
  } finally { i18n.setLanguage(before); }
});
