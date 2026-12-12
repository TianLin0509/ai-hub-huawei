'use strict';
// Issue #55：助理把群里 @ 别人的消息当成 @ 我，放进「等我回复」「群里和你相关」。
// 「@我」只认点名本人：服务端标了 @本人，或被 @ 账号表里有本人的号（账号的几种写法都算）；
// 账号表里只有别人时不算；没有账号表时，正文「@姓名」后面须是空白、标点或结尾（@张三丰 不算 @张三）。
// @所有人 照旧归 atAll，不算点名 @我。旧缓存行读出时按同一口径重认。
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../core/company-assistant/data');
const RR = require('../core/company-assistant/reply-review');

const NOW = Date.parse('2026-12-12T10:00:00+08:00');
const ME = 'x00200002';
const conv = { id: 'g1', name: '项目群', group: true };
const parse = (records, myName = '张三') => D.messages({ messages: records }, conv, ME, { myName });
const rec = (text, extra = {}, i = 1) => ({ msgId: `m${i}`, sender_account: 'y00300003', sender_name: '李四', content: text, serverSendTime: NOW - 2 * 3600000 + i * 1000, ...extra });

test('正文 @名字更长的同事不算 @我（@张三丰 不含 @张三）', () => {
  const [m] = parse([rec('@张三丰 明天的评审材料发我一下')]);
  assert.equal(m.atMe, false);
});

test('被 @ 账号表里只有别人时，正文碰巧有 @本人姓名 也不算（同名同事）', () => {
  const [m] = parse([rec('@张三 请确认', { atAccountList: ['z00400004'] })]);
  assert.equal(m.atMe, false);
  assert.equal(m.atAll, false, '@ 别人也不能当成 @所有人');
});

test('@所有人 不算点名 @我，仍归 atAll', () => {
  const [m] = parse([rec('@所有人 下午三点开会', { atall: true })]);
  assert.equal(m.atMe, false);
  assert.equal(m.atAll, true);
});

test('@本人：服务端标记、账号表多种写法、正文姓名后接空白/标点/结尾/工号都算', () => {
  const cases = [
    rec('请看一下', { atself: true }, 1),
    rec('@张三 请看一下', { atAccountList: ['00200002'] }, 2), // 不带字母前缀的写法
    rec('@张三 请看一下', { atAccountList: ['X00200002', 'z00400004'] }, 3), // 大写 + 同时 @ 了别人
    rec('@张三 请看一下', {}, 4),
    rec('@张三，请看一下', {}, 5),
    rec('请看一下 @张三', {}, 6),
    rec('@张三(x00200002) 请看一下', {}, 7),
    rec('@张三丰 @张三 两位都看下', {}, 8),
  ];
  for (const m of parse(cases)) assert.equal(m.atMe, true, m.text);
});

test('英文称呼不分大小写；邮箱里的 @ 不算点名', () => {
  const [a, b, c] = parse([rec('@alice 请看下', {}, 1), rec('发到 test' + '@alice' + '.com 了', {}, 2), rec('麻烦@Alice 看下', {}, 3)], 'Alice');
  assert.equal(a.atMe, true);
  assert.equal(b.atMe, false);
  assert.equal(c.atMe, true, '中文紧贴 @ 仍算');
});

test('复审 P1-1：带笼统 at 标记、账号表为空的 @别人 不算 @所有人；正文写了 @所有人 或没有 @某人 才算', () => {
  const [a, b, c] = parse([rec('@张三丰 明天评审', { at: true }, 1), rec('@所有人 三点开会', { at: true }, 2), rec('三点开会', { at: true }, 3)]);
  assert.deepEqual([a.atMe, a.atAll], [false, false]);
  assert.deepEqual([b.atMe, b.atAll], [false, true]);
  assert.deepEqual([c.atMe, c.atAll], [false, true]);
});

test('复审 P1-1：旧缓存里错标的 @别人 撤掉 @我 后不变成 @所有人，小群里也不进「等你回复」', () => {
  const s = snapOf([staleRow('@张三丰 明天的评审材料发我一下', { at: true, atself: null, atAccountList: [] }, 1)]);
  const settings = { myName: '张三', waitHours: 1, workdays: [0, 1, 2, 3, 4, 5, 6], groupSizes: { g1: { count: 5 } } };
  const [m] = D.convRows(s, settings, 'g1');
  assert.deepEqual([m.atMe, m.atAll], [false, false]);
  assert.equal(D.awaiting(s, settings, { now: NOW }).length, 0);
});

test('本人自己发的 @本人 不算', () => {
  const [m] = parse([rec('@张三 自己备注', { sender_account: ME })]);
  assert.equal(m.mine, true);
  assert.equal(m.atMe, false);
});

// 旧版解析出来、存在缓存里的行：atMe 已被错标为 true。读出时按当前口径重认。
const staleRow = (text, ev, i = 1) => ({ sourceId: `msg:g1:k${i}`, conv: 'g1', convName: '项目群', group: true, key: `k${i}`, at: NOW - 2 * 3600000 + i * 1000,
  sender: '李四', account: 'y00300003', mine: false, atMe: true, atAll: false, text, mentionEvidence: ev });
const snapOf = rows => ({ login: { uid: ME }, conversations: [conv], messages: { g1: rows } });

test('旧缓存里错标的 @我 在「等你回复」「群里和你相关」里不再出现', () => {
  const s = snapOf([
    staleRow('@张三丰 明天的评审材料发我一下', { at: true, atself: null, atAccountList: [] }, 1),
    staleRow('@张三 请确认', { at: true, atself: null, atAccountList: ['z00400004'] }, 2),
  ]);
  const settings = { myName: '张三', waitHours: 1, workdays: [0, 1, 2, 3, 4, 5, 6] };
  assert.deepEqual(D.convRows(s, settings, 'g1').map(m => m.atMe), [false, false]);
  assert.equal(D.awaiting(s, settings, { now: NOW, myName: '张三' }).length, 0, '等你回复');
  assert.equal(D.relatedGroups(s, { settings }).length, 0, '群里和你相关');
  assert.equal(RR.candidates(s, { now: NOW, myName: '张三', settings }).length, 0, '复核候选');
});

test('真正 @我 的仍进「等你回复」「群里和你相关」（默认行为不变）', () => {
  const s = snapOf([
    staleRow('@张三 请确认', { at: true, atself: null, atAccountList: ['00200002'] }, 1),
    staleRow('@张三 再看下', { at: true, atself: null, atAccountList: [] }, 2),
  ]);
  const settings = { myName: '张三', waitHours: 1, workdays: [0, 1, 2, 3, 4, 5, 6] };
  assert.deepEqual(D.convRows(s, settings, 'g1').map(m => m.atMe), [true, true]);
  assert.equal(D.awaiting(s, settings, { now: NOW, myName: '张三' }).length, 2);
  assert.equal(D.relatedGroups(s, { settings })[0].atMe, 2);
  assert.equal(RR.candidates(s, { now: NOW, myName: '张三', settings }).length, 1);
});

test('没设姓名时不按姓名降级，旧行里服务端给的结论照旧', () => {
  const s = snapOf([staleRow('@张三 请确认', { at: true, atself: null, atAccountList: [] }, 1)]);
  assert.equal(D.convRows(s, {}, 'g1')[0].atMe, true);
});
