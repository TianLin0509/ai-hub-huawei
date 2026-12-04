'use strict';

// Issue #124：群聊里本地提问、已结束成员的说明按发生时刻归位，不再固定压在最下方。
const test = require('node:test');
const assert = require('node:assert/strict');
const { placeExtrasByTime } = require('../core/groupchat-timeline-order.js');

const msg = (id, turnNum, createdAt, extra = {}) => ({ id, turnNum, createdAt, ...extra });
const ids = list => list.map(m => m.id);

test('无附加项：原样返回一份拷贝', () => {
  const messages = [msg('u1', 1, 100), msg('a1', 1, 200)];
  const out = placeExtrasByTime(messages, []);
  assert.deepEqual(ids(out), ['u1', 'a1']);
  assert.notEqual(out, messages);
});

test('未被认领的本地提问：落在发送时刻，之后到达的本轮回复排在它下面', () => {
  // 串行发送认领不上：服务端写了同轮回复，本地提问原来会一直压在最底下。
  const messages = [
    msg('u1', 1, 100), msg('a1', 1, 200),
    msg('srv-u2', 2, 305), msg('a2-m1', 2, 400), msg('note2', 2, 450, { systemNote: true }), msg('a2-m2', 2, 500),
  ];
  const pending = { at: 300, turnFloor: 2, item: { id: 'pending-user-x', turnNum: 2 } };
  assert.deepEqual(ids(placeExtrasByTime(messages, [pending])),
    ['u1', 'a1', 'pending-user-x', 'srv-u2', 'a2-m1', 'note2', 'a2-m2']);
});

test('排队中的下一轮提问：不插到上一轮还在陆续到达的回复中间', () => {
  // 第 1 轮还在跑时用户又发了第 2 轮；第 1 轮的回复比它晚写入，但它的轮次更早。
  const messages = [msg('u1', 1, 100), msg('a1-m1', 1, 400), msg('a1-m2', 1, 600)];
  const queued = { at: 300, turnFloor: 2, item: { id: 'pending-user-q', turnNum: 2 } };
  assert.deepEqual(ids(placeExtrasByTime(messages, [queued])), ['u1', 'a1-m1', 'a1-m2', 'pending-user-q']);
});

test('已结束成员的说明：按结束时刻插入，后来的回复与系统提示在它下面', () => {
  const messages = [
    msg('u3', 3, 1000), msg('a3-m1', 3, 1500),
    msg('note3', 3, 2500, { systemNote: true }), msg('a3-m3', 3, 3000),
  ];
  const errored = { at: 2000, turnFloor: 3, item: { id: 'pending-m2', turnNum: 3 } };
  assert.deepEqual(ids(placeExtrasByTime(messages, [errored])), ['u3', 'a3-m1', 'pending-m2', 'note3', 'a3-m3']);
});

test('混排：本地提问、已结束说明、系统提示一起按时刻排；时刻未知的保持在末尾', () => {
  const messages = [
    msg('u1', 1, 100), msg('a1', 1, 200),
    msg('note1', 1, 260, { systemNote: true }), msg('a1-late', 1, 400),
  ];
  const extras = [
    { at: 0, item: { id: 'no-time' } },
    { at: 300, turnFloor: 1, item: { id: 'settled-m2', turnNum: 1 } },
    { at: 250, turnFloor: 1, item: { id: 'settled-m3', turnNum: 1 } },
  ];
  assert.deepEqual(ids(placeExtrasByTime(messages, extras)),
    ['u1', 'a1', 'settled-m3', 'note1', 'settled-m2', 'a1-late', 'no-time']);
});

test('同一时刻：附加项排在同刻消息之后，多个附加项保持传入顺序', () => {
  const messages = [msg('u1', 1, 100), msg('a1', 1, 200)];
  const extras = [{ at: 200, item: { id: 'x1' } }, { at: 200, item: { id: 'x2' } }];
  assert.deepEqual(ids(placeExtrasByTime(messages, extras)), ['u1', 'a1', 'x1', 'x2']);
});

test('老消息缺 createdAt、或乱序恢复的旧消息：沿用前面最大的时刻，不把附加项拽到很前面', () => {
  const messages = [msg('u1', 1, 100), msg('legacy', 1, undefined), msg('a1', 1, 500), msg('recovered-old', 1, 150), msg('a2', 1, 700)];
  const extras = [{ at: 600, item: { id: 'p' } }];
  assert.deepEqual(ids(placeExtrasByTime(messages, extras)), ['u1', 'legacy', 'a1', 'recovered-old', 'p', 'a2']);
  const early = [{ at: 120, item: { id: 'e' } }];
  assert.deepEqual(ids(placeExtrasByTime(messages, early)), ['u1', 'legacy', 'e', 'a1', 'recovered-old', 'a2']);
});

test('空历史：本地提问照样出现（首次打开房间那一帧）', () => {
  assert.deepEqual(ids(placeExtrasByTime([], [{ at: 1, turnFloor: 1, item: { id: 'p' } }])), ['p']);
  assert.deepEqual(ids(placeExtrasByTime(null, [{ at: 1, item: { id: 'p' } }])), ['p']);
});
